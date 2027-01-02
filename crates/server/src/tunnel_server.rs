//! Self-hosted invitation tunnel node (`piik-server tunnel`, v1 contract).
//!
//! Separates the control host (`/healthz`, `/v1/channel`, `/v1/tunnel`) from per-channel
//! visitor origins (`https://<label>.<channel_domain>`). Channel ownership keys are stored
//! only as SHA-256 digests (`key_digest`); retired channels remain tombstoned permanently so
//! neither their subdomain nor their credential can ever be revived or reassigned.

mod pages;
pub use pages::{TunnelPageLink, TunnelPageSource};
use pages::{
    collect_tunnel_url_entries, parse_tunnel_url_spec, parse_tunnel_urls_json,
    validate_tunnel_page_source, OperatorPages, TunnelPages, MAX_TUNNEL_LINKS,
};

#[cfg(test)]
#[path = "tunnel_server_tests.rs"]
pub(crate) mod tests;

use crate::{
    operator_ipc,
    tunnel_protocol::{
        connection_nominated_headers, connection_nominates_protected, decode_channel_key,
        default_port_for_scheme, is_hop_by_hop, is_loopback_host, is_proxy_forwarding_header,
        is_websocket_upgrade, parse_host_header, tunnel_socket_config, ws_accept_value, ProblemDetails,
        RegisterRequest, RegisteredChannel, WsCloseState, WsIo,
        CONTROL_HTTP_TIMEOUT, H2_INITIAL_CONN_WINDOW, H2_INITIAL_STREAM_WINDOW, H2_MAX_FRAME_SIZE,
        H2_BODY_STREAMS, HEALTH_MARKER, MAX_CONTROL_BODY_BYTES, MAX_RETRY_AFTER,
        PING_INTERVAL, PONG_TIMEOUT, PROBLEM_ABOUT_BLANK, PROBLEM_CREDENTIAL, PROBLEM_JOIN_KEY,
        PROBLEM_JSON_MEDIA_TYPE, PROBLEM_RETIRED, UPSTREAM_HEADER_TIMEOUT, WS_CLOSE_GOING_AWAY,
        WS_CLOSE_MESSAGE_TOO_BIG, WS_CLOSE_NORMAL, WS_CLOSE_SUPERSEDED, WS_CLOSE_UNSUPPORTED_DATA,
    },
    web::{parse_asset_base, wait_flag, AssetBase},
};
use anyhow::{anyhow, ensure, Context, Result};
use axum::{
    body::Body,
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json, Router,
};
use bytes::{Bytes, BytesMut};
use http_body_util::BodyExt as _;
use hyper::{body::Body as _, service::Service as _};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use ring::{
    digest, hmac,
    rand::{SecureRandom, SystemRandom},
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::{
    collections::HashMap,
    fmt,
    future::Future,
    net::{IpAddr, Ipv6Addr, SocketAddr},
    path::{Path as FilePath, PathBuf},
    pin::Pin,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex as StdMutex,
    },
    task::{Context as TaskContext, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::{watch, Mutex, OwnedSemaphorePermit, Semaphore},
    time::{self, Instant},
};
use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};
use tokio_util::task::TaskTracker;

pub const DEFAULT_REGISTER_RATE_PER_MINUTE: u32 = 10;
const MINUTE: Duration = Duration::from_secs(60);
const RATE_LIMIT_MAP_PRUNE_THRESHOLD: usize = 4_096;
const IPV6_PREFIX48_LIMIT_MULTIPLIER: u32 = 4;
// Match backup upload idle time in both directions. A progressing transfer has no total deadline.
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
// Free stalled visitor windows with one ping interval left for other
// streams to finish their pending channel writes on the same carrier.
const VISITOR_WRITE_TIMEOUT: Duration =
    piik_core::wire::WS_WRITE_TIMEOUT.saturating_sub(piik_core::wire::WS_PING_INTERVAL);
const CAPACITY_RETRY_AFTER_BASE: Duration = Duration::from_secs(10);
const GRACEFUL_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const ADMIN_IPC_ENDPOINT: &str = "tunnel";
const ADMIN_IPC_TIMEOUT: Duration = Duration::from_secs(5);
const ADMIN_IPC_MAX_LINE_BYTES: u64 = 1024;
// Existing v1 credentials and tombstones use this exact prefix.
const KEY_DIGEST_PREFIX: &[u8] = b"piik-relay-key-v1:";
const JOIN_KEY_HMAC_CONTEXT: &[u8] = b"piik-tunnel-join-key-v1";
// Allocation policy belongs to this node. A channel keeps its original DNS label on re-registration.
const INITIAL_LABEL_LEN: usize = 6;
const DNS_LABEL_LIMIT: usize = 63;
const BASE32_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
const SANDBOXED_API_CSP: &str = "default-src 'none'; sandbox";
const CHANNEL_BACKUP_DISPOSITION: &str = "attachment; filename=\"piik-channel-backup.zip\"";
const ROOM_BACKUP_DISPOSITION: &str = "attachment; filename=\"piik-room-backup.zip\"";

/// Operator configuration for `piik-server tunnel`.
#[derive(Clone)]
pub struct TunnelConfig {
    /// Base domain for visitor channel subdomains (`<label>.<channel_domain>`).
    pub channel_domain: String,
    /// Exact host serving `/healthz` and `/v1/*` control routes.
    pub control_host: String,
    /// Public URL scheme advertised in `RegisteredChannel.origin` (`"https"`, or `"http"` on loopback).
    pub public_scheme: String,
    /// Optional non-default port advertised in `RegisteredChannel.origin`.
    pub public_port: Option<u16>,
    /// Optional admission secret checked via `POST /v1/channel` JSON body `{"joinKey":"..."}`.
    pub join_key: Option<String>,
    /// Optional exact reverse-proxy IPs trusted to supply `X-Forwarded-For` for registration rate limits.
    /// Empty by default (forwarding headers are ignored unless the direct TCP peer is listed here).
    pub trusted_proxies: Vec<IpAddr>,
    /// Optional operator-configured cap on concurrent active tunnels (`PIIK_TUNNEL_MAX_TUNNELS`, default: unlimited).
    pub max_tunnels: Option<usize>,
    /// Registration attempts per minute per IPv4 address or IPv6 /64. Each IPv6 /48 shares
    /// four times this limit (`PIIK_TUNNEL_REGISTER_RATE`, default: 10).
    pub register_rate_per_minute: Option<u32>,
    /// Optional static Web UI directory (`PIIK_TUNNEL_WEB_DIR` or `--web-dir`).
    /// When set, the server hosts the official Web UI itself for online channels and only
    /// forwards `/healthz`, `/channel`, and `/channel/*` into the tunnel.
    pub web_dir: Option<PathBuf>,
    /// Optional external static asset mirror (`PIIK_ASSET_BASE`) used when `web_dir` is set.
    pub asset_base: Option<AssetBase>,
    /// Optional fixed operator links (`PIIK_TUNNEL_URLS` or repeatable `--tunnel-url`, max 5).
    /// Each source may be a remote HTTPS URL (or loopback HTTP when `public_scheme == "http"`)
    /// or a local static `.html`/`.htm` file served read-only on `control_host`.
    pub links: Vec<TunnelPageLink>,
    /// Optional custom offline `404` page (`404=<source>` or `{"kind":"404","url":"..."}`).
    /// Local files are loaded into memory at startup; remote URLs are snapshotted once after
    /// startup without blocking bind and fall back to the built-in offline page on failure.
    pub offline_page: Option<TunnelPageSource>,
}

impl fmt::Debug for TunnelConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TunnelConfig")
            .field("channel_domain", &self.channel_domain)
            .field("control_host", &self.control_host)
            .field("public_scheme", &self.public_scheme)
            .field("public_port", &self.public_port)
            .field("join_key", &self.join_key.as_ref().map(|_| "<redacted>"))
            .field("trusted_proxies", &self.trusted_proxies)
            .field("max_tunnels", &self.max_tunnels)
            .field("register_rate_per_minute", &self.register_rate_per_minute)
            .field("web_dir", &self.web_dir)
            .field("asset_base", &self.asset_base)
            .field("link_count", &self.links.len())
            .field("has_offline_page", &self.offline_page.is_some())
            .finish()
    }
}

/// Parse a comma-separated list of exact reverse-proxy IP addresses.
///
/// Canonicalizes IPv4-mapped IPv6 addresses, deduplicates entries, and rejects empty entries,
/// non-IP values (hostnames, CIDRs, ports, wildcards), and unspecified addresses (`0.0.0.0`, `::`).
pub fn parse_trusted_proxies(raw: &str) -> Result<Vec<IpAddr>> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty(),
        "trusted proxies must be a comma-separated list of exact IP addresses"
    );
    let mut ips = Vec::new();
    for part in trimmed.split(',') {
        let token = part.trim();
        ensure!(!token.is_empty(), "trusted proxies contains an empty entry");
        let ip = token
            .parse::<IpAddr>()
            .with_context(|| format!("invalid trusted proxy IP address: {token}"))?
            .to_canonical();
        ensure!(
            !ip.is_unspecified(),
            "trusted proxies cannot contain unspecified IP address {token}"
        );
        ips.push(ip);
    }
    ips.sort();
    ips.dedup();
    Ok(ips)
}

/// CLI overrides merged with environment variables before validating `TunnelConfig`.
#[derive(Clone, Debug, Default)]
pub struct TunnelOverrides {
    pub trusted_proxies: Option<String>,
    pub web_dir: Option<PathBuf>,
    pub urls: Vec<String>,
}

impl TunnelConfig {
    /// Read and validate `piik-server tunnel` settings from environment variables with CLI overrides.
    pub fn from_env_with(overrides: TunnelOverrides) -> Result<Self> {
        Self::from_lookup(|key| std::env::var_os(key), overrides)
    }

    fn from_lookup(
        mut lookup: impl FnMut(&str) -> Option<std::ffi::OsString>,
        overrides: TunnelOverrides,
    ) -> Result<Self> {
        let domain = read_lookup(&mut lookup, "PIIK_TUNNEL_DOMAIN")?
            .ok_or_else(|| anyhow!("PIIK_TUNNEL_DOMAIN is required for piik-server tunnel"))?;
        let control_host =
            read_lookup(&mut lookup, "PIIK_TUNNEL_CONTROL_HOST")?.unwrap_or_else(|| domain.clone());
        let public_scheme = read_lookup(&mut lookup, "PIIK_TUNNEL_PUBLIC_SCHEME")?
            .unwrap_or_else(|| "https".to_owned());
        let public_port = match read_lookup(&mut lookup, "PIIK_TUNNEL_PUBLIC_PORT")? {
            Some(raw) => Some(
                raw.parse::<u16>()
                    .context("PIIK_TUNNEL_PUBLIC_PORT must be a valid TCP port")?,
            ),
            None => None,
        };
        let join_key = read_lookup(&mut lookup, "PIIK_TUNNEL_JOIN_KEY")?
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let trusted_proxies = match overrides.trusted_proxies {
            Some(raw) => parse_trusted_proxies(&raw).context("invalid --trusted-proxies")?,
            None => match read_lookup(&mut lookup, "PIIK_TUNNEL_TRUSTED_PROXIES")?
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
            {
                Some(raw) => {
                    parse_trusted_proxies(&raw).context("invalid PIIK_TUNNEL_TRUSTED_PROXIES")?
                }
                None => Vec::new(),
            },
        };
        let max_tunnels = match read_lookup(&mut lookup, "PIIK_TUNNEL_MAX_TUNNELS")?
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
        {
            Some(raw) => Some(
                raw.parse::<usize>()
                    .context("PIIK_TUNNEL_MAX_TUNNELS must be a positive integer")?,
            ),
            None => None,
        };
        let register_rate_per_minute = match read_lookup(&mut lookup, "PIIK_TUNNEL_REGISTER_RATE")?
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
        {
            Some(raw) => Some(
                raw.parse::<u32>()
                    .context("PIIK_TUNNEL_REGISTER_RATE must be a positive integer")?,
            ),
            None => Some(DEFAULT_REGISTER_RATE_PER_MINUTE),
        };
        let web_dir = match overrides.web_dir {
            Some(dir) => Some(dir),
            None => lookup("PIIK_TUNNEL_WEB_DIR")
                .filter(|v| !v.is_empty() && v.to_str().is_none_or(|s| !s.trim().is_empty()))
                .map(PathBuf::from),
        };
        // Only resolve PIIK_ASSET_BASE once hosted-web mode is actually enabled via CLI or env;
        // pure passthrough tunnels must ignore unrelated asset-mirror variables.
        let asset_base = if web_dir.is_some() {
            read_lookup(&mut lookup, "PIIK_ASSET_BASE")?
                .as_deref()
                .map(parse_asset_base)
                .transpose()
                .context("invalid PIIK_ASSET_BASE")?
                .flatten()
        } else {
            None
        };
        let normalized_scheme = public_scheme.trim().to_ascii_lowercase();
        let pages = if !overrides.urls.is_empty() {
            collect_tunnel_url_entries(overrides.urls.iter().map(|raw| {
                parse_tunnel_url_spec(raw, &normalized_scheme).context("invalid --tunnel-url")
            }))?
        } else if let Some(raw) = read_lookup(&mut lookup, "PIIK_TUNNEL_URLS")? {
            parse_tunnel_urls_json(&raw, &normalized_scheme).context("invalid PIIK_TUNNEL_URLS")?
        } else {
            TunnelPages::default()
        };
        Self {
            channel_domain: domain,
            control_host,
            public_scheme,
            public_port,
            join_key,
            trusted_proxies,
            max_tunnels,
            register_rate_per_minute,
            web_dir,
            asset_base,
            links: pages.links,
            offline_page: pages.offline_page,
        }
        .validated()
    }

