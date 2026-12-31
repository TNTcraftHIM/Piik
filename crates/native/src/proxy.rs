use anyhow::{Result, anyhow, ensure};
use hyper_rustls::{HttpsConnectorBuilder, MaybeHttpsStream};
use hyper_util::{
    client::{
        legacy::connect::{
            HttpConnector,
            proxy::{SocksV5, Tunnel},
        },
        proxy::matcher::{Intercept, Matcher},
    },
    rt::TokioIo,
};
use std::{
    collections::HashSet,
    net::{IpAddr, SocketAddr},
    sync::Arc,
};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream, client_async_tls_with_config,
    tungstenite::{handshake::client::Request, http::Uri, protocol::WebSocketConfig},
};
use tower_service::Service;

pub(crate) type Transport = TokioIo<MaybeHttpsStream<TokioIo<TcpStream>>>;
type Socket = WebSocketStream<MaybeTlsStream<Transport>>;

/// Classify the URL host before DNS so names cannot accidentally bypass a proxy.
pub fn is_loopback(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(host)) => {
            let host = host.strip_suffix('.').unwrap_or(host);
            host.eq_ignore_ascii_case("localhost")
                || host
                    .rsplit_once('.')
                    .is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case("localhost"))
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.to_canonical().is_loopback(),
        None => false,
    }
}

#[derive(Clone)]
pub enum Routing {
    /// Honor the configured proxy except for loopback URLs.
    Configured,
    /// Use a caller-scoped destination verifier. The proxy retains its own verifier.
    ConfiguredWithTls(Arc<rustls::ClientConfig>),
    /// Connect to a listener owned by this process.
    OwnedListener,
}

pub(crate) struct Signaling {
    destination: Uri,
    use_proxy: bool,
    connector: Option<Connector>,
    proxy_tls: Option<rustls::ClientConfig>,
}

impl Signaling {
    pub(crate) async fn new(url: &str, routing: Routing) -> Result<Self> {
        let url = url::Url::parse(url)?;
        let use_proxy = !matches!(routing, Routing::OwnedListener) && !is_loopback(&url);
        let connector = match routing {
            Routing::ConfiguredWithTls(tls) => Some(Connector::Rustls(tls)),
            #[cfg(target_os = "android")]
            _ => Some(Connector::Rustls(Arc::new(platform_tls().await?))),
            #[cfg(not(target_os = "android"))]
            _ => None,
        };
        let scheme = match url.scheme() {
            "ws" => "http",
            "wss" => "https",
            _ => return Err(anyhow!("invalid signaling scheme")),
        };
        let host = url
            .host_str()
            .ok_or_else(|| anyhow!("missing signaling host"))?;
        let port = url
            .port_or_known_default()
            .ok_or_else(|| anyhow!("missing signaling port"))?;
        let destination = Uri::builder()
            .scheme(scheme)
            .authority(format!("{host}:{port}"))
            .path_and_query("/")
            .build()?;
        Ok(Self {
            destination,
            use_proxy,
            connector,
            proxy_tls: None,
        })
    }

    pub(crate) async fn connect(
        &mut self,
        request: Request,
        limits: WebSocketConfig,
    ) -> Result<Socket> {
        self.connect_with(request, limits, Matcher::from_system).await
    }

    // A host outlives its sockets. Select a route for each dial, never for an open socket.
    fn proxy_for_attempt(&self, lookup: impl FnOnce() -> Matcher) -> Option<Intercept> {
        self.use_proxy.then(lookup)?.intercept(&self.destination)
    }

    async fn connect_with(
        &mut self,
        request: Request,
        limits: WebSocketConfig,
        lookup: impl FnOnce() -> Matcher,
    ) -> Result<Socket> {
        let stream = match self.proxy_for_attempt(lookup) {
            Some(proxy) => {
                connect_proxy(&proxy, &self.destination, &mut self.proxy_tls).await?
            }
            None => {
                // Race address families inside the session's connect deadline.
                // The WebSocket handshake below owns TLS for wss.
                let mut tcp = HttpConnector::new();
                tcp.enforce_http(false);
                tcp.set_nodelay(true);
                TokioIo::new(MaybeHttpsStream::Http(tcp.call(self.destination.clone()).await?))
            }
        };
        Ok(
            client_async_tls_with_config(request, stream, Some(limits), self.connector.clone())
                .await?
                .0,
        )
    }
}

fn strip_brackets(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host)
}

fn turn_target_url(host: &str, port: u16, secure: bool) -> Result<url::Url> {
    let scheme = if secure { "https" } else { "http" };
    let mut target = url::Url::parse(&format!("{scheme}://0.0.0.0:{port}/"))?;
    if let Ok(ip) = strip_brackets(host).parse::<std::net::IpAddr>() {
        target
            .set_ip_host(ip)
            .map_err(|_| anyhow!("invalid TURN host"))?;
    } else {
        target.set_host(Some(host))?;
    }
    Ok(target)
}

