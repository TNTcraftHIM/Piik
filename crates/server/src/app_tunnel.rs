//! The App owns the registration, even when its channel is stopped. Only a
//! connected session first publishes the invitation. A reconnect keeps that
//! fixed address until its owner withdraws it or the session is rejected.
use super::{hosted, invalid_request, launcher, operation_failure, App, SAVE_SETTINGS};
use crate::{
    domain::{Domain, Invitation},
    tunnel_protocol::{self as protocol, TunnelError},
};
use anyhow::{ensure, Result};
use axum::{extract::State, http::{header, StatusCode}, response::{IntoResponse, Response}, Json, Router};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio::{
    sync::{watch, Mutex},
    task::JoinHandle,
    time::{sleep_until, Instant},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const RECONNECT_INITIAL: Duration = Duration::from_secs(1);
const RECONNECT_MAX: Duration = Duration::from_secs(60);
// Require a full minute of stable tunnel operation before resetting exponential backoff so
// rapidly flapping sessions do not hammer the tunnel server every second.
const STABLE_CONNECTION: Duration = Duration::from_secs(60);

/// Full jitter uniformly distributed in `[0, base]` to desynchronize reconnect storms.
fn jittered_delay(base: Duration) -> Duration {
    let mut bytes = [0u8; 8];
    let fraction = if SystemRandom::new().fill(&mut bytes).is_ok() {
        (u64::from_le_bytes(bytes) as f64) / (u64::MAX as f64)
    } else {
        1.0
    };
    base.mul_f64(fraction)
}

#[cfg(test)]
#[path = "app_tunnel_tests.rs"]
mod tests;

// Keep the old retiring flag on disk so an older App never republishes a pending replacement.
// An existing retirement without a replacement marker must still end in Paused.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "SavedIntent", into = "SavedIntent")]
pub(super) enum Intent {
    Keep,
    Retire,
    Replace,
}

#[derive(Serialize, Deserialize)]
struct SavedIntent {
    retiring: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    replacing: bool,
}

impl TryFrom<SavedIntent> for Intent {
    type Error = &'static str;

    fn try_from(saved: SavedIntent) -> std::result::Result<Self, Self::Error> {
        match (saved.retiring, saved.replacing) {
            (false, false) => Ok(Self::Keep),
            (true, false) => Ok(Self::Retire),
            (true, true) => Ok(Self::Replace),
            (false, true) => Err("replacement requires retirement"),
        }
    }
}

impl From<Intent> for SavedIntent {
    fn from(intent: Intent) -> Self {
        Self { retiring: intent != Intent::Keep, replacing: intent == Intent::Replace }
    }
}

/// App-local durable tunnel registration record, decoupled from the v1 wire reply schema.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Registration {
    // Remember the explicit stop across App restarts without retaining the key.
    Paused,
    Owned {
        channel: Uuid,
        key: String,
        #[serde(default)]
        origin: Option<String>,
        #[serde(flatten)]
        intent: Intent,
    },
}

impl Registration {
    fn fresh(channel: Uuid) -> Result<Self> {
        Ok(Self::Owned {
            channel,
            key: protocol::generate_channel_key()?,
            origin: None,
            intent: Intent::Keep,
        })
    }

    fn validate(&self, server: &str) -> Result<()> {
        protocol::validate_control_origin(server)?;
        if let Self::Owned { key, origin, .. } = self {
            protocol::decode_channel_key(key)?;
            ensure!(!self.retiring() || origin.is_some(), "missing tunnel address");
            if let Some(origin) = origin {
                protocol::validate_visitor_origin(origin, server)?;
            }
        }
        Ok(())
    }

    fn origin(&self) -> Option<&str> {
        match self {
            Self::Owned { origin, .. } => origin.as_deref(),
            Self::Paused => None,
        }
    }

    pub(super) fn retiring(&self) -> bool {
        matches!(self, Self::Owned { intent: Intent::Retire | Intent::Replace, .. })
    }

    // A saved registration alone is never proof that this Domain advertised it.
    fn still_published(&self, domain: &Domain) -> bool {
        matches!(self, Self::Owned { channel, origin: Some(origin), intent: Intent::Keep, .. }
            if *channel == domain.identity().0 && domain.invitation_origin().as_ref() == Some(origin))
    }

    fn describe(&self, server: &str, state: &str, reason: Option<&str>) -> Value {
        let mut status = json!({"server":server, "state":state});
        if let Some(origin) = self.origin() {
            status["url"] = json!(origin);
        }
        if self.retiring() {
            status["retiring"] = json!(true);
            if matches!(self, Self::Owned { intent: Intent::Replace, .. }) {
                status["replacing"] = json!(true);
            }
        }
        if let Some(reason) = reason {
            status["reason"] = json!(reason);
        }
        status
    }
}