    pub fn validated(mut self) -> Result<Self> {
        self.channel_domain = normalize_host(&self.channel_domain, "PIIK_TUNNEL_DOMAIN")?;
        self.control_host = normalize_host(&self.control_host, "PIIK_TUNNEL_CONTROL_HOST")?;
        let probe_origin = format!("https://{}", self.channel_domain);
        ensure!(
            self.channel_domain != "trycloudflare.com"
                && crate::web::quick_tunnel_origin(&probe_origin).is_none(),
            "PIIK_TUNNEL_DOMAIN cannot be trycloudflare.com"
        );
        self.public_scheme = self.public_scheme.trim().to_ascii_lowercase();
        let loopback_control = is_loopback_host(&self.control_host);
        match self.public_scheme.as_str() {
            "https" => {}
            "http" if loopback_control && self.channel_domain == "localhost" => {}
            _ => anyhow::bail!(
                "PIIK_TUNNEL_PUBLIC_SCHEME must be https (http is allowed only for localhost testing)"
            ),
        }
        if let Some(port) = self.public_port {
            ensure!(port > 0, "PIIK_TUNNEL_PUBLIC_PORT must be non-zero");
        }
        if let Some(max) = self.max_tunnels {
            ensure!(max > 0, "PIIK_TUNNEL_MAX_TUNNELS must be non-zero");
        }
        if let Some(rate) = self.register_rate_per_minute {
            ensure!(rate > 0, "PIIK_TUNNEL_REGISTER_RATE must be non-zero");
        }
        if let Some(dir) = &self.web_dir {
            ensure!(
                !dir.as_os_str().is_empty(),
                "PIIK_TUNNEL_WEB_DIR must not be empty"
            );
        }
        ensure!(
            self.links.len() <= MAX_TUNNEL_LINKS,
            "at most {MAX_TUNNEL_LINKS} tunnel links may be configured"
        );
        // Titles are validated at construction. A generated host label can be longer
        // than a custom title, and only the scheme policy depends on this node.
        for link in &self.links {
            validate_tunnel_page_source(&link.source, &self.public_scheme)
                .context("invalid PIIK_TUNNEL_URLS entry")?;
        }
        if let Some(offline_page) = &self.offline_page {
            validate_tunnel_page_source(offline_page, &self.public_scheme)
                .context("invalid PIIK_TUNNEL_URLS 404 entry")?;
        }
        for ip in &mut self.trusted_proxies {
            *ip = ip.to_canonical();
            ensure!(
                !ip.is_unspecified(),
                "PIIK_TUNNEL_TRUSTED_PROXIES cannot contain unspecified IP addresses (0.0.0.0 or ::)"
            );
        }
        self.trusted_proxies.sort();
        self.trusted_proxies.dedup();
        Ok(self)
    }

    fn effective_public_port(&self) -> u16 {
        self.public_port
            .or_else(|| default_port_for_scheme(&self.public_scheme))
            .unwrap_or(443)
    }

    fn format_authority(&self, host: &str) -> String {
        let default_port = default_port_for_scheme(&self.public_scheme);
        match self.public_port {
            Some(port) if Some(port) != default_port => format!("{host}:{port}"),
            _ => host.to_owned(),
        }
    }

    pub fn channel_origin(&self, id: &str) -> String {
        format!(
            "{}://{}",
            self.public_scheme,
            self.channel_host_header(id)
        )
    }

    fn channel_host_header(&self, id: &str) -> String {
        self.format_authority(&format!("{id}.{}", self.channel_domain))
    }

    fn control_host_header(&self) -> String {
        self.format_authority(&self.control_host)
    }

    fn control_origin(&self) -> String {
        format!("{}://{}", self.public_scheme, self.control_host_header())
    }

    fn visitor_channel_id<'a>(&self, host: &'a str) -> Option<&'a str> {
        if host == self.control_host {
            return None;
        }
        let suffix = self.channel_domain.as_str();
        let prefix = host.strip_suffix(suffix)?.strip_suffix('.')?;
        valid_id(prefix).then_some(prefix)
    }
}

fn read_lookup(
    lookup: &mut impl FnMut(&str) -> Option<std::ffi::OsString>,
    key: &str,
) -> Result<Option<String>> {
    match lookup(key) {
        Some(value) => value
            .into_string()
            .map(Some)
            .map_err(|_| anyhow!("{key} must be valid Unicode")),
        None => Ok(None),
    }
}

fn normalize_host(raw: &str, name: &str) -> Result<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    ensure!(
        !trimmed.is_empty()
            && !trimmed.contains("://")
            && !trimmed.contains('/')
            && !trimmed.contains('?')
            && !trimmed.contains('#')
            && !trimmed.contains('@')
            && !trimmed
                .bytes()
                .any(|b| b.is_ascii_control() || b.is_ascii_whitespace()),
        "{name} must be a bare host without scheme, port or path"
    );
    let authority = trimmed
        .parse::<axum::http::uri::Authority>()
        .with_context(|| format!("{name} is not a valid host"))?;
    ensure!(
        authority.port_u16().is_none() && !trimmed.ends_with(':'),
        "{name} must not include a port"
    );
    let parsed = url::Url::parse(&format!("https://{trimmed}"))
        .with_context(|| format!("{name} is not a valid host"))?;
    ensure!(
        parsed.port().is_none() && parsed.path() == "/",
        "{name} must not include a port or path"
    );
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("{name} missing host"))?
        .to_ascii_lowercase();
    ensure!(
        !host.is_empty() && !host.starts_with('.') && !host.ends_with('.') && !host.contains(".."),
        "{name} is not a valid DNS host"
    );
    Ok(host)
}

/// Multiply a base retry duration by a uniform random factor in `[1.0, 1.5]` and return
/// positive integer seconds capped at `MAX_RETRY_AFTER`.
fn jittered_retry_after_secs(base: Duration) -> u64 {
    let mut bytes = [0u8; 8];
    let fraction = if SystemRandom::new().fill(&mut bytes).is_ok() {
        (u64::from_le_bytes(bytes) as f64) / (u64::MAX as f64)
    } else {
        0.5
    };
    let clamped = base.max(Duration::from_secs(1));
    let scaled = clamped.mul_f64(1.0 + 0.5 * fraction).min(MAX_RETRY_AFTER);
    let secs = scaled.as_secs() + u64::from(scaled.subsec_nanos() > 0);
    secs.clamp(1, MAX_RETRY_AFTER.as_secs())
}

#[derive(Default)]
struct Window {
    until: Option<Instant>,
    used: u32,
}

#[derive(Debug, PartialEq, Eq)]
enum RegistrationLimit {
    Rate(Duration),
    TableFull(Duration),
}

impl IntoResponse for RegistrationLimit {
    fn into_response(self) -> Response {
        let (status, title, wait) = match self {
            Self::Rate(wait) => (StatusCode::TOO_MANY_REQUESTS, "Too Many Requests", wait),
            Self::TableFull(wait) => (StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable", wait),
        };
        problem_response(status, PROBLEM_ABOUT_BLANK, title, Some(jittered_retry_after_secs(wait)))
    }
}

struct RateLimitTable {
    entries: HashMap<IpAddr, Window>,
    next_expiry: Option<Instant>,
    capacity: usize,
}

impl RateLimitTable {
    fn new(capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            next_expiry: None,
            capacity,
        }
    }

    fn prune(&mut self, now: Instant) {
        self.entries
            .retain(|_, window| window.until.is_some_and(|end| end > now));
        self.next_expiry = self
            .entries
            .values()
            .filter_map(|window| window.until)
            .min();
    }

    fn check(&mut self, key: IpAddr, now: Instant, limit: u32) -> Result<(), RegistrationLimit> {
        if limit == 0 {
            return Err(RegistrationLimit::Rate(MINUTE));
        }
        if let Some(window) = self.entries.get(&key) {
            if let Some(end) = window.until.filter(|end| *end > now) {
                if window.used >= limit {
                    let wait = end.saturating_duration_since(now).max(Duration::from_secs(1));
                    return Err(RegistrationLimit::Rate(wait));
                }
            }
            return Ok(());
        }
        if self.entries.len() >= self.capacity {
            if self.next_expiry.is_none_or(|earliest| now >= earliest) {
                self.prune(now);
            }
            if self.entries.len() >= self.capacity {
                let wait = self
                    .next_expiry
                    .map(|earliest| earliest.saturating_duration_since(now))
                    .unwrap_or(MINUTE)
                    .max(Duration::from_secs(1));
                return Err(RegistrationLimit::TableFull(wait));
            }
        }
        Ok(())
    }

    fn record(&mut self, key: IpAddr, now: Instant) {
        let window = self.entries.entry(key).or_default();
        if window.until.is_none_or(|end| end <= now) {
            let end = now + MINUTE;
            window.until = Some(end);
            window.used = 1;
            self.next_expiry = Some(self.next_expiry.map_or(end, |earliest| earliest.min(end)));
        } else {
            window.used += 1;
        }
    }
}

fn compute_key_digest(key_bytes: &[u8; 32]) -> [u8; 32] {
    let mut ctx = digest::Context::new(&digest::SHA256);
    ctx.update(KEY_DIGEST_PREFIX);
    ctx.update(key_bytes);
    let mut out = [0u8; 32];
    out.copy_from_slice(ctx.finish().as_ref());
    out
}

fn valid_id(id: &str) -> bool {
    (1..=DNS_LABEL_LIMIT).contains(&id.len())
        && !id.starts_with('-') && !id.ends_with('-')
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn allocate_channel_id(
    mut available: impl FnMut(&str) -> Result<bool, RegisterReject>,
) -> Result<String, RegisterReject> {
    let mut random = [0u8; DNS_LABEL_LIMIT];
    for length in INITIAL_LABEL_LEN..=DNS_LABEL_LIMIT {
        let bytes = &mut random[..length];
        SystemRandom::new().fill(bytes).map_err(|_| RegisterReject::Storage)?;
        // Each byte contributes five independent bits. Redraw the whole label after a collision.
        let id: String = bytes.iter()
            .map(|byte| BASE32_ALPHABET[usize::from(byte & 31)] as char)
            .collect();
        if available(&id)? {
            return Ok(id);
        }
    }
    Err(RegisterReject::Storage)
}

/// RFC 6177 recommends assigning end sites /48 or /56 prefixes (each containing many /64
/// subnets). Key per-IPv4 / per-IPv6-/64 for fair per-LAN limits, and pair IPv6 with a
/// secondary per-/48 bucket (`ipv6_prefix_48`) so a single site prefix cannot rotate /64
/// subnets to bypass the limit or exhaust the rate-limit table.
fn normalize_rate_limit_key(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V4(v4) => IpAddr::V4(v4),
        IpAddr::V6(v6) => {
            let [a, b, c, d, ..] = v6.segments();
            IpAddr::V6(Ipv6Addr::new(a, b, c, d, 0, 0, 0, 0))
        }
    }
}

fn ipv6_prefix_48(ip: IpAddr) -> Option<IpAddr> {
    match ip.to_canonical() {
        IpAddr::V4(_) => None,
        IpAddr::V6(v6) => {
            let [a, b, c, ..] = v6.segments();
            Some(IpAddr::V6(Ipv6Addr::new(a, b, c, 0, 0, 0, 0, 0)))
        }
    }
}

