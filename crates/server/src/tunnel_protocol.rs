//! Shared v1 wire contract, RFC 9457 error decoding, and WSS + native HTTP/2 (RFC 9113 +
//! RFC 8441 Extended CONNECT) transport for `piik-server tunnel`.
//!
//! One outbound WebSocket (`GET /v1/tunnel`) carries a single HTTP/2 connection from the server
//! node (HTTP/2 client) to the host App (HTTP/2 server with `SETTINGS_ENABLE_CONNECT_PROTOCOL=1`).
//! Visitor HTTP requests travel as native HTTP/2 requests and visitor WebSocket upgrades travel
//! as RFC 8441 Extended CONNECT (`:protocol = websocket`) streams directly into `channel_router`.
//!
//! Every stream passes through `VisitorGuard`, which:
//! - intercepts only exact `HEAD https://<control_authority>/v1/tunnel` once as the server's
//!   post-publish readiness confirmation (`204 No Content`), never forwarding it to the channel;
//! - verifies `:authority`, optional `Host`, and `Origin` against `visitor_origin` on every
//!   visitor request, preventing remote traffic or an untrusted server from ever inheriting local
//!   loopback identity.

use anyhow::{anyhow, Result};
use axum::{
    extract::Request as AxumRequest,
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response as AxumResponse},
    Router,
};
use base64ct::{Base64, Base64UrlUnpadded, Encoding};
use bytes::{Bytes, BytesMut};
use futures_util::{Sink, SinkExt, Stream};
use hyper_util::{
    rt::{TokioExecutor, TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use ring::digest;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::{
    fmt,
    io,
    pin::Pin,
    sync::{Arc, Mutex as StdMutex},
    task::{Context as TaskContext, Poll, Waker},
    time::{Duration, SystemTime},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    sync::{oneshot, watch},
    time::{self, Instant},
};
use tokio_tungstenite::tungstenite::{
    protocol::{frame::coding::CloseCode, CloseFrame, Role, WebSocketConfig},
    error::CapacityError, Error as WsError, Message as TungsteniteMessage,
};

pub const HEALTH_MARKER: &str = "piik-tunnel";
pub const PROBLEM_JSON_MEDIA_TYPE: &str = "application/problem+json";
pub const PROBLEM_ABOUT_BLANK: &str = "about:blank";
pub const PROBLEM_JOIN_KEY: &str = "https://piik.tv/problems/tunnel/join-key";
pub const PROBLEM_CREDENTIAL: &str = "https://piik.tv/problems/tunnel/credential";
pub const PROBLEM_RETIRED: &str = "https://piik.tv/problems/tunnel/retired";
pub const PROBLEM_VERSION_RETIRED: &str = "https://piik.tv/problems/tunnel/version-retired";

pub const WS_CLOSE_NORMAL: u16 = 1000;
pub const WS_CLOSE_GOING_AWAY: u16 = 1001;
pub const WS_CLOSE_UNSUPPORTED_DATA: u16 = 1003;
pub const WS_CLOSE_MESSAGE_TOO_BIG: u16 = 1009;
pub const WS_CLOSE_SUPERSEDED: u16 = 4409;

// RFC 9113 §6.5.2 recommends at least 100 concurrent streams.
pub const MAX_CONCURRENT_STREAMS: u32 = 100;
// 256 KiB per-stream window sustains high-throughput uploads/downloads across 50 ms+ WAN RTTs,
// while keeping `H2_INITIAL_CONN_WINDOW >= MAX_CONCURRENT_STREAMS * H2_INITIAL_STREAM_WINDOW`
// so slow visitors stalling on response bodies cannot exhaust the tunnel-wide send window and
// head-of-line block healthy visitors or signaling WebSockets on the same channel.
pub const H2_INITIAL_STREAM_WINDOW: u32 = 256 * 1024;
pub const H2_INITIAL_CONN_WINDOW: u32 = MAX_CONCURRENT_STREAMS * H2_INITIAL_STREAM_WINDOW;
pub const H2_MAX_FRAME_SIZE: u32 = 32 * 1024;
// v1 contract: binary tunnel messages are capped at 64 KiB; oversized messages close with 1009.
pub const WS_MAX_FRAME_BYTES: usize = 64 * 1024;
pub const WS_MAX_MESSAGE_BYTES: usize = 64 * 1024;
pub const PING_INTERVAL: Duration = Duration::from_secs(25);
pub const PONG_TIMEOUT: Duration = Duration::from_secs(15);
pub const UPSTREAM_HEADER_TIMEOUT: Duration = Duration::from_secs(15);
pub const CONTROL_HTTP_TIMEOUT: Duration = Duration::from_secs(20);
pub const MAX_CONTROL_BODY_BYTES: usize = 4 * 1024;
pub const MAX_RETRY_AFTER: Duration = Duration::from_secs(300);
const GRACEFUL_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const WS_ACCEPT_GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/// Request body sent to `POST /v1/channel`. Unknown fields are ignored on the wire.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join_key: Option<String>,
}

/// Successful channel registration returned by `POST /v1/channel`.
/// Intentionally omits `deny_unknown_fields` so v1 can add optional fields cleanly.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredChannel {
    pub origin: String,
}

/// RFC 9457 `application/problem+json` response body.
/// Intentionally omits `deny_unknown_fields` so extension members are accepted.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProblemDetails {
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub problem_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Failures shared by the tunnel protocol and App lifecycle.
/// Display and Debug never include raw channel keys or join keys.
#[derive(Debug)]
pub enum TunnelError {
    InvalidJoinKey,
    CredentialInvalid,
    Retired,
    VersionRetired,
    ProtocolRejected(u16),
    Superseded,
    RateLimited(Option<Duration>),
    CapacityFull(Option<Duration>),
    InvalidOrigin(String),
    Transport(anyhow::Error),
}

impl fmt::Display for TunnelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidJoinKey => f.write_str("tunnel join key rejected"),
            Self::CredentialInvalid => f.write_str("tunnel channel credential rejected"),
            Self::Retired => f.write_str("tunnel channel was retired"),
            Self::VersionRetired => f.write_str("tunnel protocol v1 retired"),
            Self::ProtocolRejected(status) => write!(f, "tunnel server rejected request with HTTP {status}"),
            Self::Superseded => f.write_str("tunnel superseded by another device"),
            Self::RateLimited(_) => f.write_str("tunnel rate limit exceeded"),
            Self::CapacityFull(_) => f.write_str("tunnel server temporarily unavailable"),
            Self::InvalidOrigin(detail) => write!(f, "invalid tunnel origin: {detail}"),
            Self::Transport(error) => write!(f, "tunnel transport error: {error}"),
        }
    }
}

impl std::error::Error for TunnelError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transport(error) => Some(error.as_ref()),
            _ => None,
        }
    }
}

