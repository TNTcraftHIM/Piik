//! A Server service owns its fixed sockets across all physical peer leases.
use anyhow::{ensure, Context, Result};
use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use str0m::{net::Protocol, Candidate, CandidateKind};

/// An ICMP response to an earlier datagram does not retire the shared receive socket.
pub fn peer_datagram_error(error: &std::io::Error) -> bool {
    use std::io::ErrorKind::{ConnectionRefused, ConnectionReset};
    // Winsock also reports TTL expiry or an unreachable network as WSAENETRESET.
    matches!(error.kind(), ConnectionReset | ConnectionRefused)
        || (cfg!(windows) && error.raw_os_error() == Some(10052))
}

#[test]
fn only_peer_errors_leave_datagram_reception_live() {
    use std::io::{Error, ErrorKind};
    for kind in [ErrorKind::ConnectionReset, ErrorKind::ConnectionRefused] {
        assert!(peer_datagram_error(&Error::from(kind)));
    }
    assert_eq!(peer_datagram_error(&Error::from_raw_os_error(10052)), cfg!(windows));
    for kind in [ErrorKind::PermissionDenied, ErrorKind::NotConnected, ErrorKind::AddrNotAvailable] {
        assert!(!peer_datagram_error(&Error::from(kind)));
    }
}

pub struct ServerUdp {
    pub(super) sockets: Vec<Arc<super::transport::UdpIo>>,
    leased: AtomicBool,
    mappings: Vec<(SocketAddr, SocketAddr)>,
}

/// One transport runtime reads the fixed sockets at a time. Dropping the guard
/// releases them however that runtime ends: return, panic or abort.
pub(super) struct Lease<'a>(&'a ServerUdp);
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        self.0.leased.store(false, Ordering::Release);
    }
}

impl ServerUdp {
    /// Each mapping names a real local bind and an optional externally forwarded address.
    /// IPv6 uses a separate v6-only socket so the same port also works on IPv4.
    pub fn bind(bindings: &[(SocketAddr, Option<SocketAddr>)]) -> Result<Arc<Self>> {
        let mut sockets = Vec::new();
        let mut mappings = Vec::new();
        for &(bind, advertised) in bindings {
            if let Some(advertised) = advertised {
                ensure!(
                    !advertised.ip().is_unspecified() && advertised.port() != 0,
                    "UDP public address must be concrete"
                );
            }
            let socket = (|| -> std::io::Result<std::net::UdpSocket> {
                let socket = socket2::Socket::new(
                    socket2::Domain::for_address(bind),
                    socket2::Type::DGRAM,
                    Some(socket2::Protocol::UDP),
                )?;
                if bind.is_ipv6() {
                    socket.set_only_v6(true)?;
                }
                socket.bind(&bind.into())?;
                Ok(socket.into())
            })();
            let socket = socket.with_context(|| format!("Bind Server UDP {bind}"))?;
            let local = socket.local_addr()?;
            socket.set_nonblocking(true)?;
            sockets.push(Arc::new(super::transport::UdpIo::new(
                tokio::net::UdpSocket::from_std(socket)?,
            )?));
            if let Some(advertised) = advertised {
                mappings.push((local, advertised));
            }
        }
        Ok(Arc::new(Self {
            sockets,
            mappings,
            leased: false.into(),
        }))
    }

    /// None while another runtime holds the lease.
    pub(super) fn lease(&self) -> Option<Lease<'_>> {
        // Build the guard only after winning the swap: dropping one releases the lease.
        if self.leased.swap(true, Ordering::AcqRel) {
            return None;
        }
        Some(Lease(self))
    }

    pub(super) fn mapped_candidate(&self, base: &Candidate) -> Result<Option<Candidate>> {
        if base.proto() != Protocol::Udp || base.kind() != CandidateKind::Host {
            return Ok(None);
        }
        let address = base.addr();
        let mapped = self.mappings.iter().find(|(local, _)| {
            local.port() == address.port()
                && local.is_ipv4() == address.is_ipv4()
                && (local.ip().is_unspecified() || local.ip() == address.ip())
        });
        let mut alias = mapped.map(|(_, external)| Candidate::server_reflexive(*external, address, "udp")).transpose()?;
        if let (Some(candidate), Some(ufrag)) = (&mut alias, base.ufrag()) {
            candidate.set_ufrag(ufrag);
        }
        Ok(alias)
    }
}
