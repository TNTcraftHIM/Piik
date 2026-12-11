//! Optional self-hosted dual-port RFC 5780 STUN observer for `piik-server`.
//!
//! Stateless and zero-logging: binds two UDP ports on one IPv4 address, answers
//! standard Binding requests with `OTHER-ADDRESS` pointing to the sibling port,
//! and answers `CHANGE-REQUEST(from_other_port)` from that sibling port so
//! peers can measure NAT filtering (ADF vs APDF) and same-IP dual-port mapping
//! without any central infrastructure.
use anyhow::{bail, ensure, Context, Result};
use piik_nat::stun;
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{net::UdpSocket, task::JoinHandle};

pub const DEFAULT_RATE_LIMIT_PER_SEC: f64 = 30.0;
pub const DEFAULT_RATE_LIMIT_BURST: f64 = 60.0;
const MAX_RATE_LIMIT_ENTRIES: usize = 4096;
const RATE_LIMIT_STALE_AFTER: Duration = Duration::from_secs(60);

struct Bucket {
    tokens: f64,
    last: Instant,
}

struct RateLimiter {
    rate_per_sec: f64,
    burst: f64,
    buckets: HashMap<Ipv4Addr, Bucket>,
}

impl RateLimiter {
    fn new(rate_per_sec: f64, burst: f64) -> Self {
        Self {
            rate_per_sec,
            burst,
            buckets: HashMap::new(),
        }
    }

    fn allow(&mut self, ip: Ipv4Addr, now: Instant) -> bool {
        if let Some(bucket) = self.buckets.get_mut(&ip) {
            let elapsed = now.saturating_duration_since(bucket.last).as_secs_f64();
            bucket.tokens = (bucket.tokens + elapsed * self.rate_per_sec).min(self.burst);
            bucket.last = now;
            if bucket.tokens >= 1.0 {
                bucket.tokens -= 1.0;
                return true;
            }
            return false;
        }
        if self.buckets.len() >= MAX_RATE_LIMIT_ENTRIES {
            self.buckets
                .retain(|_, b| now.saturating_duration_since(b.last) < RATE_LIMIT_STALE_AFTER);
            if self.buckets.len() >= MAX_RATE_LIMIT_ENTRIES {
                if let Some((&oldest, _)) = self.buckets.iter().min_by_key(|(_, b)| b.last) {
                    self.buckets.remove(&oldest);
                }
            }
        }
        if self.burst < 1.0 {
            return false;
        }
        self.buckets.insert(
            ip,
            Bucket {
                tokens: self.burst - 1.0,
                last: now,
            },
        );
        true
    }
}

/// Parse `PIIK_STUN_OBSERVER_PORTS=port1,port2` into two distinct nonzero UDP ports.
pub fn parse_ports(raw: &str) -> Result<(u16, u16)> {
    let mut parts = raw.split(',').map(str::trim);
    let (Some(first), Some(second), None) = (parts.next(), parts.next(), parts.next()) else {
        bail!("PIIK_STUN_OBSERVER_PORTS must be two comma-separated ports (port1,port2)");
    };
    let port1: u16 = first
        .parse()
        .context("Invalid primary port in PIIK_STUN_OBSERVER_PORTS")?;
    let port2: u16 = second
        .parse()
        .context("Invalid secondary port in PIIK_STUN_OBSERVER_PORTS")?;
    ensure!(
        port1 != 0 && port2 != 0 && port1 != port2,
        "PIIK_STUN_OBSERVER_PORTS must specify two distinct nonzero ports"
    );
    Ok((port1, port2))
}

/// Derive the self-hosted `stun:<host>:<port1>` URL advertised to clients.
pub fn public_stun_url(
    origin: &str,
    invitation_origin: Option<&str>,
    advertised: Option<SocketAddr>,
    primary_port: u16,
) -> Option<String> {
    if let Some(SocketAddr::V4(v4)) = advertised {
        if !v4.ip().is_unspecified() {
            return Some(format!("stun:{}:{primary_port}", v4.ip()));
        }
    }
    let source = invitation_origin
        .and_then(|value| url::Url::parse(value).ok())
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .or_else(|| {
            url::Url::parse(origin)
                .ok()
                .filter(|url| matches!(url.scheme(), "http" | "https"))
        })?;
    match source.host()? {
        url::Host::Ipv6(_) => None,
        url::Host::Ipv4(ip) if ip.is_unspecified() => None,
        url::Host::Ipv4(ip) => Some(format!("stun:{ip}:{primary_port}")),
        url::Host::Domain(host) => Some(format!("stun:{host}:{primary_port}")),
    }
}

/// Prepend the self-hosted STUN observer ahead of existing public ICE servers.
pub fn prepend_ice_server(ice_servers: &mut Vec<serde_json::Value>, stun_url: String) {
    let already_present = ice_servers.iter().any(|entry| {
        entry.get("urls").is_some_and(|urls| match urls {
            serde_json::Value::String(url) => url == &stun_url,
            serde_json::Value::Array(list) => list
                .iter()
                .any(|item| item.as_str() == Some(stun_url.as_str())),
            _ => false,
        })
    });
    if !already_present {
        ice_servers.insert(0, serde_json::json!({ "urls": [stun_url] }));
    }
}

