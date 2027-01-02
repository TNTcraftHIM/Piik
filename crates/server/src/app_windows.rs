//! Windows owns presentation; the existing HTTP App owns all room and capture work.
mod activity;
pub(crate) use activity::window_owner;
mod control_notice;
mod console;
mod startup_error;
mod caption;
mod reveal;
mod watch_mount;
mod download;
mod page;
mod permission;
mod popup;
mod tray;
mod window_loop;
mod audio;

pub use console::attach as attach_console;
pub(crate) use startup_error::copy_text;

use crate::app::{self, Config};
use anyhow::{Context, Result};
use permission::{permissions, PendingPermissions, Prompt};
use serde::{Deserialize, Serialize};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::{atomic::{AtomicBool, Ordering}, Arc},
    thread,
    time::{Duration, Instant},
};
use tao::{
    dpi::{LogicalPosition, LogicalSize, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    platform::{
        run_return::EventLoopExtRunReturn,
        windows::{IconExtWindows, WindowBuilderExtWindows},
    },
    window::{Fullscreen, Icon, ResizeDirection, Window, WindowBuilder, WindowId},
};
use tokio::sync::oneshot;
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_NAVIGATION_KIND, COREWEBVIEW2_NAVIGATION_KIND_BACK_OR_FORWARD,
        ICoreWebView2NavigationStartingEventArgs3,
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    },
    ContainsFullScreenElementChangedEventHandler, ProcessFailedEventHandler, WindowCloseRequestedEventHandler,
};
use wry::{
    NewWindowResponse, PageLoadEvent, WebContext, WebView, WebViewBuilder, WebViewBuilderExtWindows,
    WebViewExtWindows,
};

const CONTROLS: &str = app::WINDOW_CONTROLS;
const CAPTION_TOUCH: &str = include_str!("../../../src/client/ui/caption-touch.js");
const CAPTION: &str = include_str!("../../../src/client/ui/native-window-caption.html");
const MODAL_BACKDROP: &str = include_str!("../../../src/client/ui/modal-backdrop.css");
const TYPOGRAPHY: &str = include_str!("../../../src/client/ui/typography.css");
const PALETTE: &str = include_str!("../../../src/client/ui/palette.css");
const CAPABILITY: &str =
    "Object.defineProperty(window, 'piikNativeWindow', { value: 'integrated' });";
const TOP_RESIZE_SCRIPT: &str = r#"(() => {
  let enabled = true;
  let style;
  const edgeHeight = 5;
  const cornerWidth = 10;
  const clear = () => { delete document.documentElement?.dataset.piikTopResize; };
  const ensureStyle = () => {
    if (style || !document.documentElement) return;
    style = document.createElement('style');
    style.id = 'piik-top-resize-style';
    style.textContent =
      'html[data-piik-top-resize="n"],html[data-piik-top-resize="n"] *{cursor:ns-resize!important}' +
      'html[data-piik-top-resize="nw"],html[data-piik-top-resize="nw"] *{cursor:nwse-resize!important}' +
      'html[data-piik-top-resize="ne"],html[data-piik-top-resize="ne"] *{cursor:nesw-resize!important}';
    document.documentElement.append(style);
  };
  const edgeAt = event => {
    if (!enabled || document.fullscreenElement || event.clientY < 0 || event.clientY >= edgeHeight) return null;
    return event.clientX < cornerWidth ? 'nw' : event.clientX >= innerWidth - cornerWidth ? 'ne' : 'n';
  };
  Object.defineProperty(window, 'piikSetTopResize', {
    value(value) { enabled = Boolean(value); if (!enabled) clear(); }
  });
  addEventListener('mousemove', event => {
    const edge = edgeAt(event);
    if (!edge) { clear(); return; }
    ensureStyle();
    document.documentElement.dataset.piikTopResize = edge;
  }, true);
  addEventListener('mousedown', event => {
    if (event.button !== 0) return;
    const edge = edgeAt(event);
    if (!edge) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    window.ipc?.postMessage(JSON.stringify({ kind: 'resize', edge }));
  }, true);
  addEventListener('blur', clear);
  document.addEventListener('mouseleave', clear);
})();"#;
const SYSTEM_PRESENTATION: &str =
    "Object.defineProperty(window, 'piikNativeWindow', { value: 'system' });\
     (() => {\
       window.addEventListener('message', event => {\
         if (event.source !== window.opener || event.data?.type !== 'piik-native-window-presentation') return;\
         const message = event.data.message;\
         if (message?.kind === 'panel') window.ipc.postMessage(JSON.stringify({...message, scale: window.devicePixelRatio}));\
         else if (message?.kind === 'appearance') window.ipc.postMessage(JSON.stringify(message));\
       });\
       const ready = () => window.opener?.postMessage('piik-native-window-ready', '*');\
       if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', ready, { once: true });\
       else ready();\
     })();";

thread_local! {
    static APP_ICON: RefCell<Option<Icon>> = const { RefCell::new(None) };
}

/// The standalone application's display name for its launcher, dialogs and tray.
const APP_NAME: &str = "Piik App";

pub(super) fn window_builder() -> Result<WindowBuilder> {
    APP_ICON.with(|cached| {
        let mut cached = cached.borrow_mut();
        if cached.is_none() {
            *cached = Some(Icon::from_resource(1, None)?);
        }
        let icon = cached.as_ref().expect("App icon loaded").clone();
        Ok(WindowBuilder::new()
            .with_title(APP_NAME)
            .with_window_icon(Some(icon.clone()))
            .with_taskbar_icon(Some(icon)))
    })
}