#[derive(Clone)]
struct Site {
    app: std::sync::Weak<App>,
    domain: Domain,
    router: Router,
    draining: CancellationToken,
}

struct Worker {
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct Runtime {
    server: Option<String>,
    site: Option<Site>,
    worker: Option<Worker>,
    retirements: BTreeMap<String, JoinHandle<()>>,
}

impl Runtime {
    // Only lifecycle changes take this lock. A network request never holds it.
    async fn stop(&mut self) {
        self.stop_worker().await;
        if let Some(site) = &self.site {
            if let Some(app) = site.app.upgrade() {
                if hosted::set_invitation(&app, &site.domain, Invitation::None).await.is_err() {
                    log::error!(target: "piik.app", "Failed to withdraw the fixed address");
                }
            }
        }
    }

    async fn stop_worker(&mut self) {
        if let Some(worker) = self.worker.take() {
            worker.stop.send_replace(true);
            if worker.task.await.is_err() {
                log::error!(target: "piik.app", "App tunnel task ended unexpectedly");
            }
        }
    }

    // A revocation belongs to its server, not to the lifetime of the local channel.
    fn retire(&mut self, app: &Arc<App>, server: String, record: Registration) {
        if self
            .retirements
            .get(&server)
            .is_some_and(|task| !task.is_finished())
        {
            return;
        }
        let app = app.clone();
        let target = server.clone();
        let task = tokio::spawn(async move {
            let Registration::Owned { channel, ref key, origin: Some(_), intent } = record else {
                return;
            };
            if intent == Intent::Keep {
                return;
            }
            let result = protocol::retire_channel(&target, key).await;
            let mut runtime = app.tunnel.runtime.lock().await;
            runtime.retirements.remove(&target);
            // Only 204 and explicit 401 problem+json (credential) finish the DELETE.
            // A failed write leaves the old intent intact, so repeating DELETE is safe.
            let manual_at = result.as_ref().err().and_then(retry_after);
            let committed = match result {
                Ok(()) | Err(TunnelError::CredentialInvalid) => {
                    let server = target.clone();
                    let expected = record.clone();
                    let commit = app.sites_io(move |sites| {
                        let next = if intent == Intent::Replace {
                            Registration::fresh(channel)?
                        } else {
                            Registration::Paused
                        };
                        Ok(sites.update_tunnel(&server, &expected, &next)?.then_some(next))
                    }).await;
                    match commit {
                        Ok(None) => return,
                        Ok(Some(next)) => Ok(next),
                        Err(_) => Err("storage"),
                    }
                }
                Err(error) => Err(reason(&error)),
            };
            if runtime.server.as_ref() != Some(&target) {
                return;
            }
            let view = match (committed, &runtime.site) {
                (Err(reason), _) => Some(record.describe(&target, "unavailable", Some(reason))),
                (Ok(_), None) => None,
                (Ok(Registration::Paused), _) => Some(Registration::Paused.describe(&target, "offline", None)),
                (Ok(_), Some(site)) if site.domain.identity().0 != channel =>
                    Some(Registration::Paused.describe(&target, "unavailable", Some("credential"))),
                (Ok(_), Some(site)) if *app.closing.borrow() || site.draining.is_cancelled() => None,
                (Ok(saved), Some(_)) => {
                    // Never carry a join key across the DELETE or start a detached channel.
                    if runtime.start_saved(&app, None, false, Some(saved)).await.is_ok() {
                        return;
                    }
                    Some(Registration::Paused.describe(&target, "unavailable", Some("storage")))
                }
            };
            // A DELETE is retried only on request. A server's minimum wait
            // applies even if the channel has since been stopped.
            app.tunnel.update(view.map(|status| Published { status, retry_at: None, manual_at }));
        });
        self.retirements.insert(server, task);
    }

    async fn start(&mut self, app: &Arc<App>, join_key: Option<String>, retry: bool) -> Result<()> {
        let Some(server) = &self.server else {
            return Ok(());
        };
        let server_key = server.clone();
        let saved = app.sites_io(move |sites| sites.tunnel(&server_key)).await?;
        self.start_saved(app, join_key, retry, saved).await
    }