/// Whether the configured proxy resolves this TURN stream destination remotely (`socks5h://`).
pub(crate) fn turn_uses_remote_dns(host: &str, port: u16, secure: bool) -> bool {
    let Ok(target) = turn_target_url(host, port, secure) else {
        return false;
    };
    if is_loopback(&target) {
        return false;
    }
    let Ok(selection) = target.as_str().parse::<Uri>() else {
        return false;
    };
    Matcher::from_system()
        .intercept(&selection)
        .is_some_and(|proxy| proxy.uri().scheme_str() == Some("socks5h"))
}

/// Select the configured proxy using the original TURN hostname (including NO_PROXY).
/// `socks5h://` forwards the hostname to the proxy without local DNS; other schemes
/// connect to the resolved endpoint. Returns `(stream, local_addr, peer_addr)`.
pub(crate) async fn turn_stream(
    host: &str,
    port: u16,
    server: Option<std::net::SocketAddr>,
    secure: bool,
) -> Result<(Transport, std::net::SocketAddr, std::net::SocketAddr)> {
    let target = turn_target_url(host, port, secure)?;
    let matcher = (!is_loopback(&target)).then(Matcher::from_system);
    turn_stream_with_matcher(&target, server, matcher.as_ref(), &mut None).await
}

async fn turn_stream_with_matcher(
    target: &url::Url,
    server: Option<std::net::SocketAddr>,
    matcher: Option<&Matcher>,
    proxy_tls: &mut Option<rustls::ClientConfig>,
) -> Result<(Transport, std::net::SocketAddr, std::net::SocketAddr)> {
    let selection: Uri = target.as_str().parse()?;
    if let Some(proxy) = matcher.and_then(|m| m.intercept(&selection)) {
        let destination = if proxy.uri().scheme_str() == Some("socks5h") {
            selection
        } else {
            let server = server.ok_or_else(|| anyhow!("missing resolved TURN server address"))?;
            Uri::builder()
                .scheme(target.scheme())
                .authority(server.to_string())
                .path_and_query("/")
                .build()?
        };
        let stream = connect_proxy(&proxy, &destination, proxy_tls).await?;
        let tcp = match stream.inner() {
            MaybeHttpsStream::Http(tcp) => tcp.inner(),
            MaybeHttpsStream::Https(tls) => tls.inner().get_ref().0.inner().inner(),
        };
        let local = tcp.local_addr()?;
        let peer = tcp.peer_addr()?;
        return Ok((stream, local, peer));
    }
    let server = server.ok_or_else(|| anyhow!("missing resolved TURN server address"))?;
    let stream = TcpStream::connect(server).await?;
    stream.set_nodelay(true)?;
    let local = stream.local_addr()?;
    Ok((
        TokioIo::new(MaybeHttpsStream::Http(TokioIo::new(stream))),
        local,
        server,
    ))
}

async fn connect_proxy(
    proxy: &Intercept,
    destination: &Uri,
    proxy_tls: &mut Option<rustls::ClientConfig>,
) -> Result<Transport> {
    let scheme = proxy.uri().scheme_str();
    let mut tcp = HttpConnector::new();
    tcp.set_nodelay(true);
    tcp.enforce_http(scheme == Some("http"));
    match scheme {
        Some("socks5" | "socks5h") => {
            return connect_socks5(proxy, destination, scheme == Some("socks5h"), tcp).await;
        }
        Some("http" | "https") => {}
        _ => anyhow::bail!("unsupported proxy scheme"),
    }
    let transport = if scheme == Some("https") {
        if proxy_tls.is_none() {
            *proxy_tls = Some(platform_tls().await?);
        }
        let connector = HttpsConnectorBuilder::new()
            .with_tls_config(proxy_tls.as_ref().unwrap().clone())
            .https_only()
            .enable_http1()
            .wrap_connector(tcp);
        tunnel(proxy, connector, destination).await?
    } else {
        MaybeHttpsStream::Http(tunnel(proxy, tcp, destination).await?)
    };
    Ok(TokioIo::new(transport))
}

async fn connect_socks5(
    proxy: &Intercept,
    destination: &Uri,
    resolve_remote: bool,
    tcp: HttpConnector,
) -> Result<Transport> {
    let mut proxy_uri = proxy.uri().clone();
    if proxy_uri.port().is_none() {
        let host = proxy_uri
            .host()
            .ok_or_else(|| anyhow!("missing SOCKS5 proxy host"))?;
        let authority = format!("{host}:1080").parse()?;
        let mut parts = proxy_uri.into_parts();
        parts.authority = Some(authority);
        proxy_uri = Uri::from_parts(parts)?;
    }
    let mut socks = SocksV5::new(proxy_uri, tcp);
    if let Some((user, pass)) = proxy.raw_auth() {
        ensure!(
            user.len() <= 255 && pass.len() <= 255,
            "SOCKS5 username and password must each be at most 255 bytes"
        );
        socks = socks.with_auth(user.to_owned(), pass.to_owned());
    }

    let host = destination
        .host()
        .ok_or_else(|| anyhow!("missing SOCKS5 destination host"))?;
    let port = destination
        .port_u16()
        .unwrap_or(if destination.scheme_str() == Some("https") {
            443
        } else {
            80
        });
    let stream = if resolve_remote || strip_brackets(host).parse::<IpAddr>().is_ok() {
        let target = Uri::builder().authority(format!("{host}:{port}")).build()?;
        socks.call(target).await?
    } else {
        // SocksV5's local resolver blocks and selects the first address. Resolve
        // asynchronously here so a refused address can advance to the next one.
        let addresses = tokio::net::lookup_host((host, port)).await?;
        connect_socks5_resolved(socks, addresses).await?
    };
    Ok(TokioIo::new(MaybeHttpsStream::Http(stream)))
}