fn log_tunnel_storage_error(operation: &str, error: &rusqlite::Error) {
    piik_core::storage::report_storage_error(operation, "tunnel-store", error);
}

#[derive(Debug, PartialEq, Eq)]
enum RegisterReject {
    JoinKey,
    Retired,
    Storage,
}

#[derive(Debug, PartialEq, Eq)]
enum ConnectReject {
    CredentialInvalid,
    Retired,
    Storage,
}

#[derive(Debug, PartialEq, Eq)]
enum RetireReject {
    CredentialInvalid,
    Storage,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RevokeOutcome {
    Revoked(String),
    AlreadyRetired(String),
    NotFound(String),
}

fn check_join_key(config: &TunnelConfig, provided: Option<&str>) -> bool {
    let Some(expected) = config.join_key.as_deref() else {
        return true;
    };
    let Some(provided) = provided.filter(|value| !value.is_empty()) else {
        return false;
    };
    let key = hmac::Key::new(hmac::HMAC_SHA256, JOIN_KEY_HMAC_CONTEXT);
    let expected_tag = hmac::sign(&key, expected.as_bytes());
    hmac::verify(&key, provided.as_bytes(), expected_tag.as_ref()).is_ok()
}

struct RegisterRateLimiter {
    registrations: RateLimitTable,
    registrations_v6_48: RateLimitTable,
}

impl RegisterRateLimiter {
    fn new() -> Self {
        Self {
            registrations: RateLimitTable::new(RATE_LIMIT_MAP_PRUNE_THRESHOLD),
            registrations_v6_48: RateLimitTable::new(RATE_LIMIT_MAP_PRUNE_THRESHOLD),
        }
    }

    fn check_and_record(
        &mut self,
        source: IpAddr,
        config: &TunnelConfig,
        now: Instant,
    ) -> Result<(), RegistrationLimit> {
        let Some(limit) = config.register_rate_per_minute else {
            return Ok(());
        };
        let key = normalize_rate_limit_key(source);
        let prefix48 = ipv6_prefix_48(source);
        let prefix48_limit = limit.saturating_mul(IPV6_PREFIX48_LIMIT_MULTIPLIER);
        if let Some(prefix_key) = prefix48 {
            self.registrations_v6_48
                .check(prefix_key, now, prefix48_limit)?;
        }
        self.registrations.check(key, now, limit)?;
        if let Some(prefix_key) = prefix48 {
            self.registrations_v6_48.record(prefix_key, now);
        }
        self.registrations.record(key, now);
        Ok(())
    }
}

/// Persistent channel and tombstone registry backed directly by SQLite indexes (WAL + FULL).
/// Offline and retired channels consume zero heap memory.
struct Registry {
    storage: Connection,
    _owner: std::fs::File,
}

impl Registry {
    fn open(directory: &FilePath) -> Result<Self> {
        std::fs::create_dir_all(directory)?;
        // Resolve the directory so SQLite can create WAL/SHM sidecars beside long Windows paths
        // and share consistent canonical SHM keys across handles.
        let directory = std::fs::canonicalize(directory)?;
        let owner = std::fs::File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(directory.join("relay.lock"))?;
        piik_native::hosted_room::try_lock_file(&owner)
            .context("Tunnel node already running in this data directory")?;
        let storage = piik_core::storage::sqlite::open_canonical(
            &directory.join("relay.sqlite"),
            rusqlite::OpenFlags::default(),
        )
        .map_err(anyhow::Error::from_boxed)?;
        storage.busy_timeout(piik_core::storage::sqlite::BUSY_TIMEOUT)?;
        // Validate user_version before enabling WAL so an unsupported newer database is rejected
        // byte-for-byte without mutating page 1 header bytes.
        match storage.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? {
            0 => {
                let tables: u32 = storage.query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='table'",
                    [],
                    |row| row.get(0),
                )?;
                if tables != 0 {
                    anyhow::bail!("unsupported_tunnel_storage_version");
                }
                // Keep WAL + synchronous=FULL so OS crash / power loss can never silently roll back
                // a committed channel retirement tombstone or registration.
                piik_core::storage::sqlite::enable_wal_full(&storage, false)?;
                storage.execute_batch(
                    "BEGIN IMMEDIATE;
                     CREATE TABLE channel (
                         id TEXT PRIMARY KEY NOT NULL,
                         key_digest BLOB UNIQUE NOT NULL
                     );
                     CREATE TABLE retired_channel (
                         id TEXT PRIMARY KEY NOT NULL,
                         key_digest BLOB UNIQUE NOT NULL
                     );
                     PRAGMA user_version = 1;
                     COMMIT;",
                )?;
            }
            1 => {
                piik_core::storage::sqlite::enable_wal_full(&storage, false)?;
            }
            _ => anyhow::bail!("unsupported_tunnel_storage_version"),
        }
        Ok(Self {
            storage,
            _owner: owner,
        })
    }

    fn id_exists(&self, id: &str) -> Result<bool, rusqlite::Error> {
        let active: bool = self.storage.query_row(
            "SELECT EXISTS(SELECT 1 FROM channel WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )?;
        if active {
            return Ok(true);
        }
        self.storage.query_row(
            "SELECT EXISTS(SELECT 1 FROM retired_channel WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )
    }

    fn register(
        &mut self,
        key_bytes: [u8; 32],
        join_key: Option<&str>,
        config: &TunnelConfig,
    ) -> Result<(RegisteredChannel, StatusCode), RegisterReject> {
        let key_digest = compute_key_digest(&key_bytes);

        // Idempotent lost-reply retry for an existing active channel key skips joinKey check.
        let existing: Option<String> = self
            .storage
            .query_row(
                "SELECT id FROM channel WHERE key_digest = ?1",
                [key_digest.as_slice()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| {
                log_tunnel_storage_error("register-lookup", &error);
                RegisterReject::Storage
            })?;
        if let Some(existing_id) = existing {
            return Ok((
                RegisteredChannel {
                    origin: config.channel_origin(&existing_id),
                },
                StatusCode::OK,
            ));
        }

        // Explicitly retired keys cannot be revived or reused.
        let retired: bool = self
            .storage
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM retired_channel WHERE key_digest = ?1)",
                [key_digest.as_slice()],
                |row| row.get(0),
            )
            .map_err(|error| {
                log_tunnel_storage_error("register-retired-lookup", &error);
                RegisterReject::Storage
            })?;
        if retired {
            return Err(RegisterReject::Retired);
        }

        if !check_join_key(config, join_key) {
            return Err(RegisterReject::JoinKey);
        }

        let id = allocate_channel_id(|candidate| {
            if format!("{candidate}.{}", config.channel_domain) == config.control_host {
                return Ok(false);
            }
            self.id_exists(candidate).map(|taken| !taken).map_err(|error| {
                log_tunnel_storage_error("register-id-check", &error);
                RegisterReject::Storage
            })
        })?;

        self.storage
            .execute(
                "INSERT INTO channel (id, key_digest) VALUES (?1, ?2)",
                params![id, key_digest.as_slice()],
            )
            .map_err(|error| {
                log_tunnel_storage_error("register-insert", &error);
                RegisterReject::Storage
            })?;

        Ok((
            RegisteredChannel {
                origin: config.channel_origin(&id),
            },
            StatusCode::CREATED,
        ))
    }

    fn authorize_connect(&mut self, key_bytes: [u8; 32]) -> Result<String, ConnectReject> {
        let key_digest = compute_key_digest(&key_bytes);
        let active: Option<String> = self
            .storage
            .query_row(
                "SELECT id FROM channel WHERE key_digest = ?1",
                [key_digest.as_slice()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| {
                log_tunnel_storage_error("connect-lookup", &error);
                ConnectReject::Storage
            })?;
        if let Some(id) = active {
            return Ok(id);
        }
        let retired: bool = self
            .storage
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM retired_channel WHERE key_digest = ?1)",
                [key_digest.as_slice()],
                |row| row.get(0),
            )
            .map_err(|error| {
                log_tunnel_storage_error("connect-retired-lookup", &error);
                ConnectReject::Storage
            })?;
        if retired {
            return Err(ConnectReject::Retired);
        }
        Err(ConnectReject::CredentialInvalid)
    }

    /// Retire the channel owned by `key_bytes`. Returns `Ok(Some(id))` if newly retired,
    /// `Ok(None)` if already retired (idempotent 204), or `Err(CredentialInvalid)` if unknown.
    fn retire_by_key(&mut self, key_bytes: [u8; 32]) -> Result<Option<String>, RetireReject> {
        let key_digest = compute_key_digest(&key_bytes);
        let retired: bool = self
            .storage
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM retired_channel WHERE key_digest = ?1)",
                [key_digest.as_slice()],
                |row| row.get(0),
            )
            .map_err(|error| {
                log_tunnel_storage_error("retire-retired-lookup", &error);
                RetireReject::Storage
            })?;
        if retired {
            return Ok(None);
        }
        let active: Option<String> = self
            .storage
            .query_row(
                "SELECT id FROM channel WHERE key_digest = ?1",
                [key_digest.as_slice()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| {
                log_tunnel_storage_error("retire-lookup", &error);
                RetireReject::Storage
            })?;
        let Some(id) = active else {
            return Err(RetireReject::CredentialInvalid);
        };
        let tx = self
            .storage
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| {
                log_tunnel_storage_error("retire-begin", &error);
                RetireReject::Storage
            })?;
        tx.execute("DELETE FROM channel WHERE id = ?1", [&id])
            .map_err(|error| {
                log_tunnel_storage_error("retire-delete", &error);
                RetireReject::Storage
            })?;
        tx.execute(
            "INSERT INTO retired_channel (id, key_digest) VALUES (?1, ?2)",
            params![&id, key_digest.as_slice()],
        )
        .map_err(|error| {
            log_tunnel_storage_error("retire-insert", &error);
            RetireReject::Storage
        })?;
        tx.commit().map_err(|error| {
            log_tunnel_storage_error("retire-commit", &error);
            RetireReject::Storage
        })?;
        Ok(Some(id))
    }

    /// Operator-initiated local revocation by channel label (`id`), preserving `key_digest`
    /// in `retired_channel` permanently.
    fn revoke_by_id(&mut self, id: &str) -> Result<RevokeOutcome> {
        let already_retired: bool = self.storage.query_row(
            "SELECT EXISTS(SELECT 1 FROM retired_channel WHERE id = ?1)",
            [id],
            |row| row.get(0),
        )?;
        if already_retired {
            return Ok(RevokeOutcome::AlreadyRetired(id.to_owned()));
        }
        let active: Option<Vec<u8>> = self
            .storage
            .query_row(
                "SELECT key_digest FROM channel WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(key_digest) = active else {
            return Ok(RevokeOutcome::NotFound(id.to_owned()));
        };
        let tx = self
            .storage
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM channel WHERE id = ?1", [id])?;
        tx.execute(
            "INSERT INTO retired_channel (id, key_digest) VALUES (?1, ?2)",
            params![id, key_digest.as_slice()],
        )?;
        tx.commit()?;
        Ok(RevokeOutcome::Revoked(id.to_owned()))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CancelReason {
    None,
    Superseded,
    Retired,
    Shutdown,
}

async fn wait_cancel(rx: &mut watch::Receiver<CancelReason>) -> CancelReason {
    let current = *rx.borrow();
    if current != CancelReason::None {
        return current;
    }
    while rx.changed().await.is_ok() {
        let current = *rx.borrow();
        if current != CancelReason::None {
            return current;
        }
    }
    CancelReason::Shutdown
}

#[derive(Clone)]
struct ActiveTunnel {
    session_id: u64,
    sender: hyper::client::conn::http2::SendRequest<ObservedUploadBody>,
    permits: Arc<VisitorBudget>,
    cancel: watch::Sender<CancelReason>,
}

/// Respect the publisher's SETTINGS and separately bound stalled HTTP bodies.
/// An upgraded channel never reserves a body window for its entire lifetime.
struct VisitorBudget {
    peer: Option<Arc<Semaphore>>,
    bodies: Arc<Semaphore>,
}

struct VisitorPermit {
    _peer: Option<OwnedSemaphorePermit>,
    _body: Option<OwnedSemaphorePermit>,
}

#[derive(Debug, PartialEq, Eq)]
enum VisitorLimit {
    Publisher,
    HttpBodies,
}

impl VisitorBudget {
    fn new(peer_limit: usize) -> Self {
        Self {
            // h2 uses usize::MAX when the peer omits MAX_CONCURRENT_STREAMS.
            peer: (peer_limit != usize::MAX)
                .then(|| Arc::new(Semaphore::new(peer_limit.min(Semaphore::MAX_PERMITS)))),
            bodies: Arc::new(Semaphore::new(H2_BODY_STREAMS as usize)),
        }
    }

    fn try_acquire(&self, channel: bool) -> Result<VisitorPermit, VisitorLimit> {
        let peer = self.peer.clone().map(Semaphore::try_acquire_owned).transpose()
            .map_err(|_| VisitorLimit::Publisher)?;
        let body = if channel { None } else {
            Some(self.bodies.clone().try_acquire_owned().map_err(|_| VisitorLimit::HttpBodies)?)
        };
        Ok(VisitorPermit { _peer: peer, _body: body })
    }
}

impl VisitorLimit {
    fn response(self) -> Response {
        let mut response = hardened_empty_response(StatusCode::SERVICE_UNAVAILABLE);
        response.headers_mut().insert(header::RETRY_AFTER, jittered_retry_after_secs(CAPACITY_RETRY_AFTER_BASE).into());
        // A busy HTTP transfer budget alone does not prevent a channel WebSocket.
        if self == Self::Publisher {
            response.headers_mut().insert("piik-tunnel-status", HeaderValue::from_static("busy"));
        }
        response
    }
}

#[derive(Clone)]
struct TrackedExecutor(TaskTracker);

impl<F> hyper::rt::Executor<F> for TrackedExecutor
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    fn execute(&self, fut: F) {
        self.0.spawn(fut);
    }
}

