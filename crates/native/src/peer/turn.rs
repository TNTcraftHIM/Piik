//! Pair-owned TURN endpoints; rtc-turn owns authentication, framing and timers.
use super::discovery::{IceServerUrl, IceTransport};
#[path = "turn_stream.rs"]
mod stream;
use super::*;
use futures_util::{StreamExt, stream::FuturesUnordered};
use rtc_shared::{TaggedBytesMut, TransportContext, TransportProtocol, error::Error};
use rtc_stun::message::TransactionId;
use rtc_turn::client::{Client, ClientConfig, Event as ClientEvent};
use sansio::Protocol as _;
use std::collections::VecDeque;

const LIMIT: usize = super::super::MAX_ICE_CANDIDATES;
pub(super) struct Setup {
    pub urls: Vec<IceServerUrl>,
    pub ready: mpsc::Sender<Endpoint>,
}
pub(super) fn setup(handle: Transport, config: Setup) -> impl std::future::Future<Output = ()> {
    let source = handle.candidate_source();
    async move {
        let _source = source;
        setup_with(handle, config, |host, port| {
            tokio::net::lookup_host((host, port))
        })
        .await;
    }
}

async fn setup_with<F, A>(handle: Transport, config: Setup, lookup: impl Fn(String, u16) -> F)
where
    F: std::future::Future<Output = std::io::Result<A>>,
    A: IntoIterator<Item = SocketAddr>,
{
    let mut distinct = HashSet::new();
    let jobs: FuturesUnordered<_> = config
        .urls
        .into_iter()
        .filter(|url| url.is_turn)
        .filter(|url| {
            distinct.insert((
                url.host.clone(),
                url.port,
                url.transport,
                url.username.clone(),
                url.password.clone(),
            ))
        })
        .map(|url| {
            let remote_dns = url.transport != IceTransport::Udp
                && crate::proxy::turn_uses_remote_dns(
                    &url.host,
                    url.port,
                    url.transport == IceTransport::Tls,
                );
            let query = (!remote_dns).then(|| lookup(url.host.clone(), url.port));
            async move {
                let Some(query) = query else {
                    return Ok::<_, anyhow::Error>((url, vec![vec![None]]));
                };
                let addresses = tokio::time::timeout(Duration::from_secs(5), query).await??;
                Ok::<_, anyhow::Error>((
                    url,
                    super::discovery::address_families(addresses)
                        .into_iter()
                        .map(|group| group.into_iter().map(Some).collect())
                        .collect(),
                ))
            }
        })
        .collect();
    let groups = jobs.flat_map(|result| {
        let groups = match result {
            Ok((url, families)) => families
                .into_iter()
                .filter(|addresses| !addresses.is_empty())
                .map(|addresses| (url.clone(), addresses))
                .collect(),
            Err(error) => {
                log::warn!("Native TURN resolution: {error}");
                Vec::new()
            }
        };
        futures_util::stream::iter(groups)
    });
    let mut groups = groups
        .map(|(url, addresses)| {
            let handle = handle.clone();
            let ready = config.ready.clone();
            async move {
                for address in addresses {
                    let mut endpoint =
                        match Endpoint::setup(url.clone(), address, handle.clone()).await {
                            Ok(endpoint) => endpoint,
                            Err(error) => {
                                let certificate = crate::diagnostics::tls_name_failure(error.as_ref());
                                let causes: Vec<_> = error.chain().map(ToString::to_string).collect();
                                log::warn!("{}", serde_json::json!({
                                    "event":"turn_endpoint_setup_failed", "serverHost":url.host,
                                    "remoteAddress":address.map(|a| a.ip()), "remotePort":address.map(|a| a.port()).unwrap_or(url.port),
                                    "causes":causes, "certificate":certificate
                                }));
                                continue;
                            }
                        };
                    let (allocated, response) = oneshot::channel();
                    endpoint.allocated = Some(allocated);
                    if ready.send(endpoint).await.is_err()
                        || handle
                            .tx
                            .send(Command::TurnReady(handle.pair, handle.instance))
                            .await
                            .is_err()
                    {
                        break;
                    }
                    if response.await.is_ok() {
                        return true;
                    }
                }
                false
            }
        })
        .fuse();
    let mut attempts = FuturesUnordered::new();
    let mut installed = 0;
    while installed < LIMIT {
        tokio::select! {
            Some(group) = groups.next(), if installed + attempts.len() < LIMIT => attempts.push(group),
            Some(success) = attempts.next(), if !attempts.is_empty() => installed += usize::from(success),
            else => break,
        }
    }
}

