//! The App owns the registration, even when its channel is stopped. Only a
//! connected session publishes an invitation or serves the channel router.
use super::{hosted, invalid_request, launcher, operation_failure, ApiResult, App, SAVE_SETTINGS};
use crate::{
    domain::{Domain, Invitation},
    tunnel_protocol::{self as protocol, TunnelError},
};
use anyhow::{ensure, Result};
use axum::{extract::State, http::StatusCode, Json, Router};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio::{
    sync::{watch, Mutex},
    task::JoinHandle,
    time::{sleep, Instant},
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

/// App-local durable tunnel registration record, decoupled from the v1 wire reply schema.
#[derive(Clone, Serialize, Deserialize)]
pub(super) enum Registration {
    // Remember the explicit stop across App restarts without retaining the key.
    Paused,
    Owned {
        channel: Uuid,
        key: String,
        #[serde(default)]
        origin: Option<String>,
        retiring: bool,
    },
}

impl Registration {
    fn validate(&self, server: &str) -> Result<()> {
        protocol::validate_control_origin(server)?;
        if let Self::Owned {
            key,
            origin,
            retiring,
            ..
        } = self
        {
            protocol::decode_channel_key(key)?;
            ensure!(!retiring || origin.is_some(), "missing tunnel address");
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

    fn retiring(&self) -> bool {
        matches!(self, Self::Owned { retiring: true, .. })
    }

    fn describe(&self, server: &str, state: &str, reason: Option<&str>) -> Value {
        let mut status = json!({"server":server, "state":state});
        if let Some(origin) = self.origin() {
            status["url"] = json!(origin);
        }
        if self.retiring() {
            status["retiring"] = json!(true);
        }
        if let Some(reason) = reason {
            status["reason"] = json!(reason);
        }
        status
    }
}

#[derive(Clone)]
struct Site {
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
            let Registration::Owned {
                ref key,
                origin: Some(_),
                retiring: true,
                ..
            } = record
            else {
                return;
            };
            let result = protocol::retire_channel(&target, key).await;
            let mut runtime = app.tunnel.runtime.lock().await;
            runtime.retirements.remove(&target);
            // Both `204 No Content` and explicit `401 problem+json (type: credential)` end the
            // local retiring state; generic 401/404/410, HTML error pages, or 5xx keep retiring.
            let failure = match result {
                Ok(()) | Err(TunnelError::CredentialInvalid) => {
                    let key = target.clone();
                    app.sites_io(move |sites| sites.set_tunnel(&key, &Registration::Paused))
                        .await
                        .err()
                        .map(|_| "transport")
                }
                Err(error) => Some(reason(&error)),
            };
            if runtime.server.as_ref() == Some(&target) {
                let view = match failure {
                    Some(reason) => Some(record.describe(&target, "unavailable", Some(reason))),
                    None if runtime.site.is_some() => {
                        Some(Registration::Paused.describe(&target, "offline", None))
                    }
                    None => None,
                };
                app.tunnel.view.send_replace(view);
            }
        });
        self.retirements.insert(server, task);
    }

    async fn start(&mut self, app: &Arc<App>, join_key: Option<String>, retry: bool) -> Result<()> {
        let Some(server) = &self.server else {
            return Ok(());
        };
        let server_key = server.clone();
        let mut saved = app.sites_io(move |sites| sites.tunnel(&server_key)).await?;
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
                app.tunnel
                    .view
                    .send_replace(Some(record.describe(server, "retiring", None)));
                self.retire(app, server.clone(), record);
                return Ok(());
            }
            (None, saved) => {
                app.tunnel.view.send_replace(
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
                app.tunnel
                    .view
                    .send_replace(Some(Registration::Paused.describe(server, "offline", None)));
                return Ok(());
            }
            (Some(site), None) => {
                let record = Registration::Owned {
                    channel: site.domain.identity().0,
                    key: protocol::generate_channel_key()?,
                    origin: None,
                    retiring: false,
                };
                // A lost registration response must recover the same address with the same key.
                let server_key = server.clone();
                let to_save = record.clone();
                app.sites_io(move |sites| sites.set_tunnel(&server_key, &to_save))
                    .await?;
                record
            }
            (Some(_), Some(record)) => record,
        };
        let site = self.site.clone().expect("running tunnel");
        hosted::set_invitation(app, &site.domain, Invitation::Preparing).await?;
        app.tunnel
            .view
            .send_replace(Some(record.describe(server, "connecting", None)));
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
                session.show("unavailable", Some("transport"));
            }
        });
        self.worker = Some(Worker { stop, task });
        Ok(())
    }
}

pub(super) struct Control {
    runtime: Mutex<Runtime>,
    view: watch::Sender<Option<Value>>,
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

impl Control {
    pub(super) fn subscribe(&self) -> watch::Receiver<Option<Value>> {
        self.view.subscribe()
    }