#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(owner: isize, text: *const u16, caption: *const u16, flags: u32) -> i32;
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Language {
    En,
    Zh,
    #[serde(rename = "zh-Hant")]
    ZhHant,
    Ja,
    Ko,
}
impl Language {
    fn code(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::Zh => "zh",
            Self::ZhHant => "zh-Hant",
            Self::Ja => "ja",
            Self::Ko => "ko",
        }
    }
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Theme {
    Light,
    Dark,
}
impl Theme {
    fn code(&self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ModalMaterial {
    Surface,
    Image,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
enum TopResize {
    #[serde(rename = "n")]
    North,
    #[serde(rename = "nw")]
    NorthWest,
    #[serde(rename = "ne")]
    NorthEast,
}
impl TopResize {
    fn direction(self) -> ResizeDirection {
        match self {
            Self::North => ResizeDirection::North,
            Self::NorthWest => ResizeDirection::NorthWest,
            Self::NorthEast => ResizeDirection::NorthEast,
        }
    }
    fn from_ipc(body: &str) -> Option<Self> {
        match body {
            "resize:n" => Some(Self::North),
            "resize:nw" => Some(Self::NorthWest),
            "resize:ne" => Some(Self::NorthEast),
            _ => None,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum ContentMessage {
    Appearance {
        theme: Theme,
        language: Language,
        material: Option<ModalMaterial>,
    },
    Header {
        slot: Option<[f64; 2]>,
    },
    /// A press on the page's top bar outside its controls.
    Drag,
    /// A press on the borderless window's top resize strip.
    Resize {
        edge: TopResize,
    },
    /// The second press of a double click there.
    Maximize,
    SystemMenu,
    Present,
    Launcher { #[serde(default)] settings: bool },
    Sharing { active: bool },
    ControlNotice { request: Option<control_notice::Request> },
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum CaptionMotion {
    CaptionMove { dx: i32, dy: i32 },
}

#[derive(Clone)]
enum WindowAction {
    Motion(CaptionMotion),
    SystemMenu,
    Minimize,
    Maximize,
    Resize(TopResize),
    Close,
    /// Start the system's own move of the window from the pointer's position.
    Drag,
}

/// WebView2 recomputes a page's CSS drag regions on this thread, in the embedding process, after
/// each layout change and answers each pointer move over one from here. Measured in this App:
/// the window thread answered up to 200 ms late on maximize and 500 ms late while the pointer
/// moved along the top bar, and never late without regions. The host moves its windows itself
/// ([`WindowAction::Drag`]), so no page's style can hold this thread. Wry turns the support on.
fn disable_drag_regions(view: &WebView) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings9;
    use windows_core::Interface;
    unsafe {
        if let Ok(settings) = view.webview().Settings().and_then(|settings| settings.cast::<ICoreWebView2Settings9>()) {
            let _ = settings.SetIsNonClientRegionSupportEnabled(false);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProcessFailure {
    BrowserProcessExited,
    RenderProcessExited,
    Other,
}

impl ProcessFailure {
    fn diagnostic_label(self) -> Option<&'static str> {
        match self {
            Self::BrowserProcessExited => Some("browser_process_exited"),
            Self::RenderProcessExited => Some("render_process_exited"),
            Self::Other => None,
        }
    }

    fn workspace_fallback_detail(self) -> Option<&'static str> {
        match self {
            Self::BrowserProcessExited => Some("WebView2 browser process exited"),
            Self::RenderProcessExited => Some("WebView2 render process exited"),
            Self::Other => None,
        }
    }
}

fn classify_process_failure(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> ProcessFailure {
    match kind {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => ProcessFailure::BrowserProcessExited,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => ProcessFailure::RenderProcessExited,
        _ => ProcessFailure::Other,
    }
}

fn on_process_failure(
    view: &WebView,
    role: &'static str,
    ended: impl Fn(ProcessFailure) + 'static,
) -> Result<()> {
    unsafe {
        view.webview().add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    args.ProcessFailedKind(&mut kind)?;
                    let failure = classify_process_failure(kind);
                    if let Some(label) = failure.diagnostic_label() {
                        piik_native::diagnostics::webview_process_exited(role, label);
                        ended(failure);
                    }
                }
                Ok(())
            })),
            &mut Default::default(),
        )?;
    }
    Ok(())
}

fn on_fullscreen(view: &WebView, changed: impl Fn(bool) + 'static) -> Result<()> {
    unsafe {
        view.webview().add_ContainsFullScreenElementChanged(
            &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(sender) = sender {
                    let mut active = Default::default();
                    sender.ContainsFullScreenElement(&mut active)?;
                    changed(active.as_bool());
                }
                Ok(())
            })),
            &mut Default::default(),
        )?;
    }
    Ok(())
}

fn on_process_exit(view: &WebView, role: &'static str, ended: impl Fn() + 'static) -> Result<()> {
    on_process_failure(view, role, move |_| ended())
}

#[cfg(test)]
#[test]
fn process_failure_classification_separates_browser_render_and_other_kinds() {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    let browser = classify_process_failure(COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED);
    assert_eq!(browser, ProcessFailure::BrowserProcessExited);
    assert_eq!(browser.workspace_fallback_detail(), Some("WebView2 browser process exited"));

    let render = classify_process_failure(COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED);
    assert_eq!(render, ProcessFailure::RenderProcessExited);
    assert_eq!(render.workspace_fallback_detail(), Some("WebView2 render process exited"));

    for kind in [
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED,
    ] {
        let other = classify_process_failure(kind);
        assert_eq!(other, ProcessFailure::Other);
        assert_eq!(other.workspace_fallback_detail(), None);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct BrowserSwitch {
    notice: app::TerminalNotice,
    target: app::BrowserTarget,
    pending_quit: Option<app::QuitImpact>,
}

enum HandoffAction {
    Manual { quit_active: bool },
    Crash { notice: app::TerminalNotice, initial_entry_delivered: bool, quit_active: bool },
    QuitPrompt { notice: app::TerminalNotice, initial_entry_delivered: bool, impact: app::QuitImpact },
    FinishCheck(Option<app::QuitImpact>),
}

/// Ensures at most one handoff from the embedded window to the browser,
/// rejects transitions once an intentional shutdown has started, and preserves
/// any in-flight Quit request so a concurrent fallback cannot cancel it.
#[derive(Default)]
struct BrowserHandoff {
    sender: Option<oneshot::Sender<app::BrowserModeRequest>>,
    deferred_crash: Option<(app::TerminalNotice, app::BrowserTarget)>,
}

impl BrowserHandoff {
    fn new(sender: oneshot::Sender<app::BrowserModeRequest>) -> Self {
        Self {
            sender: Some(sender),
            deferred_crash: None,
        }
    }

    fn disarm(&mut self) {
        self.sender = None;
        self.deferred_crash = None;
    }

    fn has_deferred_crash(&self) -> bool {
        self.deferred_crash.is_some()
    }

    fn target_for_crash(initial_entry_delivered: bool) -> app::BrowserTarget {
        if initial_entry_delivered {
            app::BrowserTarget::Launcher
        } else {
            app::BrowserTarget::InitialEntry
        }
    }

    fn request(
        &mut self,
        stopping: bool,
        action: HandoffAction,
    ) -> Option<(oneshot::Sender<app::BrowserModeRequest>, BrowserSwitch)> {
        if stopping {
            self.disarm();
            return None;
        }
        self.sender.as_ref()?;
        let (notice, target, pending_quit) = match action {
            HandoffAction::Manual { quit_active: true } => return None,
            HandoffAction::Manual { quit_active: false } =>
                (app::TerminalNotice::BrowserMode, app::BrowserTarget::Launcher, None),
            HandoffAction::Crash { notice, initial_entry_delivered, quit_active } => {
                let target = Self::target_for_crash(initial_entry_delivered);
                if quit_active {
                    // Keep the first failure and the entry state at the time it failed.
                    self.deferred_crash.get_or_insert((notice, target));
                    return None;
                }
                (notice, target, None)
            }
            HandoffAction::QuitPrompt { notice, initial_entry_delivered, impact } => {
                // The unanswered question moves with the failed window immediately.
                let (notice, target) = self.deferred_crash.take()
                    .unwrap_or((notice, Self::target_for_crash(initial_entry_delivered)));
                (notice, target, Some(impact))
            }
            HandoffAction::FinishCheck(impact) => {
                let (notice, target) = self.deferred_crash.take()?;
                (notice, target, impact)
            }
        };
        self.deferred_crash = None;
        Some((self.sender.take()?, BrowserSwitch { notice, target, pending_quit }))
    }
}

fn initial_entry_started(pending_entry: Option<&url::Url>, loaded: Option<&str>) -> bool {
    let (Some(expected), Some(loaded)) = (pending_entry, loaded) else {
        return false;
    };
    let Ok(actual) = url::Url::parse(loaded) else {
        return false;
    };
    actual.origin() == expected.origin()
        && actual.path().trim_end_matches('/') == expected.path().trim_end_matches('/')
        && actual.query() == expected.query()
}

fn native_quit_message(language: Language, impact: app::QuitImpact) -> String {
    let (labels, body) = app::quit_copy(language.code(), impact);
    let title = labels["quitQuestion"].as_str().expect("quit question");
    format!("{title}\n\n{body}")
}

fn native_quit_answer(result: i32) -> Option<bool> {
    const IDYES: i32 = 6;
    const IDNO: i32 = 7;
    match result {
        IDYES => Some(true),
        IDNO => Some(false),
        _ => None,
    }
}

fn spawn_native_quit_confirm(
    language: Language,
    impact: app::QuitImpact,
    reply: impl FnOnce(Option<bool>) + Send + 'static,
) -> std::io::Result<()> {
    const MB_YESNO: u32 = 0x0000_0004;
    const MB_ICONWARNING: u32 = 0x0000_0030;
    const MB_DEFBUTTON2: u32 = 0x0000_0100;
    const MB_SETFOREGROUND: u32 = 0x0001_0000;
    const MB_TOPMOST: u32 = 0x0004_0000;
    let text = native_quit_message(language, impact);
    thread::Builder::new()
        .name("piik-quit-confirm".into())
        .spawn(move || {
            let result = message_box(
                0,
                &text,
                MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND | MB_TOPMOST,
            );
            reply(native_quit_answer(result));
        })?;
    Ok(())
}

fn subscribe_shutdown_at_start(has_window: bool) -> bool {
    !has_window
}

fn open_tray_launcher(
    port: u16,
    open: impl FnOnce(&str) -> std::io::Result<()> + Send + 'static,
    failed: impl FnOnce() + Send + 'static,
) -> std::io::Result<thread::JoinHandle<()>> {
    thread::Builder::new().name("piik-open-browser".into()).spawn(move || {
        if open(&app::launcher_address(port)).is_err() {
            failed();
        }
    })
}

#[cfg(test)]
#[test]
fn tray_launcher_opens_only_the_local_entry_and_reports_failure_once() {
    for success in [true, false] {
        let (send, receive) = std::sync::mpsc::channel();
        open_tray_launcher(39721, move |url| {
            assert_eq!(url, "http://127.0.0.1:39721/app");
            if success { Ok(()) } else { Err(std::io::Error::other("private detail")) }
        }, move || send.send(()).unwrap()).unwrap().join().unwrap();
        assert_eq!(receive.iter().count(), usize::from(!success));
    }
}

fn attach_browser_console(
    notice: &app::TerminalNotice,
    tray_available: impl FnOnce() -> bool,
    attach: impl FnOnce() -> std::io::Result<()>,
) -> std::io::Result<bool> {
    // A manual switch can keep the existing shell. A failed WebView needs its terminal diagnostics.
    if matches!(notice, app::TerminalNotice::BrowserMode) && tray_available() {
        return Ok(false);
    }
    attach().map(|()| true)
}

#[cfg(test)]
#[test]
fn manual_browser_handoff_keeps_a_working_tray_and_its_quit_action() {
    use app::TerminalNotice::{BrowserMode, WebViewUnavailable};
    let attached = attach_browser_console(&BrowserMode, || true, || panic!("unexpected console")).unwrap();
    assert!(!attached);
    let mut quit = QuitRequest::browser_handoff(attached, None);
    quit.request(false, QuitIntent::Exit);
    assert_eq!(quit.begin_check(false), Some(QuitIntent::Exit));
    assert!(quit.accept_impact(false));

    assert!(attach_browser_console(&BrowserMode, || false, || Ok(())).unwrap());
    assert!(attach_browser_console(&WebViewUnavailable("crash".into()), || true, || Ok(())).unwrap());
    assert!(attach_browser_console(&BrowserMode, || false, || Err(std::io::Error::other("fixture"))).is_err());
}

#[cfg(test)]
#[test]
fn browser_handoff_runs_at_most_once_and_ignores_shutdown() {
    let (tx, _rx) = oneshot::channel();
    let mut handoff = BrowserHandoff::new(tx);
    let first = handoff.request(false, HandoffAction::Manual { quit_active: false });
    let (_, first) = first.unwrap();
    assert_eq!(first.notice, app::TerminalNotice::BrowserMode);
    assert_eq!(first.target, app::BrowserTarget::Launcher);
    assert_eq!(first.pending_quit, None);
    assert!(
        handoff
            .request(false, HandoffAction::Manual { quit_active: false })
            .is_none()
    );

    let (tx, _rx) = oneshot::channel();
    let mut stopping = BrowserHandoff::new(tx);
    assert!(
        stopping
            .request(true, HandoffAction::Crash {
                notice: app::TerminalNotice::WebViewUnavailable("exited".into()),
                initial_entry_delivered: true,
                quit_active: false,
            })
            .is_none()
    );
    assert!(
        stopping
            .request(false, HandoffAction::Manual { quit_active: false })
            .is_none()
    );

    let (tx, _rx) = oneshot::channel();
    let mut disarmed = BrowserHandoff::new(tx);
    disarmed.disarm();
    assert!(
        disarmed
            .request(false, HandoffAction::Manual { quit_active: false })
            .is_none()
    );
}

#[cfg(test)]
#[test]
fn browser_handoff_preserves_pending_quit_and_initial_entry_target() {
    assert!(!subscribe_shutdown_at_start(true));
    assert!(subscribe_shutdown_at_start(false));

    // Manual switch during an active quit is ignored without consuming the handoff or retiring WindowNavigation.
    let navigation = app::WindowNavigation::new(|_, _, reply| {
        let _ = reply.send(Ok(()));
        true
    });
    let (tx, _rx) = oneshot::channel();
    let mut handoff = BrowserHandoff::new(tx);
    assert!(
        handoff
            .request(false, HandoffAction::Manual { quit_active: true })
            .is_none()
    );
    assert!(navigation.available());
    let mut quit = QuitRequest::default();
    quit.request_from_window(None, QuitIntent::Exit);
    // Crash before initial Ready while quit is in flight is deferred with InitialEntry.
    assert!(
        handoff
            .request(false, HandoffAction::Crash {
                notice: app::TerminalNotice::WebViewUnavailable("WebView2 browser process exited".into()),
                initial_entry_delivered: false,
                quit_active: quit.is_active(),
            })
            .is_none()
    );
    assert!(handoff.has_deferred_crash());
    assert!(handoff.request(false, HandoffAction::Crash {
        notice: app::TerminalNotice::WebViewUnavailable("later failure".into()),
        initial_entry_delivered: true,
        quit_active: true,
    }).is_none());
    assert_eq!(quit.begin_check(false), Some(QuitIntent::Exit));
    // When user keeps running instead of quitting, the deferred crash delivers InitialEntry once.
    let (_, switch) = handoff.request(false, HandoffAction::FinishCheck(None)).unwrap();
    assert_eq!(switch.notice, app::TerminalNotice::WebViewUnavailable("WebView2 browser process exited".into()));
    assert_eq!(switch.target, app::BrowserTarget::InitialEntry);
    assert_eq!(switch.pending_quit, None);
    assert!(handoff.request(false, HandoffAction::FinishCheck(None)).is_none());

    // When the quit actually proceeds, disarm clears the deferred crash so browser never opens.
    let (tx, _rx) = oneshot::channel();
    let mut quitting = BrowserHandoff::new(tx);
    assert!(
        quitting
            .request(false, HandoffAction::Crash {
                notice: app::TerminalNotice::WebViewUnavailable("WebView2 render process exited".into()),
                initial_entry_delivered: true,
                quit_active: true,
            })
            .is_none()
    );
    quitting.disarm();
    assert!(!quitting.has_deferred_crash());
    assert!(quitting.request(false, HandoffAction::FinishCheck(None)).is_none());

    // After initial ContentLoading started, mid-session crash targets plain Launcher.
    let (tx, _rx) = oneshot::channel();
    let mut running = BrowserHandoff::new(tx);
    let (_, switch) = running
        .request(false, HandoffAction::Crash {
            notice: app::TerminalNotice::WebViewUnavailable("WebView2 render process exited".into()),
            initial_entry_delivered: true,
            quit_active: false,
        })
        .unwrap();
    assert_eq!(switch.target, app::BrowserTarget::Launcher);
    assert_eq!(switch.pending_quit, None);
}

#[cfg(test)]
#[test]
fn quit_prompt_and_main_crash_preserve_quit_impact_in_either_event_order() {
    let impact = app::QuitImpact { rooms: true, sharing: true };

    // A failed prompt leaves the workspace in place while Windows asks the same question.
    for crash in [false, true] {
        let (tx, _rx) = oneshot::channel();
        let mut handoff = BrowserHandoff::new(tx);
        let mut quit = QuitRequest::Idle;
        quit.confirm_native(impact, |asked| {
            assert_eq!(asked, impact);
            Ok(())
        }).unwrap();
        assert!(quit.is_active());
        if crash {
            assert!(handoff.request(false, HandoffAction::Crash {
                notice: app::TerminalNotice::WebViewUnavailable("main".into()),
                initial_entry_delivered: false,
                quit_active: quit.is_active(),
            }).is_none());
        }
        quit.cancel_native();
        assert!(!quit.is_active());
        let switch = handoff.request(false, HandoffAction::FinishCheck(None));
        if crash {
            let (_, switch) = switch.unwrap();
            assert_eq!(switch.target, app::BrowserTarget::InitialEntry);
            assert_eq!(switch.pending_quit, None);
        } else {
            assert!(switch.is_none());
            assert!(handoff.sender.is_some());
        }
    }

    // Order B: MainProcessExited arrives while Quit prompt is open, then PermissionProcessExited arrives.
    let (tx, _rx) = oneshot::channel();
    let mut order_b = BrowserHandoff::new(tx);
    let (_, switch) = order_b
        .request(false, HandoffAction::QuitPrompt {
            notice: app::TerminalNotice::WebViewUnavailable("WebView2 browser process exited".into()),
            initial_entry_delivered: true,
            impact,
        })
        .unwrap();
    assert_eq!(switch.pending_quit, Some(impact));
    assert_eq!(switch.target, app::BrowserTarget::Launcher);
    assert!(
        order_b
            .request(false, HandoffAction::QuitPrompt {
                notice: app::TerminalNotice::WebViewUnavailable("WebView2 browser process exited".into()),
                initial_entry_delivered: true,
                impact,
            })
            .is_none()
    );

    // Order C: MainProcessExited arrives while waiting on QuitImpact, then QuitImpact requires confirmation.
    let (tx, _rx) = oneshot::channel();
    let mut order_c = BrowserHandoff::new(tx);
    assert!(
        order_c
            .request(false, HandoffAction::Crash {
                notice: app::TerminalNotice::WebViewUnavailable("WebView2 browser process exited".into()),
                initial_entry_delivered: false,
                quit_active: true,
            })
            .is_none()
    );
    let (_, switch) = order_c.request(false, HandoffAction::FinishCheck(Some(impact))).unwrap();
    assert_eq!(switch.pending_quit, Some(impact));
    assert_eq!(switch.target, app::BrowserTarget::InitialEntry);
}

#[test]
fn failed_system_prompt_leaves_quit_available() {
    let mut quit = QuitRequest::Idle;
    let impact = app::QuitImpact { rooms: true, sharing: false };
    assert!(quit.confirm_native(impact, |_| Err(std::io::Error::other("dialog unavailable"))).is_err());
    assert!(!quit.is_active());
    quit.request(false, QuitIntent::Exit);
    assert_eq!(quit.begin_check(false), Some(QuitIntent::Exit));
}

#[test]
fn system_quit_occupies_the_same_prompt_slot_as_webview() {
    let mut quit = QuitRequest::Idle;
    assert!(quit.prompt_active(true));
    assert!(!quit.prompt_active(false));
    let impact = app::QuitImpact { rooms: false, sharing: true };
    quit.confirm_native(impact, |_| Ok(())).unwrap();
    assert!(quit.prompt_active(false));
    quit.cancel_native();
    assert!(!quit.prompt_active(false));
}

#[cfg(test)]
#[test]
fn initial_entry_started_ignores_about_blank_and_matches_first_real_entry_load() {
    let start_entry = url::Url::parse("http://127.0.0.1:19883/app?start=1").unwrap();
    assert!(!initial_entry_started(Some(&start_entry), None));
    assert!(!initial_entry_started(Some(&start_entry), Some("about:blank")));
    assert!(!initial_entry_started(Some(&start_entry), Some("http://127.0.0.1:19883/app")));
    assert!(!initial_entry_started(Some(&start_entry), Some("https://other.example/app?start=1")));
    assert!(initial_entry_started(Some(&start_entry), Some("http://127.0.0.1:19883/app?start=1")));
    assert!(initial_entry_started(Some(&start_entry), Some("http://127.0.0.1:19883/app?start=1#frag")));

    let plain_entry = url::Url::parse("http://127.0.0.1:19883/app").unwrap();
    assert!(initial_entry_started(Some(&plain_entry), Some("http://127.0.0.1:19883/app/")));
    assert!(!initial_entry_started(None, Some("http://127.0.0.1:19883/app")));
}

#[cfg(test)]
#[test]
fn native_quit_confirmation_distinguishes_a_failed_dialog_from_declining() {
    assert_eq!(native_quit_answer(0), None);
    assert_eq!(native_quit_answer(6), Some(true));
    assert_eq!(native_quit_answer(7), Some(false));

    for language in [Language::En, Language::Zh, Language::ZhHant, Language::Ja, Language::Ko] {
        for impact in [
            app::QuitImpact { rooms: true, sharing: false },
            app::QuitImpact { rooms: false, sharing: true },
            app::QuitImpact { rooms: true, sharing: true },
        ] {
            let text = native_quit_message(language, impact);
            assert!(text.contains("\n\n") && text.trim().len() > 8, "{text}");
        }
    }
}

// Cloning Tao's window target requires cloneable events. All copies of a
// request share a single delivery, including ownership of its reply channel.
struct WindowRequest<T>(Arc<std::sync::Mutex<Option<T>>>);

impl<T> Clone for WindowRequest<T> {
    fn clone(&self) -> Self { Self(self.0.clone()) }
}

impl<T> From<T> for WindowRequest<T> {
    fn from(value: T) -> Self { Self(Arc::new(std::sync::Mutex::new(Some(value)))) }
}

impl<T> WindowRequest<T> {
    fn take(self) -> Option<T> { self.0.lock().unwrap().take() }
}

impl WindowRequest<(String, bool, app::NavigationReply)> {
    fn take_navigation(self) -> Option<(String, bool, app::NavigationReply)> {
        // Open can be cancelled after dispatch while the window loop is busy.
        self.take().filter(|(_, _, reply)| !reply.is_closed())
    }
}

#[test]
fn queued_navigation_skips_a_cancelled_open_and_preserves_the_next_one() {
    let (cancelled, waiting) = oneshot::channel();
    let first = WindowRequest::from(("first".to_owned(), false, cancelled));
    let (live, mut result) = oneshot::channel();
    let next = WindowRequest::from(("next".to_owned(), true, live));
    drop(waiting);
    assert!(first.take_navigation().is_none());
    let (url, local, reply) = next.clone().take_navigation().unwrap();
    assert_eq!(url, "next");
    assert!(local);
    reply.send(Ok(())).unwrap();
    assert_eq!(result.try_recv().unwrap(), Ok(()));
    assert!(next.take_navigation().is_none());
}

#[test]
fn cloned_window_event_delivers_its_reply_channel_once() {
    let (send, mut receive) = oneshot::channel();
    let request = WindowRequest::from(send);
    request.clone().take().unwrap().send(7).unwrap();
    assert!(request.take().is_none());
    assert_eq!(receive.try_recv().unwrap(), 7);
}

#[derive(Clone)]
enum ServiceEvent {
    #[cfg(test)]
    TestBrowserExited,
    NativeQuitDecision(Option<bool>),
    QuitImpact(app::QuitImpact, app::QuitPreference),
    PageSharing(bool, String, u64),
    ControlNotice(Option<control_notice::Request>, String, u64),
    ReturnLauncher { source: String, generation: u64, settings: bool },
    WindowLoopProbe(Instant, Arc<AtomicBool>),
    ResetWebsitePermissions(WindowRequest<(String, oneshot::Sender<std::result::Result<(), String>>)>),
    PageCommand(WindowRequest<crate::app::page::Command>),
    PageMessage(uuid::Uuid, String),
    PageNavigate(uuid::Uuid),
    PageProcessExited(uuid::Uuid),
    PagePopup(uuid::Uuid),
    Ready {
        entry: String,
        launcher: url::Url,
    },
    Navigate(WindowRequest<(String, bool, app::NavigationReply)>),
    OverlayAvailable(String, u64),
    VoiceOverlay(popup::Overlay, String, u64),
    Activity(WindowId),
    ContentChanged(WindowId, Option<String>),
    MainProcessExited(WindowId, &'static str),
    SwitchToBrowser,
    BrowserOpenFailed(u16),
    Mount(watch_mount::Request, String, u64),
    Finished,
    PopupClosed(WindowId),
    RetirePopups,
    PopupLoaded(WindowId),
    PopupRoom(uuid::Uuid, String),
    PopupPresentation(WindowId, popup::Message),
    PopupAppearance(WindowId, Theme, Language, Option<ModalMaterial>),
    Reveal(reveal::Request, String, u64),
    Download(WindowId, String, download::Status),
    Permission,
    PermissionReady(WindowId),
    PermissionDecision(WindowId, permission::Decision, bool),
    PermissionProcessExited(WindowId, &'static str),
    Fullscreen(bool),
    PageFullscreen(uuid::Uuid, bool),
    Caption(WindowId, WindowAction),
    CaptionReady(WindowId),
    CaptionScale(WindowId),
    Tray(tray::Event),
    ShareWatchPage(WindowId),
    OpenBookmarksAddress(WindowId),
    PopupTitle(WindowId, String),
    Content(ContentMessage),
}

#[derive(Clone, Copy, Deserialize)]
struct WindowControls {
    width: f64,
    height: f64,
}
impl WindowControls {
    fn size(&self) -> LogicalSize<f64> {
        LogicalSize::new(self.width, self.height)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum QuitIntent { CloseWindow, Exit }

#[derive(Default, PartialEq, Eq)]
enum QuitRequest {
    #[default]
    Idle,
    Pending(QuitIntent),
    Checking(QuitIntent),
    ExitAfterCloseCheck,
    NativePrompt,
}

impl QuitRequest {
    fn browser_handoff(console_attached: bool, pending_quit: Option<app::QuitImpact>) -> Self {
        if !console_attached && pending_quit.is_some() { Self::NativePrompt } else { Self::Idle }
    }

    // A second launch may arrive while we check the impact or wait for the native dialog.
    // Coalesce those requests until the decision is known. Retirement always wins.
    fn take_reopen(&self, pending: &mut bool, registered: bool) -> bool {
        if !registered {
            *pending = false;
        }
        !self.is_active() && std::mem::take(pending)
    }

    fn confirm_native(
        &mut self,
        impact: app::QuitImpact,
        show: impl FnOnce(app::QuitImpact) -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        show(impact)?;
        *self = Self::NativePrompt;
        Ok(())
    }

    fn cancel_native(&mut self) {
        if *self == Self::NativePrompt { *self = Self::Idle; }
    }

    fn is_active(&self) -> bool {
        *self != Self::Idle
    }

    fn prompt_active(&self, webview: bool) -> bool {
        webview || *self == Self::NativePrompt
    }

    // Record the intent in this event. A queued callback could arrive after a WebView crash.
    fn request_from_window(&mut self, prompt: Option<&Prompt>, intent: QuitIntent) {
        if let Some(dialog) = prompt {
            dialog.show();
        }
        self.request(prompt.is_some_and(Prompt::is_quit), intent);
    }

    fn request(&mut self, showing_quit: bool, intent: QuitIntent) {
        if showing_quit { return; }
        match (&*self, intent) {
            (Self::Idle, _) | (Self::Pending(QuitIntent::CloseWindow), QuitIntent::Exit) =>
                *self = Self::Pending(intent),
            (Self::Checking(QuitIntent::CloseWindow), QuitIntent::Exit) =>
                *self = Self::ExitAfterCloseCheck,
            _ => {}
        }
    }

    fn begin_check(&mut self, showing_prompt: bool) -> Option<QuitIntent> {
        let Self::Pending(intent) = *self else { return None };
        if showing_prompt { return None; }
        *self = Self::Checking(intent);
        Some(intent)
    }

    fn accept_impact(&mut self, showing_prompt: bool) -> bool {
        // The in-flight window check can return Background without collecting the quit impact.
        if *self == Self::ExitAfterCloseCheck {
            *self = Self::Pending(QuitIntent::Exit);
            return false;
        }
        let Self::Checking(intent) = *self else { return false };
        if showing_prompt {
            // The active prompt can outlive this activity snapshot.
            *self = Self::Pending(intent);
            return false;
        }
        *self = Self::Idle;
        true
    }
}

fn needs_quit_confirmation(choice: app::QuitPreference, impact: app::QuitImpact) -> bool {
    choice != app::QuitPreference::Quit && (impact.rooms || impact.sharing)
}

#[test]
fn tray_exit_waits_for_the_transferred_confirmation() {
    let impact = app::QuitImpact { rooms: true, sharing: false };
    assert!(!QuitRequest::browser_handoff(true, Some(impact)).is_active());
    assert!(!QuitRequest::browser_handoff(false, None).is_active());
    let mut quit = QuitRequest::browser_handoff(false, Some(impact));
    quit.request(false, QuitIntent::Exit);
    assert!(quit.begin_check(false).is_none());
    assert!(!quit.accept_impact(false));
    quit.cancel_native();
    quit.request(false, QuitIntent::Exit);
    assert_eq!(quit.begin_check(false), Some(QuitIntent::Exit));
    quit.cancel_native();
    assert!(quit.accept_impact(false));
    assert!(needs_quit_confirmation(app::QuitPreference::Ask, impact));
    assert!(!needs_quit_confirmation(app::QuitPreference::Quit, impact));
    assert!(!needs_quit_confirmation(app::QuitPreference::Ask, app::QuitImpact::default()));
}

#[test]
fn quit_waits_for_current_prompt_and_rechecks_if_another_prompt_opens() {
    let mut quit = QuitRequest::default();
    quit.request(false, QuitIntent::Exit);
    quit.request(false, QuitIntent::Exit);
    assert_eq!(quit.begin_check(true), None);
    assert_eq!(quit.begin_check(false), Some(QuitIntent::Exit));
    quit.request(false, QuitIntent::Exit);
    assert_eq!(quit.begin_check(false), None);
    assert!(!quit.accept_impact(true));
    assert_eq!(quit.begin_check(true), None);
    assert_eq!(quit.begin_check(false), Some(QuitIntent::Exit));
    assert!(quit.accept_impact(false));
    assert_eq!(quit.begin_check(false), None);
}

#[test]
fn reopening_quit_confirmation_does_not_queue_another_check() {
    let mut quit = QuitRequest::default();
    quit.request(true, QuitIntent::Exit);
    assert_eq!(quit.begin_check(false), None);
}

#[test]
fn explicit_exit_supersedes_a_background_close_without_parallel_checks() {
    for checking in [true, false] {
        let mut quit = QuitRequest::default();
        quit.request(false, QuitIntent::CloseWindow);
        if checking {
            assert_eq!(quit.begin_check(false), Some(QuitIntent::CloseWindow));
        }
        quit.request(false, QuitIntent::Exit);
        quit.request(false, QuitIntent::CloseWindow);
        let mut reopen = true;
        if checking {
            assert_eq!(quit.begin_check(false), None);
            assert!(!quit.accept_impact(false));
        }
        assert!(!quit.take_reopen(&mut reopen, true));
        assert_eq!(quit.begin_check(true), None);
        assert_eq!(quit.begin_check(false), Some(QuitIntent::Exit));
        assert!(quit.accept_impact(false));
        assert!(quit.take_reopen(&mut reopen, true));
        assert!(!quit.take_reopen(&mut reopen, true));
    }
}

#[test]
fn reopening_during_quit_waits_for_the_decision_and_runs_at_most_once() {
    let mut quit = QuitRequest::default();
    quit.request(false, QuitIntent::CloseWindow);
    let mut pending = true;
    assert!(!quit.take_reopen(&mut pending, true));
    assert_eq!(quit.begin_check(false), Some(QuitIntent::CloseWindow));
    assert!(!quit.take_reopen(&mut pending, true));
    assert!(quit.accept_impact(false));
    // Backgrounding the window keeps the registration alive.
    assert!(quit.take_reopen(&mut pending, true));
    assert!(!quit.take_reopen(&mut pending, true));

    quit = QuitRequest::NativePrompt;
    for _ in 0..2 {
        pending = true;
        assert!(!quit.take_reopen(&mut pending, true));
    }
    quit.cancel_native();
    assert!(quit.take_reopen(&mut pending, true));
    assert!(!quit.take_reopen(&mut pending, true));

    // An accepted exit or a terminal handoff unregisters the window.
    pending = true;
    assert!(!quit.take_reopen(&mut pending, false));
    assert!(!pending);
}

struct Core {
    quit: app::QuitCheck,
    stop: Option<oneshot::Sender<()>>,
    worker: Option<thread::JoinHandle<std::thread::Result<Result<()>>>>,
}

#[cfg(test)]
#[test]
fn worker_finishes_after_headless_close() -> Result<()> {
    use tao::platform::windows::EventLoopBuilderExtWindows;
    let directory = tempfile::tempdir()?;
    let config = Config {
        data_root: directory.path().into(),
        assets: directory.path().into(),
        open_browser: false,
        terminal_notice: None,
        page_player: None,
        website_permission_reset: None,
        window_navigation: None,
        cloudflared: Default::default(),
        ice_servers: vec![],
    };
    let mut events = EventLoopBuilder::with_user_event().with_any_thread(true).build();
    let mut core = Core::start(config, Some(0), events.create_proxy(), false, Default::default(), None)?;
    let mut ready = false;
    let mut finished = false;
    events.run_return(|event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(ServiceEvent::Ready { .. }) => {
                ready = true;
                core.stop();
            }
            Event::UserEvent(ServiceEvent::Finished) => {
                finished = true;
                *flow = ControlFlow::Exit;
            }
            _ => {}
        }
    });
    core.finish(Ok(()), &mut "window_error")?;
    assert!(ready && finished);
    Ok(())
}
#[cfg(test)]
#[test]
fn window_failure_keeps_checkpoint_after_service_exits_cleanly() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let current = directory.path().join("diagnostics/current-session.json");
    let result = with_session(directory.path(), Duration::ZERO, |failure, _| {
        let running = std::fs::read(&current)?;
        assert!(with_session(directory.path(), Duration::ZERO, |_, _| panic!("duplicate profile admitted")).is_err());
        assert_eq!(std::fs::read(&current)?, running);
        let core = Core {
            quit: Default::default(),
            stop: None,
            worker: Some(thread::spawn(|| Ok(Ok(())))),
        };
        core.finish(Err(anyhow::anyhow!("test window error")), failure)
    });
    assert!(result.is_err());
    let record = std::fs::read(current)?;
    let record: serde_json::Value = serde_json::from_slice(&record)?;
    assert_eq!(record["outcome"], "window_error");
    assert!(record["events"].as_array().unwrap().iter().any(|event| {
        event["detail"]["message"] == "App window runtime ended: test window error"
    }));
    Ok(())
}

#[cfg(test)]
#[test]
fn service_panic_survives_clean_restart_in_export() -> Result<()> {
    for (panic_worker, expected) in [
        ((|| panic!("literal cause")) as fn(), "App service thread panicked: literal cause"),
        (|| std::panic::panic_any(String::from("owned cause")), "App service thread panicked: owned cause"),
        (|| std::panic::panic_any(715u32), "App service thread panicked"),
    ] {
        let directory = tempfile::tempdir()?;
        let error = with_session(directory.path(), Duration::ZERO, |failure, _| {
            let core = Core {
                quit: Default::default(), stop: None,
                worker: Some(thread::spawn(move || catch_unwind(|| { panic_worker(); Ok(()) }))),
            };
            core.finish(Ok(()), failure)
        }).unwrap_err();
        assert_eq!(error.to_string(), expected);
        with_session(directory.path(), Duration::ZERO, |_, _| {
            let record = std::fs::read(directory.path().join("diagnostics/previous-session.json"))?;
            let mut output = Vec::new();
            piik_native::diagnostics::snapshot().with_previous_session(Some(record))
                .write_archive(&mut output, "test", "test", "fixture", Default::default())?;
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(output))?;
            let previous: serde_json::Value = serde_json::from_reader(zip.by_name("previous-session.json")?)?;
            assert_eq!(previous["outcome"], "service_panic");
            assert!(previous["events"].as_array().unwrap().iter().any(|event|
                event["detail"]["message"] == format!("App window runtime ended: {expected}")));
            Ok(())
        })?;
        let previous: serde_json::Value = serde_json::from_slice(&std::fs::read(
            directory.path().join("diagnostics/previous-session.json"))?)?;
        assert_eq!(previous["outcome"], "service_panic");
    }
    Ok(())
}

impl Core {
    fn start(
        config: Config,
        port: Option<u16>,
        events: EventLoopProxy<ServiceEvent>,
        has_window: bool,
        site_trust: app::SiteTrust,
        browser_handoff: Option<oneshot::Receiver<app::BrowserModeRequest>>,
    ) -> Result<Self> {
        let (stop, stopped) = oneshot::channel();
        let quit = app::QuitCheck::default();
        let worker_quit = quit.clone();
        let worker = thread::Builder::new().name("piik-app".into()).spawn(move || {
            let completed = catch_unwind(AssertUnwindSafe(|| -> Result<()> {
                let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
                runtime.block_on(async {
                    // Only subscribe console control signals when a console already exists;
                    // integrated-window mode subscribes lazily after fallback attach_console().
                    let signal = if subscribe_shutdown_at_start(has_window) {
                        Some(piik_native::shutdown_signal()?)
                    } else {
                        None
                    };
                    let listener = app::listen(port).await?;
                    let launcher = url::Url::parse(&format!("http://{}/app", listener.local_addr()?))?;
                    let (ready, entry) = oneshot::channel();
                    let service = app::serve_owned(listener, config, async move {
                        match signal {
                            Some(signal) => tokio::select! { _ = stopped => {}, _ = signal => {} },
                            None => { let _ = stopped.await; }
                        }
                    }, Some(ready), has_window.then_some(worker_quit), site_trust, browser_handoff);
                    let service = async {
                        tokio::pin!(service);
                        tokio::select! {
                            result = &mut service => result,
                            entry = entry => {
                                if let Ok(entry) = entry { let _ = events.send_event(ServiceEvent::Ready { entry, launcher }); }
                                service.await
                            },
                        }
                    };
                    if has_window {
                        tokio::pin!(service);
                        tokio::select! {
                            result = &mut service => result,
                            () = window_loop::sample(&events) => service.await,
                        }
                    } else {
                        service.await
                    }
                })
            }));
            let _ = events.send_event(ServiceEvent::Finished);
            completed
        })?;
        Ok(Self {
            stop: Some(stop),
            worker: Some(worker),
            quit,
        })
    }
    fn stop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
    fn finish(mut self, window: Result<()>, failure: &mut &'static str) -> Result<()> {
        self.stop();
        let service = self.worker.take().expect("App worker").join().and_then(|result| result);
        if window.is_ok() {
            match &service {
                Err(_) => *failure = "service_panic",
                Ok(Err(_)) => *failure = "service_error",
                _ => (),
            }
        }
        window.and_then(|()| service.map_err(|payload| {
            let cause = payload.downcast_ref::<String>().map(String::as_str)
                .or_else(|| payload.downcast_ref::<&str>().copied());
            match cause {
                Some(text) => anyhow::anyhow!("App service thread panicked: {text}"),
                None => anyhow::anyhow!("App service thread panicked"),
            }
        })?)
    }
}
impl Drop for Core {
    fn drop(&mut self) {
        self.stop();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

// The App service selects the workspace origin. Page links cannot select another one.
#[derive(Clone, Default)]
struct WorkspaceOrigins {
    launcher: Option<url::Origin>,
    site: Option<url::Origin>,
    opening: Option<(url::Origin, bool)>,
    local_room: Option<url::Origin>,
}
impl WorkspaceOrigins {
    fn launcher_from_site(&self, source: &str, current: &str, settings: bool) -> Option<String> {
        let launcher = self.launcher.as_ref()?;
        let site = self.site.as_ref()?;
        let page = url::Url::parse(current).ok()?;
        let sender = url::Url::parse(source).ok()?;
        // The current document can supersede a pending channel until it commits.
        // A return already headed to the launcher needs no second navigation.
        if self.opening.as_ref().is_some_and(|(pending, _)| pending == launcher)
            || &page.origin() != site || &sender.origin() != site
            || (site == launcher && !self.local_channel_document(current))
            || !matches!(page.scheme(), "http" | "https") || !matches!(sender.scheme(), "http" | "https")
        {
            return None;
        }
        let mut target = format!("{}/app{}", launcher.ascii_serialization(), if settings { "?settings=1" } else { "" });
        if site != launcher {
            target.push_str("#recent=");
            target.extend(url::form_urlencoded::byte_serialize(site.ascii_serialization().as_bytes()));
        }
        Some(target)
    }

    // The launcher adds presentation and App affinity for a fresh document. Only
    // a room destination in the current verified workspace can keep that document.
    fn popup_room(&self, current: &str, target: &str) -> Option<url::Url> {
        let url = url::Url::parse(target).ok()?;
        if !self.channel_document(current) || !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty() || url.password().is_some()
        {
            return None;
        }
        self.room_navigation(current, target)
    }

    fn room_navigation(&self, current: &str, target: &str) -> Option<url::Url> {
        let mut current = url::Url::parse(current).ok()?;
        let target = url::Url::parse(target).ok()?;
        let route_query = |key: &str| !matches!(key, "piik-app-port" | "piik-preferences");
        if self.opening.is_some()
            || self.site.as_ref() != Some(&current.origin())
            || current.origin() != target.origin()
            || current.path() != target.path()
            || !current.query_pairs().filter(|(key, _)| route_query(key))
                .eq(target.query_pairs().filter(|(key, _)| route_query(key)))
        {
            return None;
        }
        let mut fragment = url::form_urlencoded::Serializer::new(String::new());
        let mut room = false;
        for (key, value) in url::form_urlencoded::parse(target.fragment()?.as_bytes()) {
            match key.as_ref() {
                "room" | "r" if !value.is_empty() => {
                    room = true;
                    fragment.append_pair(&key, &value);
                }
                "invite" | "i" => { fragment.append_pair(&key, &value); }
                "l" if value == "m" => { fragment.append_pair(&key, &value); }
                "piik-app" | "piik-lang" | "piik-theme" | "piik-layout" => {}
                _ => return None,
            }
        }
        if !room {
            return None;
        }
        current.set_fragment(Some(&fragment.finish()));
        Some(current)
    }

    fn commit_opening(&mut self, loaded: Option<&url::Origin>) -> bool {
        let Some((origin, local)) = self.opening.as_ref() else { return false };
        if loaded != Some(origin) { return false; }
        self.local_room = local.then(|| origin.clone());
        self.site = Some(origin.clone());
        self.opening = None;
        true
    }

    fn local_channel_document(&self, address: &str) -> bool {
        url::Url::parse(address).is_ok_and(|url| {
            let origin = Some(url.origin());
            (origin == self.local_room || origin == self.launcher) && matches!(url.path(), "/" | "/index.html")
        })
    }
    fn channel_document(&self, address: &str) -> bool {
        url::Url::parse(address).is_ok_and(|url| {
            let origin = Some(url.origin());
            (origin == self.site || origin == self.local_room || origin == self.launcher)
                && matches!(url.path(), "/" | "/index.html")
        })
    }
    fn is_docs_url(url: &url::Url) -> bool {
        matches!(url.scheme(), "http" | "https")
            && (url.path() == "/docs" || url.path().starts_with("/docs/"))
    }

    fn handles_with(&self, address: &str, open_external: bool, open: impl FnOnce(&str)) -> bool {
        if address == "about:blank" {
            return true;
        }
        let Ok(url) = url::Url::parse(address) else { return false };
        let origin = url.origin();
        if !Self::is_docs_url(&url)
            && matches!(url.scheme(), "http" | "https" | "blob")
            && (self.launcher.as_ref() == Some(&origin) || self.site.as_ref() == Some(&origin) || self.opening.as_ref().is_some_and(|(pending, _)| pending == &origin))
        {
            return true;
        }
        if open_external && matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none() {
            open(url.as_str());
        }
        false
    }

    fn handles(&self, address: &str, open_external: bool) -> bool {
        self.handles_with(address, open_external, open_external_url)
    }

    fn main_new_window_with(&self, address: &str, open: impl FnOnce(&str)) -> MainNewWindow {
        if !self.handles_with(address, true, open) {
            return MainNewWindow::Deny;
        }
        if url::Url::parse(address).is_ok_and(|page| {
            self.launcher.as_ref() == Some(&page.origin()) && page.path() == "/app"
                && page.query_pairs().any(|(key, _)| key == "bookmarks")
                && shows_bookmark_address(&page)
        }) {
            return MainNewWindow::OpenBookmarksAddress;
        }
        MainNewWindow::CreatePopup
    }

    fn main_new_window(&self, address: &str) -> MainNewWindow {
        self.main_new_window_with(address, open_external_url)
    }
}

fn shows_bookmark_address(page: &url::Url) -> bool {
    page.fragment().is_some_and(|hash| url::form_urlencoded::parse(hash.as_bytes()).any(|(key, _)| key == "address"))
}

// The list consumes its initial site fragment. Focusing it again must not reload a draft.
fn navigate_bookmarks(current: &str, target: &url::Url) -> bool {
    current != target.as_str() && (shows_bookmark_address(target)
        || url::Url::parse(current).is_ok_and(|page| shows_bookmark_address(&page)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MainNewWindow {
    CreatePopup,
    OpenBookmarksAddress,
    Deny,
}

fn open_external_url(target: &str) {
    if let Err(error) = webbrowser::open(target) {
        eprintln!("Open link in browser: {error}");
    }
}

#[cfg(test)]
#[test]
fn room_panel_only_follows_room_fragments_in_the_current_workspace() {
    let current = "https://site.example/?piik-app-port=19883#room=two";
    let origins = WorkspaceOrigins {
        site: Some(url::Url::parse(current).unwrap().origin()),
        ..WorkspaceOrigins::default()
    };
    let link = "https://site.example/#room=one&invite=key";
    assert!(origins.handles_with(link, true, |_| panic!("external")));
    assert_eq!(origins.popup_room(current, link).unwrap().as_str(),
        "https://site.example/?piik-app-port=19883#room=one&invite=key");
    for other in [
        "about:blank", "blob:https://site.example/id", "https://site.example/docs#room=one",
        "https://site.example/app?approve=token", "https://site.example/?new=1#room=one",
        "https://user@site.example/#room=one", "https://other.example/#room=one",
    ] {
        assert!(origins.popup_room(current, other).is_none());
    }
}

#[cfg(test)]
#[test]
fn workspace_room_navigation_ignores_launch_metadata_but_preserves_routing() {
    let current = "https://site.example/view?layout=screen&label=two+words#room=one";
    let mut origins = WorkspaceOrigins {
        site: Some(url::Url::parse(current).unwrap().origin()),
        ..WorkspaceOrigins::default()
    };
    let target = "https://site.example/view?layout=screen&label=two%20words&piik-app-port=19883&piik-preferences=theme#room=two&invite=key&piik-app=1&piik-theme=dark&piik-layout=minimal";
    assert_eq!(
        origins.room_navigation(current, target).unwrap().as_str(),
        "https://site.example/view?layout=screen&label=two+words#room=two&invite=key"
    );
    let compact = "r=MDEyMzQ1Njc4OWFiY2RlZg&i=ZmVkY2JhOTg3NjU0MzIxMA&l=m";
    let incoming = target.replace("room=two&invite=key", compact);
    assert_eq!(origins.room_navigation(current, &incoming).unwrap().fragment(), Some(compact));
    for target in [
        target.replace("site.example", "elsewhere.example"),
        target.replace("/view?", "/other?"),
        target.replace("layout=screen", "layout=room"),
        target.replace("#room=two", "&layout=room#room=two"),
        target.replace("room=two", "owner=key"),
        target.replace("piik-theme=dark", "owner=key"),
    ] {
        assert!(origins.room_navigation(current, &target).is_none());
    }
    origins.opening = origins.site.take().map(|origin| (origin, false));
    assert!(origins.room_navigation(current, target).is_none());
}

#[cfg(test)]
#[test]
fn return_to_launcher_requires_the_current_workspace_and_drops_site_parameters() {
    let launcher = url::Url::parse("http://127.0.0.1:19883/app").unwrap();
    let site = url::Url::parse("https://user:pass@SITE.example:443/path?start=1#recent=other").unwrap();
    let mut origins = WorkspaceOrigins {
        launcher: Some(launcher.origin()),
        site: Some(site.origin()),
        ..Default::default()
    };
    let target = origins.launcher_from_site(site.as_str(), site.as_str(), false);
    assert_eq!(target.as_deref(), Some("http://127.0.0.1:19883/app#recent=https%3A%2F%2Fsite.example"));
    assert_eq!(origins.launcher_from_site(site.as_str(), site.as_str(), true).as_deref(),
        Some("http://127.0.0.1:19883/app?settings=1#recent=https%3A%2F%2Fsite.example"));
    assert!(origins.launcher_from_site(launcher.as_str(), site.as_str(), true).is_none());
    assert!(origins.launcher_from_site(launcher.as_str(), site.as_str(), false).is_none());
    assert!(origins.launcher_from_site(site.as_str(), launcher.as_str(), false).is_none());
    let pending = url::Url::parse("https://next.example/#room=other").unwrap();
    origins.opening = Some((pending.origin(), false));
    assert!(origins.launcher_from_site(pending.as_str(), site.as_str(), false).is_none());
    assert!(origins.launcher_from_site(site.as_str(), pending.as_str(), false).is_none());
    assert!(origins.launcher_from_site(pending.as_str(), pending.as_str(), false).is_none());
    assert_eq!(origins.launcher_from_site(site.as_str(), site.as_str(), false), target);
    assert_eq!(origins.launcher_from_site(site.as_str(), site.as_str(), true).as_deref(),
        Some("http://127.0.0.1:19883/app?settings=1#recent=https%3A%2F%2Fsite.example"));

    origins.opening = Some((launcher.origin(), false));
    assert!(origins.launcher_from_site(site.as_str(), site.as_str(), false).is_none());
    assert!(!origins.commit_opening(Some(&pending.origin())));
    assert_eq!(origins.site, Some(site.origin()));
    assert!(origins.commit_opening(Some(&launcher.origin())));
    assert!(origins.launcher_from_site(site.as_str(), site.as_str(), false).is_none());
    assert!(origins.launcher_from_site(launcher.as_str(), launcher.as_str(), false).is_none());
    let local = "http://127.0.0.1:19883/?start=1";
    assert_eq!(origins.launcher_from_site(local, local, false).as_deref(), Some(launcher.as_str()));

    let ipv6 = "http://[2001:db8::1]:8080/";
    origins.site = Some(url::Url::parse(ipv6).unwrap().origin());
    assert_eq!(origins.launcher_from_site(ipv6, ipv6, false).as_deref(),
        Some("http://127.0.0.1:19883/app#recent=http%3A%2F%2F%5B2001%3Adb8%3A%3A1%5D%3A8080"));
}

#[cfg(test)]
#[test]
fn pending_site_keeps_current_local_overlay_until_commit() {
    let local = url::Url::parse("http://localhost:9800/").unwrap();
    let next = url::Url::parse("http://localhost:9801/").unwrap();
    let mut origins = WorkspaceOrigins {
        site: Some(local.origin()),
        local_room: Some(local.origin()),
        opening: Some((next.origin(), false)),
        ..WorkspaceOrigins::default()
    };
    assert!(!origins.commit_opening(Some(&local.origin())));
    assert!(origins.local_channel_document(local.as_str()));
    assert!(origins.commit_opening(Some(&next.origin())));
    assert!(!origins.local_channel_document(local.as_str()));
}

#[cfg(test)]
#[test]
fn verified_external_channel_enables_overlay_without_relaxing_local_reveal() {
    let launcher = url::Url::parse("http://127.0.0.1:19883/app").unwrap();
    let external = url::Url::parse("https://channel.example/").unwrap();
    let pending = url::Url::parse("https://next.example/").unwrap();
    let mut origins = WorkspaceOrigins {
        launcher: Some(launcher.origin()),
        site: Some(external.origin()),
        opening: Some((pending.origin(), false)),
        local_room: None,
    };
    assert!(origins.channel_document("https://channel.example/"));
    assert!(origins.channel_document("https://channel.example/index.html"));
    assert!(!origins.local_channel_document("https://channel.example/"));
    assert!(!origins.local_channel_document("https://channel.example/index.html"));
    assert!(!origins.channel_document("https://channel.example/docs"));
    assert!(!origins.channel_document("http://127.0.0.1:19883/app"));
    assert!(!origins.channel_document("https://other.example/"));
    assert!(!origins.channel_document("https://next.example/"));
    assert!(origins.commit_opening(Some(&pending.origin())));
    assert!(!origins.channel_document("https://channel.example/"));
    assert!(origins.channel_document("https://next.example/"));
    assert!(!origins.local_channel_document("https://next.example/"));
}

#[cfg(test)]
#[test]
fn top_resize_messages_accept_only_top_edges() {
    assert_eq!(TopResize::from_ipc("resize:n"), Some(TopResize::North));
    assert_eq!(TopResize::from_ipc("resize:nw"), Some(TopResize::NorthWest));
    assert_eq!(TopResize::from_ipc("resize:ne"), Some(TopResize::NorthEast));
    for invalid in ["resize:s", "resize:e", "resize:w", "resize:", "drag"] {
        assert_eq!(TopResize::from_ipc(invalid), None);
    }
    for (edge, expected) in [
        ("n", TopResize::North),
        ("nw", TopResize::NorthWest),
        ("ne", TopResize::NorthEast),
    ] {
        let parsed: ContentMessage = serde_json::from_str(&format!(r#"{{"kind":"resize","edge":"{edge}"}}"#)).unwrap();
        assert!(matches!(parsed, ContentMessage::Resize { edge: got } if got == expected));
    }
    for invalid in [r#"{"kind":"resize","edge":"s"}"#, r#"{"kind":"resize"}"#] {
        assert!(serde_json::from_str::<ContentMessage>(invalid).is_err());
    }
}

#[cfg(test)]
#[test]
fn bookmarks_switch_in_and_out_of_address_details_without_reloading_the_list() {
    let list = url::Url::parse("http://127.0.0.1:19883/app?bookmarks=1#piik-app=1&site=https%3A%2F%2Fchannel.example").unwrap();
    let mut address = list.clone();
    address.set_fragment(Some("piik-app=1&address=https%3A%2F%2Fchannel.example"));
    let mut consumed = list.clone();
    consumed.set_fragment(None);
    assert!(navigate_bookmarks(consumed.as_str(), &address));
    assert!(navigate_bookmarks(address.as_str(), &list));
    assert!(!navigate_bookmarks(address.as_str(), &address));
    assert!(!navigate_bookmarks(consumed.as_str(), &list));
}

#[cfg(test)]
#[test]
fn docs_paths_open_in_system_browser_from_main_and_popup_windows() {
    let launcher = url::Url::parse("http://127.0.0.1:19883/app").unwrap();
    let site = url::Url::parse("https://channel.example/view").unwrap();
    let pending = url::Url::parse("https://pending.example/").unwrap();
    let origins = WorkspaceOrigins {
        launcher: Some(launcher.origin()),
        site: Some(site.origin()),
        opening: Some((pending.origin(), false)),
        local_room: None,
    };

    for docs_url in [
        "http://127.0.0.1:19883/docs",
        "http://127.0.0.1:19883/docs/",
        "http://127.0.0.1:19883/docs/troubleshooting.html#when-video-will-not-connect",
        "https://channel.example/docs/zh/network.html#campus-networks-and-strict-nat",
        "https://pending.example/docs/sharing.html",
    ] {
        // MainWindow new-window handler denies spawning a chromeless PopupWindow and opens externally.
        let mut main_opened = None;
        assert_eq!(
            origins.main_new_window_with(docs_url, |target| main_opened = Some(target.to_string())),
            MainNewWindow::Deny,
            "MainWindow should deny popup for {docs_url}",
        );
        assert_eq!(main_opened.as_deref(), Some(docs_url));

        // PopupWindow new-window handler (handles(&url, true) + Deny) opens externally instead of swallowing the click.
        let mut popup_opened = None;
        assert!(
            !origins.handles_with(docs_url, true, |target| popup_opened = Some(target.to_string())),
            "PopupWindow should not keep {docs_url} in-workspace",
        );
        assert_eq!(popup_opened.as_deref(), Some(docs_url));

        // Non-user-initiated navigation does not launch an external browser.
        let mut silent_opened = None;
        assert!(!origins.handles_with(docs_url, false, |target| silent_opened = Some(target.to_string())));
        assert!(silent_opened.is_none());
    }

    // Credentialed /docs/ URLs are neither handled in-workspace nor passed to the system browser.
    let mut credentialed_opened = None;
    assert_eq!(
        origins.main_new_window_with(
            "https://user:pass@channel.example/docs/troubleshooting.html",
            |target| credentialed_opened = Some(target.to_string()),
        ),
        MainNewWindow::Deny,
    );
    assert!(credentialed_opened.is_none());

    // Same-origin workspace, approval, bookmarks, popup, and non-/docs/ prefix routes stay intact.
    let mut bookmarks_opened = None;
    assert_eq!(
        origins.main_new_window_with(
            "http://127.0.0.1:19883/app?bookmarks#address",
            |target| bookmarks_opened = Some(target.to_string()),
        ),
        MainNewWindow::OpenBookmarksAddress,
    );
    assert!(bookmarks_opened.is_none());

    for internal_url in [
        "about:blank",
        "http://127.0.0.1:19883/app?approve=token",
        "https://channel.example/view#room=one",
        "https://channel.example/docs-archive",
        "blob:https://channel.example/00000000-0000-0000-0000-000000000000",
    ] {
        let mut opened = None;
        assert_eq!(
            origins.main_new_window_with(internal_url, |target| opened = Some(target.to_string())),
            MainNewWindow::CreatePopup,
            "MainWindow should still allow workspace popup for {internal_url}",
        );
        assert!(opened.is_none());
    }
}

#[derive(Debug, PartialEq, Eq)]
enum BrowserAction {
    SwitchLauncher,
    Open(url::Url),
}

fn open_browser_handoff_target(
    origins: &WorkspaceOrigins,
    current: &str,
    user_action: bool,
) -> Option<BrowserAction> {
    if !user_action || origins.opening.is_some() {
        return None;
    }
    let launcher = origins.launcher.as_ref()?;
    let page = app::browser_page(&launcher.ascii_serialization(), current)?;
    let origin = page.origin();
    if &origin == launcher && page.path() == "/app" {
        return Some(BrowserAction::SwitchLauncher);
    }
    (origins.site.as_ref() == Some(&origin) || origins.local_room.as_ref() == Some(&origin))
        .then_some(BrowserAction::Open(page))
}

#[cfg(test)]
#[test]
fn browser_handoff_opens_the_current_channel_without_switching_modes() {
    let launcher = "http://127.0.0.1:19883/app";
    let channel = "https://site.example/view?lang=en#r=room&i=invite";
    let mut origins = WorkspaceOrigins {
        launcher: Some(url::Url::parse(launcher).unwrap().origin()),
        site: Some(url::Url::parse(channel).unwrap().origin()),
        ..Default::default()
    };
    assert_eq!(open_browser_handoff_target(&origins, &format!("{launcher}/?start=1#open=demo"), true),
        Some(BrowserAction::SwitchLauncher));
    assert_eq!(open_browser_handoff_target(&origins, channel, true),
        Some(BrowserAction::Open(url::Url::parse(channel).unwrap())));
    for page in [launcher, channel] {
        assert!(open_browser_handoff_target(&origins, page, false).is_none());
    }
    for page in ["http://127.0.0.1:19884/app", "https://other.example/", "http://127.0.0.1:19883/",
        "https://user:pass@site.example/", "blob:https://site.example/id"] {
        assert!(open_browser_handoff_target(&origins, page, true).is_none());
    }
    origins.opening = Some((origins.launcher.clone().unwrap(), false));
    assert!(open_browser_handoff_target(&origins, channel, true).is_none());
    origins.commit_opening(origins.launcher.clone().as_ref());
    assert!(open_browser_handoff_target(&origins, channel, true).is_none());
    assert!(matches!(open_browser_handoff_target(&origins, "http://127.0.0.1:19883/#r=room", true),
        Some(BrowserAction::Open(_))));
}

// Block cross-document history before routing a URL, including the initial
// about:blank. Same-document room history and editing stay with the page.
fn workspace_history(kind: Option<COREWEBVIEW2_NAVIGATION_KIND>) -> bool {
    kind == Some(COREWEBVIEW2_NAVIGATION_KIND_BACK_OR_FORWARD)
}

#[cfg(test)]
#[test]
fn workspace_keeps_reload_and_explicit_navigation() {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_NAVIGATION_KIND_NEW_DOCUMENT, COREWEBVIEW2_NAVIGATION_KIND_RELOAD,
    };
    assert!(workspace_history(Some(COREWEBVIEW2_NAVIGATION_KIND_BACK_OR_FORWARD)));
    assert!(!workspace_history(Some(COREWEBVIEW2_NAVIGATION_KIND_NEW_DOCUMENT)));
    assert!(!workspace_history(Some(COREWEBVIEW2_NAVIGATION_KIND_RELOAD)));
    assert!(!workspace_history(None));
}

fn workspace_menu_command(name: &str) -> bool {
    matches!(name,
        "cut" | "copy" | "paste" | "pasteAndMatchStyle" | "undo" | "redo" | "selectAll"
        | "emoji" | "spellcheck" | "spellCheckSuggestion" | "addToDictionary"
        | "copyLinkLocation" | "copyLinkText" | "copyImage" | "copyImageLocation"
    )
}

// Keep WebView2's localized commands and their native enabled states. Older
// runtimes without ContextMenuRequested keep their default menu.
fn workspace_menu(view: &WebView) {
    use webview2_com::{ContextMenuRequestedEventHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2_11};
    use windows_core::Interface;
    unsafe {
        let Ok(browser) = view.webview().cast::<ICoreWebView2_11>() else { return };
        let _ = browser.add_ContextMenuRequested(
            &ContextMenuRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };
                let items = args.MenuItems()?;
                let mut count = 0;
                items.Count(&mut count)?;
                let mut retained = false;
                for index in (0..count).rev() {
                    let item = items.GetValueAtIndex(index)?;
                    let mut name = windows_core::PWSTR::null();
                    item.Name(&mut name)?;
                    if workspace_menu_command(&webview2_com::take_pwstr(name)) {
                        retained = true;
                    } else {
                        items.RemoveValueAtIndex(index)?;
                    }
                }
                if !retained { args.SetHandled(true)?; }
                Ok(())
            })),
            &mut Default::default(),
        );
    }
}

fn workspace_navigation(
    view: &WebView,
    origins: Rc<RefCell<WorkspaceOrigins>>,
    browser_switch: Option<EventLoopProxy<ServiceEvent>>,
) -> Result<()> {
    unsafe {
        view.webview().add_NavigationStarting(
            &webview2_com::NavigationStartingEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                use windows_core::Interface;
                let kind = args.cast::<ICoreWebView2NavigationStartingEventArgs3>().and_then(|event| {
                    let mut kind = COREWEBVIEW2_NAVIGATION_KIND::default();
                    event.NavigationKind(&mut kind)?;
                    Ok(kind)
                });
                if workspace_history(kind.ok()) {
                    return args.SetCancel(true);
                }
                let mut uri = windows_core::PWSTR::null();
                args.Uri(&mut uri)?;
                let mut redirected = Default::default();
                args.IsRedirected(&mut redirected)?;
                let mut user_initiated = Default::default();
                args.IsUserInitiated(&mut user_initiated)?;
                let address = webview2_com::take_pwstr(uri);
                let external = user_initiated.as_bool() && !redirected.as_bool();
                if address == "piik://open-browser" {
                    args.SetCancel(true)?;
                    if let Some(sender) = sender {
                        let mut current = windows_core::PWSTR::null();
                        sender.Source(&mut current)?;
                        let action = open_browser_handoff_target(&origins.borrow(), &webview2_com::take_pwstr(current), external);
                        match action {
                            // Opening a channel must leave the window and its calls running.
                            Some(BrowserAction::Open(page)) => open_external_url(page.as_str()),
                            Some(BrowserAction::SwitchLauncher) => {
                                if let Some(events) = &browser_switch {
                                    let _ = events.send_event(ServiceEvent::SwitchToBrowser);
                                }
                            }
                            None => {}
                        }
                    }
                    return Ok(());
                }
                let allowed = origins.borrow().handles(&address, external);
                args.SetCancel(!allowed)
            })),
            &mut Default::default(),
        )?;
    }
    Ok(())
}

struct PopupWindow {
    overlay_document: Option<u64>,
    overlay_token: uuid::Uuid,
    overlay_mode: std::cell::Cell<popup::Mode>,
    caption: caption::Caption,
    content: WebView,
    window: Rc<Window>,
}
impl PopupWindow {
    fn new(
        window: Rc<Window>,
        overlay_document: Option<u64>,
        focused: bool,
        environment: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment,
        events: EventLoopProxy<ServiceEvent>,
        pending: PendingPermissions,
        origins: Rc<RefCell<WorkspaceOrigins>>,
        controls: &WindowControls,
    ) -> Result<Self> {
        let id = window.id();
        let presentation = events.clone();
        let title_events = events.clone();
        let load_events = events.clone();
        let document = Rc::new(std::cell::Cell::new(0u64));
        let loading_document = document.clone();
        let token = uuid::Uuid::new_v4();
        let mut builder = WebViewBuilder::new().with_focused(focused);
        if overlay_document.is_some() {
            builder = builder.with_transparent(true)
                .with_initialization_script_for_main_only(popup::overlay_script(token), true);
        }
        let webview = builder.with_environment(environment)
            .with_new_window_req_handler({
                let origins = origins.clone();
                let room_events = events.clone();
                move |url, _| {
                    if origins.borrow().handles(&url, true) && overlay_document.is_some() {
                        let _ = room_events.send_event(ServiceEvent::PopupRoom(token, url.to_string()));
                    }
                    NewWindowResponse::Deny
                }
            })
            .with_initialization_script(SYSTEM_PRESENTATION)
            .with_initialization_script_for_main_only("window.piikNativeActive = false;", true)
            .with_initialization_script(download::SCRIPT)
            .with_document_title_changed_handler(move |title| { let _ = title_events.send_event(ServiceEvent::PopupTitle(id, title)); })
            .with_on_page_load_handler(move |event, url| {
                if matches!(event, PageLoadEvent::Started) {
                    loading_document.set(loading_document.get().wrapping_add(1));
                    let _ = load_events.send_event(ServiceEvent::ContentChanged(id, Some(url)));
                } else {
                    let _ = load_events.send_event(ServiceEvent::PopupLoaded(id));
                }
            })
            .with_ipc_handler(move |request| {
                if let Ok(message) = serde_json::from_str::<popup::Message>(request.body()) {
                    let _ = presentation.send_event(ServiceEvent::PopupPresentation(id, message));
                } else if let Ok(ContentMessage::Appearance { theme, language, material }) = serde_json::from_str(request.body()) {
                    let _ = presentation.send_event(ServiceEvent::PopupAppearance(id, theme, language, material));
                }
            })
            .build_as_child(window.as_ref())?;
        let failures = events.clone();
        on_process_exit(&webview, "popup", move || {
            let _ = failures.send_event(ServiceEvent::PopupClosed(id));
        })?;
        disable_drag_regions(&webview);
        let download_events = events.clone();
        workspace_menu(&webview);
        workspace_navigation(&webview, origins, None)?;
        download::install(&webview, Some(Rc::new(move |url, status| {
            let _ = download_events.send_event(ServiceEvent::Download(id, url, status));
        })), None)?;
        activity::install(&window, events.clone(), false)?;
        let caption = caption::Caption::new(&window, &webview, events.clone(), controls, true)?;
        caption.title(APP_NAME);
        caption.layout(&window, &webview, controls);
        permissions(&webview, id, document, pending, events.clone())?;
        let closed = events.clone();
        // The WebView closes its container; this adapter retires the top-level window.
        unsafe {
            webview.webview().add_WindowCloseRequested(
                &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                    let _ = closed.send_event(ServiceEvent::PopupClosed(id));
                    Ok(())
                })), &mut Default::default(),
            )?;
        }
        Ok(Self {
            overlay_document, overlay_token: token,
            overlay_mode: std::cell::Cell::new(popup::Mode::Panel), caption, content: webview, window,
        })
    }

    fn layout(&self, controls: &WindowControls) {
        let pinned = self.overlay_mode.get().pinned();
        let _ = self.caption.view.set_visible(!pinned);
        if pinned {
            let _ = self.content.set_bounds(wry::Rect {
                position: LogicalPosition::new(0.0, 0.0).into(),
                size: self.window.inner_size().into(),
            });
        } else {
            self.caption.layout(&self.window, &self.content, controls);
        }
    }
    fn hide(&self) {
        self.window.set_visible(false);
    }

    fn set_overlay_mode(&self, mode: popup::Mode, opacity: u8, controls: &WindowControls, opener: &MainWindow) {
        let pinned = mode.pinned();
        if self.overlay_mode.get() == mode {
            if pinned {
                self.set_overlay_opacity(opacity);
            }
            return;
        }
        if self.window.set_ignore_cursor_events(pinned).is_err() {
            return;
        }
        let previous = self.overlay_mode.replace(mode);
        self.window.set_focusable(!pinned);
        if previous.pinned() != pinned {
            use tao::platform::windows::WindowExtWindows;
            self.window.set_undecorated_shadow(!pinned);
            self.layout(controls);
        }
        self.window.set_always_on_top(true);
        if pinned {
            self.set_overlay_opacity(opacity);
        }
        if previous.pinned() && !pinned {
            self.window.set_focus();
            let _ = self.content.focus();
        } else if pinned && activity::foreground(&self.window) {
            opener.window.set_focus();
            let _ = opener.content.focus();
        }
    }

    fn set_overlay_opacity(&self, opacity: u8) {
        use tao::platform::windows::WindowExtWindows;
        use windows::Win32::{
            Foundation::{COLORREF, HWND},
            UI::WindowsAndMessaging::{SetLayeredWindowAttributes, LWA_ALPHA},
        };
        let alpha = ((u16::from(opacity) * 255 + 50) / 100) as u8;
        let hwnd = HWND(self.window.hwnd() as _);
        // Per-pixel panels send 100 and draw their own backgrounds. Older panels
        // still use whole-window alpha. Tao removes WS_EX_LAYERED on unlock.
        // SAFETY: this popup owns the live HWND on the UI thread.
        let _ = unsafe { SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha, LWA_ALPHA) };
    }

    fn follow_main_appearance(&self, launcher: Option<&url::Url>, theme: &Theme, language: Language) {
        let Some(page) = self.content.url().ok().and_then(|url| url::Url::parse(&url).ok()) else {
            return;
        };
        if launcher.is_some_and(|url| url.origin() == page.origin())
            && page.path() == "/app"
            && page.query_pairs().any(|(key, _)| key == "bookmarks")
        {
            let origin = serde_json::json!(page.origin().ascii_serialization());
            let appearance = serde_json::json!({ "theme": theme.code(), "language": language.code() });
            let _ = self.content.evaluate_script(&format!(
                "if(location.origin==={origin}&&location.pathname==='/app'&&new URLSearchParams(location.search).has('bookmarks'))window.dispatchEvent(new CustomEvent('piik-window-appearance',{{detail:{appearance}}}));"
            ));
        }
    }
}
type Popups = Rc<RefCell<Vec<PopupWindow>>>;