    // A successful change already owns the committed row. Do not re-read it after
    // stopping the worker: a second disk error would leave the old view on screen.
    async fn start_saved(
        &mut self, app: &Arc<App>, join_key: Option<String>, retry: bool, mut saved: Option<Registration>,
    ) -> Result<()> {
        let Some(server) = &self.server else { return Ok(()) };
        if let Some(record) = &saved {
            record.validate(server)?;
        }
        if retry
            && matches!((&self.site, &saved),
            (Some(site), Some(Registration::Owned { channel, origin: None, .. }))
                if site.domain.identity().0 != *channel)
        {
            // An unanswered request from another channel cannot bind this channel to its key.
            saved = None;
        }
        let record = match (&self.site, saved) {
            (_, Some(record)) if record.retiring() => {
                if let Some(site) = &self.site {
                    hosted::set_invitation(app, &site.domain, Invitation::None).await?;
                }
                // Reattaching the channel is not permission to repeat a rejected DELETE.
                if app.tunnel.view.borrow().as_ref().is_some_and(|view| {
                    view.status["server"] == server.as_str()
                        && view.status["url"].as_str() == record.origin()
                        && view.status["retiring"] == true
                        && view.manual_at.is_some_and(|at| at > Instant::now())
                }) {
                    return Ok(());
                }
                app.tunnel.publish(Some(record.describe(server, "retiring", None)));
                self.retire(app, server.clone(), record);
                return Ok(());
            }
            (None, saved) => {
                app.tunnel.publish(
                    saved
                        .filter(|s| s.origin().is_some())
                        .map(|s| s.describe(server, "offline", None)),
                );
                return Ok(());
            }
            // The old worker can finish pausing while a retry waits for stop().
            // Only an explicit renew replaces Paused with a fresh registration.
            (Some(site), Some(Registration::Paused)) => {
                hosted::set_invitation(app, &site.domain, Invitation::None).await?;
                app.tunnel.publish(Some(Registration::Paused.describe(server, "offline", None)));
                return Ok(());
            }
            (Some(site), None) => {
                let record = Registration::fresh(site.domain.identity().0)?;
                // A lost registration response must recover the same address with the same key.
                let server_key = server.clone();
                let to_save = record.clone();
                app.sites_io(move |sites| sites.set_tunnel(&server_key, &to_save))
                    .await?;
                record
            }
            (Some(site), Some(record @ Registration::Owned { channel, origin: Some(_), .. }))
                if site.domain.identity().0 != channel =>
            {
                // Do not advertise the previous channel's URL while starting a worker
                // that would reject the identity. Its owner can still revoke it locally.
                hosted::set_invitation(app, &site.domain, Invitation::Unavailable).await?;
                app.tunnel.publish(Some(record.describe(server, "offline", Some("different_channel"))));
                return Ok(());
            }
            (Some(_), Some(record)) => record,
        };
        let site = self.site.clone().expect("running tunnel");
        if !retry || !record.still_published(&site.domain) {
            hosted::set_invitation(app, &site.domain, Invitation::Preparing).await?;
        }
        app.tunnel.publish(Some(record.describe(server, "connecting", None)));
        let (stop, stopped) = watch::channel(false);
        let mut session = Session {
            app: app.clone(),
            site,
            server: server.clone(),
            record,
            stopped,
        };
        let task = tokio::spawn(async move {
            if session.run(join_key).await.is_err() {
                log::error!(target: "piik.app", "Failed to update local tunnel state");
                session.show("unavailable", Some("storage"));
            }
        });
        self.worker = Some(Worker { stop, task });
        Ok(())
    }
}

// Keep monotonic deadlines in the owning process. The launcher and every
// linked page can read the same observation at different times.
#[derive(Clone)]
pub(super) struct Published {
    status: Value,
    retry_at: Option<Instant>,
    manual_at: Option<Instant>,
}

impl Published {
    pub(super) fn snapshot(&self) -> Value {
        let mut view = self.status.clone();
        let now = Instant::now();
        if let Some(at) = self.retry_at {
            view["retryAfterMs"] = json!(remaining_ms(at, now));
        }
        if self.retry_at.is_some() || self.manual_at.is_some() {
            view["manualRetryAfterMs"] = json!(self.manual_at.map_or(0, |at| remaining_ms(at, now)));
        }
        view
    }
}

fn remaining_ms(at: Instant, now: Instant) -> u64 {
    at.saturating_duration_since(now).as_nanos().div_ceil(1_000_000) as u64
}

fn retry_after(error: &TunnelError) -> Option<Instant> {
    match error {
        TunnelError::RateLimited(Some(delay)) | TunnelError::CapacityFull(Some(delay)) =>
            Some(Instant::now() + *delay),
        _ => None,
    }
}

pub(super) struct Control {
    runtime: Mutex<Runtime>,
    view: watch::Sender<Option<Published>>,
    #[cfg(test)]
    before_permanent_pause: std::sync::Mutex<
        Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        )>,
    >,
}

