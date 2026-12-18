//! Operator pages belong to the tunnel node. Only public links enter a channel document.
use super::{method_not_allowed, TunnelConfig};
use crate::web::{escape_html_attr, frontend_with_page_data};
use anyhow::{anyhow, ensure, Context, Result};
use axum::{
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{Html, IntoResponse, Response},
    Router,
};
use bytes::Bytes;
use std::{
    path::{Path as FilePath, PathBuf},
    sync::OnceLock,
    time::Duration,
};

#[cfg(test)]
#[path = "pages_tests.rs"]
mod tests;

const OFFLINE_PAGE: &str = include_str!("../link_offline.html");
pub(super) const OFFLINE_DEFAULT_CSP: &str = "default-src 'none'; style-src 'sha256-u60SZcr9lbyx18/VqhdHZ53HLis62ns1g7i4Y5AGQHk='; script-src 'sha256-yVgwcxQbVw/3e7aO1hb3uJXT45ufPaFy7RP5fDDzXxk='; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
pub(super) const OFFLINE_CUSTOM_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
pub(super) const CONTROL_LOCAL_PAGE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; font-src data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const OFFLINE_REMOTE_SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(5);
const GLOBE_ICON_SVG: &str = "<svg width=\"16\" height=\"16\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M3 12h18\"/><path d=\"M12 3c2.5 2.6 3.9 5.6 3.9 9s-1.4 6.4-3.9 9c-2.5-2.6-3.9-5.6-3.9-9S9.5 5.6 12 3Z\"/></svg>";
pub(super) const MAX_OPERATOR_PAGE_BYTES: usize = 256 * 1024;
pub(super) const MAX_TUNNEL_LINKS: usize = 5;
const MAX_TUNNEL_LINK_TITLE_CHARS: usize = 80;

/// One validated operator page source: either a remote HTTPS URL (or loopback HTTP for
/// local testing) or a local static `.html`/`.htm` file read into memory at startup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TunnelPageSource {
    Remote(String),
    LocalFile(PathBuf),
}

/// One validated operator menu entry before local files are bound to public `control_host` URLs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TunnelPageLink {
    pub title: String,
    pub source: TunnelPageSource,
}

/// One parsed `--tunnel-url` / `PIIK_TUNNEL_URLS` entry: either an ordinary menu link or the
/// optional `404` offline page override.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum TunnelUrlEntry {
    Link(TunnelPageLink),
    OfflinePage(TunnelPageSource),
}

/// Collected operator pages validated from CLI `--tunnel-url` or env `PIIK_TUNNEL_URLS`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct TunnelPages {
    pub links: Vec<TunnelPageLink>,
    pub offline_page: Option<TunnelPageSource>,
}