fn retire_popups(
    popups: &Popups,
    retiring: &mut Vec<PopupWindow>,
    bookmarks_window: &mut Option<WindowId>,
    events: &EventLoopProxy<ServiceEvent>,
    mut should_retire: impl FnMut(&PopupWindow) -> bool,
) {
    let was_empty = retiring.is_empty();
    let mut live = popups.borrow_mut();
    let mut kept = Vec::with_capacity(live.len());
    for child in live.drain(..) {
        if should_retire(&child) {
            child.window.set_visible(false);
            if *bookmarks_window == Some(child.window.id()) {
                *bookmarks_window = None;
            }
            retiring.push(child);
        } else {
            kept.push(child);
        }
    }
    *live = kept;
    drop(live);
    if was_empty && !retiring.is_empty() {
        let _ = events.send_event(ServiceEvent::RetirePopups);
    }
}

fn install_site_trust(view: &WebView, trust: crate::app_tls::Trust) -> Result<()> {
    use rustls::pki_types::{pem::PemObject, CertificateDer};
    use windows_core::Interface;
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_14, COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW,
            COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL,
            COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID,
        },
        ServerCertificateErrorDetectedEventHandler,
    };
    // SAFETY: the live WebView is owned by this UI thread for the handler's lifetime.
    unsafe {
        // The certificate event was added after ordinary HTTPS navigation.
        // Older runtimes can still load the launcher and trusted channels.
        let certificates = match view.webview().cast::<ICoreWebView2_14>() {
            Ok(view) => view,
            Err(error) if error.code() == windows::Win32::Foundation::E_NOINTERFACE => {
                log::warn!(target: "piik.app", "WebView2 lacks ICoreWebView2_14, using system certificate handling");
                return Ok(());
            }
            Err(error) => return Err(error).context("Query WebView2 certificate support"),
        };
        certificates.add_ServerCertificateErrorDetected(
            &ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()); };
                let mut uri = windows_core::PWSTR::null();
                args.RequestUri(&mut uri)?;
                let url = webview2_com::take_pwstr(uri);
                let mut status = Default::default();
                args.ErrorStatus(&mut status)?;
                if status == COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID {
                    let mut pem = windows_core::PWSTR::null();
                    args.ServerCertificate()?.ToPemEncoding(&mut pem)?;
                    let pem = webview2_com::take_pwstr(pem);
                    if CertificateDer::from_pem_slice(pem.as_bytes()).is_ok_and(|cert| trust.matches(&url, cert.as_ref())) {
                        return args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW);
                    }
                }
                args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL)
            })),
            &mut 0,
        )?;
    }
    Ok(())
}