/// Running dual-port RFC 5780 STUN observer. Aborts both UDP listeners on drop.
pub struct StunObserver {
    ports: (u16, u16),
    tasks: [JoinHandle<()>; 2],
}

impl StunObserver {
    pub async fn bind(
        bind_ip: Ipv4Addr,
        ports: (u16, u16),
        advertised_ip: Option<Ipv4Addr>,
    ) -> Result<Self> {
        Self::bind_with_rate_limit(
            bind_ip,
            ports,
            advertised_ip,
            DEFAULT_RATE_LIMIT_PER_SEC,
            DEFAULT_RATE_LIMIT_BURST,
        )
        .await
    }

    async fn bind_with_rate_limit(
        bind_ip: Ipv4Addr,
        ports: (u16, u16),
        advertised_ip: Option<Ipv4Addr>,
        rate_per_sec: f64,
        burst: f64,
    ) -> Result<Self> {
        let primary = UdpSocket::bind((bind_ip, ports.0))
            .await
            .with_context(|| format!("Bind STUN observer port {bind_ip}:{}", ports.0))?;
        let secondary = UdpSocket::bind((bind_ip, ports.1))
            .await
            .with_context(|| format!("Bind STUN observer port {bind_ip}:{}", ports.1))?;
        let SocketAddr::V4(addr0) = primary.local_addr()? else {
            bail!("STUN observer primary socket is not IPv4");
        };
        let SocketAddr::V4(addr1) = secondary.local_addr()? else {
            bail!("STUN observer secondary socket is not IPv4");
        };
        let advertised = advertised_ip
            .filter(|ip| !ip.is_unspecified())
            .unwrap_or_else(|| *addr0.ip());
        let other0 = SocketAddrV4::new(advertised, addr1.port());
        let other1 = SocketAddrV4::new(advertised, addr0.port());
        let sockets = Arc::new([primary, secondary]);
        let limiter = Arc::new(Mutex::new(RateLimiter::new(rate_per_sec, burst)));
        let task0 = tokio::spawn(serve(Arc::clone(&sockets), 0, other0, Arc::clone(&limiter)));
        let task1 = tokio::spawn(serve(sockets, 1, other1, limiter));
        Ok(Self {
            ports: (addr0.port(), addr1.port()),
            tasks: [task0, task1],
        })
    }

    pub fn ports(&self) -> (u16, u16) {
        self.ports
    }
}

impl Drop for StunObserver {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// Extract the IPv4 bind address for the optional STUN observer from configured UDP bind IPs.
pub fn select_ipv4_bind(addresses: &[IpAddr]) -> Result<Ipv4Addr> {
    addresses
        .iter()
        .find_map(|ip| match *ip {
            IpAddr::V4(v4) => Some(v4),
            IpAddr::V6(_) => None,
        })
        .context("PIIK_STUN_OBSERVER_PORTS requires an IPv4 PIIK_UDP_BIND_ADDRESS")
}

async fn serve(
    sockets: Arc<[UdpSocket; 2]>,
    index: usize,
    other: SocketAddrV4,
    limiter: Arc<Mutex<RateLimiter>>,
) {
    let mut packet = [0u8; 512];
    loop {
        let Ok((length, SocketAddr::V4(source))) = sockets[index].recv_from(&mut packet).await
        else {
            continue;
        };
        let Some(asked) = stun::asked(&packet[..length]) else {
            continue;
        };
        if asked.from_other_address {
            continue;
        }
        let allowed = limiter
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .allow(*source.ip(), Instant::now());
        if !allowed {
            continue;
        }
        let from = if asked.from_other_port {
            &sockets[1 - index]
        } else {
            &sockets[index]
        };
        let _ = from
            .send_to(&stun::success(asked.transaction, source, Some(other)), source)
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::timeout;

    #[test]
    fn parse_ports_validates_two_distinct_nonzero_ports() {
        assert_eq!(parse_ports("3478,3479").unwrap(), (3478, 3479));
        assert_eq!(parse_ports(" 3478 , 3479 ").unwrap(), (3478, 3479));
        for invalid in ["", "3478", "3478,3478", "0,3479", "3478,0", "3478,3479,3480", "abc,3479"] {
            assert!(parse_ports(invalid).is_err(), "expected error for {invalid:?}");
        }
    }

    #[test]
    fn public_stun_url_and_prepend_preserve_decentralized_ice_servers() {
        let advertised: SocketAddr = "203.0.113.9:8787".parse().unwrap();
        assert_eq!(
            public_stun_url("https://friends.example.com", None, Some(advertised), 3478).as_deref(),
            Some("stun:203.0.113.9:3478")
        );
        assert_eq!(
            public_stun_url("https://friends.example.com:8443", None, None, 3478).as_deref(),
            Some("stun:friends.example.com:3478")
        );
        assert_eq!(
            public_stun_url(
                "http://127.0.0.1:8787",
                Some("https://invite.example.org"),
                None,
                3478
            )
            .as_deref(),
            Some("stun:invite.example.org:3478")
        );
        assert_eq!(public_stun_url("https://[::1]:8787", None, None, 3478), None);

        let mut servers = vec![serde_json::json!({
            "urls": ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"]
        })];
        prepend_ice_server(&mut servers, "stun:203.0.113.9:3478".into());
        prepend_ice_server(&mut servers, "stun:203.0.113.9:3478".into());
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0]["urls"][0], "stun:203.0.113.9:3478");
        assert_eq!(servers[1]["urls"][0], "stun:stun.cloudflare.com:3478");
    }