/// One resolved public operator link injected into hosted pages (`#piik-tunnel`) and default 404 pages.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
struct TunnelLink {
    title: String,
    url: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawTunnelUrl {
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    title: Option<String>,
    url: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TunnelPageMetadata<'a> {
    tunnel_domain: &'a str,
    links: &'a [TunnelLink],
}

fn single_line(value: &str) -> bool {
    !value
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
}

/// Detect RFC 3986 URL schemes of length >= 2 (so single-letter Windows drives like `C:\...`
/// stay local paths while `https:`, `http:`, `javascript:`, `file:`, `mailto:` route to URL checks).
fn has_url_scheme(value: &str) -> bool {
    let Some((scheme, _)) = value.split_once(':') else {
        return false;
    };
    let bytes = scheme.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

/// Validate a remote operator page URL.
/// Requires HTTPS (plain HTTP is allowed only for loopback test hosts when `public_scheme == "http"`),
/// forbids embedded credentials and ASCII control characters.
fn parse_tunnel_remote_url(raw: &str, public_scheme: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && single_line(raw),
        "tunnel URL must be a non-empty URL without control characters"
    );
    let url = url::Url::parse(trimmed).context("tunnel URL must be a valid URL")?;
    let host = url
        .host()
        .ok_or_else(|| anyhow!("tunnel URL must include a host"))?;
    let loopback = match host {
        url::Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    };
    match url.scheme() {
        "https" => {}
        "http" if public_scheme.eq_ignore_ascii_case("http") && loopback => {}
        _ => anyhow::bail!("tunnel URL must use https (http is allowed only for loopback testing)"),
    }
    ensure!(
        url.username().is_empty() && url.password().is_none(),
        "tunnel URL must not include credentials"
    );
    Ok(url.into())
}

fn validate_local_html_path(path: &FilePath) -> Result<()> {
    let text = path
        .to_str()
        .ok_or_else(|| anyhow!("local tunnel page path must be valid Unicode"))?;
    let trimmed = text.trim();
    ensure!(
        !trimmed.is_empty() && single_line(text),
        "local tunnel page path must be non-empty without control characters"
    );
    ensure!(
        path.file_name().is_some(),
        "local tunnel page path must name an .html or .htm file"
    );
    let is_html = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"));
    ensure!(
        is_html,
        "tunnel page source must be an https:// URL or a local .html/.htm file path"
    );
    Ok(())
}

/// Parse one unified operator page source: either a remote HTTPS URL (or loopback HTTP for
/// local testing) or a local `.html`/`.htm` file path.
fn parse_tunnel_page_source(raw: &str, public_scheme: &str) -> Result<TunnelPageSource> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && single_line(raw),
        "tunnel page source must be non-empty without control characters"
    );
    if has_url_scheme(trimmed) {
        return parse_tunnel_remote_url(trimmed, public_scheme).map(TunnelPageSource::Remote);
    }
    let path = PathBuf::from(trimmed);
    validate_local_html_path(&path)?;
    Ok(TunnelPageSource::LocalFile(path))
}

pub(super) fn validate_tunnel_page_source(
    source: &TunnelPageSource,
    public_scheme: &str,
) -> Result<()> {
    match source {
        TunnelPageSource::Remote(url) => {
            parse_tunnel_remote_url(url, public_scheme)?;
            Ok(())
        }
        TunnelPageSource::LocalFile(path) => validate_local_html_path(path),
    }
}

/// Validate a single-line plain-text custom title for an operator link.
fn parse_tunnel_link_title(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && single_line(raw),
        "tunnel link title must be a non-empty single-line string without control characters"
    );
    ensure!(
        trimmed.chars().count() <= MAX_TUNNEL_LINK_TITLE_CHARS,
        "tunnel link title must be at most {MAX_TUNNEL_LINK_TITLE_CHARS} characters"
    );
    Ok(trimmed.to_owned())
}

fn fallback_source_title(source: &TunnelPageSource) -> Result<String> {
    match source {
        TunnelPageSource::Remote(url) => Ok(url::Url::parse(url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
            .unwrap_or_else(|| url.to_owned())),
        TunnelPageSource::LocalFile(path) => {
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .ok_or_else(|| anyhow!("local tunnel page filename must be valid Unicode"))?;
            parse_tunnel_link_title(stem)
        }
    }
}

fn normalize_tunnel_link(
    raw_title: Option<&str>,
    raw_source: &str,
    public_scheme: &str,
) -> Result<TunnelPageLink> {
    let source = parse_tunnel_page_source(raw_source, public_scheme)?;
    let title = match raw_title {
        Some(value) => parse_tunnel_link_title(value)?,
        None => fallback_source_title(&source)?,
    };
    Ok(TunnelPageLink { title, source })
}

/// Parse one CLI `--tunnel-url` argument: `source`, `title=source`, or `404=source`.
/// Use an explicit path prefix such as ./ for filenames containing an equals sign.
pub(super) fn parse_tunnel_url_spec(raw: &str, public_scheme: &str) -> Result<TunnelUrlEntry> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && single_line(raw),
        "tunnel URL must be a non-empty single-line value without control characters"
    );
    // Do not split query strings or explicit local paths at a literal '='.
    let path = trimmed.starts_with(['/', '\\'])
        || ["./", "../", ".\\", "..\\"]
            .iter()
            .any(|prefix| trimmed.starts_with(prefix))
        || matches!(trimmed.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic());
    let (title, source) = if path || has_url_scheme(trimmed) {
        (None, trimmed)
    } else if let Some((key, source)) = trimmed.split_once('=') {
        if key.trim() == "404" {
            return parse_tunnel_page_source(source, public_scheme)
                .map(TunnelUrlEntry::OfflinePage);
        }
        (Some(key), source)
    } else {
        (None, trimmed)
    };
    normalize_tunnel_link(title, source, public_scheme).map(TunnelUrlEntry::Link)
}

