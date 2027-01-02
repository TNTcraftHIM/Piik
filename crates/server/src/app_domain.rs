//! One App-owned domain, independent of launcher pages and approved remote sites.
#[path = "app_stun.rs"]
mod stun;

use super::{cloudflared, console::Console, stop_hosts, ApiResult, App, Permission};
use crate::{domain::{Domain, Invitation}, web};
use axum::{extract::State, http::StatusCode, Json};
use piik_core::wire::HostingMode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{future::pending, net::Ipv4Addr, num::NonZeroU16, sync::Arc};
use uuid::Uuid;
use tokio::{
    net::{TcpListener, UdpSocket},
    sync::{mpsc, oneshot, watch, Mutex},
    task::JoinHandle,
};

type Probe = Arc<dyn Fn(String, Option<Uuid>) -> futures_util::future::BoxFuture<'static, bool> + Send + Sync>;

const DEFAULT_SITE_PORT: u16 = 8787;
const DEFAULT_TUNNEL_SERVER: &str = include_str!("../../../src/shared/default-tunnel.txt");

#[derive(Clone)]
pub(super) struct Failure {
    reason: &'static str,
    detail: String,
    bind: Option<std::net::SocketAddrV4>,
}
impl Failure {
    fn new(reason: &'static str, detail: impl std::fmt::Display) -> Self {
        Self {
            reason,
            detail: detail.to_string(),
            bind: None,
        }
    }
    fn display_detail(&self) -> String {
        match self.bind {
            Some(bind) => format!("{bind}: {}", self.detail),
            None => self.detail.clone(),
        }
    }
    fn diagnostic(&self) -> Value {
        let mut value = json!({"state":"failed","reason":self.reason,"error":self.detail});
        if let Some(bind) = self.bind {
            value["bindAddress"] = json!(bind.ip());
            value["bindPort"] = json!(bind.port());
        }
        value
    }
    fn response(self) -> (StatusCode, Json<Value>) {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "reason": self.reason, "detail": self.display_detail() })),
        )
    }
}
#[derive(Clone)]
pub(super) enum Progress {
    Starting,
    Ready(Ready),
    Stopped,
    Failed(Failure),
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Ready {
    #[serde(skip)]
    launch_id: Uuid,
    target: String,
    #[serde(skip)]
    domain: Domain,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_certificate: Option<LocalCertificate>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalCertificate {
    origin: String,
    sha256_fingerprint: String,
}
impl Ready {
    fn new(target: String, https: Option<&web::LanHttps>, domain: Domain) -> Self {
        Self {
            launch_id: Uuid::new_v4(),
            target,
            domain,
            local_certificate: https.map(|https| LocalCertificate {
                origin: https.origin().to_owned(),
                sha256_fingerprint: https.fingerprint(),
            }),
        }
    }
    fn owner_url(&self, ticket: String) -> String {
        format!("{}&launch={ticket}", self.target)
    }

    fn describe(&self, state: &mut Value) {
        state["launchId"] = json!(self.launch_id);
        state["target"] = json!(self.target);
        if let Some(certificate) = &self.local_certificate {
            state["localCertificate"] = json!(certificate);
        }
    }
}
/// What the launcher sends to a site that is running about its temporary public address.
enum AddressRequest {
    Retry,
    /// The person asks for another one.
    Replace,
    Cancel,
    /// What asking an address by its public name found.
    Checked { origin: String, reachable: bool },
    #[cfg(test)]
    Panic,
}
/// A request, and where the site says that it has taken it.
type Asked = (AddressRequest, oneshot::Sender<()>);

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum AddressAction {
    Retry,
    Check,
    Replace,
    Cancel,
    #[serde(other)]
    Unknown,
}

#[derive(Clone)]
pub(super) struct AddressControl {
    address: watch::Receiver<Option<cloudflared::Address>>,
    requests: mpsc::Sender<Asked>,
    probe: Probe,
}

impl AddressControl {
    pub(super) fn snapshot(&mut self) -> Option<Value> {
        self.address.borrow_and_update().as_ref().map(address_value)
    }

    pub(super) async fn changed(&mut self) -> Result<(), watch::error::RecvError> {
        self.address.changed().await
    }

    pub(super) async fn request(self, action: AddressAction) -> ApiResult {
        let request = match action {
            AddressAction::Check => {
                let origin = self.address.borrow().as_ref().and_then(cloudflared::Address::origin).map(str::to_owned);
                let Some(origin) = origin else {
                    return Err(no_public_address());
                };
                let reachable = (self.probe)(origin.clone(), None).await;
                ask(self.requests, AddressRequest::Checked { origin: origin.clone(), reachable }).await?;
                return Ok(Json(json!({"origin":origin, "reachable":reachable})));
            }
            AddressAction::Retry => AddressRequest::Retry,
            AddressAction::Replace => AddressRequest::Replace,
            AddressAction::Cancel => AddressRequest::Cancel,
            AddressAction::Unknown => return Err(super::invalid_request("unsupported")),
        };
        if self.address.borrow().is_none() {
            return Err(no_temporary_address());
        }
        ask(self.requests, request).await?;
        Ok(Json(json!({"asked":true})))
    }
}

pub(super) struct Launch {
    fixed: bool,
    progress: watch::Receiver<Progress>,
    stop: watch::Sender<bool>,
    /// The carrier's state, for a site published at a temporary address. The address itself is
    /// the site's, and is read there.
    control: AddressControl,
    task: JoinHandle<()>,
}
impl Launch {
    pub async fn close(self) -> bool {
        self.stop.send_replace(true);
        if let Err(error) = self.task.await {
            log::error!(target: "piik.app", "App channel task ended: {error}");
            return false;
        }
        matches!(*self.progress.borrow(), Progress::Stopped)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    Local,
    Link,
    External,
    Tunnel,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Request {
    mode: Mode,
    // A launch override; persisted startup follows Sites::domain_port.
    #[serde(skip_serializing)]
    port: Option<NonZeroU16>,
    lan_address: Option<String>,
    language: Option<String>,
    public_origin: Option<String>,
    tunnel_server: Option<String>,
    #[serde(skip_serializing)]
    tunnel_join_key: Option<String>,
}

/// An explicit choice for Link. A fixed tunnel already carries its own server address.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum LinkProvider {
    Cloudflare,
}

/// How this device's own site is published, as it last started: the one record the launch form
/// opens from and a start with the App reads. An address is kept through a start in another mode,
/// so that choosing its mode again finds it. The port and the language of the console are other
/// facts with their own records, `Sites::domain_port` and `Sites::console_language`.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Publication {
    #[serde(deserialize_with = "publication_mode")]
    pub mode: Mode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    link_provider: Option<LinkProvider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "relayServer")]
    pub tunnel_server: Option<String>,
}

// Only saved publications predate the rename. Launcher requests use the current mode.
fn publication_mode<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Mode, D::Error> {
    use serde::de::IntoDeserializer;
    let mode = String::deserialize(input)?;
    if mode == "relay" {
        Ok(Mode::Tunnel)
    } else {
        Mode::deserialize(mode.into_deserializer())
    }
}

impl Publication {
    /// Old automatic starts stored only Link, even before a provider could be chosen.
    /// A remembered tunnel server on a Link record means someone switched back.
    /// Resolve once on read for the launcher, reopen and startup. Only a start writes it back.
    pub(super) fn resolved(mut self) -> Self {
        if matches!(self.mode, Mode::Link) && self.link_provider.is_none() && self.tunnel_server.is_none() {
            self.mode = Mode::Tunnel;
            self.tunnel_server = Some(DEFAULT_TUNNEL_SERVER.trim().to_owned());
        }
        self
    }

    /// The record after a start by `request`: what the request names replaces, what it leaves
    /// out stays as it was.
    pub fn started(previous: Option<Self>, request: &Request) -> Self {
        let (lan_address, public_origin, tunnel_server) = previous
            .map(|record| (record.lan_address, record.public_origin, record.tunnel_server))
            .unwrap_or_default();
        Self {
            mode: request.mode.clone(),
            link_provider: matches!(request.mode, Mode::Link).then_some(LinkProvider::Cloudflare),
            lan_address: request.lan_address.clone().or(lan_address),
            public_origin: request.public_origin.clone().or(public_origin),
            tunnel_server: request.tunnel_server.clone().or(tunnel_server),
        }
    }
    /// The start this record asks for, in the language the console last spoke: only what its
    /// mode uses.
    pub fn request(&self, language: Option<String>) -> Request {
        Request {
            mode: self.mode.clone(),
            port: None,
            lan_address: matches!(self.mode, Mode::Local)
                .then(|| self.lan_address.clone())
                .flatten(),
            language,
            public_origin: matches!(self.mode, Mode::External)
                .then(|| self.public_origin.clone())
                .flatten(),
            tunnel_server: matches!(self.mode, Mode::Tunnel)
                .then(|| self.tunnel_server.clone())
                .flatten(),
            tunnel_join_key: None,
        }
    }
}

impl Request {
    pub(super) fn validate(&self) -> anyhow::Result<()> {
        if matches!(self.mode, Mode::Tunnel) {
            let server = self.tunnel_server.as_deref()
                .ok_or_else(|| anyhow::anyhow!("tunnel_server_required"))?;
            crate::tunnel_protocol::validate_control_origin(server)?;
        } else if self.tunnel_server.is_some() || self.tunnel_join_key.is_some() {
            anyhow::bail!("tunnel_requires_tunnel_mode");
        }
        match (&self.mode, &self.public_origin) {
            (Mode::External, Some(origin)) => {
                web::origin(origin)?;
                anyhow::ensure!(
                    origin.starts_with("https://"),
                    "public_origin_requires_https"
                );
            }
            (Mode::External, None) => anyhow::bail!("public_origin_required"),
            (_, Some(_)) => anyhow::bail!("public_origin_requires_external_mode"),
            _ => {}
        }
        Ok(())
    }
}

pub(super) async fn describe_network(app: &App, state: &mut Value) -> anyhow::Result<()> {
    let port = app
        .sites_io(|sites| sites.domain_port())
        .await?
        .map_or(DEFAULT_SITE_PORT, NonZeroU16::get);
    state["sitePort"] = json!(port);
    state["siteAddress"] = json!(web::listener_origin((Ipv4Addr::LOCALHOST, port).into(), false));
    let addresses = web::lan_addresses().unwrap_or_else(|error| {
        log::warn!(target: "piik.app", "App LAN discovery failed: {error:#}");
        Vec::new()
    });
    let selected = addresses.first().map(|entry| entry.address.as_str()).unwrap_or("");
    state["lan"] = json!({ "addresses": addresses, "selected": selected });
    Ok(())
}

pub(super) fn describe_launch(launch: Option<&Launch>, state: &mut Value) {
    if let Some(launch) = launch {
        match &*launch.progress.borrow() {
            Progress::Starting => state["starting"] = json!(true),
            Progress::Ready(ready) => ready.describe(state),
            Progress::Stopped => return,
            Progress::Failed(failure) => {
                state["reason"] = json!(failure.reason);
                state["detail"] = json!(failure.display_detail());
                if let Some(bind) = failure.bind {
                    state["failedPort"] = json!(bind.port());
                }
            }
        }
        // A temporary public address can be on its way, there, or gone while its site runs.
        if let Some(address) = &*launch.control.address.borrow() {
            state["invitation"] = address_value(address);
        }
    }
}

#[cfg(test)]
async fn describe(app: &App, state: &mut Value) -> anyhow::Result<()> {
    describe_network(app, state).await?;
    describe_launch(app.launch.lock().await.as_ref(), state);
    Ok(())
}

fn address_value(address: &cloudflared::Address) -> Value {
    match address {
        cloudflared::Address::Published { origin, reachable } =>
            json!({"state":"published", "origin":origin, "reachable":reachable}),
        cloudflared::Address::Acquiring { attempt } => json!({"state":"acquiring", "attempt":attempt}),
        cloudflared::Address::Waiting { attempt, failure, retry_at, manual_at } => json!({
            "state":"acquiring",
            "attempt":attempt,
            "lastFailure":address_failure(*failure),
            "retryAfterMs":retry_at.saturating_duration_since(tokio::time::Instant::now()).as_millis(),
            "manualRetryAfterMs":manual_at.map_or(0, |at| at.saturating_duration_since(tokio::time::Instant::now())
                .as_nanos().div_ceil(1_000_000)),
        }),
        cloudflared::Address::Unavailable(ended) => {
            let mut state = address_failure(*ended);
            state["state"] = json!("unavailable");
            state
        }
    }
}

// A console taking over from a window or the full screen missed the last address notification.
pub(super) async fn show_current(app: &App, console: &Console) {
    let registry = app.registry.lock().await;
    let Some(site) = &registry.local else { return };
    let local = site.origin.clone();
    let fixed = matches!(site.mode, Mode::Tunnel);
    let invitation = site.invitation();
    let temporary = site.address.as_ref().and_then(|control| control.address.borrow().clone());
    let tunnel = if fixed { app.tunnel.snapshot() } else { None };
    drop(registry);

    console.ready(&local, invitation.as_deref().filter(|_| !fixed && temporary.is_none()), fixed);
    if let Some(address) = temporary {
        console.invitation(&address);
        if matches!(address, cloudflared::Address::Published { reachable: Some(false), .. }) {
            console.invitation_unanswered();
        }
    }
    if let Some(view) = tunnel {
        console.tunnel(&view, invitation.as_deref());
    }
}

