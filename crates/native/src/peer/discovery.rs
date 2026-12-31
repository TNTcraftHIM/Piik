//! Finite pair-scoped STUN work. The runtime remains the sole socket reader.
use super::*;
use futures_util::{
    future::{BoxFuture, Shared},
    stream::{self, BoxStream, FuturesUnordered},
    FutureExt, StreamExt,
};
use rtc_shared::{TaggedBytesMut, TransportContext, TransportProtocol};
use rtc_stun::{
    agent::StunEvent,
    client::{ClientBuilder, TaggedMessage},
    message::{is_stun_message, Getter, Message, TransactionId, BINDING_REQUEST, BINDING_SUCCESS},
    xoraddr::XorMappedAddress,
};
use sansio::Protocol as _;

#[path = "linear.rs"]
mod linear;

#[derive(Clone)]
pub(super) struct Base {
    pub socket: Arc<UdpIo>,
    pub local: SocketAddr,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum IceTransport {
    Udp,
    Tcp,
    Tls,
}
#[derive(Clone)]
pub(super) struct IceServerUrl {
    pub host: String,
    pub port: u16,
    pub is_turn: bool,
    pub transport: IceTransport,
    pub username: String,
    pub password: String,
}
impl IceServerUrl {
    fn parse(raw: &str, server: &IceServer) -> Result<Option<Self>> {
        ensure!(!raw.contains(['/', '@', '#']), "invalid ICE URL");
        // STUN/TURN URIs omit `//`; url owns authority, IPv6, port and query parsing.
        let url = url::Url::parse(&raw.replacen(':', "://", 1))?;
        let host = url.host_str().context("ICE URL has no host")?;
        ensure!(url.port() != Some(0), "invalid ICE URL port");
        let secure = matches!(url.scheme(), "stuns" | "turns");
        let is_turn = match url.scheme() {
            "stun" | "stuns" => false,
            "turn" | "turns" => true,
            _ => anyhow::bail!("unknown ICE URL scheme"),
        };
        let mut query = url.query_pairs();
        let transport = if is_turn {
            let transport = query.next();
            ensure!(query.next().is_none(), "invalid ICE URL query");
            match transport {
                None if secure => IceTransport::Tls,
                None => IceTransport::Udp,
                Some((key, value)) => {
                    ensure!(key == "transport", "invalid ICE URL query");
                    match value.as_ref() {
                        "udp" if secure => return Ok(None),
                        "udp" => IceTransport::Udp,
                        "tcp" if secure => IceTransport::Tls,
                        "tcp" => IceTransport::Tcp,
                        _ => anyhow::bail!("invalid ICE URL transport"),
                    }
                }
            }
        } else {
            ensure!(query.next().is_none(), "STUN URL must not contain a query");
            if secure {
                return Ok(None);
            }
            IceTransport::Udp
        };
        Ok(Some(Self {
            host: host
                .trim_start_matches('[')
                .trim_end_matches(']')
                .to_owned(),
            port: url.port().unwrap_or(if secure { 5349 } else { 3478 }),
            transport,
            is_turn,
            username: server.username.clone(),
            password: server.credential.clone(),
        }))
    }
}
impl IceServer {
    /// Check an operator's shared configuration before publishing it to participants.
    pub fn validate_configuration(&self) -> Result<()> {
        ensure!(!self.urls.is_empty(), "ICE server needs a URL");
        for raw in &self.urls {
            IceServerUrl::parse(raw, self)?;
            let scheme = raw.split_once(':').map(|(scheme, _)| scheme).unwrap_or_default();
            if scheme.eq_ignore_ascii_case("turn") || scheme.eq_ignore_ascii_case("turns") {
                ensure!(!self.username.is_empty() && !self.credential.is_empty(), "TURN credentials missing");
            }
        }
        Ok(())
    }
}

pub(super) struct Config {
    pub(super) bases: Vec<Base>,
    updates: mpsc::Receiver<(Base, Arc<()>)>,
    generation: String,
    urls: Vec<IceServerUrl>,
    linear: Option<Arc<Mutex<linear::Linear>>>,
}
impl Config {
    pub fn new(
        bases: Vec<Base>,
        urls: &[IceServerUrl],
        generation: String,
        linear: bool,
        updates: mpsc::Receiver<(Base, Arc<()>)>,
    ) -> Self {
        Self {
            bases,
            updates,
            urls: urls.iter().filter(|url| !url.is_turn).cloned().collect(),
            linear: linear.then(|| Arc::new(Mutex::new(linear::Linear::new(generation.clone())))),
            generation,
        }
    }
}
pub(super) fn urls(servers: &[IceServer]) -> Vec<IceServerUrl> {
    // Only usable destinations spend the lookup budget. STUN ignores TURN credentials.
    let mut seen = HashSet::new();
    let mut unsupported = false;
    let mut invalid = false;
    servers
        .iter()
        .flat_map(|server| server.urls.iter().map(move |raw| (server, raw)))
        .filter_map(|(server, raw)| match IceServerUrl::parse(raw, server) {
            Ok(Some(url)) => {
                let account = url.is_turn.then_some((&server.username, &server.credential));
                seen.insert((url.host.to_ascii_lowercase(), url.port, url.transport, account))
                    .then_some(url)
            }
            Ok(None) => {
                if !unsupported {
                    log::warn!("Native transport: unsupported ICE server transport");
                    unsupported = true;
                }
                None
            }
            Err(error) => {
                if !invalid {
                    log::warn!("Native ICE URL rejected: {error}");
                    invalid = true;
                }
                None
            }
        })
        .take(super::super::MAX_ICE_CANDIDATES)
        .collect()
}

pub(super) struct Route {
    socket: usize,
    local: SocketAddr,
    server: SocketAddr,
    replies: mpsc::Sender<TaggedBytesMut>,
}

pub(super) fn route(
    engines: &mut HashMap<Uuid, Box<Engine>>,
    resume: Option<&Resume>,
    packet: &Datagram,
) -> bool {
    if !is_stun_message(&packet.bytes) {
        return false;
    }
    let mut message = Message::new();
    if message.unmarshal_binary(&packet.bytes).is_err() {
        return false;
    }
    if let Some(resume) = resume {
        if let Some(route) = resume.routes.lock().unwrap().get(&message.transaction_id) {
            return route.deliver(packet);
        }
    }
    for (id, engine) in engines {
        if packet
            .owner
            .is_some_and(|owner| owner != (*id, engine.handle.instance))
        {
            continue;
        }
        let Some(route) = engine.discovery_routes.get(&message.transaction_id) else {
            continue;
        };
        if route.deliver(packet) { return true; }
    }
    false
}

impl Route {
    fn deliver(&self, packet: &Datagram) -> bool {
        if self.socket != packet.socket.as_ptr() as usize
            || self.server != packet.source
            || self.local != packet.destination
        {
            return false;
        }
        let _ = self.replies.try_send(TaggedBytesMut {
            now: packet.at,
            transport: TransportContext {
                local_addr: packet.destination,
                peer_addr: packet.source,
                ecn: None,
                transport_protocol: TransportProtocol::UDP,
            },
            message: packet.bytes.as_slice().into(),
        });
        true
    }
}

pub(super) struct Resume {
    pub pairs: HashSet<(Uuid, Uuid)>,
    routes: Arc<Mutex<HashMap<TransactionId, Route>>>,
    pub observations: BoxStream<'static, (Weak<UdpIo>, SocketAddr, SocketAddr)>,
}

type ResumeTransaction = Shared<BoxFuture<'static, Option<SocketAddr>>>;

impl Resume {
    pub(super) fn new(
        pairs: HashSet<(Uuid, Uuid)>,
        bases: Vec<(Weak<UdpIo>, SocketAddr)>,
        urls: Vec<IceServerUrl>,
    ) -> Self {
        let routes = Arc::new(Mutex::new(HashMap::new()));
        let active = routes.clone();
        let lookups: FuturesUnordered<_> = urls.into_iter().map(|url| async move {
            resolve(tokio::net::lookup_host((url.host, url.port))).await
        }).collect();
        let transactions = Arc::new(Mutex::new(HashMap::new()));
        let mut groups = HashSet::new();
        let observations = lookups
            .filter_map(std::future::ready)
            .flat_map(stream::iter)
            .filter(move |group| std::future::ready(!group.is_empty() && groups.insert(group.clone())))
            .flat_map_unordered(None, move |group| {
                let group = Arc::new(group);
                bases.iter().filter(|(_, local)| local.is_ipv4() == group[0].is_ipv4())
                    .map(|(socket, local)| {
                        let socket = socket.clone();
                        let local = *local;
                        let group = group.clone();
                        let active = active.clone();
                        let transactions = transactions.clone();
                        async move {
                            // Resolver preference applies within a group. Other configured
                            // groups can respond while this destination is still retrying.
                            for &server in group.iter() {
                                let work = {
                                    let mut transactions = transactions.lock().unwrap();
                                    let key = (socket.as_ptr() as usize, local, server);
                                    let work: &mut ResumeTransaction = transactions.entry(key).or_insert_with(|| {
                                        observe_resumed(socket.clone(), local, server, active.clone())
                                            .boxed().shared()
                                    });
                                    work.clone()
                                };
                                if let Some(mapped) = work.await {
                                    return Some((socket, local, mapped));
                                }
                            }
                            None
                        }
                    }).collect::<FuturesUnordered<_>>()
            })
            .filter_map(std::future::ready)
            .boxed();
        Self { pairs, routes, observations }
    }
}

async fn observe_resumed(
    socket: Weak<UdpIo>,
    local: SocketAddr,
    server: SocketAddr,
    routes: Arc<Mutex<HashMap<TransactionId, Route>>>,
) -> Option<SocketAddr> {
    let (request, route, incoming) = binding_route(socket.as_ptr() as usize, local, server).ok()?;
    let transaction = request.transaction_id;
    routes.lock().unwrap().insert(transaction, route);
    let mapped = observe(&socket, local, server, request, incoming, || {}).await;
    routes.lock().unwrap().remove(&transaction);
    mapped.ok()
}

/// Preserve resolver preference within each address family.
pub(super) fn address_families(addresses: impl IntoIterator<Item = SocketAddr>) -> [Vec<SocketAddr>; 2] {
    let mut seen = HashSet::new();
    let mut families = [Vec::new(), Vec::new()];
    for address in addresses {
        if seen.insert(address) {
            families[usize::from(address.is_ipv6())].push(address);
        }
    }
    families
}

async fn resolve<A: IntoIterator<Item = SocketAddr>>(
    query: impl std::future::Future<Output = std::io::Result<A>>,
) -> Option<[Vec<SocketAddr>; 2]> {
    // Reuse the finite preparation lookup window for ordinary STUN DNS.
    tokio::time::timeout(Duration::from_secs(5), query).await
        .ok().and_then(Result::ok).map(address_families)
}

pub(super) fn gather(handle: Transport, config: Config) -> impl std::future::Future<Output = ()> {
    let source = if config.urls.is_empty() { None } else { handle.candidate_source() };
    gather_with(handle, config, source, |url| tokio::net::lookup_host((url.host, url.port)))
}

#[derive(Default)]
struct DiscoveryRound {
    failures: usize,
    succeeded: bool,
}

impl DiscoveryRound {
    fn record(&mut self, success: bool) {
        if success {
            self.succeeded = true;
        } else {
            self.failures += 1;
        }
    }