/// Generate a fresh 32-byte CSPRNG channel key encoded as unpadded base64url (43 ASCII chars).
pub fn generate_channel_key() -> Result<String> {
    let mut raw = [0u8; 32];
    SystemRandom::new()
        .fill(&mut raw)
        .map_err(|_| anyhow!("random generator unavailable"))?;
    Ok(Base64UrlUnpadded::encode_string(&raw))
}

/// Decode and validate a 32-byte unpadded base64url channel key.
pub fn decode_channel_key(channel_key: &str) -> Result<[u8; 32], TunnelError> {
    if channel_key.len() != 43 {
        return Err(TunnelError::CredentialInvalid);
    }
    let mut bytes = [0u8; 32];
    let decoded = Base64UrlUnpadded::decode(channel_key, &mut bytes)
        .map_err(|_| TunnelError::CredentialInvalid)?;
    if decoded.len() != 32 {
        return Err(TunnelError::CredentialInvalid);
    }
    Ok(bytes)
}

pub(crate) fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "[::1]")
}

pub(crate) fn default_port_for_scheme(scheme: &str) -> Option<u16> {
    match scheme {
        "https" => Some(443),
        "http" => Some(80),
        _ => None,
    }
}

/// Validate a canonical tunnel control origin (HTTPS without trailing slash; plain HTTP is
/// permitted only for loopback test hosts).
pub fn validate_control_origin(server: &str) -> Result<String, TunnelError> {
    parse_control_origin(server).map(|(canonical, _, _, _)| canonical)
}

pub(crate) fn parse_control_origin(
    server: &str,
) -> Result<(String, String, String, Option<u16>), TunnelError> {
    if server.is_empty() || server.ends_with('/') {
        return Err(TunnelError::InvalidOrigin(
            "expected canonical origin without trailing slash".into(),
        ));
    }
    let url = url::Url::parse(server)
        .map_err(|_| TunnelError::InvalidOrigin("not a valid URL".into()))?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(TunnelError::InvalidOrigin(
            "origin must not include credentials, path, query or fragment".into(),
        ));
    }
    let canonical = url.origin().ascii_serialization();
    if canonical != server {
        return Err(TunnelError::InvalidOrigin(
            "origin must be in canonical normalized form".into(),
        ));
    }
    if crate::web::quick_tunnel_origin(&canonical).is_some() {
        return Err(TunnelError::InvalidOrigin(
            "Quick Tunnel origins cannot be used as a tunnel server".into(),
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| TunnelError::InvalidOrigin("missing host".into()))?
        .to_ascii_lowercase();
    let loopback = is_loopback_host(&host);
    let scheme = url.scheme().to_owned();
    match scheme.as_str() {
        "https" => {}
        "http" if loopback => {}
        _ => {
            return Err(TunnelError::InvalidOrigin(
                "tunnel server requires HTTPS".into(),
            ));
        }
    }
    Ok((canonical, scheme, host, url.port()))
}

/// Validate a canonical visitor channel origin returned by `POST /v1/channel`.
/// Requires a bare normalized origin matching `control_origin`'s scheme, distinct from
/// `control_origin`, never a Quick Tunnel origin, and never a loopback host unless
/// `control_origin` itself is loopback.
pub fn validate_visitor_origin(origin: &str, control_origin: &str) -> Result<String, TunnelError> {
    parse_visitor_origin(origin, control_origin).map(|(canonical, _, _)| canonical)
}

pub(crate) fn parse_visitor_origin(
    origin: &str,
    control_origin: &str,
) -> Result<(String, String, Option<u16>), TunnelError> {
    let (canonical_control, control_scheme, control_host, _) =
        parse_control_origin(control_origin)?;
    if origin.is_empty() || origin.ends_with('/') {
        return Err(TunnelError::InvalidOrigin("invalid channel origin".into()));
    }
    let url = url::Url::parse(origin)
        .map_err(|_| TunnelError::InvalidOrigin("channel origin is not a valid URL".into()))?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(TunnelError::InvalidOrigin(
            "channel origin must be a bare origin".into(),
        ));
    }
    let canonical = url.origin().ascii_serialization();
    if canonical != origin || url.scheme() != control_scheme {
        return Err(TunnelError::InvalidOrigin(
            "channel origin scheme or format mismatch".into(),
        ));
    }
    if canonical == canonical_control {
        return Err(TunnelError::InvalidOrigin(
            "channel origin must be distinct from control origin".into(),
        ));
    }
    if crate::web::quick_tunnel_origin(&canonical).is_some() {
        return Err(TunnelError::InvalidOrigin(
            "tunnel server must not return a Quick Tunnel origin".into(),
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| TunnelError::InvalidOrigin("channel origin missing host".into()))?
        .to_ascii_lowercase();
    if host.is_empty() || host.ends_with('.') || host.contains("..") {
        return Err(TunnelError::InvalidOrigin(
            "channel origin host is invalid".into(),
        ));
    }
    if !is_loopback_host(&control_host) && (is_loopback_host(&host) || host.ends_with(".localhost"))
    {
        return Err(TunnelError::InvalidOrigin(
            "non-loopback tunnel server must not return a loopback channel origin".into(),
        ));
    }
    if url.host().is_some_and(|h| matches!(h, url::Host::Ipv4(_) | url::Host::Ipv6(_))) {
        return Err(TunnelError::InvalidOrigin(
            "channel origin must use a DNS hostname".into(),
        ));
    }
    Ok((canonical, host, url.port()))
}

fn control_client(target: &url::Url, http1_only: bool) -> Result<reqwest::Client, TunnelError> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut builder = crate::outbound::client(target)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONTROL_HTTP_TIMEOUT);
    if http1_only {
        builder = builder.http1_only();
    } else {
        builder = builder.timeout(CONTROL_HTTP_TIMEOUT);
    }
    builder
        .build()
        .map_err(|error| TunnelError::Transport(error.into()))
}

fn bearer_header(channel_key: &str) -> Result<HeaderValue, TunnelError> {
    let _ = decode_channel_key(channel_key)?;
    HeaderValue::from_str(&format!("Bearer {channel_key}"))
        .map_err(|_| TunnelError::CredentialInvalid)
}

async fn read_bounded_body(mut response: reqwest::Response) -> Result<Bytes, TunnelError> {
    // A proxy's error page can exceed the control-body budget or stall. A valid
    // backoff is already complete in the headers; never lose it to a body error.
    let status = response.status();
    if matches!(status, StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE) {
        if let Some(delay) = parse_retry_after(response.headers(), SystemTime::now()) {
            return Err(if status == StatusCode::TOO_MANY_REQUESTS {
                TunnelError::RateLimited(Some(delay))
            } else {
                TunnelError::CapacityFull(Some(delay))
            });
        }
    }
    let mut out = BytesMut::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| TunnelError::Transport(error.into()))?
    {
        if out.len().saturating_add(chunk.len()) > MAX_CONTROL_BODY_BYTES {
            return Err(TunnelError::Transport(anyhow!(
                "tunnel control response exceeded size limit"
            )));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out.freeze())
}

pub(crate) fn is_problem_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|media| media.trim().eq_ignore_ascii_case(PROBLEM_JSON_MEDIA_TYPE))
}