pub(super) async fn diagnostic_state(app: &App) -> Value {
    let guard = app.launch.lock().await;
    let Some(launch) = guard.as_ref() else { return json!({"state":"idle"}) };
    let mut status = match &*launch.progress.borrow() {
        Progress::Starting => json!({"state":"starting"}),
        Progress::Ready(_) => json!({"state":"ready"}),
        Progress::Stopped => return json!({"state":"idle"}),
        Progress::Failed(failure) => failure.diagnostic(),
    };
    if let Some(address) = launch.control.address.borrow().as_ref() {
        status["invitation"] = address_value(address);
    }
    if launch.fixed && status["state"] == "ready" {
        if let Some(view) = app.tunnel.snapshot() {
            status["tunnel"] = super::tunnel::diagnostic(&view);
        }
    }
    status
}

/// Every request the launcher makes of this device's own site: one list for the App and its tests.
pub(super) fn routes() -> axum::Router<Arc<App>> {
    use axum::routing::post;
    axum::Router::new()
        .route("/api/app-launcher/launch", post(launch))
        .route("/api/app-launcher/stop", post(stop_site))
        .route("/api/app-launcher/restart", post(restart_site))
        .route("/api/app-launcher/reopen", post(reopen))
        .route("/api/app-launcher/owner-entry", post(owner_entry))
        .route("/api/app-launcher/address/replace", post(replace_address))
        .route("/api/app-launcher/address/retry", post(retry_address))
        .route("/api/app-launcher/address/cancel", post(cancel_address))
        .route("/api/app-launcher/address/check", post(check_address))
}

fn no_temporary_address() -> (StatusCode, Json<Value>) {
    (StatusCode::CONFLICT, Json(json!({"detail":"No channel with a temporary public address is running"})))
}

fn no_public_address() -> (StatusCode, Json<Value>) {
    (StatusCode::CONFLICT, Json(json!({"detail":"No public address to check"})))
}

/// Hands the running site a request and answers when the site has taken it, so the state read
/// next is the state after it. A site that ended meanwhile has taken nothing.
async fn ask(
    requests: mpsc::Sender<Asked>,
    request: AddressRequest,
) -> Result<(), (StatusCode, Json<Value>)> {
    let (taken, done) = oneshot::channel();
    requests.send((request, taken)).await.map_err(|_| no_temporary_address())?;
    done.await.map_err(|_| no_temporary_address())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddressSelection {
    // Older launchers sent an empty object.
    launch_id: Option<Uuid>,
}

async fn retry_address(State(app): State<Arc<App>>, Json(selection): Json<AddressSelection>) -> ApiResult {
    launcher_address(&app, selection.launch_id, AddressAction::Retry).await
}

/// Replacing a working address also ends the visits that used it.
async fn replace_address(State(app): State<Arc<App>>, Json(selection): Json<AddressSelection>) -> ApiResult {
    launcher_address(&app, selection.launch_id, AddressAction::Replace).await
}

async fn cancel_address(State(app): State<Arc<App>>, Json(selection): Json<AddressSelection>) -> ApiResult {
    launcher_address(&app, selection.launch_id, AddressAction::Cancel).await
}

async fn launcher_address(app: &App, launch_id: Option<Uuid>, action: AddressAction) -> ApiResult {
    let control = app.launch.lock().await.as_ref()
        .filter(|launch| launch_id.is_none_or(|id| {
            matches!(&*launch.progress.borrow(), Progress::Ready(ready) if ready.launch_id == id)
        }))
        .map(|launch| launch.control.clone())
        .ok_or_else(|| match action {
            AddressAction::Check => no_public_address(),
            _ => no_temporary_address(),
        })?;
    control.request(action).await
}

/// The person's own address and its channel's challenge, while the launch asked about runs with it.
async fn own_address(app: &App, launch_id: Option<Uuid>) -> Option<(String, Uuid)> {
    let running = app.launch.lock().await.as_ref().and_then(|launch| match &*launch.progress.borrow() {
        Progress::Ready(ready) if launch_id.is_none_or(|id| ready.launch_id == id) => Some(ready.domain.address_check),
        _ => None,
    })?;
    app.registry.lock().await.local.as_ref()
        .filter(|site| matches!(site.mode, Mode::External) && site.domain.address_check == running)
        .and_then(|site| Some((site.invitation()?, running)))
}

/// Whether the public address answers from this computer. It is a report: a failure here can be
/// this computer's own name service or proxy, so nothing is closed or replaced because of it.
/// The person's own address has no carrier to keep the finding: the launcher asks for it when it opens.
async fn check_address(State(app): State<Arc<App>>, Json(selection): Json<AddressSelection>) -> ApiResult {
    let Some(own) = own_address(&app, selection.launch_id).await else {
        return launcher_address(&app, selection.launch_id, AddressAction::Check).await;
    };
    let check = check_channel(&own.0, own.1).await;
    // The site can answer slowly. By then another launch may use the same address.
    if own_address(&app, selection.launch_id).await.as_ref() != Some(&own) {
        return Err(no_public_address());
    }
    Ok(Json(json!({"origin":own.0, "check":check})))
}

pub(super) enum ChannelAddress {
    Temporary(AddressControl),
    Tunnel(watch::Receiver<Option<super::tunnel::Published>>),
}

impl ChannelAddress {
    pub(super) fn event(&mut self, closed: bool) -> super::ControlEvent {
        match self {
            Self::Temporary(control) => super::ControlEvent::TemporaryAddress {
                address: if closed { None } else { control.snapshot() },
            },
            Self::Tunnel(view) => {
                let mut address = if closed { None } else {
                    view.borrow_and_update().as_ref().map(super::tunnel::Published::snapshot)
                };
                // An offline registration belonging to another channel is managed only
                // in the launcher. This channel cannot act on it, even without its URL.
                if address.as_ref().is_some_and(|v| v["reason"] == "different_channel") {
                    address = None;
                }
                // A pending retirement can outlive its channel. Only the launcher needs
                // the old URL to retry it, so keep that URL in the original snapshot.
                if let Some(fields) = address.as_mut().and_then(Value::as_object_mut) {
                    if fields.get("retiring").and_then(Value::as_bool) == Some(true) {
                        fields.remove("url");
                    }
                }
                super::ControlEvent::TunnelAddress { address }
            }
        }
    }

    pub(super) async fn changed(&mut self) -> Result<(), watch::error::RecvError> {
        match self {
            Self::Temporary(control) => control.changed().await,
            Self::Tunnel(view) => view.changed().await,
        }
    }
}

pub(super) async fn channel_address(app: &App, site: &str, channel: Uuid) -> Option<ChannelAddress> {
    let registry = app.registry.lock().await;
    if !registry.can_manage_site_address(site) {
        return None;
    }
    let local = registry.local.as_ref()?;
    if local.domain.identity().0 != channel {
        return None;
    }
    match local.mode {
        Mode::Tunnel => Some(ChannelAddress::Tunnel(app.tunnel.subscribe())),
        _ => local.address.clone().map(ChannelAddress::Temporary),
    }
}

fn address_failure(ended: cloudflared::Ended) -> Value {
    let mut failure = json!({"reason":ended.reason, "status":ended.status});
    if let Some(provider) = ended.provider() { failure["provider"] = provider; }
    failure
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum AddressCheck {
    Verified,
    DifferentChannel,
    Unverified,
}

/// Only this listener acknowledges its challenge with 204. Another Piik responds
/// with the ordinary marker. A proxy without loopback can give neither answer.
pub(super) async fn check_channel(origin: &str, expected: Uuid) -> AddressCheck {
    channel_response(origin, expected).await.unwrap_or(AddressCheck::Unverified)
}

// None means no HTTP response. A different site, refusal or rate limit is
// already an answer and must not trigger a second request.
pub(super) async fn channel_response(origin: &str, expected: Uuid) -> Option<AddressCheck> {
    let Ok(mut target) = super::health_target(origin) else {
        return Some(AddressCheck::Unverified);
    };
    target.set_query(Some(&format!("piik-check={expected}")));
    let response = super::probe_site(target).await.ok()?;
    Some(if response.status() == StatusCode::NO_CONTENT {
        AddressCheck::Verified
    } else if super::verify_marker(response).await.is_ok() {
        AddressCheck::DifferentChannel
    } else {
        AddressCheck::Unverified
    })
}

fn public_probe() -> Probe {
    Arc::new(|origin, expected| Box::pin(async move {
        let Some(expected) = expected else { return super::verify_site(&origin).await.is_ok() };
        let check = check_channel(&origin, expected);
        !matches!(tokio::time::timeout(std::time::Duration::from_secs(2), check).await, Ok(AddressCheck::DifferentChannel))
    }))
}

pub(super) async fn set_invitation(
    app: &App,
    domain: &Domain,
    invitation: Invitation,
) -> anyhow::Result<()> {
    let previous = domain.invitation_origin();
    domain.set_invitation(invitation)?;
    if previous != domain.invitation_origin() {
        if let Some(retired) = &previous {
            let channel = domain.identity().0;
            let hosts = app.registry.lock().await
                .stop_matching_hosts(|(site, id, _)| site == retired && *id == channel);
            for (key, task) in hosts {
                app.join_host(&key, task).await;
            }
        }
    }
    Ok(())
}

/// The carrier's state changed. The site is told where it is reached now, which is the one place
/// that is kept; what this App hosted for pages of an address that went is retired; the launcher
/// and the terminal are told.
async fn publish(
    app: &App,
    domain: &Domain,
    console: &Console,
    state: &watch::Sender<Option<cloudflared::Address>>,
    address: cloudflared::Address,
) {
    let previous = domain.invitation_origin();
    let invitation = match &address {
        cloudflared::Address::Published { origin, .. } => Invitation::Available(origin.clone()),
        cloudflared::Address::Acquiring { attempt: 1 } => Invitation::Preparing,
        cloudflared::Address::Acquiring { .. } | cloudflared::Address::Waiting { .. } => Invitation::Retrying,
        cloudflared::Address::Unavailable(_) => Invitation::Unavailable,
    };
    if let Err(error) = set_invitation(app, domain, invitation).await {
        log::warn!(target: "piik.app", "App public address: {error:#}");
    }
    // The interactive terminal renders this same state with its prompt.
    if !app.terminal_active() {
        let shown = state.borrow();
        let said = shown.as_ref().map(|shown| std::mem::discriminant(shown))
            == Some(std::mem::discriminant(&address)) && previous.as_deref() == address.origin();
        if !said {
            console.invitation(&address);
        } else if matches!(&address, cloudflared::Address::Published { reachable: Some(false), .. })
            && matches!(shown.as_ref(), Some(cloudflared::Address::Published { reachable: None, .. }))
        {
            console.invitation_unanswered();
        }
    }
    log::info!(target: "piik.app", "{}", json!({"event":"public_address","addressState":address_value(&address)}));
    state.send_replace(Some(address));
}

pub(super) async fn owner_entry(State(app): State<Arc<App>>) -> ApiResult {
    owner_target(&app).await.map(|target| Json(json!({ "target": target })))
}

pub(super) async fn owner_target(app: &App) -> Result<String, (StatusCode, Json<Value>)> {
    let launch = app.launch.lock().await;
    let ready = launch.as_ref().map(|launch| launch.progress.borrow());
    let Some(Progress::Ready(ready)) = ready.as_deref() else {
        return Err((StatusCode::CONFLICT, Json(json!({"detail":"Channel is not ready"}))));
    };
    Ok(ready.owner_url(ready.domain.launch_ticket()))
}

// The terminal's last frame can outlive a restart. Never queue a key behind retirement.
pub(super) fn terminal_target(app: &App, displayed: Uuid) -> Option<String> {
    let current = app.launch.try_lock().ok()?;
    let progress = current.as_ref()?.progress.borrow();
    let Progress::Ready(ready) = &*progress else { return None };
    if ready.launch_id != displayed || *app.closing.borrow() {
        return None;
    }
    Some(ready.owner_url(ready.domain.try_launch_ticket()?))
}

pub(super) async fn launch(State(app): State<Arc<App>>, Json(request): Json<Request>) -> ApiResult {
    started(begin(&app, request).await?).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StopSite {
    launch_id: Uuid,
}

async fn stop_current(app: &App, current: &mut Option<Launch>, id: Uuid) -> Result<(), (StatusCode, Json<Value>)> {
    if *app.closing.borrow() || !current.as_ref().is_some_and(|launch| {
        matches!(&*launch.progress.borrow(), Progress::Ready(ready) if ready.launch_id == id)
    }) {
        return Err((StatusCode::CONFLICT, Json(json!({"reason":"launch_changed"}))));
    }
    if !current.take().unwrap().close().await {
        return Err(Failure::new("local-server", "Could not stop the local service").response());
    }
    Ok(())
}

async fn stop_site(State(app): State<Arc<App>>, Json(request): Json<StopSite>) -> ApiResult {
    // Keep the launch slot locked through retirement even if the launcher tab closes.
    tokio::spawn(async move {
        let mut current = app.launch.lock().await;
        stop_current(&app, &mut current, request.launch_id).await?;
        Ok(Json(json!({"stopped":true})))
    }).await.map_err(|error| Failure::new("local-server", error).response())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestartSite {
    launch_id: Uuid,
    request: Request,
}

async fn restart_site(State(app): State<Arc<App>>, Json(restart): Json<RestartSite>) -> ApiResult {
    // The App owns retirement and replacement together, even if the requester goes away.
    let progress = tokio::spawn(async move {
        begin_with_probe(&app, restart.request, public_probe(), Some(restart.launch_id)).await
    }).await.map_err(|error| Failure::new("local-server", error).response())??;
    started(progress).await
}

/// Starts this device's site as it last started. The record is the App's, so the App builds the
/// start from it and the page that asks names nothing: a draft left in a form cannot change it.
pub(super) async fn reopen(State(app): State<Arc<App>>) -> ApiResult {
    match begin_published(&app).await? {
        Some(progress) => started(progress).await,
        None => Err(Failure::new("configuration", "This channel has not been started before").response()),
    }
}

/// The start the record asks for, in the language the console last spoke. A site that has never
/// started has no record and so nothing to begin.
pub(super) async fn begin_published(
    app: &Arc<App>,
) -> Result<Option<watch::Receiver<Progress>>, (StatusCode, Json<Value>)> {
    let saved = app
        .sites_io(|sites| Ok((sites.publication()?, sites.console_language()?)))
        .await;
    match saved.map_err(|error| Failure::new("configuration", error).response())? {
        (Some(publication), language) => begin(app, publication.request(language)).await.map(Some),
        (None, _) => Ok(None),
    }
}

async fn started(mut progress: watch::Receiver<Progress>) -> ApiResult {
    // The App owns startup. Closing this HTTP request only stops this wait.
    loop {
        match progress.borrow().clone() {
            Progress::Ready(ready) => return Ok(Json(json!(ready))),
            Progress::Stopped => return Err((StatusCode::CONFLICT, Json(json!({"reason":"launch_changed"})))),
            Progress::Failed(failure) => return Err(failure.response()),
            Progress::Starting => {}
        }
        if progress.changed().await.is_err() {
            return Err(Failure::new("local-server", "The local service stopped").response());
        }
    }
}

pub(super) async fn begin(
    app: &Arc<App>,
    request: Request,
) -> Result<watch::Receiver<Progress>, (StatusCode, Json<Value>)> {
    begin_with_probe(app, request, public_probe(), None).await
}

/// `begin`, with the way a public address is asked for given by the caller.
async fn begin_with_probe(
    app: &Arc<App>,
    request: Request,
    probe: Probe,
    replace: Option<Uuid>,
) -> Result<watch::Receiver<Progress>, (StatusCode, Json<Value>)> {
    request.validate().map_err(|error| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"reason":"configuration", "detail":error.to_string()})),
        )
    })?;
    let mut current = app.launch.lock().await;
    if let Some(id) = replace {
        // Keep this guard until the new launch occupies the slot.
        stop_current(app, &mut current, id).await?;
    }
    if *app.closing.borrow() {
        return Err(Failure::new("local-server", "Piik App is closing").response());
    }
    if current.as_ref().is_some_and(|launch| {
        launch.task.is_finished() || matches!(*launch.progress.borrow(), Progress::Failed(_))
    }) {
        current.take().unwrap().close().await;
    }
    if current.is_none() {
        let (progress, receiver) = watch::channel(Progress::Starting);
        let progress = Arc::new(progress);
        let (stop, stopped) = watch::channel(false);
        let (address_requests, requests) = mpsc::channel(4);
        let (address_state, address) = watch::channel(None);
        let address_state = Arc::new(address_state);
        let control = AddressControl { address, requests: address_requests, probe };
        let console = Arc::new(Console::new(request.language.as_deref()));
        let site = Arc::new(Mutex::new(None));
        let mode = request.mode.clone();
        let owner = app.clone();
        let fixed = matches!(mode, Mode::Tunnel);
        let task = supervise_launch(
            owner.clone(),
            mode,
            console.clone(),
            address_state.clone(),
            progress.clone(),
            site.clone(),
            run(
                owner,
                request,
                stopped,
                (requests, address_state, control.clone()),
                progress,
                console,
                site,
            ),
        );
        *current = Some(Launch {
            fixed,
            progress: receiver,
            stop,
            control,
            task,
        });
    }
    Ok(current.as_ref().unwrap().progress.clone())
}

