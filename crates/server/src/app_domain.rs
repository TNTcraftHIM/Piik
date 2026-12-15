//! One App-owned domain, independent of launcher pages and approved remote sites.
#[path = "app_stun.rs"]
mod stun;

use super::{console::Console, stop_hosts, tunnel, ApiResult, App, Permission};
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
    Failed(Failure),
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Ready {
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
            target,
            domain,
            local_certificate: https.map(|https| LocalCertificate {
                origin: https.origin().to_owned(),
                sha256_fingerprint: https.fingerprint(),
            }),
        }
    }
    fn describe(&self, state: &mut Value) {
        state["target"] = json!(self.target);
        if let Some(certificate) = &self.local_certificate {
            state["localCertificate"] = json!(certificate);
        }
    }
}
/// What the launcher sends to a site that is running about its temporary public address.
enum AddressRequest {
    Retry,
    Alternative,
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
    Alternative,
    Check,
    Replace,
    Cancel,
    #[serde(other)]
    Unknown,
}

#[derive(Clone)]
pub(super) struct AddressControl {
    address: watch::Receiver<Option<tunnel::Address>>,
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
                let origin = self.address.borrow().as_ref().and_then(tunnel::Address::origin).map(str::to_owned);
                let Some(origin) = origin else {
                    return Err(no_public_address());
                };
                let reachable = (self.probe)(origin.clone(), None).await;
                ask(self.requests, AddressRequest::Checked { origin: origin.clone(), reachable }).await?;
                return Ok(Json(json!({"origin":origin, "reachable":reachable})));
            }
            AddressAction::Retry => AddressRequest::Retry,
            AddressAction::Alternative => AddressRequest::Alternative,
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
    progress: watch::Receiver<Progress>,
    stop: watch::Sender<bool>,
    /// The carrier's state, for a site published at a temporary address. The address itself is
    /// the site's, and is read there.
    control: AddressControl,
    task: JoinHandle<()>,
}
impl Launch {
    pub async fn close(self) {
        self.stop.send_replace(true);
        if let Err(error) = self.task.await {
            log::error!(target: "piik.app", "App channel task ended: {error}");
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    Local,
    Link,
    External,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Request {
    mode: Mode,
    // A launch override; persisted startup follows Sites::domain_port.
    #[serde(skip_serializing)]
    port: Option<NonZeroU16>,
    lan_address: Option<String>,
    language: Option<String>,
    public_origin: Option<String>,
}

/// How this device's own site is published, as it last started: the one record the launch form
/// opens from and a start with the App reads. An address is kept through a start in another mode,
/// so that choosing its mode again finds it. The port and the language of the console are other
/// facts with their own records, `Sites::domain_port` and `Sites::console_language`.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Publication {
    pub mode: Mode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_origin: Option<String>,
}
impl Publication {
    /// The record after a start by `request`: what the request names replaces, what it leaves
    /// out stays as it was.
    pub fn started(previous: Option<Self>, request: &Request) -> Self {
        let (lan_address, public_origin) = previous
            .map(|record| (record.lan_address, record.public_origin))
            .unwrap_or_default();
        Self {
            mode: request.mode.clone(),
            lan_address: request.lan_address.clone().or(lan_address),
            public_origin: request.public_origin.clone().or(public_origin),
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
        }
    }
}

impl Request {
    fn validate(&self) -> anyhow::Result<()> {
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

pub(super) async fn describe(app: &App, state: &mut Value) -> anyhow::Result<()> {
    let port = app
        .registry
        .lock()
        .await
        .sites
        .domain_port()?
        .map_or(DEFAULT_SITE_PORT, NonZeroU16::get);
    state["sitePort"] = json!(port);
    state["siteAddress"] = json!(format!("http://127.0.0.1:{port}"));
    let addresses = web::lan_addresses().unwrap_or_else(|error| {
        log::warn!(target: "piik.app", "App LAN discovery failed: {error:#}");
        Vec::new()
    });
    let selected = addresses.first().map(|entry| entry.address.as_str()).unwrap_or("");
    state["lan"] = json!({ "addresses": addresses, "selected": selected });
    if let Some(launch) = app.launch.lock().await.as_ref() {
        match &*launch.progress.borrow() {
            Progress::Starting => state["starting"] = json!(true),
            Progress::Ready(ready) => ready.describe(state),
            Progress::Failed(failure) => {
                state["reason"] = json!(failure.reason);
                state["detail"] = json!(failure.display_detail());
            }
        }
        // A temporary public address can be on its way, there, or gone while its site runs.
        if let Some(address) = &*launch.control.address.borrow() {
            state["invitation"] = address_value(address);
        }
    }
    Ok(())
}

fn address_value(address: &tunnel::Address) -> Value {
    match address {
        tunnel::Address::Published { origin, reachable } =>
            json!({"state":"published", "origin":origin, "reachable":reachable}),
        tunnel::Address::AlternativePending => json!({"state":"acquiring","attempt":1,"alternativePending":true}),
        tunnel::Address::Acquiring { attempt } => json!({"state":"acquiring", "attempt":attempt}),
        tunnel::Address::Waiting { attempt, failure, retry_at, manual_at } => json!({
            "state":"acquiring",
            "attempt":attempt,
            "lastFailure":address_failure(*failure),
            "alternativeAvailable":true,
            "retryAfterMs":retry_at.saturating_duration_since(tokio::time::Instant::now()).as_millis(),
            "manualRetryAfterMs":manual_at.map_or(0, |at| at.saturating_duration_since(tokio::time::Instant::now())
                .as_nanos().div_ceil(1_000_000)),
        }),
        tunnel::Address::Unavailable(ended) => {
            let mut state = address_failure(*ended);
            state["state"] = json!("unavailable");
            if !matches!(ended.reason, "tunnel-stopped" | "tunnel-unavailable") {
                state["alternativeAvailable"] = json!(true);
            }
            state
        }
    }
}

pub(super) async fn diagnostic_state(app: &App) -> Value {
    let guard = app.launch.lock().await;
    let Some(launch) = guard.as_ref() else { return json!({"state":"idle"}) };
    let mut status = match &*launch.progress.borrow() {
        Progress::Starting => json!({"state":"starting"}),
        Progress::Ready(_) => json!({"state":"ready"}),
        Progress::Failed(failure) => failure.diagnostic(),
    };
    if let Some(address) = launch.control.address.borrow().as_ref() {
        status["invitation"] = address_value(address);
    }
    status
}

/// Every request the launcher makes of this device's own site: one list for the App and its tests.
pub(super) fn routes() -> axum::Router<Arc<App>> {
    use axum::routing::post;
    axum::Router::new()
        .route("/api/app-launcher/launch", post(launch))
        .route("/api/app-launcher/reopen", post(reopen))
        .route("/api/app-launcher/owner-entry", post(owner_entry))
        .route("/api/app-launcher/address/replace", post(replace_address))
        .route("/api/app-launcher/address/retry", post(retry_address))
        .route("/api/app-launcher/address/alternative", post(alternative_address))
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

async fn alternative_address(State(app): State<Arc<App>>) -> ApiResult {
    launcher_address(&app, AddressAction::Alternative).await
}

async fn retry_address(State(app): State<Arc<App>>) -> ApiResult {
    launcher_address(&app, AddressAction::Retry).await
}

/// Replacing a working address also ends the visits that used it.
async fn replace_address(State(app): State<Arc<App>>) -> ApiResult {
    launcher_address(&app, AddressAction::Replace).await
}

async fn cancel_address(State(app): State<Arc<App>>) -> ApiResult {
    launcher_address(&app, AddressAction::Cancel).await
}

async fn launcher_address(app: &App, action: AddressAction) -> ApiResult {
    let control = app.launch.lock().await.as_ref()
        .map(|launch| launch.control.clone())
        .ok_or_else(|| match action {
            AddressAction::Check => no_public_address(),
            _ => no_temporary_address(),
        })?;
    control.request(action).await
}

/// Whether the public address answers from this computer. It is a report: a failure here can be
/// this computer's own name service or proxy, so nothing is closed or replaced because of it.
async fn check_address(State(app): State<Arc<App>>) -> ApiResult {
    launcher_address(&app, AddressAction::Check).await
}

pub(super) async fn channel_address(app: &App, site: &str, channel: Uuid) -> Option<AddressControl> {
    let registry = app.registry.lock().await;
    if !registry.can_manage_site_address(site) {
        return None;
    }
    let local = registry.local.as_ref()?;
    (local.domain.identity().0 == channel).then(|| local.address.clone()).flatten()
}

fn address_failure(ended: tunnel::Ended) -> Value {
    let mut failure = json!({"reason":ended.reason, "status":ended.status});
    if let Some(provider) = ended.provider() { failure["provider"] = provider; }
    failure
}

fn public_probe() -> Probe {
    Arc::new(|origin, expected| Box::pin(async move {
        let Some(expected) = expected else { return super::verify_site(&origin).await.is_ok() };
        // Only this listener answers the check with 204. Any other Piik, including
        // older versions, answers with its normal marker. Some proxies lack loopback.
        let other_channel = async {
            let mut target = super::health_target(&origin).ok()?;
            target.set_query(Some(&format!("piik-check={expected}")));
            let response = super::probe_site(target, None, None).await.ok()?;
            if response.status() == StatusCode::NO_CONTENT { return None; }
            super::verify_marker(response).await.ok()
        };
        !matches!(tokio::time::timeout(std::time::Duration::from_secs(2), other_channel).await, Ok(Some(())))
    }))
}

/// The carrier's state changed. The site is told where it is reached now, which is the one place
/// that is kept; what this App hosted for pages of an address that went is retired; the launcher
/// and the terminal are told.
async fn publish(
    app: &App,
    domain: &Domain,
    console: &Console,
    state: &watch::Sender<Option<tunnel::Address>>,
    address: tunnel::Address,
) {
    let previous = domain.invitation_origin();
    let invitation = match &address {
        tunnel::Address::Published { origin, .. } => Invitation::Available(origin.clone()),
        tunnel::Address::AlternativePending | tunnel::Address::Acquiring { attempt: 1 } => Invitation::Preparing,
        tunnel::Address::Acquiring { .. } | tunnel::Address::Waiting { .. } => Invitation::Retrying,
        tunnel::Address::Unavailable(_) => Invitation::Unavailable,
    };
    if let Err(error) = domain.set_invitation(invitation) {
        log::warn!(target: "piik.app", "App public address: {error:#}");
    }
    if previous.as_deref() != address.origin() {
        if let Some(retired) = &previous {
            let channel = domain.identity().0;
            let hosts = app.registry.lock().await
                .stop_matching_hosts(|(site, id, _)| site == retired && *id == channel);
            for (key, task) in hosts {
                app.join_host(&key, task).await;
            }
        }
    }
    // The interactive terminal renders this same state with its prompt.
    if !app.terminal_active() {
        let shown = state.borrow();
        let said = shown.as_ref().map(|shown| std::mem::discriminant(shown))
            == Some(std::mem::discriminant(&address)) && previous.as_deref() == address.origin();
        if !said {
            console.invitation(&address);
        } else if matches!(&address, tunnel::Address::Published { reachable: Some(false), .. })
            && matches!(shown.as_ref(), Some(tunnel::Address::Published { reachable: None, .. }))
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
    let ticket = ready.domain.launch_ticket();
    Ok(format!("{}&launch={ticket}", ready.target))
}

pub(super) async fn launch(State(app): State<Arc<App>>, Json(request): Json<Request>) -> ApiResult {
    started(begin(&app, request).await?).await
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
    let saved = {
        let registry = app.registry.lock().await;
        registry
            .sites
            .publication()
            .and_then(|publication| Ok((publication, registry.sites.console_language()?)))
    };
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
    begin_with_probe(app, request, public_probe()).await
}

/// `begin`, with the way a public address is asked for given by the caller.
async fn begin_with_probe(
    app: &Arc<App>,
    request: Request,
    probe: Probe,
) -> Result<watch::Receiver<Progress>, (StatusCode, Json<Value>)> {
    request.validate().map_err(|error| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"reason":"configuration", "detail":error.to_string()})),
        )
    })?;
    let mut current = app.launch.lock().await;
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
    link: Option<tunnel::Link>,
}

async fn save_cooldown(app: &App, before: Option<tunnel::Cooldown>, after: Option<tunnel::Cooldown>) {
    if before == after { return; }
    if let Err(error) = app.registry.lock().await.sites.set_tunnel_cooldown(after) {
        log::warn!(target: "piik.app", "Failed to save temporary address cooldown: {error:#}");
    }
}

async fn retire_site(
    app: &App,
    site: &Mutex<Option<OwnedSite>>,
    address_state: &watch::Sender<Option<tunnel::Address>>,
    mode: &Mode,
) -> Result<(), Failure> {
    let owned = site.lock().await.take();
    let Some(owned) = owned else {
        address_state.send_replace(None);
        return Ok(());
    };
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
    address_state: Arc<watch::Sender<Option<tunnel::Address>>>,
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
        }
    })
}