/// Parse RFC 9110 §10.2.3 `Retry-After` (delta-seconds or HTTP-date),
/// clamping valid durations to `MAX_RETRY_AFTER`. Returns `None` for missing or invalid values.
pub(crate) fn parse_retry_after(headers: &HeaderMap, now: SystemTime) -> Option<Duration> {
    let raw = headers.get(header::RETRY_AFTER)?.to_str().ok()?.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        let secs = raw.parse::<u64>().ok()?;
        return Some(Duration::from_secs(secs).min(MAX_RETRY_AFTER));
    }
    let target = httpdate::parse_http_date(raw).ok()?;
    let delta = target.duration_since(now).unwrap_or(Duration::ZERO);
    Some(delta.min(MAX_RETRY_AFTER))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ControlOp {
    Register,
    Retire,
    Tunnel,
}

fn map_error_response(
    status: StatusCode,
    headers: &HeaderMap,
    body: &[u8],
    op: ControlOp,
) -> TunnelError {
    if status == StatusCode::TOO_MANY_REQUESTS {
        return TunnelError::RateLimited(None);
    }
    if status == StatusCode::SERVICE_UNAVAILABLE {
        return TunnelError::CapacityFull(None);
    }
    if is_problem_json(headers) {
        if let Ok(problem) = serde_json::from_slice::<ProblemDetails>(body) {
            let problem_type = problem
                .problem_type
                .as_deref()
                .unwrap_or(PROBLEM_ABOUT_BLANK);
            match (status, problem_type) {
                (StatusCode::FORBIDDEN, PROBLEM_JOIN_KEY) if op == ControlOp::Register => {
                    return TunnelError::InvalidJoinKey;
                }
                (StatusCode::UNAUTHORIZED, PROBLEM_CREDENTIAL) => {
                    return TunnelError::CredentialInvalid;
                }
                (StatusCode::GONE, PROBLEM_RETIRED) if op != ControlOp::Retire => {
                    return TunnelError::Retired;
                }
                (StatusCode::GONE, PROBLEM_VERSION_RETIRED) => {
                    return TunnelError::VersionRetired;
                }
                _ if status.is_client_error() => {
                    return TunnelError::ProtocolRejected(status.as_u16());
                }
                _ => {}
            }
        }
    }
    TunnelError::Transport(anyhow!("tunnel server returned HTTP {}", status.as_u16()))
}

/// Register (or idempotently reclaim on lost reply with the same `channel_key`) a stable tunnel channel.
pub async fn register_channel(
    server: &str,
    channel_key: &str,
    join_key: Option<&str>,
) -> Result<RegisteredChannel, TunnelError> {
    register(server, channel_key, join_key, false).await.map(|(registered, _)| registered)
}

// Only the immediate upgrade may reuse this registration's HTTP/1.1 pool.
// Bind both destinations and credentials to the same attempt, never to the App.
pub(crate) struct TunnelAttempt<'a> {
    server: &'a str,
    channel_key: &'a str,
    client: Option<reqwest::Client>,
}

impl<'a> TunnelAttempt<'a> {
    pub(crate) fn new(server: &'a str, channel_key: &'a str) -> Self {
        Self { server, channel_key, client: None }
    }

    pub(crate) async fn register(mut self, join_key: Option<&str>) -> Result<(RegisteredChannel, Self), TunnelError> {
        let (registered, client) = register(self.server, self.channel_key, join_key, true).await?;
        self.client = Some(client);
        Ok((registered, self))
    }

    pub(crate) async fn run(
        self, visitor_origin: &str, router: Router,
        on_connected: impl FnOnce() + Send + 'static, shutdown: watch::Receiver<bool>,
    ) -> Result<(), TunnelError> {
        run_attempt(self, visitor_origin, router, on_connected, shutdown, PING_INTERVAL, PONG_TIMEOUT, CONTROL_HTTP_TIMEOUT).await
    }
}

async fn register(
    server: &str, channel_key: &str, join_key: Option<&str>, upgrading: bool,
) -> Result<(RegisteredChannel, reqwest::Client), TunnelError> {
    let base = validate_control_origin(server)?;
    let auth = bearer_header(channel_key)?;
    let url = url::Url::parse(&format!("{base}/v1/channel"))
        .map_err(|error| TunnelError::InvalidOrigin(error.to_string()))?;
    let client = control_client(&url, upgrading)?;
    let payload = RegisterRequest {
        join_key: join_key
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned),
    };
    let encoded = serde_json::to_vec(&payload)
        .map_err(|error| TunnelError::Transport(anyhow!("serialize register request: {error}")))?;
    let response = client
        .post(url)
        .timeout(CONTROL_HTTP_TIMEOUT)
        .header(header::AUTHORIZATION, auth)
        .header(header::CONTENT_TYPE, "application/json")
        .body(encoded)
        .send()
        .await
        .map_err(|error| TunnelError::Transport(error.into()))?;
    let status = response.status();
    let headers = response.headers().clone();
    let body = read_bounded_body(response).await?;
    if !matches!(status, StatusCode::OK | StatusCode::CREATED) {
        return Err(map_error_response(
            status,
            &headers,
            &body,
            ControlOp::Register,
        ));
    }
    let registered: RegisteredChannel = serde_json::from_slice(&body)
        .map_err(|error| TunnelError::Transport(anyhow!("invalid register reply: {error}")))?;
    let origin = validate_visitor_origin(&registered.origin, &base)?;
    Ok((RegisteredChannel { origin }, client))
}

/// Permanently retire the channel owned by `channel_key` and disconnect any active tunnel.
/// Returns `Ok(())` on `204 No Content`, or `Err(TunnelError::CredentialInvalid)` when the server
/// explicitly confirms via `401 application/problem+json` (`type: credential`) that it holds no
/// record for this key.
pub async fn retire_channel(server: &str, channel_key: &str) -> Result<(), TunnelError> {
    let base = validate_control_origin(server)?;
    let auth = bearer_header(channel_key)?;
    let url = url::Url::parse(&format!("{base}/v1/channel"))
        .map_err(|error| TunnelError::InvalidOrigin(error.to_string()))?;
    let client = control_client(&url, false)?;
    let response = client
        .delete(url)
        .header(header::AUTHORIZATION, auth)
        .send()
        .await
        .map_err(|error| TunnelError::Transport(error.into()))?;
    let status = response.status();
    let headers = response.headers().clone();
    let body = read_bounded_body(response).await?;
    if status == StatusCode::NO_CONTENT {
        return Ok(());
    }
    Err(map_error_response(status, &headers, &body, ControlOp::Retire))
}

pub(crate) fn ws_accept_value(key: &str) -> String {
    let mut ctx = digest::Context::new(&digest::SHA1_FOR_LEGACY_USE_ONLY);
    ctx.update(key.as_bytes());
    ctx.update(WS_ACCEPT_GUID);
    Base64::encode_string(ctx.finish().as_ref())
}

