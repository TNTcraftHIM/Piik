//! Universal TLS port multiplexer for HTTPS/WSS and RFC 5766/8656 TURN-over-TLS.
//!
//! Browsers connecting to `turns:host:443?transport=tcp` omit ALPN (`None`) and
//! immediately send raw binary STUN/TURN frames after the TLS handshake, while
//! HTTPS/WSS clients send HTTP/1.1 (`'A'..='Z'`) or HTTP/2 (`"PRI "`), whose
//! first byte has top two bits `01` (mathematically disjoint from STUN/TURN's
//! `00` + `0x2112A442` magic cookie).
use crate::turn::{self, TurnService};
use axum::{extract::ConnectInfo, Router};
use axum_server::tls_rustls::RustlsConfig;
use hyper_util::{
    rt::{TokioExecutor, TokioIo},
    server::{conn::auto::Builder as AutoBuilder, graceful::GracefulShutdown},
    service::TowerToHyperService,
};
use rustls::{
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    ServerConfig,
};
use std::{
    future::Future,
    io,
    net::SocketAddr,
    path::Path,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf},
    net::TcpListener,
    sync::watch,
    task::JoinSet,
};
use tokio_rustls::TlsAcceptor;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const PEEK_TIMEOUT: Duration = Duration::from_secs(5);
const STUN_MAGIC_COOKIE: [u8; 4] = [0x21, 0x12, 0xA4, 0x42];

/// Pre-bound TCP listener paired with its reloadable rustls server configuration.
pub struct TlsEndpoint {
    pub listener: TcpListener,
    pub config: RustlsConfig,
}

/// Loads a PEM certificate chain and private key into a rustls `ServerConfig`
/// configured for HTTP/2, HTTP/1.1, and `stun.turn` ALPN negotiation.
pub fn load_pem_server_config(
    cert_path: &Path,
    key_path: &Path,
) -> anyhow::Result<Arc<ServerConfig>> {
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(cert_path)
        .map_err(|error| anyhow::anyhow!("read TLS certificate {}: {error}", cert_path.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| {
            anyhow::anyhow!("parse TLS certificate {}: {error}", cert_path.display())
        })?;
    anyhow::ensure!(
        !certs.is_empty(),
        "TLS certificate file {} contains no certificates",
        cert_path.display()
    );
    let key = PrivateKeyDer::from_pem_file(key_path).map_err(|error| {
        anyhow::anyhow!("read TLS private key {}: {error}", key_path.display())
    })?;
    let mut config = ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|error| anyhow::anyhow!("configure TLS versions: {error}"))?
    .with_no_client_auth()
    .with_single_cert(certs, key)
    .map_err(|error| anyhow::anyhow!("configure TLS certificate and key: {error}"))?;
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec(), b"stun.turn".to_vec()];
    Ok(Arc::new(config))
}

/// Returns a `ServerConfig` whose ALPN list includes `stun.turn` when TURN is enabled.
pub fn with_turn_alpn(config: Arc<ServerConfig>, enable_turn: bool) -> Arc<ServerConfig> {
    let mut updated = (*config).clone();
    updated.alpn_protocols = if enable_turn {
        vec![b"h2".to_vec(), b"http/1.1".to_vec(), b"stun.turn".to_vec()]
    } else {
        vec![b"h2".to_vec(), b"http/1.1".to_vec()]
    };
    Arc::new(updated)
}

/// Returns `true` iff `buf` starts with an RFC 5389/8489 STUN/TURN header.
#[inline]
pub(crate) fn is_stun_turn_prefix(buf: &[u8]) -> bool {
    buf.len() >= 8 && (buf[0] & 0xC0) == 0x00 && buf[4..8] == STUN_MAGIC_COOKIE
}

struct PrefixedIo<S> {
    prefix: [u8; 8],
    len: usize,
    offset: usize,
    inner: S,
}