pub(super) fn collect_tunnel_url_entries(
    entries: impl IntoIterator<Item = Result<TunnelUrlEntry>>,
) -> Result<TunnelPages> {
    let mut pages = TunnelPages::default();
    for entry in entries {
        match entry? {
            TunnelUrlEntry::Link(link) => {
                ensure!(
                    pages.links.len() < MAX_TUNNEL_LINKS,
                    "at most {MAX_TUNNEL_LINKS} tunnel links may be configured"
                );
                pages.links.push(link);
            }
            TunnelUrlEntry::OfflinePage(source) => {
                ensure!(
                    pages.offline_page.is_none(),
                    "at most one 404 offline page may be configured"
                );
                pages.offline_page = Some(source);
            }
        }
    }
    Ok(pages)
}

/// Parse `PIIK_TUNNEL_URLS` JSON array (ordinary `{"title":"...","url":"..."}` links, max 5,
/// plus optional `{"kind":"404","url":"..."}` offline page override).
pub(super) fn parse_tunnel_urls_json(raw: &str, public_scheme: &str) -> Result<TunnelPages> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(TunnelPages::default());
    }
    let parsed: Vec<RawTunnelUrl> = serde_json::from_str(trimmed).context(
        "PIIK_TUNNEL_URLS must be a JSON array of {\"url\", optional \"title\" | \"kind\":\"404\"} objects",
    )?;
    collect_tunnel_url_entries(parsed.into_iter().map(|entry| {
        if let Some(kind) = entry.kind.as_deref() {
            ensure!(
                kind == "404",
                "unsupported PIIK_TUNNEL_URLS kind {kind:?} (only \"404\" is supported)"
            );
            ensure!(
                entry.title.is_none(),
                "PIIK_TUNNEL_URLS 404 entry must not set title"
            );
            let source = parse_tunnel_page_source(&entry.url, public_scheme)?;
            Ok(TunnelUrlEntry::OfflinePage(source))
        } else {
            normalize_tunnel_link(entry.title.as_deref(), &entry.url, public_scheme)
                .map(TunnelUrlEntry::Link)
        }
    }))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OfflineLocale {
    En = 0,
    ZhHans = 1,
    ZhHant = 2,
    Ja = 3,
    Ko = 4,
}

impl OfflineLocale {
    const ALL: [Self; 5] = [Self::En, Self::ZhHans, Self::ZhHant, Self::Ja, Self::Ko];

    fn copy(
        self,
    ) -> (
        &'static str,
        &'static str,
        &'static str,
        &'static str,
        &'static str,
    ) {
        match self {
            Self::En => (
                "en",
                "Link unavailable - Piik",
                "This channel link can’t be opened right now",
                "The channel may not be open yet, or the link has changed. Try again later, or ask whoever sent it to you for a new one.",
                "Try again",
            ),
            Self::ZhHans => (
                "zh-CN",
                "频道链接打不开 - Piik",
                "这个频道链接现在打不开",
                "频道可能还没开，或者链接已经换了。请稍后再试，或向发链接给你的人要个新的。",
                "再试一次",
            ),
            Self::ZhHant => (
                "zh-Hant",
                "頻道連結打不開 - Piik",
                "這個頻道連結現在打不開",
                "頻道可能還沒開，或者連結已經換了。請稍後再試，或向發連結給你的人要個新的。",
                "再試一次",
            ),
            Self::Ja => (
                "ja",
                "チャンネルリンクを開けません - Piik",
                "このチャンネルリンクは現在開けません",
                "チャンネルがまだ開いていないか、リンクが変更された可能性があります。しばらくしてからもう一度お試しいただくか、リンクを送った相手に新しいものを尋ねてください。",
                "もう一度試す",
            ),
            Self::Ko => (
                "ko",
                "채널 링크를 열 수 없습니다 - Piik",
                "이 채널 링크를 지금은 열 수 없습니다",
                "채널이 아직 열리지 않았거나 링크가 바뀌었을 수 있습니다. 잠시 후 다시 시도하거나 링크를 보낸 사람에게 새 링크를 요청하세요.",
                "다시 시도",
            ),
        }
    }