struct OwnedSite {
    domain: Domain,
    permission: Arc<Permission>,
    stop_domain: watch::Sender<bool>,
    service: JoinHandle<anyhow::Result<()>>,
    link: Option<cloudflared::Link>,
}

async fn save_cooldown(app: &App, before: Option<cloudflared::Cooldown>, after: Option<cloudflared::Cooldown>) {
    if before == after { return; }
    if let Err(error) = app
        .sites_io(move |sites| sites.set_tunnel_cooldown(after))
        .await
    {
        log::warn!(target: "piik.app", "Failed to save temporary address cooldown: {error:#}");
    }
}

async fn retire_site(
    app: &App,
    site: &Mutex<Option<OwnedSite>>,
    address_state: &watch::Sender<Option<cloudflared::Address>>,
    mode: &Mode,
) -> Result<(), Failure> {
    let owned = site.lock().await.take();
    let Some(owned) = owned else {
        address_state.send_replace(None);
        return Ok(());
    };
    if matches!(mode, Mode::Tunnel) {
        app.tunnel.begin_drain().await;
    }
    // Retire this origin's Native hosts while their domain can still acknowledge Leave.
    let hosts = {
        let mut registry = app.registry.lock().await;
        if registry
            .local
            .as_ref()
            .is_some_and(|local| Arc::ptr_eq(&local.permission, &owned.permission))
        {
            if matches!(mode, Mode::Local) {
                if let Some(origin) = owned.domain.invitation_origin() {
                    app.trust.forget(&origin);
                }
            }
            registry.local = None;
        }
        owned.permission.revoked.send_replace(true);
        registry
            .take_domain_hosts(&owned.domain)
            .map(|(_, host)| host)
            .collect()
    };
    stop_hosts(hosts).await;
    log::info!(target: "piik.app", "{}", json!({"event":"site_retiring","mode":mode}));
    owned.stop_domain.send_replace(true);
    let domain_result = owned.service.await;
    if matches!(mode, Mode::Tunnel) {
        app.tunnel.detach().await;
    }
    address_state.send_replace(None);
    if let Some(link) = owned.link {
        let before = link.cooldown();
        save_cooldown(app, before, link.close().await).await;
    }
    domain_result
        .map_err(|error| Failure::new("local-server", error))?
        .map_err(|error| Failure::new("local-server", error))?;
    Ok(())
}

/// Supervises the inner launch task so normal exit, startup failure, and panics share one retirement path.
fn supervise_launch<F>(
    owner: Arc<App>,
    mode: Mode,
    console: Arc<Console>,
    address_state: Arc<watch::Sender<Option<cloudflared::Address>>>,
    progress: Arc<watch::Sender<Progress>>,
    site: Arc<Mutex<Option<OwnedSite>>>,
    inner: F,
) -> JoinHandle<()>
where
    F: std::future::Future<Output = Result<(), Failure>> + Send + 'static,
{
    tokio::spawn(async move {
        log::info!(target: "piik.app", "{}", json!({"event":"site_starting","mode":mode}));
        if !owner.terminal_active() {
            console.starting(!matches!(mode, Mode::Local));
        }
        let port = owner.port;
        let inner_result = tokio::spawn(inner).await;
        // On unexpected exit no stop handler owns the launch lock. Withdraw the old
        // target before joining hosts, but publish the failure only after teardown.
        if !matches!(&inner_result, Ok(Ok(()))) && matches!(*progress.borrow(), Progress::Ready(_)) {
            progress.send_replace(Progress::Stopped);
        }
        let retired = retire_site(&owner, &site, &address_state, &mode).await;
        let failure = match inner_result {
            Ok(Ok(())) => retired.err(),
            Ok(Err(failure)) => Some(retired.err().unwrap_or(failure)),
            Err(error) => {
                log::error!(target: "piik.app", "App channel task ended unexpectedly: {error}");
                Some(Failure::new("local-server", error))
            }
        };
        if let Some(failure) = failure {
            log::error!(target: "piik.app", "{}", failure.diagnostic());
            if !owner.terminal_active() {
                eprintln!("App startup {}: {}", failure.reason, failure.display_detail());
                console.failed(port);
            }
            progress.send_replace(Progress::Failed(failure));
        } else {
            // Outstanding start waiters must release the old Domain and cannot return its target.
            progress.send_replace(Progress::Stopped);
        }
    })
}

