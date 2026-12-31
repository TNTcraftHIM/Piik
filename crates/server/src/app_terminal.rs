//! The App's interactive terminal: one full screen of the launcher's state, copyable entry
//! addresses, untruncated failure details with sanitized logs, and single-key actions.
//! The launcher remains the only owner of service state; this module presents it.
use super::console::{address_failure, is_dumb_term, supports_color};
use super::QuitImpact;
use base64ct::{Base64, Encoding};
use crossterm::{
    cursor::{Hide, Show},
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    execute,
    terminal::{self, EnterAlternateScreen, LeaveAlternateScreen, SetTitle},
};
use piik_native::diagnostics::{self, RecentEvent};
use ratatui::{
    backend::CrosstermBackend,
    buffer::Buffer,
    layout::{Position, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, Paragraph, Widget, Wrap},
    Frame,
};
use serde_json::Value;
use std::{
    io::{self, BufWriter, IsTerminal, Write},
    path::PathBuf,
    sync::{atomic::{AtomicBool, Ordering}, Arc, Once},
    thread,
    time::Duration,
};
use tokio::{sync::{mpsc, oneshot, Notify}, time::Instant};

/// Browser launch is external convenience work, never part of the App's joined runtime.
pub(super) fn open_browser(url: String) -> io::Result<oneshot::Receiver<io::Result<()>>> {
    let (send, receive) = oneshot::channel();
    thread::Builder::new()
        .name("piik-open-browser".into())
        .spawn(move || {
            let _ = send.send(open_url(&url));
        })?;
    Ok(receive)
}

fn open_url(url: &str) -> io::Result<()> {
    #[cfg(all(unix, not(any(target_os = "macos", target_os = "android"))))]
    {
        use std::process::{Command, Stdio};
        let desktop = ["DISPLAY", "WAYLAND_DISPLAY"]
            .iter()
            .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()));
        if !desktop {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "No desktop session; open the displayed URL in a browser",
            ));
        }
        // The terminal retains its input; the desktop launcher gets no stdio.
        let status = Command::new("xdg-open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(io::Error::other("Desktop browser launcher failed"))
        }
    }
    #[cfg(not(all(unix, not(any(target_os = "macos", target_os = "android")))))]
    webbrowser::open(url)
}

/// The box is never wider than a comfortable line of text.
const MAX_WIDTH: u16 = 76;
/// Smaller screens get no box: it would have no room for a line of text.
const MIN_SIZE: (u16, u16) = (12, 3);
/// Below this box size the pixel Piika crowds the text, and the text Piika stands in.
const PIXEL_MIN_SIZE: (u16, u16) = (60, 18);
/// Beside the text Piika there must still be room for a status word.
const BESIDE_MIN_WIDTH: u16 = 16;
/// Columns between Piika and its text, after a label or a mark, and inside the border.
const GAP: u16 = 2;
/// Maximum wrapped technical lines kept on the main summary before deferring to the details drawer.
const MAX_SUMMARY_TECHNICAL_LINES: u16 = 3;
/// Maximum recent sanitized log lines kept in the terminal drawer.
const MAX_LOG_EVENTS: usize = 120;
/// Maximum farewell warning/error tail lines printed to scrollback on abnormal exit.
const FAREWELL_LOG_LINES: usize = 3;
/// Links and keys keep 2.x's ANSI 12; the user's own palette decides how it looks.
const BLUE: Color = Color::LightBlue;
/// Piika moves as in 2.x: eight frames of 200 ms, then rests until an idle wink in 8–20 s.
const FRAMES: u8 = 8;
const FRAME_TIME: Duration = Duration::from_millis(200);
const BUSY_FRAME_TIME: Duration = Duration::from_millis(400);
const TRANSIENT_FEEDBACK_TIME: Duration = Duration::from_secs(3);
const WINK_SECONDS: (u64, u64) = (8, 20);
/// How often the input thread looks up from waiting to see whether it should end.
const INPUT_POLL: Duration = Duration::from_millis(100);
/// OSC 52 payload limit kept well below common terminal buffers (typically 74–100 KiB).
const MAX_OSC52_BYTES: usize = 48 * 1024;

/// Whether this process holds the terminal in full screen; the panic hook reads it too.
static FULL_SCREEN: AtomicBool = AtomicBool::new(false);

/// While the full screen holds stderr, a line written there would land on it; other writers
/// leave such lines to the diagnostic log.
pub(super) fn full_screen() -> bool {
    FULL_SCREEN.load(Ordering::Acquire)
}

fn enter() -> io::Result<()> {
    terminal::enable_raw_mode()?;
    FULL_SCREEN.store(true, Ordering::Release);
    execute!(io::stderr(), EnterAlternateScreen, Hide, SetTitle("Piik App"))
}

/// Returns the terminal to its user, once, on whichever exit path comes first.
fn leave() {
    if FULL_SCREEN.swap(false, Ordering::AcqRel) {
        let _ = execute!(io::stderr(), Show, LeaveAlternateScreen);
        let _ = terminal::disable_raw_mode();
    }
}

fn install_panic_hook() {
    static HOOK: Once = Once::new();
    HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            // Restore first so the report lands on the user's screen. After a panic in another
            // task the input thread ends with the full screen and the App runs on without it.
            leave();
            previous(info);
        }));
    });
}

fn write_osc52(writer: &mut impl Write, text: &str) -> io::Result<()> {
    if text.len() > MAX_OSC52_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "Clipboard payload too large"));
    }
    let encoded = Base64::encode_string(text.as_bytes());
    write!(writer, "\x1b]52;c;{encoded}\x07")?;
    writer.flush()
}

async fn copy_to_clipboard(text: &str, _copied: Message) -> Message {
    #[cfg(all(windows, feature = "capture"))]
    if crate::app_windows::copy_text(text) {
        return _copied;
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Stdio;
        use tokio::io::AsyncWriteExt;
        let copy = async {
            let mut child = tokio::process::Command::new("/usr/bin/pbcopy")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()?;
            let mut pipe = child.stdin.take().ok_or_else(|| io::Error::other("No clipboard input"))?;
            pipe.write_all(text.as_bytes()).await?;
            drop(pipe);
            child.wait().await
        };
        if matches!(tokio::time::timeout(Duration::from_secs(2), copy).await, Ok(Ok(status)) if status.success()) {
            return _copied;
        }
    }
    // OSC 52 has no acknowledgement. The terminal may disallow clipboard writes.
    match write_osc52(&mut io::stderr().lock(), text) {
        Ok(()) => Message::CopyRequested,
        Err(error) => Message::CopyFailed(error.to_string()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Command {
    Launcher,
    Site,
    Diagnostics,
    Quit,
    KeepRunning,
    ConfirmQuit { remember: bool },
    InputClosed,
}

/// What the App loop tells the person at the terminal; this module words it.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum Message {
    OpeningLauncher,
    OpeningChannel,
    BrowserBusy,
    ChannelNotReady,
    BrowserFailed(String),
    CopiedUrl(Place),
    CopiedDetails,
    CopyRequested,
    CopyFailed(String),
    Exporting,
    ExportBusy,
    ReportSaved(PathBuf),
    ReportFailed(String),
    QuitPreferenceFailed(String),
    KeptRunning,
    Stopping,
}

impl Message {
    fn tone(&self) -> Tone {
        match self {
            Self::ReportSaved(_) | Self::CopiedUrl(_) | Self::CopiedDetails => Tone::Ok,
            Self::ChannelNotReady => Tone::Warn,
            Self::BrowserFailed(_)
            | Self::CopyFailed(_)
            | Self::ReportFailed(_)
            | Self::QuitPreferenceFailed(_) => Tone::Bad,
            _ => Tone::Plain,
        }
    }

    fn is_transient(&self) -> bool {
        matches!(self, Self::CopiedUrl(_) | Self::CopiedDetails | Self::CopyRequested | Self::KeptRunning | Self::ChannelNotReady)
    }

    fn text(&self, language: Language) -> String {
        let say = |en: &str, zh: &str| language.say(en, zh).to_owned();
        let failed = |en: &str, zh: &str, error: &str| match language {
            Language::En => format!("{en}: {}", clean(error)),
            Language::Zh => format!("{zh}：{}", clean(error)),
        };
        match self {
            Self::OpeningLauncher => say("Opening the launcher in your browser…", "正在浏览器中打开启动页…"),
            Self::OpeningChannel => say("Opening the channel in your browser…", "正在浏览器中打开频道…"),
            Self::BrowserBusy => say("The browser is still opening…", "浏览器正在打开，请稍候…"),
            Self::ChannelNotReady => say("Channel not ready. Try again shortly.", "频道尚未就绪，请稍后重试。"),
            Self::BrowserFailed(error) => failed("Could not open the browser", "无法打开浏览器", error),
            Self::CopiedUrl(place) => match language {
                Language::En => format!("{} copied", place.label(language)),
                Language::Zh => format!("已复制{}", place.label(language)),
            },
            Self::CopiedDetails => say("Troubleshooting details copied", "已复制故障详情"),
            Self::CopyRequested => say("Copy request sent to terminal", "已向终端发送复制请求"),
            Self::CopyFailed(error) => failed("Could not copy to clipboard", "无法复制到剪贴板", error),
            Self::Exporting => say("Exporting the App report…", "正在导出 App 报告…"),
            Self::ExportBusy => say("The App report is still exporting…", "App 报告仍在导出，请稍候…"),
            Self::ReportSaved(_) => say("App report saved", "App 报告已保存"),
            Self::ReportFailed(error) => failed("Could not export the App report", "无法导出 App 报告", error),
            Self::QuitPreferenceFailed(error) => failed("Could not save the quit setting", "无法保存退出设置", error),
            Self::KeptRunning => say("Kept running", "已取消退出"),
            Self::Stopping => say("Stopping Piik App…", "正在退出 Piik App…"),
        }
    }
}

fn question(impact: QuitImpact, language: Language) -> String {
    let (labels, body) = super::quit_copy(language.code(), impact);
    let title = labels["quitQuestion"].as_str().expect("quit question");
    format!("{title}{}{body}", language.say(" ", ""))
}

/// Why the App shows this terminal instead of its window. The shell names the fact; the
/// terminal words it in its own language.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    /// The system WebView could not create or keep the window.
    WebViewUnavailable(String),
    /// The user chose to continue in their system browser while keeping the App service running.
    BrowserMode,
}

impl Notice {
    fn is_troubled(&self) -> bool {
        matches!(self, Self::WebViewUnavailable(_))
    }

    fn tone(&self) -> Tone {
        match self {
            Self::WebViewUnavailable(_) => Tone::Warn,
            Self::BrowserMode => Tone::Plain,
        }
    }

    fn text(&self, language: Language) -> String {
        match self {
            Self::WebViewUnavailable(detail) => match language {
                Language::En => format!(
                    "Piik window unavailable. Update or repair Microsoft Edge WebView2 Runtime. ({})",
                    clean(detail)
                ),
                Language::Zh => format!("Piik 窗口不可用。请更新或修复 Microsoft Edge WebView2 运行时。（{}）", clean(detail)),
            },
            Self::BrowserMode => language.say(
                "Browser mode. Keep this terminal open while using Piik.",
                "浏览器模式。使用 Piik 期间请保持此终端开启。",
            ).to_owned(),
        }
    }
}

/// The line console's wording, in both languages.
impl std::fmt::Display for Notice {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WebViewUnavailable(detail) => write!(
                formatter,
                "Piik window unavailable. Update or repair Microsoft Edge WebView2 Runtime. / \
                 Piik 窗口不可用。请更新或修复 Microsoft Edge WebView2 运行时。 ({detail})"
            ),
            Self::BrowserMode => write!(
                formatter,
                "Browser mode. Keep this terminal open while using Piik. / \
                 浏览器模式。使用 Piik 期间请保持此终端开启。"
            ),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Language {
    En,
    Zh,
}

impl Language {
    /// The console language saved with the App when this terminal speaks it, else the system's.
    fn choose(saved: Option<&str>, system: Self) -> Self {
        match saved {
            Some("zh" | "zh-Hant") => Self::Zh,
            Some("en") => Self::En,
            _ => system,
        }
    }

    fn say<'a>(self, en: &'a str, zh: &'a str) -> &'a str {
        match self {
            Self::En => en,
            Self::Zh => zh,
        }
    }

    /// The code that names this language to the line console.
    fn code(self) -> &'static str {
        self.say("en", "zh")
    }
}

#[cfg(windows)]
fn system_language() -> Language {
    // A LANGID's low ten bits are its primary language; LANG_CHINESE covers every Chinese locale.
    const PRIMARY_LANGUAGE: u16 = 0x3ff;
    const LANG_CHINESE: u16 = 0x04;
    // SAFETY: takes no arguments and only reads the user's interface language.
    let id = unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() };
    if id & PRIMARY_LANGUAGE == LANG_CHINESE { Language::Zh } else { Language::En }
}

#[cfg(not(windows))]
fn system_language() -> Language {
    locale_language(["LC_ALL", "LC_MESSAGES", "LANG"].map(|name| std::env::var(name).ok()))
}

/// The first of `LC_ALL`, `LC_MESSAGES` and `LANG` that is set names the messages locale.
#[cfg(any(not(windows), test))]
fn locale_language(values: [Option<String>; 3]) -> Language {
    match values.into_iter().flatten().find(|value| !value.is_empty()) {
        Some(locale) if locale.starts_with("zh") => Language::Zh,
        _ => Language::En,
    }
}

/// What a line means. Its mark keeps the meaning where there is no colour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tone {
    Plain,
    Ok,
    Busy,
    Warn,
    Bad,
    Dim,
}

impl Tone {
    fn mark(self) -> Option<&'static str> {
        match self {
            Self::Plain => None,
            Self::Ok => Some("✓"),
            Self::Busy => Some("…"),
            Self::Warn | Self::Bad => Some("!"),
            Self::Dim => Some("·"),
        }
    }
}

/// Only the terminal's own palette, so that its light and dark themes both keep contrast.
#[derive(Clone, Copy, Debug)]
struct Theme {
    color: bool,
}

impl Theme {
    /// An explicit default keeps text from taking the border's colour where it crosses it.
    fn tone(self, tone: Tone) -> Style {
        let color = match tone {
            _ if !self.color => Color::Reset,
            Tone::Plain => Color::Reset,
            Tone::Ok => Color::Green,
            Tone::Busy => BLUE,
            Tone::Warn => Color::Yellow,
            Tone::Bad => Color::LightRed,
            Tone::Dim => Color::DarkGray,
        };
        Style::new().fg(color)
    }

    fn plain(self) -> Style {
        self.tone(Tone::Plain)
    }

    fn dim(self) -> Style {
        self.tone(Tone::Dim)
    }

    fn link(self) -> Style {
        self.tone(Tone::Busy)
    }

