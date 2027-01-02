//! Frontend assets and the domain's bound network entries.
use axum::{
    extract::{ConnectInfo, Request},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get_service, MethodRouter},
    Router,
};
use hyper_util::{
    rt::{TokioIo, TokioTimer},
    service::TowerToHyperService,
};
use rustls::pki_types::CertificateDer;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::{future::Future, time::Duration};
use tokio::{net::TcpListener, sync::watch};
use tokio_util::task::TaskTracker;
use tower_http::{
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeader,
};

// One HTTP drain budget for bound entries, using the existing server owner.
pub(crate) const HTTP_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
// RFC 9112 §9.8: matches hyper's default header read timeout, which requires an explicit Timer
// to activate. Hyper arms this before byte 1 and between keep-alive requests, closing silent,
// partial-header, and idle HTTP/1 connections without an untimed ReadVersion probe.
pub(crate) const HTTP_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);
// Bound TLS handshake before handing the stream to HTTP/1 header timeout.
pub(crate) const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);

#[derive(Clone, Copy)]
pub(crate) enum HttpEntry {
    App,
    Channel,
    Tunnel(Duration),
}

pub(crate) async fn wait_flag(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

#[derive(Clone)]
struct PeerService {
    inner: TowerToHyperService<Router>,
    peer: SocketAddr,
}

impl hyper::service::Service<hyper::Request<hyper::body::Incoming>> for PeerService {
    type Response = Response;
    type Error = std::convert::Infallible;
    type Future = <TowerToHyperService<Router> as hyper::service::Service<
        hyper::Request<hyper::body::Incoming>,
    >>::Future;

    fn call(&self, mut req: hyper::Request<hyper::body::Incoming>) -> Self::Future {
        req.extensions_mut().insert(ConnectInfo(self.peer));
        self.inner.call(req)
    }
}

// Hyper stops polling the body when its write buffer fills. Bound a blocked
// socket write so dropping this connection also releases the upstream body.
struct TimedWriter<I> {
    io: I,
    budget: Option<std::sync::Weak<Duration>>,
    stalled: Option<Pin<Box<tokio::time::Sleep>>>,
}

impl<I: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for TimedWriter<I> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl<I: tokio::io::AsyncWrite + Unpin> TimedWriter<I> {
    fn write_progress(
        &mut self,
        cx: &mut Context<'_>,
        result: Poll<std::io::Result<usize>>,
    ) -> Poll<std::io::Result<usize>> {
        if matches!(result, Poll::Ready(Ok(0))) {
            return result;
        }
        if result.is_ready() {
            self.stalled = None;
        } else if let Some(limit) = self.budget.as_ref().and_then(std::sync::Weak::upgrade) {
            let timer = self
                .stalled
                .get_or_insert_with(|| Box::pin(tokio::time::sleep(*limit)));
            if timer.as_mut().poll(cx).is_ready() {
                return Poll::Ready(Err(std::io::ErrorKind::TimedOut.into()));
            }
        }
        result
    }
}

impl<I: tokio::io::AsyncWrite + Unpin> tokio::io::AsyncWrite for TimedWriter<I> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let result = Pin::new(&mut self.io).poll_write(cx, buf);
        self.write_progress(cx, result)
    }

    fn is_write_vectored(&self) -> bool {
        self.io.is_write_vectored()
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        let result = Pin::new(&mut self.io).poll_write_vectored(cx, bufs);
        self.write_progress(cx, result)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// The visitor's upgraded socket outlives the HTTP budget. Only time a blocked
/// write to that visitor. Idle sockets and slow writes that make progress stay open.
pub(crate) async fn copy_to_visitor<V, U>(visitor: V, mut upstream: U, idle: Duration) -> std::io::Result<(u64, u64)>
where
    V: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    U: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let budget = Arc::new(idle);
    let mut visitor = TimedWriter { io: visitor, budget: Some(Arc::downgrade(&budget)), stalled: None };
    tokio::io::copy_bidirectional(&mut visitor, &mut upstream).await
}

async fn drive_http1_connection<I>(
    io: I,
    service: PeerService,
    entry: HttpEntry,
    header_read_timeout: Duration,
    graceful: &mut watch::Receiver<bool>,
    abort: &mut watch::Receiver<bool>,
) where
    I: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    // An HTTP forwarder can finish its request before the asset is read.
    // On the App control socket, disconnecting still cancels the request.
    let mut builder = hyper::server::conn::http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(header_read_timeout)
        .half_close(!matches!(entry, HttpEntry::App));
    // Only the HTTP driver owns this budget. An upgraded WebSocket outlives it.
    let budget = match entry {
        HttpEntry::Tunnel(idle) => Some(Arc::new(idle)),
        _ => None,
    };
    let io = TimedWriter {
        io,
        budget: budget.as_ref().map(Arc::downgrade),
        stalled: None,
    };
    let conn = builder
        .serve_connection(TokioIo::new(io), service)
        .with_upgrades();
    tokio::pin!(conn);
    tokio::select! {
        biased;
        _ = wait_flag(abort) => {}
        _ = wait_flag(graceful) => {
            conn.as_mut().graceful_shutdown();
            tokio::select! {
                biased;
                _ = wait_flag(abort) => {}
                _ = &mut conn => {}
            }
        }
        _ = &mut conn => {}
    }
}

pub(crate) async fn serve_http(
    listener: TcpListener,
    routes: Router,
    entry: HttpEntry,
    stop: impl Future<Output = ()>,
) -> std::io::Result<()> {
    serve_with_timeouts(
        listener,
        None,
        routes,
        entry,
        TLS_HANDSHAKE_TIMEOUT,
        HTTP_HEADER_READ_TIMEOUT,
        stop,
    )
    .await
}

pub(crate) async fn serve_https(
    https: LanHttps,
    routes: Router,
    entry: HttpEntry,
    stop: impl Future<Output = ()>,
) -> std::io::Result<()> {
    serve_with_timeouts(
        https.listener,
        Some(https.acceptor),
        routes,
        entry,
        TLS_HANDSHAKE_TIMEOUT,
        HTTP_HEADER_READ_TIMEOUT,
        stop,
    )
    .await
}