    fn tunnel_from(self, escaped_domain: &str) -> String {
        match self {
            Self::En => format!("From the {escaped_domain} tunnel"),
            Self::ZhHans => format!("来自 {escaped_domain} 隧道"),
            Self::ZhHant => format!("來自 {escaped_domain} 隧道"),
            Self::Ja => format!("{escaped_domain} トンネルより"),
            Self::Ko => format!("{escaped_domain} 터널 제공"),
        }
    }
}

fn match_language_tag(tag: &str) -> Option<OfflineLocale> {
    let lower = tag.trim().to_ascii_lowercase();
    if lower == "zh-hant"
        || lower.starts_with("zh-hant-")
        || matches!(lower.as_str(), "zh-tw" | "zh-hk" | "zh-mo")
        || lower.starts_with("zh-tw-")
        || lower.starts_with("zh-hk-")
        || lower.starts_with("zh-mo-")
    {
        return Some(OfflineLocale::ZhHant);
    }
    if lower == "zh" || lower.starts_with("zh-") {
        return Some(OfflineLocale::ZhHans);
    }
    if lower == "en" || lower.starts_with("en-") {
        return Some(OfflineLocale::En);
    }
    if lower == "ja" || lower.starts_with("ja-") {
        return Some(OfflineLocale::Ja);
    }
    if lower == "ko" || lower.starts_with("ko-") {
        return Some(OfflineLocale::Ko);
    }
    None
}

fn parse_accept_language_q(params: &str) -> Option<f32> {
    for param in params.split(';') {
        let Some((key, val)) = param.split_once('=') else {
            continue;
        };
        if key.trim().eq_ignore_ascii_case("q") {
            let parsed = val.trim().parse::<f32>().ok()?;
            return (parsed.is_finite() && (0.0..=1.0).contains(&parsed)).then_some(parsed);
        }
    }
    Some(1.0)
}

fn select_offline_locale(headers: &HeaderMap) -> OfflineLocale {
    let mut best: Option<(OfflineLocale, f32)> = None;
    let mut listed = [false; OfflineLocale::ALL.len()];
    let mut wildcard = 0.0_f32;
    for header_val in headers.get_all(header::ACCEPT_LANGUAGE) {
        let Ok(text) = header_val.to_str() else {
            continue;
        };
        for item in text.split(',') {
            let item = item.trim();
            if item.is_empty() {
                continue;
            }
            let (tag, q) = match item.split_once(';') {
                Some((t, params)) => match parse_accept_language_q(params) {
                    Some(q) => (t, q),
                    None => continue,
                },
                None => (item, 1.0),
            };
            if tag.trim() == "*" {
                wildcard = wildcard.max(q);
                continue;
            }
            let Some(locale) = match_language_tag(tag) else {
                continue;
            };
            listed[locale as usize] = true;
            if q > 0.0 && best.is_none_or(|(_, best_q)| q > best_q) {
                best = Some((locale, q));
            }
        }
    }
    if wildcard > best.map_or(0.0, |(_, q)| q) {
        if let Some(locale) = OfflineLocale::ALL
            .into_iter()
            .find(|locale| !listed[*locale as usize])
        {
            return locale;
        }
    }
    best.map(|(locale, _)| locale).unwrap_or(OfflineLocale::En)
}

