//! The App's interactive terminal: one full screen of the launcher's state and single-key
//! actions. The launcher remains the only owner of service state; this module presents it.
use super::console::{address_failure, is_dumb_term, supports_color};
use super::QuitImpact;
use crossterm::{
    cursor::{Hide, Show},
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    execute,
    terminal::{self, EnterAlternateScreen, LeaveAlternateScreen, SetTitle},
};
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
/// Links and keys keep 2.x's ANSI 12; the user's own palette decides how it looks.
const BLUE: Color = Color::LightBlue;
/// Piika moves as in 2.x: eight frames of 200 ms, then rests until an idle wink in 8–20 s.
const FRAMES: u8 = 8;
const FRAME_TIME: Duration = Duration::from_millis(200);
const WINK_SECONDS: (u64, u64) = (8, 20);
/// How often the input thread looks up from waiting to see whether it should end.
const INPUT_POLL: Duration = Duration::from_millis(100);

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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Command {
    Launcher,
    Site,
    Diagnostics,
    Quit,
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
            Self::ReportSaved(_) => Tone::Ok,
            Self::ChannelNotReady => Tone::Warn,
            Self::BrowserFailed(_) | Self::ReportFailed(_) | Self::QuitPreferenceFailed(_) => Tone::Bad,
            _ => Tone::Plain,
        }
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
            Self::ChannelNotReady => say("The channel is not ready yet", "频道尚未就绪"),
            Self::BrowserFailed(error) => failed("Could not open the browser", "无法打开浏览器", error),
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

fn question(impact: QuitImpact, language: Language) -> &'static str {
    match (impact.rooms, impact.sharing) {
        (true, true) => language.say(
            "Quit? Quitting will end your sharing and make rooms temporarily unavailable.",
            "确认退出？退出后，分享将结束，房间将暂时无法访问。",
        ),
        (true, false) => language.say(
            "Quit? Quitting will make rooms temporarily unavailable.",
            "确认退出？退出后，房间将暂时无法访问。",
        ),
        _ => language.say("Quit? Quitting will end your current sharing.", "确认退出？退出后，当前分享将结束。"),
    }
}

/// Why the App shows this terminal instead of its window. The shell names the fact; the
/// terminal words it in its own language.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    /// The system WebView could not create the window, so the App uses the browser.
    WebViewUnavailable(String),
}

impl Notice {
    fn text(&self, language: Language) -> String {
        let Self::WebViewUnavailable(detail) = self;
        match language {
            Language::En => format!(
                "Using your browser. Update or repair Microsoft Edge WebView2 Runtime. ({})",
                clean(detail)
            ),
            Language::Zh => format!("已改用浏览器。请更新或修复 Microsoft Edge WebView2 运行时。（{}）", clean(detail)),
        }
    }
}

/// The line console's wording, in both languages.
impl std::fmt::Display for Notice {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Self::WebViewUnavailable(detail) = self;
        write!(
            formatter,
            "Using your browser. Update or repair Microsoft Edge WebView2 Runtime. / \
             已改用浏览器。请更新或修复 Microsoft Edge WebView2 运行时。 ({detail})"
        )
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
            Self::Starting => Tone::Busy,
            Self::Unavailable | Self::Unreadable => Tone::Bad,
            Self::Standby => Tone::Dim,
        }
    }

    fn word(self, language: Language) -> &'static str {
        match self {
            Self::Ready => language.say("Channel ready", "频道已就绪"),
            Self::Starting => language.say("Channel starting", "频道正在启动"),
            Self::Unavailable => language.say("Channel unavailable", "频道暂不可用"),
            Self::Standby => language.say("Standby", "待命"),
            Self::Unreadable => language.say("Launcher status unavailable", "暂时无法读取启动页状态"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Place {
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
            Self::Configured => language.say("Configured public address", "已配置的公开地址"),
            Self::Lan => language.say("LAN address", "局域网地址"),
            Self::Public => language.say("Public address", "公网地址"),
            Self::Channel => language.say("Channel address", "频道地址"),
        }
    }
}

