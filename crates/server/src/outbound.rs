/// Apply the process/system proxy matcher to ordinary destinations.
pub fn client(target: &url::Url) -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder();
    if piik_native::proxy::is_loopback(target) {
        builder.no_proxy()
    } else {
        builder
    }
}

// Reqwest shares its custom certificate verifier with HTTPS proxy handshakes.
// If both peers have the same host, this verifier cannot distinguish them.
// Inspect once so direct targets skip a second system-proxy lookup when building a client.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum TargetProxy {
    Direct,
    System { shares_https_host: bool },
}

pub(crate) fn inspect_proxy(target: &url::Url) -> TargetProxy {
    use hyper_util::client::proxy::matcher::Matcher;
    if piik_native::proxy::is_loopback(target) {
        return TargetProxy::Direct;
    }
    let Some(proxy) = target
        .as_str()
        .parse::<axum::http::Uri>()
        .ok()
        .and_then(|uri| Matcher::from_system().intercept(&uri))
    else {
        return TargetProxy::Direct;
    };
    let shares_https_host = proxy.uri().scheme_str() == Some("https")
        && proxy
            .uri()
            .host()
            .zip(target.host_str())
            .is_some_and(|(proxy, target)| same_tls_host(proxy, target));
    TargetProxy::System { shares_https_host }
}

fn same_tls_host(proxy: &str, target: &str) -> bool {
    use rustls::pki_types::ServerName;
    ServerName::try_from(proxy.trim_matches(['[', ']']))
        .ok()
        .zip(ServerName::try_from(target.trim_matches(['[', ']'])).ok())
        .is_some_and(|(proxy, target)| proxy == target)
}

#[cfg(test)]
mod tests {
    use super::{client, same_tls_host};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn proxy_comparison_uses_tls_host_identity() {
        assert!(same_tls_host("SAME.example", "same.example"));
        assert!(same_tls_host("[0:0:0:0:0:0:0:1]", "[::1]"));
        assert!(!same_tls_host("other.example", "same.example"));
    }

