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
use tokio::net::TcpStream;
use tokio_tungstenite::{
    client_async_tls_with_config,
    tungstenite::{handshake::client::Request, http::Uri, protocol::WebSocketConfig},
    Connector, MaybeTlsStream, WebSocketStream,
};
use tower_service::Service;

type Transport = TokioIo<MaybeHttpsStream<TokioIo<TcpStream>>>;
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
                matches!(proxy.uri().scheme_str(), Some("http" | "https")),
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
                let scheme = proxy.uri().scheme_str();
                let mut tcp = HttpConnector::new();
                tcp.set_nodelay(true);
                tcp.enforce_http(scheme == Some("http"));
                let transport = if scheme == Some("https") {
                    if self.proxy_tls.is_none() {
                        self.proxy_tls = Some(platform_tls().await?);
                    }
                    let connector = HttpsConnectorBuilder::new()
                        .with_tls_config(self.proxy_tls.as_ref().unwrap().clone())
                        .https_only()
                        .enable_http1()
                        .wrap_connector(tcp);
                    tunnel(proxy, connector, &self.destination).await?
                } else {
                    MaybeHttpsStream::Http(tunnel(proxy, tcp, &self.destination).await?)
                };
                TokioIo::new(transport)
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

pub(crate) async fn platform_tls() -> Result<rustls::ClientConfig> {
    tokio::task::spawn_blocking(|| {
        let builder = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()?;
        #[cfg(target_os = "android")]
        let builder = {
            use rustls_platform_verifier::BuilderVerifierExt;
            builder.with_platform_verifier()?
        };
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        time::{timeout, Duration},
    };
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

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

    #[test]
    fn unsupported_proxy_scheme_reaches_the_signaling_owner() -> Result<()> {
        let matcher = Matcher::builder().https("socks5://localhost:1080").build();
        let url = url::Url::parse("wss://signal.invalid/channel")?;
        let result = Signaling::with_matcher(&url, Some(&matcher), None);
        assert_eq!(result.err().unwrap().to_string(), "unsupported signaling proxy scheme");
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