fn render_offline_page_for_locale(
    locale: OfflineLocale,
    links: &[TunnelLink],
    tunnel_domain: &str,
) -> String {
    let (lang, title, heading, body, retry) = locale.copy();
    let footer = if links.is_empty() {
        String::new()
    } else {
        let escaped_domain = escape_html_attr(tunnel_domain);
        let from_heading = locale.tunnel_from(&escaped_domain);
        let mut items = String::new();
        for link in links {
            let escaped_url = escape_html_attr(&link.url);
            let escaped_title = escape_html_attr(&link.title);
            items.push_str(&format!(
                "<a href=\"{escaped_url}\" target=\"_blank\" rel=\"noopener noreferrer\">{GLOBE_ICON_SVG}<span class=\"t\">{escaped_title}</span><span class=\"a\" aria-hidden=\"true\">↗</span></a>"
            ));
        }
        format!(
            "\n<footer class=\"about\"><p>{from_heading}</p><div class=\"about-links\">{items}</div></footer>"
        )
    };
    OFFLINE_PAGE
        .replacen("{{LANG}}", lang, 1)
        .replacen("{{TITLE}}", title, 1)
        .replacen("{{HEADING}}", heading, 1)
        .replacen("{{BODY}}", body, 1)
        .replacen("{{RETRY}}", retry, 1)
        .replacen("{{FOOTER}}", &footer, 1)
}

fn checked_html(bytes: Vec<u8>) -> Result<Bytes> {
    ensure!(
        bytes.len() <= MAX_OPERATOR_PAGE_BYTES,
        "operator page exceeds {MAX_OPERATOR_PAGE_BYTES} bytes"
    );
    let text = std::str::from_utf8(&bytes).context("operator page must be valid UTF-8")?;
    ensure!(
        !text.trim_start_matches('\u{feff}').trim().is_empty(),
        "operator page is empty"
    );
    Ok(Bytes::from(bytes))
}