    pub(super) fn snapshot(&self) -> Option<Value> {
        self.view.borrow().clone()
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
        runtime.site = Some(Site { domain, router, draining });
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
            if let Some(current) = view.as_mut().and_then(Value::as_object_mut) {
                if current.contains_key("retiring") {
                    return;
                }
                if current.contains_key("url") {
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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Retry,
    Retire,
    Renew,
    #[serde(other)]
    Unknown,
}

pub(super) async fn change(State(app): State<Arc<App>>, Json(request): Json<Request>) -> ApiResult {
    submit(app.clone(), request, None).await?;
    launcher(State(app)).await
}

pub(super) async fn from_channel(
    app: Arc<App>,
    permission: Arc<super::Permission>,
    channel: Uuid,
    request: Request,
) -> Result<Value> {
    if request.is_unknown() {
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
    if request.is_unknown() {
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
    match (request.action, record) {
        (Action::Retire, Some(mut record))
            if request.tunnel_join_key.is_none() && record.origin().is_some() =>
        {
            if let Registration::Owned { retiring, .. } = &mut record {
                *retiring = true;
            }
            // Persist intent before taking down the tunnel. Never republish on restart.
            let server_key = server.clone();
            app.sites_io(move |sites| sites.set_tunnel(&server_key, &record))
                .await
                .map_err(operation_failure(SAVE_SETTINGS))?;
            runtime.stop().await;
        }
        (Action::Retry, Some(record)) if runtime.site.is_some() && !record.retiring() => {
            runtime.stop().await;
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
            runtime.stop().await;
            let fresh = Registration::Owned {
                channel,
                key: protocol::generate_channel_key().map_err(operation_failure(SAVE_SETTINGS))?,
                origin: None,
                retiring: false,
            };
            let server_key = server.clone();
            app.sites_io(move |sites| sites.set_tunnel(&server_key, &fresh))
                .await
                .map_err(operation_failure(SAVE_SETTINGS))?;
        }
        _ => return Err(invalid_request("tunnel_action_unavailable")),
    }
    runtime
        .start(app, request.tunnel_join_key, true)
        .await
        .map_err(operation_failure(SAVE_SETTINGS))?;
    Ok(())
}

struct Session {
    app: Arc<App>,
    site: Site,
    server: String,
    record: Registration,
    stopped: watch::Receiver<bool>,
}

impl Session {
    fn show(&self, state: &str, reason: Option<&str>) {
        self.app
            .tunnel
            .view
            .send_replace(Some(self.record.describe(&self.server, state, reason)));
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
                        retiring: false,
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
        while !*self.stopped.borrow() && !site.draining.is_cancelled() {
            let mut connected_at: Option<Instant> = None;
            let error = if let Some(origin) = self.record.origin().map(ToOwned::to_owned) {
                let (connected, ready) = tokio::sync::oneshot::channel();
                let tunnel = protocol::run_tunnel_session(
                    &self.server,
                    &key,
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
                            check = hosted::check_channel(&origin, site.domain.address_check) => {
                                let mut active = self.record.describe(&self.server, "active", None);
                                active["check"] = json!(check);
                                self.app.tunnel.view.send_replace(Some(active));
                                tunnel.await
                            }
                        }
                    }
                };
                match outcome {
                    Ok(()) => {
                        hosted::set_invitation(&self.app, &site.domain, Invitation::None).await?;
                        break;
                    }
                    Err(error) => error,
                }
            } else {
                let registration = tokio::select! {
                    _ = self.stopped.changed() => return Ok(()),
                    _ = site.draining.cancelled() => return Ok(()),
                    result = protocol::register_channel(&self.server, &key, join_key.as_deref()) => result,
                };
                match registration {
                    Ok(registered) => {
                        join_key = None;
                        let saved = Registration::Owned {
                            channel,
                            key: key.clone(),
                            origin: Some(registered.origin),
                            retiring: false,
                        };
                        self.save(&saved).await?;
                        self.record = saved;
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
                if !self.pause_if_current(channel, &key).await? {
                    return Ok(());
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
            self.show("unavailable", Some(reason(&error)));
            hosted::set_invitation(
                &self.app,
                &site.domain,
                if transient {
                    Invitation::Retrying
                } else {
                    Invitation::Unavailable
                },
            )
            .await?;
            if !transient {
                return Ok(());
            }
            let local_wait = jittered_delay(delay);
            let wait = match &error {
                TunnelError::RateLimited(retry_after) | TunnelError::CapacityFull(retry_after) => {
                    local_wait.max(retry_after.unwrap_or(Duration::ZERO))
                }
                _ => local_wait,
            };
            tokio::select! {
                _ = self.stopped.changed() => break,
                _ = sleep(wait) => {}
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
        TunnelError::ProtocolRejected(_) | TunnelError::Transport(_) => "transport",
    }
}