impl Default for Control {
    fn default() -> Self {
        Self {
            runtime: Mutex::default(),
            view: watch::channel(None).0,
            #[cfg(test)]
            before_permanent_pause: std::sync::Mutex::new(None),
        }
    }
}

// Registration data and URLs never enter the diagnostic history.
pub(super) fn diagnostic(view: &Value) -> Value {
    // Before an address exists the worker is registering, not connecting.
    let mut fact = if view["state"] == "connecting" && !view["url"].is_string() {
        json!({"state":"registering"})
    } else {
        json!({"state":view["state"]})
    };
    for key in ["reason", "check"] {
        if let Some(code) = view[key].as_str() {
            fact[key] = json!(code);
        }
    }
    fact
}

impl Control {
    fn publish(&self, view: Option<Value>) {
        self.update(view.map(|status| Published { status, retry_at: None, manual_at: None }));
    }

    fn update(&self, view: Option<Published>) {
        let fact = view.as_ref().map(|v| diagnostic(&v.status));
        let previous = self.view.send_replace(view);
        if let Some(fact) = fact.filter(|fact| {
            (fact["state"] != "offline" || fact["reason"].is_string())
                && previous.as_ref().map(|v| diagnostic(&v.status)).as_ref() != Some(fact)
        }) {
            let failed = fact["reason"].is_string() || fact["check"] == "different_channel";
            piik_native::diagnostics::public_address_fact(
                if failed { log::Level::Warn } else { log::Level::Info },
                json!({"event":"tunnel_address","tunnel":fact}),
            );
        }
    }

    pub(super) fn subscribe(&self) -> watch::Receiver<Option<Published>> {
        self.view.subscribe()
    }

    pub(super) fn snapshot(&self) -> Option<Value> {
        self.view.borrow().as_ref().map(Published::snapshot)
    }

    pub(super) async fn resume(&self, app: &Arc<App>) -> Result<()> {
        let mut runtime = self.runtime.lock().await;
        let (retiring, publication) = app
            .sites_io(|sites| Ok((sites.pending_retirements()?, sites.saved_publication()?)))
            .await?;
        for (server, record) in retiring {
            if record.validate(&server).is_ok() {
                runtime.retire(app, server, record);
            }
        }
        runtime.server = publication.and_then(|p| p.tunnel_server);
        if let Err(error) = runtime.start(app, None, false).await {
            // A damaged optional setting must leave the launcher available for recovery.
            log::warn!(target: "piik.app", "Unavailable saved tunnel state: {error}");
            runtime.server = None;
        }
        Ok(())
    }

    pub(super) async fn attach(
        &self,
        app: &Arc<App>,
        server: String,
        join_key: Option<String>,
        domain: Domain,
        router: Router,
    ) -> Result<()> {
        protocol::validate_control_origin(&server)?;
        let mut runtime = self.runtime.lock().await;
        ensure!(!*app.closing.borrow(), "App is closing");
        runtime.stop().await;
        runtime.server = Some(server);
        let router = router.layer(axum::Extension(crate::domain::TunnelEntry));
        let draining = CancellationToken::new();
        let admission = draining.clone();
        let router = router.layer(axum::middleware::from_fn(move |request, next: axum::middleware::Next| {
            let closed = admission.is_cancelled();
            async move {
                if closed { return Err(StatusCode::SERVICE_UNAVAILABLE); }
                Ok(next.run(request).await)
            }
        }));
        runtime.site = Some(Site { app: Arc::downgrade(app), domain, router, draining });
        runtime.start(app, join_key, false).await
    }

    // Stop admitting visitors and address changes. Keep the established
    // tunnel until the domain has flushed its upgraded WebSockets.
    pub(super) async fn begin_drain(&self) {
        if let Some(site) = self.runtime.lock().await.site.take() {
            site.draining.cancel();
        }
    }

    pub(super) async fn detach(&self) {
        let mut runtime = self.runtime.lock().await;
        runtime.stop().await;
        runtime.site = None;
        self.view.send_modify(|view| {
            if let Some(snapshot) = view {
                let Some(current) = snapshot.status.as_object_mut() else { return; };
                if current.contains_key("retiring") || current.get("reason").and_then(Value::as_str) == Some("different_channel") {
                    return;
                }
                if current.contains_key("url") {
                    snapshot.retry_at = None;
                    snapshot.manual_at = None;
                    current.insert("state".into(), json!("offline"));
                    current.remove("reason");
                    current.remove("check");
                } else {
                    *view = None;
                }
            }
        });
    }

