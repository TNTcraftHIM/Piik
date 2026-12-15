//! The terminal presents App lifecycle events; the launcher owns their state.
use std::{ffi::OsStr, io::IsTerminal};

pub(super) fn is_dumb_term() -> bool {
    std::env::var("TERM").is_ok_and(|term| term.eq_ignore_ascii_case("dumb"))
}

pub(super) fn supports_color() -> bool {
    let no_color = std::env::var_os("NO_COLOR");
    let term = std::env::var("TERM").ok();
    let vt_hint = std::env::var_os("WT_SESSION").is_some()
        || std::env::var_os("COLORTERM").is_some_and(|value| !value.is_empty())
        || std::env::var_os("TERM_PROGRAM").is_some_and(|value| !value.is_empty())
        || std::env::var_os("ANSICON").is_some()
        || std::env::var("ConEmuANSI").is_ok_and(|value| value.eq_ignore_ascii_case("ON"));
    supports_color_from(
        std::io::stderr().is_terminal(),
        no_color.as_deref(),
        term.as_deref(),
        vt_hint,
    )
}

pub(super) fn supports_color_from(
    is_tty: bool,
    no_color: Option<&OsStr>,
    term: Option<&str>,
    vt_hint: bool,
) -> bool {
    if !is_tty || no_color.is_some_and(|value| !value.is_empty()) {
        return false;
    }
    match term {
        Some(term) => !term.is_empty() && !term.eq_ignore_ascii_case("dumb"),
        None => vt_hint,
    }
}

pub(super) struct Console {
    language: Option<&'static str>,
    color: bool,
}

impl Console {
    pub fn new(language: Option<&str>) -> Self {
        let language = match language {
            Some("zh" | "zh-Hant") => Some("zh"),
            Some("en") => Some("en"),
            _ => None,
        };
        Self {
            language,
            color: supports_color(),
        }
    }

    fn text(&self, english: &str, chinese: &str) -> String {
        text(self.language, english, chinese)
    }

    fn paint(&self, code: u8, text: &str) -> String {
        if self.color {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.into()
        }
    }

    pub fn startup(&self, version: &str, revision: &str, port: u16) {
        let revision =
            if revision.len() == 40 && revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                &revision[..7]
            } else {
                revision
            };
        eprintln!(
            "Piik App {version} [{revision}]\n{}",
            self.paint(32, &self.text("App is ready", "App 已就绪"))
        );
        self.launcher(port);
        eprintln!("\n {}\n", self.text("Ctrl+C to quit", "按 Ctrl+C 正常退出"));
    }

    fn launcher(&self, port: u16) {
        eprintln!(
            "\n {}\n {}",
            self.text("App launcher", "App 启动页"),
            self.paint(34, &format!("http://127.0.0.1:{port}/app"))
        );
    }

    pub fn starting(&self, public: bool) {
        let label = if public {
            self.text("Preparing public channel address...", "正在准备频道公网地址…")
        } else {
            self.text("Starting local network...", "正在启动局域网…")
        };
        eprintln!("\n {}", self.paint(34, &label));
    }

    pub fn ready(&self, local: &str, invitation: Option<&str>, configured_public: bool) {
        eprintln!(
            "\n {}",
            self.paint(32, &self.text("Channel ready", "频道已就绪"))
        );
        for address in site_addresses(
            self.language,
            Some(local),
            invitation,
            configured_public,
        )
        .into_iter()
        .flatten()
        {
            eprintln!("{address}");
        }
    }

    /// A site that stays up says in its terminal when it has a public address and when it has none.
    pub fn invitation(&self, address: &super::tunnel::Address) {
        use super::tunnel::Address;
        match address {
            Address::Published { origin, .. } => {
                eprintln!("\n {}", self.paint(32, &self.text("Public address", "公网地址")));
                eprintln!("  {origin}");
            }
            Address::AlternativePending => eprintln!(
                "\n {}", self.paint(34, &self.text("Requesting an address from localhost.run", "正在通过 localhost.run 申请地址"))
            ),
            Address::Acquiring { attempt } => eprintln!(
                "\n {}",
                self.paint(34, &self.text(
                    &format!("Requesting a public address (attempt {attempt})"),
                    &format!("正在第 {attempt} 次申请公网地址"),
                ))
            ),
            Address::Waiting { attempt, retry_at, failure, .. } => {
                let reason = address_failure(self.language, &failure.provider().unwrap_or_default());
                let remaining = retry_at.saturating_duration_since(tokio::time::Instant::now());
                let seconds = remaining.as_secs() + u64::from(remaining.subsec_nanos() != 0);
                eprintln!(
                    "\n {}",
                    self.paint(34, &self.text(
                        &format!("Public address request {attempt} failed. {reason} Retrying in {seconds}s."),
                        &format!("第 {attempt} 次公网地址申请失败。{reason}{seconds} 秒后重试。"),
                    ))
                );
            }
            Address::Unavailable(_) => eprintln!(
                "\n {}\n {}",
                self.paint(31, &self.text("No public address", "暂无公网地址")),
                self.text(
                    "The channel is still running here. Ask for an address in the App launcher.",
                    "频道仍在本机运行。请在 App 启动页重新获取地址。",
                )
            ),
        }
    }

    pub fn invitation_unanswered(&self) {
        eprintln!(" {}", self.text(
            "The last check could not open the public address.",
            "上次检查未能打开公网地址。",
        ));
    }

    pub fn failed(&self, port: u16) {
        eprintln!(
            "\n {}\n {}",
            self.paint(31, &self.text("Channel unavailable", "频道暂不可用")),
            self.text(
                "Open the App launcher to try again.",
                "请在 App 启动页重试。",
            )
        );
        self.launcher(port);
    }

    pub fn stopped(&self) {
        eprintln!("\n {}", self.text("App stopped", "App 已退出"));
    }
}

fn text(language: Option<&str>, english: &str, chinese: &str) -> String {
    match language {
        Some("en") => english.into(),
        Some("zh") => chinese.into(),
        _ => format!("{english} / {chinese}"),
    }
}

pub(super) fn address_failure(language: Option<&str>, provider: &serde_json::Value) -> String {
    match provider["stage"].as_str() {
        Some("allocation-http-status") => match provider["httpStatus"].as_u64() {
            Some(429) => text(language, "Cloudflare rate limit (HTTP 429).", "Cloudflare 限流（HTTP 429）。"),
            Some(status @ 100..=599) => format!("HTTP {status}."),
            _ => text(language, "Address request failed.", "未能获取地址。"),
        },
        Some("requesting-address" | "address-request-failed" | "address-response-invalid" | "address-rejected") =>
            text(language, "Could not get an address from Cloudflare.", "未能从 Cloudflare 获取地址。"),
        Some("awaiting-edge-registration") =>
            text(language, "Address assigned, but the tunnel could not connect.", "已获取地址，但隧道未能连通。"),
        Some("edge-registered") => text(language, "Tunnel disconnected.", "隧道已断开。"),
        _ => text(language, "Check the diagnostic report.", "请查看诊断报告。"),
    }
}

fn site_addresses(
    language: Option<&str>,
    local: Option<&str>,
    invitation: Option<&str>,
    configured_public: bool,
) -> [Option<String>; 2] {
    let (invitation_english, invitation_chinese) = if configured_public {
        ("Configured public address", "已配置的公开地址")
    } else {
        ("Channel address", "频道地址")
    };
    [
        ("Local entry", "本机入口", local),
        (invitation_english, invitation_chinese, invitation),
    ]
    .map(|(english, chinese, value)| {
        Some(format!("{}\n  {}", text(language, english, chinese), value?))
    })
}
