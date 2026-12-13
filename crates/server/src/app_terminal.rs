//! Interactive terminal presentation. The App launcher remains the only service-state owner.
use super::console::{address_failure, is_dumb_term, supports_color};
#[cfg(not(unix))]
use crossterm::event::{self, Event};
#[cfg(any(not(unix), test))]
use crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::terminal;
use serde_json::Value;
#[cfg(not(unix))]
use std::time::Duration;
use std::{
    io::{self, IsTerminal, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
};
use tokio::sync::{mpsc, oneshot};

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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Command {
    InputClosed,
    Launcher,
    Site,
    Refresh,
    Diagnostics,
    Help,
    Quit,
    ConfirmQuit { remember: bool },
    Continue,
    Cancel,
    Empty,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Feedback {
    Info,
    Success,
    Warning,
    Error,
}

fn command(input: &str) -> Command {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Command::Empty;
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "o" => Command::Launcher,
        "s" => Command::Site,
        "r" => Command::Refresh,
        "d" => Command::Diagnostics,
        "?" | "h" | "help" => Command::Help,
        "q" | "quit" => Command::Quit,
        "y" | "y!" => Command::ConfirmQuit {
            remember: trimmed.ends_with('!'),
        },
        "n" => Command::Continue,
        _ => Command::Unknown,
    }
}

#[cfg(any(unix, test))]
const MAX_CANONICAL_LINE_BYTES: usize = 64;

/// Decodes cooked Unix TTY bytes into commands; any ESC byte cancels the current line.
#[cfg(any(unix, test))]
#[derive(Default)]
struct CanonicalLineInput {
    line: Vec<u8>,
    canceled: bool,
    overflow: bool,
}

#[cfg(any(unix, test))]
impl CanonicalLineInput {
    fn push_bytes(&mut self, bytes: &[u8]) -> Vec<Command> {
        let mut commands = Vec::new();
        for &byte in bytes {
            match byte {
                b'\n' => {
                    let action = if self.canceled {
                        Command::Cancel
                    } else if self.overflow {
                        Command::Unknown
                    } else {
                        std::str::from_utf8(&self.line).map_or(Command::Unknown, command)
                    };
                    self.line.clear();
                    self.canceled = false;
                    self.overflow = false;
                    commands.push(action);
                }
                b'\x1b' => {
                    self.canceled = true;
                    self.line.clear();
                }
                _ if self.canceled || self.overflow => {}
                _ if self.line.len() < MAX_CANONICAL_LINE_BYTES => self.line.push(byte),
                _ => {
                    self.overflow = true;
                    self.line.clear();
                }
            }
        }
        commands
    }
}

#[cfg(any(not(unix), test))]
#[derive(Debug, PartialEq, Eq)]
enum KeyEffect {
    None,
    EchoChar(char),
    EraseChars(Vec<char>),
    Submit(Command),
    Cancel { erase: Vec<char> },
}

/// Buffers raw console key records (Windows) into commands without submitting modified Enter or Esc-tainted lines.
#[cfg(any(not(unix), test))]
#[derive(Default)]
struct KeyLineInput {
    line: String,
    canceled: bool,
}

#[cfg(any(not(unix), test))]
impl KeyLineInput {
    fn handle(&mut self, key: KeyEvent) -> KeyEffect {
        if key.kind != KeyEventKind::Press {
            return KeyEffect::None;
        }
        let has_ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let has_alt = key.modifiers.contains(KeyModifiers::ALT);
        // Ignore standalone Ctrl/Alt shortcuts while keeping Windows AltGr (Ctrl+Alt).
        let chord = has_ctrl ^ has_alt;
        if has_alt && !has_ctrl {
            let erase = self.line.drain(..).rev().collect::<Vec<_>>();
            return if key.code == KeyCode::Enter {
                self.canceled = false;
                KeyEffect::Cancel { erase }
            } else {
                self.canceled = true;
                if erase.is_empty() {
                    KeyEffect::None
                } else {
                    KeyEffect::EraseChars(erase)
                }
            };
        }
        match key.code {
            KeyCode::Char(ch)
                if !chord && !ch.is_control() && self.line.chars().count() < 32 =>
            {
                self.canceled = false;
                self.line.push(ch);
                KeyEffect::EchoChar(ch)
            }
            KeyCode::Backspace if !chord => self
                .line
                .pop()
                .map_or(KeyEffect::None, |removed| KeyEffect::EraseChars(vec![removed])),
            KeyCode::Esc => {
                self.canceled = false;
                if !self.line.is_empty() {
                    KeyEffect::EraseChars(self.line.drain(..).rev().collect())
                } else {
                    KeyEffect::Cancel { erase: Vec::new() }
                }
            }
            KeyCode::Enter if has_alt => {
                self.canceled = false;
                KeyEffect::Cancel {
                    erase: self.line.drain(..).rev().collect(),
                }
            }
            KeyCode::Enter if has_ctrl => KeyEffect::None,
            KeyCode::Enter => {
                if std::mem::take(&mut self.canceled) {
                    KeyEffect::Cancel {
                        erase: self.line.drain(..).rev().collect(),
                    }
                } else {
                    let action = command(&self.line);
                    self.line.clear();
                    KeyEffect::Submit(action)
                }
            }
            _ => KeyEffect::None,
        }
    }
}

#[cfg(unix)]
fn read_input(end: Arc<AtomicBool>, send: mpsc::Sender<Command>) {
    // Canonical stdin preserves Ctrl+C (SIGINT), kernel line editing, and ordinary log newlines
    // without routing cooked lines through a raw-mode ANSI escape parser.
    let mut input = CanonicalLineInput::default();
    let mut buf = [0u8; 256];
    let mut pfd = libc::pollfd {
        fd: libc::STDIN_FILENO,
        events: libc::POLLIN,
        revents: 0,
    };
    while !end.load(Ordering::Acquire) {
        pfd.revents = 0;
        let ready = unsafe { libc::poll(&mut pfd, 1, 100) };
        if ready == 0 {
            continue;
        }
        if ready < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            eprintln!("Terminal input unavailable: {error}");
            break;
        }
        if pfd.revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
            break;
        }
        if pfd.revents & libc::POLLIN == 0 {
            if pfd.revents & libc::POLLHUP != 0 {
                break;
            }
            continue;
        }
        let read = unsafe { libc::read(libc::STDIN_FILENO, buf.as_mut_ptr().cast(), buf.len()) };
        if read == 0 {
            break;
        }
        if read < 0 {
            let error = io::Error::last_os_error();
            if matches!(
                error.kind(),
                io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
            ) {
                continue;
            }
            eprintln!("Terminal input unavailable: {error}");
            break;
        }
        for action in input.push_bytes(&buf[..read as usize]) {
            if send.try_send(action).is_err() && end.load(Ordering::Acquire) {
                return;
            }
        }
    }
}