struct Pending {
    transaction: TransactionId,
    packets: VecDeque<(SocketAddr, Vec<u8>)>,
}
pub(super) enum Change {
    Ready(Candidate),
    Receive(SocketAddr, SocketAddr, Vec<u8>, Instant),
    Failed,
}
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Key {
    Udp(usize),
    Stream(Uuid),
}
enum Io {
    Udp(Arc<UdpIo>),
    Stream(stream::Stream),
}
pub(super) struct Endpoint {
    allocated: Option<oneshot::Sender<()>>,
    io: Io,
    local: SocketAddr,
    server: SocketAddr,
    client: Client,
    pub relay: Option<SocketAddr>,
    pending: HashMap<std::net::IpAddr, Pending>,
    received_at: Instant,
}
impl Endpoint {
    async fn setup(url: IceServerUrl, server: Option<SocketAddr>, handle: Transport) -> Result<Self> {
        ensure!(
            !url.username.is_empty() && !url.password.is_empty(),
            "TURN credentials missing"
        );
        let (io, local, server, protocol) = if url.transport == IceTransport::Udp {
            let server = server.ok_or_else(|| anyhow!("missing resolved TURN UDP address"))?;
            let socket = UdpSocket::bind(if server.is_ipv4() {
                "0.0.0.0:0"
            } else {
                "[::]:0"
            })
            .await?;
            socket.connect(server).await?;
            let local = socket.local_addr()?;
            (
                Io::Udp(Arc::new(UdpIo::new(socket)?)),
                local,
                server,
                TransportProtocol::UDP,
            )
        } else {
            let (stream, local, server) = tokio::time::timeout(
                Duration::from_secs(5),
                stream::Stream::connect(&url, server, handle),
            )
            .await??;
            (Io::Stream(stream), local, server, TransportProtocol::TCP)
        };
        ensure!(!local.ip().is_unspecified(), "no concrete TURN route");
        // DNS has completed asynchronously. The public constructor only sees a
        // numeric server here, and cannot block the pump on hostname lookup.
        let client = Client::new(
            ClientConfig {
                turn_serv_addr: server.to_string(),
                local_addr: local,
                transport_protocol: protocol,
                username: url.username,
                password: url.password,
                ..Default::default()
            },
            rtc_crypto::default_provider()?,
        )?;
        Ok(Self {
            allocated: None,
            io,
            local,
            server,
            client,
            relay: None,
            pending: HashMap::new(),
            received_at: Instant::now(),
        })
    }
    pub fn key(&self) -> Key {
        match &self.io {
            Io::Udp(socket) => Key::Udp(Arc::as_ptr(socket) as usize),
            Io::Stream(stream) => Key::Stream(stream.id),
        }
    }
    pub fn udp(&self) -> Option<&Arc<UdpIo>> {
        match &self.io {
            Io::Udp(socket) => Some(socket),
            Io::Stream(_) => None,
        }
    }
    pub fn allocate(&mut self) -> Result<()> {
        self.client.allocate(Instant::now())?;
        Ok(())
    }
    pub fn read(&mut self, packet: &Datagram) {
        if packet.source != self.server || packet.destination != self.local {
            return;
        }
        self.read_message(packet.at, &packet.bytes);
    }
    fn read_message(&mut self, at: Instant, bytes: &[u8]) {
        self.received_at = at;
        if let Err(error) = self.client.handle_read(TaggedBytesMut {
            now: at,
            transport: TransportContext {
                local_addr: self.local,
                peer_addr: self.server,
                ecn: None,
                transport_protocol: if matches!(self.io, Io::Udp(_)) {
                    TransportProtocol::UDP
                } else {
                    TransportProtocol::TCP
                },
            },
            message: bytes.into(),
        }) {
            log::warn!("Native TURN input: {error}");
        }
    }
    pub fn timeout(&mut self, now: Instant) {
        let _ = self.client.handle_timeout(now);
    }
    pub fn deadline(&mut self) -> Option<Instant> {
        self.client.poll_timeout()
    }
    pub fn pending_units(&self) -> usize {
        self.pending.len()
            + self
                .pending
                .values()
                .map(|p| p.packets.len())
                .sum::<usize>()
    }
    pub fn send(&mut self, peer: SocketAddr, bytes: Vec<u8>, available: usize, drops: &mut super::udp_diagnostics::TurnSendDrops) -> Result<()> {
        let relay = self.relay.context("TURN allocation not ready")?;
        match self
            .client
            .relay(relay)?
            .send_to(Instant::now(), &bytes, peer)
        {
            Ok(()) => return Ok(()),
            Err(Error::ErrNoPermission) => {}
            Err(error) => return Err(error.into()),
        }
        // Pending permission traffic is finite UDP work; it cannot become a
        // second unbounded media queue or block another physical peer's pump.
        if if self.pending.contains_key(&peer.ip()) {
            1
        } else {
            2
        } > available
        {
            drops.permission_capacity += 1;
            return Ok(());
        }
        if let Some(pending) = self.pending.get_mut(&peer.ip()) {
            pending.packets.push_back((peer, bytes));
            return Ok(());
        }
        if let Some(transaction) = self
            .client
            .relay(relay)?
            .create_permission(Instant::now(), peer)?
        {
            self.pending.insert(
                peer.ip(),
                Pending {
                    transaction,
                    packets: VecDeque::from([(peer, bytes)]),
                },
            );
        }
        Ok(())
    }
    pub fn poll(&mut self) -> Option<Change> {
        while let Some(event) = self.client.poll_event() {
            match event {
                ClientEvent::AllocateResponse(_, relay) => {
                    self.relay = Some(relay);
                    return Some(match Candidate::relayed(relay, self.local, "udp") {
                        Ok(candidate) => {
                            if let Some(allocated) = self.allocated.take() {
                                let _ = allocated.send(());
                            }
                            Change::Ready(candidate)
                        }
                        Err(_) => Change::Failed,
                    });
                }
                ClientEvent::AllocateError(_, error) => {
                    log::warn!("Native TURN allocation failed: {error}");
                    return Some(Change::Failed);
                }
                ClientEvent::TransactionTimeout(transaction) => {
                    // allocate() returns the authenticated ID; its initial
                    // challenge can fail with a different transaction ID.
                    if self.relay.is_none() {
                        return Some(Change::Failed);
                    }
                    self.pending.retain(|_, p| p.transaction != transaction);
                }
                ClientEvent::CreatePermissionError(transaction, _) => {
                    self.pending.retain(|_, p| p.transaction != transaction);
                }
                ClientEvent::CreatePermissionResponse(transaction, peer) => {
                    if self
                        .pending
                        .get(&peer.ip())
                        .is_some_and(|p| p.transaction == transaction)
                    {
                        let pending = self.pending.remove(&peer.ip()).unwrap();
                        for (peer, bytes) in pending.packets {
                            let _ = self
                                .client
                                .relay(self.relay.unwrap())
                                .and_then(|mut r| r.send_to(Instant::now(), &bytes, peer));
                        }
                    }
                }
                ClientEvent::DataIndicationOrChannelData(_, peer, bytes) => {
                    if let Some(relay) = self.relay {
                        return Some(Change::Receive(
                            peer,
                            relay,
                            bytes.to_vec(),
                            self.received_at,
                        ));
                    }
                }
                _ => {}
            }
        }
        // An invalid Allocate response can consume the last transaction without
        // emitting an event. With no timer left, let setup try the next address.
        (self.relay.is_none() && self.deadline().is_none()).then_some(Change::Failed)
    }
    pub fn flush(&mut self, drops: &mut super::udp_diagnostics::TurnSendDrops) -> Result<()> {
        if let Io::Stream(stream) = &self.io {
            ensure!(!stream.closed(), "TURN stream closed");
        }
        while let Some(packet) = self.client.poll_write() {
            let socket = match &self.io {
                Io::Stream(stream) => {
                    if !stream.write(packet.message)? {
                        drops.service_stream_capacity += 1;
                    }
                    continue;
                }
                Io::Udp(socket) => socket,
            };
            if let Err(error) = socket.state.try_send(
                (&socket.socket).into(),
                &noq_udp::Transmit {
                    destination: self.server,
                    ecn: None,
                    contents: &packet.message,
                    segment_size: None,
                    src_ip: Some(self.local.ip()),
                },
            ) {
                if !matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) {
                    return Err(error.into());
                }
                drops.service_udp_backpressure += 1;
            }
        }
        Ok(())
    }
    pub fn close(&mut self, drops: &mut super::udp_diagnostics::TurnSendDrops) {
        self.pending.clear();
        while self.client.poll_write().is_some() {}
        let _ = self.client.close();
        if let Some(relay) = self.relay {
            let _ = self
                .client
                .relay(relay)
                .and_then(|mut relay| relay.close(Instant::now()));
            let _ = self.flush(drops);
        }
        let _ = self.client.close();
    }
    pub fn local(&self) -> SocketAddr {
        self.local
    }
}