    async fn serve_single_https(listener: TcpListener, acceptor: tokio_rustls::TlsAcceptor) {
        while let Ok((stream, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(stream).await else {
                    return;
                };
                let mut req = Vec::new();
                while !req.ends_with(b"\r\n\r\n") && req.len() < 4096 {
                    let Ok(byte) = tls.read_u8().await else { return };
                    req.push(byte);
                }
                let _ = tls
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    .await;
                let _ = tls.shutdown().await;
            });
        }
    }

    async fn serve_socks5(
        listener: TcpListener,
        good_origin: std::net::SocketAddr,
        wrong_origin: std::net::SocketAddr,
        hits: Arc<AtomicUsize>,
    ) {
        while let Ok((mut client_stream, _)) = listener.accept().await {
            let hits = hits.clone();
            tokio::spawn(async move {
                hits.fetch_add(1, Ordering::SeqCst);
                let mut head = [0u8; 2];
                if client_stream.read_exact(&mut head).await.is_err() || head[0] != 5 {
                    return;
                }
                let mut methods = vec![0u8; head[1] as usize];
                if client_stream.read_exact(&mut methods).await.is_err() || !methods.contains(&0x02) {
                    return;
                }
                if client_stream.write_all(&[5, 0x02]).await.is_err() {
                    return;
                }
                let mut auth_ver = [0u8; 2];
                if client_stream.read_exact(&mut auth_ver).await.is_err() || auth_ver[0] != 1 {
                    return;
                }
                let mut user = vec![0u8; auth_ver[1] as usize];
                if client_stream.read_exact(&mut user).await.is_err() {
                    return;
                }
                let Ok(plen) = client_stream.read_u8().await else { return };
                let mut pass = vec![0u8; plen as usize];
                if client_stream.read_exact(&mut pass).await.is_err() {
                    return;
                }
                if user != b"proxy-user" || pass != b"proxy-pass" {
                    let _ = client_stream.write_all(&[1, 1]).await;
                    return;
                }
                if client_stream.write_all(&[1, 0]).await.is_err() {
                    return;
                }
                let mut req = [0u8; 4];
                if client_stream.read_exact(&mut req).await.is_err()
                    || req[0] != 5
                    || req[1] != 1
                    || req[3] != 3
                {
                    return;
                }
                let Ok(dlen) = client_stream.read_u8().await else { return };
                let mut domain = vec![0u8; dlen as usize];
                if client_stream.read_exact(&mut domain).await.is_err() {
                    return;
                }
                let Ok(port) = client_stream.read_u16().await else { return };
                if domain != b"target.example" {
                    let _ = client_stream.write_all(&[5, 4, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                    return;
                }
                let target = match port {
                    443 => good_origin,
                    8443 => wrong_origin,
                    _ => return,
                };
                let Ok(mut upstream) = tokio::net::TcpStream::connect(target).await else {
                    return;
                };
                if client_stream
                    .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0])
                    .await
                    .is_err()
                {
                    return;
                }
                let _ = tokio::io::copy_bidirectional(&mut client_stream, &mut upstream).await;
            });
        }
    }

    #[tokio::test]
    async fn outbound_client_uses_socks5h_proxy_verifies_target_tls_and_bypasses_loopback() {
        if let Ok(ca_hex) = std::env::var("PIIK_TEST_SOCKS_CA_HEX") {
            let _ = rustls::crypto::ring::default_provider().install_default();
            let ca_der: Vec<u8> = (0..ca_hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&ca_hex[i..i + 2], 16).unwrap())
                .collect();
            let direct_url = std::env::var("PIIK_TEST_SOCKS_DIRECT_URL").unwrap();
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let mut roots = rustls::RootCertStore::empty();
            roots.add(rustls::pki_types::CertificateDer::from(ca_der)).unwrap();
            let mut tls = rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(roots)
                .with_no_client_auth();
            tls.alpn_protocols = vec![b"http/1.1".to_vec()];

            let good = url::Url::parse("https://target.example:443/healthz").unwrap();
            let response = client(&good)
                .tls_backend_preconfigured(tls.clone())
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
                .get(good)
                .send()
                .await
                .expect("HTTPS request should succeed through ALL_PROXY socks5h");
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            assert_eq!(response.text().await.unwrap(), "ok");

            let wrong = url::Url::parse("https://target.example:8443/healthz").unwrap();
            let mismatch = client(&wrong)
                .tls_backend_preconfigured(tls)
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
                .get(wrong)
                .send()
                .await;
            assert!(
                mismatch.is_err(),
                "mismatched target certificate behind SOCKS5 proxy must fail TLS verification"
            );

            let loopback = url::Url::parse(&direct_url).unwrap();
            let direct = client(&loopback)
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
                .get(loopback)
                .send()
                .await
                .expect("loopback target should bypass configured SOCKS5 proxy");
            assert_eq!(direct.status(), reqwest::StatusCode::OK);
            assert_eq!(direct.text().await.unwrap(), "direct");
            return;
        }

        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca_key = rcgen::KeyPair::generate().unwrap();
        let ca_cert = ca_params.self_signed(&ca_key).unwrap();
        let issuer = rcgen::Issuer::from_params(&ca_params, &ca_key);
        let make_acceptor = |dns: &str| {
            let key = rcgen::KeyPair::generate().unwrap();
            let cert = rcgen::CertificateParams::new(vec![dns.to_owned()])
                .unwrap()
                .signed_by(&key, &issuer)
                .unwrap();
            let key_der = rustls::pki_types::PrivateKeyDer::try_from(key.serialize_der()).unwrap();
            let mut server = rustls::ServerConfig::builder_with_provider(provider.clone())
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert.der().clone()], key_der)
                .unwrap();
            server.alpn_protocols = vec![b"http/1.1".to_vec()];
            tokio_rustls::TlsAcceptor::from(Arc::new(server))
        };
        let good_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let good_addr = good_listener.local_addr().unwrap();
        let good_task = tokio::spawn(serve_single_https(good_listener, make_acceptor("target.example")));

        let wrong_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let wrong_addr = wrong_listener.local_addr().unwrap();
        let wrong_task = tokio::spawn(serve_single_https(wrong_listener, make_acceptor("wrong.example")));

        let loopback_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let loopback_url = format!("http://{}/healthz", loopback_listener.local_addr().unwrap());
        let loopback_task = tokio::spawn(async move {
            let (mut socket, _) = loopback_listener.accept().await.unwrap();
            let mut req = Vec::new();
            while !req.ends_with(b"\r\n\r\n") && req.len() < 4096 {
                req.push(socket.read_u8().await.unwrap());
            }
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndirect")
                .await
                .unwrap();
        });

        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_url = format!("socks5h://proxy-user:proxy-pass@{}", proxy_listener.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let proxy_task = tokio::spawn(serve_socks5(proxy_listener, good_addr, wrong_addr, hits.clone()));

        let ca_hex: String = ca_cert.der().iter().map(|b| format!("{b:02x}")).collect();
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        for key in [
            "http_proxy", "https_proxy", "all_proxy", "no_proxy",
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "REQUEST_METHOD",
        ] {
            command.env_remove(key);
        }
        command
            .arg("outbound::tests::outbound_client_uses_socks5h_proxy_verifies_target_tls_and_bypasses_loopback")
            .arg("--exact")
            .arg("--nocapture")
            .env("ALL_PROXY", &proxy_url)
            .env("PIIK_TEST_SOCKS_CA_HEX", &ca_hex)
            .env("PIIK_TEST_SOCKS_DIRECT_URL", &loopback_url);
        let output = tokio::task::spawn_blocking(move || command.output())
            .await
            .unwrap()
            .unwrap();
        proxy_task.abort();
        good_task.abort();
        wrong_task.abort();
        loopback_task.abort();
        assert!(
            output.status.success(),
            "socks5h HTTP child failed:\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            2,
            "proxy must handle exactly the two remote HTTPS targets and never loopback"
        );
    }
}