fn generate_ws_key() -> Result<String, TunnelError> {
    let mut raw = [0u8; 16];
    SystemRandom::new()
        .fill(&mut raw)
        .map_err(|_| TunnelError::Transport(anyhow!("random generator unavailable")))?;
    Ok(Base64::encode_string(&raw))
}

fn header_contains_token(headers: &HeaderMap, name: HeaderName, token: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|part| part.trim().eq_ignore_ascii_case(token))
}

pub(crate) fn is_websocket_upgrade(method: &Method, headers: &HeaderMap) -> bool {
    *method == Method::GET
        && header_contains_token(headers, header::CONNECTION, "upgrade")
        && header_contains_token(headers, header::UPGRADE, "websocket")
        && headers
            .get(header::SEC_WEBSOCKET_KEY)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| !v.trim().is_empty())
        && headers
            .get(header::SEC_WEBSOCKET_VERSION)
            .and_then(|v| v.to_str().ok())
            == Some("13")
}

/// Extract additional hop-by-hop header names nominated in any `Connection` header (RFC 9110 §7.6.1).
pub(crate) fn connection_nominated_headers(headers: &HeaderMap) -> Vec<HeaderName> {
    let mut out = Vec::new();
    for value in headers.get_all(header::CONNECTION) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for part in raw.split(',') {
            let token = part.trim();
            if token.is_empty() {
                continue;
            }
            if let Ok(name) = HeaderName::from_bytes(token.as_bytes()) {
                out.push(name);
            }
        }
    }
    out
}

pub(crate) fn is_hop_by_hop(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

pub(crate) fn is_proxy_forwarding_header(name: &HeaderName) -> bool {
    let lower = name.as_str();
    lower == "forwarded"
        || lower.starts_with("x-forwarded-")
        || matches!(
            lower,
            "x-real-ip"
                | "cf-connecting-ip"
                | "true-client-ip"
                | "fastly-client-ip"
                | "x-client-ip"
                | "fly-client-ip"
        )
}

/// Returns true when any `Connection` header nominates `Origin` or `Host` as hop-by-hop
/// (RFC 9110 §7.6.1 header-stripping smuggling attempt).
pub(crate) fn connection_nominates_protected(headers: &HeaderMap) -> bool {
    connection_nominated_headers(headers)
        .iter()
        .any(|name| *name == header::ORIGIN || *name == header::HOST)
}

/// Parse an authority string (`host[:port]`) using strict RFC 9110 validation and `scheme`'s
/// default port so explicit `:80` on an `https` authority is never silently dropped.
pub(crate) fn parse_authority_for_scheme(raw: &str, scheme: &str) -> Option<(String, u16)> {
    let default_port = default_port_for_scheme(scheme)?;
    let raw = raw.trim();
    if raw.is_empty()
        || raw.contains('@')
        || raw.ends_with(':')
        || raw
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return None;
    }
    let authority = raw.parse::<axum::http::uri::Authority>().ok()?;
    let explicit_port = authority.port_u16();
    if explicit_port == Some(0) {
        return None;
    }
    let parsed = url::Url::parse(&format!("{scheme}://{raw}")).ok()?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host.is_empty() || host.ends_with('.') || host.contains("..") {
        return None;
    }
    Some((host, explicit_port.unwrap_or(default_port)))
}

/// Extract host and effective port from a single strict `Host` header for `scheme`.
pub(crate) fn parse_host_header(headers: &HeaderMap, scheme: &str) -> Option<(String, u16)> {
    let mut values = headers.get_all(header::HOST).iter();
    let raw = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    parse_authority_for_scheme(raw, scheme)
}

