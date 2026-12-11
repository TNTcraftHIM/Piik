use anyhow::{anyhow, ensure, Result};
use hyper_rustls::{HttpsConnectorBuilder, MaybeHttpsStream};
use hyper_util::{
    client::{
        legacy::connect::{proxy::Tunnel, HttpConnector},
        proxy::matcher::{Intercept, Matcher},
    },
    rt::TokioIo,
};
use std::sync::Arc;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
use tokio_tungstenite::{
    client_async_tls_with_config,
    tungstenite::{handshake::client::Request, http::Uri, protocol::WebSocketConfig},
    Connector, MaybeTlsStream, WebSocketStream,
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
    proxy: Option<Intercept>,
    connector: Option<Connector>,
    proxy_tls: Option<rustls::ClientConfig>,
}

impl Signaling {
    pub(crate) async fn new(url: &str, routing: Routing) -> Result<Self> {
        let url = url::Url::parse(url)?;
        let proxy = (!matches!(routing, Routing::OwnedListener) && !is_loopback(&url))
            .then(Matcher::from_system);
        let connector = match routing {
            Routing::ConfiguredWithTls(tls) => Some(Connector::Rustls(tls)),
            #[cfg(target_os = "android")]
            _ => Some(Connector::Rustls(Arc::new(platform_tls().await?))),
            #[cfg(not(target_os = "android"))]
            _ => None,
        };
        Self::with_matcher(&url, proxy.as_ref(), connector)
    }

    fn with_matcher(
        url: &url::Url,
        matcher: Option<&Matcher>,
        connector: Option<Connector>,
    ) -> Result<Self> {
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
        let proxy = matcher.and_then(|matcher| matcher.intercept(&destination));
        if let Some(proxy) = &proxy {
            ensure!(
                matches!(
                    proxy.uri().scheme_str(),
                    Some("http" | "https" | "socks5" | "socks5h")
                ),
                "unsupported signaling proxy scheme"
            );
        }
        Ok(Self {
            destination,
            proxy,
            connector,
            proxy_tls: None,
        })
    }

