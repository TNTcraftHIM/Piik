//! Optional default-gateway mapping for an actual IPv4 socket.
use super::{transport::Transport, MAX_ICE_CANDIDATES};
use crate::diagnostics::{rtc_pair, RtcPairEvent};
use netwatch::interfaces::HomeRouter;
use portmapper::Client;
use std::{
    net::{IpAddr, SocketAddr, SocketAddrV4},
    num::NonZeroU16,
    sync::{Arc, Mutex, OnceLock},
};
use str0m::{net::Protocol, Candidate, CandidateKind};
use tokio::{
    sync::watch,
    task::{JoinHandle, JoinSet},
};

// The gateway lookup names an interface before a matching host is available.
// Even the same socket and address can belong to a later publisher.
pub(super) type Publisher = Arc<Route>;

#[derive(Default)]
pub(super) struct Route {
    selected: OnceLock<IpAddr>,
    // The pump and the lookup can finish in either order. Serialize the
    // latest nonempty host batch with publication, never with the OS lookup.
    observed: Mutex<Vec<IpAddr>>,
}

impl Route {
    fn lost(&self, hosts: impl Iterator<Item = IpAddr>, unavailable: impl FnOnce(IpAddr) -> bool) -> bool {
        let mut hosts = hosts.peekable();
        if hosts.peek().is_none() { return false; }
        let known = self.selected.get().copied().or_else(|| {
            let mut observed = self.observed.lock().unwrap();
            let selected = self.selected.get().copied();
            if selected.is_none() {
                observed.clear();
                observed.extend(hosts.by_ref());
            }
            selected
        });
        known.is_some_and(|ip| !hosts.any(|host| host == ip) && unavailable(ip))
    }

    fn select(&self, ip: IpAddr, unavailable: impl FnOnce(IpAddr) -> bool) -> bool {
        let mut observed = self.observed.lock().unwrap();
        if !observed.is_empty() && !observed.contains(&ip) && unavailable(ip) {
            return false;
        }
        *observed = Vec::new();
        self.selected.set(ip).is_ok()
    }
}

pub(super) struct Mapping {
    base: Publisher,
    // Replayed to new users of this socket only while its publisher is alive.
    pub(super) published: Option<Candidate>,
    client: Arc<OnceLock<Client>>,
    candidates: watch::Sender<Vec<SocketAddr>>,
    watcher: JoinHandle<()>,
}

impl Mapping {
    pub(super) fn start(candidate: &Candidate, transport: Transport) -> Option<Self> {
        let base = eligible(candidate)?.clone();
        Some(Self::with_lookup(base, transport, HomeRouter::new))
    }

    pub(super) fn route_ip(&self) -> Option<IpAddr> { self.base.selected.get().copied() }

    pub(super) fn lost(&self, hosts: impl Iterator<Item = IpAddr>, unavailable: impl FnOnce(IpAddr) -> bool) -> bool {
        self.base.lost(hosts, unavailable)
    }

    // Only select_base holds the receiver. While it is waiting, a resume
    // must retry discovery even if the previous route's address still binds.
    pub(super) fn selecting(&self) -> bool { !self.candidates.is_closed() }

    fn finished(&self) -> bool { self.watcher.is_finished() }

    pub(super) fn owns(&self, publisher: &Publisher) -> bool { Arc::ptr_eq(&self.base, publisher) }

    /// One lookup serves all the pairs sharing a socket. Retire its observation
    /// with it before offering new interfaces to the replacement.
    pub(super) async fn refresh(
        slot: &mut Option<Self>,
        lost: impl FnOnce(&Self) -> bool,
    ) {
        if let Some(mapping) = slot {
            if mapping.finished() || lost(mapping) {
                mapping.close().await;
                *slot = None;
            }
        }
    }

    // A lookup without a default route ends before it owns a base or a lease.
    // A newly admitted IPv4 host can now have a gateway.
    pub(super) fn observe_or_start(
        slot: &mut Option<Self>,
        candidate: &Candidate,
        start: impl FnOnce() -> Option<Self>,
    ) {
        if let Some(mapping) = slot.as_ref().filter(|m| !m.finished() || m.route_ip().is_some()) {
            mapping.observe(candidate);
        } else if eligible(candidate).is_some() {
            *slot = start();
        }
    }

    fn observe(&self, candidate: &Candidate) {
        if !self.selecting() { return; }
        let Some(host) = eligible(candidate) else { return };
        let addr = host.addr();
        if self.route_ip().is_some_and(|ip| ip != addr.ip()) { return; }
        // Keep the most recently observed distinct bases. A repeat at the
        // front of a new batch must survive later additions to that batch.
        self.candidates.send_if_modified(|hosts| {
            if let Some(index) = hosts.iter().position(|&host| host == addr) {
                hosts[index..].rotate_left(1);
                return false; // Only the eviction order changed.
            }
            if hosts.len() == MAX_ICE_CANDIDATES { hosts.remove(0); }
            hosts.push(addr);
            true
        });
    }

    fn with_lookup(
        base: Candidate,
        transport: Transport,
        lookup: impl FnOnce() -> Option<HomeRouter> + Send + 'static,
    ) -> Self {
        let (candidates, pending) = watch::channel(vec![base.addr()]);
        let client = Arc::new(OnceLock::new());
        let worker = Arc::clone(&client);
        let route = Arc::new(Route::default());
        let publisher = route.clone();
        let watcher = tokio::spawn(async move {
            let Some(base) = select_base(
                lookup, pending, &publisher, super::transport::Engine::gateway_source_unavailable, HomeRouter::new,
            ).await else {
                return;
            };
            let port =
                NonZeroU16::new(base.port()).expect("eligible host candidate has a port");
            let worker = worker.get_or_init(Client::default);
            let addresses = worker.watch_external_address();
            if let Ok(Ok(probe)) = worker.probe().await {
                rtc_pair(
                    transport.pair,
                    RtcPairEvent::GatewayProbe {
                        upnp: probe.upnp,
                        pcp: probe.pcp,
                        nat_pmp: probe.nat_pmp,
                    },
                );
            }
            worker.update_local_port(port);
            forward(publisher, base, addresses, transport).await;
        });
        Self {
            base: route,
            published: None,
            client,
            candidates,
            watcher,
        }
    }