#[derive(Clone)]
struct Shared {
    config: Arc<TunnelConfig>,
    registry: Arc<Mutex<Registry>>,
    register_rate: Arc<StdMutex<RegisterRateLimiter>>,
    live: Arc<StdMutex<HashMap<String, ActiveTunnel>>>,
    web_frontend: Option<TowerToHyperService<Router>>,
    pages: Arc<OperatorPages>,
    next_session_id: Arc<AtomicU64>,
    capacity_refusals: Arc<AtomicU64>,
    stopping: watch::Receiver<bool>,
    tasks: TaskTracker,
    #[cfg(test)]
    test_hooks: TestHooks,
}

impl Shared {
    fn upstream_header_timeout(&self) -> Duration {
        #[cfg(test)]
        if let Some(timeout) = self.test_hooks.upstream_header_timeout {
            return timeout;
        }
        UPSTREAM_HEADER_TIMEOUT
    }

    // Upload completion hands a restore or copy to a writer. Allow the usual
    // room reply budget without holding an HTTP stream indefinitely.
    fn writer_reply_timeout(&self) -> Duration {
        #[cfg(test)]
        if let Some(timeout) = self.test_hooks.writer_reply_timeout {
            return timeout;
        }
        Duration::from_millis(piik_core::ROOM_REQUEST_WAIT_MS)
    }

    fn upload_idle_timeout(&self) -> Duration {
        #[cfg(test)]
        if let Some(timeout) = self.test_hooks.upload_idle_timeout {
            return timeout;
        }
        STREAM_IDLE_TIMEOUT
    }

    fn control_timeout(&self) -> Duration {
        #[cfg(test)]
        if let Some(timeout) = self.test_hooks.control_timeout {
            return timeout;
        }
        CONTROL_HTTP_TIMEOUT
    }
}

#[cfg(test)]
#[derive(Clone, Default)]
struct TestHooks {
    visitor_permits: Option<Arc<std::sync::OnceLock<Arc<VisitorBudget>>>>,
    before_visitor_body: Option<Arc<AsyncTestBarrier>>,
    before_publish: Option<Arc<AsyncTestBarrier>>,
    in_blocking: Option<Arc<SyncTestBarrier>>,
    in_publish_blocking: Option<Arc<StdMutex<Option<Arc<SyncTestBarrier>>>>>,
    upstream_header_timeout: Option<Duration>,
    writer_reply_timeout: Option<Duration>,
    upload_idle_timeout: Option<Duration>,
    control_timeout: Option<Duration>,
    skip_operator_ipc: bool,
}

#[cfg(test)]
struct AsyncTestBarrier {
    entered: StdMutex<Option<tokio::sync::oneshot::Sender<()>>>,
    release: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
}

#[cfg(test)]
impl AsyncTestBarrier {
    fn new() -> (
        Arc<Self>,
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        (
            Arc::new(Self {
                entered: StdMutex::new(Some(entered_tx)),
                release: tokio::sync::Mutex::new(Some(release_rx)),
            }),
            entered_rx,
            release_tx,
        )
    }

    async fn wait(&self) {
        if let Some(tx) = self.entered.lock().unwrap().take() {
            let _ = tx.send(());
        }
        if let Some(rx) = self.release.lock().await.take() {
            let _ = rx.await;
        }
    }
}

#[cfg(test)]
struct SyncTestBarrier {
    entered: StdMutex<Option<std::sync::mpsc::Sender<()>>>,
    release: StdMutex<Option<std::sync::mpsc::Receiver<()>>>,
}

#[cfg(test)]
impl SyncTestBarrier {
    fn new() -> (
        Arc<Self>,
        std::sync::mpsc::Receiver<()>,
        std::sync::mpsc::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        (
            Arc::new(Self {
                entered: StdMutex::new(Some(entered_tx)),
                release: StdMutex::new(Some(release_rx)),
            }),
            entered_rx,
            release_tx,
        )
    }

    fn wait(&self) {
        if let Some(tx) = self.entered.lock().unwrap().take() {
            let _ = tx.send(());
        }
        if let Some(rx) = self.release.lock().unwrap().take() {
            let _ = rx.recv();
        }
    }
}

fn problem_response(
    status: StatusCode,
    problem_type: &'static str,
    title: &'static str,
    retry_after_secs: Option<u64>,
) -> Response {
    let body = serde_json::to_vec(&ProblemDetails {
        problem_type: Some(problem_type.to_owned()),
        title: Some(title.to_owned()),
        status: Some(status.as_u16()),
        detail: None,
    })
    .unwrap_or_else(|_| b"{}".to_vec());
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, PROBLEM_JSON_MEDIA_TYPE)
        .header(header::CACHE_CONTROL, "no-store");
    if status == StatusCode::UNAUTHORIZED {
        builder = builder.header(header::WWW_AUTHENTICATE, "Bearer");
    }
    if let Some(secs) = retry_after_secs {
        builder = builder.header(header::RETRY_AFTER, secs.to_string());
    }
    builder
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn method_not_allowed(allow: &'static str) -> Response {
    let mut response = problem_response(
        StatusCode::METHOD_NOT_ALLOWED,
        PROBLEM_ABOUT_BLANK,
        "Method Not Allowed",
        None,
    );
    response
        .headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static(allow));
    response
}

fn unavailable_response() -> Response {
    problem_response(
        StatusCode::SERVICE_UNAVAILABLE,
        PROBLEM_ABOUT_BLANK,
        "Service Unavailable",
        Some(jittered_retry_after_secs(CAPACITY_RETRY_AFTER_BASE)),
    )
}

fn bearer_key(headers: &HeaderMap) -> Option<[u8; 32]> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let raw = values
        .next()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|_| values.next().is_none())?;
    decode_channel_key(raw).ok()
}

async fn run_blocking<T: Send + 'static>(
    state: &Shared,
    op: impl FnOnce(&mut Registry) -> T + Send + 'static,
) -> Result<T, StatusCode> {
    let mut guard = state.registry.clone().lock_owned().await;
    #[cfg(test)]
    let barrier = state.test_hooks.in_blocking.clone();
    state
        .tasks
        .spawn_blocking(move || {
            #[cfg(test)]
            if let Some(barrier) = barrier {
                barrier.wait();
            }
            op(&mut guard)
        })
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
}

fn registration_client_ip(
    peer: SocketAddr,
    headers: &HeaderMap,
    trusted_proxies: &[IpAddr],
) -> IpAddr {
    let peer_ip = peer.ip().to_canonical();
    if trusted_proxies.is_empty() || !trusted_proxies.contains(&peer_ip) {
        return peer_ip;
    }
    // RFC 9110 §5.3: multiple X-Forwarded-For headers concatenate in header order, so scanning
    // headers in reverse and each comma-separated list right-to-left walks hops from the closest
    // proxy back toward the origin client. Fail closed to `peer_ip` on any malformed hop.
    for value in headers.get_all("x-forwarded-for").iter().rev() {
        let Ok(raw) = value.to_str() else {
            return peer_ip;
        };
        for part in raw.rsplit(',') {
            let token = part.trim();
            let Ok(ip) = token.parse::<IpAddr>() else {
                return peer_ip;
            };
            let canonical = ip.to_canonical();
            if canonical.is_unspecified() {
                return peer_ip;
            }
            if !trusted_proxies.contains(&canonical) {
                return canonical;
            }
        }
    }
    peer_ip
}

async fn read_bounded_control_body(body: Body) -> Result<Bytes, StatusCode> {
    let mut stream = body;
    let mut out = BytesMut::new();
    while let Some(frame_res) = stream.frame().await {
        let frame = frame_res.map_err(|_| StatusCode::BAD_REQUEST)?;
        if let Ok(data) = frame.into_data() {
            if out.len().saturating_add(data.len()) > MAX_CONTROL_BODY_BYTES {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            out.extend_from_slice(&data);
        }
    }
    Ok(out.freeze())
}

async fn handle_healthz(state: Shared, method: Method) -> Response {
    if *state.stopping.borrow() {
        let resp = Response::builder()
            .status(StatusCode::SERVICE_UNAVAILABLE)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .header(
                header::RETRY_AFTER,
                jittered_retry_after_secs(CAPACITY_RETRY_AFTER_BASE).to_string(),
            );
        let body = if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from("shutting down")
        };
        return resp
            .body(body)
            .unwrap_or_else(|_| StatusCode::SERVICE_UNAVAILABLE.into_response());
    }
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(HEALTH_MARKER)
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn handle_register(state: Shared, peer: SocketAddr, req: Request) -> Response {
    if *state.stopping.borrow() {
        return unavailable_response();
    }
    let (parts, body) = req.into_parts();
    let config = state.config.clone();
    let source_ip = registration_client_ip(peer, &parts.headers, &config.trusted_proxies);

    // Rate limit BEFORE all credential, body, and joinKey checks so brute-force guesses cannot
    // bypass the registration budget, without contending on SQLite or the blocking pool.
    let rate_check = state
        .register_rate
        .lock()
        .unwrap()
        .check_and_record(source_ip, &config, Instant::now());
    if let Err(limit) = rate_check {
        return limit.into_response();
    }

    let Some(key_bytes) = bearer_key(&parts.headers) else {
        return problem_response(
            StatusCode::BAD_REQUEST,
            PROBLEM_ABOUT_BLANK,
            "Invalid Authorization header",
            None,
        );
    };
    let raw_body = match time::timeout(state.control_timeout(), read_bounded_control_body(body))
        .await
    {
        Ok(Ok(bytes)) => bytes,
        Err(_) => {
            return problem_response(
                StatusCode::REQUEST_TIMEOUT,
                PROBLEM_ABOUT_BLANK,
                "Request Timeout",
                None,
            );
        }
        Ok(Err(StatusCode::PAYLOAD_TOO_LARGE)) => {
            return problem_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                PROBLEM_ABOUT_BLANK,
                "Payload Too Large",
                None,
            );
        }
        Ok(Err(_)) => {
            return problem_response(
                StatusCode::BAD_REQUEST,
                PROBLEM_ABOUT_BLANK,
                "Invalid request body",
                None,
            );
        }
    };
    let payload: RegisterRequest = if raw_body.is_empty() {
        RegisterRequest::default()
    } else {
        match serde_json::from_slice(&raw_body) {
            Ok(parsed) => parsed,
            Err(_) => {
                return problem_response(
                    StatusCode::BAD_REQUEST,
                    PROBLEM_ABOUT_BLANK,
                    "Invalid JSON body",
                    None,
                );
            }
        }
    };
    let join_key = payload.join_key;
    let result = run_blocking(&state, move |registry| {
        registry.register(key_bytes, join_key.as_deref(), &config)
    })
    .await;
    match result {
        Ok(Ok((registered, status))) => (
            status,
            [(header::CACHE_CONTROL, "no-store")],
            Json(registered),
        )
            .into_response(),
        Ok(Err(RegisterReject::JoinKey)) => problem_response(
            StatusCode::FORBIDDEN,
            PROBLEM_JOIN_KEY,
            "Invalid or missing join key",
            None,
        ),
        Ok(Err(RegisterReject::Retired)) => problem_response(
            StatusCode::GONE,
            PROBLEM_RETIRED,
            "Channel credential retired",
            None,
        ),
        Ok(Err(RegisterReject::Storage)) | Err(_) => unavailable_response(),
    }
}