    pub(super) async fn shutdown(&self) {
        self.detach().await;
        let tasks = std::mem::take(&mut self.runtime.lock().await.retirements);
        for task in tasks.into_values() {
            task.abort();
            let _ = task.await;
        }
    }
}

/// Intentionally omits `deny_unknown_fields` so newer launcher/page builds within the same
/// major version can add optional fields cleanly.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Request {
    action: Action,
    tunnel_server: String,
    url: Option<String>,
    tunnel_join_key: Option<String>,
}

impl Request {
    pub(super) fn is_unknown(&self) -> bool {
        self.action == Action::Unknown
    }

    pub(super) fn launcher_only(&self) -> bool {
        self.action == Action::Replace
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Retry,
    Retire,
    Renew,
    Replace,
    #[serde(other)]
    Unknown,
}

pub(super) async fn change(State(app): State<Arc<App>>, Json(request): Json<Request>) -> Response {
    match submit(app.clone(), request, None).await {
        Ok(()) => launcher(State(app)).await.into_response(),
        Err((status, body)) => {
            let wait = body["retryAfterMs"].as_u64();
            let mut response = (status, body).into_response();
            if let Some(ms) = wait {
                response.headers_mut().insert(header::RETRY_AFTER, ms.div_ceil(1_000).into());
            }
            response
        }
    }
}

pub(super) async fn from_channel(
    app: Arc<App>,
    permission: Arc<super::Permission>,
    channel: Uuid,
    request: Request,
) -> Result<Value> {
    if request.is_unknown() || request.launcher_only() {
        anyhow::bail!("unsupported");
    }
    submit(app, request, Some((permission, channel)))
        .await
        .map(|_| json!({"asked":true}))
        .map_err(|(code, body)| {
            if body["detail"] == "unsupported" {
                return anyhow::anyhow!("unsupported");
            }
            anyhow::anyhow!(match code {
                StatusCode::CONFLICT => "tunnel_changed",
                StatusCode::FORBIDDEN => "forbidden",
                _ => "tunnel_unavailable",
            })
        })
}

// Closing a tab after the database write must not interrupt the stop or DELETE.
async fn submit(
    app: Arc<App>,
    request: Request,
    caller: Option<(Arc<super::Permission>, Uuid)>,
) -> Result<(), (StatusCode, Json<Value>)> {
    tokio::spawn(async move { apply(&app, request, caller).await })
        .await
        .map_err(|_| {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"reason":"tunnel_unavailable"})),
            )
        })?
}