#[cfg(not(unix))]
fn read_input(end: Arc<AtomicBool>, send: mpsc::Sender<Command>) {
    // Canonical input preserves existing Ctrl+C handling and ordinary log newlines.
    // O/S/R/D/?/Q are submitted with Enter on every platform; no raw mode to restore.
    let mut input = KeyLineInput::default();
    while !end.load(Ordering::Acquire) {
        match event::poll(Duration::from_millis(100)) {
            Ok(false) => continue,
            Err(error) => {
                eprintln!("Terminal input unavailable: {error}");
                break;
            }
            Ok(true) => {}
        }
        match event::read() {
            Ok(Event::Key(key)) => match input.handle(key) {
                KeyEffect::None => {}
                KeyEffect::EchoChar(ch) => {
                    #[cfg(windows)]
                    echo_windows_char(ch);
                    #[cfg(not(windows))]
                    let _ = ch;
                }
                KeyEffect::EraseChars(removed) => {
                    #[cfg(windows)]
                    for ch in removed {
                        erase_windows_char(ch);
                    }
                    #[cfg(not(windows))]
                    let _ = removed;
                }
                KeyEffect::Submit(action) => {
                    #[cfg(windows)]
                    echo_windows_newline();
                    if send.try_send(action).is_err() && end.load(Ordering::Acquire) {
                        break;
                    }
                }
                KeyEffect::Cancel { erase } => {
                    #[cfg(windows)]
                    for ch in erase {
                        erase_windows_char(ch);
                    }
                    #[cfg(not(windows))]
                    let _ = erase;
                    if send.try_send(Command::Cancel).is_err() && end.load(Ordering::Acquire) {
                        break;
                    }
                }
            },
            Ok(_) => {}
            Err(error) => {
                eprintln!("Terminal input unavailable: {error}");
                break;
            }
        }
    }
}