async fn handle_retire(state: Shared, headers: HeaderMap) -> Response {
    if *state.stopping.borrow() {
        return unavailable_response();
    }
    let Some(key_bytes) = bearer_key(&headers) else {
        return problem_response(
            StatusCode::BAD_REQUEST,
            PROBLEM_ABOUT_BLANK,
            "Invalid Authorization header",
            None,
        );
    };
    let live = state.live.clone();
    let result = run_blocking(&state, move |registry| {
        let retired_id = registry.retire_by_key(key_bytes)?;
        if let Some(id) = retired_id {
            // Linearize live-table removal with retirement persistence under registry -> live
            // and fire cancellation inside the blocking task so HTTP handler cancellation cannot
            // leave a retired tunnel active on existing streams.
            let removed = live.lock().unwrap().remove(&id);
            if let Some(active) = removed {
                let _ = active.cancel.send(CancelReason::Retired);
            }
        }
        Ok::<(), RetireReject>(())
    })
    .await;
    match result {
        Ok(Ok(())) => (
            StatusCode::NO_CONTENT,
            [(header::CACHE_CONTROL, "no-store")],
        )
            .into_response(),
        Ok(Err(RetireReject::CredentialInvalid)) => problem_response(
            StatusCode::UNAUTHORIZED,
            PROBLEM_CREDENTIAL,
            "Unknown channel credential",
            None,
        ),
        Ok(Err(RetireReject::Storage)) | Err(_) => unavailable_response(),
    }
}

type TunnelSocket = WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>;

async fn tunnel_socket(io: hyper::upgrade::Upgraded) -> TunnelSocket {
    TunnelSocket::from_raw_socket(TokioIo::new(io), Role::Server, Some(tunnel_socket_config())).await
}

fn switching_protocols(key: &str) -> axum::http::response::Builder {
    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header(header::SEC_WEBSOCKET_ACCEPT, ws_accept_value(key))
}

// Keep access to the upgraded IO for a bounded shutdown after a frame error.
fn tunnel_upgrade(mut req: Request) -> Option<(Response, hyper::upgrade::OnUpgrade)> {
    if req.version() != axum::http::Version::HTTP_11 || !is_websocket_upgrade(req.method(), req.headers()) {
        return None;
    }
    let key = req.headers().get(header::SEC_WEBSOCKET_KEY)?.to_str().ok()?;
    let response = switching_protocols(key.trim()).body(Body::empty()).ok()?;
    Some((response, req.extensions_mut().remove()?))
}

async fn handle_connect(
    state: Shared,
    key_bytes: [u8; 32],
    (response, upgrade): (Response, hyper::upgrade::OnUpgrade),
) -> Response {
    let auth = run_blocking(&state, move |registry| {
        registry.authorize_connect(key_bytes)
    })
    .await;
    let id = match auth {
        Ok(Ok(id)) => id,
        Ok(Err(ConnectReject::CredentialInvalid)) => {
            return problem_response(
                StatusCode::UNAUTHORIZED,
                PROBLEM_CREDENTIAL,
                "Unknown channel credential",
                None,
            );
        }
        Ok(Err(ConnectReject::Retired)) => {
            return problem_response(
                StatusCode::GONE,
                PROBLEM_RETIRED,
                "Channel credential retired",
                None,
            );
        }
        Ok(Err(ConnectReject::Storage)) | Err(_) => return unavailable_response(),
    };
    if let Some(max) = state.config.max_tunnels {
        let live = state.live.lock().unwrap();
        if !live.contains_key(&id) && live.len() >= max {
            return unavailable_response();
        }
    }

    // Track the upgraded tunnel task from before returning 101 so `serve` shutdown waits
    // until this task exits and drops its Registry/Shared handles.
    state.tasks.clone().spawn(async move {
        let Ok(io) = upgrade.await else { return };
        run_server_session(state, id, key_bytes, tunnel_socket(io).await).await;
    });
    response
}

async fn close_tunnel_ws(
    ws_state: &WsCloseState<TunnelSocket>,
    reason: CancelReason,
) {
    let code = if ws_state.saw_text_frame() {
        Some(WS_CLOSE_UNSUPPORTED_DATA)
    } else if ws_state.saw_oversized_message() {
        Some(WS_CLOSE_MESSAGE_TOO_BIG)
    } else {
        match reason {
            CancelReason::Superseded => Some(WS_CLOSE_SUPERSEDED),
            CancelReason::Retired => Some(WS_CLOSE_NORMAL),
            CancelReason::Shutdown => Some(WS_CLOSE_GOING_AWAY),
            CancelReason::None => None,
        }
    };
    if let Some(code) = code {
        ws_state.close_with_code(code).await;
    } else {
        ws_state.detach();
    }
}

/// Drop both the `SendRequest` handle and hyper's `ClientTask` so hyper's detached H2 `ConnTask`
/// immediately emits HTTP/2 GOAWAY and releases `WsIo`, then flush the matching WebSocket close
/// code (or detach both halves so no stalled peer can keep `ConnTask` alive past shutdown).
async fn finish_server_session(
    ws_state: &WsCloseState<TunnelSocket>,
    sender: hyper::client::conn::http2::SendRequest<ObservedUploadBody>,
    conn: hyper::client::conn::http2::Connection<
        TokioIo<WsIo<TunnelSocket>>,
        ObservedUploadBody,
        TrackedExecutor,
    >,
    reason: CancelReason,
) {
    drop(sender);
    drop(conn);
    if reason != CancelReason::None
        || ws_state.saw_text_frame()
        || ws_state.saw_oversized_message()
    {
        let _ = time::timeout(GRACEFUL_CLOSE_TIMEOUT, ws_state.wait_io_released()).await;
    }
    close_tunnel_ws(ws_state, reason).await;
}

async fn run_server_session(
    state: Shared,
    id: String,
    key_bytes: [u8; 32],
    socket: TunnelSocket,
) {
    let mut stop_rx = state.stopping.clone();
    let setup_deadline = Instant::now() + state.control_timeout();
    let (ws_io, ws_state) = WsIo::new(socket);

    let mut h2_builder =
        hyper::client::conn::http2::Builder::new(TrackedExecutor(state.tasks.clone()));
    h2_builder
        .initial_stream_window_size(H2_INITIAL_STREAM_WINDOW)
        .initial_connection_window_size(H2_INITIAL_CONN_WINDOW)
        .max_frame_size(H2_MAX_FRAME_SIZE)
        .keep_alive_interval(PING_INTERVAL)
        .keep_alive_timeout(PONG_TIMEOUT)
        .keep_alive_while_idle(true)
        .timer(TokioTimer::new());

    let handshake = tokio::select! {
        biased;
        _ = wait_flag(&mut stop_rx) => {
            close_tunnel_ws(&ws_state, CancelReason::Shutdown).await;
            return;
        }
        result = time::timeout_at(setup_deadline, h2_builder.handshake::<_, ObservedUploadBody>(TokioIo::new(ws_io))) => result,
    };
    let Ok(Ok((sender, mut conn))) = handshake else {
        close_tunnel_ws(&ws_state, CancelReason::None).await;
        return;
    };

    // hyper::client::conn::http2::handshake returns before the server's initial SETTINGS frame
    // arrives. Complete one bounded GET /healthz round-trip while concurrently polling `&mut conn`
    // so `is_extended_connect_protocol_enabled()` is observed deterministically BEFORE we touch
    // `state.live` or evict a healthy incumbent with 4409.
    let probe_outcome = {
        let probe_uri = Uri::builder()
            .scheme(state.config.public_scheme.as_str())
            .authority(state.config.channel_host_header(&id).as_str())
            .path_and_query("/healthz")
            .build();
        let Ok(probe_uri) = probe_uri else {
            finish_server_session(&ws_state, sender, conn, CancelReason::None).await;
            return;
        };
        let probe_req = axum::http::Request::builder()
            .method(Method::GET)
            .uri(probe_uri)
            .body(ObservedUploadBody::empty())
            .expect("valid probe request");
        let mut probe_sender = sender.clone();
        let probe_fut = async move {
            if probe_sender.ready().await.is_err() {
                return false;
            }
            let Ok(resp) = probe_sender.send_request(probe_req).await else {
                return false;
            };
            if resp.status() != StatusCode::OK {
                return false;
            }
            let mut body = resp.into_body();
            let mut total = 0usize;
            while let Some(frame_res) = body.frame().await {
                let Ok(frame) = frame_res else {
                    return false;
                };
                if let Ok(data) = frame.into_data() {
                    total = total.saturating_add(data.len());
                    if total > MAX_CONTROL_BODY_BYTES {
                        return false;
                    }
                }
            }
            true
        };
        tokio::pin!(probe_fut);
        tokio::select! {
            biased;
            _ = wait_flag(&mut stop_rx) => Err(CancelReason::Shutdown),
            _ = time::sleep_until(setup_deadline) => Err(CancelReason::None),
            conn_res = &mut conn => {
                let _ = conn_res;
                Err(CancelReason::None)
            }
            ok = &mut probe_fut => if ok { Ok(()) } else { Err(CancelReason::None) },
        }
    };
    match probe_outcome {
        Ok(()) if conn.is_extended_connect_protocol_enabled() => {}
        Err(CancelReason::Shutdown) => {
            finish_server_session(&ws_state, sender, conn, CancelReason::Shutdown).await;
            return;
        }
        _ => {
            finish_server_session(&ws_state, sender, conn, CancelReason::None).await;
            return;
        }
    }

    let session_id = state.next_session_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (cancel_tx, mut cancel_rx) = watch::channel(CancelReason::None);
    let entry = ActiveTunnel {
        session_id,
        sender: sender.clone(),
        // The health exchange above has received the publisher's initial SETTINGS.
        permits: Arc::new(VisitorBudget::new(conn.current_max_send_streams())),
        cancel: cancel_tx.clone(),
    };

    #[cfg(test)]
    if let Some(slot) = &state.test_hooks.visitor_permits {
        let _ = slot.set(entry.permits.clone());
    }

    #[cfg(test)]
    if let Some(barrier) = state.test_hooks.before_publish.as_ref() {
        let wait_barrier = barrier.wait();
        tokio::pin!(wait_barrier);
        tokio::select! {
            biased;
            _ = wait_flag(&mut stop_rx) => {
                drop(entry);
                finish_server_session(&ws_state, sender, conn, CancelReason::Shutdown).await;
                return;
            }
            _ = &mut conn => {
                drop(entry);
                finish_server_session(&ws_state, sender, conn, CancelReason::None).await;
                return;
            }
            _ = &mut wait_barrier => {}
        }
    }

    let publish = {
        let id_for_db = id.clone();
        let live = state.live.clone();
        let max_tunnels = state.config.max_tunnels;
        let stopping = state.stopping.clone();
        #[cfg(test)]
        let publish_barrier = state
            .test_hooks
            .in_publish_blocking
            .as_ref()
            .and_then(|slot| slot.lock().unwrap().take());
        run_blocking(&state, move |registry| {
            // Re-verify against SQLite and insert under the same registry -> live lock order
            // used by handle_retire/revoke, without holding any lock across network handshakes.
            let authed_id = registry.authorize_connect(key_bytes)?;
            if authed_id != id_for_db {
                return Err(ConnectReject::CredentialInvalid);
            }
            #[cfg(test)]
            if let Some(barrier) = publish_barrier {
                barrier.wait();
            }
            let replaced = {
                let mut live = live.lock().unwrap();
                if *stopping.borrow()
                    || *entry.cancel.borrow() != CancelReason::None
                    || Instant::now() >= setup_deadline
                {
                    return Err(ConnectReject::Storage);
                }
                if let Some(max) = max_tunnels {
                    if !live.contains_key(&id_for_db) && live.len() >= max {
                        return Err(ConnectReject::Storage);
                    }
                }
                live.insert(id_for_db, entry)
            };
            if let Some(old) = replaced {
                let _ = old.cancel.send(CancelReason::Superseded);
            }
            Ok(())
        })
    };
    tokio::pin!(publish);
    let published = tokio::select! {
        biased;
        _ = wait_flag(&mut stop_rx) => {
            let _ = cancel_tx.send(CancelReason::Shutdown);
            remove_if_current(&state.live, &id, session_id);
            finish_server_session(&ws_state, sender, conn, CancelReason::Shutdown).await;
            return;
        }
        _ = time::sleep_until(setup_deadline) => {
            let _ = cancel_tx.send(CancelReason::Shutdown);
            remove_if_current(&state.live, &id, session_id);
            finish_server_session(&ws_state, sender, conn, CancelReason::None).await;
            return;
        }
        _ = &mut conn => {
            let _ = cancel_tx.send(CancelReason::Shutdown);
            remove_if_current(&state.live, &id, session_id);
            finish_server_session(&ws_state, sender, conn, CancelReason::None).await;
            return;
        }
        result = &mut publish => result,
    };
    if !matches!(published, Ok(Ok(()))) {
        let reason = match published {
            Ok(Err(ConnectReject::Retired)) => CancelReason::Retired,
            _ => CancelReason::None,
        };
        finish_server_session(&ws_state, sender, conn, reason).await;
        return;
    }

    // Post-publish readiness confirmation on the SAME H2 connection:
    // HEAD <control_origin>/v1/tunnel -> 204 tells the App its tunnel is live.
    let confirm_reason = {
        let confirm_uri = Uri::builder()
            .scheme(state.config.public_scheme.as_str())
            .authority(state.config.control_host_header().as_str())
            .path_and_query("/v1/tunnel")
            .build();
        let Ok(confirm_uri) = confirm_uri else {
            remove_if_current(&state.live, &id, session_id);
            let _ = cancel_tx.send(CancelReason::Shutdown);
            finish_server_session(&ws_state, sender, conn, CancelReason::None).await;
            return;
        };
        let confirm_req = axum::http::Request::builder()
            .method(Method::HEAD)
            .uri(confirm_uri)
            .body(ObservedUploadBody::empty())
            .expect("valid confirmation request");
        let mut confirm_sender = sender.clone();
        let confirm_fut = async move {
            if confirm_sender.ready().await.is_err() {
                return false;
            }
            match confirm_sender.send_request(confirm_req).await {
                Ok(resp) => resp.status() == StatusCode::NO_CONTENT,
                Err(_) => false,
            }
        };
        tokio::pin!(confirm_fut);
        tokio::select! {
            biased;
            _ = wait_flag(&mut stop_rx) => Some(CancelReason::Shutdown),
            reason = wait_cancel(&mut cancel_rx) => Some(reason),
            _ = time::sleep_until(setup_deadline) => Some(CancelReason::None),
            conn_res = &mut conn => {
                let _ = conn_res;
                Some(CancelReason::None)
            }
            ok = &mut confirm_fut => if ok { None } else { Some(CancelReason::None) },
        }
    };
    let exit_reason = if let Some(reason) = confirm_reason {
        reason
    } else {
        tokio::select! {
            biased;
            _ = wait_flag(&mut stop_rx) => CancelReason::Shutdown,
            reason = wait_cancel(&mut cancel_rx) => reason,
            conn_res = &mut conn => {
                let _ = conn_res;
                CancelReason::None
            }
        }
    };

    // Never let a stale session remove a newer session registered under the same channel ID.
    remove_if_current(&state.live, &id, session_id);
    if exit_reason != CancelReason::None {
        let _ = cancel_tx.send(exit_reason);
    }
    finish_server_session(&ws_state, sender, conn, exit_reason).await;
}