async fn apply(
    app: &Arc<App>,
    request: Request,
    caller: Option<(Arc<super::Permission>, Uuid)>,
) -> Result<(), (StatusCode, Json<Value>)> {
    if request.is_unknown() || (caller.is_some() && request.launcher_only()) {
        return Err(invalid_request("unsupported"));
    }
    let mut runtime = app.tunnel.runtime.lock().await;
    let Some(server) = runtime.server.clone() else {
        return Err(invalid_request("tunnel_not_configured"));
    };
    if *app.closing.borrow() {
        return Err(invalid_request("closing"));
    }
    let registry = app.registry.lock().await;
    let caller_channel = caller.as_ref().map(|(_, channel)| *channel);
    if let Some((permission, channel)) = caller {
        if !registry.local.as_ref().is_some_and(|site| {
            matches!(site.mode, hosted::Mode::Tunnel)
                && Arc::ptr_eq(&site.permission, &permission)
                && !*permission.revoked.borrow()
                && site.domain.identity().0 == channel
                && runtime.site.is_some()
        }) {
            return Err((StatusCode::FORBIDDEN, Json(json!({"reason":"forbidden"}))));
        }
    }
    drop(registry);
    let server_key = server.clone();
    let record = app
        .sites_io(move |sites| sites.tunnel(&server_key))
        .await
        .map_err(operation_failure(SAVE_SETTINGS))?;
    if request.tunnel_server != *server
        || request.url.as_deref() != record.as_ref().and_then(Registration::origin)
        || (request.action == Action::Retry && matches!(record, Some(Registration::Paused)))
    {
        return Err((
            StatusCode::CONFLICT,
            Json(json!({"reason":"tunnel_changed"})),
        ));
    }
    if request.action == Action::Retry || (request.action == Action::Retire && record.as_ref().is_some_and(Registration::retiring)) {
        let wait = app.tunnel.view.borrow().as_ref()
            .and_then(|published| published.manual_at)
            .map_or(0, |at| remaining_ms(at, Instant::now()));
        if wait > 0 {
            return Err((StatusCode::TOO_MANY_REQUESTS, Json(json!({"reason":"rate_limited","retryAfterMs":wait}))));
        }
    }
    let committed = match (request.action, record) {
        (action @ (Action::Retire | Action::Replace), Some(mut record))
            if request.tunnel_join_key.is_none() && record.origin().is_some() =>
        {
            let previous = record.clone();
            let Registration::Owned { channel, intent, .. } = &mut record else {
                return Err(invalid_request("tunnel_action_unavailable"));
            };
            // The launcher owns offline registrations. A linked channel can retire only its own.
            if caller_channel.is_some_and(|id| id != *channel) {
                return Err((StatusCode::FORBIDDEN, Json(json!({"reason":"forbidden"}))));
            }
            if action == Action::Replace {
                let Some(site) = &runtime.site else {
                    return Err(invalid_request("tunnel_action_unavailable"));
                };
                if *intent != Intent::Keep || *channel != site.domain.identity().0 || site.draining.is_cancelled() {
                    return Err((StatusCode::CONFLICT, Json(json!({"reason":"tunnel_changed"}))));
                }
                *intent = Intent::Replace;
            } else if *intent == Intent::Keep {
                // Retrying an unconfirmed DELETE preserves its original purpose.
                *intent = Intent::Retire;
            }
            // Persist intent before taking down the tunnel. Never republish on restart.
            let server_key = server.clone();
            let next = record.clone();
            if !app.sites_io(move |sites| sites.update_tunnel(&server_key, &previous, &next))
                .await
                .map_err(operation_failure(SAVE_SETTINGS))?
            {
                return Err((StatusCode::CONFLICT, Json(json!({"reason":"tunnel_changed"}))));
            }
            runtime.stop().await;
            Some(record)
        }
        (Action::Retry, Some(record)) if runtime.site.is_some() && !record.retiring() => {
            // Another window or automatic recovery may have brought this address
            // back while Retry was in flight. Preserve its connected visitors.
            if runtime.site.as_ref().is_some_and(|site| record.still_published(&site.domain))
                && runtime.worker.as_ref().is_some_and(|worker| !worker.task.is_finished())
                && app.tunnel.view.borrow().as_ref().is_some_and(|view| view.status["state"] == "active")
            {
                return Ok(());
            }
            runtime.stop_worker().await;
            // A concurrent session may have recorded a registration or permanent rejection.
            None
        }
        (Action::Renew, record)
            if runtime.site.is_some() && !record.as_ref().is_some_and(Registration::retiring) =>
        {
            let channel = runtime.site.as_ref().unwrap().domain.identity().0;
            // Reject a stale URL-less `renew` while this channel already owns an unconfirmed
            // registration key (`origin: None`), so two tabs racing from `Paused` never discard
            // the first tab's in-flight key before the server replies.
            if matches!(
                record,
                Some(Registration::Owned {
                    channel: owned_channel,
                    origin: None,
                    ..
                }) if owned_channel == channel
            ) {
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({"reason":"tunnel_changed"})),
                ));
            }
            // Stop any running worker BEFORE replacing the stored key so an in-flight
            // registration cannot overwrite the fresh credential.
            let fresh = Registration::fresh(channel).map_err(operation_failure(SAVE_SETTINGS))?;
            runtime.stop().await;
            let server_key = server.clone();
            let next = fresh.clone();
            if let Err(error) = app.sites_io(move |sites| sites.set_tunnel(&server_key, &next)).await {
                // The old worker is gone. Neither active nor its automatic retry is still true.
                // Preserve offline and terminal rejections, especially a hidden foreign URL.
                if let Some(old @ Registration::Owned { channel: owner, .. }) = record.as_ref() {
                    let stopped = app.tunnel.view.borrow().as_ref().is_some_and(|view| {
                        matches!(view.status["state"].as_str(), Some("connecting" | "active"))
                            || view.retry_at.is_some()
                    });
                    if *owner == channel && stopped {
                        app.tunnel.publish(Some(old.describe(&server, "unavailable", Some("storage"))));
                    }
                }
                return Err(operation_failure(SAVE_SETTINGS)(error));
            }
            Some(fresh)
        }
        _ => return Err(invalid_request("tunnel_action_unavailable")),
    };
    let started = match &committed {
        Some(saved) => runtime.start_saved(app, request.tunnel_join_key, true, Some(saved.clone())).await,
        None => runtime.start(app, request.tunnel_join_key, true).await,
    };
    if let Err(error) = started {
        runtime.stop().await;
        if let Some(saved) = committed {
            app.tunnel.publish(Some(saved.describe(&server, "unavailable", Some("storage"))));
        } else {
            // The worker is stopped under the runtime lock. Publish the same
            // redacted transition as a failure after a committed change.
            let mut current = app.tunnel.view.borrow().clone();
            if let Some(view) = &mut current {
                view.status["state"] = json!("unavailable");
                view.status["reason"] = json!("storage");
                if let Some(status) = view.status.as_object_mut() { status.remove("check"); }
                view.retry_at = None;
                view.manual_at = None;
            }
            app.tunnel.update(current);
        }
        return Err(operation_failure(SAVE_SETTINGS)(error));
    }
    Ok(())
}