/// The reasons a launch fails, in the launcher's words: `client.launch.failure.<reason>` in
/// `src/client/locales`.
const LAUNCH_FAILURES: [(&str, &str, &str); 5] = [
    ("configuration", "App settings could not be applied. Check the technical details.", "无法应用 App 设置，请查看技术详情。"),
    (
        "different-channel",
        "This address points to a different Piik channel. To join it, return to the launcher and choose “Open a channel or invitation”.",
        "这个地址指向另一个 Piik 频道。要加入该频道，请返回启动页，选择「打开频道或邀请」。",
    ),
    (
        "local-network",
        "The local network address is unavailable. Check your network and select the local address again.",
        "局域网地址不可用。请检查网络并重新选择局域网地址。",
    ),
    (
        "local-port",
        "The listening port is in use or cannot be opened. Close the program using it, or choose another port and retry.",
        "监听端口被占用或无法打开。请关闭占用程序，或更换端口后重试。",
    ),
    ("local-server", "The local room service is unavailable. Check the technical details.", "本地房间服务不可用，请查看技术详情。"),
];

fn launch_failure(reason: &str, language: Language) -> Option<&'static str> {
    LAUNCH_FAILURES.iter().find(|(known, ..)| *known == reason).map(|&(_, en, zh)| language.say(en, zh))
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
    channel_ready: bool,
    retry: bool,
}

impl View {
    fn new(state: &Value, activity: QuitImpact, notice: Option<&Notice>, error: Option<&str>, language: Language) -> Self {
        let version = clean(state["version"].as_str().unwrap_or("development"));
        let mut revision = clean(state["revision"].as_str().unwrap_or("development"));
        if revision.len() == 40 && revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            revision.truncate(7);
        }
        let channel_ready = state["target"].is_string();
        let retry = state["reason"].is_string();
        let status = match () {
            _ if error.is_some() => Status::Unreadable,
            _ if state["starting"].as_bool() == Some(true) => Status::Starting,
            _ if retry => Status::Unavailable,
            _ if channel_ready => Status::Ready,
            _ => Status::Standby,
        };
        let mut details: Vec<_> = invitation_status(state, language).into_iter().collect();
        details.extend(notice.map(|notice| (Tone::Warn, notice.text(language))));
        let reason = state["reason"].as_str().map(|reason| launch_failure(reason, language).map_or_else(|| clean(reason), str::to_owned));
        details.extend(error.map(clean).or(reason).map(|reason| (Tone::Bad, reason)));
        let technical = state["detail"].as_str().filter(|detail| retry && !detail.trim().is_empty()).map(clean);
        Self {
            build: if revision == version { version } else { format!("{version} · {revision}") },
            status,
            activity,
            addresses: addresses(state, channel_ready),
            details,
            technical,
            channel_ready,
            retry,
        }
    }
}