    fn finish(&mut self) -> Option<usize> {
        let round = std::mem::take(self);
        (!round.succeeded && round.failures > 0).then_some(round.failures)
    }
}

async fn gather_with<F, A>(handle: Transport, mut config: Config, mut source: Option<Arc<()>>, lookup: impl Fn(IceServerUrl) -> F)
where
    F: std::future::Future<Output = std::io::Result<A>>,
    A: IntoIterator<Item = SocketAddr>,
{
    let lookups = || config.urls.iter().cloned().map(|url| resolve(lookup(url))).collect::<FuturesUnordered<_>>();
    let mut dns = lookups();
    let round = Mutex::new(DiscoveryRound::default());
    // Overlapping DNS answers share the result of each binding from this base.
    let transactions = Mutex::new(HashMap::new());
    let mut probes = FuturesUnordered::new();
    let mut servers = Vec::new();
    let mut refreshed = Vec::new();
    let mut watching = true;
    let mut initial = true;
    let mut resolve_on_change = false;
    let probe = |probes: &mut FuturesUnordered<_>, base: &Base, addresses: &[SocketAddr], late: bool| {
        if addresses.first().is_none_or(|a| a.is_ipv4() != base.local.is_ipv4()) {
            return;
        }
        let base = base.clone();
        let handle = handle.clone();
        let round = &round;
        let transactions = &transactions;
        let linear = config.linear.clone().filter(|_| base.local.is_ipv4() && !late);
        let generation = late.then(|| config.generation.clone());
        let addresses = addresses.to_vec();
        probes.push(async move {
            for address in addresses {
                let transaction = {
                    let mut transactions = transactions.lock().unwrap();
                    let key = (base.local, address);
                    if !transactions.contains_key(&key) && transactions.len() >= super::super::MAX_ICE_CANDIDATES {
                        continue;
                    }
                    transactions.entry(key).or_insert_with(|| {
                        binding(handle.clone(), base.clone(), address, linear.clone(), generation.clone(), round)
                            .map(|result| match result {
                                Ok(()) => true,
                                Err(error) => {
                                    log::info!("Native STUN discovery: {error}");
                                    false
                                }
                            }).boxed().shared()
                    }).clone()
                };
                if transaction.await { break; }
            }
        });
    };
    loop {
        // Coalesce interface additions during a lookup. A fresh base still
        // gets one resolution on the changed network if no IPv4 result arrived.
        if dns.is_empty() && resolve_on_change {
            resolve_on_change = false;
            if watching && !servers.iter().any(|group: &Vec<SocketAddr>| group[0].is_ipv4()) {
                initial = false;
                dns = lookups();
            }
        }
        // Listening for a future interface does not itself produce a candidate.
        if dns.is_empty() && probes.is_empty() {
            // The watcher may stay idle or supply another base. Settle the last
            // batch here even when the watcher closed before its final response.
            if let Some(attempts) = round.lock().unwrap().finish() {
                log::warn!("Native STUN discovery: all {attempts} binding attempts failed");
            }
            source.take();
            if !watching { break; }
        }
        tokio::select! {
            Some(addresses)=dns.next(),if !dns.is_empty()=> {
                for server in addresses.into_iter().flatten() {
                    if server.is_empty() || servers.contains(&server) { continue; }
                    if initial {
                        for base in &config.bases {
                            probe(&mut probes, base, &server, false);
                        }
                    }
                    for base in &refreshed {
                        probe(&mut probes, base, &server, true);
                    }
                    servers.push(server);
                }
            }
            update=config.updates.recv(),if watching => {
                if let Some((base, queued_source)) = update {
                    source = Some(queued_source);
                    for server in &servers {
                        probe(&mut probes, &base, server, true);
                    }
                    if !servers.iter().any(|group: &Vec<SocketAddr>| group[0].is_ipv4()) {
                        resolve_on_change = true;
                    }
                    if !dns.is_empty() || resolve_on_change { refreshed.push(base); }
                } else {
                    watching = false;
                    if !initial { dns.clear(); }
                }
            }
            Some(())=probes.next(),if !probes.is_empty()=> {}
        }
    }
}

/// One system-resolver lookup on demand, scoped to the pair's initial ICE.
pub(super) async fn nat64(handle: Transport) {
    let prefixes = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host(("ipv4only.arpa.", 0)),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .map(|addresses| {
        super::nat64::discover(
            addresses
                .filter_map(|address| match address.ip() {
                    std::net::IpAddr::V6(ip) => Some(ip),
                    _ => None,
                }),
        )
    })
    .unwrap_or_default();
    let _ = deliver_nat64(&handle, prefixes).await;
}

pub(super) async fn deliver_nat64(
    handle: &Transport,
    prefixes: Vec<super::nat64::Prefix>,
) -> Result<()> {
    handle
        .call(move |engine| {
            if let Some(bootstrap) = &mut engine.nat64 {
                for alias in bootstrap.resolved(prefixes) {
                    engine.rtc.add_remote_candidate(alias);
                }
            }
            Ok(())
        })
        .await
}

fn binding_route(
    socket: usize,
    local: SocketAddr,
    server: SocketAddr,
) -> Result<(Message, Route, mpsc::Receiver<TaggedBytesMut>)> {
    let mut request = Message::new();
    request.build(&[Box::new(BINDING_REQUEST), Box::new(TransactionId::new())])?;
    let (replies, incoming) = mpsc::channel(8);
    Ok((request, Route { socket, local, server, replies }, incoming))
}

async fn binding(
    handle: Transport,
    base: Base,
    server: SocketAddr,
    linear: Option<Arc<Mutex<linear::Linear>>>,
    generation: Option<String>,
    round: &Mutex<DiscoveryRound>,
) -> Result<()> {
    let local = base.local;
    let (request, route, incoming) = binding_route(Arc::as_ptr(&base.socket) as usize, local, server)?;
    let transaction = request.transaction_id;
    let started_in = generation.clone();
    handle
        .call(move |e| {
            if let Some(ufrag) = started_in {
                ensure!(
                    e.refreshed_bases.is_some()
                        && e.rtc.direct_api().local_ice_credentials().ufrag == ufrag,
                    "interface discovery retired"
                );
            }
            e.discovery_routes.insert(transaction, route);
            Ok(())
        })
        .await?;
    let mut slot = None;
    let socket = Arc::downgrade(&base.socket);
    let result = observe(&socket, local, server, request, incoming, || {
        slot = linear.as_ref().and_then(|state| state.lock().unwrap().sent(local, server));
    })
    .await;
    let mapped = result.as_ref().ok().copied();
    let current = handle
        .call(move |e| {
            e.discovery_routes.remove(&transaction);
            if let Some(ufrag) = generation {
                if e.refreshed_bases.is_none()
                    || e.rtc.direct_api().local_ice_credentials().ufrag != ufrag
                {
                    return Ok(false);
                }
            }
            let registered = match mapped {
                Some(mapped) => e.admit_local_candidate(Candidate::server_reflexive(mapped, local, "udp")?),
                None => None,
            };
            if let Some(linear) = linear {
                let mut state = linear.lock().unwrap();
                if e.linear_current(state.ufrag()) {
                    for candidate in state.candidates(local, slot, mapped, registered)? {
                        e.emit(Event::Candidate(
                            e.handle.pair,
                            candidate,
                            Some(piik_core::wire::CandidateOrigin::Linear),
                        ));
                    }
                } else {
                    state.retire();
                }
            }
            Ok(true)
        })
        .await?;
    // Overlapping DNS groups await this same binding. Count it once, only
    // after the transport has confirmed the interface is still current.
    if current {
        round.lock().unwrap().record(result.is_ok());
    }
    result.map(|_| ())
}

async fn observe(
    socket: &Weak<UdpIo>,
    local: SocketAddr,
    server: SocketAddr,
    request: Message,
    mut incoming: mpsc::Receiver<TaggedBytesMut>,
    first_send: impl FnOnce(),
) -> Result<SocketAddr> {
    let mut first_send = Some(first_send);
    let mut client =
        ClientBuilder::new().build(Instant::now(), local, server, TransportProtocol::UDP)?;
    client.handle_write(TaggedMessage {
        now: Instant::now(),
        message: request,
    })?;
    loop {
        if let Some(event) = client.poll_event() {
            let StunEvent::Message(message) = event else {
                anyhow::bail!("binding transaction ended");
            };
            ensure!(message.typ == BINDING_SUCCESS, "binding rejected");
            let mut mapped = XorMappedAddress::default();
            mapped.get_from(&message)?;
            ensure!(
                mapped.ip.is_ipv4() == local.is_ipv4()
                    && !mapped.ip.is_unspecified()
                    && !mapped.ip.is_multicast()
                    && mapped.port != 0,
                "unusable mapped address"
            );
            return Ok(SocketAddr::new(mapped.ip, mapped.port));
        }
        while let Some(packet) = client.poll_write() {
            let socket = socket.upgrade().context("binding socket retired")?;
            if let Err(error) = socket.state.try_send(
                (&socket.socket).into(),
                &noq_udp::Transmit {
                    destination: server,
                    ecn: None,
                    contents: &packet.message,
                    segment_size: None,
                    src_ip: Some(local.ip()),
                },
            ) {
                // A full UDP send queue loses this request; the mature client
                // retains the transaction deadline/retransmission schedule.
                if error.kind() != std::io::ErrorKind::WouldBlock {
                    return Err(error.into());
                }
            } else if let Some(sent) = first_send.take() {
                sent();
            }
        }
        let deadline = client.poll_timeout().context("binding transaction ended")?;
        tokio::select! {
            _=tokio::time::sleep_until(deadline.into())=>client.handle_timeout(Instant::now())?,
            reply=incoming.recv()=>{let reply=reply.context("binding route retired")?;let _=client.handle_read(reply);}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_completed_round_without_a_mapping_reports_failures() {
        let mut round = DiscoveryRound::default();
        assert_eq!(round.finish(), None);
        for success in [false, true, false] { round.record(success); }
        assert_eq!(round.finish(), None);
        round.record(false);
        round.record(false);
        assert_eq!(round.finish(), Some(2));
        assert_eq!(round.finish(), None);
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn new_ipv4_base_resolves_again_after_empty_dns_and_retires_with_watcher() -> Result<()> {
        use crate::peer::{server_udp::ServerUdp, tests::support::endpoint};

        let fixed = ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
        let runtime = Runtime::new(Some(fixed));
        let (peer, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (updates, receiver) = mpsc::channel(1);
        let (base, generation) = peer.call(move |engine| {
            engine.refreshed_bases = Some(updates);
            let socket = engine.sockets[0].clone();
            Ok((Base { local: socket.local_addr()?, socket }, engine.rtc.direct_api().local_ice_credentials().ufrag))
        }).await?;
        let mut ice = IceServer::default();
        ice.urls.push("stun:observer.invalid:3478".into());
        let config = Config::new(vec![], &urls(&[ice]), generation.clone(), false, receiver);
        let (queries, mut requests) = mpsc::unbounded_channel::<oneshot::Sender<Vec<SocketAddr>>>();
        let mut discovery = Box::pin(gather_with(peer.clone(), config, peer.candidate_source(), move |_| {
            let (reply, addresses) = oneshot::channel();
            queries.send(reply).unwrap();
            async move { Ok(addresses.await.unwrap()) }
        }));
        assert!(futures_util::poll!(&mut discovery).is_pending());
        requests.try_recv()?.send(vec![]).unwrap();
        assert!(futures_util::poll!(&mut discovery).is_pending());
        assert!(requests.try_recv().is_err());
        assert_eq!(peer.initial_candidates.strong_count(), 1, "idle base receiver counted as gathering");

        let local = base.local;
        peer.call(move |engine| {
            engine.refreshed_bases.as_ref().unwrap().try_send((base, engine.initial_candidates.clone())).unwrap();
            Ok(())
        }).await?;
        assert_eq!(peer.initial_candidates.strong_count(), 2, "queued base did not hold gathering");
        assert!(futures_util::poll!(&mut discovery).is_pending());
        assert_eq!(peer.initial_candidates.strong_count(), 2, "refresh lookup lost gathering");
        let observer = UdpSocket::bind("127.0.0.1:0").await?;
        let silent = UdpSocket::bind(("127.0.0.2", observer.local_addr()?.port())).await?;
        requests.try_recv()?.send(vec![silent.local_addr()?, observer.local_addr()?]).unwrap();
        let task = tokio::spawn(discovery);
        let mapped: SocketAddr = "203.0.113.5:41000".parse()?;
        // Allow the real STUN client to exhaust retransmissions on the first address.
        tokio::time::timeout(Duration::from_secs(30), async {
            let mut bytes = [0; 1024];
            let (_, from) = silent.recv_from(&mut bytes).await?;
            assert_eq!(from, local);
            let (size, from) = observer.recv_from(&mut bytes).await?;
            assert_eq!(from, local);
            let mut request = Message::new();
            request.unmarshal_binary(&bytes[..size])?;
            let mut response = Message::new();
            response.build(&[
                Box::new(BINDING_SUCCESS), Box::new(request.transaction_id),
                Box::new(XorMappedAddress { ip: mapped.ip(), port: mapped.port() }),
            ])?;
            observer.send_to(&response.raw, from).await?;
            while let Some(event) = events.recv().await {
                if let Event::Candidate(_, c, None) = event {
                    if c.addr() == mapped {
                        assert_eq!(c.local(), local);
                        assert_eq!(c.ufrag(), Some(generation.as_str()));
                        return Ok::<_, anyhow::Error>(());
                    }
                }
            }
            anyhow::bail!("candidate stream closed");
        }).await??;
        // The resolved base stays cached while the watcher is idle.
        tokio::time::timeout(Duration::from_secs(2), async {
            while peer.initial_candidates.strong_count() != 1 { tokio::task::yield_now().await; }
        }).await.context("cached base kept gathering active")?;
        peer.call(|engine| {
            engine.stop_host_refresh();
            Ok(())
        }).await?;
        tokio::time::timeout(Duration::from_secs(2), task).await??;
        assert!(requests.recv().await.is_none());
        peer.close().await?;
        runtime.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn ordinary_transactions_emit_one_linear_batch_without_registering_fake_local_mappings(
    ) -> Result<()> {
        use crate::peer::{server_udp::ServerUdp, tests::support::endpoint};
        // An explicitly bound loopback socket exercises the same pump and
        // transaction routes without involving any external STUN destination.
        let fixed = ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
        let runtime = Runtime::new(Some(fixed));
        let (peer, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let Some(Event::Candidate(_, seed, None)) = events.recv().await else {
            anyhow::bail!("ordinary base missing")
        };
        let base = peer
            .call(|engine| {
                // Production selects only exclusive ordinary bases. This fixture
                // supplies loopback explicitly and enables only that eligibility.
                engine.linear_enabled = true;
                let socket = engine.sockets[0].clone();
                Ok(Base {
                    local: socket.local_addr()?,
                    socket,
                })
            })
            .await?;
        let local = base.local;
        let generation = seed.ufrag().unwrap().to_owned();
        let linear = Arc::new(Mutex::new(linear::Linear::new(generation.clone())));
        let mut servers = Vec::new();
        for _ in 0..4 {
            servers.push(UdpSocket::bind("127.0.0.1:0").await?);
        }
        let round = Mutex::new(DiscoveryRound::default());
        let mut bindings = Vec::new();
        let mut requests = Vec::new();
        for server in &servers {
            let mut binding = Box::pin(binding(
                peer.clone(),
                base.clone(),
                server.local_addr()?,
                Some(linear.clone()),
                None,
                &round,
            ));
            let mut bytes = [0; 1024];
            let (n, from) = tokio::select! {
                result = &mut binding => anyhow::bail!("binding ended before its response: {}",result.is_ok()),
                received = server.recv_from(&mut bytes) => received?,
            };
            let mut request = Message {
                raw: bytes[..n].to_vec(),
                ..Default::default()
            };
            request.decode()?;
            requests.push((request.transaction_id, from));
            bindings.push(binding);
        }
        // The first qualifying batch may arrive late while ICE is still checking.
        peer.call(|engine| {
            engine.stats_origin = Instant::now() - Duration::from_millis(5600);
            Ok(())
        })
        .await?;
        // Deliberately reverse completion; only original sends define the order.
        // The fourth server shares the first mapping and replies before that sample.
        for index in (0..4).rev() {
            let (transaction, from) = requests[index];
            let mut response = Message::new();
            response.build(&[
                Box::new(BINDING_SUCCESS),
                Box::new(transaction),
                Box::new(XorMappedAddress {
                    ip: "203.0.113.1".parse()?,
                    port: 40000 + (index % 3) as u16,
                }),
            ])?;
            servers[index].send_to(&response.raw, from).await?;
            bindings.pop().unwrap().await?;
        }
        assert!(round.lock().unwrap().succeeded);
        let emitted: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
            .filter_map(|event| match event {
                Event::Candidate(_, candidate, origin) => Some((candidate, origin)),
                _ => None,
            })
            .collect();
        assert_eq!(
            emitted
                .iter()
                .filter(|(_, origin)| origin.is_none())
                .count(),
            3
        );
        assert_eq!(
            emitted
                .iter()
                .filter(|(_, origin)| origin.is_some())
                .count(),
            16
        );
        assert!(emitted
            .iter()
            .all(|(candidate, _)| candidate.ufrag() == Some(generation.as_str())));
        for (candidate, origin) in &emitted {
            let signaled = crate::peer::signal_candidate(candidate.clone(), origin.clone());
            assert!(signaled.sdp_mid.is_none());
            assert_eq!(signaled.sdp_m_line_index, Some(0));
            assert_eq!(
                signaled.username_fragment.as_deref(),
                Some(generation.as_str())
            );
        }
        assert!(peer.current_candidate(generation.clone(), true).await);
        assert!(!peer.current_candidate("stale".into(), true).await);
        peer.create_channel("ordinary-owner").await?;
        let sdp = peer.offer()
            .await?
            .and_then(|offer| offer.sdp)
            .ok_or_else(|| anyhow!("missing local offer"))?;
        let mappings: Vec<_> = sdp
            .lines()
            .filter_map(|line| line.strip_prefix("a=candidate:"))
            .map(|line| Candidate::from_sdp_string(&format!("candidate:{line}")))
            .collect::<std::result::Result<_, _>>()?;
        let ports: HashSet<_> = mappings
            .iter()
            .filter(|candidate| candidate.kind() == str0m::CandidateKind::ServerReflexive)
            .map(|candidate| candidate.addr().port())
            .collect();
        assert_eq!(ports, HashSet::from([40000, 40001, 40002]));
        peer.close().await?;
        runtime.close().await;
        drop(base);
        UdpSocket::bind(local).await?;
        Ok(())
    }

    #[tokio::test]
    async fn ordinary_discovery_elects_one_complete_ipv4_base() -> Result<()> {
        use crate::peer::{server_udp::ServerUdp, tests::support::endpoint};
        use piik_core::wire::CandidateOrigin;

        const WAIT: Duration = Duration::from_secs(2);
        for first_step in [Some(0), None, Some(1)] {
            let bind = "127.0.0.1:0".parse()?;
            let fixed = ServerUdp::bind(&[(bind, None), (bind, None)])?;
            let runtime = Runtime::new(Some(fixed));
            let (peer, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
            let bases = peer
                .call(|engine| {
                    engine.linear_enabled = true;
                    engine
                        .sockets
                        .iter()
                        .map(|socket| {
                            Ok(Base {
                                socket: socket.clone(),
                                local: socket.local_addr()?,
                            })
                        })
                        .collect::<Result<Vec<_>>>()
                })
                .await?;
            let Some(Event::Candidate(_, seed, None)) = events.recv().await else {
                anyhow::bail!("ordinary base missing")
            };
            assert_eq!(seed.addr(), bases[0].local);
            let generation = seed.ufrag().unwrap().to_owned();
            let locals = [bases[0].local, bases[1].local];
            let mut servers = Vec::new();
            let mut configured = IceServer::default();
            for _ in 0..3 {
                let server = UdpSocket::bind(bind).await?;
                configured
                    .urls
                    .push(format!("stun:{}", server.local_addr()?));
                servers.push(server);
            }
            let config = Config::new(bases, &urls(&[configured]), generation.clone(), true, mpsc::channel(1).1);
            let mut discovery = tokio::spawn(gather(peer.clone(), config));

            let mut requests = [[None; 2]; 3];
            for (server, requests) in servers.iter().zip(&mut requests) {
                for _ in &locals {
                    let mut bytes = [0; 1024];
                    let (len, from) =
                        tokio::time::timeout(WAIT, server.recv_from(&mut bytes)).await??;
                    let mut request = Message::new();
                    request.unmarshal_binary(&bytes[..len])?;
                    let base = locals.iter().position(|local| *local == from).unwrap();
                    assert!(requests[base].replace(request.transaction_id).is_none());
                }
            }

            let winner = "203.0.113.2".parse()?;
            let mut predicted = Vec::new();
            for base in if first_step == Some(0) {
                [0, 1]
            } else {
                [1, 0]
            } {
                let (ip, start, step) = if base == 0 {
                    let Some(step) = first_step else { continue };
                    ("203.0.113.1".parse()?, 41000, step)
                } else {
                    (winner, 40000, 2)
                };
                // Literal STUN URLs become ready in configured order. Replies
                // arrive in reverse order on each base.
                for index in (0..3).rev() {
                    let mut response = Message::new();
                    response.build(&[
                        Box::new(BINDING_SUCCESS),
                        Box::new(requests[index][base].unwrap()),
                        Box::new(XorMappedAddress {
                            ip,
                            port: start + index as u16 * step,
                        }),
                    ])?;
                    servers[index].send_to(&response.raw, locals[base]).await?;
                }
                if base == 1 && first_step != Some(0) {
                    // Observe the second base's batch before allowing any
                    // qualifying replies from the other base.
                    tokio::time::timeout(WAIT, async {
                        while predicted.len() < 16 {
                            let event = events.recv().await.context("candidate stream closed")?;
                            if let Event::Candidate(_, candidate, Some(CandidateOrigin::Linear)) =
                                event
                            {
                                predicted.push(candidate);
                            }
                        }
                        Ok::<_, anyhow::Error>(())
                    })
                    .await??;
                }
            }
            if first_step.is_some() {
                tokio::time::timeout(WAIT, &mut discovery).await??;
            } else {
                discovery.abort();
                assert!(discovery.await.unwrap_err().is_cancelled());
            }
            while let Ok(event) = events.try_recv() {
                if let Event::Candidate(_, candidate, Some(CandidateOrigin::Linear)) = event {
                    predicted.push(candidate);
                }
            }
            assert_eq!(predicted.len(), 16, "first base step {first_step:?}");
            assert!(predicted.iter().all(|candidate| {
                candidate.addr().ip() == winner && candidate.ufrag() == Some(generation.as_str())
            }));
            assert_eq!(
                predicted
                    .iter()
                    .map(|candidate| candidate.addr().port())
                    .collect::<HashSet<_>>(),
                (1..=8)
                    .map(|n| 40000 - n * 2)
                    .chain((1..=8).map(|n| 40004 + n * 2))
                    .collect()
            );
            peer.close().await?;
            runtime.close().await;
        }
        Ok(())
    }

    #[tokio::test]
    async fn first_ice_connection_retires_linear_signaling_before_dtls() -> Result<()> {
        use crate::peer::{server_udp::ServerUdp, tests::support::endpoint};
        let fixed = ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
        let runtime = Runtime::new(Some(fixed));
        let (peer, _events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let generation = peer.call(|engine| {
            engine.linear_enabled = true;
            Ok(engine.rtc.direct_api().local_ice_credentials().ufrag)
        }).await?;
        assert!(peer.current_candidate(generation.clone(), true).await);
        peer.call(|engine| {
            engine.event(RtcEvent::IceConnectionStateChange(str0m::IceConnectionState::Connected));
            assert!(!engine.rtc.is_connected());
            Ok(())
        }).await?;
        assert!(!peer.current_candidate(generation, true).await);
        peer.close().await?;
        runtime.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn resumed_shared_socket_observes_a_changed_mapping_without_replacing_the_rtc() -> Result<()> {
        use crate::peer::tests::support::{endpoint, exchange, open};

        const WAIT: Duration = Duration::from_secs(5);
        let (runtime, bound) = Runtime::fixed_loopback()?;
        let (first, mut first_events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (second, mut second_events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (excluded, mut excluded_events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let remote = Runtime::ipv4_loopback();
        let (remote_peer, mut remote_events) = endpoint(&remote, first.pair).await?;
        let (left, right) = open(&first, &remote_peer, &mut remote_events).await?;
        assert!(first.selected_direct().await?);
        let generation = first.call(|e| Ok(e.rtc.direct_api().local_ice_credentials().ufrag)).await?;

        let silent = UdpSocket::bind("127.0.0.1:0").await?;
        let server = UdpSocket::bind("127.0.0.1:0").await?;
        let valid = format!("stun:{}", server.local_addr()?);
        let ice = [IceServer {
            urls: vec![format!("stun:{}", silent.local_addr()?), valid.clone(), valid],
            ..Default::default()
        }];
        let survivors = vec![(first.pair, first.instance), (second.pair, second.instance), (excluded.pair, Uuid::new_v4())];
        let mut last_transaction = None;
        let mut last_silent = None;
        for (port, changed) in [(42000, true), (42001, true), (42001, false)] {
            runtime.observe_after_resume(survivors.clone(), &ice).await;
            let mut bytes = [0; 1024];
            // The first configured server resolves and receives requests, but stays
            // silent. The other group must provide the mapping before it exhausts.
            last_silent = Some(tokio::time::timeout(WAIT, async {
                loop {
                    let (len, from) = silent.recv_from(&mut bytes).await?;
                    assert_eq!(from, bound);
                    let mut request = Message::new();
                    request.unmarshal_binary(&bytes[..len])?;
                    if Some(request.transaction_id) != last_silent {
                        return Ok::<_, anyhow::Error>(request.transaction_id);
                    }
                }
            }).await??);
            let request = tokio::time::timeout(WAIT, async {
                loop {
                    let (len, from) = server.recv_from(&mut bytes).await?;
                    assert_eq!(from, bound);
                    let mut request = Message::new();
                    request.unmarshal_binary(&bytes[..len])?;
                    if Some(request.transaction_id) != last_transaction {
                        return Ok::<_, anyhow::Error>(request);
                    }
                }
            }).await??;
            last_transaction = Some(request.transaction_id);
            let ip = "203.0.113.21".parse()?;
            let mut response = Message::new();
            response.build(&[
                Box::new(BINDING_SUCCESS),
                Box::new(request.transaction_id),
                Box::new(XorMappedAddress { ip, port }),
            ])?;
            server.send_to(&response.raw, bound).await?;

            for (peer, events) in [(&first, &mut first_events), (&second, &mut second_events)] {
                let observation = async {
                    loop {
                        match events.recv().await.context("transport retired")? {
                            Event::ResumeCandidate(id, instance, candidate) => {
                                return Ok::<_, anyhow::Error>((id, instance, candidate));
                            }
                            _ => continue,
                        }
                    }
                };
                if !changed {
                    assert!(tokio::time::timeout(Duration::from_millis(250), observation).await.is_err(),
                        "unchanged mapping emitted another candidate");
                    continue;
                }
                let (id, instance, candidate) = tokio::time::timeout(WAIT, observation).await??;
                assert_eq!((id, instance), (peer.pair, peer.instance));
                assert_eq!(candidate.addr(), SocketAddr::new(ip, port));
            }
            while let Ok((len, _)) = server.try_recv_from(&mut bytes) {
                let mut retry = Message::new();
                retry.unmarshal_binary(&bytes[..len])?;
                assert_eq!(retry.transaction_id, request.transaction_id, "overlapping URLs or pairs duplicated the transaction");
            }
            while let Ok((len, _)) = silent.try_recv_from(&mut bytes) {
                let mut request = Message::new();
                request.unmarshal_binary(&bytes[..len])?;
                assert_eq!(Some(request.transaction_id), last_silent, "silent transaction was duplicated");
            }
            assert!(!std::iter::from_fn(|| excluded_events.try_recv().ok())
                .any(|event| matches!(event, Event::ResumeCandidate(..))));
        }
        assert_eq!(first.call(|e| Ok(e.rtc.direct_api().local_ice_credentials().ufrag)).await?, generation);
        assert!(first.selected_direct().await?);
        exchange(&left, &right, "same data channel after resume").await?;
        remote.close().await;
        runtime.close().await;
        Ok(())
    }

    #[test]
    fn ice_urls_keep_endpoints_and_configured_credentials() -> Result<()> {
        let mut parsed = Vec::new();
        for (raw, is_turn, host, port) in [
            ("stun:localhost", false, "localhost", 3478),
            ("STUN:localhost:1234", false, "localhost", 1234),
            ("stun:127.0.0.1:1", false, "127.0.0.1", 1),
            ("stun:[::1]", false, "::1", 3478),
            ("stun:[2001:db8::1]:1234", false, "2001:db8::1", 1234),
            ("turn:localhost", true, "localhost", 3478),
            ("turn:localhost?transport=tcp", true, "localhost", 3478),
            ("turns:localhost", true, "localhost", 5349),
            ("turns:localhost:443?transport=tcp", true, "localhost", 443),
            (
                "turn:localhost:65535?transport=udp",
                true,
                "localhost",
                65535,
            ),
            ("turn:[::1]?transport=udp", true, "::1", 3478),
        ] {
            let server = IceServer {
                urls: vec![raw.into()],
                username: "configured-user".into(),
                credential: "configured-password".into(),
            };
            let result = urls(&[server]);
            assert_eq!(result.len(), 1, "{raw}");
            let result = &result[0];
            assert_eq!(
                (result.is_turn, result.host.as_str(), result.port),
                (is_turn, host, port),
                "{raw}"
            );
            assert_eq!(result.username, "configured-user");
            assert_eq!(result.password, "configured-password");
            parsed.push(result.clone());
        }
        let stun = Config::new(Vec::new(), &parsed, String::new(), false, mpsc::channel(1).1);
        assert_eq!(stun.urls.len(), parsed.iter().filter(|url| !url.is_turn).count());
        assert!(stun.urls.iter().all(|url| !url.is_turn));
        Ok(())
    }

    #[test]
    fn only_distinct_usable_servers_spend_the_lookup_budget() -> Result<()> {
        let limit = super::super::super::MAX_ICE_CANDIDATES;
        let mut server = IceServer {
            urls: (0..limit).map(|i| format!("stuns:unused-{i}.test")).collect(),
            ..Default::default()
        };
        server.urls.extend(["stun:first.test".into(), "stun:first.test:3478".into()]);
        server.urls.extend((0..limit).map(|i| format!("stun:usable-{i}.test")));
        server.validate_configuration()?;
        let usable = urls(&[server]);
        assert_eq!(usable.len(), limit);
        assert_eq!(usable[0].host, "first.test");
        assert_eq!(usable[1].host, "usable-0.test");
        assert_eq!(usable.last().unwrap().host, format!("usable-{}.test", limit - 2));
        Ok(())
    }

    #[test]
    fn repeated_ice_urls_keep_room_for_other_servers_and_distinct_turn_accounts() {
        let mut repeated = IceServer {
            urls: vec!["stun:first.test".into(); super::super::super::MAX_ICE_CANDIDATES],
            ..Default::default()
        };
        repeated.urls.push("stun:second.test".into());
        let turn = |name: &str| IceServer {
            urls: vec!["turn:relay.test".into()],
            username: name.into(),
            credential: "test".into(),
        };
        let usable = urls(&[repeated, turn("first"), turn("first"), turn("second")]);
        assert_eq!(usable.len(), 4);
        assert_eq!(usable[0].host, "first.test");
        assert_eq!(usable[1].host, "second.test");
        assert_eq!(usable[2].username, "first");
        assert_eq!(usable[3].username, "second");
    }

    #[test]
    fn shared_ice_configuration_preserves_browser_urls_and_requires_turn_credentials() -> Result<()> {
        let mut server = IceServer {
            urls: vec!["stun:[::1]:3478".into(), "stuns:example.test".into()],
            ..IceServer::default()
        };
        server.validate_configuration()?;
        server.urls.push("stun:example.test:0".into());
        assert!(server.validate_configuration().is_err());
        server.urls = vec!["turn:example.test".into(), "turns:example.test?transport=tcp".into()];
        for (username, credential) in [("", ""), ("u", ""), ("", "p"), ("u", "p")] {
            server.username = username.into();
            server.credential = credential.into();
            assert_eq!(server.validate_configuration().is_ok(), !username.is_empty() && !credential.is_empty());
        }
        Ok(())
    }

    #[test]
    fn unsupported_and_invalid_ice_urls_leave_other_configured_servers_usable() -> Result<()> {
        for (raw, unsupported) in [
            ("stuns:localhost", true),
            ("turns:localhost?transport=udp", true),
            ("", false),
            ("stun:", false),
            ("stun://localhost", false),
            ("stun:localhost:0", false),
            ("stun:127.0.0.1:0", false),
            ("stun:[::1]:0", false),
            ("stun:localhost:abc", false),
            ("stun:localhost:65536", false),
            ("stun:[::1]:123:", false),
            ("stun:localhost/path", false),
            ("stun:fixture:dummy@localhost:1234", false),
            ("stun:localhost#fragment", false),
            ("turn:fixture:dummy@[::1]:1234/path#fragment", false),
            ("stun:localhost?transport=udp", false),
            ("stun:localhost?transport=tcp", false),
            ("turn:localhost?trans=udp", false),
            ("turn:localhost?transport=ip", false),
            ("turn:localhost?transport=udp&another=1", false),
        ] {
            let server = IceServer {
                urls: vec![raw.into(), "stun:localhost".into()],
                ..Default::default()
            };
            let result = IceServerUrl::parse(raw, &server);
            if unsupported {
                assert!(result?.is_none(), "{raw}");
            } else {
                assert!(result.is_err(), "{raw}");
            }
            let retained = urls(&[server]);
            assert_eq!(retained.len(), 1, "{raw}");
            assert_eq!(retained[0].host, "localhost");
        }
        Ok(())
    }
}