struct Session {
    app: Arc<App>,
    site: Site,
    server: String,
    record: Registration,
    stopped: watch::Receiver<bool>,
}

async fn check_fixed_address<F: std::future::Future<Output = Option<hosted::AddressCheck>>>(
    mut stopped: watch::Receiver<bool>,
    draining: &CancellationToken,
    mut probe: impl FnMut() -> F,
    mut publish: impl FnMut(hosted::AddressCheck),
) {
    use hosted::AddressCheck::Unverified;
    let check = async {
        let first = probe().await;
        publish(first.unwrap_or(Unverified));
        if first.is_some() {
            return;
        }
        // Only a connection that stays up for the stability window merits one more check.
        tokio::time::sleep(STABLE_CONNECTION).await;
        if let Ok(Some(result)) = tokio::time::timeout(super::EXTERNAL_OPEN_TIMEOUT, probe()).await {
            if result != Unverified {
                publish(result);
            }
        }
    };
    tokio::select! {
        biased;
        _ = crate::web::wait_flag(&mut stopped) => {}
        _ = draining.cancelled() => {}
        _ = check => {}
    }
}

impl Session {
    fn show(&self, state: &str, reason: Option<&str>) {
        self.app.tunnel.publish(Some(self.record.describe(&self.server, state, reason)));
    }

    async fn save(&self, record: &Registration) -> Result<()> {
        let server = self.server.clone();
        let record = record.clone();
        self.app
            .sites_io(move |sites| sites.set_tunnel(&server, &record))
            .await
    }

    /// Atomically transition the stored record to `Paused` inside one serialized `sites_io`
    /// turn ONLY if the current row still matches this session's `(server, channel, key)` and
    /// is NOT `retiring: true`.
    async fn pause_if_current(&self, channel: Uuid, key: &str) -> Result<bool> {
        #[cfg(test)]
        let barrier = self
            .app
            .tunnel
            .before_permanent_pause
            .lock()
            .unwrap()
            .take();
        #[cfg(test)]
        if let Some((entered, release)) = barrier {
            let _ = entered.send(());
            let _ = release.await;
        }
        let server = self.server.clone();
        let expected_key = key.to_owned();
        self.app
            .sites_io(move |sites| {
                let current = sites.tunnel(&server)?;
                let matches = matches!(
                    current,
                    Some(Registration::Owned {
                        channel: saved_channel,
                        key: ref saved_key,
                        intent: Intent::Keep,
                        ..
                    }) if saved_channel == channel && saved_key == &expected_key
                );
                if matches {
                    sites.set_tunnel(&server, &Registration::Paused)?;
                }
                Ok(matches)
            })
            .await
    }