async fn run(
    app: Arc<App>,
    request: Request,
    mut stopped: watch::Receiver<bool>,
    (mut address_requests, address_state, control): (
        mpsc::Receiver<Asked>,
        Arc<watch::Sender<Option<tunnel::Address>>>,
        AddressControl,
    ),
    progress: Arc<watch::Sender<Progress>>,
    console: Arc<Console>,
    site: Arc<Mutex<Option<OwnedSite>>>,
) -> Result<(), Failure> {
    let routes =
        web::frontend(&app.config.assets).map_err(|error| Failure::new("configuration", error))?;
    let namespace = app
        .registry
        .lock()
        .await
        .sites
        .local_namespace()
        .map_err(|error| Failure::new("configuration", error))?;
    let saved_port = app
        .registry
        .lock()
        .await
        .sites
        .domain_port()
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
    let origin = format!("http://{address}");
    let https = if matches!(request.mode, Mode::Local) {
        Some(local_https(request.lan_address.as_deref(), address.port()).await?)
    } else {
        None
    };
    let stun = match &https {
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
    let domain = Domain::open(
        &app.config.data_root.join("domain"),
        None,
        origin.clone(),
        https.as_ref().map(|lan| lan.origin().to_owned()),
        ice_servers,
    );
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
            .set_invitation(if matches!(request.mode, Mode::Link) { Invitation::Preparing } else { Invitation::None })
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
    {
        let service_domain = domain.clone().with_restores(commands);
        let service = tokio::spawn(async move {
            let result = service_domain
                .serve_with_https(http, https, routes, async move {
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
        let mut registry = app.registry.lock().await;
        // The site started, so this is how it is published until its person starts it otherwise.
        let configured = registry.sites.publication().and_then(|previous| {
            registry.sites.set_started(
                NonZeroU16::new(address.port()).expect("bound TCP port"),
                &Publication::started(previous, &request),
                request.language.as_deref(),
            )
        });
        if let Err(error) = configured {
            return Err(Failure::new("configuration", error));
        }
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
    if !app.terminal_active() {
        console.ready(&origin, invitation.as_deref(), matches!(request.mode, Mode::External));
    }
    // The site is up. Its temporary address is a carrier it outlives, acquired from here on.
    // Keep the Link in OwnedSite so any loop exit or panic retires it through Link::close().
    if matches!(request.mode, Mode::Link) {
        let cooldown = app.registry.lock().await.sites.tunnel_cooldown().unwrap_or_else(|error| {
            log::warn!(target: "piik.app", "Failed to read temporary address cooldown: {error:#}");
            None
        });
        let link = tunnel::Link::acquiring(app.config.cloudflared.clone(), origin.clone(), cooldown);
        let initial = link.address();
        site.lock().await.as_mut().expect("owned site").link = Some(link);
        publish(&app, &domain, &console, &address_state, initial).await;
    }
    log::info!(target: "piik.app", "{}", json!({"event":"site_ready","mode":request.mode}));
    progress.send_replace(Progress::Ready(ready));
    loop {
        tokio::select! {
            _ = stopped.changed() => break Ok(()),
            _ = &mut service_done => break Err(Failure::new("local-server", "The local service stopped")),
            result = async {
                match &stun {
                    Some(socket) => stun::serve(socket).await,
                    None => pending().await,
                }
            } => break Err(Failure::new("local-network", result.err().map(|error| error.to_string())
                .unwrap_or_else(|| "Local discovery stopped".into()))),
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
                            AddressRequest::Alternative => link.use_alternative().await,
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
            Some(request) = restores.recv() => {
                if request.result.is_closed() { continue; }
                if !domain.is_owner_credential(&request.credential) {
                    let _ = request.result.send(Err("forbidden".into()));
                    continue;
                }
                if request.metadata.state.hosting_mode() == HostingMode::Hosted {
                    let _ = request.result.send(Err("hosted_channel_requires_server".into()));
                    continue;
                }
                // Keep host creation exclusive through shutdown and replacement;
                // ordinary registry reads do not wait for Native retirement.
                let creation = app.host_creation.write().await;
                let (restart, hosts): (Vec<_>, Vec<_>) = app.registry.lock().await
                    .take_domain_hosts(&domain)
                    .map(|(key, host)| ((key, host.credential.clone()), host))
                    .unzip();
                stop_hosts(hosts).await;
                let result = domain.restore(request.metadata, &request.credential);
                drop(creation);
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
        let saved = tunnel::Cooldown {
            attempt: 1,
            retry_at: now + std::time::Duration::from_secs(96),
            manual_at: now + std::time::Duration::from_micros(21_000_001),
        };
        let link = tunnel::Link::acquiring("missing".into(), String::new(), Some(saved));
        let waiting = link.address();
        let state = address_value(&waiting);
        assert_eq!(state["alternativeAvailable"], true);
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
            registry: Mutex::new(Registry {
                sites: super::super::sites::Sites::open(data).unwrap(),
                approvals: BTreeMap::new(),
                hosts: BTreeMap::new(),
                local: None,
            }),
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
    async fn external_address_checks_the_running_site_before_publication() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = tempfile::tempdir().unwrap();
        std::fs::write(data.path().join("index.html"), "<html><head></head><body>Test</body></html>").unwrap();
        let app = fixture_app(data.path(), Default::default());
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        for different in [true, false] {
            let probe: Probe = Arc::new(move |_, expected| Box::pin(async move {
                let local = format!("http://{address}");
                let check = public_probe();
                assert!(check(local.clone(), None).await);
                check(local, if different { Some(Uuid::new_v4()) } else { expected }).await
            }));
            let progress = begin_with_probe(&app, Request {
                mode: Mode::External, port: NonZeroU16::new(address.port()), lan_address: None,
                language: None, public_origin: Some("https://proxy.test".into()),
            }, probe).await.unwrap();
            let result = started(progress).await;
            let registry = app.registry.lock().await;
            let saved = registry.sites.publication().unwrap();
            if different {
                let (_, Json(error)) = result.unwrap_err();
                assert_eq!(error["reason"], "different-channel");
                assert!(saved.is_none() && registry.local.is_none());
            } else {
                assert!(result.is_ok());
                let domain = &registry.local.as_ref().unwrap().domain;
                assert_eq!(domain.invitation_origin().as_deref(), Some("https://proxy.test"));
                assert_eq!(saved.unwrap().public_origin, domain.invitation_origin());
            }
        }
        app.launch.lock().await.take().unwrap().close().await;
    }

    #[tokio::test]
    async fn a_site_outlives_its_public_address() {
        use super::super::tunnel::stand_in;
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
        }, probe).await.unwrap();
        let domain = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                match progress.borrow().clone() {
                    Progress::Ready(ready) => break ready.domain,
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
        let send = |path: &'static str, as_json: bool| {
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
                    .oneshot(request.body(axum::body::Body::from("{}")).unwrap())
                    .await
                    .unwrap();
                let status = response.status();
                let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
                (status, serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null))
            }
        };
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
        app.registry.lock().await.grant(remote).unwrap();
        assert!(channel_address(&app, remote, channel).await.is_none());
        assert!(channel_address(&app, domain.origin(), Uuid::new_v4()).await.is_none());
        // A reconnecting tab can see the registered local channel before the
        // launcher publishes Ready. Its address subscription must already work.
        let ready_progress = {
            let mut launch = app.launch.lock().await;
            std::mem::replace(&mut launch.as_mut().unwrap().progress, watch::channel(Progress::Starting).1)
        };
        let mut control = channel_address(&app, domain.origin(), channel).await.unwrap();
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
        assert_eq!(control.clone().request(AddressAction::Replace).await.unwrap().0, json!({"asked":true}));
        assert_eq!(send("alternative", false).await.0, StatusCode::FORBIDDEN);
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
        becomes(json!({"state":"unavailable", "reason":"tunnel-exited", "alternativeAvailable":true, "status":3, "provider":{"stage":"edge-registered"}})).await;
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
        use super::super::tunnel::stand_in;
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
        }).await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10),
            progress.wait_for(|state| !matches!(state, Progress::Starting)),
        ).await.expect("site starts").unwrap();
        assert!(matches!(&*progress.borrow(), Progress::Ready(_)));
        let mut address = app.launch.lock().await.as_ref().unwrap().control.address.clone();
        tokio::time::timeout(std::time::Duration::from_secs(10),
            address.wait_for(|address| matches!(address, Some(tunnel::Address::Published { reachable: None, .. }))),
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

        for reject in [false, true] {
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
            let mut progress = begin(
                &app,
                Request {
                    mode: Mode::External,
                    port: NonZeroU16::new(port),
                    lan_address: None,
                    language: None,
                    public_origin: Some("https://restore.test".into()),
                },
            )
            .await
            .unwrap();
            let domain = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    match progress.borrow().clone() {
                        Progress::Ready(ready) => break ready.domain,
                        Progress::Failed(_) => panic!("fixture domain failed"),
                        Progress::Starting => {}
                    }
                    progress.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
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
        assert_eq!(get["localCertificate"], post["localCertificate"]);
        assert_eq!(get["target"], post["target"]);
        assert_eq!(get["sites"], json!([]));

        let public = Ready::new(target, None, domain);
        assert_eq!(json!(public), json!({"target": public.target}));
        let mut get = json!({});
        public.describe(&mut get);
        assert_eq!(get, json!(public));
    }

    #[tokio::test]
    async fn inner_launch_panic_retires_local_site_and_stops_advertising_ready() {
        use super::super::{host_task, tunnel::stand_in, Host};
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
            },
        )
        .await
        .unwrap();

        let domain = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match progress.borrow().clone() {
                    Progress::Ready(ready) => break ready.domain,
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
                matches!(state, Some(tunnel::Address::Published { origin, reachable: None }) if origin == "https://panicking.trycloudflare.com")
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

        // Trigger a panic inside the real run loop while OwnedSite holds the active tunnel::Link.
        let requests = app.launch.lock().await.as_ref().unwrap().control.requests.clone();
        let ask_err = ask(requests, AddressRequest::Panic).await.unwrap_err();
        assert_eq!(ask_err.0, StatusCode::CONFLICT);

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
        assert_eq!(check_address(State(app.clone())).await.unwrap_err().0, StatusCode::CONFLICT);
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
}
