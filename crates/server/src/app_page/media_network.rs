//! One selected video sets the address scope for every file, playlist and redirect.
use super::request_failure;
use anyhow::{bail, Result};
use hyper_util::client::proxy::matcher::{Intercept, Matcher};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use std::{
    io,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::OnceCell;
use url::{Host, Url};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Network {
    Public,
    Private,
    Local,
}

impl Network {
    fn permits(self, target: Network) -> bool {
        match self {
            Self::Public => target == Self::Public,
            Self::Private => target != Self::Local,
            Self::Local => true,
        }
    }
}

fn check_destination(allowed: bool) -> Result<()> {
    if !allowed {
        log::warn!(target: "piik.app", "Watch media rejected: reason=address_scope");
        bail!("watch_media_unavailable");
    }
    Ok(())
}

fn network(ip: IpAddr) -> Network {
    let ip = ip.to_canonical();
    if ip.is_loopback() || ip.is_multicast() || ip.is_unspecified() {
        return Network::Local;
    }
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            if a == 0 || a >= 240 || v4.is_link_local() {
                Network::Local
            } else if v4.is_private() || (a == 100 && (64..128).contains(&b)) {
                Network::Private
            } else {
                // System tunnels can map remote names into the benchmark range.
                Network::Public
            }
        }
        IpAddr::V6(v6) if v6.is_unicast_link_local() => Network::Local,
        IpAddr::V6(v6) if v6.is_unique_local() => Network::Private,
        IpAddr::V6(_) => Network::Public,
    }
}

fn literal(url: &Url) -> Option<Network> {
    match url.host()? {
        Host::Ipv4(ip) => Some(network(ip.into())),
        Host::Ipv6(ip) => Some(network(ip.into())),
        Host::Domain(_) => piik_native::proxy::is_loopback(url).then_some(Network::Local),
    }
}

struct Scope {
    root: Option<String>,
    network: Mutex<Option<Network>>,
}

impl Scope {
    fn new(root: &Url) -> Self {
        let selected = literal(root);
        Self {
            root: root
                .domain()
                .filter(|_| selected.is_none())
                .map(str::to_owned),
            network: Mutex::new(selected),
        }
    }

    // Resolve both families for a home server with split DNS. The address
    // that actually answered the first request decides, before any redirect.
    // One public answer from the selected host makes the source public for good:
    // a name may reach a private server that redirects, then a public one.
    // A proxy address is never evidence of a private media source.
    fn accept(&self, target: &Url, remote: Option<SocketAddr>) -> Result<()> {
        let peer = remote.map(|addr| network(addr.ip()));
        let mut scope = self.network.lock().unwrap();
        if self.root.is_some() && self.root.as_deref() == target.domain() {
            let answer = peer.unwrap_or(Network::Public);
            if scope.is_none() || answer == Network::Public {
                *scope = Some(answer);
            }
        }
        check_destination(
            peer.is_none_or(|address| scope.unwrap_or(Network::Public).permits(address)),
        )
    }

    fn permits(&self, target: Network) -> bool {
        self.network
            .lock()
            .unwrap()
            .unwrap_or(Network::Public)
            .permits(target)
    }

    fn filter(&self, name: &str, mut addrs: Vec<SocketAddr>) -> io::Result<Addrs> {
        let scope = self.network.lock().unwrap().unwrap_or_else(|| {
            if self.root.as_deref() == Some(name) {
                Network::Private
            } else {
                Network::Public
            }
        });
        addrs.retain(|address| scope.permits(network(address.ip())));
        if addrs.is_empty() {
            log::warn!(target: "piik.app", "Watch media rejected: reason=no_permitted_address");
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(Box::new(addrs.into_iter()))
    }
}

struct MediaDns(Arc<Scope>);

impl Resolve for MediaDns {
    fn resolve(&self, name: Name) -> Resolving {
        let scope = self.0.clone();
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            Ok(scope.filter(name.as_str(), addrs)?)
        })
    }
}

pub(super) struct MediaClients {
    scope: Arc<Scope>,
    routes: Matcher,
    direct: OnceCell<reqwest::Client>,
    http_proxy: OnceCell<reqwest::Client>,
    https_proxy: OnceCell<reqwest::Client>,
}

// Use the same system proxy decision for the transport and the response.
// Each scheme has one proxy in the matcher. Exceptions use the direct client.
fn selected_proxy(target: &Intercept) -> Result<reqwest::Proxy> {
    let mut proxy = reqwest::Proxy::all(target.uri().to_string()).map_err(request_failure)?;
    if let Some(header) = target.basic_auth() {
        proxy = proxy.custom_http_auth(header.clone());
    } else if let Some((user, password)) = target.raw_auth() {
        proxy = proxy.basic_auth(user, password);
    }
    Ok(proxy)
}

impl MediaClients {
    pub(super) fn new(root: &Url) -> Self {
        Self {
            scope: Arc::new(Scope::new(root)),
            routes: Matcher::from_system(),
            direct: OnceCell::new(),
            http_proxy: OnceCell::new(),
            https_proxy: OnceCell::new(),
        }
    }

    pub(super) async fn get(&self, target: &Url) -> Result<(reqwest::RequestBuilder, Route)> {
        check_destination(literal(target).is_none_or(|network| self.scope.permits(network)))?;
        let proxy = if piik_native::proxy::is_loopback(target) {
            None
        } else {
            self.routes.intercept(&target.as_str().parse()?)
        };
        let (slot, route) = match (&proxy, target.scheme()) {
            (None, _) => (&self.direct, Route::Direct),
            (Some(_), "https") => (&self.https_proxy, Route::Proxy),
            (Some(_), _) => (&self.http_proxy, Route::Proxy),
        };
        let client = slot
            .get_or_try_init(|| async {
                let builder = reqwest::Client::builder().no_proxy();
                let builder = if let Some(proxy) = proxy {
                    builder.proxy(selected_proxy(&proxy)?)
                } else {
                    builder.dns_resolver(MediaDns(self.scope.clone()))
                };
                builder
                    .redirect(reqwest::redirect::Policy::none())
                    .referer(false)
                    .connect_timeout(Duration::from_secs(15))
                    .read_timeout(Duration::from_secs(30))
                    .build()
                    .map_err(request_failure)
            })
            .await?;
        Ok((client.get(target.clone()), route))
    }

