//! Local approval owns site access; the App owns each admitted site's room hosts.
#[path = "app_backup.rs"]
mod backup;
#[path = "app_captures.rs"]
mod captures;
#[path = "app_console.rs"]
mod console;
#[path = "app_terminal.rs"]
mod terminal;
pub use terminal::Notice as TerminalNotice;
#[path = "app_diagnostics.rs"]
mod diagnostics;
#[path = "app_session_history.rs"]
pub(crate) mod session_history;
#[path = "app_domain.rs"]
mod hosted;
#[path = "app_tunnel.rs"]
mod tunnel;
#[path = "app_sites.rs"]
mod sites;
#[path = "app_cloudflared.rs"]
mod cloudflared;

#[path = "app_events.rs"]
pub(crate) mod events;
pub use events::ControlEvent;

#[path = "app_voice_shortcuts.rs"]
mod voice_shortcuts;
#[path = "app_whip.rs"]
mod whip;

#[path = "app_page.rs"]
pub mod page;

use crate::{app_tls, web};
use anyhow::{anyhow, bail, Result};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Path, State,
    },
    http::{header, HeaderMap, Request as HttpRequest, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Extension, Json, Router,
};
use captures::PageCaptures;
use futures_util::{
    future::{AbortHandle, Abortable, BoxFuture, Shared},
    stream::FuturesUnordered,
    FutureExt, SinkExt, StreamExt,
};
use piik_core::host::NewRoom;
use piik_core::PRODUCT_VERSION;
use piik_native::{
    capture::{CaptureOptions, EncodingExecution, Settings, Target, VideoCodecMode},
    diagnostics::LauncherOpenMilestones,
    input::{Desktop, Mode, SourceView},
    peer::{
        CaptureAudio, CaptureLease, ExternalLease, SourceAudioSettings, SourceAudioState,
        SourceMicrophoneSettings,
    },
    session::{self, CaptureEdit, HostCommand, Hosting, OpenRoom},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, future::Future, path::PathBuf, sync::{Arc, Weak}, time::{Duration, Instant}};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot, watch, Mutex},
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use tower_http::services::ServeDir;
use uuid::Uuid;

const IO_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const EXTERNAL_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const LAUNCHER_OPEN_PATH: &str = "/api/app-launcher/open";
const MAX_PAGE_REPORT_BYTES: usize = 16 * 1024 * 1024;
const MAX_REQUEST_BYTES: usize = 256 * 1024;
const SERVICE: &str = "piik-app";
const BUILD_VERSION: &str = match option_env!("PIIK_BUILD_VERSION") {
    Some(value) => value,
    None => "development",
};
const BUILD_REVISION: &str = match option_env!("PIIK_BUILD_REVISION") {
    Some(value) => value,
    None => "development",
};
const PACKAGE_TARGET: &str = match option_env!("PIIK_BUILD_TARGET") {
    Some(value) => value,
    None => "",
};

pub type WebsitePermissionReset =
    Arc<dyn Fn(String, oneshot::Sender<std::result::Result<(), String>>) -> bool + Send + Sync>;

pub type NavigationReply = oneshot::Sender<std::result::Result<(), ()>>;

#[derive(Clone, Default)]
pub struct WindowVisit {
    pub(crate) local: bool,
    pub(crate) entry: Option<String>,
}

#[derive(Clone)]
pub struct WindowNavigation {
    // None retires the embedded destination, including any pending site checks.
    latest: Arc<std::sync::Mutex<Option<u64>>>,
    dispatch: Arc<dyn Fn(String, WindowVisit, NavigationReply) -> bool + Send + Sync>,
}

impl WindowNavigation {
    pub fn new(dispatch: impl Fn(String, WindowVisit, NavigationReply) -> bool + Send + Sync + 'static) -> Self {
        Self { latest: Arc::new(std::sync::Mutex::new(Some(0))), dispatch: Arc::new(dispatch) }
    }

    pub(crate) fn available(&self) -> bool {
        self.latest.lock().unwrap().is_some()
    }

    pub(crate) fn use_browser(&self) {
        *self.latest.lock().unwrap() = None;
    }
}

pub use session::QuitImpact;
pub use sites::QuitPreference;
pub use crate::app_tls::Trust as SiteTrust;

pub(crate) const WINDOW_CONTROLS: &str = include_str!("../../../src/client/ui/window-controls.json");

pub(crate) fn quit_copy(language: &str, impact: QuitImpact) -> (&'static Value, &'static str) {
    static CONTROLS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
        serde_json::from_str(WINDOW_CONTROLS).expect("window controls")
    });
    let labels = &CONTROLS["labels"];
    let copy = labels.get(language).unwrap_or(&labels["en"]);
    let key = match (impact.rooms, impact.sharing) {
        (true, true) => "quitBoth",
        (true, false) => "quitRooms",
        _ => "quitSharing",
    };
    (copy, copy[key].as_str().expect("quit message"))
}

/// Query live App state from the shell without keeping a retired runtime alive.
#[derive(Clone, Default)]
pub struct QuitCheck(Arc<std::sync::OnceLock<(Weak<App>, tokio::runtime::Handle)>>);

impl QuitCheck {
    #[cfg(all(windows, feature = "capture"))]
    pub(crate) fn pending_control(&self, publication: Uuid, controller: Uuid, intent: Uuid) -> bool {
        self.0.get().and_then(|(app, _)| app.upgrade()).is_some_and(|app| {
            app.window_navigation_available() && app.desktop.pending_control(publication, controller, intent)
        })
    }

    // Native dialogs commit the preference on the UI thread before stopping the App.
    pub fn remember(&self, choice: QuitPreference) -> Result<()> {
        let app = self.0.get().and_then(|(app, _)| app.upgrade())
            .ok_or_else(|| anyhow::anyhow!("App settings are unavailable"))?;
        let result = app.sites.blocking_lock().set_quit_preference(choice);
        result
    }

    pub fn ask(&self, allow_background: bool, reply: impl FnOnce(QuitImpact, QuitPreference) + Send + 'static) {
        if let Some((app, runtime)) = self.0.get() {
            let app = app.upgrade();
            runtime.spawn(async move {
                let Some(app) = app else { return reply(QuitImpact::default(), QuitPreference::Ask); };
                let choice = match app.quit_preference().await {
                    QuitPreference::Background if !allow_background => QuitPreference::Ask,
                    choice => choice,
                };
                let impact = if choice == QuitPreference::Ask { app.quit_impact().await } else { QuitImpact::default() };
                reply(impact, choice);
            });
        } else {
            reply(QuitImpact::default(), QuitPreference::Ask);
        }
    }
}

pub struct Config {
    pub data_root: PathBuf,
    pub assets: PathBuf,
    pub open_browser: bool,
    /// Startup presentation only; never a source of permission or service state.
    pub terminal_notice: Option<TerminalNotice>,
    pub page_player: Option<page::Dispatcher>,
    pub website_permission_reset: Option<WebsitePermissionReset>,
    pub window_navigation: Option<WindowNavigation>,
    pub cloudflared: PathBuf,
    pub ice_servers: Vec<Value>,
}

/// Plain entry for a local launcher. Invitations and auto-start parameters belong to the initial entry only.
pub(crate) fn launcher_address(port: u16) -> String {
    format!("http://127.0.0.1:{port}/app")
}

/// Which URL the browser fallback opens when handing off from a native window.
#[cfg_attr(not(any(all(windows, feature = "capture"), test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BrowserTarget {
    /// Open the App's plain launcher (`/app`), dropping startup auto-open parameters.
    Launcher,
    /// Open the App's initial startup entry (including `?start=1` when configured).
    InitialEntry,
}

/// Native confirmation fallback when a pending Quit handoff cannot start an interactive TUI.
#[cfg_attr(not(any(all(windows, feature = "capture"), test)), allow(dead_code))]
pub(crate) struct NativeQuitConfirm {
    pub(crate) start: Box<dyn FnOnce(QuitImpact, oneshot::Sender<bool>) -> Result<()> + Send>,
    pub(crate) tray: Option<Box<dyn FnOnce(Option<bool>) + Send>>,
}

impl NativeQuitConfirm {
    async fn ask(self, impact: QuitImpact) -> Result<bool> {
        let (send, receive) = oneshot::channel();
        let decision = match (self.start)(impact, send) {
            Ok(()) => receive.await.map_err(|_| anyhow!("Piik quit confirmation closed without an answer")),
            Err(error) => Err(error),
        };
        // A tray handoff keeps the original prompt active until we release it for another Exit.
        if let Some(tray) = self.tray {
            if let Err(error) = &decision {
                log::warn!(target: "piik.app", "Keeping Piik running: {error:#}");
            }
            if !matches!(decision, Ok(true)) {
                tray(decision.ok());
                return Ok(false);
            }
        }
        decision
    }
}

/// A one-shot transition from an embedded window to the browser, retaining the tray or terminal.
#[cfg_attr(not(any(all(windows, feature = "capture"), test)), allow(dead_code))]
pub(crate) struct BrowserModeRequest {
    pub(crate) notice: Option<TerminalNotice>,
    pub(crate) target: BrowserTarget,
    pub(crate) open_browser: bool,
    pub(crate) console_attached: bool,
    pub(crate) pending_quit: Option<QuitImpact>,
    pub(crate) confirm_quit_without_terminal: Option<NativeQuitConfirm>,
}
struct Permission {
    data_id: Uuid,
    // Scoped to this live approval, even when a restart restores the same data directory.
    diagnostic_instance: Uuid,
    revoked: watch::Sender<bool>,
}
impl Permission {
    fn new(data_id: Uuid) -> Self {
        Self {
            data_id,
            diagnostic_instance: Uuid::new_v4(),
            revoked: watch::channel(false).0,
        }
    }
}
type PreparationView = watch::Receiver<Vec<piik_native::peer::PreparationAttempt>>;
type RelayCapacityView = watch::Receiver<Option<piik_native::session::RelayCapacityState>>;
struct Host {
    preparation: PreparationView,
    relay_capacity: RelayCapacityView,
    credential: String,
    commands: mpsc::Sender<HostCommand>,
    ready: watch::Receiver<Option<Result<Uuid, String>>>,
    stop: watch::Sender<bool>,
    task: HostTask,
}
type HostTask = Shared<BoxFuture<'static, ()>>;

impl Host {
    fn finished(&self) -> bool {
        self.task.clone().now_or_never().is_some()
    }
}
type HostKey = (String, Uuid, Uuid);
struct LocalSite {
    origin: String,
    /// The running site, which is where its invitation is kept and so where it is read.
    domain: crate::domain::Domain,
    mode: hosted::Mode,
    permission: Arc<Permission>,
    address: Option<hosted::AddressControl>,
}
impl LocalSite {
    /// Where people outside are invited to, or nowhere for now.
    fn invitation(&self) -> Option<String> {
        self.domain.invitation_origin()
    }
}
struct Registry {
    approvals: BTreeMap<String, Arc<Permission>>,
    hosts: BTreeMap<HostKey, Host>,
    local: Option<LocalSite>,
}
impl Registry {
    fn can_manage_site_address(&self, site: &str) -> bool {
        self.local.as_ref().is_some_and(|local| {
            local.origin == site && matches!(local.mode, hosted::Mode::Link | hosted::Mode::Tunnel)
        })
    }

    fn stop_matching_hosts(&self, matches: impl Fn(&HostKey) -> bool) -> Vec<(HostKey, HostTask)> {
        self.hosts.iter().filter(|(key, _)| matches(key)).map(|(key, host)| {
            host.stop.send_replace(true);
            (key.clone(), host.task.clone())
        }).collect()
    }

    fn take_domain_hosts<'a>(
        &'a mut self,
        domain: &'a crate::domain::Domain,
    ) -> impl Iterator<Item = (HostKey, Host)> + 'a {
        let domain_id = domain.identity().0;
        self.hosts.extract_if(.., move |(site, id, _), _| {
            *id == domain_id && domain.allows_origin(site)
        })
    }

    fn owned_loopback(&self, site: &str) -> Option<&str> {
        self.local
            .as_ref()
            .filter(|local| {
                matches!(local.mode, hosted::Mode::Local)
                    && local.invitation().as_deref() == Some(site)
            })
            .map(|local| local.origin.as_str())
    }

    fn permission(&self, site: &str) -> Option<&Arc<Permission>> {
        self.local
            .as_ref()
            .filter(|local| local.origin == site)
            .map(|local| &local.permission)
            .or_else(|| self.approvals.get(site))
    }
}
type CaptureCatalog = Option<Result<Value, String>>;
type CaptureTargets = watch::Receiver<CaptureCatalog>;
#[derive(Clone, Copy)]
enum CaptureCatalogKind { Targets, Microphones }

#[derive(Default)]
struct CaptureTargetReader {
    active: Mutex<Weak<watch::Sender<CaptureCatalog>>>,
    #[cfg(test)]
    test_read: Option<Arc<dyn Fn() -> BoxFuture<'static, Result<Value>> + Send + Sync>>,
}

struct App {
    config: Config,
    quit_settings: bool,
    terminal_active: std::sync::atomic::AtomicBool,
    trust: app_tls::Trust,
    port: u16,
    token: String,
    host_creation: tokio::sync::RwLock<()>,
    sites: Arc<Mutex<sites::Sites>>,
    permission_tasks: tokio_util::task::TaskTracker,
    registry: Mutex<Registry>,
    tunnel: tunnel::Control,
    closing: watch::Sender<bool>,
    launch: Mutex<Option<hosted::Launch>>,
    desktop: Desktop,
    voice_shortcuts: voice_shortcuts::Owner,
    external_inputs: whip::Inputs,
    capture_targets: CaptureTargetReader,
    capture_microphones: CaptureTargetReader,
}

impl CaptureTargetReader {
    async fn read(&self, kind: CaptureCatalogKind, windows: Option<&page::Dispatcher>) -> CaptureTargets {
        let mut active = self.active.lock().await;
        if let Some(result) = active.upgrade() {
            if result.borrow().is_none() {
                return result.subscribe();
            }
        }
        let (result, read) = watch::channel(None);
        let result = Arc::new(result);
        *active = Arc::downgrade(&result);
        #[cfg(test)]
        let test_read = self.test_read.clone();
        let windows = windows.cloned();
        tokio::spawn(async move {
            #[cfg(test)]
            let catalog = match test_read {
                Some(read) => read().await,
                None => kind.read(windows.as_ref()).await,
            };
            #[cfg(not(test))]
            let catalog = kind.read(windows.as_ref()).await;
            result.send_replace(Some(catalog.map_err(|error| error.to_string())));
        });
        read
    }
}

impl CaptureCatalogKind {
    async fn read(self, windows: Option<&page::Dispatcher>) -> Result<Value> {
        match self {
            Self::Targets => capture_targets(windows).await,
            Self::Microphones => tokio::task::spawn_blocking(|| {
                Ok(serde_json::to_value(piik_native::capture::microphones()?)?)
            }).await?,
        }
    }
}

fn control_event_message(pages: &page::Connection, event: ControlEvent) -> Message {
    if let ControlEvent::PageClosed { page_id } = event {
        pages.close_page(page_id);
    }
    Message::Text(event.into_value().to_string().into())
}

async fn send_page_media_changes(
    writer: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    pages: std::collections::BTreeSet<Uuid>,
) -> Result<()> {
    for page_id in pages {
        send_control(writer, ControlEvent::PageMediaChanged { page_id }.into_value()).await?;
    }
    Ok(())
}

fn null_reply(
    id: String,
    work: impl Future<Output = Result<()>> + Send + 'static,
) -> BoxFuture<'static, Value> {
    async move { control_reply(id, work.await.map(|()| Value::Null)) }.boxed()
}

fn control_reply(id: String, result: Result<Value>) -> Value {
    match result {
        Ok(value) => json!({"id":id,"result":value}),
        Err(error) => json!({"id":id,"error":error.to_string()}),
    }
}

struct PendingReply<C> {
    id: String,
    cancel: C,
    work: BoxFuture<'static, Result<Value>>,
}

async fn next_reply<C>(slot: &mut Option<PendingReply<C>>) -> Value {
    let Some(call) = slot.as_mut() else {
        return std::future::pending().await;
    };
    let result = (&mut call.work).await;
    let call = slot.take().expect("completed call");
    control_reply(call.id, result)
}

async fn catalog_reply(pending: &mut Option<(String, CaptureTargets)>) -> Value {
    let Some((_, read)) = pending.as_mut() else { return std::future::pending().await; };
    let result = match read.wait_for(Option::is_some).await {
        Ok(value) => value.as_ref().expect("capture catalog resolved").clone(),
        Err(_) => Err("capture_targets_failed".into()),
    };
    let (id, _) = pending.take().expect("capture catalog pending");
    control_reply(id, result.map_err(anyhow::Error::msg))
}

impl App {
    fn terminal_active(&self) -> bool {
        self.terminal_active.load(std::sync::atomic::Ordering::Relaxed)
    }

    #[cfg(test)]
    fn new(config: Config, port: u16, sites: sites::Sites, quit_settings: bool, trust: SiteTrust) -> Result<Self> {
        let approvals = sites.approved()?;
        Ok(Self::from_loaded(config, port, sites, approvals, quit_settings, trust))
    }

    fn from_loaded(
        config: Config,
        port: u16,
        sites: sites::Sites,
        approved: BTreeMap<String, Uuid>,
        quit_settings: bool,
        trust: SiteTrust,
    ) -> Self {
        let approvals = approved
            .into_iter()
            .map(|(site, id)| (site, Arc::new(Permission::new(id))))
            .collect();
        Self {
            desktop: Desktop::new(),
            external_inputs: whip::Inputs::default(),
            capture_targets: CaptureTargetReader::default(),
            capture_microphones: CaptureTargetReader::default(),
            voice_shortcuts: voice_shortcuts::Owner::default(),
            trust,
            config,
            quit_settings,
            terminal_active: Default::default(),
            port,
            token: Uuid::new_v4().to_string(),
            host_creation: Default::default(),
            sites: Arc::new(Mutex::new(sites)),
            permission_tasks: Default::default(),
            registry: Mutex::new(Registry {
                approvals,
                hosts: BTreeMap::new(),
                local: None,
            }),
            tunnel: Default::default(),
            closing: watch::channel(false).0,
            launch: Mutex::new(None),
        }
    }

    async fn sites_io<T, F>(&self, op: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut sites::Sites) -> Result<T> + Send + 'static,
    {
        let mut sites = self.sites.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || op(&mut sites))
            .await
            .map_err(|error| anyhow!("App settings worker failed: {error}"))?
    }

    async fn grant_site(self: &Arc<Self>, site: &str) -> Result<()> {
        let _ = self.grant_site_if(site, || true).await?;
        Ok(())
    }

    /// Acquire `sites` in the caller, check `closing`, current permission, and `still_valid()`
    /// before synchronously handing `sites_guard` to an App-tracked commit task. Cancelling
    /// while queued on `sites` spawns nothing and has zero side effects.
    async fn grant_site_if(
        self: &Arc<Self>,
        site: &str,
        still_valid: impl FnOnce() -> bool,
    ) -> Result<bool> {
        if *self.closing.borrow() {
            bail!("App is shutting down");
        }
        let mut sites_guard = self.sites.clone().lock_owned().await;
        if *self.closing.borrow() {
            bail!("App is shutting down");
        }
        if self.registry.lock().await.permission(site).is_some() {
            return Ok(still_valid());
        }
        // Check shutdown and caller validity synchronously with zero `.await` before spawn
        // so `App::shutdown`'s `sites` barrier strictly seals all permission commits.
        if *self.closing.borrow() {
            bail!("App is shutting down");
        }
        if !still_valid() {
            return Ok(false);
        }
        let app = Arc::clone(self);
        let site = site.to_owned();
        let (tx, rx) = oneshot::channel();
        self.permission_tasks.spawn(async move {
            let result: Result<()> = async {
                let owned_site = site.clone();
                let (sites_guard, approved) = tokio::task::spawn_blocking(move || {
                    let result = sites_guard.approve(&owned_site, true, false);
                    (sites_guard, result)
                })
                .await
                .map_err(|error| anyhow!("App settings worker failed: {error}"))?;
                let id = approved?;
                let mut registry = app.registry.lock().await;
                if registry.permission(&site).is_none() {
                    let permission = Arc::new(Permission::new(id));
                    if *app.closing.borrow() {
                        permission.revoked.send_replace(true);
                    }
                    registry.approvals.insert(site.clone(), permission);
                    log::info!(target: "piik.app", "{}", json!({"event":"site_permission","allowed":true,"origin":site}));
                }
                drop(registry);
                drop(sites_guard);
                Ok(())
            }
            .await;
            let _ = tx.send(result);
        });
        rx.await
            .map_err(|_| anyhow!("App permission task exited unexpectedly"))??;
        Ok(true)
    }

    async fn revoke_site(self: &Arc<Self>, site: &str) -> Result<RevokeSite> {
        if *self.closing.borrow() {
            bail!("App is shutting down");
        }
        // Acquire `sites` and validate in the caller BEFORE spawning so cancellation while
        // queued leaves no ghost revoke task behind.
        let mut sites_guard = self.sites.clone().lock_owned().await;
        if *self.closing.borrow() {
            bail!("App is shutting down");
        }
        let current_invitation = {
            let registry = self.registry.lock().await;
            if registry
                .local
                .as_ref()
                .is_some_and(|local| local.origin == site)
            {
                return Ok(RevokeSite::Conflict);
            }
            registry
                .local
                .as_ref()
                .is_some_and(|local| local.invitation().as_deref() == Some(site))
        };
        if *self.closing.borrow() {
            bail!("App is shutting down");
        }
        let app = Arc::clone(self);
        let site = site.to_owned();
        let (tx, rx) = oneshot::channel();
        // Hand `sites_guard` synchronously to one App-tracked task so once SQLite revocation
        // begins, caller cancellation cannot split durable state from live permissions/hosts.
        self.permission_tasks.spawn(async move {
            let result: Result<RevokeSite> = async {
                let owned_site = site.clone();
                let (sites_guard, saved) = tokio::task::spawn_blocking(move || {
                    let result = sites_guard.approve(&owned_site, false, current_invitation);
                    (sites_guard, result)
                })
                .await
                .map_err(|error| anyhow!("App settings worker failed: {error}"))?;
                saved?;
                app.trust.forget(&site);
                log::info!(target: "piik.app", "{}", json!({"event":"site_permission","allowed":false,"origin":site}));
                let stopping = {
                    let mut registry = app.registry.lock().await;
                    if let Some(permission) = registry.approvals.remove(&site) {
                        permission.revoked.send_replace(true);
                    }
                    registry.stop_matching_hosts(|(origin, ..)| origin == &site)
                };
                // Durable SQLite state, trust, in-memory approvals, and host stop signals have
                // all converged; release `sites` before joining hosts so unrelated launcher reads
                // and subsequent re-approvals are not blocked by a slow-stopping host.
                drop(sites_guard);
                for (key, task) in stopping {
                    app.join_host(&key, task).await;
                }
                Ok(RevokeSite::Revoked)
            }
            .await;
            let _ = tx.send(result);
        });
        rx.await
            .map_err(|_| anyhow!("App permission task exited unexpectedly"))?
    }

    async fn hello(
        &self,
        site: &str,
        permission: &Arc<Permission>,
        channel: Uuid,
        user: Uuid,
        credential: String,
        name: String,
    ) -> Result<(
        mpsc::Sender<HostCommand>,
        PreparationView,
        watch::Receiver<Option<Result<Uuid, String>>>,
        RelayCapacityView,
        Uuid,
    )> {
        let (commands, mut ready, preparation, relay_capacity) = self
            .ensure_host(site, permission, channel, user, credential, name)
            .await?;
        loop {
            let current = ready.borrow_and_update().clone();
            if let Some(result) = current {
                let endpoint = result.map_err(anyhow::Error::msg)?;
                return Ok((commands, preparation, ready, relay_capacity, endpoint));
            }
            ready
                .changed()
                .await
                .map_err(|_| anyhow!("hosting_unavailable"))?;
        }
    }

    async fn ensure_host(
        &self,
        site: &str,
        permission: &Arc<Permission>,
        channel: Uuid,
        user: Uuid,
        credential: String,
        name: String,
    ) -> Result<(
        mpsc::Sender<HostCommand>,
        watch::Receiver<Option<Result<Uuid, String>>>,
        PreparationView,
        RelayCapacityView,
    )> {
        let key = (site.to_owned(), channel, user);
        let (_creation, mut registry) = loop {
            let creation = self.host_creation.read().await;
            let registry = self.registry.lock().await;
            if *self.closing.borrow() {
                bail!("hosting_unavailable");
            }
            if !registry.permission(site).is_some_and(|current| Arc::ptr_eq(current, permission)) {
                bail!("site_not_approved");
            }
            let Some(host) = registry.hosts.get(&key).filter(|host| host.finished() || *host.stop.borrow()) else {
                break (creation, registry);
            };
            let task = host.task.clone();
            drop(registry);
            drop(creation);
            self.join_host(&key, task).await;
        };
        if let Some(host) = registry.hosts.get(&key) {
            if host.credential != credential {
                bail!("owner_mismatch");
            }
        } else {
            let (commands, receiver) = mpsc::channel(64);
            let (ready, admitted) = watch::channel(None);
            let (stop, mut stopped) = watch::channel(false);
            let (dial_origin, routing) = match registry.owned_loopback(site) {
                Some(origin) => (origin, session::Routing::OwnedListener),
                None => {
                    let target = url::Url::parse(site)?;
                    let routing = match app_tls::tls_host(&target) {
                        Some(_) => session::Routing::ConfiguredWithTls(Arc::new(self.trust.config(&target, None)?)),
                        None => session::Routing::Configured,
                    };
                    (site, routing)
                }
            };
            let config = session::Config {
                url: format!("{}/channel", dial_origin.replacen("http", "ws", 1)),
                origin: site.to_owned(),
                name,
                credential: Some(credential.clone()),
                server_udp: None,
                owner_key: None,
            };
            let (preparation, observation) = watch::channel(Vec::new());
            let (relay_capacity, relay_capacity_view) = watch::channel(None);
            let management = Hosting {
                preparation: Some(preparation),
                relay_capacity: Some(relay_capacity),
                desktop: Some(self.desktop.clone()),
                // An approved origin owns this namespace. Remote UUIDs only select
                // data inside it, after run_host verifies the real Domain Welcome.
                directory: self
                    .config
                    .data_root
                    .join("rooms")
                    .join(permission.data_id.to_string())
                    .join(channel.to_string())
                    .join(user.to_string()),
                identity: (channel, user),
                commands: receiver,
                ready,
            };
            let task = tokio::spawn(session::run_host(
                routing,
                config,
                vec![],
                Some(management),
                None,
                async move {
                    let _ = stopped.changed().await;
                },
            ));
            registry.hosts.insert(
                key.clone(),
                Host {
                    preparation: observation,
                    relay_capacity: relay_capacity_view,
                    credential,
                    commands,
                    ready: admitted,
                    stop,
                    task: host_task(task),
                },
            );
        }
        let host = registry.hosts.get(&key).unwrap();
        Ok((
            host.commands.clone(),
            host.ready.clone(),
            host.preparation.clone(),
            host.relay_capacity.clone(),
        ))
    }
    async fn join_host(&self, key: &HostKey, task: HostTask) {
        // The registry keeps its join owner if this HTTP request disconnects.
        task.clone().await;
        let mut registry = self.registry.lock().await;
        if registry.hosts.get(key).is_some_and(|host| host.task.ptr_eq(&task)) {
            registry.hosts.remove(key);
        }
    }

    fn launcher_url(&self) -> String {
        launcher_address(self.port)
    }

    fn embedded_window_retired(&self) -> bool {
        self.config
            .window_navigation
            .as_ref()
            .is_some_and(|navigation| !navigation.available())
    }

    fn retire_embedded_window(&self) {
        if let Some(navigation) = &self.config.window_navigation {
            navigation.use_browser();
        }
    }

    fn page_player(&self) -> Option<&page::Dispatcher> {
        (!self.embedded_window_retired())
            .then_some(self.config.page_player.as_ref())
            .flatten()
    }

    fn website_permission_reset(&self) -> Option<&WebsitePermissionReset> {
        (!self.embedded_window_retired())
            .then_some(self.config.website_permission_reset.as_ref())
            .flatten()
    }

    fn window_navigation_available(&self) -> bool {
        self.config.window_navigation.as_ref().is_some_and(WindowNavigation::available)
    }

    fn supports_quit_background(&self) -> bool {
        cfg!(windows) && self.window_navigation_available()
    }

    fn normalize_quit_preference(&self, choice: QuitPreference) -> QuitPreference {
        match choice {
            QuitPreference::Background if !self.supports_quit_background() => QuitPreference::Ask,
            choice => choice,
        }
    }

    async fn quit_preference(&self) -> QuitPreference {
        match self.sites_io(|sites| sites.quit_preference()).await {
            Ok(choice) => self.normalize_quit_preference(choice),
            Err(error) => {
                log::warn!(target: "piik.app", "Read quit preference: {error:#}");
                QuitPreference::Ask
            }
        }
    }

    async fn quit_impact(&self) -> QuitImpact {
        let registry = self.registry.lock().await;
        let mut result = QuitImpact {
            rooms: registry.local.as_ref().is_some_and(|site| site.domain.has_online_rooms()),
            sharing: false,
        };
        let hosts: FuturesUnordered<_> = registry.hosts.values().map(|host| {
            let commands = host.commands.clone();
            async move { session::request(commands.reserve().await, HostCommand::QuitImpact).await }
        }).collect();
        drop(registry);
        tokio::pin!(hosts);
        while let Some(host) = hosts.next().await {
            if let Ok(host) = host { result.rooms |= host.rooms; result.sharing |= host.sharing; }
        }
        result
    }

    async fn shutdown(&self) {
        self.closing.send_replace(true);
        self.tunnel.begin_drain().await;
        let hosts = {
            let mut registry = self.registry.lock().await;
            for permission in registry.approvals.values() {
                permission.revoked.send_replace(true);
            }
            if let Some(LocalSite { permission, .. }) = &registry.local {
                permission.revoked.send_replace(true);
            }
            std::mem::take(&mut registry.hosts).into_values().collect()
        };
        // Shutdown progress on stderr is a developer's probe.
        let report_shutdown = piik_native::diagnostics::probes();
        if report_shutdown {
            eprintln!("App shutdown: waiting for host tasks");
        }
        stop_hosts(hosts).await;
        // Pass through the same `sites` mutex barrier used by `grant_site_if` and `revoke_site`:
        // every caller that entered before `closing = true` has now either rejected or already
        // spawned into `permission_tasks`, and any later HTTP caller will observe `closing`
        // under `sites` and reject before spawning.
        let _sites_barrier = self.sites.lock().await;
        drop(_sites_barrier);
        self.permission_tasks.close();
        self.permission_tasks.wait().await;
        if report_shutdown {
            eprintln!("App shutdown: host tasks stopped");
        }
        self.desktop.close();
        if let Some(launch) = self.launch.lock().await.take() {
            launch.close().await;
        }
        self.tunnel.shutdown().await;
    }
}
async fn stop_hosts(hosts: Vec<Host>) {
    for host in &hosts {
        host.stop.send_replace(true);
    }
    for host in hosts {
        host.task.await;
    }
}
fn host_task(task: JoinHandle<Result<()>>) -> HostTask {
    async move {
        match task.await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => log::error!(target: "piik.app", "App hosting ended: {error:#}"),
            Err(error) => log::error!(target: "piik.app", "App hosting task ended: {error}"),
        }
    }.boxed().shared()
}

/// Choose the same bounded discovery ports for each native App shell.
pub async fn listen(port: Option<u16>) -> Result<TcpListener> {
    if let Some(port) = port {
        return Ok(TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?);
    }
    for port in 39721..=39730 {
        match TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await {
            Ok(listener) => return Ok(listener),
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {}
            Err(error) => return Err(error.into()),
        }
    }
    bail!("Piik App discovery ports are occupied")
}

#[derive(Debug)]
pub(crate) struct AppDirectoryInUse(pub(crate) std::fs::File);

impl std::fmt::Display for AppDirectoryInUse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("This App data directory is already in use")
    }
}

impl std::error::Error for AppDirectoryInUse {}

// The file is the guard: closing it releases the process's directory ownership.
pub(crate) fn lock_directory(directory: &std::path::Path) -> Result<std::fs::File> {
    std::fs::create_dir_all(directory)?;
    let owner = std::fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("app.lock"))?;
    match piik_native::hosted_room::try_lock_file(&owner) {
        Ok(()) => Ok(owner),
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
            Err(AppDirectoryInUse(owner).into())
        }
        Err(error) => Err(error.into()),
    }
}

#[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
pub(crate) async fn claim_busy(
    profile: &std::path::Path, mut busy: AppDirectoryInUse, wait: Duration, open: bool,
) -> Result<Option<std::fs::File>> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    // Share one deadline across a delayed WebView, a terminal response and a draining owner.
    let deadline = tokio::time::Instant::now() + wait;
    let mut waited = false;
    loop {
        #[cfg(windows)]
        if crate::app_windows::window_owner(&busy.0, open) {
            return if open { Ok(None) } else { Err(busy.into()) };
        }
        let read_port = async {
            let mut connection = crate::operator_ipc::connect(profile, "app-launcher").await.ok()?;
            let port = connection.read_u16().await.ok()?;
            // Only the owner can open a browser. A late join can share its initial launch.
            connection.write_u8(if !open { b'P' } else if waited { b'J' } else { b'O' }).await.ok()?;
            (port != 0).then_some(port)
        };
        if let Ok(Some(port)) = tokio::time::timeout_at(deadline, read_port).await {
            println!("{}", launcher_address(port));
            return Ok(None);
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() { return Err(busy.into()); }
        waited = true;
        drop(busy.0);
        tokio::time::sleep(remaining.min(Duration::from_millis(150))).await;
        match lock_directory(profile) {
            Ok(owner) => return Ok(Some(owner)),
            Err(error) => busy = error.downcast::<AppDirectoryInUse>()?,
        }
    }
}

#[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
pub async fn serve_desktop(
    port: Option<u16>, config: Config, stop: impl Future<Output = ()> + Send + 'static,
) -> Result<()> {
    let mut stop = Box::pin(stop);
    let _owner = match lock_directory(&config.data_root) {
        Ok(owner) => owner,
        Err(error) => {
            let busy = error.downcast()?;
            let owner = tokio::select! {
                biased;
                _ = &mut stop => return Ok(()),
                result = claim_busy(&config.data_root, busy, EXTERNAL_OPEN_TIMEOUT, config.open_browser) => result?,
            };
            let Some(owner) = owner else { return Ok(()) };
            owner
        }
    };
    serve_session(listen(port).await?, config, stop, None, None, SiteTrust::default()).await
}

#[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
#[tokio::test]
async fn launcher_handoff_is_scoped_to_the_live_profile_lock() -> Result<()> {
    let profile = tempfile::tempdir()?;
    let root = profile.path();
    let owner = lock_directory(root)?;
    let busy = || lock_directory(root).unwrap_err().downcast::<AppDirectoryInUse>().unwrap();
    let wait = Duration::from_secs(2);
    // A second CLI start can receive a shutdown signal before the owner advertises its endpoint.
    let config = Config {
        data_root: root.into(), assets: root.into(), open_browser: false,
        terminal_notice: None, page_player: None, website_permission_reset: None,
        window_navigation: None, cloudflared: PathBuf::new(), ice_servers: vec![],
    };
    let (quit, stopped) = oneshot::channel();
    {
        let mut start = Box::pin(serve_desktop(None, config, async move { let _ = stopped.await; }));
        assert!(futures_util::poll!(&mut start).is_pending());
        quit.send(()).unwrap();
        timeout(wait, start).await??;
    }
    assert!(lock_directory(root).is_err());
    let unavailable = claim_busy(root, busy(), Duration::ZERO, false).await.unwrap_err();
    assert!(unavailable.is::<AppDirectoryInUse>());
    {
        // The App has its own endpoint even when the other operators share the directory.
        let _owner_endpoint = crate::operator_ipc::Listener::bind(root, "owner")?;
        let _tunnel_endpoint = crate::operator_ipc::Listener::bind(root, "tunnel")?;
        let mut requests = Box::pin(launcher_requests(root, 39725).unwrap());
        for (open, expected) in [(false, b'P'), (true, b'O')] {
            let (request, result) = timeout(wait, async {
                tokio::join!(requests.next(), claim_busy(root, busy(), wait, open))
            }).await?;
            assert_eq!(request, Some(expected));
            assert!(result?.is_none());
        }
    }
    let delayed = async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let mut requests = Box::pin(launcher_requests(root, 39725).unwrap());
        requests.next().await
    };
    let (result, request) = timeout(wait, async {
        tokio::join!(claim_busy(root, busy(), wait, true), delayed)
    }).await?;
    assert!(result?.is_none());
    assert_eq!(request, Some(b'J'));
    assert!(!should_open_launcher(b'J', Some(Duration::ZERO)));
    assert!(should_open_launcher(b'J', None));
    assert!(should_open_launcher(b'J', Some(EXTERNAL_OPEN_TIMEOUT)));
    assert!(!should_open_launcher(b'P', None));
    assert!(should_open_launcher(b'O', Some(Duration::ZERO)));
    // The endpoint is retired while the old service still owns the directory.
    let (next, ()) = tokio::join!(claim_busy(root, busy(), wait, false), async {
        tokio::task::yield_now().await;
        drop(owner);
    });
    let next = next?.expect("new owner after shutdown");
    assert!(lock_directory(root).is_err());
    drop(next);
    lock_directory(root)?;
    Ok(())
}

// Scoped to the terminal service loop. There is no port file to survive a crash.
#[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
fn should_open_launcher(command: u8, since_open: Option<Duration>) -> bool {
    // A second start that waited for this owner can share its successful launch.
    // An ordinary request to reopen an established launcher always takes effect.
    command == b'O' || (command == b'J' && since_open.is_none_or(|age| age >= EXTERNAL_OPEN_TIMEOUT))
}

#[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
fn launcher_requests(profile: &std::path::Path, port: u16) -> Option<impl futures_util::Stream<Item = u8>> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = crate::operator_ipc::Listener::bind(profile, "app-launcher")
        .inspect_err(|_| log::warn!(target: "piik.app", "Cannot advertise App launcher to a second start")).ok()?;
    // Retain a partial exchange across unrelated service events. Dropping the stream
    // retires both the endpoint and any active client before shutdown starts.
    Some(futures_util::stream::unfold(listener, move |mut listener| async move {
        loop {
            let mut connection = listener.accept_with_retry().await;
            if let Ok(Ok(command)) = timeout(IO_TIMEOUT, async {
                connection.write_u16(port).await?;
                connection.read_u8().await
            }).await {
                return Some((command, listener));
            }
        }
    }))
}

/// Local approval and persistent room hosting share one process, not page lifetime.
pub async fn serve(
    listener: TcpListener,
    config: Config,
    stop: impl Future<Output = ()> + Send + 'static,
    ready: Option<oneshot::Sender<String>>,
) -> Result<()> {
    serve_with_shell(listener, config, stop, ready, None, SiteTrust::default()).await
}

pub async fn serve_with_shell(
    listener: TcpListener,
    config: Config,
    stop: impl Future<Output = ()> + Send + 'static,
    ready: Option<oneshot::Sender<String>>,
    quit: Option<QuitCheck>,
    trust: SiteTrust,
) -> Result<()> {
    let _owner = lock_directory(&config.data_root)?;
    serve_session(listener, config, stop, ready, quit, trust).await
}

async fn serve_session(
    listener: TcpListener, config: Config, stop: impl Future<Output = ()> + Send + 'static,
    ready: Option<oneshot::Sender<String>>, quit: Option<QuitCheck>, trust: SiteTrust,
) -> Result<()> {
    let session = session_history::Session::for_profile(&config.data_root);
    let result = serve_owned(listener, config, stop, ready, quit, trust, None).await;
    if let Err(error) = &result {
        log::error!(target: "piik.app", "App service ended: {error:#}");
    }
    if let Some(session) = session {
        session.finish(if result.is_ok() { "clean" } else { "service_error" });
    }
    result
}

pub(crate) async fn serve_owned(
    listener: TcpListener,
    config: Config,
    stop: impl Future<Output = ()> + Send + 'static,
    ready: Option<oneshot::Sender<String>>,
    quit: Option<QuitCheck>,
    trust: SiteTrust,
    browser_handoff: Option<oneshot::Receiver<BrowserModeRequest>>,
) -> Result<()> {
    serve_owned_with_hooks(
        listener,
        config,
        stop,
        ready,
        quit,
        trust,
        browser_handoff,
        terminal::open_browser,
        || piik_native::shutdown_signal().map(|signal| signal.boxed()),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn serve_owned_with_hooks(
    listener: TcpListener,
    config: Config,
    stop: impl Future<Output = ()> + Send + 'static,
    ready: Option<oneshot::Sender<String>>,
    quit: Option<QuitCheck>,
    trust: SiteTrust,
    mut browser_handoff: Option<oneshot::Receiver<BrowserModeRequest>>,
    mut open_browser_url: impl FnMut(String) -> std::io::Result<oneshot::Receiver<std::io::Result<()>>>
        + Send
        + 'static,
    mut register_console_shutdown: impl FnMut() -> std::io::Result<BoxFuture<'static, ()>> + Send + 'static,
) -> Result<()> {
    // The App keeps its history from the start of its service, on every platform: the
    // desktop binary and the Android runtime both enter here. A later start in the same
    // process changes nothing.
    piik_native::diagnostics::install()?;
    // reqwest's rustls-no-provider requires a process default even for HTTP URLs.
    // Initialize before any App request, independent of earlier WSS/HTTPS activity.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let address = listener.local_addr()?;
    if !address.ip().is_loopback() {
        bail!("App service requires a loopback listener");
    }
    let data_root = config.data_root.clone();
    let (sites, startup_intent, language, approved) = tokio::task::spawn_blocking(move || -> Result<_> {
        let _ = piik_core::storage::sqlite::sweep_temp_prefix(&data_root.join("tmp"), "piik-restore-");
        let sites = sites::Sites::open(&data_root)?;
        let startup_intent = sites.startup()?;
        // The terminal speaks the console language the App last saved, as the line console does.
        let language = sites.console_language().ok().flatten();
        let approved = sites.approved()?;
        Ok((sites, startup_intent, language, approved))
    })
    .await
    .map_err(|error| anyhow!("App startup storage worker failed: {error}"))??;
    let mut entry = format!("http://{address}/app");
    if !matches!(startup_intent, sites::StartupIntent::None) {
        entry.push_str("?start=1");
    }
    let open_browser = config.open_browser;
    let terminal_enabled = config.open_browser && config.page_player.is_none();
    let terminal_notice = config.terminal_notice.clone();
    let index = config.assets.join("index.html");
    let bundles = web::bundle_routes(&config.assets)?;
    let assets =
        web::static_files(ServeDir::new(&config.assets).fallback(web::document(index.clone())));
    let mut terminal =
        terminal::Terminal::start(terminal_enabled, address.port(), terminal_notice.clone(), language.as_deref());
    let app = Arc::new(App::from_loaded(
        config,
        address.port(),
        sites,
        approved,
        quit.is_some() || terminal.is_some(),
        trust,
    ));
    app.terminal_active.store(terminal.is_some(), std::sync::atomic::Ordering::Relaxed);
    if let Some(quit) = quit { let _ = quit.0.set((Arc::downgrade(&app), tokio::runtime::Handle::current())); }
    app.tunnel.resume(&app).await?;
    // A site that has never started has no record, and so nothing to start with the App.
    if matches!(startup_intent, sites::StartupIntent::Owned) {
        hosted::begin_published(&app)
            .await
            .map_err(|(_, detail)| anyhow::anyhow!("{}", detail.0))?;
    }
    let router = Router::new()
        .merge(bundles)
        .route("/", web::document(index.clone()))
        .route("/index.html", web::document(index))
        .fallback_service(assets)
        .layer(middleware::from_fn(web::block_build_templates))
        .layer(middleware::map_request(web::static_range))
        .route("/connect-discovery", get(discovery))
        .route("/health", get(health))
        .route("/profile", get(app_profile))
        .route("/rooms", get(upgrade))
        .merge(whip::routes())
        .route("/rooms/{domain}/{user}/{room}/backup", get(backup::export))
        .route("/rooms/{domain}/{user}/backup", put(backup::restore))
        .route("/rooms/{domain}/{user}/media/clear", post(backup::clear_media))
        .route("/rooms/{domain}/{user}/hosting", get(backup::describe))
        .route("/api/app-launcher", get(launcher))
        .route("/api/app-launcher/redirects", get(redirect_settings).post(change_redirects))
        .route("/api/app-launcher/tunnel", post(tunnel::change))
        .route(
            "/api/app-launcher/bookmarks",
            get(bookmarks).post(save_bookmark),
        )
        .route(
            "/api/app-launcher/bookmarks/{id}",
            axum::routing::delete(delete_bookmark),
        )
        .route(
            "/api/app-launcher/profile",
            get(launcher_profile).post(save_launcher_profile),
        )
        .route(LAUNCHER_OPEN_PATH, post(open_window))
        .route("/api/app-launcher/website-permissions", post(reset_website_permissions))
        .route("/api/app-launcher/debug/linked", get(diagnostics::linked))
        .route(
            "/api/app-launcher/debug/export",
            post(diagnostics::export).layer(DefaultBodyLimit::max(MAX_PAGE_REPORT_BYTES)),
        )
        .merge(hosted::routes())
        .route("/api/app-launcher/site", post(approve))
        .route("/api/app-launcher/quit-preference", post(set_quit_preference))
        .route("/api/app-launcher/startup-site", post(startup))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .layer(middleware::from_fn_with_state(app.clone(), access))
        .with_state(app.clone());
    // After the full screen the line console speaks its language; without one it is unchanged.
    let console_language = Arc::new(std::sync::OnceLock::<&'static str>::new());
    if let Some(view) = &terminal {
        let _ = console_language.set(view.language());
    }
    let console = console::Console::new(console_language.get().copied());
    if terminal.is_none() {
        console.startup(BUILD_VERSION, BUILD_REVISION, address.port());
        if let Some(notice) = &terminal_notice {
            eprintln!("{notice}");
        }
        eprintln!("App room socket listening on {address}");
    }
    if let Some(ready) = ready {
        let _ = ready.send(entry.clone());
    }
    let mut launch = open_browser.then(|| (entry.clone(), terminal::Message::OpeningLauncher));
    let mut opening = None;
    // Raw mode turns Ctrl+C into a key; the terminal hands it here so it stops the App as the signal does.
    let mut terminal_interrupt = terminal.as_ref().map(terminal::Terminal::interrupt);
    let mut console_shutdown: Option<BoxFuture<'static, ()>> = None;
    // Only a quit transferred from a failed window has a browser entry to resume.
    let mut resume_launch = None;
    let mut fallback_confirmation: Option<(QuitImpact, Option<NativeQuitConfirm>)> = None;
    let mut native_quit_confirm = None;
    let mut confirmation_error = None;
    let stop_error = &mut confirmation_error;
    let shutdown_app = app.clone();
    let shutdown = async move {
        shutdown_app.desktop.revoke();
        shutdown_app.shutdown().await;
    }
    .shared();
    let stop_shutdown = shutdown.clone();
    let handoff_console_language = console_language.clone();
    let result = crate::web::serve_http(listener, router, crate::web::HttpEntry::App, async move {
        tokio::pin!(stop);
        let mut closing = app.closing.subscribe();
        #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
        let advertise = || launcher_requests(&app.config.data_root, address.port()).map(Box::pin);
        #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
        let mut launcher = browser_handoff.is_none().then(advertise).flatten();
        #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
        let mut last_open = None::<Instant>;
        let mut desktop_timer = None;
        let mut refresh = tokio::time::interval(Duration::from_secs(1));
        refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut refreshing = JoinSet::new();
        let mut report = JoinSet::new();
        loop {
            if *closing.borrow() {
                break;
            }
            // Console setup can yield after registering shutdown. Do not launch
            // a browser for a service that has already been told to stop.
            if launch.is_some() && (stop.as_mut().now_or_never().is_some()
                || console_shutdown.as_mut().is_some_and(|signal| signal.as_mut().now_or_never().is_some())
                || terminal_interrupt.as_ref().is_some_and(|interrupt| interrupt.notified().now_or_never().is_some()))
            {
                break;
            }
            if let Some((url, message)) = launch.take() {
                match open_browser_url(url) {
                    Ok(task) => {
                        if let Some(view) = &mut terminal { view.feedback(message); }
                        opening = Some(task);
                    }
                    Err(error) => match &mut terminal {
                        Some(view) => view.feedback(terminal::Message::BrowserFailed(error.to_string())),
                        None => eprintln!("Could not open Browser / 无法打开浏览器: {error}"),
                    },
                }
            }
            // The console may be absent at handoff or lose its input during the question.
            if terminal.is_none() {
                if let Some((impact, confirm)) = fallback_confirmation.take() {
                    let Some(confirm) = confirm else {
                        *stop_error = Some(anyhow!("Piik quit confirmation unavailable"));
                        break;
                    };
                    native_quit_confirm = Some(Box::pin(confirm.ask(impact)));
                }
            }
            tokio::select! {
                _ = &mut stop => break,
                _ = async {
                    match terminal_interrupt.as_ref() {
                        Some(interrupt) => interrupt.notified().await,
                        None => std::future::pending().await,
                    }
                } => break,
                _ = async {
                    match console_shutdown.as_mut() {
                        Some(signal) => signal.await,
                        None => std::future::pending().await,
                    }
                } => break,
                _ = closing.changed() => break,
                _request = async {
                    #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
                    if let Some(requests) = &mut launcher { return requests.next().await; }
                    std::future::pending::<Option<u8>>().await
                } => {
                    #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
                    match _request {
                        None => launcher = None,
                        Some(command) if should_open_launcher(command, last_open.map(|time| time.elapsed()))
                            && opening.is_none() && resume_launch.is_none()
                            && !terminal.as_ref().is_some_and(terminal::Terminal::confirming_quit) =>
                        {
                            launch = Some((app.launcher_url(), terminal::Message::OpeningLauncher));
                        }
                        _ => {}
                    }
                }
                handoff = async {
                    match browser_handoff.as_mut() {
                        Some(receiver) => receiver.await,
                        None => std::future::pending().await,
                    }
                } => {
                    browser_handoff = None;
                    let Ok(request) = handoff else {
                        continue;
                    };
                    app.retire_embedded_window();
                    // On Windows GUI runs, subscribe console shutdown only after the fallback
                    // console is attached so Tokio's one-shot Ctrl handler binds to that console.
                    if request.console_attached && console_shutdown.is_none() {
                        match register_console_shutdown() {
                            Ok(signal) => console_shutdown = Some(signal),
                            Err(error) => log::warn!(
                                target: "piik.app",
                                "Register fallback console shutdown handler: {error:#}"
                            ),
                        }
                    }
                    debug_assert!(terminal.is_none() && opening.is_none());
                    let target = match request.target {
                        BrowserTarget::Launcher => app.launcher_url(),
                        BrowserTarget::InitialEntry => entry.clone(),
                    };
                    if request.console_attached {
                        #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
                        { launcher = advertise(); }
                        let current_language = app
                            .sites_io(|sites| sites.console_language())
                            .await
                            .ok()
                            .flatten()
                            .or_else(|| language.clone());
                        terminal = terminal::Terminal::start(
                            true,
                            address.port(),
                            request.notice.clone(),
                            current_language.as_deref(),
                        );
                        if let Some(view) = &terminal {
                            terminal_interrupt = Some(view.interrupt());
                            app.terminal_active.store(true, std::sync::atomic::Ordering::Relaxed);
                            let _ = handoff_console_language.set(view.language());
                            refreshing.spawn(terminal_snapshot(app.clone()));
                        } else {
                            let fallback_console = console::Console::new(current_language.as_deref());
                            fallback_console.startup(BUILD_VERSION, BUILD_REVISION, address.port());
                            hosted::show_current(&app, &fallback_console).await;
                            if let Some(notice) = &request.notice {
                                eprintln!("{notice}");
                            }
                            eprintln!("App room socket listening on {address}");
                        }
                    }
                    if let Some(impact) = request.pending_quit {
                        if let Some(view) = &mut terminal { view.ask_quit(impact); }
                        resume_launch = Some((target, terminal::Message::OpeningLauncher));
                        fallback_confirmation = Some((impact, request.confirm_quit_without_terminal));
                    } else if request.open_browser {
                        launch = Some((target, terminal::Message::OpeningLauncher));
                    }
                }
                _ = app.desktop.tick_when_needed(&mut desktop_timer) => {}
                _ = refresh.tick(), if terminal.is_some() && refreshing.is_empty() => {
                    refreshing.spawn(terminal_snapshot(app.clone()));
                }
                Some(result) = refreshing.join_next() => {
                    let (state, activity) = result.unwrap_or_else(|error| (Err(error.into()), None));
                    if let Some(view) = &mut terminal { view.show(state, activity); }
                }
                decision = async {
                    match native_quit_confirm.as_mut() {
                        Some(answer) => answer.await,
                        None => std::future::pending().await,
                    }
                } => {
                    match decision {
                        Ok(true) => break,
                        Ok(false) => {}
                        Err(error) if console_shutdown.is_some() => {
                            eprintln!("Piik is still running. Press Ctrl+C to quit. / Piik 仍在运行，按 Ctrl+C 退出。 {error:#}");
                        }
                        Err(error) => {
                            // No tray, terminal input or console interrupt remains.
                            *stop_error = Some(error);
                            break;
                        }
                    }
                    native_quit_confirm = None;
                    launch = resume_launch.take();
                }
                command = async { match terminal.as_mut() {
                    Some(view) => view.next().await,
                    None => std::future::pending().await,
                }} => {
                    let view = terminal.as_mut().unwrap();
                    match command {
                        terminal::Command::KeepRunning => {
                            fallback_confirmation = None;
                            launch = resume_launch.take();
                        }
                        terminal::Command::InputClosed => {
                            refreshing.shutdown().await;
                            terminal_interrupt = None;
                            terminal.take().unwrap().input_closed();
                            app.terminal_active.store(false, std::sync::atomic::Ordering::Relaxed);
                            let lines = console::Console::new(handoff_console_language.get().copied());
                            hosted::show_current(&app, &lines).await;
                        }
                        terminal::Command::Quit => {
                            if app.quit_preference().await == QuitPreference::Quit {
                                break;
                            }
                            let impact = tokio::select! {
                                _ = &mut stop => break,
                                _ = async {
                                    match terminal_interrupt.as_ref() {
                                        Some(interrupt) => interrupt.notified().await,
                                        None => std::future::pending().await,
                                    }
                                } => break,
                                _ = async {
                                    match console_shutdown.as_mut() {
                                        Some(signal) => signal.await,
                                        None => std::future::pending().await,
                                    }
                                } => break,
                                _ = closing.changed() => break,
                                impact = app.quit_impact() => impact,
                            };
                            if !impact.rooms && !impact.sharing {
                                break;
                            }
                            view.ask_quit(impact);
                        }
                        terminal::Command::ConfirmQuit { remember } => {
                            if remember {
                                if let Err(error) = app.sites_io(|sites| sites.set_quit_preference(QuitPreference::Quit)).await {
                                    view.feedback(terminal::Message::QuitPreferenceFailed(format!("{error:#}")));
                                }
                            }
                            break;
                        }
                        terminal::Command::Diagnostics if !report.is_empty() => view.feedback(terminal::Message::ExportBusy),
                        terminal::Command::Diagnostics => {
                            view.feedback(terminal::Message::Exporting);
                            report.spawn(diagnostics::export_runtime(app.clone()));
                        }
                        terminal::Command::Launcher | terminal::Command::Site if opening.is_some() => {
                            view.feedback(terminal::Message::BrowserBusy);
                        }
                        command @ (terminal::Command::Launcher | terminal::Command::Site) => {
                            let (url, message) = if command == terminal::Command::Launcher {
                                (app.launcher_url(), terminal::Message::OpeningLauncher)
                            } else if let Some(target) = view.launch_id().and_then(|id| hosted::terminal_target(&app, id)) {
                                (target, terminal::Message::OpeningChannel)
                            } else {
                                view.feedback(terminal::Message::ChannelNotReady);
                                continue;
                            };
                            launch = Some((url, message));
                        }
                    }
                }
                Some(result) = report.join_next() => {
                    match (&mut terminal, result.unwrap_or_else(|error| Err(error.into()))) {
                        (Some(view), Ok(path)) => view.feedback(terminal::Message::ReportSaved(path)),
                        (Some(view), Err(error)) => view.feedback(terminal::Message::ReportFailed(error.to_string())),
                        (None, Ok(path)) => eprintln!("App report saved / App 报告已保存\n    {}", path.display()),
                        (None, Err(error)) => eprintln!("Could not export App report / 无法导出 App 报告: {error}"),
                    }
                },
                result = async { match opening.as_mut() {
                    Some(task) => task.await,
                    None => std::future::pending().await,
                }} => {
                    opening = None;
                    let error = match result {
                        Ok(Ok(())) => {
                            #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
                            { last_open = Some(Instant::now()); }
                            if let Some(view) = &mut terminal { view.opened(); }
                            continue;
                        }
                        Ok(Err(error)) => error.to_string(),
                        Err(error) => error.to_string(),
                    };
                    match &mut terminal {
                        Some(view) => view.feedback(terminal::Message::BrowserFailed(error)),
                        None => eprintln!("Could not open Browser / 无法打开浏览器: {error}"),
                    }
                }
            }
        }
        #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
        drop(launcher);
        refreshing.shutdown().await;
        report.shutdown().await;
        terminal.take();
        stop_shutdown.await;
    })
    .await;
    shutdown.await;
    result?;
    if let Some(error) = confirmation_error { return Err(error); }
    console::Console::new(console_language.get().copied()).stopped();
    Ok(())
}

fn request_origin(headers: &HeaderMap) -> Option<String> {
    web::origin(headers.get(header::ORIGIN)?.to_str().ok()?).ok()
}
fn local_origin(app: &App, value: &str) -> bool {
    value == format!("http://127.0.0.1:{}", app.port)
        || value == format!("http://localhost:{}", app.port)
}
async fn access(
    State(app): State<Arc<App>>,
    mut request: HttpRequest<axum::body::Body>,
    next: Next,
) -> Response {
    if request.method() != axum::http::Method::POST || request.uri().path() != LAUNCHER_OPEN_PATH {
        return check_access(app, request, next).await;
    }
    let observation = Arc::new(LauncherOpenObservation::new());
    request.extensions_mut().insert(observation.clone());
    log::info!(target: "piik.app", "{}", json!({"event":"launcher_open_started"}));
    let response = check_access(app, request, next).await;
    piik_native::diagnostics::launcher_open_completed(
        response.status().as_u16(),
        observation.started.elapsed().as_millis(),
        &observation.milestones.lock().unwrap(),
    );
    response
}

struct LauncherOpenObservation {
    started: Instant,
    milestones: std::sync::Mutex<LauncherOpenMilestones>,
}

impl LauncherOpenObservation {
    fn new() -> Self {
        Self { started: Instant::now(), milestones: Default::default() }
    }

    fn mark(&self, field: impl FnOnce(&mut LauncherOpenMilestones) -> &mut Option<u128>) {
        *field(&mut self.milestones.lock().unwrap()) = Some(self.started.elapsed().as_millis());
    }
}

async fn check_access(app: Arc<App>, request: HttpRequest<axum::body::Body>, next: Next) -> Response {
    let headers = request.headers();
    if !headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|host| local_origin(&app, &format!("http://{host}")))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let origin = request_origin(headers);
    if headers.contains_key(header::ORIGIN) && origin.is_none() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = request.uri().path();
    let discovery = path == "/connect-discovery";
    let health = path == "/health";
    let profile = path == "/profile";
    let backup = path.starts_with("/rooms/");
    let whip_methods = request
        .extensions()
        .get::<axum::extract::MatchedPath>()
        .and_then(|path| whip::methods(path.as_str()));
    let whip_preflight = whip_methods.is_some()
        && request.method() == axum::http::Method::OPTIONS
        && origin.is_some()
        && headers.contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    let allowed = match &origin {
        Some(site) => app.registry.lock().await.permission(site).is_some(),
        None => false,
    };
    if path.starts_with("/api/app-launcher") {
        let local = origin.as_ref().is_some_and(|site| local_origin(&app, site));
        if matches!(*request.method(), axum::http::Method::GET | axum::http::Method::HEAD) {
            let mut sites = headers.get_all("sec-fetch-site").iter();
            // Chrome omits Fetch Metadata on WebSocket upgrades. The linked handler
            // additionally requires one exact local Origin matching the Host.
            let linked_upgrade = path == "/api/app-launcher/debug/linked"
                && request.method() == axum::http::Method::GET
                && local
                && headers.get(header::UPGRADE).is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"));
            let valid = match sites.next() {
                Some(site) => site == "same-origin" && sites.next().is_none(),
                None => linked_upgrade,
            };
            if !valid {
                return StatusCode::FORBIDDEN.into_response();
            }
        }
        if !matches!(
            *request.method(),
            axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
        ) {
            if !local
                || (request.method() == axum::http::Method::POST
                    && headers
                        .get(header::CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok())
                        .and_then(|value| value.split(';').next())
                        .map(str::trim)
                        != Some("application/json"))
            {
                return StatusCode::FORBIDDEN.into_response();
            }
        } else if origin.is_some() && !local {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    if ((health || backup || profile) || (whip_methods.is_some() && origin.is_some())) && !allowed {
        log::warn!(target: "piik.app", "{}", json!({"event":"site_access_denied","operation":if health {"health"} else if profile {"profile"} else if backup {"rooms"} else {"whip"},"status":403}));
        return StatusCode::FORBIDDEN.into_response();
    }
    let cors =
        origin.filter(|_| discovery || ((health || backup || profile || whip_methods.is_some()) && allowed));
    let private_network = headers
        .get("access-control-request-private-network")
        .is_some_and(|value| value == "true");
    let mut response = if whip_preflight {
        // A preflight has no Bearer. It describes only this approved Origin's
        // HTTP methods; the actual request still needs its live page permit.
        let mut response = StatusCode::OK.into_response();
        if whip_methods == whip::methods(whip::ENDPOINT) {
            response
                .headers_mut()
                .insert("accept-post", "application/sdp".parse().unwrap());
        }
        response
    } else if request.method() == axum::http::Method::OPTIONS && (discovery || health || backup || profile) {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    if let Some(origin) = cors {
        response
            .headers_mut()
            .insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.parse().unwrap());
        response
            .headers_mut()
            .insert(header::VARY, "Origin".parse().unwrap());
        response.headers_mut().insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            whip_methods
                .unwrap_or(if backup {
                    "GET, PUT, POST, OPTIONS"
                } else if profile {
                    "GET, OPTIONS"
                } else {
                    "GET"
                })
                .parse()
                .unwrap(),
        );
        if backup || profile || whip_methods.is_some() {
            response.headers_mut().insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                if backup {
                    "Authorization, Content-Type, X-Piik-Credential"
                } else if profile {
                    "Authorization"
                } else {
                    "Authorization, Content-Type"
                }
                .parse()
                .unwrap(),
            );
        }
        if whip_methods.is_some() {
            response.headers_mut().insert(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Location".parse().unwrap(),
            );
        }
        if private_network {
            response.headers_mut().insert(
                "access-control-allow-private-network",
                "true".parse().unwrap(),
            );
        }
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        "frame-ancestors 'none'".parse().unwrap(),
    );
    response
        .headers_mut()
        .insert(header::X_FRAME_OPTIONS, "DENY".parse().unwrap());
    response
        .headers_mut()
        .insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    response
        .headers_mut()
        .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    response
}
async fn discovery(State(app): State<Arc<App>>) -> Json<Value> {
    Json(
        json!({"service":SERVICE,"major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor,"port":app.port,
        "windowNavigation":app.window_navigation_available(),"connectURL":app.launcher_url()}),
    )
}
async fn health(State(app): State<Arc<App>>, headers: HeaderMap) -> Json<Value> {
    let mut state = json!({"service":SERVICE,"major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor,"port":app.port,"token":app.token,
        "version":BUILD_VERSION,"revision":BUILD_REVISION,"packageTarget":PACKAGE_TARGET,
        "windowNavigation":app.window_navigation_available()});
    if let Some(site) = request_origin(&headers) {
        if app.registry.lock().await.can_manage_site_address(&site) {
            state["canManageSiteAddress"] = json!(true);
        }
    }
    if app.page_player().is_some() {
        state["pagePlayer"] = json!(true);
    }
    if voice_shortcuts::AVAILABLE {
        state["backgroundVoiceShortcuts"] = json!(true);
    }
    #[cfg(feature = "capture")]
    if piik_native::peer::supports_external_input() {
        state["externalScreenInputAvailable"] = json!(true);
    }
    if piik_native::capture::system_picker() {
        state["captureSystemPicker"] = json!(true);
    }
    Json(state)
}

fn can_start_owned(publication: Option<&hosted::Publication>) -> bool {
    publication.is_some_and(|record| record.request(None).validate().is_ok())
}

struct LauncherSitesSnapshot {
    startup: sites::StartupIntent,
    publication: Option<hosted::Publication>,
    default_profile: sites::DefaultProfile,
    quit_preference: Option<QuitPreference>,
}

fn launcher_state_from_snapshot(
    registry: &Registry,
    snapshot: &LauncherSitesSnapshot,
    port: u16,
) -> Result<Value> {
    let startup = &snapshot.startup;
    // The site holds its own invitation: read once here, and nowhere kept beside it.
    let invitation = registry.local.as_ref().and_then(LocalSite::invitation);
    let site = match startup {
        sites::StartupIntent::External(site) => site.as_str(),
        sites::StartupIntent::Owned => invitation.as_deref().unwrap_or(""),
        sites::StartupIntent::None => "",
    };
    // Older launcher tabs know one automatic startup mode. Keep its category
    // stable across an App restart. The publication names the actual provider.
    let publication = &snapshot.publication;
    let running = registry.local.as_ref();
    let mode = match startup {
        sites::StartupIntent::Owned => running
            .map(|local| &local.mode)
            .or_else(|| publication.as_ref().map(|record| &record.mode)),
        _ => None,
    };
    let startup_mode = match mode {
        Some(hosted::Mode::Tunnel) => Some(&hosted::Mode::Link),
        other => other,
    };
    // The start form keeps the saved address in publication. Only a live site offers a link.
    let public_origin = match running {
        Some(local) if matches!(local.mode, hosted::Mode::External) => invitation.as_deref(),
        _ => None,
    };
    let mut state = json!({"sites":registry.approvals.keys().collect::<Vec<_>>(),"startupSite":site,"startupMode":startup_mode,
        "canStartOwned":can_start_owned(publication.as_ref()),
        "ownedSites":registry.local.as_ref().map(|local| std::iter::once(local.origin.as_str())
            .chain(invitation.as_deref()).collect::<Vec<_>>()).unwrap_or_default(),
        "defaultProfile": &snapshot.default_profile,
        "version":BUILD_VERSION,"revision":BUILD_REVISION,
        "packageTarget":PACKAGE_TARGET,"controlPort":port});
    if let Some(origin) = public_origin {
        state["publicOrigin"] = json!(origin);
    }
    if let Some(record) = publication {
        state["publication"] = serde_json::to_value(record)?;
    }
    if let Some(local) = &registry.local {
        state["localSite"] = json!(local.origin);
    }
    Ok(state)
}

#[cfg(test)]
fn launcher_state(registry: &Registry, sites: &sites::Sites, port: u16) -> Result<Value> {
    let snapshot = LauncherSitesSnapshot {
        startup: sites.startup()?,
        publication: sites.publication()?,
        default_profile: sites.default_profile()?,
        quit_preference: None,
    };
    launcher_state_from_snapshot(registry, &snapshot, port)
}

async fn read_launcher_state(app: &App, full: bool) -> Result<Value> {
    let include_quit = full && app.quit_settings;
    let snapshot = app
        .sites_io(move |sites| {
            Ok(LauncherSitesSnapshot {
                startup: sites.startup()?,
                publication: sites.publication()?,
                default_profile: sites.default_profile()?,
                quit_preference: include_quit.then(|| sites.quit_preference()).transpose()?,
            })
        })
        .await?;
    // Stop and restart own the launch slot through retirement. Sample the live
    // site and its progress together, after waiting for that slot.
    let mut state = {
        let launch = if full { Some(app.launch.lock().await) } else { None };
        let registry = app.registry.lock().await;
        let mut state = launcher_state_from_snapshot(&registry, &snapshot, app.port)?;
        if let Some(launch) = launch {
            hosted::describe_launch(launch.as_ref(), &mut state);
        }
        state
    };
    if let Some(choice) = snapshot.quit_preference {
        state["quitPreference"] = json!(app.normalize_quit_preference(choice));
    }
    Ok(state)
}
type ApiResult = std::result::Result<Json<Value>, (StatusCode, Json<Value>)>;
fn operation_failure(detail: &'static str) -> impl FnOnce(anyhow::Error) -> (StatusCode, Json<Value>) {
    move |error| {
        log::error!(target: "piik.app", "{detail}: {error}");
        if !terminal::full_screen() {
            eprintln!("{detail}: {error}");
        }
        (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"detail":detail})))
    }
}
const READ_LAUNCHER: &str = "App launcher state could not be read";
const READ_BOOKMARKS: &str = "App bookmarks could not be read";
const SAVE_SETTINGS: &str = "App settings could not be saved";
async fn launcher_view(app: &App) -> anyhow::Result<Value> {
    let mut state = read_launcher_state(app, true).await?;
    state["windowNavigation"] = json!(app.window_navigation_available());
    state["quitBackgroundSupported"] = json!(app.supports_quit_background());
    state["websitePermissionReset"] = json!(app.website_permission_reset().is_some());
    hosted::describe_network(app, &mut state).await?;
    if let Some(tunnel) = app.tunnel.snapshot() {
        state["tunnel"] = tunnel;
    }
    Ok(state)
}

async fn terminal_snapshot(app: Arc<App>) -> (anyhow::Result<Value>, Option<QuitImpact>) {
    let state = launcher_view(&app).await;
    let activity = timeout(Duration::from_millis(250), app.quit_impact())
        .await
        .ok();
    (state, activity)
}
async fn set_quit_preference(State(app): State<Arc<App>>, Json(choice): Json<QuitPreference>) -> ApiResult {
    if !app.quit_settings { return Err(invalid_request("Quit preference unavailable")); }
    if choice == QuitPreference::Background && !app.supports_quit_background() {
        return Err(invalid_request("Background operation unavailable"));
    }
    app.sites_io(move |sites| sites.set_quit_preference(choice))
        .await
        .map_err(operation_failure(SAVE_SETTINGS))?;
    Ok(Json(json!(choice)))
}
fn optional_nullable<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}
#[derive(Deserialize)]
struct SaveDefaultProfile {
    name: Option<String>,
    #[serde(default, deserialize_with = "optional_nullable")]
    avatar: Option<Option<String>>,
}
async fn app_profile(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult {
    if crate::backup::bearer(&headers) != Some(app.token.as_str()) {
        return Err((StatusCode::FORBIDDEN, Json(json!({"detail":"forbidden"}))));
    }
    let profile = app
        .sites_io(|sites| sites.default_profile())
        .await
        .map_err(operation_failure(READ_LAUNCHER))?;
    Ok(Json(serde_json::to_value(profile).map_err(anyhow::Error::from).map_err(operation_failure(READ_LAUNCHER))?))
}
async fn launcher_profile(State(app): State<Arc<App>>) -> ApiResult {
    let profile = app
        .sites_io(|sites| sites.default_profile())
        .await
        .map_err(operation_failure(READ_LAUNCHER))?;
    Ok(Json(json!({"profile": profile})))
}
async fn save_launcher_profile(
    State(app): State<Arc<App>>,
    Json(request): Json<SaveDefaultProfile>,
) -> ApiResult {
    let name = match request.name {
        Some(value) => {
            let trimmed = value.trim().to_owned();
            if !piik_core::wire::valid_member_name(&trimmed) {
                return Err((StatusCode::BAD_REQUEST, Json(json!({"reason":"invalid_name","detail":"Invalid nickname"}))));
            }
            Some(trimmed)
        }
        None => None,
    };
    if let Some(Some(image)) = &request.avatar {
        if !piik_core::wire::valid_identity_image(image) {
            return Err((StatusCode::BAD_REQUEST, Json(json!({"reason":"invalid_identity_image","detail":"Invalid identity image"}))));
        }
    }
    let avatar = request.avatar;
    let current = app
        .sites_io(move |sites| -> Result<std::result::Result<sites::DefaultProfile, (&'static str, anyhow::Error)>> {
            let mut current = match sites.default_profile() {
                Ok(current) => current,
                Err(error) => return Ok(Err((READ_LAUNCHER, error))),
            };
            if let Some(next_name) = name {
                current.name = next_name;
            }
            if let Some(next_avatar) = avatar {
                current.avatar = next_avatar;
            }
            if let Err(error) = sites.set_default_profile(&current) {
                return Ok(Err((SAVE_SETTINGS, error)));
            }
            Ok(Ok(current))
        })
        .await
        .map_err(operation_failure(SAVE_SETTINGS))?
        .map_err(|(detail, error)| operation_failure(detail)(error))?;
    Ok(Json(json!({"profile": current})))
}
async fn launcher(State(app): State<Arc<App>>) -> ApiResult {
    launcher_view(&app).await.map(Json).map_err(operation_failure(READ_LAUNCHER))
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SiteRoute {
    via: Option<Vec<String>>,
    #[serde(default)]
    remember_redirect: bool,
}

impl SiteRoute {
    fn entry(&self) -> Option<&String> {
        self.via.as_ref()?.first()
    }
    // Consent covers the fixed entry's first hop only. A later redirect
    // can never silently inherit it, even when the hostnames match.
    fn remembered_host(&self, destination: &str) -> Option<String> {
        if !self.remember_redirect { return None; }
        let via = self.via.as_ref()?;
        via.first()?;
        let first = via.get(1).map_or(destination, String::as_str);
        Some(url::Url::parse(first).ok()?.host_str()?.to_owned())
    }
}

async fn redirect_settings(State(app): State<Arc<App>>) -> ApiResult {
    let settings = app.sites_io(|sites| Ok(json!({
        "enabled": sites.redirects_enabled()?, "hosts": sites.redirect_hosts()?,
    }))).await.map_err(operation_failure(READ_LAUNCHER))?;
    Ok(Json(settings))
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RedirectChange {
    Enabled { enabled: bool },
    Forget { entry: String, host: String },
}
async fn change_redirects(State(app): State<Arc<App>>, Json(change): Json<RedirectChange>) -> ApiResult {
    app.sites_io(move |sites| match change {
        RedirectChange::Enabled { enabled } => sites.set_redirects_enabled(enabled),
        RedirectChange::Forget { entry, host } => sites.forget_redirect(&entry, &host),
    }).await.map_err(operation_failure(SAVE_SETTINGS))?;
    redirect_settings(State(app)).await
}

#[derive(Deserialize)]
struct SaveBookmark {
    id: Option<Uuid>,
    origin: String,
    name: String,
    #[serde(flatten)]
    route: SiteRoute,
}
fn invalid_request(detail: &str) -> (StatusCode, Json<Value>) {
    (StatusCode::BAD_REQUEST, Json(json!({"detail":detail})))
}
async fn bookmarks(State(app): State<Arc<App>>) -> ApiResult {
    let bookmarks = app
        .sites_io(|sites| sites.bookmarks())
        .await
        .map_err(operation_failure(READ_BOOKMARKS))?;
    Ok(Json(json!({"bookmarks": bookmarks})))
}

async fn save_bookmark(
    State(app): State<Arc<App>>,
    Json(request): Json<SaveBookmark>,
) -> ApiResult {
    let target = web::origin(&request.origin).map_err(|_| invalid_request("Invalid web address"))?;
    // A bookmark belongs to the stable entry, never to a temporary destination.
    let origin = request.route.entry().unwrap_or(&target).clone();
    let name = request.name.trim().to_owned();
    if origin.len() > 4096 || target.len() > 4096 || name.encode_utf16().count() > 40 {
        return Err(invalid_request("Invalid bookmark"));
    }
    let find_previous = |sites: &sites::Sites, id: Option<Uuid>| -> std::result::Result<Option<sites::Bookmark>, (StatusCode, Json<Value>)> {
        id.map(|id| {
            sites
                .bookmarks()
                .map_err(operation_failure(READ_BOOKMARKS))?
                .into_iter()
                .find(|entry| entry.id == id)
                .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({"detail":"Bookmark not found"}))))
        })
        .transpose()
    };
    let target_id = request.id;
    let previous = app
        .sites_io(move |sites| Ok(find_previous(sites, target_id)))
        .await
        .map_err(operation_failure(READ_BOOKMARKS))??;
    let origin_changed = previous.as_ref().is_none_or(|entry| entry.origin != origin);
    let remembered = if origin_changed {
        if web::quick_tunnel_origin(&origin).is_some() {
            return Err(invalid_request("temporary_bookmark"));
        }
        verify_launcher_site(&app, &target, SiteCheck::Bookmark, request.route.via.as_deref()).await?;
        request.route.remembered_host(&target)
    } else { None };
    let bookmark = sites::Bookmark {
        id: target_id.unwrap_or_else(Uuid::new_v4),
        origin,
        name,
    };
    let bookmarks = app
        .sites_io(move |sites| -> Result<std::result::Result<Vec<sites::Bookmark>, (StatusCode, Json<Value>)>> {
            if target_id.is_some() {
                let current = match find_previous(sites, target_id) {
                    Ok(entry) => entry,
                    Err(err) => return Ok(Err(err)),
                };
                if current != previous {
                    return Ok(Err((
                        StatusCode::PRECONDITION_FAILED,
                        Json(json!({"detail":"Bookmark changed"})),
                    )));
                }
            }
            match sites.save_entry(&bookmark, remembered.as_deref()) {
                Ok(true) => {}
                Ok(false) => {
                    return Ok(Err((
                        StatusCode::CONFLICT,
                        Json(json!({"detail":"Address already bookmarked"})),
                    )));
                }
                Err(error) => return Ok(Err(operation_failure(SAVE_SETTINGS)(error))),
            }
            Ok(sites.bookmarks().map_err(operation_failure(READ_BOOKMARKS)))
        })
        .await
        .map_err(operation_failure(SAVE_SETTINGS))??;
    Ok(Json(json!({"bookmarks": bookmarks})))
}
async fn delete_bookmark(State(app): State<Arc<App>>, Path(id): Path<Uuid>) -> ApiResult {
    let bookmarks = app
        .sites_io(move |sites| -> Result<std::result::Result<Vec<sites::Bookmark>, (StatusCode, Json<Value>)>> {
            if let Err(error) = sites.delete_bookmark(id) {
                return Ok(Err(operation_failure(SAVE_SETTINGS)(error)));
            }
            Ok(sites.bookmarks().map_err(operation_failure(READ_BOOKMARKS)))
        })
        .await
        .map_err(operation_failure(SAVE_SETTINGS))??;
    Ok(Json(json!({"bookmarks": bookmarks})))
}
#[derive(Clone, Copy)]
enum SiteCheck<'a> {
    Bookmark,
    Open(&'a LauncherOpenObservation),
}

const MAX_SITE_REDIRECTS: usize = 5;

// Only a change of HTTPS origin can move a channel. Never use a Location as
// a navigation URL or forward its parameters to the next marker request.
fn redirect_origin(response: &reqwest::Response) -> Option<String> {
    if !matches!(response.status().as_u16(), 301 | 302 | 307 | 308) {
        return None;
    }
    let location = response.headers().get(header::LOCATION)?.to_str().ok()?;
    let url = response.url().join(location).ok()?;
    (response.url().scheme() == "https" && url.scheme() == "https"
        && url.username().is_empty() && url.password().is_none()
        && matches!(url.path(), "/" | "/healthz") && url.query().is_none() && url.fragment().is_none())
        .then(|| url.origin().ascii_serialization())
}

// None is unattended. An empty list means a user can confirm a redirect.
// Each retry supplies only origins the user has agreed to leave.
// Recheck the chain so neither a changed mapping nor a stale confirmation can
// send a probe, a permission or a navigation to an unconfirmed destination.
async fn verify_launcher_site(
    app: &App,
    origin: &str,
    check: SiteCheck<'_>,
    via: Option<&[String]>,
) -> std::result::Result<(), SiteCheckError> {
    let route = via.unwrap_or_default();
    let blocked = || invalid_request("redirect_blocked");
    if route.len() > MAX_SITE_REDIRECTS || (!route.is_empty() && !origin.starts_with("https://")) {
        return Err(blocked());
    }
    // An existing exact-origin grant permits an offline bookmark, not skipping a redirect-chain check.
    if route.is_empty() && matches!(check, SiteCheck::Bookmark) {
        let registry = app.registry.lock().await;
        if registry.approvals.get(origin).is_some_and(|permission| !*permission.revoked.borrow()) {
            return Ok(());
        }
    }
    let verify = async {
        let disabled = || (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"detail":"redirect_disabled"})));
        if !route.is_empty() && !app.sites_io(|sites| sites.redirects_enabled())
            .await.map_err(operation_failure(READ_LAUNCHER))? {
            return Err(disabled());
        }
        for (i, from) in route.iter().enumerate() {
            if !from.starts_with("https://") || from.len() > 4096 || web::origin(from).is_err() {
                return Err(blocked());
            }
            let next = route.get(i + 1).map_or(origin, String::as_str);
            let (response, _) = launcher_probe(app, from, check).await?;
            if redirect_origin(&response).as_deref() != Some(next)
                || route[..=i].iter().any(|previous| previous == next)
            {
                return Err(invalid_request("redirect_changed"));
            }
        }
        let (response, certificate) = launcher_probe(app, origin, check).await?;
        if let Some(next) = redirect_origin(&response) {
            if via.is_none() {
                return Err((StatusCode::SERVICE_UNAVAILABLE, Json(json!({"detail":"redirect_manual"}))));
            }
            if route.len() == MAX_SITE_REDIRECTS || next.len() > 4096 || next == origin || route.contains(&next) {
                return Err(blocked());
            }
            let mut challenge = json!({"detail":"site_redirect","target":next});
            if route.is_empty() {
                let entry = origin.to_owned();
                let (enabled, saved) = app.sites_io(move |sites| Ok((sites.redirects_enabled()?, sites.redirect_host(&entry)?)))
                    .await.map_err(operation_failure(READ_LAUNCHER))?;
                if !enabled { return Err(disabled()); }
                if let Some(host) = saved {
                    if url::Url::parse(&next).ok().is_some_and(|url| url.host_str() == Some(&host)) {
                        challenge["trusted"] = json!(true);
                    }
                }
            }
            return Err((StatusCode::UNPROCESSABLE_ENTITY, Json(challenge)));
        }
        if via.is_some() && response.status().is_redirection() {
            return Err(blocked());
        }
        verify_marker(response).await?;
        // Only the verified destination of an explicit open gets TLS trust.
        if let (SiteCheck::Open(_), Some(cert)) = (check, certificate) {
            app.trust.remember(origin, cert);
        }
        Ok(())
    };
    if route.is_empty() { return verify.await; }
    let budget = match check { SiteCheck::Open(_) => EXTERNAL_OPEN_TIMEOUT, SiteCheck::Bookmark => IO_TIMEOUT };
    timeout(budget, verify).await.map_err(|_| probe_unavailable("timeout"))?
}

// Check the public marker without sending invitation parameters or App credentials.
async fn launcher_probe(
    app: &App,
    origin: &str,
    check: SiteCheck<'_>,
) -> std::result::Result<(reqwest::Response, Option<rustls::pki_types::CertificateDer<'static>>), SiteCheckError> {
    // An active LAN listener and the loopback listener serve the same App-owned domain.
    // Its ephemeral HTTPS certificate belongs to that listener only.
    let (local, external_open) = {
        let registry = app.registry.lock().await;
        let external_open = matches!(check, SiteCheck::Open(_))
            && !local_origin(app, origin) && !is_local_origin(&registry, origin);
        (registry.owned_loopback(origin).map(str::to_owned), external_open)
    };
    let origin = local.as_deref().unwrap_or(origin);
    let target = health_target(origin)?;
    let observation = match check {
        SiteCheck::Bookmark => None,
        SiteCheck::Open(observation) => Some(observation),
    };
    let trust = app.trust.clone();
    let setup_target = target.clone();
    let (client, attempt, proxy) = tokio::task::spawn_blocking(move || -> std::result::Result<(Option<reqwest::Client>, Option<app_tls::Attempt>, crate::outbound::TargetProxy), SiteCheckError> {
        let proxy = crate::outbound::inspect_proxy(&setup_target);
        let shares_host = matches!(proxy, crate::outbound::TargetProxy::System { shares_https_host: true });
        if setup_target.scheme() != "https" || shares_host {
            return match proxy {
                crate::outbound::TargetProxy::Direct => Ok((None, None, proxy)),
                crate::outbound::TargetProxy::System { .. } => {
                    #[cfg(target_os = "android")]
                    return Ok((None, None, proxy));
                    #[cfg(not(target_os = "android"))]
                    {
                        let client = reqwest::Client::builder()
                            .redirect(reqwest::redirect::Policy::none())
                            .timeout(IO_TIMEOUT)
                            .build()
                            .map_err(probe_failure)?;
                        Ok((Some(client), None, proxy))
                    }
                }
            };
        }
        let attempt = app_tls::Attempt::default();
        let mut tls = trust.config(&setup_target, Some(attempt.clone())).map_err(|_| site_unavailable())?;
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(IO_TIMEOUT)
            .tls_backend_preconfigured(tls)
            .tls_info(true);
        if matches!(proxy, crate::outbound::TargetProxy::Direct) {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(probe_failure)?;
        Ok((Some(client), Some(attempt), proxy))
    })
    .await
    .map_err(|_| site_unavailable())??;
    let client = match client {
        Some(client) => client,
        None => plain_probe_client_for_proxy(proxy).await?,
    };
    let direct_https = target.scheme() == "https" && proxy == crate::outbound::TargetProxy::Direct;
    let mut request = client.get(target);
    if external_open {
        request = request.timeout(EXTERNAL_OPEN_TIMEOUT);
    }
    let response = send_probe(request, observation, direct_https).await?;
    let certificate = attempt.and_then(|attempt| attempt.take());
    if let Some(cert) = &certificate {
        let peer = response.extensions().get::<reqwest::tls::TlsInfo>()
            .and_then(reqwest::tls::TlsInfo::peer_certificate);
        if peer != Some(cert.as_ref()) {
            return Err(site_unavailable());
        }
    }
    Ok((response, certificate))
}

type SiteCheckError = (StatusCode, Json<Value>);

fn site_unavailable() -> SiteCheckError {
    (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"detail":"site_unavailable"})))
}

fn health_target(origin: &str) -> std::result::Result<url::Url, SiteCheckError> {
    url::Url::parse(&format!("{origin}/healthz")).map_err(|_| site_unavailable())
}

async fn direct_probe_client() -> std::result::Result<reqwest::Client, SiteCheckError> {
    static CLIENT: std::sync::Mutex<Option<reqwest::Client>> = std::sync::Mutex::new(None);
    if let Some(client) = CLIENT.lock().unwrap().clone() {
        return Ok(client);
    }
    #[cfg(target_os = "android")]
    let android_tls = {
        let mut tls = piik_native::proxy::platform_tls()
            .await
            .map_err(|_| site_unavailable())?;
        // A preconfigured backend skips reqwest's default HTTP/1.1 ALPN.
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        tls
    };
    let client = tokio::task::spawn_blocking(move || {
        let builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(IO_TIMEOUT);
        #[cfg(target_os = "android")]
        let builder = builder.tls_backend_preconfigured(android_tls);
        builder.build()
    })
    .await
    .map_err(|_| site_unavailable())?
    .map_err(probe_failure)?;
    *CLIENT.lock().unwrap() = Some(client.clone());
    Ok(client)
}

async fn plain_probe_client(target: &url::Url) -> std::result::Result<reqwest::Client, SiteCheckError> {
    if piik_native::proxy::is_loopback(target) {
        return direct_probe_client().await;
    }
    let check_target = target.clone();
    let proxy = tokio::task::spawn_blocking(move || crate::outbound::inspect_proxy(&check_target))
        .await
        .map_err(|_| site_unavailable())?;
    plain_probe_client_for_proxy(proxy).await
}

async fn plain_probe_client_for_proxy(
    proxy: crate::outbound::TargetProxy,
) -> std::result::Result<reqwest::Client, SiteCheckError> {
    if matches!(proxy, crate::outbound::TargetProxy::Direct) {
        return direct_probe_client().await;
    }
    #[cfg(target_os = "android")]
    let android_tls = {
        let mut tls = piik_native::proxy::platform_tls()
            .await
            .map_err(|_| site_unavailable())?;
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        tls
    };
    tokio::task::spawn_blocking(move || {
        let builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(IO_TIMEOUT);
        #[cfg(target_os = "android")]
        let builder = builder.tls_backend_preconfigured(android_tls);
        builder.build()
    })
    .await
    .map_err(|_| site_unavailable())?
    .map_err(probe_failure)
}

async fn send_probe(
    request: reqwest::RequestBuilder,
    observation: Option<&LauncherOpenObservation>,
    direct_https: bool,
) -> std::result::Result<reqwest::Response, SiteCheckError> {
    log::info!(target: "piik.app", "{}", json!({"event":"site_probe_request_started"}));
    if let Some(observation) = observation {
        observation.mark(|milestones| &mut milestones.probe_send_ms);
    }
    let response = request.send().await.map_err(|error| probe_failure_for(error, direct_https))?;
    if let Some(observation) = observation {
        observation.mark(|milestones| &mut milestones.probe_headers_ms);
    }
    Ok(response)
}

async fn probe_site(target: url::Url) -> std::result::Result<reqwest::Response, SiteCheckError> {
    let client = plain_probe_client(&target).await?;
    let wan_target = match target.host() {
        Some(url::Host::Domain(host)) => !host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => !ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => !ip.is_loopback(),
        None => false,
    };
    let mut request = client.get(target);
    if wan_target {
        request = request.timeout(EXTERNAL_OPEN_TIMEOUT);
    }
    send_probe(request, None, false).await
}

fn probe_failure(error: reqwest::Error) -> SiteCheckError {
    probe_failure_for(error, false)
}

fn probe_failure_for(error: reqwest::Error, direct_https: bool) -> SiteCheckError {
    let mut unexpected_record = false;
    let timeout = error.is_timeout();
    let connect = error.is_connect();
    let error = error.without_url();
    let certificate = piik_native::diagnostics::tls_name_failure(&error);
    let mut causes = Vec::new();
    let mut errno = None;
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(&error);
    while let Some(cause) = current {
        causes.push(cause.to_string());
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            errno = io.raw_os_error().or(errno);
            // TLS connectors nest io::Error. Its source() skips the wrapped error itself.
            if let Some(inner) = io.get_ref() {
                current = Some(inner);
                continue;
            }
        }
        unexpected_record |= matches!(cause.downcast_ref::<rustls::Error>(),
            Some(rustls::Error::InvalidMessage(rustls::InvalidMessage::InvalidContentType)));
        current = cause.source();
    }
    log::warn!(target: "piik.app", "{}", json!({"event":"site_probe_failed","timeout":timeout,
        "connect":connect,"causes":causes,"osError":errno,"certificate":certificate}));
    if timeout { probe_unavailable("timeout") }
    else if direct_https && connect && unexpected_record { probe_unavailable("https_response") }
    else { site_unavailable() }
}

fn probe_unavailable(reason: &str) -> SiteCheckError {
    (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"detail":"site_unavailable","reason":reason})))
}

async fn verify_site(origin: &str) -> std::result::Result<(), SiteCheckError> {
    verify_marker(probe_site(health_target(origin)?).await?).await
}

async fn verify_marker(mut response: reqwest::Response) -> std::result::Result<(), SiteCheckError> {
    let status = response.status().as_u16();
    let mismatch = || {
        log::warn!(target: "piik.app", "{}", json!({"event":"site_probe","status":status,"result":"marker-mismatch"}));
        (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"detail":"not_piik_site"})))
    };
    if response.status() == StatusCode::NOT_FOUND {
        return Err(mismatch());
    }
    if response.status() != StatusCode::OK {
        log::warn!(target: "piik.app", "{}", json!({"event":"site_probe","status":status,"result":"http-failure"}));
        if response.status() == StatusCode::TOO_MANY_REQUESTS || response.status().is_server_error() {
            return Err(probe_unavailable("service_unavailable"));
        }
        return Err(site_unavailable());
    }
    let mut expected = crate::domain::HEALTH_MARKER.as_bytes();
    while let Some(chunk) = response.chunk().await.map_err(probe_failure)? {
        expected = expected.strip_prefix(chunk.as_ref()).ok_or_else(mismatch)?;
    }
    if expected.is_empty() {
        log::info!(target: "piik.app", "{}", json!({"event":"site_probe","status":status,"result":"verified"}));
        Ok(())
    } else { Err(mismatch()) }
}
fn is_local_origin(registry: &Registry, origin: &str) -> bool {
    registry.local.as_ref().is_some_and(|site| {
        site.origin == origin
            || (site.invitation().as_deref() == Some(origin) && matches!(site.mode, hosted::Mode::Local))
    })
}

#[derive(Deserialize)]
struct OpenWindow {
    url: String,
    #[serde(flatten)]
    route: SiteRoute,
}

// A redirected visit never creates, replaces or revokes App permissions.
// Only an explicit direct open retains the original App approval behavior.
async fn finish_site_open(
    app: &Arc<App>, origin: &str, route: &SiteRoute,
    current: impl FnOnce() -> bool + Send + 'static,
) -> Result<bool> {
    let Some(entry) = route.entry() else {
        return app.grant_site_if(origin, current).await;
    };
    let Some(host) = route.remembered_host(origin) else { return Ok(current()); };
    let entry = entry.clone();
    app.sites_io(move |sites| {
        if !current() { return Ok(false); }
        sites.remember_redirect(&entry, &host)?;
        Ok(true)
    }).await
}
async fn open_window(
    State(app): State<Arc<App>>,
    Extension(observation): Extension<Arc<LauncherOpenObservation>>,
    Json(request): Json<OpenWindow>,
) -> ApiResult {
    observation.mark(|milestones| &mut milestones.handler_ms);
    let url = url::Url::parse(&request.url).map_err(|_| invalid_request("Invalid channel address"))?;
    if request.url.len() > 4096
        || !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid_request("Invalid channel address"));
    }
    let origin = url.origin().ascii_serialization();
    let navigation = app.config.window_navigation.as_ref().and_then(|navigation| {
        let mut latest = navigation.latest.lock().unwrap();
        let latest = latest.as_mut()?;
        *latest = latest.wrapping_add(1);
        Some((navigation, *latest))
    });
    let Some((navigation, intent)) = navigation else {
        verify_launcher_site(&app, &origin, SiteCheck::Open(&observation), request.route.via.as_deref()).await?;
        observation.mark(|milestones| &mut milestones.verified_ms);
        finish_site_open(&app, &origin, &request.route, || true).await.map_err(operation_failure(SAVE_SETTINGS))?;
        return Ok(Json(json!({"opened":false})));
    };
    let unavailable = || {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"detail":"Window unavailable"})),
        )
    };
    let (reply, completed) = oneshot::channel();
    let mut pending_reply = Some(reply);
    {
        let registry = app.registry.lock().await;
        // Return only to this App's plain launcher. It has no site grant or startup intent.
        let launcher = app.launcher_url();
        let returning = request.url == launcher;
        if request.route.entry().is_none()
            && (returning || is_local_origin(&registry, &origin) && registry.permission(&origin).is_some()) {
            let latest = navigation.latest.lock().unwrap();
            if *latest != Some(intent) {
                return Err((StatusCode::CONFLICT, Json(json!({"detail":"Selected channel changed"}))));
            }
            let target = if returning { launcher } else { request.url.clone() };
            let visit = WindowVisit { local: !returning, entry: None };
            if !(navigation.dispatch)(target, visit, pending_reply.take().unwrap()) {
                return Err(unavailable());
            }
            observation.mark(|milestones| &mut milestones.dispatched_ms);
        }
    }
    if let Some(reply) = pending_reply {
        verify_launcher_site(&app, &origin, SiteCheck::Open(&observation), request.route.via.as_deref()).await?;
        observation.mark(|milestones| &mut milestones.verified_ms);
        // A superseded open queued behind sites must not commit a grant or redirect rule.
        let latest = navigation.latest.clone();
        if !finish_site_open(&app, &origin, &request.route, move || *latest.lock().unwrap() == Some(intent))
            .await
            .map_err(operation_failure(SAVE_SETTINGS))?
        {
            return Err((StatusCode::CONFLICT, Json(json!({"detail":"Selected channel changed"}))));
        }
        let local = {
            let registry = app.registry.lock().await;
            is_local_origin(&registry, &origin)
        };
        let latest = navigation.latest.lock().unwrap();
        if *latest != Some(intent) {
            return Err((StatusCode::CONFLICT, Json(json!({"detail":"Selected channel changed"}))));
        }
        let visit = WindowVisit { local, entry: request.route.entry().cloned() };
        if !(navigation.dispatch)(request.url, visit, reply) {
            return Err(unavailable());
        }
        observation.mark(|milestones| &mut milestones.dispatched_ms);
    }
    completed.await.map_err(|_| unavailable())?.map_err(|()| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"detail":"Channel could not be opened"})),
        )
    })?;
    Ok(Json(json!({"opened":true})))
}
async fn reset_website_permissions(
    State(app): State<Arc<App>>,
    Json(request): Json<WebsitePermissions>,
) -> ApiResult {
    let site = web::origin(&request.site).map_err(|_| invalid_request("Invalid web address"))?;
    let Some(reset) = app.website_permission_reset() else {
        return Err((
            StatusCode::NOT_IMPLEMENTED,
            Json(json!({"detail":"Website permission reset is unavailable"})),
        ));
    };
    let (reply, completed) = oneshot::channel();
    if !reset(site, reply) {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"detail":"Window unavailable"})),
        ));
    }
    completed
        .await
        .map_err(|_| (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"detail":"Window unavailable"}))))?
        .map_err(|error| operation_failure("Website permissions could not be reset")(anyhow!(error)))?;
    read_launcher_state(&app, false)
        .await
        .map(Json)
        .map_err(operation_failure(READ_LAUNCHER))
}
enum RevokeSite {
    Conflict,
    Revoked,
}

#[derive(Deserialize)]
struct Approval {
    site: String,
    allowed: bool,
}
async fn approve(State(app): State<Arc<App>>, Json(change): Json<Approval>) -> ApiResult {
    let site = web::origin(&change.site).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"detail":"Invalid web address"})),
        )
    })?;
    if app
        .registry
        .lock()
        .await
        .local
        .as_ref()
        .is_some_and(|local| local.origin == site)
    {
        return Err((
            StatusCode::CONFLICT,
            Json(read_launcher_state(&app, false).await.map_err(operation_failure(READ_LAUNCHER))?),
        ));
    }
    if change.allowed {
        app.grant_site(&site).await.map_err(operation_failure(SAVE_SETTINGS))?;
    } else if matches!(
        app.revoke_site(&site).await.map_err(operation_failure(SAVE_SETTINGS))?,
        RevokeSite::Conflict
    ) {
        return Err((
            StatusCode::CONFLICT,
            Json(read_launcher_state(&app, false).await.map_err(operation_failure(READ_LAUNCHER))?),
        ));
    }
    Ok(Json(
        read_launcher_state(&app, false).await.map_err(operation_failure(READ_LAUNCHER))?,
    ))
}
#[derive(Deserialize)]
struct WebsitePermissions {
    site: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Startup {
    Site(String),
    Owned(bool),
}
async fn startup(State(app): State<Arc<App>>, Json(change): Json<Startup>) -> ApiResult {
    let selected = match change {
        Startup::Owned(false) => return Err(invalid_request("Expected owned to be true")),
        Startup::Owned(true) => None,
        Startup::Site(site) => Some(site),
    };
    let require_publication = selected.is_none();
    let sites_guard = app.sites.clone().lock_owned().await;
    if *app.closing.borrow() {
        drop(sites_guard);
        return Err(operation_failure(SAVE_SETTINGS)(anyhow!("App is closing")));
    }
    let intent = match selected {
        Some(site) if site.is_empty() => Some(sites::StartupIntent::None),
        Some(site) => {
            let registry = app.registry.lock().await;
            if registry.permission(&site).is_some() {
                if registry.local.as_ref().is_some_and(|local| {
                    local.origin == site || local.invitation().as_deref() == Some(site.as_str())
                }) {
                    Some(sites::StartupIntent::Owned)
                } else {
                    Some(sites::StartupIntent::External(site))
                }
            } else {
                None
            }
        }
        None => Some(sites::StartupIntent::Owned),
    };
    let saved = if let Some(intent) = intent {
        tokio::task::spawn_blocking(move || {
            let sites = sites_guard;
            if require_publication && !can_start_owned(sites.publication()?.as_ref()) {
                return Ok::<bool, anyhow::Error>(false);
            }
            sites.set_startup(&intent)?;
            Ok(true)
        })
        .await
        .map_err(|error| operation_failure(SAVE_SETTINGS)(error.into()))?
        .map_err(operation_failure(SAVE_SETTINGS))?
    } else {
        drop(sites_guard);
        false
    };
    let state = Json(read_launcher_state(&app, false).await.map_err(operation_failure(READ_LAUNCHER))?);
    if saved {
        Ok(state)
    } else {
        Err((StatusCode::CONFLICT, state))
    }
}
async fn upgrade(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let Some(site) = request_origin(&headers) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let permission = app.registry.lock().await.permission(&site).cloned();
    let Some(permission) = permission else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let protocol = format!("piik-channel-rooms.{}", app.token);
    if !headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(',').any(|value| value.trim() == protocol))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.protocols([protocol])
        .max_message_size(MAX_REQUEST_BYTES)
        .max_frame_size(MAX_REQUEST_BYTES)
        .on_upgrade(move |socket| async move {
            let mut closing = app.closing.subscribe();
            let mut revoked = permission.revoked.subscribe();
            if *closing.borrow() || *revoked.borrow() {
                return;
            }
            connection(socket, &app, &site, &permission, &mut closing, &mut revoked).await;
        })
}
fn control_request(text: &str) -> Result<std::result::Result<Request, Value>> {
    let value: Value = serde_json::from_str(text)?;
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 256);
    let invalid = || json!({"id":id,"error":"invalid_request"});
    if id.is_none()
        || !value["type"].is_string()
        || (matches!(
            value["type"].as_str(),
            Some("temporary_address" | "tunnel_address" | "relay_capacity" | "page_media_resource")
        ) && !value["action"].is_string())
    {
        return Ok(Err(invalid()));
    }
    let request = match serde_json::from_str::<Request>(text) {
        Ok(Request { operation: Operation::Unknown, .. }) => {
            serde_json::from_str::<Request<page::Operation>>(text).map(|page| Request {
                id: page.id,
                operation: Operation::Page(page.operation),
            })
        }
        request => request,
    };
    let Ok(mut request) = request else {
        return Ok(Err(invalid()));
    };
    if matches!(request.operation, Operation::TunnelAddress(ref req) if req.is_unknown() || req.launcher_only())
        || matches!(
            request.operation,
            Operation::TemporaryAddress { action: hosted::AddressAction::Unknown }
                | Operation::RelayCapacity(session::RelayCapacityRequest::Unknown)
                | Operation::Page(page::Operation::Unknown)
                | Operation::Page(page::Operation::PageMediaResource(page::ResourceRequest::Unknown))
        )
    {
        request.operation = Operation::Unknown;
    }
    Ok(Ok(request))
}

async fn send_control(
    writer: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    response: Value,
) -> Result<()> {
    timeout(IO_TIMEOUT, writer.send(Message::Text(response.to_string().into()))).await??;
    Ok(())
}

#[derive(Deserialize)]
struct Request<T = Operation> {
    id: String,
    #[serde(flatten)]
    operation: T,
}

fn requested_codec<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<VideoCodecMode>, D::Error> {
    let name = String::deserialize(input)?;
    Ok(serde_json::from_value(Value::String(name)).ok())
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Operation {
    Hello {
        channel_id: Uuid,
        user_id: Uuid,
        credential: String,
        name: String,
    },
    Open {
        room: NewRoom,
    },
    LocalEndpoint,
    TemporaryAddress { action: hosted::AddressAction },
    TunnelAddress(tunnel::Request),
    ReceiverObservation { pair_id: Uuid, flow_id: Uuid, observation: piik_native::diagnostics::PageReceiverObservation },
    RelayCapacity(piik_native::session::RelayCapacityRequest),
    ConnectionMetrics {
        room_id: String,
        publication_id: Option<Uuid>,
    },
    Targets,
    PrepareExternalInput {
        publication_id: Uuid,
        room_id: String,
    },
    CancelExternalInput {
        publication_id: Uuid,
    },
    Microphones,
    Preview {
        target: Target,
    },
    CancelPreview {
        request_id: String,
    },
    PrepareCapture {
        publication_id: Uuid,
        room_id: String,
        target: Target,
        settings: Settings,
        #[serde(deserialize_with = "requested_codec")]
        codec_mode: Option<VideoCodecMode>,
        encoding_execution: EncodingExecution,
        #[serde(default)]
        audio_settings: SourceAudioSettings,
        #[serde(default)]
        audio: bool,
        #[serde(default)]
        exclude_audio: Option<Target>,
        render_endpoint_id: Option<String>,
        #[serde(default)]
        show_capture_border: bool,
        show_cursor: Option<bool>,
    },
    CommitPreparedCapture {
        publication_id: Uuid,
        capture_id: Uuid,
        #[serde(default)]
        control_off: bool,
    },
    CaptureAudioSettings {
        publication_id: Uuid,
        settings: SourceAudioSettings,
    },
    CaptureMicrophone {
        publication_id: Uuid,
        capture_id: Uuid,
        room_id: String,
        settings: SourceMicrophoneSettings,
    },
    CaptureEncoding {
        publication_id: Uuid,
        capture_id: Uuid,
        #[serde(deserialize_with = "requested_codec")]
        codec_mode: Option<VideoCodecMode>,
        encoding_execution: EncodingExecution,
    },
    CaptureVideoSettings {
        publication_id: Uuid,
        capture_id: Uuid,
        settings: Settings,
    },
    CaptureDirectLimit {
        publication_id: Uuid,
        limit: Option<u32>,
    },
    CaptureTitle {
        publication_id: Uuid,
        capture_id: Uuid,
        title: Option<String>,
    },
    CapturePaused {
        publication_id: Uuid,
        capture_id: Uuid,
        paused: bool,
    },
    CancelCapture {
        publication_id: Uuid,
    },
    TransferSource {
        publication_id: Uuid,
        capture_id: Uuid,
        to_session_id: Uuid,
    },
    StopSelectedCapture {
        capture_id: Uuid,
    },
    StopCapture {
        publication_id: Uuid,
        capture_id: Option<Uuid>,
        successor_watch_id: Option<Uuid>,
    },
    InputPolicy {
        publication_id: Uuid,
        capture_id: Uuid,
        mode: Mode,
        password: Option<String>,
        simultaneous: Option<bool>,
    },
    InputDecide {
        publication_id: Uuid,
        controller_session_id: Uuid,
        intent: Uuid,
        allow: bool,
        stop_shortcut: Option<u8>,
    },
    InputShortcut {
        publication_id: Uuid,
        capture_id: Option<Uuid>,
        key: u8,
    },
    VoiceShortcuts(voice_shortcuts::Settings),
    #[serde(skip_deserializing)]
    Page(page::Operation),
    #[serde(other)]
    Unknown,
}

fn external_input_event(
    publication_id: Uuid,
    active: Option<(Uuid, Uuid)>,
    prepared: Option<(Uuid, Uuid)>,
    closed: bool,
    error: Option<&str>,
    format: Option<piik_native::peer::UnsupportedVideoFormat>,
) -> ControlEvent {
    use events::{ExternalFailure, ExternalSource, ExternalState};
    let source = |(capture_id, session_id)| ExternalSource {
        capture_id,
        session_id,
        codec: piik_native::capture::VideoCodec::H264,
    };
    let state = if closed {
        ExternalState::Closed
    } else if let Some(id) = prepared {
        ExternalState::Prepared(source(id))
    } else if let Some(id) = active {
        ExternalState::Live(source(id))
    } else if error.is_some() {
        ExternalState::Error
    } else {
        ExternalState::Waiting
    };
    let failure = error.map(|reason| match reason {
        "room_unavailable" => ExternalFailure::RoomUnavailable,
        "external_video_format_unsupported" => {
            ExternalFailure::ExternalVideoFormatUnsupported { format }
        }
        "external_video_offer_unsupported" => ExternalFailure::ExternalVideoOfferUnsupported,
        _ => ExternalFailure::ExternalInputFailed,
    });
    ControlEvent::ExternalInputState {
        publication_id,
        state,
        failure,
    }
}

async fn connection(
    socket: WebSocket,
    app: &Arc<App>,
    site: &str,
    permission: &Arc<Permission>,
    closing: &mut watch::Receiver<bool>,
    revoked: &mut watch::Receiver<bool>,
) {
    let (mut writer, mut reader) = socket.split();
    let close_socket = {
        let (incoming, mut queue) = mpsc::channel(64);
        let reading = async move {
            loop {
                match reader.next().await {
                    Some(Ok(Message::Text(text))) => {
                        if incoming.send(text).await.is_err() {
                            return "request_queue_closed";
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                    Some(Ok(Message::Close(_))) => return "peer_close",
                    Some(Ok(Message::Binary(_))) => return "unexpected_binary",
                    Some(Err(_)) => return "read_error",
                    None => return "read_eof",
                }
            }
        };
        let (control_events, mut event_queue) = mpsc::channel(64);
        let pages = Arc::new(page::Connection::for_site(
            app.page_player().cloned(),
            control_events.clone(),
            site.to_owned(),
        ));
        let processing = async {
            let ((host, mut preparation, mut ready, mut relay_capacity), creator_id, channel_id) = loop {
                let Some(text) = queue.recv().await else {
                    return Ok("request_queue_closed");
                };
                let request = match control_request(&text)? {
                    Ok(request) => request,
                    Err(response) => {
                        send_control(&mut writer, response).await?;
                        continue;
                    }
                };
                let result = match request.operation {
                    Operation::Hello { channel_id, user_id, credential, name } => {
                        let admission = app.hello(site, permission, channel_id, user_id, credential, name);
                        tokio::pin!(admission);
                        loop {
                            tokio::select! {
                                biased;
                                result = &mut admission => break result.map(|host| (host, user_id, channel_id)),
                                text = queue.recv() => {
                                    let Some(text) = text else { return Ok("request_queue_closed"); };
                                    let response = match control_request(&text)? {
                                        Ok(request) => {
                                            let error = match request.operation {
                                                Operation::Hello { .. } => "request_pending",
                                                Operation::Unknown => "unsupported",
                                                _ => "hello_required",
                                            };
                                            control_reply(request.id, Err(anyhow!(error)))
                                        }
                                        Err(response) => response,
                                    };
                                    send_control(&mut writer, response).await?;
                                }
                            }
                        }
                    }
                    Operation::Unknown => Err(anyhow!("unsupported")),
                    _ => Err(anyhow!("hello_required")),
                };
                match result {
                    Ok(((host, preparation, ready, relay_capacity, endpoint), creator_id, channel_id)) => {
                        let result = json!({
                            "sessionId": endpoint,
                            "diagnosticInstance": permission.diagnostic_instance,
                        });
                        send_control(&mut writer, control_reply(request.id, Ok(result))).await?;
                        break ((host, preparation, ready, relay_capacity), creator_id, channel_id);
                    }
                    Err(error) => send_control(&mut writer, control_reply(request.id, Err(error))).await?,
                }
            };
            pages.set_provider_ready(ready.clone());
            let initial = ControlEvent::NativePreparation {
                attempts: preparation.borrow_and_update().clone(),
            };
            send_control(&mut writer, initial.into_value()).await?;
            let initial_capacity = relay_capacity.borrow_and_update().clone();
            if let Some(state) = initial_capacity {
                send_control(&mut writer, ControlEvent::RelayCapacity(state).into_value()).await?;
            }
            let mut address = hosted::channel_address(app, site, channel_id).await;
            if let Some(control) = address.as_mut() {
                let event = control.event(false);
                send_control(&mut writer, event.into_value()).await?;
            }
            let mut voice_shortcuts = app.voice_shortcuts.connect();
            let mut captures = PageCaptures::new(host.clone(), &app.external_inputs, app.port);
            let mut operations = FuturesUnordered::new();
            let mut page_replies: FuturesUnordered<BoxFuture<'_, Value>> = FuturesUnordered::new();
            let mut opening = None;
            let mut metrics = None;
            let mut targets = None;
            let mut microphones = None;
            // Two jobs per connection let another preview progress while one waits for a frame or stops.
            let mut previews = [const { None }; PREVIEW_CONCURRENCY];
            loop {
                let [first_preview, second_preview] = &mut previews;
                let message = tokio::select! {
                    change = async {
                        match address.as_mut() {
                            Some(control) => control.changed().await,
                            None => std::future::pending().await,
                        }
                    } => {
                        let Some(control) = address.as_mut() else { continue };
                        let event = control.event(change.is_err());
                        if change.is_err() { address = None; }
                        send_control(&mut writer, event.into_value()).await?;
                        continue;
                    }
                    _ = pages.overflowed() => return Ok::<_, anyhow::Error>("page_event_queue_full"),
                    Ok(()) = ready.changed() => {
                        let session_id = ready.borrow_and_update().as_ref().and_then(|status| status.as_ref().ok()).copied();
                        send_control(&mut writer, ControlEvent::NativeEndpoint { session_id }.into_value()).await?;
                        continue;
                    }
                    Ok(()) = preparation.changed() => {
                        let event = ControlEvent::NativePreparation { attempts: preparation.borrow_and_update().clone() };
                        send_control(&mut writer, event.into_value()).await?;
                        continue;
                    }
                    Ok(()) = relay_capacity.changed() => {
                        let current = relay_capacity.borrow_and_update().clone();
                        if let Some(state) = current {
                            send_control(&mut writer, ControlEvent::RelayCapacity(state).into_value()).await?;
                        }
                        continue;
                    }
                    event = voice_shortcuts.next() => {
                        send_control(&mut writer, event.into_value()).await?;
                        continue;
                    }
                    Some(event) = event_queue.recv() => {
                        timeout(IO_TIMEOUT, writer.send(control_event_message(&pages, event))).await??;
                        continue;
                    }
                    changes = pages.media_changes() => {
                        send_page_media_changes(&mut writer, changes).await?;
                        continue;
                    }
                    _ = host.closed() => return Ok("host_queue_closed"),
                    // One extra slot lets window controls such as close pass a full set of script waits.
                    message = queue.recv(), if page_replies.len() <= queue.max_capacity() => message,
                    Some(response) = page_replies.next(), if !page_replies.is_empty() => {
                        // Selection facts (including the current top-level URL) precede confirmation.
                        for _ in 0..event_queue.len() {
                            let Ok(event) = event_queue.try_recv() else {
                                break;
                            };
                            timeout(
                                IO_TIMEOUT,
                                writer.send(control_event_message(&pages, event)),
                            )
                            .await??;
                        }
                        send_page_media_changes(&mut writer, pages.take_media_changes()).await?;
                        send_control(&mut writer, response).await?;
                        continue;
                    }
                    response = async {
                        tokio::select! {
                            response = catalog_reply(&mut targets) => response,
                            response = catalog_reply(&mut microphones) => response,
                        }
                    }, if targets.is_some() || microphones.is_some() => {
                        send_control(&mut writer, response).await?;
                        continue;
                    }
                    response = next_reply(&mut opening) => {
                        send_control(&mut writer, response).await?;
                        continue;
                    }
                    response = next_reply(&mut metrics) => {
                        send_control(&mut writer, response).await?;
                        continue;
                    }
                    Some(response) = operations.next(), if !operations.is_empty() => {
                        send_control(&mut writer, response).await?;
                        continue;
                    }
                    response = async {
                        tokio::select! {
                            response = next_reply(first_preview) => response,
                            response = next_reply(second_preview) => response,
                        }
                    } => {
                        send_control(&mut writer, response).await?;
                        continue;
                    }
                    events = captures.next() => {
                        for item in events {
                            let frame = match item {
                                captures::CaptureOutput::Event(event) => event.into_value(),
                                captures::CaptureOutput::Reply(reply) => reply,
                            };
                            send_control(&mut writer, frame).await?;
                        }
                        continue;
                    }
                };
                let Some(text) = message else { return Ok("request_queue_closed") };
                let request = match control_request(&text)? {
                    Ok(request) => request,
                    Err(response) => {
                        send_control(&mut writer, response).await?;
                        continue;
                    }
                };
                let result: Result<Value> = match request.operation {
                    Operation::TemporaryAddress { action } => {
                        if let Some(hosted::ChannelAddress::Temporary(control)) = &address {
                            let control = control.clone();
                            operations.push(async move {
                                let result = control.request(action).await
                                    .map(|Json(value)| value)
                                    .map_err(|_| anyhow!("temporary_address_unavailable"));
                                control_reply(request.id, result)
                            }.boxed());
                            continue;
                        }
                        Err(anyhow!("forbidden"))
                    }
                    Operation::TunnelAddress(command) => {
                        if let Some(hosted::ChannelAddress::Tunnel(_)) = &address {
                            let owner = app.clone();
                            let permission = permission.clone();
                            operations.push(async move {
                                let result = tunnel::from_channel(owner, permission, channel_id, command).await;
                                control_reply(request.id, result)
                            }.boxed());
                            continue;
                        }
                        Err(anyhow!("forbidden"))
                    }
                    Operation::PrepareExternalInput {
                        publication_id,
                        room_id,
                    } => {
                        match captures.prepare_external_input(&request.id, publication_id, room_id)
                        {
                            Ok(Some(descriptor)) => Ok(descriptor),
                            Ok(None) => continue,
                            Err(error) => Err(error),
                        }
                    }
                    Operation::Page(page::Operation::PageMediaPrepare {
                        page_id, candidate_id,
                        choice_id,
                    }) => {
                        match pages.prepare_media(page_id, candidate_id, choice_id, host.clone()) {
                            Ok(work) => {
                                operations.push(async move { control_reply(request.id, work.await) }.boxed());
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::Page(page::Operation::PageMediaPrepareIndexed { page_id, candidate_id, video, audio }) => {
                        match pages.prepare_indexed_media(page_id, candidate_id, video, audio, host.clone()) {
                            Ok(work) => {
                                operations.push(async move { control_reply(request.id, work.await) }.boxed());
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::Page(page::Operation::PageMediaPrepareMpd {
                        page_id, candidate_id,
                        source_id,
                        video_id,
                        audio_id,
                        automatic,
                    }) => {
                        match pages.prepare_mpd_media(
                            page_id, candidate_id,
                            source_id,
                            video_id,
                            audio_id,
                            automatic,
                            host.clone(),
                        ) {
                            Ok(work) => {
                                operations.push(
                                    async move { control_reply(request.id, work.await) }.boxed(),
                                );
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::Page(page::Operation::PageMediaResource(resource)) => {
                        match resource {
                            page::ResourceRequest::Unknown => Err(anyhow!("unsupported")),
                            page::ResourceRequest::InspectMpd {
                                page_id, candidate_id,
                                choice_id,
                                read_id,
                                retain_catalog,
                            } => match pages.inspect_mpd(page_id, candidate_id, choice_id, read_id, retain_catalog) {
                                Ok(work) => {
                                    operations.push(
                                        async move { control_reply(request.id, work.await) }.boxed(),
                                    );
                                    continue;
                                }
                                Err(error) => Err(error),
                            },
                            page::ResourceRequest::ReadMetadata { page_id, candidate_id, choice_id, read_id, offset, length } => {
                                match pages.read_metadata(page_id, candidate_id, choice_id, read_id, offset, length) {
                                    Ok(work) => {
                                        operations.push(async move { control_reply(request.id, work.await) }.boxed());
                                        continue;
                                    }
                                    Err(error) => Err(error),
                                }
                            }
                            page::ResourceRequest::Read {
                                page_id,
                                source_id,
                                resource_id,
                                read_id,
                                offset,
                                length,
                            } => {
                                match pages.read_resource(
                                    page_id,
                                    source_id,
                                    resource_id,
                                    read_id,
                                    offset,
                                    length,
                                ) {
                                    Ok(work) => {
                                        operations.push(async move { control_reply(request.id, work.await) }.boxed());
                                        continue;
                                    }
                                    Err(error) => Err(error),
                                }
                            }
                            page::ResourceRequest::Cancel {
                                page_id,
                                read_id,
                            } => {
                                pages.cancel_resource(page_id, read_id);
                                Ok(Value::Null)
                            }
                        }
                    }
                    Operation::Page(page::Operation::PageMediaStop { page_id, candidate_id: None }) => {
                        pages.stop_media(page_id);
                        Ok(Value::Null)
                    }
                    Operation::Page(
                        page::Operation::PagePrepare { .. }
                        | page::Operation::PageRead { .. }
                        | page::Operation::PageReadElement { .. }
                        | page::Operation::PagePatchCandidate { .. }
                        | page::Operation::PageSelect { .. },
                    ) if page_replies.len() >= queue.max_capacity() => Err(anyhow!("request_pending")),
                    Operation::Page(operation) => {
                        if let page::Operation::PageMediaStop { page_id, candidate_id: Some(candidate) } = &operation {
                            pages.cancel_candidate(*page_id, *candidate);
                        }
                        let work = pages.request(operation);
                        let id = request.id;
                        page_replies.push(async move { control_reply(id, work.await) }.boxed());
                        continue;
                    }
                    Operation::Unknown => Err(anyhow!("unsupported")),
                    Operation::Hello { .. } => Err(anyhow!("already_initialized")),
                    Operation::Open { room } => {
                        if opening.is_some() {
                            Err(anyhow!("request_pending"))
                        } else {
                            let commands = host.clone();
                            opening = Some(PendingReply {
                                id: request.id,
                                cancel: (),
                                work: async move { open(&commands, room, creator_id).await }
                                    .boxed(),
                            });
                            continue;
                        }
                    }
                    Operation::ReceiverObservation { pair_id, flow_id, observation } => {
                        piik_native::diagnostics::page_receiver_observed(pages.owner(), pair_id, flow_id, observation);
                        Ok(Value::Null)
                    }
                    Operation::LocalEndpoint => {
                        let commands = host.clone();
                        operations.push(async move {
                            let endpoint = session::request(commands.reserve().await, HostCommand::LocalEndpoint)
                                .await.map(|session_id| json!({"sessionId": session_id}));
                            control_reply(request.id, endpoint)
                        }.boxed());
                        continue;
                    }
                    Operation::RelayCapacity(relay) => {
                        let commands = host.clone();
                        let request_id = request.id.clone();
                        operations.push(async move {
                            let work = async {
                                let result = session::request(commands.reserve().await, |result| {
                                    HostCommand::RelayCapacity { request: relay, result }
                                }).await?.map_err(anyhow::Error::msg)?;
                                serde_json::to_value(result).map_err(anyhow::Error::from)
                            }.await;
                            control_reply(request_id, work)
                        }.boxed());
                        continue;
                    }
                    Operation::ConnectionMetrics {
                        room_id,
                        publication_id,
                    } => {
                        if metrics.is_some() {
                            Err(anyhow!("request_pending"))
                        } else {
                            let commands = host.clone();
                            let work = async move {
                                let measured = session::request(commands.reserve().await, |result| {
                                    HostCommand::ConnectionMetrics { room_id, publication_id, result }
                                }).await?.map_err(anyhow::Error::msg)?;
                                Ok(serde_json::to_value(measured)?)
                            };
                            metrics = Some(PendingReply {
                                id: request.id,
                                cancel: (),
                                work: work.boxed(),
                            });
                            continue;
                        }
                    }
                    operation @ (Operation::Targets | Operation::Microphones) => {
                        let (kind, reader, pending) = match operation {
                            Operation::Targets => (CaptureCatalogKind::Targets, &app.capture_targets, &mut targets),
                            _ => (CaptureCatalogKind::Microphones, &app.capture_microphones, &mut microphones),
                        };
                        if let Some((id, _)) = pending.replace((request.id, reader.read(kind, app.page_player()).await)) {
                            let response = control_reply(id, Err(anyhow!("request_cancelled")));
                            send_control(&mut writer, response).await?;
                        }
                        continue;
                    }
                    Operation::Preview { target } => {
                        if let Some(slot) = previews.iter_mut().find(|slot| slot.is_none()) {
                            let (cancel, cancelled) = oneshot::channel();
                            *slot = Some(PendingReply {
                                id: request.id,
                                cancel: Some(cancel),
                                work: async move {
                                    piik_native::capture::preview(target, cancelled)
                                        .await
                                        .map(|image| json!(image))
                                }
                                .boxed(),
                            });
                            continue;
                        } else {
                            Err(anyhow!("preview_busy"))
                        }
                    }
                    Operation::CancelPreview { request_id } => {
                        if let Some(call) = previews.iter_mut().flatten().find(|call| call.id == request_id) {
                            if let Some(cancel) = call.cancel.take() {
                                let _ = cancel.send(());
                            }
                        }
                        Ok(Value::Null)
                    }
                    Operation::PrepareCapture { codec_mode: None, .. } => Err(anyhow!("capture_codec_unsupported")),
                    Operation::PrepareCapture {
                        publication_id,
                        room_id,
                        target,
                        settings,
                        codec_mode: Some(codec_mode),
                        encoding_execution,
                        audio_settings,
                        audio,
                        exclude_audio,
                        render_endpoint_id,
                        show_capture_border,
                        show_cursor,
                    } => {
                        let options = CaptureOptions {
                            target,
                            settings,
                            codec_mode,
                            encoding_execution,
                            audio,
                            exclude_audio,
                            audio_process: Ok(None),
                            render_endpoint_id,
                            show_capture_border,
                            show_cursor,
                        };
                        let picker = cfg!(target_os = "android").then_some(&control_events);
                        match captures.prepare(
                            &request.id,
                            publication_id,
                            room_id,
                            options,
                            audio_settings,
                            picker,
                            app.page_player(),
                        ) {
                            Ok(()) => continue,
                            Err(error) => Err(error),
                        }
                    }
                    Operation::CommitPreparedCapture {
                        publication_id,
                        capture_id,
                        control_off,
                    } => {
                        match captures.commit(&request.id, publication_id, capture_id, control_off) {
                            Ok(()) => continue,
                            Err(error) => Err(error),
                        }
                    }
                    Operation::CancelExternalInput { publication_id } => {
                        match captures.cancel_external_input(publication_id) {
                            Ok(event) => {
                                if let Some(event) = event {
                                    send_control(&mut writer, event.into_value()).await?;
                                }
                                Ok(Value::Null)
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::CancelCapture { publication_id } => {
                        match captures.cancel_native(publication_id) {
                            Ok(Some(cancel)) => {
                                operations.push(null_reply(request.id, cancel));
                                continue;
                            }
                            Err(error) => Err(error),
                            Ok(None) => Ok(Value::Null),
                        }
                    }
                    Operation::TransferSource {
                        publication_id,
                        capture_id,
                        to_session_id,
                    } => {
                        match captures.transfer_source(publication_id, capture_id, to_session_id) {
                            Ok(work) => {
                                operations.push(null_reply(request.id, work));
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::StopCapture {
                        publication_id,
                        capture_id: Some(capture_id),
                        successor_watch_id: Some(successor_watch_id),
                    } => {
                        match captures.stop_with_successor(
                            &request.id,
                            publication_id,
                            capture_id,
                            successor_watch_id,
                        ) {
                            Ok(()) => continue,
                            Err(error) => Err(error),
                        }
                    }
                    Operation::StopCapture { publication_id, capture_id: None, successor_watch_id: None } => {
                        if let Some(event) = captures.retire_page_capture(publication_id) {
                            send_control(&mut writer, event.into_value()).await?;
                        }
                        Ok(Value::Null)
                    }
                    Operation::StopSelectedCapture { capture_id } => {
                        if let Some(event) = captures.stop_selected(capture_id) {
                            send_control(&mut writer, event.into_value()).await?;
                        }
                        Ok(Value::Null)
                    }
                    Operation::StopCapture { .. } => Err(anyhow!("invalid_request")),
                    Operation::CaptureAudioSettings {
                        publication_id,
                        settings,
                    } => captures
                        .configure_audio(publication_id, settings)
                        .map(|()| Value::Null),
                    Operation::CaptureEncoding { codec_mode: None, .. } => Err(anyhow!("capture_codec_unsupported")),
                    Operation::CaptureEncoding { publication_id, capture_id, codec_mode: Some(codec_mode), encoding_execution } => {
                        match captures.configure_encoding(publication_id, capture_id, codec_mode, encoding_execution) {
                            Ok(work) => {
                                operations.push(async move {
                                    control_reply(request.id, work.await.map(|codec| json!({ "codec": codec.wire_name() })))
                                }.boxed());
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::CaptureVideoSettings {
                        publication_id,
                        capture_id,
                        settings,
                    } => match captures.configure_video(publication_id, capture_id, settings) {
                        Ok(work) => {
                            operations.push(null_reply(request.id, work));
                            continue;
                        }
                        Err(error) => Err(error),
                    },
                    Operation::CaptureMicrophone {
                        publication_id,
                        capture_id,
                        room_id,
                        settings,
                    } => {
                        let (picker, ready) = oneshot::channel();
                        let update = captures.configure_microphone(
                            publication_id,
                            capture_id,
                            &room_id,
                            settings,
                            picker,
                        );
                        match update {
                            Ok(update) => {
                                let events = control_events.clone();
                                operations.push(async move {
                                    tokio::pin!(update);
                                    let result = tokio::select! {
                                        result = &mut update => result,
                                        Ok(id) = ready => {
                                            let _ = events.send(ControlEvent::PickerReady {
                                                request_id: request.id.clone(),
                                                capture_id: id,
                                            }).await;
                                            update.await
                                        }
                                    };
                                    control_reply(request.id, result.map(|microphone| json!(microphone)))
                                }.boxed());
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    operation @ (Operation::CapturePaused { .. }
                    | Operation::CaptureTitle { .. }
                    | Operation::CaptureDirectLimit { .. }) => {
                        let (publication_id, expected_capture, edit) = match operation {
                            Operation::CapturePaused {
                                publication_id,
                                capture_id,
                                paused,
                            } => (
                                publication_id,
                                Some(capture_id),
                                CaptureEdit::Paused(paused),
                            ),
                            Operation::CaptureTitle {
                                publication_id,
                                capture_id,
                                title,
                            } => (
                                publication_id,
                                Some(capture_id),
                                CaptureEdit::Title(title),
                            ),
                            Operation::CaptureDirectLimit {
                                publication_id,
                                limit,
                            } => (publication_id, None, CaptureEdit::DirectLimit(limit)),
                            _ => unreachable!(),
                        };
                        match captures.edit(publication_id, expected_capture, edit) {
                            Ok(work) => {
                                operations.push(null_reply(request.id, work));
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::InputPolicy {
                        publication_id,
                        capture_id,
                        mode,
                        password,
                        simultaneous,
                    } => {
                        match captures.set_input_policy(
                            publication_id,
                            capture_id,
                            mode,
                            password,
                            simultaneous,
                        ) {
                            Ok(work) => {
                                operations.push(null_reply(request.id, work));
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::InputDecide {
                        publication_id,
                        controller_session_id,
                        intent,
                        allow,
                        stop_shortcut,
                    } => captures
                        .decide_input(publication_id, controller_session_id, intent, allow, stop_shortcut)
                        .map(|()| Value::Null),
                    Operation::InputShortcut {
                        publication_id,
                        capture_id,
                        key,
                    } => {
                        let shortcut = captures.set_input_shortcut(publication_id, capture_id, key);
                        match shortcut {
                            Ok(shortcut) => {
                                let desktop = app.desktop.clone();
                                operations.push(async move {
                                    control_reply(request.id, shortcut.await.map(|()| {
                                        let label = desktop.shortcut_label();
                                        let available = label.as_ref().is_none_or(Option::is_some);
                                        let mut value = json!({"key":key,"available":available});
                                        if let Some(label) = label { value["stopShortcutLabel"] = json!(label); }
                                        value
                                    }))
                                }.boxed());
                                continue;
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Operation::VoiceShortcuts(settings) => {
                        // This loop writes the report before polling the new registration's events.
                        voice_shortcuts.configure(settings)
                            .and_then(|report| Ok(serde_json::to_value(report)?))
                    }
                    };
                send_control(&mut writer, control_reply(request.id, result)).await?;
            }
        };
        tokio::pin!(reading, processing);
        let (reason, close_socket) = tokio::select! {
            biased;
            _ = closing.changed() => ("app_shutdown", false),
            _ = revoked.changed() => ("permission_revoked", false),
            reason = &mut reading => (reason, true),
            result = &mut processing => (result.unwrap_or_else(control_error_reason), true),
        };
        piik_native::diagnostics::app_retired(pages.owner(), None, reason);
        close_socket
    };
    // Dropping the processor first stops every page-owned capture, including
    // while a Native request is awaiting admission or a room-host response.
    if close_socket {
        tokio::select! {
            biased;
            _ = closing.changed() => {},
            _ = revoked.changed() => {},
            _ = timeout(IO_TIMEOUT, writer.close()) => {},
        }
    }
}

fn control_error_reason(error: anyhow::Error) -> &'static str {
    if error.is::<axum::Error>() {
        "write_error"
    } else if error.is::<tokio::time::error::Elapsed>() {
        "write_timeout"
    } else {
        "request_processing_failed"
    }
}

async fn open(commands: &mpsc::Sender<HostCommand>, room: NewRoom, creator_id: Uuid) -> Result<Value> {
    let opened = session::request(commands.reserve().await, |result| {
        HostCommand::Open(OpenRoom { room, creator_id, result })
    })
    .await?;
    match opened {
        Ok(room) => Ok(json!({"type":"opened", "room":room})),
        Err(session::OpenRoomError::RejectedSettings(reason)) => {
            Ok(json!({"type":"settings_rejected", "reason":reason}))
        }
        Err(error) => Err(anyhow!(error.to_string())),
    }
}

#[cfg(any(test, not(feature = "capture")))]
fn empty_capture_catalog() -> Value {
    json!({"sources": [], "codecs": [], "softwareEncodingCodecs": [], "processAudio": false, "processAudioExclusion": false, "systemAudio": false, "captureBorderControl": false, "videoAdaptation": false, "liveEncoding": false})
}

const PREVIEW_CONCURRENCY: usize = 2;

async fn capture_targets(windows: Option<&page::Dispatcher>) -> Result<Value> {
    #[cfg(feature = "capture")]
    {
        use piik_native::capture::{self, VideoCodec};
        let names = |codecs: Vec<VideoCodec>| codecs.into_iter().map(VideoCodec::wire_name).collect::<Vec<_>>();
        let catalog = capture::catalog().await?;
        let audio = catalog.audio;
        let codecs = names(catalog.codecs);
        let mut result = json!({"codecs": codecs, "softwareEncodingCodecs": names(catalog.software),
            "strictEncoding": true, "hardwareEncodingCodecs": names(catalog.hardware),
            "previewConcurrency": PREVIEW_CONCURRENCY,
            "processAudio": audio.process_audio, "processAudioExclusion": audio.process_audio_exclusion,
            "systemAudio": audio.system_audio, "captureBorderControl": catalog.border,
            "videoAdaptation": true, "liveEncoding": !codecs.is_empty()});
        if let Some(activation) = catalog.activation {
            result["activationURL"] = json!(activation);
        }
        #[cfg(target_os = "windows")]
        {
            if !catalog.window_icons.is_empty() {
                result["windowIcons"] = json!(catalog.window_icons);
            }
            if !catalog.cloaked_windows.is_empty() {
                result["cloakedWindows"] = json!(catalog.cloaked_windows);
            }
            if catalog.cursor { result["captureCursorControl"] = json!(true); }
            result["renderEndpoints"] = json!(catalog.endpoints);
            if let Some(windows) = windows {
                result["sources"] = json!(capture_audio_groups(catalog.sources, windows).await);
                return Ok(result);
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = windows;
        result["sources"] = json!(catalog.sources);
        Ok(result)
    }
    #[cfg(not(feature = "capture"))]
    {
        let _ = windows;
        Ok(
            empty_capture_catalog(),
        )
    }
}

#[cfg(target_os = "windows")]
async fn capture_audio_groups(sources: Vec<Target>, windows: &page::Dispatcher) -> Vec<Value> {
    let mut catalog = Vec::with_capacity(sources.len());
    for source in sources {
        // An owned window may retire between enumeration and its UI-thread lookup.
        let Ok(process) = page::audio_process(&source, windows).await else { continue };
        let mut value = serde_json::to_value(source).unwrap();
        if let Some(process) = process {
            value["audioGroup"] = json!(format!("{}:{}", process.pid, process.creation_time));
        }
        catalog.push(value);
    }
    catalog
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn retired_owned_audio_window_does_not_fail_the_remaining_source_catalog() {
        use piik_native::capture::{AudioProcess, TargetKind};
        let target = |id: &str, pid| Target { kind: TargetKind::Window, source_id: id.into(), title: id.into(),
            pid, creation_time: Some("1".into()) };
        let own = std::process::id();
        let sources = vec![target("closed", own), target("alive", own), target("external", own.wrapping_add(1)),
            Target { kind: TargetKind::Display, source_id: "display".into(), title: "Screen".into(), pid: 0, creation_time: None }];
        let dispatch: page::Dispatcher = Arc::new(|command| {
            let page::Command::AudioProcess { target, reply } = command else { panic!("audio process request") };
            let result = if target.source_id == "closed" { Err("audio_window_closed".into()) }
                else { Ok(Some(AudioProcess { pid: 42, creation_time: 123 })) };
            let _ = reply.send(result);
            true
        });
        let catalog = capture_audio_groups(sources, &dispatch).await;
        assert_eq!(catalog.iter().map(|source| source["sourceId"].as_str().unwrap()).collect::<Vec<_>>(),
            ["alive", "external", "display"]);
        assert_eq!(catalog[0]["audioGroup"], "42:123");
        assert!(catalog[1].get("audioGroup").is_none());
        assert!(catalog[2].get("audioGroup").is_none());
    }

    #[tokio::test]
    async fn startup_service_failure_is_exportable_after_reopening_its_profile() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let database = rusqlite::Connection::open(directory.path().join("app.sqlite"))?;
        database.pragma_update(None, "user_version", sites::FORMAT_VERSION + 1)?;
        drop(database);
        let config = Config {
            data_root: directory.path().into(), assets: directory.path().into(),
            open_browser: false, terminal_notice: None, page_player: None,
            website_permission_reset: None, window_navigation: None,
            cloudflared: PathBuf::new(), ice_servers: vec![],
        };
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let error = serve(listener, config, std::future::pending(), None).await.unwrap_err();
        assert_eq!(error.to_string(), "unsupported_storage_version");
        let records = directory.path().join("diagnostics");
        let current = std::fs::read(records.join("current-session.json"))?;

        // A different profile has no previous session from this one and leaves it intact.
        let other = tempfile::tempdir()?;
        let report = diagnostics::export_to_directory(other.path().join("diagnostics")).await?;
        let mut archive = zip::ZipArchive::new(std::fs::File::open(report)?)?;
        assert!(archive.by_name("previous-session.json").is_err());
        assert_eq!(std::fs::read(records.join("current-session.json"))?, current);

        let restarted = session_history::Session::start(directory.path())?;
        let report = diagnostics::export_to_directory(records).await?;
        let mut archive = zip::ZipArchive::new(std::fs::File::open(report)?)?;
        let previous: Value = serde_json::from_reader(archive.by_name("previous-session.json")?)?;
        assert_eq!(previous["outcome"], "service_error");
        assert!(previous["events"].as_array().unwrap().iter().any(|event| {
            event["detail"]["message"] == "App service ended: unsupported_storage_version"
        }));
        restarted.finish("clean");
        Ok(())
    }

    #[tokio::test]
    async fn pending_preview_survives_a_cancelled_reply_poll() {
        let (cancel, cancelled) = oneshot::channel::<()>();
        let (finish, finished) = oneshot::channel::<()>();
        let mut preview = Some(PendingReply {
            id: "preview".into(),
            cancel: Some(cancel),
            work: Box::pin(async move {
                cancelled.await?;
                finished.await?;
                Ok(Value::Null)
            }),
        });

        tokio::select! {
            biased;
            response = next_reply(&mut preview) => panic!("unexpected reply: {response}"),
            () = std::future::ready(()) => {}
        }

        preview.as_mut().unwrap().cancel.take().unwrap().send(()).unwrap();
        assert!(preview.as_ref().is_some_and(|call| call.cancel.is_none()));
        finish.send(()).unwrap();

        assert_eq!(next_reply(&mut preview).await, json!({"id": "preview", "result": null}));
        assert!(preview.is_none());
        assert!(futures_util::poll!(Box::pin(next_reply(&mut preview))).is_pending());
    }

    pub(super) fn fixture_app(data: &std::path::Path, port: u16, sites: sites::Sites) -> App {
        App::new(Config {
            data_root: data.into(),
            assets: data.into(),
            open_browser: false,
            terminal_notice: None,
            page_player: None,
            website_permission_reset: None,
            window_navigation: None,
            cloudflared: PathBuf::new(),
            ice_servers: vec![],
        }, port, sites, true, SiteTrust::default()).unwrap()
    }

    #[cfg(feature = "capture")]
    async fn selected_capture_settings_reach_the_host_command(
        socket: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
        received: &mut mpsc::Receiver<HostCommand>,
    ) {
        use tokio_tungstenite::tungstenite::Message;
        let mut wire = json!({
            "id": "selected-profile", "type": "prepare_capture", "roomId": "room",
            "publicationId": Uuid::new_v4(), "codecMode": "vp8", "encodingExecution": "software",
            "target": {"kind": "display", "sourceId": "1", "title": "Test display"},
            "settings": {"width": 1280, "height": 720, "fps": 24, "bitrate": 2_500_000,"degradationPreference":"balanced"},
            "audioSettings": {"bitrate":192000,"gain":0.5},
            "audio": true,
            "showCaptureBorder": true,
            "showCursor": false,
            "excludeAudio": {"kind":"window","sourceId":"2","title":"Excluded app","pid":42,"creationTime":"1234"}
        });
        let request: Request = serde_json::from_value(wire.clone()).unwrap();
        let Operation::PrepareCapture { audio_settings, .. } = request.operation else { panic!("expected capture request") };
        assert_eq!(audio_settings, SourceAudioSettings { bitrate: 192_000, gain: 0.5 });
        let publication = serde_json::from_value(wire["publicationId"].clone()).unwrap();
        let settings: Settings = serde_json::from_value(wire["settings"].clone()).unwrap();
        let mut sent = wire.clone();
        sent["excludeAudio"]["audioGroup"] = json!("999:999");
        socket.send(Message::Text(sent.to_string().into())).await.unwrap();
        let HostCommand::PrepareCapture(request) = timeout(IO_TIMEOUT, received.recv()).await.unwrap().unwrap() else {
            panic!("expected producer command");
        };
        assert_eq!(request.publication_id, publication);
        assert_eq!(request.room_id, "room");
        let options = request.options;
        assert_eq!(serde_json::to_value(&options.target).unwrap(), wire["target"]);
        assert!(options.audio);
        assert_eq!(options.audio_process, Ok(None), "catalog grouping never authorizes a process target");
        assert!(options.show_capture_border);
        assert_eq!(options.show_cursor, Some(false));
        assert_eq!(options.codec_mode, VideoCodecMode::Vp8);
        assert_eq!(options.encoding_execution, EncodingExecution::Software);
        assert_eq!(
            serde_json::to_value(options.exclude_audio).unwrap(),
            wire["excludeAudio"]
        );
        assert_eq!(
            serde_json::to_value(options.settings).unwrap(),
            wire["settings"]
        );
        // Stop at the existing HostCommand boundary, without starting OS capture.
        let _ = request.result.send(Err("test_capture_not_started".into()));
        let response = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
        assert_eq!(serde_json::from_str::<Value>(response.to_text().unwrap()).unwrap(),
            json!({"id":"selected-profile","error":"test_capture_not_started"}));

        let mut invalid = wire.clone();
        invalid["settings"]["fps"] = json!(0);
        socket.send(Message::Text(invalid.to_string().into())).await.unwrap();
        let response = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
        let response: Value = serde_json::from_str(response.to_text().unwrap()).unwrap();
        assert!(response["error"].as_str().unwrap().contains("fps and bitrate must be positive"));
        assert!(received.try_recv().is_err());
        let mut missing_execution = wire.clone();
        missing_execution
            .as_object_mut()
            .unwrap()
            .remove("encodingExecution");
        assert!(serde_json::from_value::<Request>(missing_execution).is_err());
        wire["encodingExecution"] = json!("gpu");
        assert!(serde_json::from_value::<Request>(wire.clone()).is_err());
        wire["encodingExecution"] = json!("software");
        wire.as_object_mut().unwrap().remove("settings");
        assert!(serde_json::from_value::<Request>(wire).is_err());

        let capture_id = Uuid::new_v4();
        let mut encoding = json!({ "id": "live-codec", "type": "capture_encoding",
            "publicationId": publication, "captureId": capture_id, "codecMode": "vp8", "encodingExecution": "software" });
        let change: Request = serde_json::from_value(encoding.clone()).unwrap();
        assert!(matches!(change.operation, Operation::CaptureEncoding {
            publication_id, capture_id: selected, codec_mode: Some(VideoCodecMode::Vp8), encoding_execution: EncodingExecution::Software
        } if publication_id == publication && selected == capture_id));
        encoding["codecMode"] = json!("av2");
        socket.send(Message::Text(encoding.to_string().into())).await.unwrap();
        let response = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(response.to_text().unwrap()).unwrap(),
            json!({"id":"live-codec","error":"capture_codec_unsupported"})
        );
        encoding["codecMode"] = json!(42);
        assert!(serde_json::from_value::<Request>(encoding).is_err());
        let update: Request = serde_json::from_value(json!({
            "id":"live-profile", "type":"capture_video_settings",
            "publicationId":publication, "captureId":capture_id, "settings":settings,
        }))
        .unwrap();
        let Operation::CaptureVideoSettings {
            publication_id,
            capture_id: actual_capture,
            settings: actual_settings,
        } = update.operation
        else {
            panic!("expected live capture settings");
        };
        assert_eq!(
            (publication_id, actual_capture, actual_settings),
            (publication, capture_id, settings)
        );
        assert_eq!(
            serde_json::to_value(piik_core::wire::VideoSettings::from(settings)).unwrap(),
            json!({"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":24.0,"maxBitrate":2_500_000},"degradationPreference":"balanced"})
        );
    }

    /// A site for the App's record to hold: the record reads its invitation from the site.
    fn test_site(origin: &str, invitation: &str) -> crate::domain::Domain {
        let folder = std::env::temp_dir().join(format!("piik-app-site-{}", Uuid::new_v4()));
        crate::domain::Domain::open(&folder, None, origin.into(), Some(invitation.into()), vec![]).unwrap()
    }
    #[tokio::test]
    async fn host_readiness_is_not_an_io_timeout_or_a_restore_barrier() {
        use tokio_tungstenite::{
            connect_async,
            tungstenite::{client::IntoClientRequest, Message as WsMessage},
        };
        let directory = tempfile::tempdir().unwrap();
        let site = "https://owned.test".to_string();
        let key = (site.clone(), Uuid::from_u128(1), Uuid::from_u128(2));
        let permission = Arc::new(Permission::new(Uuid::from_u128(3)));
        let instance = permission.diagnostic_instance;
        assert_eq!(instance.get_version_num(), 4);
        assert_ne!(instance, Permission::new(permission.data_id).diagnostic_instance);
        let other_site = "https://other.test".to_string();
        let other_key = (other_site.clone(), key.1, key.2);
        let other_permission = Arc::new(Permission::new(Uuid::from_u128(4)));
        let other_instance = other_permission.diagnostic_instance;
        assert_ne!(instance, other_instance);
        let (commands, mut receiver) = mpsc::channel(1);
        let (ready, admitted) = watch::channel(None);
        let (stop, mut stopped) = watch::channel(false);
        let (entered, mut target_reads) = mpsc::unbounded_channel();
        let release_targets = Arc::new(tokio::sync::Semaphore::new(0));
        let target_gate = release_targets.clone();
        let (mic_entered, mut mic_reads) = mpsc::unbounded_channel();
        let release_microphones = Arc::new(tokio::sync::Semaphore::new(0));
        let microphone_gate = release_microphones.clone();
        let host = Host {
            preparation: watch::channel(Vec::new()).1,
            relay_capacity: watch::channel(None).1,
            credential: "owned".into(),
            commands: commands.clone(),
            ready: admitted,
            stop: stop.clone(),
            task: host_task(tokio::spawn(async move {
                let _ = stopped.changed().await;
                Ok(())
            })),
        };
        let mut other_stopped = stop.subscribe();
        let other_endpoint = Uuid::new_v4();
        let other_host = Host {
            preparation: watch::channel(Vec::new()).1,
            relay_capacity: watch::channel(None).1,
            credential: "owned".into(),
            commands: commands.clone(),
            ready: watch::channel(Some(Ok(other_endpoint))).1,
            stop: stop.clone(),
            task: host_task(tokio::spawn(async move {
                let _ = other_stopped.changed().await;
                Ok(())
            })),
        };
        let mut app = fixture_app(directory.path(), 0, sites::Sites::open(directory.path()).unwrap());
        app.registry.get_mut().approvals = BTreeMap::from([
            (site.clone(), permission.clone()),
            (other_site.clone(), other_permission),
        ]);
        app.registry.get_mut().hosts = BTreeMap::from([(key.clone(), host), (other_key, other_host)]);
        app.capture_targets.test_read = Some(Arc::new(move || {
            entered.send(()).unwrap();
            let target_gate = target_gate.clone();
            async move {
                target_gate.acquire().await.unwrap().forget();
                Ok(empty_capture_catalog())
            }.boxed()
        }));
        app.capture_microphones.test_read = Some(Arc::new(move || {
            mic_entered.send(()).unwrap();
            let microphone_gate = microphone_gate.clone();
            async move {
                microphone_gate.acquire().await.unwrap().forget();
                Ok(json!([{"id":"mic","label":"Fixture microphone"}]))
            }.boxed()
        }));
        let app = Arc::new(app);
        // An admitted idle session may coexist with a host that actually serves rooms or shares.
        for expected in [QuitImpact::default(), QuitImpact { rooms: true, sharing: true }] {
            let inspect = app.quit_impact();
            let answer = async {
                for activity in [QuitImpact::default(), expected] {
                    let HostCommand::QuitImpact(reply) = receiver.recv().await.unwrap() else { panic!("quit activity query"); };
                    reply.send(activity).unwrap();
                }
            };
            let (actual, ()) = tokio::join!(inspect, answer);
            assert_eq!(actual, expected);
        }
        // The Native readiness producer is held before Welcome/bindings. Restoring
        // a retained runtime must not wait for that remote fact in the Domain loop.
        let (restored, pending, _, _) = app
            .ensure_host(
                &site,
                &permission,
                key.1,
                key.2,
                "owned".into(),
                "Test".into(),
            )
            .await
            .unwrap();
        assert!(restored.same_channel(&commands));
        assert!(pending.borrow().is_none());
        drop(pending);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop_server, server_stopped) = oneshot::channel();
        let router = Router::new()
            .route("/rooms", get(upgrade))
            .with_state(app.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = server_stopped.await;
                })
                .await
                .unwrap();
        });
        let mut request = format!("ws://{address}/rooms")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("Origin", site.parse().unwrap());
        request.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            format!("piik-channel-rooms.{}", app.token).parse().unwrap(),
        );
        let (mut socket, _) = connect_async(request.clone()).await.unwrap();
        let (mut delayed_hello, _) = connect_async(request.clone()).await.unwrap();
        let exchange =
            async |socket: &mut tokio_tungstenite::WebSocketStream<_>, request: Value| {
                socket.send(WsMessage::Text(request.to_string().into())).await.unwrap();
                let reply = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                serde_json::from_str::<Value>(reply.to_text().unwrap()).unwrap()
            };
        for operation in [
            json!({"id":"before-hello","type":"local_endpoint"}),
            json!({"id":"before-hello","type":"cancel_preview","requestId":"preview"}),
            json!({"id":"before-hello","type":"stop_capture","publicationId":Uuid::new_v4()}),
            json!({"id":"before-hello","type":"stop_selected_capture","captureId":Uuid::new_v4()}),
        ] {
            assert_eq!(
                exchange(&mut socket, operation).await,
                json!({"id":"before-hello","error":"hello_required"})
            );
        }
        assert_eq!(
            exchange(&mut socket, json!({"id":"bad-request","type":"unknown","future":{"part":true}})).await,
            json!({"id":"bad-request","error":"unsupported"})
        );
        assert!(receiver.try_recv().is_err());
        socket
            .send(WsMessage::Text(
                json!({"id":"hello","type":"hello","channelId":key.1,
            "userId":key.2,"credential":"owned","name":"Test"})
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        timeout(IO_TIMEOUT, async {
            while ready.receiver_count() != 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        // A real upgraded control WebSocket must remain pending beyond the old
        // five-second admission wrapper while Native readiness is held.
        assert!(timeout(IO_TIMEOUT + Duration::from_secs(1), socket.next())
            .await
            .is_err());
        for id in 0..96 {
            let command = json!({"id":id.to_string(),"type":"cancel_preview","requestId":"idle"});
            socket.feed(WsMessage::Text(command.to_string().into())).await.unwrap();
        }
        socket.flush().await.unwrap();
        for id in 0..96 {
            let reply = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
            assert_eq!(serde_json::from_str::<Value>(reply.to_text().unwrap()).unwrap(),
                json!({"id":id.to_string(),"error":"hello_required"}));
        }
        assert_eq!(exchange(&mut socket, json!({"id":"duplicate","type":"hello","channelId":key.1,
            "userId":key.2,"credential":"owned","name":"Test"})).await,
            json!({"id":"duplicate","error":"request_pending"}));
        // Put Close behind another full burst while admission is still held.
        for id in 0..96 {
            let command = json!({"id":id.to_string(),"type":"cancel_preview","requestId":"idle"});
            socket.feed(WsMessage::Text(command.to_string().into())).await.unwrap();
        }
        socket.close(None).await.unwrap();
        // The production reader/processor select drops hello on peer close;
        // its independently retained Host continues to own the only receiver.
        timeout(IO_TIMEOUT, async {
            while ready.receiver_count() != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!*stop.borrow());
        let failed_hello = exchange(&mut delayed_hello, json!({
            "id":"failed-hello","type":"hello","channelId":key.1,
            "userId":key.2,"credential":"owned","name":"Test"
        }));
        let fail_dial = async {
            timeout(IO_TIMEOUT, async {
                while ready.receiver_count() != 2 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            ready.send_replace(Some(Err("hosting_unavailable".into())));
        };
        let (reply, ()) = tokio::join!(failed_hello, fail_dial);
        assert_eq!(reply, json!({"id":"failed-hello","error":"hosting_unavailable"}));
        assert!(!*stop.borrow());
        let endpoint = Uuid::new_v4();
        ready.send_replace(Some(Ok(endpoint)));
        assert_eq!(exchange(&mut delayed_hello, json!({
            "id":"late-hello","type":"hello","channelId":key.1,
            "userId":key.2,"credential":"owned","name":"Test"
        })).await, json!({"id":"late-hello","result":{"sessionId":endpoint,"diagnosticInstance":instance}}));
        delayed_hello.close(None).await.unwrap();
        let connected = app
            .hello(
                &site,
                &permission,
                key.1,
                key.2,
                "owned".into(),
                "Test".into(),
            )
            .await
            .unwrap();
        assert!(connected.0.same_channel(&commands));
        for revoke in [false, true] {
            ready.send_replace(Some(Ok(endpoint)));
            let (mut socket, _) = connect_async(request.clone()).await.unwrap();
            let hello = json!({"id":"hello","type":"hello","channelId":key.1,
                "userId":key.2,"credential":"owned","name":"Test"});
            let mut wrong_credential = hello.clone();
            wrong_credential["credential"] = json!("wrong");
            assert_eq!(
                exchange(&mut socket, wrong_credential).await,
                json!({"id":"hello","error":"owner_mismatch"})
            );
            assert_eq!(
                exchange(&mut socket, hello.clone()).await,
                json!({"id":"hello","result":{"sessionId":endpoint,"diagnosticInstance":instance}})
            );
            let initial: Value = serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(initial, json!({"type":"native_preparation","attempts":[]}));
            for kind in ["future_control", "temporary_address", "relay_capacity", "page_media_resource"] {
                assert_eq!(
                    exchange(&mut socket, json!({"id":"future","type":kind,"action":"future_action"})).await,
                    json!({"id":"future","error":"unsupported"})
                );
            }
            for kind in ["input_policy", "page_prepare", "temporary_address", "tunnel_address", "relay_capacity"] {
                assert_eq!(
                    exchange(&mut socket, json!({"id":"bad","type":kind})).await,
                    json!({"id":"bad","error":"invalid_request"})
                );
            }
            #[cfg(feature = "capture")]
            if !revoke {
                selected_capture_settings_reach_the_host_command(&mut socket, &mut receiver).await;
            }
            let mut capture_request = json!({"id":"selection","type":"prepare_capture",
                "publicationId":Uuid::new_v4(),"roomId":"room","codecMode":"unknown","encodingExecution":"auto",
                "target":{"kind":"display","sourceId":"1","title":"Display"},
                "settings":{"width":1280,"height":720,"fps":24,"bitrate":2500000,"degradationPreference":"balanced"}});
            assert_eq!(exchange(&mut socket, capture_request.clone()).await,
                json!({"id":"selection","error":"capture_codec_unsupported"}));
            capture_request["codecMode"] = Value::Null;
            assert_eq!(exchange(&mut socket, capture_request.clone()).await,
                json!({"id":"selection","error":"invalid_request"}));
            capture_request.as_object_mut().unwrap().remove("codecMode");
            assert_eq!(exchange(&mut socket, capture_request).await,
                json!({"id":"selection","error":"invalid_request"}));
            assert!(receiver.try_recv().is_err());
            assert_eq!(
                exchange(&mut socket, hello).await,
                json!({"id":"hello","error":"already_initialized"})
            );
            if voice_shortcuts::AVAILABLE {
                let enable = json!({
                    "id":"voice","type":"voice_shortcuts","enabled":true,"microphone":null,"listening":null,
                    "roomId":"extra"
                });
                let result = json!({"id":"voice","result":{"microphone":"unbound","listening":"unbound"}});
                assert_eq!(exchange(&mut socket, enable.clone()).await, result);

                let mut other_request = request.clone();
                let other_origin = if revoke { &other_site } else { &site };
                let expected_endpoint = if revoke { other_endpoint } else { endpoint };
                let expected_instance = if revoke { other_instance } else { instance };
                other_request.headers_mut().insert("Origin", other_origin.parse().unwrap());
                let (mut other, _) = connect_async(other_request).await.unwrap();
                assert_eq!(
                    exchange(&mut other, json!({
                        "id":"hello","type":"hello","channelId":key.1,
                        "userId":key.2,"credential":"owned","name":"Other tab"
                    })).await,
                    json!({"id":"hello","result":{"sessionId":expected_endpoint,"diagnosticInstance":expected_instance}})
                );
                let initial: Value = serde_json::from_str(other.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
                assert_eq!(initial, json!({"type":"native_preparation","attempts":[]}));
                let mut disable = enable.clone();
                disable["enabled"] = json!(false);
                assert_eq!(exchange(&mut other, disable).await, result);
                assert_eq!(
                    exchange(&mut other, enable).await,
                    json!({"id":"voice","error":"voice_shortcuts_in_use"})
                );
                other.close(None).await.unwrap();
            }
            // A previously approved control remains valid while its Native Host
            // loses admission. Identity reads do not reuse the readiness gate.
            ready.send_replace(None);
            let unready = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
            assert_eq!(serde_json::from_str::<Value>(unready.to_text().unwrap()).unwrap(),
                json!({"type":"native_endpoint","sessionId":null}));
            socket.send(WsMessage::Text(json!({"id":"microphones","type":"microphones"}).to_string().into())).await.unwrap();
            timeout(IO_TIMEOUT, mic_reads.recv()).await.unwrap().unwrap();
            if !revoke {
                socket.send(WsMessage::Text(json!({"id":"old-targets","type":"targets"}).to_string().into())).await.unwrap();
                timeout(IO_TIMEOUT, target_reads.recv()).await.unwrap().unwrap();
                socket.send(WsMessage::Text(json!({"id":"refresh-targets","type":"targets"}).to_string().into())).await.unwrap();
                let cancelled = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                assert_eq!(serde_json::from_str::<Value>(cancelled.to_text().unwrap()).unwrap(),
                    json!({"id":"old-targets","error":"request_cancelled"}));
                for endpoint in [Some(Uuid::new_v4()), None] {
                    socket
                        .send(WsMessage::Text(
                            json!({"id":"endpoint","type":"local_endpoint"})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                    let HostCommand::LocalEndpoint(result) = timeout(IO_TIMEOUT, receiver.recv())
                        .await.unwrap().unwrap() else { panic!("local endpoint read expected") };
                    result.send(endpoint).unwrap();
                    let reply = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                    assert_eq!(
                        serde_json::from_str::<Value>(reply.to_text().unwrap()).unwrap(),
                        json!({"id":"endpoint","result":{"sessionId":endpoint}})
                    );
                    assert!(ready.borrow().is_none());
                }
                for request in [
                    json!({"id":"lost","type":"relay_capacity","action":"read"}),
                    json!({"id":"lost","type":"connection_metrics","roomId":"room"}),
                ] {
                    let lost_reply = async { drop(timeout(IO_TIMEOUT, receiver.recv()).await.unwrap().unwrap()) };
                    let (reply, ()) = tokio::join!(exchange(&mut socket, request), lost_reply);
                    assert_eq!(reply, json!({"id":"lost","error":"hosting_unavailable"}));
                }
                assert!(target_reads.try_recv().is_err());
                assert!(mic_reads.try_recv().is_err());
                let room = json!({"id":"test-room","name":"Test room","icon":"couch","access":"public","hidden":false,
                    "futureSetting":true});
                socket.send(WsMessage::Text(json!({
                    "id":"open","type":"open","room":room
                }).to_string().into())).await.unwrap();
                let HostCommand::Open(opening) = timeout(IO_TIMEOUT, receiver.recv())
                    .await.unwrap().unwrap() else { panic!("room opening expected") };
                let policy = opening.room.into_policy(opening.creator_id).unwrap();
                assert_eq!(policy.creator_id, key.2);
                let mut archive = json!({"kind":"room","version":piik_core::backup::RoomMetadata::VERSION,
                    "domainId":key.1,"policy":policy,"retainedFiles":[]});
                use piik_core::backup::Metadata;
                serde_json::from_value::<Metadata>(archive.clone()).unwrap();
                archive["policy"]["futureSetting"] = json!(true);
                assert!(serde_json::from_value::<Metadata>(archive).is_err());
                socket.send(WsMessage::Text(json!({
                    "id":"second-open","type":"open","room":room
                }).to_string().into())).await.unwrap();
                let second = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                assert_eq!(serde_json::from_str::<Value>(second.to_text().unwrap()).unwrap(),
                    json!({"id":"second-open","error":"request_pending"}));
                assert!(receiver.try_recv().is_err());
                release_microphones.add_permits(1);
                let microphones = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                assert_eq!(serde_json::from_str::<Value>(microphones.to_text().unwrap()).unwrap(),
                    json!({"id":"microphones","result":[{"id":"mic","label":"Fixture microphone"}]}));
                assert!(opening.result.send(Err(session::OpenRoomError::RejectedSettings("invalid_room_password"))).is_ok());
                let opened = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                assert_eq!(serde_json::from_str::<Value>(opened.to_text().unwrap()).unwrap(),
                    json!({"id":"open","result":{"type":"settings_rejected","reason":"invalid_room_password"}}));
                socket.send(WsMessage::Text(json!({
                    "id":"open-success","type":"open","room":room
                }).to_string().into())).await.unwrap();
                let HostCommand::Open(opening) = timeout(IO_TIMEOUT, receiver.recv())
                    .await.unwrap().unwrap() else { panic!("room opening expected") };
                let policy = opening.room.into_policy(opening.creator_id).unwrap();
                let summary = piik_core::host::RoomSummary::from_policy(&policy);
                let expected = json!({"id":"open-success","result":{"type":"opened","room":summary}});
                assert!(opening.result.send(Ok(summary)).is_ok());
                let opened = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                assert_eq!(serde_json::from_str::<Value>(opened.to_text().unwrap()).unwrap(), expected);
                release_targets.add_permits(1);
                let refreshed = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                assert_eq!(serde_json::from_str::<Value>(refreshed.to_text().unwrap()).unwrap(),
                    json!({"id":"refresh-targets","result":empty_capture_catalog()}));
                socket.send(WsMessage::Text(json!({"id":"new-targets","type":"targets"}).to_string().into())).await.unwrap();
                timeout(IO_TIMEOUT, target_reads.recv()).await.unwrap().unwrap();
                release_targets.add_permits(1);
                let refreshed = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                assert_eq!(serde_json::from_str::<Value>(refreshed.to_text().unwrap()).unwrap(),
                    json!({"id":"new-targets","result":empty_capture_catalog()}));
                let resumed = Uuid::new_v4();
                ready.send_replace(Some(Ok(resumed)));
                let readmitted = timeout(IO_TIMEOUT, socket.next()).await.unwrap().unwrap().unwrap();
                assert_eq!(serde_json::from_str::<Value>(readmitted.to_text().unwrap()).unwrap(),
                    json!({"type":"native_endpoint","sessionId":resumed}));
            }
            socket
                .send(WsMessage::Text(
                    json!({"id":"pending-endpoint","type":"local_endpoint"})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            let pending = timeout(IO_TIMEOUT, receiver.recv()).await;
            if revoke {
                permission.revoked.send_replace(true);
                let closed = timeout(IO_TIMEOUT, socket.next()).await.unwrap();
                assert!(match closed {
                    None | Some(Err(_)) | Some(Ok(WsMessage::Close(_))) => true,
                    _ => false,
                });
                release_microphones.add_permits(1);
            } else {
                socket.close(None).await.unwrap();
            }
            let HostCommand::LocalEndpoint(mut result) = pending
                .expect("mic enumeration blocked the authorized control socket")
                .unwrap() else { panic!("pending local endpoint read expected") };
            timeout(IO_TIMEOUT, result.closed()).await.unwrap();
            assert!(!*stop.borrow(), "control retirement stopped its independent Host");
            if voice_shortcuts::AVAILABLE {
                let settings = serde_json::from_value(json!({
                    "enabled":true,"microphone":null,"listening":null
                })).unwrap();
                assert!(app.voice_shortcuts.connect().configure(settings).is_ok());
            }
        }
        request.headers_mut().insert("Origin", other_site.parse().unwrap());
        let (mut idle, _) = connect_async(request).await.unwrap();
        timeout(IO_TIMEOUT, app.shutdown()).await.unwrap();
        assert!(matches!(timeout(IO_TIMEOUT, idle.next()).await.unwrap(),
            None | Some(Err(_)) | Some(Ok(WsMessage::Close(_)))));
        assert!(*stop.borrow());
        let _ = stop_server.send(());
        timeout(IO_TIMEOUT, server).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn active_resource_websocket_reads_and_cancels_without_blocking_control() {
        use tokio_tungstenite::{
            connect_async,
            tungstenite::{client::IntoClientRequest, Message as WsMessage},
        };
        let _ = rustls::crypto::ring::default_provider().install_default();
        let dir = tempfile::tempdir().unwrap();
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let media_url = format!("http://{}/file", origin.local_addr().unwrap());
        let (entered, mut slow) = mpsc::unbounded_channel();
        let (released, mut released_reads) = mpsc::unbounded_channel();
        struct PendingHttp(mpsc::UnboundedSender<()>);
        impl Drop for PendingHttp {
            fn drop(&mut self) { let _ = self.0.send(()); }
        }
        let sibling_release = Arc::new(tokio::sync::Notify::new());
        let release_sibling = sibling_release.clone();
        let http = tokio::spawn(async move {
            axum::serve(
                origin,
                Router::new().route(
                    "/file",
                    get(move |headers: HeaderMap| {
                        let entered = entered.clone();
                        let released = released.clone();
                        let release_sibling = release_sibling.clone();
                        async move {
                            let value = headers
                                .get("range")
                                .unwrap()
                                .to_str()
                                .unwrap()
                                .strip_prefix("bytes=")
                                .unwrap();
                            let (start, end) = value.split_once('-').unwrap();
                            let start = start.parse::<u64>().unwrap();
                            let end = end.parse::<u64>().unwrap().min(131071);
                            if start >= 131072 {
                                return Response::builder()
                                    .status(416)
                                    .header("Content-Range", "bytes */131072")
                                    .body(axum::body::Body::empty())
                                    .unwrap();
                            }
                            if start == 32768 {
                                entered.send(()).unwrap();
                                release_sibling.notified().await;
                            }
                            if start == 65536 {
                                let _pending = PendingHttp(released);
                                entered.send(()).unwrap();
                                std::future::pending::<()>().await;
                            }
                            Response::builder()
                                .status(206)
                                .header("Content-Type", "video/mp4")
                                .header("Content-Range", format!("bytes {start}-{end}/131072"))
                                .body(axum::body::Body::from(
                                    (start..=end).map(|offset| (offset % 251) as u8).collect::<Vec<_>>(),
                                ))
                                .unwrap()
                        }
                    }),
                ),
            )
            .await
            .unwrap();
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let site = "https://owned.test".to_string();
        let channel = Uuid::new_v4();
        let user = Uuid::new_v4();
        let session = Uuid::new_v4();
        let mut sites = sites::Sites::open(dir.path()).unwrap();
        let permission = Arc::new(Permission::new(sites.approve(&site, true, false).unwrap()));
        let (commands, mut inputs) = mpsc::channel(8);
        let (stop, mut stopped) = watch::channel(false);
        let (registered, mut registrations) = mpsc::unbounded_channel();
        let (revoked, mut revocations) = mpsc::unbounded_channel();
        let (metrics, mut measurements) = mpsc::unbounded_channel();
        let task = tokio::spawn(async move {
            let (_provider_alive, provider_retired) = watch::channel(false);
            loop {
                tokio::select! {
                    _=stopped.changed()=>break,
                    command=inputs.recv()=>match command {
                        Some(HostCommand::RegisterWatchReader { resource_id,reader,result })=>{registered.send((resource_id,reader)).unwrap();let _=result.send(Ok(piik_native::session::WatchReaderRegistration { session_id: session, retired: provider_retired.clone() }));},
                        Some(HostCommand::RevokeWatchReader { resource_id })=>{let _=revoked.send(resource_id);},
                        Some(HostCommand::ConnectionMetrics { result, .. })=>{metrics.send(result).unwrap();},
                        Some(_)=>panic!("unexpected host command"),None=>break,
                    }
                }
            }
            Ok(())
        });
        let (updates, preparation) = watch::channel(vec![piik_native::peer::PreparationAttempt {
            flow_id: Uuid::new_v4(),
            room_id: "room".into(), binding_id: Uuid::new_v4(), publication_id: Uuid::new_v4(),
            pair_id: Uuid::new_v4(), connection_id: Uuid::new_v4(), peer_id: Uuid::new_v4(),
            direction: "receive", state: piik_native::peer::PreparationState::Prepared,
        }]);
        let host = Host {
            preparation,
            relay_capacity: watch::channel(None).1,
            credential: "owned".into(),
            commands,
            ready: watch::channel(Some(Ok(Uuid::new_v4()))).1,
            stop,
            task: host_task(task),
        };
        let (_retire, retired) = watch::channel(false);
        let (page_calls, mut held_pages) = mpsc::unbounded_channel();
        let dispatch: page::Dispatcher = Arc::new(move |command| {
            if let page::Command::Request { operation: page::Operation::PageRead { .. }, reply, events, .. } = command {
                page_calls.send((reply, events)).unwrap();
            } else if let page::Command::Request { operation: page::Operation::PageClose { .. }, reply, .. } = command {
                let _ = reply.send(Ok(Value::Null));
            } else if let page::Command::Request { operation: page::Operation::PageMediaStop { candidate_id: Some(_), .. }, reply, .. } = command {
                let _ = reply.send(Err("page_player_closed".into()));
            } else if let page::Command::Request { operation: page::Operation::PageMediaSources { .. }, reply, .. } = command {
                let _ = reply.send(Ok(json!({"sources":[]})));
            } else if let page::Command::Media { reply, .. } = command {
                let _ = reply.send(Ok((page::MediaContext {
                    url: media_url.clone(),
                    request: None,
                    format: page::Format::File,
                    size: Some(131072),
                    retired: retired.clone(),
                    cookies: Arc::new(|_| Box::pin(async { Ok(None) })),
                }, Default::default())));
            }
            true
        });
        let mut app = fixture_app(dir.path(), address.port(), sites);
        app.config.page_player = Some(dispatch);
        let instance = permission.diagnostic_instance;
        app.registry.get_mut().approvals = BTreeMap::from([(site.clone(), permission)]);
        app.registry.get_mut().hosts = BTreeMap::from([((site.clone(), channel, user), host)]);
        let app = Arc::new(app);
        let server_app = app.clone();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new()
                    .route("/rooms", get(upgrade))
                    .with_state(server_app),
            )
            .await
            .unwrap();
        });
        let mut request = format!("ws://{address}/rooms")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("Origin", site.parse().unwrap());
        request.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            format!("piik-channel-rooms.{}", app.token).parse().unwrap(),
        );
        let (mut socket, _) = connect_async(request.clone()).await.unwrap();
        macro_rules! send {
            ($v:expr) => {
                socket
                    .send(WsMessage::Text($v.to_string().into()))
                    .await
                    .unwrap()
            };
        }
        macro_rules! receive {
            () => {
                serde_json::from_str::<Value>(
                    &timeout(Duration::from_secs(3), socket.next())
                        .await
                        .unwrap()
                        .unwrap()
                        .unwrap()
                        .into_text()
                        .unwrap(),
                )
                .unwrap()
            };
        }
        send!(
            json!({"id":"hello","type":"hello","channelId":channel,"userId":user,"credential":"owned","name":"Owned"})
        );
        let admitted = receive!();
        assert_eq!(admitted["id"], "hello");
        assert_eq!(admitted["result"]["diagnosticInstance"], json!(instance));
        let endpoint = admitted["result"]["sessionId"].as_str().and_then(|id| Uuid::parse_str(id).ok()).unwrap();
        assert_eq!(receive!(), json!({"type":"native_preparation","attempts": &*updates.borrow()}));
        socket.close(None).await.unwrap();
        (socket, _) = connect_async(request.clone()).await.unwrap();
        send!(json!({"id":"resume","type":"hello","channelId":channel,"userId":user,"credential":"owned","name":"Owned"}));
        assert_eq!(receive!(), json!({"id":"resume","result":{"sessionId":endpoint,"diagnosticInstance":instance}}));
        assert_eq!(receive!(), json!({"type":"native_preparation","attempts": &*updates.borrow()}));
        updates.send_replace(vec![]);
        assert_eq!(receive!(), json!({"type":"native_preparation","attempts":[]}));
        let page = Uuid::new_v4();
        let metadata = |id: Uuid, offset: u64| json!({"id":id,"type":"page_media_resource","action":"read_metadata","pageId":page,"choiceId":Uuid::new_v4(),"readId":id,"offset":offset,"length":16});
        let pending_metadata = Uuid::new_v4();
        send!(metadata(pending_metadata, 65536));
        timeout(Duration::from_secs(3), slow.recv()).await.unwrap().unwrap();
        let metrics = |id: &str| json!({"id":id,"type":"connection_metrics","roomId":"room"});
        send!(metrics("metrics"));
        send!(metrics("duplicate"));
        assert_eq!(receive!(), json!({"id":"duplicate","error":"request_pending"}));
        let measure = || piik_native::peer::NativeConnectionMetrics {
            session_id: session, binding_id: channel, connections: vec![],
        };
        measurements.recv().await.unwrap().send(Err("room_unavailable".into())).unwrap();
        assert_eq!(receive!(), json!({"id":"metrics","error":"room_unavailable"}));
        send!(metrics("retry"));
        measurements.recv().await.unwrap().send(Ok(measure())).unwrap();
        assert_eq!(receive!(), json!({"id":"retry","result":measure()}));
        send!(json!({"id":"cancel-metadata","type":"page_media_resource","action":"cancel","pageId":page,"readId":pending_metadata}));
        let replies = [receive!(), receive!()];
        assert!(replies.iter().any(|reply| reply["id"] == "cancel-metadata" && reply["error"].is_null()));
        assert!(replies.iter().any(|reply| reply["id"] == pending_metadata.to_string() && reply["error"] == "watch_read_cancelled"));
        timeout(Duration::from_secs(3), released_reads.recv()).await.unwrap().unwrap();
        send!(metadata(Uuid::new_v4(), 0));
        let next_metadata = receive!();
        assert!(next_metadata["error"].is_null(), "{next_metadata}");
        assert_eq!(next_metadata["result"]["bytesBase64"].as_str().unwrap().len(), 24);
        send!(
            json!({"id":"prepare","type":"page_media_prepare","pageId":page,"choiceId":Uuid::new_v4()})
        );
        let prepared = receive!();
        assert!(prepared["error"].is_null(), "{prepared}");
        let root = prepared["result"]["resourceId"]
            .as_str()
            .unwrap()
            .to_string();
        let (registered_root, reader) = registrations.recv().await.unwrap();
        assert_eq!(registered_root.to_string(), root);
        let sources = json!({"id":"sources","type":"page_media_sources","pageId":page});
        send!(sources);
        assert_eq!(receive!(), json!({"id":"sources","result":{
            "sources":[], "reader":{"resourceId":root,"format":"file"}, "byteSource":prepared["result"]
        }}));
        assert_eq!(
            reader.read(registered_root, 0, Some(1)).await.unwrap().bytes,
            vec![0]
        );
        let read = |id: Uuid, offset: u64, length: usize| json!({"id":id,"type":"page_media_resource","action":"read","pageId":page,"sourceId":root,"resourceId":root,"readId":id,"offset":offset,"length":length});
        let check = |reply: Value, offset: u64, length: usize, eof: bool| {
            use base64ct::{Base64, Encoding};
            assert!(reply["error"].is_null(), "{reply}");
            let result = &reply["result"];
            let actual = Base64::decode_vec(result["bytesBase64"].as_str().unwrap()).unwrap();
            let expected: Vec<_> = (offset..offset + length as u64).map(|offset| (offset % 251) as u8).collect();
            assert_eq!(actual, expected);
            assert_eq!(result["totalSize"], 131072);
            assert_eq!(result["eof"], eof);
            println!("App WebSocket/HTTP read at {offset}: {} source bytes, eof={eof}", actual.len());
        };
        send!(read(Uuid::new_v4(), 37, 65537));
        let full = receive!();
        assert!(full.to_string().len() < MAX_REQUEST_BYTES);
        check(full, 37, 65537, false);
        send!(read(Uuid::new_v4(), 65535, 65539));
        check(receive!(), 65535, 65537, true);
        send!(read(Uuid::new_v4(), 131072, 65537));
        check(receive!(), 131072, 0, true);
        let pending = Uuid::new_v4();
        send!(read(pending, 65536, 65537));
        timeout(Duration::from_secs(3), slow.recv())
            .await
            .unwrap()
            .unwrap();
        let sibling = Uuid::new_v4();
        send!(read(sibling, 32768, 65537));
        timeout(Duration::from_secs(3), slow.recv()).await.unwrap().unwrap();
        send!(
            json!({"id":"cancel","type":"page_media_resource","action":"cancel","pageId":page,"readId":pending})
        );
        let first = receive!();
        let second = receive!();
        assert!([&first, &second]
            .iter()
            .any(|v| v["id"] == "cancel" && v["error"].is_null()));
        assert!([&first, &second]
            .iter()
            .any(|v| v["id"] == pending.to_string() && v["error"] == "watch_read_cancelled"));
        timeout(Duration::from_secs(3), released_reads.recv()).await.unwrap().unwrap();
        sibling_release.notify_one();
        let surviving = receive!();
        assert_eq!(surviving["id"], sibling.to_string());
        check(surviving, 32768, 65537, false);
        println!("App cancellation dropped its HTTP request while an in-flight sibling completed");
        send!(json!({"id":"stop-closed","type":"page_media_stop","pageId":Uuid::new_v4(),"candidateId":Uuid::new_v4()}));
        assert_eq!(receive!(), json!({"id":"stop-closed","error":"page_player_closed"}));
        send!(read(Uuid::new_v4(), 0, 1));
        assert!(receive!()["error"].is_null());
        send!(json!({"id":"stop","type":"page_media_stop","pageId":page}));
        assert!(receive!()["error"].is_null());
        send!(sources);
        assert_eq!(receive!(), json!({"id":"sources","result":{"sources":[],"reader":null,"byteSource":null}}));
        send!(read(Uuid::new_v4(), 0, 1));
        assert_eq!(receive!()["error"], "watch_source_retired");
        assert_eq!(
            timeout(Duration::from_secs(3), revocations.recv())
                .await
                .unwrap()
                .unwrap(),
            registered_root
        );
        send!(json!({"id":"prepare-again","type":"page_media_prepare","pageId":page,"choiceId":Uuid::new_v4()}));
        let prepared = receive!(); assert!(prepared["error"].is_null());
        let (new_root, retained) = registrations.recv().await.unwrap();
        assert_ne!(new_root, registered_root);
        send!(read(Uuid::new_v4(),0,1));assert_eq!(receive!()["error"],"watch_source_retired");
        send!(json!({"id":"closing-read","type":"page_media_resource","action":"read","pageId":page,"sourceId":new_root,"resourceId":new_root,"readId":Uuid::new_v4(),"offset":65536,"length":1}));
        timeout(Duration::from_secs(3),slow.recv()).await.unwrap().unwrap();
        send!(metadata(Uuid::new_v4(), 65536));
        timeout(Duration::from_secs(3), slow.recv()).await.unwrap().unwrap();
        send!(metrics("closing"));
        let mut closing_metrics = timeout(Duration::from_secs(3), measurements.recv()).await.unwrap().unwrap();
        socket.close(None).await.unwrap();
        timeout(Duration::from_secs(3), closing_metrics.closed()).await.unwrap();
        for _ in 0..2 {
            timeout(Duration::from_secs(3), released_reads.recv()).await.unwrap().unwrap();
        }
        assert_eq!(timeout(Duration::from_secs(3),revocations.recv()).await.unwrap().unwrap(),new_root);
        assert_eq!(retained.read(new_root,0,Some(1)).await.unwrap_err().to_string(),"watch_source_retired");
        {
            let registry = app.registry.lock().await;
            assert_eq!(registry.hosts.len(), 1);
            assert!(!registry.hosts.values().next().unwrap().finished());
        }
        for shutdown in [false, true] {
            (socket, _) = connect_async(request.clone()).await.unwrap();
            send!(json!({"id":"hello","type":"hello","channelId":channel,"userId":user,"credential":"owned","name":"Owned"}));
            let admitted = receive!();
            assert_eq!(admitted["id"], "hello");
            assert_eq!(admitted["result"]["diagnosticInstance"], json!(instance));
            assert!(admitted["result"]["sessionId"].as_str().and_then(|id| Uuid::parse_str(id).ok()).is_some());
            assert_eq!(receive!()["type"], "native_preparation");
            send!(json!({"id":"held","type":"page_read","pageId":page}));
            let (mut held, events) = timeout(IO_TIMEOUT, held_pages.recv()).await.unwrap().unwrap();
            // Hold a website reply while independent control traffic crosses the same socket.
            for id in 0..96 {
                let request = json!({"id":id.to_string(),"type":"cancel_preview","requestId":"idle"});
                socket.feed(WsMessage::Text(request.to_string().into())).await.unwrap();
            }
            socket.flush().await.unwrap();
            for id in 0..96 {
                assert_eq!(receive!(), json!({"id":id.to_string(),"result":null}));
            }
            assert!(!held.is_closed());
            if shutdown {
                app.closing.send_replace(true);
                timeout(IO_TIMEOUT, held.closed()).await.unwrap();
            } else {
                events.send(ControlEvent::PageShareRequested { page_id: page });
                events.send(ControlEvent::PageMediaChanged { page_id: page });
                held.send(Ok(Value::Null)).unwrap();
                let mut kinds = [receive!()["type"].as_str().unwrap().to_owned(), receive!()["type"].as_str().unwrap().to_owned()];
                kinds.sort();
                assert_eq!(kinds, ["page_media_changed", "page_share_requested"]);
                assert_eq!(receive!(), json!({"id":"held","result":null}));

                // Fill the window reply budget. The next slow command must not
                // reach the window, and cancellation and close must still run.
                let mut stalled = Vec::new();
                for id in 0..64 {
                    send!(json!({"id":format!("read-{id}"),"type":"page_read","pageId":page}));
                }
                for _ in 0..64 {
                    stalled.push(timeout(IO_TIMEOUT, held_pages.recv()).await.unwrap().unwrap().0);
                }
                send!(json!({"id":"busy","type":"page_read","pageId":page}));
                assert_eq!(receive!(), json!({"id":"busy","error":"request_pending"}));
                send!(json!({"id":"cancel","type":"cancel_preview","requestId":"idle"}));
                assert_eq!(receive!(), json!({"id":"cancel","result":null}));
                send!(json!({"id":"close","type":"page_close","pageId":page}));
                assert_eq!(receive!(), json!({"id":"close","result":null}));
                assert!(held_pages.try_recv().is_err());
                socket.close(None).await.unwrap();
                timeout(Duration::from_secs(3), async {
                    for mut reply in stalled { reply.closed().await; }
                }).await.unwrap();
            }
        }
        app.registry.lock().await.hosts.values().for_each(|h| {
            h.stop.send_replace(true);
        });
        server.abort();
        http.abort();
        let _ = server.await;
        let _ = http.await;
    }


    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
    };

    #[tokio::test]
    async fn website_permission_reset_waits_for_window_completion() {
        let directory = tempfile::tempdir().unwrap();
        let (requests, mut pending) = tokio::sync::mpsc::unbounded_channel();
        let config = Config {
            data_root: directory.path().into(), assets: directory.path().into(),
            open_browser: false, terminal_notice: None, page_player: None,
            website_permission_reset: Some(Arc::new(move |_, reply| requests.send(reply).is_ok())),
            window_navigation: None, cloudflared: PathBuf::new(), ice_servers: vec![],
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (ready, entry) = oneshot::channel();
        let (stop, stopped) = oneshot::channel();
        let service = tokio::spawn(serve(listener, config, async { let _ = stopped.await; }, Some(ready)));
        timeout(IO_TIMEOUT, entry).await.unwrap().unwrap();
        let request = || tokio::spawn(reqwest::Client::new()
            .post(format!("{origin}/api/app-launcher/website-permissions"))
            .header("Origin", &origin).header("Content-Type", "application/json")
            .body(json!({"site":origin}).to_string()).send());
        let first = request();
        let reply = timeout(IO_TIMEOUT, pending.recv()).await.unwrap().unwrap();
        tokio::time::sleep(IO_TIMEOUT + Duration::from_millis(100)).await;
        reply.send(Ok(())).unwrap();
        assert_eq!(first.await.unwrap().unwrap().status(), StatusCode::OK);
        let second = request();
        drop(timeout(IO_TIMEOUT, pending.recv()).await.unwrap().unwrap());
        let response = second.await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
        assert_eq!(body["detail"], "Window unavailable");
        stop.send(()).unwrap();
        service.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn app_static_ranges_preserve_control_and_launcher_routes() {
        let directory = tempfile::tempdir().unwrap();
        let assets = directory.path().join("web");
        std::fs::create_dir_all(assets.join("assets")).unwrap();
        std::fs::write(assets.join("index.html"), "launcher document").unwrap();
        std::fs::write(assets.join("index.external.html"), "__PIIK_IMPORTMAP_JSON__").unwrap();
        std::fs::write(assets.join("assets/view.js"), "0123456789").unwrap();
        let config = Config {
            data_root: directory.path().into(),
            assets,
            open_browser: false,
            terminal_notice: None,
            page_player: None,
            website_permission_reset: None,
            window_navigation: None,
            cloudflared: PathBuf::new(),
            ice_servers: vec![],
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (ready, entry) = oneshot::channel();
        let (stop, stopped) = oneshot::channel();
        let service = tokio::spawn(serve(
            listener,
            config,
            async {
                let _ = stopped.await;
            },
            Some(ready),
        ));
        let deadline = Duration::from_secs(5);
        timeout(deadline, entry).await.unwrap().unwrap();

        let client = reqwest::Client::builder().timeout(deadline).build().unwrap();
        let range = |path: &str| {
            client
                .get(format!("{origin}{path}"))
                .header(header::RANGE, "bytes=2-4")
        };
        let stale = |path: &str| range(path).header(header::IF_RANGE, "\"old\"");

        let asset = "/assets/view.js";
        let full = stale(asset).send().await.unwrap();
        assert_eq!(full.status(), StatusCode::OK);
        assert!(!full.headers().contains_key(header::CONTENT_RANGE));
        assert_eq!(full.bytes().await.unwrap().as_ref(), b"0123456789");
        let partial = range(asset).send().await.unwrap();
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.headers()[header::CONTENT_RANGE], "bytes 2-4/10");
        assert_eq!(partial.bytes().await.unwrap().as_ref(), b"234");

        let discovery = stale("/connect-discovery").send().await.unwrap();
        assert_eq!(discovery.status(), StatusCode::OK);
        let discovery: Value = serde_json::from_slice(&discovery.bytes().await.unwrap()).unwrap();
        assert_eq!(discovery["connectURL"], format!("{origin}/app"));
        assert_eq!(discovery["major"], PRODUCT_VERSION.major);
        assert_eq!(discovery["minor"], PRODUCT_VERSION.minor);
        assert!(discovery.get("protocol").is_none());
        assert!(discovery.get("domainProtocol").is_none());

        let bookmarks = "/api/app-launcher/bookmarks";
        let allowed = stale(bookmarks)
            .header(header::ORIGIN, &origin)
            .header("Sec-Fetch-Site", "same-origin")
            .send()
            .await
            .unwrap();
        assert_eq!(allowed.status(), StatusCode::OK);
        let allowed: Value = serde_json::from_slice(&allowed.bytes().await.unwrap()).unwrap();
        let seeded = allowed["bookmarks"].as_array().unwrap();
        assert_eq!(seeded.len(), 1);
        assert_eq!(seeded[0]["origin"], "https://demo.piik.tv");
        let forbidden = stale(bookmarks)
            .header(header::ORIGIN, "https://other.example")
            .header("Sec-Fetch-Site", "same-origin")
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        assert_eq!(stale(bookmarks).send().await.unwrap().status(), StatusCode::FORBIDDEN);

        for hidden in ["/index.external.html", "/INDEX.EXTERNAL.HTML", "/%69ndex.external.html"] {
            let blocked = client.get(format!("{origin}{hidden}")).send().await.unwrap();
            assert_eq!(blocked.status(), StatusCode::NOT_FOUND, "{hidden}");
            assert!(blocked.bytes().await.unwrap().is_empty(), "{hidden}");
        }

        stop.send(()).unwrap();
        timeout(deadline, service).await.unwrap().unwrap().unwrap();
    }

    #[tokio::test]
    async fn launcher_distinguishes_plain_reply_on_https_from_a_closed_connection() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let directory = tempfile::tempdir().unwrap();
        let app = fixture_app(directory.path(), 39799, sites::Sites::open(directory.path()).unwrap());
        for plain in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("https://{}", listener.local_addr().unwrap());
            let reply = async {
                let (mut socket, _) = listener.accept().await.unwrap();
                assert_eq!(socket.read_u8().await.unwrap(), 0x16);
                if plain {
                    socket.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n").await.unwrap();
                }
                socket.shutdown().await.unwrap();
                let _ = tokio::io::copy(&mut socket, &mut tokio::io::sink()).await;
            };
            let observation = LauncherOpenObservation::new();
            let probe = verify_launcher_site(&app, &origin, SiteCheck::Open(&observation), None);
            let (result, ()) = timeout(IO_TIMEOUT, async { tokio::join!(probe, reply) }).await.unwrap();
            let (status, Json(body)) = result.unwrap_err();
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            let mut expected = json!({"detail":"site_unavailable"});
            if plain { expected["reason"] = json!("https_response"); }
            assert_eq!(body, expected);
            assert!(app.registry.lock().await.permission(&origin).is_none());
        }
    }

    #[tokio::test]
    async fn launcher_open_probe_distinguishes_headers_from_a_completed_marker() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let site = tokio::spawn(async move {
            let router = Router::new()
                .route("/complete", get(|| async { crate::domain::HEALTH_MARKER }))
                .route("/partial", get(|| async {
                    let marker = crate::domain::HEALTH_MARKER.as_bytes();
                    let partial = futures_util::stream::iter([Ok::<_, std::convert::Infallible>(
                        axum::body::Bytes::from_static(&marker[..1]),
                    )]).chain(futures_util::stream::pending());
                    axum::body::Body::from_stream(partial)
                }));
            axum::serve(listener, router).await.unwrap();
        });
        for (path, expected_status) in [("complete", StatusCode::OK), ("partial", StatusCode::SERVICE_UNAVAILABLE)] {
            let observation = LauncherOpenObservation::new();
            let url = url::Url::parse(&format!("{origin}/{path}")).unwrap();
            let client = plain_probe_client(&url).await.unwrap();
            let response = send_probe(client.get(url), Some(&observation), false).await.unwrap();
            let result = verify_marker(response).await;
            let status = result.as_ref().map_or_else(|error| error.0, |_| StatusCode::OK);
            let milestones = observation.milestones.lock().unwrap();
            let headers_ms = milestones.probe_headers_ms.unwrap();
            assert!(milestones.probe_send_ms.unwrap() <= headers_ms);
            assert_eq!(status, expected_status);
            if path == "partial" {
                assert_eq!(result.unwrap_err().1.0["reason"], "timeout");
                assert!(observation.started.elapsed().as_millis() > headers_ms,
                    "the body wait occurs after receipt of the headers");
            }
        }
        site.abort();
        let _ = site.await;
    }

    #[tokio::test]
    async fn external_startup_checks_the_site_before_opening_it() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let directory = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let site = format!("http://{}", listener.local_addr().unwrap());
        let mut sites = sites::Sites::open(directory.path()).unwrap();
        let bookmark = sites::Bookmark { id: Uuid::new_v4(), origin: site.clone(), name: "Old".into() };
        sites.save_bookmark(&bookmark).unwrap();
        sites.approve(&site, true, false).unwrap();
        sites.set_startup(&sites::StartupIntent::External(site.clone())).unwrap();
        drop(sites);
        let release = Arc::new(tokio::sync::Notify::new());
        let waiting = Arc::new(tokio::sync::Notify::new());
        let gate = release.clone();
        let requested = waiting.clone();
        let fixture = tokio::spawn(async move {
            let routes = Router::new().route("/healthz", get(move || async move {
                requested.notify_one();
                gate.notified().await;
                "ordinary page"
            }));
            axum::serve(listener, routes).await.unwrap();
        });
        let config = Config {
            data_root: directory.path().into(), assets: directory.path().into(),
            open_browser: false, terminal_notice: None, page_player: None,
            website_permission_reset: None, window_navigation: None,
            cloudflared: PathBuf::new(), ice_servers: vec![],
        };
        let (ready, entry) = oneshot::channel();
        let (stop, stopped) = oneshot::channel();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let service = tokio::spawn(serve(listener, config, async { let _ = stopped.await; }, Some(ready)));
        let client = reqwest::Client::builder().timeout(Duration::from_secs(2)).build().unwrap();
        let health = || client.get(format!("{origin}/health")).header("Origin", &site).send();
        assert_eq!(health().await.expect("local health independent of startup site").status(), StatusCode::OK);
        assert_eq!(entry.await.unwrap(), format!("{origin}/app?start=1"));
        let state = client
            .get(format!("{origin}/api/app-launcher"))
            .header("Sec-Fetch-Site", "same-origin")
            .send()
            .await
            .unwrap();
        let state: Value = serde_json::from_slice(&state.bytes().await.unwrap()).unwrap();
        assert_eq!(state["startupSite"], site);
        let navigation = tokio::spawn(reqwest::Client::new().post(format!("{origin}/api/app-launcher/open"))
            .header("Origin", &origin).header("Content-Type", "application/json")
            .body(json!({"url":site}).to_string()).send());
        timeout(Duration::from_secs(2), waiting.notified()).await.unwrap();
        assert_eq!(health().await.unwrap().status(), StatusCode::OK);
        release.notify_one();
        let rejected = navigation.await.unwrap().unwrap();
        assert_eq!(rejected.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let detail: Value = serde_json::from_slice(&rejected.bytes().await.unwrap()).unwrap();
        assert_eq!(detail["detail"], "not_piik_site");
        fixture.abort();
        let _ = fixture.await;
        let renamed = reqwest::Client::new().post(format!("{origin}/api/app-launcher/bookmarks"))
            .header("Origin", &origin).header("Content-Type", "application/json")
            .body(json!({"id":bookmark.id, "origin":site, "name":"Offline rename"}).to_string())
            .send().await.unwrap();
        assert_eq!(renamed.status(), StatusCode::OK);
        let result: Value = serde_json::from_slice(&renamed.bytes().await.unwrap()).unwrap();
        let renamed = result["bookmarks"].as_array().unwrap().iter()
            .find(|entry| entry["id"] == json!(bookmark.id)).unwrap();
        assert_eq!(renamed["name"], "Offline rename");
        stop.send(()).unwrap();
        service.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn offline_rename_does_not_restore_a_deleted_or_replaced_bookmark() {
        let directory = tempfile::tempdir().unwrap();
        let sites = sites::Sites::open(directory.path()).unwrap();
        let app = Arc::new(fixture_app(directory.path(), 39799, sites));
        for deleted in [false, true] {
            let id = Uuid::new_v4();
            let origin = "https://before.example".to_owned();
            let guard = app.sites.lock().await;
            assert!(guard.save_bookmark(&sites::Bookmark { id, origin: origin.clone(), name: "Old".into() }).unwrap());
            let rename = save_bookmark(State(app.clone()), Json(SaveBookmark {
                id: Some(id), origin, name: "Stale".into(), route: SiteRoute::default(),
            }));
            // Queue the rename's read first, then the other edit before the rename can commit.
            let concurrent = async {
                drop(guard);
                let sites = app.sites.lock().await;
                if deleted {
                    sites.delete_bookmark(id).unwrap();
                } else {
                    assert!(sites.save_bookmark(&sites::Bookmark {
                        id, origin: "https://after.example".into(), name: "New".into(),
                    }).unwrap());
                }
            };
            let (result, ()) = tokio::join!(biased; rename, concurrent);
            let expected = if deleted { StatusCode::NOT_FOUND } else { StatusCode::PRECONDITION_FAILED };
            assert_eq!(result.unwrap_err().0, expected);
            let saved = app.sites.lock().await.bookmarks().unwrap().into_iter().find(|entry| entry.id == id);
            if deleted {
                assert!(saved.is_none());
            } else {
                let saved = saved.unwrap();
                assert_eq!(saved.origin, "https://after.example");
                assert_eq!(saved.name, "New");
            }
        }
    }

    #[test]
    fn launcher_redirects_accept_only_https_channel_locations() {
        use reqwest::ResponseBuilderExt;
        let target = |from: &str, status: u16, location: &str| {
            let response = axum::http::Response::builder().url(health_target(from).unwrap())
                .status(status).header(header::LOCATION, location).body("").unwrap();
            redirect_origin(&response.into())
        };
        let entry = "https://entry.example";
        let channel = "https://home.example:34567";
        for status in [301, 302, 307, 308] {
            assert_eq!(target(entry, status, channel).as_deref(), Some(channel));
            assert_eq!(target(entry, status, &format!("{channel}/healthz")).as_deref(), Some(channel));
        }
        assert_eq!(target("http://entry.example", 302, channel), None);
        assert_eq!(target(entry, 303, channel), None);
        for location in ["http://home.example", "https://user:pass@home.example", "/login",
            "/healthz?token=private", "/#invite", "https://[invalid"] {
            assert_eq!(target(entry, 302, location), None);
        }
    }

    // Reuse the real HTTPS channel and wrong-marker listener from the bookmark lifecycle test.
    async fn check_launcher_redirects(app: &Arc<App>, channel: &str, leaf: &[u8], other: &str) {
        use std::sync::{atomic::{AtomicUsize, Ordering}, Mutex as StdMutex};
        let open = |url: &str, via| open_window(
            State(app.clone()), Extension(Arc::new(LauncherOpenObservation::new())),
            Json(OpenWindow { url: url.to_owned(), route: SiteRoute { via, remember_redirect: false } }),
        );
        let entry = web::LanHttps::bind("127.0.0.1".parse().unwrap(), 0).await.unwrap();
        let middle = web::LanHttps::bind("127.0.0.1".parse().unwrap(), 0).await.unwrap();
        let (fixed, hop) = (entry.origin().to_owned(), middle.origin().to_owned());
        let entry_leaf = entry.certificate.clone();
        let mapping = Arc::new(StdMutex::new(hop.clone()));
        let probes = Arc::new(AtomicUsize::new(0));
        let redirect = |listener, target: Arc<StdMutex<String>>, count: Arc<AtomicUsize>| {
            let routes = Router::new().route("/healthz", get(move |headers: HeaderMap, uri: axum::http::Uri| async move {
                assert_eq!(uri.query(), None);
                assert!(!headers.contains_key(header::AUTHORIZATION) && !headers.contains_key(header::COOKIE));
                count.fetch_add(1, Ordering::Relaxed);
                (StatusCode::FOUND, [(header::LOCATION, format!("{}/healthz", target.lock().unwrap()))])
            }));
            tokio::spawn(web::serve_https(listener, routes, web::HttpEntry::Channel, std::future::pending()))
        };
        let first = redirect(entry, mapping.clone(), Arc::default());
        let next = Arc::new(StdMutex::new(channel.to_owned()));
        let second = redirect(middle, next.clone(), probes.clone());

        let invitation = format!("{fixed}/invite?room=private#key");
        assert_eq!(open(&invitation, Some(vec![])).await.unwrap_err().1.0["detail"], "redirect_disabled");
        app.sites.lock().await.set_redirects_enabled(true).unwrap();
        assert_eq!(open(&invitation, None).await.unwrap_err().1.0["detail"], "redirect_manual");
        let (code, Json(body)) = open(&invitation, Some(vec![])).await.unwrap_err();
        assert_eq!(code, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(body, json!({"detail":"site_redirect","target":hop}));
        assert_eq!(probes.load(Ordering::Relaxed), 0);
        assert_eq!(open(&hop, Some(vec![fixed.clone()])).await.unwrap_err().1.0["target"], channel);
        let via = Some(vec![fixed.clone(), hop.clone()]);
        let saved = save_bookmark(State(app.clone()), Json(SaveBookmark {
            id: None, origin: channel.to_owned(), name: "Fixed".into(), route: SiteRoute { via: via.clone(), remember_redirect: true },
        })).await.unwrap();
        let bookmark = saved.0["bookmarks"].as_array().unwrap().iter().find(|row| row["origin"] == fixed).unwrap();
        let bookmark_id = Uuid::parse_str(bookmark["id"].as_str().unwrap()).unwrap();
        assert_eq!(open(&fixed, Some(vec![])).await.unwrap_err().1.0["trusted"], true);
        assert!(open(&hop, Some(vec![])).await.unwrap_err().1.0.get("trusted").is_none());
        assert!(open(&hop, Some(vec![fixed.clone()])).await.unwrap_err().1.0.get("trusted").is_none());
        assert!(!app.trust.matches(channel, leaf));
        assert!(app.registry.lock().await.permission(channel).is_none());
        assert_eq!(open(channel, via.clone()).await.unwrap().0, json!({"opened":false}));
        assert!(app.registry.lock().await.permission(channel).is_none());
        assert!(app.trust.matches(channel, leaf));
        assert!(!app.trust.matches(&fixed, entry_leaf.as_ref()));
        assert!(app.registry.lock().await.permission(&fixed).is_none());
        assert!(app.registry.lock().await.permission(&hop).is_none());

        *next.lock().unwrap() = fixed.clone();
        assert_eq!(open(&hop, Some(vec![fixed.clone()])).await.unwrap_err().1.0["detail"], "redirect_blocked");
        let too_many = vec![fixed.clone(); MAX_SITE_REDIRECTS + 1];
        assert_eq!(open(channel, Some(too_many)).await.unwrap_err().1.0["detail"], "redirect_blocked");
        // A remapped entry invalidates the confirmation before contacting the old destination.
        let before = probes.load(Ordering::Relaxed);
        *mapping.lock().unwrap() = other.to_owned();
        assert_eq!(open(channel, via).await.unwrap_err().1.0["detail"], "redirect_changed");
        assert_eq!(probes.load(Ordering::Relaxed), before);
        let remapped = open(&fixed, Some(vec![])).await.unwrap_err().1.0;
        assert_eq!(remapped, json!({"detail":"site_redirect", "target":other, "trusted":true}));
        assert_eq!(open(other, Some(vec![fixed.clone()])).await.unwrap_err().1.0["detail"], "not_piik_site");
        assert!(app.registry.lock().await.permission(other).is_none());
        *mapping.lock().unwrap() = channel.replace("127.0.0.1", "localhost");
        assert!(open(&fixed, Some(vec![])).await.unwrap_err().1.0.get("trusted").is_none());
        app.sites.lock().await.delete_bookmark(bookmark_id).unwrap();
        assert!(app.sites.lock().await.redirect_hosts().unwrap().is_empty());

        // A native window must navigate without creating an App site, including
        // when the user chooses to remember the host from an unsaved entry.
        let dir = tempfile::tempdir().unwrap();
        let mut native = fixture_app(dir.path(), 39721, sites::Sites::open(dir.path()).unwrap());
        let (tx, mut navigations) = mpsc::unbounded_channel();
        native.sites.lock().await.set_redirects_enabled(true).unwrap();
        assert!(sites::Sites::open(dir.path()).unwrap().redirects_enabled().unwrap());
        native.config.window_navigation = Some(WindowNavigation::new(move |url, visit, reply| {
            tx.send((url, visit.entry)).unwrap();
            reply.send(Ok(())).unwrap();
            true
        }));
        let native = Arc::new(native);
        let visit = |target: &str| open_window(
            State(native.clone()), Extension(Arc::new(LauncherOpenObservation::new())),
            Json(serde_json::from_value(json!({"url":target,"via":[fixed],"rememberRedirect":true})).unwrap()),
        );
        *mapping.lock().unwrap() = other.to_owned();
        assert_eq!(visit(other).await.unwrap_err().1.0["detail"], "not_piik_site");
        assert!(native.sites.lock().await.redirect_hosts().unwrap().is_empty());
        *mapping.lock().unwrap() = channel.to_owned();
        assert_eq!(visit(channel).await.unwrap().0, json!({"opened":true}));
        assert_eq!(navigations.try_recv().unwrap(), (channel.to_owned(), Some(fixed.clone())));
        assert!(native.registry.lock().await.permission(channel).is_none());
        assert!(native.sites.lock().await.approved().unwrap().is_empty());
        assert_eq!(native.sites.lock().await.redirect_host(&fixed).unwrap().as_deref(), Some("127.0.0.1"));
        let disabled = change_redirects(State(native.clone()), Json(RedirectChange::Enabled { enabled: false })).await.unwrap();
        assert_eq!(disabled.0, json!({"enabled":false, "hosts":{(fixed.clone()):"127.0.0.1"}}));
        assert_eq!(visit(channel).await.unwrap_err().1.0["detail"], "redirect_disabled");
        let forgotten = change_redirects(State(native.clone()), Json(RedirectChange::Forget { entry: fixed, host: "127.0.0.1".into() })).await.unwrap();
        assert_eq!(forgotten.0, json!({"enabled":false, "hosts":{}}));
        first.abort();
        second.abort();
    }

    #[tokio::test]
    async fn bookmarks_and_window_navigation_are_local_and_keep_separate_authority() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Mutex as StdMutex,
        };
        let directory = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let local = format!("http://{address}");
        let site_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let site_origin = format!("http://{}", site_listener.local_addr().unwrap());
        let remote = site_origin.as_str();
        let lan = web::LanHttps::bind("127.0.0.1".parse().unwrap(), 0).await.unwrap();
        let lan_origin = lan.origin().to_owned();
        let lan_tls_leaf = lan.certificate.clone();
        let lan_address = lan.listener.local_addr().unwrap();
        let domain = crate::domain::Domain::open(
            &directory.path().join("domain"), Some("owner"), site_origin.clone(), Some(lan_origin.clone()), vec![],
        ).unwrap();
        let site = tokio::spawn(domain.clone().serve(site_listener, Router::new(), std::future::pending()));
        let serve_lan = |lan| {
            let (stop, stopped) = oneshot::channel::<()>();
            let task = tokio::spawn(web::serve_https(
                lan,
                domain.channel_router(Router::new()),
                web::HttpEntry::Channel,
                async move { let _ = stopped.await; },
            ));
            (stop, task)
        };
        let (stop_lan, lan_task) = serve_lan(lan);
        let sites = sites::Sites::open(directory.path()).unwrap();
        let navigations = Arc::new(StdMutex::new(Vec::new()));
        let available = Arc::new(AtomicBool::new(true));
        let pending = Arc::new(StdMutex::new(None::<mpsc::UnboundedSender<NavigationReply>>));
        let mut app = fixture_app(directory.path(), address.port(), sites);
        app.config.window_navigation = Some(WindowNavigation::new({
            let navigations = navigations.clone();
            let available = available.clone();
            let pending = pending.clone();
            move |url, _, reply| {
                if !available.load(Ordering::Relaxed) {
                    return false;
                }
                if let Some(pending) = pending.lock().unwrap().as_ref() {
                    return pending.send(reply).is_ok();
                }
                navigations.lock().unwrap().push(url);
                let _ = reply.send(Ok(()));
                true
            }
        }));
        let app = Arc::new(app);
        // Exercise bookmark creation and removal with an empty list.
        {
            let sites = app.sites.lock().await;
            let demo = sites.bookmarks().unwrap().remove(0);
            assert_eq!(demo.origin, "https://demo.piik.tv");
            sites.delete_bookmark(demo.id).unwrap();
        }
        let router = Router::new()
            .route("/health", get(health))
            .route("/connect-discovery", get(discovery))
            .route(
                "/api/app-launcher/bookmarks",
                get(bookmarks).post(save_bookmark),
            )
            .route(
                "/api/app-launcher/bookmarks/{id}",
                axum::routing::delete(delete_bookmark),
            )
            .route("/api/app-launcher/open", post(open_window))
            .route("/api/app-launcher/site", post(approve))
            .layer(middleware::from_fn_with_state(app.clone(), access))
            .with_state(app.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let client = reqwest::Client::builder()
            .timeout(IO_TIMEOUT)
            .build()
            .unwrap();
        let endpoint = format!("{local}/api/app-launcher/bookmarks");
        let health_check = |origin: &str| client.get(format!("{local}/health")).header("Origin", origin).send();
        let discover = || client.get(format!("{local}/connect-discovery")).header("Origin", remote).send();
        assert_eq!(discover().await.unwrap().status(), StatusCode::OK);
        assert_eq!(health_check(remote).await.unwrap().status(), StatusCode::FORBIDDEN);
        assert!(app.sites.lock().await.approved().unwrap().is_empty());
        let old_origin = "https://legacy-site.trycloudflare.com";
        let old_id = Uuid::new_v4();
        app.sites.lock().await.save_bookmark(&sites::Bookmark {
            id: old_id, name: "Previous link".into(), origin: old_origin.into(),
        }).unwrap();
        let listed = client
            .get(&endpoint)
            .header("Sec-Fetch-Site", "same-origin")
            .send()
            .await
            .unwrap();
        assert_eq!(listed.status(), StatusCode::OK);
        let listed: Value = serde_json::from_str(&listed.text().await.unwrap()).unwrap();
        assert_eq!(listed["bookmarks"][0]["origin"], old_origin);
        assert_eq!(client.get(&endpoint).send().await.unwrap().status(), StatusCode::FORBIDDEN);
        let renamed = client.post(&endpoint).header("Origin", &local)
            .header("Content-Type", "application/json")
            .body(json!({"id":old_id,"name":"Old link","origin":old_origin}).to_string())
            .send().await.unwrap();
        assert_eq!(renamed.status(), StatusCode::OK);
        let removed = client.delete(format!("{endpoint}/{old_id}")).header("Origin", &local)
            .send().await.unwrap();
        assert_eq!(removed.status(), StatusCode::OK);
        let create = json!({"origin":remote,"name":"  Friend  ","displayHint":"compact"});
        for method in [
            reqwest::Method::GET,
            reqwest::Method::POST,
            reqwest::Method::DELETE,
        ] {
            let response = client
                .request(method, &endpoint)
                .header("Origin", remote)
                .header("Content-Type", "application/json")
                .body(create.to_string())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(
            client
                .get(&endpoint)
                .header("Host", "untrusted.example")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            client
                .post(&endpoint)
                .header("Content-Type", "application/json")
                .body(create.to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        for origin in [
            "https://temporary-site.trycloudflare.com",
            "https://friend.example/#invite=secret",
            "https://user:secret@friend.example",
            "file:///private",
        ] {
            assert_eq!(
                client
                    .post(&endpoint)
                    .header("Origin", &local)
                    .header("Content-Type", "application/json")
                    .body(json!({"origin":origin,"name":""}).to_string())
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        let response = client
            .post(&endpoint)
            .header("Origin", &local)
            .header("Content-Type", "application/json")
            .body(create.to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let saved: Value = serde_json::from_str(&response.text().await.unwrap()).unwrap();
        assert_eq!(saved["bookmarks"][0]["name"], "Friend");
        let id = saved["bookmarks"][0]["id"].as_str().unwrap();
        assert_eq!(
            client
                .post(&endpoint)
                .header("Origin", &local)
                .header("Content-Type", "application/json")
                .body(create.to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::CONFLICT
        );
        let invitation = format!("{remote}/rooms/abc?view=screen#invite=secret");
        let open = format!("{local}/api/app-launcher/open");
        assert_eq!(health_check(remote).await.unwrap().status(), StatusCode::FORBIDDEN,
            "saving a bookmark does not approve the site");
        assert_eq!(
            client
                .post(&open)
                .header("Origin", remote)
                .header("Content-Type", "application/json")
                .body(json!({"url":invitation}).to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            client
                .post(&open)
                .header("Origin", &local)
                .header("Content-Type", "application/json")
                .body(json!({"url":invitation}).to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(*navigations.lock().unwrap(), vec![invitation.as_str()]);
        let response = health_check(remote).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let response: Value = serde_json::from_str(&response.text().await.unwrap()).unwrap();
        assert_eq!(response["token"], app.token, "the first page load can connect without another approval");
        let permission = {
            let sites = app.sites.lock().await;
            assert_eq!(sites.approved().unwrap().keys().map(String::as_str).collect::<Vec<_>>(), vec![remote]);
            sites.set_startup(&sites::StartupIntent::External(remote.into())).unwrap();
            drop(sites);
            app.registry.lock().await.permission(remote).unwrap().clone()
        };
        // A cold-start launcher and a saved-site window can verify targets concurrently.
        let delayed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow = format!("http://{}", delayed.local_addr().unwrap());
        let (arrived, mut checks) = mpsc::unbounded_channel();
        let marker = tokio::spawn(async move {
            let routes = Router::new().route("/healthz", get(move || {
                let (release, wait) = oneshot::channel::<()>();
                arrived.send(release).unwrap();
                async move { wait.await.unwrap(); crate::domain::HEALTH_MARKER }
            }));
            axum::serve(delayed, routes).await.unwrap();
        });
        let select = |target: &str| client.post(&open).header("Origin", &local)
            .header("Content-Type", "application/json").body(json!({"url":target}).to_string());
        let launcher = format!("{local}/app");
        assert_eq!(select(&launcher).send().await.unwrap().status(), StatusCode::OK);
        assert_eq!(navigations.lock().unwrap().pop(), Some(launcher.clone()));
        assert!(app.registry.lock().await.permission(&local).is_none());
        assert_eq!(select(&format!("{launcher}?start=1")).send().await.unwrap().status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(select(&format!("{launcher}#open=other")).send().await.unwrap().status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert!(app.registry.lock().await.permission(&local).is_none());
        for (target, status) in [(remote, StatusCode::OK), (local.as_str(), StatusCode::UNPROCESSABLE_ENTITY)] {
            let response = tokio::spawn(select(&slow).send());
            let release = timeout(IO_TIMEOUT, checks.recv()).await.unwrap().unwrap();
            assert!(!navigations.lock().unwrap().contains(&slow));
            assert_eq!(select(target).send().await.unwrap().status(), status);
            release.send(()).unwrap();
            assert_eq!(response.await.unwrap().unwrap().status(), StatusCode::CONFLICT);
            assert!(app.registry.lock().await.permission(&slow).is_none());
            assert_eq!(*navigations.lock().unwrap(), vec![invitation.as_str(), remote]);
        }
        marker.abort();
        let _ = marker.await;
        let (sent, mut requests) = mpsc::unbounded_channel();
        *pending.lock().unwrap() = Some(sent);
        for (completion, status, body) in [
            (Some(Ok(())), StatusCode::OK, json!({"opened":true})),
            (Some(Err(())), StatusCode::INTERNAL_SERVER_ERROR,
                json!({"detail":"Channel could not be opened"})),
            (None, StatusCode::SERVICE_UNAVAILABLE, json!({"detail":"Window unavailable"})),
        ] {
            let response = tokio::spawn(select(&invitation).send());
            let reply = timeout(IO_TIMEOUT, requests.recv()).await.unwrap().unwrap();
            assert!(app.registry.try_lock().is_ok());
            assert!(app.config.window_navigation.as_ref().unwrap().latest.try_lock().is_ok());
            if let Some(completion) = completion {
                reply.send(completion).unwrap();
            } else {
                drop(reply);
            }
            let response = timeout(IO_TIMEOUT, response).await.unwrap().unwrap().unwrap();
            assert_eq!(response.status(), status);
            assert_eq!(serde_json::from_str::<Value>(&response.text().await.unwrap()).unwrap(), body);
        }
        *pending.lock().unwrap() = None;
        for url in [
            "javascript:alert(1)",
            "file:///private",
            "https://user:secret@friend.example/",
        ] {
            assert_eq!(
                client
                    .post(&open)
                    .header("Origin", &local)
                    .header("Content-Type", "application/json")
                    .body(json!({"url":url}).to_string())
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        available.store(false, Ordering::Relaxed);
        assert_eq!(
            client
                .post(&open)
                .header("Origin", &local)
                .header("Content-Type", "application/json")
                .body(json!({"url":invitation}).to_string())
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        for (reply, expected) in [
            (axum::response::Html("<html>Ordinary website</html>").into_response(), StatusCode::UNPROCESSABLE_ENTITY),
            (axum::response::Redirect::temporary(remote).into_response(), StatusCode::SERVICE_UNAVAILABLE),
            (StatusCode::SERVICE_UNAVAILABLE.into_response(), StatusCode::SERVICE_UNAVAILABLE),
        ] {
            let fixture = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", fixture.local_addr().unwrap());
            let status = reply.status();
            let headers = reply.headers().clone();
            let body = axum::body::to_bytes(reply.into_body(), 1024).await.unwrap();
            let server = tokio::spawn(async move {
                let routes = Router::new().route("/healthz", get(move || async move { (status, headers, body) }));
                axum::serve(fixture, routes).await.unwrap();
            });
            for (endpoint, request) in [(&open, json!({"url":origin})), (&endpoint, json!({"origin":origin,"name":"Other"}))] {
                let response = client.post(endpoint).header("Origin", &local)
                    .header("Content-Type", "application/json").body(request.to_string()).send().await.unwrap();
                assert_eq!(response.status(), expected);
            }
            assert!(app.registry.lock().await.permission(&origin).is_none());
            if status == StatusCode::SERVICE_UNAVAILABLE {
                // An approved exact origin can be saved while offline, but opening still checks it.
                app.grant_site(&origin).await.unwrap();
                let permission = app.registry.lock().await.permission(&origin).unwrap().clone();
                let save = || save_bookmark(State(app.clone()), Json(SaveBookmark {
                    id: None, origin: origin.clone(), name: "Offline".into(), route: SiteRoute::default(),
                }));
                let _ = save().await.unwrap();
                assert_eq!(save().await.unwrap_err().0, StatusCode::CONFLICT);
                let response = client.post(&open).header("Origin", &local).header("Content-Type", "application/json")
                    .body(json!({"url":origin}).to_string()).send().await.unwrap();
                assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
                assert!(Arc::ptr_eq(&permission, app.registry.lock().await.permission(&origin).unwrap()));
                let sites = app.sites.lock().await;
                let entry = sites.bookmarks().unwrap().into_iter().find(|b| b.origin == origin).unwrap();
                sites.delete_bookmark(entry.id).unwrap();
                drop(sites);
                app.revoke_site(&origin).await.unwrap();
                assert_eq!(save().await.unwrap_err().0, StatusCode::SERVICE_UNAVAILABLE);
            }
            server.abort();
            let _ = server.await;
        }
        let current = client
            .get(&endpoint)
            .header("Origin", &local)
            .header("Sec-Fetch-Site", "same-origin")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&current).unwrap(), saved);
        assert_eq!(
            client
                .delete(format!("{endpoint}/{id}"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            client
                .delete(format!("{endpoint}/{id}"))
                .header("Origin", &local)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(navigations.lock().unwrap().len(), 2);
        {
            let sites = app.sites.lock().await;
            assert!(sites.bookmarks().unwrap().is_empty());
            assert!(
                matches!(sites.startup().unwrap(), sites::StartupIntent::External(origin) if origin == remote)
            );
        }
        let registry = app.registry.lock().await;
        assert!(Arc::ptr_eq(
            registry.permission(remote).unwrap(),
            &permission
        ));
        drop(registry);
        // Saving a bookmark checks the site but does not approve it.
        assert_eq!(verify_site(&lan_origin).await.unwrap_err().0, StatusCode::SERVICE_UNAVAILABLE);
        available.store(true, Ordering::Relaxed);
        let invite = format!("{lan_origin}/r/test#invite=fixture");
        let check = |route: &str, body: Value| {
            client.post(route).header("Origin", &local).header("Content-Type", "application/json")
                .body(body.to_string()).send()
        };
        let bookmark = check(&endpoint, json!({"origin":lan_origin,"name":"LAN"})).await.unwrap();
        assert_eq!(bookmark.status(), StatusCode::OK);
        assert_eq!(navigations.lock().unwrap().len(), 2);
        assert!(!app.trust.matches(&invite, lan_tls_leaf.as_ref()));
        assert!(app.registry.lock().await.permission(&lan_origin).is_none());
        let id = app.sites.lock().await.bookmarks().unwrap()[0].id;
        app.sites.lock().await.delete_bookmark(id).unwrap();
        assert_eq!(check(&open, json!({"url":invite})).await.unwrap().status(), StatusCode::OK);
        assert_eq!(navigations.lock().unwrap().last(), Some(&invite));
        assert!(app.trust.matches(&invite, lan_tls_leaf.as_ref()));
        assert!(!app.trust.matches("https://127.0.0.1:1/", lan_tls_leaf.as_ref()));
        app.trust.forget(&lan_origin);
        assert_eq!(check(&open, json!({"url":invite})).await.unwrap().status(), StatusCode::OK);
        assert!(app.trust.matches(&invite, lan_tls_leaf.as_ref()));
        assert!(app.registry.lock().await.permission(&lan_origin).is_some());
        assert_eq!(health_check(&lan_origin).await.unwrap().status(), StatusCode::OK);

        // Native WSS uses the same approved leaf and still performs a real TLS handshake.
        let mut request = format!("{}/channel", lan_origin.replacen("https", "wss", 1))
            .into_client_request().unwrap();
        request.headers_mut().insert("Origin", lan_origin.parse().unwrap());
        let tls = app.trust.config(&url::Url::parse(&lan_origin).unwrap(), None).unwrap();
        let (_, response) = tokio_tungstenite::connect_async_tls_with_config(
            request, None, false, Some(tokio_tungstenite::Connector::Rustls(Arc::new(tls))),
        ).await.unwrap();
        assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);

        let dns_origin = lan_origin.replace("127.0.0.1", "localhost");
        assert_eq!(check(&open, json!({"url":dns_origin})).await.unwrap().status(), StatusCode::SERVICE_UNAVAILABLE);
        // Restart on the same address with a fresh leaf that also covers localhost.
        stop_lan.send(()).unwrap();
        lan_task.await.unwrap().unwrap();
        let restarted = web::LanHttps::bind_with_names(
            lan_address, vec!["127.0.0.1".into(), "localhost".into()],
        ).await.unwrap();
        assert_eq!(restarted.origin(), lan_origin);
        let new_leaf = restarted.certificate.clone();
        let (stop_lan, lan_task) = serve_lan(restarted);
        assert_eq!(check(&open, json!({"url":invite})).await.unwrap().status(), StatusCode::OK);
        assert!(!app.trust.matches(&invite, lan_tls_leaf.as_ref()));
        assert!(app.trust.matches(&invite, new_leaf.as_ref()));
        assert_eq!(check(&open, json!({"url":dns_origin})).await.unwrap().status(), StatusCode::OK);
        let other = web::LanHttps::bind("127.0.0.1".parse().unwrap(), 0).await.unwrap();
        let other_origin = other.origin().to_owned();
        let other_cert = other.certificate.clone();
        let other_site = tokio::spawn(web::serve_https(
            other,
            Router::new().route("/healthz", get(|| async { "unexpected marker" })),
            web::HttpEntry::Channel,
            std::future::pending(),
        ));
        let rejected = check(&open, json!({"url":other_origin})).await.unwrap();
        assert_eq!(rejected.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert!(!app.trust.matches(&other_origin, other_cert.as_ref()));
        assert!(app.registry.lock().await.permission(&other_origin).is_none());

        let browser_directory = tempfile::tempdir().unwrap();
        let browser = Arc::new(fixture_app(browser_directory.path(), address.port(), sites::Sites::open(browser_directory.path()).unwrap()));
        check_launcher_redirects(&browser, &lan_origin, new_leaf.as_ref(), &other_origin).await;
        other_site.abort();
        let _ = other_site.await;

        let revoked = check(&format!("{local}/api/app-launcher/site"), json!({"site":lan_origin,"allowed":false})).await.unwrap();
        assert_eq!(revoked.status(), StatusCode::OK);
        assert!(!app.trust.matches(&invite, new_leaf.as_ref()));

        let revoked = check(&format!("{local}/api/app-launcher/site"), json!({"site":remote,"allowed":false})).await.unwrap();
        assert_eq!(revoked.status(), StatusCode::OK);
        assert!(*permission.revoked.borrow());
        assert_eq!(discover().await.unwrap().status(), StatusCode::OK);
        assert_eq!(health_check(remote).await.unwrap().status(), StatusCode::FORBIDDEN,
            "ordinary discovery does not restore revoked permission");
        assert!(app.sites.lock().await.approved().unwrap().get(remote).is_none());
        let observation = Arc::new(LauncherOpenObservation::new());
        assert_eq!(open_window(State(browser.clone()), Extension(observation.clone()), Json(OpenWindow {
            url: invitation.clone(), route: SiteRoute::default(),
        })).await.unwrap().0, json!({"opened":false}));
        {
            let milestones = observation.milestones.lock().unwrap();
            assert!(milestones.handler_ms.unwrap() <= milestones.probe_send_ms.unwrap());
            assert!(milestones.probe_headers_ms.unwrap() <= milestones.verified_ms.unwrap());
            assert!(milestones.dispatched_ms.is_none(), "the Browser open path has no native dispatch");
        }
        assert!(browser.registry.lock().await.permission(remote).is_some(),
            "an explicit App launcher open also approves its Browser entry");
        assert_eq!(check(&open, json!({"url":invitation})).await.unwrap().status(), StatusCode::OK);
        let reapproved = app.registry.lock().await.permission(remote).unwrap().clone();
        assert_eq!(reapproved.data_id, permission.data_id);
        assert!(!*reapproved.revoked.borrow());

        // The independently owned listener still uses the App's loopback authority.

        app.registry.lock().await.local = Some(LocalSite {
            origin: site_origin.clone(), domain: domain.clone(),
            mode: hosted::Mode::Local,
            permission: Arc::new(Permission::new(Uuid::new_v4())),
            address: None,
        });
        available.store(true, Ordering::Relaxed);
        for (route, body) in [(&endpoint, json!({"origin":lan_origin,"name":"LAN"})), (&open, json!({"url":lan_origin}))] {
            let response = client.post(route).header("Origin", &local).header("Content-Type", "application/json")
                .body(body.to_string()).send().await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
        }
        assert_eq!(navigations.lock().unwrap().last(), Some(&lan_origin));
        // An invitation opened from the fallback browser must stay there.
        let shell = app.config.window_navigation.as_ref().unwrap().clone();
        let dispatched = navigations.lock().unwrap().len();
        shell.use_browser();
        assert_eq!(discovery(State(app.clone())).await.0["windowNavigation"], false);
        assert_eq!(launcher_view(&app).await.unwrap()["windowNavigation"], false);
        let opened = select(&invitation).send().await.unwrap();
        assert_eq!(opened.status(), StatusCode::OK);
        assert_eq!(serde_json::from_slice::<Value>(&opened.bytes().await.unwrap()).unwrap(), json!({"opened":false}));
        assert_eq!(navigations.lock().unwrap().len(), dispatched);
        use tokio_tungstenite::{
            connect_async,
            tungstenite::{client::IntoClientRequest, Message},
        };
        let mut request = format!(
            "{}/channel",
            site_origin.replacen("http", "ws", 1)
        )
        .into_client_request()
        .unwrap();
        request
            .headers_mut()
            .insert("Origin", lan_origin.parse().unwrap());
        let (mut browser, _) = connect_async(request).await.unwrap();
        browser
            .send(Message::Text(
                json!({
                    "type": "join",
                    "canUsePeerTransport": true,
                    "major": piik_core::PRODUCT_VERSION.major,
                    "minor": piik_core::PRODUCT_VERSION.minor,
                    "name": "Owner",
                    "ownerKey": "owner",
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let payload = tokio::time::timeout(IO_TIMEOUT, browser.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        let welcome: Value = serde_json::from_str(&payload).unwrap();
        let credential = welcome["credential"]
            .as_str()
            .expect("owner Welcome")
            .to_owned();
        let (channel, user) = domain.identity();
        let lan_permission = Arc::new(Permission::new(Uuid::new_v4()));
        {
            let mut registry = app.registry.lock().await;
            assert!(registry
                .owned_loopback("https://other-lan.invalid")
                .is_none());
            registry
                .approvals
                .insert(lan_origin.clone(), lan_permission.clone());
        }
        tokio::time::timeout(
            IO_TIMEOUT,
            app.hello(
                &lan_origin,
                &lan_permission,
                channel,
                user,
                credential,
                "Owner".into(),
            ),
        )
        .await
        .expect("approved LAN origin admits over the owned listener")
        .unwrap();
        app.shutdown().await;
        stop_lan.send(()).unwrap();
        lan_task.await.unwrap().unwrap();
        site.abort();
        let _ = site.await;
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn local_site_permission_follows_the_domain_without_a_saved_approval() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join("index.html"), "Piik").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let control = format!("http://{address}");
        let invitation = "https://invitation.example";
        let remote = "https://friend.example";
        let app = Arc::new(fixture_app(directory.path(), address.port(), sites::Sites::open(directory.path()).unwrap()));
        let router = Router::new()
            .route("/api/app-launcher", get(launcher))
            .merge(hosted::routes())
            .route("/api/app-launcher/site", post(approve))
            .route("/api/app-launcher/quit-preference", post(set_quit_preference))
            .route("/api/app-launcher/startup-site", post(startup))
            .route("/health", get(health))
            .layer(middleware::from_fn_with_state(app.clone(), access))
            .with_state(app.clone());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::builder()
            .timeout(IO_TIMEOUT)
            .build()
            .unwrap();
        let post = async |path: &str, body: Value| {
            client
                .post(format!("{control}/api/app-launcher/{path}"))
                .header("Origin", &control)
                .header("Content-Type", "application/json")
                .body(body.to_string())
                .send()
                .await
                .unwrap()
        };
        let state = async || -> Value {
            serde_json::from_slice(
                &client
                    .get(format!("{control}/api/app-launcher"))
                    .header("Sec-Fetch-Site", "same-origin")
                    .send()
                    .await
                    .unwrap()
                    .bytes()
                    .await
                    .unwrap(),
            )
            .unwrap()
        };
        let access_status = async |site: &str| {
            client
                .get(format!("{control}/health"))
                .header("Origin", site)
                .send()
                .await
                .unwrap()
                .status()
        };
        let health_for = async |site: &str| -> Value {
            let reply = client.get(format!("{control}/health")).header("Origin", site)
                .send().await.unwrap().error_for_status().unwrap();
            serde_json::from_slice(&reply.bytes().await.unwrap()).unwrap()
        };
        let checks = std::panic::AssertUnwindSafe(async {
            assert_eq!(state().await["quitPreference"], "ask");
            assert_eq!(post("quit-preference", json!("quit")).await.status(), StatusCode::OK);
            assert_eq!(sites::Sites::open(directory.path()).unwrap().quit_preference().unwrap(), QuitPreference::Quit);
            assert_eq!(post("quit-preference", json!("background")).await.status(), StatusCode::BAD_REQUEST);
            assert_eq!(state().await["quitPreference"], "quit");
            assert_eq!(post("quit-preference", json!("ask")).await.status(), StatusCode::OK);
            assert_eq!(state().await["quitPreference"], "ask");
            // Nothing has started here, so there is no record to start from.
            assert_eq!(post("reopen", json!({})).await.status(), StatusCode::SERVICE_UNAVAILABLE);
            let first = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = first.local_addr().unwrap().port();
            drop(first);
            let response = post(
                "launch",
                json!({"mode":"external", "publicOrigin":invitation, "port":port}),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            let current = state().await;
            let stop_request = json!({"launchId":current["launchId"]});
            assert!(current["launchId"].is_string());
            let local = format!("http://127.0.0.1:{port}");
            assert_eq!(current["localSite"], local);
            assert_eq!(current["sites"], json!([]));
            // The start is the site's record of how it is published, with no startup preference set.
            assert_eq!(current["publication"], json!({"mode":"external", "publicOrigin":invitation}));
            assert!(current["startupMode"].is_null());
            let response = post("startup-site", json!({"site":local})).await;
            assert_eq!(response.status(), StatusCode::OK);
            let current: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
            assert_eq!(current["startupMode"], "external");
            assert_eq!(current["localSite"], local);
            for site in [invitation, remote] {
                assert_eq!(access_status(site).await, StatusCode::FORBIDDEN);
                assert_eq!(
                    post("startup-site", json!({"site":site})).await.status(),
                    StatusCode::CONFLICT
                );
            }
            // Keep a host execution boundary alive while exercising the real
            // approval handler. An ineffective revoke must not retire it.
            let (stop, mut stopped) = watch::channel(false);
            let (commands, _receiver) = mpsc::channel(1);
            let key = (local.clone(), Uuid::new_v4(), Uuid::new_v4());
            let permission = {
                let mut registry = app.registry.lock().await;
                registry.hosts.insert(
                    key.clone(),
                    Host {
                        preparation: tokio::sync::watch::channel(Vec::new()).1,
                        relay_capacity: watch::channel(None).1,
                        credential: "test".into(),
                        commands,
                        ready: watch::channel(Some(Ok(Uuid::new_v4()))).1,
                        stop: stop.clone(),
                        task: host_task(tokio::spawn(async move {
                            let _ = stopped.changed().await;
                            Ok(())
                        })),
                    },
                );
                registry.permission(&local).unwrap().clone()
            };
            for allowed in [true, false] {
                let response = post("site", json!({"site":local, "allowed":allowed})).await;
                assert_eq!(response.status(), StatusCode::CONFLICT);
                let current: Value =
                    serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
                assert_eq!(current["localSite"], local);
                assert_eq!(current["startupMode"], "external");
                assert!(!*stop.borrow());
                assert!(!*permission.revoked.borrow());
            }
            {
                assert!(app.sites.lock().await.approved().unwrap().is_empty());
                let registry = app.registry.lock().await;
                assert!(registry.approvals.is_empty());
                assert!(registry.hosts.contains_key(&key));
            }
            assert_eq!(access_status(&local).await, StatusCode::OK);
            // External approvals remain independent of the owned site's lifetime.
            assert_eq!(
                post("site", json!({"site":remote,"allowed":true}))
                    .await
                    .status(),
                StatusCode::OK
            );
            // Even an approved remote site cannot issue a launcher command.
            let denied = client.post(format!("{control}/api/app-launcher/stop"))
                .header("Origin", remote).header("Content-Type", "application/json")
                .body(stop_request.to_string()).send().await.unwrap();
            assert_eq!(denied.status(), StatusCode::FORBIDDEN);
            let (first, second) = tokio::join!(
                post("stop", stop_request.clone()),
                post("stop", stop_request.clone()),
            );
            let (ok, stale) = if first.status() == StatusCode::OK { (first, second) } else { (second, first) };
            assert_eq!(ok.status(), StatusCode::OK);
            assert_eq!(serde_json::from_slice::<Value>(&ok.bytes().await.unwrap()).unwrap(), json!({"stopped":true}));
            assert_eq!(stale.status(), StatusCode::CONFLICT);
            assert!(*permission.revoked.borrow());
            assert_eq!(access_status(&local).await, StatusCode::FORBIDDEN);
            assert_eq!(access_status(remote).await, StatusCode::OK);
            let current = state().await;
            assert!(current.get("localSite").is_none());
            assert!(current.get("launchId").is_none() && current.get("target").is_none());
            // The stopped site is still known as it was published: the form opens from this.
            assert_eq!(current["publication"], json!({"mode":"external", "publicOrigin":invitation}));
            assert_eq!(current["startupMode"], "external");
            assert!(current.get("publicOrigin").is_none());
            assert_eq!(post("startup-site", json!({"site":""})).await.status(), StatusCode::OK);
            let current = state().await;
            assert_eq!(current["publication"], json!({"mode":"external", "publicOrigin":invitation}));
            assert!(current["startupMode"].is_null() && current.get("publicOrigin").is_none());
            // A start that fails leaves what the next start reads as it was: here another port
            // and a local address this device does not have.
            let other = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let other_port = other.local_addr().unwrap().port();
            drop(other);
            let failed = post(
                "launch",
                json!({"mode":"local", "lanAddress":"203.0.113.9", "port":other_port, "language":"zh"}),
            )
            .await;
            assert_eq!(failed.status(), StatusCode::SERVICE_UNAVAILABLE);
            let current = state().await;
            assert_eq!(current["sitePort"], port);
            assert!(current.get("publicOrigin").is_none());
            assert_eq!(current["publication"], json!({"mode":"external", "publicOrigin":invitation}));
            assert!(app.sites.lock().await.console_language().unwrap().is_none());
            // The App starts the site again from its own record: the page that asks names nothing.
            assert_eq!(post("reopen", json!({})).await.status(), StatusCode::OK);
            let current = state().await;
            assert_eq!(current["localSite"], local);
            assert_eq!(current["publicOrigin"], invitation);
            assert!(current["launchId"].is_string());
            assert_ne!(current["launchId"], stop_request["launchId"]);
            assert_eq!(post("stop", stop_request).await.status(), StatusCode::CONFLICT);
            assert_eq!(state().await["launchId"], current["launchId"]);
            assert_eq!(access_status(&local).await, StatusCode::OK);
            assert!(health_for(&local).await.get("canManageSiteAddress").is_none());
            let previous = &current["launchId"];
            let restart = json!({"launchId":previous, "request":{"mode":"link","port":port}});
            assert_eq!(post("restart", restart.clone()).await.status(), StatusCode::OK);
            let restarted = state().await;
            assert!(restarted["launchId"].is_string());
            assert_ne!(&restarted["launchId"], previous);
            assert_eq!(restarted["localSite"], local);
            assert!(restarted.get("publicOrigin").is_none());
            assert_eq!(restarted["publication"]["publicOrigin"], invitation);
            assert_eq!(post("restart", restart).await.status(), StatusCode::CONFLICT);
            assert_eq!(state().await["launchId"], restarted["launchId"]);
            assert_eq!(access_status(remote).await, StatusCode::OK);
            assert_eq!(health_for(&local).await["canManageSiteAddress"], true);
            assert!(health_for(remote).await.get("canManageSiteAddress").is_none());
            app.launch.lock().await.take().unwrap().close().await;
            assert_eq!(
                post("site", json!({"site":remote,"allowed":false}))
                    .await
                    .status(),
                StatusCode::OK
            );
            assert_eq!(access_status(remote).await, StatusCode::FORBIDDEN);
        })
        .catch_unwind()
        .await;
        timeout(IO_TIMEOUT, app.shutdown()).await.unwrap();
        server.abort();
        let _ = server.await;
        checks.unwrap_or_else(|panic| std::panic::resume_unwind(panic));
    }

    #[test]
    fn launcher_and_owned_startup_agree_on_the_saved_address_provider() {
        let directory = tempfile::tempdir().unwrap();
        let sites = sites::Sites::open(directory.path()).unwrap();
        let registry = Registry { approvals: BTreeMap::new(), hosts: BTreeMap::new(), local: None };
        let port = 8787;
        for (stored, expected) in [
            (json!({"mode":"link"}), "tunnel"),
            (json!({"mode":"link","tunnelServer":"https://previous.example"}), "link"),
            (json!({"mode":"link","linkProvider":"cloudflare"}), "link"),
            (json!({"mode":"tunnel","tunnelServer":"https://tunnel.example"}), "tunnel"),
        ] {
            let record = serde_json::from_value(stored.clone()).unwrap();
            sites.set_started(port.try_into().unwrap(), &record, None).unwrap();
            sites.set_startup(&sites::StartupIntent::Owned).unwrap();
            let state = launcher_state(&registry, &sites, port).unwrap();
            let reopen = sites.publication().unwrap().unwrap().request(None);
            reopen.validate().unwrap();
            let launch = serde_json::to_value(reopen).unwrap();
            // An App launcher loaded before tunnel support must still see its own startup selection.
            assert_eq!(state["startupMode"], "link");
            assert_eq!(state["publication"]["mode"], expected);
            assert_eq!(launch["mode"], expected);
            if expected == "tunnel" {
                assert_eq!(state["publication"]["tunnelServer"], launch["tunnelServer"]);
            } else {
                assert!(launch["tunnelServer"].is_null());
            }
            assert_eq!(serde_json::to_value(sites.saved_publication().unwrap().unwrap()).unwrap(), stored);
        }
    }

    #[test]
    fn launcher_origin_requires_a_live_external_site() {
        let directory = tempfile::tempdir().unwrap();
        let sites = sites::Sites::open(directory.path()).unwrap();
        let mut registry = Registry {
            approvals: BTreeMap::new(),
            hosts: BTreeMap::new(),
            local: None,
        };
        let saved = "https://saved.example";
        let live = "https://live.example";
        let port = 8787;
        for mode in ["local", "external"] {
            let record = serde_json::from_value(json!({"mode":mode,"publicOrigin":saved})).unwrap();
            sites.set_started(port.try_into().unwrap(), &record, None).unwrap();
            sites.set_startup(&sites::StartupIntent::None).unwrap();
            let state = launcher_state(&registry, &sites, port).unwrap();
            assert!(state.get("publicOrigin").is_none());
            assert_eq!(state["publication"]["publicOrigin"], saved);

            sites.set_startup(&sites::StartupIntent::Owned).unwrap();
            let state = launcher_state(&registry, &sites, port).unwrap();
            assert_eq!(state["startupMode"], mode);
            assert!(state.get("publicOrigin").is_none());
            assert_eq!(state["publication"]["publicOrigin"], saved);
        }

        for (mode, expected) in [(hosted::Mode::Link, None), (hosted::Mode::External, Some(live))] {
            registry.local = Some(LocalSite {
                origin: "http://127.0.0.1:8787".into(),
                domain: test_site("http://127.0.0.1:8787", live),
                mode,
                permission: Arc::new(Permission::new(Uuid::new_v4())),
                address: None,
            });
            let state = launcher_state(&registry, &sites, port).unwrap();
            assert_eq!(state["startupSite"], live);
            assert_eq!(state.get("publicOrigin").and_then(Value::as_str), expected);
        }
    }

    #[tokio::test]
    async fn owned_startup_requires_a_saved_publication_and_does_not_start_it() {
        let directory = tempfile::tempdir().unwrap();
        let sites = sites::Sites::open(directory.path()).unwrap();
        let app = Arc::new(fixture_app(directory.path(), 39731, sites));
        let choose = || startup(State(app.clone()), Json(serde_json::from_value(json!({"owned":true})).unwrap()));
        assert!(serde_json::from_value::<Startup>(json!({"owned":true,"site":""})).is_err());
        let (status, Json(state)) = choose().await.unwrap_err();
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(state["canStartOwned"], false);
        for (record, valid) in [
            (json!({"mode":"external"}), false),
            (json!({"mode":"external","publicOrigin":"https://saved.example"}), true),
        ] {
            let publication = serde_json::from_value(record).unwrap();
            app.sites.lock().await.set_started(8787u16.try_into().unwrap(), &publication, None).unwrap();
            if !valid {
                let (status, Json(state)) = choose().await.unwrap_err();
                assert_eq!(status, StatusCode::CONFLICT);
                assert_eq!(state["canStartOwned"], false);
                continue;
            }
            let Json(state) = choose().await.unwrap();
            assert_eq!(state["canStartOwned"], true);
            assert_eq!(state["startupMode"], "external");
            assert_eq!(state["startupSite"], "");
            assert!(state.get("publicOrigin").is_none());
            assert!(app.launch.lock().await.is_none());
            assert!(matches!(app.sites.lock().await.startup().unwrap(), sites::StartupIntent::Owned));
        }
    }

    #[tokio::test]
    async fn owned_startup_tracks_the_live_invitation_and_not_a_hostname() {
        let directory = tempfile::tempdir().unwrap();
        let old = "https://first.example";
        let fresh = "https://next.example";
        let external = "https://other.trycloudflare.com";
        let app = |invitation: &str| {
            let mut sites = sites::Sites::open(directory.path()).unwrap();
            let permission = Arc::new(Permission::new(Uuid::new_v4()));
            for site in [old, fresh, external] {
                sites.approve(site, true, false).unwrap();
            }
            let mut app = fixture_app(directory.path(), 39731, sites);
            app.registry.get_mut().local = Some(LocalSite {
                origin: "http://127.0.0.1:8787".into(),
                domain: test_site("http://127.0.0.1:8787", invitation),
                mode: hosted::Mode::Link,
                permission,
                address: None,
            });
            Arc::new(app)
        };
        let first = app(old);
        let saved = startup(State(first.clone()), Json(Startup::Site(old.into())))
            .await
            .unwrap()
            .0;
        assert_eq!(saved["startupSite"], old);
        assert_eq!(saved["startupMode"], "link");
        {
            let sites = first.sites.lock().await;
            let stored = serde_json::to_string(&sites.startup().unwrap()).unwrap();
            assert!(!stored.contains(old));
        }
        drop(first);
        let restarted = app(fresh);
        let state = launcher(State(restarted.clone())).await.unwrap().0;
        assert_eq!(state["startupSite"], fresh);
        // Revoking an obsolete grant cannot change the owned launch intention.
        let _ = approve(
            State(restarted.clone()),
            Json(Approval {
                site: old.into(),
                allowed: false,
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            launcher(State(restarted.clone())).await.unwrap().0["startupMode"],
            "link"
        );
        let saved = startup(
            State(restarted.clone()),
            Json(Startup::Site(external.into())),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(saved["startupSite"], external);
        assert!(saved["startupMode"].is_null());
        let _ = startup(
            State(restarted.clone()),
            Json(Startup::Site(fresh.into())),
        )
        .await
        .unwrap();
        let db = rusqlite::Connection::open(directory.path().join("app.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_revoke BEFORE UPDATE OF allowed ON app_site
             WHEN NEW.allowed = 0 BEGIN SELECT RAISE(ABORT, 'revoke failed'); END;",
        )
        .unwrap();
        let revoke = || {
            Json(Approval {
                site: fresh.into(),
                allowed: false,
            })
        };
        let error = approve(State(restarted.clone()), revoke())
            .await
            .unwrap_err();
        assert_eq!(error.0, StatusCode::INTERNAL_SERVER_ERROR);
        let permission = restarted
            .registry
            .lock()
            .await
            .permission(fresh)
            .unwrap()
            .clone();
        assert!(!*permission.revoked.borrow());
        let disk = sites::Sites::open(directory.path()).unwrap();
        assert!(disk.approved().unwrap().contains_key(fresh));
        assert!(matches!(
            disk.startup().unwrap(),
            sites::StartupIntent::Owned
        ));

        db.execute_batch("DROP TRIGGER reject_revoke").unwrap();
        let cleared = approve(State(restarted), revoke()).await.unwrap().0;
        assert!(*permission.revoked.borrow());
        assert!(!disk.approved().unwrap().contains_key(fresh));
        assert!(matches!(
            disk.startup().unwrap(),
            sites::StartupIntent::None
        ));
        assert_eq!(cleared["startupSite"], "");
        assert!(cleared["startupMode"].is_null());
    }

    #[test]
    fn capture_commit_only_carries_an_optional_control_opt_out() {
        let mut wire = json!({"id":"commit","type":"commit_prepared_capture",
            "publicationId":Uuid::new_v4(),"captureId":Uuid::new_v4()});
        for value in [None, Some(true), Some(false)] {
            if let Some(off) = value { wire["controlOff"] = json!(off); }
            let request = control_request(&wire.to_string()).unwrap().unwrap();
            assert!(matches!(request.operation, Operation::CommitPreparedCapture { control_off, .. }
                if control_off == value.unwrap_or(false)));
        }
        wire["controlOff"] = json!("true");
        assert!(control_request(&wire.to_string()).unwrap().is_err());
    }

    #[test]
    fn input_decision_accepts_current_and_earlier_shortcut_preferences() {
        let mut wire = json!({"id":"decision","type":"input_decide","publicationId":Uuid::new_v4(),
            "controllerSessionId":Uuid::new_v4(),"intent":Uuid::new_v4(),"allow":true});
        for key in [None, Some(8)] {
            if let Some(key) = key { wire["stopShortcut"] = json!(key); }
            let request = control_request(&wire.to_string()).unwrap().unwrap();
            assert!(matches!(request.operation, Operation::InputDecide { stop_shortcut, .. } if stop_shortcut == key));
        }
    }

    #[test]
    fn input_shortcut_keeps_the_selected_capture_identity_when_supplied() {
        let capture_id = Uuid::new_v4();
        let mut wire = json!({"id":"key","type":"input_shortcut","publicationId":Uuid::new_v4(),"key":9});
        for expected in [None, Some(capture_id)] {
            if let Some(id) = expected { wire["captureId"] = json!(id); }
            let request = control_request(&wire.to_string()).unwrap().unwrap();
            assert!(matches!(request.operation, Operation::InputShortcut { capture_id, .. } if capture_id == expected));
        }
    }

    #[test]
    fn input_policy_requires_the_selected_capture_identity() {
        let capture_id = Uuid::new_v4();
        let mut wire = json!({"id":"policy","type":"input_policy","publicationId":Uuid::new_v4(),"captureId":capture_id,"mode":"room"});
        assert!(matches!(
            serde_json::from_value::<Request>(wire.clone()).unwrap().operation,
            Operation::InputPolicy { capture_id: id, .. } if id == capture_id
        ));
        wire.as_object_mut().unwrap().remove("captureId");
        assert!(serde_json::from_value::<Request>(wire).is_err());
    }

    #[test]
    fn publication_audio_command_uses_its_publication_and_known_settings() {
        let publication = Uuid::new_v4();
        let mut wire = json!({"id":"audio","type":"capture_audio_settings","publicationId":publication,
            "captureId":Uuid::new_v4(),"settings":{"bitrate":128000,"gain":0,"extra":true}});
        let request = control_request(&wire.to_string()).unwrap().unwrap();
        let Operation::CaptureAudioSettings { publication_id, settings } = request.operation else { panic!() };
        assert_eq!(publication_id, publication);
        assert_eq!(settings, SourceAudioSettings { bitrate: 128000, gain: 0.0 });
        wire.as_object_mut().unwrap().remove("publicationId");
        assert!(control_request(&wire.to_string()).unwrap().is_err());
    }

    #[tokio::test]
    async fn disconnected_approval_retains_stopping_hosts_until_joined() {
        let directory = tempfile::tempdir().unwrap();
        let site = "https://site.test".to_owned();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut sites = sites::Sites::open(directory.path()).unwrap();
        let permission = Arc::new(Permission::new(sites.approve(&site, true, false).unwrap()));
        let first_key = (site.clone(), Uuid::from_u128(1), Uuid::from_u128(1));
        let second_key = (site.clone(), Uuid::from_u128(2), Uuid::from_u128(2));
        let (release, wait_release) = oneshot::channel();
        let (finished, wait_finished) = oneshot::channel();
        let (first_commands, mut first_receiver) = mpsc::channel(1);
        let (second_commands, _second_receiver) = mpsc::channel(1);
        let original_commands = second_commands.clone();
        let (first_stop, mut first_stopped) = watch::channel(false);
        let (second_stop, mut second_stopped) = watch::channel(false);
        let first = Host {
            preparation: watch::channel(Vec::new()).1,
            relay_capacity: watch::channel(None).1,
            credential: "credential".into(),
            commands: first_commands,
            ready: watch::channel(Some(Ok(Uuid::new_v4()))).1,
            stop: first_stop,
            task: host_task(tokio::spawn(async move {
                let _ = first_stopped.changed().await;
                Ok(())
            })),
        };
        let second = Host {
            preparation: watch::channel(Vec::new()).1,
            relay_capacity: watch::channel(None).1,
            credential: "credential".into(),
            commands: second_commands,
            ready: watch::channel(Some(Ok(Uuid::new_v4()))).1,
            stop: second_stop,
            task: host_task(tokio::spawn(async move {
                let _ = second_stopped.changed().await;
                let _ = wait_release.await;
                let _ = finished.send(());
                Ok(())
            })),
        };
        let mut app = fixture_app(directory.path(), address.port(), sites);
        app.registry.get_mut().approvals = BTreeMap::from([(site.clone(), permission.clone())]);
        app.registry.get_mut().hosts = BTreeMap::from([(first_key.clone(), first), (second_key.clone(), second)]);
        let app = Arc::new(app);
        // Observe the actual HTTP handler future being dropped, without replacing
        // its production approval/retirement work with a test implementation.
        let (entered, mut requests) = mpsc::channel(2);
        let router = Router::new()
            .route(
                "/api/app-launcher/site",
                post(move |state, change| {
                    let entered = entered.clone();
                    async move {
                        let (alive, ended) = oneshot::channel::<()>();
                        entered.send(ended).await.unwrap();
                        let _alive = alive;
                        approve(state, change).await
                    }
                }),
            )
            .route("/api/app-launcher", get(launcher))
            .with_state(app.clone());
        let (stop_http, stopped) = oneshot::channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await
        });
        let post = |allowed| {
            let body = json!({"site":site,"allowed":allowed}).to_string();
            format!("POST /api/app-launcher/site HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
        };
        let checks = std::panic::AssertUnwindSafe(async {
            let mut client = TcpStream::connect(address).await.unwrap();
            client.write_all(post(false).as_bytes()).await.unwrap();
            let dropped = timeout(IO_TIMEOUT, requests.recv()).await.unwrap().unwrap();
            assert!(
                timeout(IO_TIMEOUT, first_receiver.recv())
                    .await
                    .unwrap()
                    .is_none(),
                "the first completed host is removed before waiting for its sibling"
            );
            // The active revoke still owns its join, while unrelated launcher reads can proceed.
            let mut independent = TcpStream::connect(address).await.unwrap();
            independent.write_all(format!(
                "GET /api/app-launcher HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
            ).as_bytes()).await.unwrap();
            let mut state = String::new();
            timeout(IO_TIMEOUT, independent.read_to_string(&mut state)).await.unwrap().unwrap();
            assert!(state.starts_with("HTTP/1.1 200"));
            drop(client);
            assert!(
                timeout(IO_TIMEOUT, dropped).await.unwrap().is_err(),
                "closing TCP really cancelled the HTTP handler"
            );
            let mut reader = TcpStream::connect(address).await.unwrap();
            let get = format!(
                "GET /api/app-launcher HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
            );
            reader.write_all(get.as_bytes()).await.unwrap();
            let mut response = String::new();
            timeout(IO_TIMEOUT, reader.read_to_string(&mut response))
                .await
                .unwrap()
                .unwrap();
            assert!(response.starts_with("HTTP/1.1 200"));
            let retained = app.registry.lock().await.hosts.contains_key(&second_key);
            let revoked = *permission.revoked.borrow();
            let mut joining_stopped_host = true;
            if retained {
                let mut client = TcpStream::connect(address).await.unwrap();
                client.write_all(post(true).as_bytes()).await.unwrap();
                let mut response = String::new();
                timeout(IO_TIMEOUT, client.read_to_string(&mut response))
                    .await
                    .unwrap()
                    .unwrap();
                assert!(response.starts_with("HTTP/1.1 200"));
                let current = app.registry.lock().await.approvals[&site].clone();
                joining_stopped_host = {
                    let hello = app.hello(
                        &site,
                        &current,
                        second_key.1,
                        second_key.2,
                        "credential".into(),
                        "Test".into(),
                    );
                    tokio::pin!(hello);
                    futures_util::poll!(&mut hello).is_pending()
                };
                assert!(app.registry.lock().await.hosts[&second_key]
                    .commands
                    .same_channel(&original_commands));
            }
            (retained, revoked, joining_stopped_host)
        })
        .catch_unwind()
        .await;
        let _ = release.send(());
        let joined = timeout(IO_TIMEOUT, app.shutdown()).await;
        let finished = timeout(IO_TIMEOUT, wait_finished).await;
        let empty = app.registry.lock().await.hosts.is_empty();
        let _ = stop_http.send(());
        let closed = timeout(IO_TIMEOUT, server).await;
        joined.unwrap();
        finished.unwrap().unwrap();
        closed.unwrap().unwrap().unwrap();
        let (retained, revoked, joining_stopped_host) =
            checks.unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        println!("TCP handler cancelled; retained={retained}; reauthorization joins={joining_stopped_host}; hosts empty={empty}; HTTP server joined");
        assert!(revoked);
        assert!(
            retained,
            "HTTP cancellation must not discard the unfinished host join owner"
        );
        assert!(
            joining_stopped_host,
            "reauthorization must join the stopping host, not return its old commands"
        );
        assert!(empty);
    }

    #[tokio::test]
    async fn relay_capacity_watch_reaches_all_approved_pages_on_hello_and_update() {
        use std::collections::BTreeSet;
        use tokio_tungstenite::{connect_async, tungstenite::{client::IntoClientRequest, Message as WsMessage}};

        let directory = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let site = "https://friends.test".to_string();
        let permission = Arc::new(Permission::new(Uuid::new_v4()));
        let channel = Uuid::new_v4();
        let user = Uuid::new_v4();
        let endpoint = Uuid::new_v4();
        let peer = Uuid::new_v4();
        let initial = piik_native::session::RelayCapacityState {
            session_id: endpoint,
            relay_override: Some(2),
            seq: 1,
            min_valid_seq: 0,
            retained: Some([(endpoint, piik_core::forwarding::ForwardingKind::Voice, peer)].into()),
        };
        let (relay_tx, relay_rx) = watch::channel(Some(initial.clone()));
        let (commands, _receiver) = mpsc::channel(4);
        let (stop, mut stopped) = watch::channel(false);
        let host = Host {
            preparation: watch::channel(Vec::new()).1,
            relay_capacity: relay_rx,
            credential: "owned".into(),
            commands,
            ready: watch::channel(Some(Ok(endpoint))).1,
            stop: stop.clone(),
            task: host_task(tokio::spawn(async move {
                let _ = stopped.changed().await;
                Ok(())
            })),
        };
        let mut app = fixture_app(directory.path(), address.port(), sites::Sites::open(directory.path()).unwrap());
        let instance = permission.diagnostic_instance;
        app.registry.get_mut().approvals = BTreeMap::from([(site.clone(), permission)]);
        app.registry.get_mut().hosts = BTreeMap::from([((site.clone(), channel, user), host)]);
        let app = Arc::new(app);
        let server_app = app.clone();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route("/rooms", get(upgrade)).with_state(server_app),
            )
            .await
            .unwrap();
        });
        let mut request = format!("ws://{address}/rooms").into_client_request().unwrap();
        request.headers_mut().insert("Origin", site.parse().unwrap());
        request.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            format!("piik-channel-rooms.{}", app.token).parse().unwrap(),
        );

        async fn next_json(
            ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
        ) -> Value {
            let text = timeout(IO_TIMEOUT, ws.next()).await.unwrap().unwrap().unwrap().into_text().unwrap();
            serde_json::from_str::<Value>(&text).unwrap()
        }
        let connect_tab = || async {
            let (mut ws, _) = connect_async(request.clone()).await.unwrap();
            let hello = json!({"id":"hello","type":"hello","channelId":channel,"userId":user,"credential":"owned","name":"Owner"});
            ws.send(WsMessage::Text(hello.to_string().into())).await.unwrap();
            assert_eq!(next_json(&mut ws).await, json!({"id":"hello","result":{"sessionId":endpoint,"diagnosticInstance":instance}}));
            assert_eq!(next_json(&mut ws).await, json!({"type":"native_preparation","attempts":[]}));
            assert_eq!(next_json(&mut ws).await, ControlEvent::RelayCapacity(initial.clone()).into_value());
            ws
        };
        let mut tab_a = connect_tab().await;
        let mut tab_b = connect_tab().await;

        let updated = piik_native::session::RelayCapacityState {
            session_id: endpoint,
            relay_override: Some(0),
            seq: 2,
            min_valid_seq: 2,
            retained: Some(BTreeSet::new()),
        };
        relay_tx.send_replace(Some(updated.clone()));
        let expected = ControlEvent::RelayCapacity(updated).into_value();
        for tab in [&mut tab_a, &mut tab_b] {
            let frame = timeout(IO_TIMEOUT, tab.next()).await.unwrap().unwrap().unwrap().into_text().unwrap();
            assert_eq!(serde_json::from_str::<Value>(&frame).unwrap(), expected);
        }
        tab_a.close(None).await.unwrap();
        tab_b.close(None).await.unwrap();
        stop.send_replace(true);
        server.abort();
    }

    #[tokio::test]
    async fn default_profile_persists_in_launcher_and_requires_approved_bearer_on_loopback() {
        let directory = tempfile::tempdir().unwrap();
        let assets = directory.path().join("web");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join("index.html"), "launcher").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (ready, entry) = oneshot::channel();
        let (stop, stopped) = oneshot::channel();
        let service = tokio::spawn(serve(
            listener,
            Config {
                data_root: directory.path().into(),
                assets,
                open_browser: false,
                terminal_notice: None,
                page_player: None,
                website_permission_reset: None,
                window_navigation: None,
                cloudflared: PathBuf::new(),
                ice_servers: vec![],
            },
            async { let _ = stopped.await; },
            Some(ready),
        ));
        timeout(IO_TIMEOUT, entry).await.unwrap().unwrap();
        let client = reqwest::Client::builder().timeout(IO_TIMEOUT).build().unwrap();
        let remote = "https://friends.example";
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

        let json_body = |response: reqwest::Response| async move {
            serde_json::from_str::<Value>(&response.text().await.unwrap()).unwrap()
        };

        // Initial default profile is empty in launcher state.
        let initial = json_body(
            client
                .get(format!("{origin}/api/app-launcher"))
                .header("Sec-Fetch-Site", "same-origin")
                .send()
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(initial["defaultProfile"], json!({"name": "", "avatar": null}));

        // Foreign origins cannot read or write launcher profile management.
        assert_eq!(
            client.post(format!("{origin}/api/app-launcher/profile"))
                .header("Origin", remote)
                .header("Content-Type", "application/json")
                .body(json!({"name": "Mallory"}).to_string())
                .send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        // Invalid name / image rejected with 400.
        assert_eq!(
            client.post(format!("{origin}/api/app-launcher/profile"))
                .header("Origin", &origin)
                .header("Content-Type", "application/json")
                .body(json!({"name": "a".repeat(piik_core::MEMBER_NAME_UTF16_LIMIT + 1)}).to_string())
                .send().await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            client.post(format!("{origin}/api/app-launcher/profile"))
                .header("Origin", &origin)
                .header("Content-Type", "application/json")
                .body(json!({"avatar": "https://evil.example/a.png"}).to_string())
                .send().await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );

        // Launcher saves name + avatar; partial update preserves untouched field; null clears avatar.
        let saved = json_body(
            client.post(format!("{origin}/api/app-launcher/profile"))
                .header("Origin", &origin)
                .header("Content-Type", "application/json")
                .body(json!({"name": "  Ada  ", "avatar": png}).to_string())
                .send().await.unwrap(),
        ).await;
        assert_eq!(saved, json!({"profile": {"name": "Ada", "avatar": png}}));
        let renamed = json_body(
            client.post(format!("{origin}/api/app-launcher/profile"))
                .header("Origin", &origin)
                .header("Content-Type", "application/json")
                .body(json!({"name": "Ada Lovelace"}).to_string())
                .send().await.unwrap(),
        ).await;
        assert_eq!(renamed, json!({"profile": {"name": "Ada Lovelace", "avatar": png}}));

        // Discovery and health never expose profile data.
        let disc = json_body(client.get(format!("{origin}/connect-discovery")).header("Origin", remote).send().await.unwrap()).await;
        assert!(disc.get("defaultProfile").is_none() && disc.get("profile").is_none());

        // Unapproved origin gets 403 on /profile.
        assert_eq!(
            client.get(format!("{origin}/profile")).header("Origin", remote).send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        // Approve remote origin via launcher; /health returns token without profile data.
        assert_eq!(
            client.post(format!("{origin}/api/app-launcher/site"))
                .header("Origin", &origin)
                .header("Content-Type", "application/json")
                .body(json!({"site": remote, "allowed": true}).to_string())
                .send().await.unwrap().status(),
            StatusCode::OK
        );
        let health_body = json_body(client.get(format!("{origin}/health")).header("Origin", remote).send().await.unwrap()).await;
        assert!(health_body.get("defaultProfile").is_none() && health_body.get("profile").is_none());
        let token = health_body["token"].as_str().unwrap().to_owned();

        // Preflight OPTIONS for approved origin advertises Authorization header.
        let preflight = client.request(reqwest::Method::OPTIONS, format!("{origin}/profile"))
            .header("Origin", remote)
            .send().await.unwrap();
        assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
        assert_eq!(preflight.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], remote);
        assert_eq!(preflight.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS], "Authorization");

        // Approved origin without Bearer or with wrong Bearer gets 403; with valid Bearer gets 200.
        assert_eq!(
            client.get(format!("{origin}/profile")).header("Origin", remote).send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            client.get(format!("{origin}/profile"))
                .header("Origin", remote)
                .header("Authorization", "Bearer wrong-token")
                .send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        let fetched = json_body(
            client.get(format!("{origin}/profile"))
                .header("Origin", remote)
                .header("Authorization", format!("Bearer {token}"))
                .send().await.unwrap(),
        ).await;
        assert_eq!(fetched, json!({"name": "Ada Lovelace", "avatar": png}));

        // Clearing avatar persists null in app.sqlite.
        let cleared = json_body(
            client.post(format!("{origin}/api/app-launcher/profile"))
                .header("Origin", &origin)
                .header("Content-Type", "application/json")
                .body(json!({"avatar": null}).to_string())
                .send().await.unwrap(),
        ).await;
        assert_eq!(cleared, json!({"profile": {"name": "Ada Lovelace", "avatar": null}}));
        let sites = sites::Sites::open(directory.path()).unwrap();
        assert_eq!(sites.default_profile().unwrap(), sites::DefaultProfile { name: "Ada Lovelace".into(), avatar: None });

        let _ = stop.send(());
        timeout(IO_TIMEOUT, service).await.unwrap().unwrap().unwrap();
    }

    #[tokio::test]
    async fn open_window_waits_for_a_slow_external_marker_before_granting_access() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let directory = tempfile::tempdir().unwrap();
        let sites = sites::Sites::open(directory.path()).unwrap();
        let app = Arc::new(fixture_app(directory.path(), 39799, sites));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (arrived, mut checks) = mpsc::unbounded_channel();
        let site = tokio::spawn(async move {
            let routes = Router::new().route("/healthz", get(move || {
                let (release, wait) = oneshot::channel();
                let (finish, body) = oneshot::channel::<()>();
                arrived.send((release, finish)).unwrap();
                async move {
                    let status = wait.await.unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
                    let marker = futures_util::stream::once(async move {
                        body.await.map(|()| crate::domain::HEALTH_MARKER)
                    });
                    (status, axum::body::Body::from_stream(marker))
                }
            }));
            axum::serve(listener, routes).await.unwrap();
        });
        let bookmark = tokio::spawn(save_bookmark(State(app.clone()), Json(SaveBookmark {
            id: None, origin: origin.clone(), name: "Slow".into(), route: SiteRoute::default(),
        })));
        let (_release, _finish) = timeout(IO_TIMEOUT, checks.recv()).await.unwrap().unwrap();
        tokio::time::pause();
        tokio::time::advance(IO_TIMEOUT + Duration::from_secs(1)).await;
        let (status, Json(body)) = timeout(Duration::from_secs(1), bookmark).await.unwrap().unwrap().unwrap_err();
        tokio::time::resume();
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["reason"], "timeout");
        assert!(!app.sites.lock().await.bookmarks().unwrap().iter().any(|entry| entry.origin == origin));

        let open = |observation| tokio::spawn(open_window(
            State(app.clone()),
            Extension(observation),
            Json(OpenWindow { url: origin.clone(), route: SiteRoute::default() }),
        ));
        for (status, reason) in [
            (Some(StatusCode::TOO_MANY_REQUESTS), "service_unavailable"),
            (Some(StatusCode::BAD_GATEWAY), "service_unavailable"),
            (None, "timeout"),
        ] {
            let request = open(Arc::new(LauncherOpenObservation::new()));
            let (release, _finish) = timeout(IO_TIMEOUT, checks.recv()).await.unwrap().unwrap();
            if let Some(status) = status {
                release.send(status).unwrap();
            } else {
                tokio::time::pause();
                tokio::time::advance(EXTERNAL_OPEN_TIMEOUT + Duration::from_secs(1)).await;
                tokio::time::resume();
            }
            let (status, Json(body)) = request.await.unwrap().unwrap_err();
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(body, json!({"detail":"site_unavailable","reason":reason}));
            assert!(app.registry.lock().await.permission(&origin).is_none());
        }
        let observation = Arc::new(LauncherOpenObservation::new());
        let request = open(observation.clone());
        let (release, finish) = timeout(IO_TIMEOUT, checks.recv()).await.unwrap().unwrap();
        tokio::time::pause();
        tokio::time::advance(IO_TIMEOUT + Duration::from_secs(1)).await;
        tokio::time::resume();
        assert!(app.registry.lock().await.permission(&origin).is_none());
        release.send(StatusCode::OK).unwrap();
        timeout(IO_TIMEOUT, async {
            while observation.milestones.lock().unwrap().probe_headers_ms.is_none() {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        tokio::time::pause();
        tokio::time::advance(IO_TIMEOUT + Duration::from_secs(1)).await;
        tokio::time::resume();
        assert!(!request.is_finished());
        assert!(app.registry.lock().await.permission(&origin).is_none());
        finish.send(()).unwrap();
        assert_eq!(request.await.unwrap().unwrap().0, json!({"opened":false}));
        assert!(app.registry.lock().await.permission(&origin).is_some());
        site.abort();
        let _ = site.await;
    }

    #[tokio::test]
    async fn open_window_rechecks_the_marker_for_an_approved_external_origin() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Mutex as StdMutex,
        };
        let directory = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let marker_available = Arc::new(AtomicBool::new(true));
        let routes = Router::new().route(
            "/healthz",
            get({
                let marker_available = marker_available.clone();
                move || {
                    let marker_available = marker_available.clone();
                    async move {
                        if marker_available.load(Ordering::Relaxed) {
                            crate::domain::HEALTH_MARKER
                        } else {
                            "Temporary address expired"
                        }
                    }
                }
            }),
        );
        let site = tokio::spawn(async move {
            axum::serve(listener, routes).await.unwrap();
        });
        let navigations = Arc::new(StdMutex::new(Vec::new()));
        let sites = sites::Sites::open(directory.path()).unwrap();
        let mut app = fixture_app(directory.path(), 39799, sites);
        app.config.window_navigation = Some(WindowNavigation::new({
            let navigations = navigations.clone();
            move |url, visit, reply| {
                assert!(!visit.local);
                assert!(visit.entry.is_none());
                navigations.lock().unwrap().push(url);
                let _ = reply.send(Ok(()));
                true
            }
        }));
        let app = Arc::new(app);
        let address = format!("{origin}/#room=one");
        let open = |url, observation| {
            open_window(
                State(app.clone()),
                Extension(observation),
                Json(OpenWindow { url, route: SiteRoute::default() }),
            )
        };
        let first = Arc::new(LauncherOpenObservation::new());
        assert_eq!(
            open(address.clone(), first.clone()).await.unwrap().0,
            json!({"opened": true})
        );
        assert!(first.milestones.lock().unwrap().verified_ms.is_some());
        assert!(app.sites.lock().await.approved().unwrap().contains_key(&origin));

        marker_available.store(false, Ordering::Relaxed);
        let second = Arc::new(LauncherOpenObservation::new());
        let error = open(format!("{origin}/#room=two"), second.clone()).await.unwrap_err();
        assert_eq!(error.0, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(error.1 .0["detail"], "not_piik_site");
        assert_eq!(*navigations.lock().unwrap(), vec![address]);
        {
            let milestones = second.milestones.lock().unwrap();
            assert!(milestones.probe_send_ms.is_some());
            assert!(milestones.dispatched_ms.is_none());
        }
        site.abort();
        let _ = site.await;
    }

    #[tokio::test]
    async fn cancelled_approve_still_converges_durable_and_live_permissions_and_hosts() {
        let directory = tempfile::tempdir().unwrap();
        let revoked_site = "https://revoked-after-cancel.example";
        let granted_site = "https://granted-after-cancel.example";

        let mut sites = sites::Sites::open(directory.path()).unwrap();
        sites.approve(revoked_site, true, false).unwrap();
        let app = Arc::new(fixture_app(directory.path(), 39812, sites));

        // Seed trusted TLS leaf and an active host for `revoked_site`.
        let rcgen::CertifiedKey { cert, .. } =
            rcgen::generate_simple_self_signed(vec!["revoked-after-cancel.example".into()])
                .unwrap();
        let leaf = cert.der().clone();
        app.trust.remember(revoked_site, leaf.clone());
        assert!(app.trust.matches(revoked_site, leaf.as_ref()));

        let permission = app
            .registry
            .lock()
            .await
            .permission(revoked_site)
            .unwrap()
            .clone();
        let (commands, _rx) = mpsc::channel(1);
        let (_ready_tx, ready_rx) = watch::channel(None);
        let (stop_tx, mut stop_rx) = watch::channel(false);
        let (host_exited_tx, host_exited_rx) = oneshot::channel::<()>();
        let host_join = tokio::spawn(async move {
            crate::web::wait_flag(&mut stop_rx).await;
            let _ = host_exited_tx.send(());
            Ok(())
        });
        let host_key = (revoked_site.to_owned(), Uuid::new_v4(), Uuid::new_v4());
        app.registry.lock().await.hosts.insert(
            host_key.clone(),
            Host {
                preparation: watch::channel(Vec::new()).1,
                relay_capacity: watch::channel(None).1,
                credential: "cred".into(),
                commands,
                ready: ready_rx,
                stop: stop_tx,
                task: host_task(host_join),
            },
        );

        // 1. Block app.sqlite with a real SQLite write lock (`BEGIN IMMEDIATE`), start revoke,
        // cancel the HTTP caller while `spawn_blocking` waits on the write lock, then release.
        let db_path = directory.path().join("app.sqlite");
        let blocker = rusqlite::Connection::open(&db_path).unwrap();
        blocker.execute_batch("BEGIN IMMEDIATE;").unwrap();

        let revoke_app = app.clone();
        let revoke_handler = tokio::spawn(approve(
            State(revoke_app),
            Json(Approval {
                site: revoked_site.into(),
                allowed: false,
            }),
        ));
        // Wait until the tracked permission task holds `app.sites` and enters `spawn_blocking`.
        timeout(IO_TIMEOUT, async {
            while app.sites.try_lock().is_ok() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("revoke task must acquire sites lock");
        revoke_handler.abort();
        let _ = revoke_handler.await;

        blocker.execute_batch("ROLLBACK;").unwrap();
        drop(blocker);

        // Acquiring `app.sites` after the tracked task guarantees its full convergence completed.
        timeout(IO_TIMEOUT, host_exited_rx)
            .await
            .expect("host task must be stopped even after caller disconnect")
            .unwrap();
        let _guard = timeout(IO_TIMEOUT, app.sites.lock())
            .await
            .expect("revoke task must release sites lock after convergence");
        drop(_guard);
        timeout(IO_TIMEOUT, async {
            while app.registry.lock().await.hosts.contains_key(&host_key) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("tracked revoke task must finish joining and removing stopped host");

        assert!(*permission.revoked.borrow(), "permission must be marked revoked");
        assert!(
            !app.trust.matches(revoked_site, leaf.as_ref()),
            "trusted cert must be forgotten after cancelled revoke commits"
        );
        {
            let registry = app.registry.lock().await;
            assert!(registry.permission(revoked_site).is_none());
            assert!(!registry.hosts.contains_key(&host_key));
        }
        assert!(
            !sites::Sites::open(directory.path())
                .unwrap()
                .approved()
                .unwrap()
                .contains_key(revoked_site),
            "reopened app.sqlite must persist revocation"
        );

        // 2. Mirror case: cancel caller while `grant_site` waits on a real SQLite write lock.
        let blocker = rusqlite::Connection::open(&db_path).unwrap();
        blocker.execute_batch("BEGIN IMMEDIATE;").unwrap();

        let grant_app = app.clone();
        let grant_handler = tokio::spawn(approve(
            State(grant_app),
            Json(Approval {
                site: granted_site.into(),
                allowed: true,
            }),
        ));
        timeout(IO_TIMEOUT, async {
            while app.sites.try_lock().is_ok() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("grant task must acquire sites lock");
        grant_handler.abort();
        let _ = grant_handler.await;

        blocker.execute_batch("ROLLBACK;").unwrap();
        drop(blocker);

        let _guard = timeout(IO_TIMEOUT, app.sites.lock())
            .await
            .expect("grant task must release sites lock after convergence");
        drop(_guard);

        assert!(
            app.registry.lock().await.permission(granted_site).is_some(),
            "in-memory registry must converge with durable grant after caller cancel"
        );
        assert!(
            sites::Sites::open(directory.path())
                .unwrap()
                .approved()
                .unwrap()
                .contains_key(granted_site),
            "reopened app.sqlite must persist grant"
        );

        app.shutdown().await;
    }

    #[tokio::test]
    async fn queued_cancelled_grant_and_shutdown_in_flight_http_request_do_not_commit() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let directory = tempfile::tempdir().unwrap();
        let site_a = "https://queued-cancel.example";
        let site_b = "https://shutdown-inflight.example";

        let sites = sites::Sites::open(directory.path()).unwrap();
        let app = Arc::new(fixture_app(directory.path(), 39813, sites));

        // 1. Caller A queues on `app.sites`, disconnects before acquiring `sites`, then B
        // grants and revokes `site_a`. No ghost task from A may re-grant `site_a`.
        let hold = app.sites.clone().lock_owned().await;
        let a_app = app.clone();
        let a_task = tokio::spawn(approve(
            State(a_app),
            Json(Approval {
                site: site_a.into(),
                allowed: true,
            }),
        ));
        tokio::task::yield_now().await;
        assert!(app.permission_tasks.is_empty(), "queued caller must not spawn before acquiring sites");
        a_task.abort();
        let _ = a_task.await;
        drop(hold);

        let _ = approve(
            State(app.clone()),
            Json(Approval {
                site: site_a.into(),
                allowed: true,
            }),
        )
        .await
        .unwrap();
        let _ = approve(
            State(app.clone()),
            Json(Approval {
                site: site_a.into(),
                allowed: false,
            }),
        )
        .await
        .unwrap();
        assert!(app.registry.lock().await.permission(site_a).is_none());
        assert!(
            !sites::Sites::open(directory.path())
                .unwrap()
                .approved()
                .unwrap()
                .contains_key(site_a)
        );

        // 1b. A superseded caller whose `still_valid` turns false while queued on `sites`
        // must return Ok(false) without spawning or committing a stale grant.
        let still_current = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let hold = app.sites.clone().lock_owned().await;
        let superseded_app = app.clone();
        let flag = still_current.clone();
        let superseded_task = tokio::spawn(async move {
            superseded_app
                .grant_site_if(site_a, move || flag.load(std::sync::atomic::Ordering::Acquire))
                .await
        });
        tokio::task::yield_now().await;
        still_current.store(false, std::sync::atomic::Ordering::Release);
        drop(hold);
        assert_eq!(timeout(IO_TIMEOUT, superseded_task).await.unwrap().unwrap().unwrap(), false);
        assert!(app.permission_tasks.is_empty());
        assert!(app.registry.lock().await.permission(site_a).is_none());
        assert!(
            !sites::Sites::open(directory.path())
                .unwrap()
                .approved()
                .unwrap()
                .contains_key(site_a)
        );

        // 2. An HTTP `POST /api/app-launcher/site` still in-flight inside `serve_http` when
        // `App::shutdown` runs must be sealed by the `closing` + `sites` barrier and never
        // spawn after `permission_tasks` closes.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (arrived_tx, arrived_rx) = oneshot::channel::<()>();
        let arrived_tx = Arc::new(std::sync::Mutex::new(Some(arrived_tx)));
        let router = Router::new()
            .route(
                "/api/app-launcher/site",
                post(move |state: State<Arc<App>>, body: Json<Approval>| {
                    let arrived_tx = arrived_tx.clone();
                    async move {
                        if let Some(tx) = arrived_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        approve(state, body).await
                    }
                }),
            )
            .with_state(app.clone());
        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let shutdown_app = app.clone();
        let server = tokio::spawn(crate::web::serve_http(
            listener,
            router,
            crate::web::HttpEntry::App,
            async move {
                let _ = stop_rx.await;
                shutdown_app.shutdown().await;
            },
        ));

        let hold = app.sites.clone().lock_owned().await;
        let client_task = tokio::spawn(async move {
            let client = reqwest::Client::builder().timeout(IO_TIMEOUT).build().unwrap();
            client
                .post(format!("http://{address}/api/app-launcher/site"))
                .header("Content-Type", "application/json")
                .body(json!({"site": site_b, "allowed": true}).to_string())
                .send()
                .await
                .unwrap()
                .status()
        });
        // Wait deterministically for the HTTP handler to enter `approve` before signalling
        // shutdown, then release `hold` once `shutdown` has raised `closing`.
        timeout(IO_TIMEOUT, arrived_rx).await.unwrap().unwrap();
        tokio::task::yield_now().await;
        let _ = stop_tx.send(());
        timeout(IO_TIMEOUT, async {
            while !*app.closing.borrow() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("shutdown must set closing flag");
        drop(hold);

        let status = timeout(IO_TIMEOUT, client_task).await.unwrap().unwrap();
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        timeout(IO_TIMEOUT, server).await.unwrap().unwrap().unwrap();
        assert!(app.permission_tasks.is_empty());
        assert!(app.registry.lock().await.permission(site_b).is_none());
        assert!(
            !sites::Sites::open(directory.path())
                .unwrap()
                .approved()
                .unwrap()
                .contains_key(site_b)
        );
    }

    #[tokio::test]
    async fn startup_serializes_under_sites_lock_so_revoke_cannot_be_overwritten() {
        let directory = tempfile::tempdir().unwrap();
        let invitation = "https://owned-invite.example";
        let mut sites = sites::Sites::open(directory.path()).unwrap();
        sites.approve(invitation, true, true).unwrap();
        let mut app = fixture_app(directory.path(), 39814, sites);
        let permission = Arc::new(Permission::new(Uuid::new_v4()));
        app.registry
            .get_mut()
            .approvals
            .insert(invitation.into(), permission.clone());
        app.registry.get_mut().local = Some(LocalSite {
            origin: "http://127.0.0.1:41234".into(),
            domain: test_site("http://127.0.0.1:41234", invitation),
            mode: hosted::Mode::Link,
            permission,
            address: None,
        });
        let app = Arc::new(app);

        // Hold `sites` to serialize a concurrent `startup(Site(invitation))` (which resolves to
        // `StartupIntent::Owned`) behind a revoke of `invitation`: once the revoke commits under
        // `sites -> registry`, the queued `startup` must see `invitation` revoked and return
        // CONFLICT instead of writing stale `StartupIntent::Owned`.
        let mut hold = app.sites.clone().lock_owned().await;
        let startup_app = app.clone();
        let startup_task = tokio::spawn(startup(
            State(startup_app),
            Json(Startup::Site(invitation.into())),
        ));
        tokio::task::yield_now().await;
        hold.approve(invitation, false, true).unwrap();
        app.registry.lock().await.approvals.remove(invitation);
        drop(hold);

        let result = timeout(IO_TIMEOUT, startup_task).await.unwrap().unwrap();
        let err = result.err().expect("revoked owned site must not be written as startup");
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert!(matches!(
            sites::Sites::open(directory.path()).unwrap().startup().unwrap(),
            sites::StartupIntent::None
        ));
    }
}

#[cfg(all(test, feature = "capture"))]
mod tests {
    use super::*;

    #[test]
    fn voice_shortcut_wire_requires_explicit_slots_and_strict_bindings() {
        let valid = r#"{"id":"1","type":"voice_shortcuts","enabled":true,"microphone":null,"listening":{"key":"F10","ctrl":true,"alt":false,"shift":true,"meta":false}}"#;
        assert!(matches!(
            serde_json::from_str::<Request>(valid).unwrap().operation,
            Operation::VoiceShortcuts(_)
        ));
        for invalid in [
            valid.replace(r#""microphone":null,"#, ""),
            valid.replace(r#""meta":false"#, r#""meta":"false""#),
            valid.replace(r#""meta":false"#, r#""meta":false,"meta":true"#),
        ] {
            assert!(serde_json::from_str::<Request>(&invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn external_candidate_failure_preserves_the_active_source_projection() {
        let publication = Uuid::new_v4();
        let active = (Uuid::new_v4(), Uuid::new_v4());
        let event = json!(external_input_event(
            publication,
            Some(active),
            None,
            false,
            Some("external_input_failed"),
            None,
        ));
        assert_eq!(event["state"], "live");
        assert_eq!(event["captureId"], json!(active.0));
        assert_eq!(event["sessionId"], json!(active.1));
        assert_eq!(event["error"], "external_input_failed");
        assert_eq!(
            json!(external_input_event(
                publication,
                None,
                None,
                false,
                None,
                None
            ))["state"],
            "waiting"
        );
        for (reason, expected) in [
            (
                "external_video_format_unsupported",
                "external_video_format_unsupported",
            ),
            ("external_video_offer_unsupported", "external_video_offer_unsupported"),
            ("private decoder detail", "external_input_failed"),
        ] {
            let failed = json!(external_input_event(
                publication,
                None,
                None,
                false,
                Some(reason),
                None
            ));
            assert_eq!(failed["state"], "error");
            assert_eq!(failed["error"], expected);
        }
        let closed =
            json!(external_input_event(publication, Some(active), None, true, None, None));
        assert_eq!(closed["state"], "closed");
        assert!(closed.get("captureId").is_none());
    }

    #[test]
    fn external_format_detail_describes_failed_candidate_without_changing_incumbent() {
        let publication = Uuid::new_v4();
        let active = (Uuid::new_v4(), Uuid::new_v4());
        let format = Some(piik_native::peer::UnsupportedVideoFormat {
            codec: "h264", profile_idc: 110, constraint_flags: 0, level_idc: 52,
        });
        let event = json!(external_input_event(
            publication,
            Some(active),
            None,
            false,
            Some("external_video_format_unsupported"),
            format,
        ));
        assert_eq!(event["state"], "live");
        assert_eq!(event["captureId"], json!(active.0));
        assert_eq!(event["unsupportedVideoFormat"], json!({"codec":"h264","profileIdc":110,"constraintFlags":0,"levelIdc":52}));
        let unrelated = json!(external_input_event(
            publication,
            None,
            None,
            false,
            Some("private decoder detail"),
            format,
        ));
        assert_eq!(unrelated["error"], "external_input_failed");
        assert!(unrelated.get("unsupportedVideoFormat").is_none());
    }

    #[tokio::test]
    async fn capture_settings_response_waits_for_the_native_room_reply() {
        let scope = piik_native::peer::CaptureScope {
            publication_id: Uuid::new_v4(),
            room_id: "room".into(),
            binding_id: Uuid::new_v4(),
        };
        let producer = Uuid::new_v4();
        let ceiling = Settings {
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
            width: 1280,
            height: 720,
            fps: 24,
            bitrate: 2_500_000,
        }
        .into();
        for acknowledgement in [Ok(()), Err("room_rejected".to_owned())] {
            let (commands, mut requests) = mpsc::channel(1);
            let update =
                captures::publish_capture_settings(&commands, scope.clone(), producer, ceiling);
            tokio::pin!(update);
            let request = tokio::select! {
                request = requests.recv() => request.unwrap(),
                result = &mut update => panic!("App replied before Native authority: {result:?}"),
            };
            let HostCommand::PublishCaptureSettings(request) = request else {
                panic!("ceiling command")
            };
            assert_eq!(request.scope.publication_id, scope.publication_id);
            assert_eq!(request.scope.binding_id, scope.binding_id);
            assert_eq!(request.capture_id, producer);
            assert_eq!(request.settings, ceiling);
            assert!(futures_util::poll!(&mut update).is_pending());
            request.result.send(acknowledgement.clone()).unwrap();
            assert_eq!(
                update.await.map_err(|error| error.to_string()),
                acknowledgement
            );
        }
    }
}
#[cfg(test)]
mod page_contract_tests {
    use super::*;
    #[test]
    fn relay_capacity_app_operation_keeps_read_and_set_scopes_explicit() {
        let read: Request = serde_json::from_value(
            json!({"id":"read","type":"relay_capacity","action":"read"}),
        )
        .unwrap();
        assert!(matches!(
            read.operation,
            Operation::RelayCapacity(
                piik_native::session::RelayCapacityRequest::Read { .. }
            )
        ));
        let mut set = json!({"id":"set","type":"relay_capacity","action":"set","sessionId":Uuid::new_v4(),"capacity":null});
        assert!(serde_json::from_value::<Request>(set.clone()).is_ok());
        set.as_object_mut().unwrap().remove("sessionId");
        assert!(matches!(
            control_request(&set.to_string()).unwrap(),
            Err(reply) if reply == json!({"id":"set","error":"invalid_request"})
        ));
    }
    #[test]
    fn page_commands_share_the_authorized_app_envelope() {
        let id = Uuid::new_v4();
        let request = control_request(&json!({"id":"request","type":"page_prepare","pageId":id,"url":"https://example.com/watch"}).to_string()).unwrap().unwrap();
        assert!(
            matches!(request.operation,Operation::Page(page::Operation::PagePrepare{page_id,..}) if page_id==id)
        );
        let candidate = Uuid::new_v4();
        let command = json!({"id":"request","type":"page_patch_candidate","pageId":id,"candidateId":candidate,"originalPage":true,"extra":true,
            "patch":{"position":1.5,"paused":true,"rate":1.25,"cookie":"extra"}});
        let request = control_request(&command.to_string()).unwrap().unwrap();
        let Operation::Page(page::Operation::PagePatchCandidate { page_id, candidate_id, original_page: true, patch }) = request.operation else { panic!() };
        assert_eq!((page_id, candidate_id), (id, candidate));
        assert_eq!(serde_json::to_value(patch).unwrap(), json!({"position":1.5,"paused":true,"rate":1.25}));
    }
}

#[cfg(test)]
#[test]
#[deny(unreachable_patterns)]
fn actual_browser_mpd_commands_deserialize_at_app_boundary() {
    use page::ResourceRequest;

    let fixtures: Vec<Value> =
        serde_json::from_str(include_str!("app_page/mpd_request_fixture.json")).unwrap();
    for fixture in &fixtures {
        let command = &fixture["command"];
        if command["type"] == "page_media_resource" {
            assert!(matches!(
                fixture["name"].as_str(),
                Some("inspect" | "cancel-inspect")
            ));
            continue;
        }
        assert_eq!(command["type"], "page_media_prepare_mpd");
        let parsed = control_request(&command.to_string()).unwrap().unwrap();
        assert!(matches!(
            parsed.operation,
            Operation::Page(page::Operation::PageMediaPrepareMpd { automatic, .. })
                if automatic == (fixture["name"] == "prepare-automatic")
        ));
    }

    let resource_fixture = |name: &str| {
        fixtures
            .iter()
            .find(|fixture| fixture["name"] == name)
            .unwrap()["command"]
            .clone()
    };
    let page_id = Uuid::from_u128(1);
    let read_id = Uuid::from_u128(2);
    let read = json!({"id":"read","type":"page_media_resource","action":"read",
        "pageId":page_id,"readId":read_id,"sourceId":Uuid::from_u128(3),
        "resourceId":Uuid::from_u128(4),"offset":0,"length":1});
    let metadata = json!({"id":"metadata","type":"page_media_resource","action":"read_metadata",
        "pageId":page_id,"readId":read_id,"choiceId":Uuid::from_u128(5),"offset":0,"length":1});

    // Keep the exhaustive match and the samples in the same declaration.
    macro_rules! check_resource_requests {
        ($($command:expr => $resource:pat),+ $(,)?) => {{
            let _require_sample_for_each_variant = |request: &ResourceRequest| match request {
                $($resource => (),)+
                ResourceRequest::Unknown => (),
            };
            $(
                let command = $command;
                let parsed = control_request(&command.to_string()).unwrap().unwrap();
                assert_eq!(parsed.id, command["id"].as_str().unwrap());
                assert!(
                    matches!(parsed.operation, Operation::Page(page::Operation::PageMediaResource($resource))),
                    "unexpected resource variant for {}", command["action"]
                );
            )+
        }};
    }
    check_resource_requests! {
        resource_fixture("inspect") => ResourceRequest::InspectMpd { .. },
        metadata => ResourceRequest::ReadMetadata { .. },
        read.clone() => ResourceRequest::Read { .. },
        resource_fixture("cancel-inspect") => ResourceRequest::Cancel { .. },
    }

    let mut unknown = read.clone();
    unknown["action"] = json!("future_resource_action");
    let parsed = control_request(&unknown.to_string()).unwrap().unwrap();
    assert_eq!(parsed.id, "read");
    assert!(matches!(parsed.operation, Operation::Unknown));

    let mut missing_action = read.clone();
    missing_action.as_object_mut().unwrap().remove("action");
    let mut wrong_action_type = read.clone();
    wrong_action_type["action"] = json!(2);
    let mut malformed = read;
    malformed.as_object_mut().unwrap().remove("resourceId");
    for invalid in [missing_action, wrong_action_type, malformed] {
        assert!(matches!(
            control_request(&invalid.to_string()).unwrap(),
            Err(reply) if reply == json!({"id":"read","error":"invalid_request"})
        ));
    }
}

#[cfg(test)]
#[test]
fn tunnel_replacement_is_local_to_the_launcher() {
    for action in ["retry", "renew", "retire", "replace", "future"] {
        let command = json!({
            "id": "address", "type": "tunnel_address", "action": action,
            "tunnelServer": "https://node.example", "url": "https://room.node.example"
        });
        let local: tunnel::Request = serde_json::from_value(command.clone()).unwrap();
        assert_eq!(local.launcher_only(), action == "replace");
        assert_eq!(local.is_unknown(), action == "future");
        let request = control_request(&command.to_string()).unwrap().unwrap();
        match action {
            "replace" | "future" => assert!(matches!(request.operation, Operation::Unknown)),
            _ => assert!(matches!(request.operation, Operation::TunnelAddress(_))),
        }
    }
}

#[cfg(test)]
#[test]
fn control_actions_require_strings() {
    let command = json!({"id":"address", "type":"temporary_address", "action":"replace"});
    let request = control_request(&command.to_string()).unwrap().unwrap();
    assert!(matches!(request.operation, Operation::TemporaryAddress { action: hosted::AddressAction::Replace }));
    for kind in ["temporary_address", "tunnel_address", "relay_capacity"] {
        let invalid = json!({"id":"bad", "type":kind, "action":0});
        assert!(matches!(
            control_request(&invalid.to_string()).unwrap(),
            Err(reply) if reply == json!({"id":"bad","error":"invalid_request"})
        ));
    }
}

#[cfg(test)]
#[test]
fn capture_encoding_reads_unfamiliar_codec_mode_as_unsupported() {
    let publication_id = Uuid::from_u128(1);
    let capture_id = Uuid::from_u128(2);
    let mut command = json!({
        "id": "live-codec",
        "type": "capture_encoding",
        "publicationId": publication_id,
        "captureId": capture_id,
        "codecMode": "vp8",
        "encodingExecution": "software",
    });
    let known = control_request(&command.to_string()).unwrap().unwrap();
    assert!(matches!(
        known.operation,
        Operation::CaptureEncoding {
            publication_id: pub_id,
            capture_id: cap_id,
            codec_mode: Some(VideoCodecMode::Vp8),
            encoding_execution: EncodingExecution::Software,
        } if pub_id == publication_id && cap_id == capture_id
    ));
    command["codecMode"] = json!("av2");
    let unfamiliar = control_request(&command.to_string()).unwrap().unwrap();
    assert!(matches!(
        unfamiliar.operation,
        Operation::CaptureEncoding {
            publication_id: pub_id,
            capture_id: cap_id,
            codec_mode: None,
            encoding_execution: EncodingExecution::Software,
        } if pub_id == publication_id && cap_id == capture_id
    ));
    command["codecMode"] = json!(42);
    assert!(matches!(
        control_request(&command.to_string()).unwrap(),
        Err(reply) if reply == json!({"id":"live-codec","error":"invalid_request"})
    ));
}

#[cfg(test)]
#[tokio::test]
async fn browser_handoff_keeps_service_alive_retires_window_capabilities_and_opens_once() {
    use std::sync::atomic::AtomicUsize;

    let directory = tempfile::tempdir().unwrap();
    let assets = directory.path().join("assets");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::write(assets.join("index.html"), "<!doctype html><html><body>Piik</body></html>").unwrap();

    let approved_site = "https://approved.example";
    let mut sites = sites::Sites::open(directory.path()).unwrap();
    sites.approve(approved_site, true, false).unwrap();
    drop(sites);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let expected_launcher = format!("http://127.0.0.1:{port}/app");
    let local_origin = format!("http://127.0.0.1:{port}");

    let opened_urls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let open_count = Arc::new(AtomicUsize::new(0));
    let shutdown_register_count = Arc::new(AtomicUsize::new(0));
    let (opened_notify_tx, opened_notify_rx) = oneshot::channel::<()>();
    let opened_notify = Arc::new(std::sync::Mutex::new(Some(opened_notify_tx)));
    let (console_close_tx, console_close_rx) = oneshot::channel::<()>();
    let console_close_rx = Arc::new(std::sync::Mutex::new(Some(console_close_rx)));

    let config = Config {
        data_root: directory.path().to_path_buf(),
        assets,
        open_browser: false,
        terminal_notice: None,
        page_player: Some(Arc::new(|_| true)),
        website_permission_reset: Some(Arc::new(|_, reply| {
            let _ = reply.send(Ok(()));
            true
        })),
        window_navigation: Some(WindowNavigation::new(|_, _, reply| {
            let _ = reply.send(Ok(()));
            true
        })),
        cloudflared: PathBuf::new(),
        ice_servers: vec![],
    };

    let (_stop_tx, stop_rx) = oneshot::channel::<()>();
    let (ready_tx, ready_rx) = oneshot::channel::<String>();
    let (handoff_tx, handoff_rx) = oneshot::channel::<BrowserModeRequest>();

    let server = tokio::spawn(serve_owned_with_hooks(
        listener,
        config,
        async move {
            let _ = stop_rx.await;
        },
        Some(ready_tx),
        Some(QuitCheck::default()),
        SiteTrust::default(),
        Some(handoff_rx),
        {
            let opened_urls = opened_urls.clone();
            let open_count = open_count.clone();
            let opened_notify = opened_notify.clone();
            move |url| {
                opened_urls.lock().unwrap().push(url);
                open_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let (tx, rx) = oneshot::channel();
                let _ = tx.send(Ok(()));
                if let Some(notify) = opened_notify.lock().unwrap().take() {
                    let _ = notify.send(());
                }
                Ok(rx)
            }
        },
        {
            let shutdown_register_count = shutdown_register_count.clone();
            let console_close_rx = console_close_rx.clone();
            move || {
                shutdown_register_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let rx = console_close_rx.lock().unwrap().take();
                Ok(async move {
                    if let Some(rx) = rx {
                        let _ = rx.await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                }
                .boxed())
            }
        },
    ));

    let entry = ready_rx.await.unwrap();
    assert_eq!(entry, expected_launcher);
    assert_eq!(shutdown_register_count.load(std::sync::atomic::Ordering::SeqCst), 0);

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let json_body = |response: reqwest::Response| async move {
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice::<Value>(&response.bytes().await.unwrap()).unwrap()
    };
    let before_launcher = json_body(
        client
            .get(format!("{local_origin}/api/app-launcher"))
            .header("Sec-Fetch-Site", "same-origin")
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(before_launcher["windowNavigation"], true);
    assert_eq!(before_launcher["websitePermissionReset"], true);
    assert_eq!(before_launcher["quitBackgroundSupported"], cfg!(windows));

    let before_health = json_body(
        client
            .get(format!("{local_origin}/health"))
            .header("Origin", approved_site)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(before_health["windowNavigation"], true);
    assert_eq!(before_health["pagePlayer"], true);

    handoff_tx
        .send(BrowserModeRequest {
            notice: Some(TerminalNotice::BrowserMode),
            target: BrowserTarget::Launcher,
            open_browser: true,
            console_attached: true,
            pending_quit: None,
            confirm_quit_without_terminal: None,
        })
        .ok()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), opened_notify_rx)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(open_count.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(shutdown_register_count.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(*opened_urls.lock().unwrap(), vec![expected_launcher.clone()]);

    let after_discovery = json_body(
        client
            .get(format!("{local_origin}/connect-discovery"))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(after_discovery["windowNavigation"], false);

    let after_launcher = json_body(
        client
            .get(format!("{local_origin}/api/app-launcher"))
            .header("Sec-Fetch-Site", "same-origin")
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(after_launcher["windowNavigation"], false);
    assert_eq!(after_launcher["websitePermissionReset"], false);
    assert_eq!(after_launcher["quitBackgroundSupported"], false);

    let after_health = json_body(
        client
            .get(format!("{local_origin}/health"))
            .header("Origin", approved_site)
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(after_health["windowNavigation"], false);
    assert!(after_health.get("pagePlayer").is_none());

    let reset_status = client
        .post(format!("{local_origin}/api/app-launcher/website-permissions"))
        .header("Origin", &local_origin)
        .header("Content-Type", "application/json")
        .body(json!({"site": approved_site}).to_string())
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(reset_status, StatusCode::NOT_IMPLEMENTED);

    // Firing the lazily registered console shutdown handler (CTRL_CLOSE / Ctrl+Break) stops the App.
    let _ = console_close_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[cfg(test)]
#[tokio::test]
async fn browser_handoff_preserves_initial_entry_and_supports_tui_only_handoff() {
    use std::sync::atomic::AtomicUsize;

    for (target, open_browser, console_attached, expect_start_query, interrupted) in [
        (BrowserTarget::InitialEntry, true, true, true, false),
        (BrowserTarget::Launcher, true, false, false, false),
        (BrowserTarget::Launcher, false, true, false, false),
        (BrowserTarget::InitialEntry, true, true, true, true),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let assets = directory.path().join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join("index.html"), "<!doctype html><html><body>Piik</body></html>").unwrap();

        let mut sites = sites::Sites::open(directory.path()).unwrap();
        sites.approve("https://startup.example", true, false).unwrap();
        sites
            .set_startup(&sites::StartupIntent::External("https://startup.example".into()))
            .unwrap();
        drop(sites);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let local_origin = format!("http://127.0.0.1:{port}");
        let expected_launcher = format!("{local_origin}/app");
        let expected_entry = format!("{local_origin}/app?start=1");

        let opened_urls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let shutdown_registers = Arc::new(AtomicUsize::new(0));
        let (opened_tx, opened_rx) = oneshot::channel::<()>();
        let opened_notify = Arc::new(std::sync::Mutex::new(Some(opened_tx)));
        let (registered_tx, registered_rx) = oneshot::channel::<()>();
        let registered_notify = Arc::new(std::sync::Mutex::new(Some(registered_tx)));

        let config = Config {
            data_root: directory.path().to_path_buf(),
            assets,
            open_browser: false,
            terminal_notice: None,
            page_player: Some(Arc::new(|_| true)),
            website_permission_reset: None,
            window_navigation: Some(WindowNavigation::new(|_, _, reply| {
                let _ = reply.send(Ok(()));
                true
            })),
            cloudflared: PathBuf::new(),
            ice_servers: vec![],
        };

        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let (ready_tx, ready_rx) = oneshot::channel::<String>();
        let (handoff_tx, handoff_rx) = oneshot::channel::<BrowserModeRequest>();

        let server = tokio::spawn(serve_owned_with_hooks(
            listener,
            config,
            async move {
                let _ = stop_rx.await;
            },
            Some(ready_tx),
            Some(QuitCheck::default()),
            SiteTrust::default(),
            Some(handoff_rx),
            {
                let opened_urls = opened_urls.clone();
                let opened_notify = opened_notify.clone();
                move |url| {
                    opened_urls.lock().unwrap().push(url);
                    let (tx, rx) = oneshot::channel();
                    let _ = tx.send(Ok(()));
                    if let Some(notify) = opened_notify.lock().unwrap().take() {
                        let _ = notify.send(());
                    }
                    Ok(rx)
                }
            },
            {
                let shutdown_registers = shutdown_registers.clone();
                let registered_notify = registered_notify.clone();
                move || {
                    shutdown_registers.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if let Some(notify) = registered_notify.lock().unwrap().take() {
                        let _ = notify.send(());
                    }
                    if interrupted {
                        // Ctrl+C arrives after console registration, before handoff finishes.
                        return Ok(std::future::ready(()).boxed());
                    }
                    Ok(std::future::pending().boxed())
                }
            },
        ));

        assert_eq!(ready_rx.await.unwrap(), expected_entry);
        handoff_tx
            .send(BrowserModeRequest {
                notice: Some(TerminalNotice::WebViewUnavailable("WebView2 browser process exited".into())),
                target,
                open_browser,
                console_attached,
                pending_quit: None,
                confirm_quit_without_terminal: None,
            })
            .ok()
            .unwrap();

        if interrupted {
            tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
            assert_eq!(shutdown_registers.load(std::sync::atomic::Ordering::SeqCst), 1);
            assert!(opened_urls.lock().unwrap().is_empty());
            continue;
        }
        if open_browser {
            tokio::time::timeout(Duration::from_secs(5), opened_rx)
                .await
                .unwrap()
                .unwrap();
            let expected = if expect_start_query { expected_entry } else { expected_launcher };
            assert_eq!(*opened_urls.lock().unwrap(), vec![expected]);
        } else {
            tokio::time::timeout(Duration::from_secs(5), registered_rx)
                .await
                .unwrap()
                .unwrap();
            assert!(opened_urls.lock().unwrap().is_empty());
        }
        assert_eq!(
            shutdown_registers.load(std::sync::atomic::Ordering::SeqCst),
            usize::from(console_attached)
        );

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let after_launcher: Value = serde_json::from_slice(
            &client
                .get(format!("{local_origin}/api/app-launcher"))
                .header("Sec-Fetch-Site", "same-origin")
                .send()
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(after_launcher["windowNavigation"], false);

        let _ = stop_tx.send(());
        server.await.unwrap().unwrap();
    }
}

#[cfg(test)]
#[tokio::test]
async fn browser_handoff_keeps_service_alive_when_browser_launch_fails() {
    for async_failure in [false, true] {
        let directory = tempfile::tempdir().unwrap();
        let assets = directory.path().join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join("index.html"), "<!doctype html><html><body>Piik</body></html>").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let local_origin = format!("http://127.0.0.1:{port}");
        let (attempted_tx, attempted_rx) = oneshot::channel::<()>();
        let attempted = Arc::new(std::sync::Mutex::new(Some(attempted_tx)));

        let config = Config {
            data_root: directory.path().to_path_buf(),
            assets,
            open_browser: false,
            terminal_notice: None,
            page_player: Some(Arc::new(|_| true)),
            website_permission_reset: None,
            window_navigation: Some(WindowNavigation::new(|_, _, reply| {
                let _ = reply.send(Ok(()));
                true
            })),
            cloudflared: PathBuf::new(),
            ice_servers: vec![],
        };

        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let (ready_tx, ready_rx) = oneshot::channel::<String>();
        let (handoff_tx, handoff_rx) = oneshot::channel::<BrowserModeRequest>();

        let server = tokio::spawn(serve_owned_with_hooks(
            listener,
            config,
            async move {
                let _ = stop_rx.await;
            },
            Some(ready_tx),
            Some(QuitCheck::default()),
            SiteTrust::default(),
            Some(handoff_rx),
            {
                let attempted = attempted.clone();
                move |_| {
                    if let Some(notify) = attempted.lock().unwrap().take() {
                        let _ = notify.send(());
                    }
                    if async_failure {
                        let (tx, rx) = oneshot::channel();
                        let _ = tx.send(Err(std::io::Error::other("async browser failure")));
                        Ok(rx)
                    } else {
                        Err(std::io::Error::other("sync browser failure"))
                    }
                }
            },
            || Ok(std::future::pending().boxed()),
        ));

        ready_rx.await.unwrap();
        handoff_tx
            .send(BrowserModeRequest {
                notice: Some(TerminalNotice::WebViewUnavailable("WebView2 browser process exited".into())),
                target: BrowserTarget::Launcher,
                open_browser: true,
                console_attached: false,
                pending_quit: None,
                confirm_quit_without_terminal: None,
            })
            .ok()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), attempted_rx)
            .await
            .unwrap()
            .unwrap();

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let response = client
            .get(format!("{local_origin}/api/app-launcher"))
            .header("Sec-Fetch-Site", "same-origin")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
        assert_eq!(body["windowNavigation"], false);
        assert_eq!(body["controlPort"], port);

        let _ = stop_tx.send(());
        server.await.unwrap().unwrap();
    }
}

#[cfg(test)]
#[tokio::test]
async fn browser_handoff_pending_quit_without_terminal_requires_an_explicit_answer() {
    use std::sync::atomic::AtomicUsize;

    let impact = QuitImpact { rooms: true, sharing: false };

    #[derive(Clone, Copy)]
    enum Decision { Answer(bool), SpawnFailed, Disconnected, Unavailable }
    use Decision::*;
    for (decision, target, has_tray) in [
        (Answer(true), BrowserTarget::Launcher, true),
        (Answer(false), BrowserTarget::Launcher, true),
        (Answer(false), BrowserTarget::InitialEntry, true),
        (SpawnFailed, BrowserTarget::Launcher, true),
        (Disconnected, BrowserTarget::InitialEntry, true),
        (SpawnFailed, BrowserTarget::Launcher, false),
        (Disconnected, BrowserTarget::InitialEntry, false),
        (Unavailable, BrowserTarget::InitialEntry, false),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let assets = directory.path().join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join("index.html"), "<!doctype html><html><body>Piik</body></html>").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let local_origin = format!("http://127.0.0.1:{port}");
        let expected_launcher = format!("{local_origin}/app");
        let expected_entry = format!("{expected_launcher}?start=1");
        let mut sites = sites::Sites::open(directory.path()).unwrap();
        sites.approve("https://startup.example", true, false).unwrap();
        sites.set_startup(&sites::StartupIntent::External("https://startup.example".into())).unwrap();
        drop(sites);

        let opened_urls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_impact = Arc::new(std::sync::Mutex::new(None::<QuitImpact>));
        let open_count = Arc::new(AtomicUsize::new(0));
        let (opened_tx, opened_rx) = oneshot::channel::<()>();
        let opened_notify = Arc::new(std::sync::Mutex::new(Some(opened_tx)));

        let config = Config {
            data_root: directory.path().to_path_buf(),
            assets,
            open_browser: false,
            terminal_notice: None,
            page_player: Some(Arc::new(|_| true)),
            website_permission_reset: None,
            window_navigation: Some(WindowNavigation::new(|_, _, reply| {
                let _ = reply.send(Ok(()));
                true
            })),
            cloudflared: PathBuf::new(),
            ice_servers: vec![],
        };

        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let (ready_tx, ready_rx) = oneshot::channel::<String>();
        let (handoff_tx, handoff_rx) = oneshot::channel::<BrowserModeRequest>();

        let server = tokio::spawn(serve_owned_with_hooks(
            listener,
            config,
            async move {
                let _ = stop_rx.await;
            },
            Some(ready_tx),
            Some(QuitCheck::default()),
            SiteTrust::default(),
            Some(handoff_rx),
            {
                let opened_urls = opened_urls.clone();
                let open_count = open_count.clone();
                let opened_notify = opened_notify.clone();
                move |url| {
                    opened_urls.lock().unwrap().push(url);
                    open_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let (tx, rx) = oneshot::channel();
                    let _ = tx.send(Ok(()));
                    if let Some(notify) = opened_notify.lock().unwrap().take() {
                        let _ = notify.send(());
                    }
                    Ok(rx)
                }
            },
            || Ok(std::future::pending().boxed()),
        ));

        assert_eq!(ready_rx.await.unwrap(), expected_entry);
        let (released, mut release) = oneshot::channel();
        let confirm = (!matches!(decision, Unavailable)).then(|| {
            let seen_impact = seen_impact.clone();
            NativeQuitConfirm {
                start: Box::new(move |received, send| {
                    *seen_impact.lock().unwrap() = Some(received);
                    match decision {
                        Answer(answer) => send.send(answer).unwrap(),
                        SpawnFailed => bail!("could not start test prompt"),
                        Disconnected => drop(send),
                        Unavailable => unreachable!(),
                    }
                    Ok(())
                }),
                tray: if has_tray {
                    Some(Box::new(move |answer| { released.send(answer).unwrap(); }))
                } else { None },
            }
        });
        handoff_tx
            .send(BrowserModeRequest {
                notice: Some(TerminalNotice::WebViewUnavailable("WebView2 browser process exited".into())),
                target,
                open_browser: false,
                console_attached: false,
                pending_quit: Some(impact),
                confirm_quit_without_terminal: confirm,
            })
            .ok()
            .unwrap();

        match (decision, has_tray) {
            (Answer(true), _) => {
                tokio::time::timeout(Duration::from_secs(5), server)
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
                assert_eq!(*seen_impact.lock().unwrap(), Some(impact));
                assert_eq!(open_count.load(std::sync::atomic::Ordering::SeqCst), 0);
            }
            (Answer(false) | SpawnFailed | Disconnected, true) => {
                tokio::time::timeout(Duration::from_secs(5), opened_rx)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(*seen_impact.lock().unwrap(), Some(impact));
                assert_eq!(release.try_recv().unwrap(), matches!(decision, Answer(false)).then_some(false));
                assert_eq!(open_count.load(std::sync::atomic::Ordering::SeqCst), 1);
                let expected = match target {
                    BrowserTarget::Launcher => expected_launcher,
                    BrowserTarget::InitialEntry => expected_entry,
                };
                assert_eq!(*opened_urls.lock().unwrap(), vec![expected]);
                let client = reqwest::Client::builder().no_proxy().build().unwrap();
                let after: Value = serde_json::from_slice(
                    &client
                        .get(format!("{local_origin}/api/app-launcher"))
                        .header("Sec-Fetch-Site", "same-origin")
                        .send()
                        .await
                        .unwrap()
                        .bytes()
                        .await
                        .unwrap(),
                )
                .unwrap();
                assert_eq!(after["windowNavigation"], false);
                let _ = stop_tx.send(());
                server.await.unwrap().unwrap();
            }
            _ => {
                let error = tokio::time::timeout(Duration::from_secs(5), server)
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap_err();
                let expected = match decision {
                    SpawnFailed => "could not start test prompt",
                    Disconnected => "closed without an answer",
                    Unavailable => "confirmation unavailable",
                    Answer(_) => unreachable!(),
                };
                assert!(error.to_string().contains(expected));
                assert_eq!(open_count.load(std::sync::atomic::Ordering::SeqCst), 0);
            }
        }
    }
}