struct VisitorGuard {
    scheme: String,
    expected_origin: String,
    expected_host: String,
    expected_port: u16,
    control_host: String,
    control_port: u16,
    on_confirmed: StdMutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl VisitorGuard {
    fn request_authority(&self, req: &AxumRequest) -> Option<(String, u16)> {
        let scheme = req.uri().scheme_str()?;
        if !scheme.eq_ignore_ascii_case(&self.scheme) {
            return None;
        }
        let uri_auth = req
            .uri()
            .authority()
            .map(|auth| parse_authority_for_scheme(auth.as_str(), &self.scheme));
        let has_host_header = req.headers().contains_key(header::HOST);
        let host_auth = if has_host_header {
            Some(parse_host_header(req.headers(), &self.scheme)?)
        } else {
            None
        };
        match (uri_auth, host_auth) {
            (Some(Some((u_host, u_port))), Some((h_host, h_port))) => {
                // RFC 9113 §8.3.1: when both `:authority` and `Host` are present, they must agree.
                if u_host == h_host && u_port == h_port {
                    Some((u_host, u_port))
                } else {
                    None
                }
            }
            (Some(Some(auth)), None) | (None, Some(auth)) => Some(auth),
            _ => None,
        }
    }

    fn is_publish_confirmation(&self, req: &AxumRequest) -> bool {
        if *req.method() != Method::HEAD
            || req.uri().path() != "/v1/tunnel"
            || req.uri().query().is_some()
            || req.headers().contains_key(header::ORIGIN)
        {
            return false;
        }
        self.request_authority(req)
            .is_some_and(|(host, port)| host == self.control_host && port == self.control_port)
    }

    fn check_visitor(&self, req: &AxumRequest) -> Result<(), StatusCode> {
        if *req.method() == Method::CONNECT {
            let is_ws = req
                .extensions()
                .get::<hyper::ext::Protocol>()
                .is_some_and(|protocol| protocol.as_str() == "websocket");
            if !is_ws {
                return Err(StatusCode::BAD_REQUEST);
            }
        }
        let Some((host, port)) = self.request_authority(req) else {
            return Err(StatusCode::FORBIDDEN);
        };
        if host != self.expected_host || port != self.expected_port {
            return Err(StatusCode::FORBIDDEN);
        }
        if !self.matches_origin(req.headers()) {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(())
    }

    fn matches_origin(&self, headers: &HeaderMap) -> bool {
        let mut origins = headers.get_all(header::ORIGIN).iter();
        let Some(first) = origins.next() else {
            return true;
        };
        if origins.next().is_some() {
            return false;
        }
        first
            .to_str()
            .is_ok_and(|value| value == self.expected_origin)
    }
}

async fn visitor_guard_middleware(
    guard: Arc<VisitorGuard>,
    mut req: AxumRequest,
    next: Next,
) -> AxumResponse {
    if guard.is_publish_confirmation(&req) {
        if let Some(cb) = guard.on_confirmed.lock().unwrap().take() {
            cb();
        }
        return (
            StatusCode::NO_CONTENT,
            [(header::CACHE_CONTROL, "no-store")],
        )
            .into_response();
    }
    if let Err(status) = guard.check_visitor(&req) {
        return (status, [(header::CACHE_CONTROL, "no-store")]).into_response();
    }
    let strip_keys: Vec<HeaderName> = req
        .headers()
        .keys()
        .filter(|name| is_proxy_forwarding_header(name) || **name == header::COOKIE)
        .cloned()
        .collect();
    for key in strip_keys {
        req.headers_mut().remove(key);
    }
    next.run(req).await
}

/// Run one outbound WSS + native HTTP/2 (RFC 9113 + RFC 8441) tunnel session serving incoming
/// visitor HTTP and WebSocket streams directly against `channel_router`.
///
/// Calls `on_connected` once the server publishes the tunnel and confirms readiness via
/// `HEAD https://<control_authority>/v1/tunnel` -> `204`. Returns `Ok(())` on `shutdown`,
/// `Err(TunnelError::Superseded)` on WebSocket close code `4409`, or a typed `TunnelError`.
pub async fn run_tunnel_session(
    server: &str,
    channel_key: &str,
    visitor_origin: &str,
    channel_router: Router,
    on_connected: impl FnOnce() + Send + 'static,
    shutdown: watch::Receiver<bool>,
) -> Result<(), TunnelError> {
    TunnelAttempt::new(server, channel_key).run(visitor_origin, channel_router, on_connected, shutdown).await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_tunnel_session_with_timings(
    server: &str,
    channel_key: &str,
    visitor_origin: &str,
    channel_router: Router,
    on_connected: impl FnOnce() + Send + 'static,
    shutdown: watch::Receiver<bool>,
    ping_interval: Duration,
    pong_timeout: Duration,
    control_timeout: Duration,
) -> Result<(), TunnelError> {
    run_attempt(TunnelAttempt::new(server, channel_key), visitor_origin, channel_router, on_connected,
        shutdown, ping_interval, pong_timeout, control_timeout).await
}

#[allow(clippy::too_many_arguments)]
async fn run_attempt(
    attempt: TunnelAttempt<'_>,
    visitor_origin: &str,
    channel_router: Router,
    on_connected: impl FnOnce() + Send + 'static,
    mut shutdown: watch::Receiver<bool>,
    ping_interval: Duration,
    pong_timeout: Duration,
    control_timeout: Duration,
) -> Result<(), TunnelError> {
    let TunnelAttempt { server, channel_key, client } = attempt;
    let (base, control_scheme, control_host, control_port) = parse_control_origin(server)?;
    let auth = bearer_header(channel_key)?;
    let (canonical_origin, expected_host, expected_port) =
        parse_visitor_origin(visitor_origin, &base)?;
    let default_port = default_port_for_scheme(&control_scheme).unwrap_or(443);
    let url = url::Url::parse(&format!("{base}/v1/tunnel"))
        .map_err(|error| TunnelError::InvalidOrigin(error.to_string()))?;

    if *shutdown.borrow() {
        return Ok(());
    }

    let (confirmed_tx, mut confirmed_rx) = oneshot::channel::<()>();
    let on_confirmed: Box<dyn FnOnce() + Send> = Box::new(move || {
        on_connected();
        let _ = confirmed_tx.send(());
    });
    let guard = Arc::new(VisitorGuard {
        scheme: control_scheme,
        expected_origin: canonical_origin,
        expected_host,
        expected_port: expected_port.unwrap_or(default_port),
        control_host,
        control_port: control_port.unwrap_or(default_port),
        on_confirmed: StdMutex::new(Some(on_confirmed)),
    });
    let guarded_router = channel_router.layer(middleware::from_fn(move |req, next| {
        let guard = guard.clone();
        visitor_guard_middleware(guard, req, next)
    }));

    // One shared deadline across connect, WebSocket upgrade, and post-publish confirmation so
    // stalled hops cannot multiply the advertised setup timeout across sequential stages.
    let setup_deadline = Instant::now() + control_timeout;
    let client = match client {
        Some(client) => client,
        None => control_client(&url, true)?,
    };
    let ws_key = generate_ws_key()?;
    let request = client
        .get(url)
        .header(header::AUTHORIZATION, auth)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(header::SEC_WEBSOCKET_VERSION, "13")
        .header(header::SEC_WEBSOCKET_KEY, &ws_key);
    let response = tokio::select! {
        biased;
        _ = crate::web::wait_flag(&mut shutdown) => return Ok(()),
        result = time::timeout_at(setup_deadline, request.send()) => {
            match result {
                Ok(Ok(response)) => response,
                Ok(Err(error)) => return Err(TunnelError::Transport(error.into())),
                Err(_) => return Err(TunnelError::Transport(anyhow!("tunnel connect timed out"))),
            }
        }
    };
    let status = response.status();
    if status != StatusCode::SWITCHING_PROTOCOLS {
        let headers = response.headers().clone();
        let body = tokio::select! {
            biased;
            _ = crate::web::wait_flag(&mut shutdown) => return Ok(()),
            result = time::timeout_at(setup_deadline, read_bounded_body(response)) => {
                match result {
                    Ok(Ok(body)) => body,
                    Ok(Err(error)) => return Err(error),
                    Err(_) => return Err(TunnelError::Transport(anyhow!("tunnel error body timed out"))),
                }
            }
        };
        return Err(map_error_response(status, &headers, &body, ControlOp::Tunnel));
    }
    let expected_accept = ws_accept_value(&ws_key);
    let valid_upgrade = header_contains_token(response.headers(), header::UPGRADE, "websocket")
        && response
            .headers()
            .get(header::SEC_WEBSOCKET_ACCEPT)
            .and_then(|v| v.to_str().ok())
            == Some(expected_accept.as_str());
    if !valid_upgrade {
        return Err(TunnelError::Transport(anyhow!(
            "tunnel server returned invalid websocket upgrade response"
        )));
    }
    let upgraded = tokio::select! {
        biased;
        _ = crate::web::wait_flag(&mut shutdown) => return Ok(()),
        result = time::timeout_at(setup_deadline, response.upgrade()) => {
            match result {
                Ok(Ok(upgraded)) => upgraded,
                Ok(Err(error)) => return Err(TunnelError::Transport(error.into())),
                Err(_) => return Err(TunnelError::Transport(anyhow!("tunnel websocket upgrade timed out"))),
            }
        }
    };
    let ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
        upgraded,
        Role::Client,
        Some(tunnel_socket_config()),
    )
    .await;
    let (ws_io, ws_state) = WsIo::new(ws);

    let mut h2_builder = hyper::server::conn::http2::Builder::new(TokioExecutor::new());
    h2_builder
        .enable_connect_protocol()
        .initial_stream_window_size(H2_INITIAL_STREAM_WINDOW)
        .initial_connection_window_size(H2_INITIAL_CONN_WINDOW)
        .max_concurrent_streams(MAX_CONCURRENT_STREAMS)
        .max_frame_size(H2_MAX_FRAME_SIZE)
        .keep_alive_interval(ping_interval)
        .keep_alive_timeout(pong_timeout)
        .timer(TokioTimer::new());

    let conn = h2_builder.serve_connection(
        TokioIo::new(ws_io),
        TowerToHyperService::new(guarded_router),
    );
    let mut conn = Box::pin(conn);

    let mut confirmed = false;
    let mut h2_closed_cleanly = false;
    let mut outcome = loop {
        tokio::select! {
            biased;
            _ = crate::web::wait_flag(&mut shutdown) => {
                conn.as_mut().graceful_shutdown();
                let _ = time::timeout(GRACEFUL_CLOSE_TIMEOUT, &mut conn).await;
                break Ok(());
            }
            _ = &mut confirmed_rx, if !confirmed => {
                confirmed = true;
            }
            _ = time::sleep_until(setup_deadline), if !confirmed => {
                break Err(TunnelError::Transport(anyhow!("tunnel confirmation timed out")));
            }
            result = &mut conn => {
                match result {
                    Ok(()) => {
                        h2_closed_cleanly = true;
                        break Err(TunnelError::Transport(anyhow!("tunnel closed")));
                    }
                    Err(error) => break Err(TunnelError::Transport(anyhow!("tunnel h2 error: {error}"))),
                }
            }
        }
    };

    // When the server sends HTTP/2 GOAWAY right before WebSocket close 4409, hyper can
    // resolve cleanly (`Ok(())`) before polling the trailing close frame; read it briefly so
    // 4409 is never missed, without ever stalling on dead/keepalive-timed-out sockets.
    drop(conn);
    if outcome.is_err() && !ws_state.saw_text_frame() && !ws_state.saw_oversized_message() {
        let close_code = if let Some(code) = ws_state.inbound_close_code() {
            Some(code)
        } else if h2_closed_cleanly {
            tokio::select! {
                biased;
                _ = crate::web::wait_flag(&mut shutdown) => {
                    outcome = Ok(());
                    None
                }
                code = ws_state.await_inbound_close_code(GRACEFUL_CLOSE_TIMEOUT) => code,
            }
        } else {
            None
        };
        if close_code == Some(WS_CLOSE_SUPERSEDED) {
            outcome = Err(TunnelError::Superseded);
        }
    }
    if outcome.is_ok() {
        ws_state.close_with_code(WS_CLOSE_NORMAL).await;
    } else if ws_state.saw_text_frame() {
        ws_state.close_with_code(WS_CLOSE_UNSUPPORTED_DATA).await;
    } else if ws_state.saw_oversized_message() {
        ws_state.close_with_code(WS_CLOSE_MESSAGE_TOO_BIG).await;
    }
    outcome
}

pub(crate) fn tunnel_socket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_frame_size(Some(WS_MAX_FRAME_BYTES))
        .max_message_size(Some(WS_MAX_MESSAGE_BYTES))
}

// Hyper polls the same AsyncRead + AsyncWrite object. The driver can take
// its socket at teardown, waking either direction even if the peer is silent.
struct Socket<S> {
    ws: Option<S>,
    reader: Option<Waker>,
    writer: Option<Waker>,
    inbound_close: Option<u16>,
    saw_text: bool,
    saw_too_big: bool,
}

impl<S> Socket<S>
where
    S: Stream<Item = Result<TungsteniteMessage, WsError>> + Unpin,
{
    fn poll_data(&mut self, cx: &mut TaskContext<'_>) -> Poll<io::Result<Option<Bytes>>> {
        let Some(ws) = self.ws.as_mut() else {
            return Poll::Ready(Ok(None));
        };
        loop {
            let next = Pin::new(&mut *ws).poll_next(cx);
            self.reader = next.is_pending().then(|| cx.waker().clone());
            match std::task::ready!(next) {
                None => return Poll::Ready(Ok(None)),
                Some(Err(error)) => {
                    self.saw_too_big |= matches!(error, WsError::Capacity(CapacityError::MessageTooLong { .. }));
                    return Poll::Ready(Err(io::Error::other(error)));
                }
                Some(Ok(message)) => match message {
                    TungsteniteMessage::Binary(data) if !data.is_empty() => {
                        return Poll::Ready(Ok(Some(data)))
                    }
                    TungsteniteMessage::Ping(_) | TungsteniteMessage::Pong(_)
                    | TungsteniteMessage::Frame(_) | TungsteniteMessage::Binary(_) => continue,
                    TungsteniteMessage::Close(frame) => {
                        self.inbound_close = frame.map(|frame| frame.code.into());
                        return Poll::Ready(Ok(None));
                    }
                    TungsteniteMessage::Text(_) => {
                        self.saw_text = true;
                        return Poll::Ready(Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "unexpected text frame on binary tunnel",
                        )));
                    }
                },
            }
        }
    }
}