fn addresses(state: &Value, channel_ready: bool) -> Vec<(Place, String)> {
    let mut addresses = Vec::new();
    if let Some(port) = state["controlPort"].as_u64() {
        addresses.push((Place::Launcher, format!("http://127.0.0.1:{port}/app")));
    }
    if !channel_ready {
        return addresses;
    }
    let local = state["localSite"].as_str().and_then(safe_display_url);
    addresses.extend(local.clone().map(|local| (Place::Local, local)));
    let published = state["invitation"]["state"].as_str() == Some("published");
    // The launcher projects ownedSites as [local origin, invitation origin].
    let invitation = state["ownedSites"]
        .get(1)
        .and_then(Value::as_str)
        .or_else(|| published.then(|| state["invitation"]["origin"].as_str()).flatten())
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

fn invitation_status(state: &Value, language: Language) -> Option<(Tone, String)> {
    if !state["target"].is_string() {
        return None;
    }
    let invitation = state.get("invitation")?.as_object()?;
    let say = |en: &str, zh: &str| language.say(en, zh).to_owned();
    match invitation.get("state")?.as_str()? {
        "acquiring" => {
            let attempt = invitation.get("attempt").and_then(Value::as_u64).unwrap_or(1);
            let Some(failure) = invitation.get("lastFailure") else {
                return Some((Tone::Busy, match (language, attempt) {
                    (Language::En, 1) => "Requesting a public address…".into(),
                    (Language::Zh, 1) => "正在获取公网地址…".into(),
                    (Language::En, _) => format!("Retrying for a public address (attempt {attempt})…"),
                    (Language::Zh, _) => format!("正在重试获取公网地址（第 {attempt} 次）…"),
                }));
            };
            let reason = address_failure(Some(language.code()), &failure["provider"]);
            // The launcher counts down to the next attempt; the screen redraws in place.
            let seconds = invitation.get("retryAfterMs").and_then(Value::as_u64).filter(|ms| *ms > 0);
            let seconds = seconds.map(|ms| ms.div_ceil(1000));
            // Amber: the address is missing while its recovery runs.
            Some((Tone::Warn, match (language, seconds) {
                (Language::En, Some(seconds)) => format!("Attempt {attempt} failed, retrying in {seconds}s. {reason}"),
                (Language::En, None) => format!("Attempt {attempt} failed, will retry. {reason}"),
                (Language::Zh, Some(seconds)) => format!("第 {attempt} 次申请失败，{seconds} 秒后重试。{reason}"),
                (Language::Zh, None) => format!("第 {attempt} 次申请失败，将自动重试。{reason}"),
            }))
        }
        "published" => Some(match invitation.get("reachable").and_then(Value::as_bool)? {
            true => (Tone::Ok, say("Public address ready (verified from this device)", "公网地址已就绪（本机检查可访问）")),
            false => (Tone::Warn, say(
                "Public address published (the last check from this device failed)",
                "公网地址已发布（上次本机检查未能打开）",
            )),
        }),
        "unavailable" => Some((
            Tone::Bad,
            say("Public address unavailable (retry in the launcher)", "公网地址暂不可用（请在启动页重试）"),
        )),
        _ => None,
    }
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
    KeepRunning,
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
const REPORT: Key = Key::new('d', "export report", "导出报告", Action::Run(Command::Diagnostics));
const QUIT: Key = Key::new('q', "quit", "退出", Action::Run(Command::Quit));
const CONFIRM: [Key; 3] = [
    Key::new('y', "quit", "退出", Action::Run(Command::ConfirmQuit { remember: false })),
    Key::new('a', "quit, don't ask again", "退出且不再询问", Action::Run(Command::ConfirmQuit { remember: true })),
    Key { escape: true, ..Key::new('n', "keep running", "继续运行", Action::KeepRunning) },
];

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
}

impl Model {
    fn keys(&self) -> Vec<Key> {
        if self.question.is_some() {
            return CONFIRM.to_vec();
        }
        let view = self.view.as_ref();
        let mut keys = vec![if view.is_some_and(|view| view.retry) { RETRY } else { LAUNCHER }];
        keys.extend(view.filter(|view| view.channel_ready).map(|_| CHANNEL));
        keys.extend([REPORT, QUIT]);
        keys
    }

    fn action(&self, code: KeyCode) -> Option<Action> {
        self.keys().into_iter().find(|key| key.accepts(code)).map(|key| key.action)
    }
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

pub(super) struct Terminal {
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
        let model = Model { language, color: supports_color(), view: None, feedback: None, question: None, pose: Pose::REST };
        let activity = QuitImpact::default();
        Some(Self { screen, reader, inputs, interrupt, port, notice, activity, model, due: None, report: None, input_closed: false })
    }

    /// Raw mode keeps Ctrl+C from raising a signal; the App stops on this one as on the signal.
    pub fn interrupt(&self) -> Arc<Notify> {
        self.interrupt.clone()
    }

    /// The language the line console speaks once this screen is gone.
    pub fn language(&self) -> &'static str {
        self.model.language.code()
    }

    /// The next key with an App action. Piika's motion, resizes and the answer to keep
    /// running are handled here.
    pub async fn next(&mut self) -> Command {
        loop {
            let due = self.due;
            tokio::select! {
                input = self.inputs.recv() => match input {
                    None => return Command::InputClosed,
                    Some(Input::Key(code)) => match self.model.action(code) {
                        Some(Action::Run(command)) => return command,
                        Some(Action::KeepRunning) => {
                            self.model.question = None;
                            self.model.feedback.get_or_insert(Message::KeptRunning);
                            self.draw();
                        }
                        None => {}
                    },
                    Some(Input::Resize | Input::Interrupt) => self.draw(),
                },
                () = async {
                    match due {
                        Some(due) => tokio::time::sleep_until(due).await,
                        None => std::future::pending().await,
                    }
                } => self.tick(),
            }
        }
    }

    fn tick(&mut self) {
        let pose = &mut self.model.pose;
        let calm = self.model.view.as_ref().is_some_and(|view| view.status.tone() != Tone::Bad);
        if pose.moving() {
            pose.frame += 1;
            pose.drawing_in &= pose.moving();
        } else if calm {
            *pose = Pose::WINK;
        }
        self.due = Some(Instant::now() + if pose.moving() { FRAME_TIME } else { idle_wink() });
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
        if self.model.view.as_ref() == Some(&view) {
            return;
        }
        if self.model.view.is_none() {
            self.model.pose = Pose::DRAW_IN;
            self.due = Some(Instant::now() + FRAME_TIME);
        }
        self.model.view = Some(view);
        self.draw();
    }

    pub fn feedback(&mut self, message: Message) {
        if let Message::ReportSaved(path) = &message {
            self.report = Some(path.clone());
        }
        self.model.feedback = Some(message);
        self.draw();
    }

    /// Asks before quitting ends rooms or sharing; until it is answered only y, a, n and Esc act.
    pub fn ask_quit(&mut self, impact: QuitImpact) {
        self.model.feedback = None;
        self.model.question = Some(impact);
        self.draw();
    }

    /// The browser took the address, so the opening message has nothing left to say.
    pub fn opened(&mut self) {
        if matches!(self.model.feedback, Some(Message::OpeningLauncher | Message::OpeningChannel | Message::BrowserBusy)) {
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
                format!("{}  http://127.0.0.1:{}/app", Place::Launcher.label(language), self.port),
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

/// What stays in scrollback once the screen is gone: the last state, any failure, the report.
fn farewell(model: &Model, report: Option<&PathBuf>) -> Vec<String> {
    let language = model.language;
    let mut lines = Vec::new();
    if let Some(view) = &model.view {
        lines.push(format!("Piik App {}", view.build));
        lines.push(status_text(view, language));
        lines.extend(view.details.iter().filter(|(tone, _)| *tone == Tone::Bad).map(|(_, text)| format!("! {text}")));
        lines.extend(view.technical.as_ref().map(|technical| format!("  {technical}")));
    }
    if let Some(message) = model.feedback.as_ref().filter(|message| message.tone() == Tone::Bad) {
        lines.push(format!("! {}", message.text(language)));
    }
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

/// The text in at most `width` columns, ending in … where it is cut.
fn cut(text: &str, width: u16) -> String {
    if cells(text) <= width {
        return text.to_owned();
    }
    let mut room = width.saturating_sub(1);
    let line: String = text
        .chars()
        .take_while(|ch| match room.checked_sub(cells(ch.encode_utf8(&mut [0; 4]))) {
            Some(left) => {
                room = left;
                true
            }
            None => false,
        })
        .collect();
    format!("{}…", line.trim_end())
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

fn pixel_piika(pose: Pose) -> Vec<Line<'static>> {
    let shell = Style::new().add_modifier(Modifier::REVERSED);
    let drawn = |pixel: char| !pose.drawing_in || u32::from(pose.frame) >= pixel.to_digit(10).unwrap_or(3);
    let rows = PIXEL_PIIKA.iter().enumerate().map(|(row, pattern)| {
        let mut spans: Vec<_> = pattern
            .chars()
            .enumerate()
            .map(|(column, pixel)| match pixel {
                _ if !drawn(pixel) => Span::raw("  "),
                'e' if column == RIGHT_EYE && pose.winking() => Span::raw("▄▄"),
                '0'..='3' | 'e' => Span::styled("  ", shell),
                _ => Span::raw("  "),
            })
            .collect();
        spans.push(spark(pose, row));
        Line::from(spans)
    });
    rows.collect()
}

/// The gold spark that rises from the wink.
fn spark(pose: Pose, row: usize) -> Span<'static> {
    let gold = Style::new().fg(Color::Yellow);
    match (pose.frame, row) {
        (5, 4) => Span::styled("▄█▄", gold),
        (5, 5) => Span::styled("▀█▀", gold),
        (6, 2) => Span::styled(" ▄ ", gold),
        (7, 1) => Span::styled("  .", gold.add_modifier(Modifier::DIM)),
        _ => Span::raw("   "),
    }
}

/// 2.x's compact text Piika, for small or colourless screens.
fn text_piika(pose: Pose, theme: Theme) -> Vec<Line<'static>> {
    let eye = if pose.winking() { '-' } else { 'o' };
    [" \\ /".to_owned(), format!("[o  {eye}]"), " /  \\".to_owned()]
        .into_iter()
        .map(|row| Line::styled(row, theme.plain()))
        .collect()
}

fn key_bar(keys: &[Key], language: Language, theme: Theme) -> Line<'static> {
    let mut line = Line::from(Span::styled(" ", theme.plain()));
    for (index, key) in keys.iter().enumerate() {
        if index > 0 {
            line.push_span(Span::styled(" · ", theme.dim()));
        }
        key.spans(language, theme).into_iter().for_each(|span| line.push_span(span));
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

    /// The status with the activity after it, or under it when the line is too short.
    fn status(&mut self, x: u16, y: u16, width: u16, view: &View) -> u16 {
        let (theme, tone) = (self.theme, view.status.tone());
        let mut line = Line::styled(view.status.word(self.language), theme.tone(tone));
        let activity = activity_text(view.activity, self.language);
        let after = activity.filter(|activity| line.width() + 3 + usize::from(cells(activity)) <= usize::from(width - GAP));
        if let Some(activity) = after {
            line.push_span(Span::styled(" · ", theme.dim()));
            line.push_span(Span::styled(activity, theme.plain()));
        }
        let height = self.marked(x, y, width, tone, line);
        match activity.filter(|_| after.is_none()) {
            Some(activity) => height + self.wrapped(x + GAP, y + height, width - GAP, Line::styled(activity, theme.plain())),
            None => height,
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
            height += if stacked { 1 + self.whole(x, y + height + 1, url, link) } else { self.whole(x + column, y + height, url, link) };
        }
        height
    }

    /// The details, and under the reason its technical detail on one dim line, which the
    /// launcher too keeps out of the way.
    fn details(&mut self, x: u16, y: u16, width: u16, view: &View) -> u16 {
        let mut height = 0;
        for (tone, text) in &view.details {
            height += self.marked(x, y + height, width, *tone, Line::styled(text.clone(), self.theme.tone(*tone)));
        }
        if let Some(technical) = &view.technical {
            let line = Line::styled(cut(technical, width - GAP), self.theme.dim());
            height += self.paragraph(x + GAP, y + height, width - GAP, Paragraph::new(line));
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
    fn keys(&mut self, x: u16, y: u16, width: u16, keys: &[Key]) -> u16 {
        let mut lines = vec![Line::default()];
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

fn address_column(addresses: &[(Place, String)], language: Language) -> u16 {
    addresses.iter().map(|(place, _)| cells(place.label(language))).max().unwrap_or(0) + GAP
}

/// Piika, the status and what follows it, from the top of the box; returns the rows used.
/// Sections take the room beside Piika until it is filled or a section does not fit there,
/// and continue under Piika at the box's full width.
fn head(model: &Model, view: &View, fit: Fit, area: Rect, canvas: &mut Canvas) -> u16 {
    let gap = u16::from(fit.spaced);
    let top = area.y + gap;
    let (mascot_width, mascot_height) = fit.mascot.size();
    let piika = match fit.mascot {
        Mascot::Pixel => pixel_piika(model.pose),
        Mascot::Text => text_piika(model.pose, canvas.theme),
        Mascot::None => Vec::new(),
    };
    canvas.paragraph(area.x, top, mascot_width, Paragraph::new(piika));
    let beside = if fit.mascot == Mascot::None { 0 } else { mascot_width + GAP };
    let room = area.width - beside;
    let mut column = canvas.status(area.x + beside, top, room, view);
    // Beside Piika an address may go under its label, but it stays inside the box.
    let addresses_fit = view.addresses.iter().all(|(_, url)| cells(url) <= room);
    let mut below: Option<u16> = None;
    for (index, present, fits_beside) in [(0, !view.addresses.is_empty(), addresses_fit), (1, !view.details.is_empty(), true)] {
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
            _ => canvas.details(x, y, width, view),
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
        let line = Line::styled(question(impact, model.language), canvas.theme.tone(Tone::Warn));
        height += canvas.marked(area.x, area.y + height, area.width, Tone::Warn, line);
    }
    if let Some(keys) = keys {
        height += canvas.keys(area.x, area.y + height, area.width, keys);
    }
    height
}

fn render(frame: &mut Frame, model: &Model) {
    let screen = frame.area();
    let width = screen.width.min(MAX_WIDTH);
    let Some(view) = model.view.as_ref().filter(|_| width >= MIN_SIZE.0 && screen.height >= MIN_SIZE.1) else {
        return;
    };
    let theme = Theme { color: model.color };
    let keys = model.keys();
    let bar = key_bar(&keys, model.language, theme);
    let body_keys = (bar.width() > usize::from(width - 2)).then_some(keys.as_slice());
    let content = Rect::new(screen.x + GAP, screen.y + 1, width - 2 * GAP, screen.height - 2);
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
    let title = Line::styled(" Piik App ", theme.plain().add_modifier(Modifier::BOLD));
    let build = Line::styled(format!(" {} ", view.build), theme.dim()).right_aligned();
    let mut block = Block::bordered().border_type(BorderType::Rounded).border_style(theme.dim());
    if title.width() + 1 + build.width() <= usize::from(width - 2) {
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
    }

    impl Scene {
        fn new(name: &'static str, state: Value, activity: QuitImpact) -> Self {
            Self { name, state, activity, notice: None, feedback: None, question: None, color: true }
        }

        fn model(&self, language: Language) -> Model {
            let view = View::new(&self.state, self.activity, self.notice.as_ref(), None, language);
            let (feedback, question) = (self.feedback.clone(), self.question);
            Model { language, color: self.color, view: Some(view), feedback, question, pose: Pose::REST }
        }
    }

    fn build() -> Value {
        json!({"version": "3.1.0", "revision": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "controlPort": 39721})
    }

    fn ready(public: &str) -> Value {
        let mut state = build();
        state["target"] = json!("http://127.0.0.1:8787/?piik-app-port=39721#owner=secret&piik-app=1");
        state["localSite"] = json!("http://127.0.0.1:8787");
        state["ownedSites"] = json!(["http://127.0.0.1:8787", public]);
        state["invitation"] = json!({"state": "published", "origin": public, "reachable": true});
        state
    }

    fn scenes() -> Vec<Scene> {
        let mut starting = build();
        starting["starting"] = json!(true);
        let mut unavailable = build();
        unavailable["reason"] = json!("local-port");
        unavailable["detail"] = json!(IN_USE);
        vec![
            Scene::new("starting", starting, QuitImpact::default()),
            Scene::new("ready", ready(PUBLIC), BOTH),
            Scene::new("unavailable", unavailable, QuitImpact::default()),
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
                    assert!(rows[0].starts_with("╭ Piik App ─") && rows[0].contains(" 3.1.0 · a1b2c3d "), "{context}");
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
                assert_eq!(model.action(KeyCode::Esc).is_some(), model.question.is_some());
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
        assert_eq!((letters("ready"), letters("starting"), letters("confirm")), ("osdq".into(), "odq".into(), "yan".into()));
        assert_eq!(scene("unavailable").model(Language::En).keys()[0].label(Language::En), "open launcher to retry");
        let bar = |name, language| {
            rows(&draw(&scene(name).model(language), 80, 24)).into_iter().find(|row| row.starts_with('╰')).unwrap()
        };
        assert!(bar("ready", Language::Zh).starts_with("╰ o 打开启动页 · s 打开频道 · d 导出报告 · q 退出 ─"));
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
        assert_eq!(starting.action(KeyCode::Char('D')), run(Command::Diagnostics));
        assert_eq!(starting.action(KeyCode::Char('q')), run(Command::Quit));
        for ignored in [KeyCode::Char('s'), KeyCode::Char('r'), KeyCode::Char('?'), KeyCode::Char('y'), KeyCode::Esc, KeyCode::Enter] {
            assert_eq!(starting.action(ignored), None, "{ignored:?}");
        }
        assert_eq!(scene("ready").model(Language::En).action(KeyCode::Char('S')), run(Command::Site));
        let confirm = scene("confirm").model(Language::En);
        assert_eq!(confirm.action(KeyCode::Char('y')), run(Command::ConfirmQuit { remember: false }));
        assert_eq!(confirm.action(KeyCode::Char('A')), run(Command::ConfirmQuit { remember: true }));
        assert_eq!(confirm.action(KeyCode::Char('n')), Some(Action::KeepRunning));
        assert_eq!(confirm.action(KeyCode::Esc), Some(Action::KeepRunning));
        for ignored in ['o', 's', 'd', 'q'] {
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
        assert!(unavailable.contains("! 监听端口被占用或无法打开。") && unavailable.contains("o 打开启动页重试"), "{unavailable}");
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
        assert!(rows[bottom - 1].contains("! 确认退出？退出后，分享将结束，房间将暂时无法访问。"), "{}", rows.join("\n"));
        assert!(rows[bottom - 2].contains(REPORT_PATH) && rows[bottom - 3].contains("✓ App 报告已保存"));
        let mut model = scene("ready").model(Language::En);
        model.feedback = Some(Message::BrowserFailed("no\nbrowser".into()));
        assert!(text(&model, 80, 24).contains("! Could not open the browser: no browser"));
        assert!(question(QuitImpact { rooms: true, sharing: false }, Language::En).contains("rooms temporarily unavailable"));
        assert!(question(QuitImpact { rooms: false, sharing: true }, Language::Zh).contains("当前分享将结束"));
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
        let unavailable = scene("unavailable").model(Language::En);
        let reason = format!("! {}", launch_failure("local-port", Language::En).unwrap());
        assert_eq!(farewell(&unavailable, None)[1..], ["! Channel unavailable", &reason, &format!("  {IN_USE}"), "Stopping Piik App…"]);
    }

    #[test]
    fn a_failed_launch_reads_as_the_launcher_words_it() {
        let failed = |reason: &str, detail: &str| {
            View::new(&json!({"reason": reason, "detail": detail}), QuitImpact::default(), None, None, Language::Zh)
        };
        let port = failed("local-port", IN_USE);
        assert_eq!(port.details, [(Tone::Bad, "监听端口被占用或无法打开。请关闭占用程序，或更换端口后重试。".into())]);
        assert_eq!(port.technical.as_deref(), Some(IN_USE));
        let unknown = failed("reason-from-a-newer-build", "");
        assert_eq!((unknown.details, unknown.technical), (vec![(Tone::Bad, "reason-from-a-newer-build".into())], None));

        // The detail keeps one dim line under its reason's text, cut where the box ends.
        for (width, height) in SIZES {
            let buffer = draw(&scene("unavailable").model(Language::En), width, height);
            let rows = rows(&buffer);
            let context = format!("{width}x{height}:\n{}", rows.join("\n"));
            let column = |row: &str, text: &str| row.find(text).map(|at| row[..at].chars().count());
            let reason = rows.iter().find_map(|row| column(row, "The listening port")).expect(&context);
            let detail: Vec<_> = rows.iter().enumerate().filter_map(|(y, row)| Some((y, column(row, "127.0.0.1:8787")?))).collect();
            let &[(y, x)] = detail.as_slice() else { panic!("one detail line in {context}") };
            assert_eq!(x, reason, "{context}");
            let end = rows[y].chars().position(|ch| ch == '…').expect(&context);
            assert!(rows[y].chars().skip(end + 1).all(|ch| ch == ' ' || ch == '│'), "{context}");
            assert_eq!(buffer[(end as u16, y as u16)].fg, Color::DarkGray, "{context}");
        }
        assert_eq!(cut("一二三四", 8), "一二三四");
        assert_eq!(cut("一二三四", 7), "一二三…");
        assert_eq!(cut("socket address", 8), "socket…");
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
    fn piika_draws_in_then_rests_winking() {
        let rows = |pose| -> Vec<String> {
            pixel_piika(pose).iter().map(|line| line.spans.iter().map(|span| span.content.as_ref()).collect()).collect()
        };
        let shell = |pose| {
            let spans = pixel_piika(pose).into_iter().flat_map(|line| line.spans);
            spans.filter(|span| span.style.add_modifier.contains(Modifier::REVERSED)).count()
        };
        // The first frame draws the top edge only; the face comes with the fourth.
        assert_eq!(shell(Pose::DRAW_IN), 5);
        assert_eq!(shell(Pose { frame: 3, drawing_in: true }), shell(Pose::WINK));
        assert!(rows(Pose::REST)[4].contains("▄▄") && !rows(Pose::WINK)[4].contains("▄▄"));
        assert!(rows(Pose { frame: 5, ..Pose::WINK })[4].contains("▄█▄"));
        assert!(rows(Pose::REST).iter().all(|row| cells(row) == Mascot::Pixel.size().0));
        let eye = |pose| text_piika(pose, Theme { color: false })[1].spans[0].content.to_string();
        assert_eq!((eye(Pose::WINK), eye(Pose::REST)), ("[o  o]".into(), "[o  -]".into()));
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
        let said = |state: &Value, language| invitation_status(state, language).unwrap();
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
        assert_eq!(said(&invitation(json!({"state": "published", "reachable": false})), Language::En).0, Tone::Warn);
        assert_eq!(said(&invitation(json!({"state": "unavailable"})), Language::Zh), (Tone::Bad, "公网地址暂不可用（请在启动页重试）".into()));
        assert_eq!(invitation_status(&json!({"invitation": {"state": "unavailable"}}), Language::Zh), None);
    }

    #[test]
    fn the_startup_notice_is_one_language_here_and_both_in_the_line_console() {
        let notice = Notice::WebViewUnavailable("Class not registered".into());
        assert_eq!(notice.text(Language::Zh), "已改用浏览器。请更新或修复 Microsoft Edge WebView2 运行时。（Class not registered）");
        assert_eq!(
            notice.to_string(),
            "Using your browser. Update or repair Microsoft Edge WebView2 Runtime. / \
             已改用浏览器。请更新或修复 Microsoft Edge WebView2 运行时。 (Class not registered)"
        );
        let text = text(&scene("webview").model(Language::En), 80, 24);
        assert!(text.contains("! Using your browser.") && text.contains("Opening the launcher in your browser…"), "{text}");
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
}