// Fields drop in this order: both WebViews retire before their native owner.
struct MainWindow {
    origins: Rc<RefCell<WorkspaceOrigins>>,
    navigation: app::WindowNavigation,
    receipts: Rc<download::ReceiptBook>,
    document: Rc<std::cell::Cell<u64>>,
    error_page: Rc<std::cell::Cell<Option<u64>>>,
    caption: caption::Caption,
    content: WebView,
    window: Rc<Window>,
}
impl MainWindow {
    fn tray_menu(&self) -> tray::Menu {
        tray::Menu::workspace(self.document.get(), self.error_page.get())
    }

    fn current_document(&self, source: &str, generation: u64) -> bool {
        if generation != self.document.get() || !self.navigation.available() { return false; }
        let origin = url::Url::parse(source).ok().map(|url| url.origin());
        origin.is_some() && origin == self.origins.borrow().site
            && self.content.url().ok().and_then(|url| url::Url::parse(&url).ok()).map(|url| url.origin()) == origin
    }

    fn open_workspace(&self, url: &str, local: bool) -> wry::Result<()> {
        self.origins.borrow_mut().opening = url::Url::parse(url).ok().map(|page| (page.origin(), local));
        let result = self.content.load_url(url);
        if result.is_err() { self.origins.borrow_mut().opening.take(); }
        result
    }