fn app_asset_base(setting: Result<String, std::env::VarError>) -> Result<Option<web::AssetBase>, Failure> {
    match setting {
        Ok(value) => web::parse_asset_base(&value).map_err(|error| Failure::new("configuration", error)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(_) => Err(Failure::new("configuration", "PIIK_ASSET_BASE must be valid Unicode")),
    }
}

async fn run(
    app: Arc<App>,
    mut request: Request,
    mut stopped: watch::Receiver<bool>,
    (mut address_requests, address_state, control): (
        mpsc::Receiver<Asked>,
        Arc<watch::Sender<Option<cloudflared::Address>>>,
        AddressControl,
    ),
    progress: Arc<watch::Sender<Progress>>,
    console: Arc<Console>,
    site: Arc<Mutex<Option<OwnedSite>>>,
) -> Result<(), Failure> {
    let asset_base = app_asset_base(std::env::var("PIIK_ASSET_BASE"))?;
    let routes = web::frontend_with_assets(&app.config.assets, asset_base.as_ref())
        .map_err(|error| Failure::new("configuration", error))?;
    let (namespace, saved_port) = app
        .sites_io(|sites| Ok((sites.local_namespace()?, sites.domain_port()?)))
        .await
        .map_err(|error| Failure::new("configuration", error))?;
    let port = request
        .port
        .or(saved_port)
        .map_or(DEFAULT_SITE_PORT, NonZeroU16::get);
    let bind_address = std::net::SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    let http = TcpListener::bind(bind_address)
        .await
        .map_err(|error| Failure { bind: Some(bind_address), ..Failure::new("local-port", error) })?;
    let address = http
        .local_addr()
        .map_err(|error| Failure::new("local-port", error))?;
    let origin = web::listener_origin(address, false);
    let https = if matches!(request.mode, Mode::Local) {
        Some(local_https(request.lan_address.as_deref(), address.port()).await?)
    } else {
        None
    };
    let mut stun = match &https {
        Some(https) => Some(
            UdpSocket::bind((
                https
                    .listener
                    .local_addr()
                    .map_err(|error| Failure::new("local-network", error))?
                    .ip(),
                0,
            ))
            .await
            .map_err(|error| Failure::new("local-network", error))?,
        ),
        None => None,
    };
    let ice_servers = match &stun {
        Some(socket) => vec![json!({"urls": [format!("stun:{}", socket.local_addr()
            .map_err(|error| Failure::new("local-network", error))?)]})],
        None => app.config.ice_servers.clone(),
    };
    // A temporary address is acquired after the site is up, and the site does not wait for it.
    let invitation = match (&https, &request.public_origin) {
        (Some(https), _) => Some(https.origin().to_owned()),
        (_, Some(origin)) => Some(origin.clone()),
        _ => None,
    };
    let domain_dir = app.config.data_root.join("domain");
    let open_origin = origin.clone();
    let open_invitation = https.as_ref().map(|lan| lan.origin().to_owned());
    let domain = tokio::task::spawn_blocking(move || {
        Domain::open(&domain_dir, None, open_origin, open_invitation, ice_servers)
    })
    .await
    .map_err(|error| Failure::new("local-server", error))?;
    let domain = match domain {
        Ok(domain) if !*app.closing.borrow() && !*stopped.borrow() => domain,
        result => {
            return Err(Failure::new(
                "local-server",
                result
                    .err()
                    .map(|error| error.to_string())
                    .unwrap_or_else(|| "Piik App is closing".into()),
            ));
        }
    };
    if https.is_none() {
        // A site that opens without an address says so. Its own address is not one for other people.
        domain
            .set_invitation(if matches!(request.mode, Mode::Link | Mode::Tunnel) { Invitation::Preparing } else { Invitation::None })
            .map_err(|error| Failure::new("local-server", error))?;
    }
    let ready = Ready::new(
        format!("{origin}/?piik-app-port={}#piik-app=1", app.port),
        https.as_ref(),
        domain.clone(),
    );
    let permission = Arc::new(Permission::new(namespace));
    let (commands, mut restores) = mpsc::channel::<crate::domain::RestoreDomain>(1);
    let (stop_domain, mut domain_stopped) = watch::channel(false);
    let (service_exited, mut service_done) = oneshot::channel::<()>();
    let lan_trust = https.as_ref().map(|lan| (lan.origin().to_owned(), lan.certificate.clone()));
    let service_domain = domain.clone().with_restores(commands);
    // Let tests drop a real PUT handler without relying on TCP disconnect timing.
    #[cfg(test)]
    let ready = Ready { domain: service_domain.clone(), ..ready };
    let router = service_domain.channel_router(routes);
    {
        let routes = router.clone();
        let service = tokio::spawn(async move {
            let result = service_domain
                .serve_router(http, https, routes, async move {
                    let _ = domain_stopped.changed().await;
                })
                .await;
            let _ = service_exited.send(());
            result
        });
        *site.lock().await = Some(OwnedSite {
            domain: domain.clone(),
            permission: permission.clone(),
            stop_domain,
            service,
            link: None,
        });
    }
    if let Some(server) = &request.tunnel_server {
        app.tunnel.attach(&app, server.clone(), request.tunnel_join_key.take(), domain.clone(), router.clone())
            .await.map_err(|error| Failure::new("configuration", error))?;
    }
    if let Some(public) = &request.public_origin {
        tokio::select! {
            _ = stopped.changed() => return Ok(()),
            _ = &mut service_done => return Err(Failure::new("local-server", "The local service stopped")),
            accepted = (control.probe)(public.clone(), Some(domain.address_check)) => {
                if !accepted {
                    return Err(Failure::new("different-channel", "The public address points to another Piik channel"));
                }
            }
        }
    }
    {
        // The site started, so this is how it is published until its person starts it otherwise.
        let bound_port = NonZeroU16::new(address.port()).expect("bound TCP port");
        let request_for_save = request.clone();
        let configured = app
            .sites_io(move |sites| {
                let previous = sites.saved_publication()?;
                sites.set_started(
                    bound_port,
                    &Publication::started(previous, &request_for_save),
                    request_for_save.language.as_deref(),
                )
            })
            .await;
        if let Err(error) = configured {
            return Err(Failure::new("configuration", error));
        }
        let mut registry = app.registry.lock().await;
        if let Some((origin, certificate)) = lan_trust {
            app.trust.remember(&origin, certificate);
        }
        if let Some(public) = &request.public_origin {
            domain.set_invitation(Invitation::Available(public.clone()))
                .map_err(|error| Failure::new("configuration", error))?;
        }
        registry.local = Some(super::LocalSite {
            origin: origin.clone(),
            domain: domain.clone(),
            mode: request.mode.clone(),
            permission: permission.clone(),
            address: matches!(request.mode, Mode::Link).then_some(control),
        });
    }
    let fixed = matches!(request.mode, Mode::Tunnel);
    let mut tunnel = app.tunnel.subscribe();
    let show_tunnel = |view: Option<Value>| {
        if let Some(view) = view {
            console.tunnel(&view, domain.invitation_origin().as_deref());
        }
    };
    if !app.terminal_active() {
        console.ready(&origin, invitation.as_deref(), fixed);
        if fixed {
            show_tunnel(tunnel.borrow_and_update().as_ref().map(super::tunnel::Published::snapshot));
        }
    }
    // The site is up. Its temporary address is a carrier it outlives, acquired from here on.
    // Keep the Link in OwnedSite so any loop exit or panic retires it through Link::close().
    if matches!(request.mode, Mode::Link) {
        let cooldown = app
            .sites_io(|sites| sites.tunnel_cooldown())
            .await
            .unwrap_or_else(|error| {
                log::warn!(target: "piik.app", "Failed to read temporary address cooldown: {error:#}");
                None
            });
        let link = cloudflared::Link::acquiring(app.config.cloudflared.clone(), origin.clone(), cooldown);
        let initial = link.address();
        site.lock().await.as_mut().expect("owned site").link = Some(link);
        publish(&app, &domain, &console, &address_state, initial).await;
    }
    log::info!(target: "piik.app", "{}", json!({"event":"site_ready","mode":request.mode}));
    let tunnel_server = request.tunnel_server;
    progress.send_replace(Progress::Ready(ready));
    loop {
        tokio::select! {
            Ok(()) = tunnel.changed(), if fixed => {
                if !app.terminal_active() {
                    show_tunnel(tunnel.borrow_and_update().as_ref().map(super::tunnel::Published::snapshot));
                }
            }
            _ = stopped.changed() => break Ok(()),
            _ = &mut service_done => break Err(Failure::new("local-server", "The local service stopped")),
            result = async {
                match &stun {
                    Some(socket) => stun::serve(socket).await,
                    None => pending().await,
                }
            } => {
                // The responder is optional. Retire its socket once, without retrying a failed read.
                stun = None;
                if let Err(error) = result {
                    log::warn!(target: "piik.app", "Local STUN responder stopped: {error:#}");
                }
            }
            (address, before, after) = async {
                let mut guard = site.lock().await;
                match guard.as_mut().and_then(|owned| owned.link.as_mut()) {
                    Some(link) => {
                        let before = link.cooldown();
                        (link.changed().await, before, link.cooldown())
                    }
                    None => {
                        drop(guard);
                        pending().await
                    }
                }
            } => {
                save_cooldown(&app, before, after).await;
                publish(&app, &domain, &console, &address_state, address).await;
            }
            Some((request, taken)) = address_requests.recv() => {
                let address = {
                    let mut guard = site.lock().await;
                    if let Some(link) = guard.as_mut().and_then(|owned| owned.link.as_mut()) {
                        let before = link.cooldown();
                        let address = match request {
                            AddressRequest::Retry => link.retry_now(),
                            AddressRequest::Replace => {
                                log::info!(target: "piik.app", "{}", json!({"event":"address_replace"}));
                                link.replace().await
                            }
                            AddressRequest::Cancel => {
                                log::info!(target: "piik.app", "{}", json!({"event":"address_cancel"}));
                                link.cancel().await
                            }
                            AddressRequest::Checked { origin, reachable } => {
                                link.checked(&origin, reachable)
                            }
                            #[cfg(test)]
                            AddressRequest::Panic => panic!("simulated launch loop panic"),
                        };
                        Some((address, before, link.cooldown()))
                    } else {
                        None
                    }
                };
                if let Some((address, before, after)) = address {
                    save_cooldown(&app, before, after).await;
                    publish(&app, &domain, &console, &address_state, address).await;
                    let _ = taken.send(());
                }
            }
            Some(mut request) = restores.recv() => {
                if request.result.is_closed() { continue; }
                if !domain.is_owner_credential(&request.credential).await {
                    let _ = request.result.send(Err("forbidden".into()));
                    continue;
                }
                if request.metadata.state.hosting_mode() == HostingMode::Hosted {
                    let _ = request.result.send(Err("hosted_channel_requires_server".into()));
                    continue;
                }
                // The tunnel can be carrying this PUT. Retire the transport only
                // when the restored identity requires a fresh registration check.
                let rebind = tunnel_server.as_ref()
                    .filter(|_| request.metadata.state.identity() != domain.identity());
                // After detach or host retirement the service owns completion,
                // even if the caller stops waiting for the reply.
                if rebind.is_some() {
                    if request.result.is_closed() { continue; }
                    app.tunnel.detach().await;
                }
                // Keep host creation exclusive through shutdown and replacement;
                // ordinary registry reads do not wait for Native retirement.
                let (creation, mut registry) = tokio::select! {
                    biased;
                    _ = request.result.closed(), if rebind.is_none() => continue,
                    locks = async {
                        let creation = app.host_creation.write().await;
                        (creation, app.registry.lock().await)
                    } => locks,
                };
                let (restart, hosts): (Vec<_>, Vec<_>) = registry
                    .take_domain_hosts(&domain)
                    .map(|(key, host)| ((key, host.credential.clone()), host))
                    .unzip();
                drop(registry);
                stop_hosts(hosts).await;
                let result = domain.restore(request.metadata, request.credential).await;
                drop(creation);
                if let Some(server) = rebind {
                    if let Err(error) = app.tunnel.attach(&app, server.clone(), None, domain.clone(), router.clone()).await {
                        let _ = request.result.send(result.map_err(|error| error.to_string()));
                        return Err(Failure::new("configuration", error));
                    }
                }
                if result.is_err() {
                    // Restore the retained runtimes; their remote readiness must not
                    // hold the Domain loop or its stop signal after a failed import.
                    for ((site, domain, user), credential) in restart {
                        let permission = app.registry.lock().await.permission(&site).cloned();
                        if let Some(permission) = permission {
                            if let Err(error) = app.ensure_host(&site, &permission, domain, user, credential, "Piik App".into()).await {
                                log::warn!(target: "piik.app", "App hosting restart: {error:#}");
                            }
                        }
                    }
                }
                let _ = request.result.send(result.map_err(|error| error.to_string()));
            }
        }
    }
}

async fn local_https(selected: Option<&str>, port: u16) -> Result<web::LanHttps, Failure> {
    let selected = selected.unwrap_or("");
    let addresses = web::lan_addresses().map_err(|error| Failure::new("local-network", error))?;
    if !addresses.iter().any(|entry| entry.address == selected) {
        return Err(Failure::new(
            "local-network",
            "Select an available local network address",
        ));
    }
    web::LanHttps::bind(
        selected
            .parse()
            .map_err(|error| Failure::new("local-network", error))?,
        port,
    )
    .await
    .map_err(|error| Failure::new("local-network", error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn manual_wait_rounds_up_independently_of_the_automatic_retry() {
        let now = tokio::time::Instant::now();
        let saved = cloudflared::Cooldown {
            attempt: 1,
            retry_at: now + std::time::Duration::from_secs(96),
            manual_at: now + std::time::Duration::from_micros(21_000_001),
        };
        let link = cloudflared::Link::acquiring("missing".into(), String::new(), Some(saved));
        let waiting = link.address();
        let state = address_value(&waiting);
        assert_eq!(state["retryAfterMs"], 96_000);
        assert_eq!(state["manualRetryAfterMs"], 21_001);
        tokio::time::advance(std::time::Duration::from_secs(22)).await;
        assert_eq!(address_value(&waiting)["manualRetryAfterMs"], 0);
    }

    fn fixture_app(data: &std::path::Path, cloudflared: std::path::PathBuf) -> Arc<App> {
        use super::super::{CaptureTargetReader, Config, Desktop, Registry};
        use std::collections::BTreeMap;
        use tokio::sync::Mutex;
        Arc::new(App {
            quit_settings: false,
            terminal_active: Default::default(),
            trust: Default::default(),
            config: Config {
                data_root: data.into(),
                assets: data.into(),
                open_browser: false,
                terminal_notice: None,
                page_player: None,
                website_permission_reset: None,
                window_navigation: None,
                cloudflared,
                ice_servers: vec![],
            },
            port: 0,
            token: "test".into(),
            host_creation: Default::default(),
            sites: Arc::new(Mutex::new(super::super::sites::Sites::open(data).unwrap())),
            permission_tasks: Default::default(),
            registry: Mutex::new(Registry {
                approvals: BTreeMap::new(),
                hosts: BTreeMap::new(),
                local: None,
            }),
            tunnel: Default::default(),
            closing: watch::channel(false).0,
            launch: Mutex::new(None),
            desktop: Desktop::new(),
            voice_shortcuts: Default::default(),
            external_inputs: Default::default(),
            capture_targets: CaptureTargetReader::default(),
            capture_microphones: CaptureTargetReader::default(),
        })
    }

    #[tokio::test]
    async fn tunnel_visitors_receive_close_before_site_detaches() {
        exercise_tunnel_retirement(false).await;
    }

    #[tokio::test]
    async fn cancelled_stop_keeps_ownership_until_visitors_disconnect_and_reopens_the_same_address() {
        exercise_tunnel_retirement(true).await;
    }

    async fn exercise_tunnel_retirement(stop_only: bool) {
        use futures_util::{FutureExt, SinkExt, StreamExt};
        use tokio_tungstenite::{
            connect_async,
            tungstenite::{client::IntoClientRequest, Error, Message},
        };
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "Piik").unwrap();
        let app = fixture_app(data.path(), Default::default());
        let tunnel = tempfile::tempdir().unwrap();
        let (addr, server, stop, serving) = crate::tunnel_server::tests::start_tunnel_server(tunnel.path(), None).await;
        let local = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = local.local_addr().unwrap().port();
        drop(local);
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            let request = serde_json::from_value(json!({
                "mode":"tunnel", "tunnelServer":server, "port":port
            })).unwrap();
            let progress = begin(&app, request).await.unwrap();
            let _ = started(progress.clone()).await.unwrap();
            let mut view = app.tunnel.subscribe();
            let origin = view.wait_for(|state| state.as_ref().is_some_and(|s| s.snapshot()["state"] == "active"))
                .await.unwrap().as_ref().unwrap().snapshot()["url"].as_str().unwrap().to_owned();
            let visitor = || {
                let mut join = format!("ws://{addr}/channel").into_client_request().unwrap();
                join.headers_mut().insert("Host", origin.strip_prefix("http://").unwrap().parse().unwrap());
                join.headers_mut().insert("Origin", origin.parse().unwrap());
                connect_async(join)
            };
            let (mut socket, _) = visitor().await.unwrap();
            let version = piik_core::PRODUCT_VERSION;
            socket.send(Message::Text(json!({
                "type":"join", "major":version.major, "minor":version.minor, "name":"Guest"
            }).to_string().into())).await.unwrap();
            loop {
                if let Message::Text(text) = socket.next().await.unwrap().unwrap() {
                    assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["type"], "welcome");
                    break;
                }
            }

            // A retry sent from a stale window must leave this visitor on the same tunnel.
            let retry = serde_json::from_value(json!({
                "action":"retry", "tunnelServer":server, "url":origin
            })).unwrap();
            let response = super::super::tunnel::change(State(app.clone()), Json(retry)).await;
            assert!(response.status().is_success());
            assert_eq!(app.tunnel.snapshot().unwrap()["state"], "active");

            // Hold Native retirement between admission closing and the final domain turn.
            let domain = app.registry.lock().await.local.as_ref().unwrap().domain.clone();
            let (retire, mut retiring) = watch::channel(false);
            let (release, wait) = oneshot::channel();
            app.registry.lock().await.hosts.insert(
                (domain.origin().to_owned(), domain.identity().0, Uuid::new_v4()),
                super::super::Host {
                    preparation: watch::channel(Vec::new()).1,
                    relay_capacity: watch::channel(None).1,
                    credential: String::new(),
                    commands: mpsc::channel(1).0,
                    ready: watch::channel(None).1,
                    stop: retire,
                    task: async move { wait.await.unwrap() }.boxed().shared(),
                },
            );
            let caller = if stop_only {
                let mut ready = json!({});
                describe(&app, &mut ready).await.unwrap();
                let request = serde_json::from_value(json!({"launchId":ready["launchId"]})).unwrap();
                Some(tokio::spawn(stop_site(State(app.clone()), Json(request))))
            } else {
                None
            };
            let observe = async {
                retiring.changed().await.unwrap();
                if let Some(caller) = caller {
                    caller.abort();
                    assert!(caller.await.unwrap_err().is_cancelled());
                    assert!(app.launch.try_lock().is_err(), "reopening must wait for retirement");
                }
                assert!(matches!(visitor().await, Err(Error::Http(response))
                    if response.status() == StatusCode::SERVICE_UNAVAILABLE));
                domain.set_invitation(Invitation::Retrying).unwrap();
                release.send(()).unwrap();
                let mut final_state = false;
                loop {
                    match socket.next().await.unwrap().unwrap() {
                        Message::Text(text) => {
                            let event: Value = serde_json::from_str(&text).unwrap();
                            final_state |= event["state"]["invitationStatus"] == "retrying";
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
                assert!(final_state, "the final state must precede Close");
            };
            if stop_only {
                observe.await;
                assert!(app.launch.lock().await.is_none());
                assert_eq!(started(progress).await.unwrap_err().0, StatusCode::CONFLICT);
                drop(domain);
            } else {
                tokio::join!(app.shutdown(), observe);
            }
            let offline = app.tunnel.snapshot().unwrap();
            assert_eq!(offline["state"], "offline");
            assert_eq!(offline["url"], origin);
            if stop_only {
                let _ = reopen(State(app.clone())).await.unwrap();
                let active = view.wait_for(|value| value.as_ref().is_some_and(|s| s.snapshot()["state"] == "active"))
                    .await.unwrap();
                assert_eq!(active.as_ref().unwrap().snapshot()["url"], origin);
                drop(active);
                app.shutdown().await;
            }
        }).await.expect("tunnel retirement stalled");
        stop.send(()).unwrap();
        serving.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn restored_channel_cannot_retire_the_previous_channels_registration() {
        use super::super::tunnel::{from_channel, Intent, Registration};
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "Piik").unwrap();
        let app = fixture_app(data.path(), Default::default());
        let tunnel = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let server = format!("http://{}", tunnel.local_addr().unwrap());
        let local = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = local.local_addr().unwrap().port();
        drop(local);
        let previous = Uuid::new_v4();
        let url = "http://aaaaaaaaaaaaaaaa.localhost";
        let saved = Registration::Owned {
            channel: previous,
            key: crate::tunnel_protocol::generate_channel_key().unwrap(),
            origin: Some(url.into()),
            intent: Intent::Keep,
        };
        app.sites.lock().await.set_tunnel(&server, &saved).unwrap();
        let request = serde_json::from_value(json!({
            "mode":"tunnel", "tunnelServer":server, "port":port
        })).unwrap();
        let _ = started(begin(&app, request).await.unwrap()).await.unwrap();
        let (channel, permission) = {
            let registry = app.registry.lock().await;
            let site = registry.local.as_ref().unwrap();
            (site.domain.identity().0, site.permission.clone())
        };
        assert_ne!(channel, previous);
        let command = serde_json::from_value(json!({
            "action":"retire", "tunnelServer":server, "url":url
        })).unwrap();
        let result = from_channel(app.clone(), permission, channel, command).await;
        assert_eq!(result.unwrap_err().to_string(), "forbidden");
        assert!(app.sites.lock().await.tunnel(&server).unwrap().as_ref() == Some(&saved));
        app.launch.lock().await.take().unwrap().close().await;
    }

    #[tokio::test]
    async fn a_silent_tunnel_does_not_block_local_start_stop_or_reopen() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "Piik").unwrap();
        let app = fixture_app(data.path(), Default::default());
        let tunnel = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let server = format!("http://{}", tunnel.local_addr().unwrap());
        let local = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = local.local_addr().unwrap().port();
        drop(local);
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            for reopen in [false, true] {
                let progress = if reopen {
                    begin_published(&app).await.unwrap().unwrap()
                } else {
                    let request = serde_json::from_value(json!({
                        "mode":"tunnel", "tunnelServer":server, "port":port
                    })).unwrap();
                    begin(&app, request).await.unwrap()
                };
                let _ = started(progress).await.unwrap();
                let (connection, _) = tunnel.accept().await.unwrap();
                let (origin, channel, permission) = {
                    let registry = app.registry.lock().await;
                    let site = registry.local.as_ref().unwrap();
                    assert!(matches!(site.mode, Mode::Tunnel));
                    assert!(site.address.is_none() && site.domain.invitation_origin().is_none());
                    assert_eq!(site.origin, format!("http://127.0.0.1:{port}"));
                    (site.origin.clone(), site.domain.identity().0, site.permission.clone())
                };
                assert!(channel_address(&app, &origin, Uuid::new_v4()).await.is_none());
                let remote = "https://approved.example";
                app.grant_site(remote).await.unwrap();
                assert!(channel_address(&app, remote, channel).await.is_none());
                let mut control = channel_address(&app, &origin, channel).await.unwrap();
                assert_eq!(control.event(false).into_value(), json!({
                    "type":"tunnel_address","address":{"state":"connecting","server":server}
                }));
                let retry = |server: &str| {
                    let message = json!({"id":"x","type":"tunnel_address","action":"retry","tunnelServer":server});
                    let request = super::super::control_request(&message.to_string()).unwrap().unwrap();
                    let super::super::Operation::TunnelAddress(request) = request.operation else { panic!() };
                    request
                };
                let remote_permission = app.registry.lock().await.permission(remote).unwrap().clone();
                let command = |permission, request| super::super::tunnel::from_channel(app.clone(), permission, channel, request);
                assert_eq!(command(remote_permission, retry(&server)).await.unwrap_err().to_string(), "forbidden");
                assert_eq!(command(permission.clone(), retry("https://old.example")).await.unwrap_err().to_string(), "tunnel_changed");
                assert_eq!(command(permission.clone(), retry(&server)).await.unwrap(), json!({"asked":true}));
                control.changed().await.unwrap();
                assert_eq!(control.event(false).into_value()["address"]["server"], server);
                app.launch.lock().await.take().unwrap().close().await;
                assert!(command(permission, retry(&server)).await.is_err());
                assert!(app.registry.lock().await.local.is_none());
                drop(connection);
            }
        }).await.expect("tunnel registration must not hold the site open");
    }

    #[tokio::test]
    async fn address_check_distinguishes_another_channel_from_an_inconclusive_reply() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let expected = Uuid::new_v4();
        let correct = format!("piik-check={expected}");
        let wrong = format!("piik-check={}", Uuid::nil());
        let limited = Uuid::new_v4();
        let rate_limit = format!("piik-check={limited}");
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let router = axum::Router::new().route("/healthz", axum::routing::get(
            move |uri: axum::http::Uri| {
                let reply = match uri.query() {
                    Some(query) if query == correct => (StatusCode::NO_CONTENT, ""),
                    Some(query) if query == wrong => (StatusCode::OK, crate::domain::HEALTH_MARKER),
                    Some(query) if query == rate_limit => (StatusCode::TOO_MANY_REQUESTS, ""),
                    _ => (StatusCode::OK, "proxy login"),
                };
                async move { reply }
            }
        ));
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        for (challenge, result, label) in [
            (expected, AddressCheck::Verified, "verified"),
            (Uuid::nil(), AddressCheck::DifferentChannel, "different_channel"),
            (limited, AddressCheck::Unverified, "unverified"),
            (Uuid::new_v4(), AddressCheck::Unverified, "unverified"),
        ] {
            assert_eq!(channel_response(&origin, challenge).await, Some(result));
            assert_eq!(json!(result), label);
        }
        server.abort();
        let _ = server.await;
        assert_eq!(channel_response(&origin, expected).await, None);
        assert_eq!(check_channel(&origin, expected).await, AddressCheck::Unverified);
    }

    #[tokio::test]
    async fn external_address_checks_the_running_site_before_publication() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "<html><head></head><body>Test</body></html>").unwrap();
        let app = fixture_app(data.path(), Default::default());
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let public = format!("https://{address}");
        for different in [true, false] {
            let probe: Probe = Arc::new(move |_, expected| Box::pin(async move {
                let local = format!("http://{address}");
                let check = public_probe();
                assert!(check(local.clone(), None).await);
                check(local, if different { Some(Uuid::new_v4()) } else { expected }).await
            }));
            let progress = begin_with_probe(&app, Request {
                mode: Mode::External, port: NonZeroU16::new(address.port()), lan_address: None,
                language: None, public_origin: Some(public.clone()),
                tunnel_server: None, tunnel_join_key: None,
            }, probe, None).await.unwrap();
            let result = started(progress).await;
            let saved = app.sites.lock().await.publication().unwrap();
            if !different {
                // The launcher asks again while the site runs. Nothing serves this address over TLS.
                let Json(found) = check_address(State(app.clone()), Json(AddressSelection { launch_id: None })).await.unwrap();
                assert_eq!(found, json!({"origin":public, "check":"unverified"}));
            }
            let registry = app.registry.lock().await;
            if different {
                let (_, Json(error)) = result.unwrap_err();
                assert_eq!(error["reason"], "different-channel");
                assert!(saved.is_none() && registry.local.is_none());
            } else {
                assert!(result.is_ok());
                let domain = &registry.local.as_ref().unwrap().domain;
                assert_eq!(domain.invitation_origin().as_ref(), Some(&public));
                assert_eq!(saved.unwrap().public_origin, domain.invitation_origin());
            }
        }
        // Keep the HTTPS configuration check above. Isolate the subsequent challenge on a
        // loopback HTTP fixture, without adding a trusted root or exposing a new App route.
        check_own_address_through_loopback(&app, data.path()).await;
    }

    async fn check_own_address_through_loopback(app: &Arc<App>, data: &std::path::Path) {
        use axum::{response::IntoResponse, routing::get, Router};
        use std::time::Duration;
        use tokio::sync::Notify;
        use tower::ServiceExt;

        let launch_id = {
            let launch = app.launch.lock().await;
            let progress = launch.as_ref().unwrap().progress.borrow();
            match &*progress {
                Progress::Ready(ready) => ready.launch_id,
                _ => panic!("expected a running site"),
            }
        };
        let local = app.registry.lock().await.local.as_ref().unwrap().domain.clone();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let other = Domain::open(&data.join("other"), None, origin.clone(), None, vec![]).unwrap();
        local.set_invitation(Invitation::Available(origin.clone())).unwrap();

        // Forward the original URI to the actual health handler. Only the target changes.
        #[derive(Clone, Copy)]
        enum Route { Down, Other, Here, Hold }
        let (route, next) = watch::channel(Route::Down);
        let arrived = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let proxy = Router::new().route("/healthz", get({
            let here = local.channel_router(Router::new());
            let elsewhere = other.channel_router(Router::new());
            let arrived = arrived.clone();
            let release = release.clone();
            move |request: axum::extract::Request| {
                let selected = *next.borrow();
                let backend = if matches!(selected, Route::Other) { elsewhere.clone() } else { here.clone() };
                let arrived = arrived.clone();
                let release = release.clone();
                async move {
                    if matches!(selected, Route::Down) {
                        return StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                    let reply = backend.oneshot(request).await.unwrap();
                    if matches!(selected, Route::Hold) {
                        assert_eq!(reply.status(), StatusCode::NO_CONTENT);
                        arrived.notify_one();
                        release.notified().await;
                    }
                    reply
                }
            }
        }));
        let (shutdown, done) = oneshot::channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, proxy)
                .with_graceful_shutdown(async move { let _ = done.await; }).await.unwrap()
        });
        let ask = || check_address(State(app.clone()), Json(AddressSelection { launch_id: Some(launch_id) }));
        for (target, expected) in [
            (Route::Down, "unverified"),
            (Route::Here, "verified"),
            (Route::Other, "different_channel"),
            (Route::Here, "verified"),
        ] {
            route.send_replace(target);
            let Json(result) = ask().await.unwrap();
            assert!(result["origin"].as_str() == Some(origin.as_str()) && result["check"] == expected, "unexpected own-address result");
        }

        // Stop must finish before a delayed, genuinely successful response is released.
        route.send_replace(Route::Hold);
        let pending = tokio::spawn(ask());
        tokio::time::timeout(Duration::from_secs(3), arrived.notified()).await.expect("probe not received");
        let stopped = tokio::time::timeout(Duration::from_secs(3),
            stop_site(State(app.clone()), Json(StopSite { launch_id }))).await;
        release.notify_one();
        let late = pending.await.unwrap();
        let _ = shutdown.send(());
        tokio::time::timeout(Duration::from_secs(3), server).await.expect("proxy did not stop").unwrap();
        assert!(stopped.expect("probe blocked stop").is_ok());
        assert!(matches!(late, Err((StatusCode::CONFLICT, _))));
        assert!(matches!(ask().await, Err((StatusCode::CONFLICT, _))));
        assert!(app.registry.lock().await.local.is_none());
    }

    #[tokio::test]
    async fn an_own_address_finding_belongs_to_the_launch_it_was_asked_for() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "<html><head></head><body>Test</body></html>").unwrap();
        let app = fixture_app(data.path(), Default::default());
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        // Both launches use one address, which takes a connection and stays silent until it is dropped.
        let silent = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let public = format!("https://{}", silent.local_addr().unwrap());
        let start = |replaces| {
            let app = app.clone();
            let request = json!({"mode":"external", "port":port, "publicOrigin":public});
            async move {
                let probe: Probe = Arc::new(|_, _| Box::pin(async { true }));
                let progress = begin_with_probe(&app, serde_json::from_value(request).unwrap(), probe, replaces).await.unwrap();
                let _ = started(progress.clone()).await.unwrap();
                let id = match &*progress.borrow() {
                    Progress::Ready(ready) => ready.launch_id,
                    _ => panic!("missing launch"),
                };
                id
            }
        };
        let ask = |id| tokio::spawn(check_address(State(app.clone()), Json(AddressSelection { launch_id: Some(id) })));

        let first = start(None).await;
        let asked = ask(first);
        let (held, _) = silent.accept().await.unwrap();
        let second = start(Some(first)).await;
        drop(held);
        assert_eq!(asked.await.unwrap().unwrap_err().0, StatusCode::CONFLICT);
        // The other window still shows the first launch.
        assert_eq!(ask(first).await.unwrap().unwrap_err().0, StatusCode::CONFLICT);

        let asked = ask(second);
        drop(silent.accept().await.unwrap());
        assert_eq!(asked.await.unwrap().unwrap().0, json!({"origin":public, "check":"unverified"}));
        app.launch.lock().await.take().unwrap().close().await;
    }

    #[tokio::test]
    async fn restart_validates_before_stopping_and_only_replaces_the_confirmed_launch() {
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "<html><head></head><body>Test</body></html>").unwrap();
        let app = fixture_app(data.path(), Default::default());
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let draft = |origin: &str| serde_json::from_value::<Request>(json!({
            "mode":"external", "port":port, "publicOrigin":origin
        })).unwrap();
        let probe: Probe = Arc::new(|_, _| Box::pin(async { true }));
        let original = begin_with_probe(&app, draft("https://first.test"), probe.clone(), None).await.unwrap();
        let _ = started(original.clone()).await.unwrap();
        let id = match &*original.borrow() {
            Progress::Ready(ready) => ready.launch_id,
            _ => panic!("missing initial launch"),
        };
        {
            let _retiring = app.launch.lock().await;
            assert!(terminal_target(&app, id).is_none());
        }
        assert!(terminal_target(&app, id).is_some());
        let invalid = Json(RestartSite { launch_id: id, request: draft("http://invalid.test") });
        let (status, Json(error)) = restart_site(State(app.clone()), invalid).await.unwrap_err();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error["reason"], "configuration");
        assert!(matches!(&*original.borrow(), Progress::Ready(_)));

        // Two windows confirmed the same launch. Only the first may replace it, on the same port.
        let mut replacement = begin_with_probe(&app, draft("https://second.test"), probe, Some(id)).await.unwrap();
        assert!(matches!(&*original.borrow(), Progress::Stopped));
        let stale = Json(RestartSite { launch_id: id, request: serde_json::from_value(json!({"mode":"local", "port":port})).unwrap() });
        let (status, Json(error)) = restart_site(State(app.clone()), stale).await.unwrap_err();
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(error["reason"], "launch_changed");
        let _ = started(replacement.clone()).await.unwrap();
        let replacement_id = match &*replacement.borrow() {
            Progress::Ready(ready) => ready.launch_id,
            _ => panic!("missing replacement"),
        };
        assert_ne!(id, replacement_id);
        assert!(terminal_target(&app, id).is_none());
        assert!(terminal_target(&app, replacement_id).is_some());
        let current = super::super::launcher_view(&app).await.unwrap();
        assert_eq!(current["launchId"], json!(replacement_id));
        assert_eq!(current["publicOrigin"], "https://second.test");

        // Drop the HTTP waiter before the App can take the slot. The replacement still
        // runs, and its bind failure must leave the last successful settings in place.
        let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let restart = serde_json::from_value(json!({
            "launchId": replacement_id, "request": {"mode":"local", "port":occupied.local_addr().unwrap().port()}
        })).unwrap();
        let guard = app.launch.lock().await;
        let mut waiter = Box::pin(restart_site(State(app.clone()), Json(restart)));
        assert!(futures_util::poll!(&mut waiter).is_pending());
        drop(waiter);
        drop(guard);
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            drop(replacement.wait_for(|progress| matches!(progress, Progress::Stopped)).await.unwrap());
            let progress = app.launch.lock().await.as_ref().unwrap().progress.clone();
            let (status, Json(error)) = started(progress).await.unwrap_err();
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(error["reason"], "local-port");
            let current = super::super::launcher_view(&app).await.unwrap();
            assert!(current.get("publicOrigin").is_none());
            assert_eq!(current["publication"]["publicOrigin"], "https://second.test");
            let mut state = json!({});
            describe(&app, &mut state).await.unwrap();
            assert_eq!(state["failedPort"], occupied.local_addr().unwrap().port());
            assert_eq!(state["sitePort"], port);
        }).await.unwrap();
        let saved = app.sites.lock().await.publication().unwrap().unwrap();
        assert_eq!(saved.public_origin.as_deref(), Some("https://second.test"));
        app.launch.lock().await.take().unwrap().close().await;
    }

    #[tokio::test]
    async fn a_site_outlives_its_public_address() {
        use super::super::cloudflared::stand_in;
        use std::{
            sync::atomic::{AtomicUsize, Ordering},
            time::Duration,
        };
        use tower::ServiceExt;

        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "<html><head></head><body>Test</body></html>").unwrap();
        let programs = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        // The tunnel program is not there yet, as on a device where it was never installed.
        let app = fixture_app(data.path(), stand_in::path(programs.path()));
        let checks = Arc::new(AtomicUsize::new(0));
        let asked = checks.clone();
        let probe: Probe = Arc::new(move |_, _| {
            let reached = asked.fetch_add(1, Ordering::SeqCst) > 0;
            Box::pin(async move { reached })
        });
        let mut progress = begin_with_probe(&app, Request {
            mode: Mode::Link, port: NonZeroU16::new(port), lan_address: None, language: None, public_origin: None,
            tunnel_server: None, tunnel_join_key: None,
        }, probe, None).await.unwrap();
        let domain = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                match progress.borrow().clone() {
                    Progress::Ready(ready) => break ready.domain,
                    Progress::Stopped => panic!("site stopped before startup"),
                    Progress::Failed(failure) => panic!("site did not start: {}", failure.reason),
                    Progress::Starting => {}
                }
                progress.changed().await.unwrap();
            }
        }).await.unwrap();
        let described = || async {
            let mut state = json!({});
            describe(&app, &mut state).await.unwrap();
            state["invitation"].clone()
        };
        let becomes = |wanted: Value| {
            let app = app.clone();
            async move {
                tokio::time::timeout(Duration::from_secs(20), async {
                    loop {
                        let mut state = json!({});
                        describe(&app, &mut state).await.unwrap();
                        if state["invitation"] == wanted { break }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                }).await.unwrap_or_else(|_| panic!("the address never became {wanted}"));
            }
        };
        // The launcher's requests go through the list of routes the App serves and the check the
        // App puts in front of every one of them, as the launcher page sends them: from the App's
        // own origin, as JSON.
        let send_for = |path: &'static str, as_json: bool, body: Value| {
            let app = app.clone();
            async move {
                let control = format!("127.0.0.1:{}", app.port);
                let mut request = axum::http::Request::post(format!("/api/app-launcher/address/{path}"))
                    .header("Host", &control)
                    .header("Origin", format!("http://{control}"));
                if as_json {
                    request = request.header("Content-Type", "application/json");
                }
                let response = routes()
                    .layer(axum::middleware::from_fn_with_state(app.clone(), super::super::access))
                    .with_state(app)
                    .oneshot(request.body(axum::body::Body::from(body.to_string())).unwrap())
                    .await
                    .unwrap();
                let status = response.status();
                let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
                (status, serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null))
            }
        };
        let send = |path, as_json| send_for(path, as_json, json!({}));
        let ask = |path| send(path, true);
        let running = || async {
            let launch = app.launch.lock().await;
            let launch = launch.as_ref().unwrap();
            !launch.task.is_finished() && matches!(*launch.progress.borrow(), Progress::Ready(_))
        };
        let published = |label: &str, reachable: Option<bool>| json!({"state":"published", "origin":stand_in::origin(label), "reachable":reachable});

        // The site is up although no address could be acquired, and it says it has none and why:
        // the program could not be started, or where a shell starts it, it left at once.
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let address = described().await;
                if address["state"] == "unavailable" || address["lastFailure"].is_object() { break; }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.expect("a site without a tunnel program says it has no address");
        let missing = described().await;
        assert!(missing == json!({"state":"unavailable", "reason":"tunnel-unavailable", "status":null})
            || missing["lastFailure"]["reason"] == "tunnel-exited" && missing["lastFailure"]["status"].is_number(), "{missing}");
        assert!(running().await);
        assert_eq!(domain.invitation_origin(), None);
        assert!(domain.allows_origin(domain.origin()));
        assert_eq!(app.registry.lock().await.local.as_ref().unwrap().invitation(), None);
        assert_eq!(ask("check").await.0, StatusCode::CONFLICT, "nothing to check without an address");
        let channel = domain.identity().0;
        let remote = "https://approved.example";
        app.grant_site(remote).await.unwrap();
        assert!(channel_address(&app, remote, channel).await.is_none());
        assert!(channel_address(&app, domain.origin(), Uuid::new_v4()).await.is_none());
        // A reconnecting tab can see the registered local channel before the
        // launcher publishes Ready. Its address subscription must already work.
        let ready_progress = {
            let mut launch = app.launch.lock().await;
            std::mem::replace(&mut launch.as_mut().unwrap().progress, watch::channel(Progress::Starting).1)
        };
        let Some(ChannelAddress::Temporary(mut control)) = channel_address(&app, domain.origin(), channel).await else {
            panic!("the local channel must control its temporary address")
        };
        app.launch.lock().await.as_mut().unwrap().progress = ready_progress;

        if missing["state"] == "acquiring" { assert_eq!(ask("cancel").await.0, StatusCode::OK); }

        // Cancelling the pending request retires that child and keeps the room available.
        let hold = programs.path().join("hold.txt");
        std::fs::write(&hold, "").unwrap();
        stand_in::create(programs.path(), "first-address");
        assert_eq!(ask("replace").await.0, StatusCode::OK);
        stand_in::wait_for_start(programs.path()).await;
        control.changed().await.unwrap();
        assert_eq!(control.snapshot().unwrap()["state"], "acquiring");
        let stale = json!({"launchId":Uuid::new_v4()});
        for action in ["cancel", "replace", "retry"] {
            assert_eq!(send_for(action, true, stale.clone()).await.0, StatusCode::CONFLICT);
        }
        assert_eq!(described().await["state"], "acquiring");
        let current = match &*progress.borrow() {
            Progress::Ready(ready) => ready.launch_id,
            _ => panic!("site not ready"),
        };
        assert_eq!(send_for("retry", true, json!({"launchId":current})).await.0, StatusCode::OK);
        assert_eq!(control.clone().request(AddressAction::Replace).await.unwrap().0, json!({"asked":true}));
        assert_eq!(send("retry", false).await.0, StatusCode::FORBIDDEN);
        assert_eq!(ask("retry").await.0, StatusCode::OK);
        assert_eq!(send("cancel", false).await.0, StatusCode::FORBIDDEN);
        assert_eq!(control.clone().request(AddressAction::Cancel).await.unwrap().0, json!({"asked":true}));
        control.changed().await.unwrap();
        let stopped = json!({"state":"unavailable", "reason":"tunnel-stopped", "status":null});
        assert_eq!(control.snapshot(), Some(stopped.clone()));
        assert_eq!(described().await, stopped);
        assert!(running().await && domain.allows_origin(domain.origin()));
        assert_eq!(domain.invitation_origin(), None);
        std::fs::remove_file(hold).unwrap();
        assert_eq!(ask("replace").await, (StatusCode::OK, json!({"asked":true})));
        becomes(published("first-address", None)).await;
        assert_eq!(std::fs::read_to_string(programs.path().join("starts.txt")).unwrap().lines().count(), 2);
        assert_eq!(ask("cancel").await.0, StatusCode::OK, "a stale cancel preserves the published link");
        assert_eq!(described().await, published("first-address", None));
        let first = stand_in::origin("first-address");
        assert_eq!(domain.invitation_origin().as_deref(), Some(first.as_str()));
        assert_eq!(app.registry.lock().await.local.as_ref().unwrap().invitation().as_deref(), Some(first.as_str()));

        // A check that fails from this computer is reported and ends nothing.
        assert_eq!(checks.load(Ordering::SeqCst), 0, "publishing never asks the host to check the address");
        assert_eq!(ask("check").await, (StatusCode::OK, json!({"origin":first, "reachable":false})));
        becomes(published("first-address", Some(false))).await;
        assert!(domain.allows_origin(&first), "the address a check could not reach is still the site's");
        assert_eq!(ask("check").await.1["reachable"], true);
        becomes(published("first-address", Some(true))).await;
        assert_eq!(checks.load(Ordering::SeqCst), 2);

        // The carrier is lost. The site stays, admits the old address no longer, keeps the child's
        // status, and acquires nothing by itself.
        stand_in::next(programs.path(), "second-address");
        stand_in::end(programs.path());
        becomes(json!({"state":"unavailable", "reason":"tunnel-exited", "status":3, "provider":{"stage":"edge-registered"}})).await;
        assert!(running().await);
        assert_eq!(domain.invitation_origin(), None);
        assert!(domain.allows_origin(domain.origin()) && !domain.allows_origin(&first));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(described().await["state"], "unavailable");

        // The person asks again.
        assert_eq!(ask("replace").await.0, StatusCode::OK);
        becomes(published("second-address", None)).await;
        let second = stand_in::origin("second-address");
        assert!(running().await && domain.allows_origin(&second));

        // A request that is not the launcher page's own is refused by the App and changes nothing.
        assert_eq!(send("replace", false).await.0, StatusCode::FORBIDDEN);
        assert_eq!(described().await, published("second-address", None));

        // Asked while the address works: the answer comes when the old address is gone, so what
        // is read next is never the address that was replaced.
        stand_in::next(programs.path(), "third-address");
        assert_eq!(ask("replace").await.0, StatusCode::OK);
        assert_ne!(described().await["origin"], second);
        assert!(!domain.allows_origin(&second));
        becomes(published("third-address", None)).await;

        app.launch.lock().await.take().unwrap().close().await;
        assert!(app.registry.lock().await.local.is_none());
        assert_eq!(ask("replace").await.0, StatusCode::CONFLICT, "no site, nothing to replace");
        assert!(control.request(AddressAction::Replace).await.is_err(), "the retired launch cannot be restarted by its old control link");
    }

    #[tokio::test]
    async fn retiring_a_published_site_clears_its_launcher_invitation() {
        use super::super::cloudflared::stand_in;
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "Piik").unwrap();
        let programs = tempfile::tempdir().unwrap();
        let program = stand_in::create(programs.path(), "retiring");
        let app = fixture_app(data.path(), program);
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let port = NonZeroU16::new(listener.local_addr().unwrap().port());
        drop(listener);
        let mut progress = begin(&app, Request {
            mode: Mode::Link, port, lan_address: None, language: None, public_origin: None,
            tunnel_server: None, tunnel_join_key: None,
        }).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10),
            progress.wait_for(|state| !matches!(state, Progress::Starting)),
        ).await.expect("site starts").unwrap();
        assert!(matches!(&*progress.borrow(), Progress::Ready(_)));
        let mut address = app.launch.lock().await.as_ref().unwrap().control.address.clone();
        tokio::time::timeout(std::time::Duration::from_secs(10),
            address.wait_for(|address| matches!(address, Some(cloudflared::Address::Published { reachable: None, .. }))),
        ).await.expect("registration publishes the address").unwrap();
        let mut ready = json!({});
        describe(&app, &mut ready).await.unwrap();
        assert_eq!(ready["invitation"], json!({"state":"published", "origin":stand_in::origin("retiring"), "reachable":null}));
        app.launch.lock().await.as_ref().unwrap().stop.send_replace(true);
        while progress.changed().await.is_ok() {}
        let mut state = json!({});
        describe(&app, &mut state).await.unwrap();
        assert!(state.get("invitation").is_none(), "{state}");
    }

    #[tokio::test]
    async fn restore_keeps_host_creation_exclusive_without_holding_registry_reads() {
        use super::super::{host_task, Host};
        use futures_util::{SinkExt, StreamExt};
        use std::{
            io::Cursor,
            path::PathBuf,
            time::{Duration, Instant},
        };
        use tokio::sync::oneshot;
        use tokio_tungstenite::{
            connect_async,
            tungstenite::{client::IntoClientRequest, Message},
        };
        use uuid::Uuid;

        enum Cancel { SameChannel, AfterDetach }
        for (reject, tunnel, cancel) in [
            (false, false, None), (true, false, None), (false, true, None), (true, true, None),
            (false, true, Some(Cancel::SameChannel)), (false, true, Some(Cancel::AfterDetach)),
        ] {
            let _ = rustls::crypto::ring::default_provider().install_default();
            let data = tempfile::tempdir().unwrap();
            std::fs::write(
                data.path().join("index.html"),
                "<html><head></head><body>Test</body></html>",
            )
            .unwrap();
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let port = listener.local_addr().unwrap().port();
            drop(listener);
            let app = fixture_app(data.path(), PathBuf::new());
            // A pending tunnel registration must survive a same-identity restore,
            // including a rotated owner key or a rejected storage write.
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let mut progress = begin(
                &app,
                Request {
                    mode: if tunnel { Mode::Tunnel } else { Mode::External },
                    port: NonZeroU16::new(port),
                    lan_address: None,
                    language: None,
                    public_origin: (!tunnel).then(|| "https://restore.test".into()),
                    tunnel_server: tunnel.then(|| format!("http://{}", listener.local_addr().unwrap())),
                    tunnel_join_key: None,
                },
            )
            .await
            .unwrap();
            let domain = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    match progress.borrow().clone() {
                        Progress::Ready(ready) => break ready.domain,
                        Progress::Stopped => panic!("site stopped before startup"),
                        Progress::Failed(_) => panic!("fixture domain failed"),
                        Progress::Starting => {}
                    }
                    progress.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            let publication = app.tunnel.subscribe();
            if tunnel {
                assert_eq!(publication.borrow().as_ref().unwrap().snapshot()["state"], "connecting");
            }
            let origin = domain.origin().to_owned();
            let owner_key = domain.owner_key();
            let mut join = format!("{}/channel", origin.replacen("http", "ws", 1))
                .into_client_request()
                .unwrap();
            join.headers_mut().insert("Origin", origin.parse().unwrap());
            let (mut socket, _) = connect_async(join).await.unwrap();
            socket
                .send(Message::Text(
                    json!({
                        "type":"join", "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,
                        "name":"Owner", "ownerKey":owner_key,
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            let credential = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let message = socket.next().await.unwrap().unwrap();
                    if let Message::Text(text) = message {
                        let value: Value = serde_json::from_str(&text).unwrap();
                        if value["type"] == "welcome" {
                            break value["credential"].as_str().unwrap().to_owned();
                        }
                    }
                }
            })
            .await
            .unwrap();
            let client = reqwest::Client::new();
            let backup_url = format!("{origin}/channel/backup");
            let bytes = client
                .get(&backup_url)
                .bearer_auth(&credential)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .bytes()
                .await
                .unwrap();
            let staging = tempfile::tempdir().unwrap();
            let piik_native::backup::StagedBackup::Domain(mut metadata) =
                piik_native::backup::stage(Cursor::new(bytes), staging.path()).unwrap()
            else {
                panic!("domain backup expected")
            };
            let replacement = matches!(cancel, Some(Cancel::AfterDetach)).then(Uuid::new_v4);
            if let Some(id) = replacement {
                let mut different = serde_json::to_value(metadata).unwrap();
                different["state"]["id"] = json!(id);
                metadata = serde_json::from_value(different).unwrap();
            }
            metadata.owner_key = "restored-owner".into();
            let mut archive = vec![];
            piik_native::backup::write_domain(&metadata, &mut archive).unwrap();
            let rejection = reject.then(|| {
                let database = rusqlite::Connection::open(data.path().join("domain/channel.sqlite")).unwrap();
                database.execute_batch("CREATE TRIGGER reject_restore BEFORE INSERT ON domain_user WHEN EXISTS(SELECT 1 FROM checkpoint WHERE instr(body, 'restored-owner') > 0) BEGIN SELECT RAISE(ABORT, 'restore_rejected'); END;").unwrap();
                database
            });

            let (stop, mut stopped) = watch::channel(false);
            let (retiring, entered) = oneshot::channel();
            let (release, release_join) = oneshot::channel();
            let (commands, _receiver) = mpsc::channel(1);
            let previous = Host {
                preparation: tokio::sync::watch::channel(Vec::new()).1,
                relay_capacity: tokio::sync::watch::channel(None).1,
                credential: credential.clone(),
                commands,
                ready: watch::channel(Some(Ok(Uuid::new_v4()))).1,
                stop,
                task: host_task(tokio::spawn(async move {
                    stopped.changed().await.unwrap();
                    retiring.send(()).unwrap();
                    release_join.await.unwrap();
                    Ok(())
                })),
            };
            let permission = {
                let mut registry = app.registry.lock().await;
                registry.hosts.insert(
                    (origin.clone(), domain.identity().0, Uuid::new_v4()),
                    previous,
                );
                registry.permission(&origin).unwrap().clone()
            };
            if cancel.is_some() {
                use tower::ServiceExt;
                let put = || {
                    let request = axum::http::Request::put("/channel/backup")
                        .header("Authorization", format!("Bearer {credential}"))
                        .header("Content-Type", "application/zip")
                        .body(axum::body::Body::from(archive.clone())).unwrap();
                    tokio::spawn(domain.channel_router(axum::Router::new()).oneshot(request))
                };
                tokio::time::timeout(Duration::from_secs(5), async {
                    let blocker = app.host_creation.read().await;
                    let early = put();
                    // Tokio queues new readers behind the waiting writer.
                    while app.host_creation.try_read().is_ok() { tokio::task::yield_now().await; }
                    early.abort();
                    assert!(early.await.unwrap_err().is_cancelled());
                    if let Some(id) = replacement {
                        // Detach precedes the queued writer. Losing this local PUT
                        // cannot leave the tunnel detached or reuse the previous key.
                        assert!(publication.borrow().is_none());
                        assert_eq!(app.registry.lock().await.hosts.len(), 1);
                        assert_ne!(domain.identity().0, id);
                        drop(blocker);
                        entered.await.unwrap();
                        assert_eq!(domain.owner_key(), owner_key);
                        release.send(()).unwrap();
                        let mut publication = publication;
                        let rebound = publication.wait_for(|view| view.as_ref().is_some_and(|v| {
                            let status = v.snapshot();
                            status["state"] == "unavailable" && status["reason"] == "credential"
                        })).await.unwrap();
                        assert!(rebound.as_ref().unwrap().snapshot().get("url").is_none());
                        assert_eq!(domain.identity().0, id);
                        assert_eq!(domain.owner_key(), "restored-owner");
                        assert!(domain.invitation_origin().is_none());
                        return;
                    }
                    drop(app.host_creation.read().await);
                    drop(blocker);
                    assert_eq!(app.registry.lock().await.hosts.len(), 1);
                    assert_eq!(domain.owner_key(), owner_key);

                    // A second PUT proves scratch was released. Once Native has
                    // observed stop, losing the reply must not strand the host.
                    let late = put();
                    entered.await.unwrap();
                    late.abort();
                    assert!(late.await.unwrap_err().is_cancelled());
                    release.send(()).unwrap();
                    drop(app.host_creation.read().await);
                    assert_eq!(domain.owner_key(), "restored-owner");
                    assert!(!publication.has_changed().unwrap());
                }).await.expect("restore cancellation boundary");
                drop(socket);
                app.shutdown().await;
                continue;
            }
            let restore = tokio::spawn(async move {
                client
                    .put(backup_url)
                    .bearer_auth(&credential)
                    .header("Content-Type", "application/zip")
                    .body(archive)
                    .send()
                    .await
                    .unwrap()
            });
            tokio::time::timeout(Duration::from_secs(5), entered)
                .await
                .unwrap()
                .unwrap();
            let requested_at = Instant::now();
            let launcher = tokio::time::timeout(
                Duration::from_millis(200),
                super::super::launcher(State(app.clone())),
            )
            .await;
            let launcher_wait = requested_at.elapsed();
            assert_eq!(
                domain.owner_key(),
                owner_key,
                "retirement precedes authority replacement"
            );
            let creating_app = app.clone();
            let creating_origin = origin.clone();
            let identity = domain.identity();
            let mut creating = tokio::spawn(async move {
                creating_app
                    .ensure_host(
                        &creating_origin,
                        &permission,
                        identity.0,
                        Uuid::new_v4(),
                        "late-old-credential".into(),
                        "Pending host".into(),
                    )
                    .await
            });
            let creation_waits = tokio::time::timeout(Duration::from_millis(50), &mut creating)
                .await
                .is_err();
            release.send(()).unwrap();
            let response = tokio::time::timeout(Duration::from_secs(5), restore)
                .await
                .unwrap()
                .unwrap();
            let status = response.status();
            let created = tokio::time::timeout(Duration::from_secs(5), creating)
                .await
                .unwrap()
                .unwrap();
            let restored_key = domain.owner_key();
            assert!(!publication.has_changed().unwrap(), "restore replaced the tunnel transport");
            drop(socket);
            app.shutdown().await;
            drop(rejection);

            assert!(
                creation_waits,
                "a new host must not start before the restore commits"
            );
            assert!(created.is_ok());
            assert_eq!(
                status,
                if reject {
                    reqwest::StatusCode::CONFLICT
                } else {
                    reqwest::StatusCode::OK
                }
            );
            assert_eq!(
                restored_key,
                if reject {
                    owner_key.as_str()
                } else {
                    "restored-owner"
                }
            );
            assert!(
                launcher.is_ok_and(|response| response.is_ok()),
                "launcher waited {launcher_wait:?} for Native retirement"
            );
            eprintln!("Launcher response while Native retirement was held: {launcher_wait:?}");
        }
    }

    #[test]
    fn a_start_replaces_what_it_names_and_keeps_the_address_of_another_mode() {
        let request = |value: Value| serde_json::from_value::<Request>(value).unwrap();
        let record = Publication::started(
            None,
            &request(json!({"mode":"external", "publicOrigin":"https://piik.example", "language":"en"})),
        );
        // The language of the console is the App's own setting and no part of this record.
        assert_eq!(
            serde_json::to_value(&record).unwrap(),
            json!({"mode":"external", "publicOrigin":"https://piik.example"})
        );
        // A start on the local network names no public address and does not forget the one kept.
        let local = Publication::started(
            Some(record),
            &request(json!({"mode":"local", "lanAddress":"192.0.2.7"})),
        );
        assert_eq!(
            serde_json::to_value(&local).unwrap(),
            json!({"mode":"local", "lanAddress":"192.0.2.7", "publicOrigin":"https://piik.example"})
        );
        // The start a record asks for carries only what its mode uses, so it is always a valid request.
        let start = local.request(Some("zh".into()));
        assert_eq!(start.language.as_deref(), Some("zh"));
        assert!(start.public_origin.is_none() && start.lan_address.as_deref() == Some("192.0.2.7"));
        start.validate().unwrap();
        let again = Publication::started(Some(local), &request(json!({"mode":"external", "publicOrigin":"https://next.example"})));
        let start = again.request(None);
        assert!(start.lan_address.is_none() && start.public_origin.as_deref() == Some("https://next.example"));
        start.validate().unwrap();
        assert_eq!(serde_json::to_value(&again).unwrap()["lanAddress"], "192.0.2.7");
    }

    #[test]
    fn tunnel_launch_keeps_the_server_across_modes_but_never_the_join_key() {
        let request = |value: Value| serde_json::from_value::<Request>(value).unwrap();
        let server = "https://tunnel.example";
        assert!(serde_json::from_value::<Request>(json!({"mode":"relay","relayServer":server})).is_err());
        let start = request(json!({"mode":"tunnel", "tunnelServer":server, "tunnelJoinKey":"test-only"}));
        start.validate().unwrap();
        assert_eq!(start.tunnel_join_key.as_deref(), Some("test-only"));
        assert!(serde_json::to_value(&start).unwrap().get("tunnelJoinKey").is_none());
        let saved = Publication::started(None, &start);
        assert_eq!(serde_json::to_value(&saved).unwrap(), json!({"mode":"tunnel", "tunnelServer":server}));
        let reopened = saved.request(None);
        reopened.validate().unwrap();
        assert_eq!(reopened.tunnel_server.as_deref(), Some(server));
        assert!(reopened.tunnel_join_key.is_none());

        let link = Publication::started(Some(saved), &request(json!({"mode":"link"})));
        assert_eq!(link.tunnel_server.as_deref(), Some(server));
        let reopened = link.request(None);
        reopened.validate().unwrap();
        assert!(reopened.tunnel_server.is_none());
        for invalid in [
            json!({"mode":"tunnel"}),
            json!({"mode":"tunnel", "tunnelServer":"http://tunnel.example"}),
            json!({"mode":"tunnel", "tunnelServer":"https://test.trycloudflare.com"}),
            json!({"mode":"tunnel", "tunnelServer":server, "publicOrigin":"https://site.example"}),
            json!({"mode":"link", "tunnelServer":server}),
            json!({"mode":"local", "tunnelJoinKey":"test-only"}),
        ] {
            assert!(request(invalid).validate().is_err());
        }
    }

    #[test]
    fn startup_request_does_not_freeze_the_http_port_override() {
        let missing: Request = serde_json::from_value(json!({"mode":"local"})).unwrap();
        assert!(missing.port.is_none());
        let request: Request =
            serde_json::from_value(json!({"mode":"local", "port":8787})).unwrap();
        assert_eq!(request.port.unwrap().get(), 8787);
        let saved = serde_json::to_value(Publication::started(None, &request)).unwrap();
        assert_eq!(saved, json!({"mode":"local"}));
        let restored: Publication = serde_json::from_value(saved).unwrap();
        assert!(restored.request(None).port.is_none());
        for port in [0, 65536] {
            assert!(
                serde_json::from_value::<Request>(json!({"mode":"local", "port":port})).is_err()
            );
        }
    }

    #[test]
    fn launch_request_ignores_unknown_fields_and_keeps_known_validation() {
        let local: Request = serde_json::from_value(json!({
            "mode": "local",
            "port": 8787,
            "lanAddress": "192.0.2.7",
            "futureOption": { "enabled": true }
        }))
        .unwrap();
        assert_eq!(local.port.unwrap().get(), 8787);
        assert_eq!(local.lan_address.as_deref(), Some("192.0.2.7"));
        local.validate().unwrap();

        let external: Request = serde_json::from_value(json!({
            "mode": "external",
            "publicOrigin": "https://piik.example",
            "futureFlag": true
        }))
        .unwrap();
        external.validate().unwrap();

        let invalid_external: Request = serde_json::from_value(json!({
            "mode": "external",
            "futureFlag": true
        }))
        .unwrap();
        assert!(invalid_external.validate().is_err());
    }

    #[tokio::test]
    async fn ready_reports_the_current_invitation_certificate_and_preserves_it_on_restore() {
        let http = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let target = format!("http://{}/#piik-app=1", http.local_addr().unwrap());
        let data = tempfile::tempdir().unwrap();
        let domain = Domain::open(data.path(), Some("test-owner"), format!("http://{}", http.local_addr().unwrap()), None, vec![]).unwrap();
        let https = web::LanHttps::bind(Ipv4Addr::LOCALHOST.into(), 0)
            .await
            .unwrap();
        let fingerprint: String =
            ring::digest::digest(&ring::digest::SHA256, https.certificate.as_ref())
                .as_ref()
                .iter()
                .map(|byte| format!("{byte:02X}"))
                .collect();
        let certificate = json!({
            "origin": https.origin(),
            "sha256Fingerprint": fingerprint,
        });
        let ready = Ready::new(target.clone(), Some(&https), domain.clone());
        let post = json!(ready);
        assert_eq!(
            post,
            json!({"target": target, "localCertificate": certificate})
        );
        let mut get = json!({"sites": []});
        ready.describe(&mut get);
        assert_eq!(get["launchId"], json!(ready.launch_id));
        assert_eq!(get["localCertificate"], post["localCertificate"]);
        assert_eq!(get["target"], post["target"]);
        assert_eq!(get["sites"], json!([]));

        let public = Ready::new(target, None, domain);
        assert_eq!(json!(public), json!({"target": public.target}));
        let mut get = json!({});
        public.describe(&mut get);
        assert_eq!(get, json!({"target": public.target, "launchId": public.launch_id}));
    }

    #[tokio::test]
    async fn inner_launch_panic_retires_local_site_and_stops_advertising_ready() {
        use super::super::{host_task, cloudflared::stand_in, Host};
        use std::{path::PathBuf, time::Duration};
        use uuid::Uuid;

        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "<html><body>Test</body></html>").unwrap();
        let programs = tempfile::tempdir().unwrap();
        let program = stand_in::create(programs.path(), "panicking");
        // Record the temporary tunnel config path so the test proves Link::close() awaited child shutdown.
        #[cfg(windows)]
        let script = "@echo off\r\n\
            echo %~3>\"%~dp0config.txt\"\r\n\
            echo {\"message\":\"https://panicking.trycloudflare.com\"}\r\n\
            echo {\"message\":\"Registered tunnel connection\"}\r\n\
            :wait\r\n\
            waitfor /t 1 piik-tunnel-stand-in >nul 2>nul\r\n\
            goto wait\r\n";
        #[cfg(not(windows))]
        let script = "#!/bin/sh\n\
            dir=$(dirname \"$0\")\n\
            printf '%s\\n' \"$3\" > \"$dir/config.txt\"\n\
            printf '{\"message\":\"https://panicking.trycloudflare.com\"}\\n{\"message\":\"Registered tunnel connection\"}\\n'\n\
            while true; do sleep 0.05; done\n";
        std::fs::write(&program, script).unwrap();

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let bind_addr = listener.local_addr().unwrap();
        drop(listener);

        let app = fixture_app(data.path(), program);
        let mut progress = begin(
            &app,
            Request {
                mode: Mode::Link,
                port: NonZeroU16::new(bind_addr.port()),
                lan_address: None,
                language: None,
                public_origin: None,
                tunnel_server: None, tunnel_join_key: None,
            },
        )
        .await
        .unwrap();

        let domain = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match progress.borrow().clone() {
                    Progress::Ready(ready) => break ready.domain,
                    Progress::Stopped => panic!("site stopped before startup"),
                    Progress::Failed(failure) => panic!("site did not start: {}", failure.reason),
                    Progress::Starting => {}
                }
                progress.changed().await.unwrap();
            }
        })
        .await
        .expect("launch becomes ready");

        let mut address = app.launch.lock().await.as_ref().unwrap().control.address.clone();
        tokio::time::timeout(
            Duration::from_secs(10),
            address.wait_for(|state| {
                matches!(state, Some(cloudflared::Address::Published { origin, reachable: None }) if origin == "https://panicking.trycloudflare.com")
            }),
        )
        .await
        .expect("tunnel link publishes address inside run loop")
        .unwrap();

        let config_path = PathBuf::from(
            std::fs::read_to_string(programs.path().join("config.txt"))
                .expect("stand-in recorded tunnel config path")
                .trim(),
        );
        assert!(config_path.exists(), "tunnel config exists while Link is active");

        let (host_stop, mut host_stopped) = watch::channel(false);
        let (retiring, entered) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        let (host_commands, _host_rx) = mpsc::channel(1);
        let host = Host {
            preparation: watch::channel(Vec::new()).1,
            relay_capacity: watch::channel(None).1,
            credential: "cred".into(),
            commands: host_commands,
            ready: watch::channel(Some(Ok(Uuid::new_v4()))).1,
            stop: host_stop,
            task: host_task(tokio::spawn(async move {
                let _ = host_stopped.changed().await;
                let _ = retiring.send(());
                let _ = resume.await;
                Ok(())
            })),
        };
        let permission = {
            let mut registry = app.registry.lock().await;
            let local = registry.local.as_ref().expect("local site registered");
            let origin = local.origin.clone();
            let permission = local.permission.clone();
            registry
                .hosts
                .insert((origin, domain.identity().0, Uuid::new_v4()), host);
            permission
        };

        assert!(!*permission.revoked.borrow());
        assert!(owner_target(&app).await.is_ok());
        assert_eq!(diagnostic_state(&app).await["state"], "ready");

        // Trigger a panic inside the real run loop while OwnedSite holds the active cloudflared::Link.
        let requests = app.launch.lock().await.as_ref().unwrap().control.requests.clone();
        let ask_err = ask(requests, AddressRequest::Panic).await.unwrap_err();
        assert_eq!(ask_err.0, StatusCode::CONFLICT);

        // The registry has dropped the site, but the supervisor is still joining its host.
        tokio::time::timeout(Duration::from_secs(10), entered).await.unwrap().unwrap();
        let state = super::super::launcher_view(&app).await.unwrap();
        let target = owner_target(&app).await;
        let diagnostic = diagnostic_state(&app).await;
        release.send(()).unwrap();
        assert!(state.get("localSite").is_none());
        assert!(state.get("target").is_none());
        assert!(state.get("invitation").is_none());
        assert_eq!(target.unwrap_err().0, StatusCode::CONFLICT);
        assert_eq!(diagnostic["state"], "idle");
        assert!(diagnostic.get("invitation").is_none());

        tokio::time::timeout(
            Duration::from_secs(10),
            progress.wait_for(|state| matches!(state, Progress::Failed(_))),
        )
        .await
        .expect("supervisor publishes Progress::Failed on panic")
        .unwrap();

        // Link::close() completed before Progress::Failed was published, deleting the tunnel config.
        assert!(
            !config_path.exists(),
            "Link::close() must finish stopping the tunnel child before publishing Failed: {}",
            config_path.display()
        );
        // Wait for the supervisor task itself to finish.
        while progress.changed().await.is_ok() {}

        assert!(app.registry.lock().await.local.is_none());
        assert!(*permission.revoked.borrow());
        assert!(app.registry.lock().await.hosts.is_empty());
        assert_eq!(owner_target(&app).await.unwrap_err().0, StatusCode::CONFLICT);
        assert_eq!(check_address(State(app.clone()), Json(AddressSelection { launch_id: None })).await.unwrap_err().0, StatusCode::CONFLICT);
        let mut state = json!({});
        describe(&app, &mut state).await.unwrap();
        assert!(state.get("target").is_none(), "{state}");
        assert!(state.get("invitation").is_none(), "{state}");
        assert_eq!(state["reason"], "local-server");
        let diag = diagnostic_state(&app).await;
        assert_eq!(diag["state"], "failed");
        assert_eq!(diag["reason"], "local-server");
        assert!(diag.get("invitation").is_none(), "{diag}");
        // The HTTP server was stopped and released its listening socket.
        TcpListener::bind(bind_addr).await.expect("rebind after panic retirement");
    }

    #[test]
    fn app_uses_local_assets_unless_a_mirror_is_configured() {
        assert!(matches!(app_asset_base(Err(std::env::VarError::NotPresent)), Ok(None)));
        assert!(matches!(app_asset_base(Ok("self".into())), Ok(None)));
        assert!(matches!(app_asset_base(Ok("piik".into())), Ok(Some(web::AssetBase::Piik))));
        assert!(app_asset_base(Ok("http://insecure.example".into())).is_err());
    }
}