async fn connect_socks5_resolved(
    mut socks: SocksV5<HttpConnector>,
    addresses: impl IntoIterator<Item = SocketAddr>,
) -> Result<TokioIo<TcpStream>> {
    let mut seen = HashSet::new();
    let mut last_error = None;
    for address in addresses {
        if !seen.insert(address.ip()) {
            continue;
        }
        let address = SocketAddr::new(address.ip(), address.port());
        let target = Uri::builder().authority(address.to_string()).build()?;
        match socks.call(target).await {
            Ok(stream) => return Ok(stream),
            Err(error) => last_error = Some(error),
        }
    }
    Err(last_error
        .map(anyhow::Error::from)
        .unwrap_or_else(|| anyhow!("SOCKS5 destination resolved to no addresses")))
}

async fn tunnel<C>(proxy: &Intercept, connector: C, destination: &Uri) -> Result<C::Response>
where
    C: Service<Uri>,
    C::Future: Send + 'static,
    C::Response: hyper::rt::Read + hyper::rt::Write + Unpin + Send + 'static,
    C::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let mut tunnel = Tunnel::new(proxy.uri().clone(), connector);
    if let Some(auth) = proxy.basic_auth() {
        tunnel = tunnel.with_auth(auth.clone());
    }
    Ok(tunnel.call(destination.clone()).await?)
}

/// Build the strict TLS configuration for an outbound connection.
pub async fn platform_tls() -> Result<rustls::ClientConfig> {
    tokio::task::spawn_blocking(|| {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let builder = rustls::ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()?;
        #[cfg(target_os = "android")]
        let builder = builder
            .dangerous()
            .with_custom_certificate_verifier(android_platform_verifier(provider)?);
        #[cfg(not(target_os = "android"))]
        let builder = {
            let mut roots = rustls::RootCertStore::empty();
            roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
            ensure!(!roots.is_empty(), "no usable native TLS roots");
            builder.with_root_certificates(roots)
        };
        Ok(builder.with_no_client_auth())
    })
    .await?
}

#[cfg(target_os = "android")]
pub fn android_platform_verifier(
    provider: Arc<rustls::crypto::CryptoProvider>,
) -> Result<Arc<dyn ServerCertVerifier>, rustls::Error> {
    Ok(Arc::new(BlockingVerifier(
        rustls_platform_verifier::Verifier::new(provider)?,
    )))
}

#[cfg(any(target_os = "android", test))]
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::{CertificateDer, ServerName, UnixTime},
    DigitallySignedStruct, SignatureScheme,
};

#[cfg(any(target_os = "android", test))]
#[derive(Debug)]
struct BlockingVerifier<V>(V);