    fn key(self) -> Style {
        self.link().add_modifier(Modifier::BOLD)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Status {
    LocalOnly,
    Ready,
    Starting,
    Unavailable,
    Standby,
    Unreadable,
}

impl Status {
    fn tone(self) -> Tone {
        match self {
            Self::Ready => Tone::Ok,
            Self::LocalOnly => Tone::Warn,
            Self::Starting => Tone::Busy,
            Self::Unavailable | Self::Unreadable => Tone::Bad,
            Self::Standby => Tone::Dim,
        }
    }

    fn word(self, language: Language) -> &'static str {
        match self {
            Self::LocalOnly => language.say("Local channel ready", "本机频道已就绪"),
            Self::Ready => language.say("Channel ready", "频道已就绪"),
            Self::Starting => language.say("Channel starting", "频道正在启动"),
            Self::Unavailable => language.say("Channel unavailable", "频道暂不可用"),
            Self::Standby => language.say("Standby", "待命"),
            Self::Unreadable => language.say("Launcher status unavailable", "暂时无法读取启动页状态"),
        }
    }

    fn header_glyph(self) -> &'static str {
        match self {
            Self::Ready => "●",
            Self::Starting => "◐",
            Self::LocalOnly | Self::Unavailable | Self::Unreadable => "!",
            Self::Standby => "○",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Place {
    Launcher,
    Local,
    Configured,
    Lan,
    Public,
    Channel,
}

impl Place {
    fn label(self, language: Language) -> &'static str {
        match self {
            Self::Launcher => language.say("Launcher", "启动页"),
            Self::Local => language.say("Local entry", "本机入口"),
            Self::Configured | Self::Lan | Self::Public | Self::Channel => language.say("Channel address", "频道地址"),
        }
    }
}

/// The reasons a launch fails, in the launcher's words: `client.launch.failure.<reason>` in
/// `src/client/locales`.
const LAUNCH_FAILURES: [(&str, &str, &str); 5] = [
    ("configuration", "Couldn’t apply App settings. Check the technical details.", "App 设置应用失败，请查看技术详情。"),
    (
        "different-channel",
        "This address points to a different Piik channel. To join it, return to the launcher and choose “Open a channel or invitation”.",
        "此地址指向另一个 Piik 频道。如需加入该频道，请返回启动页，选择“打开频道或邀请”。",
    ),
    (
        "local-network",
        "The local network address is unavailable. Check your network and the address, then try again.",
        "局域网地址不可用。请检查网络，核对地址后重试。",
    ),
    (
        "local-port",
        "The port is in use or can’t be opened. Close the app using it, or choose another port and try again.",
        "端口被占用或无法打开。请关闭占用端口的应用，或更换端口后重试。",
    ),
    ("local-server", "The local room service is unavailable. Check the technical details.", "本机房间服务不可用，请查看技术详情。"),
];

fn launch_failure(reason: &str, language: Language) -> Option<&'static str> {
    LAUNCH_FAILURES.iter().find(|(known, ..)| *known == reason).map(|&(_, en, zh)| language.say(en, zh))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum InvitationIssue {
    Inactive,
    AcquiringFailed { stage: String, http_status: Option<u64> },
    PublishedUnreachable,
    Unavailable { stage: String, http_status: Option<u64> },
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct LogEntry {
    sequence: u64,
    elapsed_ms: u64,
    level: &'static str,
    target: String,
    message: String,
}

impl From<RecentEvent> for LogEntry {
    fn from(event: RecentEvent) -> Self {
        Self {
            sequence: event.sequence,
            elapsed_ms: event.elapsed_ms,
            level: event.level,
            target: event.target,
            message: event.message,
        }
    }
}

impl LogEntry {
    fn is_failure(&self) -> bool {
        matches!(self.level, "WARN" | "ERROR")
    }

    fn short_level(&self) -> &'static str {
        match self.level {
            "ERROR" => "ERR",
            "WARN" => "WRN",
            _ => "INF",
        }
    }

    fn tone(&self) -> Tone {
        match self.level {
            "ERROR" => Tone::Bad,
            "WARN" => Tone::Warn,
            _ => Tone::Dim,
        }
    }

    fn elapsed_label(&self) -> String {
        let tenths = self.elapsed_ms / 100;
        if tenths < 600 {
            format!("+{:02}.{}s", tenths / 10, tenths % 10)
        } else {
            let secs = tenths / 10;
            format!("+{:02}m{:02}s", secs / 60, secs % 60)
        }
    }
}

/// The launcher's state as this screen words it; a change redraws the screen.
#[derive(Clone, Debug, PartialEq)]
struct View {
    build: String,
    status: Status,
    activity: QuitImpact,
    addresses: Vec<(Place, String)>,
    /// The public address's state, the startup notice and the reason, in reading order.
    details: Vec<(Tone, String)>,
    /// The failed launch's technical detail, which follows its reason as on the launcher.
    technical: Option<String>,
    reason_code: Option<String>,
    failed_port: Option<u16>,
    webview_unavailable: bool,
    invitation_issue: Option<InvitationIssue>,
    public_acquiring: bool,
    launch_id: Option<uuid::Uuid>,
    retry: bool,
}

impl View {
    fn new(state: &Value, activity: QuitImpact, notice: Option<&Notice>, error: Option<&str>, language: Language) -> Self {
        let version = clean(state["version"].as_str().unwrap_or("development"));
        let mut revision = clean(state["revision"].as_str().unwrap_or("development"));
        if revision.len() == 40 && revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            revision.truncate(7);
        }
        // The launcher samples the registry, launch and tunnel separately. During a
        // restart the new target can already refer to a different local listener.
        let channel_ready = state["target"].as_str().is_some_and(|target| {
            !fixed_address(state) || url::Url::parse(target).is_ok_and(|url| {
                let origin = url.origin().ascii_serialization();
                state["localSite"] == origin.as_str() && state["ownedSites"][0] == origin.as_str()
            })
        });
        let addresses = addresses(state, channel_ready);
        let published = if fixed_address(state) { fixed_ready(state) } else { state["invitation"]["state"] == "published" };
        let stale = published
            && !addresses.iter().any(|(place, _)| *place == Place::Public);
        let retry = state["reason"].is_string();
        let status = match () {
            _ if error.is_some() => Status::Unreadable,
            _ if state["starting"].as_bool() == Some(true) => Status::Starting,
            _ if retry => Status::Unavailable,
            _ if channel_ready && (stale || fixed_address(state) && !fixed_ready(state)) => Status::LocalOnly,
            _ if channel_ready => Status::Ready,
            _ => Status::Standby,
        };
        let (invitation_detail, invitation_issue, public_acquiring) = if channel_ready && !stale {
            invitation_status(state, language)
        } else {
            (None, None, false)
        };
        let mut details: Vec<_> = invitation_detail.into_iter().collect();
        details.extend(notice.map(|notice| (notice.tone(), notice.text(language))));
        let reason_code = state["reason"].as_str().map(clean);
        let reason = state["reason"].as_str().map(|reason| launch_failure(reason, language).map_or_else(|| clean(reason), str::to_owned));
        details.extend(error.map(clean).or(reason).map(|reason| (Tone::Bad, reason)));
        let technical = state["detail"].as_str().filter(|detail| retry && !detail.trim().is_empty()).map(clean);
        let failed_port = state["failedPort"].as_u64().and_then(|port| u16::try_from(port).ok());
        Self {
            build: if revision == version { version } else { format!("{version} · {revision}") },
            status,
            activity,
            addresses,
            details,
            technical,
            reason_code,
            failed_port,
            webview_unavailable: notice.is_some_and(Notice::is_troubled),
            invitation_issue,
            public_acquiring,
            launch_id: state["launchId"].as_str().filter(|_| channel_ready).and_then(|id| id.parse().ok()),
            retry,
        }
    }

    fn troubled(&self) -> bool {
        matches!(self.status, Status::Unavailable | Status::Unreadable)
            || self.webview_unavailable
            || matches!(
                self.invitation_issue,
                Some(InvitationIssue::Unavailable { .. } | InvitationIssue::AcquiringFailed { .. })
            )
    }

    fn primary_url(&self) -> Option<(Place, &str)> {
        for wanted in [
            Place::Public,
            Place::Configured,
            Place::Lan,
            Place::Channel,
            Place::Local,
            Place::Launcher,
        ] {
            if let Some((place, url)) = self.addresses.iter().find(|(place, _)| *place == wanted) {
                return Some((*place, url.as_str()));
            }
        }
        None
    }
}

fn fixed_address(state: &Value) -> bool {
    state["publication"]["mode"] == "tunnel"
}

fn fixed_ready(state: &Value) -> bool {
    state["tunnel"]["state"] == "active" && state["tunnel"]["check"] != "different_channel"
}

fn addresses(state: &Value, channel_ready: bool) -> Vec<(Place, String)> {
    let mut addresses = Vec::new();
    if let Some(port) = state["controlPort"].as_u64().and_then(|port| u16::try_from(port).ok()) {
        addresses.push((Place::Launcher, super::launcher_address(port)));
    }
    if !channel_ready {
        return addresses;
    }
    let local = state["localSite"].as_str().and_then(safe_display_url);
    addresses.extend(local.clone().map(|local| (Place::Local, local)));
    if fixed_address(state) {
        let invitation = state["ownedSites"].get(1).and_then(Value::as_str);
        addresses.extend(super::console::tunnel_origin(&state["tunnel"], invitation)
            .and_then(safe_display_url).filter(|url| local.as_ref() != Some(url)).map(|url| (Place::Public, url)));
        return addresses;
    }
    let published = state["invitation"]["state"].as_str() == Some("published");
    // The registry withdraws or replaces the invitation before the
    // provider status catches up. The old status cannot republish a link.
    let invitation = state["ownedSites"]
        .get(1)
        .and_then(Value::as_str)
        .filter(|url| !published || state["invitation"]["origin"] == *url)
        .or_else(|| state["localCertificate"]["origin"].as_str())
        .and_then(safe_display_url);
    if let Some(invitation) = invitation.filter(|url| local.as_ref() != Some(url)) {
        let place = if state["publicOrigin"].is_string() {
            Place::Configured
        } else if state["localCertificate"].is_object() {
            Place::Lan
        } else if published {
            Place::Public
        } else {
            Place::Channel
        };
        addresses.push((place, invitation));
    }
    addresses
}

fn invitation_status(state: &Value, language: Language) -> (Option<(Tone, String)>, Option<InvitationIssue>, bool) {
    if !state["target"].is_string() {
        return (None, None, false);
    }
    if fixed_address(state) {
        let tunnel = &state["tunnel"];
        let message = super::console::tunnel_text(Some(language.code()), tunnel);
        if fixed_ready(state) {
            let tone = if tunnel["check"] == "unverified" { Tone::Warn } else { Tone::Ok };
            return (Some((tone, message)), None, false);
        }
        if matches!(tunnel["state"].as_str(), Some("connecting" | "retiring")) {
            return (Some((Tone::Busy, message)), None, true);
        }
        if tunnel["state"] == "unavailable" && tunnel["reason"] == "superseded"
            && tunnel["retiring"] != true && !tunnel["retryAfterMs"].is_u64()
        {
            return (Some((Tone::Plain, message)), Some(InvitationIssue::Inactive), false);
        }
        if tunnel["retryAfterMs"].is_u64() {
            return (Some((Tone::Warn, message)), Some(InvitationIssue::AcquiringFailed {
                stage: "tunnel".into(), http_status: None,
            }), true);
        }
        return (Some((Tone::Bad, message)), Some(InvitationIssue::Unavailable {
            stage: "tunnel".into(), http_status: None,
        }), false);
    }
    let Some(invitation) = state.get("invitation").and_then(Value::as_object) else {
        return (None, None, false);
    };
    let Some(kind) = invitation.get("state").and_then(Value::as_str) else {
        return (None, None, false);
    };
    let say = |en: &str, zh: &str| language.say(en, zh).to_owned();
    match kind {
        "acquiring" => {
            let attempt = invitation.get("attempt").and_then(Value::as_u64).unwrap_or(1);
            let Some(failure) = invitation.get("lastFailure") else {
                let text = match (language, attempt) {
                    (Language::En, 1) => "Requesting a public address…".into(),
                    (Language::Zh, 1) => "正在获取公网地址…".into(),
                    (Language::En, _) => format!("Retrying for a public address (attempt {attempt})…"),
                    (Language::Zh, _) => format!("正在重试获取公网地址（第 {attempt} 次）…"),
                };
                return (Some((Tone::Busy, text)), None, true);
            };
            let provider = &failure["provider"];
            let stage = provider["stage"].as_str().unwrap_or_default().to_owned();
            let http_status = provider["httpStatus"].as_u64();
            let reason = address_failure(Some(language.code()), provider);
            // The launcher counts down to the next attempt; the screen redraws in place.
            let seconds = invitation.get("retryAfterMs").and_then(Value::as_u64).filter(|ms| *ms > 0);
            let seconds = seconds.map(|ms| ms.div_ceil(1000));
            let text = match (language, seconds) {
                (Language::En, Some(seconds)) => format!("Attempt {attempt} failed, retrying in {seconds}s. {reason}"),
                (Language::En, None) => format!("Attempt {attempt} failed, will retry. {reason}"),
                (Language::Zh, Some(seconds)) => format!("第 {attempt} 次申请失败，{seconds} 秒后重试。{reason}"),
                (Language::Zh, None) => format!("第 {attempt} 次申请失败，将自动重试。{reason}"),
            };
            // Amber: the address is missing while its recovery runs.
            (Some((Tone::Warn, text)), Some(InvitationIssue::AcquiringFailed { stage, http_status }), true)
        }
        "published" => match invitation.get("reachable").and_then(Value::as_bool) {
            Some(true) => (
                Some((Tone::Ok, say("Public address published (last check from this device succeeded)", "公网地址已发布（上次本机检查可访问）"))),
                None,
                false,
            ),
            Some(false) => (
                Some((
                    Tone::Warn,
                    say(
                        "Public address published (the last check from this device failed)",
                        "公网地址已发布（上次本机检查未能打开）",
                    ),
                )),
                Some(InvitationIssue::PublishedUnreachable),
                false,
            ),
            None => (None, None, false),
        },
        "unavailable" if invitation.get("reason").and_then(Value::as_str) == Some("tunnel-stopped") => (
            Some((Tone::Plain, super::console::address_stopped(Some(language.code())))),
            Some(InvitationIssue::Inactive),
            false,
        ),
        "unavailable" => {
            let provider = invitation.get("provider");
            let stage = provider
                .and_then(|p| p.get("stage"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let http_status = provider.and_then(|p| p.get("httpStatus")).and_then(Value::as_u64);
            let base = say("Public address unavailable (retry in the launcher)", "公网地址暂不可用（请在启动页重试）");
            let message = if let Some(provider) = provider.filter(|p| p.is_object()) {
                let reason = address_failure(Some(language.code()), provider);
                match language {
                    Language::En => format!("{base}. {reason}"),
                    Language::Zh => format!("{base}。{reason}"),
                }
            } else {
                base
            };
            (
                Some((Tone::Bad, message)),
                Some(InvitationIssue::Unavailable { stage, http_status }),
                false,
            )
        }
        _ => (None, None, false),
    }
}

fn troubleshooting_steps(
    view: &View, feedback_error: bool, language: Language, is_windows: bool, port: Option<u16>,
) -> Vec<String> {
    let mut steps = Vec::new();
    if view.webview_unavailable {
        steps.push(language.say(
            "Press Esc, then o to open the launcher in your browser.",
            "按 Esc 返回，再按 o 在浏览器里打开启动页。",
        ).into());
        if is_windows {
            steps.push(language.say(
                "Update or repair Microsoft Edge WebView2 Runtime, then reopen Piik App.",
                "更新或修复 Microsoft Edge WebView2 运行时后，重新打开 Piik App。",
            ).into());
        }
    }
    match view.reason_code.as_deref() {
        Some("local-port") => {
            let command = match (is_windows, port) {
                (true, Some(port)) => format!(
                    "{}{port}",
                    language.say("Check port use: netstat -ano | findstr :", "排查占用：netstat -ano | findstr :")
                ),
                (true, None) => language.say("Check port use: netstat -ano", "排查占用：netstat -ano").into(),
                (false, Some(port)) => match language {
                    Language::En => format!("Check port use: lsof -i :{port} (or ss -tulpn | grep :{port})"),
                    Language::Zh => format!("排查占用：lsof -i :{port}（或 ss -tulpn | grep :{port}）"),
                },
                (false, None) => language.say(
                    "Check port use: lsof -i (or ss -tulpn)",
                    "排查占用：lsof -i（或 ss -tulpn）",
                ).into(),
            };
            steps.push(command);
            steps.push(language.say(
                "Close the program using the port, or press Esc, then o to choose another port.",
                "关闭占用端口的程序，或按 Esc 返回，再按 o 打开启动页更换端口。",
            ).into());
        }
        Some("local-network") => steps.push(language.say(
            "Press Esc, then o to check the address in the App launcher and try again.",
            "按 Esc 返回，再按 o 打开启动页，核对地址后重试。",
        ).into()),
        Some("different-channel") => steps.push(language.say(
            "Press Esc, then o and choose “Open a channel or invitation”.",
            "按 Esc 返回，再按 o 在启动页打开目标频道。",
        ).into()),
        Some("local-server" | "configuration") => {
            steps.push(language.say(
                "Inspect the full technical detail and recent error logs below.",
                "查看下方完整技术详情与近期错误日志。",
            ).into());
            steps.push(language.say(
                "Press d to save a diagnostic report.",
                "按 d 保存诊断报告。",
            ).into());
        }
        _ if view.status == Status::Unreadable => {
            steps.push(language.say(
                "Inspect the full error and logs below, or press d to export a diagnostic ZIP.",
                "查看下方完整错误与运行日志，或按 d 导出诊断 ZIP。",
            ).into());
        }
        _ => {}
    }
    if let Some(issue) = &view.invitation_issue {
        match issue {
            InvitationIssue::Inactive => {}
            InvitationIssue::AcquiringFailed { stage, http_status }
            | InvitationIssue::Unavailable { stage, http_status } => {
                if *http_status == Some(429) && matches!(issue, InvitationIssue::AcquiringFailed { .. }) {
                    steps.push(language.say(
                        "The service is limiting requests. Piik will retry automatically.",
                        "公网地址申请暂时受限，Piik 会自动重试。",
                    ).into());
                } else if matches!(stage.as_str(), "awaiting-edge-registration" | "edge-registered") {
                    steps.push(language.say(
                        "Check whether your proxy or firewall allows connections to Cloudflare.",
                        "请检查代理或防火墙是否允许连接 Cloudflare。",
                    ).into());
                } else if matches!(issue, InvitationIssue::Unavailable { .. }) {
                    steps.push(language.say(
                        "Press Esc, then o to retry in the launcher, or press d to export a report.",
                        "按 Esc 返回，再按 o 到启动页重试。按 d 可导出报告。",
                    ).into());
                }
            }
            InvitationIssue::PublishedUnreachable => steps.push(language.say(
                "This device could not reach the public address. Try opening it on another device.",
                "本机打不开公网地址，请用另一台设备试试。",
            ).into()),
        }
    }
    if feedback_error && steps.is_empty() {
        steps.push(language.say(
            "Press c to copy the details or d to export a diagnostic report.",
            "按 c 复制故障详情，或按 d 导出诊断报告。",
        ).into());
    }
    steps
}

fn activity_labels(activity: QuitImpact, language: Language) -> Vec<&'static str> {
    let mut labels = Vec::new();
    if activity.rooms {
        labels.push(language.say("Rooms active", "房间运行中"));
    }
    if activity.sharing {
        labels.push(language.say("Sharing", "正在分享"));
    }
    labels
}

fn activity_text(activity: QuitImpact, language: Language) -> Option<&'static str> {
    match (activity.rooms, activity.sharing) {
        (true, true) => Some(language.say("Rooms active · Sharing", "房间运行中 · 正在分享")),
        (true, false) => Some(language.say("Rooms active", "房间运行中")),
        (false, true) => Some(language.say("Sharing", "正在分享")),
        (false, false) => None,
    }
}

fn status_text(view: &View, language: Language) -> String {
    let mark = view.status.tone().mark().unwrap_or_default();
    let mut text = format!("{mark} {}", view.status.word(language));
    if let Some(activity) = activity_text(view.activity, language) {
        text = format!("{text} · {activity}");
    }
    text
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Run(Command),
    ToggleDetails,
    ToggleLogFilter,
    Copy,
}

/// One row of the key table: the key bar shows it and the key handler accepts it.
#[derive(Clone, Copy, Debug)]
struct Key {
    letter: char,
    /// Esc answers as this key too.
    escape: bool,
    words: (&'static str, &'static str),
    action: Action,
}

impl Key {
    const fn new(letter: char, en: &'static str, zh: &'static str, action: Action) -> Self {
        Self { letter, escape: false, words: (en, zh), action }
    }