    #[tokio::test]
    async fn dual_port_observer_answers_rfc5780_other_address_adf_adm_and_rate_limits() -> Result<()> {
        let observer = StunObserver::bind(Ipv4Addr::LOCALHOST, (0, 0), Some(Ipv4Addr::LOCALHOST)).await?;
        let (port1, port2) = observer.ports();
        assert_ne!(port1, port2);
        let addr1 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port1);
        let addr2 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port2);

        let client = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let client_addr = client.local_addr()?;
        let mut buf = [0u8; 256];

        // 1. Standard BINDING_REQUEST to port1 returns XOR-MAPPED-ADDRESS + OTHER-ADDRESS(port2).
        let tx1 = [1u8; 12];
        client.send_to(&stun::request(tx1), addr1).await?;
        let (n, from) = timeout(Duration::from_secs(2), client.recv_from(&mut buf)).await??;
        assert_eq!(from, SocketAddr::V4(addr1));
        let answer1 = stun::answer(&buf[..n], tx1).context("missing STUN answer from port1")?;
        assert_eq!(answer1.mapped, client_addr);
        assert_eq!(answer1.elsewhere, Some(SocketAddr::V4(addr2)));

        // 2. RFC 5780 CHANGE-REQUEST(from_other_port=true) to port1 replies from sibling port2 (ADF probe).
        let tx_adf = [2u8; 12];
        client
            .send_to(&stun::request_from_elsewhere(tx_adf, false, true), addr1)
            .await?;
        let (n, from) = timeout(Duration::from_secs(2), client.recv_from(&mut buf)).await??;
        assert_eq!(from, SocketAddr::V4(addr2), "CHANGE-REQUEST(port) must reply from sibling port");
        let answer_adf = stun::answer(&buf[..n], tx_adf).context("missing ADF reply")?;
        assert_eq!(answer_adf.mapped, client_addr);
        assert_eq!(answer_adf.elsewhere, Some(SocketAddr::V4(addr2)));

        // 3. CHANGE-REQUEST(from_other_address=true) gets no reply (single-IP server).
        let tx_addr = [3u8; 12];
        client
            .send_to(&stun::request_from_elsewhere(tx_addr, true, true), addr1)
            .await?;
        assert!(
            timeout(Duration::from_millis(80), client.recv_from(&mut buf))
                .await
                .is_err(),
            "single-IP observer must not answer CHANGE-REQUEST(address)"
        );

        // 4. Same-IP dual-port ADM sample against OTHER-ADDRESS (port2) replies from port2 with OTHER-ADDRESS(port1).
        let tx_adm = [4u8; 12];
        client.send_to(&stun::request(tx_adm), addr2).await?;
        let (n, from) = timeout(Duration::from_secs(2), client.recv_from(&mut buf)).await??;
        assert_eq!(from, SocketAddr::V4(addr2));
        let answer_adm = stun::answer(&buf[..n], tx_adm).context("missing ADM reply from port2")?;
        assert_eq!(answer_adm.mapped, client_addr);
        assert_eq!(answer_adm.elsewhere, Some(SocketAddr::V4(addr1)));

        // 5. Non-STUN datagrams are ignored cleanly.
        client.send_to(b"not-a-stun-packet", addr1).await?;
        assert!(
            timeout(Duration::from_millis(60), client.recv_from(&mut buf))
                .await
                .is_err()
        );

        // 6. Rate limiter enforces bounded burst per IP (3 already consumed above out of 60 burst).
        let burst_observer = StunObserver::bind_with_rate_limit(
            Ipv4Addr::LOCALHOST,
            (0, 0),
            Some(Ipv4Addr::LOCALHOST),
            1.0,
            5.0,
        )
        .await?;
        let target = SocketAddrV4::new(Ipv4Addr::LOCALHOST, burst_observer.ports().0);
        for i in 0u8..12 {
            let tx = [0x40 + i; 12];
            client.send_to(&stun::request(tx), target).await?;
        }
        let mut replies = 0usize;
        while let Ok(Ok(_)) = timeout(Duration::from_millis(80), client.recv_from(&mut buf)).await {
            replies += 1;
        }
        assert!(
            (4..=6).contains(&replies),
            "expected ~5 rate-limited replies from burst=5, got {replies}"
        );
        Ok(())
    }
}