    pub(crate) async fn connect(
        &mut self,
        request: Request,
        limits: WebSocketConfig,
    ) -> Result<Socket> {
        let stream = match &self.proxy {
            Some(proxy) => {
                connect_proxy(proxy, &self.destination, &mut self.proxy_tls).await?
            }
            None => {
                let stream =
                    TcpStream::connect(self.destination.authority().unwrap().as_str()).await?;
                stream.set_nodelay(true)?;
                TokioIo::new(MaybeHttpsStream::Http(TokioIo::new(stream)))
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
    match scheme {
        Some("socks5" | "socks5h") => {
            return connect_socks5(proxy, destination, scheme == Some("socks5h")).await;
        }
        Some("http" | "https") => {}
        _ => anyhow::bail!("unsupported proxy scheme"),
    }
    let mut tcp = HttpConnector::new();
    tcp.set_nodelay(true);
    tcp.enforce_http(scheme == Some("http"));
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum Socks5Target<'a> {
    Ip(std::net::IpAddr),
    Domain(&'a str),
}

enum Socks5AttemptError {
    Fatal(anyhow::Error),
    Target(anyhow::Error),
}

async fn connect_socks5(
    proxy: &Intercept,
    destination: &Uri,
    resolve_remote: bool,
) -> Result<Transport> {
    let host = strip_brackets(
        destination
            .host()
            .ok_or_else(|| anyhow!("missing SOCKS5 destination host"))?,
    );
    let port = destination
        .port_u16()
        .unwrap_or(if destination.scheme_str() == Some("https") {
            443
        } else {
            80
        });
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return connect_socks5_targets(proxy, &[Socks5Target::Ip(ip)], port).await;
    }
    if resolve_remote {
        ensure!(
            !host.is_empty() && host.len() <= 255,
            "invalid SOCKS5 destination domain length"
        );
        return connect_socks5_targets(proxy, &[Socks5Target::Domain(host)], port).await;
    }
    let mut targets = Vec::new();
    for addr in tokio::net::lookup_host((host, port)).await? {
        let target = Socks5Target::Ip(addr.ip());
        if !targets.contains(&target) {
            targets.push(target);
        }
    }
    ensure!(
        !targets.is_empty(),
        "SOCKS5 destination resolved to no addresses"
    );
    connect_socks5_targets(proxy, &targets, port).await
}

async fn connect_socks5_targets(
    proxy: &Intercept,
    targets: &[Socks5Target<'_>],
    port: u16,
) -> Result<Transport> {
    let proxy_host = strip_brackets(
        proxy
            .uri()
            .host()
            .ok_or_else(|| anyhow!("missing SOCKS5 proxy host"))?,
    );
    let proxy_port = proxy.uri().port_u16().unwrap_or(1080);
    let auth = proxy.raw_auth();
    if let Some((user, pass)) = auth {
        ensure!(
            !user.is_empty() && user.len() <= 255 && !pass.is_empty() && pass.len() <= 255,
            "SOCKS5 credentials must be 1..=255 bytes per RFC 1929"
        );
    }

    let mut last_error = None;
    for &target in targets {
        match connect_socks5_once(proxy_host, proxy_port, auth, target, port).await {
            Ok(transport) => return Ok(transport),
            Err(Socks5AttemptError::Fatal(error)) => return Err(error),
            Err(Socks5AttemptError::Target(error)) => last_error = Some(error),
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow!("no SOCKS5 destination targets")))
}

async fn connect_socks5_once(
    proxy_host: &str,
    proxy_port: u16,
    auth: Option<(&str, &str)>,
    target: Socks5Target<'_>,
    port: u16,
) -> std::result::Result<Transport, Socks5AttemptError> {
    const VER: u8 = 0x05;
    const METHOD_NO_AUTH: u8 = 0x00;
    const METHOD_USER_PASS: u8 = 0x02;
    const METHOD_NO_ACCEPTABLE: u8 = 0xff;
    const CMD_CONNECT: u8 = 0x01;
    const ATYP_IPV4: u8 = 0x01;
    const ATYP_DOMAIN: u8 = 0x03;
    const ATYP_IPV6: u8 = 0x04;
    const REP_RULESET_DENIED: u8 = 0x02;

    let mut stream = TcpStream::connect((proxy_host, proxy_port))
        .await
        .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
    stream
        .set_nodelay(true)
        .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;

    // RFC 1928 §3: method greeting.
    let greeting: &[u8] = if auth.is_some() {
        &[VER, 2, METHOD_NO_AUTH, METHOD_USER_PASS]
    } else {
        &[VER, 1, METHOD_NO_AUTH]
    };
    stream
        .write_all(greeting)
        .await
        .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
    let mut selection = [0u8; 2];
    stream
        .read_exact(&mut selection)
        .await
        .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
    if selection[0] != VER {
        return Err(Socks5AttemptError::Fatal(anyhow!(
            "invalid SOCKS5 greeting version"
        )));
    }
    match selection[1] {
        METHOD_NO_AUTH => {}
        METHOD_USER_PASS => {
            let (user, pass) = auth.ok_or_else(|| {
                Socks5AttemptError::Fatal(anyhow!(
                    "SOCKS5 proxy requested authentication without credentials"
                ))
            })?;
            // RFC 1929 §2: username/password subnegotiation.
            let mut req = Vec::with_capacity(3 + user.len() + pass.len());
            req.push(0x01);
            req.push(user.len() as u8);
            req.extend_from_slice(user.as_bytes());
            req.push(pass.len() as u8);
            req.extend_from_slice(pass.as_bytes());
            stream
                .write_all(&req)
                .await
                .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
            let mut reply = [0u8; 2];
            stream
                .read_exact(&mut reply)
                .await
                .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
            if reply[0] != 0x01 {
                return Err(Socks5AttemptError::Fatal(anyhow!(
                    "invalid SOCKS5 auth response version"
                )));
            }
            if reply[1] != 0x00 {
                return Err(Socks5AttemptError::Fatal(anyhow!(
                    "SOCKS5 authentication rejected"
                )));
            }
        }
        METHOD_NO_ACCEPTABLE => {
            return Err(Socks5AttemptError::Fatal(anyhow!(
                "SOCKS5 proxy rejected authentication methods"
            )));
        }
        other => {
            return Err(Socks5AttemptError::Fatal(anyhow!(
                "unsupported SOCKS5 authentication method: 0x{other:02x}"
            )));
        }
    }

    // RFC 1928 §4: CONNECT request.
    let mut connect = Vec::with_capacity(24);
    connect.extend_from_slice(&[VER, CMD_CONNECT, 0x00]);
    match target {
        Socks5Target::Ip(std::net::IpAddr::V4(v4)) => {
            connect.push(ATYP_IPV4);
            connect.extend_from_slice(&v4.octets());
        }
        Socks5Target::Ip(std::net::IpAddr::V6(v6)) => {
            connect.push(ATYP_IPV6);
            connect.extend_from_slice(&v6.octets());
        }
        Socks5Target::Domain(domain) => {
            connect.push(ATYP_DOMAIN);
            connect.push(domain.len() as u8);
            connect.extend_from_slice(domain.as_bytes());
        }
    }
    connect.extend_from_slice(&port.to_be_bytes());
    stream
        .write_all(&connect)
        .await
        .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;

    // RFC 1928 §6: CONNECT reply.
    let mut head = [0u8; 4];
    stream
        .read_exact(&mut head)
        .await
        .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
    if head[0] != VER {
        return Err(Socks5AttemptError::Fatal(anyhow!(
            "invalid SOCKS5 reply version"
        )));
    }
    if head[2] != 0x00 {
        return Err(Socks5AttemptError::Fatal(anyhow!(
            "invalid SOCKS5 reply reserved byte"
        )));
    }
    if head[1] != 0x00 {
        let error = anyhow!("SOCKS5 CONNECT failed with reply code 0x{:02x}", head[1]);
        return Err(if head[1] == REP_RULESET_DENIED {
            Socks5AttemptError::Fatal(error)
        } else {
            Socks5AttemptError::Target(error)
        });
    }
    let mut discard = [0u8; 257];
    match head[3] {
        ATYP_IPV4 => {
            stream
                .read_exact(&mut discard[..6])
                .await
                .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
        }
        ATYP_IPV6 => {
            stream
                .read_exact(&mut discard[..18])
                .await
                .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
        }
        ATYP_DOMAIN => {
            let len = usize::from(
                stream
                    .read_u8()
                    .await
                    .map_err(|e| Socks5AttemptError::Fatal(e.into()))?,
            );
            stream
                .read_exact(&mut discard[..len + 2])
                .await
                .map_err(|e| Socks5AttemptError::Fatal(e.into()))?;
        }
        other => {
            return Err(Socks5AttemptError::Fatal(anyhow!(
                "invalid SOCKS5 reply address type: 0x{other:02x}"
            )));
        }
    }

    Ok(TokioIo::new(MaybeHttpsStream::Http(TokioIo::new(stream))))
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
        let mut dial = Signaling::with_matcher(
            &url,
            Some(&matcher),
            Some(Connector::Rustls(Arc::new(target_trust))),
        )?;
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
                let _socket = dial.connect(request, WebSocketConfig::default()).await?;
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

    #[test]
    fn unsupported_proxy_scheme_reaches_the_signaling_owner() -> Result<()> {
        let matcher = Matcher::builder().https("socks4://localhost:1080").build();
        let url = url::Url::parse("wss://signal.invalid/channel")?;
        let result = Signaling::with_matcher(&url, Some(&matcher), None);
        assert_eq!(result.err().unwrap().to_string(), "unsupported signaling proxy scheme");
        Ok(())
    }

    #[tokio::test]
    async fn wss_over_socks5h_supports_no_auth_and_percent_encoded_credentials() -> Result<()> {
        for credentials in [
            None,
            Some(("alice%40corp", "s3c%20ret", "alice@corp", "s3c ret")),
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
            let mut dial = Signaling::with_matcher(
                &url,
                Some(&matcher),
                Some(Connector::Rustls(Arc::new(target_trust))),
            )?;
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
                    assert_eq!(methods, [0x00, 0x02]);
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
                    let _socket = dial.connect(request, WebSocketConfig::default()).await?;
                    Result::<()>::Ok(())
                };
                tokio::try_join!(client, target_task, proxy_task)
            })
            .await??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn socks5_supports_ipv6_proxy_ipv6_target_dual_stack_fallback_and_rfc1929_bounds() -> Result<()> {
        // 1. Empty RFC 1929 username or password fails before touching the proxy socket.
        let proxy_v4 = TcpListener::bind("127.0.0.1:0").await?;
        for bad_url in [
            format!("socks5://alice@{}", proxy_v4.local_addr()?),
            format!("socks5://:secret@{}", proxy_v4.local_addr()?),
        ] {
            let matcher = Matcher::builder().https(bad_url).build();
            let intercept = matcher
                .intercept(&Uri::from_static("https://signal.invalid:443/"))
                .unwrap();
            let err = connect_socks5_targets(
                &intercept,
                &[Socks5Target::Ip(std::net::Ipv4Addr::LOCALHOST.into())],
                443,
            )
            .await
            .err()
            .expect("empty RFC 1929 credentials must fail");
            assert!(err.to_string().contains("RFC 1929"));
        }
        assert!(timeout(Duration::from_millis(25), proxy_v4.accept()).await.is_err());

        // 2. Dual-stack socks5:// retries next resolved IP when proxy rejects the first (e.g. IPv6 on IPv4-only proxy).
        let target_v4 = TcpListener::bind("127.0.0.1:0").await?;
        let target_v4_port = target_v4.local_addr()?.port();
        let fallback_matcher = Matcher::builder()
            .https(format!("socks5://{}", proxy_v4.local_addr()?))
            .build();
        let fallback_intercept = fallback_matcher
            .intercept(&Uri::from_static("https://signal.invalid:443/"))
            .unwrap();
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
            let mut upstream = TcpStream::connect(("127.0.0.1", target_v4_port)).await?;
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
            let mut stream = connect_socks5_targets(
                &fallback_intercept,
                &[
                    Socks5Target::Ip(std::net::Ipv6Addr::LOCALHOST.into()),
                    Socks5Target::Ip(std::net::Ipv4Addr::LOCALHOST.into()),
                ],
                target_v4_port,
            )
            .await?;
            stream.write_u8(42).await?;
            assert_eq!(stream.read_u8().await?, 99);
            Result::<()>::Ok(())
        };
        timeout(Duration::from_secs(5), async {
            tokio::try_join!(fallback_client, fallback_proxy, fallback_server)
        })
        .await??;

        // 3. IPv6 proxy ([::1]:port) + IPv6 destination (ATYP_IPV6 in request & reply).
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
                assert_eq!(u16::from_be_bytes([req[20], req[21]]), target_v6_addr.port());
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
                let mut stream = connect_socks5(&intercept_v6, &destination_v6, false).await?;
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
            let mut greet = [0u8; 4];
            sock.read_exact(&mut greet).await?;
            assert_eq!(greet, [0x05, 0x02, 0x00, 0x02]);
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
        let mut dial = Signaling::with_matcher(&url, Some(&matcher), None)?;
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
            tokio::join!(dial.connect(request, WebSocketConfig::default()), reject)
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