pub(crate) struct WsCloseState<S> {
    socket: Arc<StdMutex<Socket<S>>>,
    io_dropped: watch::Receiver<bool>,
}

impl<S> WsCloseState<S>
where
    S: Stream<Item = Result<TungsteniteMessage, WsError>> + Unpin,
{
    pub(crate) fn inbound_close_code(&self) -> Option<u16> {
        self.socket.lock().unwrap().inbound_close
    }

    pub(crate) async fn wait_io_released(&self) {
        let mut released = self.io_dropped.clone();
        crate::web::wait_flag(&mut released).await;
    }

    pub(crate) async fn await_inbound_close_code(&self, limit: Duration) -> Option<u16> {
        let _ = time::timeout(
            limit,
            std::future::poll_fn(|cx| {
                let mut socket = self.socket.lock().unwrap();
                while socket.inbound_close.is_none() {
                    if !matches!(std::task::ready!(socket.poll_data(cx)), Ok(Some(_))) {
                        break;
                    }
                }
                Poll::Ready(())
            }),
        )
        .await;
        self.inbound_close_code()
    }

    pub(crate) fn saw_text_frame(&self) -> bool {
        self.socket.lock().unwrap().saw_text
    }

    pub(crate) fn saw_oversized_message(&self) -> bool {
        self.socket.lock().unwrap().saw_too_big
    }

    fn take(&self) -> Option<S> {
        let (ws, reader, writer) = {
            let mut socket = self.socket.lock().unwrap();
            (socket.ws.take(), socket.reader.take(), socket.writer.take())
        };
        for waker in [reader, writer].into_iter().flatten() {
            waker.wake();
        }
        ws
    }

    pub(crate) fn detach(&self) {
        drop(self.take());
    }
}

impl<T: AsyncRead + AsyncWrite + Unpin> WsCloseState<tokio_tungstenite::WebSocketStream<T>> {
    pub(crate) async fn close_with_code(&self, code: u16) {
        use tokio::io::AsyncWriteExt;
        let Some(mut ws) = self.take() else { return };
        let _ = time::timeout(GRACEFUL_CLOSE_TIMEOUT, async move {
            let close = TungsteniteMessage::Close(Some(CloseFrame {
                code: CloseCode::from(code),
                reason: Default::default(),
            }));
            if ws.send(close).await.is_err() || code != WS_CLOSE_MESSAGE_TOO_BIG { return; }
            // The decoder can stop at the frame header. A TCP reset from dropping
            // unread payload can hide the Close. Half-close and discard in-flight
            // bytes until EOF or the same deadline (RFC 6455 §7.1.1).
            let mut io = ws.into_inner();
            if io.shutdown().await.is_ok() {
                let _ = tokio::io::copy(&mut io, &mut tokio::io::sink()).await;
            }
        }).await;
    }
}