    pub(super) fn cancel(&self) {
        self.watcher.abort();
    }

    pub(super) async fn close(&mut self) {
        self.cancel();
        let _ = (&mut self.watcher).await;
        if let Some(client) = self.client.get() {
            // The SDK deactivates the mapping on a best-effort basis.
            client.deactivate();
        }
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        self.cancel();
    }
}

fn eligible(candidate: &Candidate) -> Option<&Candidate> {
    if candidate.proto() != Protocol::Udp
        || candidate.kind() != CandidateKind::Host
        || !candidate.addr().is_ipv4()
    {
        return None;
    }
    Some(candidate)
}

async fn select_base(
    lookup: impl FnOnce() -> Option<HomeRouter> + Send + 'static,
    mut candidates: watch::Receiver<Vec<SocketAddr>>,
    route: &Route,
    unavailable: impl Fn(IpAddr) -> bool,
    retry: impl FnOnce() -> Option<HomeRouter> + Send + 'static,
) -> Option<SocketAddr> {
    // Dropping the set cancels a queued lookup. A lookup already in the OS
    // owns no peer resources and cannot publish after this watcher retires.
    let mut task = JoinSet::new();
    let ipv4 = |router: HomeRouter| match router {
        HomeRouter { gateway: IpAddr::V4(_), my_ip: Some(ip @ IpAddr::V4(_)) } => Some(ip),
        _ => None,
    };
    task.spawn_blocking(lookup);
    let mut local = ipv4(task.join_next().await?.ok()??)?;
    // A newer observation confirmed that the first address disappeared.
    // Retry once with the observed bases still intact.
    if !route.select(local, &unavailable) {
        task.spawn_blocking(retry);
        local = ipv4(task.join_next().await?.ok()??)?;
        if !route.select(local, unavailable) { return None; }
    }
    loop {
        if let Some(addr) = candidates.borrow_and_update().iter().find(|addr| addr.ip() == local) {
            return Some(*addr);
        }
        candidates.changed().await.ok()?;
    }
}