    fn accepts(&self, code: KeyCode) -> bool {
        match code {
            KeyCode::Char(letter) => letter.to_ascii_lowercase() == self.letter,
            KeyCode::Esc => self.escape,
            _ => false,
        }
    }

    fn label(&self, language: Language) -> &'static str {
        language.say(self.words.0, self.words.1)
    }

    fn spans(&self, language: Language, theme: Theme) -> [Span<'static>; 2] {
        [
            Span::styled(self.letter.to_string(), theme.key()),
            Span::styled(format!(" {}", self.label(language)), theme.plain()),
        ]
    }
}

const LAUNCHER: Key = Key::new('o', "open launcher", "打开启动页", Action::Run(Command::Launcher));
const RETRY: Key = Key::new('o', "open launcher to retry", "打开启动页重试", Action::Run(Command::Launcher));
const CHANNEL: Key = Key::new('s', "open channel", "打开频道", Action::Run(Command::Site));
const COPY_CHANNEL: Key = Key::new('c', "copy channel url", "复制频道地址", Action::Copy);
const COPY_LOCAL: Key = Key::new('c', "copy local url", "复制本机入口", Action::Copy);
const COPY_LAUNCHER: Key = Key::new('c', "copy launcher", "复制启动页", Action::Copy);
const COPY_DETAILS: Key = Key::new('c', "copy details", "复制详情", Action::Copy);
const DETAILS: Key = Key::new('l', "details & logs", "详情与日志", Action::ToggleDetails);
const FULL_DETAILS: Key = Key::new('l', "full error & logs", "完整报错与日志", Action::ToggleDetails);
const BACK_FROM_DETAILS: Key = Key { escape: true, ..Key::new('l', "back", "返回", Action::ToggleDetails) };
const FILTER_ERRORS: Key = Key::new('f', "warnings & errors", "警告与错误", Action::ToggleLogFilter);
const FILTER_ALL: Key = Key::new('f', "all logs", "全部日志", Action::ToggleLogFilter);
const REPORT: Key = Key::new('d', "export report", "导出报告", Action::Run(Command::Diagnostics));
const QUIT: Key = Key::new('q', "quit", "退出", Action::Run(Command::Quit));
const CONFIRM: [Key; 3] = [
    Key::new('y', "quit", "退出", Action::Run(Command::ConfirmQuit { remember: false })),
    Key::new('a', "quit, don't ask again", "退出且不再询问", Action::Run(Command::ConfirmQuit { remember: true })),
    Key { escape: true, ..Key::new('n', "keep running", "继续运行", Action::Run(Command::KeepRunning)) },
];

/// Piika's mood mirrors the App's actual state so errors never get a cheerful idle wink.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mood {
    Calm,
    Busy,
    Alert,
    Confirm,
}

/// Piika's frame. A run of eight frames opens both eyes, then winks the right one with a
/// spark; at rest it keeps winking, as in 2.x.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Pose {
    frame: u8,
    /// The first run draws the shell before the face.
    drawing_in: bool,
}

impl Pose {
    const REST: Self = Self { frame: FRAMES, drawing_in: false };
    const DRAW_IN: Self = Self { frame: 0, drawing_in: true };
    const WINK: Self = Self { frame: 0, drawing_in: false };

    fn moving(self) -> bool {
        self.frame < FRAMES
    }

    fn winking(self) -> bool {
        self.frame >= FRAMES / 2
    }
}

fn idle_wink() -> Duration {
    use std::hash::{BuildHasher, Hasher};
    // Each RandomState hashes with new keys: enough to keep the winks unscheduled.
    let random = std::collections::hash_map::RandomState::new().build_hasher().finish();
    let (first, last) = WINK_SECONDS;
    Duration::from_secs(first + random % (last - first + 1))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum CopyPayload {
    Url(Place, String),
    Details(String),
}

/// Everything the screen shows; drawing is a function of it alone.
#[derive(Debug)]
struct Model {
    language: Language,
    color: bool,
    view: Option<View>,
    feedback: Option<Message>,
    /// The quit question waits for its answer; nothing else takes its keys away.
    question: Option<QuitImpact>,
    pose: Pose,
    details_open: bool,
    log_errors_only: bool,
    scroll: u16,
    logs: Vec<LogEntry>,
}

impl Model {
    fn troubled(&self) -> bool {
        self.view.as_ref().is_some_and(View::troubled)
            || self.feedback.as_ref().is_some_and(|message| message.tone() == Tone::Bad)
    }

    fn mood(&self) -> Mood {
        if self.question.is_some() {
            Mood::Confirm
        } else if self.troubled() {
            Mood::Alert
        } else if self.view.as_ref().is_some_and(|view| view.status == Status::Starting || view.public_acquiring) {
            Mood::Busy
        } else {
            Mood::Calm
        }
    }

    fn has_failure_logs(&self) -> bool {
        self.logs.iter().any(LogEntry::is_failure)
    }

    fn copy_key(&self) -> Option<Key> {
        let view = self.view.as_ref()?;
        if self.details_open {
            return Some(COPY_DETAILS);
        }
        view.primary_url().map(|(place, _)| match place {
            Place::Public | Place::Configured | Place::Channel | Place::Lan => COPY_CHANNEL,
            Place::Local => COPY_LOCAL,
            Place::Launcher => COPY_LAUNCHER,
        })
    }

    fn copy_payload(&self) -> Option<CopyPayload> {
        let view = self.view.as_ref()?;
        if self.details_open {
            return Some(CopyPayload::Details(report_lines(self, ReportText::Clipboard).join("\n")));
        }
        view.primary_url().map(|(place, url)| CopyPayload::Url(place, url.to_owned()))
    }

    fn keys(&self) -> Vec<Key> {
        if self.question.is_some() {
            return CONFIRM.to_vec();
        }
        if self.details_open {
            return vec![
                if self.log_errors_only { FILTER_ALL } else { FILTER_ERRORS },
                COPY_DETAILS,
                REPORT,
                BACK_FROM_DETAILS,
            ];
        }
        let view = self.view.as_ref();
        let mut keys = vec![if view.is_some_and(|view| view.retry) { RETRY } else { LAUNCHER }];
        keys.extend(view.filter(|view| view.launch_id.is_some()).map(|_| CHANNEL));
        keys.extend(self.copy_key());
        keys.push(if self.troubled() { FULL_DETAILS } else { DETAILS });
        if self.troubled() || view.is_some_and(|v| v.invitation_issue == Some(InvitationIssue::Inactive)) {
            keys.push(REPORT);
        }
        keys.push(QUIT);
        keys
    }

    fn action(&self, code: KeyCode) -> Option<Action> {
        self.keys().into_iter().find(|key| key.accepts(code)).map(|key| key.action)
    }

    fn filtered_logs(&self) -> Vec<&LogEntry> {
        self.logs
            .iter()
            .rev()
            .filter(|entry| !self.log_errors_only || entry.is_failure())
            .collect()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReportText { Clipboard, Scrollback }

// Project the complete set before adding labels. A prefix would turn a JSON
// event into plain text, and joining lines would lose the record boundaries.
fn report_lines(model: &Model, destination: ReportText) -> Vec<String> {
    let language = model.language;
    let copying = destination == ReportText::Clipboard;
    let mut lines = Vec::new();
    let mut fields = Vec::new();
    let mut add = |prefix: &str, message: &str| {
        fields.push(serde_json::json!({ "prefix": prefix, "message": message }));
    };
    let feedback = model.feedback.as_ref().filter(|message| message.tone() == Tone::Bad);
    if let Some(view) = &model.view {
        lines.push(format!("Piik App {}", view.build));
        lines.push(status_text(view, language));
        for (tone, text) in &view.details {
            if copying || *tone == Tone::Bad {
                add(&format!("{} ", tone.mark().unwrap_or("-")), text);
            }
        }
        if let Some(technical) = &view.technical {
            add(if copying { language.say("Detail: ", "详情：") } else { "  " }, technical);
        }
    }
    if let Some(message) = feedback {
        add("! ", &message.text(language));
    }
    if let Some(view) = model.view.as_ref().filter(|_| copying) {
        // Keep the port-specific command on the interactive screen only.
        let steps = troubleshooting_steps(view, feedback.is_some(), language, cfg!(windows), None);
        if !steps.is_empty() {
            add("", language.say("Next steps:", "建议："));
            for step in steps { add("  - ", &step); }
        }
    }
    if copying || model.troubled() {
        let limit = if copying { 20 } else { FAREWELL_LOG_LINES };
        for (index, entry) in model.logs.iter().rev().filter(|entry| entry.is_failure()).take(limit).enumerate() {
            if copying && index == 0 {
                add("", language.say("Recent warnings & errors:", "近期警告与错误："));
            }
            add(&format!("  {} {} {}  ", entry.elapsed_label(), entry.short_level(), clean(&entry.target)), &entry.message);
        }
    }
    if !fields.is_empty() {
        let origins: Vec<_> = model.view.iter().flat_map(|view| view.addresses.iter().map(|(_, url)| url)).collect();
        let report = diagnostics::project_report(serde_json::json!({ "lines": fields, "origins": origins }), Default::default());
        for field in report["lines"].as_array().expect("terminal report lines") {
            let prefix = field["prefix"].as_str().unwrap_or_default();
            let message = field["message"].as_str().unwrap_or_default();
            lines.push(format!("{prefix}{}", clean(message)));
        }
    }
    lines
}

/// What the input thread passes on; Ctrl+C goes to the App's stop instead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Input {
    Key(KeyCode),
    Resize,
    Interrupt,
}

/// Presses only: Windows reports releases too. Raw mode makes Ctrl+C a key, which stays the
/// interrupt; other chords are not this screen's keys.
fn input(event: Event) -> Option<Input> {
    match event {
        Event::Key(KeyEvent { code, modifiers, kind: KeyEventKind::Press, .. }) => {
            if modifiers.contains(KeyModifiers::CONTROL)
                && !modifiers.contains(KeyModifiers::ALT)
                && matches!(code, KeyCode::Char('c' | 'C'))
            {
                Some(Input::Interrupt)
            } else {
                modifiers.difference(KeyModifiers::SHIFT).is_empty().then_some(Input::Key(code))
            }
        }
        Event::Resize(..) => Some(Input::Resize),
        _ => None,
    }
}

/// The thread that reads keys. It ends with the full screen; its owner stops and joins it.
struct Reader {
    stopped: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Reader {
    fn spawn(inputs: mpsc::UnboundedSender<Input>, interrupt: Arc<Notify>) -> io::Result<Self> {
        let stopped = Arc::new(AtomicBool::new(false));
        let stop = stopped.clone();
        let thread = thread::Builder::new().name("piik-terminal-input".into()).spawn(move || {
            while !stop.load(Ordering::Acquire) && full_screen() {
                match event::poll(INPUT_POLL).and_then(|ready| ready.then(event::read).transpose()) {
                    Ok(None) => {}
                    Ok(Some(event)) => match input(event) {
                        Some(Input::Interrupt) => interrupt.notify_one(),
                        Some(input) if inputs.send(input).is_err() => break,
                        _ => {}
                    },
                    Err(_) => break,
                }
            }
        })?;
        Ok(Self { stopped, thread: Some(thread) })
    }

    fn stop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

type PendingCopy = Option<futures_util::future::BoxFuture<'static, Message>>;

async fn finish_copy(copy: &mut PendingCopy) -> Option<Message> {
    let result = copy.as_mut()?.await;
    *copy = None;
    Some(result)
}

pub(super) struct Terminal {
    // next() can be dropped on every launcher refresh while pbcopy still owns the request.
    copy: PendingCopy,
    screen: ratatui::Terminal<CrosstermBackend<BufWriter<io::Stderr>>>,
    reader: Reader,
    inputs: mpsc::UnboundedReceiver<Input>,
    interrupt: Arc<Notify>,
    port: u16,
    notice: Option<Notice>,
    activity: QuitImpact,
    model: Model,
    /// When Piika's next frame or idle wink is due.
    due: Option<Instant>,
    /// When transient feedback (e.g. copy confirmation) auto-clears.
    feedback_expires: Option<Instant>,
    /// The last report saved here, for the summary left in scrollback.
    report: Option<PathBuf>,
    input_closed: bool,
}

impl Terminal {
    pub fn start(enabled: bool, port: u16, notice: Option<Notice>, saved_language: Option<&str>) -> Option<Self> {
        if !enabled || !io::stdin().is_terminal() || !io::stderr().is_terminal() || is_dumb_term() {
            return None;
        }
        let screen = ratatui::Terminal::new(CrosstermBackend::new(BufWriter::new(io::stderr()))).ok()?;
        install_panic_hook();
        let (send, inputs) = mpsc::unbounded_channel();
        let interrupt = Arc::new(Notify::new());
        let Ok(reader) = enter().and_then(|()| Reader::spawn(send, interrupt.clone())) else {
            leave();
            return None;
        };
        let language = Language::choose(saved_language, system_language());
        let model = Model {
            language,
            color: supports_color(),
            view: None,
            feedback: None,
            question: None,
            pose: Pose::REST,
            details_open: false,
            log_errors_only: false,
            scroll: 0,
            logs: Vec::new(),
        };
        let activity = QuitImpact::default();
        Some(Self {
            screen,
            reader,
            inputs,
            interrupt,
            port,
            notice,
            activity,
            model,
            due: None,
            copy: None,
            feedback_expires: None,
            report: None,
            input_closed: false,
        })
    }

    /// Raw mode keeps Ctrl+C from raising a signal; the App stops on this one as on the signal.
    pub fn interrupt(&self) -> Arc<Notify> {
        self.interrupt.clone()
    }

    /// The language the line console speaks once this screen is gone.
    pub fn language(&self) -> &'static str {
        self.model.language.code()
    }

    pub(super) fn launch_id(&self) -> Option<uuid::Uuid> {
        self.model.view.as_ref()?.launch_id
    }

    fn refresh_logs(&mut self) {
        if self.model.logs.last().map_or(0, |event| event.sequence) == diagnostics::current_sequence() {
            return;
        }
        self.model.logs = diagnostics::recent_events(MAX_LOG_EVENTS)
            .into_iter()
            .map(LogEntry::from)
            .collect();
    }

    fn set_feedback(&mut self, message: Message) {
        if let Message::ReportSaved(path) = &message {
            self.report = Some(path.clone());
        }
        self.feedback_expires = message
            .is_transient()
            .then(|| Instant::now() + TRANSIENT_FEEDBACK_TIME);
        self.model.feedback = Some(message);
    }

    fn scroll_details(&mut self, code: KeyCode) -> bool {
        if !self.model.details_open || self.model.question.is_some() {
            return false;
        }
        match code {
            KeyCode::Up => self.scroll_by(-1),
            KeyCode::Down => self.scroll_by(1),
            KeyCode::PageUp => self.scroll_by(-(self.page_step() as i32)),
            KeyCode::PageDown => self.scroll_by(self.page_step() as i32),
            KeyCode::Home => {
                if self.model.scroll == 0 {
                    false
                } else {
                    self.model.scroll = 0;
                    true
                }
            }
            KeyCode::End => {
                let end = self.details_max_scroll();
                if self.model.scroll == end {
                    false
                } else {
                    self.model.scroll = end;
                    true
                }
            }
            _ => false,
        }
    }

    fn page_step(&self) -> u16 {
        let size = self.screen.size().map(|area| area.height).unwrap_or(24);
        size.saturating_sub(8).max(3)
    }

    fn details_max_scroll(&self) -> u16 {
        let Ok(area) = self.screen.size() else {
            return u16::MAX;
        };
        details_scroll_bounds(&self.model, Rect::new(0, 0, area.width, area.height)).1
    }

    fn scroll_by(&mut self, delta: i32) -> bool {
        let max_scroll = self.details_max_scroll();
        let clamped = self.model.scroll.min(max_scroll);
        let next = if delta < 0 {
            clamped.saturating_sub(delta.unsigned_abs() as u16)
        } else {
            clamped.saturating_add(delta as u16).min(max_scroll)
        };
        if next != self.model.scroll {
            self.model.scroll = next;
            true
        } else {
            false
        }
    }

    fn arm_animation_if_needed(&mut self) {
        if self.model.details_open || self.due.is_some() {
            return;
        }
        match self.model.mood() {
            Mood::Calm => self.due = Some(Instant::now() + idle_wink()),
            Mood::Busy => self.due = Some(Instant::now() + BUSY_FRAME_TIME),
            Mood::Alert | Mood::Confirm => {}
        }
    }

    /// The next key with an App action. Piika's motion, scrolling, copying and resizes stay here.
    pub async fn next(&mut self) -> Command {
        loop {
            if let Some(message) = finish_copy(&mut self.copy).await {
                self.set_feedback(message);
                self.draw();
            }
            let next_tick = match (self.due, self.feedback_expires) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            tokio::select! {
                input = self.inputs.recv() => match input {
                    None => return Command::InputClosed,
                    Some(Input::Key(code)) => {
                        if self.scroll_details(code) {
                            self.draw();
                            continue;
                        }
                        match self.model.action(code) {
                            Some(Action::Run(command)) => {
                                if command == Command::KeepRunning {
                                    self.model.question = None;
                                    self.set_feedback(Message::KeptRunning);
                                    self.arm_animation_if_needed();
                                    self.draw();
                                }
                                return command;
                            }
                            Some(Action::ToggleDetails) => {
                                self.model.details_open = !self.model.details_open;
                                self.model.scroll = 0;
                                if self.model.details_open {
                                    self.due = None;
                                    self.refresh_logs();
                                } else {
                                    self.arm_animation_if_needed();
                                }
                                self.draw();
                            }
                            Some(Action::ToggleLogFilter) => {
                                self.model.log_errors_only = !self.model.log_errors_only;
                                self.model.scroll = 0;
                                self.refresh_logs();
                                self.draw();
                            }
                            Some(Action::Copy) => {
                                self.refresh_logs();
                                if let Some(payload) = self.model.copy_payload() {
                                    self.copy = Some(Box::pin(async move {
                                        match payload {
                                            CopyPayload::Url(place, url) => copy_to_clipboard(&url, Message::CopiedUrl(place)).await,
                                            CopyPayload::Details(text) => copy_to_clipboard(&text, Message::CopiedDetails).await,
                                        }
                                    }));
                                }
                            }
                            None => {}
                        }
                    }
                    Some(Input::Resize | Input::Interrupt) => self.draw(),
                },
                () = async {
                    match next_tick {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    }
                } => {
                    let now = Instant::now();
                    let mut changed = false;
                    if self.feedback_expires.is_some_and(|at| now >= at) {
                        self.feedback_expires = None;
                        if self.model.feedback.as_ref().is_some_and(Message::is_transient) {
                            self.model.feedback = None;
                            changed = true;
                        }
                    }
                    if self.due.is_some_and(|at| now >= at) {
                        self.tick();
                        changed = false;
                    }
                    if changed {
                        self.draw();
                    }
                }
            }
        }
    }

    fn tick(&mut self) {
        if self.model.details_open {
            self.due = None;
            return;
        }
        let mood = self.model.mood();
        let pose = &mut self.model.pose;
        if pose.moving() {
            pose.frame += 1;
            pose.drawing_in &= pose.moving();
        } else if mood == Mood::Calm {
            *pose = Pose::WINK;
        } else if mood == Mood::Busy {
            pose.frame = if pose.frame == FRAMES { FRAMES + 1 } else { FRAMES };
        } else {
            self.due = None;
            return;
        }
        let delay = if pose.moving() {
            FRAME_TIME
        } else if mood == Mood::Busy {
            BUSY_FRAME_TIME
        } else {
            idle_wink()
        };
        self.due = Some(Instant::now() + delay);
        self.draw();
    }

    pub fn show(&mut self, state: anyhow::Result<Value>, activity: Option<QuitImpact>) {
        self.activity = activity.unwrap_or(self.activity);
        let (state, error) = match state {
            Ok(state) => (state, None),
            Err(error) => (
                serde_json::json!({
                    "version": super::BUILD_VERSION,
                    "revision": super::BUILD_REVISION,
                    "controlPort": self.port
                }),
                Some(format!("{error:#}")),
            ),
        };
        let view = View::new(&state, self.activity, self.notice.as_ref(), error.as_deref(), self.model.language);
        let prev_stamp = (self.model.logs.len(), self.model.logs.last().map(|entry| entry.sequence));
        self.refresh_logs();
        let next_stamp = (self.model.logs.len(), self.model.logs.last().map(|entry| entry.sequence));
        let logs_changed = next_stamp != prev_stamp;
        if self.model.view.as_ref() == Some(&view) && (!self.model.details_open || !logs_changed) {
            return;
        }
        if self.model.view.is_none() {
            self.model.pose = Pose::DRAW_IN;
            self.due = Some(Instant::now() + FRAME_TIME);
        }
        self.model.view = Some(view);
        self.arm_animation_if_needed();
        self.draw();
    }

    pub fn feedback(&mut self, message: Message) {
        self.refresh_logs();
        self.set_feedback(message);
        self.draw();
    }

    #[cfg(all(feature = "capture", any(windows, target_os = "linux")))]
    pub(super) fn confirming_quit(&self) -> bool {
        self.model.question.is_some()
    }

    /// Asks before quitting ends rooms or sharing; until it is answered only y, a, n and Esc act.
    pub fn ask_quit(&mut self, impact: QuitImpact) {
        self.feedback_expires = None;
        self.model.feedback = None;
        self.model.question = Some(impact);
        self.draw();
    }

    /// The browser took the address, so the opening message has nothing left to say.
    pub fn opened(&mut self) {
        if matches!(self.model.feedback, Some(Message::OpeningLauncher | Message::OpeningChannel | Message::BrowserBusy)) {
            self.feedback_expires = None;
            self.model.feedback = None;
            self.draw();
        }
    }

    /// Leaves the full screen with the address that still works while the App runs on.
    pub fn input_closed(mut self) {
        self.input_closed = true;
    }

    fn draw(&mut self) {
        // Once the panic hook has restored the screen, nothing more is drawn on it.
        if full_screen() {
            let model = &self.model;
            let _ = self.screen.draw(|frame| render(frame, model));
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.reader.stop();
        leave();
        if thread::panicking() {
            return;
        }
        let language = self.model.language;
        let lines = if self.input_closed {
            vec![
                language.say("Terminal input closed. Press Ctrl+C to quit.", "终端输入已关闭，按 Ctrl+C 退出。").into(),
                format!("{}  {}", Place::Launcher.label(language), super::launcher_address(self.port)),
            ]
        } else {
            farewell(&self.model, self.report.as_ref())
        };
        let mut out = io::stderr().lock();
        for line in lines {
            let _ = writeln!(out, "{line}");
        }
    }
}

/// What stays in scrollback once the screen is gone: the last state, untruncated failure,
/// recent tail warnings/errors when troubled, and any saved report path.
fn farewell(model: &Model, report: Option<&PathBuf>) -> Vec<String> {
    let language = model.language;
    let mut lines = report_lines(model, ReportText::Scrollback);
    if let Some(path) = report {
        let saved = Message::ReportSaved(path.clone()).text(language);
        lines.push(format!("{saved}{}{}", language.say(": ", "："), clean(&path.display().to_string())));
    }
    lines.push(Message::Stopping.text(language));
    lines
}

fn clean(text: &str) -> String {
    text.chars().map(|ch| if ch.is_control() { ' ' } else { ch }).collect()
}

/// Sanitize a display URL so credentials, queries, fragments, and control characters never appear.
fn safe_display_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let mut parsed = url::Url::parse(trimmed).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return None;
    }
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    let mut rendered = parsed.to_string();
    if parsed.path() == "/"
        && !trimmed
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .ends_with('/')
    {
        rendered.pop();
    }
    Some(rendered)
}

/// The columns a text takes on screen.
fn cells(text: &str) -> u16 {
    u16::try_from(Span::raw(text).width()).unwrap_or(u16::MAX)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mascot {
    Pixel,
    Text,
    None,
}

impl Mascot {
    fn size(self) -> (u16, u16) {
        match self {
            // Nine pixels of two cells and the spark's three cells, by eight rows.
            Self::Pixel => (21, 8),
            Self::Text => (6, 3),
            Self::None => (0, 0),
        }
    }
}

/// One way to arrange the box. The first that fits the screen's height is drawn.
#[derive(Clone, Copy, Debug)]
struct Fit {
    mascot: Mascot,
    /// Blank rows between the sections.
    spaced: bool,
}

fn fits(model: &Model, width: u16, rows: u16) -> Vec<Fit> {
    let pixel = model.color && width >= PIXEL_MIN_SIZE.0 && rows >= PIXEL_MIN_SIZE.1;
    let text = width - 2 * GAP >= Mascot::Text.size().0 + GAP + BESIDE_MIN_WIDTH;
    [pixel.then_some(Mascot::Pixel), text.then_some(Mascot::Text), Some(Mascot::None)]
        .into_iter()
        .flatten()
        .flat_map(|mascot| [true, false].map(|spaced| Fit { mascot, spaced }))
        .collect()
}

/// 2.x's block Piika. Digits draw the shell clockwise in the first run, before the face.
const PIXEL_PIIKA: [&str; 8] =
    ["  2   2  ", "   2 2   ", " 0000011 ", "3sssssss1", "3sessses1", "3sssssss1", " 3222222 ", "  3   3  "];
const RIGHT_EYE: usize = 6;

fn pixel_piika(pose: Pose, mood: Mood, theme: Theme) -> Vec<Line<'static>> {
    let shell = Style::new().add_modifier(Modifier::REVERSED);
    let drawn = |pixel: char| !pose.drawing_in || u32::from(pose.frame) >= pixel.to_digit(10).unwrap_or(3);
    let wink_right = mood == Mood::Calm && pose.winking();
    let rows = PIXEL_PIIKA.iter().enumerate().map(|(row, pattern)| {
        let mut spans: Vec<_> = pattern
            .chars()
            .enumerate()
            .map(|(column, pixel)| match pixel {
                _ if !drawn(pixel) => Span::raw("  "),
                'e' if column == RIGHT_EYE && wink_right => Span::raw("▄▄"),
                '0'..='3' | 'e' => Span::styled("  ", shell),
                _ => Span::raw("  "),
            })
            .collect();
        spans.push(spark(pose, mood, row, theme));
        Line::from(spans)
    });
    rows.collect()
}

/// The gold spark that rises from the wink, or a subtle mood mark beside Piika.
fn spark(pose: Pose, mood: Mood, row: usize, theme: Theme) -> Span<'static> {
    match mood {
        Mood::Calm => {
            let gold = if theme.color { Style::new().fg(Color::Yellow) } else { theme.plain() };
            match (pose.frame, row) {
                (5, 4) => Span::styled("▄█▄", gold),
                (5, 5) => Span::styled("▀█▀", gold),
                (6, 2) => Span::styled(" ▄ ", gold),
                (7, 1) => Span::styled("  .", gold.add_modifier(Modifier::DIM)),
                _ => Span::raw("   "),
            }
        }
        Mood::Busy => match (pose.frame % 2, row) {
            (0, 1) => Span::styled(" · ", theme.dim()),
            (1, 1) => Span::styled(" ✦ ", theme.link()),
            _ => Span::raw("   "),
        },
        Mood::Alert => match row {
            1 => Span::styled(" ! ", theme.tone(Tone::Bad).add_modifier(Modifier::BOLD)),
            _ => Span::raw("   "),
        },
        Mood::Confirm => Span::raw("   "),
    }
}

/// 2.x's compact text Piika, for small or colourless screens.
fn text_piika(pose: Pose, mood: Mood, theme: Theme) -> Vec<Line<'static>> {
    match mood {
        Mood::Alert => [" \\ /".into(), "[!  !]".into(), " /  \\".into()]
            .into_iter()
            .map(|row: String| Line::styled(row, theme.tone(Tone::Bad)))
            .collect(),
        Mood::Busy => {
            let antenna = if pose.frame % 2 == 1 { " \\*/" } else { " \\ /" };
            [antenna.to_owned(), "[o  o]".to_owned(), " /  \\".to_owned()]
                .into_iter()
                .map(|row| Line::styled(row, theme.plain()))
                .collect()
        }
        Mood::Confirm => [" \\ /", "[o  o]", " /  \\"]
            .into_iter()
            .map(|row| Line::styled(row.to_owned(), theme.plain()))
            .collect(),
        Mood::Calm => {
            let eye = if pose.winking() { '-' } else { 'o' };
            [" \\ /".to_owned(), format!("[o  {eye}]"), " /  \\".to_owned()]
                .into_iter()
                .map(|row| Line::styled(row, theme.plain()))
                .collect()
        }
    }
}