/// Adapts binary WebSocket messages to a byte stream for hyper H2.
pub(crate) struct WsIo<S> {
    socket: Arc<StdMutex<Socket<S>>>,
    io_dropped: watch::Sender<bool>,
    read_buf: Bytes,
}

impl<S> Drop for WsIo<S> {
    fn drop(&mut self) {
        let _ = self.io_dropped.send(true);
    }
}

impl<S> WsIo<S> {
    pub(crate) fn new(ws: S) -> (Self, WsCloseState<S>) {
        let socket = Arc::new(StdMutex::new(Socket {
            ws: Some(ws),
            reader: None,
            writer: None,
            inbound_close: None,
            saw_text: false,
            saw_too_big: false,
        }));
        let (tx, rx) = watch::channel(false);
        (
            Self {
                socket: socket.clone(),
                io_dropped: tx,
                read_buf: Bytes::new(),
            },
            WsCloseState {
                socket,
                io_dropped: rx,
            },
        )
    }
}

impl<S> AsyncRead for WsIo<S>
where
    S: Stream<Item = Result<TungsteniteMessage, WsError>> + Unpin,
{
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        if self.read_buf.is_empty() {
            let next = self.socket.lock().unwrap().poll_data(cx);
            let Some(data) = std::task::ready!(next)? else {
                return Poll::Ready(Ok(()));
            };
            self.read_buf = data;
        }
        let n = self.read_buf.len().min(buf.remaining());
        buf.put_slice(&self.read_buf.split_to(n));
        Poll::Ready(Ok(()))
    }
}