fn load_local_html_file(path: &FilePath) -> Result<Bytes> {
    use std::io::Read as _;
    // Opening a FIFO for reading can wait indefinitely. Check before opening and on the handle.
    ensure!(
        std::fs::metadata(path)?.is_file(),
        "expected a regular HTML file"
    );
    let file = std::fs::File::open(path)?;
    ensure!(file.metadata()?.is_file(), "expected a regular HTML file");
    let mut bytes = Vec::new();
    file.take((MAX_OPERATOR_PAGE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    checked_html(bytes)
}

pub(super) struct OperatorPages {
    links: Vec<TunnelLink>,
    control: Vec<Bytes>,
    defaults: [Bytes; OfflineLocale::ALL.len()],
    custom: OnceLock<Bytes>,
}

impl OperatorPages {
    pub(super) fn load(config: &TunnelConfig) -> Result<Self> {
        let local = |path: &FilePath| {
            load_local_html_file(path)
                .with_context(|| format!("load local tunnel page {}", path.display()))
        };
        let mut links = Vec::with_capacity(config.links.len());
        let mut control = Vec::new();
        for link in &config.links {
            let url = match &link.source {
                TunnelPageSource::Remote(url) => url.clone(),
                TunnelPageSource::LocalFile(path) => {
                    let url = format!("{}/_pages/{}", config.control_origin(), control.len());
                    control.push(local(path)?);
                    url
                }
            };
            links.push(TunnelLink {
                title: link.title.clone(),
                url,
            });
        }
        let custom = match &config.offline_page {
            Some(TunnelPageSource::LocalFile(path)) => OnceLock::from(local(path)?),
            _ => OnceLock::new(),
        };
        let defaults = OfflineLocale::ALL.map(|locale| {
            Bytes::from(render_offline_page_for_locale(
                locale,
                &links,
                &config.channel_domain,
            ))
        });
        Ok(Self {
            links,
            control,
            defaults,
            custom,
        })
    }

    pub(super) fn frontend(&self, config: &TunnelConfig) -> Result<Option<Router>> {
        let Some(dir) = &config.web_dir else {
            return Ok(None);
        };
        let metadata = TunnelPageMetadata {
            tunnel_domain: &config.channel_domain,
            links: &self.links,
        };
        frontend_with_page_data(
            dir,
            config.asset_base.as_ref(),
            (!self.links.is_empty()).then_some(("piik-tunnel", &metadata)),
        )
        .with_context(|| format!("Load tunnel frontend from {}", dir.display()))
        .map(Some)
    }

    pub(super) async fn load_snapshot(&self, url: &str) {
        // A proxy on the same machine may still be starting. Invalid documents need no retry.
        let mut delays = [Duration::from_secs(2), Duration::from_secs(5)].into_iter();
        loop {
            match fetch_remote_offline_snapshot(url, OFFLINE_REMOTE_SNAPSHOT_TIMEOUT).await {
                Ok(html) => {
                    let _ = self.custom.set(html);
                    return;
                }
                Err(error) => {
                    if error
                        .downcast_ref::<reqwest::Error>()
                        .is_some_and(|e| e.is_connect() || e.is_timeout())
                    {
                        if let Some(delay) = delays.next() {
                            tokio::time::sleep(delay).await;
                            continue;
                        }
                    }
                    log::warn!(target: "piik.tunnel",
                        "failed to fetch remote 404 snapshot, keeping built-in offline page: {error}");
                    return;
                }
            }
        }
    }

    pub(super) fn control_response(&self, path: &str, method: &Method) -> Option<Response> {
        let index = parse_control_page_index(path.strip_prefix("/_pages/")?)?;
        let html = self.control.get(index)?;
        Some(if matches!(*method, Method::GET | Method::HEAD) {
            page_response(StatusCode::OK, method, html, CONTROL_LOCAL_PAGE_CSP)
        } else {
            method_not_allowed("GET, HEAD")
        })
    }

    pub(super) fn offline_response(&self, method: &Method, headers: &HeaderMap) -> Response {
        let status = StatusCode::NOT_FOUND;
        let html_nav = matches!(*method, Method::GET | Method::HEAD)
            && headers
                .get_all(header::ACCEPT)
                .iter()
                .filter_map(|v| v.to_str().ok())
                .any(|v| v.contains("text/html"));
        if !html_nav {
            return (status, [(header::CACHE_CONTROL, "no-store")]).into_response();
        }
        if let Some(html) = self.custom.get() {
            return page_response(status, method, html, OFFLINE_CUSTOM_CSP);
        }
        let locale = select_offline_locale(headers);
        let mut response = page_response(
            status,
            method,
            &self.defaults[locale as usize],
            OFFLINE_DEFAULT_CSP,
        );
        response
            .headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Accept-Language"));
        response
    }
}

fn page_response(status: StatusCode, method: &Method, html: &Bytes, csp: &'static str) -> Response {
    (
        status,
        [
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (
                header::REFERRER_POLICY,
                HeaderValue::from_static("no-referrer"),
            ),
            (
                HeaderName::from_static("x-robots-tag"),
                HeaderValue::from_static("noindex, nofollow"),
            ),
            (
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(csp),
            ),
        ],
        Html(if *method == Method::HEAD {
            Bytes::new()
        } else {
            html.clone()
        }),
    )
        .into_response()
}

pub(super) async fn fetch_remote_offline_snapshot(
    raw_url: &str,
    timeout: Duration,
) -> Result<Bytes> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let parsed = url::Url::parse(raw_url).context("invalid remote 404 URL")?;
    let client = crate::outbound::client(&parsed)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .context("build HTTP client for remote 404 snapshot")?;
    let mut response = client
        .get(parsed)
        .header(reqwest::header::ACCEPT, "text/html")
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .context("fetch remote 404 snapshot")?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        "remote 404 snapshot returned HTTP {}",
        response.status()
    );
    let media_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::trim)
        .unwrap_or("");
    ensure!(
        media_type.eq_ignore_ascii_case("text/html"),
        "remote 404 snapshot Content-Type must be text/html (got {media_type:?})"
    );
    if let Some(len) = response.content_length() {
        ensure!(
            len <= MAX_OPERATOR_PAGE_BYTES as u64,
            "remote 404 snapshot exceeds {MAX_OPERATOR_PAGE_BYTES} byte limit"
        );
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .context("read remote 404 snapshot body")?
    {
        ensure!(
            bytes.len().saturating_add(chunk.len()) <= MAX_OPERATOR_PAGE_BYTES,
            "remote 404 snapshot exceeds {MAX_OPERATOR_PAGE_BYTES} byte limit"
        );
        bytes.extend_from_slice(&chunk);
    }
    checked_html(bytes)
}

fn parse_control_page_index(raw: &str) -> Option<usize> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if raw.len() > 1 && raw.starts_with('0') {
        return None;
    }
    raw.parse::<usize>().ok()
}