fn key_bar(keys: &[Key], details_open: bool, language: Language, theme: Theme) -> Line<'static> {
    let mut line = Line::from(Span::styled(" ", theme.plain()));
    let mut need_sep = false;
    if details_open {
        line.push_span(Span::styled(
            format!("↑/↓ {}", language.say("scroll", "滚动")),
            theme.dim(),
        ));
        need_sep = true;
    }
    for key in keys {
        if need_sep {
            line.push_span(Span::styled(" · ", theme.dim()));
        }
        key.spans(language, theme).into_iter().for_each(|span| line.push_span(span));
        need_sep = true;
    }
    line.push_span(Span::styled(" ", theme.plain()));
    line
}

/// Draws the box's contents when it has a buffer and measures them either way. Text stays
/// inside `clip`, whose sides are the screen's: an address or a path may run past the border.
struct Canvas<'a> {
    buf: Option<&'a mut Buffer>,
    clip: Rect,
    language: Language,
    theme: Theme,
}

impl Canvas<'_> {
    fn paragraph(&mut self, x: u16, y: u16, width: u16, paragraph: Paragraph) -> u16 {
        let height = u16::try_from(paragraph.line_count(width)).unwrap_or(u16::MAX);
        if let Some(buf) = self.buf.as_deref_mut() {
            paragraph.render(Rect::new(x, y, width, height).intersection(self.clip), buf);
        }
        height
    }

    fn wrapped(&mut self, x: u16, y: u16, width: u16, line: Line) -> u16 {
        self.paragraph(x, y, width, Paragraph::new(line).wrap(Wrap { trim: true }))
    }

    /// A line the box neither wraps nor cuts: it runs on to the screen's edge, and only a
    /// screen narrower than it breaks it, as the terminal itself would.
    fn whole(&mut self, x: u16, y: u16, text: &str, style: Style) -> u16 {
        let reach = self.clip.right().saturating_sub(x).max(1);
        self.paragraph(x, y, reach, Paragraph::new(Line::styled(text.to_owned(), style)).wrap(Wrap { trim: false }))
    }

    /// A line after its tone's mark, wrapped under itself.
    fn marked(&mut self, x: u16, y: u16, width: u16, tone: Tone, line: Line) -> u16 {
        let Some(mark) = tone.mark() else { return self.wrapped(x, y, width, line) };
        if let Some(buf) = self.buf.as_deref_mut().filter(|_| self.clip.contains(Position::new(x, y))) {
            buf.set_stringn(x, y, mark, 1, self.theme.tone(tone));
        }
        self.wrapped(x + GAP, y, width - GAP, line)
    }

    /// A subtle horizontal hairline inside the box to separate sections cleanly.
    fn rule(&mut self, x: u16, y: u16, width: u16, title: Option<(&str, Option<&str>)>) -> u16 {
        if width == 0 {
            return 0;
        }
        let Some((left, right)) = title else {
            let line = "─".repeat(usize::from(width));
            return self.paragraph(x, y, width, Paragraph::new(Line::styled(line, self.theme.dim())));
        };
        let left_text = format!("── {left} ");
        let right_text = right.map(|value| format!(" {value} ─")).unwrap_or_default();
        let left_cells = cells(&left_text);
        let right_cells = cells(&right_text);
        let line = if left_cells.saturating_add(right_cells) <= width {
            let fill = "─".repeat(usize::from(width - left_cells - right_cells));
            Line::from(vec![
                Span::styled(left_text, self.theme.dim()),
                Span::styled(fill, self.theme.dim()),
                Span::styled(right_text, self.theme.dim()),
            ])
        } else if right_cells > 0 && right_cells <= width {
            let fill = "─".repeat(usize::from(width - right_cells));
            Line::from(vec![
                Span::styled(fill, self.theme.dim()),
                Span::styled(right_text, self.theme.dim()),
            ])
        } else {
            Line::styled("─".repeat(usize::from(width)), self.theme.dim())
        };
        self.paragraph(x, y, width, Paragraph::new(line))
    }

    /// The status with activity pills beside it, or under it when the line is too short.
    fn status(&mut self, x: u16, y: u16, width: u16, view: &View) -> u16 {
        let (theme, tone) = (self.theme, view.status.tone());
        let mut line = Line::styled(view.status.word(self.language), theme.tone(tone));
        let pills = activity_labels(view.activity, self.language);
        let pills_width: usize = if pills.is_empty() {
            0
        } else {
            2 + pills.iter().map(|label| usize::from(cells(label)) + 2).sum::<usize>() + pills.len().saturating_sub(1)
        };
        let after = !pills.is_empty() && line.width() + pills_width <= usize::from(width.saturating_sub(GAP));
        if after {
            line.push_span(Span::styled("  ", theme.plain()));
            push_activity_pills(&mut line, &pills, theme);
        }
        let height = self.marked(x, y, width, tone, line);
        if !after && !pills.is_empty() {
            let mut sub = Line::default();
            push_activity_pills(&mut sub, &pills, theme);
            height + self.wrapped(x + GAP, y + height, width - GAP, sub)
        } else {
            height
        }
    }

    /// Labels in one column and addresses beside them; when an address does not fit `reach`,
    /// each address goes under its label instead.
    fn addresses(&mut self, x: u16, y: u16, reach: u16, addresses: &[(Place, String)]) -> u16 {
        let column = address_column(addresses, self.language);
        let stacked = addresses.iter().any(|(_, url)| column + cells(url) > reach);
        let (label, link) = (self.theme.dim(), self.theme.link());
        let mut height = 0;
        for (place, url) in addresses {
            self.whole(x, y + height, place.label(self.language), label);
            height += if stacked {
                1 + self.whole(x, y + height + 1, url, link)
            } else {
                self.whole(x + column, y + height, url, link)
            };
        }
        height
    }

    /// Details and wrapped technical lines (no single-line `…` truncation); when more than
    /// `MAX_SUMMARY_TECHNICAL_LINES` are needed or failure logs exist, invites pressing `l`.
    fn details(&mut self, x: u16, y: u16, width: u16, view: &View, has_failure_logs: bool) -> u16 {
        let mut height = 0;
        for (tone, text) in &view.details {
            height += self.marked(x, y + height, width, *tone, Line::styled(text.clone(), self.theme.tone(*tone)));
        }
        let mut needs_drawer_hint = view.troubled() && has_failure_logs;
        if let Some(technical) = &view.technical {
            let inner = width.saturating_sub(GAP).max(1);
            let paragraph = Paragraph::new(Line::styled(technical.clone(), self.theme.dim())).wrap(Wrap { trim: false });
            let total = u16::try_from(paragraph.line_count(inner)).unwrap_or(u16::MAX);
            let shown = total.min(MAX_SUMMARY_TECHNICAL_LINES);
            if total > MAX_SUMMARY_TECHNICAL_LINES {
                needs_drawer_hint = true;
            }
            if let Some(buf) = self.buf.as_deref_mut() {
                paragraph.render(Rect::new(x + GAP, y + height, inner, shown).intersection(self.clip), buf);
            }
            height += shown;
        }
        if needs_drawer_hint {
            let hint = self.language.say("↳ Press l for full error & logs", "↳ 按 l 查看完整报错与日志");
            height += self.wrapped(x + GAP, y + height, width.saturating_sub(GAP).max(1), Line::styled(hint, self.theme.dim()));
        }
        height
    }

    fn feedback(&mut self, x: u16, y: u16, width: u16, message: &Message) -> u16 {
        let style = self.theme.tone(message.tone());
        let mut height = self.marked(x, y, width, message.tone(), Line::styled(message.text(self.language), style));
        // A path people copy keeps a line of its own.
        if let Message::ReportSaved(path) = message {
            height += self.whole(x + GAP, y + height, &clean(&path.display().to_string()), self.theme.plain());
        }
        height
    }

    /// The keys inside the box when the border is too short for them, whole keys to a line.
    fn keys(&mut self, x: u16, y: u16, width: u16, keys: &[Key], details_open: bool) -> u16 {
        let mut lines = vec![Line::default()];
        if details_open {
            lines[0].push_span(Span::styled(
                format!("↑/↓ {}", self.language.say("scroll", "滚动")),
                self.theme.dim(),
            ));
        }
        for key in keys {
            let [letter, label] = key.spans(self.language, self.theme);
            let line = lines.last_mut().expect("a line");
            if line.width() > 0 && line.width() + 3 + letter.width() + label.width() > usize::from(width) {
                lines.push(Line::default());
            }
            let line = lines.last_mut().expect("a line");
            if line.width() > 0 {
                line.push_span(Span::styled(" · ", self.theme.dim()));
            }
            line.push_span(letter);
            line.push_span(label);
        }
        let mut height = 0;
        for line in lines {
            height += self.wrapped(x, y + height, width, line);
        }
        height
    }
}