    fn background(&self, tray: Option<&tray::Tray>) {
        if tray.is_some_and(tray::Tray::can_hide) { self.window.set_visible(false); }
        else { self.window.set_visible(true); self.window.set_minimized(true); }
    }
    fn hide(&self) {
        self.window.set_visible(false);
    }

    fn new(
        target: &EventLoopWindowTarget<ServiceEvent>,
        events: EventLoopProxy<ServiceEvent>,
        context: &mut WebContext,
        receipts: Rc<download::ReceiptBook>,
        pending: PendingPermissions,
        popups: Popups,
        trust: crate::app_tls::Trust,
        controls: &WindowControls,
    ) -> Result<Self> {
        let window = Rc::new(
            window_builder()?
                .with_decorations(false)
                .with_undecorated_shadow(true)
                .with_inner_size(LogicalSize::new(1120.0, 760.0))
                .with_visible(false)
                .build(target)?,
        );
        fit_initial_window(&window);
        set_minimum_client_size(&window);
        let id = window.id();
        let popup_controls = *controls;
        let popup_target = target.clone();
        let popup_events = events.clone();
        let popup_pending = pending.clone();
        let content_events = events.clone();
        let load_events = events.clone();
        let document = Rc::new(std::cell::Cell::new(0u64));
        let loading_document = document.clone();
        let ipc_document = document.clone();
        let origins = Rc::new(RefCell::new(WorkspaceOrigins::default()));
        let popup_origins = origins.clone();
        let opener_generation = document.clone();
        let popup_opener = window.clone();
        let popup_trust = trust.clone();
        let content = WebViewBuilder::new_with_web_context(context).with_url("about:blank")
            .with_initialization_script(CAPABILITY)
            .with_initialization_script_for_main_only(TOP_RESIZE_SCRIPT, true)
            .with_initialization_script_for_main_only("Object.defineProperty(window, 'piikReturnToLauncher', { value: true });", true)
            .with_initialization_script_for_main_only("Object.defineProperty(window, 'piikOpenInBrowser', { value: true });", true)
            .with_initialization_script(reveal::SCRIPT)
            .with_initialization_script_for_main_only(watch_mount::SCRIPT, true)
            .with_initialization_script_for_main_only("window.piikNativeActive = false;", true)
            .with_initialization_script(download::SCRIPT)
            .with_on_page_load_handler(move |event, url| {
                // Wry maps Started to top-level ContentLoading, after cancellation is resolved.
                if matches!(event, PageLoadEvent::Started) {
                    loading_document.set(loading_document.get().wrapping_add(1));
                    let _ = load_events.send_event(ServiceEvent::ContentChanged(id, Some(url)));
                } else {
                    let _ = load_events.send_event(ServiceEvent::OverlayAvailable(url, loading_document.get()));
                }
            })
            .with_ipc_handler(move |request| {
                if let Ok(message) = serde_json::from_str::<popup::Overlay>(request.body()) {
                    let _ = content_events.send_event(ServiceEvent::VoiceOverlay(message, request.uri().to_string(), ipc_document.get()));
                    return;
                }
                if let Ok(request_body) = serde_json::from_str::<watch_mount::Request>(request.body()) {
                    let _ = content_events.send_event(ServiceEvent::Mount(request_body, request.uri().to_string(), ipc_document.get()));
                    return;
                }
                if let Ok(message) = serde_json::from_str::<reveal::Request>(request.body()) {
                    let _ = content_events.send_event(ServiceEvent::Reveal(message, request.uri().to_string(), ipc_document.get()));
                    return;
                }
                if let Ok(motion) = serde_json::from_str::<CaptionMotion>(request.body()) {
                    let _ = content_events.send_event(ServiceEvent::Caption(id, WindowAction::Motion(motion)));
                    return;
                }
                if let Ok(message) = serde_json::from_str::<ContentMessage>(request.body()) {
                    let event = match message {
                        ContentMessage::Sharing { active } => ServiceEvent::PageSharing(active, request.uri().to_string(), ipc_document.get()),
                        ContentMessage::ControlNotice { request: notice } =>
                            ServiceEvent::ControlNotice(notice, request.uri().to_string(), ipc_document.get()),
                        ContentMessage::Launcher { settings } => ServiceEvent::ReturnLauncher {
                            settings,
                            source: request.uri().to_string(), generation: ipc_document.get(),
                        },
                        other => ServiceEvent::Content(other),
                    };
                    let _ = content_events.send_event(event);
                }
            })
            .with_new_window_req_handler(move |url, features| {
                match popup_origins.borrow().main_new_window(&url) {
                    MainNewWindow::Deny => return NewWindowResponse::Deny,
                    MainNewWindow::OpenBookmarksAddress => {
                        let _ = popup_events.send_event(ServiceEvent::OpenBookmarksAddress(id));
                        return NewWindowResponse::Deny;
                    }
                    MainNewWindow::CreatePopup => {}
                }
                let create = || -> Result<NewWindowResponse> {
                    let focused = activity::foreground(&popup_opener);
                    let mut opener = windows_core::PWSTR::null();
                    unsafe { features.opener.webview.Source(&mut opener)?; }
                    let address = webview2_com::take_pwstr(opener);
                    let overlay_document = (url == "about:blank" && popup_origins.borrow().channel_document(&address))
                        .then(|| opener_generation.get());
                    let window = Rc::new(popup::builder(window_builder()?, features.size, features.position, &popup_controls)
                        .with_transparent(overlay_document.is_some())
                        // WebView2 supplies the pixels. A redirected host with a frame shadow
                        // can paint white behind transparent content even before pinning.
                        .with_no_redirection_bitmap(overlay_document.is_some())
                        .with_focused(focused).with_decorations(false).with_undecorated_shadow(true).build(&popup_target)?);
                    let popup = PopupWindow::new(window, overlay_document, focused, features.opener.environment, popup_events.clone(),
                        popup_pending.clone(), popup_origins.clone(), &popup_controls)?;
                    install_site_trust(&popup.content, popup_trust.clone())?;
                    let response = NewWindowResponse::Create { webview: popup.content.webview() };
                    popups.borrow_mut().push(popup);
                    Ok(response)
                };
                create().unwrap_or_else(|error| {
                    log::warn!(target: "piik.app", "popup window creation failed: {error:#}");
                    NewWindowResponse::Deny
                })
            })
            .with_bounds(wry::Rect { position: LogicalPosition::new(0.0, 0.0).into(), size: window.inner_size().into() })
            .build_as_child(window.as_ref()).context("Create the WebView2 workspace")?;
        let failed_document = document.clone();
        let failures = events.clone();
        on_process_failure(&content, "workspace", move |failure| {
            failed_document.set(failed_document.get().wrapping_add(1));
            if let Some(detail) = failure.workspace_fallback_detail() {
                let _ = failures.send_event(ServiceEvent::MainProcessExited(id, detail));
            }
        })?;
        disable_drag_regions(&content);
        let download_events = events.clone();
        let target = events.clone();
        let navigation = app::WindowNavigation::new(move |url, local, reply| {
            target.send_event(ServiceEvent::Navigate((url, local, reply).into())).is_ok()
        });
        // Only the current top-level error document gets a way out. A cancelled
        // or superseded navigation can also report an unsuccessful completion.
        // Wry registered its ContentLoading handler first. Its document change
        // invalidates the previous error marker even before this callback runs.
        let loaded_document = document.clone();
        let error_page = Rc::new(std::cell::Cell::new(None));
        let loading_error = error_page.clone();
        unsafe {
            if let Err(error) = content.webview().add_ContentLoading(
                &webview2_com::ContentLoadingEventHandler::create(Box::new(move |_, args| {
                    let mut error = Default::default();
                    let failed = args.is_some_and(|args| args.IsErrorPage(&mut error).is_ok() && error.as_bool());
                    loading_error.set(failed.then(|| loaded_document.get()));
                    Ok(())
                })),
                &mut 0,
            ) {
                log::warn!(target: "piik.app", "Enable error page recovery: {error}");
            }
        }
        workspace_menu(&content);
        workspace_navigation(&content, origins.clone(), Some(events.clone()))?;
        install_site_trust(&content, trust).context("Register WebView2 certificate events")?;
        download::install(&content, Some(Rc::new(move |url, status| {
            let _ = download_events.send_event(ServiceEvent::Download(id, url, status));
        })), Some(receipts.clone())).context("Register WebView2 download events")?;
        permissions(&content, id, document.clone(), pending, events.clone())?;
        let fullscreen_events = events.clone();
        on_fullscreen(&content, move |active| {
            let _ = fullscreen_events.send_event(ServiceEvent::Fullscreen(active));
        })?;

        activity::install(&window, events.clone(), true)?;
        let caption = caption::Caption::new(&window, &content, events, controls, false)
            .context("Create WebView2 window controls")?;
        let result = Self {
            receipts, document, error_page, origins, navigation,
            caption,
            content,
            window,
        };
        result.position_caption(controls, None);
        Ok(result)
    }