#[cfg(any(target_os = "android", test))]
impl<V: ServerCertVerifier> ServerCertVerifier for BlockingVerifier<V> {
    fn verify_server_cert(
        &self,
        cert: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        use tokio::runtime::{Handle, RuntimeFlavor};

        let verify = || {
            self.0.verify_server_cert(cert, intermediates, name, ocsp, now)
        };
        // Android's platform verifier may block during chain validation.
        if Handle::try_current()
            .is_ok_and(|handle| handle.runtime_flavor() == RuntimeFlavor::MultiThread)
        {
            tokio::task::block_in_place(verify)
        } else {
            verify()
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls12_signature(message, cert, signature)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls13_signature(message, cert, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_verify_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        time::{timeout, Duration},
    };
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    #[derive(Debug)]
    struct WaitingVerifier {
        started: tokio::sync::mpsc::UnboundedSender<()>,
        release: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
    }

    impl ServerCertVerifier for WaitingVerifier {
        fn verify_server_cert(
            &self,
            _: &CertificateDer<'_>,
            _: &[CertificateDer<'_>],
            _: &ServerName<'_>,
            _: &[u8],
            _: UnixTime,
        ) -> Result<ServerCertVerified, rustls::Error> {
            self.started.send(()).unwrap();
            self.release
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(5))
                .map_err(|error| rustls::Error::General(error.to_string()))?;
            Err(rustls::Error::InvalidCertificate(
                rustls::CertificateError::UnknownIssuer,
            ))
        }

        fn verify_tls12_signature(
            &self,
            _: &[u8],
            _: &CertificateDer<'_>,
            _: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            unreachable!()
        }

        fn verify_tls13_signature(
            &self,
            _: &[u8],
            _: &CertificateDer<'_>,
            _: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            unreachable!()
        }

        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            unreachable!()
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn blocked_certificate_checks_leave_other_tasks_runnable() {
        let (started, mut waiting) = tokio::sync::mpsc::unbounded_channel();
        let checks: Vec<_> = (0..2)
            .map(|_| {
                let (release, blocked) = std::sync::mpsc::channel();
                let verifier = BlockingVerifier(WaitingVerifier {
                    started: started.clone(),
                    release: std::sync::Mutex::new(blocked),
                });
                let check = tokio::spawn(async move {
                    verifier.verify_server_cert(
                        &CertificateDer::from(&[][..]),
                        &[],
                        &ServerName::try_from("example.invalid").unwrap(),
                        &[],
                        UnixTime::now(),
                    )
                });
                (release, check)
            })
            .collect();

        timeout(Duration::from_secs(2), async {
            for _ in &checks {
                assert_eq!(waiting.recv().await, Some(()));
            }
            tokio::spawn(async {}).await.unwrap();
        })
        .await
        .expect("another task must run before either verifier is released");

        for (release, check) in checks {
            release.send(()).unwrap();
            assert!(matches!(
                check.await.unwrap(),
                Err(rustls::Error::InvalidCertificate(
                    rustls::CertificateError::UnknownIssuer
                ))
            ));
        }
    }

    #[test]
    fn loopback_is_decided_from_the_url_host() {
        for host in [
            "LOCALHOST.",
            "v2.LocalHost",
            "127.42.0.8",
            "[::1]",
            "[::ffff:127.0.0.2]",
        ] {
            assert!(
                is_loopback(&url::Url::parse(&format!("http://{host}:31337/")).unwrap()),
                "{host}"
            );
        }
        for host in [
            "localhost.invalid",
            "192.168.0.1",
            "[::ffff:192.168.0.1]",
            "example.invalid",
        ] {
            assert!(
                !is_loopback(&url::Url::parse(&format!("https://{host}:31337/")).unwrap()),
                "{host}"
            );
        }
    }

    fn fixture_tls(
        names: Vec<String>,
    ) -> Result<(tokio_rustls::TlsAcceptor, rustls::ClientConfig)> {
        let rcgen::CertifiedKey { cert, signing_key } = rcgen::generate_simple_self_signed(names)?;
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let server = rustls::ServerConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(
                vec![cert.der().clone()],
                rustls::pki_types::PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
            )?;
        let mut roots = rustls::RootCertStore::empty();
        roots.add(cert.der().clone())?;
        let client = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok((tokio_rustls::TlsAcceptor::from(Arc::new(server)), client))
    }

    #[tokio::test]
    async fn wss_over_https_proxy_keeps_both_tls_identities_and_origin() -> Result<()> {
        let (target_tls, target_trust) = fixture_tls(vec!["signal.invalid".into()])?;
        let (proxy_tls, proxy_trust) = fixture_tls(vec!["127.0.0.1".into()])?;
        let target = TcpListener::bind("127.0.0.1:0").await?;
        let target_addr = target.local_addr()?;
        let proxy = TcpListener::bind("127.0.0.1:0").await?;
        let matcher = Matcher::builder()
            .https(format!("https://fixture:secret@{}", proxy.local_addr()?))
            .build();
        let url = url::Url::parse("wss://signal.invalid/channel")?;
        let mut dial = Signaling::new(url.as_str(), Routing::ConfiguredWithTls(Arc::new(target_trust))).await?;
        dial.proxy_tls = Some(proxy_trust);
        let mut request = url.as_str().into_client_request()?;
        request
            .headers_mut()
            .insert("Origin", "https://fixture.invalid".parse()?);
        let target_task = async {
            let (tcp, _) = target.accept().await?;
            let stream = target_tls.accept(tcp).await?;
            let _socket =
                tokio_tungstenite::accept_hdr_async(stream, |request: &Request, response| {
                    assert_eq!(request.uri().path(), "/channel");
                    assert_eq!(request.headers()["host"], "signal.invalid");
                    assert_eq!(request.headers()["origin"], "https://fixture.invalid");
                    assert!(!request.headers().contains_key("proxy-authorization"));
                    Ok(response)
                })
                .await?;
            Result::<()>::Ok(())
        };
        let proxy_task = async {
            let (tcp, _) = proxy.accept().await?;
            let mut downstream = proxy_tls.accept(tcp).await?;
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(downstream.read_u8().await?);
                ensure!(request.len() < 1024);
            }
            let request = String::from_utf8(request)?;
            assert!(request.starts_with("CONNECT signal.invalid:443 HTTP/1.1\r\n"));
            assert!(request.contains("Proxy-Authorization: Basic Zml4dHVyZTpzZWNyZXQ=\r\n"));
            let mut upstream = TcpStream::connect(target_addr).await?;
            downstream
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await?;
            let _ = tokio::io::copy_bidirectional(&mut downstream, &mut upstream).await;
            Result::<()>::Ok(())
        };
        timeout(Duration::from_secs(5), async {
            let client = async {
                let _socket = dial.connect_with(request, WebSocketConfig::default(), || matcher).await?;
                Result::<()>::Ok(())
            };
            tokio::try_join!(client, target_task, proxy_task)
        })
        .await??;
        Ok(())
    }

    #[tokio::test]
    async fn turns_through_https_proxy_keeps_target_identity_and_rejects_refusal() -> Result<()> {
        let (target_tls, target_trust) = fixture_tls(vec!["turn.invalid".into()])?;
        let (proxy_tls, proxy_trust) = fixture_tls(vec!["127.0.0.1".into()])?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let relay = TcpListener::bind("127.0.0.1:0").await?;
        let destination = relay.local_addr()?;
        let target = url::Url::parse(&format!("https://turn.invalid:{}/", destination.port()))?;
        let matcher = Matcher::builder().https(format!("https://{address}")).build();
        let mut trust = Some(proxy_trust);
        let clients = async {
            for accepted in [true, false] {
                let stream = turn_stream_with_matcher(&target, Some(destination), Some(&matcher), &mut trust).await;
                if accepted {
                    let (stream, local, peer) = stream?;
                    assert!(local.ip().is_loopback() && local.port() != 0);
                    assert_eq!(peer, address);
                    let mut tls = tokio_rustls::TlsConnector::from(Arc::new(target_trust.clone()))
                        .connect(rustls::pki_types::ServerName::try_from("turn.invalid")?, stream).await?;
                    tls.write_all(b"test").await?;
                    assert_eq!(tls.read_u8().await?, 1);
                } else {
                    assert!(stream.is_err());
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        let proxy = async {
            for accepted in [true, false] {
                let (tcp, _) = listener.accept().await?;
                let mut socket = proxy_tls.accept(tcp).await?;
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") { head.push(socket.read_u8().await?); }
                assert!(String::from_utf8(head)?.starts_with(&format!("CONNECT {destination} HTTP/1.1\r\n")));
                if accepted {
                    let mut upstream = TcpStream::connect(destination).await?;
                    socket.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await?;
                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut upstream).await;
                } else {
                    socket.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await?;
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        let server = async {
            let (tcp, _) = relay.accept().await?;
            let mut tls = target_tls.accept(tcp).await?;
            assert_eq!(tls.get_ref().1.server_name(), Some("turn.invalid"));
            let mut data = [0; 4];
            tls.read_exact(&mut data).await?;
            assert_eq!(&data, b"test");
            tls.write_u8(1).await?;
            Ok::<_, anyhow::Error>(())
        };
        timeout(Duration::from_secs(5), async { tokio::try_join!(clients, proxy, server) }).await??;
        assert!(timeout(Duration::from_millis(25), relay.accept()).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn signaling_rechecks_routes_between_attempts_without_changing_bypasses() -> Result<()> {
        let url = "wss://signal.invalid/channel";
        let mut dial = Signaling::new(url, Routing::Configured).await?;
        let unsupported = || Matcher::builder().https("socks4://localhost:1080").build();
        let result = dial.connect_with(url.into_client_request()?, WebSocketConfig::default(), unsupported).await;
        assert_eq!(result.err().unwrap().to_string(), "unsupported proxy scheme");

        for port in [None, Some(8123), Some(8124), None] {
            let proxy = dial.proxy_for_attempt(|| match port {
                Some(port) => Matcher::builder().https(format!("http://localhost:{port}")).build(),
                None => Matcher::builder().build(),
            });
            assert_eq!(proxy.and_then(|p| p.uri().port_u16()), port);
        }
        assert!(dial.proxy_for_attempt(|| Matcher::builder()
            .https("http://localhost:8124").no("signal.invalid").build()).is_none());
        for (target, routing) in [(url, Routing::OwnedListener), ("ws://localhost/channel", Routing::Configured)] {
            let direct = Signaling::new(target, routing).await?;
            assert!(direct.proxy_for_attempt(|| panic!("direct route consulted system proxy")).is_none());
        }
        Ok(())
    }

    #[tokio::test]
    async fn wss_over_socks5h_supports_no_auth_and_percent_encoded_credentials() -> Result<()> {
        for credentials in [
            None,
            Some(("alice%40corp", "s3c%20ret", "alice@corp", "s3c ret")),
            Some(("alice", "", "alice", "")),
        ] {
            let (target_tls, target_trust) = fixture_tls(vec!["signal.invalid".into()])?;
            let target = TcpListener::bind("127.0.0.1:0").await?;
            let target_addr = target.local_addr()?;
            let proxy = TcpListener::bind("127.0.0.1:0").await?;
            let proxy_url = match credentials {
                Some((raw_user, raw_pass, _, _)) => {
                    format!("socks5h://{raw_user}:{raw_pass}@{}", proxy.local_addr()?)
                }
                None => format!("socks5h://{}", proxy.local_addr()?),
            };
            let matcher = Matcher::builder().https(proxy_url).build();
            let url = url::Url::parse("wss://signal.invalid/channel")?;
            let mut dial = Signaling::new(url.as_str(), Routing::ConfiguredWithTls(Arc::new(target_trust))).await?;
            let request = url.as_str().into_client_request()?;
            let target_task = async {
                let (tcp, _) = target.accept().await?;
                let stream = target_tls.accept(tcp).await?;
                let _socket = tokio_tungstenite::accept_async(stream).await?;
                Result::<()>::Ok(())
            };
            let proxy_task = async {
                let (mut sock, _) = proxy.accept().await?;
                let mut greet_head = [0u8; 2];
                sock.read_exact(&mut greet_head).await?;
                assert_eq!(greet_head[0], 0x05);
                let mut methods = vec![0u8; usize::from(greet_head[1])];
                sock.read_exact(&mut methods).await?;
                if let Some((_, _, expected_user, expected_pass)) = credentials {
                    assert_eq!(methods, [0x02]);
                    sock.write_all(&[0x05, 0x02]).await?;
                    let mut auth_head = [0u8; 2];
                    sock.read_exact(&mut auth_head).await?;
                    assert_eq!(auth_head[0], 0x01);
                    let mut user = vec![0u8; usize::from(auth_head[1])];
                    sock.read_exact(&mut user).await?;
                    let plen = usize::from(sock.read_u8().await?);
                    let mut pass = vec![0u8; plen];
                    sock.read_exact(&mut pass).await?;
                    assert_eq!(user, expected_user.as_bytes());
                    assert_eq!(pass, expected_pass.as_bytes());
                    sock.write_all(&[0x01, 0x00]).await?;
                } else {
                    assert_eq!(methods, [0x00]);
                    sock.write_all(&[0x05, 0x00]).await?;
                }
                let mut head = [0u8; 4];
                sock.read_exact(&mut head).await?;
                assert_eq!(head, [0x05, 0x01, 0x00, 0x03]);
                let dlen = usize::from(sock.read_u8().await?);
                let mut domain = vec![0u8; dlen];
                sock.read_exact(&mut domain).await?;
                assert_eq!(domain, b"signal.invalid");
                let mut port = [0u8; 2];
                sock.read_exact(&mut port).await?;
                assert_eq!(u16::from_be_bytes(port), 443);
                let mut upstream = TcpStream::connect(target_addr).await?;
                sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
                    .await?;
                let _ = tokio::io::copy_bidirectional(&mut sock, &mut upstream).await;
                Result::<()>::Ok(())
            };
            timeout(Duration::from_secs(5), async {
                let client = async {
                    let _socket = dial.connect_with(request, WebSocketConfig::default(), || matcher).await?;
                    Result::<()>::Ok(())
                };
                tokio::try_join!(client, target_task, proxy_task)
            })
            .await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn socks5_supports_ipv6_proxy_ipv6_target_and_dual_stack_fallback() -> Result<()> {
        // Dual-stack socks5:// retries the next resolved IP after a proxy refusal.
        let proxy_v4 = TcpListener::bind("127.0.0.1:0").await?;
        let target_v4 = TcpListener::bind("127.0.0.1:0").await?;
        let target_v4_addr = target_v4.local_addr()?;
        let mut tcp = HttpConnector::new();
        tcp.enforce_http(false);
        let proxy_uri = format!("socks5://{}", proxy_v4.local_addr()?).parse()?;
        let socks = SocksV5::new(proxy_uri, tcp);
        let fallback_proxy = async {
            // First attempt: IPv6 -> reject with 0x04 (host unreachable).
            let (mut first, _) = proxy_v4.accept().await?;
            let mut greet = [0u8; 3];
            first.read_exact(&mut greet).await?;
            first.write_all(&[0x05, 0x00]).await?;
            let mut req6 = [0u8; 22];
            first.read_exact(&mut req6).await?;
            assert_eq!(&req6[..4], &[0x05, 0x01, 0x00, 0x04]);
            first
                .write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await?;
            // Second attempt: IPv4 -> succeed and forward.
            let (mut second, _) = proxy_v4.accept().await?;
            second.read_exact(&mut greet).await?;
            second.write_all(&[0x05, 0x00]).await?;
            let mut req4 = [0u8; 10];
            second.read_exact(&mut req4).await?;
            assert_eq!(&req4[..4], &[0x05, 0x01, 0x00, 0x01]);
            assert_eq!(&req4[4..8], &[127, 0, 0, 1]);
            let mut upstream = TcpStream::connect(target_v4_addr).await?;
            second
                .write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
                .await?;
            let _ = tokio::io::copy_bidirectional(&mut second, &mut upstream).await;
            Result::<()>::Ok(())
        };
        let fallback_server = async {
            let (mut tcp, _) = target_v4.accept().await?;
            assert_eq!(tcp.read_u8().await?, 42);
            tcp.write_u8(99).await?;
            Result::<()>::Ok(())
        };
        let fallback_client = async {
            let stream = connect_socks5_resolved(
                socks,
                [
                    SocketAddr::new(std::net::Ipv6Addr::LOCALHOST.into(), target_v4_addr.port()),
                    target_v4_addr,
                ],
            )
            .await?;
            let mut stream = stream.into_inner();
            stream.write_u8(42).await?;
            assert_eq!(stream.read_u8().await?, 99);
            Result::<()>::Ok(())
        };
        timeout(Duration::from_secs(5), async {
            tokio::try_join!(fallback_client, fallback_proxy, fallback_server)
        })
        .await??;

        // IPv6 proxy ([::1]:port) + IPv6 destination (ATYP_IPV6 in request & reply).
        if let Ok(proxy_v6) = TcpListener::bind("[::1]:0").await {
            let target_v6 = TcpListener::bind("[::1]:0").await?;
            let target_v6_addr = target_v6.local_addr()?;
            let matcher_v6 = Matcher::builder()
                .https(format!("socks5://{}", proxy_v6.local_addr()?))
                .build();
            let destination_v6 = Uri::builder()
                .scheme("https")
                .authority(target_v6_addr.to_string())
                .path_and_query("/")
                .build()?;
            let intercept_v6 = matcher_v6.intercept(&destination_v6).unwrap();
            let v6_proxy_task = async {
                let (mut sock, _) = proxy_v6.accept().await?;
                let mut greet = [0u8; 3];
                sock.read_exact(&mut greet).await?;
                sock.write_all(&[0x05, 0x00]).await?;
                let mut req = [0u8; 22];
                sock.read_exact(&mut req).await?;
                assert_eq!(&req[..4], &[0x05, 0x01, 0x00, 0x04]);
                assert_eq!(&req[4..20], &std::net::Ipv6Addr::LOCALHOST.octets());
                assert_eq!(
                    u16::from_be_bytes([req[20], req[21]]),
                    target_v6_addr.port()
                );
                let mut upstream = TcpStream::connect(target_v6_addr).await?;
                let mut reply = [0u8; 22];
                reply[..4].copy_from_slice(&[0x05, 0x00, 0x00, 0x04]);
                reply[4..20].copy_from_slice(&std::net::Ipv6Addr::LOCALHOST.octets());
                sock.write_all(&reply).await?;
                let _ = tokio::io::copy_bidirectional(&mut sock, &mut upstream).await;
                Result::<()>::Ok(())
            };
            let v6_server_task = async {
                let (mut tcp, _) = target_v6.accept().await?;
                assert_eq!(tcp.read_u8().await?, 5);
                tcp.write_u8(6).await?;
                Result::<()>::Ok(())
            };
            let v6_client_task = async {
                let mut stream = connect_proxy(&intercept_v6, &destination_v6, &mut None).await?;
                stream.write_u8(5).await?;
                assert_eq!(stream.read_u8().await?, 6);
                Result::<()>::Ok(())
            };
            timeout(Duration::from_secs(5), async {
                tokio::try_join!(v6_client_task, v6_proxy_task, v6_server_task)
            })
            .await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn turns_over_socks5_and_socks5h_rejects_malformed_replies_without_direct_fallback() -> Result<()> {
        let (target_tls, target_trust) = fixture_tls(vec!["turn.invalid".into()])?;
        let proxy = TcpListener::bind("127.0.0.1:0").await?;
        let proxy_addr = proxy.local_addr()?;
        let relay = TcpListener::bind("127.0.0.1:0").await?;
        let destination = relay.local_addr()?;
        let target = url::Url::parse(&format!("https://turn.invalid:{}/", destination.port()))?;

        // 1. Happy path: socks5:// with resolved IP sends ATYP_IPV4; socks5h:// with server=None sends ATYP_DOMAIN.
        for (scheme, resolved) in [("socks5", Some(destination)), ("socks5h", None)] {
            let matcher = Matcher::builder()
                .https(format!("{scheme}://{proxy_addr}"))
                .build();
            let mut tls = None;
            let client_ok = async {
                let (stream, local, peer) =
                    turn_stream_with_matcher(&target, resolved, Some(&matcher), &mut tls).await?;
                assert!(local.ip().is_loopback() && local.port() != 0);
                assert_eq!(peer, proxy_addr);
                let mut tls = tokio_rustls::TlsConnector::from(Arc::new(target_trust.clone()))
                    .connect(rustls::pki_types::ServerName::try_from("turn.invalid")?, stream)
                    .await?;
                tls.write_all(b"ping").await?;
                assert_eq!(tls.read_u8().await?, 7);
                Result::<()>::Ok(())
            };
            let proxy_ok = async {
                let (mut sock, _) = proxy.accept().await?;
                let mut greet = [0u8; 3];
                sock.read_exact(&mut greet).await?;
                assert_eq!(greet, [0x05, 0x01, 0x00]);
                sock.write_all(&[0x05, 0x00]).await?;
                if scheme == "socks5h" {
                    let mut head = [0u8; 4];
                    sock.read_exact(&mut head).await?;
                    assert_eq!(head, [0x05, 0x01, 0x00, 0x03]);
                    let dlen = usize::from(sock.read_u8().await?);
                    let mut domain = vec![0u8; dlen];
                    sock.read_exact(&mut domain).await?;
                    assert_eq!(domain, b"turn.invalid");
                    let mut port = [0u8; 2];
                    sock.read_exact(&mut port).await?;
                    assert_eq!(u16::from_be_bytes(port), destination.port());
                } else {
                    let mut req = [0u8; 10];
                    sock.read_exact(&mut req).await?;
                    assert_eq!(&req[..4], &[0x05, 0x01, 0x00, 0x01]);
                    assert_eq!(&req[4..8], &[127, 0, 0, 1]);
                    assert_eq!(u16::from_be_bytes([req[8], req[9]]), destination.port());
                }
                let mut upstream = TcpStream::connect(destination).await?;
                sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
                    .await?;
                let _ = tokio::io::copy_bidirectional(&mut sock, &mut upstream).await;
                Result::<()>::Ok(())
            };
            let server_ok = async {
                let (tcp, _) = relay.accept().await?;
                let mut tls = target_tls.accept(tcp).await?;
                let mut data = [0u8; 4];
                tls.read_exact(&mut data).await?;
                assert_eq!(&data, b"ping");
                tls.write_u8(7).await?;
                Result::<()>::Ok(())
            };
            timeout(Duration::from_secs(5), async {
                tokio::try_join!(client_ok, proxy_ok, server_ok)
            })
            .await??;
        }

        // 2. Malformed / failing SOCKS5 replies fail cleanly without direct fallback.
        let matcher = Matcher::builder()
            .https(format!("socks5://{proxy_addr}"))
            .build();
        let malformed_cases: &[(&[u8], Option<&[u8]>)] = &[
            (&[0x04, 0x00], None),
            (&[0x05, 0xff], None),
            (&[0x05, 0x02], None),
            (&[0x05, 0x00], Some(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])),
            (&[0x05, 0x00], Some(&[0x05, 0x00, 0x01, 0x01, 0, 0, 0, 0, 0, 0])),
            (&[0x05, 0x00], Some(&[0x05, 0x00, 0x00, 0x99])),
        ];
        for &(greet_reply, connect_reply) in malformed_cases {
            let bad_proxy = async {
                let (mut sock, _) = proxy.accept().await?;
                let mut greet = [0u8; 3];
                sock.read_exact(&mut greet).await?;
                sock.write_all(greet_reply).await?;
                if let Some(reply) = connect_reply {
                    let mut req = [0u8; 10];
                    sock.read_exact(&mut req).await?;
                    sock.write_all(reply).await?;
                }
                Result::<()>::Ok(())
            };
            let mut tls = None;
            let (res, proxy_res) = timeout(Duration::from_secs(5), async {
                tokio::join!(
                    turn_stream_with_matcher(&target, Some(destination), Some(&matcher), &mut tls),
                    bad_proxy
                )
            })
            .await?;
            proxy_res?;
            assert!(res.is_err(), "malformed SOCKS5 reply must fail");
        }

        // 3. Rejected RFC 1929 credentials fail cleanly without direct fallback.
        let auth_matcher = Matcher::builder()
            .https(format!("socks5://alice:wrong@{proxy_addr}"))
            .build();
        let bad_auth_proxy = async {
            let (mut sock, _) = proxy.accept().await?;
            let mut greet = [0u8; 3];
            sock.read_exact(&mut greet).await?;
            assert_eq!(greet, [0x05, 0x01, 0x02]);
            sock.write_all(&[0x05, 0x02]).await?;
            let mut auth_head = [0u8; 2];
            sock.read_exact(&mut auth_head).await?;
            let mut user = vec![0u8; usize::from(auth_head[1])];
            sock.read_exact(&mut user).await?;
            let plen = usize::from(sock.read_u8().await?);
            let mut pass = vec![0u8; plen];
            sock.read_exact(&mut pass).await?;
            sock.write_all(&[0x01, 0x01]).await?;
            Result::<()>::Ok(())
        };
        let mut tls = None;
        let (auth_res, auth_proxy_res) = timeout(Duration::from_secs(5), async {
            tokio::join!(
                turn_stream_with_matcher(&target, Some(destination), Some(&auth_matcher), &mut tls),
                bad_auth_proxy
            )
        })
        .await?;
        auth_proxy_res?;
        assert!(auth_res.is_err(), "rejected SOCKS5 auth must fail");
        assert!(timeout(Duration::from_millis(25), relay.accept()).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn proxy_refusal_never_attempts_a_direct_connection() -> Result<()> {
        let target = TcpListener::bind("127.0.0.1:0").await?;
        let proxy = TcpListener::bind("127.0.0.1:0").await?;
        let matcher = Matcher::builder()
            .http(format!("http://{}", proxy.local_addr()?))
            .build();
        let url = url::Url::parse(&format!("ws://{}/channel", target.local_addr()?))?;
        // Inject a matcher to test the refusal branch even for a local fixture.
        let mut dial = Signaling::new(url.as_str(), Routing::Configured).await?;
        dial.use_proxy = true;
        let request = url.as_str().into_client_request()?;
        let reject = async {
            let (mut tcp, _) = proxy.accept().await?;
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(tcp.read_u8().await?);
                ensure!(request.len() < 1024);
            }
            tcp.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                .await?;
            Result::<()>::Ok(())
        };
        let (result, rejected) = timeout(Duration::from_secs(5), async {
            tokio::join!(dial.connect_with(request, WebSocketConfig::default(), || matcher), reject)
        })
        .await?;
        rejected?;
        assert!(result.is_err());
        assert!(timeout(Duration::from_millis(25), target.accept())
            .await
            .is_err());
        Ok(())
    }
}