impl<S> PrefixedIo<S> {
    fn new(prefix: [u8; 8], len: usize, inner: S) -> Self {
        Self {
            prefix,
            len,
            offset: 0,
            inner,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for PrefixedIo<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        if this.offset < this.len {
            let available = this.len - this.offset;
            let count = available.min(buf.remaining());
            buf.put_slice(&this.prefix[this.offset..this.offset + count]);
            this.offset += count;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for PrefixedIo<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// Multiplexes HTTPS/WSS (Axum) and optional TURN-over-TLS on one TLS listener.
pub async fn serve(
    listener: TcpListener,
    config: Arc<ServerConfig>,
    app: Router,
    turn: Option<Arc<TurnService>>,
    stop: impl Future<Output = ()>,
) -> io::Result<()> {
    serve_reloadable(listener, RustlsConfig::from_config(config), app, turn, stop).await
}

/// Multiplexes HTTPS/WSS (Axum) and optional TURN-over-TLS with live certificate reloads.
pub async fn serve_reloadable(
    listener: TcpListener,
    config: RustlsConfig,
    app: Router,
    turn: Option<Arc<TurnService>>,
    stop: impl Future<Output = ()>,
) -> io::Result<()> {
    let bound_addr = listener.local_addr()?;
    let enable_turn = turn.is_some();
    let mut cached_raw = config.get_inner();
    let mut acceptor = TlsAcceptor::from(with_turn_alpn(cached_raw.clone(), enable_turn));
    let graceful = GracefulShutdown::new();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let mut tasks = JoinSet::new();

    tokio::pin!(stop);
    loop {
        while tasks.try_join_next().is_some() {}
        let (tcp, peer_addr) = tokio::select! {
            _ = &mut stop => break,
            accepted = listener.accept() => match accepted {
                Ok(pair) => pair,
                Err(error) if is_transient_accept_error(&error) => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
                Err(error) => {
                    drop(listener);
                    shutdown_tx.send_replace(true);
                    drain_connections(graceful, &mut tasks).await;
                    return Err(error);
                }
            },
        };

        let current_raw = config.get_inner();
        if !Arc::ptr_eq(&current_raw, &cached_raw) {
            cached_raw = current_raw;
            acceptor = TlsAcceptor::from(with_turn_alpn(cached_raw.clone(), enable_turn));
        }

        let _ = tcp.set_nodelay(true);
        let local_addr = tcp.local_addr().unwrap_or(bound_addr);
        let acceptor = acceptor.clone();
        let app = app.clone();
        let turn = turn.clone();
        let watcher = graceful.watcher();
        let mut conn_shutdown = shutdown_rx.clone();

        tasks.spawn(async move {
            let handshake = tokio::select! {
                biased;
                _ = conn_shutdown.wait_for(|closed| *closed) => return,
                res = tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(tcp)) => res,
            };
            let mut tls_stream = match handshake {
                Ok(Ok(stream)) => stream,
                _ => return,
            };

            // Fast-path: explicit RFC 7443 ALPN "stun.turn"
            if tls_stream.get_ref().1.alpn_protocol() == Some(b"stun.turn") {
                if let Some(turn) = turn {
                    drop(watcher);
                    turn::serve_tls_client(tls_stream, peer_addr, local_addr, turn, conn_shutdown)
                        .await;
                    return;
                }
            }

            // Universal path: classify first up-to-8 bytes (handles browsers with ALPN = None).
            if let Some(turn) = turn {
                let mut prefix = [0u8; 8];
                let mut len = 0usize;
                let deadline = tokio::time::Instant::now() + PEEK_TIMEOUT;
                while len < prefix.len() {
                    if len >= 1 && (prefix[0] & 0xC0) != 0x00 {
                        // First byte cannot start a STUN/TURN header (e.g. HTTP/1.1 or HTTP/2).
                        break;
                    }
                    let read = tokio::select! {
                        biased;
                        _ = conn_shutdown.wait_for(|closed| *closed) => return,
                        res = tokio::time::timeout_at(deadline, tls_stream.read(&mut prefix[len..])) => res,
                    };
                    match read {
                        Ok(Ok(0)) => break,
                        Ok(Ok(n)) => len += n,
                        Ok(Err(_)) => return,
                        Err(_) => {
                            if len == 0 {
                                return;
                            }
                            break;
                        }
                    }
                }
                if len == 0 {
                    return;
                }
                let prefixed = PrefixedIo::new(prefix, len, tls_stream);
                if is_stun_turn_prefix(&prefix[..len]) {
                    drop(watcher);
                    turn::serve_tls_client(prefixed, peer_addr, local_addr, turn, conn_shutdown)
                        .await;
                } else {
                    serve_http_connection(prefixed, peer_addr, app, watcher).await;
                }
            } else {
                serve_http_connection(tls_stream, peer_addr, app, watcher).await;
            }
        });
    }

    drop(listener);
    shutdown_tx.send_replace(true);
    drain_connections(graceful, &mut tasks).await;
    Ok(())
}

async fn serve_http_connection<S>(
    stream: S,
    peer_addr: SocketAddr,
    app: Router,
    watcher: hyper_util::server::graceful::Watcher,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let service = TowerToHyperService::new(app.layer(axum::Extension(ConnectInfo(peer_addr))));
    let builder = AutoBuilder::new(TokioExecutor::new());
    let conn = builder.serve_connection_with_upgrades(TokioIo::new(stream), service);
    let _ = watcher.watch(conn).await;
}

async fn drain_connections(graceful: GracefulShutdown, tasks: &mut JoinSet<()>) {
    let deadline = tokio::time::Instant::now() + crate::web::HTTP_DRAIN_TIMEOUT;
    let _ = tokio::time::timeout_at(deadline, graceful.shutdown()).await;
    let _ = tokio::time::timeout_at(deadline, async {
        while tasks.join_next().await.is_some() {}
    })
    .await;
    tasks.abort_all();
}

fn is_transient_accept_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::ConnectionRefused
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::Interrupted
            | io::ErrorKind::WouldBlock
    )
}
