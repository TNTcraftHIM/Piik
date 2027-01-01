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
            self.paint(34, &super::launcher_address(port))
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

    pub fn ready(&self, local: &str, invitation: Option<&str>, fixed: bool) {
        eprintln!(
            "\n {}",
            self.paint(32, &if fixed {
                self.text("Local channel ready", "本机频道已就绪")
            } else {
                self.text("Channel ready", "频道已就绪")
            })
        );
        for address in site_addresses(self.language, Some(local), invitation)
        .into_iter()
        .flatten()
        {
            eprintln!("{address}");
        }
    }

    pub fn tunnel(&self, view: &serde_json::Value, invitation: Option<&str>) {
        eprintln!(" {}", tunnel_text(self.language, view));
        if let Some(origin) = tunnel_origin(view, invitation) {
            eprintln!(" {}\n  {origin}", self.text("Channel address", "频道地址"));
        }
    }

    /// A site that stays up says in its terminal when it has a public address and when it has none.
    pub fn invitation(&self, address: &super::cloudflared::Address) {
        use super::cloudflared::Address;
        match address {
            Address::Published { origin, .. } => {
                eprintln!("\n {}", self.paint(32, &self.text("Channel address", "频道地址")));
                eprintln!("  {origin}");
            }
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
            Address::Unavailable(ended) if ended.reason == "tunnel-stopped" => {
                eprintln!("\n {}", address_stopped(self.language));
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

// A reconnect may keep the invitation. A saved registration alone never publishes one.
pub(super) fn tunnel_origin<'a>(view: &serde_json::Value, invitation: Option<&'a str>) -> Option<&'a str> {
    let origin = invitation?;
    let published = matches!(view["state"].as_str(), Some("active" | "connecting"))
        || (view["state"] == "unavailable" && view["retryAfterMs"].is_u64());
    (published && view["url"] == origin && view["check"] != "different_channel"
        && view["retiring"] != true).then_some(origin)
}

pub(super) fn tunnel_text(language: Option<&str>, view: &serde_json::Value) -> String {
    let (en, zh) = match view["state"].as_str() {
        Some("connecting") => ("Connecting to Piik Tunnel…", "正在连接 Piik 隧道…"),
        Some("retiring") => ("Revoking the public address…", "正在作废公网地址…"),
        Some("active") => match view["check"].as_str() {
            Some("different_channel") => ("Public address points to another channel", "公网地址指向其他频道"),
            Some("unverified") => ("Public address published, local check failed", "公网地址已发布，本机检查未通过"),
            Some("verified") => ("Public address verified from this device", "本机已验证公网地址"),
            _ => ("Public address published", "公网地址已发布"),
        },
        _ => match view["reason"].as_str() {
            Some("join_key") => ("Check the tunnel join key in the launcher", "请在启动页检查隧道准入码"),
            Some("credential") => ("Tunnel authorization invalid", "隧道授权已失效"),
            Some("superseded") => ("This address is in use on another device", "此地址正在另一台设备上使用"),
            Some("retired") => ("Public address revoked", "公网地址已作废"),
            Some("version_retired") => ("Update Piik to use this tunnel", "请更新 Piik 后再使用隧道"),
            Some("rate_limited") => ("Tunnel requests limited", "隧道请求已限流"),
            Some("capacity") => ("Tunnel server temporarily unavailable", "隧道服务暂时不可用"),
            Some("invalid_origin") => ("Invalid tunnel address", "隧道地址无效"),
            Some("rejected") => ("Tunnel request rejected", "隧道请求被拒绝"),
            Some("storage") => ("Could not save the tunnel settings", "无法保存隧道设置"),
            Some("transport") => ("Tunnel disconnected", "隧道连接失败"),
            Some("different_channel") => ("Saved address belongs to another channel", "保存的地址属于其他频道"),
            _ => ("Public address offline. Check the launcher.", "公网地址离线，请检查启动页。"),
        },
    };
    let mut message = text(language, en, zh);
    if let Some(ms) = view["retryAfterMs"].as_u64() {
        let seconds = ms.div_ceil(1000);
        message.push_str(&text(language, &format!(". Retrying in {seconds}s"), &format!("。{seconds} 秒后自动重试")));
    }
    if let Some(ms) = view["manualRetryAfterMs"].as_u64().filter(|ms| *ms > 0) {
        let seconds = ms.div_ceil(1000);
        message.push_str(&text(language, &format!(". Manual retry in {seconds}s"), &format!("。{seconds} 秒后可手动重试")));
    }
    message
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

pub(super) fn address_stopped(language: Option<&str>) -> String {
    text(language, "Address requests stopped. Your channel is still running.", "已停止申请临时地址，频道仍在运行。")
}

fn site_addresses(
    language: Option<&str>,
    local: Option<&str>,
    invitation: Option<&str>,
) -> [Option<String>; 2] {
    [
        ("Local entry", "本机入口", local),
        ("Channel address", "频道地址", invitation),
    ]
    .map(|(english, chinese, value)| {
        Some(format!("{}\n  {}", text(language, english, chinese), value?))
    })
}

#[cfg(test)]
mod tests {
    use super::site_addresses;

    #[test]
    fn channel_address_keeps_its_label_and_the_local_entry_stays_distinct() {
        let local = "http://127.0.0.1:8787";
        let url = "https://channel.invalid";
        for (lang, entry, channel) in [
            (Some("en"), "Local entry", "Channel address"),
            (Some("zh"), "本机入口", "频道地址"),
            (None, "Local entry / 本机入口", "Channel address / 频道地址"),
        ] {
            let expected = Some(format!("{entry}\n  {local}"));
            assert_eq!(site_addresses(lang, Some(local), Some(url)),
                [expected.clone(), Some(format!("{channel}\n  {url}"))]);
            assert_eq!(site_addresses(lang, Some(local), None), [expected, None]);
        }
    }
}