fn remove_if_current(
    live: &StdMutex<HashMap<String, ActiveTunnel>>,
    id: &str,
    session_id: u64,
) {
    let mut guard = live.lock().unwrap();
    if guard.get(id).is_some_and(|cur| cur.session_id == session_id) {
        guard.remove(id);
    }
}

/// Wraps a forwarded visitor request body so `UPSTREAM_HEADER_TIMEOUT` starts only after
/// the request body finishes streaming, while still catching stalled uploads (visitor silence
/// or upstream backpressure) via `progress` + `waiting_on_visitor`.
struct ObservedUploadBody {
    inner: Body,
    progress: watch::Sender<u64>,
    waiting_on_visitor: Arc<AtomicBool>,
    finished: Option<tokio::sync::oneshot::Sender<()>>,
}

impl ObservedUploadBody {
    fn empty() -> Self {
        Self::new(Body::empty()).0
    }

    fn new(
        inner: Body,
    ) -> (
        Self,
        watch::Receiver<u64>,
        Arc<AtomicBool>,
        tokio::sync::oneshot::Receiver<()>,
    ) {
        let (progress_tx, progress_rx) = watch::channel(0u64);
        let waiting_on_visitor = Arc::new(AtomicBool::new(false));
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let finished = if inner.is_end_stream() {
            let _ = done_tx.send(());
            None
        } else {
            Some(done_tx)
        };
        (
            Self {
                inner,
                progress: progress_tx,
                waiting_on_visitor: waiting_on_visitor.clone(),
                finished,
            },
            progress_rx,
            waiting_on_visitor,
            done_rx,
        )
    }

    fn mark_finished(&mut self) {
        self.waiting_on_visitor.store(false, Ordering::Release);
        if let Some(tx) = self.finished.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for ObservedUploadBody {
    fn drop(&mut self) {
        self.mark_finished();
    }
}

impl hyper::body::Body for ObservedUploadBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<std::result::Result<hyper::body::Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                this.waiting_on_visitor.store(false, Ordering::Release);
                if frame.data_ref().is_some_and(|chunk| !chunk.is_empty()) {
                    this.progress.send_modify(|n| *n = n.wrapping_add(1));
                }
                if this.inner.is_end_stream() {
                    this.mark_finished();
                }
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(None) => {
                this.mark_finished();
                Poll::Ready(None)
            }
            Poll::Ready(Some(Err(err))) => {
                this.mark_finished();
                Poll::Ready(Some(Err(err)))
            }
            Poll::Pending => {
                this.waiting_on_visitor.store(true, Ordering::Release);
                Poll::Pending
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.inner.size_hint()
    }
}

enum ResponseWaitTimeout {
    UploadIdle,
    UpstreamHeader,
}

/// Holds a channel's concurrency permit until the visitor response body finishes or drops.
struct PermitBody {
    inner: hyper::body::Incoming,
    _permit: VisitorPermit,
}

impl hyper::body::Body for PermitBody {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<std::result::Result<hyper::body::Frame<Self::Data>, Self::Error>>> {
        Pin::new(&mut self.inner).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.inner.size_hint()
    }
}

fn filter_response_headers(upstream: &HeaderMap, mut reply: axum::http::response::Builder) -> axum::http::response::Builder {
    let nominated = connection_nominated_headers(upstream);
    for (name, value) in upstream {
        if is_hop_by_hop(name)
            || *name == header::SET_COOKIE
            || name == "piik-tunnel-status"
            || nominated.iter().any(|n| n == name)
        {
            continue;
        }
        reply = reply.header(name, value);
    }
    reply
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TunnelKind {
    WebSocket,
    Data {
        backup_disposition: Option<&'static str>,
    },
}

enum HostedVisitorAction {
    LocalWeb,
    Tunnel(TunnelKind),
    Reject(Response),
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn valid_room_path_segment(raw: &str) -> bool {
    if raw.is_empty() || raw.contains('/') || raw.contains('\\') {
        return false;
    }
    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return false;
            }
            let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) else {
                return false;
            };
            decoded.push((hi << 4) | lo);
            i += 3;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    if decoded.is_empty()
        || decoded == b"."
        || decoded == b".."
        || decoded.iter().any(|&b| matches!(b, b'/' | b'\\' | 0))
    {
        return false;
    }
    std::str::from_utf8(&decoded).is_ok()
}

fn backup_download_disposition(method: &Method, path: &str) -> Option<&'static str> {
    if *method != Method::GET {
        return None;
    }
    if path == "/channel/backup" {
        return Some(CHANNEL_BACKUP_DISPOSITION);
    }
    room_backup_path(path).then_some(ROOM_BACKUP_DISPOSITION)
}

fn room_backup_path(path: &str) -> bool {
    path.strip_prefix("/channel/rooms/")
        .and_then(|rest| rest.strip_suffix("/backup"))
        .is_some_and(valid_room_path_segment)
}

fn backup_submission(method: &Method, path: &str) -> bool {
    match *method {
        Method::PUT => matches!(path, "/channel/backup" | "/channel/rooms/backup") || room_backup_path(path),
        Method::POST => path == "/channel/rooms/copy",
        _ => false,
    }
}

fn hardened_empty_response(status: StatusCode) -> Response {
    (
        status,
        [
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(SANDBOXED_API_CSP),
            ),
            (
                header::REFERRER_POLICY,
                HeaderValue::from_static("no-referrer"),
            ),
            (
                HeaderName::from_static("x-robots-tag"),
                HeaderValue::from_static("noindex, nofollow"),
            ),
        ],
    )
        .into_response()
}

fn upgrade_required_visitor_response() -> Response {
    let mut resp = hardened_empty_response(StatusCode::UPGRADE_REQUIRED);
    resp.headers_mut()
        .insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    resp.headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
    resp
}

fn single_header_str<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>, ()> {
    let mut values = headers.get_all(name).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(());
    }
    let text = first.to_str().map_err(|_| ())?;
    if text.bytes().any(|b| b.is_ascii_control()) {
        return Err(());
    }
    Ok(Some(text.trim()))
}

fn accepts_html_document(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|item| {
            let mut parts = item.split(';');
            let is_doc = parts.next().is_some_and(|media| {
                let media = media.trim();
                media.eq_ignore_ascii_case("text/html")
                    || media.eq_ignore_ascii_case("application/xhtml+xml")
            });
            is_doc
                && parts
                    .filter_map(|param| param.split_once('='))
                    .filter(|(k, _)| k.trim().eq_ignore_ascii_case("q"))
                    .all(|(_, q)| q.trim().parse::<f64>().is_ok_and(|w| w > 0.0 && w <= 1.0))
        })
}

fn allows_hosted_data_request(headers: &HeaderMap) -> bool {
    let (Ok(site), Ok(mode), Ok(dest)) = (
        single_header_str(headers, "sec-fetch-site"),
        single_header_str(headers, "sec-fetch-mode"),
        single_header_str(headers, "sec-fetch-dest"),
    ) else {
        return false;
    };
    if site.is_some() || mode.is_some() || dest.is_some() {
        let same_origin = site.is_some_and(|v| v.eq_ignore_ascii_case("same-origin"));
        let non_nav = mode.is_none_or(|v| {
            !v.eq_ignore_ascii_case("navigate") && !v.eq_ignore_ascii_case("nested-navigate")
        });
        let empty_dest = dest.is_none_or(|v| v.eq_ignore_ascii_case("empty"));
        return same_origin && non_nav && empty_dest;
    }
    !accepts_html_document(headers)
}

fn allows_hosted_ws_request(headers: &HeaderMap) -> bool {
    let (Ok(site), Ok(mode), Ok(dest)) = (
        single_header_str(headers, "sec-fetch-site"),
        single_header_str(headers, "sec-fetch-mode"),
        single_header_str(headers, "sec-fetch-dest"),
    ) else {
        return false;
    };
    let site_ok = site.is_none_or(|v| v.eq_ignore_ascii_case("same-origin"));
    let mode_ok = mode.is_none_or(|v| v.eq_ignore_ascii_case("websocket"));
    let dest_ok =
        dest.is_none_or(|v| v.eq_ignore_ascii_case("empty") || v.eq_ignore_ascii_case("websocket"));
    site_ok && mode_ok && dest_ok
}

fn classify_hosted_visitor_request(
    method: &Method,
    path: &str,
    headers: &HeaderMap,
) -> HostedVisitorAction {
    if path == "/channel" {
        if *method != Method::GET {
            return HostedVisitorAction::Reject(method_not_allowed("GET"));
        }
        if !is_websocket_upgrade(method, headers) {
            return HostedVisitorAction::Reject(upgrade_required_visitor_response());
        }
        if !allows_hosted_ws_request(headers) {
            return HostedVisitorAction::Reject(hardened_empty_response(StatusCode::NOT_FOUND));
        }
        return HostedVisitorAction::Tunnel(TunnelKind::WebSocket);
    }
    if path == "/healthz" || path.starts_with("/channel/") {
        if !allows_hosted_data_request(headers) {
            return HostedVisitorAction::Reject(hardened_empty_response(StatusCode::NOT_FOUND));
        }
        return HostedVisitorAction::Tunnel(TunnelKind::Data {
            backup_disposition: backup_download_disposition(method, path),
        });
    }
    HostedVisitorAction::LocalWeb
}