fn push_activity_pills(line: &mut Line<'static>, pills: &[&'static str], theme: Theme) {
    for (index, label) in pills.iter().enumerate() {
        if index > 0 {
            line.push_span(Span::raw(" "));
        }
        line.push_span(Span::styled("[", theme.dim()));
        line.push_span(Span::styled(*label, theme.plain()));
        line.push_span(Span::styled("]", theme.dim()));
    }
}

fn address_column(addresses: &[(Place, String)], language: Language) -> u16 {
    addresses.iter().map(|(place, _)| cells(place.label(language))).max().unwrap_or(0) + GAP
}

/// Piika, the status and what follows it, from the top of the box; returns the rows used.
/// Sections take the room beside Piika until it is filled or a section does not fit there,
/// and continue under Piika at the box's full width.
fn head(model: &Model, view: &View, fit: Fit, area: Rect, canvas: &mut Canvas) -> u16 {
    let gap = u16::from(fit.spaced);
    let top = area.y + gap;
    let mood = model.mood();
    let (mascot_width, mascot_height) = fit.mascot.size();
    let piika = match fit.mascot {
        Mascot::Pixel => pixel_piika(model.pose, mood, canvas.theme),
        Mascot::Text => text_piika(model.pose, mood, canvas.theme),
        Mascot::None => Vec::new(),
    };
    canvas.paragraph(area.x, top, mascot_width, Paragraph::new(piika));
    let beside = if fit.mascot == Mascot::None { 0 } else { mascot_width + GAP };
    let room = area.width - beside;
    let mut column = canvas.status(area.x + beside, top, room, view);
    // Beside Piika an address may go under its label, but it stays inside the box.
    let addresses_fit = view.addresses.iter().all(|(_, url)| cells(url) <= room);
    let mut below: Option<u16> = None;
    let has_details = !view.details.is_empty() || view.technical.is_some();
    for (index, present, fits_beside) in [(0, !view.addresses.is_empty(), addresses_fit), (1, has_details, true)] {
        if !present {
            continue;
        }
        if below.is_none() && (beside > 0 && column + gap >= mascot_height || !fits_beside) {
            below = Some(top + column.max(mascot_height));
        }
        let (x, y, width) = match below {
            None => (area.x + beside, top + column + gap, room),
            Some(y) => (area.x, y + gap, area.width),
        };
        let height = match index {
            // Under Piika an address may run past the border to the screen's edge.
            0 if below.is_some() => canvas.addresses(x, y, canvas.clip.right().saturating_sub(x), &view.addresses),
            0 => canvas.addresses(x, y, room, &view.addresses),
            _ => canvas.details(x, y, width, view, model.has_failure_logs()),
        };
        match &mut below {
            None => column += gap + height,
            Some(bottom) => *bottom += gap + height,
        }
    }
    below.unwrap_or(top + column.max(mascot_height)) - area.y
}

/// The feedback, the quit question and, when the border is too short for them, the keys.
fn tail(model: &Model, fit: Fit, area: Rect, canvas: &mut Canvas, keys: Option<&[Key]>) -> u16 {
    let mut height = u16::from(fit.spaced);
    if let Some(message) = &model.feedback {
        height += canvas.feedback(area.x, area.y + height, area.width, message);
    }
    if let Some(impact) = model.question {
        if model.feedback.is_some() || model.details_open {
            height += canvas.rule(area.x, area.y + height, area.width, None);
        }
        let line = Line::styled(question(impact, model.language), canvas.theme.tone(Tone::Warn));
        height += canvas.marked(area.x, area.y + height, area.width, Tone::Warn, line);
    }
    if let Some(keys) = keys {
        height += canvas.keys(area.x, area.y + height, area.width, keys, model.details_open);
    }
    height
}

fn push_details_addresses(lines: &mut Vec<Line<'static>>, addresses: &[(Place, String)], width: u16, language: Language, theme: Theme) {
    let column = address_column(addresses, language);
    let stacked = addresses.iter().any(|(_, url)| column + cells(url) > width);
    for (place, url) in addresses {
        let label = place.label(language);
        if stacked {
            lines.push(Line::styled(label.to_owned(), theme.dim()));
            lines.push(Line::styled(url.clone(), theme.link()));
        } else {
            let pad = " ".repeat(usize::from(column.saturating_sub(cells(label))));
            lines.push(Line::from(vec![
                Span::styled(format!("{label}{pad}"), theme.dim()),
                Span::styled(url.clone(), theme.link()),
            ]));
        }
    }
}

fn push_hanging_lines(
    lines: &mut Vec<Line<'static>>,
    first_prefix: String,
    first_style: Style,
    cont_prefix: &str,
    text: &str,
    text_style: Style,
    width: u16,
) {
    let first_w = cells(&first_prefix);
    let cont_w = cells(cont_prefix);
    let mut rest = text.trim_start();
    let mut is_first = true;
    loop {
        let prefix = if is_first { first_prefix.clone() } else { cont_prefix.to_owned() };
        let prefix_style = if is_first { first_style } else { text_style };
        let used = if is_first { first_w } else { cont_w };
        let avail = width.saturating_sub(used).max(1);
        if cells(rest) <= avail {
            lines.push(Line::from(vec![
                Span::styled(prefix, prefix_style),
                Span::styled(rest.to_owned(), text_style),
            ]));
            break;
        }
        let mut split_at = 0;
        let mut last_space = None;
        let mut col = 0u16;
        for (idx, ch) in rest.char_indices() {
            let w = cells(&rest[idx..idx + ch.len_utf8()]);
            if col + w > avail {
                break;
            }
            col += w;
            split_at = idx + ch.len_utf8();
            if ch.is_whitespace() {
                last_space = Some(idx);
            }
        }
        let cut = last_space
            .filter(|&space| space > 0 && space * 2 >= split_at)
            .unwrap_or_else(|| split_at.max(rest.chars().next().map_or(0, char::len_utf8)));
        let (head, tail) = rest.split_at(cut);
        lines.push(Line::from(vec![
            Span::styled(prefix, prefix_style),
            Span::styled(head.trim_end().to_owned(), text_style),
        ]));
        rest = tail.trim_start();
        is_first = false;
        if rest.is_empty() {
            break;
        }
    }
}

fn details_lines(model: &Model, view: &View, width: u16, theme: Theme) -> Vec<Line<'static>> {
    let language = model.language;
    let mut lines: Vec<Line<'static>> = Vec::new();
    let bad_feedback = model
        .feedback
        .as_ref()
        .filter(|message| message.tone() == Tone::Bad)
        .map(|message| message.text(language));

    let push_section = |lines: &mut Vec<Line<'static>>, title: &str, right: Option<&str>| {
        let left = format!("── {title} ");
        let suffix = right.map(|value| format!(" {value} ─")).unwrap_or_default();
        let used = cells(&left).saturating_add(cells(&suffix));
        let fill = "─".repeat(usize::from(width.saturating_sub(used)));
        lines.push(Line::from(vec![
            Span::styled(left, theme.dim()),
            Span::styled(fill, theme.dim()),
            Span::styled(suffix, theme.dim()),
        ]));
    };

    let pills = activity_labels(view.activity, language);
    if !pills.is_empty() {
        let mut line = Line::default();
        push_activity_pills(&mut line, &pills, theme);
        lines.push(line);
    }
    if let Some(reason_code) = &view.reason_code {
        lines.push(Line::from(vec![
            Span::styled(format!("{}  ", language.say("Code", "错误码")), theme.dim()),
            Span::styled(reason_code.clone(), theme.tone(Tone::Bad)),
        ]));
    }
    for (tone, text) in &view.details {
        let mark = tone.mark().unwrap_or(" ");
        push_hanging_lines(
            &mut lines,
            format!("{mark} "),
            theme.tone(*tone),
            "  ",
            text,
            theme.tone(*tone),
            width,
        );
    }
    if let Some(technical) = &view.technical {
        push_hanging_lines(
            &mut lines,
            format!("{}  ", language.say("Detail", "详情")),
            theme.dim(),
            "  ",
            technical,
            theme.plain(),
            width,
        );
    }
    if let Some(error) = &bad_feedback {
        push_hanging_lines(
            &mut lines,
            "! ".into(),
            theme.tone(Tone::Bad),
            "  ",
            error,
            theme.tone(Tone::Bad),
            width,
        );
    }
    let steps = troubleshooting_steps(view, bad_feedback.is_some(), language, cfg!(windows), view.failed_port);
    if !steps.is_empty() {
        lines.push(Line::styled(language.say("Next steps", "建议操作"), theme.link()));
        for step in steps {
            push_hanging_lines(&mut lines, "  ".into(), theme.plain(), "  ", &step, theme.plain(), width);
        }
    }
    if !view.addresses.is_empty() {
        push_details_addresses(&mut lines, &view.addresses, width, language, theme);
    }

    let filtered = model.filtered_logs();
    let filter_tag = if model.log_errors_only {
        language.say("Warnings & Errors · newest first", "仅警告与错误 · 最新在前")
    } else {
        language.say("All · newest first", "全部 · 最新在前")
    };
    let count_tag = format!("{}", filtered.len());
    push_section(
        &mut lines,
        &format!("{} [{filter_tag}]", language.say("Logs", "运行日志")),
        Some(&count_tag),
    );
    if filtered.is_empty() {
        lines.push(Line::styled(
            language.say("  No matching log events recorded yet.", "  暂无符合筛选条件的运行日志。"),
            theme.dim(),
        ));
    } else {
        for entry in filtered {
            lines.push(Line::from(vec![
                Span::styled(format!("{} ", entry.elapsed_label()), theme.dim()),
                Span::styled(format!("{} ", entry.short_level()), theme.tone(entry.tone())),
                Span::styled(format!("{}  ", clean(&entry.target)), theme.dim()),
                Span::styled(clean(&entry.message), theme.plain()),
            ]));
        }
    }
    lines
}

struct DetailsLayout {
    tail_rows: u16,
    body_height: u16,
    total_rows: u16,
    max_scroll: u16,
    lines: Vec<Line<'static>>,
}

fn details_layout(model: &Model, view: &View, screen: Rect, body_keys: Option<&[Key]>, theme: Theme) -> DetailsLayout {
    let width = screen.width.min(MAX_WIDTH);
    let content = Rect::new(screen.x + GAP, screen.y + 1, width - 2 * GAP, screen.height - 2);
    let mut measure = Canvas { buf: None, clip: screen, language: model.language, theme };
    let top_rows = details_summary_rows(content.x, content.y, view, content.width, model.language, theme, &mut measure);
    let rule_rows = u16::from(content.height > top_rows);
    let tail_rows = tail(model, Fit { mascot: Mascot::None, spaced: false }, content, &mut measure, body_keys);
    let body_height = content.height.saturating_sub(top_rows + rule_rows + tail_rows).max(1);
    let lines = details_lines(model, view, content.width, theme);
    let total_rows = u16::try_from(
        Paragraph::new(lines.clone())
            .wrap(Wrap { trim: false })
            .line_count(content.width.max(1)),
    )
    .unwrap_or(u16::MAX);
    let max_scroll = total_rows.saturating_sub(body_height);
    DetailsLayout { tail_rows, body_height, total_rows, max_scroll, lines }
}

fn details_scroll_bounds(model: &Model, screen: Rect) -> (u16, u16) {
    let width = screen.width.min(MAX_WIDTH);
    let Some(view) = model.view.as_ref().filter(|_| width >= MIN_SIZE.0 && screen.height >= MIN_SIZE.1) else {
        return (0, 0);
    };
    let theme = Theme { color: model.color };
    let keys = model.keys();
    let bar = key_bar(&keys, true, model.language, theme);
    let body_keys = (bar.width() > usize::from(width - 2)).then_some(keys.as_slice());
    let layout = details_layout(model, view, screen, body_keys, theme);
    (layout.body_height, layout.max_scroll)
}

fn details_summary_rows(
    x: u16,
    y: u16,
    view: &View,
    width: u16,
    language: Language,
    theme: Theme,
    canvas: &mut Canvas,
) -> u16 {
    let tone = view.status.tone();
    let mut line = Line::styled(view.status.word(language), theme.tone(tone));
    if let Some((place, url)) = view.primary_url() {
        let sep = " · ";
        let label = format!("{}: ", place.label(language));
        if line.width() + cells(sep) as usize + cells(&label) as usize + cells(url) as usize <= usize::from(width.saturating_sub(GAP)) {
            line.push_span(Span::styled(sep, theme.dim()));
            line.push_span(Span::styled(label, theme.dim()));
            line.push_span(Span::styled(url.to_owned(), theme.link()));
        }
    }
    canvas.marked(x, y, width, tone, line)
}

fn render_title_bar(model: &Model, view: &View, width: u16, theme: Theme) -> (Line<'static>, Option<Line<'static>>) {
    let title_text = if model.details_open && width >= 48 {
        model.language.say(" Piik App · Details & Logs ", " Piik App · 详情与日志 ")
    } else {
        " Piik App "
    };
    let title = Line::styled(title_text, theme.plain().add_modifier(Modifier::BOLD));
    let badge_tone = if model.troubled() && view.status == Status::Ready {
        Tone::Warn
    } else {
        view.status.tone()
    };
    let build = Line::from(vec![
        Span::styled(" ", theme.plain()),
        Span::styled(view.status.header_glyph(), theme.tone(badge_tone)),
        Span::styled(format!(" {} ", view.build), theme.dim()),
    ])
    .right_aligned();
    let right = (title.width() + 1 + build.width() <= usize::from(width - 2)).then_some(build);
    (title, right)
}