impl<S> AsyncWrite for WsIo<S>
where
    S: Sink<TungsteniteMessage, Error = WsError> + Unpin,
{
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        let mut guard = self.socket.lock().unwrap();
        let Socket { ws, writer, .. } = &mut *guard;
        let Some(ws) = ws.as_mut() else {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "tunnel websocket closed",
            )));
        };
        let ready = Pin::new(&mut *ws).poll_ready(cx);
        *writer = ready.is_pending().then(|| cx.waker().clone());
        std::task::ready!(ready).map_err(io::Error::other)?;
        let n = buf.len().min(WS_MAX_FRAME_BYTES);
        Pin::new(ws)
            .start_send(TungsteniteMessage::Binary(Bytes::copy_from_slice(&buf[..n])))
            .map_err(io::Error::other)?;
        Poll::Ready(Ok(n))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        let mut guard = self.socket.lock().unwrap();
        let Socket { ws, writer, .. } = &mut *guard;
        let Some(ws) = ws.as_mut() else {
            return Poll::Ready(Ok(()));
        };
        let poll = Pin::new(ws).poll_flush(cx);
        *writer = poll.is_pending().then(|| cx.waker().clone());
        poll.map_err(io::Error::other)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        // The driver sends the session's exact close code after hyper releases its IO.
        self.poll_flush(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;

    #[tokio::test(start_paused = true)]
    async fn oversized_close_flushes_while_the_peer_is_still_writing() {
        use futures_util::StreamExt;
        use tokio::io::AsyncReadExt;
        use tokio_tungstenite::WebSocketStream;

        // The transport can hold the header but not the whole frame. Dropping it
        // immediately after sending Close would interrupt the other end's write.
        let (local, remote) = tokio::io::duplex(1024);
        let config = tunnel_socket_config();
        let socket = WebSocketStream::from_raw_socket(local, Role::Server, Some(config)).await;
        let (mut io, close) = WsIo::new(socket);
        let mut peer = WebSocketStream::from_raw_socket(remote, Role::Client, None).await;
        let read = async move {
            assert!(io.read_u8().await.is_err());
            assert!(close.saw_oversized_message());
            drop(io);
            close.close_with_code(WS_CLOSE_MESSAGE_TOO_BIG).await;
        };
        let send = async move {
            peer.send(TungsteniteMessage::Binary(vec![0; WS_MAX_MESSAGE_BYTES * 4].into()))
                .await.unwrap();
            let Some(Ok(TungsteniteMessage::Close(Some(frame)))) = peer.next().await else {
                panic!("the peer must receive Close");
            };
            assert_eq!(u16::from(frame.code), WS_CLOSE_MESSAGE_TOO_BIG);
        };
        tokio::join!(read, send);
    }

    #[tokio::test(start_paused = true)]
    async fn oversized_close_keeps_its_deadline_with_a_silent_or_continuous_sender() {
        use tokio::io::{duplex, join, repeat, AsyncReadExt};
        for continuous in [false, true] {
            let (writer, mut peer) = duplex(1024);
            let (idle, _keep_open) = duplex(1024);
            let reader: Box<dyn AsyncRead + Unpin + Send> =
                if continuous { Box::new(repeat(0)) } else { Box::new(idle) };
            let ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                join(reader, writer), Role::Server, Some(tunnel_socket_config()),
            ).await;
            let (io, close) = WsIo::new(ws);
            drop(io);
            let task = tokio::spawn(async move {
                let start = Instant::now();
                close.close_with_code(WS_CLOSE_MESSAGE_TOO_BIG).await;
                start.elapsed()
            });
            // EOF on the write half proves the close frame was flushed before draining.
            let mut frame = Vec::new();
            peer.read_to_end(&mut frame).await.unwrap();
            assert_eq!(frame, [0x88, 2, 0x03, 0xf1]); // FIN, Close, two-byte 1009
            time::advance(GRACEFUL_CLOSE_TIMEOUT).await;
            assert_eq!(task.await.unwrap(), GRACEFUL_CLOSE_TIMEOUT);
        }
    }

    #[test]
    fn generic_service_unavailable_does_not_imply_capacity_exhaustion() {
        let error = map_error_response(
            StatusCode::SERVICE_UNAVAILABLE, &HeaderMap::new(), b"shutting down", ControlOp::Tunnel,
        );
        assert!(matches!(error, TunnelError::CapacityFull(None)));
        assert_eq!(error.to_string(), "tunnel server temporarily unavailable");
    }

    #[tokio::test]
    async fn retry_after_survives_an_oversized_control_error_page() {
        for status in [StatusCode::TOO_MANY_REQUESTS, StatusCode::SERVICE_UNAVAILABLE] {
            let response = axum::http::Response::builder()
                .status(status)
                .header(header::RETRY_AFTER, "120")
                .body(vec![0u8; MAX_CONTROL_BODY_BYTES + 1])
                .unwrap();
            let error = read_bounded_body(reqwest::Response::from(response)).await.unwrap_err();
            let delay = match (status, error) {
                (StatusCode::TOO_MANY_REQUESTS, TunnelError::RateLimited(delay))
                | (StatusCode::SERVICE_UNAVAILABLE, TunnelError::CapacityFull(delay)) => delay,
                (_, error) => panic!("lost retry policy: {error}"),
            };
            assert_eq!(delay, Some(Duration::from_secs(120)));
        }
    }

    fn https_guard() -> VisitorGuard {
        VisitorGuard {
            scheme: "https".to_owned(),
            expected_origin: "https://abc.piik.cc".to_owned(),
            expected_host: "abc.piik.cc".to_owned(),
            expected_port: 443,
            control_host: "tunnel.piik.cc".to_owned(),
            control_port: 443,
            on_confirmed: StdMutex::new(None),
        }
    }

    #[test]
    fn visitor_guard_enforces_exact_scheme_on_confirm_head_http_and_connect() {
        let guard = https_guard();

        // Wrong `:scheme` (`http` on an `https` tunnel with omitted default port) must be rejected
        // on publish confirmation HEAD, visitor HTTP GET, and visitor Extended CONNECT.
        let wrong_confirm = axum::http::Request::builder()
            .method(Method::HEAD)
            .uri("http://tunnel.piik.cc/v1/tunnel")
            .body(Body::empty())
            .unwrap();
        assert!(!guard.is_publish_confirmation(&wrong_confirm));
        assert_eq!(guard.check_visitor(&wrong_confirm), Err(StatusCode::FORBIDDEN));

        let wrong_get = axum::http::Request::builder()
            .method(Method::GET)
            .uri("http://abc.piik.cc/whoami")
            .header(header::ORIGIN, "https://abc.piik.cc")
            .body(Body::empty())
            .unwrap();
        assert_eq!(guard.check_visitor(&wrong_get), Err(StatusCode::FORBIDDEN));

        let wrong_connect = axum::http::Request::builder()
            .method(Method::CONNECT)
            .uri("http://abc.piik.cc/channel")
            .extension(hyper::ext::Protocol::from_static("websocket"))
            .header(header::ORIGIN, "https://abc.piik.cc")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            guard.check_visitor(&wrong_connect),
            Err(StatusCode::FORBIDDEN)
        );

        // Missing `:scheme` on HEAD confirmation or Extended CONNECT must also be rejected.
        let schemeless_confirm = axum::http::Request::builder()
            .method(Method::HEAD)
            .uri("/v1/tunnel")
            .header(header::HOST, "tunnel.piik.cc")
            .body(Body::empty())
            .unwrap();
        assert!(!guard.is_publish_confirmation(&schemeless_confirm));
        assert_eq!(
            guard.check_visitor(&schemeless_confirm),
            Err(StatusCode::FORBIDDEN)
        );

        // Matching `:scheme` (case-insensitive per RFC 9113) passes on all three.
        let ok_confirm = axum::http::Request::builder()
            .method(Method::HEAD)
            .uri("https://tunnel.piik.cc/v1/tunnel")
            .body(Body::empty())
            .unwrap();
        assert!(guard.is_publish_confirmation(&ok_confirm));

        let ok_get = axum::http::Request::builder()
            .method(Method::GET)
            .uri("HTTPS://abc.piik.cc/whoami")
            .header(header::ORIGIN, "https://abc.piik.cc")
            .body(Body::empty())
            .unwrap();
        assert_eq!(guard.check_visitor(&ok_get), Ok(()));

        let ok_connect = axum::http::Request::builder()
            .method(Method::CONNECT)
            .uri("https://abc.piik.cc/channel")
            .extension(hyper::ext::Protocol::from_static("websocket"))
            .header(header::ORIGIN, "https://abc.piik.cc")
            .body(Body::empty())
            .unwrap();
        assert_eq!(guard.check_visitor(&ok_connect), Ok(()));
    }

    #[tokio::test]
    async fn ws_io_detach_wakes_pending_read_and_write_and_signals_io_released() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        struct Pending(Option<tokio::sync::oneshot::Sender<()>>);

        impl Stream for Pending {
            type Item = Result<TungsteniteMessage, tokio_tungstenite::tungstenite::Error>;
            fn poll_next(
                mut self: Pin<&mut Self>,
                _: &mut TaskContext<'_>,
            ) -> Poll<Option<Self::Item>> {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
                Poll::Pending
            }
        }

        impl Sink<TungsteniteMessage> for Pending {
            type Error = tokio_tungstenite::tungstenite::Error;
            fn poll_ready(
                mut self: Pin<&mut Self>,
                _: &mut TaskContext<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
                Poll::Pending
            }

            fn start_send(self: Pin<&mut Self>, _: TungsteniteMessage) -> Result<(), Self::Error> {
                unreachable!()
            }

            fn poll_flush(
                self: Pin<&mut Self>,
                _: &mut TaskContext<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                unreachable!()
            }

            fn poll_close(
                self: Pin<&mut Self>,
                _: &mut TaskContext<'_>,
            ) -> Poll<Result<(), Self::Error>> {
                unreachable!()
            }
        }

        let (read_polled_tx, read_polled_rx) = tokio::sync::oneshot::channel();
        let (write_polled_tx, write_polled_rx) = tokio::sync::oneshot::channel();
        let (mut read_io, read_state) = WsIo::new(Pending(Some(read_polled_tx)));
        let (mut write_io, write_state) = WsIo::new(Pending(Some(write_polled_tx)));

        let read_task = tokio::spawn(async move {
            let mut buf = [0u8; 16];
            let res = read_io.read(&mut buf).await;
            drop(read_io);
            res
        });
        let write_task = tokio::spawn(async move {
            let res = write_io.write(b"hello").await;
            drop(write_io);
            res
        });

        // Wait until both tasks actually entered poll_read / poll_write and parked their wakers.
        time::timeout(Duration::from_secs(1), read_polled_rx)
            .await
            .expect("read task must enter poll_next")
            .unwrap();
        time::timeout(Duration::from_secs(1), write_polled_rx)
            .await
            .expect("write task must enter poll_ready")
            .unwrap();
        assert!(!read_task.is_finished(), "read task must stay parked before detach");
        assert!(!write_task.is_finished(), "write task must stay parked before detach");

        assert!(!*read_state.io_dropped.borrow());
        assert!(!*write_state.io_dropped.borrow());
        read_state.detach();
        write_state.detach();

        let read_res = time::timeout(Duration::from_secs(1), read_task)
            .await
            .expect("detach must wake parked poll_read")
            .unwrap()
            .unwrap();
        assert_eq!(read_res, 0);
        time::timeout(Duration::from_secs(1), read_state.wait_io_released())
            .await
            .expect("dropping WsIo must release wait_io_released");

        let write_err = time::timeout(Duration::from_secs(1), write_task)
            .await
            .expect("detach must wake parked poll_write")
            .unwrap()
            .unwrap_err();
        assert_eq!(write_err.kind(), io::ErrorKind::BrokenPipe);
        time::timeout(Duration::from_secs(1), write_state.wait_io_released())
            .await
            .expect("dropping WsIo must release wait_io_released");

        // wait_flag also finishes when its sender closes. Check the release signal itself.
        assert!(*read_state.io_dropped.borrow());
        assert!(*write_state.io_dropped.borrow());
    }
}