fn has_disallowed_content_encoding(headers: &HeaderMap) -> bool {
    headers.get_all(header::CONTENT_ENCODING).iter().any(|v| {
        v.to_str()
            .ok()
            .is_none_or(|raw| !raw.trim().eq_ignore_ascii_case("identity"))
    })
}

fn single_content_length(headers: &HeaderMap) -> Result<Option<HeaderValue>, ()> {
    let mut values = headers.get_all(header::CONTENT_LENGTH).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(());
    }
    let raw = first.to_str().map_err(|_| ())?.trim();
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) || raw.parse::<u64>().is_err() {
        return Err(());
    }
    Ok(Some(first.clone()))
}

fn single_media_essence(headers: &HeaderMap) -> Result<Option<String>, ()> {
    let mut values = headers.get_all(header::CONTENT_TYPE).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(());
    }
    let raw = first.to_str().map_err(|_| ())?;
    if raw.bytes().any(|b| b.is_ascii_control()) {
        return Err(());
    }
    let essence = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if essence.is_empty() {
        return Err(());
    }
    Ok(Some(essence))
}

fn build_hardened_tunnel_response(
    kind: TunnelKind,
    upstream_resp: hyper::Response<hyper::body::Incoming>,
    permit: VisitorPermit,
) -> Response {
    let status = upstream_resp.status();
    let backup_disposition = match kind {
        TunnelKind::WebSocket => {
            if status.is_client_error() || status.is_server_error() {
                return hardened_empty_response(status);
            }
            return hardened_empty_response(StatusCode::BAD_GATEWAY);
        }
        TunnelKind::Data { backup_disposition } => backup_disposition,
    };
    if status.is_informational() || status.is_redirection() {
        return hardened_empty_response(StatusCode::BAD_GATEWAY);
    }
    let headers = upstream_resp.headers();
    if has_disallowed_content_encoding(headers) {
        return hardened_empty_response(StatusCode::BAD_GATEWAY);
    }
    let Ok(media) = single_media_essence(headers) else {
        return hardened_empty_response(StatusCode::BAD_GATEWAY);
    };
    let Ok(content_length) = single_content_length(headers) else {
        return hardened_empty_response(StatusCode::BAD_GATEWAY);
    };

    if status == StatusCode::NO_CONTENT {
        if media.is_some() {
            return hardened_empty_response(StatusCode::BAD_GATEWAY);
        }
        return hardened_empty_response(StatusCode::NO_CONTENT);
    }

    if media.is_none() && (status.is_client_error() || status.is_server_error()) {
        let is_empty = upstream_resp.body().is_end_stream()
            || content_length
                .as_ref()
                .and_then(|v| v.to_str().ok())
                .is_some_and(|raw| raw.trim() == "0");
        if is_empty {
            return hardened_empty_response(status);
        }
        return hardened_empty_response(StatusCode::BAD_GATEWAY);
    }

    let (canonical_ct, disposition): (&'static str, Option<&'static str>) =
        match (status, media.as_deref()) {
            (s, Some("application/json"))
                if s == StatusCode::OK
                    || s == StatusCode::CREATED
                    || s.is_client_error()
                    || s.is_server_error() =>
            {
                ("application/json", None)
            }
            (s, Some("text/plain"))
                if s == StatusCode::OK || s.is_client_error() || s.is_server_error() =>
            {
                ("text/plain; charset=utf-8", None)
            }
            (StatusCode::OK, Some("application/zip")) if backup_disposition.is_some() => {
                ("application/zip", backup_disposition)
            }
            _ => return hardened_empty_response(StatusCode::BAD_GATEWAY),
        };

    let mut reply = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, canonical_ct)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::CONTENT_SECURITY_POLICY, SANDBOXED_API_CSP)
        .header(header::REFERRER_POLICY, "no-referrer")
        .header("x-robots-tag", "noindex, nofollow");
    if let Some(disposition) = disposition {
        reply = reply.header(header::CONTENT_DISPOSITION, disposition);
    }
    if let Some(length) = content_length {
        reply = reply.header(header::CONTENT_LENGTH, length);
    }
    let body = Body::new(PermitBody {
        inner: upstream_resp.into_body(),
        _permit: permit,
    });
    reply
        .body(body)
        .unwrap_or_else(|_| hardened_empty_response(StatusCode::BAD_GATEWAY))
}

async fn handle_visitor(state: Shared, id: String, mut req: Request) -> Response {
    if *req.method() == Method::CONNECT {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::CACHE_CONTROL, "no-store")],
        )
            .into_response();
    }
    if connection_nominates_protected(req.headers()) {
        return (
            StatusCode::BAD_REQUEST,
            [(header::CACHE_CONTROL, "no-store")],
        )
            .into_response();
    }
    let active = { state.live.lock().unwrap().get(&id).cloned() };
    let Some(active) = active else {
        let mut response = state.pages.offline_response(req.method(), req.headers());
        if matches!(*req.method(), Method::GET | Method::HEAD) && req.uri().path() == "/healthz" {
            response.headers_mut().insert("piik-tunnel-status", HeaderValue::from_static("offline"));
        }
        return response;
    };
    let tunnel_kind = if let Some(frontend) = state.web_frontend.as_ref() {
        match classify_hosted_visitor_request(req.method(), req.uri().path(), req.headers()) {
            HostedVisitorAction::LocalWeb => {
                let mut resp = frontend
                    .clone()
                    .call(req)
                    .await
                    .unwrap_or_else(|never| match never {});
                resp.headers_mut().insert(
                    header::REFERRER_POLICY,
                    HeaderValue::from_static("no-referrer"),
                );
                resp.headers_mut().insert(
                    HeaderName::from_static("x-robots-tag"),
                    HeaderValue::from_static("noindex, nofollow"),
                );
                return resp;
            }
            HostedVisitorAction::Reject(resp) => return resp,
            HostedVisitorAction::Tunnel(kind) => Some(kind),
        }
    } else {
        None
    };
    let ws_upgrade = match tunnel_kind {
        Some(TunnelKind::WebSocket) => true,
        Some(TunnelKind::Data { .. }) => false,
        None => is_websocket_upgrade(req.method(), req.headers()),
    };
    let channel = ws_upgrade && req.uri().path() == "/channel";
    let permit = match active.permits.try_acquire(channel) {
        Ok(permit) => permit,
        Err(limit) => {
            let count = state.capacity_refusals.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
            if count.is_power_of_two() {
                log::warn!(target: "piik.tunnel", "{}", serde_json::json!({
                    "event": "visitor_capacity", "refusalsSinceStart": count,
                }));
            }
            return limit.response();
        }
    };

    let upstream_header_timeout = state.upstream_header_timeout();
    let upload_idle_timeout = state.upload_idle_timeout();
    let setup_deadline = Instant::now() + upstream_header_timeout;
    let mut ready_sender = active.sender.clone();
    let mut setup_cancel = active.cancel.subscribe();
    let ready_result = tokio::select! {
        biased;
        _ = wait_cancel(&mut setup_cancel) => {
            return state.pages.offline_response(req.method(), req.headers());
        }
        res = time::timeout_at(setup_deadline, ready_sender.ready()) => res,
    };
    if !matches!(ready_result, Ok(Ok(()))) {
        return state.pages.offline_response(req.method(), req.headers());
    }

    let visitor_ws_key = if ws_upgrade {
        req.headers()
            .get(header::SEC_WEBSOCKET_KEY)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.trim().to_owned())
    } else {
        None
    };
    let visitor_upgrade = ws_upgrade.then(|| hyper::upgrade::on(&mut req));
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let canonical_host = state.config.channel_host_header(&id);
    let Ok(forward_uri) = Uri::builder()
        .scheme(state.config.public_scheme.as_str())
        .authority(canonical_host.as_str())
        .path_and_query(path_and_query)
        .build()
    else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let nominated = connection_nominated_headers(req.headers());

    let mut out_builder = axum::http::Request::builder()
        .method(if ws_upgrade {
            Method::CONNECT
        } else {
            req.method().clone()
        })
        .uri(forward_uri);
    if ws_upgrade {
        out_builder = out_builder.extension(hyper::ext::Protocol::from_static("websocket"));
    }
    for (name, value) in req.headers() {
        if *name == header::HOST
            || *name == header::COOKIE
            || is_hop_by_hop(name)
            || is_proxy_forwarding_header(name)
            || nominated.iter().any(|n| n == name)
            || (ws_upgrade && *name == header::SEC_WEBSOCKET_KEY)
        {
            continue;
        }
        out_builder = out_builder.header(name, value);
    }

    let reply_timeout = if backup_submission(req.method(), req.uri().path()) {
        state.writer_reply_timeout()
    } else {
        upstream_header_timeout
    };
    let (observed_body, mut upload_progress, waiting_on_visitor, body_done) = if ws_upgrade {
        ObservedUploadBody::new(Body::empty())
    } else {
        ObservedUploadBody::new(req.into_body())
    };
    let Ok(out_req) = out_builder.body(observed_body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let mut req_cancel = active.cancel.subscribe();
    let send_fut = ready_sender.send_request(out_req);
    tokio::pin!(send_fut);
    let wait_timeout = async {
        tokio::pin!(body_done);
        loop {
            tokio::select! {
                biased;
                _ = &mut body_done => break,
                changed = upload_progress.changed() => {
                    if changed.is_err() {
                        break;
                    }
                }
                _ = time::sleep(upload_idle_timeout) => {
                    return ResponseWaitTimeout::UploadIdle;
                }
            }
        }
        time::sleep(reply_timeout).await;
        ResponseWaitTimeout::UpstreamHeader
    };
    let upstream_result = tokio::select! {
        biased;
        _ = wait_cancel(&mut req_cancel) => {
            return (StatusCode::BAD_GATEWAY, [(header::CACHE_CONTROL, "no-store")]).into_response();
        }
        res = &mut send_fut => Ok(res),
        kind = wait_timeout => Err(kind),
    };
    let mut upstream_resp = match upstream_result {
        Ok(Ok(resp)) => resp,
        Ok(Err(_)) => {
            return (
                StatusCode::BAD_GATEWAY,
                [(header::CACHE_CONTROL, "no-store")],
            )
                .into_response();
        }
        Err(ResponseWaitTimeout::UploadIdle) => {
            let status = if waiting_on_visitor.load(Ordering::Acquire) {
                StatusCode::REQUEST_TIMEOUT
            } else {
                StatusCode::GATEWAY_TIMEOUT
            };
            return (status, [(header::CACHE_CONTROL, "no-store")]).into_response();
        }
        Err(ResponseWaitTimeout::UpstreamHeader) => {
            return (
                StatusCode::GATEWAY_TIMEOUT,
                [(header::CACHE_CONTROL, "no-store")],
            )
                .into_response();
        }
    };

    if ws_upgrade && upstream_resp.status() == StatusCode::OK {
        let Some(ws_key) = visitor_ws_key else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let upstream_upgrade = hyper::upgrade::on(&mut upstream_resp);
        let mut reply = switching_protocols(&ws_key);
        for name in [
            header::SEC_WEBSOCKET_PROTOCOL,
            header::SEC_WEBSOCKET_EXTENSIONS,
        ] {
            for value in upstream_resp.headers().get_all(&name) {
                reply = reply.header(&name, value);
            }
        }
        if let Some(visitor_upgrade) = visitor_upgrade {
            let mut bridge_cancel = active.cancel.subscribe();
            state.tasks.spawn(async move {
                let _permit = permit;
                let bridge = async {
                    let (v_io, u_io) = time::timeout(upstream_header_timeout, async {
                        tokio::try_join!(visitor_upgrade, upstream_upgrade)
                    })
                    .await
                    .ok()?
                    .ok()?;
                    let _ = crate::web::copy_to_visitor(
                        TokioIo::new(v_io), TokioIo::new(u_io), VISITOR_WRITE_TIMEOUT,
                    ).await;
                    Some(())
                };
                tokio::select! {
                    biased;
                    _ = wait_cancel(&mut bridge_cancel) => {}
                    _ = bridge => {}
                }
            });
        }
        return reply
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }

    #[cfg(test)]
    if upstream_resp.headers().contains_key("x-test-hold-body") {
        // Stop before polling the H2 body, independent of visitor TCP buffers.
        if let Some(pause) = &state.test_hooks.before_visitor_body {
            pause.wait().await;
        }
    }

    // Even a passthrough channel upgrade bypassed the body budget. A rejected
    // upgrade must never leave a streaming HTTP response behind.
    if let Some(kind) = tunnel_kind.or_else(|| channel.then_some(TunnelKind::WebSocket)) {
        return build_hardened_tunnel_response(kind, upstream_resp, permit);
    }

    let reply = filter_response_headers(
        upstream_resp.headers(),
        Response::builder().status(upstream_resp.status()),
    );
    let body = Body::new(PermitBody {
        inner: upstream_resp.into_body(),
        _permit: permit,
    });
    reply
        .body(body)
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

async fn dispatch(
    State(state): State<Shared>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    let Some((host, port)) = parse_host_header(req.headers(), &state.config.public_scheme) else {
        return problem_response(
            StatusCode::BAD_REQUEST,
            PROBLEM_ABOUT_BLANK,
            "Invalid Host header",
            None,
        );
    };
    if port != state.config.effective_public_port() {
        return problem_response(
            StatusCode::MISDIRECTED_REQUEST,
            PROBLEM_ABOUT_BLANK,
            "Misdirected Request",
            None,
        );
    }
    if host == state.config.control_host {
        let method = req.method().clone();
        let path = req.uri().path().to_owned();
        match path.as_str() {
            "/healthz" => {
                if matches!(method, Method::GET | Method::HEAD) {
                    return handle_healthz(state, method).await;
                }
                return method_not_allowed("GET, HEAD");
            }
            "/v1/channel" => match method {
                Method::POST => return handle_register(state, peer, req).await,
                Method::DELETE => return handle_retire(state, req.headers().clone()).await,
                _ => return method_not_allowed("POST, DELETE"),
            },
            "/v1/tunnel" => {
                if method != Method::GET {
                    return method_not_allowed("GET");
                }
                if *state.stopping.borrow() {
                    return unavailable_response();
                }
                let Some(key_bytes) = bearer_key(req.headers()) else {
                    return problem_response(
                        StatusCode::BAD_REQUEST,
                        PROBLEM_ABOUT_BLANK,
                        "Invalid Authorization header",
                        None,
                    );
                };
                let Some(ws) = tunnel_upgrade(req) else {
                    let mut response = problem_response(
                        StatusCode::UPGRADE_REQUIRED,
                        PROBLEM_ABOUT_BLANK,
                        "WebSocket upgrade required",
                        None,
                    );
                    response.headers_mut().insert(header::UPGRADE, HeaderValue::from_static("websocket"));
                    response.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
                    return response;
                };
                return handle_connect(state, key_bytes, ws).await;
            }
            _ => {
                if let Some(response) = state.pages.control_response(&path, &method) {
                    return response;
                }
                return problem_response(
                    StatusCode::NOT_FOUND,
                    PROBLEM_ABOUT_BLANK,
                    "Not Found",
                    None,
                );
            }
        }
    }
    if let Some(id) = state.config.visitor_channel_id(&host) {
        return handle_visitor(state, id.to_owned(), req).await;
    }
    problem_response(
        StatusCode::MISDIRECTED_REQUEST,
        PROBLEM_ABOUT_BLANK,
        "Misdirected Request",
        None,
    )
}

/// Accept a bare channel label, a visitor hostname or a visitor origin.
pub fn parse_revoke_channel_id(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "channel label or origin is required");
    let lower = trimmed.to_ascii_lowercase();
    if valid_id(&lower) {
        return Ok(lower);
    }
    let parsed = if trimmed.contains("://") {
        url::Url::parse(trimmed).context("invalid channel origin")?
    } else {
        url::Url::parse(&format!("https://{trimmed}")).context("invalid channel host")?
    };
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("channel origin is missing a hostname"))?
        .to_ascii_lowercase();
    let (label, suffix) = host.split_once('.').context("expected a channel hostname")?;
    // An apex such as piik.cc is a control address, not a visitor subdomain.
    ensure!(
        matches!(parsed.host(), Some(url::Host::Domain(_)))
            && (suffix == "localhost" || suffix.contains('.'))
            && valid_id(label),
        "expected a channel label or channel origin"
    );
    Ok(label.to_owned())
}