fn render(frame: &mut Frame, model: &Model) {
    let screen = frame.area();
    let width = screen.width.min(MAX_WIDTH);
    let Some(view) = model.view.as_ref().filter(|_| width >= MIN_SIZE.0 && screen.height >= MIN_SIZE.1) else {
        return;
    };
    let theme = Theme { color: model.color };
    let keys = model.keys();
    let bar = key_bar(&keys, model.details_open, model.language, theme);
    let body_keys = (bar.width() > usize::from(width - 2)).then_some(keys.as_slice());
    let content = Rect::new(screen.x + GAP, screen.y + 1, width - 2 * GAP, screen.height - 2);
    let (title, build) = render_title_bar(model, view, width, theme);

    if model.details_open {
        let layout = details_layout(model, view, screen, body_keys, theme);
        let height = screen.height;
        let mut block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.dim());
        if let Some(build) = build {
            block = block.title_top(build);
        }
        block = block.title_top(title);
        if body_keys.is_none() {
            block = block.title_bottom(bar);
        }
        let buf = frame.buffer_mut();
        block.render(Rect::new(screen.x, screen.y, width, height), buf);
        let border = screen.y + height - 1;
        let tail_top = border.saturating_sub(layout.tail_rows).max(content.y);
        let mut canvas = Canvas {
            buf: Some(buf),
            clip: Rect::new(screen.x, content.y, screen.width, tail_top - content.y),
            language: model.language,
            theme,
        };
        let summary_used = details_summary_rows(content.x, content.y, view, content.width, model.language, theme, &mut canvas);
        let scroll = model.scroll.min(layout.max_scroll);
        let rule_y = content.y + summary_used;
        let body_y = if rule_y < tail_top {
            let section_title = if content.width < 46 {
                model.language.say("Details", "详情")
            } else if model.troubled() {
                model.language.say("Troubleshooting & Details", "故障排查与详情")
            } else {
                model.language.say("Runtime & Entry Points", "运行状态与入口")
            };
            let pos = (layout.total_rows > 0).then(|| {
                if layout.total_rows <= layout.body_height {
                    match model.language {
                        Language::Zh => format!("共 {} 行", layout.total_rows),
                        Language::En => format!("{} lines", layout.total_rows),
                    }
                } else {
                    let start = scroll + 1;
                    let end = scroll.saturating_add(layout.body_height).min(layout.total_rows);
                    match model.language {
                        Language::Zh => format!("第 {start}-{end} / {} 行", layout.total_rows),
                        Language::En => format!("rows {start}-{end} / {}", layout.total_rows),
                    }
                }
            });
            let rule_used = canvas.rule(content.x, rule_y, content.width, Some((section_title, pos.as_deref())));
            rule_y + rule_used
        } else {
            rule_y
        };
        let body_height = tail_top.saturating_sub(body_y);
        if body_height > 0 {
            if let Some(buf) = canvas.buf.as_deref_mut() {
                Paragraph::new(layout.lines)
                    .wrap(Wrap { trim: false })
                    .scroll((scroll, 0))
                    .render(Rect::new(content.x, body_y, content.width, body_height), buf);
            }
        }
        canvas.clip = Rect::new(screen.x, tail_top, screen.width, border - tail_top);
        tail(model, Fit { mascot: Mascot::None, spaced: false }, Rect { y: tail_top, ..content }, &mut canvas, body_keys);
        return;
    }

    let mut measure = Canvas { buf: None, clip: screen, language: model.language, theme };
    let mut chosen = None;
    for fit in fits(model, width, screen.height) {
        let rows = (head(model, view, fit, content, &mut measure), tail(model, fit, content, &mut measure, body_keys));
        chosen = Some((fit, rows));
        if rows.0.saturating_add(rows.1) <= content.height {
            break;
        }
    }
    let Some((fit, (head_rows, tail_rows))) = chosen else { return };
    let height = head_rows.saturating_add(tail_rows).min(content.height) + 2;
    let mut block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.dim());
    if let Some(build) = build {
        block = block.title_top(build);
    }
    block = block.title_top(title);
    if body_keys.is_none() {
        block = block.title_bottom(bar);
    }
    let buf = frame.buffer_mut();
    block.render(Rect::new(screen.x, screen.y, width, height), buf);
    let border = screen.y + height - 1;
    let tail_top = border.saturating_sub(tail_rows).max(content.y);
    let clip = Rect::new(screen.x, content.y, screen.width, tail_top - content.y);
    let mut canvas = Canvas { buf: Some(buf), clip, language: model.language, theme };
    head(model, view, fit, content, &mut canvas);
    canvas.clip = Rect::new(screen.x, tail_top, screen.width, border - tail_top);
    tail(model, fit, Rect { y: tail_top, ..content }, &mut canvas, body_keys);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::console::supports_color_from;
    use ratatui::backend::TestBackend;
    use serde_json::json;
    use std::ffi::OsStr;

    const SIZES: [(u16, u16); 3] = [(40, 18), (80, 24), (120, 36)];
    const LANGUAGES: [Language; 2] = [Language::Zh, Language::En];
    const PUBLIC: &str = "https://demo-example.trycloudflare.com";
    /// Wider than the box's text, narrower than an 80-column screen.
    const LONG: &str = "https://patents-arrival-dimensions-in-the-quiet-library.trycloudflare.com/";
    const REPORT_PATH: &str = r"C:\Users\example\AppData\Local\Piik\channel-app\diagnostics\piik-app-report-20261216.zip";
    /// A port in use, as Windows words it: longer than the box.
    const IN_USE: &str = "127.0.0.1:8787: Only one usage of each socket address (protocol/network address/port) is normally permitted. (os error 10048)";
    const BOTH: QuitImpact = QuitImpact { rooms: true, sharing: true };

    struct Scene {
        name: &'static str,
        state: Value,
        activity: QuitImpact,
        notice: Option<Notice>,
        feedback: Option<Message>,
        question: Option<QuitImpact>,
        color: bool,
        details_open: bool,
        log_errors_only: bool,
        logs: Vec<LogEntry>,
    }

    impl Scene {
        fn new(name: &'static str, state: Value, activity: QuitImpact) -> Self {
            Self {
                name,
                state,
                activity,
                notice: None,
                feedback: None,
                question: None,
                color: true,
                details_open: false,
                log_errors_only: false,
                logs: Vec::new(),
            }
        }

        fn model(&self, language: Language) -> Model {
            let view = View::new(&self.state, self.activity, self.notice.as_ref(), None, language);
            Model {
                language,
                color: self.color,
                view: Some(view),
                feedback: self.feedback.clone(),
                question: self.question,
                pose: Pose::REST,
                details_open: self.details_open,
                log_errors_only: self.log_errors_only,
                scroll: 0,
                logs: self.logs.clone(),
            }
        }
    }

    fn build() -> Value {
        json!({"version": "3.1.0", "revision": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "controlPort": 39721})
    }

    fn ready(public: &str) -> Value {
        let mut state = build();
        state["launchId"] = json!(uuid::Uuid::nil());
        state["target"] = json!("http://127.0.0.1:8787/?piik-app-port=39721#owner=secret&piik-app=1");
        state["localSite"] = json!("http://127.0.0.1:8787");
        state["sitePort"] = json!(8787);
        state["ownedSites"] = json!(["http://127.0.0.1:8787", public]);
        state["invitation"] = json!({"state": "published", "origin": public, "reachable": true});
        state
    }

    fn sample_logs() -> Vec<LogEntry> {
        vec![
            LogEntry { sequence: 1, elapsed_ms: 120, level: "INFO", target: "piik.app".into(), message: "launcher listening 127.0.0.1:39721".into() },
            LogEntry { sequence: 2, elapsed_ms: 210, level: "INFO", target: "piik.app".into(), message: "starting local channel on 127.0.0.1:8787".into() },
            LogEntry { sequence: 3, elapsed_ms: 260, level: "ERROR", target: "piik.app".into(), message: format!("App startup local-port: {IN_USE}") },
            LogEntry { sequence: 4, elapsed_ms: 340, level: "WARN", target: "piik.app".into(), message: "channel unavailable; waiting in launcher".into() },
        ]
    }

    fn scenes() -> Vec<Scene> {
        let mut starting = build();
        starting["starting"] = json!(true);
        let mut unavailable = build();
        unavailable["reason"] = json!("local-port");
        unavailable["failedPort"] = json!(8787);
        unavailable["detail"] = json!(IN_USE);
        vec![
            Scene::new("starting", starting, QuitImpact::default()),
            Scene::new("ready", ready(PUBLIC), BOTH),
            Scene::new("unavailable", unavailable.clone(), QuitImpact::default()),
            Scene {
                details_open: true,
                logs: sample_logs(),
                ..Scene::new("details-error", unavailable, QuitImpact::default())
            },
            Scene {
                details_open: true,
                logs: sample_logs(),
                ..Scene::new("details-ready", ready(PUBLIC), BOTH)
            },
            Scene { question: Some(BOTH), ..Scene::new("confirm", ready(PUBLIC), BOTH) },
            Scene { color: false, ..Scene::new("monochrome", ready(PUBLIC), BOTH) },
            Scene::new("long-url", ready(LONG), QuitImpact { rooms: true, sharing: false }),
            Scene { feedback: Some(Message::ReportSaved(REPORT_PATH.into())), ..Scene::new("report", ready(PUBLIC), BOTH) },
            Scene {
                notice: Some(Notice::WebViewUnavailable("WebView2 error 0x80070002".into())),
                feedback: Some(Message::OpeningLauncher),
                ..Scene::new("webview", build(), QuitImpact::default())
            },
        ]
    }

    fn scene(name: &str) -> Scene {
        scenes().into_iter().find(|scene| scene.name == name).unwrap()
    }

    fn draw(model: &Model, width: u16, height: u16) -> Buffer {
        let mut terminal = ratatui::Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal.draw(|frame| render(frame, model)).unwrap();
        terminal.backend().buffer().clone()
    }

    /// Each row as it reads: a wide symbol covers the cell after it.
    fn rows(buffer: &Buffer) -> Vec<String> {
        let area = buffer.area;
        (area.top()..area.bottom())
            .map(|y| {
                let (mut row, mut covered) = (String::new(), 0);
                for x in area.left()..area.right() {
                    if covered > 0 {
                        covered -= 1;
                        continue;
                    }
                    let symbol = buffer[(x, y)].symbol();
                    covered = cells(symbol).saturating_sub(1);
                    row.push_str(symbol);
                }
                row
            })
            .collect()
    }

    fn text(model: &Model, width: u16, height: u16) -> String {
        rows(&draw(model, width, height)).join("\n")
    }

    #[test]
    fn every_scene_draws_one_box_in_one_language() {
        for scene in scenes() {
            for language in LANGUAGES {
                let model = scene.model(language);
                for (width, height) in SIZES {
                    let buffer = draw(&model, width, height);
                    let rows = rows(&buffer);
                    let text = rows.join("\n");
                    let context = format!("{} {language:?} {width}x{height}:\n{text}", scene.name);
                    let right = width.min(MAX_WIDTH) - 1;
                    assert!(rows[0].starts_with("╭ Piik App") && rows[0].contains(" 3.1.0 · a1b2c3d "), "{context}");
                    assert_eq!(buffer[(right, 0)].symbol(), "╮", "{context}");
                    let bottom = rows.iter().position(|row| row.starts_with('╰')).expect(&context);
                    assert_eq!(buffer[(right, bottom as u16)].symbol(), "╯", "{context}");
                    match language {
                        Language::Zh => {
                            for english in ["Channel", "Launcher", "open ", "quit", "Rooms", "Quit", "Public"] {
                                assert!(!text.contains(english), "{english:?} in {context}");
                            }
                        }
                        Language::En => {
                            assert!(!text.chars().any(|ch| ('\u{4e00}'..='\u{9fff}').contains(&ch)), "{context}")
                        }
                    }
                    for secret in ["secret", "piik-app-port"] {
                        assert!(!text.contains(secret), "{secret:?} in {context}");
                    }
                }
            }
        }
    }

    #[test]
    fn the_key_bar_lists_exactly_the_keys_the_handler_accepts() {
        for scene in scenes().into_iter().filter(|scene| scene.color) {
            for language in LANGUAGES {
                let model = scene.model(language);
                let accepted: String = ('a'..='z').filter(|letter| model.action(KeyCode::Char(*letter)).is_some()).collect();
                assert_eq!(model.action(KeyCode::Esc).is_some(), model.question.is_some() || model.details_open);
                for (width, height) in SIZES {
                    let buffer = draw(&model, width, height);
                    let mut shown: Vec<&str> = buffer
                        .content
                        .iter()
                        .filter(|cell| cell.fg == BLUE && cell.modifier.contains(Modifier::BOLD))
                        .map(|cell| cell.symbol())
                        .collect();
                    shown.sort_unstable();
                    assert_eq!(shown.concat(), accepted, "{} {language:?} {width}x{height}", scene.name);
                }
            }
        }
        let letters = |name| scene(name).model(Language::Zh).keys().iter().map(|key| key.letter).collect::<String>();
        assert_eq!(
            (letters("ready"), letters("starting"), letters("unavailable"), letters("details-error"), letters("confirm")),
            ("osclq".into(), "oclq".into(), "ocldq".into(), "fcdl".into(), "yan".into()),
        );
        let bar = |name, language| {
            rows(&draw(&scene(name).model(language), 80, 24)).into_iter().find(|row| row.starts_with('╰')).unwrap()
        };
        assert!(bar("ready", Language::Zh).starts_with("╰ o 打开启动页 · s 打开频道 · c 复制频道地址 · l 详情与日志 · q 退出 ─"));
        assert!(!bar("ready", Language::Zh).contains("导出报告"));
        assert!(bar("unavailable", Language::Zh).contains("d 导出报告"));
        assert!(bar("webview", Language::Zh).contains("d 导出报告"));
        assert!(bar("details-error", Language::Zh).starts_with("╰ ↑/↓ 滚动 · f 警告与错误 · c 复制详情 · d 导出报告 · l 返回 ─"));
        assert!(bar("confirm", Language::Zh).starts_with("╰ y 退出 · a 退出且不再询问 · n 继续运行 ─"));
        assert!(bar("confirm", Language::En).starts_with("╰ y quit · a quit, don't ask again · n keep running ─"));
    }

    #[test]
    fn keys_are_single_presses_and_ctrl_c_interrupts() {
        let press = |code, modifiers| Event::Key(KeyEvent::new_with_kind(code, modifiers, KeyEventKind::Press));
        let release = |code| Event::Key(KeyEvent::new_with_kind(code, KeyModifiers::NONE, KeyEventKind::Release));
        assert_eq!(input(press(KeyCode::Char('c'), KeyModifiers::CONTROL)), Some(Input::Interrupt));
        assert_eq!(input(press(KeyCode::Char('C'), KeyModifiers::CONTROL | KeyModifiers::SHIFT)), Some(Input::Interrupt));
        assert_eq!(input(press(KeyCode::Char('o'), KeyModifiers::NONE)), Some(Input::Key(KeyCode::Char('o'))));
        assert_eq!(input(press(KeyCode::Char('O'), KeyModifiers::SHIFT)), Some(Input::Key(KeyCode::Char('O'))));
        assert_eq!(input(press(KeyCode::Esc, KeyModifiers::NONE)), Some(Input::Key(KeyCode::Esc)));
        assert_eq!(input(release(KeyCode::Char('q'))), None);
        assert_eq!(input(release(KeyCode::Esc)), None);
        assert_eq!(input(press(KeyCode::Char('q'), KeyModifiers::ALT)), None);
        assert_eq!(input(press(KeyCode::Char('d'), KeyModifiers::CONTROL)), None);
        assert_eq!(input(Event::Resize(80, 24)), Some(Input::Resize));

        let run = |command| Some(Action::Run(command));
        let starting = scene("starting").model(Language::En);
        assert_eq!(starting.action(KeyCode::Char('o')), run(Command::Launcher));
        assert_eq!(starting.action(KeyCode::Char('c')), Some(Action::Copy));
        assert_eq!(starting.action(KeyCode::Char('l')), Some(Action::ToggleDetails));
        assert_eq!(starting.action(KeyCode::Char('q')), run(Command::Quit));
        for ignored in [KeyCode::Char('s'), KeyCode::Char('d'), KeyCode::Char('f'), KeyCode::Char('y'), KeyCode::Esc, KeyCode::Enter] {
            assert_eq!(starting.action(ignored), None, "{ignored:?}");
        }
        assert_eq!(scene("ready").model(Language::En).action(KeyCode::Char('S')), run(Command::Site));
        assert_eq!(scene("unavailable").model(Language::En).action(KeyCode::Char('D')), run(Command::Diagnostics));
        let details = scene("details-ready").model(Language::En);
        assert_eq!(details.action(KeyCode::Char('f')), Some(Action::ToggleLogFilter));
        assert_eq!(details.action(KeyCode::Char('d')), run(Command::Diagnostics));
        assert_eq!(details.action(KeyCode::Esc), Some(Action::ToggleDetails));
        let confirm = scene("confirm").model(Language::En);
        assert_eq!(confirm.action(KeyCode::Char('y')), run(Command::ConfirmQuit { remember: false }));
        assert_eq!(confirm.action(KeyCode::Char('A')), run(Command::ConfirmQuit { remember: true }));
        assert_eq!(confirm.action(KeyCode::Char('n')), run(Command::KeepRunning));
        assert_eq!(confirm.action(KeyCode::Esc), run(Command::KeepRunning));
        for ignored in ['o', 's', 'd', 'q', 'c', 'l', 'f'] {
            assert_eq!(confirm.action(KeyCode::Char(ignored)), None);
        }
    }

    #[test]
    fn language_follows_the_saved_choice_then_the_system() {
        assert_eq!(Language::choose(Some("zh"), Language::En), Language::Zh);
        assert_eq!(Language::choose(Some("zh-Hant"), Language::En), Language::Zh);
        assert_eq!(Language::choose(Some("en"), Language::Zh), Language::En);
        assert_eq!(Language::choose(Some("ja"), Language::Zh), Language::Zh);
        assert_eq!(Language::choose(None, Language::Zh), Language::Zh);
        assert_eq!(Language::choose(None, Language::En), Language::En);
        let locale = |values: [Option<&str>; 3]| locale_language(values.map(|value| value.map(str::to_owned)));
        assert_eq!(locale([None, None, Some("zh_CN.UTF-8")]), Language::Zh);
        assert_eq!(locale([Some("en_US.UTF-8"), None, Some("zh_CN.UTF-8")]), Language::En);
        assert_eq!(locale([Some(""), Some("zh_TW.UTF-8"), Some("en_US.UTF-8")]), Language::Zh);
        assert_eq!(locale([None, None, None]), Language::En);
        assert_eq!(locale([None, None, Some("C")]), Language::En);
    }

    #[test]
    fn lan_failure_keeps_the_launcher_retry_available() {
        let state = json!({"reason": "local-network"});
        for (language, action) in [(Language::En, "check the address"), (Language::Zh, "核对地址")] {
            let view = View::new(&state, QuitImpact::default(), None, None, language);
            assert_eq!(view.details, [(Tone::Bad, launch_failure("local-network", language).unwrap().into())]);
            let steps = troubleshooting_steps(&view, false, language, cfg!(windows), None).join(" ");
            assert!(steps.contains("Esc") && steps.contains(" o ") && steps.contains(action), "{steps}");
        }
    }

    #[test]
    fn failed_port_guidance_uses_the_requested_bind_only() {
        let mut state = json!({"reason":"local-port","sitePort":8787,"failedPort":9000});
        for windows in [true, false] {
            let view = View::new(&state, QuitImpact::default(), None, None, Language::En);
            let steps = troubleshooting_steps(&view, false, Language::En, windows, view.failed_port).join(" ");
            assert!(steps.contains(":9000") && !steps.contains(":8787"));
            assert!(!troubleshooting_steps(&view, false, Language::En, windows, None).join(" ").contains(":9000"));
        }
        state["failedPort"] = Value::Null;
        assert_eq!(View::new(&state, QuitImpact::default(), None, None, Language::En).failed_port, None);
    }

    #[test]
    fn stopped_or_taken_over_addresses_keep_report_shortcuts_without_failure_advice() {
        let mut stopped = ready(PUBLIC);
        stopped["invitation"] = json!({"state":"unavailable","reason":"tunnel-stopped"});
        stopped["ownedSites"] = json!(["http://127.0.0.1:8787"]);
        let mut elsewhere = stopped.clone();
        elsewhere["publication"] = json!({"mode":"tunnel"});
        elsewhere["tunnel"] = json!({"state":"unavailable","reason":"superseded","url":PUBLIC});
        for state in [stopped, elsewhere] {
            let mut model = scene("ready").model(Language::En);
            model.view = Some(View::new(&state, QuitImpact::default(), None, None, Language::En));
            let view = model.view.as_ref().unwrap();
            assert_eq!(view.details[0].0, Tone::Plain);
            assert!(!model.troubled());
            assert_eq!(view.primary_url().unwrap().0, Place::Local);
            assert!(model.keys().iter().any(|key| key.letter == 'd'));
        }
    }

    #[test]
    fn a_retired_quick_address_cannot_outlive_the_invitation() {
        let mut state = ready(PUBLIC);
        let view = |s: &Value| View::new(s, QuitImpact::default(), None, None, Language::En);
        assert_eq!(view(&state).primary_url().unwrap().0, Place::Public);
        for current in [json!([state["localSite"]]), json!([state["localSite"], "https://new.invalid"])] {
            state["ownedSites"] = current;
            let pending = view(&state);
            assert_eq!(pending.primary_url().unwrap().0, Place::Local);
            assert!(pending.details.is_empty());
        }
        state["invitation"]["origin"] = json!("https://new.invalid");
        assert_eq!(view(&state).primary_url().unwrap().0, Place::Public);
    }

    #[test]
    fn only_the_current_fixed_address_can_be_shared() {
        let tunnel = |value: Value| crate::app::console::tunnel_text(Some("zh"), &value);
        assert_eq!(tunnel(json!({"state":"connecting"})), "正在连接 Piik 隧道…");
        assert_eq!(tunnel(json!({"state":"retiring"})), "正在作废公网地址…");
        assert_eq!(tunnel(json!({"state":"offline","reason":"retired"})), "公网地址已作废");
        for place in [Place::Configured, Place::Lan, Place::Public, Place::Channel] {
            assert_eq!(place.label(Language::Zh), "频道地址");
            assert_eq!(place.label(Language::En), "Channel address");
        }
        let mut state = ready(PUBLIC);
        let view = |s: &Value| View::new(s, QuitImpact::default(), None, None, Language::En);
        state["tunnel"] = json!({"state":"offline","reason":"different_channel"});
        assert_eq!(view(&state).primary_url(), Some((Place::Public, PUBLIC)));
        state["publication"] = json!({"mode":"tunnel"});
        state["invitation"] = Value::Null;
        assert!(view(&state).troubled());
        state["tunnel"] = json!({"state":"connecting"});
        assert!(view(&state).public_acquiring);
        state["tunnel"] = json!({"state":"unavailable","reason":"join_key"});
        let failed = view(&state);
        assert!(failed.troubled() && failed.details[0].1.contains("join key"));
        assert_eq!(failed.status, Status::LocalOnly);
        assert_eq!(failed.primary_url().unwrap().0, Place::Local);
        state["tunnel"] = json!({"state":"unavailable","url":PUBLIC,"reason":"capacity",
            "retryAfterMs":3001,"manualRetryAfterMs":1001});
        let retry = view(&state);
        assert!(retry.public_acquiring && retry.details[0].1.contains("Retrying in 4s"));
        assert!(retry.details[0].1.contains("Manual retry in 2s"));
        assert!(retry.details[0].1.contains("temporarily unavailable"));
        let zh = View::new(&state, QuitImpact::default(), None, None, Language::Zh);
        assert!(zh.details[0].1.contains("隧道服务暂时不可用"));
        assert_eq!(retry.primary_url(), Some((Place::Public, PUBLIC)));
        state["tunnel"]["url"] = json!("https://other.invalid");
        assert_eq!(view(&state).primary_url().unwrap().0, Place::Local);
        for (reason, explanation) in [("rejected", "rejected"), ("storage", "save")] {
            state["tunnel"] = json!({"state":"unavailable","url":PUBLIC,"reason":reason});
            let failed = view(&state);
            assert!(failed.details[0].1.contains(explanation));
            assert_eq!(failed.primary_url().unwrap().0, Place::Local);
        }
        state["tunnel"] = json!({"state":"active","url":PUBLIC,"check":"different_channel"});
        assert_eq!(view(&state).primary_url().unwrap().0, Place::Local);
        state["tunnel"]["check"] = json!("verified");
        assert_eq!(view(&state).primary_url(), Some((Place::Public, PUBLIC)));
        assert_eq!(view(&state).status, Status::Ready);
        state["tunnel"]["check"] = json!("unverified");
        assert_eq!(view(&state).primary_url(), Some((Place::Public, PUBLIC)));
        assert_eq!(view(&state).details[0].0, Tone::Warn);

        state["tunnel"]["check"] = json!("verified");
        let local = state["localSite"].clone();
        for sites in [json!([local]), json!([local, "https://other.invalid"])] {
            state["ownedSites"] = sites;
            let stale = view(&state);
            assert_eq!(stale.status, Status::LocalOnly);
            assert_eq!(stale.primary_url(), Some((Place::Local, "http://127.0.0.1:8787")));
            assert!(stale.details.is_empty());
        }

        state["ownedSites"] = json!([local, PUBLIC]);
        state["target"] = json!("http://127.0.0.1:8788/?piik-app-port=39721#launch=fixture");
        let switching = view(&state);
        assert_eq!(switching.primary_url(), Some((Place::Launcher, "http://127.0.0.1:39721/app")));
        assert!(switching.launch_id.is_none() && switching.details.is_empty());
        assert_ne!(switching.status, Status::Ready);
    }

    #[tokio::test]
    async fn refreshing_the_screen_keeps_the_pending_copy() {
        let (tx, rx) = oneshot::channel();
        let mut copy: PendingCopy = Some(Box::pin(async move { rx.await.unwrap() }));
        assert!(futures_util::poll!(std::pin::pin!(finish_copy(&mut copy))).is_pending());
        tx.send(Message::CopiedDetails).unwrap();
        assert_eq!(finish_copy(&mut copy).await, Some(Message::CopiedDetails));
        assert_eq!(finish_copy(&mut copy).await, None);
    }

    #[test]
    fn statuses_keep_their_marks_and_colours() {
        for (name, mark, word, color) in [
            ("starting", "…", "频道正在启动", BLUE),
            ("ready", "✓", "频道已就绪", Color::Green),
            ("unavailable", "!", "频道暂不可用", Color::LightRed),
        ] {
            let buffer = draw(&scene(name).model(Language::Zh), 80, 24);
            assert!(rows(&buffer).join("\n").contains(&format!("{mark} {word}")), "{name}");
            assert!(buffer.content.iter().any(|cell| cell.symbol() == mark && cell.fg == color), "{name} colour");
        }
        let unavailable = text(&scene("unavailable").model(Language::Zh), 80, 24);
        let port = launch_failure("local-port", Language::Zh).unwrap().split_inclusive('。').next().unwrap();
        assert!(unavailable.contains(&format!("! {port}")) && unavailable.contains("o 打开启动页重试"), "{unavailable}");
        let standby = View::new(&json!({}), QuitImpact::default(), None, None, Language::Zh);
        assert_eq!(status_text(&standby, Language::Zh), "· 待命");
        let unread = View::new(&json!({"controlPort": 39721}), QuitImpact::default(), None, Some("Settings unavailable"), Language::En);
        assert_eq!(status_text(&unread, Language::En), "! Launcher status unavailable");
        assert_eq!(unread.details, [(Tone::Bad, "Settings unavailable".into())]);
        assert_eq!(unread.addresses, [(Place::Launcher, "http://127.0.0.1:39721/app".into())]);
        let ready = scene("ready").model(Language::En);
        assert_eq!(status_text(ready.view.as_ref().unwrap(), Language::En), "✓ Channel ready · Rooms active · Sharing");
    }

    #[test]
    fn addresses_stay_whole_on_one_line_even_past_the_border() {
        for language in LANGUAGES {
            for (width, height) in SIZES {
                let ready = text(&scene("ready").model(language), width, height);
                for url in ["http://127.0.0.1:39721/app", "http://127.0.0.1:8787", PUBLIC] {
                    assert!(ready.contains(url), "{url} at {width}x{height}:\n{ready}");
                }
            }
            assert!(cells(LONG) > MAX_WIDTH - 2 * GAP);
            for (width, height) in [(80, 24), (120, 36)] {
                let text = text(&scene("long-url").model(language), width, height);
                assert!(text.contains(LONG), "{text}");
            }
            assert!(text(&scene("report").model(language), 120, 36).contains(REPORT_PATH));
        }
    }

    #[test]
    fn no_colour_leaves_every_cell_in_the_terminal_default() {
        for language in LANGUAGES {
            for (width, height) in SIZES {
                let buffer = draw(&scene("monochrome").model(language), width, height);
                assert!(buffer.content.iter().all(|cell| cell.fg == Color::Reset && cell.bg == Color::Reset));
                assert!(!buffer.content.iter().any(|cell| cell.modifier.contains(Modifier::REVERSED)));
                let text = rows(&buffer).join("\n");
                assert!(text.contains("[o  -]") && text.contains('✓'), "{text}");
            }
        }
    }

    #[test]
    fn feedback_and_the_quit_question_sit_above_the_border() {
        let mut model = scene("confirm").model(Language::Zh);
        model.feedback = Some(Message::ReportSaved(REPORT_PATH.into()));
        let rows = rows(&draw(&model, 120, 36));
        let bottom = rows.iter().position(|row| row.starts_with('╰')).unwrap();
        let prompt = rows[..bottom].iter().position(|row| row.contains("! 退出 Piik？")).unwrap();
        assert!(rows[prompt].contains("你当前的分享将结束。"), "{}", rows.join("\n"));
        assert!(rows[bottom - 1].contains("会中断。"), "{}", rows.join("\n"));
        assert!(rows[prompt - 2].contains(REPORT_PATH) && rows[prompt - 3].contains("✓ App 报告已保存"));
        let mut model = scene("ready").model(Language::En);
        model.feedback = Some(Message::BrowserFailed("no\nbrowser".into()));
        assert!(text(&model, 80, 24).contains("! Could not open the browser: no browser"));
        assert!(question(QuitImpact { rooms: true, sharing: false }, Language::En).contains("Calls and shares there will end."));
        assert!(question(QuitImpact { rooms: false, sharing: true }, Language::Zh).contains("当前的分享将结束"));
    }

    #[test]
    fn farewell_keeps_the_last_status_failure_and_report() {
        let mut model = scene("ready").model(Language::Zh);
        model.feedback = Some(Message::QuitPreferenceFailed("disk full".into()));
        assert_eq!(farewell(&model, Some(&REPORT_PATH.into())), [
            "Piik App 3.1.0 · a1b2c3d".to_owned(),
            "✓ 频道已就绪 · 房间运行中 · 正在分享".into(),
            "! 无法保存退出设置：disk full".into(),
            format!("App 报告已保存：{REPORT_PATH}"),
            "正在退出 Piik App…".into(),
        ]);
        let mut unavailable = scene("unavailable").model(Language::En);
        unavailable.logs = sample_logs();
        let reason = format!("! {}", launch_failure("local-port", Language::En).unwrap());
        let out = farewell(&unavailable, None);
        assert_eq!(&out[1..3], ["! Channel unavailable", &reason]);
        assert!(out[3].contains("os error 10048") && !out.join(" ").contains("127.0.0.1"));
        assert!(out.iter().any(|line| line.contains("WRN piik.app")) && out.last().unwrap() == "Stopping Piik App…");
    }

    #[test]
    fn a_failed_launch_wraps_without_ellipsis_and_details_show_actionable_help_and_logs() {
        let failed = |reason: &str, detail: &str| {
            View::new(&json!({"reason": reason, "sitePort": 9000, "failedPort": 8787, "detail": detail}), QuitImpact::default(), None, None, Language::Zh)
        };
        let port = failed("local-port", IN_USE);
        assert_eq!(port.details, [(Tone::Bad, launch_failure("local-port", Language::Zh).unwrap().into())]);
        assert_eq!(port.technical.as_deref(), Some(IN_USE));
        let unknown = failed("reason-from-a-newer-build", "");
        assert_eq!((unknown.details, unknown.technical), (vec![(Tone::Bad, "reason-from-a-newer-build".into())], None));

        // Main view wraps technical detail cleanly (never slices it off with `…`), and the details
        // drawer retains full detail + platform-specific troubleshooting + scrollable logs.
        let main = text(&scene("unavailable").model(Language::En), 80, 24);
        assert!(main.contains("127.0.0.1:8787:") && main.contains("os error 10048"), "{main}");
        assert!(!main.contains("socket…"), "{main}");

        let mut details = scene("details-error").model(Language::En);
        let rendered = text(&details, 80, 24);
        assert!(rendered.contains("Next steps") && rendered.contains("10048") && rendered.contains("ERR piik.app"), "{rendered}");
        assert!(rendered.contains(" lines "), "{rendered}");
        assert!(!rendered.contains("socket…"), "{rendered}");

        let ready_details = text(&scene("details-ready").model(Language::Zh), 80, 24);
        assert!(ready_details.contains("上次本机检查可访问") && ready_details.contains("共 ") && ready_details.contains(" 行 "), "{ready_details}");

        assert!(ready_details.contains("运行状态与入口") && ready_details.contains("房间运行中"), "{ready_details}");
        assert!(!ready_details.contains("故障排查"), "{ready_details}");

        details.log_errors_only = true;
        let filtered = text(&details, 80, 24);
        assert!(filtered.contains("ERR piik.app") && filtered.contains("WRN piik.app"));
        assert!(!filtered.contains("INF piik.app"), "{filtered}");

        // Long logs scroll smoothly on narrow screens without clipping or negative overflow.
        for index in 0..30 {
            details.logs.push(LogEntry {
                sequence: 10 + index,
                elapsed_ms: 400 + index * 100,
                level: if index % 2 == 0 { "ERROR" } else { "INFO" },
                target: "piik.app".into(),
                message: format!("burst diagnostic event number {index} with full socket detail 10048"),
            });
        }
        details.log_errors_only = false;
        let (_, max_scroll) = details_scroll_bounds(&details, Rect::new(0, 0, 40, 18));
        assert!(max_scroll > 5, "expected scrollable overflow at 40x18, got {max_scroll}");
        details.scroll = max_scroll;
        let scrolled = text(&details, 40, 18);
        assert!(scrolled.contains("launcher") && scrolled.contains("listening 127.0.0.1:39721"), "earliest log reachable by scrolling:\n{scrolled}");
        assert!(scrolled.contains("rows ") && scrolled.contains(" / "), "{scrolled}");

        // Platform-specific port inspection command guidance.
        let win_steps = troubleshooting_steps(&port, false, Language::Zh, true, port.failed_port);
        assert!(win_steps.iter().any(|s| s.contains("netstat -ano | findstr :8787")));
        let unix_steps = troubleshooting_steps(&port, false, Language::En, false, port.failed_port);
        assert!(unix_steps.iter().any(|s| s.contains("lsof -i :8787")));
    }

    #[test]
    fn exported_terminal_text_redacts_before_formatting_each_record() {
        let mut model = scene("details-error").model(Language::En);
        let log = |message: &str| LogEntry { message: message.into(), ..model.logs[3].clone() };
        model.logs = vec![
            log(r#"{"remoteAddress":"198.51.100.7","remotePort":4567,"state":"interrupted"}"#),
            log("dial relay.example:443 refused"),
            log("retry https://relay.example/"),
        ];
        let Some(CopyPayload::Details(copied)) = model.copy_payload() else { panic!() };
        for output in [copied, farewell(&model, None).join("\n")] {
            for endpoint in ["127.0.0.1", "8787", "198.51.100.7", "4567", "relay.example"] {
                assert!(!output.contains(endpoint), "{output}");
            }
            assert!(output.contains("10048") && output.contains("interrupted") && output.contains("refused"));
        }
        model.view.as_mut().unwrap().technical = Some("unexpected v=0".into());
        let Some(CopyPayload::Details(copied)) = model.copy_payload() else { panic!() };
        assert!(copied.contains("Next steps") && copied.contains("interrupted"));
    }

    #[test]
    fn copy_payload_and_osc52_preserve_sanitized_targets_and_details() {
        let mut ready_model = scene("ready").model(Language::Zh);
        let address = ready_model.copy_payload();
        ready_model.feedback = Some(Message::CopyFailed("busy".into()));
        assert_eq!(ready_model.copy_payload(), address);
        assert_eq!(ready_model.copy_payload(), Some(CopyPayload::Url(Place::Public, PUBLIC.into())));
        let mut local_only = ready("");
        local_only.as_object_mut().unwrap().remove("ownedSites");
        local_only.as_object_mut().unwrap().remove("invitation");
        let local_model = Scene::new("local", local_only, QuitImpact::default()).model(Language::Zh);
        assert_eq!(local_model.copy_payload(), Some(CopyPayload::Url(Place::Local, "http://127.0.0.1:8787".into())));

        let mut details = scene("details-error").model(Language::Zh);
        details.logs.push(LogEntry {
            sequence: 5,
            elapsed_ms: 500,
            level: "ERROR",
            target: "piik.app".into(),
            message: "sanitized error without raw token".into(),
        });
        let Some(CopyPayload::Details(copied)) = details.copy_payload() else { panic!("expected details payload") };
        assert!(copied.contains("os error 10048") && copied.contains("sanitized error without raw token"));
        assert!(!copied.contains("127.0.0.1"), "{copied}");
        assert!(!copied.contains("secret") && !copied.contains("piik-app-port"));

        let mut out = Vec::new();
        write_osc52(&mut out, PUBLIC).unwrap();
        let expected = format!("\x1b]52;c;{}\x07", Base64::encode_string(PUBLIC.as_bytes()));
        assert_eq!(String::from_utf8(out).unwrap(), expected);
    }

    #[test]
    fn failure_sentences_are_the_launchers_own() {
        for (file, language) in [("en", Language::En), ("zh", Language::Zh)] {
            let path = format!("{}/../../src/client/locales/{file}.ts", env!("CARGO_MANIFEST_DIR"));
            let locale = std::fs::read_to_string(&path).unwrap();
            for (reason, ..) in LAUNCH_FAILURES {
                let key = format!("\"client.launch.failure.{reason}\": ");
                let value = locale.lines().find_map(|line| line.trim().strip_prefix(&key)).expect(&key);
                let sentence: String = serde_json::from_str(value.trim_end_matches(',')).unwrap();
                assert_eq!(launch_failure(reason, language), Some(sentence.as_str()), "{key} in {path}");
            }
        }
    }

    #[test]
    fn piika_draws_in_winks_when_calm_and_reflects_mood_states() {
        let rows_for = |pose, mood| -> Vec<String> {
            pixel_piika(pose, mood, Theme { color: true })
                .iter()
                .map(|line| line.spans.iter().map(|span| span.content.as_ref()).collect())
                .collect()
        };
        let shell = |pose| {
            let spans = pixel_piika(pose, Mood::Calm, Theme { color: true }).into_iter().flat_map(|line| line.spans);
            spans.filter(|span| span.style.add_modifier.contains(Modifier::REVERSED)).count()
        };
        // The first frame draws the top edge only; the face comes with the fourth.
        assert_eq!(shell(Pose::DRAW_IN), 5);
        assert_eq!(shell(Pose { frame: 3, drawing_in: true }), shell(Pose::WINK));
        assert!(rows_for(Pose::REST, Mood::Calm)[4].contains("▄▄") && !rows_for(Pose::WINK, Mood::Calm)[4].contains("▄▄"));
        assert!(rows_for(Pose { frame: 5, ..Pose::WINK }, Mood::Calm)[4].contains("▄█▄"));
        assert!(rows_for(Pose::REST, Mood::Alert)[1].ends_with(" ! "));
        assert!(!rows_for(Pose::REST, Mood::Alert)[4].contains("▄▄"));
        assert!(rows_for(Pose::REST, Mood::Confirm)[4].ends_with("   ") && !rows_for(Pose::REST, Mood::Confirm)[4].contains("▄▄"));
        assert!(rows_for(Pose { frame: FRAMES + 1, drawing_in: false }, Mood::Busy)[1].ends_with(" ✦ "));
        assert!(rows_for(Pose::REST, Mood::Calm).iter().all(|row| cells(row) == Mascot::Pixel.size().0));
        assert_eq!(text_piika(Pose::WINK, Mood::Calm, Theme { color: false })[1].spans[0].content, "[o  o]");
        assert_eq!(text_piika(Pose { frame: 4, ..Pose::WINK }, Mood::Calm, Theme { color: false })[1].spans[0].content, "[o  -]");
        assert_eq!(text_piika(Pose::REST, Mood::Calm, Theme { color: false })[1].spans[0].content, "[o  -]");
        assert_eq!(text_piika(Pose::REST, Mood::Alert, Theme { color: false })[1].spans[0].content, "[!  !]");
    }

    #[test]
    fn channel_copy_key_follows_the_visible_address_in_both_languages() {
        for (language, caption) in [(Language::En, "copy channel url"), (Language::Zh, "复制频道地址")] {
            let mut model = scene("ready").model(language);
            for place in [Place::Public, Place::Configured, Place::Channel, Place::Lan] {
                model.view.as_mut().unwrap().addresses = vec![(place, PUBLIC.into())];
                let key = model.copy_key().unwrap();
                assert_eq!(key.letter, 'c');
                assert_eq!(key.label(language), caption);
                assert_eq!(model.copy_payload(), Some(CopyPayload::Url(place, PUBLIC.into())));
            }
        }
    }

    #[test]
    fn address_labels_and_public_address_states_follow_the_launcher() {
        let view = |state: Value| View::new(&state, QuitImpact::default(), None, None, Language::En);
        let target = "http://127.0.0.1:8787/#piik-app=1";
        let local = "http://127.0.0.1:8787";
        let configured = view(json!({"target": target, "localSite": local, "ownedSites": [local, "https://fixture.invalid"], "publicOrigin": "https://fixture.invalid/"}));
        assert_eq!(configured.addresses, [(Place::Local, local.into()), (Place::Configured, "https://fixture.invalid".into())]);
        assert_eq!(view(json!({"localSite": local, "ownedSites": [local, "https://fixture.invalid"]})).addresses, []);
        let lan = view(json!({"target": target, "localSite": local, "ownedSites": [local, "https://192.168.1.42:8787"], "localCertificate": {"origin": "https://192.168.1.42:8787"}}));
        assert_eq!(lan.addresses.last(), Some(&(Place::Lan, "https://192.168.1.42:8787".into())));
        let channel = view(json!({"target": target, "localSite": local, "ownedSites": [local, "https://192.0.2.1:8787/"]}));
        assert_eq!(channel.addresses.last(), Some(&(Place::Channel, "https://192.0.2.1:8787/".into())));

        let mut retrying = json!({"target": target, "invitation": {"state": "acquiring", "attempt": 2, "retryAfterMs": 13200,
            "lastFailure": {"reason": "tunnel-failed", "provider": {"stage": "allocation-http-status", "httpStatus": 429}}}});
        let said = |state: &Value, language| invitation_status(state, language).0.unwrap();
        assert_eq!(said(&retrying, Language::En), (Tone::Warn, "Attempt 2 failed, retrying in 14s. Cloudflare rate limit (HTTP 429).".into()));
        retrying["invitation"]["lastFailure"]["provider"] = json!({"stage": "awaiting-edge-registration"});
        retrying["invitation"]["retryAfterMs"] = json!(0);
        assert_eq!(said(&retrying, Language::Zh).1, "第 2 次申请失败，将自动重试。已获取地址，但隧道未能连通。");
        retrying["invitation"]["lastFailure"] = json!({"status": 429, "reason": "raw failure"});
        let unknown = said(&retrying, Language::Zh).1;
        assert!(unknown.contains("诊断报告") && !unknown.contains("429") && !unknown.contains("raw failure"));
        let invitation = |invitation: Value| json!({"target": target, "invitation": invitation});
        assert_eq!(said(&invitation(json!({"state": "acquiring"})), Language::Zh), (Tone::Busy, "正在获取公网地址…".into()));
        assert_eq!(said(&invitation(json!({"state": "acquiring", "attempt": 3})), Language::En).1, "Retrying for a public address (attempt 3)…");
        let checked = invitation(json!({"state": "published", "reachable": true}));
        assert_eq!(said(&checked, Language::En), (Tone::Ok, "Public address published (last check from this device succeeded)".into()));
        assert_eq!(said(&checked, Language::Zh), (Tone::Ok, "公网地址已发布（上次本机检查可访问）".into()));
        assert_eq!(said(&invitation(json!({"state": "published", "reachable": false})), Language::En).0, Tone::Warn);
        assert_eq!(said(&invitation(json!({"state": "unavailable"})), Language::Zh), (Tone::Bad, "公网地址暂不可用（请在启动页重试）".into()));
        assert_eq!(
            said(&invitation(json!({"state": "unavailable", "provider": {"stage": "edge-registered"}})), Language::Zh),
            (Tone::Bad, "公网地址暂不可用（请在启动页重试）。隧道已断开。".into())
        );
        assert_eq!(invitation_status(&json!({"invitation": {"state": "unavailable"}}), Language::Zh).0, None);
    }

    #[test]
    fn the_startup_notice_is_one_language_here_and_both_in_the_line_console() {
        let notice = Notice::WebViewUnavailable("Class not registered".into());
        assert_eq!(notice.text(Language::Zh), "Piik 窗口不可用。请更新或修复 Microsoft Edge WebView2 运行时。（Class not registered）");
        assert_eq!(
            notice.to_string(),
            "Piik window unavailable. Update or repair Microsoft Edge WebView2 Runtime. / \
             Piik 窗口不可用。请更新或修复 Microsoft Edge WebView2 运行时。 (Class not registered)"
        );
        let text = text(&scene("webview").model(Language::En), 80, 24);
        assert!(text.contains("! Piik window unavailable.") && text.contains("Opening the launcher in your browser…"), "{text}");
    }

    #[test]
    fn color_detection_respects_no_color_dumb_term_and_tty() {
        assert!(!supports_color_from(false, None, Some("xterm-256color"), true));
        assert!(!supports_color_from(true, Some(OsStr::new("1")), Some("xterm-256color"), true));
        assert!(!supports_color_from(true, Some(OsStr::new("0")), Some("xterm-256color"), true));
        assert!(supports_color_from(true, Some(OsStr::new("")), Some("xterm-256color"), false));
        assert!(!supports_color_from(true, None, Some("dumb"), true));
        assert!(!supports_color_from(true, None, Some("DUMB"), true));
        assert!(!supports_color_from(true, None, Some(""), true));
        assert!(supports_color_from(true, None, Some("xterm-256color"), false));
        assert!(supports_color_from(true, None, None, true));
        assert!(!supports_color_from(true, None, None, false));
    }

    #[test]
    fn redaction_strips_url_credentials_queries_fragments_and_control_chars() {
        assert_eq!(
            safe_display_url("https://alice:supersecret@example.com/room?token=xyz#owner=key"),
            Some("https://example.com/room".into())
        );
        assert_eq!(safe_display_url("http://127.0.0.1:8787/?piik-app-port=39721#owner=secret"), Some("http://127.0.0.1:8787/".into()));
        assert_eq!(safe_display_url("http://127.0.0.1:8787"), Some("http://127.0.0.1:8787".into()));
        assert_eq!(safe_display_url("https://evil.invalid/\x1b[31m"), None);
        assert_eq!(safe_display_url("javascript:alert(1)"), None);
        assert_eq!(clean("x\u{1b}[31m\ny"), "x [31m y");

        let leaky = json!({
            "target": "http://127.0.0.1:8787/?piik-app-port=39721#owner=topsecret&launch=ticket123",
            "token": "bearer-raw-token",
            "detail": "raw private detail",
            "localSite": "http://user:pass@127.0.0.1:8787?token=localtok#frag1",
            "ownedSites": ["http://127.0.0.1:8787", "https://owner:pw@demo.trycloudflare.com?access=rawkey#owner=secret2"],
            "invitation": {"state": "published", "origin": "https://owner:pw@demo.trycloudflare.com?access=rawkey#owner=secret2"}
        });
        for language in LANGUAGES {
            let scene = Scene::new("leaky", leaky.clone(), QuitImpact::default());
            let view = text(&scene.model(language), 120, 36);
            assert!(view.contains("http://127.0.0.1:8787") && view.contains("https://demo.trycloudflare.com"));
            for forbidden in [
                "topsecret", "ticket123", "bearer-raw-token", "raw private detail", "user:pass", "localtok", "frag1",
                "owner:pw", "rawkey", "secret2", "piik-app",
            ] {
                assert!(!view.contains(forbidden), "leaked {forbidden:?}:\n{view}");
            }
        }
    }

    #[test]
    fn browser_mode_notice_is_calm_and_browser_failure_keeps_tui_usable() {
        let state = json!({"controlPort": 19883, "version": "3.2.0", "revision": "abc1234"});
        let calm_view = View::new(&state, QuitImpact::default(), Some(&Notice::BrowserMode), None, Language::En);
        assert!(!calm_view.troubled());
        assert_eq!(calm_view.details, vec![(Tone::Plain, Notice::BrowserMode.text(Language::En))]);
        assert!(troubleshooting_steps(&calm_view, false, Language::En, true, None).is_empty());
        assert!(Notice::BrowserMode.to_string().contains("Browser mode"));
        assert!(Notice::BrowserMode.to_string().contains("浏览器模式"));

        let webview_view = View::new(
            &state,
            QuitImpact::default(),
            Some(&Notice::WebViewUnavailable("WebView2 browser process exited".into())),
            None,
            Language::En,
        );
        assert!(webview_view.troubled());
        assert!(
            troubleshooting_steps(&webview_view, false, Language::En, true, None)
                .iter()
                .any(|step| step.contains("WebView2"))
        );

        let mut model = Model {
            language: Language::En,
            color: false,
            view: Some(calm_view),
            feedback: None,
            question: None,
            pose: Pose::REST,
            details_open: false,
            log_errors_only: false,
            scroll: 0,
            logs: Vec::new(),
        };
        assert_eq!(model.mood(), Mood::Calm);

        model.feedback = Some(Message::BrowserFailed("no default browser".into()));
        assert!(model.troubled());
        assert_eq!(model.mood(), Mood::Alert);
        let screen = text(&model, 90, 26);
        assert!(screen.contains("http://127.0.0.1:19883/app"), "{screen}");
        assert!(screen.contains("Could not open the browser: no default browser"), "{screen}");
        let available: Vec<char> = model.keys().into_iter().map(|key| key.letter).collect();
        for required in ['o', 'c', 'l', 'd', 'q'] {
            assert!(available.contains(&required), "missing key {required} in {available:?}");
        }
    }

    #[test]
    fn terminal_ask_quit_handoff_preserves_impact_and_restores_keys_on_cancel() {
        let state = json!({"controlPort": 19883, "version": "3.2.0", "revision": "abc1234"});
        let impact = QuitImpact { rooms: true, sharing: true };
        let view = View::new(
            &state,
            impact,
            Some(&Notice::WebViewUnavailable("WebView2 browser process exited".into())),
            None,
            Language::En,
        );
        let mut model = Model {
            language: Language::En,
            color: false,
            view: Some(view),
            feedback: None,
            question: Some(impact),
            pose: Pose::REST,
            details_open: false,
            log_errors_only: false,
            scroll: 0,
            logs: Vec::new(),
        };
        assert_eq!(model.mood(), Mood::Confirm);
        let screen = text(&model, 90, 28);
        assert!(
            screen.contains("Quit Piik? Your current shares will end.")
                && screen.contains("Calls and shares there will end."),
            "{screen}"
        );
        assert!(screen.contains("http://127.0.0.1:19883/app"), "{screen}");
        let confirm_keys: Vec<char> = model.keys().into_iter().map(|key| key.letter).collect();
        assert_eq!(confirm_keys, vec!['y', 'a', 'n']);

        model.question = None;
        model.feedback = Some(Message::KeptRunning);
        let normal_keys: Vec<char> = model.keys().into_iter().map(|key| key.letter).collect();
        for required in ['o', 'c', 'l', 'd', 'q'] {
            assert!(normal_keys.contains(&required), "missing key {required} in {normal_keys:?}");
        }
    }
}