    pub(super) fn accept(&self, response: &reqwest::Response, route: Route) -> Result<()> {
        let peer = match route {
            Route::Proxy => None,
            Route::Direct => Some(
                response
                    .remote_addr()
                    .ok_or_else(|| anyhow::anyhow!("watch_media_unavailable"))?,
            ),
        };
        self.scope.accept(response.url(), peer)
    }
}

pub(super) enum Route {
    Direct,
    Proxy,
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::ensure;

    #[test]
    fn the_actual_media_peer_sets_the_initial_scope() {
        let root = Url::parse("https://media.example/").unwrap();
        let external = "[2001:db8::1]:443".parse().unwrap();
        let home = "192.168.0.2:443".parse().unwrap();
        let local = "[::ffff:127.0.0.1]:443".parse().unwrap();
        for (peer, allow_home) in [(Some(external), false), (Some(home), true), (None, false)] {
            let scope = Scope::new(&root);
            assert!(scope.filter("child.example", vec![home]).is_err());
            let initial = scope
                .filter("media.example", vec![external, home, local])
                .unwrap();
            assert_eq!(initial.collect::<Vec<_>>(), [external, home]);
            scope.accept(&root, peer).unwrap();
            assert_eq!(
                scope.filter("media.example", vec![home]).is_ok(),
                allow_home
            );
            assert_eq!(
                scope.filter("child.example", vec![home]).is_ok(),
                allow_home
            );
            assert_eq!(scope.accept(&root, Some(home)).is_ok(), allow_home);
            assert!(scope.filter("child.example", vec![local]).is_err());
            assert!(scope.accept(&root, Some(local)).is_err());
        }
    }

    #[test]
    fn a_public_answer_from_the_selected_host_ends_a_private_scope() {
        // The same name first reaches a home server that redirects to https, then a public server.
        let root = Url::parse("https://media.example/").unwrap();
        let external = "[2001:db8::1]:443".parse().unwrap();
        let home = "192.168.0.2:443".parse().unwrap();
        let scope = Scope::new(&root);
        scope.accept(&root, Some(home)).unwrap();
        scope.accept(&root, Some(external)).unwrap();
        assert!(scope.filter("child.example", vec![home]).is_err());
        assert!(!scope.permits(network(home.ip())));
        let late = scope.accept(&root, Some(home)).unwrap_err();
        assert_eq!(late.to_string(), "watch_media_unavailable");
        assert!(scope.filter("media.example", vec![home]).is_err());
        assert!(scope.filter("media.example", vec![external]).is_ok());
    }

    #[test]
    fn a_public_cdn_does_not_change_the_selected_home_servers_scope() {
        let home = "192.168.0.2:443".parse().unwrap();
        let cdn = Url::parse("https://cdn.example/").unwrap();
        for root in ["https://media.example/", "https://192.168.0.2/"] {
            let root = Url::parse(root).unwrap();
            let scope = Scope::new(&root);
            scope.accept(&root, Some(home)).unwrap();
            scope
                .accept(&cdn, Some("[2001:db8::1]:443".parse().unwrap()))
                .unwrap();
            assert!(scope.filter("child.example", vec![home]).is_ok());
        }
    }

    #[tokio::test]
    async fn the_selected_proxy_remains_the_transport_for_the_reader() -> Result<()> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let _ = rustls::crypto::ring::default_provider().install_default();
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let target = Url::parse("http://media.invalid/segment")?;
        let mut clients = MediaClients::new(&target);
        clients.routes = Matcher::builder()
            .http(format!("http://{}", proxy.local_addr()?))
            .build();
        let serve = async {
            let (mut socket, _) = proxy.accept().await?;
            let mut buf = Vec::new();
            while !buf.ends_with(b"\r\n\r\n") {
                ensure!(buf.len() < 4096);
                buf.push(socket.read_u8().await?);
            }
            assert!(buf.starts_with(b"GET http://media.invalid/segment HTTP/1.1\r\n"));
            socket
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .await?;
            Result::<()>::Ok(())
        };
        let fetch = async {
            let (request, route) = clients.get(&target).await?;
            let response = request.send().await?;
            assert_eq!(response.status(), 204);
            clients.accept(&response, route)
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            tokio::try_join!(serve, fetch)
        })
        .await??;
        Ok(())
    }

    #[test]
    fn local_names_and_mapped_ips_match_literal_destinations() {
        for address in [
            "127.0.0.1",
            "[::1]",
            "[::ffff:127.0.0.1]",
            "localhost.",
            "media.localhost",
            "169.254.1.1",
            "[fe80::1]",
        ] {
            assert_eq!(
                literal(&Url::parse(&format!("http://{address}/")).unwrap()),
                Some(Network::Local)
            );
        }
        for address in [
            "192.168.1.2",
            "100.64.0.1",
            "[::ffff:10.0.0.2]",
            "[fd00::1]",
        ] {
            assert_eq!(
                literal(&Url::parse(&format!("https://{address}/")).unwrap()),
                Some(Network::Private)
            );
        }
        assert_eq!(network("198.18.1.1".parse().unwrap()), Network::Public);
    }
}