    fn present(&self) {
        self.window.set_visible(true);
        self.window.set_minimized(false);
        self.window.set_focus();
    }

    fn position_caption(&self, controls: &WindowControls, slot: Option<[f64; 2]>) {
        let scale = self.caption.scale(&self.window);
        let size = self.window.inner_size().to_logical::<f64>(scale);
        // Loading and the runtime's network-error page have no shared header.
        // Keep window controls reachable there without introducing another band.
        let [x, y] = slot.unwrap_or([size.width - controls.width, 0.0]);
        let clamped_y = y.clamp(0.0, (size.height - controls.height).max(0.0));
        let _ = self.caption.view.set_bounds(wry::Rect {
            position: LogicalPosition::new(
                x.clamp(0.0, (size.width - controls.width).max(0.0)),
                clamped_y,
            )
            .to_physical::<i32>(scale).into(),
            size: controls.size().to_physical::<u32>(scale).into(),
        });
        self.caption.set_top_edge(clamped_y < 1.0);
        let _ = self.caption.view.set_visible(self.window.fullscreen().is_none());
    }

    fn sync_top_resize(&self) {
        let enabled = !self.window.is_maximized()
            && self.window.fullscreen().is_none()
            && self.window.is_resizable();
        let _ = self.content.evaluate_script(&format!("window.piikSetTopResize?.({enabled});"));
    }
}

fn hide_all_windows(
    window: &Option<MainWindow>,
    popups: &Popups,
    retiring_popups: &[PopupWindow],
    pages: &page::Pages,
    prompt: &Option<Prompt>,
) {
    if let Some(main) = window {
        main.hide();
    }
    for popup in popups.borrow().iter() {
        popup.hide();
    }
    for popup in retiring_popups {
        popup.hide();
    }
    pages.hide_all();
    if let Some(prompt) = prompt {
        prompt.hide();
    }
}

fn fit_initial_window(window: &Window) {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::{
        Foundation::{HWND, RECT},
        Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        UI::WindowsAndMessaging::{GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER},
    };
    let hwnd = HWND(window.hwnd() as _);
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let mut frame = RECT::default();
    // SAFETY: Tao owns the live HWND and the outputs live through both queries.
    unsafe {
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if !GetMonitorInfoW(monitor, &mut info).as_bool()
            || GetWindowRect(hwnd, &mut frame).is_err()
        {
            return;
        }
        let area = info.rcWork;
        let (x, width) = fit_axis(frame.left, frame.right, area.left, area.right);
        let (y, height) = fit_axis(frame.top, frame.bottom, area.top, area.bottom);
        if (x, y, x + width, y + height) != (frame.left, frame.top, frame.right, frame.bottom) {
            let _ = SetWindowPos(hwnd, None, x, y, width, height, SWP_NOACTIVATE | SWP_NOZORDER);
        }
    }
}

fn fit_axis(start: i32, end: i32, work_start: i32, work_end: i32) -> (i32, i32) {
    let size = (end - start).min(work_end - work_start);
    (start.clamp(work_start, work_end - size), size)
}

#[test]
fn initial_frame_fits_the_monitor_work_area() {
    for (frame, work, expected) in [
        ((32, 1168), (0, 1024), (0, 1024)),
        ((48, 824), (0, 728), (0, 728)),
        ((-750, -150), (-1920, -200), (-800, 600)),
        ((50, 1190), (0, 1920), (50, 1140)),
    ] {
        assert_eq!(fit_axis(frame.0, frame.1, work.0, work.1), expected);
    }
}

fn set_minimum_client_size(window: &Window) {
    let outer = window.outer_size();
    let inner = window.inner_size();
    let minimum = LogicalSize::new(520.0, 360.0).to_physical::<u32>(window.scale_factor());
    // Tao 0.37 removes border styles from undecorated minimum constraints, but
    // its shadow retains a frame inset. Use GetWindowRect/GetClientRect-backed
    // sizes so this constraint describes usable content at the current DPI.
    window.set_min_inner_size(Some(PhysicalSize::new(
        minimum.width + outer.width.saturating_sub(inner.width),
        minimum.height + outer.height.saturating_sub(inner.height),
    )));
}

fn message_box(owner: isize, text: &str, flags: u32) -> i32 {
    let text: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    let caption: Vec<u16> = APP_NAME.encode_utf16().chain(Some(0)).collect();
    // SAFETY: Both terminated strings remain live for the synchronous native dialog.
    unsafe { MessageBoxW(owner, text.as_ptr(), caption.as_ptr(), flags) }
}

pub fn report_error(error: &anyhow::Error, version: &str, revision: &str) {
    if !console::shared() {
        startup_error::show(error, version, revision);
    }
}

pub fn run(config: Config, port: Option<u16>) -> Result<()> {
    let profile = config.data_root.clone();
    with_session(&profile, app::EXTERNAL_OPEN_TIMEOUT, |failure, owner| run_window(config, port, failure, owner))
}