#[cfg(all(test, not(target_os = "android")))]
mod tests {
    use super::*;
    use crate::peer::{server_udp::ServerUdp, tests::support::endpoint};
    use rtc_stun::{
        attributes::{ATTR_NONCE, ATTR_REALM},
        integrity::MessageIntegrity,
        message::*,
        textattrs::TextAttribute,
    };
    use rtc_turn::proto::{
        lifetime::{DEFAULT_LIFETIME, Lifetime},
        relayaddr::RelayedAddress,
    };

    const USERNAME: &str = "user";
    const REALM: &str = "test";
    const PASSWORD: &str = "pwd";

    fn sign_response(response: &mut Message) -> Result<()> {
        let provider = rtc_crypto::default_provider()?;
        MessageIntegrity::new_long_term_integrity_with_provider(
            USERNAME.into(),
            REALM.into(),
            PASSWORD.into(),
            provider.crypto(),
        )?
        .add_to(response)?;
        Ok(())
    }

    enum AllocationReply {
        Denied,
        MissingLifetime,
        Granted(SocketAddr),
    }

    async fn allocation(socket: &UdpSocket, reply: AllocationReply) -> Result<()> {
        let mut buffer = [0; 2048];
        for authenticated in [false, true] {
            let (size, from) = socket.recv_from(&mut buffer).await?;
            let mut request = Message::new();
            request.unmarshal_binary(&buffer[..size])?;
            assert_eq!(
                request.typ,
                MessageType::new(METHOD_ALLOCATE, CLASS_REQUEST)
            );
            let mut response = Message::new();
            if !authenticated {
                response.build(&[
                    Box::new(request.transaction_id),
                    Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_ERROR_RESPONSE)),
                    Box::new(rtc_stun::error_code::CODE_UNAUTHORIZED),
                    Box::new(TextAttribute::new(ATTR_REALM, REALM.into())),
                    Box::new(TextAttribute::new(ATTR_NONCE, "nonce".into())),
                ])?;
            } else if matches!(reply, AllocationReply::MissingLifetime) {
                response.build(&[
                    Box::new(request.transaction_id),
                    Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_SUCCESS_RESPONSE)),
                    Box::new(RelayedAddress { ip: "127.0.0.2".parse()?, port: 55003 }),
                ])?;
                sign_response(&mut response)?;
            } else if let AllocationReply::Granted(addr) = reply {
                response.build(&[
                    Box::new(request.transaction_id),
                    Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_SUCCESS_RESPONSE)),
                    Box::new(RelayedAddress {
                        ip: addr.ip(),
                        port: addr.port(),
                    }),
                    Box::new(Lifetime(DEFAULT_LIFETIME)),
                ])?;
                sign_response(&mut response)?;
            } else {
                response.build(&[
                    Box::new(request.transaction_id),
                    Box::new(MessageType::new(METHOD_ALLOCATE, CLASS_ERROR_RESPONSE)),
                    Box::new(rtc_stun::error_code::CODE_FORBIDDEN),
                ])?;
            }
            socket.send_to(&response.raw, from).await?;
        }
        Ok(())
    }

    async fn receive(socket: &UdpSocket) -> Result<(Message, SocketAddr)> {
        let mut buffer = [0; 2048];
        let (size, from) = socket.recv_from(&mut buffer).await?;
        let mut message = Message::new();
        message.unmarshal_binary(&buffer[..size])?;
        Ok((message, from))
    }

    async fn permission_io(peer: &Transport, socket: &UdpSocket, relay: SocketAddr) -> Result<()> {
        use rtc_turn::proto::{data::Data, peeraddr::PeerAddress};
        let first: SocketAddr = "127.0.0.3:6001".parse()?;
        let second = SocketAddr::new(first.ip(), 6002);
        for reply in [
            None,
            Some(CLASS_ERROR_RESPONSE),
            Some(CLASS_SUCCESS_RESPONSE),
        ] {
            let transaction = peer
                .call(move |engine| {
                    let endpoint = engine
                        .turn
                        .values_mut()
                        .find(|ep| ep.relay == Some(relay))
                        .unwrap();
                    let mut drops = super::super::udp_diagnostics::TurnSendDrops::default();
                    endpoint.send(first, vec![1], 0, &mut drops)?;
                    assert_eq!(drops.permission_capacity, 1);
                    endpoint.send(first, vec![1], 8, &mut drops)?;
                    endpoint.send(second, vec![2], 8, &mut drops)?;
                    assert_eq!(endpoint.pending.len(), 1);
                    let transaction = endpoint.pending[&first.ip()].transaction;
                    endpoint.flush(&mut drops)?;
                    Ok(transaction)
                })
                .await?;
            loop {
                let (request, from) = receive(socket).await?;
                if request.transaction_id != transaction {
                    continue;
                }
                assert_eq!(request.typ.method, METHOD_CREATE_PERMISSION);
                if let Some(class) = reply {
                    let mut response = Message::new();
                    response.build(&[
                        Box::new(transaction),
                        Box::new(MessageType::new(METHOD_CREATE_PERMISSION, class)),
                    ])?;
                    if class == CLASS_ERROR_RESPONSE {
                        rtc_stun::error_code::CODE_FORBIDDEN.add_to(&mut response)?;
                    } else {
                        sign_response(&mut response)?;
                    }
                    socket.send_to(&response.raw, from).await?;
                }
                break;
            }
            while !peer
                .call(move |engine| {
                    let endpoint = engine
                        .turn
                        .values()
                        .find(|ep| ep.relay == Some(relay))
                        .unwrap();
                    Ok(endpoint.pending.is_empty())
                })
                .await?
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        let mut sent = Vec::new();
        let mut channels = Vec::new();
        while sent.len() < 2 || channels.len() < 2 {
            let (message, _) = receive(socket).await?;
            let mut target = PeerAddress::default();
            target.get_from(&message)?;
            let target = SocketAddr::new(target.ip, target.port);
            if message.typ.method == METHOD_SEND {
                let mut data = Data::default();
                data.get_from(&message)?;
                sent.push((target, data.0));
            } else {
                assert_eq!(message.typ.method, METHOD_CHANNEL_BIND);
                channels.push(target);
            }
        }
        sent.sort();
        channels.sort();
        assert_eq!(sent, [(first, vec![1]), (second, vec![2])]);
        assert_eq!(channels, [first, second]);
        peer.call(move |engine| {
            let endpoint = engine
                .turn
                .values_mut()
                .find(|ep| ep.relay == Some(relay))
                .unwrap();
            let expired = Instant::now() + Duration::from_secs(301);
            let mut allocation = endpoint.client.relay(relay)?;
            assert!(matches!(
                allocation.send_to(expired, &[3], second),
                Err(Error::ErrNoPermission)
            ));
            assert!(allocation.create_permission(expired, second)?.is_some());
            Ok(())
        })
        .await
    }

    #[tokio::test]
    async fn proxy_stream_allocate_and_permission_data() -> Result<()> {
        // The production proxy matcher reads process environment. Isolate it from sibling tests.
        const FIXTURE: &str = "PIIK_TEST_TURN_CONNECT";
        if std::env::var_os(FIXTURE).is_none() {
            let output = std::process::Command::new(std::env::current_exe()?)
                .args(["--exact", "peer::transport::turn::tests::proxy_stream_allocate_and_permission_data"])
                .env(FIXTURE, "1").output()?;
            ensure!(output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
                "fixture failed: {} {}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            return Ok(());
        }
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let proxy_url = format!("http://test:fixture@{}", proxy.local_addr()?);
        for key in ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
            std::env::set_var(key, &proxy_url);
        }
        for key in ["NO_PROXY", "no_proxy"] { std::env::remove_var(key); }
        // One resolved address with no TCP listener. Only the test proxy reaches the TURN fixture.
        let server = "192.0.2.20:3478".parse::<SocketAddr>()?;
        let turn = UdpSocket::bind("127.0.0.1:0").await?;
        let frames = UdpSocket::bind("127.0.0.1:0").await?;
        frames.connect(turn.local_addr()?).await?;
        let bridge = tokio::spawn(async move {
            let (mut stream, _) = proxy.accept().await?;
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") { request.push(stream.read_u8().await?); }
            let request = String::from_utf8(request)?;
            ensure!(request.starts_with(&format!("CONNECT {server} HTTP/1.1\r\n")));
            ensure!(request.contains("Proxy-Authorization: Basic dGVzdDpmaXh0dXJl\r\n"));
            stream.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await?;
            let mut decoder = rtc_shared::turn_framing::TurnStreamDecoder::new();
            let (mut tcp_buf, mut udp_buf) = ([0; 4096], [0; 4096]);
            loop {
                tokio::select! {
                    n = stream.read(&mut tcp_buf) => {
                        let n = n?;
                        if n == 0 { break; }
                        decoder.extend_from_slice(&tcp_buf[..n]);
                        while let Some(frame) = decoder.next_message()? { frames.send(&frame).await?; }
                    }
                    n = frames.recv(&mut udp_buf) => { stream.write_all(&udp_buf[..n?]).await?; }
                }
            }
            Ok::<(), anyhow::Error>(())
        });
        let runtime = Runtime::new(Some(ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?));
        let (peer, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (ready, receiver) = mpsc::channel(1);
        peer.call(move |engine| { engine.turn_setup = receiver; Ok(()) }).await?;
        let ice = IceServer { urls: vec!["turn:test.invalid:3478?transport=tcp".into()],
            username: USERNAME.into(), credential: PASSWORD.into() };
        let config = Setup { ready, urls: super::super::discovery::urls(&[ice]) };
        let setup = setup_with(peer.clone(), config, |_, _| std::future::ready(Ok([server])));
        let relay = "127.0.0.2:55002".parse()?;
        tokio::time::timeout(Duration::from_secs(5), async {
            let serve = async {
                allocation(&turn, AllocationReply::Granted(relay)).await?;
                while let Some(event) = events.recv().await {
                    if matches!(event, Event::Candidate(_, c, None) if c.addr() == relay && c.kind() == str0m::CandidateKind::Relayed) {
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                anyhow::bail!("candidate stream closed")
            };
            let ((), result) = tokio::join!(setup, serve);
            result
        }).await??;
        tokio::time::timeout(Duration::from_secs(60), permission_io(&peer, &turn, relay)).await??;
        peer.close().await?;
        runtime.close().await;
        tokio::time::timeout(Duration::from_secs(2), bridge).await???;
        Ok(())
    }

    #[tokio::test]
    async fn socks5h_turn_stream_skips_local_dns_and_allocates() -> Result<()> {
        const FIXTURE: &str = "PIIK_TEST_TURN_SOCKS5H";
        if std::env::var_os(FIXTURE).is_none() {
            let output = std::process::Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    "peer::transport::turn::tests::socks5h_turn_stream_skips_local_dns_and_allocates",
                ])
                .env(FIXTURE, "1")
                .output()?;
            ensure!(
                output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
                "fixture failed: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return Ok(());
        }
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let proxy_url = format!("socks5h://{}", proxy.local_addr()?);
        for key in ["ALL_PROXY", "all_proxy"] {
            std::env::set_var(key, &proxy_url);
        }
        for key in ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] {
            std::env::remove_var(key);
        }
        let turn = UdpSocket::bind("127.0.0.1:0").await?;
        let frames = UdpSocket::bind("127.0.0.1:0").await?;
        frames.connect(turn.local_addr()?).await?;
        let bridge = tokio::spawn(async move {
            let (mut stream, _) = proxy.accept().await?;
            let mut greet = [0u8; 3];
            stream.read_exact(&mut greet).await?;
            ensure!(greet == [0x05, 0x01, 0x00]);
            stream.write_all(&[0x05, 0x00]).await?;
            let mut head = [0u8; 4];
            stream.read_exact(&mut head).await?;
            ensure!(head == [0x05, 0x01, 0x00, 0x03]);
            let dlen = usize::from(stream.read_u8().await?);
            let mut domain = vec![0u8; dlen];
            stream.read_exact(&mut domain).await?;
            ensure!(domain == b"test.invalid");
            let mut port = [0u8; 2];
            stream.read_exact(&mut port).await?;
            ensure!(u16::from_be_bytes(port) == 3478);
            stream
                .write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
                .await?;
            let mut decoder = rtc_shared::turn_framing::TurnStreamDecoder::new();
            let (mut tcp_buf, mut udp_buf) = ([0; 4096], [0; 4096]);
            loop {
                tokio::select! {
                    n = stream.read(&mut tcp_buf) => {
                        let n = n?;
                        if n == 0 { break; }
                        decoder.extend_from_slice(&tcp_buf[..n]);
                        while let Some(frame) = decoder.next_message()? { frames.send(&frame).await?; }
                    }
                    n = frames.recv(&mut udp_buf) => { stream.write_all(&udp_buf[..n?]).await?; }
                }
            }
            Ok::<(), anyhow::Error>(())
        });
        let runtime = Runtime::new(Some(ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?));
        let (peer, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (ready, receiver) = mpsc::channel(1);
        peer.call(move |engine| { engine.turn_setup = receiver; Ok(()) }).await?;
        let ice = IceServer {
            urls: vec!["turn:test.invalid:3478?transport=tcp".into()],
            username: USERNAME.into(),
            credential: PASSWORD.into(),
        };
        let config = Setup {
            ready,
            urls: super::super::discovery::urls(&[ice]),
        };
        let setup = setup_with(peer.clone(), config, |_, _| async {
            panic!("socks5h TURN stream must not invoke local DNS");
            #[allow(unreachable_code)]
            Ok::<[SocketAddr; 0], std::io::Error>([])
        });
        let relay = "127.0.0.2:55003".parse()?;
        tokio::time::timeout(Duration::from_secs(5), async {
            let serve = async {
                allocation(&turn, AllocationReply::Granted(relay)).await?;
                while let Some(event) = events.recv().await {
                    if matches!(event, Event::Candidate(_, c, None) if c.addr() == relay && c.kind() == str0m::CandidateKind::Relayed) {
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                anyhow::bail!("candidate stream closed")
            };
            let ((), result) = tokio::join!(setup, serve);
            result
        })
        .await??;
        peer.close().await?;
        runtime.close().await;
        tokio::time::timeout(Duration::from_secs(2), bridge).await???;
        Ok(())
    }

    #[tokio::test]
    async fn same_family_alternative_requires_a_successful_allocate() -> Result<()> {
        let first = UdpSocket::bind("127.0.0.1:0").await?;
        let second = UdpSocket::bind(("127.0.0.2", first.local_addr()?.port())).await?;
        let incomplete = UdpSocket::bind(("127.0.0.3", first.local_addr()?.port())).await?;
        let addresses = [first.local_addr()?, incomplete.local_addr()?, second.local_addr()?];
        let relay = "127.0.0.2:55001".parse()?;
        let runtime = Runtime::new(Some(ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?));
        let (peer, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (ready, receiver) = mpsc::channel(1);
        peer.call(move |engine| {
            engine.turn_setup = receiver;
            Ok(())
        })
        .await?;
        let mut ice = IceServer::default();
        ice.urls.push("turn:relay.invalid".into());
        ice.username = USERNAME.into();
        ice.credential = PASSWORD.into();
        let config = Setup {
            ready,
            urls: super::super::discovery::urls(&[ice]),
        };
        let setup = setup_with(peer.clone(), config, |_, _| {
            std::future::ready(Ok(addresses))
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            let serve = async {
                allocation(&first, AllocationReply::Denied).await?;
                allocation(&incomplete, AllocationReply::MissingLifetime).await?;
                allocation(&second, AllocationReply::Granted(relay)).await?;
                while let Some(event) = events.recv().await {
                    if matches!(event, Event::Candidate(_, c, None) if c.addr() == relay && c.kind() == str0m::CandidateKind::Relayed) {
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                anyhow::bail!("candidate stream closed");
            };
            let ((), result) = tokio::join!(setup, serve);
            result
        }).await??;
        tokio::time::timeout(
            Duration::from_secs(30),
            permission_io(&peer, &second, relay),
        )
        .await??;
        peer.close().await?;
        runtime.close().await;
        Ok(())
    }
}