    async fn run(&mut self, mut join_key: Option<String>) -> Result<()> {
        let Registration::Owned { channel, key, .. } = &self.record else {
            return Ok(());
        };
        let channel = *channel;
        let key = key.clone();
        let site = &self.site;
        if site.domain.identity().0 != channel {
            // A restored, different channel must never inherit another channel's public address.
            hosted::set_invitation(&self.app, &site.domain, Invitation::Unavailable).await?;
            self.show("unavailable", Some("credential"));
            return Ok(());
        }
        let mut delay = RECONNECT_INITIAL;
        let mut registered_attempt = None;
        while !*self.stopped.borrow() && !site.draining.is_cancelled() {
            let mut connected_at: Option<Instant> = None;
            let error = if let Some(origin) = self.record.origin().map(ToOwned::to_owned) {
                let (connected, ready) = tokio::sync::oneshot::channel();
                let attempt = registered_attempt.take().unwrap_or_else(|| protocol::TunnelAttempt::new(&self.server, &key));
                let tunnel = attempt.run(
                    &origin,
                    site.router.clone(),
                    move || {
                        let _ = connected.send(());
                    },
                    self.stopped.clone(),
                );
                tokio::pin!(tunnel);
                let outcome = tokio::select! {
                    biased;
                    result = &mut tunnel => result,
                    _ = site.draining.cancelled() => return Ok(()),
                    Ok(()) = ready => {
                        connected_at = Some(Instant::now());
                        hosted::set_invitation(&self.app, &site.domain, Invitation::Available(origin.clone())).await?;
                        self.show("active", None);
                        // The tunnel must serve the check itself. Poll it concurrently and
                        // drop the check when this session ends, even during a slow lookup.
                        tokio::select! {
                            biased;
                            result = &mut tunnel => result,
                            _ = check_fixed_address(
                                self.stopped.clone(),
                                &site.draining,
                                || hosted::channel_response(&origin, site.domain.address_check),
                                |check| {
                                    let mut active = self.record.describe(&self.server, "active", None);
                                    active["check"] = json!(check);
                                    self.app.tunnel.publish(Some(active));
                                },
                            ) => tunnel.await,
                        }
                    }
                };
                match outcome {
                    Ok(()) => break, // Runtime owns withdrawal across worker replacements.
                    Err(error) => error,
                }
            } else {
                let attempt = protocol::TunnelAttempt::new(&self.server, &key);
                let registration = tokio::select! {
                    _ = self.stopped.changed() => return Ok(()),
                    _ = site.draining.cancelled() => return Ok(()),
                    result = attempt.register(join_key.as_deref()) => result,
                };
                match registration {
                    Ok((registered, attempt)) => {
                        join_key = None;
                        let saved = Registration::Owned {
                            channel,
                            key: key.clone(),
                            origin: Some(registered.origin),
                            intent: Intent::Keep,
                        };
                        self.save(&saved).await?;
                        self.record = saved;
                        registered_attempt = Some(attempt);
                        self.show("connecting", None);
                        continue;
                    }
                    Err(error) => error,
                }
            };
            if matches!(error, TunnelError::Retired | TunnelError::CredentialInvalid) {
                // Once the server declares this channel retired or its credential invalid, perform
                // a conditional `sites_io` update before honoring `stopped`: a racing `detach()`
                // must never revive the dead address, while a racing `Action::Retire` that wrote
                // `retiring: true` must never be overwritten with `Paused`.
                match self.pause_if_current(channel, &key).await {
                    Ok(false) => return Ok(()),
                    Ok(true) => {}
                    // A local write error cannot turn a confirmed rejection into a
                    // transport failure with a copyable URL.
                    Err(_) => log::error!(target: "piik.app", "Failed to save the tunnel rejection"),
                }
                self.record = Registration::Paused;
                self.show("unavailable", Some(reason(&error)));
                hosted::set_invitation(&self.app, &site.domain, Invitation::Unavailable).await?;
                return Ok(());
            }
            if *self.stopped.borrow() || site.draining.is_cancelled() {
                return Ok(());
            }
            if connected_at.is_some_and(|at| at.elapsed() >= STABLE_CONNECTION) {
                delay = RECONNECT_INITIAL;
            }
            let transient = matches!(
                error,
                TunnelError::Transport(_)
                    | TunnelError::CapacityFull(_)
                    | TunnelError::RateLimited(_)
            );
            let manual_at = retry_after(&error);
            let retry_at = transient.then(|| {
                let local_at = Instant::now() + jittered_delay(delay);
                manual_at.map_or(local_at, |at| at.max(local_at))
            });
            self.app.tunnel.update(Some(Published {
                status: self.record.describe(&self.server, "unavailable", Some(reason(&error))),
                retry_at, manual_at,
            }));
            if !transient || !self.record.still_published(&site.domain) {
                let state = if transient { Invitation::Retrying } else { Invitation::Unavailable };
                hosted::set_invitation(&self.app, &site.domain, state).await?;
            }
            let Some(retry_at) = retry_at else { return Ok(()); };
            tokio::select! {
                _ = self.stopped.changed() => break,
                _ = site.draining.cancelled() => break,
                _ = sleep_until(retry_at) => {}
            }
            delay = delay.saturating_mul(2).min(RECONNECT_MAX);
            self.show("connecting", None);
        }
        Ok(())
    }
}

fn reason(error: &TunnelError) -> &'static str {
    match error {
        TunnelError::InvalidJoinKey => "join_key",
        TunnelError::CredentialInvalid => "credential",
        TunnelError::Retired => "retired",
        TunnelError::VersionRetired => "version_retired",
        TunnelError::Superseded => "superseded",
        TunnelError::RateLimited(_) => "rate_limited",
        TunnelError::CapacityFull(_) => "capacity",
        TunnelError::InvalidOrigin(_) => "invalid_origin",
        TunnelError::ProtocolRejected(_) => "rejected",
        TunnelError::Transport(_) => "transport",
    }
}
