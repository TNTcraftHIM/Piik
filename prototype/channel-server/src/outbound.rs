/// Apply the process/system proxy matcher to ordinary destinations.
pub fn client(target: &url::Url) -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder();
    if piik_channel_native::proxy::is_loopback(target) {
        builder.no_proxy()
    } else {
        builder
    }
}

// Reqwest shares its custom certificate verifier with HTTPS proxy handshakes.
// If both peers have the same host, this verifier cannot distinguish them.
pub(crate) fn https_proxy_shares_host(target: &url::Url) -> bool {
    use hyper_util::client::proxy::matcher::Matcher;
    if piik_channel_native::proxy::is_loopback(target) {
        return false;
    }
    target
        .as_str()
        .parse::<axum::http::Uri>()
        .ok()
        .and_then(|uri| Matcher::from_system().intercept(&uri))
        .is_some_and(|proxy| {
            proxy.uri().scheme_str() == Some("https")
                && proxy
                    .uri()
                    .host()
                    .zip(target.host_str())
                    .is_some_and(|(proxy, target)| same_tls_host(proxy, target))
        })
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
    use super::same_tls_host;

    #[test]
    fn proxy_comparison_uses_tls_host_identity() {
        assert!(same_tls_host("SAME.example", "same.example"));
        assert!(same_tls_host("[0:0:0:0:0:0:0:1]", "[::1]"));
        assert!(!same_tls_host("other.example", "same.example"));
    }
}