async fn serve_with_timeouts(
    listener: TcpListener,
    tls: Option<tokio_rustls::TlsAcceptor>,
    routes: Router,
    entry: HttpEntry,
    tls_handshake_timeout: Duration,
    header_read_timeout: Duration,
    stop: impl Future<Output = ()>,
) -> std::io::Result<()> {
    let (graceful_tx, graceful_rx) = watch::channel(false);
    let (abort_tx, abort_rx) = watch::channel(false);
    let tasks = TaskTracker::new();
    let hyper_routes = TowerToHyperService::new(routes);
    tokio::pin!(stop);

    loop {
        let accepted = tokio::select! {
            biased;
            _ = &mut stop => break,
            result = listener.accept() => result,
        };
        let (stream, peer) = match accepted {
            Ok(pair) => pair,
            Err(error) => {
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::BrokenPipe
                        | std::io::ErrorKind::Interrupted
                        | std::io::ErrorKind::WouldBlock
                ) {
                    continue;
                }
                tokio::select! {
                    biased;
                    _ = &mut stop => break,
                    _ = tokio::time::sleep(ACCEPT_ERROR_BACKOFF) => continue,
                }
            }
        };
        let _ = stream.set_nodelay(true);
        let service = PeerService {
            inner: hyper_routes.clone(),
            peer,
        };
        let acceptor = tls.clone();
        let mut graceful = graceful_rx.clone();
        let mut abort = abort_rx.clone();
        tasks.spawn(async move {
            if let Some(acceptor) = acceptor {
                let accepted = tokio::select! {
                    biased;
                    _ = wait_flag(&mut abort) => return,
                    _ = wait_flag(&mut graceful) => return,
                    result = tokio::time::timeout(tls_handshake_timeout, acceptor.accept(stream)) => result,
                };
                let Ok(Ok(tls_stream)) = accepted else {
                    return;
                };
                drive_http1_connection(
                    tls_stream,
                    service,
                    entry,
                    header_read_timeout,
                    &mut graceful,
                    &mut abort,
                )
                .await;
            } else {
                drive_http1_connection(
                    stream,
                    service,
                    entry,
                    header_read_timeout,
                    &mut graceful,
                    &mut abort,
                )
                .await;
            }
        });
    }

    drop(listener);
    let _ = graceful_tx.send(true);
    tasks.close();
    if tokio::time::timeout(HTTP_DRAIN_TIMEOUT, tasks.wait())
        .await
        .is_err()
    {
        let _ = abort_tx.send(true);
        tasks.wait().await;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct LanAddress {
    pub address: String,
    pub name: String,
}

fn usable_lan_address(ip: IpAddr) -> bool {
    let link_local = match ip {
        IpAddr::V4(ip) => ip.is_link_local(),
        IpAddr::V6(ip) => ip.is_unicast_link_local(),
    };
    !ip.is_loopback() && !ip.is_unspecified() && !ip.is_multicast() && !link_local
}

pub fn lan_addresses() -> anyhow::Result<Vec<LanAddress>> {
    let mut addresses: Vec<_> = if_addrs::get_if_addrs()?
        .into_iter()
        .filter(|interface| interface.is_oper_up())
        .filter_map(|interface| {
            let ip = interface.ip();
            usable_lan_address(ip).then(|| LanAddress {
                address: ip.to_string(),
                name: interface.name,
            })
        })
        .collect();
    addresses.sort_by(|a, b| a.address.cmp(&b.address).then(a.name.cmp(&b.name)));
    addresses.dedup_by(|a, b| a.address == b.address);
    Ok(addresses)
}

fn build_http1_tls_config(
    certificate: CertificateDer<'static>,
    signing_key_der: Vec<u8>,
) -> anyhow::Result<Arc<rustls::ServerConfig>> {
    let key = rustls::pki_types::PrivateKeyDer::try_from(signing_key_der)
        .map_err(|error| anyhow::anyhow!("invalid TLS private key: {error}"))?;
    let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_no_client_auth()
    .with_single_cert(vec![certificate], key)?;
    // LanHttps serves HTTP/1.1 only (matching hyper::server::conn::http1::Builder and RFC 6455 WS).
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

/// Browsers omit the default port from Origin. Only format addresses from our own listeners.
pub fn listener_origin(address: SocketAddr, https: bool) -> String {
    let (scheme, default) = if https { ("https", ":443") } else { ("http", ":80") };
    let authority = address.to_string();
    format!("{scheme}://{}", authority.strip_suffix(default).unwrap_or(&authority))
}

/// A bound HTTPS entry. Its key and certificate live only with this runtime.
pub struct LanHttps {
    pub(crate) listener: TcpListener,
    acceptor: tokio_rustls::TlsAcceptor,
    pub(crate) certificate: CertificateDer<'static>,
    origin: String,
}

impl LanHttps {
    pub async fn bind(address: IpAddr, port: u16) -> anyhow::Result<Self> {
        Self::bind_with_names(SocketAddr::new(address, port), vec![address.to_string()]).await
    }

    pub(crate) async fn bind_with_names(address: SocketAddr, names: Vec<String>) -> anyhow::Result<Self> {
        let listener = TcpListener::bind(address).await?;
        let origin = listener_origin(listener.local_addr()?, true);
        let rcgen::CertifiedKey { cert, signing_key } = rcgen::generate_simple_self_signed(names)?;
        let certificate = cert.der().clone();
        let config = build_http1_tls_config(certificate.clone(), signing_key.serialize_der())?;
        Ok(Self {
            listener,
            acceptor: tokio_rustls::TlsAcceptor::from(config),
            certificate,
            origin,
        })
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// SHA-256 leaf fingerprint, matching the existing terminal's uppercase hex.
    pub fn fingerprint(&self) -> String {
        crate::app_tls::fingerprint(&self.certificate)
    }
}

/// The cloudflared helper, launcher and tunnel server share one Quick Tunnel origin check.
pub(crate) fn quick_tunnel_origin(address: &str) -> Option<String> {
    let url = url::Url::parse(address).ok()?;
    let label = url.host_str()?.strip_suffix(".trycloudflare.com")?;
    if url.scheme() != "https"
        || label.is_empty()
        || label.len() > 63
        || label.starts_with('-')
        || label.ends_with('-')
        || !label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

pub(crate) fn origin(value: &str) -> anyhow::Result<String> {
    let url = url::Url::parse(value)?;
    if !matches!(url.scheme(), "http" | "https") || url.origin().ascii_serialization() != value {
        anyhow::bail!("invalid_site_origin");
    }
    Ok(value.to_owned())
}

const PIIK_ASSET_MIRROR_PREFIX: &str = "https://assets.piik.tv";
const EXTERNAL_SHELL_TEMPLATE: &str = "index.external.html";
const IMPORTMAP_PLACEHOLDER: &str = "__PIIK_IMPORTMAP_JSON__";
const ASSET_CONFIG_PLACEHOLDER: &str = "__PIIK_ASSET_CONFIG_JSON__";
const IMPORTMAP_PROBE_GOOD_SPECIFIER: &str = "data:text/javascript,export default 1";
const IMPORTMAP_PROBE_GOOD_HASH: &str =
    "sha384-0DeSvYsDquR15dA3vw6sdT+tE32nJCBO6Aklkh06a82PqZy0X9FKOJD+lF0u7oz4";
const IMPORTMAP_PROBE_BAD_SPECIFIER: &str = "data:text/javascript,export default 2";
const IMPORTMAP_PROBE_BAD_HASH: &str =
    "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AssetBase {
    /// Use the official assets.piik.tv mirror for stable release versions (`vMAJOR.MINOR.PATCH`).
    Piik,
    /// Use an explicit canonical HTTPS (or loopback HTTP for local testing) mirror base URL.
    Url(String),
}

pub fn parse_asset_base(value: &str) -> anyhow::Result<Option<AssetBase>> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("self") {
        return Ok(None);
    }
    if trimmed.eq_ignore_ascii_case("piik") {
        return Ok(Some(AssetBase::Piik));
    }
    let url = url::Url::parse(trimmed)
        .map_err(|_| anyhow::anyhow!("PIIK_ASSET_BASE must be self, piik, or an https URL"))?;
    let host = url
        .host()
        .ok_or_else(|| anyhow::anyhow!("PIIK_ASSET_BASE must include a host"))?;
    let loopback = match host {
        url::Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    };
    match url.scheme() {
        "https" => {}
        "http" if loopback => {}
        _ => anyhow::bail!("PIIK_ASSET_BASE must use https (http is allowed only for loopback)"),
    }
    anyhow::ensure!(
        url.username().is_empty() && url.password().is_none(),
        "PIIK_ASSET_BASE must not include credentials"
    );
    anyhow::ensure!(
        url.query().is_none() && url.fragment().is_none(),
        "PIIK_ASSET_BASE must not include query parameters or a fragment"
    );
    Ok(Some(AssetBase::Url(
        url.as_str().trim_end_matches('/').to_owned(),
    )))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetIntegrity {
    version: String,
    entry_script: String,
    entry_style: String,
    #[serde(default)]
    preloads: Vec<String>,
    integrity: BTreeMap<String, String>,
    #[serde(default)]
    wasm_sizes: BTreeMap<String, u64>,
}

#[derive(Clone)]
enum DocumentSource {
    File(PathBuf),
    Inline(Arc<String>),
}

fn is_stable_release_tag(version: &str) -> bool {
    version
        .strip_prefix('v')
        .and_then(|rest| semver::Version::parse(rest).ok())
        .is_some_and(|parsed| parsed.pre.is_empty() && parsed.build.is_empty())
}

fn validate_asset_path(path: &str, expected_suffix: Option<&str>) -> anyhow::Result<()> {
    let file = path.strip_prefix("/assets/").unwrap_or_default();
    anyhow::ensure!(
        !file.starts_with('.') && !file.contains("..")
            && file.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            && matches!(file.rsplit_once('.'), Some((_, "js" | "css" | "wasm"))),
        "invalid asset integrity path: {path}"
    );
    if let Some(suffix) = expected_suffix {
        anyhow::ensure!(
            path.ends_with(suffix),
            "unexpected asset extension for {path}"
        );
    }
    Ok(())
}

fn validate_integrity_manifest(manifest: &AssetIntegrity) -> anyhow::Result<()> {
    validate_asset_path(&manifest.entry_script, Some(".js"))?;
    validate_asset_path(&manifest.entry_style, Some(".css"))?;
    anyhow::ensure!(
        manifest.integrity.contains_key(&manifest.entry_script),
        "asset-integrity.json is missing entryScript digest"
    );
    anyhow::ensure!(
        manifest.integrity.contains_key(&manifest.entry_style),
        "asset-integrity.json is missing entryStyle digest"
    );
    for preload in &manifest.preloads {
        validate_asset_path(preload, Some(".js"))?;
        anyhow::ensure!(
            manifest.integrity.contains_key(preload),
            "asset-integrity.json is missing preload digest for {preload}"
        );
    }
    for (path, digest) in &manifest.integrity {
        validate_asset_path(path, None)?;
        use base64ct::{Base64, Encoding};
        anyhow::ensure!(
            digest.strip_prefix("sha384-").is_some_and(|value| {
                Base64::decode(value, &mut [0; 48]).is_ok_and(|hash| hash.len() == 48)
            }),
            "asset-integrity.json contains invalid SRI digest for {path}"
        );
        if path.ends_with(".wasm") {
            let size = manifest.wasm_sizes.get(path).copied().unwrap_or(0);
            anyhow::ensure!(
                size > 0,
                "asset-integrity.json is missing positive wasmSizes entry for {path}"
            );
        }
    }
    for (path, &size) in &manifest.wasm_sizes {
        validate_asset_path(path, Some(".wasm"))?;
        anyhow::ensure!(
            size > 0 && manifest.integrity.contains_key(path),
            "asset-integrity.json contains invalid wasmSizes entry for {path}"
        );
    }
    Ok(())
}

fn json_for_script<T: Serialize>(value: &T) -> anyhow::Result<String> {
    let raw = serde_json::to_string(value)?;
    Ok(raw
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029"))
}

fn render_external_shell(
    template: &str,
    base_url: &str,
    manifest: &AssetIntegrity,
) -> anyhow::Result<String> {
    anyhow::ensure!(
        template.matches(IMPORTMAP_PLACEHOLDER).count() == 1,
        "{EXTERNAL_SHELL_TEMPLATE} must contain {IMPORTMAP_PLACEHOLDER} exactly once"
    );
    anyhow::ensure!(
        template.matches(ASSET_CONFIG_PLACEHOLDER).count() == 1,
        "{EXTERNAL_SHELL_TEMPLATE} must contain {ASSET_CONFIG_PLACEHOLDER} exactly once"
    );

    let mut importmap_integrity = BTreeMap::new();
    importmap_integrity.insert(
        IMPORTMAP_PROBE_GOOD_SPECIFIER.to_owned(),
        IMPORTMAP_PROBE_GOOD_HASH.to_owned(),
    );
    importmap_integrity.insert(
        IMPORTMAP_PROBE_BAD_SPECIFIER.to_owned(),
        IMPORTMAP_PROBE_BAD_HASH.to_owned(),
    );
    for (path, digest) in &manifest.integrity {
        if path.ends_with(".js") {
            importmap_integrity.insert(format!("{base_url}{path}"), digest.clone());
        }
    }
    let importmap_json = json_for_script(&serde_json::json!({
        "integrity": importmap_integrity,
    }))?;
    // A custom mirror may include a private path. Its failure
    // hint in browser storage only needs equality across visits.
    use base64ct::{Base64UrlUnpadded, Encoding};
    let identity = serde_json::to_vec(&(base_url, &manifest.version, &manifest.entry_script, &manifest.entry_style))?;
    let mirror_key = ring::digest::digest(&ring::digest::SHA256, &identity);
    let config_json = json_for_script(&serde_json::json!({
        "base": base_url,
        "mirrorKey": Base64UrlUnpadded::encode_string(mirror_key.as_ref()),
        "entryScript": manifest.entry_script,
        "entryStyle": manifest.entry_style,
        "preloads": manifest.preloads,
        "integrity": manifest.integrity,
        "wasmSizes": manifest.wasm_sizes,
        "probe": {
            "good": IMPORTMAP_PROBE_GOOD_SPECIFIER,
            "bad": IMPORTMAP_PROBE_BAD_SPECIFIER,
        },
    }))?;

    let imp_pos = template
        .find(IMPORTMAP_PLACEHOLDER)
        .expect("verified single importmap placeholder");
    let cfg_pos = template
        .find(ASSET_CONFIG_PLACEHOLDER)
        .expect("verified single asset config placeholder");
    let mut slots = [
        (imp_pos, IMPORTMAP_PLACEHOLDER.len(), importmap_json.as_str()),
        (cfg_pos, ASSET_CONFIG_PLACEHOLDER.len(), config_json.as_str()),
    ];
    slots.sort_by_key(|(pos, _, _)| *pos);

    let mut rendered =
        String::with_capacity(template.len() + importmap_json.len() + config_json.len());
    let mut cursor = 0;
    for (pos, len, replacement) in slots {
        rendered.push_str(&template[cursor..pos]);
        rendered.push_str(replacement);
        cursor = pos + len;
    }
    rendered.push_str(&template[cursor..]);
    Ok(rendered)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[index + 1]), hex_nibble(bytes[index + 2]))
            {
                out.push((hi << 4) | lo);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_hidden_build_template(raw_path: &str) -> bool {
    percent_decode_utf8(raw_path).split(['/', '\\']).any(|segment| {
        let base = segment.split(':').next().unwrap_or(segment);
        base.trim_end_matches(['.', ' '])
            .eq_ignore_ascii_case(EXTERNAL_SHELL_TEMPLATE)
    })
}

pub(crate) async fn block_build_templates(request: Request, next: Next) -> Response {
    if is_hidden_build_template(request.uri().path()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(request).await
}

pub(crate) fn escape_html_attr(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn prepare_document_source(
    directory: &Path,
    index: &Path,
    asset_base: Option<&AssetBase>,
) -> anyhow::Result<DocumentSource> {
    let Some(asset_base) = asset_base else {
        return Ok(DocumentSource::File(index.to_path_buf()));
    };
    let manifest_bytes = match std::fs::read(directory.join("asset-integrity.json")) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DocumentSource::File(index.to_path_buf()));
        }
        Err(error) => return Err(error.into()),
    };
    let manifest: AssetIntegrity = serde_json::from_slice(&manifest_bytes)?;
    validate_integrity_manifest(&manifest)?;
    let resolved_base = match asset_base {
        AssetBase::Piik => {
            if !is_stable_release_tag(&manifest.version) {
                return Ok(DocumentSource::File(index.to_path_buf()));
            }
            format!("{PIIK_ASSET_MIRROR_PREFIX}/{}", manifest.version)
        }
        AssetBase::Url(url) => url.clone(),
    };
    let template = std::fs::read_to_string(directory.join(EXTERNAL_SHELL_TEMPLATE))?;
    let rendered = render_external_shell(&template, &resolved_base, &manifest)?;
    Ok(DocumentSource::Inline(Arc::new(rendered)))
}

fn inject_page_data<T: Serialize>(
    source: DocumentSource,
    data: Option<(&str, &T)>,
) -> anyhow::Result<DocumentSource> {
    let Some((id, value)) = data else {
        return Ok(source);
    };
    let html = match source {
        DocumentSource::File(path) => std::fs::read_to_string(path)?,
        DocumentSource::Inline(html) => html.as_str().to_owned(),
    };
    anyhow::ensure!(
        html.contains("</head>"),
        "frontend index document must contain </head>"
    );
    let id = escape_html_attr(id);
    let json = json_for_script(value)?;
    let tag = format!(
        "<script type=\"application/json\" id=\"{id}\">{json}</script></head>"
    );
    Ok(DocumentSource::Inline(Arc::new(
        html.replacen("</head>", &tag, 1),
    )))
}

pub fn frontend(directory: &Path) -> anyhow::Result<Router> {
    frontend_with_assets(directory, None)
}

pub fn frontend_with_assets(
    directory: &Path,
    asset_base: Option<&AssetBase>,
) -> anyhow::Result<Router> {
    frontend_with_page_data::<()>(directory, asset_base, None)
}

pub(crate) fn frontend_with_page_data<T: Serialize>(
    directory: &Path,
    asset_base: Option<&AssetBase>,
    data: Option<(&str, &T)>,
) -> anyhow::Result<Router> {
    let index = directory.join("index.html");
    anyhow::ensure!(
        index.is_file(),
        "frontend directory must contain index.html"
    );
    let base = prepare_document_source(directory, &index, asset_base)?;
    let source = inject_page_data(base, data)?;
    Ok(Router::new()
        .merge(bundle_routes(directory)?)
        .nest_service("/docs", static_files(ServeDir::new(directory.join("docs"))))
        .route("/", document_source(source.clone()))
        .route("/index.html", document_source(source.clone()))
        .fallback_service(static_files(
            ServeDir::new(directory).append_index_html_on_directories(false),
        ))
        .layer(middleware::from_fn(block_build_templates))
        .layer(middleware::map_request(static_range))
        .layer(middleware::map_response_with_state(source, missing_document)))
}

fn document_source<S: Clone + Send + Sync + 'static>(source: DocumentSource) -> MethodRouter<S> {
    match source {
        DocumentSource::File(index) => document(index),
        DocumentSource::Inline(html) => axum::routing::get(move || {
            let html = html.clone();
            async move {
                (
                    StatusCode::OK,
                    [
                        (
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("text/html; charset=utf-8"),
                        ),
                        (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
                        (
                            header::REFERRER_POLICY,
                            HeaderValue::from_static("no-referrer"),
                        ),
                    ],
                    html.as_str().to_owned(),
                )
            }
        }),
    }
}

// ServeDir handles ranges but does not validate If-Range. Piik has no strong
// per-representation validator for resuming a partial static response.
pub(crate) async fn static_range(mut request: Request) -> Request {
    if request.headers().contains_key(header::IF_RANGE) {
        request.headers_mut().remove(header::RANGE);
    }
    request
}

async fn missing_document(
    axum::extract::State(source): axum::extract::State<DocumentSource>,
    method: axum::http::Method,
    headers: axum::http::HeaderMap,
    mut response: Response,
) -> Response {
    if response.status() != StatusCode::NOT_FOUND {
        return response;
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().append(
        header::VARY,
        HeaderValue::from_static("Accept, Sec-Fetch-Mode"),
    );
    let accepts_html = headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|item| {
            let mut parts = item.split(';');
            let html = parts
                .next()
                .is_some_and(|media| media.trim().eq_ignore_ascii_case("text/html"));
            html && parts
                .filter_map(|parameter| parameter.split_once('='))
                .filter(|(name, _)| name.trim().eq_ignore_ascii_case("q"))
                .all(|(_, quality)| {
                    quality
                        .trim()
                        .parse::<f64>()
                        .is_ok_and(|weight| weight > 0.0 && weight <= 1.0)
                })
        });
    let navigation = headers
        .get("sec-fetch-mode")
        .is_none_or(|mode| mode == "navigate");
    if navigation
        && accepts_html
        && matches!(method, axum::http::Method::GET | axum::http::Method::HEAD)
    {
        let is_inline = matches!(source, DocumentSource::Inline(_));
        let shell = match source {
            DocumentSource::File(index) => tokio::fs::read_to_string(index).await.ok(),
            DocumentSource::Inline(html) => Some(html.as_str().to_owned()),
        };
        if let Some(shell) = shell {
            // Only the Site router knows whether the original document exists.
            let html = shell.replacen(
                "<head>",
                "<head><meta name=\"piik-page\" content=\"not-found\">",
                1,
            );
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            );
            if is_inline {
                response.headers_mut().insert(
                    header::REFERRER_POLICY,
                    HeaderValue::from_static("no-referrer"),
                );
            }
            response
                .headers_mut()
                .insert(header::CONTENT_LENGTH, html.len().into());
            *response.body_mut() = if method == axum::http::Method::HEAD {
                axum::body::Body::empty()
            } else {
                axum::body::Body::from(html)
            };
        }
    }
    response
}

pub(crate) fn bundle_routes<S: Clone + Send + Sync + 'static>(
    directory: &Path,
) -> anyhow::Result<Router<S>> {
    #[derive(Deserialize)]
    struct Chunk {
        file: String,
        #[serde(default)]
        css: Vec<String>,
        #[serde(default)]
        assets: Vec<String>,
    }
    // Development asset directories may omit the build manifest.
    let manifest: HashMap<String, Chunk> = match std::fs::read(directory.join("vite-manifest.json"))
    {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
        Err(error) => return Err(error.into()),
    };
    let mut tags = HashMap::new();
    for chunk in manifest.into_values() {
        for file in std::iter::once(chunk.file)
            .chain(chunk.css)
            .chain(chunk.assets)
        {
            if file.starts_with("assets/") {
                tags.insert(
                    format!("/{file}"),
                    HeaderValue::from_str(&format!("W/\"{file}\""))?,
                );
            }
        }
    }
    let files = static_files(ServeDir::new(directory).append_index_html_on_directories(false));
    Ok(Router::new().route(
        "/assets/{*file}",
        get_service(files).layer(middleware::from_fn_with_state(Arc::new(tags), cache_bundle)),
    ))
}

async fn cache_bundle(
    axum::extract::State(tags): axum::extract::State<Arc<HashMap<String, HeaderValue>>>,
    mut request: Request,
    next: Next,
) -> Response {
    let Some(tag) = tags.get(request.uri().path()) else {
        return next.run(request).await;
    };
    let opaque = &tag.as_bytes()[2..];
    let matches = request
        .headers()
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .any(|value| {
            let bytes = value.as_bytes().trim_ascii();
            bytes == b"*"
                || bytes.split(|&byte| byte == b',').any(|token| {
                    let token = token.trim_ascii();
                    token.strip_prefix(b"W/").unwrap_or(token) == opaque
                })
        });
    if request.headers().contains_key(header::IF_NONE_MATCH) {
        request.headers_mut().remove(header::IF_MODIFIED_SINCE);
    }
    if matches {
        request.headers_mut().remove(header::RANGE);
    }
    let mut response = next.run(request).await;
    if matches && response.status() == StatusCode::OK {
        response = Response::new(axum::body::Body::empty());
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        response
            .headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    }
    if response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED {
        response.headers_mut().insert(header::ETAG, tag.clone());
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    response
}

pub(crate) fn static_files<F>(files: ServeDir<F>) -> SetResponseHeader<ServeDir<F>, HeaderValue> {
    SetResponseHeader::appending(
        files.precompressed_br().precompressed_gzip(),
        header::VARY,
        HeaderValue::from_static("Accept-Encoding"),
    )
}

pub(crate) fn document<S: Clone + Send + Sync + 'static>(index: PathBuf) -> MethodRouter<S> {
    get_service(ServeFile::new(index)).layer(middleware::from_fn(refresh_document))
}

async fn refresh_document(mut request: Request, next: Next) -> Response {
    // A rollback can have an older mtime than the browser's cached HTML. Always
    // replace that entry so it names this package's assets, even on an old cache.
    request.headers_mut().remove(header::IF_MODIFIED_SINCE);
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::BTreeMap,
        fs,
        time::{Duration, UNIX_EPOCH},
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn own_listener_origins_match_the_browser_without_relaxing_configured_origins() {
        for (address, https, expected) in [
            ("127.0.0.1:80", false, "http://127.0.0.1"),
            ("[::1]:80", false, "http://[::1]"),
            ("192.0.2.7:443", true, "https://192.0.2.7"),
            ("[2001:db8::1]:443", true, "https://[2001:db8::1]"),
            ("127.0.0.1:443", false, "http://127.0.0.1:443"),
            ("192.0.2.7:80", true, "https://192.0.2.7:80"),
            ("127.0.0.1:8787", false, "http://127.0.0.1:8787"),
        ] {
            let generated = listener_origin(address.parse().unwrap(), https);
            assert_eq!(generated, expected);
            assert!(origin(&generated).is_ok());
        }
        assert!(origin("https://example.org:443").is_err());
        assert!(origin("http://127.0.0.1:80").is_err());
    }

    #[test]
    fn lan_address_choices_accept_unicast_without_a_scope_id() {
        for address in ["192.0.2.7", "2001:db8::7", "fd00::7"] {
            assert!(usable_lan_address(address.parse().unwrap()), "{address}");
        }
        for address in ["127.0.0.1", "169.254.0.1", "::", "::1", "ff02::1", "fe80::7"] {
            assert!(!usable_lan_address(address.parse().unwrap()), "{address}");
        }
    }

    async fn request(
        address: SocketAddr,
        path: &str,
        modified: Option<&str>,
    ) -> (u16, BTreeMap<String, String>, String) {
        let conditional = modified
            .map(|date| format!("If-Modified-Since: {date}\r\n"))
            .unwrap_or_default();
        let (status, headers, body) = request_bytes(address, path, &conditional).await;
        (status, headers, String::from_utf8(body).unwrap())
    }

    async fn request_bytes(
        address: SocketAddr,
        path: &str,
        headers: &str,
    ) -> (u16, BTreeMap<String, String>, Vec<u8>) {
        request_with_method(address, "GET", path, headers).await
    }

    async fn request_with_method(
        address: SocketAddr,
        method: &str,
        path: &str,
        headers: &str,
    ) -> (u16, BTreeMap<String, String>, Vec<u8>) {
        let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
        stream
            .write_all(
                format!(
                    "{method} {path} HTTP/1.1\r\nHost: {address}\r\n{headers}Connection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut bytes = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        let separator = bytes
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .unwrap();
        let head = std::str::from_utf8(&bytes[..separator]).unwrap();
        let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
        let headers = head
            .lines()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
            .map(|(key, value)| (key.to_ascii_lowercase(), value.trim().to_owned()))
            .collect();
        (status, headers, bytes[separator + 4..].to_vec())
    }

    #[tokio::test]
    async fn shared_static_files_negotiate_precompressed_assets() {
        let directory =
            std::env::temp_dir().join(format!("piik-web-encoding-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(directory.join("assets")).unwrap();
        let index = directory.join("index.html");
        fs::write(&index, "frontend").unwrap();
        // A minimal WASM module and its valid precompressed representations.
        let identity = [0, 97, 115, 109, 1, 0, 0, 0];
        let brotli = [139, 3, 128, 0, 97, 115, 109, 1, 0, 0, 0, 3];
        let gzip = [
            31, 139, 8, 0, 0, 0, 0, 0, 2, 10, 99, 72, 44, 206, 101, 100, 96, 96, 0, 0, 206, 51, 75,
            28, 8, 0, 0, 0,
        ];
        fs::write(directory.join("assets/adapter.wasm"), identity).unwrap();
        fs::write(directory.join("assets/adapter.wasm.br"), brotli).unwrap();
        fs::write(directory.join("assets/adapter.wasm.gz"), gzip).unwrap();
        fs::write(
            directory.join("vite-manifest.json"),
            r#"{"adapter":{"file":"assets/adapter.wasm"}}"#,
        )
        .unwrap();
        let routes = frontend(&directory).unwrap().nest(
            "/app",
            bundle_routes(&directory)
                .unwrap()
                .fallback_service(static_files(
                    ServeDir::new(&directory).fallback(document(index)),
                )),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, routes)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await
                .unwrap();
        });
        for (headers, status, expected) in [
            ("Range: bytes=2-4\r\n", 206, &identity[2..5]),
            ("Range: bytes=2-4\r\nIf-Range: \"old\"\r\n", 200, &identity[..]),
        ] {
            let response = request_bytes(address, "/assets/adapter.wasm", headers).await;
            assert_eq!(response.0, status);
            assert_eq!(response.2, expected);
        }
        let mut responses = Vec::new();
        for path in ["/assets/adapter.wasm", "/app/assets/adapter.wasm"] {
            for (encoding, expected) in [
                ("br, gzip", Some("br")),
                ("gzip", Some("gzip")),
                ("identity", None),
            ] {
                responses.push((
                    expected,
                    request_bytes(address, path, &format!("Accept-Encoding: {encoding}\r\n")).await,
                ));
            }
            let (status, headers, body) = request_bytes(
                address,
                path,
                "If-None-Match: \"other\", \"assets/adapter.wasm\"\r\nAccept-Encoding: gzip\r\n",
            )
            .await;
            assert_eq!(status, 304);
            assert!(body.is_empty());
            assert_eq!(headers["etag"], r#"W/"assets/adapter.wasm""#);
            assert_eq!(headers["vary"], "Accept-Encoding");
            assert_eq!(
                headers["cache-control"],
                "public, max-age=31536000, immutable"
            );
        }
        assert_eq!(
            request_bytes(address, "/app/assets/missing.js", "If-None-Match: *\r\n")
                .await
                .0,
            404
        );
        stop.send(()).unwrap();
        server.await.unwrap();
        fs::remove_dir_all(directory).unwrap();
        for (encoding, response) in responses {
            assert_eq!(response.0, 200);
            assert_eq!(response.1["etag"], r#"W/"assets/adapter.wasm""#);
            assert_eq!(
                response.1["cache-control"],
                "public, max-age=31536000, immutable"
            );
            assert_eq!(
                response.1.get("content-type").map(String::as_str),
                Some("application/wasm")
            );
            assert_eq!(
                response.1.get("content-encoding").map(String::as_str),
                encoding
            );
            assert_eq!(
                response.1.get("vary").map(String::as_str),
                Some("Accept-Encoding")
            );
            assert_eq!(
                response.2,
                match encoding {
                    Some("br") => brotli.as_slice(),
                    Some("gzip") => gzip.as_slice(),
                    _ => identity.as_slice(),
                }
            );
        }
    }

    #[tokio::test]
    async fn rollback_refreshes_documents_without_disabling_asset_validation() {
        let directory =
            std::env::temp_dir().join(format!("piik-web-rollback-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(directory.join("assets")).unwrap();
        let index = directory.join("index.html");
        fs::write(&index, "<script src=\"/assets/new.js\"></script>").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&index)
            .unwrap()
            .set_times(
                fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_100)),
            )
            .unwrap();
        fs::write(directory.join("assets/new.js"), "new").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let routes = frontend(&directory).unwrap().nest(
            "/spa",
            Router::new().fallback_service(static_files(
                ServeDir::new(&directory).fallback(document(index.clone())),
            )),
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, routes)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await
                .unwrap();
        });
        let newer = request(address, "/", None).await;
        assert_eq!(newer.0, 200);
        assert!(newer.2.contains("new.js"));
        let cached_modified = newer.1.get("last-modified").unwrap().clone();
        fs::write(
            &index,
            "<head><script src=\"/assets/old.js\"></script></head>",
        )
        .unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&index)
            .unwrap()
            .set_times(
                fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000)),
            )
            .unwrap();
        fs::remove_file(directory.join("assets/new.js")).unwrap();
        fs::write(directory.join("assets/old.js"), "old").unwrap();
        let mut responses = Vec::new();
        for path in ["/", "/index.html", "/spa/client/route"] {
            for modified in [&cached_modified[..], "Thu, 01 Jan 2099 00:00:00 GMT"] {
                responses.push(request(address, path, Some(modified)).await);
            }
        }
        let asset = request(address, "/assets/old.js", None).await;
        let asset_cached = request(
            address,
            "/assets/old.js",
            asset.1.get("last-modified").map(String::as_str),
        )
        .await;
        let missing = request_bytes(
            address,
            "/assets/new.js",
            "Accept: */*\r\nSec-Fetch-Mode: cors\r\n",
        )
        .await;
        let document_headers =
            "Accept: text/html; charset=utf-8,*/*\r\nSec-Fetch-Mode: navigate\r\n";
        let navigation = request_bytes(address, "/assets/new.js", document_headers).await;
        let refused = request_bytes(
            address,
            "/assets/new.js",
            "Accept: text/html;q=0,*/*\r\nSec-Fetch-Mode: navigate\r\n",
        )
        .await;
        let head = request_with_method(address, "HEAD", "/assets/new.js", document_headers).await;
        let unknown_api = request(address, "/api/unknown", None).await;
        stop.send(()).unwrap();
        server.await.unwrap();
        fs::remove_dir_all(&directory).unwrap();
        for response in responses {
            assert_eq!(response.0, 200, "rollback must replace cached newer HTML");
            assert!(response.2.contains("old.js"));
            assert_eq!(
                response.1.get("cache-control").map(String::as_str),
                Some("no-store")
            );
        }
        assert_eq!(asset.0, 200);
        assert_ne!(
            asset.1.get("cache-control").map(String::as_str),
            Some("no-store")
        );
        assert_eq!(asset_cached.0, 304);
        assert_eq!(missing.0, 404);
        assert!(missing.2.is_empty());
        assert_eq!(navigation.0, 404);
        assert_eq!(navigation.1["cache-control"], "no-store");
        assert_eq!(navigation.1["vary"], "Accept, Sec-Fetch-Mode");
        assert_eq!(refused.0, 404);
        assert!(refused.2.is_empty());
        assert_eq!(head.0, 404);
        assert!(head.2.is_empty());
        assert_eq!(head.1["content-length"], navigation.2.len().to_string());
        let shell = String::from_utf8(navigation.2).unwrap();
        assert!(shell.contains("content=\"not-found\"") && shell.contains("/assets/old.js"));
        assert_eq!(unknown_api.0, 404);
    }

    #[test]
    fn parse_asset_base_validates_modes_schemes_and_canonical_urls() {
        for disabled in ["", "   ", "self", "SELF", " self "] {
            assert_eq!(parse_asset_base(disabled).unwrap(), None, "{disabled:?}");
        }
        for official in ["piik", "PIIK", " piik "] {
            assert_eq!(
                parse_asset_base(official).unwrap(),
                Some(AssetBase::Piik),
                "{official:?}"
            );
        }
        for base in ["https://mirror.example", "https://mirror.example/piik/v3.2.0"] {
            assert_eq!(
                parse_asset_base(&format!("{base}/")).unwrap(),
                Some(AssetBase::Url(base.to_owned()))
            );
        }
        assert_eq!(
            parse_asset_base("http://127.0.0.1:9999/cdn/").unwrap(),
            Some(AssetBase::Url("http://127.0.0.1:9999/cdn".to_owned()))
        );
        assert_eq!(
            parse_asset_base("http://localhost:8080/").unwrap(),
            Some(AssetBase::Url("http://localhost:8080".to_owned()))
        );
        assert_eq!(
            parse_asset_base("http://[::1]:8080/assets/").unwrap(),
            Some(AssetBase::Url("http://[::1]:8080/assets".to_owned()))
        );
        for invalid in [
            "http://assets.piik.tv/v3.2.0",
            "https://user:pass@assets.piik.tv/v3.2.0",
            "https://assets.piik.tv/v3.2.0?v=1",
            "https://assets.piik.tv/v3.2.0#frag",
            "ftp://assets.piik.tv/v3.2.0",
            "not-a-url",
        ] {
            assert!(
                parse_asset_base(invalid).is_err(),
                "expected invalid asset base: {invalid}"
            );
        }
    }

    #[tokio::test]
    async fn frontend_with_assets_injects_external_shell_and_hides_template() {
        let directory =
            std::env::temp_dir().join(format!("piik-web-assets-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(directory.join("assets")).unwrap();
        let raw_html = concat!(
            "<!doctype html><html><head><title>Piik</title>",
            "<script type=\"module\" crossorigin src=\"/assets/index-aaa.js\"></script>",
            "<link rel=\"modulepreload\" crossorigin href=\"/assets/chunk-bbb.js\">",
            "<link rel=\"stylesheet\" crossorigin href=\"/assets/index-ccc.css\">",
            "</head><body><div id=\"root\"></div></body></html>"
        );
        let template_html = concat!(
            "<!doctype html><html><head><title>Piik</title>",
            "<script type=\"importmap\">__PIIK_IMPORTMAP_JSON__</script>",
            "<script type=\"application/json\" id=\"piik-asset-config\">__PIIK_ASSET_CONFIG_JSON__</script>",
            "<script>/* compiled loader */</script>",
            "</head><body><div id=\"root\"></div></body></html>"
        );
        fs::write(directory.join("index.html"), raw_html).unwrap();
        fs::write(directory.join(EXTERNAL_SHELL_TEMPLATE), template_html).unwrap();
        fs::write(directory.join("assets/index-aaa.js"), "console.log('ok');").unwrap();
        let integrity = |version: &str| {
            serde_json::json!({
                "version": version,
                "entryScript": "/assets/index-aaa.js",
                "entryStyle": "/assets/index-ccc.css",
                "preloads": ["/assets/chunk-bbb.js"],
                "integrity": {
                    "/assets/index-aaa.js": "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                    "/assets/chunk-bbb.js": "sha384-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
                    "/assets/index-ccc.css": "sha384-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
                    "/assets/mod-ddd.wasm": "sha384-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
                },
                "wasmSizes": {
                    "/assets/mod-ddd.wasm": 4096
                }
            })
            .to_string()
        };

        let valid = integrity("v3.2.0");
        for path in ["/assets/deeper/mod.js", "/assets/mod?x=.js", "/assets/.mod.js", "/assets/mod.txt"] {
            assert!(validate_asset_path(path, None).is_err(), "{path}");
        }
        for sri in ["sha384-?", "sha384-AA==", "sha256-AAAA"] {
            let mut invalid: AssetIntegrity = serde_json::from_str(&valid).unwrap();
            invalid.integrity.insert(invalid.entry_script.clone(), sri.to_owned());
            assert!(validate_integrity_manifest(&invalid).is_err(), "{sri}");
        }
        // Missing asset-integrity.json falls back cleanly to raw index.html and still hides template.
        let routes_missing = frontend_with_assets(&directory, Some(&AssetBase::Piik)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, routes_missing)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await
                .unwrap();
        });
        let missing_res = request(address, "/", None).await;
        let hidden_self = request_bytes(address, "/index.external.html", "Accept: */*\r\n").await;
        let hidden_upper = request_bytes(address, "/INDEX.EXTERNAL.HTML", "Accept: */*\r\n").await;
        let hidden_pct = request_bytes(address, "/%69ndex.external.html", "Accept: */*\r\n").await;
        let hidden_dot = request_bytes(address, "/index.external.html.", "Accept: */*\r\n").await;
        stop.send(()).unwrap();
        server.await.unwrap();
        assert_eq!(missing_res.0, 200);
        assert_eq!(missing_res.2, raw_html);
        for blocked in [hidden_self, hidden_upper, hidden_pct, hidden_dot] {
            assert_eq!(blocked.0, 404);
            assert!(blocked.2.is_empty());
        }

        // Development version with AssetBase::Piik stays local (no external requests).
        fs::write(directory.join("asset-integrity.json"), integrity("development")).unwrap();
        let dev_source =
            prepare_document_source(&directory, &directory.join("index.html"), Some(&AssetBase::Piik))
                .unwrap();
        assert!(matches!(dev_source, DocumentSource::File(_)));

        // Stable release version with AssetBase::Piik injects both JSON blobs into index.external.html.
        fs::write(directory.join("asset-integrity.json"), integrity("v3.2.0")).unwrap();
        let routes = frontend_with_assets(&directory, Some(&AssetBase::Piik)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            axum::serve(listener, routes)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await
                .unwrap();
        });
        let doc = request(address, "/", None).await;
        let head = request_with_method(address, "HEAD", "/", "").await;
        let not_found = request_bytes(
            address,
            "/missing-room",
            "Accept: text/html,*/*\r\nSec-Fetch-Mode: navigate\r\n",
        )
        .await;
        let hidden_nav = request_bytes(
            address,
            "/index.external.html",
            "Accept: text/html,*/*\r\nSec-Fetch-Mode: navigate\r\n",
        )
        .await;
        let hidden_raw = request_bytes(address, "/index.external.html", "Accept: */*\r\n").await;
        stop.send(()).unwrap();
        server.await.unwrap();

        assert_eq!(doc.0, 200);
        assert_eq!(doc.1["cache-control"], "no-store");
        assert_eq!(doc.1["content-type"], "text/html; charset=utf-8");
        assert_eq!(doc.1["referrer-policy"], "no-referrer");
        assert_eq!(head.0, 200);
        assert!(head.2.is_empty());
        assert!(!doc.2.contains(IMPORTMAP_PLACEHOLDER));
        assert!(!doc.2.contains(ASSET_CONFIG_PLACEHOLDER));

        let importmap_start = doc.2.find("<script type=\"importmap\">").unwrap()
            + "<script type=\"importmap\">".len();
        let importmap_end = importmap_start + doc.2[importmap_start..].find("</script>").unwrap();
        let importmap: serde_json::Value =
            serde_json::from_str(&doc.2[importmap_start..importmap_end]).unwrap();
        assert_eq!(
            importmap["integrity"][IMPORTMAP_PROBE_GOOD_SPECIFIER],
            IMPORTMAP_PROBE_GOOD_HASH
        );
        assert_eq!(
            importmap["integrity"][IMPORTMAP_PROBE_BAD_SPECIFIER],
            IMPORTMAP_PROBE_BAD_HASH
        );
        assert_eq!(
            importmap["integrity"]["https://assets.piik.tv/v3.2.0/assets/index-aaa.js"],
            "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        );
        assert_eq!(
            importmap["integrity"]["https://assets.piik.tv/v3.2.0/assets/chunk-bbb.js"],
            "sha384-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
        );
        assert!(importmap["integrity"]
            .get("https://assets.piik.tv/v3.2.0/assets/index-ccc.css")
            .is_none());

        let config_marker = "<script type=\"application/json\" id=\"piik-asset-config\">";
        let config_start = doc.2.find(config_marker).unwrap() + config_marker.len();
        let config_end = config_start + doc.2[config_start..].find("</script>").unwrap();
        let config: serde_json::Value =
            serde_json::from_str(&doc.2[config_start..config_end]).unwrap();
        assert_eq!(config["base"], "https://assets.piik.tv/v3.2.0");
        let hint = config["mirrorKey"].as_str().unwrap();
        assert_eq!(hint.len(), 43);
        assert!(hint.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')));
        assert_eq!(config["entryScript"], "/assets/index-aaa.js");
        assert_eq!(config["entryStyle"], "/assets/index-ccc.css");
        assert_eq!(config["preloads"], serde_json::json!(["/assets/chunk-bbb.js"]));
        assert_eq!(
            config["integrity"]["/assets/mod-ddd.wasm"],
            "sha384-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
        );
        assert_eq!(config["wasmSizes"]["/assets/mod-ddd.wasm"], 4096);
        assert_eq!(config["probe"]["good"], IMPORTMAP_PROBE_GOOD_SPECIFIER);
        assert_eq!(config["probe"]["bad"], IMPORTMAP_PROBE_BAD_SPECIFIER);

        // Verify the positive probe SRI constant matches exact SHA-384 of "export default 1".
        use base64ct::{Base64, Encoding};
        let expected_good = format!(
            "sha384-{}",
            Base64::encode_string(ring::digest::digest(&ring::digest::SHA384, b"export default 1").as_ref())
        );
        assert_eq!(IMPORTMAP_PROBE_GOOD_HASH, expected_good);

        assert_eq!(not_found.0, 404);
        assert_eq!(not_found.1["referrer-policy"], "no-referrer");
        let nf_html = String::from_utf8(not_found.2).unwrap();
        assert!(nf_html.contains("content=\"not-found\""));
        assert!(nf_html.contains("https://assets.piik.tv/v3.2.0/assets/index-aaa.js"));
        assert!(!nf_html.contains(IMPORTMAP_PLACEHOLDER));

        assert_eq!(hidden_raw.0, 404);
        assert!(hidden_raw.2.is_empty());
        assert_eq!(hidden_nav.0, 404);
        let hidden_nav_html = String::from_utf8(hidden_nav.2).unwrap();
        assert!(hidden_nav_html.contains("content=\"not-found\""));
        assert!(!hidden_nav_html.contains(IMPORTMAP_PLACEHOLDER));
        assert!(!hidden_nav_html.contains(ASSET_CONFIG_PLACEHOLDER));

        // Base URL containing the second placeholder string cannot cause double-substitution.
        let rendered = render_external_shell(
            template_html,
            "https://mirror.example/__PIIK_ASSET_CONFIG_JSON__",
            &serde_json::from_str(&integrity("v3.2.0")).unwrap(),
        )
        .unwrap();
        assert!(rendered.contains("https://mirror.example/__PIIK_ASSET_CONFIG_JSON__/assets/index-aaa.js"));

        // Missing or zero wasmSizes fails manifest validation fast.
        fs::write(
            directory.join("asset-integrity.json"),
            serde_json::json!({
                "version": "v3.2.0",
                "entryScript": "/assets/index-aaa.js",
                "entryStyle": "/assets/index-ccc.css",
                "preloads": ["/assets/chunk-bbb.js"],
                "integrity": {
                    "/assets/index-aaa.js": "sha384-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                    "/assets/chunk-bbb.js": "sha384-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
                    "/assets/index-ccc.css": "sha384-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
                    "/assets/mod-ddd.wasm": "sha384-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(frontend_with_assets(&directory, Some(&AssetBase::Piik)).is_err());

        fs::write(directory.join("asset-integrity.json"), integrity("v3.2.0")).unwrap();
        // Malformed template (missing or duplicate placeholders) or missing template fails fast.
        fs::write(
            directory.join(EXTERNAL_SHELL_TEMPLATE),
            "<html><head>__PIIK_IMPORTMAP_JSON__</head><body></body></html>",
        )
        .unwrap();
        assert!(frontend_with_assets(&directory, Some(&AssetBase::Piik)).is_err());

        fs::write(
            directory.join(EXTERNAL_SHELL_TEMPLATE),
            "<html><head>__PIIK_IMPORTMAP_JSON____PIIK_IMPORTMAP_JSON____PIIK_ASSET_CONFIG_JSON__</head></html>",
        )
        .unwrap();
        assert!(frontend_with_assets(&directory, Some(&AssetBase::Piik)).is_err());

        fs::remove_file(directory.join(EXTERNAL_SHELL_TEMPLATE)).unwrap();
        assert!(frontend_with_assets(&directory, Some(&AssetBase::Piik)).is_err());

        fs::remove_dir_all(&directory).unwrap();
    }
}

#[cfg(test)]
mod shutdown_tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
        sync::oneshot,
        time::timeout,
    };

    async fn request(address: SocketAddr, path: &str) -> String {
        let mut socket = TcpStream::connect(address).await.unwrap();
        socket
            .write_all(
                format!("GET {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut reply = String::new();
        socket.read_to_string(&mut reply).await.unwrap();
        reply
    }

    #[tokio::test]
    async fn channel_drains_a_half_closed_request_while_loading_an_asset() {
        let directory = tempfile::tempdir().unwrap();
        let asset = "x".repeat(114_101);
        std::fs::write(directory.path().join("main.js"), &asset).unwrap();
        let routes = Router::new().fallback_service(static_files(ServeDir::new(directory.path())));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, stopped) = oneshot::channel();
        let server = tokio::spawn(serve_http(listener, routes, HttpEntry::Channel, async {
            let _ = stopped.await;
        }));
        let mut socket = TcpStream::connect(address).await.unwrap();
        socket.write_all(b"GET /main.js HTTP/1.1\r\nHost: localhost\r\n\r\n").await.unwrap();
        socket.shutdown().await.unwrap();
        let mut reply = String::new();
        timeout(Duration::from_secs(5), socket.read_to_string(&mut reply)).await.unwrap().unwrap();
        stop.send(()).unwrap();
        server.await.unwrap().unwrap();
        assert!(reply.starts_with("HTTP/1.1 200"));
        assert_eq!(reply.split_once("\r\n\r\n").unwrap().1, asset);
    }

    #[tokio::test]
    async fn healthy_http_request_finishes_during_shutdown() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (started, entered) = oneshot::channel();
        let started = std::sync::Arc::new(std::sync::Mutex::new(Some(started)));
        let routes = Router::new().route(
            "/owned",
            axum::routing::get(move || {
                let started = started.clone();
                async move {
                    if let Some(started) = started.lock().unwrap().take() {
                        let _ = started.send(());
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    "completed"
                }
            }),
        );
        let (stop, stopped) = oneshot::channel();
        let server = tokio::spawn(serve_http(listener, routes, HttpEntry::App, async {
            let _ = stopped.await;
        }));
        let client = tokio::spawn(request(address, "/owned"));
        entered.await.unwrap();
        stop.send(()).unwrap();
        timeout(Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let response = client.await.unwrap();
        assert!(response.starts_with("HTTP/1.1 200") && response.ends_with("completed"));
    }

    #[tokio::test]
    async fn shutdown_retires_incomplete_http_headers_and_bodies() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let routes = Router::new().route(
            "/",
            axum::routing::get(|| async { "ready" })
                .post(|_: axum::Json<serde_json::Value>| async { "complete" }),
        );
        let (stop, stopped) = oneshot::channel();
        let server = tokio::spawn(serve_http(listener, routes, HttpEntry::Channel, async {
            let _ = stopped.await;
        }));
        let mut header = TcpStream::connect(address).await.unwrap();
        header.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();
        let mut body = TcpStream::connect(address).await.unwrap();
        body.write_all(format!("POST / HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{{").as_bytes()).await.unwrap();
        assert!(request(address, "/").await.starts_with("HTTP/1.1 200"));
        stop.send(()).unwrap();
        timeout(HTTP_DRAIN_TIMEOUT + Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        for mut socket in [header, body] {
            let mut bytes = Vec::new();
            timeout(Duration::from_millis(300), socket.read_to_end(&mut bytes))
                .await
                .expect("accepted connection remains live after HTTP retirement")
                .unwrap_or_else(|error| {
                    assert!(
                        matches!(
                            error.kind(),
                            std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::UnexpectedEof
                        ),
                        "unexpected retirement read failure: {error}"
                    );
                    0
                });
        }
    }

    #[tokio::test(start_paused = true)]
    async fn tunnel_http_write_budget_ends_at_upgrade() {
        let (send, mut upgrades) = tokio::sync::mpsc::unbounded_channel();
        let routes = Router::new().route(
            "/",
            axum::routing::get(move |mut req: axum::extract::Request| async move {
                send.send(hyper::upgrade::on(&mut req)).unwrap();
                axum::http::Response::builder()
                    .status(101)
                    .header("connection", "upgrade")
                    .header("upgrade", "test")
                    .body(axum::body::Body::empty())
                    .unwrap()
            }),
        );
        let (mut client, io) = tokio::io::duplex(512);
        let service = PeerService {
            inner: TowerToHyperService::new(routes),
            peer: "127.0.0.1:12345".parse().unwrap(),
        };
        let (_stop, mut graceful) = watch::channel(false);
        let mut abort = graceful.clone();
        let idle = Duration::from_secs(10);
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: test\r\nConnection: upgrade\r\nUpgrade: test\r\n\r\n")
            .await
            .unwrap();
        drive_http1_connection(
            io,
            service,
            HttpEntry::Tunnel(idle),
            HTTP_HEADER_READ_TIMEOUT,
            &mut graceful,
            &mut abort,
        )
        .await;
        let mut upgraded = TokioIo::new(upgrades.try_recv().unwrap().await.unwrap());
        let mut headers = Vec::new();
        while !headers.ends_with(b"\r\n\r\n") {
            headers.push(client.read_u8().await.unwrap());
        }
        assert!(headers.starts_with(b"HTTP/1.1 101"));
        // Block a real write after upgrade, then drain it past the HTTP deadline.
        upgraded.write_all(&[1; 512]).await.unwrap();
        let write = upgraded.write_u8(2);
        tokio::pin!(write);
        assert!(futures_util::poll!(&mut write).is_pending());
        tokio::time::advance(idle + Duration::from_secs(1)).await;
        assert!(futures_util::poll!(&mut write).is_pending());
        assert_eq!(client.read_u8().await.unwrap(), 1);
        write.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn tunnel_releases_the_response_permit_only_after_writes_stall() {
        use tokio::{io::duplex, sync::Semaphore, time::advance};

        let permits = Arc::new(Semaphore::new(1));
        let capacity = permits.clone();
        let routes = Router::new().route(
            "/",
            axum::routing::get(move || {
                let permit = capacity.clone().try_acquire_owned().unwrap();
                async move {
                    // As with PermitBody, dropping this unfinished response returns the slot.
                    axum::body::Body::from_stream(futures_util::stream::repeat_with(move || {
                        let _held = &permit;
                        Ok::<_, std::io::Error>(bytes::Bytes::from_static(&[0; 8192]))
                    }))
                }
            }),
        );
        let (mut client, io) = duplex(256);
        let service = PeerService {
            inner: TowerToHyperService::new(routes),
            peer: "127.0.0.1:12345".parse().unwrap(),
        };
        let (_stop, mut graceful) = watch::channel(false);
        let mut abort = graceful.clone();
        let idle = Duration::from_secs(10);
        let connection = drive_http1_connection(
            io,
            service,
            HttpEntry::Tunnel(idle),
            HTTP_HEADER_READ_TIMEOUT,
            &mut graceful,
            &mut abort,
        );
        tokio::pin!(connection);
        client
            .write_all(b"GET / HTTP/1.1\r\nHost: test\r\n\r\n")
            .await
            .unwrap();
        assert!(futures_util::poll!(&mut connection).is_pending());
        for _ in 0..3 {
            advance(idle - Duration::from_secs(1)).await;
            assert!(futures_util::poll!(&mut connection).is_pending());
            let mut chunk = [0; 256];
            client.read_exact(&mut chunk).await.unwrap();
            assert!(futures_util::poll!(&mut connection).is_pending());
            assert_eq!(permits.available_permits(), 0);
        }
        // The client remains connected and no longer drains data. No body poll
        // or disconnect is needed to wake the HTTP driver.
        tokio::time::timeout(idle + Duration::from_secs(1), connection)
            .await
            .expect("stalled response must end while its reader is still connected");
        assert_eq!(permits.available_permits(), 1);
    }

    #[tokio::test]
    async fn header_read_timeout_closes_silent_and_partial_http_clients() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let routes = Router::new().route("/", axum::routing::get(|| async { "ok" }));
        let (stop, stopped) = oneshot::channel();
        let header_timeout = Duration::from_millis(150);
        let server = tokio::spawn(serve_with_timeouts(
            listener,
            None,
            routes,
            HttpEntry::Channel,
            TLS_HANDSHAKE_TIMEOUT,
            header_timeout,
            async {
                let _ = stopped.await;
            },
        ));
        let silent = TcpStream::connect(address).await.unwrap();
        let mut partial = TcpStream::connect(address).await.unwrap();
        partial.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();
        for mut socket in [silent, partial] {
            let mut bytes = Vec::new();
            timeout(Duration::from_secs(2), socket.read_to_end(&mut bytes))
                .await
                .expect("slowloris connection must close on header_read_timeout")
                .unwrap_or_else(|error| {
                    assert!(
                        matches!(
                            error.kind(),
                            std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::UnexpectedEof
                        ),
                        "unexpected header timeout close error: {error}"
                    );
                    0
                });
        }
        assert!(request(address, "/").await.starts_with("HTTP/1.1 200"));
        stop.send(()).unwrap();
        timeout(Duration::from_secs(2), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn https_alpn_is_http1_only_and_timeouts_close_stalled_tls_and_post_tls_clients() {
        let https = LanHttps::bind(std::net::Ipv4Addr::LOCALHOST.into(), 0)
            .await
            .unwrap();
        let address = https.listener.local_addr().unwrap();
        let cert = https.certificate.clone();
        let routes = Router::new().route("/", axum::routing::get(|| async { "ok" }));
        let (stop, stopped) = oneshot::channel();
        let short = Duration::from_millis(150);
        let server = tokio::spawn(serve_with_timeouts(
            https.listener,
            Some(https.acceptor),
            routes,
            HttpEntry::Channel,
            short,
            short,
            async {
                let _ = stopped.await;
            },
        ));

        let mut roots = rustls::RootCertStore::empty();
        roots.add(cert).unwrap();
        let mut client_cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
        client_cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        let connector = tokio_rustls::TlsConnector::from(Arc::new(client_cfg));
        let server_name = rustls::pki_types::ServerName::IpAddress(
            std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST).into(),
        );

        // 1. Pre-TLS silent TCP client must close on tls_handshake_timeout.
        let mut stalled_tcp = TcpStream::connect(address).await.unwrap();
        let mut bytes = Vec::new();
        timeout(Duration::from_secs(2), stalled_tcp.read_to_end(&mut bytes))
            .await
            .expect("stalled pre-TLS connection must close on tls_handshake_timeout")
            .unwrap_or_else(|error| {
                assert!(matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::UnexpectedEof
                ));
                0
            });

        // 2. Post-TLS silent client must negotiate HTTP/1.1 (not h2) and close on header_read_timeout.
        let silent_tls = connector
            .connect(server_name.clone(), TcpStream::connect(address).await.unwrap())
            .await
            .unwrap();
        assert_eq!(
            silent_tls.get_ref().1.alpn_protocol(),
            Some(b"http/1.1".as_slice()),
            "LanHttps must advertise HTTP/1.1 ALPN only"
        );
        let mut silent_tls = silent_tls;
        let mut bytes = Vec::new();
        timeout(Duration::from_secs(2), silent_tls.read_to_end(&mut bytes))
            .await
            .expect("silent post-TLS connection must close on header_read_timeout")
            .unwrap_or_else(|error| {
                assert!(matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::UnexpectedEof
                ));
                0
            });

        // 3. Post-TLS partial HTTP header client must also close on header_read_timeout.
        let mut partial_tls = connector
            .connect(server_name.clone(), TcpStream::connect(address).await.unwrap())
            .await
            .unwrap();
        partial_tls
            .write_all(b"GET / HTTP/1.1\r\n")
            .await
            .unwrap();
        let mut bytes = Vec::new();
        timeout(Duration::from_secs(2), partial_tls.read_to_end(&mut bytes))
            .await
            .expect("partial-header post-TLS connection must close on header_read_timeout")
            .unwrap_or_else(|error| {
                assert!(matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::UnexpectedEof
                ));
                0
            });

        // 4. Healthy HTTPS HTTP/1.1 request still completes normally.
        let mut healthy_tls = connector
            .connect(server_name, TcpStream::connect(address).await.unwrap())
            .await
            .unwrap();
        healthy_tls
            .write_all(
                format!("GET / HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut reply = String::new();
        timeout(Duration::from_secs(2), healthy_tls.read_to_string(&mut reply))
            .await
            .unwrap()
            .unwrap();
        assert!(reply.starts_with("HTTP/1.1 200") && reply.ends_with("ok"));

        stop.send(()).unwrap();
        timeout(Duration::from_secs(2), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}