/// Only stdin belongs to this thread; cancellation is polled and joined on Drop.
struct Input {
    stopped: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Drop for Input {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub(super) struct Terminal {
    _input: Input,
    commands: mpsc::Receiver<Command>,
    port: u16,
    notice: Option<String>,
    color: bool,
    last: String,
    last_activity: super::QuitImpact,
    channel_ready: bool,
    site_failed: bool,
}
impl Terminal {
    pub fn start(enabled: bool, port: u16, notice: Option<&str>) -> Option<Self> {
        if !enabled
            || !io::stdin().is_terminal()
            || !io::stderr().is_terminal()
            || is_dumb_term()
        {
            return None;
        }
        let color = supports_color();
        let (send, commands) = mpsc::channel(8);
        let stopped = Arc::new(AtomicBool::new(false));
        let end = stopped.clone();
        let thread = thread::Builder::new()
            .name("piik-terminal-input".into())
            .spawn(move || read_input(end, send))
            .ok()?;
        Some(Self {
            _input: Input {
                stopped,
                thread: Some(thread),
            },
            commands,
            port,
            notice: notice.map(str::to_owned),
            color,
            last: String::new(),
            last_activity: super::QuitImpact::default(),
            channel_ready: false,
            site_failed: false,
        })
    }

    pub async fn next(&mut self) -> Command {
        self.commands.recv().await.unwrap_or(Command::InputClosed)
    }

    pub fn show(
        &mut self,
        state: anyhow::Result<Value>,
        activity: Option<super::QuitImpact>,
        confirming_quit: bool,
        force: bool,
    ) {
        if let Some(activity) = activity {
            self.last_activity = activity;
        }
        let width = current_width();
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
        self.channel_ready = state["target"].is_string();
        self.site_failed = state["reason"].is_string();
        let frame = render(
            &state,
            self.last_activity,
            self.notice.as_deref(),
            error.as_deref(),
            width,
            self.color,
        );
        if force || frame != self.last {
            // Append only changed views. Existing errors remain observable in scrollback;
            // no cursor rewrites, alternate screen, log parser or duplicate history store.
            // Sample the countdown only when printing an already requested update.
            let mut retry = String::new();
            if let Some(ms) = state["invitation"]["retryAfterMs"].as_u64().filter(|ms| *ms > 0) {
                let seconds = ms.div_ceil(1000);
                for line in wrap_text(&format!("Retry in {seconds}s / {seconds} 秒后重试"), width) {
                    retry.push_str(&line);
                    retry.push('\n');
                }
            }
            write_stderr(&format!(
                "\n{frame}\n{retry}{}",
                prompt(confirming_quit, self.color)
            ));
            self.last = frame;
        }
    }

    pub fn ask_quit(&self, impact: super::QuitImpact) {
        let body = render_quit_prompt(impact, current_width(), self.color);
        write_stderr(&format!("\n{body}\n\n{}", prompt(true, self.color)));
    }

    pub fn help(&self, confirming_quit: bool) {
        let body = render_help(self.channel_ready, self.site_failed, current_width(), self.color);
        write_stderr(&format!(
            "\n{body}\n{}",
            prompt(confirming_quit, self.color)
        ));
    }

    pub fn feedback(&self, kind: Feedback, message: &str, confirming_quit: bool) {
        let body = format_feedback(kind, message, current_width(), self.color);
        write_stderr(&format!(
            "\n{body}\n{}",
            prompt(confirming_quit, self.color)
        ));
    }

    pub fn input_closed(self) {
        let body = format_feedback_literal(
            Feedback::Info,
            "Terminal input closed. Ctrl+C to quit / 终端输入已关闭，按 Ctrl+C 退出",
            &format!("http://127.0.0.1:{}/app", self.port),
            current_width(),
            self.color,
        );
        write_stderr(&format!("\n{body}\n"));
    }

    pub fn reprompt(&self, confirming_quit: bool) {
        write_stderr(&prompt(confirming_quit, self.color));
    }

    pub fn closing(&self) {
        let body = format_feedback(
            Feedback::Info,
            "Stopping Piik App… / 正在退出 Piik App…",
            current_width(),
            self.color,
        );
        write_stderr(&format!("\n{body}\n"));
    }
}

pub(super) fn report_finished(
    terminal: Option<&Terminal>,
    result: anyhow::Result<std::path::PathBuf>,
    confirming_quit: bool,
) {
    let color = terminal.is_some_and(|view| view.color);
    let body = match result {
        Ok(path) => format_feedback_literal(
            Feedback::Success,
            "App report saved / App 报告已保存",
            &path.display().to_string(),
            current_width(),
            color,
        ),
        Err(error) => format_feedback(
            Feedback::Error,
            &format!("Could not export App report / 无法导出 App 报告: {error}"),
            current_width(),
            color,
        ),
    };
    let suffix = terminal
        .map(|view| prompt(confirming_quit, view.color))
        .unwrap_or_default();
    write_stderr(&format!("\n{body}\n{suffix}"));
}

fn write_stderr(text: &str) {
    let mut out = io::stderr().lock();
    let _ = out.write_all(text.as_bytes());
    let _ = out.flush();
}

#[cfg(windows)]
fn echo_windows_char(ch: char) {
    // crossterm reads Windows console events via ReadConsoleInputW, which does not echo.
    let mut buf = [0u8; 4];
    write_stderr(ch.encode_utf8(&mut buf));
}

#[cfg(windows)]
fn erase_windows_char(ch: char) {
    write_stderr(&"\x08 \x08".repeat(char_display_width(ch).max(1)));
}

#[cfg(windows)]
fn echo_windows_newline() {
    write_stderr("\n");
}

fn current_width() -> usize {
    terminal::size()
        .ok()
        .map(|(width, _)| usize::from(width))
        .filter(|&width| width > 0)
        .unwrap_or(64)
        .clamp(1, 80)
}

#[derive(Clone, Copy)]
struct Style {
    color: bool,
}

#[derive(Clone, Copy)]
enum Tone {
    Ok,
    Warn,
    Err,
    Accent,
    Dim,
}

impl Style {
    fn paint(self, code: &str, text: &str) -> String {
        if self.color && !text.is_empty() {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.to_owned()
        }
    }

    fn brand(self, text: &str) -> String {
        self.paint("1;36", text)
    }

    fn heading(self, text: &str) -> String {
        self.paint("1", text)
    }

    fn dim(self, text: &str) -> String {
        self.paint("2", text)
    }

    fn key(self, text: &str) -> String {
        self.paint("1;36", text)
    }

    fn url(self, text: &str) -> String {
        self.paint("36", text)
    }

    fn tone(self, tone: Tone, text: &str) -> String {
        match tone {
            Tone::Ok => self.paint("32", text),
            Tone::Warn => self.paint("33", text),
            Tone::Err => self.paint("31", text),
            Tone::Accent => self.paint("36", text),
            Tone::Dim => self.dim(text),
        }
    }
}

fn prompt(confirming_quit: bool, color: bool) -> String {
    let style = Style { color };
    if confirming_quit {
        style.paint("1;33", "Quit? [y/y!/N] > ")
    } else {
        style.key("> ")
    }
}

fn clean(text: &str) -> String {
    text.chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect()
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

fn char_display_width(ch: char) -> usize {
    if ch.is_control() {
        return 0;
    }
    let wide = matches!(
        ch as u32,
        0x1100..=0x115F
            | 0x2329..=0x232A
            | 0x2E80..=0x303E
            | 0x3040..=0xA4CF
            | 0xAC00..=0xD7A3
            | 0xF900..=0xFAFF
            | 0xFE10..=0xFE19
            | 0xFE30..=0xFE6F
            | 0xFF01..=0xFF60
            | 0xFFE0..=0xFFE6
            | 0x20000..=0x3FFFD
    );
    if wide { 2 } else { 1 }
}

fn display_width(text: &str) -> usize {
    text.chars().map(char_display_width).sum()
}

fn is_cjk_closing(ch: char) -> bool {
    matches!(
        ch,
        '，' | '。' | '、' | '；' | '：' | '！' | '？' | '）' | '】' | '》' | '」' | '』'
    )
}

fn wrap_text(text: &str, max_width: usize) -> Vec<String> {
    let limit = max_width.max(1);
    let cleaned = clean(text);
    let mut tokens: Vec<(bool, String)> = Vec::new();
    let mut word = String::new();
    let mut pending_space = false;

    for ch in cleaned.chars() {
        if ch == ' ' {
            if !word.is_empty() {
                tokens.push((pending_space, std::mem::take(&mut word)));
                pending_space = false;
            }
            if !tokens.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if char_display_width(ch) == 2 {
            if !word.is_empty() {
                tokens.push((pending_space, std::mem::take(&mut word)));
                pending_space = false;
            }
            if !pending_space && is_cjk_closing(ch) {
                if let Some((_, previous)) = tokens.last_mut() {
                    previous.push(ch);
                    continue;
                }
            }
            tokens.push((pending_space, ch.to_string()));
            pending_space = false;
        } else {
            word.push(ch);
        }
    }
    if !word.is_empty() {
        tokens.push((pending_space, word));
    }
    if tokens.is_empty() {
        return vec![String::new()];
    }

    let mut lines = Vec::new();
    let mut current = String::new();
    let mut current_width = 0usize;

    for (space, token) in tokens {
        let token_width = display_width(&token);
        let sep = usize::from(space && !current.is_empty());
        if !current.is_empty() && current_width + sep + token_width <= limit {
            if sep == 1 {
                current.push(' ');
                current_width += 1;
            }
            current.push_str(&token);
            current_width += token_width;
            continue;
        }
        if !current.is_empty() {
            lines.push(std::mem::take(&mut current));
            current_width = 0;
        }
        if token_width <= limit {
            current = token;
            current_width = token_width;
        } else {
            for ch in token.chars() {
                let ch_width = char_display_width(ch);
                if !current.is_empty() && current_width + ch_width > limit {
                    lines.push(std::mem::take(&mut current));
                    current_width = 0;
                }
                current.push(ch);
                current_width += ch_width;
            }
        }
    }
    if !current.is_empty() {
        lines.push(current);
    }
    lines
}

struct StatusRow {
    label: &'static str,
    value: String,
    tone: Tone,
}

fn push_status_rows(lines: &mut Vec<String>, rows: &[StatusRow], width: usize, style: Style) {
    let label_width = rows.iter().map(|row| row.label.len()).max().unwrap_or(0);
    let prefix_width = 2 + label_width + 2;
    let inline = width >= prefix_width + 16;
    for row in rows {
        if inline {
            let value_width = width - prefix_width;
            let wrapped = wrap_text(&row.value, value_width);
            for (index, part) in wrapped.iter().enumerate() {
                let value = style.tone(row.tone, part);
                if index == 0 {
                    let label = style.dim(&format!("{:<label_width$}", row.label));
                    lines.push(format!("  {label}  {value}"));
                } else {
                    lines.push(format!("{}{value}", " ".repeat(prefix_width)));
                }
            }
        } else {
            lines.push(format!("  {}", style.dim(row.label)));
            let value_width = width.saturating_sub(4).max(1);
            for part in wrap_text(&row.value, value_width) {
                lines.push(format!("    {}", style.tone(row.tone, &part)));
            }
        }
    }
}

fn push_key_row(
    lines: &mut Vec<String>,
    badge: &str,
    description: &str,
    badge_column: usize,
    width: usize,
    style: Style,
) {
    let prefix_width = 2 + badge_column;
    let padded_badge = format!("{badge:<badge_column$}");
    if width >= prefix_width + 14 {
        let desc_width = width - prefix_width;
        let wrapped = wrap_text(description, desc_width);
        for (index, part) in wrapped.iter().enumerate() {
            if index == 0 {
                let pad = &padded_badge[badge.len()..];
                lines.push(format!("  {}{pad}{part}", style.key(badge)));
            } else {
                lines.push(format!("{}{part}", " ".repeat(prefix_width)));
            }
        }
    } else {
        lines.push(format!("  {}", style.key(badge)));
        let desc_width = width.saturating_sub(4).max(1);
        for part in wrap_text(description, desc_width) {
            lines.push(format!("    {part}"));
        }
    }
}

fn push_actions(
    lines: &mut Vec<String>,
    channel_ready: bool,
    site_failed: bool,
    width: usize,
    style: Style,
) {
    let title = "Actions / 操作";
    let hint = "(key + Enter / 按键后回车)";
    if display_width(title) + 2 + display_width(hint) <= width {
        lines.push(format!("{}  {}", style.heading(title), style.dim(hint)));
    } else {
        lines.push(style.heading(title));
        for part in wrap_text(hint, width.saturating_sub(2).max(1)) {
            lines.push(format!("  {}", style.dim(&part)));
        }
    }
    let actions = [
        Some((
            "[O]",
            if site_failed {
                "Open launcher to retry / 打开启动页重试"
            } else {
                "Open launcher / 打开启动页"
            },
        )),
        channel_ready.then_some(("[S]", "Open channel / 打开当前频道")),
        Some(("[R]", "Refresh / 刷新状态")),
        Some(("[D]", "Export App report / 导出 App 报告")),
        Some(("[?]", "Help / 按键说明")),
        Some(("[Q]", "Quit / 正常退出 · Ctrl+C")),
    ];
    for (badge, description) in actions.into_iter().flatten() {
        push_key_row(lines, badge, description, 5, width, style);
    }
}

fn invitation_status(state: &Value) -> Option<StatusRow> {
    if !state["target"].is_string() {
        return None;
    }
    let invitation = state.get("invitation")?.as_object()?;
    match invitation.get("state")?.as_str()? {
        "acquiring" => {
            // Intentionally ignore retryAfterMs so unchanged ticks never spam stderr.
            let attempt = invitation
                .get("attempt")
                .and_then(Value::as_u64)
                .unwrap_or(1);
            let value = if let Some(failure) = invitation.get("lastFailure") {
                let reason = address_failure(None, &failure["provider"]);
                format!("Attempt {attempt} failed, will retry / 第 {attempt} 次申请失败，将自动重试。 {reason}")
            } else if attempt > 1 {
                format!("Retrying (attempt {attempt})… / 正在重试获取公网地址（第 {attempt} 次）…")
            } else {
                "Requesting… / 正在获取公网地址…".into()
            };
            Some(StatusRow {
                label: "Public address",
                value,
                tone: Tone::Warn,
            })
        }
        "published" => match invitation.get("reachable").and_then(Value::as_bool) {
            Some(true) => Some(StatusRow {
                label: "Public address",
                value: "Ready (verified from this device) / 已就绪（本机检查可访问）".into(),
                tone: Tone::Ok,
            }),
            Some(false) => Some(StatusRow {
                label: "Public address",
                value:
                    "Published (last check from this device failed) / 已发布（上次本机检查未能打开）"
                        .into(),
                tone: Tone::Warn,
            }),
            None => None,
        },
        "unavailable" => Some(StatusRow {
            label: "Public address",
            value: "Unavailable (open launcher to retry) / 暂不可用（请在启动页重试）".into(),
            tone: Tone::Err,
        }),
        _ => None,
    }
}

fn format_feedback(kind: Feedback, message: &str, width: usize, color: bool) -> String {
    let style = Style { color };
    let tone = match kind {
        Feedback::Info => Tone::Accent,
        Feedback::Success => Tone::Ok,
        Feedback::Warning => Tone::Warn,
        Feedback::Error => Tone::Err,
    };
    let wrapped = wrap_text(message, width.saturating_sub(2).max(1));
    wrapped
        .into_iter()
        .map(|part| format!("  {}", style.tone(tone, &part)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Render a feedback label with a literal path/value unbroken on its own line for copy-paste.
fn format_feedback_literal(
    kind: Feedback,
    label: &str,
    literal: &str,
    width: usize,
    color: bool,
) -> String {
    let style = Style { color };
    let mut body = format_feedback(kind, label, width, color);
    body.push_str(&format!("\n    {}", style.url(&clean(literal))));
    body
}

fn render_quit_prompt(impact: super::QuitImpact, width: usize, color: bool) -> String {
    let style = Style { color };
    let (english, chinese) = match (impact.rooms, impact.sharing) {
        (true, true) => (
            "Quitting will end your sharing and make rooms temporarily unavailable.",
            "退出后，分享将结束，房间将暂时无法访问。",
        ),
        (true, false) => (
            "Quitting will make rooms temporarily unavailable.",
            "退出后，房间将暂时无法访问。",
        ),
        _ => (
            "Quitting will end your current sharing.",
            "退出后，当前分享将结束。",
        ),
    };
    let mut lines = vec![format!(
        "  {}",
        style.tone(Tone::Warn, "Confirm quit / 确认退出")
    )];
    let body_width = width.saturating_sub(4).max(1);
    for text in [english, chinese] {
        for part in wrap_text(text, body_width) {
            lines.push(format!("    {part}"));
        }
    }
    lines.push(String::new());
    push_key_row(&mut lines, "[Y]", "Quit / 退出", 9, width, style);
    push_key_row(
        &mut lines,
        "[Y!]",
        "Quit and do not ask again / 退出且不再询问",
        9,
        width,
        style,
    );
    push_key_row(
        &mut lines,
        "[Enter]",
        "Keep running / 继续运行",
        9,
        width,
        style,
    );
    lines.join("\n")
}

fn render_help(channel_ready: bool, site_failed: bool, width: usize, color: bool) -> String {
    let style = Style { color };
    let mut lines = Vec::new();
    push_actions(&mut lines, channel_ready, site_failed, width, style);
    lines.join("\n")
}

fn render(
    state: &Value,
    activity: super::QuitImpact,
    notice: Option<&str>,
    error: Option<&str>,
    width: usize,
    color: bool,
) -> String {
    let style = Style { color };
    let version = clean(state["version"].as_str().unwrap_or("development"));
    let revision = clean(state["revision"].as_str().unwrap_or("development"));
    let short = if revision.len() == 40 && revision.bytes().all(|b| b.is_ascii_hexdigit()) {
        &revision[..8]
    } else {
        &revision
    };
    let rule = style.dim(&"─".repeat(width));
    let title = format!("Piik App  {version}  [{short}]");
    let brand = if display_width(&title) + 7 <= width {
        "[o_o]  Piik App"
    } else {
        "Piik App"
    };
    let mut lines = vec![format!(
        "{}  {version}  {}",
        style.brand(brand),
        style.dim(&format!("[{short}]"))
    )];
    lines.push(rule.clone());

    let site_failed = state["reason"].is_string();
    let channel_ready = state["target"].is_string();
    let (channel_status, channel_tone) = if error.is_some() {
        (
            "Launcher status unavailable / 暂时无法读取启动页状态",
            Tone::Err,
        )
    } else if state["starting"].as_bool() == Some(true) {
        ("Starting / 频道正在启动", Tone::Warn)
    } else if site_failed {
        ("Unavailable / 频道暂不可用", Tone::Err)
    } else if channel_ready {
        ("Ready / 频道已就绪", Tone::Ok)
    } else {
        ("Standby / 待命", Tone::Dim)
    };

    let mut status_rows = vec![
        StatusRow {
            label: "Channel",
            value: channel_status.into(),
            tone: channel_tone,
        },
        StatusRow {
            label: "App service",
            value: "Ready / 连接服务已就绪".into(),
            tone: Tone::Dim,
        },
    ];
    match (activity.rooms, activity.sharing) {
        (true, true) => status_rows.push(StatusRow {
            label: "Activity",
            value: "Rooms active · Sharing / 房间运行中 · 正在分享".into(),
            tone: Tone::Accent,
        }),
        (true, false) => status_rows.push(StatusRow {
            label: "Activity",
            value: "Rooms active / 房间运行中".into(),
            tone: Tone::Accent,
        }),
        (false, true) => status_rows.push(StatusRow {
            label: "Activity",
            value: "Sharing active / 正在分享".into(),
            tone: Tone::Accent,
        }),
        (false, false) => {}
    }
    if let Some(row) = invitation_status(state) {
        status_rows.push(row);
    }
    if let Some(notice) = notice.filter(|value| !value.trim().is_empty()) {
        status_rows.push(StatusRow {
            label: "Notice",
            value: clean(notice),
            tone: Tone::Warn,
        });
    }
    if let Some(reason) = error.or_else(|| state["reason"].as_str()) {
        status_rows.push(StatusRow {
            label: "Reason",
            value: clean(reason),
            tone: Tone::Err,
        });
    }
    push_status_rows(&mut lines, &status_rows, width, style);

    // Keep every URL on its own unobstructed line so terminal emulators auto-link cleanly.
    let mut addresses: Vec<(&'static str, String)> = Vec::new();
    if let Some(port) = state["controlPort"].as_u64() {
        addresses.push(("Launcher / 启动页", format!("http://127.0.0.1:{port}/app")));
    }
    if channel_ready {
        let local_url = state["localSite"].as_str().and_then(safe_display_url);
        if let Some(local) = &local_url {
            addresses.push(("Local entry / 本机入口", local.clone()));
        }
        // The launcher projects ownedSites as [local origin, invitation origin].
        let raw_invitation = state["ownedSites"]
            .get(1)
            .and_then(Value::as_str)
            .or_else(|| {
                (state["invitation"]["state"].as_str() == Some("published"))
                    .then(|| state["invitation"]["origin"].as_str())
                    .flatten()
            })
            .or_else(|| state["localCertificate"]["origin"].as_str());
        if let Some(invitation_url) = raw_invitation.and_then(safe_display_url) {
            if local_url.as_deref() != Some(invitation_url.as_str()) {
                let label = if state["publicOrigin"].is_string() {
                    "Configured public address / 已配置的公开地址"
                } else if state["localCertificate"].is_object() {
                    "LAN address / 局域网地址"
                } else if state["invitation"]["state"].as_str() == Some("published") {
                    "Public address / 公网地址"
                } else {
                    "Channel address / 频道地址"
                };
                addresses.push((label, invitation_url));
            }
        }
    }
    if !addresses.is_empty() {
        lines.push(String::new());
        let label_limit = width.saturating_sub(2).max(1);
        for (label, url) in addresses {
            for part in wrap_text(label, label_limit) {
                lines.push(format!("  {}", style.dim(&part)));
            }
            lines.push(format!("    {}", style.url(&url)));
        }
    }

    lines.push(rule);
    push_actions(&mut lines, channel_ready, site_failed, width, style);
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::console::supports_color_from;
    use crate::app::QuitImpact;
    use serde_json::json;
    use std::ffi::OsStr;

    fn strip_ansi(text: &str) -> String {
        let mut plain = String::with_capacity(text.len());
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\x1b' && chars.peek() == Some(&'[') {
                chars.next();
                for code in chars.by_ref() {
                    if code == 'm' {
                        break;
                    }
                }
            } else {
                plain.push(ch);
            }
        }
        plain
    }

    #[test]
    fn view_uses_launcher_truth_without_exposing_private_entry() {
        let state = json!({
            "version": "v3.0.0-beta.test",
            "revision": "a".repeat(40),
            "controlPort": 39721,
            "target": "http://127.0.0.1:8787/?piik-app-port=39721#owner=secret&piik-app=1",
            "localSite": "http://127.0.0.1:8787",
            "ownedSites": ["http://127.0.0.1:8787/", "https://192.0.2.1:8787/"]
        });
        let view = render(
            &state,
            QuitImpact::default(),
            Some("System WebView unavailable"),
            None,
            64,
            false,
        );
        assert!(view.contains("[o_o]  Piik App"));
        assert!(view.contains("Ready / 频道已就绪"));
        assert!(view.contains("Local entry / 本机入口\n    http://127.0.0.1:8787"));
        assert!(view.contains("Channel address / 频道地址\n    https://192.0.2.1:8787/"));
        assert_eq!(view.matches("http://127.0.0.1:8787").count(), 1);
        assert!(view.contains("[aaaaaaaa]"));
        assert!(view.contains("[S]"));
        assert!(view.contains("[?]"));
        assert!(!view.contains("secret"));
        assert!(!view.contains("piik-app"));
        assert!(!view.contains("owner="));
        assert!(view.contains(&"─".repeat(64)));

        let starting = render(
            &json!({"starting": true}),
            QuitImpact::default(),
            None,
            None,
            40,
            false,
        );
        assert!(starting.contains("Starting / 频道正在启动"));
        assert!(!starting.contains("[S]"));

        let failed = render(
            &json!({"reason": "local-server", "detail": "private raw error"}),
            QuitImpact::default(),
            None,
            None,
            60,
            false,
        );
        assert!(failed.contains("local-server"));
        assert!(failed.contains("[O]  Open launcher to retry / 打开启动页重试"));
        assert!(!failed.contains("private raw error"));
    }

    #[test]
    fn address_labels_and_public_invitation_states_stay_truthful_and_quiet() {
        let mut configured = json!({
            "localSite": "http://127.0.0.1:8787",
            "ownedSites": ["http://127.0.0.1:8787", "https://fixture.invalid"],
            "publicOrigin": "https://fixture.invalid/"
        });
        assert!(!render(&configured, QuitImpact::default(), None, None, 64, false)
            .contains("fixture.invalid"));
        configured["target"] =
            json!("http://127.0.0.1:8787/?piik-app-port=39721#owner=secret&piik-app=1");
        let configured_view = render(&configured, QuitImpact::default(), None, None, 64, false);
        assert!(configured_view.contains(
            "Configured public address / 已配置的公开地址\n    https://fixture.invalid"
        ));
        assert!(!configured_view.contains("Channel address"));
        assert!(!configured_view.contains("secret"));

        let lan = json!({
            "target": "http://127.0.0.1:8787/#piik-app=1",
            "localSite": "http://127.0.0.1:8787",
            "ownedSites": ["http://127.0.0.1:8787", "https://192.168.1.42:8787"],
            "localCertificate": {"origin": "https://192.168.1.42:8787", "sha256Fingerprint": "AA:BB"}
        });
        let lan_view = render(&lan, QuitImpact::default(), None, None, 64, false);
        assert!(lan_view.contains("LAN address / 局域网地址\n    https://192.168.1.42:8787"));

        let retrying_a = json!({
            "target": "http://127.0.0.1:8787/#piik-app=1",
            "localSite": "http://127.0.0.1:8787",
            "ownedSites": ["http://127.0.0.1:8787"],
            "invitation": {
                "state": "acquiring",
                "attempt": 2,
                "lastFailure": {"reason": "tunnel-failed", "provider": {"stage":"allocation-http-status","httpStatus":429}},
                "retryAfterMs": 14000
            }
        });
        let mut retrying_b = retrying_a.clone();
        retrying_b["invitation"]["retryAfterMs"] = json!(13000);
        let frame_a = render(&retrying_a, QuitImpact::default(), None, None, 72, false);
        let frame_b = render(&retrying_b, QuitImpact::default(), None, None, 72, false);
        assert!(frame_a.contains("Attempt 2 failed") && invitation_status(&retrying_a).unwrap().value.contains("HTTP 429"));
        assert_eq!(frame_a, frame_b, "countdown ticks must not force redraw spam");

        retrying_b["invitation"]["lastFailure"]["provider"]["httpStatus"] = json!(503);
        let other = invitation_status(&retrying_b).unwrap().value;
        assert!(other.contains("HTTP 503") && !other.contains("rate limit"));
        retrying_b["invitation"]["lastFailure"]["provider"] = json!({"stage":"awaiting-edge-registration"});
        assert!(invitation_status(&retrying_b).unwrap().value.contains("隧道未能连通"));
        retrying_b["invitation"]["lastFailure"] = json!({"status":429,"reason":"raw failure"});
        let unknown = invitation_status(&retrying_b).unwrap().value;
        assert!(unknown.contains("诊断报告") && !unknown.contains("429") && !unknown.contains("raw failure"));

        let published = json!({
            "target": "http://127.0.0.1:8787/#piik-app=1",
            "localSite": "http://127.0.0.1:8787",
            "ownedSites": ["http://127.0.0.1:8787", "https://demo-example.trycloudflare.com"],
            "invitation": {
                "state": "published",
                "origin": "https://demo-example.trycloudflare.com",
                "reachable": false
            }
        });
        let published_view = render(&published, QuitImpact::default(), None, None, 72, false);
        assert!(published_view.contains(
            "Public address / 公网地址\n    https://demo-example.trycloudflare.com"
        ));
        assert!(published_view.contains("last check from this device failed"));

        let unavailable = json!({
            "target": "http://127.0.0.1:8787/#piik-app=1",
            "localSite": "http://127.0.0.1:8787",
            "ownedSites": ["http://127.0.0.1:8787"],
            "invitation": {"state": "unavailable", "reason": "tunnel-failed"}
        });
        let unavailable_view = render(&unavailable, QuitImpact::default(), None, None, 72, false);
        assert!(unavailable_view.contains("Unavailable (open launcher to retry)"));
    }

    #[test]
    fn activity_status_reflects_rooms_and_sharing() {
        let state = json!({"target": "http://127.0.0.1:8787/#piik-app=1"});
        assert!(!render(&state, QuitImpact::default(), None, None, 72, false).contains("Activity"));
        let rooms = render(
            &state,
            QuitImpact { rooms: true, sharing: false },
            None,
            None,
            72,
            false,
        );
        assert!(rooms.contains("Rooms active / 房间运行中"));
        let sharing = render(
            &state,
            QuitImpact { rooms: false, sharing: true },
            None,
            None,
            72,
            false,
        );
        assert!(sharing.contains("Sharing active / 正在分享"));
        let both = render(
            &state,
            QuitImpact { rooms: true, sharing: true },
            None,
            None,
            72,
            false,
        );
        assert!(both.contains("Rooms active · Sharing / 房间运行中 · 正在分享"));
    }

    #[test]
    fn launcher_read_failure_preserves_build_address_and_actions() {
        let state = json!({"version": "3.0.0", "revision": "development", "controlPort": 39721});
        let failed = render(
            &state,
            QuitImpact::default(),
            None,
            Some("Settings temporarily unavailable"),
            64,
            false,
        );
        assert!(failed.contains("Piik App  3.0.0"));
        assert!(failed.contains("Launcher status unavailable"));
        assert!(failed.contains("Settings temporarily unavailable"));
        assert!(failed.contains("http://127.0.0.1:39721/app"));
        assert!(failed.contains("[O]  Open launcher / 打开启动页"));
        assert!(failed.contains("[Q]"));
        assert!(!failed.contains("[S]"));
    }

    #[test]
    fn color_detection_and_ansi_styling_respect_no_color_dumb_term_and_tty() {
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

        let state = json!({
            "version": "3.0.0",
            "revision": "b".repeat(40),
            "controlPort": 39721,
            "target": "http://127.0.0.1:8787/#piik-app=1",
            "localSite": "http://127.0.0.1:8787",
            "ownedSites": ["http://127.0.0.1:8787", "https://demo.trycloudflare.com"],
            "invitation": {"state": "published", "origin": "https://demo.trycloudflare.com", "reachable": true}
        });
        let activity = QuitImpact { rooms: true, sharing: true };
        let plain = render(&state, activity, Some("Notice text"), None, 64, false);
        let colored = render(&state, activity, Some("Notice text"), None, 64, true);
        assert!(!plain.contains('\x1b'));
        assert!(colored.contains('\x1b'));
        assert_eq!(strip_ansi(&colored), plain);

        let quit_plain = render_quit_prompt(activity, 64, false);
        let quit_colored = render_quit_prompt(activity, 64, true);
        assert!(!quit_plain.contains('\x1b'));
        assert!(quit_colored.contains('\x1b'));
        assert_eq!(strip_ansi(&quit_colored), quit_plain);

        let help_plain = render_help(true, false, 64, false);
        let help_colored = render_help(true, false, 64, true);
        assert!(!help_plain.contains('\x1b'));
        assert_eq!(strip_ansi(&help_colored), help_plain);

        let fb_plain = format_feedback(Feedback::Success, "Saved", 64, false);
        let fb_colored = format_feedback(Feedback::Success, "Saved", 64, true);
        assert!(!fb_plain.contains('\x1b'));
        assert_eq!(strip_ansi(&fb_colored), fb_plain);

        assert!(!prompt(false, false).contains('\x1b'));
        assert!(!prompt(true, false).contains('\x1b'));
        assert_eq!(strip_ansi(&prompt(false, true)), prompt(false, false));
        assert_eq!(strip_ansi(&prompt(true, true)), prompt(true, false));
    }

    #[test]
    fn wrapping_keeps_prose_within_width_and_urls_unbroken() {
        let long_url = "https://very-long-random-subdomain-example-name.trycloudflare.com";
        let state = json!({
            "version": "3.0.0",
            "revision": "abcdef12",
            "controlPort": 39721,
            "target": "http://127.0.0.1:8787/#piik-app=1",
            "localSite": "http://127.0.0.1:8787",
            "ownedSites": ["http://127.0.0.1:8787", long_url],
            "invitation": {"state": "published", "origin": long_url, "reachable": false}
        });
        for width in [20, 32, 48] {
            let view = render(
                &state,
                QuitImpact::default(),
                Some("System WebView unavailable: WebView2 runtime missing on this device"),
                None,
                width,
                false,
            );
            // The full URL must stay intact on its own unobstructed line regardless of width.
            assert!(
                view.lines().any(|line| line.trim() == long_url),
                "URL broken at width {width}:\n{view}"
            );
            assert!(view.contains(&"─".repeat(width)));
            // Every non-URL line (excluding the fixed header line) fits within width.
            for line in view.lines().skip(1) {
                if line.trim().starts_with("http://") || line.trim().starts_with("https://") {
                    continue;
                }
                assert!(
                    display_width(line) <= width,
                    "line exceeds width {width} (got {}): {line:?}",
                    display_width(line)
                );
            }
        }
        // CJK wrapping makes progress even at width 1 and never drops characters.
        let wrapped = wrap_text("退出后，分享将结束", 10);
        assert_eq!(wrapped.concat(), "退出后，分享将结束");
        assert!(wrapped.iter().all(|line| display_width(line) <= 10));
        assert!(!wrapped.iter().any(|line| line.starts_with('，')));
        assert_eq!(wrap_text("退出", 1), vec!["退", "出"]);

        // Long exported report paths (>80 chars) stay unbroken on their own line for copy-paste.
        let long_path = r"C:\Users\example-user\AppData\Local\Piik\channel-app\diagnostics\piik-app-report-20261211-093000.zip";
        assert!(long_path.len() > 80);
        for width in [20, 32, 64, 80] {
            let plain = format_feedback_literal(
                Feedback::Success,
                "App report saved / App 报告已保存",
                long_path,
                width,
                false,
            );
            let colored = format_feedback_literal(
                Feedback::Success,
                "App report saved / App 报告已保存",
                long_path,
                width,
                true,
            );
            assert!(!plain.contains('\x1b'));
            assert!(colored.contains('\x1b'));
            assert_eq!(strip_ansi(&colored), plain);
            assert!(
                plain.lines().any(|line| line.trim() == long_path),
                "report path broken at width {width}:\n{plain}"
            );
            for line in plain.lines().filter(|line| line.trim() != long_path) {
                assert!(
                    display_width(line) <= width,
                    "label line exceeds width {width}: {line:?}"
                );
            }
        }
    }

    #[test]
    fn input_commands_and_quit_confirmation_cover_all_actions() {
        assert_eq!(command(" o "), Command::Launcher);
        assert_eq!(command("s"), Command::Site);
        assert_eq!(command("R"), Command::Refresh);
        assert_eq!(command(" D "), Command::Diagnostics);
        assert_eq!(command("?"), Command::Help);
        assert_eq!(command("h"), Command::Help);
        assert_eq!(command("HELP"), Command::Help);
        assert_eq!(command(" Q "), Command::Quit);
        assert_eq!(command("quit"), Command::Quit);
        assert_eq!(command("y"), Command::ConfirmQuit { remember: false });
        assert_eq!(command(" Y! "), Command::ConfirmQuit { remember: true });
        assert_eq!(command("n"), Command::Continue);
        assert_eq!(command("   "), Command::Empty);
        assert_eq!(command("open a different site"), Command::Unknown);

        let rooms = render_quit_prompt(QuitImpact { rooms: true, sharing: false }, 60, false);
        assert!(rooms.contains("rooms temporarily unavailable"));
        assert!(rooms.contains("[Y]"));
        assert!(rooms.contains("[Y!]"));
        assert!(rooms.contains("[Enter]"));

        let sharing = render_quit_prompt(QuitImpact { rooms: false, sharing: true }, 60, false);
        assert!(sharing.contains("end your current sharing"));

        let both = render_quit_prompt(QuitImpact { rooms: true, sharing: true }, 80, false);
        assert!(both.contains("end your sharing and make rooms temporarily unavailable"));
        let both_narrow = render_quit_prompt(QuitImpact { rooms: true, sharing: true }, 48, false);
        let collapsed: String = both_narrow.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(collapsed.contains("end your sharing and make rooms temporarily unavailable"));
        assert!(both_narrow.lines().all(|line| display_width(line) <= 48));
    }

    #[test]
    fn redaction_strips_url_credentials_queries_fragments_and_control_chars() {
        assert_eq!(
            safe_display_url("https://alice:supersecret@example.com/room?token=xyz#owner=key"),
            Some("https://example.com/room".into())
        );
        assert_eq!(
            safe_display_url("http://127.0.0.1:8787/?piik-app-port=39721#owner=secret"),
            Some("http://127.0.0.1:8787/".into())
        );
        assert_eq!(
            safe_display_url("http://127.0.0.1:8787"),
            Some("http://127.0.0.1:8787".into())
        );
        assert_eq!(safe_display_url("https://evil.invalid/\x1b[31m"), None);
        assert_eq!(safe_display_url("javascript:alert(1)"), None);
        assert_eq!(clean("x\u{1b}[31m\ny"), "x [31m y");

        let leaky = json!({
            "target": "http://127.0.0.1:8787/?piik-app-port=39721#owner=topsecret&launch=ticket123",
            "token": "bearer-raw-token",
            "detail": "raw private detail",
            "localSite": "http://user:pass@127.0.0.1:8787?token=localtok#frag1",
            "ownedSites": [
                "http://127.0.0.1:8787",
                "https://owner:pw@demo.trycloudflare.com?access=rawkey#owner=secret2"
            ],
            "invitation": {
                "state": "published",
                "origin": "https://owner:pw@demo.trycloudflare.com?access=rawkey#owner=secret2"
            }
        });
        let view = render(&leaky, QuitImpact::default(), None, None, 72, false);
        assert!(view.contains("http://127.0.0.1:8787"));
        assert!(view.contains("https://demo.trycloudflare.com"));
        for forbidden in [
            "topsecret",
            "ticket123",
            "bearer-raw-token",
            "raw private detail",
            "user:pass",
            "localtok",
            "frag1",
            "owner:pw",
            "rawkey",
            "secret2",
            "piik-app",
        ] {
            assert!(!view.contains(forbidden), "leaked {forbidden:?}:\n{view}");
        }
    }

    #[test]
    fn unix_canonical_input_cancels_any_escaped_line_without_submitting() {
        let mut input = CanonicalLineInput::default();

        // Any Esc byte on a cooked Unix line cancels instead of submitting buffered commands.
        assert_eq!(input.push_bytes(b"y!\x1b\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"d\x1b\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"\x1b\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"y!\x1bx\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"y!\x1by!\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"y!\x1b\x1b\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"y!\x1b[\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"y!\x1bO\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"y!\x1b[A\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"y!\x1b\r\n"), vec![Command::Cancel]);

        // Split reads across EOF flush or chunk boundaries retain the Esc cancellation until LF.
        assert_eq!(input.push_bytes(b"y!"), vec![]);
        assert_eq!(input.push_bytes(b"\x1b\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"y!\x1b"), vec![]);
        assert_eq!(input.push_bytes(b"\n"), vec![Command::Cancel]);
        assert_eq!(input.push_bytes(b"d\x1b"), vec![]);
        assert_eq!(input.push_bytes(b"d\n"), vec![Command::Cancel]);

        // Plain commands before and after canceled lines still submit normally.
        assert_eq!(
            input.push_bytes(b"y!\x1b\ny!\nd\no\ns\nr\n?\nq\nn\n\n"),
            vec![
                Command::Cancel,
                Command::ConfirmQuit { remember: true },
                Command::Diagnostics,
                Command::Launcher,
                Command::Site,
                Command::Refresh,
                Command::Help,
                Command::Quit,
                Command::Continue,
                Command::Empty,
            ]
        );
        assert_eq!(
            input.push_bytes(b" Y! \r\n"),
            vec![Command::ConfirmQuit { remember: true }]
        );

        // Oversized and non-UTF-8 lines never truncate into valid commands, while Esc still cancels.
        let mut spaces_then_y = vec![b' '; MAX_CANONICAL_LINE_BYTES + 4];
        spaces_then_y.extend_from_slice(b"y!\n");
        assert_eq!(input.push_bytes(&spaces_then_y), vec![Command::Unknown]);

        let mut oversized_escaped = vec![b'a'; MAX_CANONICAL_LINE_BYTES + 4];
        oversized_escaped.extend_from_slice(b"\x1b\n");
        assert_eq!(input.push_bytes(&oversized_escaped), vec![Command::Cancel]);

        assert_eq!(input.push_bytes(b"y!\xff\n"), vec![Command::Unknown]);
        assert_eq!(input.push_bytes(b"\xff\x1b\n"), vec![Command::Cancel]);
    }

    #[test]
    fn key_event_input_preserves_windows_editing_and_rejects_modified_enter() {
        let press = |code, modifiers| KeyEvent::new_with_kind(code, modifiers, KeyEventKind::Press);
        let release = |code| KeyEvent::new_with_kind(code, KeyModifiers::NONE, KeyEventKind::Release);

        let mut input = KeyLineInput::default();
        assert_eq!(
            input.handle(press(KeyCode::Char('y'), KeyModifiers::NONE)),
            KeyEffect::EchoChar('y')
        );
        assert_eq!(input.handle(release(KeyCode::Char('y'))), KeyEffect::None);
        assert_eq!(
            input.handle(press(KeyCode::Char('!'), KeyModifiers::SHIFT)),
            KeyEffect::EchoChar('!')
        );
        // Alt+Enter cancels and clears buffered text instead of submitting Y!.
        assert_eq!(
            input.handle(press(KeyCode::Enter, KeyModifiers::ALT)),
            KeyEffect::Cancel {
                erase: vec!['!', 'y'],
            }
        );

        // D + Alt+Enter cancels without starting diagnostics export.
        assert_eq!(
            input.handle(press(KeyCode::Char('d'), KeyModifiers::NONE)),
            KeyEffect::EchoChar('d')
        );
        assert_eq!(
            input.handle(press(KeyCode::Enter, KeyModifiers::ALT)),
            KeyEffect::Cancel { erase: vec!['d'] }
        );

        // Alt+char clears buffered text and taints an immediate Enter as Cancel.
        assert_eq!(
            input.handle(press(KeyCode::Char('y'), KeyModifiers::NONE)),
            KeyEffect::EchoChar('y')
        );
        assert_eq!(
            input.handle(press(KeyCode::Char('!'), KeyModifiers::SHIFT)),
            KeyEffect::EchoChar('!')
        );
        assert_eq!(
            input.handle(press(KeyCode::Char('x'), KeyModifiers::ALT)),
            KeyEffect::EraseChars(vec!['!', 'y'])
        );
        assert_eq!(
            input.handle(press(KeyCode::Enter, KeyModifiers::NONE)),
            KeyEffect::Cancel { erase: vec![] }
        );

        // Ctrl+Enter never submits buffered input.
        assert_eq!(
            input.handle(press(KeyCode::Char('y'), KeyModifiers::NONE)),
            KeyEffect::EchoChar('y')
        );
        assert_eq!(
            input.handle(press(KeyCode::Enter, KeyModifiers::CONTROL)),
            KeyEffect::None
        );

        // Windows Esc erases non-empty input in place, and cancels when the line is empty.
        assert_eq!(
            input.handle(press(KeyCode::Esc, KeyModifiers::NONE)),
            KeyEffect::EraseChars(vec!['y'])
        );
        assert_eq!(
            input.handle(press(KeyCode::Esc, KeyModifiers::NONE)),
            KeyEffect::Cancel { erase: vec![] }
        );

        // Backspace, AltGr (Ctrl+Alt), and plain Enter submission stay intact.
        assert_eq!(
            input.handle(press(KeyCode::Char('o'), KeyModifiers::NONE)),
            KeyEffect::EchoChar('o')
        );
        assert_eq!(
            input.handle(press(
                KeyCode::Char('@'),
                KeyModifiers::CONTROL | KeyModifiers::ALT
            )),
            KeyEffect::EchoChar('@')
        );
        assert_eq!(
            input.handle(press(KeyCode::Backspace, KeyModifiers::NONE)),
            KeyEffect::EraseChars(vec!['@'])
        );
        assert_eq!(
            input.handle(press(KeyCode::Enter, KeyModifiers::NONE)),
            KeyEffect::Submit(Command::Launcher)
        );
    }

    #[test]
    fn the_app_report_is_offered_with_nothing_switched_on() {
        let view = render(&json!({}), QuitImpact::default(), None, None, 60, false);
        assert!(view.contains("Export App report"));
        assert!(!view.contains("Enable Debug"));
    }
}