async fn handle_admin_stream(state: Shared, stream: operator_ipc::Stream) {
    let _ = time::timeout(ADMIN_IPC_TIMEOUT, async {
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        let Ok(n) = (&mut reader)
            .take(ADMIN_IPC_MAX_LINE_BYTES)
            .read_line(&mut line)
            .await
        else {
            return;
        };
        if n == 0 || !line.ends_with('\n') {
            return;
        }
        let reply = match line.trim().split_once(' ') {
            Some(("revoke", raw_target)) => match parse_revoke_channel_id(raw_target) {
                Ok(id) => {
                    let id_for_db = id.clone();
                    let live = state.live.clone();
                    match run_blocking(&state, move |registry| {
                        let outcome = registry.revoke_by_id(&id_for_db)?;
                        if matches!(outcome, RevokeOutcome::Revoked(_)) {
                            let removed = live.lock().unwrap().remove(&id_for_db);
                            if let Some(active) = removed {
                                let _ = active.cancel.send(CancelReason::Retired);
                            }
                        }
                        Ok::<RevokeOutcome, anyhow::Error>(outcome)
                    })
                    .await
                    {
                        Ok(Ok(RevokeOutcome::Revoked(id))) => format!("ok revoked {id}\n"),
                        Ok(Ok(RevokeOutcome::AlreadyRetired(id))) => {
                            format!("ok already_retired {id}\n")
                        }
                        Ok(Ok(RevokeOutcome::NotFound(id))) => format!("err not_found {id}\n"),
                        Ok(Err(error)) => format!("err {error}\n"),
                        Err(_) => "err unavailable\n".to_owned(),
                    }
                }
                Err(error) => format!("err {error}\n"),
            },
            _ => "err unknown_command\n".to_owned(),
        };
        let mut writer = reader.into_inner();
        let _ = writer.write_all(reply.as_bytes()).await;
        let _ = writer.flush().await;
    })
    .await;
}

/// Revoke a channel locally as the tunnel operator. Connects to the running server's private
/// local IPC endpoint if live (tombstoning the record and immediately closing any active tunnel),
/// or falls back to locking `relay.lock` directly when the server is stopped.
pub async fn revoke_channel(directory: &FilePath, target: &str) -> Result<RevokeOutcome> {
    let id = parse_revoke_channel_id(target)?;
    if let Ok(stream) = operator_ipc::connect(directory, ADMIN_IPC_ENDPOINT).await {
        return time::timeout(ADMIN_IPC_TIMEOUT, async move {
            let mut stream = BufReader::new(stream);
            stream
                .get_mut()
                .write_all(format!("revoke {id}\n").as_bytes())
                .await?;
            stream.get_mut().flush().await?;
            let mut line = String::new();
            let n = (&mut stream)
                .take(ADMIN_IPC_MAX_LINE_BYTES)
                .read_line(&mut line)
                .await?;
            ensure!(n > 0 && line.ends_with('\n'), "Tunnel server returned no response");
            let trimmed = line.trim();
            if let Some(revoked) = trimmed.strip_prefix("ok revoked ") {
                return Ok(RevokeOutcome::Revoked(revoked.to_owned()));
            }
            if let Some(retired) = trimmed.strip_prefix("ok already_retired ") {
                return Ok(RevokeOutcome::AlreadyRetired(retired.to_owned()));
            }
            if let Some(missing) = trimmed.strip_prefix("err not_found ") {
                return Ok(RevokeOutcome::NotFound(missing.to_owned()));
            }
            anyhow::bail!(
                "{}",
                trimmed
                    .strip_prefix("err ")
                    .unwrap_or("Tunnel server rejected revoke request")
            );
        })
        .await?;
    }
    let dir = directory.to_path_buf();
    let id_for_db = id.clone();
    tokio::task::spawn_blocking(move || {
        let mut registry = Registry::open(&dir)?;
        registry.revoke_by_id(&id_for_db)
    })
    .await
    .map_err(|error| anyhow!("Offline revoke worker failed: {error}"))?
}

/// Serve the self-hosted invitation tunnel node until `stop` resolves.
pub async fn serve(
    listener: TcpListener,
    directory: &FilePath,
    config: TunnelConfig,
    stop: impl Future<Output = ()>,
) -> Result<()> {
    serve_with_hooks(
        listener,
        directory,
        config,
        stop,
        #[cfg(test)]
        TestHooks::default(),
    )
    .await
}

async fn serve_with_hooks(
    listener: TcpListener,
    directory: &FilePath,
    config: TunnelConfig,
    stop: impl Future<Output = ()>,
    #[cfg(test)] test_hooks: TestHooks,
) -> Result<()> {
    let config = Arc::new(config.validated()?);
    let pages = Arc::new(OperatorPages::load(&config)?);
    let web_frontend = pages.frontend(&config)?.map(TowerToHyperService::new);
    let open_dir = directory.to_path_buf();
    let registry = tokio::task::spawn_blocking(move || Registry::open(&open_dir))
        .await
        .map_err(|error| anyhow!("Tunnel storage worker failed: {error}"))??;
    #[cfg(test)]
    let bind_admin = !test_hooks.skip_operator_ipc;
    #[cfg(not(test))]
    let bind_admin = true;
    let admin_listener = if bind_admin {
        Some(operator_ipc::Listener::bind(directory, ADMIN_IPC_ENDPOINT)?)
    } else {
        None
    };

    let registry = Arc::new(Mutex::new(registry));
    let (stop_tx, stop_rx) = watch::channel(false);
    let shared = Shared {
        config,
        registry: registry.clone(),
        register_rate: Arc::new(StdMutex::new(RegisterRateLimiter::new())),
        live: Arc::new(StdMutex::new(HashMap::new())),
        web_frontend,
        pages: pages.clone(),
        next_session_id: Arc::new(AtomicU64::new(0)),
        capacity_refusals: Arc::new(AtomicU64::new(0)),
        stopping: stop_rx.clone(),
        tasks: TaskTracker::new(),
        #[cfg(test)]
        test_hooks,
    };

    if let Some(TunnelPageSource::Remote(url)) = &shared.config.offline_page {
        let url = url.clone();
        let mut fetch_stop = stop_rx.clone();
        shared.tasks.spawn(async move {
            tokio::select! {
                biased;
                _ = wait_flag(&mut fetch_stop) => {}
                _ = pages.load_snapshot(&url) => {}
            }
        });
    }

    if let Some(mut admin) = admin_listener {
        let admin_state = shared.clone();
        let mut admin_stop = stop_rx.clone();
        shared.tasks.spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = wait_flag(&mut admin_stop) => break,
                    stream = admin.accept_with_retry() => {
                        let req_state = admin_state.clone();
                        admin_state.tasks.spawn(async move {
                            handle_admin_stream(req_state, stream).await;
                        });
                    }
                }
            }
        });
    }

    let router = Router::new()
        .fallback(dispatch)
        .with_state(shared.clone());

    let live_for_shutdown = shared.live.clone();
    let mut http_stop = stop_rx.clone();
    let server = crate::web::serve_http(
        listener,
        router,
        crate::web::HttpEntry::Tunnel(STREAM_IDLE_TIMEOUT),
        async move {
            wait_flag(&mut http_stop).await;
        },
    );
    tokio::pin!(server, stop);
    let serve_result = tokio::select! {
        res = &mut server => {
            let _ = stop_tx.send(true);
            res
        }
        _ = &mut stop => {
            let _ = stop_tx.send(true);
            let active: Vec<ActiveTunnel> =
                live_for_shutdown.lock().unwrap().drain().map(|(_, v)| v).collect();
            for tunnel in active {
                let _ = tunnel.cancel.send(CancelReason::Shutdown);
            }
            server.await
        }
    };
    let active: Vec<ActiveTunnel> =
        live_for_shutdown.lock().unwrap().drain().map(|(_, v)| v).collect();
    for tunnel in active {
        let _ = tunnel.cancel.send(CancelReason::Shutdown);
    }
    shared.tasks.close();
    shared.tasks.wait().await;

    serve_result.context("Tunnel HTTP server exited with error")
}