// Withdrawal clears replay for future pairs. It does not revoke working ICE paths.
async fn forward(
    publisher: Publisher,
    local: SocketAddr,
    mut addresses: watch::Receiver<Option<SocketAddrV4>>,
    transport: Transport,
) {
    while addresses.changed().await.is_ok() {
        let candidate = match *addresses.borrow_and_update() {
            Some(mapped) => match Candidate::server_reflexive(mapped.into(), local, "udp") {
                Ok(candidate) => Some(candidate),
                Err(_) => continue,
            },
            None => None,
        };
        if transport.update_gateway(&publisher, candidate).await.is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer::{tests::support::endpoint, transport::Runtime, Event};
    use anyhow::{anyhow, ensure, Result};
    use std::{net::SocketAddr, time::Duration};
    use tokio::sync::{mpsc, oneshot};
    use uuid::Uuid;

    fn publisher(ip: IpAddr) -> Publisher {
        Arc::new(Route { selected: OnceLock::from(ip), ..Route::default() })
    }

    fn unexpected_retry() -> Option<HomeRouter> { panic!("unexpected gateway lookup") }

    #[tokio::test]
    async fn lookup_needs_a_new_observation_and_confirmed_loss_to_retry() -> Result<()> {
        let a = IpAddr::from([192, 0, 2, 1]);
        let b = IpAddr::from([192, 0, 2, 2]);
        let router = |ip| Some(HomeRouter {
            gateway: IpAddr::from([192, 0, 2, 254]),
            my_ip: Some(ip),
        });
        for (observed, lost, next, expected) in [
            (None, false, None, Some(a)),
            (Some(a), false, None, Some(a)),
            (Some(b), false, None, Some(a)),
            (Some(b), true, Some(b), Some(b)),
            (Some(b), true, Some(a), None),
        ] {
            let route = Route::default();
            assert!(!route.lost(observed.into_iter(), |_| panic!("no result yet")));
            let (_, rx) = watch::channel(vec![SocketAddr::new(a, 41000), SocketAddr::new(b, 41000)]);
            let selected = select_base(move || router(a), rx, &route, |ip| {
                assert_eq!(observed, Some(b));
                assert_eq!(ip, a);
                lost
            }, move || router(next.expect("healthy base must not cause a retry"))).await;
            assert_eq!(selected.map(|addr| addr.ip()), expected);
            assert_eq!(route.selected.get().copied(), expected);
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_reobserved_gateway_base_survives_the_rest_of_the_batch() -> Result<()> {
        let host = |n: usize| -> Result<Candidate> {
            let ip = std::net::Ipv4Addr::from(u32::from(std::net::Ipv4Addr::new(198, 51, 100, 0)) + n as u32);
            Ok(Candidate::host(SocketAddr::new(ip.into(), 41000), "udp")?)
        };
        let first = host(1)?;
        let later = host(MAX_ICE_CANDIDATES + 1)?;
        let (candidates, mut pending) = watch::channel(vec![first.addr()]);
        let mapping = Mapping {
            base: Arc::new(Route::default()),
            published: None,
            client: Arc::new(OnceLock::new()),
            candidates,
            watcher: tokio::spawn(std::future::pending::<()>()),
        };
        for n in 2..=MAX_ICE_CANDIDATES {
            mapping.observe(&host(n)?);
        }
        // A sibling reports the still-current base before a new interface.
        assert!(!mapping.lost([first.addr().ip(), later.addr().ip()].into_iter(), |_| unreachable!()));
        mapping.observe(&first);
        mapping.observe(&later);
        assert!(mapping.base.select(first.addr().ip(), |_| unreachable!()));
        let bases = pending.borrow_and_update();
        assert_eq!(bases.len(), MAX_ICE_CANDIDATES);
        assert!(bases.contains(&first.addr()));
        assert!(bases.contains(&later.addr()));
        Ok(())
    }

    // A new pair gets a fresh interface snapshot even when signaling never went away.
    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn a_shared_add_recovers_when_the_gateway_lookup_named_a_departed_address() -> Result<()> {
        shared_add_after_departure(LookupOrder::Returned).await
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn a_shared_add_replaces_a_queued_host_before_the_gateway_lookup_returns() -> Result<()> {
        shared_add_after_departure(LookupOrder::PendingWithOldHost).await
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn second_shared_add_precedes_late_gateway_result() -> Result<()> {
        shared_add_after_departure(LookupOrder::PendingWithNewHost).await
    }

    #[cfg(not(target_os = "android"))]
    #[derive(Clone, Copy)]
    enum LookupOrder { Returned, PendingWithOldHost, PendingWithNewHost }

    #[cfg(not(target_os = "android"))]
    async fn shared_add_after_departure(order: LookupOrder) -> Result<()> {
        use netwatch::interfaces::State;
        use piik_core::wire::{PairInfo, UdpPreparation};

        let delayed = !matches!(order, LookupOrder::Returned);
        let mut interfaces = State::fake();
        if delayed { interfaces.interfaces.clear(); }
        let stale = ["192.0.2.1", "198.51.100.1"].into_iter()
            .map(|s| s.parse::<IpAddr>().unwrap())
            .find(|ip| !interfaces.interfaces.values().any(|i| i.addrs().any(|a| a.addr() == *ip)))
            .unwrap();
        let (current, route) = watch::channel(stale);
        let available = route.clone();
        let (entered, waiting) = oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel::<()>();
        let first_gate = std::sync::Mutex::new(delayed.then_some((entered, gate)));
        let (started, mut starts) = mpsc::unbounded_channel();
        let (selected, mut choices) = mpsc::unbounded_channel();
        let mut runtime = Runtime::with_mapping(None, move |addr| {
            if addr.ip() == stale && *available.borrow() != stale { Err(std::io::ErrorKind::AddrNotAvailable.into()) } else { Ok(()) }
        }, move |host, _| {
            let (candidates, pending) = watch::channel(vec![host.addr()]);
            let base = Arc::new(Route::default());
            started.send((host.addr(), candidates.clone(), base.clone())).unwrap();
            let gate = first_gate.lock().unwrap().take();
            let route = route.clone();
            let selected = selected.clone();
            let publisher = base.clone();
            let watcher = tokio::spawn(async move {
                // Exercise the real blocking lookup and candidate loop, never a port mapper.
                let current = route.clone();
                let retry = route.clone();
                let router = move || {
                    // Take the answer before blocking: the later Add must not change this lookup's result.
                    let ip = *route.borrow();
                    if let Some((entered, gate)) = gate {
                        entered.send(()).ok()?;
                        gate.recv_timeout(Duration::from_secs(10)).ok()?;
                    }
                    Some(HomeRouter {
                        gateway: IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                        my_ip: Some(ip),
                    })
                };
                let unavailable = |ip| ip == stale && *current.borrow() != stale;
                let lookup = move || Some(HomeRouter {
                    gateway: IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                    my_ip: Some(*retry.borrow()),
                });
                if let Some(candidate) = select_base(router, pending, &publisher, unavailable, lookup).await {
                    let _ = selected.send(candidate);
                    std::future::pending::<()>().await;
                }
            });
            Some(Mapping { base, published: None, client: Arc::new(OnceLock::new()), candidates, watcher })
        });
        runtime.test_binds = Some(&["0.0.0.0:0"]);
        let fresh = IpAddr::from([203, 0, 113, 2]);
        runtime.test_shared_host = match order {
            LookupOrder::Returned => None,
            LookupOrder::PendingWithOldHost => Some(stale),
            LookupOrder::PendingWithNewHost => Some(fresh),
        };
        runtime.test_interfaces = Some(n0_watcher::Watchable::new(interfaces));
        let (mut driver, mut events, _signals, _stop) = crate::peer::tests::driver();
        std::mem::replace(&mut driver.transport, runtime).close().await;
        let plan = || PairInfo {
            id: Uuid::new_v4(), peer_id: Uuid::new_v4(), rooms: vec![], incoming: vec![], outgoing: vec![],
            udp_preparation: Some(UdpPreparation(Uuid::new_v4())),
            can_receive_large_h264: false, can_receive_video_layers: false,
        };
        let first = plan();
        driver.create_pair(&first).await?;
        let retained = driver.pairs[&first.id].pc.instance;
        let (host, inbox, base) = starts.try_recv()?;
        let expected = if delayed {
            tokio::time::timeout(Duration::from_secs(3), waiting).await??;
            assert_eq!(host.ip() == stale, matches!(order, LookupOrder::PendingWithOldHost));
            assert_eq!(&*inbox.borrow(), &[host]);
            assert!(base.selected.get().is_none());
            assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|e| matches!(e,
                Event::Candidate(id, c, _) if id == first.id && c.kind() == CandidateKind::Host && c.addr() == host)));
            driver.transport.test_shared_host = Some(fresh);
            SocketAddr::new(fresh, host.port())
        } else {
            assert_ne!(host.ip(), stale);
            // The first lookup has already returned and is waiting for its host.
            tokio::time::timeout(Duration::from_secs(3), async {
                while base.selected.get().is_none() { tokio::task::yield_now().await; }
            }).await?;
            assert!(!inbox.is_closed());
            assert_eq!(base.selected.get(), Some(&stale));
            host
        };
        current.send_replace(expected.ip());

        let second = plan();
        driver.create_pair(&second).await?;
        assert_eq!(driver.pairs[&first.id].pc.instance, retained);
        assert!(driver.pairs[&second.id].pc.shares_ipv4());
        let hosts: Vec<_> = std::iter::from_fn(|| events.try_recv().ok()).filter_map(|event| match event {
            Event::Candidate(id, c, _) if id == second.id && c.kind() == CandidateKind::Host => Some(c.addr()),
            _ => None,
        }).collect();
        if delayed {
            assert_eq!(hosts, [expected]);
            assert!(inbox.borrow().contains(&expected));
            assert!(base.selected.get().is_none());
            release.send(()).unwrap();
        } else {
            assert!(hosts.contains(&expected));
        }
        let choice = tokio::time::timeout(Duration::from_secs(3), choices.recv()).await;
        driver.transport.close().await;
        assert_eq!(choice.ok().flatten(), Some(expected), "the second Add never selected the current gateway base");
        Ok(())
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn a_new_shared_pair_checks_the_gateway_base_without_a_resume() -> Result<()> {
        check_shared_gateway(false).await
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn a_refreshed_ipv4_host_checks_the_shared_gateway_without_a_resume() -> Result<()> {
        check_shared_gateway(true).await
    }

    #[cfg(not(target_os = "android"))]
    async fn check_shared_gateway(refresh: bool) -> Result<()> {
        use netwatch::interfaces::State;
        use piik_core::wire::{PairInfo, UdpPreparation};
        use std::io::ErrorKind;

        let interfaces = State::fake();
        let stale = ["192.0.2.1:0", "198.51.100.1:0"].into_iter()
            .map(|s| s.parse::<SocketAddr>().unwrap())
            .find(|s| !interfaces.interfaces.values().any(|i| i.addrs().any(|ip| ip.addr() == s.ip())))
            .unwrap();
        let (started, mut starts) = mpsc::unbounded_channel();
        let (probes, mut checked) = mpsc::unbounded_channel();
        let (result, answers) = watch::channel(None::<ErrorKind>);
        let first = std::sync::atomic::AtomicBool::new(true);
        let mut runtime = Runtime::with_mapping(None, move |address| {
            probes.send(address).unwrap();
            match *answers.borrow() {
                Some(kind) => Err(kind.into()),
                None => Ok(()),
            }
        }, move |host, _| {
            let (updates, mut held) = watch::channel(());
            // The old publisher is still alive on a departed interface.
            let base = if first.swap(false, std::sync::atomic::Ordering::Relaxed) {
                SocketAddr::new(stale.ip(), host.addr().port())
            } else { host.addr() };
            let publisher = publisher(base.ip());
            started.send((base, publisher.clone(), updates)).unwrap();
            Some(Mapping {
                base: publisher,
                published: None,
                client: Arc::new(OnceLock::new()),
                candidates: watch::channel(vec![]).0,
                watcher: tokio::spawn(async move { let _ = held.changed().await; }),
            })
        });
        runtime.test_binds = Some(&["0.0.0.0:0"]);
        runtime.test_interfaces = Some(n0_watcher::Watchable::new(interfaces.clone()));
        let (mut driver, mut events, _signals, _stop) = crate::peer::tests::driver();
        std::mem::replace(&mut driver.transport, runtime).close().await;
        let plan = || PairInfo {
            id: Uuid::new_v4(), peer_id: Uuid::new_v4(), rooms: vec![], incoming: vec![], outgoing: vec![],
            udp_preparation: Some(UdpPreparation(Uuid::new_v4())),
            can_receive_large_h264: false, can_receive_video_layers: false,
        };
        let retained = plan();
        driver.create_pair(&retained).await?;
        let pc = driver.pairs[&retained.id].pc.clone();
        let (old, prior, old_updates) = starts.try_recv()?;
        let mut empty = interfaces.clone();
        empty.interfaces.clear();
        let answers: &[Option<ErrorKind>] = if refresh {
            &[None, Some(ErrorKind::AddrNotAvailable)]
        } else {
            &[None, Some(ErrorKind::PermissionDenied), Some(ErrorKind::AddrInUse), Some(ErrorKind::AddrNotAvailable)]
        };
        for &answer in answers {
            result.send_replace(answer);
            // A fresh watcher starts empty so its first change delivers the new
            // address through RefreshedHosts, never through Add.
            let snapshot = if refresh { empty.clone() } else { interfaces.clone() };
            driver.transport.test_interfaces = Some(n0_watcher::Watchable::new(snapshot));
            driver.create_pair(&plan()).await?;
            if refresh {
                assert!(checked.try_recv().is_err() && !old_updates.is_closed());
                driver.transport.test_interfaces.as_ref().unwrap().set(interfaces.clone()).unwrap();
                assert_eq!(tokio::time::timeout(Duration::from_secs(3), checked.recv()).await?, Some(stale));
                // The probe runs inside the update. Wait for its whole turn, including retirement.
                pc.connection_metrics().await?;
            } else {
                assert_eq!(checked.try_recv()?, stale);
            }
            if answer != Some(ErrorKind::AddrNotAvailable) {
                assert!(starts.try_recv().is_err() && !old_updates.is_closed());
            }
        }
        let (fresh, current, updates) = starts.try_recv()?;
        assert!(old_updates.is_closed());
        assert_ne!(old.ip(), fresh.ip());
        assert_eq!(old.port(), fresh.port());

        // An update or a withdrawal already queued by the retired publisher
        // must not displace the new mapping replayed to the next sibling.
        let mapped = SocketAddr::new(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), fresh.port());
        pc.update_gateway(&current, Some(Candidate::server_reflexive(mapped, fresh, "udp")?)).await?;
        let late = SocketAddr::new(mapped.ip(), if mapped.port() == 1234 { 1235 } else { 1234 });
        pc.update_gateway(&prior, Some(Candidate::server_reflexive(late, old, "udp")?)).await?;
        pc.update_gateway(&prior, None).await?;
        let same_address = publisher(fresh.ip());
        pc.update_gateway(&same_address, Some(Candidate::server_reflexive(late, fresh, "udp")?)).await?;
        pc.update_gateway(&same_address, None).await?;
        let next = plan();
        driver.create_pair(&next).await?;
        assert!(checked.try_recv().is_err() && starts.try_recv().is_err() && !updates.is_closed());
        assert_eq!(pc.instance, driver.pairs[&retained.id].pc.instance);
        // Check live delivery as well as replay, even if a later withdrawal cleared the cache.
        let mut live = false;
        let mut replayed = false;
        while let Ok(event) = events.try_recv() {
            if let Event::Candidate(id, c, _) = event {
                assert_ne!(c.addr(), late, "retired gateway publisher reached a peer");
                if c.addr() == mapped && c.local() == fresh {
                    live |= id != next.id;
                    replayed |= id == next.id;
                }
            }
        }
        assert!(live && replayed);
        pc.update_gateway(&current, None).await?;
        let cleared = plan();
        driver.create_pair(&cleared).await?;
        assert!(!std::iter::from_fn(|| events.try_recv().ok()).any(|event| matches!(event,
            Event::Candidate(id, c, _) if id == cleared.id && c.addr() == mapped)));
        driver.transport.close().await;
        Ok(())
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn resume_admits_one_gateway_mapping_for_two_existing_pairs() -> Result<()> {
        use netwatch::interfaces::State;
        use std::sync::atomic::{AtomicBool, Ordering};
        use piik_core::wire::{PairInfo, UdpPreparation};

        let (leases, mut starts) = mpsc::unbounded_channel();
        let first_start = AtomicBool::new(true);
        let mut runtime = Runtime::with_mapping(None, |_| Err(std::io::ErrorKind::AddrNotAvailable.into()), move |host, transport| {
            let waiting_for_base = first_start.swap(false, Ordering::Relaxed);
            let (updates, mut addresses) = watch::channel(None);
            let (candidates, observations) = watch::channel(vec![]);
            leases.send((host.addr(), updates)).unwrap();
            let base = publisher(host.addr().ip());
            Some(Mapping {
                base: base.clone(),
                published: None,
                client: Arc::new(OnceLock::new()),
                candidates,
                watcher: if waiting_for_base {
                    tokio::spawn(async move {
                        let _ = addresses.changed().await;
                        drop(observations);
                    })
                } else {
                    tokio::spawn(forward(base, host.addr(), addresses, transport))
                },
            })
        });
        let late = State::fake();
        let mut initial = late.clone();
        initial.interfaces.clear();
        runtime.test_interfaces = Some(n0_watcher::Watchable::new(initial.clone()));
        let (mut driver, mut events, _signals, _stop) = crate::peer::tests::driver();
        std::mem::replace(&mut driver.transport, runtime).close().await;
        let mut pairs = std::collections::HashMap::new();
        let ordinary = Uuid::new_v4();
        for id in [Uuid::new_v4(), Uuid::new_v4(), ordinary] {
            driver.create_pair(&PairInfo {
                id, peer_id: Uuid::new_v4(), rooms: vec![], incoming: vec![], outgoing: vec![],
                udp_preparation: (id != ordinary).then_some(UdpPreparation(Uuid::nil())),
                can_receive_large_h264: false, can_receive_video_layers: false,
            }).await?;
            if id != ordinary {
                pairs.insert(id, driver.pairs[&id].pc.instance);
            }
        }
        assert!(starts.try_recv().is_err());
        // Give this one-shot snapshot a new address while the prior watcher
        // remains on the original snapshot with no usable interfaces.
        driver.transport.test_interfaces = Some(n0_watcher::Watchable::new(late));
        driver.resumed().await;
        driver.resync().await;
        let (_, pending) = tokio::time::timeout(Duration::from_secs(3), starts.recv()).await?
            .expect("missing gateway waiting for base selection");
        driver.resumed().await;
        driver.resync().await;
        tokio::time::timeout(Duration::from_secs(3), pending.closed()).await?;

        let (updates, mapped) = tokio::time::timeout(Duration::from_secs(3), async {
            let (base, updates) = starts.recv().await.unwrap();
            let mapped = SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST, base.port());
            updates.send(Some(mapped)).unwrap();
            while !pairs.is_empty() {
                if let Event::Candidate(pair, c, _) = events.recv().await.unwrap() {
                    if c.kind() == CandidateKind::ServerReflexive && c.addr() == SocketAddr::V4(mapped) {
                        assert_eq!(c.local(), base);
                        assert_eq!(pairs.remove(&pair), Some(driver.pairs[&pair].pc.instance));
                    }
                }
            }
            assert!(starts.try_recv().is_err());
            (updates, mapped)
        }).await?;

        driver.resumed().await;
        driver.resync().await;
        for pair in driver.pairs.values() {
            pair.pc.connection_metrics().await?;
        }
        assert!(!updates.is_closed(), "a still-present base was retired");
        assert!(starts.try_recv().is_err());
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, Event::Candidate(pair, candidate, _)
                if pair == ordinary && candidate.addr() == SocketAddr::V4(mapped)),
                "resume replayed the shared gateway mapping to an ordinary pair");
        }

        driver.transport.test_interfaces = Some(n0_watcher::Watchable::new(initial));
        driver.resumed().await;
        driver.resync().await;
        tokio::time::timeout(Duration::from_secs(3), updates.closed()).await?;
        for pair in driver.pairs.values() {
            pair.pc.connection_metrics().await?;
        }
        driver.transport.close().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn available_ipv4_shares_a_base_and_retires_the_last_gateway_publisher() -> Result<()> {
        use crate::peer::server_udp::ServerUdp;
        use crate::peer::tests::support::{exchange, open};
        use piik_core::wire::{PairInfo, UdpPreparation};

        let (leases, mut started) = mpsc::unbounded_channel();
        let previous: std::sync::Mutex<Option<watch::Sender<Option<SocketAddrV4>>>> = Default::default();
        let runtime = Runtime::with_mapping(None, |_| Ok(()), move |host, transport| {
            let (updates, addresses) = watch::channel(None);
            if let Some(previous) = previous.lock().unwrap().replace(updates.clone()) {
                assert!(previous.is_closed(), "successor started before prior publisher retired");
            }
            let (candidates, _) = watch::channel(vec![]);
            leases.send((host.addr(), updates)).unwrap();
            let base = publisher(host.addr().ip());
            Some(Mapping {
                base: base.clone(),
                published: None,
                client: Arc::new(OnceLock::new()),
                candidates,
                watcher: tokio::spawn(forward(base, host.addr(), addresses, transport)),
            })
        });
        let (mut driver, mut events, _signals, _stop) = crate::peer::tests::driver();
        std::mem::replace(&mut driver.transport, runtime)
            .close()
            .await;
        let plan = || PairInfo {
            id: Uuid::new_v4(),
            peer_id: Uuid::new_v4(),
            rooms: vec![],
            incoming: vec![],
            outgoing: vec![],
            udp_preparation: Some(UdpPreparation(Uuid::nil())),
            can_receive_large_h264: false,
            can_receive_video_layers: false,
        };
        let first = plan();
        let second = plan();
        driver.create_pair(&first).await?;
        let (local, updates) = started.try_recv()?;
        let published = SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST, local.port());
        updates.send(Some(published))?;
        async fn mapped(
            events: &mut mpsc::Receiver<Event>,
            pair: Uuid,
            addr: SocketAddrV4,
        ) -> Result<Candidate> {
            tokio::time::timeout(Duration::from_secs(3), async {
                while let Some(event) = events.recv().await {
                    if let Event::Candidate(id, c, _) = event {
                        if id == pair
                            && c.addr() == SocketAddr::V4(addr)
                            && c.kind() == CandidateKind::ServerReflexive
                        {
                            return Ok(c);
                        }
                    }
                }
                Err(anyhow!("candidate publisher closed"))
            })
            .await?
        }
        let mapped1 = mapped(&mut events, first.id, published).await?;
        driver.create_pair(&second).await?;
        let mapped2 = mapped(&mut events, second.id, published).await?;
        ensure!(
            mapped1.local() == local
                && mapped2.local() == local
                && mapped1.ufrag() != mapped2.ufrag()
        );
        ensure!(started.try_recv().is_err());
        let a = driver.pairs[&first.id].pc.clone();
        let b = driver.pairs[&second.id].pc.clone();
        let remote = || -> Result<Runtime> {
            Ok(Runtime::new(Some(ServerUdp::bind(&[(
                SocketAddr::new(local.ip(), 0),
                None,
            )])?)))
        };
        let peer1 = remote()?;
        let peer2 = remote()?;
        let (r1, mut rx1) = endpoint(&peer1, first.id).await?;
        let (r2, mut rx2) = endpoint(&peer2, second.id).await?;
        let ((tx1, dc1), (tx2, dc2)) =
            tokio::try_join!(open(&a, &r1, &mut rx1), open(&b, &r2, &mut rx2))?;
        tokio::try_join!(exchange(&tx1, &dc1, "one"), exchange(&tx2, &dc2, "two"))?;
        tokio::try_join!(
            exchange(&dc1, &tx1, "one-return"),
            exchange(&dc2, &tx2, "two-return")
        )?;
        let wildcard = SocketAddrV4::new(std::net::Ipv4Addr::UNSPECIFIED, local.port());
        ensure!(std::net::UdpSocket::bind(wildcard).is_err());
        driver
            .retire_pair(
                first.id,
                crate::diagnostics::RetirementReason::ProjectionRemoved,
            )
            .await;
        ensure!(updates.receiver_count() == 1 && a.connection_metrics().await.is_err());
        ensure!(std::net::UdpSocket::bind(wildcard).is_err());
        exchange(&tx2, &dc2, "survivor").await?;
        exchange(&dc2, &tx2, "survivor-return").await?;
        let changed = SocketAddrV4::new(std::net::Ipv4Addr::new(127, 0, 0, 2), local.port());
        updates.send(Some(changed))?;
        ensure!(mapped(&mut events, second.id, changed).await?.local() == local);
        let mut successor = second.clone();
        successor.id = Uuid::new_v4();
        // The normal plan update joins the removed RTC before adding its successor.
        driver.update(vec![successor.clone()], vec![], vec![], vec![]).await;
        let (new_local, next_updates) = started.try_recv()?;
        ensure!(updates.is_closed() && b.connection_metrics().await.is_err());
        if new_local.port() != local.port() {
            std::net::UdpSocket::bind(wildcard)?;
        }
        driver.update(vec![], vec![], vec![], vec![]).await;
        ensure!(next_updates.is_closed() && started.try_recv().is_err());
        std::net::UdpSocket::bind(SocketAddrV4::new(
            std::net::Ipv4Addr::UNSPECIFIED,
            new_local.port(),
        ))?;
        std::net::UdpSocket::bind(wildcard)?;
        r1.close().await?;
        r2.close().await?;
        peer1.close().await;
        peer2.close().await;
        driver.transport.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn unavailable_gateway_does_not_keep_a_mapping_service() -> Result<()> {
        let (runtime, local) = Runtime::fixed_loopback()?;
        let base = Candidate::host(local, "udp")?;
        let (transport, _events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let tasks = tokio::runtime::Handle::current().metrics();
        let before = tasks.num_alive_tasks();
        let mut mapping = Mapping::with_lookup(base, transport.clone(), || None);
        (&mut mapping.watcher).await?;
        ensure!(mapping.candidates.is_closed());
        ensure!(tasks.num_alive_tasks() == before);

        // The interface came up after the no-route lookup exited. Keep the original
        // socket; neither the real gateway nor the port mapper participates here.
        let mut slot = Some(mapping);
        let host = |ip: &str| -> Result<Candidate> {
            Ok(Candidate::host(SocketAddr::new(ip.parse()?, local.port()), "udp")?)
        };
        Mapping::observe_or_start(&mut slot, &host("2001:db8::1")?, || panic!("IPv6 restarted IPv4 mapping"));
        let first = host("192.0.2.1")?;
        let later = host("192.0.2.2")?;
        let router = HomeRouter {
            gateway: IpAddr::V4("192.0.2.254".parse()?),
            my_ip: Some(later.addr().ip()),
        };
        let (chosen, result) = oneshot::channel();
        Mapping::observe_or_start(&mut slot, &first, || {
            let (candidates, pending) = watch::channel(vec![first.addr()]);
            Some(Mapping {
                base: Arc::new(Route::default()),
                published: None,
                client: Arc::new(OnceLock::new()),
                candidates,
                watcher: tokio::spawn(async move {
                    let selected = select_base(move || Some(router), pending, &Route::default(), |_| false, unexpected_retry).await;
                    let _ = chosen.send(selected);
                }),
            })
        });
        // Repeated observations of one interface cannot crowd out a later one
        // while the operating system is still discovering the default route.
        for _ in 0..MAX_ICE_CANDIDATES {
            Mapping::observe_or_start(&mut slot, &first, || panic!("duplicate gateway lookup"));
        }
        assert_eq!(&*slot.as_ref().unwrap().candidates.borrow(), &[first.addr()]);
        for n in 1..=MAX_ICE_CANDIDATES {
            let ip = std::net::Ipv4Addr::from(u32::from(std::net::Ipv4Addr::new(198, 51, 100, 0)) + n as u32);
            let sibling = Candidate::host(SocketAddr::new(ip.into(), local.port()), "udp")?;
            Mapping::observe_or_start(&mut slot, &sibling, || panic!("duplicate gateway lookup"));
        }
        Mapping::observe_or_start(&mut slot, &later, || panic!("duplicate gateway lookup"));
        assert_eq!(slot.as_ref().unwrap().candidates.borrow().len(), MAX_ICE_CANDIDATES);
        let selected = tokio::time::timeout(Duration::from_secs(2), result).await??;
        assert_eq!(selected, Some(later.addr()));
        slot.as_mut().unwrap().close().await;
        transport.close().await?;
        runtime.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn blocked_file_detach_retires_only_its_gateway_publisher() -> Result<()> {
        let (mut driver, mut events, _commands, _stop) = crate::peer::tests::driver();
        let id = Uuid::new_v4();
        let sibling = Uuid::new_v4();
        for pair in [id, sibling] {
            let plan = piik_core::wire::PairInfo {
                id: pair,
                peer_id: Uuid::new_v4(),
                rooms: vec![],
                incoming: vec![],
                outgoing: vec![],
                udp_preparation: None,
                can_receive_large_h264: false,
                can_receive_video_layers: false,
            };
            driver.create_pair(&plan).await?;
        }
        let retired = driver.pairs[&id].pc.clone();
        let healthy = driver.pairs[&sibling].pc.clone();
        let file_channel = retired.create_channel("piik-file").await?;
        driver.install_dc(id, file_channel).await?;
        let bulk_reader = driver.pairs[&id].bulk.as_ref().unwrap().2.abort_handle();
        let (updates, addresses) = watch::channel(None);
        let (candidates, _pending) = watch::channel(vec![]);
        let local = "127.0.0.1:41002".parse::<SocketAddr>()?;
        let base = publisher(local.ip());
        driver.pairs.get_mut(&id).unwrap().mapping = Some(Mapping {
            base: base.clone(),
            published: None,
            client: Arc::new(OnceLock::from(Client::default())),
            candidates,
            watcher: tokio::spawn(forward(base, local, addresses, retired.clone())),
        });
        let held = driver.bytes.hold_queue_capacity().await;
        let mut retirement = Box::pin(
            driver.retire_pair(id, crate::diagnostics::RetirementReason::ProjectionRemoved),
        );
        tokio::select! {
            _ = &mut retirement => panic!("file detach unexpectedly completed"),
            result = tokio::time::timeout(Duration::from_secs(2), updates.closed()) => result?,
        }
        ensure!(updates.send(Some("203.0.113.5:41003".parse()?)).is_err());
        tokio::time::timeout(Duration::from_secs(2), async {
            while retired.connection_metrics().await.is_ok() {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        healthy.connection_metrics().await?;
        ensure!(bulk_reader.is_finished());
        while let Ok(event) = events.try_recv() {
            ensure!(
                !matches!(event, Event::Candidate(pair, candidate, _) if pair == id && candidate.addr().port() == 41003)
            );
        }
        drop(held);
        tokio::time::timeout(Duration::from_secs(2), retirement).await?;
        driver
            .retire_pair(
                sibling,
                crate::diagnostics::RetirementReason::ProjectionRemoved,
            )
            .await;
        driver.bytes.close().await;
        driver.transport.close().await;
        Ok(())
    }

    #[test]
    fn retiring_a_queued_gateway_lookup_skips_the_system_call() -> Result<()> {
        tokio::runtime::Builder::new_current_thread().max_blocking_threads(1).build()?.block_on(async {
            let (release, held) = std::sync::mpsc::channel::<()>();
            let (started, running) = oneshot::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                let _ = started.send(());
                let _ = held.recv();
            });
            running.await?;
            let (called, observed) = oneshot::channel();
            let (_, pending) = watch::channel(vec![]);
            let route = Route::default();
            let lookup = select_base(move || { let _ = called.send(()); None }, pending, &route, |_| false, unexpected_retry);
            // Poll once to put the lookup behind the blocker, then retire it.
            {
                tokio::pin!(lookup);
                assert!(futures_util::poll!(lookup.as_mut()).is_pending());
            }
            drop(release);
            blocker.await?;
            assert!(observed.await.is_err());
            Ok(())
        })
    }

    #[tokio::test]
    async fn gateway_lookup_yields_accepts_later_candidates_and_retires() -> Result<()> {
        fn host(address: &str, port: u16) -> Result<Candidate> {
            Ok(Candidate::host(
                SocketAddr::new(address.parse()?, port),
                "udp",
            )?)
        }
        let wrong = host("192.0.2.1", 41001)?;
        let expected = host("127.0.0.1", 41002)?;
        let (candidates, pending) = watch::channel(vec![wrong.addr()]);
        let (release, blocked) = std::sync::mpsc::channel();
        let (started, waiting) = oneshot::channel();
        let lookup = move || {
            let _ = started.send(());
            blocked.recv().unwrap();
            Some(HomeRouter {
                gateway: IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                my_ip: Some(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)),
            })
        };
        let selected = tokio::spawn(async move { select_base(lookup, pending, &Route::default(), |_| false, unexpected_retry).await });
        waiting.await?;
        for index in 2..11 {
            let addr = host(&format!("192.0.2.{index}"), 41000 + index as u16)?.addr();
            candidates.send_modify(|hosts| hosts.push(addr));
        }
        candidates.send_modify(|hosts| hosts.push(expected.addr()));
        let timer = std::time::Instant::now();
        tokio::time::sleep(Duration::from_millis(100)).await;
        ensure!(
            timer.elapsed() < Duration::from_millis(500),
            "gateway lookup blocked the reactor"
        );
        eprintln!(
            "gateway lookup pending: 100ms timer completed in {}ms",
            timer.elapsed().as_millis()
        );
        ensure!(!selected.is_finished());
        release.send(())?;
        let base = selected
            .await?
            .ok_or_else(|| anyhow!("later gateway candidate was lost"))?;
        ensure!(base == expected.addr());

        let (release, blocked) = std::sync::mpsc::channel();
        let (started, waiting) = oneshot::channel();
        let (finished, complete) = oneshot::channel();
        // This closure contains only lookup data, with no peer, client or socket.
        let lookup = move || {
            let _ = started.send(());
            blocked.recv().unwrap();
            let _ = finished.send(());
            Some(HomeRouter {
                gateway: IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                my_ip: Some(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)),
            })
        };
        let runtime = Runtime::new(None);
        let (transport, mut results) = endpoint(&runtime, Uuid::new_v4()).await?;
        while results.try_recv().is_ok() {}
        let mut mapping = Mapping::with_lookup(wrong, transport.clone(), lookup);
        mapping.observe(&expected);
        waiting.await?;
        mapping.close().await;
        ensure!(mapping.watcher.is_finished() && mapping.candidates.is_closed());
        ensure!(mapping.client.get().is_none());
        transport.close().await?;
        runtime.close().await;
        while results.try_recv().is_ok() {}
        ensure!(
            results.recv().await.is_none(),
            "retired lookup retained its publisher"
        );
        release.send(())?;
        complete.await?;
        ensure!(mapping.client.get().is_none());
        ensure!(
            results.recv().await.is_none(),
            "late lookup published after retirement"
        );
        Ok(())
    }

    #[tokio::test]
    async fn mapped_updates_keep_the_bound_base_and_cancel_the_publisher() -> Result<()> {
        let (runtime, local) = Runtime::fixed_loopback()?;
        let base = Candidate::host(local, "udp")?;
        let pair = Uuid::new_v4();
        let (transport, mut received) = endpoint(&runtime, pair).await?;
        while received.try_recv().is_ok() {}
        let (updates, addresses) = watch::channel(None);
        let worker = tokio::spawn(forward(publisher(base.addr().ip()), base.addr(), addresses, transport.clone()));
        let mut signaled = Vec::new();
        for port in [41000, 41001] {
            updates.send(Some(SocketAddrV4::new("203.0.113.5".parse()?, port)))?;
            let candidate = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Some(Event::Candidate(id, candidate, None)) = received.recv().await {
                        if candidate.kind() == CandidateKind::ServerReflexive {
                            ensure!(id == pair);
                            return Ok::<_, anyhow::Error>(candidate);
                        }
                    }
                }
            })
            .await??;
            ensure!(candidate.addr().port() == port && candidate.local() == local);
            ensure!(
                candidate.ufrag().is_some(),
                "mapping bypassed RTC admission"
            );
            signaled.push(candidate.to_sdp_string());
        }
        transport.create_channel("mapping-check").await?;
        let description = transport.offer()
            .await?
            .and_then(|offer| offer.sdp)
            .ok_or_else(|| anyhow!("missing local offer"))?;
        for candidate in signaled {
            ensure!(
                description.contains(&candidate),
                "canonical mapped candidate missing from SDK SDP"
            );
        }
        worker.abort();
        let _ = worker.await;
        ensure!(updates
            .send(Some(SocketAddrV4::new("203.0.113.5".parse()?, 41002)))
            .is_err());
        transport.close().await?;
        runtime.close().await;
        while received.try_recv().is_ok() {}
        ensure!(
            received.recv().await.is_none(),
            "retired publisher retained events"
        );
        std::net::UdpSocket::bind(local)?;
        Ok(())
    }
}