// Lock before rotating the checkpoint; all window and service resources live inside run.
fn with_session(profile: &std::path::Path, wait: Duration, run: impl FnOnce(&mut &'static str, &std::fs::File) -> Result<()>) -> Result<()> {
    let owner = match app::lock_directory(profile) {
        Ok(owner) => owner,
        Err(error) if !wait.is_zero() => {
            let Some(owner) = tokio::runtime::Builder::new_current_thread().enable_all().build()?
                .block_on(app::claim_busy(profile, error.downcast()?, wait, true))?
                else { return Ok(()) };
            owner
        }
        Err(error) => return Err(error),
    };
    piik_native::diagnostics::install()?;
    let session = app::session_history::Session::for_profile(profile);
    let mut failure = "window_error";
    let result = run(&mut failure, &owner);
    if let Err(error) = &result {
        log::error!(target: "piik.app", "App window runtime ended: {error:#}");
    }
    if let Some(session) = session {
        session.finish(if result.is_ok() { "clean" } else { failure });
    }
    result
}

fn run_window(mut config: Config, port: Option<u16>, failure: &mut &'static str, owner: &std::fs::File) -> Result<()> {
    config.open_browser = false;
    let controls: WindowControls =
        serde_json::from_str(CONTROLS).context("Read window controls")?;
    let mut events = EventLoopBuilder::<ServiceEvent>::with_user_event().build();
    let pending: PendingPermissions = Rc::default();
    let popups: Popups = Rc::default();
    let mut context = WebContext::new(Some(config.data_root.join("webview")));
    if let Ok(version) = wry::webview_version() {
        log::info!(target: "piik.app", "WebView2 Runtime {version}");
    }
    let mut pages = page::Pages::new(config.data_root.join("web-player"));
    let site_trust = crate::app_tls::Trust::default();
    let mut window = match MainWindow::new(
        &events,
        events.create_proxy(),
        &mut context,
        Rc::new(download::ReceiptBook::new(config.data_root.join("download-receipts"))),
        pending.clone(),
        popups.clone(),
        site_trust.clone(),
        &controls,
    ) {
        Ok(window) => {
            log::info!(target: "piik.app", "main window ready");
            Some(window)
        },
        Err(error) => {
            log::warn!(target: "piik.app", "main window creation failed: {error:#}");
            attach_console(true).with_context(|| format!(
                "Could not open the fallback App terminal after main window creation failed: {error:#}"
            ))?;
            config.terminal_notice = Some(app::TerminalNotice::WebViewUnavailable(format!("{error:#}")));
            config.open_browser = true;
            None
        }
    };
    let mut reopen = window.as_ref().and_then(|main| activity::Reopen::register(&main.window, owner));
    let mut permission_profile = window
        .as_ref()
        .and_then(|main| permission::profile(&main.content).ok());
    let permission_reset_events = events.create_proxy();
    config.website_permission_reset = permission_profile.as_ref().map(|_| {
        std::sync::Arc::new(move |site, reply| {
            permission_reset_events
                .send_event(ServiceEvent::ResetWebsitePermissions((site, reply).into())).is_ok()
        }) as app::WebsitePermissionReset
    });
    config.window_navigation = window.as_ref().map(|main| main.navigation.clone());
    let page_events = events.create_proxy();
    config.page_player = window.as_ref().map(|_| {
        std::sync::Arc::new(move |command: app::page::Command| {
            page_events.send_event(ServiceEvent::PageCommand(command.into())).is_ok()
        }) as crate::app::page::Dispatcher
    });
    let (mut browser_handoff, handoff_receiver) = if window.is_some() {
        let (send, receive) = oneshot::channel();
        (BrowserHandoff::new(send), Some(receive))
    } else {
        (BrowserHandoff::default(), None)
    };
    let mut core = Core::start(config, port, events.create_proxy(), window.is_some(), site_trust, handoff_receiver)?;
    let mut result = Ok(());
    let mut language = Language::En;
    let mut theme = Theme::Light;
    let mut launcher_url: Option<url::Url> = None;
    // The shell's callback belongs to the HWND, independently of its WebView children.
    let mut tray_host: Option<Rc<Window>> = None;
    let mut tray = None::<tray::Tray>;
    let mut bookmarks_window = None;
    let mut retiring_popups: Vec<PopupWindow> = Vec::new();
    let mut prompt: Option<Prompt> = None;
    let mut slot = None;
    let mut minimum_scale = window.as_ref().map(|main| main.window.scale_factor());
    let permission_events = events.create_proxy();
    let page_events = events.create_proxy();
    let mut samples = window_loop::Samples::default();
    let mut quit = QuitRequest::default();
    let mut pending_reopen = false;
    let mut sharing_document = None;
    let mut control_notice = control_notice::Notice::default();
    let mut pending_initial_entry: Option<url::Url> = None;
    let mut initial_entry_delivered = false;
    events.run_return(|event, target, flow| {
        *flow = ControlFlow::Wait;
        let event = match event {
            Event::UserEvent(ServiceEvent::WindowLoopProbe(posted, pending)) => {
                let handled = Instant::now();
                pending.store(false, Ordering::Relaxed);
                samples.received(posted, handled);
                return;
            }
            event => event,
        };
        let present_permission = matches!(&event, Event::UserEvent(ServiceEvent::Permission));
        let had_prompt = quit.prompt_active(prompt.is_some());
        let mut pending_handoff: Option<(oneshot::Sender<app::BrowserModeRequest>, BrowserSwitch)> = None;
        let mut native_confirmation = None;
        let mut launch_from_tray = false;
        match event {
            // Exit hides the window before the service finishes. Ignore queued requests
            // that could present it again, but keep processing cleanup and Finished.
            Event::UserEvent(ServiceEvent::Ready { .. } | ServiceEvent::Tray(_)
                | ServiceEvent::Content(ContentMessage::Present) | ServiceEvent::ShareWatchPage(_)
                | ServiceEvent::OpenBookmarksAddress(_) | ServiceEvent::ReturnLauncher { .. }
                | ServiceEvent::PopupRoom(..)) if core.stop.is_none() => {}
            Event::UserEvent(ServiceEvent::PageSharing(active, source, generation)) => {
                if window.as_ref().is_some_and(|main| main.current_document(&source, generation)) {
                    sharing_document = active.then_some(generation);
                }
            }
            Event::UserEvent(ServiceEvent::ControlNotice(request, source, generation)) => {
                if let Some(main) = window.as_ref().filter(|main| main.current_document(&source, generation)
                    && main.origins.borrow().channel_document(&source)) {
                    control_notice.update(request, main, &core.quit, tray.as_ref(), language);
                }
            }
            Event::UserEvent(ServiceEvent::QuitImpact(mut impact, choice)) => {
                let current = quit.accept_impact(prompt.is_some());
                if let Some(main) = window.as_ref().filter(|_| current) {
                    impact.sharing |= sharing_document == Some(main.document.get()) || pages.sharing();
                    if choice == app::QuitPreference::Background {
                        if browser_handoff.has_deferred_crash() {
                            pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::FinishCheck(None));
                        } else {
                            main.background(tray.as_ref());
                        }
                    } else if !needs_quit_confirmation(choice, impact) {
                        hide_all_windows(&window, &popups, &retiring_popups, &pages, &prompt);
                        core.stop();
                    }
                    else if browser_handoff.has_deferred_crash() {
                        pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::FinishCheck(Some(impact)));
                    }
                    else {
                        match Prompt::new(target, permission_events.clone(), &mut context, permission::Action::Quit(impact),
                            main.window.clone(), &theme, language) {
                            Ok(next) => prompt = Some(next),
                            Err(error) => {
                                log::warn!(target: "piik.app", "Open quit confirmation: {error:#}");
                                native_confirmation = Some(impact);
                            }
                        }
                    }
                } else if current && tray_host.is_some() {
                    if needs_quit_confirmation(choice, impact) {
                        native_confirmation = Some(impact);
                    } else {
                        core.stop();
                    }
                }
            }
            Event::UserEvent(ServiceEvent::NativeQuitDecision(answer)) if quit == QuitRequest::NativePrompt => {
                if answer == Some(true) {
                    hide_all_windows(&window, &popups, &retiring_popups, &pages, &prompt);
                    core.stop();
                } else {
                    quit.cancel_native();
                    if answer.is_none() {
                        if let Some(shell) = &tray { shell.quit_failed(language); }
                    }
                    // A main-window failure during the native question was deferred.
                    pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::FinishCheck(None));
                }
            }
            Event::UserEvent(ServiceEvent::Reveal(request, source, generation)) => {
                if let Some(main) = &window {
                    if let Some(confirm) = reveal::Confirmation::prepare(main, request, &source, generation) {
                        let local = main.origins.borrow().local_channel_document(&source)
                            && main.content.url().ok().is_some_and(|url| main.origins.borrow().local_channel_document(&url));
                        if had_prompt {
                            confirm.answer(main, false);
                        } else if local {
                            confirm.answer(main, true);
                        } else {
                            let next = Prompt::new(target, permission_events.clone(), &mut context, permission::Action::Reveal(confirm.clone()), main.window.clone(), &theme, language);
                            match next {
                                Ok(next) => prompt = Some(next),
                                Err(_) => confirm.answer(main, false),
                            }
                        }
                    }
                }
            }
            Event::UserEvent(ServiceEvent::Download(id, url, status)) => {
                if let Some(main) = window.as_ref().filter(|main| main.window.id() == id) {
                    download::report(&main.content, &url, status);
                } else if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == id) {
                    download::report(&child.content, &url, status);
                }
            }
            Event::UserEvent(ServiceEvent::Content(ContentMessage::Appearance {
                theme: next_theme,
                language: next,
                material,
            })) => {
                let language_changed = language != next;
                let preferences_changed = language_changed || theme != next_theme;
                language = next;
                theme = next_theme;
                if let Some(main) = &window {
                    main.caption.appearance(&theme, language, material);
                }
                if language_changed {
                    if let Some(tray) = &tray {
                        tray.set_language(language);
                    }
                }
                if preferences_changed {
                    pages.appearance(&theme, language);
                    for child in popups.borrow().iter() {
                        child.follow_main_appearance(launcher_url.as_ref(), &theme, language);
                    }
                    if let Some(prompt) = &prompt {
                        prompt.update_appearance(&theme, language);
                    }
                }
            }
            Event::UserEvent(ServiceEvent::Mount(request, source, generation)) => {
                if let Some(main) = &window { request.apply(main, &mut pages, &source, generation); }
            }
            Event::UserEvent(ServiceEvent::Activity(id)) => {
                if let Some(main) = window.as_ref().filter(|main| main.window.id() == id) {
                    activity::sync(&main.window, &main.content);
                } else if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == id) {
                    activity::sync(&child.window, &child.content);
                }
            }
            Event::UserEvent(ServiceEvent::ContentChanged(id, url)) => {
                if prompt.as_ref().is_some_and(Prompt::media_is_stale) {
                    prompt.take();
                }
                permission::retire_pending(&pending, |request| !request.is_current());
                if let Some(main) = window.as_ref().filter(|main| main.window.id() == id) {
                    control_notice.clear(tray.as_ref(), language);
                    if !initial_entry_delivered
                        && initial_entry_started(pending_initial_entry.as_ref(), url.as_deref())
                    {
                        initial_entry_delivered = true;
                        if let Some(owner) = &reopen { owner.mark_ready(); }
                        pending_initial_entry = None;
                    }
                    pages.release_mounts();
                    if prompt.as_ref().is_some_and(|dialog| dialog.stale(main)) { prompt.take(); }
                    let origin = url.as_deref().and_then(|address| url::Url::parse(address).ok()).map(|page| page.origin());
                    let mut origins = main.origins.borrow_mut();
                    let switch_site = origins.commit_opening(origin.as_ref());
                    if switch_site {
                        main.window.set_fullscreen(None);
                    }
                    // The new document has not reported its caption slot yet.
                    slot = None;
                    main.position_caption(&controls, slot);
                    drop(origins);
                    let retires = |id| popups.borrow().iter().any(|child| {
                        child.window.id() == id && (switch_site || !matches!(child.overlay_mode.get(), popup::Mode::Panel))
                    });
                    if prompt.as_ref().is_some_and(|dialog| retires(dialog.owner())) {
                        prompt.take();
                    }
                    permission::retire_pending(&pending, |request| retires(request.owner));
                    retire_popups(
                        &popups,
                        &mut retiring_popups,
                        &mut bookmarks_window,
                        &permission_events,
                        |child| switch_site || !matches!(child.overlay_mode.get(), popup::Mode::Panel),
                    );
                    main.caption.content_loading();
                }
            }
            Event::UserEvent(ServiceEvent::MainProcessExited(id, detail)) => {
                if window.as_ref().is_some_and(|main| main.window.id() == id) {
                    log::warn!(target: "piik.app", "{detail}; switching to browser");
                    if let Some(impact) = prompt.as_ref().and_then(Prompt::quit_impact) {
                        pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::QuitPrompt {
                            notice: app::TerminalNotice::WebViewUnavailable(detail.into()),
                            initial_entry_delivered,
                            impact,
                        });
                    } else {
                        pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::Crash {
                            notice: app::TerminalNotice::WebViewUnavailable(detail.into()),
                            initial_entry_delivered,
                            quit_active: quit.is_active(),
                        });
                    }
                }
            }
            Event::UserEvent(ServiceEvent::PermissionProcessExited(id, detail)) => {
                if prompt.as_ref().is_some_and(|prompt| prompt.id() == id) {
                    let current = prompt.take().unwrap();
                    let owner = current.owner();
                    if let Some(impact) = current.quit_impact() {
                        log::warn!(target: "piik.app", "quit confirmation WebView exited ({detail})");
                        drop(current);
                        native_confirmation = Some(impact);
                    } else {
                        current.answer(false, window.as_ref(), &pending);
                        if let Some(main) = window.as_ref().filter(|main| main.window.id() == owner) {
                            let _ = main.content.focus();
                        } else if let Some(child) = popups
                            .borrow()
                            .iter()
                            .find(|child| child.window.id() == owner)
                        {
                            let _ = child.content.focus();
                        }
                    }
                }
            }
            Event::UserEvent(ServiceEvent::SwitchToBrowser) => {
                let quit_active = quit.is_active() || prompt.as_ref().is_some_and(Prompt::is_quit);
                pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::Manual { quit_active });
            }
            Event::UserEvent(ServiceEvent::ResetWebsitePermissions(request)) => {
                let Some((site, reply)) = request.take() else { return };
                if let Some(profile) = &permission_profile {
                    permission::reset(profile, &site, pending.clone(), permission_events.clone(), reply);
                } else {
                    let _ = reply.send(Err("Website permission reset is unavailable".into()));
                }
            }
            Event::UserEvent(ServiceEvent::PageCommand(request)) => match request.take() {
                Some(app::page::Command::AudioProcess { target, reply }) => {
                    if !reply.is_closed() {
                        let result = audio::selected_process(&target, window.as_ref(), &popups.borrow(), &pages, prompt.as_ref());
                        let _ = reply.send(result.map_err(|error| error.to_string()));
                    }
                }
                Some(command) if window.is_some() => pages.command(command, target, page_events.clone()),
                _ => {}
            },
            Event::UserEvent(ServiceEvent::PageMessage(id, body)) => pages.message(id, &body),
            Event::UserEvent(ServiceEvent::PageProcessExited(id)) => pages.process_exited(id),
            Event::UserEvent(ServiceEvent::PageNavigate(id)) => pages.navigate(id),
            Event::UserEvent(ServiceEvent::PagePopup(id)) => {
                pages.popup(id, target, page_events.clone())
            }
            Event::UserEvent(ServiceEvent::Content(ContentMessage::Drag)) => {
                if let Some(main) = &window { caption::apply(&main.window, &WindowAction::Drag); }
            }
            Event::UserEvent(ServiceEvent::Content(ContentMessage::Resize { edge })) => {
                if let Some(main) = &window { caption::apply(&main.window, &WindowAction::Resize(edge)); }
            }
            Event::UserEvent(ServiceEvent::Content(ContentMessage::SystemMenu)) => {
                if let Some(main) = &window { caption::apply(&main.window, &WindowAction::SystemMenu); }
            }
            Event::UserEvent(ServiceEvent::BrowserOpenFailed(port)) => {
                if let Some(shell) = tray.as_ref().filter(|_| tray_host.is_some() && core.stop.is_some()) {
                    shell.browser_failed(language, port);
                }
            }
            Event::UserEvent(ServiceEvent::Tray(tray::Event::Reopen)) => {
                pending_reopen = true;
            }
            Event::UserEvent(ServiceEvent::Tray(action)) => {
                if let Some(main) = &window {
                    let menu = main.tray_menu();
                    match (action, tray.as_ref()) {
                        (tray::Event::Hide, Some(shell)) => {
                            if shell.can_hide() {
                                main.window.set_visible(false);
                            } else {
                                tray.take();
                            }
                        }
                        (tray::Event::Open, Some(_)) => main.present(),
                        (tray::Event::ControlNotice, Some(_)) => control_notice.open(main, &core.quit),
                        (tray::Event::Menu, Some(shell)) => match shell.menu(language, menu) {
                            Ok(Some(tray::Choice::Open)) => main.present(),
                            Ok(Some(tray::Choice::ReturnLauncher)) => {
                                let Some(launcher) = &launcher_url else { return };
                                if !menu.can_return(main.tray_menu()) || quit.is_active()
                                    || main.navigation.begin_navigation().is_none() { return; }
                                match main.open_workspace(launcher.as_str(), false) {
                                    Ok(()) => main.present(),
                                    Err(error) => log::warn!(target: "piik.app", "Return to launcher: {error:#}"),
                                }
                            }
                            Ok(Some(tray::Choice::OpenInBrowser)) => {
                                let quit_active = quit.is_active() || prompt.as_ref().is_some_and(Prompt::is_quit);
                                pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::Manual { quit_active });
                            }
                            Ok(Some(tray::Choice::Exit)) => quit.request_from_window(prompt.as_ref(), QuitIntent::Exit),
                            Ok(None) => {}
                            Err(error) => log::warn!(target: "piik.app", "Open Piik tray menu: {error:#}"),
                        },
                        (tray::Event::TaskbarCreated, previous)
                            if launcher_url.is_some() && core.stop.is_some() =>
                        {
                            let restored = match previous {
                                Some(shell) => shell.restore(),
                                None => tray::Tray::install(&main.window, language)
                                    .map(|shell| tray = Some(shell)),
                            };
                            if let Err(error) = restored {
                                log::warn!(target: "piik.app", "Restore Piik tray icon: {error:#}");
                                tray.take();
                                if !main.window.is_visible() {
                                    main.present();
                                }
                            }
                        }
                        _ => {}
                    }
                } else if let (Some(_), Some(shell)) = (&tray_host, &tray) {
                    let choice = match action {
                        tray::Event::TaskbarCreated => {
                            if let Err(error) = shell.restore() {
                                result = Err(error).context("Restore Piik tray without a fallback terminal");
                                core.stop();
                            }
                            None
                        }
                        tray::Event::Open => Some(tray::Choice::OpenInBrowser),
                        tray::Event::Menu => match shell.menu(language, tray::Menu::Browser) {
                            Ok(choice) => choice,
                            Err(error) => {
                                log::warn!(target: "piik.app", "Open Piik tray menu: {error:#}");
                                None
                            }
                        },
                        tray::Event::Hide | tray::Event::ControlNotice | tray::Event::Reopen => None,
                    };
                    match choice {
                        Some(tray::Choice::Exit) => quit.request(false, QuitIntent::Exit),
                        Some(tray::Choice::OpenInBrowser) if !quit.is_active() => {
                            launch_from_tray = true;
                        }
                        _ => {}
                    }
                }
            }
            Event::UserEvent(ServiceEvent::Content(ContentMessage::Maximize)) => {
                if let Some(main) = &window { caption::apply(&main.window, &WindowAction::Maximize); }
            }
            Event::UserEvent(ServiceEvent::Content(ContentMessage::Present)) => {
                if let Some(main) = &window { main.present(); }
            }
            Event::UserEvent(ServiceEvent::Content(ContentMessage::Header { slot: next })) => {
                slot = next;
                if let Some(main) = &window {
                    main.position_caption(&controls, slot);
                    main.sync_top_resize();
                }
            }
            Event::UserEvent(ServiceEvent::Caption(id, action)) => {
                if matches!(action, WindowAction::Close) {
                    if window.as_ref().is_some_and(|main| main.window.id() == id) {
                        quit.request_from_window(prompt.as_ref(), QuitIntent::CloseWindow);
                    } else {
                        let _ = permission_events.send_event(ServiceEvent::PopupClosed(id));
                    }
                } else if let Some(main) = window.as_ref().filter(|main| main.window.id() == id) {
                    caption::apply(&main.window, &action);
                } else if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == id) {
                    caption::apply(&child.window, &action);
                } else if let Some(prompt) = prompt.as_ref().filter(|prompt| prompt.id() == id) {
                    prompt.window_action(&action);
                } else { pages.window_action(id, &action); }
            }
            Event::UserEvent(ServiceEvent::ShareWatchPage(id)) => {
                if let Some(main) = &window {
                    let site = main.content.url().ok().and_then(|url| reveal::origin(&url));
                    if site.is_some_and(|site| pages.request_share_picker(id, &site, main.document.get())) {
                        main.present();
                    }
                }
            }
            Event::UserEvent(ServiceEvent::CaptionReady(id)) => {
                if let Some(main) = window.as_ref().filter(|main| main.window.id() == id) {
                    main.caption.ready(&theme, language);
                    let _ = main.caption.view.evaluate_script(&format!(
                        "window.updateMaximized({})", main.window.is_maximized()
                    ));
                }
                else if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == id) {
                    child.caption.ready(&theme, language);
                    child.layout(&controls);
                } else { pages.caption_ready(id, &theme, language); }
            }
            Event::UserEvent(ServiceEvent::PopupTitle(id, title)) => {
                if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == id) {
                    child.window.set_title(&title); child.caption.title(&title);
                }
            }
            Event::UserEvent(ServiceEvent::CaptionScale(window_id)) | Event::WindowEvent {
                event: WindowEvent::Resized(_),
                window_id,
                ..
            } if window
                .as_ref()
                .is_some_and(|main| main.window.id() == window_id) =>
            {
                let main = window.as_ref().unwrap();
                let owner = &main.window;
                if !owner.is_maximized()
                    && !owner.is_minimized()
                    && owner.fullscreen().is_none()
                    && minimum_scale != Some(owner.scale_factor())
                {
                    minimum_scale = Some(owner.scale_factor());
                    set_minimum_client_size(owner);
                }
                let _ = main.content.set_bounds(wry::Rect {
                    position: LogicalPosition::new(0.0, 0.0).into(),
                    size: owner.inner_size().into(),
                });
                main.position_caption(&controls, slot);
                main.sync_top_resize();
                let _ = main
                    .caption.view
                    .evaluate_script(&format!("window.updateMaximized({})", owner.is_maximized()));
            }
            Event::UserEvent(ServiceEvent::CaptionScale(window_id)) | Event::WindowEvent { event: WindowEvent::Resized(_), window_id, .. } => {
                if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == window_id) {
                    child.layout(&controls);
                } else { pages.resize(window_id); }
            }
            Event::UserEvent(ServiceEvent::PageFullscreen(key, active)) => pages.fullscreen(key, active),
            Event::UserEvent(ServiceEvent::Fullscreen(active)) => {
                if let Some(main) = &window {
                    main.window.set_fullscreen(
                        active.then(|| Fullscreen::Borderless(main.window.current_monitor())),
                    );
                    main.position_caption(&controls, slot);
                    main.sync_top_resize();
                }
            }
            Event::UserEvent(ServiceEvent::PermissionReady(id)) => {
                if prompt.as_ref().is_some_and(Prompt::media_is_stale) {
                    prompt.take();
                }
                if let Some(prompt) = prompt.as_ref().filter(|prompt| prompt.id() == id) {
                    prompt.update_appearance(&theme, language);
                    prompt.show();
                }
            }
            Event::UserEvent(ServiceEvent::PermissionDecision(id, decision, remember)) => {
                if prompt.as_ref().is_some_and(|prompt| prompt.id() == id
                    && (decision != permission::Decision::Background || prompt.is_quit())) {
                    let current = prompt.take().unwrap();
                    let owner = current.owner();
                    let quitting = current.is_quit();
                    let allowed = decision == permission::Decision::Allow;
                    if quitting && remember && decision != permission::Decision::Deny {
                        let choice = if allowed { app::QuitPreference::Quit } else { app::QuitPreference::Background };
                        if let Err(error) = core.quit.remember(choice) { log::warn!(target: "piik.app", "Save quit preference: {error:#}"); }
                    }
                    current.answer(allowed, window.as_ref(), &pending);
                    if quitting {
                        if allowed {
                            hide_all_windows(&window, &popups, &retiring_popups, &pages, &prompt);
                            core.stop();
                        }
                        else if browser_handoff.has_deferred_crash() {
                            pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::FinishCheck(None));
                        }
                        else if let Some(main) = window.as_ref().filter(|_| decision == permission::Decision::Background) {
                            main.background(tray.as_ref());
                        }
                    } else if let Some(main) = window.as_ref().filter(|main| main.window.id() == owner) {
                        let _ = main.content.focus();
                    } else if let Some(child) = popups
                        .borrow()
                        .iter()
                        .find(|child| child.window.id() == owner)
                    {
                        let _ = child.content.focus();
                    }
                }
            }
            Event::UserEvent(ServiceEvent::OpenBookmarksAddress(id)) => {
                if let (Some(main), Some(launcher)) = (window.as_ref().filter(|main| main.window.id() == id), launcher_url.as_ref()) {
                    let result = (|| -> Result<()> {
                        let mut launcher = launcher.clone();
                        launcher.query_pairs_mut().append_pair("bookmarks", "1");
                        let mut fragment = url::form_urlencoded::Serializer::new(String::new());
                        fragment.append_pair("piik-app", "1");
                        if let Some(site) = main.content.url().ok().and_then(|url| url::Url::parse(&url).ok())
                            .filter(|url| matches!(url.scheme(), "http" | "https") && url.origin() != launcher.origin())
                        {
                            fragment.append_pair("address", &site.origin().ascii_serialization());
                        }
                        launcher.set_fragment(Some(&fragment.finish()));
                        if let Some(open) = popups.borrow().iter().find(|popup| Some(popup.window.id()) == bookmarks_window) {
                            if navigate_bookmarks(&open.content.url()?, &launcher) {
                                open.content.load_url(launcher.as_str())?;
                            }
                            open.window.set_visible(true);
                            open.window.set_minimized(false);
                            open.window.set_focus();
                            return Ok(());
                        }
                        let window = Rc::new(popup::builder(window_builder()?, Some(LogicalSize::new(520.0, 400.0)), None, &controls)
                            .with_decorations(false).with_undecorated_shadow(true).build(target)?);
                        let popup = PopupWindow::new(window, None, true, main.content.environment(), page_events.clone(), pending.clone(), main.origins.clone(), &controls)?;
                        popup.content.load_url(launcher.as_str())?;
                        bookmarks_window = Some(popup.window.id());
                        popups.borrow_mut().push(popup);
                        Ok(())
                    })();
                    if let Err(error) = result {
                        log::warn!(target: "piik.app", "Open channel permissions: {error:#}");
                    }
                }
            }
            Event::UserEvent(ServiceEvent::ReturnLauncher { source, generation, settings }) => {
                let Some(main) = &window else { return };
                if generation != main.document.get() { return; }
                let Ok(current) = main.content.url() else { return };
                let target = main.origins.borrow().launcher_from_site(&source, &current, settings);
                let Some(target) = target else { return };
                if main.navigation.begin_navigation().is_none() { return; }
                if let Err(error) = main.open_workspace(&target, false) {
                    log::warn!(target: "piik.app", "Return to launcher: {error:#}");
                }
            }
            Event::UserEvent(ServiceEvent::Navigate(request)) => {
                let Some((url, local, reply)) = request.take_navigation() else { return };
                let Some(main) = &window else { return };
                if core.stop.is_none() || !main.navigation.available() { return; }
                let current = main.content.url().ok();
                let room = current.as_ref().and_then(|current| {
                    main.origins.borrow().room_navigation(current, &url)
                });
                let result = if let Some(room) = &room {
                    if current.as_deref() == Some(room.as_str()) { Ok(()) }
                    else { main.content.load_url(room.as_str()) }
                } else {
                    main.open_workspace(&url, local)
                };
                let accepted = result.map_err(|error| {
                    log::warn!(target: "piik.app", "Open link in Piik App: {error:#}");
                });
                if accepted.is_ok() {
                    if let Some(id) = bookmarks_window {
                        if let Some(open) = popups.borrow().iter().find(|child| child.window.id() == id) {
                            open.window.set_visible(false);
                        }
                    }
                    main.present();
                }
                let _ = reply.send(accepted);
            }
            Event::UserEvent(ServiceEvent::OverlayAvailable(address, generation)) => {
                if let Some(main) = &window {
                    activity::sync(&main.window, &main.content);
                    main.sync_top_resize();
                    if generation == main.document.get() && main.origins.borrow().channel_document(&address)
                        && main.content.url().ok().is_some_and(|url| main.origins.borrow().channel_document(&url))
                    {
                        let url = url::Url::parse(&address).expect("eligible room URL");
                        let origin = serde_json::json!(url.origin().ascii_serialization());
                        let path = serde_json::json!(url.path());
                        let _ = main.content.evaluate_script(&format!(
                            "if(location.origin==={origin}&&location.pathname==={path}){{window.piikVoiceOverlay=true;dispatchEvent(new Event('piik-overlay-available'))}}"
                        ));
                    }
                }
            }
            Event::UserEvent(ServiceEvent::PopupRoom(token, url)) => {
                let Some(main) = window.as_ref().filter(|main| main.navigation.available()) else { return };
                if !popups.borrow().iter().any(|child| child.overlay_token == token
                    && child.overlay_document == Some(main.document.get())
                    && child.content.url().ok().as_deref() == Some("about:blank"))
                {
                    return;
                }
                let Ok(current) = main.content.url() else { return };
                let Some(room) = main.origins.borrow().popup_room(&current, &url) else { return };
                if current == room.as_str() || main.content.load_url(room.as_str()).is_ok() {
                    main.present();
                }
            }
            Event::UserEvent(ServiceEvent::VoiceOverlay(message, source, generation)) => {
                let Some(main) = &window else { return };
                let children = popups.borrow();
                let Some(child) = children.iter().find(|child| child.overlay_token == message.token) else { return };
                let mode = message.voice_overlay;
                if generation != main.document.get() || !main.origins.borrow().channel_document(&source) { return; }
                if child.overlay_document != Some(main.document.get()) || !main.content.url().ok().is_some_and(|url| main.origins.borrow().channel_document(&url))
                    || child.content.url().ok().as_deref() != Some("about:blank") { return; }
                if message.opacity <= 100 {
                    child.set_overlay_mode(mode, message.opacity, &controls, main);
                }
            }
            Event::UserEvent(ServiceEvent::PopupPresentation(id, message)) => {
                if let Some(size) = message.panel_size(&controls) {
                    if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == id) {
                        child.caption.set_panel();
                        if !matches!(child.overlay_mode.get(), popup::Mode::Panel) { return; }
                        child.window.set_always_on_top(true);
                        child.window.set_inner_size(size);
                    }
                }
            }
            Event::UserEvent(ServiceEvent::PopupAppearance(id, theme, language, material)) => {
                if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == id) {
                    child.caption.appearance(&theme, language, material);
                    child.window.set_theme(Some(match theme {
                        Theme::Light => tao::window::Theme::Light,
                        Theme::Dark => tao::window::Theme::Dark,
                    }));
                }
            }
            Event::UserEvent(ServiceEvent::PopupLoaded(id)) => {
                if let Some(child) = popups.borrow().iter().find(|child| child.window.id() == id) {
                    activity::sync(&child.window, &child.content);
                    child.follow_main_appearance(launcher_url.as_ref(), &theme, language);
                }
            }
            Event::UserEvent(ServiceEvent::Ready { entry, launcher }) => {
                if let Some(main) = &window {
                    let site = url::Url::parse(&entry).ok().map(|u| u.origin());
                    *main.origins.borrow_mut() = WorkspaceOrigins { launcher: Some(launcher.origin()), site, opening: None, local_room: None };
                    pending_initial_entry = url::Url::parse(&entry).ok();
                }
                launcher_url = Some(launcher);
                let opened = match &window {
                    Some(main) => main.content.load_url(&entry).map_err(anyhow::Error::from),
                    None => Ok(()),
                };
                if let Err(error) = opened {
                    log::warn!(target: "piik.app", "initial window load failed: {error:#}");
                    pending_initial_entry = None;
                    let quit_active = quit.is_active() || prompt.as_ref().is_some_and(Prompt::is_quit);
                    pending_handoff = browser_handoff.request(core.stop.is_none(), HandoffAction::Crash {
                        notice: app::TerminalNotice::WebViewUnavailable(format!("{error:#}")),
                        initial_entry_delivered: false,
                        quit_active,
                    });
                } else if let Some(main) = &window {
                    main.window.set_visible(true);
                    match tray::Tray::install(&main.window, language) {
                        Ok(icon) => tray = Some(icon),
                        Err(error) => log::warn!(target: "piik.app", "Enable Piik tray icon: {error:#}"),
                    }
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                window_id,
                ..
            }
            | Event::UserEvent(ServiceEvent::PopupClosed(window_id)) => {
                if pages.close_window(window_id) {
                } else if prompt
                    .as_ref()
                    .is_some_and(|prompt| prompt.id() == window_id)
                {
                    let _ = permission_events
                        .send_event(ServiceEvent::PermissionDecision(window_id, permission::Decision::Deny, false));
                } else if window
                    .as_ref()
                    .is_some_and(|main| main.window.id() == window_id)
                {
                    quit.request_from_window(prompt.as_ref(), QuitIntent::CloseWindow);
                } else {
                    if prompt
                        .as_ref()
                        .is_some_and(|prompt| prompt.owner() == window_id)
                    {
                        prompt.take();
                    }
                    permission::retire_pending(&pending, |request| request.owner == window_id);
                    retire_popups(
                        &popups,
                        &mut retiring_popups,
                        &mut bookmarks_window,
                        &permission_events,
                        |child| child.window.id() == window_id,
                    );
                }
            }
            Event::UserEvent(ServiceEvent::RetirePopups) => {
                retiring_popups.clear();
            }
            Event::UserEvent(ServiceEvent::Finished) => {
                core.stop();
                *flow = ControlFlow::Exit;
            }
            _ => {}
        }
        if let Some(impact) = native_confirmation.filter(|_| core.stop.is_some()) {
            let events = permission_events.clone();
            if let Err(error) = quit.confirm_native(impact, |impact| {
                spawn_native_quit_confirm(language, impact, move |answer| {
                    let _ = events.send_event(ServiceEvent::NativeQuitDecision(answer));
                })
            }) {
                log::warn!(target: "piik.app", "Start Piik quit confirmation: {error}");
                if let Some(shell) = &tray { shell.quit_failed(language); }
            }
        }
        if let Some((sender, switch)) = pending_handoff {
            let manual = matches!(&switch.notice, app::TerminalNotice::BrowserMode);
            if !manual {
                reopen.take();
            }
            log::info!(target: "piik.app", "switching to browser mode");
            if let Some(main) = &window {
                main.window.set_visible(false);
                main.navigation.use_browser();
            }
            pages.clear();
            prompt.take();
            pending.borrow_mut().clear();
            retiring_popups.clear();
            popups.borrow_mut().clear();
            bookmarks_window = None;
            permission_profile = None;
            control_notice.clear(tray.as_ref(), language);
            sharing_document = None;
            slot = None;
            let main = window.take().expect("browser handoff owns the main window");
            let mut ensure_tray = || match &tray {
                Some(shell) => shell.restore(),
                None => tray::Tray::install(&main.window, language).map(|shell| tray = Some(shell)),
            };
            let console_attached = match attach_browser_console(
                &switch.notice,
                || ensure_tray().is_ok(),
                || attach_console(true),
            ) {
                Ok(attached) => attached,
                Err(error) => {
                    log::warn!(target: "piik.app", "attach fallback App terminal: {error:#}");
                    if let Err(tray_error) = ensure_tray() {
                        result = Err(tray_error).context(format!(
                            "Could not keep Piik in the tray after fallback terminal failed: {error}"
                        ));
                        reopen.take();
                        tray.take();
                        core.stop();
                        return;
                    }
                    false
                }
            };
            if console_attached {
                reopen.take();
                tray.take();
            } else {
                tray_host = Some(main.window.clone());
            }
            drop(main);
            quit = QuitRequest::browser_handoff(console_attached, switch.pending_quit);
            let confirm_quit_without_terminal = switch.pending_quit.map(|_| {
                let events = permission_events.clone();
                app::NativeQuitConfirm {
                    start: Box::new(move |impact, send| {
                        spawn_native_quit_confirm(language, impact, move |answer| {
                            if let Some(answer) = answer { let _ = send.send(answer); }
                        }).context("Start Piik quit confirmation")
                    }),
                    tray: if console_attached { None } else {
                        Some(Box::new(move |answer| {
                            let _ = events.send_event(ServiceEvent::NativeQuitDecision(answer));
                        }))
                    },
                }
            });
            // The tray owns both the first manual open and subsequent retries.
            let open_here = manual && !console_attached && launcher_url.is_some();
            let handed_off = sender.send(app::BrowserModeRequest {
                notice: Some(switch.notice),
                target: switch.target,
                open_browser: switch.pending_quit.is_none() && !open_here,
                console_attached,
                pending_quit: switch.pending_quit,
                confirm_quit_without_terminal,
            }).is_ok();
            launch_from_tray = handed_off && open_here;
        }
        if core.stop.is_none() || browser_handoff.has_deferred_crash() {
            reopen.take();
        }
        if quit.take_reopen(&mut pending_reopen, reopen.is_some()) {
            if let Some(dialog) = &prompt {
                dialog.show();
            } else if let Some(main) = &window {
                main.present();
            } else if tray_host.is_some() {
                launch_from_tray = true;
            }
        }
        if launch_from_tray && core.stop.is_some() {
            if let Some(port) = launcher_url.as_ref().and_then(url::Url::port_or_known_default) {
                let events = permission_events.clone();
                if open_tray_launcher(port, webbrowser::open, move || {
                    let _ = events.send_event(ServiceEvent::BrowserOpenFailed(port));
                }).is_err() {
                    if let Some(shell) = &tray { shell.browser_failed(language, port); }
                }
            }
        }
        if core.stop.is_none() {
            browser_handoff.disarm();
            tray.take();
            prompt.take();
            pending.borrow_mut().clear();
            retiring_popups.clear();
        } else if window.is_some() || tray_host.is_some() {
            if let Some(intent) = quit.begin_check(prompt.is_some()) {
                let events = permission_events.clone();
                core.quit.ask(intent == QuitIntent::CloseWindow, move |impact, choice| { let _ = events.send_event(ServiceEvent::QuitImpact(impact, choice)); });
            }
            if window.is_none() { return; }
            // Building a WebView during the previous decision can stall its controller creation.
            if quit.prompt_active(prompt.is_some()) { return; }
            if had_prompt && !pending.borrow().is_empty() {
                let _ = permission_events.send_event(ServiceEvent::Permission);
            }
            while present_permission && prompt.is_none() {
                let Some(mut request) = pending.borrow_mut().pop_front() else {
                    break;
                };
                if !request.is_current() {
                    continue;
                }
                let owner = window
                    .as_ref()
                    .filter(|main| main.window.id() == request.owner)
                    .map(|main| main.window.clone())
                    .or_else(|| {
                        popups
                            .borrow()
                            .iter()
                            .find(|child| child.window.id() == request.owner)
                            .map(|child| child.window.clone())
                    });
                if let Some(owner) = owner {
                    use webview2_com::Microsoft::Web::WebView2::Win32::{
                        COREWEBVIEW2_PERMISSION_STATE_ALLOW, COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
                    };
                    match request.saved_state(permission_profile.as_ref(), &permission_events) {
                        None => {
                            pending.borrow_mut().push_front(request);
                            break;
                        }
                        Some(state) if state != COREWEBVIEW2_PERMISSION_STATE_DEFAULT => {
                            request.complete(state == COREWEBVIEW2_PERMISSION_STATE_ALLOW, false);
                            continue;
                        }
                        _ => {}
                    }
                    match Prompt::new(
                        target,
                        permission_events.clone(),
                        &mut context,
                        permission::Action::Media(request),
                        owner,
                        &theme,
                        language,
                    ) {
                        Ok(next) => prompt = Some(next),
                        Err(error) => log::warn!(target: "piik.app", "Open Piik permission window: {error:#}"),
                    }
                }
            }
        }
    });
    pages.clear();
    drop(tray);
    drop(prompt);
    pending.borrow_mut().clear();
    retiring_popups.clear();
    popups.borrow_mut().clear();
    drop(reopen);
    drop(window);
    core.finish(result, failure)
}
