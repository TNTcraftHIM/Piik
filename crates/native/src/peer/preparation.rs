//! Pair-scoped preparation only. ICE/DTLS/media remain owned by the existing PC.
use super::NativeEvent;
use crate::deadline::Deadline;
use crate::diagnostics::{rtc_pair, MappingKind, PreparationChecks, PreparationOutcome, PreparationStep, RtcPairEvent};
use anyhow::{bail, ensure, Result};
use futures_util::{
    stream::{self, FuturesUnordered},
    Stream, StreamExt,
};
use piik_core::wire::{
    UdpCursor, UdpFiltering, UdpGranularity, UdpNatProfile, UdpObservation as Observation,
    UdpPortBlock, UdpWindow,
};
use piik_nat::{
    mapping::{Allocator, Cursor, Filtering, Granularity, Model, PortBlock, Sample, Unusable, Window},
    plan::{
        hyperplan, part, profile_with_window_limit, tell_with_window_limit, Action, Allocation,
        Part, Profile, Told, MEET_SOCKETS, READY_SOCKETS, SURVEY_EVERY_MS, SURVEY_SOCKETS,
    },
};
use piik_core::{
    udp::StunServer,
    wire::{Command, PairInfo, Signal, UdpSignal},
};
use rtc_shared::{TaggedBytesMut, TransportContext, TransportProtocol};
use rtc_stun::{
    agent::StunEvent,
    client::{Client, ClientBuilder, TaggedMessage},
    fingerprint::FINGERPRINT,
    integrity::MessageIntegrity,
    message::{Getter, Message, Setter, TransactionId, BINDING_REQUEST, BINDING_SUCCESS},
    xoraddr::XorMappedAddress,
};
use sansio::Protocol;
use std::{
    collections::{HashMap, VecDeque},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};
use tokio::{
    net::UdpSocket,
    sync::{mpsc, Mutex, OwnedMutexGuard, Semaphore, SemaphorePermit},
    task::JoinHandle,
    time::{sleep_until, timeout_at},
};
use uuid::Uuid;

const CHECK_PACKET_BUDGET: usize = 64;
const RANDOM_PORTS: usize = 256;
// The searching side spends its requests on distinct ports: a repeated target
// adds no coverage, and coverage is what the hit probability depends on.
const RANDOM_TARGETS: usize = RANDOM_PORTS * 4;
// The checks a pool or a search sends in answer to requests that reach it.
const RANDOM_TRIGGERED: usize = 8;
const RANDOM_REPLY_BUDGET: usize = 16;
// The mean spacing of a schedule, not a sleep per packet: a timer that wakes on a
// coarser tick (15.6 ms on Windows) sends what is due and the rate holds.
const RANDOM_PACKET_INTERVAL: Duration = Duration::from_millis(2);
// New mappings use the 5 ms baseline discussed in RFC 8445 Appendix B.1.
const POOL_PRIMING_INTERVAL: Duration = Duration::from_millis(5);
// Classify the initial mappings and, when useful, sample more sockets.
const SURVEY_REPLY_GRACE: Duration = Duration::from_millis(1500);
// Bound waiting for the first usable reply on wider survey sockets (1..7): clears rtc-stun's
// 1800 ms 4th attempt while preventing multi-second silent-server stalls.
const WIDER_FIRST_REPLY_BOUND: Duration = Duration::from_millis(2000);
// Tightly bounded RFC 5780 CHANGE-REQUEST + same-IP dual-port probing when OTHER-ADDRESS is present.
const RFC5780_FILTERING_BOUND: Duration = Duration::from_millis(180);
const RFC5780_RETRANSMIT: Duration = Duration::from_millis(80);
const RFC5780_TOTAL_BOUND: Duration = Duration::from_millis(300);
// Fast throwaway STUN re-anchor / bracketing probes for busy shared NAT cursors.
const QUICK_STUN_BOUND: Duration = Duration::from_millis(150);
const QUICK_STUN_RETRANSMIT: Duration = Duration::from_millis(60);
const BUSY_CURSOR_PER_SECOND: f64 = 50.0;
const VERY_BUSY_CURSOR_PER_SECOND: f64 = 200.0;
const VERY_BUSY_BRACKET_SOCKETS: usize = 16;
const SYNC_MIN_RTT_MS: u32 = 4;
const SYNC_MAX_RTT_MS: u32 = 2000;
const SOURCE_BOUND: Duration = Duration::from_secs(5);
// Sockets toward the peer open about this long after the survey: the observations cross first.
const OPENING_LEAD: Duration = Duration::from_millis(300);
// Every socket of a check toward one port sends in each of these rounds, 100 ms apart.
const CHECK_ROUNDS: u64 = 7;
// Pools reserve socket descriptors until their checks end.
static POOL_SOCKETS: Semaphore = Semaphore::const_new(2 * RANDOM_PORTS);
// Counts active peer checks, never a permit wait.
const PHASE_BOUND: Duration = Duration::from_secs(5);
// A ready pool follows peer outcomes and its pair/session grant rather than a queue deadline.

/// A runtime's preparations make their mappings one after another. A survey reads where its NAT
/// gives the next ports and tells the peer where this side's new sockets will land. The survey
/// or the new sockets of another pair in between take those ports.
pub(super) type InTurn = std::sync::Arc<Mutex<()>>;

/// Waits for a budget with no clock of its own. The wait ends with capacity, with
/// whatever the peer says meanwhile or its input closing, or with the task.
async fn reserve_pool(
    incoming: &mut mpsc::Receiver<UdpSignal>,
    count: u32,
    accept_ready: bool,
) -> Result<(SemaphorePermit<'static>, bool)> {
    let mut ready_received = false;
    let acquire = POOL_SOCKETS.acquire_many(count);
    tokio::pin!(acquire);
    loop {
        tokio::select! {
            biased;
            permit = &mut acquire => return Ok((permit?, ready_received)),
            msg = incoming.recv() => match msg {
                Some(UdpSignal::Ready { .. }) if accept_ready && !ready_received => {
                    ready_received = true;
                }
                _ => bail!("preparation ended waiting for capacity"),
            }
        }
    }
}

// Only this future owns the permit and uncommitted sockets. The check loop
// can retire it without reading or moving the operation's signal receiver.
async fn acquire_extra_pool<T, F: std::future::Future<Output = std::io::Result<T>>>(
    capacity: &Semaphore,
    count: u32,
    mut bind: impl FnMut() -> F,
) -> Result<(SemaphorePermit<'_>, Vec<T>)> {
    let permit = capacity.acquire_many(count).await?;
    let mut sockets = Vec::with_capacity(count as usize);
    for _ in 0..count {
        sockets.push(bind().await?);
        tokio::task::yield_now().await;
    }
    Ok((permit, sockets))
}

fn observed_round(targets: &[SocketAddrV4], round: u64, active: bool) -> Option<SocketAddrV4> {
    if !active || targets.is_empty() || round >= CHECK_ROUNDS { return None; }
    Some(targets[round as usize % targets.len()])
}

// Ready adds range eligibility; it is not an acknowledgement of an exact winner.
fn receive_check_signal(
    message: Option<UdpSignal>,
    accepting_ready: bool,
    peer_complete: &mut bool,
) -> Result<Option<Option<UdpWindow>>> {
    match message {
        Some(UdpSignal::Ready { bracket, .. }) if accepting_ready => Ok(Some(bracket)),
        Some(UdpSignal::Complete) if !*peer_complete => {
            *peer_complete = true;
            Ok(None)
        }
        _ => bail!("expected peer preparation completion"),
    }
}

fn check_not_retired(deadline: Option<Instant>, now: Instant) -> Result<()> {
    ensure!(deadline.is_none_or(|until| now < until), "pair preparation retired");
    Ok(())
}

fn can_discard_optional_pool_error(socket: Option<usize>, winner: Option<usize>) -> bool {
    match winner {
        Some(index) => socket != Some(index),
        None => socket != Some(0),
    }
}

async fn survey_source(
    exchange: Exchange,
    mut servers: impl Stream<Item = SocketAddrV4> + Unpin,
) -> Result<(Ipv4Addr, SocketAddrV4)> {
    let mut server = servers
        .next()
        .await
        .ok_or_else(|| anyhow::anyhow!("no distinct IPv4 STUN destination available"))?;
    exchange.step(PreparationStep::LocalAddress);
    // UDP connect selects a route to a numeric destination without sending a request.
    let route = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
    loop {
        if route.connect(server).await.is_ok() {
            if let SocketAddr::V4(local) = route.local_addr()? {
                return Ok((*local.ip(), server));
            }
        }
        let Some(next) = servers.next().await else {
            break;
        };
        server = next;
    }
    bail!("no IPv4 route to a configured STUN destination")
}

#[derive(Clone, Copy)]
pub(super) struct Exchange {
    pub pair: Uuid,
    pub grant: Uuid,
    pub connection_id: Uuid,
}

impl Exchange {
    #[cfg(test)]
    fn fixture(pair: Uuid) -> Self {
        Self { pair, grant: Uuid::nil(), connection_id: Uuid::nil() }
    }

    fn step(self, step: PreparationStep) {
        rtc_pair(self.pair, RtcPairEvent::Preparation {
            connection_id: self.connection_id, grant_id: self.grant, step,
        });
    }

    pub(super) fn command(self, udp: UdpSignal) -> Command {
        Command::Signal {
            pair_id: self.pair,
            payload: Signal {
                picture: None,
                udp: Some(udp),
                description: None,
                exchange_id: Some(self.grant),
                candidate: None,
                tracks: None,
                resync: None,
            },
        }
    }

    fn signal(self, udp: UdpSignal) -> NativeEvent {
        NativeEvent::Command(self.command(udp))
    }

    async fn send(self, commands: &mpsc::Sender<NativeEvent>, udp: UdpSignal) -> Result<()> {
        commands.send(self.signal(udp)).await.map_err(anyhow::Error::from)
    }
}

pub(super) struct Pending {
    // The Driver keeps this through adoption, including the interval after the task finishes.
    pub(super) candidate_source: Option<std::sync::Arc<()>>,
    bound_source: Arc<OnceLock<Ipv4Addr>>,
    pub exchange: Exchange,
    input: mpsc::Sender<UdpSignal>,
    pub outcome: PreparationOutcome,
    pub task: JoinHandle<Result<Prepared>>,
}

impl Pending {
    pub fn start(
        local: Uuid,
        plan: &PairInfo,
        grant: piik_core::wire::UdpPreparation,
        pc: &super::Transport,
        servers: Vec<StunServer>,
        commands: mpsc::Sender<NativeEvent>,
        in_turn: InTurn,
    ) -> Self {
        let (input, incoming) = mpsc::channel(4);
        let pair = plan.id;
        let exchange = Exchange { pair, grant: grant.0, connection_id: pc.instance };
        let initiator = local < plan.peer_id;
        rtc_pair(pair, RtcPairEvent::PreparationStarted {
            initiator, connection_id: exchange.connection_id, grant_id: exchange.grant, session_id: local, peer_id: plan.peer_id,
        });
        // The Driver tells the peer when this task ends without a result.
        let bound_source = Arc::new(OnceLock::new());
        let task = tokio::spawn(negotiate(exchange, initiator, servers, commands, incoming, in_turn, bound_source.clone()));
        Self::for_transport(pc, exchange, input, task, bound_source)
    }

    pub(super) fn for_transport(pc: &super::Transport, exchange: Exchange, input: mpsc::Sender<UdpSignal>, task: JoinHandle<Result<Prepared>>, bound_source: Arc<OnceLock<Ipv4Addr>>) -> Self {
        Self {
            candidate_source: pc.candidate_source(),
            bound_source,
            exchange: Exchange { connection_id: pc.instance, ..exchange },
            input,
            outcome: PreparationOutcome::Superseded,
            task,
        }
    }

    pub(super) fn source_unavailable(&self) -> bool {
        !matches!(self.outcome, PreparationOutcome::PeerRefused)
            && self.bound_source.get().is_some_and(|&source| {
                // An ephemeral bind also recognizes local addresses outside interface enumeration.
                std::net::UdpSocket::bind((source, 0))
                    .is_err_and(|error| error.kind() == std::io::ErrorKind::AddrNotAvailable)
            })
    }

    pub fn signal(&mut self, message: UdpSignal) -> Result<()> {
        if matches!(message, UdpSignal::Unavailable {}) {
            self.outcome = PreparationOutcome::PeerRefused;
            self.task.abort();
            self.candidate_source.take();
        } else if matches!(self.input.try_send(message), Err(mpsc::error::TrySendError::Full(_))) {
            bail!("preparation signal queue full");
        }
        Ok(())
    }

    pub async fn close(mut self, outcome: PreparationOutcome) -> PreparationOutcome {
        if !matches!(self.outcome, PreparationOutcome::PeerRefused) {
            self.outcome = outcome;
        }
        self.task.abort();
        let _ = (&mut self.task).await;
        self.outcome
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        rtc_pair(self.exchange.pair, RtcPairEvent::PreparationFinished { connection_id: self.exchange.connection_id, grant_id: self.exchange.grant, outcome: self.outcome });
    }
}

pub(super) async fn next(
    pending: &mut std::collections::HashMap<Uuid, Pending>,
) -> Option<(Uuid, Result<Result<Prepared>, tokio::task::JoinError>)> {
    pending
        .iter_mut()
        .map(|(id, entry)| async move { (*id, (&mut entry.task).await) })
        .collect::<FuturesUnordered<_>>()
        .next()
        .await
}

/// Takes both runtimes' turns for the pair: the lower id its own and then, by asking, the peer's.
/// A turn that is held so waits only for a higher id, and no ring of pairs waits on itself. The
/// waits have no clock of their own: they end with the turn, with the peer's refusal or with
/// the task.
async fn take_turns(
    exchange: Exchange,
    initiator: bool,
    in_turn: InTurn,
    commands: &mpsc::Sender<NativeEvent>,
    incoming: &mut mpsc::Receiver<UdpSignal>,
) -> Result<OwnedMutexGuard<()>> {
    if initiator {
        let turn = in_turn.lock_owned().await;
        exchange.send(commands, UdpSignal::Begin {}).await?;
        ensure!(matches!(incoming.recv().await, Some(UdpSignal::Begin {})), "expected the peer's turn");
        Ok(turn)
    } else {
        ensure!(matches!(incoming.recv().await, Some(UdpSignal::Begin {})), "expected the peer's turn");
        let turn = in_turn.lock_owned().await;
        exchange.send(commands, UdpSignal::Begin {}).await?;
        Ok(turn)
    }
}

async fn negotiate(
    exchange: Exchange,
    initiator: bool,
    servers: Vec<StunServer>,
    commands: mpsc::Sender<NativeEvent>,
    mut incoming: mpsc::Receiver<UdpSignal>,
    in_turn: InTurn,
    bound_source: Arc<OnceLock<Ipv4Addr>>,
) -> Result<Prepared> {
    let turn = take_turns(exchange, initiator, in_turn, &commands, &mut incoming).await?;
    exchange.step(PreparationStep::StunResolution);
    let servers = resolve_servers(servers, |server| async move {
        tokio::net::lookup_host((server.host, server.port)).await
    });
    let (survey, remote, remote_profile) = exchange_observations(
        exchange, initiator, servers, &commands, &mut incoming, turn, bound_source,
    ).await?;
    survey.check(remote, remote_profile, &commands, &mut incoming).await
}

async fn exchange_observations(
    exchange: Exchange,
    initiator: bool,
    servers: impl Stream<Item = SocketAddrV4>,
    commands: &mpsc::Sender<NativeEvent>,
    incoming: &mut mpsc::Receiver<UdpSignal>,
    turn: OwnedMutexGuard<()>,
    bound_source: Arc<OnceLock<Ipv4Addr>>,
) -> Result<(Survey, Observation, Option<UdpNatProfile>)> {
    let (local, reading, retained) = observe_survey(exchange, servers, bound_source).await?;
    let began = reading.began();
    let answered_stun = reading.answered_stun();
    let (mut observation, mut profile) = reading.classify_with_profile();
    // Only a forecast that named ports needs to reserve the runtime's next ports.
    let turn = matches!(observation, Observation::Named { .. }).then_some(turn);
    let forecast = (!initiator && turn.is_some()).then_some(reading);
    let offer = if initiator {
        None
    } else {
        exchange.step(PreparationStep::PeerObservation);
        let Some(UdpSignal::Offer { secret, observation: remote, profile: remote_profile }) = incoming.recv().await else {
            bail!("expected UDP preparation offer");
        };
        // Waiting can widen or invalidate a forecast that named ports.
        if let Some(forecast) = forecast {
            let updated = forecast.classify_with_profile();
            observation = updated.0;
            profile = updated.1;
        }
        Some((secret, remote, remote_profile))
    };
    let turn = turn.filter(|_| matches!(observation, Observation::Named { .. }));
    let (secret, remote, remote_profile, answer_sent) = if let Some((secret, remote, remote_profile)) = offer {
        let answer_sent = Instant::now();
        exchange.send(commands, UdpSignal::Answer {
            observation: observation.clone(),
            profile: profile.clone(),
        }).await?;
        (secret, remote, remote_profile, Some(answer_sent))
    } else {
        let mut secret = [0; 32];
        getrandom::fill(&mut secret)
            .map_err(|error| anyhow::anyhow!("preparation secret: {error}"))?;
        exchange.send(
            commands,
            UdpSignal::Offer {
                secret,
                observation: observation.clone(),
                profile: profile.clone(),
            },
        )
        .await?;
        exchange.step(PreparationStep::PeerObservation);
        let Some(UdpSignal::Answer { observation, profile }) = incoming.recv().await else {
            bail!("expected UDP preparation answer");
        };
        (secret, observation, profile, None)
    };
    let model = extract_model(&observation, profile.as_ref());
    let mut preparation = Preparation::new(exchange, secret, local, Instant::now() + PHASE_BOUND)?;
    preparation.turn = turn;
    Ok((
        Survey {
            preparation,
            initiator,
            observation,
            profile,
            model,
            began,
            answered_stun,
            answer_sent,
            retained,
        },
        remote,
        remote_profile,
    ))
}

#[cfg(test)]
pub(super) fn signal(pair: Uuid, udp: UdpSignal) -> NativeEvent {
    Exchange::fixture(pair).signal(udp)
}

fn resolve_servers<F, A>(
    servers: Vec<StunServer>,
    mut lookup: impl FnMut(StunServer) -> F,
) -> impl Stream<Item = SocketAddrV4>
where
    F: std::future::Future<Output = std::io::Result<A>>,
    A: IntoIterator<Item = SocketAddr>,
{
    let queries: FuturesUnordered<_> = servers
        .into_iter()
        .take(super::MAX_ICE_CANDIDATES)
        .map(|server| tokio::time::timeout(SOURCE_BOUND, lookup(server)))
        .collect();
    stream::unfold((queries, Vec::with_capacity(Observation::SURVEY_DESTINATIONS)), |(mut queries, mut selected)| async move {
        while let Some(result) = queries.next().await {
            let Ok(Ok(addresses)) = result else { continue };
            // Each authority contributes at most one distinct IPv4 destination.
            if let Some(address) = addresses.into_iter().find_map(|address| match address {
                SocketAddr::V4(address)
                    if address.port() != 0
                        && !address.ip().is_unspecified()
                        && !address.ip().is_multicast()
                        && !address.ip().is_broadcast()
                        && !selected.contains(&address) => Some(address),
                _ => None,
            }) {
                selected.push(address);
                return Some((address, (queries, selected)));
            }
        }
        None
    })
}

/// This task prepares one extra candidate on an authorized, live pair.
/// Dropping its future releases the outstanding checks and sockets.
pub struct Preparation {
    exchange: Exchange,
    secret: [u8; 32],
    local: Ipv4Addr,
    /// The ordinary check deadline after observation exchange. A search resets
    /// its window when the pool is ready; a pool follows its owner's lifetime.
    expires: Instant,
    /// Its runtime's turn, kept by a side that named its ports until each of its new sockets has
    /// sent once or one of them is answered.
    turn: Option<OwnedMutexGuard<()>>,
}
pub struct Survey {
    preparation: Preparation,
    initiator: bool,
    pub observation: Observation,
    profile: Option<UdpNatProfile>,
    model: Option<Model>,
    began: Instant,
    answered_stun: Option<SocketAddrV4>,
    answer_sent: Option<Instant>,
    retained: Option<UdpSocket>,
}
pub struct Prepared {
    #[cfg(test)]
    checks: PreparationChecks,
    socket: UdpSocket,
    remote: SocketAddrV4,
}
impl Preparation {
    fn new(exchange: Exchange, secret: [u8; 32], local: Ipv4Addr, expires: Instant) -> Result<Self> {
        ensure!(
            !local.is_unspecified() && !local.is_multicast(),
            "concrete local address required"
        );
        Ok(Self {
            exchange,
            secret,
            local,
            expires,
            turn: None,
        })
    }
}
#[derive(Default)]
struct SurveySends {
    requests_sent: usize,
    send_os_error: Option<i32>,
}

/// Summarizes the initial survey on the retained socket, including partial progress on drop.
struct SurveyDiagnostics {
    exchange: Exchange,
    asked: Vec<(SocketAddrV4, Instant)>,
    observations: [Option<SocketAddrV4>; Observation::SURVEY_DESTINATIONS],
    sends: SurveySends,
}

impl Drop for SurveyDiagnostics {
    fn drop(&mut self) {
        rtc_pair(self.exchange.pair, RtcPairEvent::PreparationInitialSurveyFinished {
            connection_id: self.exchange.connection_id,
            grant_id: self.exchange.grant,
            destinations_attempted: self.asked.len(),
            requests_sent: self.sends.requests_sent,
            responses_accepted: self.observations.iter().flatten().count(),
            send_os_error: self.sends.send_os_error,
        });
    }
}

enum SurveyReading {
    Fixed {
        observation: Observation,
        filtering: Filtering,
        began: Instant,
        answered_stun: Option<SocketAddrV4>,
    },
    Varying {
        samples: Vec<Sample>,
        endpoints: Vec<SocketAddrV4>,
        filtering: Filtering,
        began: Instant,
        answered_stun: Option<SocketAddrV4>,
    },
}

impl SurveyReading {
    fn began(&self) -> Instant {
        match *self {
            Self::Fixed { began, .. } | Self::Varying { began, .. } => began,
        }
    }

    fn answered_stun(&self) -> Option<SocketAddrV4> {
        match *self {
            Self::Fixed { answered_stun, .. } | Self::Varying { answered_stun, .. } => answered_stun,
        }
    }
}

fn wire_granularity(granularity: Granularity) -> UdpGranularity {
    match granularity {
        Granularity::EndpointIndependent => UdpGranularity::EndpointIndependent,
        Granularity::AddressDependent => UdpGranularity::AddressDependent,
        Granularity::AddressAndPortDependent => UdpGranularity::AddressAndPortDependent,
    }
}

fn wire_filtering(filtering: Filtering) -> UdpFiltering {
    match filtering {
        Filtering::EndpointIndependent => UdpFiltering::EndpointIndependent,
        Filtering::AddressDependent => UdpFiltering::AddressDependent,
        Filtering::AddressAndPortDependent => UdpFiltering::AddressAndPortDependent,
        Filtering::Unknown => UdpFiltering::Unknown,
    }
}

fn from_wire_granularity(granularity: UdpGranularity) -> Granularity {
    match granularity {
        UdpGranularity::EndpointIndependent => Granularity::EndpointIndependent,
        UdpGranularity::AddressDependent => Granularity::AddressDependent,
        UdpGranularity::AddressAndPortDependent | UdpGranularity::Unknown => {
            Granularity::AddressAndPortDependent
        }
    }
}

fn from_wire_filtering(filtering: UdpFiltering) -> Filtering {
    match filtering {
        UdpFiltering::EndpointIndependent => Filtering::EndpointIndependent,
        UdpFiltering::AddressDependent => Filtering::AddressDependent,
        UdpFiltering::AddressAndPortDependent => Filtering::AddressAndPortDependent,
        UdpFiltering::Unknown => Filtering::Unknown,
    }
}

fn reconstruct_profile(observation: &Observation, wire: &UdpNatProfile) -> Option<Profile> {
    let granularity = from_wire_granularity(wire.granularity);
    let filtering = from_wire_filtering(wire.filtering);
    let allocation = match observation {
        Observation::MultipleAddresses { .. } | Observation::Observed { .. } | Observation::Unknown => {
            return None;
        }
        Observation::Stable { port, .. } => Allocation::Point(*port),
        Observation::Named { .. } | Observation::Irregular { .. } => {
            if let Some(b) = wire.block {
                Allocation::Block(PortBlock {
                    observed_low: b.observed_low,
                    observed_high: b.observed_high,
                    low: b.low,
                    high: b.high,
                })
            } else if let Observation::Named { address, windows, meet, .. } = observation {
                if !wire.cursors.is_empty() {
                    let cursors = wire
                        .cursors
                        .iter()
                        .map(|c| Cursor {
                            last: c.last,
                            at_ms: c.at_ms,
                            step: c.step,
                            landings: c.landings,
                            foreign: c.foreign,
                            watched_ms: c.watched_ms,
                        })
                        .collect();
                    Allocation::Cursors {
                        windows: windows
                            .iter()
                            .map(|w| Window { first: w.first, step: w.step, count: w.count })
                            .collect(),
                        meet: *meet,
                        model: Model { address: *address, allocator: Allocator::Cursors(cursors) },
                        lead_ms: wire.lead_ms,
                    }
                } else {
                    Allocation::Random
                }
            } else {
                Allocation::Random
            }
        }
    };
    Some(Profile { granularity, filtering, allocation })
}

fn extract_model(observation: &Observation, profile: Option<&UdpNatProfile>) -> Option<Model> {
    match reconstruct_profile(observation, profile?)?.allocation {
        Allocation::Cursors { model, .. } => Some(model),
        _ => None,
    }
}

/// Sends one tightly bounded throwaway STUN Binding Request on a fresh ephemeral UDP socket
/// (`<= 150 ms` total, with one retransmit at `60 ms`) and returns its usable public IPv4 mapping.
async fn quick_stun_probe(local: Ipv4Addr, server: SocketAddrV4) -> Option<SocketAddrV4> {
    let socket = UdpSocket::bind((local, 0)).await.ok()?;
    let mut tx = [0u8; 12];
    getrandom::fill(&mut tx).ok()?;
    let packet = piik_nat::stun::request(tx);
    let start = Instant::now();
    let deadline = start + QUICK_STUN_BOUND;
    let mut retransmit_at = Some(start + QUICK_STUN_RETRANSMIT);
    socket.send_to(&packet, server).await.ok()?;
    let mut buf = [0u8; 1024];
    loop {
        tokio::select! {
            _ = sleep_until(deadline.into()) => return None,
            _ = async { sleep_until(retransmit_at.unwrap().into()).await }, if retransmit_at.is_some() => {
                retransmit_at = None;
                let _ = socket.send_to(&packet, server).await;
            }
            received = recv_datagram(&socket, &mut buf) => {
                let Ok((n, SocketAddr::V4(peer))) = received else { return None };
                if peer != server {
                    continue;
                }
                if let Some(SocketAddr::V4(mapped)) = piik_nat::stun::mapped(&buf[..n], tx) {
                    return usable_mapping(&mapped).then_some(mapped);
                }
            }
        }
    }
}

/// Computes the non-wrapping window of ports strictly between `pre` and `post` along `step`
/// when both mappings share the same usable public IPv4 and have modular distance in `1..=256`.
fn bracket_window(
    pre: SocketAddrV4,
    post: SocketAddrV4,
    step: i16,
    expected_ip: Option<Ipv4Addr>,
) -> Option<UdpWindow> {
    if !usable_mapping(&pre)
        || !usable_mapping(&post)
        || pre.ip() != post.ip()
        || expected_ip.is_some_and(|ip| ip != *pre.ip())
        || step == 0
    {
        return None;
    }
    let span = i64::from(piik_nat::mapping::PORT_SPAN);
    let step_i64 = i64::from(step);
    let step_abs = step_i64.abs();
    let forward = if step_i64 > 0 {
        (i64::from(post.port()) - i64::from(pre.port())).rem_euclid(span)
    } else {
        (i64::from(pre.port()) - i64::from(post.port())).rem_euclid(span)
    };
    if forward == 0 || forward % step_abs != 0 {
        return None;
    }
    let steps = forward / step_abs;
    if !(2..=i64::from(piik_nat::plan::NAMED_PACKETS)).contains(&steps) {
        return None;
    }
    let first = i64::from(pre.port()) + step_i64;
    let count = (steps - 1) as u16;
    let last = first + step_i64 * i64::from(count - 1);
    if !(1024..=65535).contains(&first)
        || !(1024..=65535).contains(&last)
        || last + step_i64 != i64::from(post.port())
    {
        return None;
    }
    let window = UdpWindow { first: first as u16, step, count };
    window.valid().then_some(window)
}

fn stratified_window_ports(window: UdpWindow) -> Vec<u16> {
    if !window.valid() {
        return Vec::new();
    }
    let (first, step) = (i32::from(window.first), i32::from(window.step));
    piik_nat::search::block_order(0, window.count - 1, 0)
        .into_iter()
        .map(|index| (first + step * i32::from(index)) as u16)
        .collect()
}

/// Prepends `window`'s ports in bit-reversed stratified order at `from`, deduplicating against
/// already-scheduled and remaining targets while keeping full-range fallback intact.
/// Returns how many net new targets were added to `targets`.
fn prepend_bracket_targets(targets: &mut Vec<SocketAddrV4>, from: usize, window: UdpWindow) -> usize {
    let Some(address) = targets.first().map(|target| *target.ip()) else {
        return 0;
    };
    let bracket_targets: Vec<SocketAddrV4> = stratified_window_ports(window)
        .into_iter()
        .map(|port| SocketAddrV4::new(address, port))
        .collect();
    if bracket_targets.is_empty() {
        return 0;
    }
    let old_len = targets.len();
    let split = from.min(old_len);
    let mut updated = Vec::with_capacity(old_len + bracket_targets.len());
    updated.extend_from_slice(&targets[..split]);
    let mut seen: std::collections::HashSet<SocketAddrV4> = updated.iter().copied().collect();
    for target in bracket_targets {
        if seen.insert(target) {
            updated.push(target);
        }
    }
    for target in targets[split..].iter().copied() {
        if seen.insert(target) {
            updated.push(target);
        }
    }
    *targets = updated;
    targets.len().saturating_sub(old_len)
}

impl SurveyReading {
    #[cfg(test)]
    fn classify(&self) -> Observation {
        self.classify_with_profile().0
    }

    fn classify_with_profile(&self) -> (Observation, Option<UdpNatProfile>) {
        let (samples, endpoints, filtering, began) = match self {
            Self::Fixed { observation, filtering, .. } => {
                let wire_profile = match observation {
                    Observation::Stable { .. } => Some(UdpNatProfile {
                        granularity: UdpGranularity::EndpointIndependent,
                        filtering: wire_filtering(*filtering),
                        block: None,
                        cursors: Vec::new(),
                        lead_ms: 0,
                    }),
                    Observation::Observed { .. } => Some(UdpNatProfile {
                        granularity: UdpGranularity::Unknown,
                        filtering: wire_filtering(*filtering),
                        block: None,
                        cursors: Vec::new(),
                        lead_ms: 0,
                    }),
                    _ => None,
                };
                return (observation.clone(), wire_profile);
            }
            Self::Varying { samples, endpoints, filtering, began, .. } => {
                (samples, endpoints, *filtering, began)
            }
        };
        let address = *endpoints[0].ip();
        let observed_ports = endpoints
            .iter()
            .take(Observation::SURVEY_DESTINATIONS)
            .map(SocketAddrV4::port)
            .collect::<Vec<_>>();
        let horizon_ms = (began.elapsed() + OPENING_LEAD)
            .as_millis().try_into().unwrap_or(u32::MAX);
        let observation = match tell_with_window_limit(samples, horizon_ms, Observation::NAMED_WINDOWS) {
            Ok(Told::Named { windows, meet }) => {
                let named = Observation::Named {
                    address, observed_ports: observed_ports.clone(),
                    windows: windows.iter()
                        .map(|window| UdpWindow { first: window.first, step: window.step, count: window.count }).collect(),
                    meet,
                };
                // The model's bounds meet the wire's here: what the wire would refuse is not said.
                if named.valid() { named } else { Observation::Irregular { address, observed_ports } }
            }
            Err(Unusable::AddressesDiffer) => {
                return (Observation::MultipleAddresses { endpoints: endpoints.clone() }, None);
            }
            _ => Observation::Irregular { address, observed_ports },
        };
        let wire_profile = match profile_with_window_limit(
            samples,
            filtering,
            horizon_ms,
            Observation::NAMED_WINDOWS,
        ) {
            Ok(prof) => {
                let (mut block, mut cursors, mut lead_ms) = (None, Vec::new(), 0);
                match prof.allocation {
                    Allocation::Point(_) | Allocation::Random => {}
                    Allocation::Block(b) => {
                        block = Some(UdpPortBlock {
                            observed_low: b.observed_low,
                            observed_high: b.observed_high,
                            low: b.low,
                            high: b.high,
                        });
                    }
                    Allocation::Cursors {
                        model: Model { allocator: Allocator::Cursors(list), .. },
                        lead_ms: lm,
                        ..
                    } if matches!(observation, Observation::Named { .. }) => {
                        cursors = list
                            .into_iter()
                            .take(Observation::NAMED_WINDOWS)
                            .map(|c| UdpCursor {
                                last: c.last,
                                at_ms: c.at_ms,
                                step: c.step,
                                landings: c.landings,
                                foreign: c.foreign,
                                watched_ms: c.watched_ms,
                            })
                            .collect();
                        lead_ms = lm;
                    }
                    Allocation::Cursors { .. } => {
                        if let Some(b) = piik_nat::mapping::port_block(samples) {
                            block = Some(UdpPortBlock {
                                observed_low: b.observed_low,
                                observed_high: b.observed_high,
                                low: b.low,
                                high: b.high,
                            });
                        }
                    }
                }
                let mut wire = UdpNatProfile {
                    granularity: wire_granularity(prof.granularity),
                    filtering: wire_filtering(prof.filtering),
                    block,
                    cursors,
                    lead_ms,
                };
                if !wire.valid() {
                    wire.block = None;
                    wire.cursors.clear();
                    wire.lead_ms = 0;
                }
                wire.valid().then_some(wire)
            }
            Err(_) => None,
        };
        (observation, wire_profile)
    }
}

fn usable_stun_destination(address: SocketAddrV4) -> bool {
    address.port() != 0
        && !address.ip().is_unspecified()
        && !address.ip().is_multicast()
        && !address.ip().is_broadcast()
}

/// Runs tightly bounded RFC 5780 CHANGE-REQUEST filtering probes followed by a same-IP dual-port
/// plain STUN Binding probe when a STUN server advertised `OTHER-ADDRESS` / `CHANGED-ADDRESS`.
async fn probe_rfc5780(
    socket: &UdpSocket,
    server: SocketAddrV4,
    elsewhere: SocketAddrV4,
    asked: &[(SocketAddrV4, Instant)],
    began: Instant,
) -> Result<(Filtering, Option<Sample>)> {
    let SocketAddr::V4(own) = socket.local_addr()? else {
        return Ok((Filtering::Unknown, None));
    };
    let probe_start = Instant::now();
    let total_deadline = probe_start + RFC5780_TOTAL_BOUND;
    let alt_port_addr = SocketAddrV4::new(*server.ip(), elsewhere.port());
    let already_asked_alt_port = asked.iter().any(|(dest, _)| *dest == alt_port_addr);
    let can_probe_port = elsewhere.port() != server.port() && !already_asked_alt_port;
    let can_probe_both =
        elsewhere.ip() != server.ip() && !asked.iter().any(|(dest, _)| dest.ip() == elsewhere.ip());
    let need_same_ip_probe = elsewhere.port() != server.port() && !already_asked_alt_port;

    let new_tx = || -> Result<[u8; 12]> {
        let mut tx = [0u8; 12];
        getrandom::fill(&mut tx)
            .map_err(|error| anyhow::anyhow!("STUN transaction: {error}"))?;
        Ok(tx)
    };

    // Finish filtering probes before sending directly to `alt_port_addr` so an outbound packet
    // never opens an APDF pinhole for the alternate port.
    let mut from_other_address: Option<bool> = None;
    let mut from_other_port: Option<bool> = None;
    if can_probe_port || can_probe_both {
        let mut tx_port = if can_probe_port { Some(new_tx()?) } else { None };
        let mut tx_both = if can_probe_both { Some(new_tx()?) } else { None };
        if let Some(tx) = tx_port {
            let packet = piik_nat::stun::request_from_elsewhere(tx, false, true);
            if socket.send_to(&packet, server).await.is_err() {
                tx_port = None;
            }
        }
        if let Some(tx) = tx_both {
            let packet = piik_nat::stun::request_from_elsewhere(tx, true, true);
            if socket.send_to(&packet, server).await.is_err() {
                tx_both = None;
            }
        }
        let filter_deadline = if need_same_ip_probe {
            probe_start + RFC5780_FILTERING_BOUND
        } else {
            total_deadline
        };
        let mut retransmit_at = Some(probe_start + RFC5780_RETRANSMIT);
        let mut port_done = tx_port.is_none();
        let mut both_done = tx_both.is_none();
        let mut buf = [0u8; 1024];
        while !port_done || !both_done {
            tokio::select! {
                _ = sleep_until(filter_deadline.into()) => break,
                _ = async { sleep_until(retransmit_at.unwrap().into()).await }, if retransmit_at.is_some() => {
                    retransmit_at = None;
                    if !port_done {
                        if let Some(tx) = tx_port {
                            let packet = piik_nat::stun::request_from_elsewhere(tx, false, true);
                            let _ = socket.send_to(&packet, server).await;
                        }
                    }
                    if !both_done {
                        if let Some(tx) = tx_both {
                            let packet = piik_nat::stun::request_from_elsewhere(tx, true, true);
                            let _ = socket.send_to(&packet, server).await;
                        }
                    }
                }
                received = recv_datagram(socket, &mut buf) => {
                    let Ok((n, SocketAddr::V4(peer))) = received else { break };
                    if !port_done && tx_port.is_some_and(|tx| piik_nat::stun::answer(&buf[..n], tx).is_some()) {
                        port_done = true;
                        if peer.ip() != server.ip() {
                            from_other_address = Some(true);
                        }
                        if peer.port() != server.port() {
                            from_other_port = Some(true);
                        }
                        // A reply from the exact same (server.ip(), server.port()) means the
                        // server ignored CHANGE-REQUEST; leave None (inconclusive -> Unknown).
                    } else if !both_done && tx_both.is_some_and(|tx| piik_nat::stun::answer(&buf[..n], tx).is_some()) {
                        both_done = true;
                        if peer.ip() != server.ip() {
                            from_other_address = Some(true);
                        }
                        if peer.port() != server.port() {
                            from_other_port = Some(true);
                        }
                    }
                }
            }
        }
        // Record Some(false) only when a CHANGE-REQUEST probe to an OTHER-ADDRESS server
        // actually timed out with no reply from either endpoint.
        if tx_port.is_some() && !port_done && from_other_port.is_none() {
            from_other_port = Some(false);
        }
        if tx_both.is_some() && !both_done && from_other_address.is_none() {
            from_other_address = Some(false);
        }
    }
    let filtering = Filtering::from_probes(from_other_address, from_other_port);

    let mut extra_sample = None;
    if need_same_ip_probe && Instant::now() < total_deadline {
        let tx_alt = new_tx()?;
        let packet = piik_nat::stun::request(tx_alt);
        let sent_at = Instant::now();
        if socket.send_to(&packet, alt_port_addr).await.is_ok() {
            let mut retransmit_at = (sent_at + Duration::from_millis(60) < total_deadline)
                .then_some(sent_at + Duration::from_millis(60));
            let mut buf = [0u8; 1024];
            loop {
                tokio::select! {
                    _ = sleep_until(total_deadline.into()) => break,
                    _ = async { sleep_until(retransmit_at.unwrap().into()).await }, if retransmit_at.is_some() => {
                        retransmit_at = None;
                        let _ = socket.send_to(&packet, alt_port_addr).await;
                    }
                    received = recv_datagram(socket, &mut buf) => {
                        let Ok((n, SocketAddr::V4(peer))) = received else { break };
                        if peer != alt_port_addr {
                            continue;
                        }
                        if let Some(SocketAddr::V4(mapped)) = piik_nat::stun::answer(&buf[..n], tx_alt)
                            .map(|answer| answer.mapped)
                        {
                            if usable_mapping(&mapped) {
                                extra_sample = Some(Sample {
                                    socket: 0,
                                    local_port: own.port(),
                                    observer: alt_port_addr,
                                    sent_ms: sent_at.saturating_duration_since(began).as_millis() as u32,
                                    mapped,
                                });
                            }
                            break;
                        }
                    }
                }
            }
        }
    }
    Ok((filtering, extra_sample))
}

async fn observe_survey(
    exchange: Exchange,
    servers: impl Stream<Item = SocketAddrV4>,
    bound_source: Arc<OnceLock<Ipv4Addr>>,
) -> Result<(Ipv4Addr, SurveyReading, Option<UdpSocket>)> {
    let mut servers = Box::pin(servers);
    let (local, first) = survey_source(exchange, &mut servers).await?;
    exchange.step(PreparationStep::Survey);
    let began = Instant::now();
    let mut diagnostics = SurveyDiagnostics {
        exchange,
        asked: Vec::with_capacity(Observation::SURVEY_DESTINATIONS),
        observations: [None; Observation::SURVEY_DESTINATIONS],
        sends: SurveySends::default(),
    };
    let mut elsewheres = [None; Observation::SURVEY_DESTINATIONS];
    let socket = UdpSocket::bind((local, 0)).await?;
    let _ = bound_source.set(local);
    let destinations = stream::iter([first]).chain(servers);
    bindings(
        &socket, destinations, &mut diagnostics.asked, &mut diagnostics.observations,
        Some(&mut elsewheres), Some(&mut diagnostics.sends), None, Some(SURVEY_REPLY_GRACE),
    ).await?;
    let observations = &diagnostics.observations;
    let answered_stun = diagnostics
        .asked
        .iter()
        .zip(observations)
        .find_map(|((server, _), seen)| seen.map(|_| *server));
    let mut endpoints = Vec::new();
    for endpoint in observations.iter().flatten() {
        if !endpoints.contains(endpoint) {
            endpoints.push(*endpoint);
        }
    }
    let first = *endpoints.first().ok_or_else(|| anyhow::anyhow!("no usable observed endpoint"))?;
    let (filtering, extra_sample) = if endpoints.iter().any(|ep| ep.ip() != first.ip()) {
        (Filtering::Unknown, None)
    } else {
        let candidate = diagnostics
            .asked
            .iter()
            .zip(observations)
            .zip(elsewheres)
            .filter_map(|(((server, _), seen), other)| seen.and(other).map(|other| (*server, other)))
            .max_by_key(|(server, other)| {
                (other.ip() != server.ip() && other.port() != server.port(), other.port() != server.port())
            });
        if let Some((server, elsewhere)) = candidate {
            probe_rfc5780(&socket, server, elsewhere, &diagnostics.asked, began).await?
        } else {
            (Filtering::Unknown, None)
        }
    };
    let extra_differs_ip = extra_sample.is_some_and(|sample| sample.mapped.ip() != first.ip());
    let extra_differs_port = extra_sample.is_some_and(|sample| sample.mapped != first);
    if let Some(sample) = extra_sample {
        if extra_differs_ip && !endpoints.contains(&sample.mapped) {
            if endpoints.len() >= Observation::SURVEY_DESTINATIONS {
                endpoints.pop();
            }
            endpoints.push(sample.mapped);
        } else if !extra_differs_ip
            && !endpoints.contains(&sample.mapped)
            && endpoints.len() < Observation::SURVEY_DESTINATIONS
        {
            endpoints.push(sample.mapped);
        }
    }
    let answered_ips = diagnostics
        .asked
        .iter()
        .zip(observations)
        .filter_map(|((server, _), seen)| seen.map(|_| *server.ip()))
        .collect::<std::collections::HashSet<_>>();
    let proven_cross_ip = answered_ips.len() >= 2
        || (!answered_ips.is_empty() && answered_ips.iter().all(Ipv4Addr::is_loopback));
    let reading = if endpoints.iter().any(|ep| ep.ip() != first.ip()) {
        SurveyReading::Fixed {
            observation: Observation::MultipleAddresses { endpoints },
            filtering,
            began,
            answered_stun,
        }
    } else if endpoints.len() > 1 || extra_differs_port {
        varying(
            local, &socket, &diagnostics.asked, observations, endpoints, filtering, extra_sample,
            began, answered_stun,
        )
        .await?
    } else if observations.iter().all(|seen| *seen == Some(first)) && proven_cross_ip {
        SurveyReading::Fixed {
            observation: Observation::Stable { address: *first.ip(), port: first.port() },
            filtering,
            began,
            answered_stun,
        }
    } else {
        SurveyReading::Fixed {
            observation: Observation::Observed { address: *first.ip(), port: first.port() },
            filtering,
            began,
            answered_stun,
        }
    };
    Ok((local, reading, Some(socket)))
}

/// The survey's socket showed another port to another destination, so every new socket takes a
/// port of its own. More sockets ask the destinations that answered, one socket after another,
/// and the mappings of all of them say whether a new socket's port can be named.
async fn varying(
    local: Ipv4Addr,
    socket: &UdpSocket,
    asked: &[(SocketAddrV4, Instant)],
    observations: &[Option<SocketAddrV4>; Observation::SURVEY_DESTINATIONS],
    endpoints: Vec<SocketAddrV4>,
    filtering: Filtering,
    extra_sample: Option<Sample>,
    began: Instant,
    answered_stun: Option<SocketAddrV4>,
) -> Result<SurveyReading> {
    let SocketAddr::V4(own) = socket.local_addr()? else { bail!("IPv4 survey socket required") };
    let answered: Vec<SocketAddrV4> =
        asked.iter().zip(observations).filter_map(|((remote, _), seen)| seen.map(|_| *remote)).collect();
    let wider = Instant::now();
    // Of each further socket: its local port, when it asked each destination, and the answers.
    let mut more: [(u16, Vec<(SocketAddrV4, Instant)>, [Option<SocketAddrV4>; Observation::SURVEY_DESTINATIONS]); SURVEY_SOCKETS as usize - 1] = Default::default();
    let answered = &answered;
    let asking: FuturesUnordered<_> = more.iter_mut().enumerate().map(|(index, (port, sent, seen))| async move {
        sleep_until((wider + Duration::from_millis(u64::from(SURVEY_EVERY_MS)) * index as u32).into()).await;
        let socket = UdpSocket::bind((local, 0)).await?;
        *port = socket.local_addr()?.port();
        bindings(
            &socket,
            stream::iter(answered.iter().copied()),
            sent,
            seen,
            None,
            None,
            Some(WIDER_FIRST_REPLY_BOUND),
            Some(SURVEY_REPLY_GRACE),
        ).await
    }).collect();
    // Each wider socket waits up to its first-reply bound, then its reply grace after a usable reply.
    // A socket that could not ask adds nothing: with too few mappings the ports are not named.
    asking.for_each(|_| async {}).await;
    let read = |socket: usize, local_port: u16, sent: &[(SocketAddrV4, Instant)], seen: &[Option<SocketAddrV4>; Observation::SURVEY_DESTINATIONS]| {
        sent.iter().zip(seen).filter_map(|(&(observer, at), mapped)| Some(Sample {
            socket: socket as u16,
            local_port,
            observer,
            sent_ms: at.saturating_duration_since(began).as_millis() as u32,
            mapped: (*mapped)?,
        })).collect::<Vec<_>>()
    };
    let mut samples = read(0, own.port(), asked, observations);
    if let Some(sample) = extra_sample {
        samples.push(sample);
    }
    for (index, (port, sent, seen)) in more.iter().enumerate() {
        samples.extend(read(index + 1, *port, sent, seen));
    }
    Ok(SurveyReading::Varying { samples, endpoints, filtering, began, answered_stun })
}

/// An observation in the terms the two sides' parts are read from.
fn told(observation: &Observation) -> Told {
    match observation {
        Observation::Observed { port, .. } | Observation::Stable { port, .. } => Told::Point(*port),
        Observation::Named { windows, meet, .. } => Told::Named {
            windows: windows.iter().map(|window| Window { first: window.first, step: window.step, count: window.count }).collect(),
            meet: *meet,
        },
        Observation::MultipleAddresses { .. } | Observation::Irregular { .. } | Observation::Unknown => Told::Unnamed,
    }
}

#[derive(Clone, PartialEq, Eq)]
enum CheckMode {
    /// Ordinary directed rounds (`Send`, `Meet`, or measured fallback).
    /// Binds `fresh_sockets` when `retained` is `None`.
    Directed { fresh_sockets: usize, await_ready: bool },
    /// RTT-synchronized 3.1 `Action::Meet` opening: exchanges `Ready` -> `Sync`,
    /// recomputes both sides' meet ports for simultaneous opening, then opens `MEET_SOCKETS`.
    SyncedMeet { remote_model: Model },
    /// Send 1 priming packet toward `targets[0]`, emit `Ready`, and accept + reply +
    /// return-challenge any authenticated `BINDING_REQUEST` from `*targets[0].ip()` (port >= 1024).
    PrimeAndAccept,
    /// Open `sockets` pool sockets (plus optional retained socket), prime socket `i` toward
    /// `targets[i % targets.len()]`, and emit `Ready` after `ready_after`.
    Pool { sockets: usize, ready_after: usize, bracket_step: Option<i16> },
    /// Wait for peer `Ready` (unless `early_targets` is non-empty) and pace `targets` at 2 ms.
    Search,
    /// Open `sockets` sockets, synchronize via a symmetric `Ready` barrier, and pace `flows` at 2 ms.
    BlockCollide { sockets: usize, flows: Vec<(usize, SocketAddrV4)>, controlling: bool },
}

struct ProbePlan {
    targets: Vec<SocketAddrV4>,
    // Measured tuples on the retained survey socket may be tried before Ready.
    early_targets: Vec<SocketAddrV4>,
    mode: CheckMode,
}
impl ProbePlan {
    fn is_random(&self) -> bool {
        matches!(self.mode, CheckMode::Pool { .. } | CheckMode::Search | CheckMode::BlockCollide { .. })
    }

    fn observed_on_retained(&self, index: usize, peer: SocketAddrV4) -> bool {
        index == 0 && self.early_targets.contains(&peer)
    }

    #[cfg(test)]
    fn set_loopback(&mut self) {
        for target in &mut self.targets {
            target.set_ip(Ipv4Addr::LOCALHOST);
        }
        for target in &mut self.early_targets {
            target.set_ip(Ipv4Addr::LOCALHOST);
        }
        if let CheckMode::BlockCollide { flows, .. } = &mut self.mode {
            for (_, target) in flows {
                target.set_ip(Ipv4Addr::LOCALHOST);
            }
        }
    }

    /// The sockets and targets of this side's 3.0 fallback part toward its peer.
    fn new(local: &Observation, remote: &Observation) -> Result<Self> {
        let multiple = matches!(local, Observation::MultipleAddresses { .. }) || matches!(remote, Observation::MultipleAddresses { .. });
        ensure!(remote.valid() && (!multiple || local.valid()), "invalid mapping observations");
        let endpoints = remote.observed_endpoints();
        let address = *endpoints[0].ip();
        let at = |port| SocketAddrV4::new(address, port);
        Ok(match part(&told(local), &told(remote)) {
            Some(Part::Send { port }) => Self {
                targets: vec![at(port)],
                early_targets: Vec::new(),
                mode: CheckMode::Directed { fresh_sockets: 1, await_ready: false },
            },
            Some(Part::Meet { port }) => Self {
                targets: vec![at(port)],
                early_targets: Vec::new(),
                mode: CheckMode::Directed { fresh_sockets: usize::from(MEET_SOCKETS), await_ready: false },
            },
            Some(Part::Search { named }) => {
                let mut addresses = Vec::new();
                for endpoint in &endpoints {
                    if !addresses.contains(endpoint.ip()) { addresses.push(*endpoint.ip()); }
                }
                // A side seen on several addresses keeps its survey socket beside its pool, so the
                // endpoints measured on that socket are tried before the range.
                let early_targets = if multiple { endpoints } else { Vec::new() };
                let mut targets = if multiple { early_targets.clone() } else { named.iter().flat_map(Window::ports).map(at).collect() };
                targets.extend(search_targets(&addresses)?);
                Self { targets, early_targets, mode: CheckMode::Search }
            }
            Some(Part::Pool { port }) => Self {
                targets: vec![at(port)],
                early_targets: if multiple { endpoints } else { Vec::new() },
                mode: CheckMode::Pool {
                    sockets: RANDOM_PORTS,
                    ready_after: match local {
                        // A pool whose ports were named is searched while it opens.
                        Observation::Named { .. } => usize::from(READY_SOCKETS),
                        // The survey's socket is primed first, beside the pool.
                        Observation::MultipleAddresses { .. } => RANDOM_PORTS + 1,
                        _ => RANDOM_PORTS,
                    },
                    bracket_step: None,
                },
            },
            None if local.valid() => Self {
                targets: endpoints,
                early_targets: Vec::new(),
                mode: CheckMode::Directed { fresh_sockets: 1, await_ready: false },
            },
            None => bail!("invalid mapping observations"),
        })
    }

    fn from_hyperplan(
        local_prof: &Profile,
        remote_prof: &Profile,
        remote: &Observation,
        action: Option<Action>,
        peer_action: Option<&Action>,
        initiator: bool,
    ) -> Result<Self> {
        let endpoints = remote.observed_endpoints();
        ensure!(!endpoints.is_empty(), "invalid mapping observations");
        let address = *endpoints[0].ip();
        let at = |port| SocketAddrV4::new(address, port);
        Ok(match action {
            Some(Action::Send { port }) => Self {
                targets: vec![at(port)],
                early_targets: Vec::new(),
                mode: CheckMode::Directed {
                    fresh_sockets: 1,
                    await_ready: matches!(peer_action, Some(Action::PrimeAndAccept)),
                },
            },
            Some(Action::PrimeAndAccept) => Self {
                targets: vec![endpoints[0]],
                early_targets: Vec::new(),
                mode: CheckMode::PrimeAndAccept,
            },
            Some(Action::Search { focused, fallback_full_range }) => {
                let mut targets: Vec<SocketAddrV4> = focused.into_iter().map(at).collect();
                if fallback_full_range {
                    targets.extend(search_targets(&[address])?);
                }
                ensure!(!targets.is_empty(), "empty search targets");
                Self { targets, early_targets: Vec::new(), mode: CheckMode::Search }
            }
            Some(Action::Pool { targets, sockets }) => {
                let pool_sockets = usize::from(sockets).clamp(1, RANDOM_PORTS);
                let pool_targets = if targets.is_empty() {
                    vec![endpoints[0]]
                } else {
                    targets.into_iter().map(at).collect()
                };
                let busy_cursor = match &local_prof.allocation {
                    Allocation::Cursors {
                        model: Model { allocator: Allocator::Cursors(cursors), .. },
                        ..
                    } if cursors.len() == 1 && cursors[0].per_second() > BUSY_CURSOR_PER_SECOND => {
                        Some(&cursors[0])
                    }
                    _ => None,
                };
                let ready_after = if let Some(cursor) = busy_cursor {
                    let batch = if cursor.per_second() > VERY_BUSY_CURSOR_PER_SECOND {
                        VERY_BUSY_BRACKET_SOCKETS
                    } else {
                        usize::from(READY_SOCKETS)
                    };
                    batch.min(pool_sockets)
                } else if matches!(local_prof.allocation, Allocation::Cursors { .. }) {
                    usize::from(READY_SOCKETS).min(pool_sockets)
                } else {
                    pool_sockets
                };
                Self {
                    targets: pool_targets,
                    early_targets: Vec::new(),
                    mode: CheckMode::Pool {
                        sockets: pool_sockets,
                        ready_after,
                        bracket_step: busy_cursor.map(|cursor| cursor.step),
                    },
                }
            }
            Some(Action::Meet { port }) => {
                let mode = match &remote_prof.allocation {
                    Allocation::Cursors { model, .. } => CheckMode::SyncedMeet {
                        remote_model: model.clone(),
                    },
                    _ => CheckMode::Directed {
                        fresh_sockets: usize::from(MEET_SOCKETS),
                        await_ready: false,
                    },
                };
                Self { targets: vec![at(port)], early_targets: Vec::new(), mode }
            }
            Some(Action::BlockCollide { targets, sockets, total_flows }) => {
                let mut seed_bytes = [0u8; 2];
                getrandom::fill(&mut seed_bytes)
                    .map_err(|error| anyhow::anyhow!("collision seed: {error}"))?;
                let seed = u16::from_le_bytes(seed_bytes);
                let raw_flows = piik_nat::search::block_flows(&targets, total_flows, seed);
                let max_sockets = usize::from(sockets).clamp(1, RANDOM_PORTS);
                let used_sockets = raw_flows
                    .iter()
                    .map(|flow| usize::from(flow.socket) + 1)
                    .max()
                    .unwrap_or(1)
                    .min(max_sockets)
                    .min(RANDOM_PORTS);
                let flows: Vec<(usize, SocketAddrV4)> = raw_flows
                    .into_iter()
                    .filter(|flow| usize::from(flow.socket) < used_sockets)
                    .map(|flow| (usize::from(flow.socket), at(flow.target_port)))
                    .collect();
                ensure!(!flows.is_empty(), "empty block collision flows");
                let mut unique_targets = Vec::new();
                for &(_, target) in &flows {
                    if !unique_targets.contains(&target) {
                        unique_targets.push(target);
                    }
                }
                Self {
                    targets: unique_targets,
                    early_targets: Vec::new(),
                    mode: CheckMode::BlockCollide {
                        sockets: used_sockets,
                        flows,
                        controlling: initiator,
                    },
                }
            }
            None => Self {
                targets: endpoints,
                early_targets: Vec::new(),
                mode: CheckMode::Directed { fresh_sockets: 1, await_ready: false },
            },
        })
    }
}

fn search_targets(addresses: &[Ipv4Addr]) -> Result<Vec<SocketAddrV4>> {
    let fill = |bytes: &mut [u8]| {
        getrandom::fill(bytes).map_err(|error| anyhow::anyhow!("preparation ports: {error}"))
    };
    let mut bytes = [0; (RANDOM_TARGETS + 1) * 2];
    fill(&mut bytes)?;
    let mut draws = bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]]));
    stratified_targets(addresses, || {
        if let Some(value) = draws.next() { return Ok(value); }
        let mut extra = [0; 2];
        fill(&mut extra)?;
        Ok(u16::from_le_bytes(extra))
    })
}

fn stratified_targets(
    addresses: &[Ipv4Addr],
    draw: impl FnMut() -> Result<u16>,
) -> Result<Vec<SocketAddrV4>> {
    piik_nat::search::dealt_targets(RANDOM_TARGETS as u32, addresses, draw)
}

struct CheckDiagnostics {
    exchange: Exchange,
    checks: PreparationChecks,
}

impl Drop for CheckDiagnostics {
    fn drop(&mut self) {
        rtc_pair(
            self.exchange.pair,
            RtcPairEvent::PreparationChecksFinished {
                connection_id: self.exchange.connection_id, grant_id: self.exchange.grant, checks: self.checks,
            },
        );
    }
}

impl Survey {
    fn probe_plan(&mut self, remote: &Observation, remote_profile: Option<&UdpNatProfile>) -> Result<ProbePlan> {
        let multiple = matches!(self.observation, Observation::MultipleAddresses { .. })
            || matches!(remote, Observation::MultipleAddresses { .. });
        if !multiple {
            if let (Some(lp), Some(rp)) = (self.profile.as_ref(), remote_profile) {
                ensure!(
                    remote.valid() && self.observation.valid() && lp.valid() && rp.valid(),
                    "invalid mapping observations"
                );
                if let (Some(local_prof), Some(remote_prof)) =
                    (reconstruct_profile(&self.observation, lp), reconstruct_profile(remote, rp))
                {
                    let action = hyperplan(&local_prof, &remote_prof, self.initiator);
                    let peer_action = hyperplan(&remote_prof, &local_prof, !self.initiator);
                    let has_action = action.is_some();
                    let local_point = matches!(local_prof.allocation, Allocation::Point(_));
                    let local_cursors = matches!(local_prof.allocation, Allocation::Cursors { .. });
                    let peer_aims_at_local_search = matches!(
                        peer_action,
                        Some(Action::Pool { ref targets, .. }) if !targets.is_empty()
                    );
                    let needs_turn = local_cursors
                        && !matches!(action, None | Some(Action::Send { .. }))
                        && (!matches!(action, Some(Action::Search { .. })) || peer_aims_at_local_search);
                    if let Allocation::Cursors { ref model, .. } = local_prof.allocation {
                        self.model.get_or_insert_with(|| model.clone());
                    }
                    let plan = ProbePlan::from_hyperplan(
                        &local_prof,
                        &remote_prof,
                        remote,
                        action,
                        peer_action.as_ref(),
                        self.initiator,
                    )?;
                    if !needs_turn {
                        self.preparation.turn.take();
                    }
                    if has_action && !local_point {
                        self.retained.take();
                    }
                    return Ok(plan);
                }
            }
        }
        let plan = ProbePlan::new(&self.observation, remote)?;
        let measured_only = !plan.is_random()
            && (matches!(self.observation, Observation::Irregular { .. })
                || matches!(remote, Observation::Irregular { .. }));
        if measured_only || multiple {
            self.preparation.turn.take();
        } else if matches!(self.observation, Observation::Named { .. } | Observation::Irregular { .. }) {
            // Named and irregular plans open new sockets; their observed fallback belongs to the original.
            self.retained.take();
        }
        Ok(plan)
    }

    pub async fn check(
        mut self,
        remote: Observation,
        remote_profile: Option<UdpNatProfile>,
        commands: &mpsc::Sender<NativeEvent>,
        incoming: &mut mpsc::Receiver<UdpSignal>,
    ) -> Result<Prepared> {
        let kind = |observation: &Observation| match observation {
            Observation::MultipleAddresses { .. } => MappingKind::MultipleAddresses,
            Observation::Observed { .. } => MappingKind::Observed,
            Observation::Stable { .. } => MappingKind::Stable,
            Observation::Named { .. } => MappingKind::Named,
            Observation::Irregular { .. } => MappingKind::Irregular,
            Observation::Unknown => unreachable!(),
        };
        rtc_pair(
            self.preparation.exchange.pair,
            RtcPairEvent::Mappings {
                connection_id: self.preparation.exchange.connection_id,
                grant_id: self.preparation.exchange.grant,
                local: kind(&self.observation),
                remote: kind(&remote),
            },
        );
        let plan = self.probe_plan(&remote, remote_profile.as_ref())?;
        rtc_pair(
            self.preparation.exchange.pair,
            RtcPairEvent::Hypotheses {
                connection_id: self.preparation.exchange.connection_id,
                grant_id: self.preparation.exchange.grant,
                count: plan.targets.len(),
                random: plan.is_random(),
            },
        );
        self.check_plan(plan, commands, incoming).await
    }

    #[cfg(test)]
    async fn check_target(
        self,
        remote: SocketAddrV4,
        commands: &mpsc::Sender<NativeEvent>,
        incoming: &mut mpsc::Receiver<UdpSignal>,
    ) -> Result<Prepared> {
        self.check_targets(remote, None, commands, incoming).await
    }
    #[cfg(test)]
    async fn check_targets(
        self,
        remote: SocketAddrV4,
        alternate: Option<SocketAddrV4>,
        commands: &mpsc::Sender<NativeEvent>,
        incoming: &mut mpsc::Receiver<UdpSignal>,
    ) -> Result<Prepared> {
        self.check_plan(
            ProbePlan {
                targets: std::iter::once(remote).chain(alternate).collect(),
                early_targets: Vec::new(),
                mode: CheckMode::Directed {
                    fresh_sockets: usize::from(MEET_SOCKETS),
                    await_ready: false,
                },
            },
            commands,
            incoming,
        )
        .await
    }

    async fn check_plan(
        self,
        plan: ProbePlan,
        commands: &mpsc::Sender<NativeEvent>,
        incoming: &mut mpsc::Receiver<UdpSignal>,
    ) -> Result<Prepared> {
        let local = self.preparation.local;
        self.check_plan_with_bind(plan, commands, incoming, move || UdpSocket::bind((local, 0)))
            .await
    }

    async fn check_plan_with_bind<F>(
        self,
        plan: ProbePlan,
        commands: &mpsc::Sender<NativeEvent>,
        incoming: &mut mpsc::Receiver<UdpSignal>,
        bind_socket: impl FnMut() -> F,
    ) -> Result<Prepared>
    where
        F: std::future::Future<Output = std::io::Result<UdpSocket>>,
    {
        let ordinary_deadline = (!plan.is_random()).then_some(self.preparation.expires);
        let checks = self.run_checks(plan, commands, incoming, bind_socket);
        if let Some(deadline) = ordinary_deadline {
            ensure!(Instant::now() < deadline, "pair preparation retired");
            return timeout_at(deadline.into(), checks).await?;
        }
        checks.await
    }

    async fn run_checks<F>(
        self,
        mut plan: ProbePlan,
        commands: &mpsc::Sender<NativeEvent>,
        incoming: &mut mpsc::Receiver<UdpSignal>,
        mut bind_socket: impl FnMut() -> F,
    ) -> Result<Prepared>
    where
        F: std::future::Future<Output = std::io::Result<UdpSocket>>,
    {
        let Survey {
            mut preparation,
            initiator,
            observation,
            mut model,
            began,
            answered_stun,
            answer_sent,
            retained,
            ..
        } = self;
        let mut turn = preparation.turn.take();
        preparation.exchange.step(PreparationStep::Checks);
        let (is_directed, await_ready) = match plan.mode {
            CheckMode::Directed { await_ready, .. } => (true, await_ready),
            CheckMode::SyncedMeet { .. } => (true, false),
            _ => (false, false),
        };
        let is_prime_accept = matches!(plan.mode, CheckMode::PrimeAndAccept);
        let (pool_sockets, ready_after, bracket_step) = match plan.mode {
            CheckMode::Pool { sockets, ready_after, bracket_step } => (sockets, Some(ready_after), bracket_step),
            _ => (0, None, None),
        };
        let is_pool = ready_after.is_some();
        let is_search = matches!(plan.mode, CheckMode::Search);
        let (collide_sockets, collide_controlling) = match &plan.mode {
            CheckMode::BlockCollide { sockets, controlling, .. } => (*sockets, *controlling),
            _ => (0, false),
        };
        let is_collide = collide_sockets > 0;
        let random = plan.is_random();
        let early = retained.is_some() && !plan.early_targets.is_empty();
        let optional_pool = early && is_pool;
        let mut diagnostics = CheckDiagnostics {
            exchange: preparation.exchange,
            checks: PreparationChecks::default(),
        };
        let checks = &mut diagnostics.checks;
        // RTT-synchronized 3.1 `Action::Meet`: synchronize opening instant and refresh busy cursors.
        let mut meet_open_at: Option<Instant> = None;
        if let CheckMode::SyncedMeet { ref mut remote_model } = plan.mode {
            if initiator {
                let mut probe_ms = 0u32;
                let mut anchor = None;
                if let (Some(server), Some(local_model)) = (answered_stun, model.as_mut()) {
                    if let Allocator::Cursors(cursors) = &mut local_model.allocator {
                        if cursors.len() == 1 && cursors[0].per_second() > BUSY_CURSOR_PER_SECOND {
                            let probe_start = Instant::now();
                            if let Some(mapped) = quick_stun_probe(preparation.local, server).await {
                                if *mapped.ip() == local_model.address {
                                    let at_ms = began.elapsed().as_millis().try_into().unwrap_or(u32::MAX);
                                    cursors[0].last = mapped.port();
                                    cursors[0].at_ms = at_ms;
                                    anchor = Some(mapped.port());
                                }
                            }
                            probe_ms = probe_start.elapsed().as_millis().try_into().unwrap_or(u32::MAX);
                        }
                    }
                }
                let began_ms = began.elapsed().as_millis().try_into().unwrap_or(u32::MAX);
                preparation.exchange.send(commands, UdpSignal::Ready {
                    elapsed_ms: Some(began_ms),
                    probe_ms: Some(probe_ms),
                    anchor,
                    bracket: None,
                }).await?;
                checks.ready_sent = true;
                let Some(UdpSignal::Sync { meet_port, .. }) = incoming.recv().await else {
                    bail!("expected peer meet synchronization");
                };
                ensure!(meet_port >= 1024, "invalid peer meet port");
                plan.targets[0].set_port(meet_port);
            } else {
                let Some(UdpSignal::Ready { elapsed_ms, probe_ms, anchor, .. }) = incoming.recv().await else {
                    bail!("expected peer meet readiness");
                };
                checks.ready_received = true;
                let raw_rtt_ms: u32 = answer_sent
                    .map(|sent| sent.elapsed().as_millis().try_into().unwrap_or(u32::MAX))
                    .unwrap_or(0);
                let rtt_ms = raw_rtt_ms
                    .saturating_sub(probe_ms.unwrap_or(0))
                    .clamp(SYNC_MIN_RTT_MS, SYNC_MAX_RTT_MS);
                let mut resp_probe_ms = 0u32;
                if let (Some(server), Some(local_model)) = (answered_stun, model.as_mut()) {
                    if let Allocator::Cursors(cursors) = &mut local_model.allocator {
                        if cursors.len() == 1 && cursors[0].per_second() > BUSY_CURSOR_PER_SECOND {
                            let probe_start = Instant::now();
                            if let Some(mapped) = quick_stun_probe(preparation.local, server).await {
                                if *mapped.ip() == local_model.address {
                                    let at_ms = began.elapsed().as_millis().try_into().unwrap_or(u32::MAX);
                                    cursors[0].last = mapped.port();
                                    cursors[0].at_ms = at_ms;
                                }
                            }
                            resp_probe_ms = probe_start.elapsed().as_millis().try_into().unwrap_or(u32::MAX);
                        }
                    }
                }
                let responder_elapsed: u32 = began.elapsed().as_millis().try_into().unwrap_or(u32::MAX);
                let half_rtt = rtt_ms / 2;
                let responder_meet = model
                    .as_ref()
                    .and_then(|local_model| local_model.meet(responder_elapsed.saturating_add(half_rtt), MEET_SOCKETS))
                    .or_else(|| match &observation {
                        Observation::Named { meet, .. } => Some(*meet),
                        _ => None,
                    })
                    .ok_or_else(|| anyhow::anyhow!("missing local meet port"))?;
                if let Some(anchor_port) = anchor {
                    if let Allocator::Cursors(cursors) = &mut remote_model.allocator {
                        if cursors.len() == 1 {
                            cursors[0].last = anchor_port;
                            if let Some(init_elapsed) = elapsed_ms {
                                cursors[0].at_ms = init_elapsed;
                            }
                        }
                    }
                }
                let initiator_meet = elapsed_ms
                    .and_then(|init_elapsed| {
                        remote_model.meet(
                            init_elapsed.saturating_add(rtt_ms).saturating_add(resp_probe_ms),
                            MEET_SOCKETS,
                        )
                    })
                    .unwrap_or_else(|| plan.targets[0].port());
                plan.targets[0].set_port(initiator_meet);
                preparation.exchange.send(commands, UdpSignal::Sync { rtt_ms, meet_port: responder_meet }).await?;
                meet_open_at = Some(Instant::now() + Duration::from_millis(u64::from(half_rtt)));
            }
        }
        // Declared before sockets/readers: release capacity only after their
        // retirement, including cancellation of this entire future.
        let mut _budget = None;
        // The bound of the phase this preparation is in. A pool has none.
        let mut deadline = None;
        let mut collide_ready_received = false;
        if (is_pool && !optional_pool) || is_collide {
            if !matches!(observation, Observation::Named { .. }) {
                turn = None;
            }
            let permits = if is_collide { collide_sockets } else { pool_sockets } as u32;
            let (permit, ready_seen) = reserve_pool(incoming, permits, is_collide).await?;
            _budget = Some(permit);
            collide_ready_received = ready_seen;
        }
        let local = preparation.local;
        let mut extra_pool = optional_pool.then(|| Box::pin(async move {
            let (permit, sockets) = acquire_extra_pool(
                &POOL_SOCKETS, pool_sockets as u32, || UdpSocket::bind((local, 0)),
            ).await?;
            // If pacing cannot be created, retire the still-uncommitted pool.
            let pacer = Deadline::new()?;
            Ok::<_, anyhow::Error>((permit, sockets, pacer))
        }));
        let mut selected = (!is_prime_accept && !is_collide && plan.targets.len() == 1)
            .then_some(plan.targets[0]);
        let mut sockets = Vec::new();
        let retained_socket = retained.is_some();
        if let Some(socket) = retained { sockets.push(Arc::new(socket)); checks.socket_count += 1; }
        let bind_count = match &plan.mode {
            CheckMode::Directed { fresh_sockets, .. } if !retained_socket => *fresh_sockets,
            CheckMode::SyncedMeet { .. } if !retained_socket => usize::from(MEET_SOCKETS),
            CheckMode::PrimeAndAccept | CheckMode::Search if !retained_socket => 1,
            CheckMode::Pool { sockets, .. } if !optional_pool => *sockets,
            CheckMode::BlockCollide { sockets, .. } => *sockets,
            _ => 0,
        };
        for _ in 0..bind_count {
            let socket = bind_socket().await
                .inspect_err(|error| checks.bind_os_error = error.raw_os_error())?;
            sockets.push(Arc::new(socket));
            checks.socket_count += 1;
            checks.pool_opened += usize::from(is_pool || is_collide);
        }
        let provider = rtc_crypto::default_provider()?;
        let key: String = preparation.secret.iter().map(|byte| format!("{byte:02x}")).collect();
        let integrity = MessageIntegrity::new_short_term_integrity_with_provider(key.clone(), provider.crypto());
        let make_request = || -> Result<Message> {
            let mut request = Message::new();
            request.build(&[Box::new(BINDING_REQUEST), Box::new(TransactionId::new())])?;
            integrity.add_to(&mut request)?; FINGERPRINT.add_to(&mut request)?;
            Ok(request)
        };
        let make_reply = |transaction: TransactionId, peer: SocketAddrV4| -> Result<Vec<u8>> {
            let mut response = Message::new();
            response.build(&[
                Box::new(BINDING_SUCCESS),
                Box::new(transaction),
                Box::new(XorMappedAddress { ip: (*peer.ip()).into(), port: peer.port() }),
            ])?;
            integrity.add_to(&mut response)?;
            FINGERPRINT.add_to(&mut response)?;
            Ok(response.raw)
        };
        let mut requests = sockets.iter().map(|_| make_request()).collect::<Result<Vec<_>>>()?;
        // A search sends to each target once and a pool twice from each socket. Toward one port,
        // every socket has a request for its new mapping, one for each round and one for a check
        // that reaches it.
        let mut requests_left = match &plan.mode {
            CheckMode::Search => plan.targets.len() + RANDOM_TRIGGERED,
            CheckMode::Pool { .. } => {
                let pool_size = if optional_pool { pool_sockets + 1 } else { sockets.len() };
                2 * pool_size + RANDOM_TRIGGERED
            }
            CheckMode::BlockCollide { flows, .. } => flows.len() + CHECK_PACKET_BUDGET,
            CheckMode::PrimeAndAccept => CHECK_PACKET_BUDGET,
            CheckMode::Directed { .. } | CheckMode::SyncedMeet { .. } => {
                CHECK_PACKET_BUDGET.max(sockets.len() * (CHECK_ROUNDS as usize + 2))
            }
        } + if early { CHECK_ROUNDS as usize } else { 0 };
        // New mappings are made one at a time: a pool's toward the peer's targets before the
        // peer's guesses, those of a side that meets its peer on one named port, and a single
        // priming packet for PrimeAndAccept. The survey's socket has its mapping.
        let prime_first = match &plan.mode {
            _ if optional_pool => 0,
            CheckMode::Pool { ready_after, .. } => (*ready_after).min(sockets.len()),
            CheckMode::PrimeAndAccept => 1,
            CheckMode::Directed { fresh_sockets, .. } if !retained_socket && *fresh_sockets > 1 => {
                sockets.len()
            }
            CheckMode::SyncedMeet { .. } if !retained_socket => sockets.len(),
            _ => 0,
        };
        let mut pacer = if prime_first > 1 || (is_pool && !optional_pool && prime_first < sockets.len()) {
            Some(Deadline::new()?)
        } else {
            None
        };
        if let Some(open_at) = meet_open_at {
            sleep_until(open_at.into()).await;
        }
        let pre_bracket = if is_pool && !optional_pool && prime_first > 0 {
            if let (Some(_), Some(server)) = (bracket_step, answered_stun) {
                quick_stun_probe(preparation.local, server).await
            } else {
                None
            }
        } else {
            None
        };
        let mut next_prime = Instant::now();
        let mut primed = 0;
        while primed < prime_first {
            if primed > 0 {
                pacer.as_mut().unwrap().wait(next_prime).await?;
            }
            // A delayed pacing wake can coincide with the outer timeout.
            ensure!(random || Instant::now() < preparation.expires, "pair preparation retired");
            let target = plan.targets[primed % plan.targets.len()];
            sockets[primed].send_to(&requests[primed].raw, target).await?;
            // A late send shifts the next wait, so missed time cannot become a burst.
            next_prime = Instant::now() + POOL_PRIMING_INTERVAL;
            primed += 1;
            checks.pool_primed += usize::from(is_pool);
            checks.checks_sent += 1;
            requests_left -= 1;
        }
        if primed == sockets.len() {
            pacer = None;
            if is_pool || is_prime_accept || (is_directed && !retained_socket) {
                turn = None;
            }
        }
        if is_prime_accept || (is_pool && !optional_pool) {
            let bracket = if is_pool {
                if let (Some(step), Some(server), Some(pre)) = (bracket_step, answered_stun, pre_bracket) {
                    quick_stun_probe(preparation.local, server)
                        .await
                        .and_then(|post| bracket_window(pre, post, step, observation.address()))
                } else {
                    None
                }
            } else {
                None
            };
            preparation.exchange.send(commands, UdpSignal::Ready {
                elapsed_ms: None,
                probe_ms: None,
                anchor: None,
                bracket,
            }).await?;
            checks.ready_sent = true;
        } else if is_collide {
            preparation.exchange.send(commands, UdpSignal::ready()).await?;
            checks.ready_sent = true;
            if !collide_ready_received {
                ensure!(
                    matches!(incoming.recv().await, Some(UdpSignal::Ready { .. })),
                    "expected peer collision readiness"
                );
            }
            checks.ready_received = true;
            deadline = Some(Instant::now() + PHASE_BOUND);
        } else if await_ready || (is_search && !early) {
            // No clock for Search: the peer's pool may itself be waiting for its sockets.
            let Some(UdpSignal::Ready { bracket, .. }) = incoming.recv().await else {
                bail!("expected peer pool readiness");
            };
            checks.ready_received = true;
            if is_search {
                if let Some(window) = bracket {
                    let added = prepend_bracket_targets(&mut plan.targets, 0, window);
                    requests_left += added;
                    if plan.targets.len() > 1 {
                        selected = None;
                    }
                }
                deadline = Some(Instant::now() + PHASE_BOUND);
            }
        }
        let mut reads: FuturesUnordered<_> = sockets.iter().enumerate()
            .map(|(index, socket)| receive_owned(index, socket.clone())).collect();
        let start = Instant::now();
        // Start pacing after the peer is ready.
        let mut next_send = start;
        let mut send_pacer = if is_search || is_collide { Some(Deadline::new()?) } else { None };
        let mut round = 0;
        let mut probe = if early && is_search { plan.early_targets.len() } else { 0 };
        let mut replies_left = if is_pool || is_search { RANDOM_REPLY_BUDGET } else { CHECK_PACKET_BUDGET };
        let mut triggered_left = if is_pool || is_search { RANDOM_TRIGGERED } else { CHECK_PACKET_BUDGET };
        #[derive(Clone, Copy, PartialEq, Eq)]
        enum SendKind { Check, Reply, Challenge }
        let mut outgoing: VecDeque<(usize, SocketAddrV4, Vec<u8>, SendKind)> = VecDeque::new();
        // Search and controlling BlockCollide retain peer transactions until they choose a winner.
        let mut pending_replies: HashMap<(usize, SocketAddrV4), TransactionId> = HashMap::new();
        // An authenticated off-plan request may trigger one fresh return-path check per socket.
        // Preserve the original target until its challenger proves the same socket and address.
        let mut challengers = vec![None::<(SocketAddrV4, TransactionId, bool)>; sockets.len()];
        let mut prime_challenge_raw: Option<Vec<u8>> = None;
        // Multi-target directed checks may receive a request on a path that cannot return our response.
        let directed = is_directed && plan.targets.len() > 1;
        let multiple_targets = directed || is_collide || (is_search && plan.targets.len() > 1);
        let ordinary_deadline = deadline;
        let exact = early.then_some(preparation.expires);
        let mut sent_to_target: HashMap<(usize, SocketAddrV4), Message> = HashMap::new();
        let collide_flows: Vec<(usize, SocketAddrV4)> = match &mut plan.mode {
            CheckMode::BlockCollide { flows, .. } => std::mem::take(flows),
            _ => Vec::new(),
        };
        let mut winner = None;
        let mut peer_complete = false;
        let mut exact_winner = false;
        let run = async {
            Ok::<_, anyhow::Error>(loop {
                // Only optional resources can fail independently. Retire the
                // whole option before selection; after selection, neither a
                // loser failure nor Ready can choose a replacement winner.
                macro_rules! check_io {
                    ($result:expr, $socket:expr) => {
                        match $result {
                            Ok(value) => value,
                            Err(_) if optional_pool && can_discard_optional_pool_error($socket, winner) => {
                                if winner.is_none() {
                                    reads.clear();
                                    sockets.truncate(1);
                                    reads.push(receive_owned(0, sockets[0].clone()));
                                    requests.truncate(1);
                                    challengers.truncate(1);
                                    outgoing.retain(|(index, _, _, _)| *index == 0);
                                    primed = 0;
                                    pacer = None;
                                    _budget = None;
                                }
                                continue;
                            }
                            Err(error) => return Err(error.into()),
                        }
                    };
                }
                if turn.is_some()
                    && (winner.is_some()
                        || (is_search && probe > 0)
                        || (is_collide && probe >= collide_flows.len())
                        || (!is_search && !is_collide && primed == sockets.len()))
                {
                    turn = None;
                }
                if peer_complete { if let Some(index) = winner { break index; } }
                let now = Instant::now();
                let exact_active = exact.is_some_and(|until| now < until);
                // A failed option or an exact win only has the original check's lifetime.
                let pool_ready = checks.ready_sent && (!optional_pool || _budget.is_some());
                let search_ready = checks.ready_received;
                let optional_ready = pool_ready || search_ready;
                let pool_failed = optional_pool && extra_pool.is_none() && _budget.is_none();
                let active_deadline = if pool_failed || exact_winner || (early && peer_complete && !optional_ready) {
                    exact
                } else { deadline };
                check_not_retired(active_deadline, now)?;
                let early_target = observed_round(&plan.early_targets, round, exact_active && winner.is_none());
                if early && !optional_ready && !exact_active { outgoing.clear(); }
                let random_probe = random && winner.is_none() && requests_left > 0
                    && if is_pool {
                        pool_ready && probe < primed
                    } else if is_collide {
                        probe < collide_flows.len()
                    } else {
                        search_ready && probe < plan.targets.len() && selected.is_none()
                    };
                tokio::select! {
                    _ = async { sleep_until(active_deadline.unwrap().into()).await }, if active_deadline.is_some() => {
                        bail!("pair preparation retired");
                    },
                    _ = async { sleep_until(exact.unwrap().into()).await },
                        if exact_active && active_deadline != exact => {},
                    result = async { extra_pool.as_mut().unwrap().await }, if extra_pool.is_some() => {
                        extra_pool = None;
                        match result {
                            Ok((permit, new_sockets, new_pacer)) => {
                                _budget = Some(permit);
                                for socket in new_sockets {
                                    let index = sockets.len();
                                    let socket = Arc::new(socket);
                                    reads.push(receive_owned(index, socket.clone()));
                                    sockets.push(socket);
                                    requests.push(make_request()?);
                                    challengers.push(None);
                                    checks.pool_opened += 1;
                                }
                                checks.socket_count = sockets.len();
                                next_prime = Instant::now();
                                pacer = Some(new_pacer);
                            }
                            Err(error) => {
                                checks.bind_os_error = error.downcast_ref::<std::io::Error>()
                                    .and_then(std::io::Error::raw_os_error);
                            }
                        }
                    },
                    // The rest of a pool that said Ready early, or the optional pool once bound.
                    priming = async {
                        pacer.as_mut().unwrap().wait(next_prime).await.map_err(|error| (None, error))?;
                        let target = plan.targets[primed % plan.targets.len()];
                        sockets[primed].send_to(&requests[primed].raw, target).await
                            .map_err(|error| (Some(primed), error))
                    },
                        if pacer.is_some() && is_pool && primed < sockets.len() && winner.is_none() && requests_left > 0 => {
                        if let Err((socket, error)) = priming {
                            check_io!(Err::<(), _>(error), socket);
                        }
                        next_prime = Instant::now() + POOL_PRIMING_INTERVAL;
                        primed += 1;
                        checks.pool_primed += 1;
                        checks.checks_sent += 1;
                        requests_left -= 1;
                        if primed == sockets.len() {
                            pacer = None;
                        }
                    },
                    permit = commands.reserve(),
                        if optional_pool && !pool_ready && _budget.is_some() &&
                           primed == sockets.len() && winner.is_none() => {
                        permit?.send(preparation.exchange.signal(UdpSignal::ready()));
                        checks.ready_sent = true;
                        next_send = Instant::now();
                    },
                    _ = sleep_until((start + Duration::from_millis(round * 100)).into()),
                        if early_target.is_some() && requests_left > 0 => {
                        let target = early_target.unwrap();
                        outgoing.push_back((0, target, requests[0].raw.clone(), SendKind::Check));
                        requests_left -= 1;
                        round += 1;
                    },
                    _ = sleep_until((start + Duration::from_millis(round * 100)).into()),
                        if is_directed && round < CHECK_ROUNDS && requests_left > 0 => {
                        let target = selected.unwrap_or(plan.targets[round as usize % plan.targets.len()]);
                        for (index, request) in requests.iter().enumerate().take(requests_left) {
                            outgoing.push_back((index, target, request.raw.clone(), SendKind::Check));
                            requests_left -= 1;
                        }
                        round += 1;
                    },
                    sent = async {
                        if let Some(pacer) = send_pacer.as_mut() {
                            pacer.wait(next_send).await?;
                        } else {
                            sleep_until(next_send.into()).await;
                        }
                        let scheduled_probe = outgoing.is_empty();
                        let (index, target, bytes, kind) = if let Some((index, target, bytes, kind)) = outgoing.front() {
                            (*index, *target, bytes.as_slice(), *kind)
                        } else if is_collide {
                            let (index, target) = collide_flows[probe];
                            (index, target, requests[index].raw.as_slice(), SendKind::Check)
                        } else {
                            let index = if is_pool { probe } else { 0 };
                            let target = plan.targets[probe % plan.targets.len()];
                            (index, target, requests[index].raw.as_slice(), SendKind::Check)
                        };
                        // Ordinary retransmissions reuse the transaction for this target.
                        // Each challenge already owns its distinct transaction.
                        let targeted_check = multiple_targets && kind == SendKind::Check;
                        let previous = if targeted_check {
                            sent_to_target.get(&(index, target))
                        } else {
                            None
                        };
                        let request = if targeted_check && previous.is_none() {
                            Some(make_request()?)
                        } else { None };
                        let bytes = previous.or(request.as_ref()).map_or(bytes, |request| request.raw.as_slice());
                        let result = sockets[index].send_to(bytes, target).await;
                        Ok::<_, anyhow::Error>((index, target, kind, scheduled_probe, request, result))
                    }, if !outgoing.is_empty() || random_probe => {
                        let (index, target, kind, scheduled_probe, request, sent) = sent?;
                        if !scheduled_probe { outgoing.pop_front(); }
                        check_io!(sent, Some(index));
                        if scheduled_probe { probe += 1; requests_left -= 1; }
                        if let Some(request) = request { sent_to_target.insert((index, target), request); }
                        if kind == SendKind::Challenge {
                            if let Some((peer, _, sent)) = challengers[index].as_mut() {
                                if *peer == target { *sent = true; }
                            }
                        }
                        checks.checks_sent += usize::from(kind != SendKind::Reply);
                        checks.search_targets_sent += usize::from((is_search || is_collide) && scheduled_probe);
                        next_send += if random { RANDOM_PACKET_INTERVAL } else { Duration::ZERO };
                    },
                    message = incoming.recv(), if !peer_complete || (early && is_search && !search_ready) => {
                        if let Some(bracket) = receive_check_signal(message, early && is_search && !search_ready, &mut peer_complete)? {
                            checks.ready_received = true;
                            if let Some(window) = bracket {
                                let added = prepend_bracket_targets(&mut plan.targets, probe, window);
                                requests_left += added;
                            }
                            next_send = Instant::now();
                            deadline = Some(next_send + PHASE_BOUND);
                        }
                    },
                    Some((index, received)) = reads.next() => {
                        let (bytes, peer) = check_io!(received, Some(index));
                        reads.push(receive_owned(index, sockets[index].clone()));
                        let SocketAddr::V4(peer) = peer else { continue; };
                        if winner.is_some_and(|w| w != index) { continue; }
                        if is_prime_accept {
                            let peer_ip = *plan.targets[0].ip();
                            if *peer.ip() != peer_ip
                                || peer.port() < 1024
                                || selected.is_some_and(|target| target != peer)
                                || challengers[0].as_ref().is_some_and(|(addr, _, _)| *addr != peer)
                            {
                                continue;
                            }
                            let Some(message) = authenticated_binding(bytes, key.as_bytes(), provider.crypto()) else { continue; };
                            if message.typ == BINDING_SUCCESS {
                                let valid_response = proves_return(&challengers[0], peer, message.transaction_id)
                                    || (peer == plan.targets[0] && message.transaction_id == requests[0].transaction_id);
                                if valid_response && winner.is_none() {
                                    selected = Some(peer);
                                    outgoing.retain(|(_, target, _, _)| *target == peer);
                                    checks.authenticated_reply = true;
                                    winner = Some(0);
                                    preparation.exchange.send(commands, UdpSignal::Complete).await?;
                                }
                            } else if message.typ == BINDING_REQUEST {
                                if replies_left > 0 {
                                    replies_left -= 1;
                                    outgoing.push_back((0, peer, make_reply(message.transaction_id, peer)?, SendKind::Reply));
                                }
                                if winner.is_none() && requests_left > 0 && triggered_left > 0 {
                                    requests_left -= 1; triggered_left -= 1;
                                    if let Some(raw) = &prime_challenge_raw {
                                        outgoing.push_back((0, peer, raw.clone(), SendKind::Challenge));
                                    } else {
                                        let probe = make_request()?;
                                        challengers[0] = Some((peer, probe.transaction_id, false));
                                        prime_challenge_raw = Some(probe.raw.clone());
                                        outgoing.push_back((0, peer, probe.raw, SendKind::Challenge));
                                    }
                                }
                            }
                            continue;
                        }
                        if is_collide {
                            let on_plan = selected.map_or_else(|| plan.targets.contains(&peer), |target| peer == target);
                            if !on_plan && (winner.is_some()
                                || !plan.targets.first().is_some_and(|t| t.ip() == peer.ip())
                                || peer.port() < 1024
                                || challengers[index].as_ref().is_some_and(|(addr, _, _)| *addr != peer))
                            {
                                continue;
                            }
                            let Some(message) = authenticated_binding(bytes, key.as_bytes(), provider.crypto()) else { continue; };
                            let return_proven = !on_plan && message.typ == BINDING_SUCCESS
                                && proves_return(&challengers[index], peer, message.transaction_id);
                            if !on_plan && !return_proven
                                && (message.typ != BINDING_REQUEST || challengers[index].is_some()
                                    || replies_left == 0 || requests_left == 0 || triggered_left == 0)
                            {
                                continue;
                            }
                            let valid_response = return_proven
                                || (on_plan && message.typ == BINDING_SUCCESS
                                    && sent_to_target.get(&(index, peer))
                                        .is_some_and(|req| message.transaction_id == req.transaction_id));
                            if valid_response && winner.is_none() {
                                selected = Some(peer);
                                winner = Some(index);
                                checks.authenticated_reply = true;
                                outgoing.retain(|(i, target, _, _)| *i == index && *target == peer);
                                if let Some(transaction) = pending_replies.remove(&(index, peer)) {
                                    if replies_left > 0 {
                                        replies_left -= 1;
                                        outgoing.push_front((index, peer, make_reply(transaction, peer)?, SendKind::Reply));
                                    }
                                }
                                let complete = preparation.exchange.send(commands, UdpSignal::Complete);
                                if let Some(until) = deadline {
                                    timeout_at(until.into(), complete).await??;
                                } else {
                                    complete.await?;
                                }
                            } else if message.typ == BINDING_REQUEST {
                                if collide_controlling && winner.is_none() {
                                    pending_replies.insert((index, peer), message.transaction_id);
                                } else if replies_left > 0 {
                                    replies_left -= 1;
                                    outgoing.push_front((index, peer, make_reply(message.transaction_id, peer)?, SendKind::Reply));
                                }
                                if winner.is_none() && requests_left > 0 && triggered_left > 0 {
                                    requests_left -= 1; triggered_left -= 1;
                                    let (probe_bytes, kind) = if !on_plan {
                                        let probe = make_request()?;
                                        challengers[index] = Some((peer, probe.transaction_id, false));
                                        (probe.raw, SendKind::Challenge)
                                    } else {
                                        (requests[index].raw.clone(), SendKind::Check)
                                    };
                                    outgoing.push_front((index, peer, probe_bytes, kind));
                                }
                            }
                            continue;
                        }
                        let exact_path = early && plan.observed_on_retained(index, peer);
                        if (exact_path && !exact_active) || (early && !optional_ready && !exact_path) { continue; }
                        let off_plan = selected.map_or_else(
                            || if is_pool {
                                peer != plan.targets[index % plan.targets.len()]
                            } else {
                                !plan.targets.contains(&peer)
                            },
                            |target| peer != target,
                        );
                        let valid_off_plan = Observation::Observed { address: *peer.ip(), port: peer.port() }.valid()
                            || (is_pool && plan.targets.first().is_some_and(|t| t.ip() == peer.ip()) && peer.port() >= 1024);
                        if off_plan && (winner.is_some() || !valid_off_plan
                            || challengers[index].as_ref().is_some_and(|(addr, _, _)| *addr != peer))
                        {
                            continue;
                        }
                        let Some(message) = authenticated_binding(bytes, key.as_bytes(), provider.crypto()) else { continue; };
                        let return_proven = off_plan && message.typ == BINDING_SUCCESS &&
                            proves_return(&challengers[index], peer, message.transaction_id);
                        if off_plan && !return_proven &&
                            (message.typ != BINDING_REQUEST || challengers[index].is_some() ||
                             replies_left == 0 || requests_left == 0 || triggered_left == 0) { continue; }
                        let sent = if multiple_targets { sent_to_target.get(&(index, peer)) } else { Some(&requests[index]) };
                        let valid_response = return_proven || (!off_plan && message.typ == BINDING_SUCCESS &&
                            sent.is_some_and(|request| message.transaction_id == request.transaction_id));
                        if return_proven || (selected.is_none() &&
                            (valid_response || !off_plan && !directed && !is_search && message.typ == BINDING_REQUEST)) {
                            selected = Some(peer);
                            outgoing.retain(|(_, target, _, _)| *target == peer);
                        }
                        let request = message.typ == BINDING_REQUEST && replies_left > 0;
                        let reply = if request && selected.is_none() && !directed {
                            pending_replies.insert((index, peer), message.transaction_id);
                            None
                        } else if request {
                            Some(message.transaction_id)
                        } else if valid_response && winner.is_none() {
                            pending_replies.remove(&(index, peer))
                        } else { None };
                        if let Some(transaction) = reply {
                            replies_left -= 1;
                            outgoing.push_back((index, peer, make_reply(transaction, peer)?, SendKind::Reply));
                        }
                        if request && winner.is_none() && requests_left > 0 && triggered_left > 0 {
                            requests_left -= 1; triggered_left -= 1;
                            let (probe, kind) = if off_plan {
                                let probe = make_request()?;
                                challengers[index] = Some((peer, probe.transaction_id, false));
                                (probe.raw, SendKind::Challenge)
                            } else { (requests[index].raw.clone(), SendKind::Check) };
                            if is_search { outgoing.push_front((index, peer, probe, kind)); }
                            else { outgoing.push_back((index, peer, probe, kind)); }
                        } else if valid_response && winner.is_none() {
                            checks.authenticated_reply = true;
                            winner = Some(index);
                            exact_winner = exact_path;
                            extra_pool = None;
                            let complete = preparation.exchange.send(commands, UdpSignal::Complete);
                            if let Some(until) = if exact_winner { exact } else { deadline } {
                                timeout_at(until.into(), complete).await??;
                            } else {
                                complete.await?;
                            }
                        }
                    }
                }
            })
        };
        let result = match ordinary_deadline {
            Some(deadline) => timeout_at(deadline.into(), run).await.map_err(anyhow::Error::from).and_then(|result| result),
            None => run.await,
        };
        checks.peer_complete = Some(peer_complete);
        let index = result?;
        let expires = if !random || exact_winner { Some(preparation.expires) } else { deadline };
        check_not_retired(expires, Instant::now())?;
        drop(reads);
        let socket = Arc::into_inner(sockets.swap_remove(index))
            .ok_or_else(|| anyhow::anyhow!("preparation socket still in use"))?;
        drop(sockets);
        Ok(Prepared {
            #[cfg(test)]
            checks: *checks,
            socket,
            remote: selected.unwrap(),
        })
    }
}
fn authenticated_binding(bytes: Vec<u8>, key: &[u8], crypto: &dyn rtc_crypto::RTCCrypto) -> Option<Message> {
    let mut message = Message { raw: bytes, ..Default::default() };
    message.decode().ok()?;
    MessageIntegrity::check(&mut message, key, crypto).ok()?;
    Some(message)
}

fn proves_return(challenge: &Option<(SocketAddrV4, TransactionId, bool)>, peer: SocketAddrV4, tx: TransactionId) -> bool {
    matches!(challenge, Some((addr, expected, true)) if *addr == peer && *expected == tx)
}
impl Prepared {
    /// Call only after mutual success on this still-current authorized pair.
    /// The consuming socket goes to the existing PC; the tuple becomes a remote ICE candidate.
    pub fn commit(self) -> Result<(std::net::UdpSocket, SocketAddrV4)> {
        Ok((self.socket.into_std()?, self.remote))
    }
}
async fn receive_owned(
    index: usize,
    socket: Arc<UdpSocket>,
) -> (usize, std::io::Result<(Vec<u8>, SocketAddr)>) {
    (index, receive(index, &socket).await.map(|(_, bytes, peer)| (bytes, peer)))
}

async fn receive(
    index: usize,
    socket: &UdpSocket,
) -> std::io::Result<(usize, Vec<u8>, SocketAddr)> {
    let mut bytes = vec![0; 1024];
    let (n, peer) = recv_datagram(socket, &mut bytes).await?;
    bytes.truncate(n);
    Ok((index, bytes, peer))
}

async fn recv_datagram(socket: &UdpSocket, bytes: &mut [u8]) -> std::io::Result<(usize, SocketAddr)> {
    loop {
        match socket.recv_from(bytes).await {
            // ICMP rejects an earlier datagram on this socket.
            Err(error) if matches!(error.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionRefused
            ) => continue,
            result => return result,
        }
    }
}

fn usable_mapping(endpoint: &SocketAddrV4) -> bool {
    Observation::valid_address(*endpoint.ip()) && endpoint.port() >= 1024
}

async fn bindings(
    socket: &UdpSocket,
    servers: impl Stream<Item = SocketAddrV4> + Unpin,
    // The destinations asked and when, in the order of their observations.
    asked: &mut Vec<(SocketAddrV4, Instant)>,
    observations: &mut [Option<SocketAddrV4>; Observation::SURVEY_DESTINATIONS],
    mut elsewheres: Option<&mut [Option<SocketAddrV4>; Observation::SURVEY_DESTINATIONS]>,
    mut survey_sends: Option<&mut SurveySends>,
    first_reply_bound: Option<Duration>,
    sample_grace: Option<Duration>,
) -> Result<()> {
    let local = socket.local_addr()?;
    let mut clients: Vec<(SocketAddrV4, Option<Client>)> = Vec::with_capacity(Observation::SURVEY_DESTINATIONS);
    let mut servers = Some(servers);
    let mut sample_until: Option<Instant> = first_reply_bound.map(|d| Instant::now() + d);
    let mut usable_seen = false;
    loop {
        let mut next_timeout = None;
        // Each destination sends before another is admitted, so replies fill slots in first-send order.
        'destination: for (slot_index, ((remote, slot), observation)) in
            clients.iter_mut().zip(observations.iter_mut()).enumerate()
        {
            let Some(client) = slot else { continue };
            if let Some(event) = client.poll_event() {
                if let StunEvent::Message(message) = event {
                    let mut address = XorMappedAddress::default();
                    if message.typ == BINDING_SUCCESS && address.get_from(&message).is_ok() {
                        if let std::net::IpAddr::V4(ip) = address.ip {
                            let mapped = SocketAddrV4::new(ip, address.port);
                            if usable_mapping(&mapped) {
                                *observation = Some(mapped);
                                if let Some(elsewheres) = elsewheres.as_deref_mut() {
                                    if let Some(SocketAddr::V4(other)) =
                                        piik_nat::stun::answer(&message.raw, message.transaction_id.0)
                                            .and_then(|answer| answer.elsewhere)
                                    {
                                        if usable_stun_destination(other)
                                            && (other.ip() != remote.ip() || other.port() != remote.port())
                                        {
                                            elsewheres[slot_index] = Some(other);
                                        }
                                    }
                                }
                                if !usable_seen {
                                    usable_seen = true;
                                    sample_until = sample_grace.map(|g| Instant::now() + g);
                                }
                            }
                        }
                    }
                }
                *slot = None;
                continue;
            }
            while let Some(packet) = client.poll_write() {
                match socket.send_to(&packet.message, packet.transport.peer_addr).await {
                    Ok(_) => {
                        if let Some(sends) = survey_sends.as_deref_mut() {
                            sends.requests_sent += 1;
                        }
                    }
                    Err(error) => {
                        if let Some(sends) = survey_sends.as_deref_mut() {
                            sends.send_os_error = sends.send_os_error.or_else(|| error.raw_os_error());
                        }
                        *slot = None;
                        continue 'destination;
                    }
                }
            }
            let deadline = client.poll_timeout().ok_or_else(|| anyhow::anyhow!("STUN transaction ended"))?;
            next_timeout = Some(next_timeout.map_or(deadline, |previous: Instant| previous.min(deadline)));
        }
        if servers.is_none() && next_timeout.is_none() {
            return Ok(());
        }
        let mut buffer = [0; 1024];
        tokio::select! {
            remote = async { servers.as_mut().unwrap().next().await }, if servers.is_some() => {
                let Some(remote) = remote else {
                    drop(servers.take());
                    continue;
                };
                let now = Instant::now();
                let mut client = ClientBuilder::new().build(now, local, remote.into(), TransportProtocol::UDP)?;
                let mut request = Message::new();
                request.build(&[Box::new(BINDING_REQUEST), Box::new(TransactionId::new())])?;
                client.handle_write(TaggedMessage { now, message: request })?;
                clients.push((remote, Some(client)));
                asked.push((remote, now));
                if clients.len() == observations.len() {
                    drop(servers.take());
                }
            },
            _ = async { sleep_until(sample_until.unwrap().into()).await }, if sample_until.is_some() => {
                return Ok(());
            },
            _ = async { sleep_until(next_timeout.unwrap().into()).await }, if next_timeout.is_some() => {
                let now = Instant::now();
                for client in clients.iter_mut().filter_map(|(_, client)| client.as_mut()) {
                    client.handle_timeout(now)?;
                }
            },
            result = recv_datagram(socket, &mut buffer), if next_timeout.is_some() => {
                let (n, peer) = result?;
                if let Some(client) = clients.iter_mut().find(|(remote, _)| SocketAddr::V4(*remote) == peer)
                    .and_then(|(_, client)| client.as_mut()) {
                    let _ = client.handle_read(TaggedBytesMut { now: Instant::now(),
                        transport: TransportContext { local_addr: local, peer_addr: peer, ecn: None, transport_protocol: TransportProtocol::UDP },
                        message: buffer[..n].into() });
                }
            }
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use anyhow::Context;
    use std::collections::HashSet;
    use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};

    async fn observe(
        exchange: Exchange,
        servers: impl Stream<Item = SocketAddrV4>,
        bound_source: Arc<OnceLock<Ipv4Addr>>,
    ) -> Result<(Ipv4Addr, Observation, Option<UdpSocket>)> {
        let (local, reading, retained) = observe_survey(exchange, servers, bound_source).await?;
        Ok((local, reading.classify(), retained))
    }

    #[test]
    fn nat_exact_observed_rounds_and_signals_remain_independent() -> Result<()> {
        let first = SocketAddrV4::new(Ipv4Addr::new(192, 0, 2, 1), 43000);
        let second = SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 2), 43001);
        let other = SocketAddrV4::new(*first.ip(), 43002);
        let plan = ProbePlan {
            targets: vec![first, second, other],
            early_targets: vec![first, second],
            mode: CheckMode::Search,
        };
        for (round, target) in (0..CHECK_ROUNDS).zip([first, second].into_iter().cycle()) {
            assert_eq!(observed_round(&plan.early_targets, round, true), Some(target));
        }
        assert_eq!(observed_round(&plan.early_targets, CHECK_ROUNDS, true), None);
        assert_eq!(observed_round(&plan.early_targets, 0, false), None);
        assert!(plan.observed_on_retained(0, first));
        assert!(!plan.observed_on_retained(1, first));
        assert!(!plan.observed_on_retained(0, other));

        let mut peer_complete = false;
        assert!(receive_check_signal(Some(UdpSignal::Complete), true, &mut peer_complete)?.is_none());
        assert!(peer_complete);
        assert!(receive_check_signal(Some(UdpSignal::ready()), true, &mut peer_complete)?.is_some());
        assert!(peer_complete);

        let mut peer_complete = false;
        assert!(receive_check_signal(Some(UdpSignal::ready()), true, &mut peer_complete)?.is_some());
        assert!(!peer_complete);
        assert!(receive_check_signal(Some(UdpSignal::Complete), false, &mut peer_complete)?.is_none());
        assert!(peer_complete);
        assert!(receive_check_signal(None, false, &mut peer_complete).is_err());
        Ok(())
    }

    struct FakePoolSocket(Arc<AtomicUsize>);
    impl Drop for FakePoolSocket {
        fn drop(&mut self) { self.0.fetch_add(1, Ordering::Relaxed); }
    }

    #[tokio::test]
    async fn nat_exact_partial_allocation_releases_sockets_and_permits() {
        for cancelled in [false, true] {
            let capacity = Semaphore::new(2);
            let dropped = Arc::new(AtomicUsize::new(0));
            let mut opened = false;
            let mut pool = Box::pin(acquire_extra_pool(&capacity, 2, || {
                std::future::ready(if std::mem::replace(&mut opened, true) {
                    Err(std::io::Error::from(std::io::ErrorKind::AddrNotAvailable))
                } else { Ok(FakePoolSocket(dropped.clone())) })
            }));
            assert!(futures_util::poll!(pool.as_mut()).is_pending());
            assert_eq!(capacity.available_permits(), 0);
            if cancelled { drop(pool); }
            else { assert!(pool.await.is_err()); }
            assert_eq!(dropped.load(Ordering::Relaxed), 1);
            assert_eq!(capacity.available_permits(), 2);
        }
    }

    #[test]
    fn rebinding_requires_authenticated_return_on_the_challenged_socket() -> Result<()> {
        let provider = rtc_crypto::default_provider()?;
        let crypto = provider.crypto();
        let key = "51".repeat(32);
        let old = TransactionId::new();
        let fresh = TransactionId::new();
        let decoy = SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 51), 40001);
        let peer = SocketAddrV4::new(*decoy.ip(), 40002);
        let signed = |tx: TransactionId, password: String| -> Result<Vec<u8>> {
            let mut response = Message::new();
            response.build(&[Box::new(BINDING_SUCCESS), Box::new(tx)])?;
            MessageIntegrity::new_short_term_integrity_with_provider(password, crypto).add_to(&mut response)?;
            FINGERPRINT.add_to(&mut response)?;
            Ok(response.raw)
        };
        let slots = [Some((decoy, TransactionId::new(), true)), Some((peer, fresh, true))];
        let accepts = |index: usize, from: SocketAddrV4, packet: Vec<u8>| {
            authenticated_binding(packet, key.as_bytes(), crypto).is_some_and(|response|
                response.typ == BINDING_SUCCESS && proves_return(&slots[index], from, response.transaction_id))
        };
        assert!(!accepts(1, peer, signed(fresh, "52".repeat(32))?));
        assert!(!accepts(1, peer, signed(old, key.clone())?));
        assert!(!accepts(0, peer, signed(fresh, key.clone())?));
        assert!(!accepts(1, decoy, signed(fresh, key.clone())?));
        assert!(!proves_return(&Some((peer, fresh, false)), peer, fresh));
        assert!(accepts(1, peer, signed(fresh, key.clone())?));
        Ok(())
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn initial_ice_exhaustion_with_queued_candidate_provider() -> Result<()> {
        use crate::peer::{tests::{driver, support::exchange}, Event, PeerState, server_udp::ServerUdp, transport::Runtime};
        use piik_core::wire::{PairInfo, UdpPreparation};
        use std::sync::Mutex;
        let _alone = BUDGETS.lock().await;
        let mut retained = Vec::new();
        for (delay, useful) in [(false, true), (true, true), (true, false)] {
            let mut peers = Vec::new();
            let mut feeds = Vec::new();
            let id = Uuid::new_v4();
            let mut traces = Vec::new();
            let mut handles = Vec::new();
            let mut signals = Vec::new();
            for _ in 0..2 {
                let (mut d, events, commands, stop) = driver();
                d.transport = Runtime::new(Some(ServerUdp::bind(&[("[::1]:0".parse()?, None)])?));
                d.create_pair(&PairInfo { id, peer_id: Uuid::new_v4(), rooms: vec![],
                    incoming: vec![], outgoing: vec![], can_receive_large_h264: false, can_receive_video_layers: false,
                    udp_preparation: Some(UdpPreparation(Uuid::nil())) }).await?;
                let pc = d.pairs[&id].pc.clone();
                let trace = Arc::new(Mutex::new(vec![]));
                let observer = trace.clone();
                pc.observe_ice_states(observer).await?;
                traces.push(trace);
                handles.push(pc);
                peers.push(d);
                feeds.push(events);
                signals.push((commands, stop));
            }
            let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let (pool, sources) = open_pool(id, &socket).await?;
            // Exactly one authorized tuple can answer, independently of search ordering.
            let known = sources.into_iter().min().context("pool sent no local probe")?;
            let silent_target = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let SocketAddr::V4(miss) = silent_target.local_addr()? else { unreachable!() };
            let search = random_side(id, Some(socket), vec![known, miss])?;
            let mut events = Vec::new();
            let mut jobs = Vec::new();
            for (index, (task, rx, input)) in [pool, search].into_iter().enumerate() {
                jobs.push(task.abort_handle());
                peers[index].preparings.insert(id, Pending::for_transport(&handles[index], Exchange::fixture(id), input, task, Default::default()));
                events.push(rx);
            }
            let silent = UdpSocket::bind("[::1]:0").await?;
            let silent_addr = silent.local_addr()?;
            let sink = |sdp: String| -> Result<String> {
                let mut seen = false;
                let sdp = sdp.lines().map(|line| {
                    if let Some(c) = line.strip_prefix("a=candidate:") {
                        seen = true;
                        let mut fields: Vec<_> = c.split_ascii_whitespace().map(String::from).collect();
                        fields[4] = silent_addr.ip().to_string();
                        fields[5] = silent_addr.port().to_string();
                        format!("a=candidate:{}\r\n", fields.join(" "))
                    } else { format!("{line}\r\n") }
                }).collect();
                ensure!(seen, "missing ordinary host candidate");
                Ok(sdp)
            };
            let channel = handles[0].create_channel("piik-room").await?;
            let offer = handles[0].offer().await?.context("no offer")?;
            let answer = handles[1].accept(offer.kind, sink(offer.sdp.unwrap())?).await?.context("no answer")?;
            handles[0].accept(answer.kind, sink(answer.sdp.unwrap())?).await?;
            let start = Instant::now();
            let mut checks = 0;
            if delay {
                let mut buf = [0; 1500];
                tokio::time::timeout(Duration::from_secs(35), async {
                    while !traces.iter().all(|trace| trace.lock().unwrap().contains(&str0m::IceConnectionState::Disconnected)) {
                        tokio::select! {
                            result = silent.recv_from(&mut buf) => { let (size, _) = result?;
                                if size >= 20 && buf[0..2] == [0,1] { checks += 1; } },
                            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
                        }
                    }
                    Ok::<_, anyhow::Error>(())
                }).await.context("ordinary ICE did not exhaust")??;
                ensure!(checks >= 2);
            }
            for (i, receiver) in feeds.iter_mut().enumerate() {
                while let Ok(event) = receiver.try_recv() {
                    if matches!(event, Event::State(_, PeerState::Failed)) { peers[i].event(event).await?; }
                }
            }
            let live = peers.iter().all(|peer| peer.pairs.contains_key(&id));
            eprintln!("GATHER delay={delay} useful={useful} t_ms={} checks={checks} live={live} pending={:?} jobs_ended={:?}",
                start.elapsed().as_millis(), peers.iter().map(|p| p.preparings.len()).collect::<Vec<_>>(),
                jobs.iter().map(|j| j.is_finished()).collect::<Vec<_>>());
            if !live {
                ensure!(peers.iter().all(|p| p.preparings.is_empty()) && jobs.iter().all(|j| j.is_finished()));
            } else {
                let released = Instant::now();
                if !useful {
                    for peer in &mut peers { peer.preparings.get_mut(&id).unwrap().signal(UdpSignal::Unavailable {})?; }
                }
                if useful {
                    peers[1].preparings.get_mut(&id).unwrap().signal(UdpSignal::ready())?;
                    for i in [1, 0] {
                        let signal = udp(tokio::time::timeout(Duration::from_secs(6), events[i].recv()).await?)
                            .context("missing mutual proof")?;
                        ensure!(matches!(signal, UdpSignal::Complete));
                        peers[1-i].preparings.get_mut(&id).unwrap().signal(signal)?;
                    }
                }
                let mut tuples = Vec::new();
                for peer in &mut peers {
                    let (_, result) = next(&mut peer.preparings).await.unwrap();
                    if let Ok(Ok(winner)) = &result {
                        tuples.push((winner.socket.local_addr()?, SocketAddr::V4(winner.remote)));
                    }
                    let pending = peer.preparings.remove(&id).unwrap();
                    peer.prepared(pending, result).await;
                    eprintln!("GATHER adopt state={:?} provider={:?}", peer.pairs[&id].state.load(Ordering::Acquire), peer.pairs[&id].preparation_result);
                }
                if useful {
                    ensure!(tuples.len() == 2 && tuples[0] == (tuples[1].1, tuples[1].0), "different winning tuples {tuples:?}");
                    ensure!(tuples[0].0 == SocketAddr::V4(known));
                    let opening = async {
                        while let Some(event) = feeds[1].recv().await {
                            if let Event::Channel(_, channel) = event { return Ok(channel); }
                        }
                        bail!("RTC event stream closed");
                    };
                    tokio::pin!(opening);
                    let remote = match tokio::time::timeout(Duration::from_secs(8), &mut opening).await {
                        Ok(result) => result?,
                        Err(_) => {
                            for (pc, states) in handles.iter().zip(&traces) {
                                let (snapshot, _) = pc.gathering_snapshot().await?;
                                eprintln!("GATHER eight_seconds {snapshot} states={:?}", states.lock().unwrap());
                            }
                            bail!("original RTC missed the eight-second channel-open check");
                        }
                    };
                    for dc in [&channel, &remote] {
                        ensure!(matches!(tokio::time::timeout(Duration::from_secs(5), dc.poll()).await?, Some(crate::peer::ChannelEvent::Open)));
                    }
                    exchange(&channel, &remote, "late candidate").await?;
                    ensure!(peers.iter().zip(&handles).all(|(d,h)| d.pairs[&id].pc.instance == h.instance));
                    let data_ms = released.elapsed().as_millis();
                    for pc in &handles {
                        let snapshot = tokio::time::timeout(Duration::from_secs(3), async {
                            loop {
                                let (snapshot, selected) = pc.gathering_snapshot().await?;
                                if selected { return Ok::<_, anyhow::Error>(snapshot); }
                                tokio::time::sleep(Duration::from_millis(20)).await;
                            }
                        }).await.context("prepared tuple was not selected")??;
                        eprintln!("GATHER {snapshot}");
                    }
                    eprintln!("GATHER same_instance_sctp=true release_to_data_ms={data_ms}");
                } else {
                    for (d, receiver) in peers.iter_mut().zip(&mut feeds) {
                        tokio::time::timeout(Duration::from_secs(3), async {
                            while let Some(event) = receiver.recv().await {
                                if matches!(event, Event::State(_, PeerState::Failed)) { return d.event(event).await; }
                            }
                            bail!("missing terminal report")
                        }).await.context("exhausted RTC survived empty provider")??;
                        ensure!(!d.pairs.contains_key(&id));
                    }
                    eprintln!("GATHER empty_provider_retired=true");
                }
            }
            retained.push(live);
            for d in peers { close_driver(d, id).await; }
        }
        ensure!(retained == [true, true, true], "ordinary exhaustion retired the pending provider: {retained:?}");
        Ok(())
    }

    struct PendingLookup(Arc<AtomicUsize>);
    impl Drop for PendingLookup {
        fn drop(&mut self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn fixture_servers(names: &[&str]) -> Vec<StunServer> {
        names.iter().map(|name| StunServer { host: name.to_string(), port: 3478 }).collect()
    }

    /// Tests that occupy or count shared pool sockets run alone.
    static BUDGETS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn udp(event: Option<NativeEvent>) -> Option<UdpSignal> {
        match event {
            Some(NativeEvent::Command(Command::Signal { payload, .. })) => payload.udp,
            _ => None,
        }
    }

    /// One side of a random preparation: its task, what it tells its peer and its input.
    type Side = (JoinHandle<Result<Prepared>>, mpsc::Receiver<NativeEvent>, mpsc::Sender<UdpSignal>);

    /// Starts a search from `socket`, or a pool without one. The first phase's bound
    /// has passed already: neither role is on that clock.
    fn random_side(pair: Uuid, socket: Option<UdpSocket>, targets: Vec<SocketAddrV4>) -> Result<Side> {
        let mode = if socket.is_some() {
            CheckMode::Search
        } else {
            CheckMode::Pool { sockets: RANDOM_PORTS, ready_after: RANDOM_PORTS, bracket_step: None }
        };
        side(pair, socket, ProbePlan { targets, early_targets: Vec::new(), mode }, Instant::now())
    }

    /// Starts one side's checks from `socket`, or from the sockets its plan opens.
    fn side(pair: Uuid, socket: Option<UdpSocket>, plan: ProbePlan, expires: Instant) -> Result<Side> {
        let (commands, events) = mpsc::channel(4);
        let (input, mut incoming) = mpsc::channel(4);
        let survey = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), [81; 32], Ipv4Addr::LOCALHOST, expires)?,
            initiator: false,
            observation: Observation::Unknown,
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: socket,
        };
        let task = tokio::spawn(async move { survey.check_plan(plan, &commands, &mut incoming).await });
        Ok((task, events, input))
    }

    /// Opens a pool toward the socket of its search and returns it at its Ready
    /// with the sources it primed from.
    async fn open_pool(pair: Uuid, search: &UdpSocket) -> Result<(Side, Vec<SocketAddrV4>)> {
        open_pool_ready_after(pair, search, None, RANDOM_PORTS).await
    }

    /// The same for a pool that says Ready when `ready_after` of its sockets made mappings.
    async fn open_pool_ready_after(pair: Uuid, search: &UdpSocket, retained: Option<UdpSocket>, ready_after: usize) -> Result<(Side, Vec<SocketAddrV4>)> {
        let SocketAddr::V4(target) = search.local_addr()? else { unreachable!() };
        let plan = ProbePlan {
            targets: vec![target],
            early_targets: Vec::new(),
            mode: CheckMode::Pool { sockets: RANDOM_PORTS, ready_after, bracket_step: None },
        };
        let mut pool = side(pair, retained, plan, Instant::now())?;
        let mut sources = HashSet::new();
        let mut bytes = [0; 1024];
        loop {
            tokio::select! {
                event = pool.1.recv() => {
                    ensure!(matches!(udp(event), Some(UdpSignal::Ready { .. })), "pool readiness missing");
                    return Ok((pool, sources.into_iter().collect()));
                }
                received = search.recv_from(&mut bytes) => {
                    let (_, SocketAddr::V4(peer)) = received? else { unreachable!() };
                    sources.insert(peer);
                }
            }
        }
    }

    /// Carries each side's Complete to the other and returns what the pool and the search prepared.
    async fn complete(mut pool: Side, mut search: Side) -> Result<[Prepared; 2]> {
        for (events, peer) in [(&mut search.1, &pool.2), (&mut pool.1, &search.2)] {
            ensure!(matches!(udp(events.recv().await), Some(UdpSignal::Complete)), "authenticated tuple proof missing");
            peer.send(UdpSignal::Complete).await?;
        }
        Ok([pool.0.await??, search.0.await??])
    }

    /// A side waits for capacity when it has taken every signal it was given and
    /// is still running with its budget out of reach.
    async fn waits(side: &Side) -> Result<()> {
        tokio::time::timeout(Duration::from_secs(3), async {
            while side.2.capacity() < side.2.max_capacity() { tokio::task::yield_now().await; }
        }).await.context("the preparation did not take its signals")?;
        tokio::time::sleep(Duration::from_millis(100)).await;
        ensure!(!side.0.is_finished(), "the preparation ended instead of waiting for capacity");
        Ok(())
    }

    /// A Driver with one pair that may prepare, and the commands it sends.
    async fn driver_with_pair() -> Result<(super::super::Driver, mpsc::Receiver<NativeEvent>, tokio::sync::watch::Sender<bool>, Uuid)> {
        let (mut driver, _events, commands, stop) = super::super::tests::driver();
        let pair = Uuid::new_v4();
        driver.create_pair(&PairInfo {
            id: pair, peer_id: Uuid::new_v4(), udp_preparation: Some(piik_core::wire::UdpPreparation(Uuid::nil())),
            can_receive_large_h264: false,
            can_receive_video_layers: false, rooms: vec![], incoming: vec![], outgoing: vec![],
        }).await?;
        Ok((driver, commands, stop, pair))
    }

    async fn close_driver(mut driver: super::super::Driver, pair: Uuid) {
        driver.retire_pair(pair, crate::diagnostics::RetirementReason::ProjectionRemoved).await;
        driver.bytes.close().await;
        driver.transport.close().await;
    }

    /// Fills the Driver's command queue and returns how many commands it holds.
    fn fill(driver: &super::super::Driver) -> usize {
        let mut held = 0;
        while driver.commands.try_send(signal(Uuid::nil(), UdpSignal::Complete)).is_ok() { held += 1; }
        held
    }

    /// Receives `held` fillers in order, then the notice to `pair`.
    async fn drained_to_notice(commands: &mut mpsc::Receiver<NativeEvent>, held: usize, pair: Uuid) -> Result<()> {
        for _ in 0..held {
            match commands.recv().await {
                Some(NativeEvent::Command(Command::Signal { pair_id, payload })) if pair_id.is_nil()
                    && matches!(payload.udp, Some(UdpSignal::Complete)) => {}
                _ => bail!("a queued command was lost or reordered"),
            }
        }
        match commands.recv().await {
            Some(NativeEvent::Command(Command::Signal { pair_id, payload })) if pair_id == pair
                && matches!(payload.udp, Some(UdpSignal::Unavailable {})) => {}
            _ => bail!("the peer was not told"),
        }
        ensure!(commands.try_recv().is_err(), "the notice was repeated");
        Ok(())
    }

    /// A pool that holds its sockets and said Ready, with its input and the socket it primed.
    async fn ready_pool(pair: Uuid) -> Result<(JoinHandle<Result<Prepared>>, mpsc::Sender<UdpSignal>, UdpSocket)> {
        let target = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let ((task, _said, input), _) = open_pool(pair, &target).await?;
        assert_eq!(POOL_SOCKETS.available_permits(), RANDOM_PORTS);
        Ok((task, input, target))
    }

    fn silent(socket: &UdpSocket) -> bool {
        matches!(socket.try_recv_from(&mut [0; 1024]), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
    }

    #[cfg(feature = "capture")]
    pub(crate) async fn pool_retirement(peers: &super::super::NativePeers, pair: Uuid, ready: tokio::sync::oneshot::Sender<()>)
        -> impl std::future::Future<Output = Result<()>> + use<> {
        let budgets = BUDGETS.lock().await;
        let driver = peers.input.clone();
        async move {
            let _budgets = budgets;
            let (task, input, _target) = ready_pool(pair).await?;
            let (installed, done) = tokio::sync::oneshot::channel();
            driver.send(super::super::Input::InstallReadyPool(pair, input, task, installed)).await?;
            done.await?;
            ready.send(()).map_err(|_| anyhow::anyhow!("site ended before pool installation"))?;
            let _capacity = tokio::time::timeout(Duration::from_secs(5), POOL_SOCKETS.acquire_many(2 * RANDOM_PORTS as u32))
                .await.context("offline preparation kept its socket allowance")??;
            Ok(())
        }
    }

    #[tokio::test]
    async fn search_answers_the_winning_pool_socket_after_other_ports_requested_replies() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let pair = Uuid::new_v4();
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let search_address = socket.local_addr()?;
        let (pool, sources) = open_pool(pair, &socket).await?;
        let winner = *sources.first().context("pool did not prime a socket")?;
        // Keep one genuine pool port. Earlier candidate requests reach Search, but their
        // return checks receive no answers. Only the chosen Pool socket can complete.
        let mut bytes = [0; 1024];
        while socket.try_recv_from(&mut bytes).is_ok() {}
        let provider = rtc_crypto::default_provider()?;
        let integrity = MessageIntegrity::new_short_term_integrity_with_provider("51".repeat(32), provider.crypto());
        let mut quiet = Vec::new();
        let mut targets = Vec::new();
        for _ in 0..RANDOM_REPLY_BUDGET {
            let candidate = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))?;
            let SocketAddr::V4(address) = candidate.local_addr()? else { unreachable!() };
            let mut request = Message::new();
            request.build(&[Box::new(BINDING_REQUEST), Box::new(TransactionId::new())])?;
            integrity.add_to(&mut request)?;
            candidate.send_to(&request.raw, search_address)?;
            quiet.push(candidate);
            targets.push(address);
        }
        targets.push(winner);
        let search = random_side(pair, Some(socket), targets)?;
        search.2.send(UdpSignal::ready()).await?;
        let stop_pool = pool.0.abort_handle();
        let stop_search = search.0.abort_handle();
        let result = tokio::time::timeout(PHASE_BOUND + Duration::from_secs(1), complete(pool, search)).await;
        stop_pool.abort();
        stop_search.abort();
        let [pool, search] = result??;
        let (pool_socket, pool_target) = pool.commit()?;
        let (search_socket, search_target) = search.commit()?;
        assert_eq!(SocketAddr::V4(search_target), pool_socket.local_addr()?);
        assert_eq!(search_target, winner);
        assert_eq!(SocketAddr::V4(pool_target), search_socket.local_addr()?);
        Ok(())
    }

    #[tokio::test]
    async fn a_search_waiting_for_ready_then_has_its_whole_run() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let pair = Uuid::new_v4();
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let (mut pool, sources) = open_pool(pair, &socket).await?;
        let search = random_side(pair, Some(socket), sources)?;
        tokio::time::sleep(PHASE_BOUND + Duration::from_millis(200)).await;
        assert!(pool.1.try_recv().is_err(), "the search ran before Ready");
        assert!(!search.0.is_finished(), "a clock ended the wait for Ready");
        search.2.send(UdpSignal::ready()).await?;
        let [pool, search] = complete(pool, search).await?;
        assert!(pool.checks.ready_sent && pool.checks.authenticated_reply);
        assert!(search.checks.ready_received && search.checks.authenticated_reply);
        assert_eq!((pool.checks.peer_complete, search.checks.peer_complete), (Some(true), Some(true)));
        assert_eq!((pool.checks.socket_count, search.checks.socket_count), (RANDOM_PORTS, 1));
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS);
        Ok(())
    }

    #[tokio::test]
    async fn a_search_needs_no_pool_socket_permit() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let pair = Uuid::new_v4();
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let (pool, sources) = open_pool(pair, &socket).await?;
        // With the socket budget taken, a search still runs.
        let _rest = POOL_SOCKETS.try_acquire_many(RANDOM_PORTS as u32)?;
        assert_eq!(POOL_SOCKETS.available_permits(), 0);
        let search = random_side(pair, Some(socket), sources)?;
        search.2.send(UdpSignal::ready()).await?;
        let [_, search] = complete(pool, search).await?;
        assert!(search.checks.authenticated_reply);
        Ok(())
    }

    #[tokio::test]
    async fn three_ready_searches_can_probe_before_any_finishes() -> Result<()> {
        let sink = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let alternate = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(first) = sink.local_addr()? else { unreachable!() };
        let SocketAddr::V4(second) = alternate.local_addr()? else { unreachable!() };
        let mut pending = Vec::new();
        let mut expected = HashSet::new();
        for _ in 0..3 {
            let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            expected.insert(socket.local_addr()?);
            let side = random_side(Uuid::new_v4(), Some(socket), vec![first, second])?;
            side.2.send(UdpSignal::ready()).await?;
            pending.push(side);
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut buf = [0; 1024];
            while !expected.is_empty() {
                expected.remove(&sink.recv_from(&mut buf).await?.1);
            }
            Ok::<_, std::io::Error>(())
        }).await??;
        for (task, _events, input) in pending {
            drop(input);
            ensure!(task.await?.is_err());
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_waiting_search_ends_on_its_peers_word_without_a_probe() -> Result<()> {
        let target = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(address) = target.local_addr()? else { unreachable!() };
        // The peer's refusal, then the peer's input closing.
        for refused in [true, false] {
            let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let search = random_side(Uuid::new_v4(), Some(socket), vec![address])?;
            let (task, _events, input) = search;
            if refused { input.send(UdpSignal::Unavailable {}).await?; } else { drop(input); }
            let error = task.await?.err().context("a waiting search completed")?;
            assert_eq!(error.to_string(), "expected peer pool readiness");
        }
        assert!(silent(&target), "a waiting search sent a probe");
        Ok(())
    }

    #[tokio::test]
    async fn a_pool_refused_while_it_waits_primes_nothing_and_records_the_refusal() -> Result<()> {
        use super::super::*;
        let _alone = BUDGETS.lock().await;
        let _sockets = POOL_SOCKETS.try_acquire_many(2 * RANDOM_PORTS as u32)?;
        let (mut driver, mut commands, _stop, pair) = driver_with_pair().await?;
        let target = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(address) = target.local_addr()? else { unreachable!() };
        let pool = random_side(pair, None, vec![address])?;
        waits(&pool).await?;
        let (task, mut said, input) = pool;
        let instance = driver.pairs[&pair].pc.instance;
        driver.preparings.insert(pair, Pending { candidate_source: None, bound_source: Default::default(), exchange: Exchange { connection_id: instance, ..Exchange::fixture(pair) }, input, outcome: PreparationOutcome::Superseded, task });
        let NativeEvent::Command(Command::Signal { payload, .. }) = signal(pair, UdpSignal::Unavailable {})
            else { unreachable!() };
        driver.signal(pair, payload).await?;
        assert!(matches!(driver.preparings[&pair].outcome, PreparationOutcome::PeerRefused));
        let (id, result) = next(&mut driver.preparings).await.unwrap();
        let pending = driver.preparings.remove(&id).unwrap();
        driver.prepared(pending, result).await;
        assert_eq!(driver.preparation_state(&driver.pairs[&pair]), Some(PreparationState::Unsuccessful));
        assert!(udp(said.recv().await).is_none(), "a pool that never had sockets said Ready or refused back");
        assert!(commands.try_recv().is_err(), "the Driver refused back");
        assert!(silent(&target), "a waiting pool primed a mapping");
        close_driver(driver, pair).await;
        Ok(())
    }

    #[tokio::test]
    async fn a_failure_while_the_command_queue_is_full_still_tells_the_peer() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let (mut driver, mut commands, _stop, pair) = driver_with_pair().await?;
        let (task, input, _target) = ready_pool(pair).await?;
        let instance = driver.pairs[&pair].pc.instance;
        driver.preparings.insert(pair, Pending { candidate_source: None, bound_source: Default::default(), exchange: Exchange { connection_id: instance, ..Exchange::fixture(pair) }, input: input.clone(), outcome: PreparationOutcome::Superseded, task });
        let held = fill(&driver);
        // Only Complete may follow Ready: the pool fails on a second Ready.
        input.send(UdpSignal::ready()).await?;
        let (id, result) = next(&mut driver.preparings).await.unwrap();
        let pending = driver.preparings.remove(&id).unwrap();
        assert!(matches!(&result, Ok(Err(_))));
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS, "a failed pool kept its sockets");
        {
            let prepared = driver.prepared(pending, result);
            tokio::pin!(prepared);
            assert!(futures_util::poll!(prepared.as_mut()).is_pending(), "the notice did not wait for the queue");
            let (drained, ()) = tokio::join!(drained_to_notice(&mut commands, held, pair), prepared);
            drained?;
        }
        assert_eq!(driver.preparation_state(&driver.pairs[&pair]), Some(super::super::PreparationState::Unsuccessful));
        close_driver(driver, pair).await;
        Ok(())
    }

    #[tokio::test]
    async fn a_preparation_stopped_while_the_command_queue_is_full_still_tells_the_peer() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let (mut driver, mut commands, _stop, pair) = driver_with_pair().await?;
        let (task, input, _target) = ready_pool(pair).await?;
        let instance = driver.pairs[&pair].pc.instance;
        driver.preparings.insert(pair, Pending { candidate_source: None, bound_source: Default::default(), exchange: Exchange { connection_id: instance, ..Exchange::fixture(pair) }, input, outcome: PreparationOutcome::Superseded, task });
        let held = fill(&driver);
        {
            let stop = driver.stop_preparation(pair, PreparationOutcome::Failed);
            tokio::pin!(stop);
            tokio::time::timeout(Duration::from_secs(3), async {
                while POOL_SOCKETS.available_permits() < 2 * RANDOM_PORTS {
                    assert!(futures_util::poll!(stop.as_mut()).is_pending(), "the notice did not wait for the queue");
                    tokio::task::yield_now().await;
                }
            }).await.context("a stopped pool kept its sockets")?;
            assert!(futures_util::poll!(stop.as_mut()).is_pending(), "the notice did not wait for the queue");
            let (drained, ()) = tokio::join!(drained_to_notice(&mut commands, held, pair), stop);
            drained?;
        }
        assert_eq!(driver.preparation_state(&driver.pairs[&pair]), Some(super::super::PreparationState::Unsuccessful));
        close_driver(driver, pair).await;
        Ok(())
    }

    #[tokio::test]
    async fn a_preparation_task_that_panics_tells_the_peer() -> Result<()> {
        let (mut driver, mut commands, _stop, pair) = driver_with_pair().await?;
        let (input, _incoming) = mpsc::channel(1);
        let instance = driver.pairs[&pair].pc.instance;
        let task = tokio::spawn(async { panic!("preparation fixture panics") });
        driver.preparings.insert(pair, Pending { candidate_source: None, bound_source: Default::default(), exchange: Exchange { connection_id: instance, ..Exchange::fixture(pair) }, input, outcome: PreparationOutcome::Superseded, task });
        let (id, result) = next(&mut driver.preparings).await.unwrap();
        assert!(matches!(&result, Err(error) if error.is_panic()));
        let pending = driver.preparings.remove(&id).unwrap();
        driver.prepared(pending, result).await;
        drained_to_notice(&mut commands, 0, pair).await?;
        assert_eq!(driver.preparation_state(&driver.pairs[&pair]), Some(super::super::PreparationState::Unsuccessful));
        close_driver(driver, pair).await;
        Ok(())
    }

    #[tokio::test]
    async fn a_notice_waiting_for_the_queue_ends_with_the_driver() -> Result<()> {
        let (mut driver, mut commands, stop, pair) = driver_with_pair().await?;
        let (input, _incoming) = mpsc::channel(1);
        let instance = driver.pairs[&pair].pc.instance;
        let task = tokio::spawn(async { bail!("preparation fixture fails") });
        driver.preparings.insert(pair, Pending { candidate_source: None, bound_source: Default::default(), exchange: Exchange { connection_id: instance, ..Exchange::fixture(pair) }, input, outcome: PreparationOutcome::Superseded, task });
        let held = fill(&driver);
        let (id, result) = next(&mut driver.preparings).await.unwrap();
        let pending = driver.preparings.remove(&id).unwrap();
        {
            let prepared = driver.prepared(pending, result);
            tokio::pin!(prepared);
            assert!(futures_util::poll!(prepared.as_mut()).is_pending(), "the notice did not wait for the queue");
            // The Driver owns the wait: a pair cannot retire while its turn waits,
            // and the Driver's end releases it.
            stop.send(true)?;
            tokio::time::timeout(Duration::from_secs(3), prepared).await.context("the notice outlived its Driver")?;
        }
        for _ in 0..held { commands.try_recv()?; }
        assert!(commands.try_recv().is_err(), "a stopped Driver still sent its notice");
        close_driver(driver, pair).await;
        Ok(())
    }

    #[tokio::test]
    async fn a_pool_that_gets_no_probe_stays_open_until_its_search_runs() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let pair = Uuid::new_v4();
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let (pool, sources) = open_pool(pair, &socket).await?;
        // Longer than any bound this preparation had before: a pool has no clock.
        tokio::time::sleep(PHASE_BOUND + Duration::from_millis(200)).await;
        assert!(!pool.0.is_finished(), "a clock ended a pool");
        assert_eq!(POOL_SOCKETS.available_permits(), RANDOM_PORTS, "an open pool lost its sockets");
        let search = random_side(pair, Some(socket), sources)?;
        search.2.send(UdpSignal::ready()).await?;
        let [pool, search] = complete(pool, search).await?;
        assert!(pool.checks.ready_sent && pool.checks.authenticated_reply);
        assert!(search.checks.authenticated_reply);
        drop(pool);
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS);
        Ok(())
    }

    #[tokio::test]
    async fn a_driver_retires_a_waiting_pool_when_its_bound_source_is_unavailable() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let (mut driver, mut commands, _stop, pair) = driver_with_pair().await?;
        let (task, input, _target) = ready_pool(pair).await?;
        let pending = Pending::for_transport(&driver.pairs[&pair].pc, Exchange::fixture(pair), input, task,
            Arc::new(OnceLock::from(Ipv4Addr::LOCALHOST)));
        let provider = pending.candidate_source.clone().context("missing initial candidate provider")?;
        let references = Arc::strong_count(&provider);
        driver.preparings.insert(pair, pending);

        driver.retire_unavailable_preparations().await;
        assert!(!driver.preparings[&pair].task.is_finished(), "a valid pool ended before peer search");
        assert_eq!(POOL_SOCKETS.available_permits(), RANDOM_PORTS);
        assert!(commands.try_recv().is_err(), "a valid pool refused its peer");

        // Model an address removed from the host while the already-open pool waits.
        let unavailable = Ipv4Addr::new(192, 0, 2, 1);
        driver.preparings.get_mut(&pair).context("missing waiting pool")?.bound_source =
            Arc::new(OnceLock::from(unavailable));
        driver.retire_unavailable_preparations().await;
        tokio::time::timeout(Duration::from_secs(3), drained_to_notice(&mut commands, 0, pair)).await??;
        assert!(driver.preparings.is_empty());
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS, "a retired pool kept its sockets");
        assert_eq!(Arc::strong_count(&provider), references - 1, "a retired pool held its candidate provider");
        assert!(matches!(driver.preparation_state(&driver.pairs[&pair]),
            Some(super::super::PreparationState::Unsuccessful)));
        close_driver(driver, pair).await;
        Ok(())
    }

    #[tokio::test]
    async fn withdrawing_a_grant_ends_a_waiting_pool_without_signaling_the_old_grant() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let (mut driver, mut commands, _stop, pair) = driver_with_pair().await?;
        let (task, input, _target) = ready_pool(pair).await?;
        let instance = driver.pairs[&pair].pc.instance;
        driver.preparings.insert(pair, Pending { candidate_source: None, bound_source: Default::default(), exchange: Exchange { connection_id: instance, ..Exchange::fixture(pair) }, input, outcome: PreparationOutcome::Superseded, task });
        let withdrawn = PairInfo { udp_preparation: None, ..driver.pairs[&pair].plan.clone() };
        driver.update(vec![withdrawn], vec![], vec![], vec![]).await;
        assert!(driver.preparings.is_empty());
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS, "an ended pool kept its sockets");
        assert!(!std::iter::from_fn(|| commands.try_recv().ok()).any(|event| matches!(
            event, NativeEvent::Command(Command::Signal { pair_id, payload })
                if pair_id == pair && payload.udp.is_some()
        )));
        assert_eq!(driver.preparation_state(&driver.pairs[&pair]), None);
        close_driver(driver, pair).await;
        Ok(())
    }

    #[tokio::test]
    async fn either_returning_endpoint_regrants_preparation_on_the_same_transport() -> Result<()> {
        use piik_core::wire::UdpPreparation;
        use super::super::{IceServer, tests::driver};

        async fn begin(commands: &mut mpsc::Receiver<NativeEvent>, exchange: Exchange) -> Result<Signal> {
            tokio::time::timeout(Duration::from_secs(3), async {
                while let Some(event) = commands.recv().await {
                    if let NativeEvent::Command(Command::Signal { pair_id, payload }) = event {
                        if pair_id == exchange.pair && payload.exchange_id == Some(exchange.grant)
                            && matches!(payload.udp, Some(UdpSignal::Begin {}))
                        {
                            return Ok(payload);
                        }
                    }
                }
                bail!("Driver closed while waiting for Begin")
            }).await?
        }

        let stun = [
            UdpSocket::bind("127.0.0.1:0").await?,
            UdpSocket::bind("127.0.0.1:0").await?,
        ];
        let servers = vec![IceServer {
            urls: stun.iter().map(|server| Ok(format!("stun:{}", server.local_addr()?)))
                .collect::<std::io::Result<Vec<_>>>()?,
            ..Default::default()
        }];
        for returning in 0..2 {
            for saw_withdrawal in [false, true] {
                let (lower, _lower_events, mut lower_commands, _lower_stop) = driver();
                let (higher, _higher_events, mut higher_commands, _higher_stop) = driver();
                let mut drivers = [lower, higher];
                let sessions = [Uuid::from_u128(1), Uuid::from_u128(2)];
                let pair = Uuid::new_v4();
                let previous = Exchange { grant: Uuid::new_v4(), ..Exchange::fixture(pair) };
                let renewed = Exchange { grant: Uuid::new_v4(), ..Exchange::fixture(pair) };
                let mut plans = sessions.map(|_| PairInfo {
                    id: pair, peer_id: Uuid::nil(), udp_preparation: Some(UdpPreparation(previous.grant)),
                    can_receive_large_h264: false,
                    can_receive_video_layers: false, rooms: vec![], incoming: vec![], outgoing: vec![],
                });

                for index in 0..2 {
                    drivers[index].session = sessions[index];
                    drivers[index].ice = servers.clone();
                    plans[index].peer_id = sessions[1 - index];
                    drivers[index].update(vec![plans[index].clone()], vec![], vec![], vec![]).await;
                }
                let instances = drivers.each_ref().map(|driver| driver.pairs[&pair].pc.instance);
                let old = drivers.each_ref().map(|driver| driver.preparings[&pair].task.abort_handle());

                // The lower endpoint holds its turn while the higher endpoint still waits for it.
                begin(&mut lower_commands, previous).await?;
                assert!(drivers[0].in_turn.clone().try_lock_owned().is_err());
                assert!(drivers[1].preparings[&pair].candidate_source.is_some());

                drivers[returning].resumed().await;
                assert!(!old[returning].is_finished(), "presence replay retired preparation before the grant changed");
                if saw_withdrawal {
                    let revoked = PairInfo { udp_preparation: None, ..plans[1 - returning].clone() };
                    drivers[1 - returning].update(vec![revoked], vec![], vec![], vec![]).await;
                    assert!(old[1 - returning].is_finished());
                }
                for index in 0..2 {
                    plans[index].udp_preparation = Some(UdpPreparation(renewed.grant));
                    drivers[index].update(vec![plans[index].clone()], vec![], vec![], vec![]).await;
                    assert_eq!(drivers[index].pairs[&pair].pc.instance, instances[index]);
                    assert!(old[index].is_finished());
                }

                let first = begin(&mut lower_commands, renewed).await?;
                drivers[1].signal(pair, first).await?;
                let second = begin(&mut higher_commands, renewed).await?;
                let NativeEvent::Command(Command::Signal { payload: stale, .. }) =
                    previous.signal(UdpSignal::Unavailable {}) else { unreachable!() };
                drivers[0].signal(pair, stale.clone()).await?;
                drivers[1].signal(pair, stale).await?;
                drivers[0].signal(pair, second).await?;

                for index in 0..2 {
                    let task = drivers[index].preparings[&pair].task.id();
                    drivers[index].update(vec![plans[index].clone()], vec![], vec![], vec![]).await;
                    let pending = &drivers[index].preparings[&pair];
                    assert_eq!(pending.task.id(), task, "same grant restarted preparation");
                    assert_eq!(pending.exchange.grant, renewed.grant);
                    assert!(!pending.task.is_finished());
                }

                for driver in drivers {
                    close_driver(driver, pair).await;
                }
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn orphaned_current_begin_is_refused_with_its_grant() -> Result<()> {
        let (mut driver, mut commands, _stop, pair) = driver_with_pair().await?;
        for udp in [UdpSignal::Complete, UdpSignal::Unavailable {}] {
            let NativeEvent::Command(Command::Signal { payload, .. }) = signal(pair, udp)
                else { unreachable!() };
            driver.signal(pair, payload).await?;
        }
        assert!(!std::iter::from_fn(|| commands.try_recv().ok()).any(|event| udp(Some(event)).is_some()));
        let NativeEvent::Command(Command::Signal { payload, .. }) = signal(pair, UdpSignal::Begin {})
            else { unreachable!() };
        driver.signal(pair, payload).await?;
        assert!(std::iter::from_fn(|| commands.try_recv().ok()).any(|event| matches!(event,
            NativeEvent::Command(Command::Signal { pair_id, payload })
                if pair_id == pair && payload.exchange_id == Some(Uuid::nil())
                    && matches!(payload.udp, Some(UdpSignal::Unavailable {}))
        )));
        close_driver(driver, pair).await;
        Ok(())
    }

    #[tokio::test]
    async fn a_pair_planned_after_resuming_keeps_its_fresh_preparation() -> Result<()> {
        use super::super::IceServer;
        let (mut driver, mut commands, _stop) = {
            let (driver, _events, commands, stop) = super::super::tests::driver();
            (driver, commands, stop)
        };
        // Owned loopback STUN destinations keep the survey off the real gateway.
        let servers = [
            UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?,
            UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?,
            UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?,
        ];
        driver.ice = vec![IceServer {
            urls: servers.iter().map(|socket| Ok(format!("stun:{}", socket.local_addr()?)))
                .collect::<std::io::Result<Vec<_>>>()?,
            ..Default::default()
        }];
        // The welcome's order: the resumed turn, its state, then the resync.
        driver.resumed().await;
        let plan = PairInfo {
            id: Uuid::new_v4(), peer_id: Uuid::new_v4(), udp_preparation: Some(piik_core::wire::UdpPreparation(Uuid::nil())),
            can_receive_large_h264: false,
            can_receive_video_layers: false, rooms: vec![], incoming: vec![], outgoing: vec![],
        };
        driver.update(vec![plan.clone()], vec![], vec![], vec![]).await;
        let task = driver.preparings.get(&plan.id).context("a planned pair started no preparation")?.task.id();
        driver.resync().await;
        let pending = driver.preparings.get(&plan.id).context("resync ended a fresh preparation")?;
        assert_eq!(pending.task.id(), task);
        assert!(!pending.task.is_finished());
        assert!(!std::iter::from_fn(|| commands.try_recv().ok()).any(|event| matches!(udp(Some(event)), Some(UdpSignal::Unavailable {}))),
            "a fresh preparation was refused");
        driver.update(vec![], vec![], vec![], vec![]).await;
        driver.bytes.close().await;
        driver.transport.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn completed_checks_can_handoff_after_deadline() -> Result<()> {
        let pair = Uuid::new_v4();
        let deadline = Instant::now() + Duration::from_secs(2);
        let [(current, current_addr), (_retired, retired_addr)] =
            loopback_winners_until(pair, deadline, false).await?;
        sleep_until(deadline.into()).await;
        assert!(Instant::now() >= deadline);
        let (socket, remote) = current.commit()?;
        assert_eq!(socket.local_addr()?, current_addr);
        assert_eq!(SocketAddr::V4(remote), retired_addr);
        Ok(())
    }

    #[tokio::test]
    async fn late_peer_completion_cannot_handoff() -> Result<()> {
        let deadline = Instant::now() + Duration::from_secs(2);
        let result = loopback_winners_until(Uuid::new_v4(), deadline, true).await;
        assert!(matches!(result, Err(error) if error.to_string() == "pair preparation retired"));
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_search_exports_only_reviewed_check_facts() -> Result<()> {
        const CHILD: &str = "PIIK_CANCELLED_SEARCH_DIAGNOSTICS_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    "peer::preparation::tests::cancelled_search_exports_only_reviewed_check_facts",
                ])
                .env(CHILD, "1")
                .output()?;
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
            return Ok(());
        }

        crate::diagnostics::install()?;
        let pair = Uuid::new_v4();
        let first = Exchange { pair, grant: Uuid::new_v4(), connection_id: Uuid::new_v4() };
        let replacement = Exchange { grant: Uuid::new_v4(), ..first };
        let ip = Ipv4Addr::LOCALHOST;
        let socket = UdpSocket::bind((ip, 0)).await?;
        let port = socket.local_addr()?.port();
        let peer = UdpSocket::bind((ip, 0)).await?;
        let target = SocketAddrV4::new(ip, peer.local_addr()?.port());
        let (commands, _events) = mpsc::channel(4);
        let (input, mut incoming) = mpsc::channel(4);
        let (waiting, entered) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let survey = Survey {
                preparation: Preparation::new(first, [73; 32], ip, Instant::now() + Duration::from_secs(5))?,
                initiator: false,
                observation: Observation::Stable { address: ip, port },
                profile: None,
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: Some(socket),
            };
            let plan = ProbePlan {
                targets: vec![target],
                early_targets: Vec::new(),
                mode: CheckMode::Search,
            };
            let checks = survey.check_plan(plan, &commands, &mut incoming);
            tokio::pin!(checks);
            assert!(futures_util::poll!(&mut checks).is_pending());
            let _ = waiting.send(());
            checks.await
        });
        entered.await?;
        let pending = Pending { candidate_source: None, bound_source: Default::default(), exchange: first, input, outcome: PreparationOutcome::Superseded, task };
        // A newer grant uses the same pair and connection before delayed facts from the old task arrive.
        rtc_pair(pair, RtcPairEvent::PreparationStarted {
            initiator: true, connection_id: replacement.connection_id, grant_id: replacement.grant,
            session_id: Uuid::new_v4(), peer_id: Uuid::new_v4(),
        });
        pending.close(PreparationOutcome::Superseded).await;

        // Shutdown can discard a completed driver turn before adoption.
        let (input, _) = mpsc::channel(1);
        let mut completed = Pending {
            candidate_source: None,
            bound_source: Default::default(),
            exchange: replacement, input,
            outcome: PreparationOutcome::Superseded, task: tokio::spawn(async { bail!("fixture") }),
        };
        let _ = (&mut completed.task).await?;
        drop(completed);

        let mut bytes = Vec::new();
        crate::diagnostics::snapshot()
            .write_archive(&mut bytes, "test", "revision", "fixture", crate::diagnostics::ExportOptions::default())?;
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
        let mut text = String::new();
        std::io::Read::read_to_string(&mut zip.by_name("events.ndjson")?, &mut text)?;
        let mut summaries = Vec::new();
        for line in text.lines() {
            let row: serde_json::Value = serde_json::from_str(line)?;
            if row["target"] == "piik.rtc" {
                let Ok(entry) = serde_json::from_str::<serde_json::Value>(row["message"].as_str().unwrap()) else {
                    continue;
                };
                if matches!(entry["event"]["stage"].as_str(), Some("preparation_started" | "preparation_checks_finished" | "preparation_finished")) {
                    summaries.push(entry);
                }
            }
        }
        assert_eq!(summaries.len(), 4);
        assert_eq!(summaries[0]["pairId"], pair.to_string());
        assert_eq!(summaries[0]["event"]["stage"], "preparation_started");
        assert_eq!(summaries[0]["event"]["connection_id"], replacement.connection_id.to_string());
        assert_eq!(summaries[0]["event"]["grant_id"], replacement.grant.to_string());
        assert_eq!(summaries[1..], [serde_json::json!({
            "pairId": pair,
            "event": {
                "stage": "preparation_checks_finished",
                "connection_id": first.connection_id,
                "grant_id": first.grant,
                "socket_count": 1,
                "pool_opened": 0,
                "pool_primed": 0,
                "search_targets_sent": 0,
                "checks_sent": 0,
                "authenticated_reply": false,
                "peer_complete": null,
                "ready_sent": false,
                "ready_received": false,
            }
        }), serde_json::json!({
            "pairId": pair,
            "event": { "stage": "preparation_finished", "connection_id": first.connection_id, "grant_id": first.grant, "outcome": "superseded" }
        }), serde_json::json!({
            "pairId": pair,
            "event": { "stage": "preparation_finished", "connection_id": replacement.connection_id, "grant_id": replacement.grant, "outcome": "superseded" }
        })]);
        assert!(!text.contains(&target.to_string()));
        assert!(!text.contains(&ip.to_string()));
        Ok(())
    }

    #[tokio::test]
    async fn preparation_dns_fallback_does_not_wait_for_failed_or_stalled_authorities() -> Result<()>
    {
        let cancelled = Arc::new(AtomicUsize::new(0));
        let mut resolving = Box::pin(resolve_servers(
                fixture_servers(&["failed", "stalled", "one", "alias", "three"]),
                |server| {
                    let cancelled = cancelled.clone();
                    async move {
                        match server.host.as_str() {
                            "failed" => Err(std::io::Error::from(std::io::ErrorKind::NotFound)),
                            "stalled" => {
                                let _pending = PendingLookup(cancelled);
                                std::future::pending::<std::io::Result<Vec<SocketAddr>>>().await
                            }
                            name => Ok(match name {
                                "one" => vec![SocketAddr::from(([192, 0, 2, 1], server.port))],
                                "alias" => vec![SocketAddr::from(([192, 0, 2, 1], server.port)),
                                    SocketAddr::from(([192, 0, 2, 2], server.port))],
                                _ => vec![SocketAddr::from(([192, 0, 2, 3], server.port))],
                            }),
                        }
                    }
                },
            ));
        tokio::time::timeout(Duration::from_secs(5), async {
            for index in 1..=3 {
                assert_eq!(resolving.next().await, Some(SocketAddrV4::new(Ipv4Addr::new(192, 0, 2, index), 3478)));
            }
        }).await?;
        drop(resolving);
        assert_eq!(
            cancelled.load(Ordering::SeqCst),
            1,
            "unused lookup survived selection"
        );

        for usable in 0..=2 {
            let configured = fixture_servers(&["0", "1", "2"]);
            let resolved = resolve_servers(configured, |server| async move {
                let index: u8 = server.host.parse().unwrap();
                if index >= usable {
                    return Err(std::io::Error::from(std::io::ErrorKind::NotFound));
                }
                Ok(vec![SocketAddr::from(([192, 0, 2, index + 1], server.port))])
            }).collect::<Vec<_>>().await;
            let expected: Vec<_> = (0..usable)
                .map(|index| SocketAddrV4::new(Ipv4Addr::new(192, 0, 2, index + 1), 3478))
                .collect();
            assert_eq!(resolved, expected);
        }

        let mut resolving = Box::pin(resolve_servers(fixture_servers(&["one", "two", "three"]), |_| {
            let cancelled = cancelled.clone();
            async move {
                let _pending = PendingLookup(cancelled);
                std::future::pending::<std::io::Result<Vec<SocketAddr>>>().await
            }
        }));
        assert!(futures_util::poll!(resolving.next()).is_pending());
        drop(resolving);
        assert_eq!(
            cancelled.load(Ordering::SeqCst),
            4,
            "cancelled pair retained lookups"
        );
        Ok(())
    }

    #[tokio::test]
    async fn peer_binding_after_first_probe_survives_udp_icmp() -> Result<()> {
        let (commands, mut events) = mpsc::channel(4);
        let (complete, mut incoming) = mpsc::channel(4);
        let reserved = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(remote) = reserved.local_addr()? else {
            unreachable!()
        };
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let local = socket.local_addr()?;
        drop(reserved);
        let peer = tokio::spawn(async move {
            // The first probes reach a real closed kernel UDP port, generating
            // Windows ICMP/WSAECONNRESET before the peer creates its mapping.
            tokio::time::sleep(Duration::from_millis(150)).await;
            let socket = UdpSocket::bind(remote).await?;
            let provider = rtc_crypto::default_provider()?;
            let key: String = [39; 32].iter().map(|byte| format!("{byte:02x}")).collect();
            let integrity = MessageIntegrity::new_short_term_integrity_with_provider(
                key.clone(),
                provider.crypto(),
            );
            let mut complete = Some(complete);
            loop {
                let (_, bytes, from) = receive(0, &socket).await?;
                let mut request = Message {
                    raw: bytes,
                    ..Default::default()
                };
                request.decode()?;
                MessageIntegrity::check(&mut request, key.as_bytes(), provider.crypto())?;
                let mut response = Message::new();
                response.build(&[Box::new(BINDING_SUCCESS), Box::new(request.transaction_id)])?;
                integrity.add_to(&mut response)?;
                socket.send_to(&response.raw, from).await?;
                if let Some(complete) = complete.take() {
                    complete.send(UdpSignal::Complete).await?;
                }
            }
            #[allow(unreachable_code)]
            Ok::<_, anyhow::Error>(())
        });
        let pair = Uuid::new_v4();
        let survey = Survey {
            preparation: Preparation::new(
                Exchange::fixture(pair),
                [39; 32],
                Ipv4Addr::LOCALHOST,
                Instant::now() + Duration::from_secs(5),
            )?,
            initiator: false,
            observation: Observation::Stable {
                address: Ipv4Addr::LOCALHOST,
                port: local.port(),
            },
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: Some(socket),
        };
        // The fixture alone bypasses the public peer-IP gate for loopback.
        let result = survey.check_target(remote, &commands, &mut incoming).await;
        peer.abort();
        let _ = peer.await;
        let prepared = result?;
        assert!(matches!(
            events.try_recv()?,
            NativeEvent::Command(Command::Signal {
                payload: Signal {
                    picture: None,
                    udp: Some(UdpSignal::Complete),
                    ..
                },
                ..
            })
        ));
        let (socket, target) = prepared.commit()?;
        assert_eq!(target, remote);
        assert_eq!(socket.local_addr()?, local);
        drop(socket);
        std::net::UdpSocket::bind(local)?;
        Ok(())
    }

    #[tokio::test]
    async fn directed_response_must_match_the_transaction_sent_to_its_source() -> Result<()> {
        crossed_response(CheckMode::Directed { fresh_sockets: 1, await_ready: false }).await
    }

    #[tokio::test]
    async fn search_response_must_match_the_transaction_sent_to_its_source() -> Result<()> {
        crossed_response(CheckMode::Search).await
    }

    async fn crossed_response(mode: CheckMode) -> Result<()> {
        let is_search = matches!(mode, CheckMode::Search);
        let local = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let first = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let second = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(a) = first.local_addr()? else { unreachable!() };
        let SocketAddr::V4(b) = second.local_addr()? else { unreachable!() };
        let secret = [51; 32];
        let survey = Survey {
            preparation: Preparation::new(Exchange::fixture(Uuid::new_v4()), secret, Ipv4Addr::LOCALHOST, Instant::now() + PHASE_BOUND)?,
            initiator: false,
            observation: Observation::Stable { address: Ipv4Addr::LOCALHOST, port: local.local_addr()?.port() },
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: Some(local),
        };
        let (commands, _events) = mpsc::channel(2);
        let (input, mut incoming) = mpsc::channel(2);
        if is_search { input.send(UdpSignal::ready()).await?; }
        input.send(UdpSignal::Complete).await?;
        let key: String = secret.iter().map(|byte| format!("{byte:02x}")).collect();
        let provider = rtc_crypto::default_provider()?;
        let integrity = MessageIntegrity::new_short_term_integrity_with_provider(key.clone(), provider.crypto());
        let peer = async {
            let (_, first_bytes, sender) = receive(0, &first).await?;
            let first_request = authenticated_binding(first_bytes, key.as_bytes(), provider.crypto()).unwrap();
            let (_, second_bytes, _) = receive(0, &second).await?;
            let second_request = authenticated_binding(second_bytes, key.as_bytes(), provider.crypto()).unwrap();
            assert_ne!(first_request.transaction_id, second_request.transaction_id);
            let mut response = Message::new();
            response.build(&[Box::new(BINDING_SUCCESS), Box::new(first_request.transaction_id)])?;
            integrity.add_to(&mut response)?;
            // Both destinations have been probed. The first transaction's reply exits via the second.
            second.send_to(&response.raw, sender).await?;
            if is_search {
                // Search visits each port once. An authenticated request from A triggers another check there.
                let mut request = Message::new();
                request.build(&[Box::new(BINDING_REQUEST), Box::new(TransactionId::new())])?;
                integrity.add_to(&mut request)?;
                first.send_to(&request.raw, sender).await?;
            }
            // A retransmission to the first destination still has its own original transaction.
            let (_, repeated, _) = receive(0, &first).await?;
            let repeated = authenticated_binding(repeated, key.as_bytes(), provider.crypto()).unwrap();
            assert_eq!(repeated.transaction_id, first_request.transaction_id);
            first.send_to(&response.raw, sender).await?;
            Ok::<(), anyhow::Error>(())
        };
        let (prepared, ()) = tokio::time::timeout(PHASE_BOUND, async {
            let plan = ProbePlan { targets: vec![a, b], early_targets: Vec::new(), mode };
            tokio::try_join!(survey.check_plan(plan, &commands, &mut incoming), peer)
        }).await??;
        assert_eq!(prepared.remote, a);
        Ok(())
    }

    #[tokio::test]
    async fn late_neighbor_rejects_unproved_tuples_and_uses_triggered_mutual_completion(
    ) -> Result<()> {
        let pair = Uuid::new_v4();
        let first = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let second = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(first_address) = first.local_addr()? else {
            unreachable!()
        };
        let SocketAddr::V4(second_address) = second.local_addr()? else {
            unreachable!()
        };
        drop(second);
        let expires = Instant::now() + Duration::from_secs(5);
        let survey = |socket: UdpSocket| -> Result<Survey> {
            Ok(Survey {
                preparation: Preparation::new(Exchange::fixture(pair), [51; 32], Ipv4Addr::LOCALHOST, expires)?,
                initiator: false,
                observation: Observation::Stable {
                    address: Ipv4Addr::LOCALHOST,
                    port: socket.local_addr()?.port(),
                },
                profile: None,
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: Some(socket),
            })
        };
        let (first_commands, first_events) = mpsc::channel(4);
        let (second_commands, second_events) = mpsc::channel(4);
        let (to_first, mut first_input) = mpsc::channel(4);
        let (to_second, mut second_input) = mpsc::channel(4);
        async fn forward_complete(
            mut events: mpsc::Receiver<NativeEvent>,
            to: mpsc::Sender<UdpSignal>,
        ) -> Result<()> {
            let Some(NativeEvent::Command(Command::Signal {
                payload:
                    Signal {
                        picture: None,
                        udp: Some(UdpSignal::Complete),
                        ..
                    },
                ..
            })) = events.recv().await
            else {
                bail!("missing local tuple proof")
            };
            to.send(UdpSignal::Complete).await?;
            Ok(())
        }
        let primary = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(primary_address) = primary.local_addr()? else {
            unreachable!()
        };
        let outsider = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let provider = rtc_crypto::default_provider()?;
        let key: String = [51; 32].iter().map(|byte| format!("{byte:02x}")).collect();
        let integrity =
            MessageIntegrity::new_short_term_integrity_with_provider(key, provider.crypto());
        let mut unmatched = Message::new();
        unmatched.build(&[Box::new(BINDING_SUCCESS), Box::new(TransactionId::new())])?;
        integrity.add_to(&mut unmatched)?;
        primary.send_to(&unmatched.raw, first_address).await?;
        let mut request = Message::new();
        request.build(&[Box::new(BINDING_REQUEST), Box::new(TransactionId::new())])?;
        integrity.add_to(&mut request)?;
        outsider.send_to(&request.raw, first_address).await?;
        let wrong = MessageIntegrity::new_short_term_integrity_with_provider(
            "wrong".into(),
            provider.crypto(),
        );
        let mut wrong_request = Message::new();
        wrong_request.build(&[Box::new(BINDING_REQUEST), Box::new(TransactionId::new())])?;
        wrong.add_to(&mut wrong_request)?;
        primary.send_to(&wrong_request.raw, first_address).await?;
        // The first target can send an authenticated request but never answers our return checks.
        primary.send_to(&request.raw, first_address).await?;
        let first_survey = survey(first)?;
        let first_check = first_survey.check_targets(
            primary_address,
            Some(second_address),
            &first_commands,
            &mut first_input,
        );
        let second_check = async {
            // The first peer's complete initial fanout reaches a closed UDP port.
            tokio::time::sleep(Duration::from_millis(1200)).await;
            let second = UdpSocket::bind(second_address).await?;
            survey(second)?
                .check_target(first_address, &second_commands, &mut second_input)
                .await
        };
        let exchange = async {
            forward_complete(first_events, to_second).await?;
            // A second eligible socket authenticates after the first tuple won.
            // Keep mutual completion pending while its request is processed.
            primary.send_to(&request.raw, first_address).await?;
            tokio::time::sleep(Duration::from_millis(50)).await;
            forward_complete(second_events, to_first).await?;
            Ok::<_, anyhow::Error>(())
        };
        let (first, second, ()) = tokio::try_join!(first_check, second_check, exchange)?;
        let (first, first_peer) = first.commit()?;
        let (second, second_peer) = second.commit()?;
        assert_eq!(
            (first.local_addr()?, first_peer),
            (first_address.into(), second_address)
        );
        assert_eq!(
            (second.local_addr()?, second_peer),
            (second_address.into(), first_address)
        );
        let mut bytes = [0; 1024];
        assert!(
            matches!(outsider.try_recv_from(&mut bytes), Err(error) if error.kind()==std::io::ErrorKind::WouldBlock)
        );
        let mut sent = 0;
        let mut replies = 0;
        while let Ok((n, _)) = primary.try_recv_from(&mut bytes) {
            let mut message = Message {
                raw: bytes[..n].to_vec(),
                ..Default::default()
            };
            message.decode()?;
            if message.typ == BINDING_SUCCESS {
                assert_eq!(message.transaction_id, request.transaction_id);
                replies += 1;
            } else {
                assert_eq!(message.typ, BINDING_REQUEST);
                sent += 1;
            }
        }
        assert!(
            sent > 0 && sent <= CHECK_ROUNDS + 1,
            "ordinary rounds exceeded their bound"
        );
        assert_eq!(replies, 1, "only the authenticated request before selection gets a reply");
        // Preparation readers retire before the unchanged winning sockets transfer.
        first.set_nonblocking(true)?;
        second.set_nonblocking(true)?;
        let first = UdpSocket::from_std(first)?;
        let second = UdpSocket::from_std(second)?;
        first.send_to(b"after-preparation", second_address).await?;
        let (n, from) =
            tokio::time::timeout(Duration::from_secs(1), second.recv_from(&mut bytes)).await??;
        assert_eq!(&bytes[..n], b"after-preparation");
        assert_eq!(from, first_address.into());
        drop((first, second));
        UdpSocket::bind(first_address).await?;
        UdpSocket::bind(second_address).await?;
        Ok(())
    }

    #[tokio::test]
    async fn cancelling_neighbor_preparation_releases_its_socket_without_completion() -> Result<()>
    {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let local = socket.local_addr()?;
        let first = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let second = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let (SocketAddr::V4(first_address), SocketAddr::V4(second_address)) =
            (first.local_addr()?, second.local_addr()?)
        else {
            unreachable!()
        };
        let (commands, mut events) = mpsc::channel(4);
        let (_complete, mut incoming) = mpsc::channel(4);
        let survey = Survey {
            preparation: Preparation::new(
                Exchange::fixture(Uuid::new_v4()),
                [64; 32],
                Ipv4Addr::LOCALHOST,
                Instant::now() + Duration::from_secs(5),
            )?,
            initiator: false,
            observation: Observation::Stable {
                address: Ipv4Addr::LOCALHOST,
                port: local.port(),
            },
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: Some(socket),
        };
        let mut check = Box::pin(survey.check_targets(
            first_address,
            Some(second_address),
            &commands,
            &mut incoming,
        ));
        let mut bytes = [0; 1024];
        tokio::select! {
            result = &mut check => panic!("silent candidate unexpectedly completed: {}", result.is_ok()),
            result = first.recv_from(&mut bytes) => { result?; }
        }
        drop(check);
        assert!(
            events.try_recv().is_err(),
            "cancelled preparation announced completion"
        );
        UdpSocket::bind(local).await?;
        Ok(())
    }

    #[tokio::test]
    async fn failed_preparation_preserves_the_live_pair_when_a_late_offer_arrives() -> Result<()> {
        use super::super::*;
        let (mut driver, _events, mut commands, _stop) = tests::driver();
        driver.session = Uuid::from_u128(u128::MAX);
        let pair = Uuid::new_v4();
        let plan = PairInfo {
            id: pair,
            peer_id: Uuid::new_v4(),
            udp_preparation: Some(piik_core::wire::UdpPreparation(Uuid::nil())),
            can_receive_large_h264: false,
            can_receive_video_layers: false,
            rooms: vec!["prep-failure".into()],
            incoming: vec![],
            outgoing: vec![],
        };
        let sibling = PairInfo {
            id: Uuid::new_v4(),
            peer_id: Uuid::new_v4(),
            udp_preparation: None,
            rooms: vec![],
            ..plan.clone()
        };
        driver.create_pair(&sibling).await?;
        driver.create_pair(&plan).await?;
        let sibling_instance = driver.pairs[&sibling.id]
            .pc
            .connection_metrics()
            .await?
            .connection_id;
        let (input, incoming) = mpsc::channel(4);
        driver.preparings.insert(
            pair,
            Pending {
                candidate_source: None,
                bound_source: Default::default(),
                exchange: Exchange { connection_id: driver.pairs[&pair].pc.instance, ..Exchange::fixture(pair) },
                input,
                outcome: PreparationOutcome::Superseded,
                task: tokio::spawn(async move {
                    // Start at failed completion, without unrelated OS interface discovery.
                    drop(incoming);
                    Err(anyhow::anyhow!("owned preparation failure"))
                }),
            },
        );
        tokio::time::timeout(Duration::from_secs(3), async {
            while !driver.preparings[&pair].task.is_finished() { tokio::task::yield_now().await; }
        }).await?;
        // The responder can fail before the peer's already-sent Offer arrives.
        // Input and completed preparation are independent Driver select branches.
        let NativeEvent::Command(Command::Signal { payload, .. }) = signal(
            pair,
            UdpSignal::Offer {
                secret: [73; 32],
                observation: Observation::Stable {
                    address: "203.0.113.1".parse()?,
                    port: 42000,
                },
                profile: None,
            },
        ) else {
            unreachable!()
        };
        if driver.signal(pair, payload).await.is_err() {
            driver
                .fail(pair, crate::diagnostics::RetirementReason::PeerFailed)
                .await;
        }
        ensure!(
            driver.preparings.contains_key(&pair),
            "late offer retired the completed preparation"
        );
        let (finished, result) = next(&mut driver.preparings).await.unwrap();
        assert_eq!(finished, pair);
        let pending = driver.preparings.remove(&pair).unwrap();
        driver.prepared(pending, result).await;
        anyhow::ensure!(
            driver.preparings.is_empty() && driver.pairs.contains_key(&pair),
            "survey failure retired the live pair"
        );
        anyhow::ensure!(
            driver.pairs[&pair].plan.udp_preparation == plan.udp_preparation,
            "survey failure changed the pair grant"
        );
        assert_eq!(
            driver.pairs[&sibling.id]
                .pc
                .connection_metrics()
                .await?
                .connection_id,
            sibling_instance,
            "preparation completion replaced an unrelated pair"
        );
        let mut notices = 0;
        while let Ok(event) = commands.try_recv() {
            ensure!(
                !matches!(
                    event,
                    NativeEvent::Command(Command::LinkState {
                        state: LinkState::Failed,
                        ..
                    })
                ),
                "late preparation signal reported a physical pair failure"
            );
            notices += usize::from(matches!(event, NativeEvent::Command(Command::Signal {
                pair_id, payload: Signal { udp: Some(UdpSignal::Unavailable {}), .. } }) if pair_id == pair));
        }
        assert_eq!(notices, 1, "the failure was not told to the peer exactly once");
        driver
            .retire_pair(
                pair,
                crate::diagnostics::RetirementReason::ProjectionRemoved,
            )
            .await;
        driver
            .retire_pair(
                sibling.id,
                crate::diagnostics::RetirementReason::ProjectionRemoved,
            )
            .await;
        driver.bytes.close().await;
        driver.transport.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn full_udp_signal_queue_preserves_ordinary_ice() -> Result<()> {
        let (mut driver, _events, _commands, _stop) = super::super::tests::driver();
        let id = Uuid::new_v4();
        let plan = PairInfo {
            id, peer_id: Uuid::new_v4(), udp_preparation: Some(piik_core::wire::UdpPreparation(Uuid::nil())), rooms: vec![],
            outgoing: vec![], incoming: vec![], can_receive_large_h264: false, can_receive_video_layers: false,
        };
        driver.create_pair(&plan).await?;
        let instance = driver.pairs[&id].pc.instance;
        let (input, _incoming) = mpsc::channel(1);
        input.try_send(UdpSignal::ready())?;
        driver.preparings.insert(id, Pending {
            candidate_source: None,
            bound_source: Default::default(),
            exchange: Exchange { connection_id: instance, ..Exchange::fixture(id) }, input, outcome: PreparationOutcome::Superseded,
            task: tokio::spawn(std::future::pending()),
        });
        let NativeEvent::Command(Command::Signal { payload, .. }) = signal(id, UdpSignal::Complete)
            else { unreachable!() };
        driver.signal(id, payload).await?;
        assert!(!driver.preparings.contains_key(&id));
        assert_eq!(driver.pairs[&id].pc.instance, instance);
        driver.pairs[&id].pc.connection_metrics().await?;
        driver.update(vec![], vec![], vec![], vec![]).await;
        driver.bytes.close().await;
        driver.transport.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn unknown_udp_extension_retires_preparation_and_keeps_ordinary_rtc() -> Result<()> {
        use crate::peer::{tests::support::{endpoint, exchange, open}, transport::Runtime};
        use serde_json::json;
        let (mut driver, _events, mut commands, _stop) = super::super::tests::driver();
        driver.transport = Runtime::ipv4_loopback();
        let id = Uuid::new_v4();
        let plan = PairInfo {
            id, peer_id: Uuid::new_v4(), udp_preparation: Some(piik_core::wire::UdpPreparation(Uuid::nil())), rooms: vec![],
            outgoing: vec![], incoming: vec![], can_receive_large_h264: false, can_receive_video_layers: false,
        };
        driver.create_pair(&plan).await?;
        let rtc = driver.pairs[&id].pc.clone();
        let (remote, _) = Runtime::fixed_loopback()?;
        let (peer, mut events) = endpoint(&remote, id).await?;
        let (left, right) = open(&rtc, &peer, &mut events).await?;
        let mut decoder = piik_core::wire_images::StateImageDecoder::default();
        for udp in [json!({"type":"future_step"}), json!({"type":"answer","observation":{"kind":"future_mapping"}})] {
            let (input, _incoming) = mpsc::channel(1);
            driver.preparings.insert(id, Pending {
                candidate_source: None,
                bound_source: Default::default(),
                exchange: Exchange { connection_id: rtc.instance, ..Exchange::fixture(id) }, input, outcome: PreparationOutcome::Superseded,
                task: tokio::spawn(std::future::pending()),
            });
            let event = json!({"type":"signal","pairId":id,"payload":{"udp":udp,"exchangeId":Uuid::nil()}});
            let piik_core::wire::Event::Signal { pair_id, payload } = decoder.decode(&event.to_string()).map_err(anyhow::Error::msg)?
                else { unreachable!() };
            driver.signal(pair_id, payload).await?;
            assert!(!driver.preparings.contains_key(&id));
            assert!(std::iter::from_fn(|| commands.try_recv().ok()).any(|event| matches!(event,
                NativeEvent::Command(Command::Signal { pair_id, payload: Signal { udp: Some(UdpSignal::Unavailable {}), .. } })
                    if pair_id == id)));
            assert_eq!(driver.pairs[&id].pc.instance, rtc.instance);
            exchange(&left, &right, "ordinary").await?;
        }
        driver.update(vec![], vec![], vec![], vec![]).await;
        peer.close().await?;
        remote.close().await;
        driver.bytes.close().await;
        driver.transport.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn peer_refusal_after_completion_releases_the_winner_and_preserves_the_pair(
    ) -> Result<()> {
        use super::super::*;
        let (mut driver, _events, _commands, _stop) = tests::driver();
        driver.session = Uuid::from_u128(u128::MAX);
        let pair = Uuid::new_v4();
        let first = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let second = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(first_address) = first.local_addr()? else {
            unreachable!()
        };
        let SocketAddr::V4(second_address) = second.local_addr()? else {
            unreachable!()
        };
        let (first_commands, mut first_events) = mpsc::channel(4);
        let (second_commands, mut second_events) = mpsc::channel(4);
        let (input, mut first_incoming) = mpsc::channel(4);
        let (_second_input, mut second_incoming) = mpsc::channel(4);
        let make = |socket, local: SocketAddrV4, expires| -> Result<Survey> {
            Ok(Survey {
                preparation: Preparation::new(Exchange::fixture(pair), [94; 32], Ipv4Addr::LOCALHOST, expires)?,
                initiator: false,
                observation: Observation::Stable {
                    address: *local.ip(),
                    port: local.port(),
                },
                profile: None,
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: Some(socket),
            })
        };
        let first = make(
            first,
            first_address,
            Instant::now() + Duration::from_secs(5),
        )?;
        let second = make(
            second,
            second_address,
            Instant::now() + Duration::from_millis(500),
        )?;
        let task = tokio::spawn(async move {
            first
                .check_target(second_address, &first_commands, &mut first_incoming)
                .await
        });
        let second = tokio::spawn(async move {
            let result = second
                .check_target(first_address, &second_commands, &mut second_incoming)
                .await;
            // The peer's Driver sends this same refusal after a failed preparation.
            if result.is_err() {
                let _ = second_commands.try_send(signal(pair, UdpSignal::Unavailable {}));
            }
            result
        });
        let complete = tokio::time::timeout(Duration::from_secs(3), second_events.recv())
            .await?
            .context("peer Complete missing")?;
        let NativeEvent::Command(Command::Signal { pair_id, payload }) = complete else {
            unreachable!()
        };
        ensure!(
            pair_id == pair && matches!(payload.udp, Some(UdpSignal::Complete)) && payload.valid()
        );
        input.send(UdpSignal::Complete).await?;
        // Delay the first side's already-produced Complete in signaling. Both
        // sides' authenticated UDP checks are real and the second keeps waiting.
        let local_complete = tokio::time::timeout(Duration::from_secs(3), first_events.recv())
            .await?
            .context("local Complete missing")?;
        ensure!(
            matches!(local_complete, NativeEvent::Command(Command::Signal { pair_id, payload: Signal { udp: Some(UdpSignal::Complete), .. } }) if pair_id == pair)
        );
        tokio::time::timeout(Duration::from_secs(3), async {
            while !task.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        let refusal = tokio::time::timeout(Duration::from_secs(3), second_events.recv())
            .await?
            .context("peer refusal missing")?;
        let NativeEvent::Command(Command::Signal { pair_id, payload }) = refusal else {
            unreachable!()
        };
        ensure!(
            pair_id == pair
                && matches!(payload.udp, Some(UdpSignal::Unavailable {}))
                && payload.valid()
        );
        ensure!(
            second.await?.is_err(),
            "peer unexpectedly completed without local Complete"
        );
        let plan = PairInfo {
                    id: pair,
                    peer_id: Uuid::new_v4(),
                    udp_preparation: Some(piik_core::wire::UdpPreparation(Uuid::nil())),
                    can_receive_large_h264: false,
                    can_receive_video_layers: false,
                    rooms: vec![],
                    incoming: vec![],
                    outgoing: vec![],
                };
        driver.create_pair(&plan).await?;
        driver.preparings.insert(
            pair,
            Pending {
                candidate_source: None,
                bound_source: Default::default(),
                exchange: Exchange { connection_id: driver.pairs[&pair].pc.instance, ..Exchange::fixture(pair) },
                input,
                outcome: PreparationOutcome::Superseded,
                task,
            },
        );
        assert!(driver.preparings[&pair].task.is_finished());
        assert_eq!(driver.preparation_state(&driver.pairs[&pair]), Some(PreparationState::Running));
        driver.signal(pair, payload).await?;
        let (id, result) = next(&mut driver.preparings).await.unwrap();
        let pending = driver.preparings.remove(&id).unwrap();
        driver.prepared(pending, result).await;
        assert_eq!(driver.preparation_state(&driver.pairs[&pair]), Some(PreparationState::Unsuccessful));
        driver.pairs.get(&pair).context("refusal retired the live pair")?
            .pc.connection_metrics().await?;
        let rebound = UdpSocket::bind(first_address)
            .await
            .context("refused prepared socket retained")?;
        drop(rebound);
        driver
            .retire_pair(
                pair,
                crate::diagnostics::RetirementReason::ProjectionRemoved,
            )
            .await;
        driver.bytes.close().await;
        driver.transport.close().await;
        Ok(())
    }

    #[test]
    fn search_targets_match_the_shared_port_prefix() -> Result<()> {
        let mut state = 7u64;
        let mut draw = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u16
        };
        let expected = [29691, 61978, 45868, 13587, 37813, 5503, 53896, 21646];
        let targets = stratified_targets(&[Ipv4Addr::LOCALHOST], || Ok(draw()))?;
        assert!(targets.iter().take(expected.len()).map(SocketAddrV4::port).eq(expected));
        Ok(())
    }

    #[test]
    fn search_reaches_regular_mapping_pools_without_a_fixed_residue() -> Result<()> {
        use sha2::Digest;
        let mut counter = 0u64;
        let targets = stratified_targets(&[Ipv4Addr::LOCALHOST], || {
            let digest = sha2::Sha256::digest(counter.to_le_bytes());
            counter += 1;
            Ok(u16::from_le_bytes([digest[0], digest[1]]))
        })?;
        for stride in [2, 4, 8, 16, 32, 63, 64] {
            let pool: HashSet<_> = (0..RANDOM_PORTS).map(|index| 30000 + stride * index).collect();
            assert!(targets.iter().any(|target| pool.contains(&usize::from(target.port()))), "stride {stride}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn random_pool_shares_capacity_adopts_one_socket_and_retires_on_peer_refusal(
    ) -> Result<()> {
        let stable = Observation::Stable {
            address: "203.0.113.1".parse()?,
            port: 42000,
        };
        let irregular = Observation::Irregular {
            observed_ports: vec![41000], address: "203.0.113.2".parse()?,
        };
        let generated = ProbePlan::new(&stable, &irregular)?;
        // Every request of the search reaches a different port.
        assert_eq!(generated.targets.len(), RANDOM_TARGETS);
        assert_eq!(
            generated.targets.iter().collect::<HashSet<_>>().len(),
            RANDOM_TARGETS
        );
        assert!(generated
            .targets
            .iter()
            .all(|target| Some(*target.ip()) == irregular.address() && target.port() >= 1024));
        // A half-budget prefix cannot leave a contiguous pool-sized gap.
        let mut prefix: Vec<_> = generated.targets[..RANDOM_TARGETS / 2]
            .iter()
            .map(|target| usize::from(target.port()))
            .collect();
        prefix.sort_unstable();
        let wrap_gap = usize::from(u16::MAX) + 1 - prefix.last().unwrap() + prefix[0] - 1024;
        assert!(wrap_gap < RANDOM_PORTS);
        assert!(prefix
            .windows(2)
            .all(|ports| ports[1] - ports[0] < RANDOM_PORTS));
        assert!(
            !ProbePlan::new(&irregular, &irregular)?.is_random(),
            "two irregular mappings cannot select birthday search"
        );
        let pair = Uuid::new_v4();
        let expires = Instant::now() + Duration::from_secs(5);
        let easy_socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(easy_address) = easy_socket.local_addr()? else {
            unreachable!()
        };
        let (hard_commands, mut hard_events) = mpsc::channel(4);
        let (to_hard, mut hard_input) = mpsc::channel(4);
        let _alone = BUDGETS.lock().await;
        // Another pool of this process holds its share of the sockets.
        let occupied = POOL_SOCKETS.try_acquire_many(RANDOM_PORTS as u32)?;
        let primed = Instant::now();
        let hard = tokio::spawn(async move {
            Survey {
                preparation: Preparation::new(Exchange::fixture(pair), [73; 32], Ipv4Addr::LOCALHOST, expires)?,
                initiator: false,
                observation: Observation::Irregular {
                    observed_ports: vec![41000], address: Ipv4Addr::LOCALHOST,
                },
                profile: None,
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: None,
            }
            .check_plan(
                ProbePlan {
                    targets: vec![easy_address],
                    early_targets: Vec::new(),
                    mode: CheckMode::Pool { sockets: RANDOM_PORTS, ready_after: RANDOM_PORTS, bracket_step: None },
                },
                &hard_commands,
                &mut hard_input,
            )
            .await
        });
        // Ready ends priming. Use the observed UDP sources for a forced
        // intersection even if some of the pool's datagrams were dropped.
        let mut sources = HashSet::new();
        let mut bytes = [0; 1024];
        let ready = loop {
            tokio::select! {
                event = hard_events.recv() => {
                    if event.is_none() {
                        hard.await?.context("pool stopped before Ready")?;
                        bail!("pool finished before Ready");
                    }
                    break event;
                }
                received = easy_socket.recv_from(&mut bytes) => {
                    let (_, SocketAddr::V4(peer)) = received? else { unreachable!() };
                    sources.insert(peer);
                }
            }
        };
        ensure!(
            matches!(
                ready,
                Some(NativeEvent::Command(Command::Signal {
                    payload: Signal {
                        picture: None,
                        udp: Some(UdpSignal::Ready { .. }),
                        ..
                    },
                    ..
                }))
            ),
            "pool readiness missing"
        );
        // Priming should finish within three times its requested packet spacing.
        ensure!(
            primed.elapsed() < POOL_PRIMING_INTERVAL * RANDOM_PORTS as u32 * 3,
            "pool priming lost its packet rate: {:?}",
            primed.elapsed()
        );
        ensure!(
            (2..=RANDOM_PORTS).contains(&sources.len()),
            "expected distinct pool sockets within the configured bound, saw {}",
            sources.len()
        );
        assert_eq!(POOL_SOCKETS.available_permits(), 0);
        // A third pool waits for sockets: it primes nothing and says nothing.
        let quiet = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(quiet_address) = quiet.local_addr()? else {
            unreachable!()
        };
        let (_to_third, mut third_input) = mpsc::channel(4);
        let (third_commands, mut third_events) = mpsc::channel(4);
        let third = Survey {
            preparation: Preparation::new(Exchange::fixture(Uuid::new_v4()), [74; 32], Ipv4Addr::LOCALHOST, expires)?,
            initiator: false,
            observation: Observation::Irregular {
                observed_ports: vec![41000], address: Ipv4Addr::LOCALHOST,
            },
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: None,
        };
        let mut third = Box::pin(third.check_plan(
            ProbePlan {
                targets: vec![quiet_address],
                early_targets: Vec::new(),
                mode: CheckMode::Pool { sockets: RANDOM_PORTS, ready_after: RANDOM_PORTS, bracket_step: None },
            },
            &third_commands,
            &mut third_input,
        ));
        assert!(futures_util::poll!(third.as_mut()).is_pending());
        assert!(third_events.try_recv().is_err(), "a waiting pool said Ready");
        assert!(
            matches!(quiet.try_recv_from(&mut bytes), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
            "a waiting pool primed a mapping"
        );
        // It runs when a pool's sockets return.
        drop(occupied);
        tokio::select! {
            result = &mut third => bail!("third pool ended before Ready: {:?}", result.err()),
            event = third_events.recv() => ensure!(matches!(udp(event), Some(UdpSignal::Ready { .. })), "third pool readiness missing"),
        }
        quiet.recv_from(&mut bytes).await?;
        assert_eq!(POOL_SOCKETS.available_permits(), 0);
        drop(third);
        assert_eq!(POOL_SOCKETS.available_permits(), RANDOM_PORTS);
        let (easy_commands, mut easy_events) = mpsc::channel(4);
        let (to_easy, mut easy_input) = mpsc::channel(4);
        to_easy.send(UdpSignal::ready()).await?;
        let targets: Vec<_> = sources.iter().copied().collect();
        let easy = tokio::spawn(async move {
            Survey {
                preparation: Preparation::new(Exchange::fixture(pair), [73; 32], Ipv4Addr::LOCALHOST, expires)?,
                initiator: false,
                observation: Observation::Stable {
                    address: Ipv4Addr::LOCALHOST,
                    port: easy_address.port(),
                },
                profile: None,
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: Some(easy_socket),
            }
            .check_plan(
                ProbePlan {
                    targets,
                    early_targets: Vec::new(),
                    mode: CheckMode::Search,
                },
                &easy_commands,
                &mut easy_input,
            )
            .await
        });
        for (events, peer) in [(&mut easy_events, &to_hard), (&mut hard_events, &to_easy)] {
            let Some(NativeEvent::Command(Command::Signal {
                payload:
                    Signal {
                        picture: None,
                        udp: Some(UdpSignal::Complete),
                        ..
                    },
                ..
            })) = events.recv().await
            else {
                bail!("authenticated tuple proof missing");
            };
            peer.send(UdpSignal::Complete).await?;
        }
        let easy = easy.await??;
        let hard = hard.await??;
        assert_eq!(hard.checks.pool_opened, RANDOM_PORTS);
        assert_eq!(hard.checks.pool_primed, RANDOM_PORTS);
        assert!(hard.checks.checks_sent >= RANDOM_PORTS);
        assert_eq!(hard.checks.search_targets_sent, 0);
        assert!(easy.checks.search_targets_sent <= sources.len());
        assert!(easy.checks.checks_sent >= easy.checks.search_targets_sent.max(1));
        assert!(hard.checks.ready_sent && !hard.checks.ready_received);
        assert!(easy.checks.ready_received && !easy.checks.ready_sent);
        for checks in [easy.checks, hard.checks] {
            assert!(checks.authenticated_reply);
        }
        let (easy, _) = easy.commit()?;
        let (hard, target) = hard.commit()?;
        assert_eq!(target, easy_address);
        assert_eq!(easy.local_addr()?, SocketAddr::V4(easy_address));
        let hard_address = hard.local_addr()?;
        assert!(sources.contains(&match hard_address {
            SocketAddr::V4(v) => v,
            _ => unreachable!(),
        }));
        for address in sources {
            if SocketAddr::V4(address) != hard_address {
                UdpSocket::bind(address).await?;
            }
        }
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS);
        drop((easy, hard));
        UdpSocket::bind(easy_address).await?;
        UdpSocket::bind(hard_address).await?;

        // A peer refusal cancels even a Search blocked before Ready, joining the
        // same Pending task and releasing its socket. It asked for no place yet.
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let address = socket.local_addr()?;
        let (commands, mut events) = mpsc::channel(4);
        let (input, mut incoming) = mpsc::channel(4);
        let started = std::sync::Arc::new(tokio::sync::Notify::new());
        let notify = started.clone();
        let task = tokio::spawn(async move {
            let mut check = Box::pin(
                Survey {
                    preparation: Preparation::new(
                        Exchange::fixture(pair),
                        [75; 32],
                        Ipv4Addr::LOCALHOST,
                        Instant::now() + Duration::from_secs(5),
                    )?,
                    initiator: false,
                    observation: Observation::Stable {
                        address: Ipv4Addr::LOCALHOST,
                        port: address.port(),
                    },
                    profile: None,
                    model: None,
                    began: Instant::now(),
                    answered_stun: None,
                    answer_sent: None,
                    retained: Some(socket),
                }
                .check_plan(
                    ProbePlan {
                        targets: vec![easy_address; RANDOM_PORTS],
                        early_targets: Vec::new(),
                        mode: CheckMode::Search,
                    },
                    &commands,
                    &mut incoming,
                ),
            );
            assert!(futures_util::poll!(check.as_mut()).is_pending());
            notify.notify_one();
            check.await
        });
        started.notified().await;
        let mut pending = Pending {
            candidate_source: None,
            bound_source: Default::default(),
            exchange: Exchange { connection_id: Uuid::new_v4(), ..Exchange::fixture(pair) },
            input,
            outcome: PreparationOutcome::Superseded,
            task,
        };
        let NativeEvent::Command(Command::Signal { payload, .. }) =
            signal(pair, UdpSignal::Unavailable {})
        else {
            unreachable!()
        };
        pending.signal(payload.udp.unwrap())?;
        assert!(matches!((&mut pending.task).await, Err(error) if error.is_cancelled()));
        assert!(matches!(pending.outcome, PreparationOutcome::PeerRefused));
        UdpSocket::bind(address).await?;
        assert!(
            events.try_recv().is_err(),
            "peer refusal echoed a refusal or completed"
        );
        Ok(())
    }
    #[tokio::test]
    async fn survey_keeps_transaction_order_with_late_and_lost_replies() -> Result<()> {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let client = socket.local_addr()?;
        let mut addresses = Vec::new();
        let mut servers = tokio::task::JoinSet::new();
        let (sources, mut seen_sources) = mpsc::channel(3);
        let (release_third, third) = tokio::sync::oneshot::channel();
        let mut release_third = Some(release_third);
        for (index, delay) in [600, 0, 0].into_iter().enumerate() {
            let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let SocketAddr::V4(address) = socket.local_addr()? else { unreachable!() };
            // Other parallel checks use loopback too; this fixture serves only its own survey socket.
            socket.connect(client).await?;
            addresses.push(address);
            let sources = sources.clone();
            let release = if index == 0 { release_third.take() } else { None };
            servers.spawn(async move {
                let other = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
                let mut unrelated = Message::new();
                unrelated.build(&[Box::new(BINDING_REQUEST), Box::new(TransactionId::new())])?;
                other.send_to(&unrelated.raw, address).await?;
                let mut bytes = [0; 1024];
                let (n, peer) = socket.recv_from(&mut bytes).await?;
                let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
                request.decode()?;
                sources.send(peer).await?;
                let transaction = request.transaction_id;
                if index == 1 {
                    // One request is lost; the client's existing retry owns recovery.
                    other.send_to(&unrelated.raw, address).await?;
                    let (n, retried_peer) = socket.recv_from(&mut bytes).await?;
                    request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
                    request.decode()?;
                    assert_eq!(retried_peer, peer);
                    assert_eq!(request.transaction_id, transaction);
                }
                let response = |transaction, port| -> Result<Message> {
                    let mut message = Message::new();
                    message.build(&[Box::new(BINDING_SUCCESS), Box::new(transaction),
                        Box::new(XorMappedAddress { ip: Ipv4Addr::new(203, 0, 113, 5).into(), port })])?;
                    Ok(message)
                };
                let valid = response(transaction, 42000 + 2 * index as u16)?;
                // Neither an unexpected transaction nor a different sender supplies a sample.
                socket.send_to(&response(TransactionId::new(), 50000)?.raw, peer).await?;
                other.send_to(&valid.raw, peer).await?;
                tokio::time::sleep(Duration::from_millis(delay)).await;
                socket.send_to(&valid.raw, peer).await?;
                if let Some(release) = release {
                    // Leave both started clients time to finish before the third DNS result.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let _ = release.send(());
                }
                Ok::<_, anyhow::Error>(())
            });
        }
        let mut third = Some(third);
        let destinations = resolve_servers(fixture_servers(&["0", "1", "2"]), |server| {
            let index = server.host.parse::<usize>().unwrap();
            let address = addresses[index];
            let ready = if index == 2 { third.take() } else { None };
            async move {
                if let Some(ready) = ready {
                    ready.await.map_err(std::io::Error::other)?;
                }
                Ok([address.into()])
            }
        });
        let started = Instant::now();
        let (mut asked, mut observations) = (Vec::new(), [None; 3]);
        tokio::pin!(destinations);
        tokio::time::timeout(Duration::from_secs(5), bindings(&socket, destinations, &mut asked, &mut observations, None, None, None, None)).await??;
        assert_eq!(asked.iter().map(|(destination, _)| *destination).collect::<Vec<_>>(), addresses);
        assert_eq!(observations.map(|seen| seen.map(|seen| seen.port())), [Some(42000), Some(42002), Some(42004)]);
        let first = seen_sources.recv().await.context("first observation source")?;
        for _ in 0..2 { assert_eq!(seen_sources.recv().await, Some(first)); }
        while let Some(result) = servers.join_next().await { result??; }
        eprintln!("observation completed in {} ms with one lost request", started.elapsed().as_millis());
        Ok(())
    }

    #[test]
    fn what_each_side_observed_selects_the_complementary_parts() -> Result<()> {
        let public = Ipv4Addr::new(203, 0, 113, 5);
        let other = Ipv4Addr::new(198, 51, 100, 2);
        let observed = Observation::Observed { address: public, port: 42000 };
        let irregular = Observation::Irregular { observed_ports: vec![44000], address: other };
        let named = Observation::Named {
            observed_ports: vec![44000], address: other,
            windows: vec![UdpWindow { first: 43000, step: 2, count: 3 }, UdpWindow { first: 51000, step: -1, count: 2 }],
            meet: 43010,
        };
        let measured = Observation::MultipleAddresses { endpoints: vec![
            SocketAddrV4::new(public, 42000), SocketAddrV4::new(other, 42002), SocketAddrV4::new(public, 42004),
        ] };
        let stable = Observation::Stable { address: public, port: 42001 };
        for point in [&observed, &stable] {
            let pool = ProbePlan::new(&measured, point)?;
            assert!(matches!(pool.mode, CheckMode::Pool { ready_after, .. } if ready_after == RANDOM_PORTS + 1));
            assert_eq!(pool.targets, point.observed_endpoints());
            let search = ProbePlan::new(point, &measured)?;
            assert!(matches!(search.mode, CheckMode::Search));
            let endpoints = measured.observed_endpoints();
            let (exact, dealt) = search.targets.split_at(endpoints.len());
            assert_eq!(exact, endpoints);
            assert_eq!(dealt.len(), RANDOM_TARGETS);
            assert!(dealt.iter().zip([public, other].iter().cycle()).all(|(target, address)|
                target.ip() == address && target.port() >= piik_nat::mapping::LOWEST_PORT));
        }
        for peer in [&named, &irregular, &measured] {
            let outbound = ProbePlan::new(&measured, peer)?;
            let inbound = ProbePlan::new(peer, &measured)?;
            assert!(!outbound.is_random() && !inbound.is_random());
            assert_eq!(outbound.targets, peer.observed_endpoints());
            assert_eq!(inbound.targets, measured.observed_endpoints());
        }
        let search = ProbePlan::new(&observed, &irregular)?;
        assert!(matches!(search.mode, CheckMode::Search));
        assert_eq!(search.targets.len(), RANDOM_TARGETS);
        // Named ports are searched before the range, in the order they were named.
        let search = ProbePlan::new(&observed, &named)?;
        assert!(matches!(search.mode, CheckMode::Search));
        assert_eq!(search.targets.len(), 5 + RANDOM_TARGETS);
        assert_eq!(search.targets[..5], [43000, 43002, 43004, 51000, 50999].map(|port| SocketAddrV4::new(other, port)));
        // A pool whose ports were named is searched while it opens.
        for (local, ready_after) in [(&irregular, RANDOM_PORTS), (&named, usize::from(READY_SOCKETS))] {
            let pool = ProbePlan::new(local, &observed)?;
            assert!(matches!(pool.mode, CheckMode::Pool { ready_after: after, .. } if after == ready_after));
            assert_eq!(pool.targets, [SocketAddrV4::new(public, 42000)]);
        }
        // Two sides that named their ports send to the one port the other gave.
        let meet = ProbePlan::new(&named, &named)?;
        assert!(!meet.is_random());
        assert_eq!(meet.targets, [SocketAddrV4::new(other, 43010)]);
        // Without a predicted rendezvous, try the measured endpoints on the retained socket.
        for (local, remote) in [(&irregular, &irregular), (&irregular, &named), (&named, &irregular)] {
            assert_eq!(ProbePlan::new(local, remote)?.targets, remote.observed_endpoints());
        }
        Ok(())
    }

    #[tokio::test]
    async fn partial_survey_keeps_the_socket_for_an_observed_target() -> Result<()> {
        let public = Ipv4Addr::new(203, 0, 113, 5);
        for (ports, conflicting_ips) in [
            (vec![Some(42000u16), None, Some(42004)], false),
            (vec![None, Some(42002), None], false),
            (vec![Some(42000), None, Some(42004)], true),
            (vec![Some(42000), Some(42002)], false),
            (vec![Some(42000), Some(42000)], false),
            (vec![Some(80), Some(42000)], false),
            (vec![Some(42000)], false),
        ] {
            let mut addresses = Vec::new();
            let mut responders = tokio::task::JoinSet::new();
            let mut silent = Vec::new();
            for &port in &ports {
                let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
                let SocketAddr::V4(address) = socket.local_addr()? else { unreachable!() };
                addresses.push(address);
                let Some(port) = port else {
                    silent.push(socket);
                    continue;
                };
                let mapped_ip = if conflicting_ips && port == 42004 { Ipv4Addr::new(203, 0, 113, 6) } else { public };
                responders.spawn(async move {
                    let mut bytes = [0; 1024];
                    let (n, client) = socket.recv_from(&mut bytes).await?;
                    let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
                    request.decode()?;
                    let mut response = Message::new();
                    response.build(&[
                        Box::new(BINDING_SUCCESS),
                        Box::new(request.transaction_id),
                        Box::new(XorMappedAddress { ip: mapped_ip.into(), port }),
                    ])?;
                    socket.send_to(&response.raw, client).await?;
                    Ok::<_, anyhow::Error>(client)
                });
            }
            // With one responder, keep one destination silent and close the other.
            if silent.len() == 2 {
                drop(silent.pop());
            }
            let result = tokio::time::timeout(Duration::from_secs(4),
                observe(Exchange::fixture(Uuid::new_v4()), stream::iter(addresses), Default::default()),
            ).await.context("usable mappings waited for silent STUN transactions")?;
            let (_, observation, retained) = result?;
            if conflicting_ips {
                assert_eq!(observation.observed_endpoints(), [
                    SocketAddrV4::new(public, 42000), SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 6), 42004),
                ]);
                assert!(matches!(observation, Observation::MultipleAddresses { .. }));
            } else {
                let mut usable_ports = ports.into_iter().flatten().filter(|port| *port >= 1024);
                let port = usable_ports.next().unwrap();
                if usable_ports.any(|other| other != port) {
                    assert!(matches!(observation, Observation::Irregular { address, .. } if address == public));
                } else {
                    assert!(matches!(observation, Observation::Observed { address, port: p } if address == public && p == port));
                }
            }
            let socket = retained.context("missing retained observation socket")?;
            let client = socket.local_addr()?;
            while let Some(result) = responders.join_next().await { assert_eq!(result??, client); }
            drop(socket);
            std::net::UdpSocket::bind(client)?;
            if let Observation::Observed { port, .. } = observation {
                assert_eq!(ProbePlan::new(&observation, &observation)?.targets, [SocketAddrV4::new(public, port)]);
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn survey_exhaustion_and_cancellation_release_the_observation_socket() -> Result<()> {
        for abort in [false, true] {
            let server = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let address = server.local_addr()?;
            let cancelled = Arc::new(AtomicUsize::new(0));
            let lookup_drops = cancelled.clone();
            let destinations = resolve_servers(fixture_servers(&["ready", "stalled"]), move |server| {
                let guard = (server.host == "stalled").then(|| PendingLookup(lookup_drops.clone()));
                async move {
                    if let Some(_guard) = guard { std::future::pending().await }
                    else { Ok([address]) }
                }
            });
            let pair = Uuid::new_v4();
            let mut task = tokio::spawn(observe(Exchange::fixture(pair), destinations, Default::default()));
            let mut bytes = [0; 1024];
            let (_, client) = tokio::time::timeout(Duration::from_secs(5), server.recv_from(&mut bytes)).await??;
            if abort {
                task.abort();
                assert!(task.await.expect_err("survey was cancelled").is_cancelled());
            } else {
                let result = tokio::time::timeout(Duration::from_secs(20), &mut task).await;
                if result.is_err() {
                    task.abort();
                    bail!("silent STUN did not finish with a pending DNS answer");
                }
                let error = result??.expect_err("silent STUN must exhaust");
                assert_eq!(error.to_string(), "no usable observed endpoint");
            }
            assert_eq!(cancelled.load(Ordering::SeqCst), 1);
            std::net::UdpSocket::bind(client)?;
            let summary = exported_initial_survey(pair)?;
            assert_eq!(summary["destinations_attempted"], 1);
            assert!(summary["requests_sent"].as_u64().is_some_and(|sent|
                sent >= if abort { 1 } else { 7 }));
            assert_eq!(summary["responses_accepted"], 0);
            assert!(summary.get("send_os_error").is_none());
        }
        Ok(())
    }

    async fn reply_with_mapping(socket: UdpSocket, port: u16) -> Result<SocketAddr> {
        reply_after_retries(socket, port, 0).await
    }

    async fn reply_after_retries(socket: UdpSocket, port: u16, lost: usize) -> Result<SocketAddr> {
        let mut bytes = [0; 1024];
        let (n, peer) = socket.recv_from(&mut bytes).await?;
        let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
        request.decode()?;
        for _ in 0..lost {
            let (n, retried_peer) = socket.recv_from(&mut bytes).await?;
            let mut retry = Message { raw: bytes[..n].to_vec(), ..Default::default() };
            retry.decode()?;
            assert_eq!(retried_peer, peer);
            assert_eq!(retry.transaction_id, request.transaction_id);
        }
        let mut response = Message::new();
        response.build(&[
            Box::new(BINDING_SUCCESS),
            Box::new(request.transaction_id),
            Box::new(XorMappedAddress { ip: Ipv4Addr::new(203, 0, 113, 5).into(), port }),
        ])?;
        socket.send_to(&response.raw, peer).await?;
        Ok(peer)
    }

    #[tokio::test]
    async fn survey_keeps_a_mapping_when_another_destination_rejects_send() -> Result<()> {
        let server = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(good) = server.local_addr()? else { unreachable!() };
        let rejected = SocketAddrV4::new(Ipv4Addr::BROADCAST, good.port());
        let pair = Uuid::new_v4();
        // Bindings uses a unicast socket. The kernel rejects this send locally.
        let survey = observe(Exchange::fixture(pair), stream::iter([good, rejected]), Default::default());
        let ((_, observation, retained), client) = tokio::try_join!(survey, reply_with_mapping(server, 42000))?;
        assert!(matches!(observation, Observation::Observed { port: 42000, .. }));
        assert_eq!(retained.context("missing observation socket")?.local_addr()?, client);
        let summary = exported_initial_survey(pair)?;
        assert_eq!(summary["destinations_attempted"], 2);
        assert!(summary["requests_sent"].as_u64().is_some_and(|sent| sent >= 1));
        assert_eq!(summary["responses_accepted"], 1);
        assert!(summary["send_os_error"].as_i64().is_some());
        Ok(())
    }

    fn exported_initial_survey(pair: Uuid) -> Result<serde_json::Value> {
        let mut bytes = Vec::new();
        crate::diagnostics::snapshot().write_archive(
            &mut bytes, "test", "revision", "fixture", crate::diagnostics::ExportOptions::default(),
        )?;
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
        let connections: Vec<serde_json::Value> = serde_json::from_reader(zip.by_name("connections.json")?)?;
        let pair = pair.to_string();
        connections.into_iter()
            .find(|entry| entry["pairId"] == pair)
            .and_then(|entry| {
                entry["facts"].as_array()?.iter()
                    .find(|fact| fact["stage"] == "preparation_initial_survey_finished")
                    .cloned()
            })
            .context("missing initial survey summary")
    }

    #[tokio::test]
    async fn all_rejected_sends_finish_bindings_without_observations() -> Result<()> {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let destinations = [3478, 3479].map(|port| SocketAddrV4::new(Ipv4Addr::BROADCAST, port));
        let mut observations = [None; Observation::SURVEY_DESTINATIONS];
        tokio::time::timeout(Duration::from_secs(1), bindings(
            &socket, stream::iter(destinations), &mut Vec::new(), &mut observations, None, None, None, None,
        )).await??;
        assert_eq!(observations, [None; 3]);
        Ok(())
    }

    #[tokio::test]
    async fn expired_meet_does_not_prime_its_sockets() -> Result<()> {
        let peer = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(target) = peer.local_addr()? else { unreachable!() };
        let (commands, _events) = mpsc::channel(2);
        let (_input, mut incoming) = mpsc::channel(2);
        let survey = Survey {
            preparation: Preparation::new(Exchange::fixture(Uuid::new_v4()), [1; 32], Ipv4Addr::LOCALHOST, Instant::now())?,
            initiator: false,
            observation: Observation::Irregular { observed_ports: vec![41000], address: Ipv4Addr::LOCALHOST },
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: None,
        };
        assert!(survey.check_target(target, &commands, &mut incoming).await.is_err());
        let err = peer.into_std()?.recv_from(&mut [0; 1024]).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::WouldBlock);
        Ok(())
    }

    #[tokio::test]
    async fn a_fast_offer_can_wait_for_the_peers_stun_retries() -> Result<()> {
        let fast_server = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let slow_server = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(fast_addr) = fast_server.local_addr()? else { unreachable!() };
        let SocketAddr::V4(slow_addr) = slow_server.local_addr()? else { unreachable!() };
        let pair = Uuid::new_v4();
        let (fast_commands, mut fast_events) = mpsc::channel(1);
        let (slow_commands, mut slow_events) = mpsc::channel(1);
        let (fast_input, mut fast_incoming) = mpsc::channel(1);
        let (slow_input, mut slow_incoming) = mpsc::channel(1);
        let fast = exchange_observations(Exchange::fixture(pair), true, stream::iter([fast_addr]),
            &fast_commands, &mut fast_incoming, InTurn::default().lock_owned().await, Default::default());
        let slow = exchange_observations(Exchange::fixture(pair), false, stream::iter([slow_addr]),
            &slow_commands, &mut slow_incoming, InTurn::default().lock_owned().await, Default::default());
        let started = Instant::now();
        let carry = async {
            let offer = udp(fast_events.recv().await).context("missing fast offer")?;
            assert!(matches!(offer, UdpSignal::Offer { .. }));
            slow_input.send(offer).await?;
            let answer = udp(slow_events.recv().await).context("missing slow answer")?;
            assert!(matches!(answer, UdpSignal::Answer { .. }));
            assert!(started.elapsed() > PHASE_BOUND);
            fast_input.send(answer).await?;
            Ok::<_, anyhow::Error>(())
        };
        // Six lost requests puts the first successful response on the SDK's retry at about 6.3s.
        let ((fast, fast_remote, _), (slow, slow_remote, _), fast_client, slow_client, ()) =
            tokio::time::timeout(Duration::from_secs(15), async {
                tokio::try_join!(fast, slow,
                    reply_with_mapping(fast_server, 42000),
                    reply_after_retries(slow_server, 42002, 6), carry)
            }).await??;
        assert!(matches!(fast_remote, Observation::Observed { port: 42002, .. }));
        assert!(matches!(slow_remote, Observation::Observed { port: 42000, .. }));
        assert_eq!(fast.retained.context("missing fast socket")?.local_addr()?, fast_client);
        assert_eq!(slow.retained.context("missing slow socket")?.local_addr()?, slow_client);
        Ok(())
    }

    #[tokio::test]
    async fn ordinary_checks_keep_their_own_window_after_observation_exchange() -> Result<()> {
        let server = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let peer = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(address) = server.local_addr()? else { unreachable!() };
        let SocketAddr::V4(target) = peer.local_addr()? else { unreachable!() };
        let pair = Uuid::new_v4();
        let (commands, mut events) = mpsc::channel(2);
        let (input, mut incoming) = mpsc::channel(2);
        let check_at = Instant::now() + Duration::from_secs(1);
        let exchange = exchange_observations(Exchange::fixture(pair), true, stream::iter([address]), &commands, &mut incoming, InTurn::default().lock_owned().await, Default::default());
        let answer = async {
            let Some(UdpSignal::Offer { observation, secret, .. }) = udp(events.recv().await) else { bail!("missing offer") };
            input.send(UdpSignal::Answer { observation, profile: None }).await?;
            Ok::<_, anyhow::Error>(secret)
        };
        let ((survey, _, _), secret, _) = tokio::try_join!(exchange, answer, reply_with_mapping(server, target.port()))?;
        sleep_until(check_at.into()).await;
        let check = survey.check_target(target, &commands, &mut incoming);
        let respond = async {
            let mut bytes = [0; 1024];
            let (n, from) = peer.recv_from(&mut bytes).await?;
            let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
            request.decode()?;
            let key = secret.iter().map(|byte| format!("{byte:02x}")).collect();
            let provider = rtc_crypto::default_provider()?;
            let integrity = MessageIntegrity::new_short_term_integrity_with_provider(key, provider.crypto());
            let mut response = Message::new();
            response.build(&[Box::new(BINDING_SUCCESS), Box::new(request.transaction_id)])?;
            integrity.add_to(&mut response)?;
            peer.send_to(&response.raw, from).await?;
            input.send(UdpSignal::Complete).await?;
            Ok::<_, anyhow::Error>(())
        };
        let (winner, ()) = tokio::try_join!(check, respond)?;
        assert_eq!(winner.commit()?.1, target);
        Ok(())
    }

    #[tokio::test]
    async fn partial_dns_results_reach_peer_exchange_without_waiting_for_late_dns() -> Result<()> {
        for (ready, third_is_late) in [(1, false), (2, false), (2, true)] {
            let mut addresses = Vec::new();
            let mut responders = tokio::task::JoinSet::new();
            for index in 0..3 {
                let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
                addresses.push(socket.local_addr()?);
                if index < ready || (index == 2 && third_is_late) {
                    let port = 42000 + if third_is_late { 2 * index as u16 } else { 0 };
                    responders.spawn(reply_with_mapping(socket, port));
                }
            }
            let cancelled = Arc::new(AtomicUsize::new(0));
            let destinations = resolve_servers(fixture_servers(&["0", "1", "2"]), |server| {
                let index = server.host.parse::<usize>().unwrap();
                let address = addresses[index];
                let cancelled = cancelled.clone();
                async move {
                    if index >= ready {
                        let _guard = PendingLookup(cancelled);
                        if !third_is_late { return std::future::pending().await; }
                        tokio::time::sleep(Duration::from_millis(1200)).await;
                    }
                    Ok([address])
                }
            });

            let pair = Uuid::new_v4();
            let (commands, mut events) = mpsc::channel(1);
            let (answers, mut incoming) = mpsc::channel(1);
            let deadline = Instant::now() + Duration::from_secs(5);
            let exchange = exchange_observations(Exchange::fixture(pair), true, destinations, &commands, &mut incoming, InTurn::default().lock_owned().await, Default::default());
            let answer = async {
                let Some(NativeEvent::Command(Command::Signal { pair_id, payload })) = events.recv().await else {
                    bail!("expected preparation offer");
                };
                assert_eq!(pair_id, pair);
                let Some(UdpSignal::Offer { observation, .. }) = payload.udp else {
                    bail!("expected observation in offer");
                };
                match (third_is_late, &observation) {
                    (false, Observation::Observed { port: 42000, .. }) | (true, Observation::Irregular { .. }) => {}
                    _ => panic!("unexpected observation for the DNS timing: {observation:?}"),
                }
                answers.send(UdpSignal::Answer { observation, profile: None }).await?;
                Ok(())
            };
            let ((survey, _, _), ()) = timeout_at(deadline.into(), async { tokio::try_join!(exchange, answer) }).await??;
            let client = responders.join_next().await.context("missing STUN response")???;
            for _ in 1..ready {
                assert_eq!(responders.join_next().await.context("missing STUN response")???, client);
            }
            responders.shutdown().await;
            assert_eq!(survey.preparation.local, Ipv4Addr::LOCALHOST);
            assert_eq!(survey.retained.as_ref().map(UdpSocket::local_addr).transpose()?,
                Some(client));
            assert_eq!(cancelled.load(Ordering::SeqCst), 3 - ready);
            drop(survey);
            std::net::UdpSocket::bind(client)?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn a_silent_stun_authority_does_not_cut_off_late_dns() -> Result<()> {
        let silent = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let first = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let second = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let addresses = [silent.local_addr()?, first.local_addr()?, second.local_addr()?];
        let destinations = resolve_servers(fixture_servers(&["0", "1", "2"]), |server| {
            let index = server.host.parse::<usize>().unwrap();
            async move {
                if index != 0 {
                    tokio::time::sleep(Duration::from_millis(1800 + index as u64 * 300)).await;
                }
                Ok([addresses[index]])
            }
        });
        let survey = observe(Exchange::fixture(Uuid::new_v4()), destinations, Default::default());
        let ((_, observation, retained), first_client, second_client) = tokio::time::timeout(Duration::from_secs(7),
            async { tokio::try_join!(survey, reply_with_mapping(first, 42000), reply_with_mapping(second, 42002)) },
        ).await??;
        assert!(matches!(&observation, Observation::Irregular { observed_ports, .. } if observed_ports == &[42000, 42002]));
        assert_eq!(second_client, first_client);
        assert_eq!(retained.context("missing observation socket")?.local_addr()?, first_client);
        let mut buf = [0; 1024];
        let (_, silent_client) = tokio::time::timeout(Duration::from_secs(1), silent.recv_from(&mut buf)).await??;
        assert_eq!(silent_client, first_client);
        Ok(())
    }

    /// Three destinations at three addresses, reached through a NAT of one kind: every request is
    /// answered with the port that NAT gave the asking socket toward the destination. `port` is
    /// given the destination and how many mappings were made before this one, in all and toward
    /// that destination.
    async fn behind_nat(port: fn(usize, usize, usize) -> u16, mapped_ip: fn(u16) -> Ipv4Addr) -> Result<(Vec<SocketAddrV4>, tokio::task::JoinSet<Result<()>>)> {
        let made = Arc::new(std::sync::Mutex::new((HashMap::new(), [0; 3])));
        let mut addresses = Vec::new();
        let mut destinations = tokio::task::JoinSet::new();
        for destination in 0..3 {
            let socket = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 1 + destination as u8), 0)).await?;
            let SocketAddr::V4(address) = socket.local_addr()? else { unreachable!() };
            addresses.push(address);
            let made = made.clone();
            destinations.spawn(async move {
                let mut bytes = [0; 1024];
                loop {
                    let (n, asking) = recv_datagram(&socket, &mut bytes).await?;
                    let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
                    request.decode()?;
                    let mapped = {
                        let mut made = made.lock().unwrap();
                        let (all, toward) = (made.0.len(), made.1[destination]);
                        match made.0.get(&(asking, destination)) {
                            Some(mapped) => *mapped,
                            None => {
                                made.0.insert((asking, destination), port(destination, all, toward));
                                made.1[destination] += 1;
                                port(destination, all, toward)
                            }
                        }
                    };
                    let mut response = Message::new();
                    response.build(&[Box::new(BINDING_SUCCESS), Box::new(request.transaction_id),
                        Box::new(XorMappedAddress { ip: mapped_ip(mapped).into(), port: mapped })])?;
                    socket.send_to(&response.raw, asking).await?;
                }
            });
        }
        Ok((addresses, destinations))
    }

    #[tokio::test]
    async fn mapping_surveys_keep_stable_named_and_irregular_observations_distinct() -> Result<()> {
        let kinds: [(&str, fn(usize, usize, usize) -> u16); 7] = [
            ("one port", |_, _, _| 42000),
            ("one counter", |_, all, _| 42000 + 2 * all as u16),
            ("one counter, counting down", |_, all, _| 42000 - 2 * all as u16),
            ("one counter, wrapping up", |_, all, _| 1024 + ((64462 + 2 * all) % 64512) as u16),
            ("one counter, wrapping down", |_, all, _| 1024 + (48 - 2 * all as i32).rem_euclid(64512) as u16),
            ("a counter for each destination", |destination, _, toward| 42000 + 5000 * destination as u16 + toward as u16),
            ("draws", |_, all, _| 1024 + (all * 40503 % 64000) as u16),
        ];
        for (name, port) in kinds {
            let (addresses, _destinations) = behind_nat(port, |_| Ipv4Addr::new(203, 0, 113, 5)).await?;
            let (_, observation, retained) = observe(Exchange::fixture(Uuid::new_v4()), stream::iter(addresses), Default::default()).await?;
            // The survey's sockets made 24 mappings: the next takes the 25th port of a counter,
            // and the sockets opened toward a peer take that port and the ones after it.
            let next = |step: i32| (42000 + step * 24) as u16;
            let reach = |step: i32| (42000 + step * (24 + i32::from(MEET_SOCKETS) - 1)) as u16;
            match (name, &observation, told(&observation)) {
                ("one port", Observation::Stable { port: 42000, .. }, _) => {}
                ("one counter", _, Told::Named { windows, meet }) => {
                    assert!(windows.iter().any(|window| window.holds(next(2))), "{windows:?}");
                    assert!((next(2)..=reach(2)).contains(&meet), "{meet}");
                }
                ("one counter, counting down", _, Told::Named { windows, meet }) => {
                    assert!(windows.iter().any(|window| window.holds(next(-2))), "{windows:?}");
                    assert!((reach(-2)..=next(-2)).contains(&meet), "{meet}");
                }
                ("one counter, wrapping up" | "one counter, wrapping down", _, Told::Named { windows, .. }) => {
                    assert!(observation.valid(), "{observation:?}");
                    assert!(windows.iter().any(|window| window.holds(65534)), "{windows:?}");
                    assert!(windows.iter().any(|window| window.holds(1024)), "{windows:?}");
                }
                ("a counter for each destination" | "draws", Observation::Irregular { .. }, _) => {}
                _ => panic!("{name}: {observation:?}"),
            }
            assert!(retained.is_some());
        }
        // All three first-socket mappings agree on the address; only the wider survey sees the change.
        let (addresses, _destinations) = behind_nat(
            |_, all, _| 42000 + all as u16,
            |port| Ipv4Addr::new(203, 0, 113, if port < 42003 { 5 } else { 6 }),
        ).await?;
        let result = observe(Exchange::fixture(Uuid::new_v4()), stream::iter(addresses), Default::default()).await;
        let (_, observation, retained) = result?;
        assert!(retained.is_some());
        assert!(matches!(observation, Observation::MultipleAddresses { .. }));
        assert_eq!(observation.observed_endpoints(), (42000..42003).map(|port|
            SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 5), port)).collect::<Vec<_>>());
        Ok(())
    }

    #[tokio::test]
    async fn a_pool_that_named_its_ports_is_ready_after_its_first_sockets_and_opens_the_rest() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        // Searched at once among the ports it named, it is found before it has opened many more.
        let pair = Uuid::new_v4();
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let (pool, first) = open_pool_ready_after(pair, &socket, None, usize::from(READY_SOCKETS)).await?;
        ensure!((1..=usize::from(READY_SOCKETS)).contains(&first.len()), "{} sockets before Ready", first.len());
        let search = random_side(pair, Some(socket), first)?;
        search.2.send(UdpSignal::ready()).await?;
        let [pool, _] = complete(pool, search).await?;
        assert!(pool.checks.pool_primed < RANDOM_PORTS / 2, "{} sockets made mappings", pool.checks.pool_primed);

        // Not searched yet, it goes on opening, and a socket opened after Ready can be the one found.
        let pair = Uuid::new_v4();
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let (pool, first) = open_pool_ready_after(pair, &socket, None, usize::from(READY_SOCKETS)).await?;
        let mut later = Vec::new();
        let mut bytes = [0; 1024];
        tokio::time::timeout(Duration::from_secs(5), async {
            while later.len() < 2 {
                let (_, SocketAddr::V4(source)) = socket.recv_from(&mut bytes).await? else { unreachable!() };
                if !first.contains(&source) && !later.contains(&source) { later.push(source); }
            }
            Ok::<_, std::io::Error>(())
        }).await.context("the pool opened nothing after Ready")??;
        let search = random_side(pair, Some(socket), later.clone())?;
        search.2.send(UdpSignal::ready()).await?;
        let [pool, search] = complete(pool, search).await?;
        assert!(pool.checks.pool_primed > usize::from(READY_SOCKETS));
        assert!(later.contains(&search.commit()?.1));
        drop(pool);
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS);
        Ok(())
    }

    #[tokio::test]
    async fn search_holds_exact_reply_until_it_chooses_a_pool_socket() -> Result<()> {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let exact = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let range = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(exact_addr) = exact.local_addr()? else { unreachable!() };
        let SocketAddr::V4(range_addr) = range.local_addr()? else { unreachable!() };
        let expires = Instant::now() + PHASE_BOUND;
        let (task, mut events, input) = side(Uuid::new_v4(), Some(socket), ProbePlan {
            targets: vec![exact_addr, range_addr],
            early_targets: vec![exact_addr],
            mode: CheckMode::Search,
        }, expires)?;
        let stop = task.abort_handle();

        let result = timeout_at(expires.into(), async {
            let key = "51".repeat(32);
            let provider = rtc_crypto::default_provider()?;
            let integrity = MessageIntegrity::new_short_term_integrity_with_provider(key.clone(), provider.crypto());
            let make_packet = |kind, transaction| -> Result<Message> {
                let mut packet = Message::new();
                packet.build(&[Box::new(kind), Box::new(transaction)])?;
                integrity.add_to(&mut packet)?;
                Ok(packet)
            };
            input.send(UdpSignal::ready()).await?;
            let (_, range_probe, search_addr) = receive(0, &range).await?;
            let range_probe = authenticated_binding(range_probe, key.as_bytes(), provider.crypto()).unwrap();
            receive(0, &exact).await?;

            // Deliver the retained request first and let its trigger and next scheduled
            // probe go out before permitting the range socket's return to win.
            let exact_request = make_packet(BINDING_REQUEST, TransactionId::new())?;
            exact.send_to(&exact_request.raw, search_addr).await?;
            for _ in 0..2 {
                let (_, bytes, _) = receive(0, &exact).await?;
                let packet = authenticated_binding(bytes, key.as_bytes(), provider.crypto()).unwrap();
                assert_eq!(packet.typ, BINDING_REQUEST, "search replied before choosing a pool socket");
            }

            let range_request = make_packet(BINDING_REQUEST, TransactionId::new())?;
            range.send_to(&range_request.raw, search_addr).await?;
            let (_, trigger, _) = receive(0, &range).await?;
            let trigger = authenticated_binding(trigger, key.as_bytes(), provider.crypto()).unwrap();
            assert_eq!(trigger.transaction_id, range_probe.transaction_id);
            let response = make_packet(BINDING_SUCCESS, range_probe.transaction_id)?;
            range.send_to(&response.raw, search_addr).await?;

            let (_, bytes, _) = receive(0, &range).await?;
            let reply = authenticated_binding(bytes, key.as_bytes(), provider.crypto()).unwrap();
            assert_eq!(reply.typ, BINDING_SUCCESS);
            assert_eq!(reply.transaction_id, range_request.transaction_id);
            assert!(matches!(udp(events.recv().await), Some(UdpSignal::Complete)));
            input.send(UdpSignal::Complete).await?;
            assert_eq!(task.await??.remote, range_addr);
            Ok::<_, anyhow::Error>(())
        }).await;
        stop.abort();
        result?
    }

    #[test]
    fn only_the_winning_socket_can_fail_an_optional_pool_after_selection() {
        assert!(!can_discard_optional_pool_error(Some(0), None));
        assert!(can_discard_optional_pool_error(Some(1), None));
        assert!(can_discard_optional_pool_error(None, None));
        assert!(can_discard_optional_pool_error(Some(0), Some(1)));
        assert!(!can_discard_optional_pool_error(Some(1), Some(1)));
    }

    #[tokio::test]
    async fn retained_hard_pair_checks_the_original_sockets() -> Result<()> {
        // Production observations require public addresses. Translate only the planned public IP
        // to loopback after planning and socket ownership have been decided.
        for (named_a, named_b, blocked) in [(true, false, false), (false, true, false), (false, false, false), (false, true, true)] {
            let pair = Uuid::new_v4();
            let expiry = Instant::now() + if blocked { Duration::from_millis(250) } else { PHASE_BOUND };
            let endpoint = |socket: &UdpSocket| -> Result<SocketAddrV4> {
                let SocketAddr::V4(addr) = socket.local_addr()? else { unreachable!() };
                Ok(addr)
            };
            let a = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let b = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let aa = endpoint(&a)?;
            let bb = endpoint(&b)?;
            let observation = |addr: SocketAddrV4, named: bool| {
                let address = Ipv4Addr::new(192, 0, 2, 9);
                let observed_ports = vec![addr.port()];
                if named {
                    Observation::Named { address, observed_ports, windows: vec![UdpWindow { first: 41000, step: 1, count: 3 }], meet: 41002 }
                } else { Observation::Irregular { address, observed_ports } }
            };
            let oa = observation(aa, named_a);
            let ob = observation(bb, named_b);
            let start = |socket, local, peer: &Observation| -> Result<Side> {
                let mut survey = Survey {
                    preparation: Preparation::new(Exchange::fixture(pair), [81; 32], Ipv4Addr::LOCALHOST, expiry)?,
                    initiator: false,
                    observation: local,
                    profile: None,
                    model: None,
                    began: Instant::now(),
                    answered_stun: None,
                    answer_sent: None,
                    retained: Some(socket),
                };
                let in_turn = Arc::new(Mutex::new(()));
                if matches!(survey.observation, Observation::Named { .. }) {
                    survey.preparation.turn = Some(in_turn.clone().try_lock_owned()?);
                }
                let mut plan = survey.probe_plan(peer, None)?;
                assert_eq!(plan.targets, peer.observed_endpoints());
                assert!(in_turn.try_lock().is_ok(), "measured checks retained a prediction turn");
                for target in &mut plan.targets { target.set_ip(Ipv4Addr::LOCALHOST); }
                let (commands, events) = mpsc::channel(4);
                let (input, mut incoming) = mpsc::channel(4);
                let task = tokio::spawn(async move { survey.check_plan(plan, &commands, &mut incoming).await });
                Ok((task, events, input))
            };
            if blocked {
                // Stand in for a NAT which drops every datagram to the advertised binding.
                let sink = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
                let denied = observation(endpoint(&sink)?, named_b);
                let (task, mut events, _input) = start(a, oa, &denied)?;
                let result = tokio::time::timeout(Duration::from_secs(2), task).await??;
                assert!(result.is_err());
                assert!(events.try_recv().is_err());
                let _released = UdpSocket::bind(aa).await?;
                continue;
            }
            let a = start(a, oa.clone(), &ob)?;
            let b = start(b, ob, &oa)?;
            let [a, b] = timeout_at(expiry.into(), complete(a, b)).await??;
            for (prepared, original, peer) in [(a, aa, bb), (b, bb, aa)] {
                assert!(prepared.checks.authenticated_reply);
                assert_eq!((prepared.checks.socket_count, prepared.checks.pool_opened), (1, 0));
                let (socket, remote) = prepared.commit()?;
                assert_eq!((socket.local_addr()?, remote), (SocketAddr::V4(original), peer));
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn retained_pair_completes_while_optional_pool_waits_for_capacity() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let held = POOL_SOCKETS.acquire_many((2 * RANDOM_PORTS) as u32).await?;
        let pair = Uuid::new_v4();
        let pool_socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let search_socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(pool_addr) = pool_socket.local_addr()? else { unreachable!() };
        let SocketAddr::V4(search_addr) = search_socket.local_addr()? else { unreachable!() };
        let expires = Instant::now() + PHASE_BOUND;
        let pool = side(pair, Some(pool_socket), ProbePlan {
            targets: vec![search_addr],
            early_targets: vec![search_addr],
            mode: CheckMode::Pool { sockets: RANDOM_PORTS, ready_after: RANDOM_PORTS + 1, bracket_step: None },
        }, expires)?;
        let search = side(pair, Some(search_socket), ProbePlan {
            targets: vec![pool_addr],
            early_targets: vec![pool_addr],
            mode: CheckMode::Search,
        }, expires)?;

        // The first command from each side must be Complete, without sending either side Ready.
        let [pool, search] = timeout_at(expires.into(), complete(pool, search)).await??;
        assert!(pool.checks.authenticated_reply && search.checks.authenticated_reply);
        assert!(!pool.checks.ready_sent && !search.checks.ready_received);
        assert_eq!(pool.checks.pool_opened, 0);
        assert_eq!(POOL_SOCKETS.available_permits(), 0);
        let (pool_socket, pool_remote) = pool.commit()?;
        let (search_socket, search_remote) = search.commit()?;
        assert_eq!((pool_socket.local_addr()?, pool_remote), (SocketAddr::V4(pool_addr), search_addr));
        assert_eq!((search_socket.local_addr()?, search_remote), (SocketAddr::V4(search_addr), pool_addr));

        drop((pool_socket, search_socket, held));
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS);
        let _released_pool = UdpSocket::bind(pool_addr).await?;
        let _released_search = UdpSocket::bind(search_addr).await?;
        Ok(())
    }

    #[tokio::test]
    async fn a_pool_can_handoff_its_survey_socket_or_a_new_socket() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        for exact in [true, false] {
            let pair = Uuid::new_v4();
            let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let retained = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let silent = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let SocketAddr::V4(observed) = retained.local_addr()? else { unreachable!() };
            let SocketAddr::V4(miss) = silent.local_addr()? else { unreachable!() };
            let (pool, sources) = open_pool_ready_after(pair, &socket, Some(retained), RANDOM_PORTS + 1).await?;
            assert_eq!(POOL_SOCKETS.available_permits(), RANDOM_PORTS);
            let opened = sources.into_iter().find(|source| *source != observed).context("no new pool socket primed")?;
            let (targets, winner, loser) = if exact {
                (vec![observed, miss], observed, opened)
            } else {
                (vec![miss, opened], opened, observed)
            };
            let search = random_side(pair, Some(socket), targets)?;
            search.2.send(UdpSignal::ready()).await?;
            let [pool, search] = complete(pool, search).await?;
            assert!(pool.checks.authenticated_reply && search.checks.authenticated_reply);
            assert_eq!((pool.checks.socket_count, pool.checks.pool_opened, pool.checks.pool_primed),
                (RANDOM_PORTS + 1, RANDOM_PORTS, RANDOM_PORTS + 1));
            assert_eq!(pool.socket.local_addr()?, SocketAddr::V4(winner));
            assert_eq!(search.remote, winner);
            let _released = UdpSocket::bind(loser).await?;
        }
        Ok(())
    }

    /// Starts a preparation as the lower id, answers its `Begin` and returns it with what its
    /// survey told the peer.
    async fn surveyed(addresses: Vec<SocketAddrV4>, in_turn: InTurn) -> Result<(Side, Observation)> {
        let (commands, mut events) = mpsc::channel(4);
        let (input, incoming) = mpsc::channel(4);
        let servers = addresses.iter().map(|address| StunServer { host: address.ip().to_string(), port: address.port() }).collect();
        let task = tokio::spawn(negotiate(Exchange::fixture(Uuid::new_v4()), true, servers, commands, incoming, in_turn, Default::default()));
        ensure!(matches!(udp(events.recv().await), Some(UdpSignal::Begin {})), "the lower id did not say its turn");
        input.send(UdpSignal::Begin {}).await?;
        let Some(UdpSignal::Offer { observation, .. }) = udp(events.recv().await) else { bail!("missing offer") };
        Ok(((task, events, input), observation))
    }

    #[tokio::test]
    async fn refusing_a_named_pool_wait_releases_its_turn_for_a_non_pool_sibling() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let occupied = POOL_SOCKETS.try_acquire_many(2 * RANDOM_PORTS as u32)?;
        let in_turn = InTurn::default();
        let target = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(address) = target.local_addr()? else { unreachable!() };
        let pair = Uuid::new_v4();
        let mut preparation = Preparation::new(Exchange::fixture(pair), [81; 32], Ipv4Addr::LOCALHOST, Instant::now() + PHASE_BOUND)?;
        preparation.turn = Some(in_turn.clone().lock_owned().await);
        let survey = Survey {
            preparation,
            initiator: false,
            observation: Observation::Named { observed_ports: vec![41000], address: Ipv4Addr::new(203, 0, 113, 8),
                windows: vec![UdpWindow { first: 42000, step: 1, count: 32 }], meet: 42000 },
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: None,
        };
        let (commands, mut said) = mpsc::channel(4);
        let (input, mut incoming) = mpsc::channel(4);
        let (entered, waiting) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let checks = survey.check_plan(ProbePlan { targets: vec![address],
                early_targets: Vec::new(),
                mode: CheckMode::Pool { sockets: RANDOM_PORTS, ready_after: usize::from(READY_SOCKETS), bracket_step: None } }, &commands, &mut incoming);
            tokio::pin!(checks);
            ensure!(futures_util::poll!(&mut checks).is_pending(), "pool did not wait for capacity");
            let _ = entered.send(());
            checks.await
        });
        let mut pool = Pending { candidate_source: None, bound_source: Default::default(), exchange: Exchange::fixture(pair), input,
            outcome: PreparationOutcome::Superseded, task };
        waiting.await?;
        ensure!(in_turn.try_lock().is_err(), "waiting Named pool released its turn");
        ensure!(silent(&target) && said.try_recv().is_err(), "waiting pool primed or said Ready");

        // The sibling uses the actual ordered-turn owner and non-pool checks.
        // These are the post-survey inputs of a Named/Named meeting; loopback
        // endpoints stay in the existing check_target helper, off the public wire.
        let (commands, mut events) = mpsc::channel(4);
        let (input, mut incoming) = mpsc::channel(4);
        let (entered, waiting) = tokio::sync::oneshot::channel();
        let sibling_turn = in_turn.clone();
        let sibling = tokio::spawn(async move {
            let pair = Uuid::new_v4();
            let turn = {
                let turn = take_turns(Exchange::fixture(pair), true, sibling_turn, &commands, &mut incoming);
                tokio::pin!(turn);
                ensure!(futures_util::poll!(&mut turn).is_pending(), "sibling did not wait for its turn");
                let _ = entered.send(());
                turn.await?
            };
            let mut preparation = Preparation::new(Exchange::fixture(pair), [82; 32], Ipv4Addr::LOCALHOST, Instant::now() + PHASE_BOUND)?;
            preparation.turn = Some(turn);
            let survey = Survey { preparation, initiator: false, observation: Observation::Unknown, profile: None, model: None, began: Instant::now(), answered_stun: None, answer_sent: None, retained: None };
            survey.check_target(address, &commands, &mut incoming).await
        });
        waiting.await?;
        ensure!(events.try_recv().is_err(), "sibling began while the Named turn was held");

        // Ordinary UDP uses no mapping turn and remains usable during this wait.
        let ordinary = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        ordinary.send_to(b"ordinary", address).await?;
        let mut bytes = [0; 2048];
        let (n, _) = tokio::time::timeout(Duration::from_secs(1), target.recv_from(&mut bytes)).await??;
        ensure!(&bytes[..n] == b"ordinary", "waiting pool sent instead of ordinary UDP");
        pool.signal(UdpSignal::Unavailable {})?;
        ensure!(matches!(pool.close(PreparationOutcome::Superseded).await, PreparationOutcome::PeerRefused));
        ensure!(said.recv().await.is_none() && silent(&target), "refused pool primed or sent Ready");
        ensure!(POOL_SOCKETS.available_permits() == 0, "fixture capacity changed");

        ensure!(matches!(udp(tokio::time::timeout(Duration::from_secs(1), events.recv()).await?), Some(UdpSignal::Begin {})),
            "sibling did not begin after refusal");
        input.send(UdpSignal::Begin {}).await?;
        let mut sources = HashSet::new();
        let mut first = None;
        tokio::time::timeout(Duration::from_secs(2), async {
            while sources.len() < usize::from(MEET_SOCKETS) {
                let (n, from) = target.recv_from(&mut bytes).await?;
                let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
                request.decode()?;
                ensure!(request.typ == BINDING_REQUEST, "sibling did not send a binding check");
                sources.insert(from);
                first.get_or_insert((from, request.transaction_id));
            }
            Ok::<_, anyhow::Error>(())
        }).await??;
        let (from, transaction) = first.context("sibling sent no check")?;
        let key = "52".repeat(32);
        let provider = rtc_crypto::default_provider()?;
        let integrity = MessageIntegrity::new_short_term_integrity_with_provider(key, provider.crypto());
        let mut response = Message::new();
        response.build(&[Box::new(BINDING_SUCCESS), Box::new(transaction)])?;
        integrity.add_to(&mut response)?;
        FINGERPRINT.add_to(&mut response)?;
        target.send_to(&response.raw, from).await?;
        input.send(UdpSignal::Complete).await?;
        let prepared = tokio::time::timeout(Duration::from_secs(1), sibling).await???;
        ensure!(prepared.checks.authenticated_reply && prepared.checks.peer_complete == Some(true));
        ensure!(prepared.checks.socket_count == usize::from(MEET_SOCKETS) && POOL_SOCKETS.available_permits() == 0,
            "non-pool sibling consumed pool capacity");
        ensure!(matches!(udp(events.recv().await), Some(UdpSignal::Complete)), "sibling did not report proof");
        drop(prepared);
        for source in sources { std::net::UdpSocket::bind(source)?; }
        drop((ordinary, target, occupied));
        ensure!(in_turn.try_lock().is_ok() && POOL_SOCKETS.available_permits() == 2 * RANDOM_PORTS,
            "cancelled preparation or sibling retained a turn or capacity");
        Ok(())
    }

    #[tokio::test]
    async fn a_runtimes_turn_passes_on_from_one_port_and_stays_with_named_ports() -> Result<()> {
        let in_turn = InTurn::default();
        // One port: the survey's socket has its mapping, and the peer's observation is awaited
        // with the turn passed on.
        let (addresses, _destinations) = behind_nat(|_, _, _| 42000, |_| Ipv4Addr::new(203, 0, 113, 5)).await?;
        let (one_port, observation) = surveyed(addresses, in_turn.clone()).await?;
        ensure!(matches!(observation, Observation::Stable { .. }), "{observation:?}");
        drop(tokio::time::timeout(Duration::from_secs(1), in_turn.lock()).await.context("one port kept the turn")?);
        one_port.0.abort();

        // Named ports: the turn stays, and another pair of this runtime does not begin.
        let (addresses, _destinations) = behind_nat(|_, all, _| 42000 + 2 * all as u16, |_| Ipv4Addr::new(203, 0, 113, 5)).await?;
        let (named, observation) = surveyed(addresses, in_turn.clone()).await?;
        ensure!(matches!(observation, Observation::Named { .. }), "{observation:?}");
        let (commands, mut events) = mpsc::channel(4);
        let (_input, incoming) = mpsc::channel(4);
        let next = tokio::spawn(negotiate(Exchange::fixture(Uuid::new_v4()), true, Vec::new(), commands, incoming, in_turn.clone(), Default::default()));
        tokio::time::sleep(Duration::from_millis(100)).await;
        ensure!(events.try_recv().is_err() && in_turn.try_lock().is_err(), "another pair began beside named ports");
        // It ends, and the next pair begins.
        named.0.abort();
        ensure!(matches!(udp(events.recv().await), Some(UdpSignal::Begin {})), "the next pair did not begin");
        next.abort();
        Ok(())
    }

    #[tokio::test]
    async fn a_meeting_side_keeps_its_runtimes_turn_until_each_new_socket_has_sent() -> Result<()> {
        let peer = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(target) = peer.local_addr()? else { unreachable!() };
        let in_turn = InTurn::default();
        let (commands, _events) = mpsc::channel(4);
        let (_input, mut incoming) = mpsc::channel(4);
        let mut preparation = Preparation::new(Exchange::fixture(Uuid::new_v4()), [81; 32], Ipv4Addr::LOCALHOST, Instant::now() + PHASE_BOUND)?;
        preparation.turn = Some(in_turn.clone().lock_owned().await);
        let survey = Survey { preparation, initiator: false, observation: Observation::Unknown, profile: None, model: None, began: Instant::now(), answered_stun: None, answer_sent: None, retained: None };
        let task = tokio::spawn(async move { survey.check_target(target, &commands, &mut incoming).await });
        let mut sources = HashSet::new();
        let mut bytes = [0; 1024];
        sources.insert(peer.recv_from(&mut bytes).await?.1);
        ensure!(in_turn.try_lock().is_err(), "the turn passed on at the first new socket");
        while sources.len() < usize::from(MEET_SOCKETS) {
            sources.insert(peer.recv_from(&mut bytes).await?.1);
        }
        // Unanswered, it goes on checking with the turn passed on.
        drop(tokio::time::timeout(Duration::from_secs(1), in_turn.lock()).await.context("the turn stayed after the last new socket")?);
        ensure!(!task.is_finished(), "the checks ended unanswered");
        task.abort();
        Ok(())
    }

    #[tokio::test]
    async fn three_runtimes_that_prepare_with_each_other_all_have_their_turns() -> Result<()> {
        fn carry(mut events: mpsc::Receiver<NativeEvent>, peer: mpsc::Sender<UdpSignal>) {
            tokio::spawn(async move {
                while let Some(signal) = udp(events.recv().await) {
                    if peer.send(signal).await.is_err() { break; }
                }
            });
        }
        // Each runtime starts first its pair with the next one round the ring: the order in which
        // turns taken one runtime at a time, each before it hears its peer, wait on each other.
        let turns: [InTurn; 3] = Default::default();
        let mut sides = tokio::task::JoinSet::new();
        let mut later = Vec::new();
        for [first, second] in [[0, 1], [1, 2], [2, 0]] {
            let (to_first, at_first) = mpsc::channel(4);
            let (to_second, at_second) = mpsc::channel(4);
            let mut ends = Vec::new();
            for (runtime, peer, to_peer, mut incoming) in [(first, second, to_second, at_first), (second, first, to_first, at_second)] {
                let (commands, events) = mpsc::channel(4);
                carry(events, to_peer);
                let in_turn = turns[runtime].clone();
                ends.push(async move {
                    let turn = take_turns(Exchange::fixture(Uuid::nil()), runtime < peer, in_turn, &commands, &mut incoming).await?;
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    drop(turn);
                    Ok::<_, anyhow::Error>(())
                });
            }
            later.push(ends.pop().unwrap());
            sides.spawn(ends.pop().unwrap());
        }
        for side in later { sides.spawn(side); }
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(side) = sides.join_next().await { side??; }
            Ok::<_, anyhow::Error>(())
        }).await.context("the turns waited on each other")?
    }

    #[tokio::test]
    async fn a_side_meeting_on_one_port_makes_its_mappings_one_at_a_time_and_adopts_the_answered_socket() -> Result<()> {
        let peer = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(target) = peer.local_addr()? else { unreachable!() };
        let plan = ProbePlan {
            targets: vec![target],
            early_targets: Vec::new(),
            mode: CheckMode::Directed { fresh_sockets: usize::from(MEET_SOCKETS), await_ready: false },
        };
        let (task, mut events, input) = side(Uuid::new_v4(), None, plan, Instant::now() + PHASE_BOUND)?;
        let started = Instant::now();
        let mut sources = Vec::new();
        let mut bytes = [0; 1024];
        // Every socket's first request is its new mapping. The last socket's is answered.
        let (answered, request) = loop {
            let (n, SocketAddr::V4(source)) = peer.recv_from(&mut bytes).await? else { unreachable!() };
            ensure!(!sources.contains(&source), "a socket sent again before every mapping was made");
            sources.push(source);
            if sources.len() == usize::from(MEET_SOCKETS) { break (source, bytes[..n].to_vec()); }
        };
        ensure!(started.elapsed() >= POOL_PRIMING_INTERVAL * (u32::from(MEET_SOCKETS) - 1), "the mappings were made in a burst");
        let mut request = Message { raw: request, ..Default::default() };
        request.decode()?;
        let provider = rtc_crypto::default_provider()?;
        let integrity = MessageIntegrity::new_short_term_integrity_with_provider("51".repeat(32), provider.crypto());
        let mut response = Message::new();
        response.build(&[Box::new(BINDING_SUCCESS), Box::new(request.transaction_id)])?;
        integrity.add_to(&mut response)?;
        peer.send_to(&response.raw, answered).await?;
        ensure!(matches!(udp(events.recv().await), Some(UdpSignal::Complete)), "the answered socket did not complete");
        input.send(UdpSignal::Complete).await?;
        let prepared = task.await??;
        // Every socket sent in each round until the answer, and no more than its share.
        let mut sent = sources.len();
        while peer.try_recv_from(&mut bytes).is_ok() { sent += 1; }
        assert!(sent <= sources.len() * (CHECK_ROUNDS as usize + 2), "{sent} requests");
        let (socket, remote) = prepared.commit()?;
        assert_eq!((socket.local_addr()?, remote), (SocketAddr::V4(answered), target));
        // The other sockets are released.
        for source in sources {
            if source != answered { UdpSocket::bind(source).await?; }
        }
        Ok(())
    }

    #[tokio::test]
    async fn unusable_stun_replies_stay_out_of_classification_and_grace() -> Result<()> {
        let public = Ipv4Addr::new(203, 0, 113, 5);
        let reply_once = |socket: UdpSocket, ip: Ipv4Addr, port: u16| async move {
            let mut bytes = [0; 1024];
            let (n, peer) = socket.recv_from(&mut bytes).await?;
            let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
            request.decode()?;
            let mut response = Message::new();
            response.build(&[
                Box::new(BINDING_SUCCESS),
                Box::new(request.transaction_id),
                Box::new(XorMappedAddress { ip: ip.into(), port }),
            ])?;
            socket.send_to(&response.raw, peer).await?;
            Ok::<_, anyhow::Error>(())
        };

        // Only unusable replies: fail immediately without accepting or fabricating a zero sample.
        let mut addresses = Vec::new();
        let mut responders = tokio::task::JoinSet::new();
        for (ip, port) in [(Ipv4Addr::new(10, 0, 0, 1), 42000), (public, 0), (public, 80)] {
            let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let SocketAddr::V4(address) = socket.local_addr()? else { unreachable!() };
            addresses.push(address);
            responders.spawn(reply_once(socket, ip, port));
        }
        let pair = Uuid::new_v4();
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            observe(Exchange::fixture(pair), stream::iter(addresses), Default::default()),
        ).await?;
        assert_eq!(result.err().context("unusable replies succeeded")?.to_string(), "no usable observed endpoint");
        while let Some(done) = responders.join_next().await { done??; }
        let summary = exported_initial_survey(pair)?;
        assert_eq!(summary["destinations_attempted"], 3);
        assert_eq!(summary["responses_accepted"], 0);

        // An immediate unusable reply does not start the usable-reply grace prematurely.
        let bad = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let delayed = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let (SocketAddr::V4(bad_addr), SocketAddr::V4(delayed_addr)) = (bad.local_addr()?, delayed.local_addr()?) else {
            unreachable!()
        };
        let pair = Uuid::new_v4();
        // Three lost requests delay the usable reply until rtc-stun's 1800 ms attempt (> SURVEY_REPLY_GRACE).
        let ((_, observation, retained), (), _) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::try_join!(
                observe(Exchange::fixture(pair), stream::iter([bad_addr, delayed_addr]), Default::default()),
                reply_once(bad, Ipv4Addr::new(10, 0, 0, 1), 42000),
                reply_after_retries(delayed, 42000, 3),
            )
        }).await??;
        assert!(matches!(observation, Observation::Observed { address, port: 42000 } if address == public));
        assert!(retained.is_some());
        let summary = exported_initial_survey(pair)?;
        assert_eq!(summary["destinations_attempted"], 2);
        assert_eq!(summary["responses_accepted"], 1);

        // An unusable third reply on socket 0 stays out of wider-survey targets and classification.
        let bad_requests = Arc::new(AtomicUsize::new(0));
        let mut addresses = Vec::new();
        let mut destinations = tokio::task::JoinSet::<Result<()>>::new();
        let assigned = Arc::new(std::sync::Mutex::new(HashMap::<(SocketAddr, usize), u16>::new()));
        for destination in 0..3 {
            let socket = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 1 + destination as u8), 0)).await?;
            let SocketAddr::V4(address) = socket.local_addr()? else { unreachable!() };
            addresses.push(address);
            let bad_requests = bad_requests.clone();
            let assigned = assigned.clone();
            destinations.spawn(async move {
                let mut bytes = [0; 1024];
                loop {
                    let (n, asking) = recv_datagram(&socket, &mut bytes).await?;
                    let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
                    request.decode()?;
                    let (ip, port) = if destination == 2 {
                        bad_requests.fetch_add(1, Ordering::SeqCst);
                        (Ipv4Addr::new(10, 0, 0, 1), 42004)
                    } else {
                        let mut map = assigned.lock().unwrap();
                        let next = 42000 + 2 * map.len() as u16;
                        let port = *map.entry((asking, destination)).or_insert(next);
                        (public, port)
                    };
                    let mut response = Message::new();
                    response.build(&[
                        Box::new(BINDING_SUCCESS),
                        Box::new(request.transaction_id),
                        Box::new(XorMappedAddress { ip: ip.into(), port }),
                    ])?;
                    socket.send_to(&response.raw, asking).await?;
                }
            });
        }
        let pair = Uuid::new_v4();
        let (_, observation, _) = tokio::time::timeout(
            Duration::from_secs(4),
            observe(Exchange::fixture(pair), stream::iter(addresses), Default::default()),
        ).await??;
        destinations.shutdown().await;
        assert!(matches!(&observation, Observation::Named { address, observed_ports, windows, meet }
            if *address == public && observed_ports.len() == 2
                && observed_ports.contains(&42000) && observed_ports.contains(&42002)
                && *meet >= 1024 && windows.iter().all(|w| w.first >= 1024)), "{observation:?}");
        assert_eq!(bad_requests.load(Ordering::SeqCst), 1, "wider survey queried an unusable observer");
        assert_eq!(exported_initial_survey(pair)?["responses_accepted"], 2);

        // Unusable replies during the wider survey (private, loopback, port 0, port < 1024) stay out of tell().
        let mut addresses = Vec::new();
        let mut destinations = tokio::task::JoinSet::<Result<()>>::new();
        let state = Arc::new(std::sync::Mutex::new((HashMap::<(SocketAddr, usize), (Ipv4Addr, u16)>::new(), 0usize, 0usize)));
        for destination in 0..3 {
            let socket = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 1 + destination as u8), 0)).await?;
            let SocketAddr::V4(address) = socket.local_addr()? else { unreachable!() };
            addresses.push(address);
            let state = state.clone();
            destinations.spawn(async move {
                let mut bytes = [0; 1024];
                loop {
                    let (n, asking) = recv_datagram(&socket, &mut bytes).await?;
                    let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
                    request.decode()?;
                    let (ip, port) = {
                        let mut guard = state.lock().unwrap();
                        if let Some(&mapped) = guard.0.get(&(asking, destination)) {
                            mapped
                        } else {
                            let seen = guard.1;
                            guard.1 += 1;
                            let mapped = match seen {
                                4 => (Ipv4Addr::new(10, 0, 0, 1), 42008),
                                8 => (Ipv4Addr::LOCALHOST, 42016),
                                12 => (public, 0),
                                16 => (public, 80),
                                _ => {
                                    let port = 42000 + 2 * guard.2 as u16;
                                    guard.2 += 1;
                                    (public, port)
                                }
                            };
                            guard.0.insert((asking, destination), mapped);
                            mapped
                        }
                    };
                    let mut response = Message::new();
                    response.build(&[
                        Box::new(BINDING_SUCCESS),
                        Box::new(request.transaction_id),
                        Box::new(XorMappedAddress { ip: ip.into(), port }),
                    ])?;
                    socket.send_to(&response.raw, asking).await?;
                }
            });
        }
        let (_, observation, _) = tokio::time::timeout(
            Duration::from_secs(4),
            observe(Exchange::fixture(Uuid::new_v4()), stream::iter(addresses), Default::default()),
        ).await??;
        destinations.shutdown().await;
        assert!(matches!(&observation, Observation::Named { address, windows, meet, .. }
            if *address == public && *meet >= 1024 && windows.iter().all(|w| w.first >= 1024)), "{observation:?}");
        Ok(())
    }

    #[tokio::test]
    async fn later_wider_survey_socket_keeps_its_own_observation_window() -> Result<()> {
        let public = Ipv4Addr::new(203, 0, 113, 5);
        let last_socket = usize::from(SURVEY_SOCKETS) - 1;

        // The last socket receives an unusable reply immediately and its first usable reply
        // on rtc-stun's 1800 ms attempt. The other usable reply follows within its grace.
        let sockets = Arc::new(std::sync::Mutex::new(Vec::<SocketAddr>::new()));
        let last_reply = Arc::new(tokio::sync::Notify::new());
        let mut addresses = Vec::new();
        let mut responders = tokio::task::JoinSet::<Result<()>>::new();
        for destination in 0..3 {
            let socket = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 1 + destination as u8), 0)).await?;
            let SocketAddr::V4(address) = socket.local_addr()? else { unreachable!() };
            addresses.push(address);
            let sockets = sockets.clone();
            let last_reply = last_reply.clone();
            responders.spawn(async move {
                let mut requests = HashMap::<SocketAddr, usize>::new();
                let mut bytes = [0; 1024];
                loop {
                    let (n, asking) = recv_datagram(&socket, &mut bytes).await?;
                    let mut request = Message { raw: bytes[..n].to_vec(), ..Default::default() };
                    request.decode()?;
                    let socket_index = {
                        let mut seen = sockets.lock().unwrap();
                        if let Some(pos) = seen.iter().position(|addr| *addr == asking) {
                            pos
                        } else {
                            let pos = seen.len();
                            seen.push(asking);
                            pos
                        }
                    };
                    let received = requests.entry(asking).or_default();
                    *received += 1;
                    let delayed = socket_index == last_socket && destination < 2;
                    let reply_attempt = if delayed { 4 } else { 1 };
                    if *received != reply_attempt {
                        continue;
                    }
                    let ip = if socket_index == last_socket && destination == 2 {
                        Ipv4Addr::LOCALHOST
                    } else {
                        public
                    };
                    let port = 42000 + 2 * (socket_index * 3 + destination) as u16;
                    let mut response = Message::new();
                    response.build(&[
                        Box::new(BINDING_SUCCESS),
                        Box::new(request.transaction_id),
                        Box::new(XorMappedAddress { ip: ip.into(), port }),
                    ])?;
                    if delayed && destination == 1 {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                    socket.send_to(&response.raw, asking).await?;
                    if delayed && destination == 1 {
                        last_reply.notify_one();
                    }
                }
            });
        }
        let pair = Uuid::new_v4();
        let (commands, mut sent) = mpsc::channel(1);
        let (input, mut incoming) = mpsc::channel(1);
        let turn = InTurn::default();
        let exchange = exchange_observations(
            Exchange::fixture(pair), false, stream::iter(addresses), &commands, &mut incoming,
            turn.clone().lock_owned().await, Default::default(),
        );
        let offer = async {
            last_reply.notified().await;
            while exported_initial_survey(pair).is_err() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            // The responder's sample collection is complete. Let its forecast age
            // before the initiator's offer provides a time to project from.
            tokio::time::sleep(Duration::from_secs(3)).await;
            assert!(turn.try_lock().is_err(), "responder released a potentially named turn");
            input.send(UdpSignal::Offer {
                secret: [1; 32],
                observation: Observation::Observed { address: public, port: 43000 },
                profile: None,
            }).await?;
            let Some(UdpSignal::Answer { observation, .. }) = udp(sent.recv().await) else {
                bail!("missing UDP preparation answer");
            };
            Ok::<_, anyhow::Error>(observation)
        };
        let ((survey, _, _), answer) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::try_join!(exchange, offer)
        }).await??;
        responders.shutdown().await;
        assert!(survey.retained.is_some());
        assert!(survey.preparation.turn.is_some());
        assert!(matches!(survey.observation, Observation::Named { .. }));
        let Observation::Named { address, windows, .. } = &answer else {
            bail!("expected Named with delayed last socket, got {answer:?}");
        };
        assert_eq!(*address, public);
        // Both late mappings (42042 and 42044) must inform the next aimed port.
        assert_eq!(windows.first().map(|w| w.first), Some(42046), "{windows:?}");
        // The 360 ms sample of this cursor gives a substantially wider forecast
        // for the actual opening time than it did when collection finished.
        assert!(windows[0].count > 60, "answer used the pre-offer forecast: {windows:?}");
        Ok(())
    }

    #[tokio::test]
    async fn survey_counts_admitted_destinations_rather_than_unusable_resolved_addresses() -> Result<()> {
        let mut servers = Vec::new();
        let mut good = Vec::new();
        for _ in 0..3 {
            let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            good.push(socket.local_addr()?);
            servers.push(socket);
        }
        let unroutable = SocketAddrV4::new(Ipv4Addr::new(192, 0, 2, 99), 3478);
        let cancelled = Arc::new(AtomicUsize::new(0));
        let (release_tx, release_rx) = tokio::sync::watch::channel(false);
        let destinations = resolve_servers(
            fixture_servers(&["zero_port", "broadcast", "unroutable", "one", "two", "three", "stalled"]),
            |server| {
                let good = good.clone();
                let stalled = (server.host == "stalled").then(|| PendingLookup(cancelled.clone()));
                let mut release = release_rx.clone();
                async move {
                    match server.host.as_str() {
                        "zero_port" => Ok(vec![SocketAddr::from(([192, 0, 2, 9], 0))]),
                        "broadcast" => Ok(vec![SocketAddr::from((Ipv4Addr::BROADCAST, server.port))]),
                        "unroutable" => Ok(vec![unroutable.into()]),
                        "stalled" => {
                            let _pending = stalled;
                            std::future::pending::<std::io::Result<Vec<SocketAddr>>>().await
                        }
                        name => {
                            let _ = release.wait_for(|&ready| ready).await;
                            let index = match name {
                                "one" => 0,
                                "two" => 1,
                                _ => 2,
                            };
                            Ok(vec![good[index]])
                        }
                    }
                }
            },
        );
        let mut destinations = Box::pin(destinations);
        // Port-0 and broadcast addresses are filtered before yielding; simulate route rejection on the first yielded IP.
        assert_eq!(destinations.next().await, Some(unroutable));
        assert_eq!(cancelled.load(Ordering::SeqCst), 0);
        release_tx.send(true)?;

        let pair = Uuid::new_v4();
        let mut responders = tokio::task::JoinSet::new();
        for server in servers {
            responders.spawn(reply_with_mapping(server, 42000));
        }
        let (_, observation, retained) = tokio::time::timeout(
            Duration::from_secs(4),
            observe(Exchange::fixture(pair), destinations, Default::default()),
        ).await??;
        while let Some(done) = responders.join_next().await { done??; }
        assert!(matches!(observation, Observation::Stable { address, port: 42000 } if address == Ipv4Addr::new(203, 0, 113, 5)));
        assert!(retained.is_some());
        assert_eq!(cancelled.load(Ordering::SeqCst), 1, "bindings did not cancel unused lookup after admitting three destinations");
        let summary = exported_initial_survey(pair)?;
        assert_eq!(summary["destinations_attempted"], 3);
        assert_eq!(summary["responses_accepted"], 3);
        Ok(())
    }

    #[tokio::test]
    async fn rfc5780_dual_port_survey_detects_adm_and_adf() -> Result<()> {
        let public = Ipv4Addr::new(203, 0, 113, 5);
        let alt_port_sock = Arc::new(UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 1), 0)).await?);
        let SocketAddr::V4(alt_local) = alt_port_sock.local_addr()? else { unreachable!() };
        // Advertise OTHER-ADDRESS on an unasked IP + alternate port (RFC 5780 server shape).
        // Under simulated ADF, change-port replies from 127.0.0.1:alt_port succeed while
        // change-IP+port replies from 127.0.0.4:alt_port are dropped.
        let advertised_elsewhere = SocketAddrV4::new(Ipv4Addr::new(127, 0, 0, 4), alt_local.port());
        let mappings = Arc::new(std::sync::Mutex::new((HashMap::<(SocketAddr, Ipv4Addr), u16>::new(), 0u16)));
        let alloc_port = move |asking: SocketAddr, server_ip: Ipv4Addr| -> u16 {
            let mut guard = mappings.lock().unwrap();
            if let Some(&port) = guard.0.get(&(asking, server_ip)) {
                return port;
            }
            let port = 42_000 + 2 * guard.1;
            guard.1 += 1;
            guard.0.insert((asking, server_ip), port);
            port
        };

        let mut servers = Vec::new();
        let mut tasks = tokio::task::JoinSet::<Result<()>>::new();
        for index in 0..3u8 {
            let ip = Ipv4Addr::new(127, 0, 0, 1 + index);
            let sock = UdpSocket::bind((ip, 0)).await?;
            let SocketAddr::V4(addr) = sock.local_addr()? else { unreachable!() };
            servers.push(addr);
            let alt_reply = alt_port_sock.clone();
            let alloc = alloc_port.clone();
            tasks.spawn(async move {
                let mut buf = [0u8; 1024];
                loop {
                    let (n, asking) = recv_datagram(&sock, &mut buf).await?;
                    let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                    let mapped = SocketAddrV4::new(public, alloc(asking, ip));
                    if asked.from_other_address {
                        // Simulated ADF drops packets coming from another IP.
                        continue;
                    } else if asked.from_other_port {
                        if index == 0 {
                            let reply = piik_nat::stun::success(asked.transaction, mapped, None);
                            alt_reply.send_to(&reply, asking).await?;
                        }
                    } else {
                        let elsewhere = (index == 0).then_some(advertised_elsewhere);
                        let reply = piik_nat::stun::success(asked.transaction, mapped, elsewhere);
                        sock.send_to(&reply, asking).await?;
                    }
                }
            });
        }
        {
            let alt_sock = alt_port_sock.clone();
            let alloc = alloc_port.clone();
            tasks.spawn(async move {
                let mut buf = [0u8; 1024];
                loop {
                    let (n, asking) = recv_datagram(&alt_sock, &mut buf).await?;
                    let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                    // ADM reuses the same external port for (asking, 127.0.0.1) regardless of server port.
                    let mapped = SocketAddrV4::new(public, alloc(asking, Ipv4Addr::new(127, 0, 0, 1)));
                    let reply = piik_nat::stun::success(asked.transaction, mapped, None);
                    alt_sock.send_to(&reply, asking).await?;
                }
            });
        }

        let (_, reading, retained) = tokio::time::timeout(
            Duration::from_secs(4),
            observe_survey(Exchange::fixture(Uuid::new_v4()), stream::iter(servers), Default::default()),
        )
        .await??;
        tasks.shutdown().await;
        assert!(retained.is_some());
        let (observation, profile) = reading.classify_with_profile();
        assert!(matches!(observation, Observation::Named { .. }), "{observation:?}");
        let profile = profile.context("missing 3.1 NAT profile")?;
        assert!(profile.valid());
        assert_eq!(profile.granularity, UdpGranularity::AddressDependent);
        assert_eq!(profile.filtering, UdpFiltering::AddressDependent);
        assert!(!profile.cursors.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn survey_reports_unknown_filtering_without_other_address_or_when_change_request_is_ignored() -> Result<()> {
        let public = Ipv4Addr::new(198, 51, 100, 44);
        // Case A: STUN servers advertise NO OTHER-ADDRESS -> Filtering::Unknown.
        {
            let mut servers = Vec::new();
            let mut tasks = tokio::task::JoinSet::<Result<()>>::new();
            for index in 0..2u8 {
                let ip = Ipv4Addr::new(127, 0, 0, 1 + index);
                let sock = UdpSocket::bind((ip, 0)).await?;
                let SocketAddr::V4(addr) = sock.local_addr()? else { unreachable!() };
                servers.push(addr);
                tasks.spawn(async move {
                    let mut buf = [0u8; 512];
                    loop {
                        let (n, asking) = recv_datagram(&sock, &mut buf).await?;
                        let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                        let mapped = SocketAddrV4::new(public, 41_000);
                        let reply = piik_nat::stun::success(asked.transaction, mapped, None);
                        sock.send_to(&reply, asking).await?;
                    }
                });
            }
            let (_, reading, _) = tokio::time::timeout(
                Duration::from_secs(3),
                observe_survey(Exchange::fixture(Uuid::new_v4()), stream::iter(servers), Default::default()),
            )
            .await??;
            tasks.shutdown().await;
            let (_, profile) = reading.classify_with_profile();
            let profile = profile.context("missing NAT profile without OTHER-ADDRESS")?;
            assert_eq!(profile.filtering, UdpFiltering::Unknown);
        }

        // Case B: Server advertises OTHER-ADDRESS, but ignores CHANGE-REQUEST and replies from the
        // exact same (server.ip(), server.port()) -> must report Unknown (NOT APDF).
        {
            let alt_port_sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let SocketAddr::V4(alt_local) = alt_port_sock.local_addr()? else { unreachable!() };
            let advertised_elsewhere = SocketAddrV4::new(Ipv4Addr::new(127, 0, 0, 4), alt_local.port());
            let mut servers = Vec::new();
            let mut tasks = tokio::task::JoinSet::<Result<()>>::new();
            for index in 0..2u8 {
                let ip = Ipv4Addr::new(127, 0, 0, 1 + index);
                let sock = UdpSocket::bind((ip, 0)).await?;
                let SocketAddr::V4(addr) = sock.local_addr()? else { unreachable!() };
                servers.push(addr);
                tasks.spawn(async move {
                    let mut buf = [0u8; 512];
                    loop {
                        let (n, asking) = recv_datagram(&sock, &mut buf).await?;
                        let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                        // Deliberately ignore CHANGE-REQUEST and reply from the same socket.
                        let mapped = SocketAddrV4::new(public, 41_000);
                        let elsewhere = (index == 0 && !asked.from_other_port && !asked.from_other_address)
                            .then_some(advertised_elsewhere);
                        let reply = piik_nat::stun::success(asked.transaction, mapped, elsewhere);
                        sock.send_to(&reply, asking).await?;
                    }
                });
            }
            tasks.spawn(async move {
                let mut buf = [0u8; 512];
                loop {
                    let (n, asking) = recv_datagram(&alt_port_sock, &mut buf).await?;
                    let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                    let mapped = SocketAddrV4::new(public, 41_000);
                    let reply = piik_nat::stun::success(asked.transaction, mapped, None);
                    alt_port_sock.send_to(&reply, asking).await?;
                }
            });
            let (_, reading, _) = tokio::time::timeout(
                Duration::from_secs(3),
                observe_survey(Exchange::fixture(Uuid::new_v4()), stream::iter(servers), Default::default()),
            )
            .await??;
            tasks.shutdown().await;
            let (_, profile) = reading.classify_with_profile();
            let profile = profile.context("missing NAT profile for same-endpoint reply")?;
            assert_eq!(
                profile.filtering,
                UdpFiltering::Unknown,
                "same-endpoint reply ignoring CHANGE-REQUEST must stay Unknown, not APDF"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn apdm_four_distinct_ports_with_alt_port_probe_caps_wire_observed_ports_and_plans_cleanly() -> Result<()> {
        use std::sync::atomic::{AtomicU16, Ordering};

        let public = Ipv4Addr::new(203, 0, 113, 44);
        let alt_port_sock = Arc::new(UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 1), 0)).await?);
        let SocketAddr::V4(alt_local) = alt_port_sock.local_addr()? else { unreachable!() };
        let advertised_elsewhere = SocketAddrV4::new(Ipv4Addr::new(127, 0, 0, 4), alt_local.port());
        let counter = Arc::new(AtomicU16::new(42_000));
        let mut servers = Vec::new();
        let mut tasks = tokio::task::JoinSet::<Result<()>>::new();
        // 3 distinct primary STUN servers + 4th alt-port observer all returning distinct APDM ports.
        for index in 0..3u8 {
            let ip = Ipv4Addr::new(127, 0, 0, 1 + index);
            let sock = UdpSocket::bind((ip, 0)).await?;
            let SocketAddr::V4(addr) = sock.local_addr()? else { unreachable!() };
            servers.push(addr);
            let counter = Arc::clone(&counter);
            let alt = Arc::clone(&alt_port_sock);
            tasks.spawn(async move {
                let mut buf = [0u8; 512];
                loop {
                    let (n, asking) = recv_datagram(&sock, &mut buf).await?;
                    let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                    if asked.from_other_address {
                        continue;
                    }
                    if asked.from_other_port {
                        let mapped = SocketAddrV4::new(public, counter.fetch_add(1, Ordering::Relaxed));
                        let reply = piik_nat::stun::success(asked.transaction, mapped, Some(advertised_elsewhere));
                        alt.send_to(&reply, asking).await?;
                        continue;
                    }
                    let mapped = SocketAddrV4::new(public, counter.fetch_add(1, Ordering::Relaxed));
                    let elsewhere = (index == 0).then_some(advertised_elsewhere);
                    let reply = piik_nat::stun::success(asked.transaction, mapped, elsewhere);
                    sock.send_to(&reply, asking).await?;
                }
            });
        }
        {
            let counter = Arc::clone(&counter);
            let alt = Arc::clone(&alt_port_sock);
            tasks.spawn(async move {
                let mut buf = [0u8; 512];
                loop {
                    let (n, asking) = recv_datagram(&alt, &mut buf).await?;
                    let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                    // Distinct 4th port for the same-IP alt-port probe (proves APDM).
                    let mapped = SocketAddrV4::new(public, counter.fetch_add(1, Ordering::Relaxed));
                    let reply = piik_nat::stun::success(asked.transaction, mapped, None);
                    alt.send_to(&reply, asking).await?;
                }
            });
        }

        let (local, reading, retained) = tokio::time::timeout(
            Duration::from_secs(4),
            observe_survey(Exchange::fixture(Uuid::new_v4()), stream::iter(servers), Default::default()),
        )
        .await??;
        tasks.shutdown().await;
        let (observation, profile) = reading.classify_with_profile();
        assert!(observation.valid(), "APDM 4-port survey produced invalid observation: {observation:?}");
        let observed_ports = match &observation {
            Observation::Named { observed_ports, .. } | Observation::Irregular { observed_ports, .. } => observed_ports,
            other => bail!("expected Named or Irregular APDM observation, got {other:?}"),
        };
        assert_eq!(observed_ports.len(), Observation::SURVEY_DESTINATIONS);
        let profile = profile.context("missing 3.1 APDM NAT profile")?;
        assert!(profile.valid());
        assert_eq!(profile.granularity, UdpGranularity::AddressAndPortDependent);

        // Survey::probe_plan must accept the capped observation without bailing.
        let mut survey = Survey {
            preparation: Preparation::new(Exchange::fixture(Uuid::new_v4()), [1; 32], local, Instant::now() + PHASE_BOUND)?,
            initiator: true,
            observation,
            profile: Some(profile),
            model: None,
            retained,
            began: Instant::now(),
            answer_sent: None,
            answered_stun: None,
        };
        let remote_obs = Observation::Stable { address: Ipv4Addr::new(198, 51, 100, 9), port: 45_000 };
        let remote_prof = UdpNatProfile {
            granularity: UdpGranularity::EndpointIndependent,
            filtering: UdpFiltering::AddressDependent,
            block: None,
            cursors: Vec::new(),
            lead_ms: 0,
        };
        let _plan = survey.probe_plan(&remote_obs, Some(&remote_prof))?;
        Ok(())
    }

    #[tokio::test]
    async fn single_observer_ip_observed_is_not_promoted_to_proven_endpoint_independent() -> Result<()> {
        let public = Ipv4Addr::new(203, 0, 113, 55);
        let main_sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let alt_sock = Arc::new(UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?);
        let SocketAddr::V4(main_addr) = main_sock.local_addr()? else { unreachable!() };
        let SocketAddr::V4(alt_addr) = alt_sock.local_addr()? else { unreachable!() };
        let advertised_elsewhere = SocketAddrV4::new(Ipv4Addr::new(127, 0, 0, 4), alt_addr.port());
        let mut tasks = tokio::task::JoinSet::<Result<()>>::new();
        {
            let alt = Arc::clone(&alt_sock);
            tasks.spawn(async move {
                let mut buf = [0u8; 512];
                loop {
                    let (n, asking) = recv_datagram(&main_sock, &mut buf).await?;
                    let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                    if asked.from_other_address {
                        continue;
                    }
                    let mapped = SocketAddrV4::new(public, 41_000);
                    let reply = piik_nat::stun::success(asked.transaction, mapped, Some(advertised_elsewhere));
                    if asked.from_other_port {
                        alt.send_to(&reply, asking).await?;
                    } else {
                        main_sock.send_to(&reply, asking).await?;
                    }
                }
            });
        }
        {
            let alt = Arc::clone(&alt_sock);
            tasks.spawn(async move {
                let mut buf = [0u8; 512];
                loop {
                    let (n, asking) = recv_datagram(&alt, &mut buf).await?;
                    let Some(asked) = piik_nat::stun::asked(&buf[..n]) else { continue };
                    // Under ADM, same observer IP alt-port returns the SAME port 41_000.
                    let mapped = SocketAddrV4::new(public, 41_000);
                    let reply = piik_nat::stun::success(asked.transaction, mapped, None);
                    alt.send_to(&reply, asking).await?;
                }
            });
        }

        let (local, reading, retained) = tokio::time::timeout(
            Duration::from_secs(3),
            observe_survey(Exchange::fixture(Uuid::new_v4()), stream::iter([main_addr]), Default::default()),
        )
        .await??;
        tasks.shutdown().await;
        let (observation, profile) = reading.classify_with_profile();
        assert!(matches!(observation, Observation::Observed { address, port: 41_000 } if address == public));
        let profile = profile.context("missing NAT profile for single-IP Observed")?;
        assert_eq!(
            profile.granularity,
            UdpGranularity::Unknown,
            "single observer IP must NOT be promoted to proven EndpointIndependent"
        );
        assert_eq!(profile.filtering, UdpFiltering::AddressDependent);
        assert!(
            reconstruct_profile(&observation, &profile).is_none(),
            "Observation::Observed must NOT reconstruct into a proven Point profile for hyperplan"
        );

        // Against an APDM+APDF Irregular peer, probe_plan must NOT choose PrimeAndAccept
        // (falls back cleanly to 3.0 ProbePlan::new conservative exchange).
        let mut survey = Survey {
            preparation: Preparation::new(Exchange::fixture(Uuid::new_v4()), [2; 32], local, Instant::now() + PHASE_BOUND)?,
            initiator: true,
            observation,
            profile: Some(profile),
            model: None,
            retained,
            began: Instant::now(),
            answer_sent: None,
            answered_stun: Some(main_addr),
        };
        let remote_irreg = Observation::Irregular {
            address: Ipv4Addr::new(198, 51, 100, 88),
            observed_ports: vec![20_010, 20_240],
        };
        let remote_prof = UdpNatProfile {
            granularity: UdpGranularity::AddressAndPortDependent,
            filtering: UdpFiltering::AddressAndPortDependent,
            block: None,
            cursors: Vec::new(),
            lead_ms: 0,
        };
        let plan = survey.probe_plan(&remote_irreg, Some(&remote_prof))?;
        assert!(
            !matches!(plan.mode, CheckMode::PrimeAndAccept),
            "single-IP Observed must NOT arm PrimeAndAccept"
        );
        assert!(matches!(plan.mode, CheckMode::Search));
        Ok(())
    }

    #[tokio::test]
    async fn hyperpunch_block_collide_and_prime_and_accept_complete_with_matching_tuples() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let pub_a = Ipv4Addr::new(203, 0, 113, 10);
        let pub_b = Ipv4Addr::new(198, 51, 100, 20);
        let forward = |mut events: mpsc::Receiver<NativeEvent>, to_peer: mpsc::Sender<UdpSignal>| {
            tokio::spawn(async move {
                while let Some(signal) = udp(events.recv().await) {
                    if to_peer.send(signal).await.is_err() {
                        break;
                    }
                }
            })
        };

        // 1. PrimeAndAccept (Point+ADF) x Send (APDM+APDF Random)
        {
            let pair = Uuid::new_v4();
            let secret = [42; 32];
            let expires = Instant::now() + PHASE_BOUND;
            let sock_a = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let sock_b_stale = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let port_a = sock_a.local_addr()?.port();
            let port_b_stale = sock_b_stale.local_addr()?.port();
            let obs_a = Observation::Stable { address: pub_a, port: port_a };
            let prof_a = UdpNatProfile {
                granularity: UdpGranularity::EndpointIndependent,
                filtering: UdpFiltering::AddressDependent,
                block: None,
                cursors: Vec::new(),
                lead_ms: 0,
            };
            let obs_b = Observation::Irregular { address: pub_b, observed_ports: vec![port_b_stale] };
            let prof_b = UdpNatProfile {
                granularity: UdpGranularity::AddressAndPortDependent,
                filtering: UdpFiltering::AddressAndPortDependent,
                block: None,
                cursors: Vec::new(),
                lead_ms: 0,
            };
            let mut survey_a = Survey {
                preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
                initiator: true,
                observation: obs_a.clone(),
                profile: Some(prof_a.clone()),
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: Some(sock_a),
            };
            let mut survey_b = Survey {
                preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
                initiator: false,
                observation: obs_b.clone(),
                profile: Some(prof_b.clone()),
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: Some(sock_b_stale),
            };
            let mut plan_a = survey_a.probe_plan(&obs_b, Some(&prof_b))?;
            let mut plan_b = survey_b.probe_plan(&obs_a, Some(&prof_a))?;
            assert!(matches!(plan_a.mode, CheckMode::PrimeAndAccept));
            assert!(matches!(plan_b.mode, CheckMode::Directed { fresh_sockets: 1, await_ready: true }));
            assert!(survey_a.retained.is_some());
            assert!(survey_b.retained.is_none());
            plan_a.set_loopback();
            plan_b.set_loopback();

            let (tx_a, rx_a) = mpsc::channel(4);
            let (tx_b, rx_b) = mpsc::channel(4);
            let (in_a, mut msgs_a) = mpsc::channel(4);
            let (in_b, mut msgs_b) = mpsc::channel(4);
            let fwd_ab = forward(rx_a, in_b);
            let fwd_ba = forward(rx_b, in_a);
            let (prep_a, prep_b) = tokio::time::timeout(
                Duration::from_secs(3),
                async {
                    tokio::try_join!(
                        survey_a.check_plan(plan_a, &tx_a, &mut msgs_a),
                        survey_b.check_plan(plan_b, &tx_b, &mut msgs_b),
                    )
                },
            )
            .await??;
            fwd_ab.abort();
            fwd_ba.abort();
            assert!(prep_a.checks.ready_sent && !prep_a.checks.ready_received && prep_a.checks.authenticated_reply);
            assert!(prep_b.checks.ready_received && !prep_b.checks.ready_sent && prep_b.checks.authenticated_reply);
            let (win_a, rem_a) = prep_a.commit()?;
            let (win_b, rem_b) = prep_b.commit()?;
            assert_eq!(win_a.local_addr()?, SocketAddr::V4(rem_b));
            assert_eq!(win_b.local_addr()?, SocketAddr::V4(rem_a));
            assert_eq!(win_a.local_addr()?.port(), port_a);
            assert_ne!(win_b.local_addr()?.port(), port_b_stale);
            win_a.set_nonblocking(true)?;
            win_b.set_nonblocking(true)?;
            let (u_a, u_b) = (UdpSocket::from_std(win_a)?, UdpSocket::from_std(win_b)?);
            u_a.send_to(b"prime-ok", rem_a).await?;
            let mut buf = [0u8; 32];
            let (n, from) = tokio::time::timeout(Duration::from_secs(1), u_b.recv_from(&mut buf)).await??;
            assert_eq!(&buf[..n], b"prime-ok");
            assert_eq!(from, SocketAddr::V4(rem_b));
        }

        // 2. BlockCollide (PBA x PBA)
        {
            async fn bind_block_sockets(count: usize, start_base: u16) -> Result<(Vec<UdpSocket>, u16, u16)> {
                for base in (start_base..60_000).step_by(64) {
                    let mut bound = Vec::with_capacity(count);
                    for port in base..base + 16 {
                        if let Ok(sock) = UdpSocket::bind((Ipv4Addr::LOCALHOST, port)).await {
                            bound.push(sock);
                            if bound.len() == count {
                                return Ok((bound, base, base + 15));
                            }
                        }
                    }
                }
                bail!("could not bind {count} localhost sockets inside a 16-port block")
            }

            let pair = Uuid::new_v4();
            let secret = [43; 32];
            let expires = Instant::now() + PHASE_BOUND;
            let (socks_a, low_a, high_a) = bind_block_sockets(2, 28_000).await?;
            let (socks_b, low_b, high_b) = bind_block_sockets(2, 29_000).await?;
            let ports_a: Vec<u16> = socks_a.iter().map(|s| s.local_addr().unwrap().port()).collect();
            let ports_b: Vec<u16> = socks_b.iter().map(|s| s.local_addr().unwrap().port()).collect();
            let obs_a = Observation::Irregular { address: pub_a, observed_ports: ports_a.clone() };
            let prof_a = UdpNatProfile {
                granularity: UdpGranularity::AddressAndPortDependent,
                filtering: UdpFiltering::AddressAndPortDependent,
                block: Some(UdpPortBlock {
                    observed_low: *ports_a.iter().min().unwrap(),
                    observed_high: *ports_a.iter().max().unwrap(),
                    low: low_a,
                    high: high_a,
                }),
                cursors: Vec::new(),
                lead_ms: 0,
            };
            let obs_b = Observation::Irregular { address: pub_b, observed_ports: ports_b.clone() };
            let prof_b = UdpNatProfile {
                granularity: UdpGranularity::AddressAndPortDependent,
                filtering: UdpFiltering::AddressAndPortDependent,
                block: Some(UdpPortBlock {
                    observed_low: *ports_b.iter().min().unwrap(),
                    observed_high: *ports_b.iter().max().unwrap(),
                    low: low_b,
                    high: high_b,
                }),
                cursors: Vec::new(),
                lead_ms: 0,
            };
            let in_turn = InTurn::default();
            let mut survey_a = Survey {
                preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
                initiator: true,
                observation: obs_a.clone(),
                profile: Some(prof_a.clone()),
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: Some(UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?),
            };
            survey_a.preparation.turn = Some(in_turn.clone().try_lock_owned()?);
            let mut survey_b = Survey {
                preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
                initiator: false,
                observation: obs_b.clone(),
                profile: Some(prof_b.clone()),
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: Some(UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?),
            };
            let mut plan_a = survey_a.probe_plan(&obs_b, Some(&prof_b))?;
            let mut plan_b = survey_b.probe_plan(&obs_a, Some(&prof_a))?;
            assert!(in_turn.try_lock().is_ok(), "non-Named BlockCollide held runtime turn");
            assert!(matches!(plan_a.mode, CheckMode::BlockCollide { sockets: 2, controlling: true, .. }));
            assert!(matches!(plan_b.mode, CheckMode::BlockCollide { sockets: 2, controlling: false, .. }));
            plan_a.set_loopback();
            plan_b.set_loopback();

            let mut queue_a = VecDeque::from(socks_a);
            let mut queue_b = VecDeque::from(socks_b);
            let (tx_a, rx_a) = mpsc::channel(4);
            let (tx_b, rx_b) = mpsc::channel(4);
            let (in_a, mut msgs_a) = mpsc::channel(4);
            let (in_b, mut msgs_b) = mpsc::channel(4);
            let fwd_ab = forward(rx_a, in_b);
            let fwd_ba = forward(rx_b, in_a);
            let (prep_a, prep_b) = tokio::time::timeout(
                Duration::from_secs(4),
                async {
                    tokio::try_join!(
                        survey_a.check_plan_with_bind(plan_a, &tx_a, &mut msgs_a, move || {
                            std::future::ready(queue_a.pop_front().ok_or_else(|| std::io::Error::other("no socket")))
                        }),
                        survey_b.check_plan_with_bind(plan_b, &tx_b, &mut msgs_b, move || {
                            std::future::ready(queue_b.pop_front().ok_or_else(|| std::io::Error::other("no socket")))
                        }),
                    )
                },
            )
            .await??;
            fwd_ab.abort();
            fwd_ba.abort();
            for checks in [prep_a.checks, prep_b.checks] {
                assert!(checks.ready_sent && checks.ready_received && checks.authenticated_reply);
                assert_eq!(checks.peer_complete, Some(true));
            }
            let (win_a, rem_a) = prep_a.commit()?;
            let (win_b, rem_b) = prep_b.commit()?;
            assert_eq!(win_a.local_addr()?, SocketAddr::V4(rem_b));
            assert_eq!(win_b.local_addr()?, SocketAddr::V4(rem_a));
            win_a.set_nonblocking(true)?;
            win_b.set_nonblocking(true)?;
            let (u_a, u_b) = (UdpSocket::from_std(win_a)?, UdpSocket::from_std(win_b)?);
            u_a.send_to(b"collide-ok", rem_a).await?;
            let mut buf = [0u8; 32];
            let (n, from) = tokio::time::timeout(Duration::from_secs(1), u_b.recv_from(&mut buf)).await??;
            assert_eq!(&buf[..n], b"collide-ok");
            assert_eq!(from, SocketAddr::V4(rem_b));
            drop((u_a, u_b));
            assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS);
        }
        Ok(())
    }

    #[tokio::test]
    async fn hyperpunch_falls_back_to_v3_0_when_peer_omits_profile() -> Result<()> {
        let pub_a = Ipv4Addr::new(203, 0, 113, 30);
        let pub_b = Ipv4Addr::new(198, 51, 100, 40);
        let pair = Uuid::new_v4();
        let expires = Instant::now() + PHASE_BOUND;

        // 3.1 Point+ADF vs 3.0 Irregular (profile: None) must fall back to 3.0 Search, not PrimeAndAccept.
        let mut survey = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), [11; 32], Ipv4Addr::LOCALHOST, expires)?,
            initiator: true,
            observation: Observation::Stable { address: pub_a, port: 42_000 },
            profile: Some(UdpNatProfile {
                granularity: UdpGranularity::EndpointIndependent,
                filtering: UdpFiltering::AddressDependent,
                block: None,
                cursors: Vec::new(),
                lead_ms: 0,
            }),
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: Some(UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?),
        };
        let remote_irreg = Observation::Irregular { address: pub_b, observed_ports: vec![43_000] };
        let plan = survey.probe_plan(&remote_irreg, None)?;
        assert!(matches!(plan.mode, CheckMode::Search));
        assert_eq!(plan.targets.len(), RANDOM_TARGETS);

        // 3.1 PBA Block vs 3.0 Irregular (profile: None) must fall back to 3.0 measured endpoints, not BlockCollide.
        let mut block_survey = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), [12; 32], Ipv4Addr::LOCALHOST, expires)?,
            initiator: true,
            observation: Observation::Irregular { address: pub_a, observed_ports: vec![20_010, 20_100] },
            profile: Some(UdpNatProfile {
                granularity: UdpGranularity::AddressAndPortDependent,
                filtering: UdpFiltering::AddressAndPortDependent,
                block: Some(UdpPortBlock {
                    observed_low: 20_010,
                    observed_high: 20_100,
                    low: 20_000,
                    high: 20_255,
                }),
                cursors: Vec::new(),
                lead_ms: 0,
            }),
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: Some(UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?),
        };
        let plan = block_survey.probe_plan(&remote_irreg, None)?;
        assert!(matches!(plan.mode, CheckMode::Directed { fresh_sockets: 1, await_ready: false }));
        assert_eq!(plan.targets, remote_irreg.observed_endpoints());
        assert!(block_survey.retained.is_some());

        // End-to-end exchange_observations + check between a 3.1 initiator and a 3.0 responder (profile: None).
        let stun = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(stun_addr) = stun.local_addr()? else { unreachable!() };
        let peer_sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(peer_addr) = peer_sock.local_addr()? else { unreachable!() };
        let (tx_a, mut rx_a) = mpsc::channel(4);
        let (in_a, mut msgs_a) = mpsc::channel(4);
        let exchange = exchange_observations(
            Exchange::fixture(pair),
            true,
            stream::iter([stun_addr]),
            &tx_a,
            &mut msgs_a,
            InTurn::default().lock_owned().await,
            Default::default(),
        );
        let responder_signal = async {
            let Some(UdpSignal::Offer { secret, observation, profile }) = udp(rx_a.recv().await) else {
                bail!("missing 3.1 offer");
            };
            assert!(profile.is_some(), "3.1 initiator omitted NAT profile");
            assert!(matches!(observation, Observation::Observed { .. }));
            // 3.0 responder strips profile (replies with profile: None).
            in_a.send(UdpSignal::Answer {
                observation: Observation::Stable { address: pub_b, port: peer_addr.port() },
                profile: None,
            })
            .await?;
            Ok::<_, anyhow::Error>(secret)
        };
        let ((mut survey_a, remote_obs, remote_prof), secret, client_a) = tokio::try_join!(
            exchange,
            responder_signal,
            reply_with_mapping(stun, 42_000),
        )?;
        assert!(remote_prof.is_none());
        let mut plan_a = survey_a.probe_plan(&remote_obs, remote_prof.as_ref())?;
        assert!(matches!(plan_a.mode, CheckMode::Directed { fresh_sockets: 1, await_ready: false }));
        plan_a.set_loopback();
        let peer_obs = Observation::Stable { address: pub_a, port: client_a.port() };
        let mut survey_b = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, Instant::now() + PHASE_BOUND)?,
            initiator: false,
            observation: remote_obs,
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: Some(peer_sock),
        };
        let mut plan_b = survey_b.probe_plan(&peer_obs, None)?;
        plan_b.set_loopback();
        let (tx_b, mut rx_b) = mpsc::channel(4);
        let (in_b, mut msgs_b) = mpsc::channel(4);
        let fwd_ab = tokio::spawn(async move {
            while let Some(s) = udp(rx_a.recv().await) {
                if in_b.send(s).await.is_err() { break; }
            }
        });
        let fwd_ba = tokio::spawn(async move {
            while let Some(s) = udp(rx_b.recv().await) {
                if in_a.send(s).await.is_err() { break; }
            }
        });
        let (prep_a, prep_b) = tokio::time::timeout(
            Duration::from_secs(3),
            async {
                tokio::try_join!(
                    survey_a.check_plan(plan_a, &tx_a, &mut msgs_a),
                    survey_b.check_plan(plan_b, &tx_b, &mut msgs_b),
                )
            },
        )
        .await??;
        fwd_ab.abort();
        fwd_ba.abort();
        let (win_a, rem_a) = prep_a.commit()?;
        let (win_b, rem_b) = prep_b.commit()?;
        assert_eq!(win_a.local_addr()?, SocketAddr::V4(rem_b));
        assert_eq!(win_b.local_addr()?, SocketAddr::V4(rem_a));
        Ok(())
    }

    async fn bind_contiguous_sockets(count: usize, start_base: u16) -> Result<(Vec<UdpSocket>, u16)> {
        for base in (start_base..60_000).step_by(64) {
            let mut bound = Vec::with_capacity(count);
            for offset in 0..count as u16 {
                match UdpSocket::bind((Ipv4Addr::LOCALHOST, base + offset)).await {
                    Ok(sock) => bound.push(sock),
                    Err(_) => {
                        bound.clear();
                        break;
                    }
                }
            }
            if bound.len() == count {
                return Ok((bound, base));
            }
        }
        bail!("could not bind {count} contiguous localhost sockets")
    }

    #[tokio::test]
    async fn hyperpunch_synced_meet_reanchors_busy_cursors_and_opens_simultaneously() -> Result<()> {
        let pub_a = Ipv4Addr::new(203, 0, 113, 60);
        let pub_b = Ipv4Addr::new(198, 51, 100, 70);
        let (socks_a, first_a) = bind_contiguous_sockets(usize::from(MEET_SOCKETS), 31_000).await?;
        let (socks_b, first_b) = bind_contiguous_sockets(usize::from(MEET_SOCKETS), 33_000).await?;
        let anchor_a = first_a - 1;
        let anchor_b = first_b - 1;
        let stale_a = anchor_a - 500;
        let stale_b = anchor_b - 500;

        let make_named = |address: Ipv4Addr, stale: u16| {
            let obs = Observation::Named {
                address,
                observed_ports: vec![stale - 10],
                windows: vec![UdpWindow { first: stale + 1, step: 1, count: 32 }],
                meet: stale + 16,
            };
            let prof = UdpNatProfile {
                granularity: UdpGranularity::AddressAndPortDependent,
                filtering: UdpFiltering::AddressAndPortDependent,
                block: None,
                cursors: vec![UdpCursor {
                    last: stale,
                    at_ms: 500,
                    step: 1,
                    landings: 8,
                    foreign: 30,
                    watched_ms: 500,
                }],
                lead_ms: 800,
            };
            (obs, prof)
        };
        let (obs_a, prof_a) = make_named(pub_a, stale_a);
        let (obs_b, prof_b) = make_named(pub_b, stale_b);

        // Mock STUN responders for fast re-anchor probes; A adds 30 ms to prove probe_ms subtraction.
        let stun_a = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let stun_b = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(stun_a_addr) = stun_a.local_addr()? else { unreachable!() };
        let SocketAddr::V4(stun_b_addr) = stun_b.local_addr()? else { unreachable!() };
        let serve_reanchor = |sock: UdpSocket, mapped: SocketAddrV4, delay_ms: u64| {
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                let (n, peer) = recv_datagram(&sock, &mut buf).await?;
                let asked = piik_nat::stun::asked(&buf[..n]).context("invalid STUN probe")?;
                if delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                }
                let reply = piik_nat::stun::success(asked.transaction, mapped, None);
                sock.send_to(&reply, peer).await?;
                Ok::<_, anyhow::Error>(())
            })
        };
        let stun_task_a = serve_reanchor(stun_a, SocketAddrV4::new(pub_a, anchor_a), 30);
        let stun_task_b = serve_reanchor(stun_b, SocketAddrV4::new(pub_b, anchor_b), 0);

        let pair = Uuid::new_v4();
        let secret = [88; 32];
        let expires = Instant::now() + PHASE_BOUND;
        let mut survey_a = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
            initiator: true,
            observation: obs_a.clone(),
            profile: Some(prof_a.clone()),
            model: None,
            began: Instant::now() - Duration::from_millis(700),
            answered_stun: Some(stun_a_addr),
            answer_sent: None,
            retained: Some(UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?),
        };
        let mut survey_b = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
            initiator: false,
            observation: obs_b.clone(),
            profile: Some(prof_b.clone()),
            model: None,
            began: Instant::now() - Duration::from_millis(700),
            answered_stun: Some(stun_b_addr),
            // Simulate 60 ms of signaling flight before Ready arrives (probe_ms ~30 ms is subtracted).
            answer_sent: Some(Instant::now() - Duration::from_millis(60)),
            retained: Some(UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?),
        };
        let mut plan_a = survey_a.probe_plan(&obs_b, Some(&prof_b))?;
        let mut plan_b = survey_b.probe_plan(&obs_a, Some(&prof_a))?;
        assert!(matches!(plan_a.mode, CheckMode::SyncedMeet { .. }));
        assert!(matches!(plan_b.mode, CheckMode::SyncedMeet { .. }));
        plan_a.set_loopback();
        plan_b.set_loopback();

        // A 3.0 peer (profile: None) must skip SyncedMeet completely.
        let mut legacy_survey = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
            initiator: true,
            observation: obs_a.clone(),
            profile: Some(prof_a.clone()),
            model: None,
            began: Instant::now(),
            answered_stun: Some(stun_a_addr),
            answer_sent: None,
            retained: None,
        };
        let legacy_plan = legacy_survey.probe_plan(&obs_b, None)?;
        assert!(matches!(
            legacy_plan.mode,
            CheckMode::Directed { fresh_sockets, await_ready: false } if fresh_sockets == usize::from(MEET_SOCKETS)
        ));

        let (tx_a, mut rx_a) = mpsc::channel(4);
        let (tx_b, mut rx_b) = mpsc::channel(4);
        let (in_a, mut msgs_a) = mpsc::channel(4);
        let (in_b, mut msgs_b) = mpsc::channel(4);
        let observed_ready = Arc::new(std::sync::Mutex::new(None::<(Option<u32>, Option<u32>, Option<u16>)>));
        let observed_sync = Arc::new(std::sync::Mutex::new(None::<(u32, u16)>));
        let cap_ready = observed_ready.clone();
        let cap_sync = observed_sync.clone();
        let fwd_ab = tokio::spawn(async move {
            while let Some(sig) = udp(rx_a.recv().await) {
                if let UdpSignal::Ready { elapsed_ms, probe_ms, anchor, bracket } = &sig {
                    assert!(bracket.is_none());
                    *cap_ready.lock().unwrap() = Some((*elapsed_ms, *probe_ms, *anchor));
                }
                if in_b.send(sig).await.is_err() {
                    break;
                }
            }
        });
        let fwd_ba = tokio::spawn(async move {
            while let Some(sig) = udp(rx_b.recv().await) {
                if let UdpSignal::Sync { rtt_ms, meet_port } = sig {
                    *cap_sync.lock().unwrap() = Some((rtt_ms, meet_port));
                }
                if in_a.send(sig).await.is_err() {
                    break;
                }
            }
        });

        let mut queue_a = VecDeque::from(socks_a);
        let mut queue_b = VecDeque::from(socks_b);
        let (prep_a, prep_b) = tokio::time::timeout(
            Duration::from_secs(4),
            async {
                tokio::try_join!(
                    survey_a.check_plan_with_bind(plan_a, &tx_a, &mut msgs_a, move || {
                        std::future::ready(queue_a.pop_front().ok_or_else(|| std::io::Error::other("no socket")))
                    }),
                    survey_b.check_plan_with_bind(plan_b, &tx_b, &mut msgs_b, move || {
                        std::future::ready(queue_b.pop_front().ok_or_else(|| std::io::Error::other("no socket")))
                    }),
                )
            },
        )
        .await??;
        fwd_ab.abort();
        fwd_ba.abort();
        stun_task_a.await??;
        stun_task_b.await??;

        let (elapsed_ms, probe_ms, anchor) = observed_ready.lock().unwrap().context("missing Ready from initiator")?;
        assert!(elapsed_ms.is_some_and(|e| e >= 650));
        assert!(probe_ms.is_some_and(|p| p >= 15), "expected probe_ms >= 15, got {probe_ms:?}");
        assert_eq!(anchor, Some(anchor_a));

        let (rtt_ms, meet_port) = observed_sync.lock().unwrap().context("missing Sync from responder")?;
        assert!((SYNC_MIN_RTT_MS..=500).contains(&rtt_ms), "unexpected rtt_ms={rtt_ms}");
        assert!(
            (first_b..first_b + MEET_SOCKETS).contains(&meet_port),
            "Sync meet_port {meet_port} outside re-anchored responder window [{first_b}..{})",
            first_b + MEET_SOCKETS
        );

        let (win_a, rem_a) = prep_a.commit()?;
        let (win_b, rem_b) = prep_b.commit()?;
        assert_eq!(win_a.local_addr()?, SocketAddr::V4(rem_b));
        assert_eq!(win_b.local_addr()?, SocketAddr::V4(rem_a));
        assert_eq!(rem_a.port(), meet_port);
        assert!((first_a..first_a + MEET_SOCKETS).contains(&rem_b.port()));

        win_a.set_nonblocking(true)?;
        win_b.set_nonblocking(true)?;
        let (u_a, u_b) = (UdpSocket::from_std(win_a)?, UdpSocket::from_std(win_b)?);
        u_a.send_to(b"synced-meet-ok", rem_a).await?;
        let mut buf = [0u8; 1024];
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let (n, from) = u_b.recv_from(&mut buf).await?;
                if &buf[..n] == b"synced-meet-ok" {
                    assert_eq!(from, SocketAddr::V4(rem_b));
                    return Ok::<_, anyhow::Error>(());
                }
            }
        })
        .await??;
        Ok(())
    }

    #[tokio::test]
    async fn hyperpunch_busy_pool_stun_bracketing_focuses_search_ahead_of_stale_forecast() -> Result<()> {
        let _alone = BUDGETS.lock().await;
        let pub_pool = Ipv4Addr::new(203, 0, 113, 80);
        let pub_search = Ipv4Addr::new(198, 51, 100, 90);

        // Unit checks for bracket_window and stratified prepending.
        let ep = |ip, port| SocketAddrV4::new(ip, port);
        assert_eq!(
            bracket_window(ep(pub_pool, 40_000), ep(pub_pool, 40_009), 1, Some(pub_pool)),
            Some(UdpWindow { first: 40_001, step: 1, count: 8 })
        );
        assert_eq!(
            bracket_window(ep(pub_pool, 40_020), ep(pub_pool, 39_998), -2, Some(pub_pool)),
            Some(UdpWindow { first: 40_018, step: -2, count: 10 })
        );
        assert!(bracket_window(ep(pub_pool, 65_530), ep(pub_pool, 1030), 2, Some(pub_pool)).is_none());
        assert!(bracket_window(ep(pub_pool, 1028), ep(pub_pool, 65_532), -2, Some(pub_pool)).is_none());
        assert!(bracket_window(ep(pub_pool, 40_000), ep(pub_pool, 40_001), 1, Some(pub_pool)).is_none());
        assert!(bracket_window(ep(pub_pool, 40_000), ep(pub_pool, 40_300), 1, Some(pub_pool)).is_none());
        assert!(bracket_window(ep(pub_pool, 40_000), ep(pub_search, 40_010), 1, Some(pub_pool)).is_none());
        assert!(bracket_window(ep(Ipv4Addr::new(10, 0, 0, 1), 40_000), ep(Ipv4Addr::new(10, 0, 0, 1), 40_010), 1, None).is_none());

        let mut targets = vec![ep(Ipv4Addr::LOCALHOST, 30_000), ep(Ipv4Addr::LOCALHOST, 40_005), ep(Ipv4Addr::LOCALHOST, 50_000)];
        let added = prepend_bracket_targets(&mut targets, 0, UdpWindow { first: 40_001, step: 1, count: 8 });
        assert_eq!(added, 7); // 40_005 deduplicated against existing targets.
        let expected_prefix: Vec<u16> = piik_nat::search::block_order(0, 7, 0).into_iter().map(|i| 40_001 + i).collect();
        assert_eq!(targets[..8].iter().map(SocketAddrV4::port).collect::<Vec<_>>(), expected_prefix);
        assert_eq!(targets[8..], [ep(Ipv4Addr::LOCALHOST, 30_000), ep(Ipv4Addr::LOCALHOST, 50_000)]);

        // Verify batch size and gating across quiet (<= 50/s), busy (> 50/s), and very busy (> 200/s).
        let search_sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let search_port = search_sock.local_addr()?.port();
        let obs_search = Observation::Stable { address: pub_search, port: search_port };
        let prof_search = UdpNatProfile {
            granularity: UdpGranularity::EndpointIndependent,
            filtering: UdpFiltering::AddressAndPortDependent,
            block: None,
            cursors: Vec::new(),
            lead_ms: 0,
        };
        let make_pool_obs_prof = |stale_first: u16, foreign: u16, watched_ms: u32| {
            let obs = Observation::Named {
                address: pub_pool,
                observed_ports: vec![stale_first - 10],
                windows: vec![UdpWindow { first: stale_first, step: 1, count: 64 }],
                meet: stale_first + 16,
            };
            let prof = UdpNatProfile {
                granularity: UdpGranularity::AddressAndPortDependent,
                filtering: UdpFiltering::AddressAndPortDependent,
                block: None,
                cursors: vec![UdpCursor {
                    last: stale_first - 1,
                    at_ms: 500,
                    step: 1,
                    landings: 8,
                    foreign,
                    watched_ms,
                }],
                lead_ms: 800,
            };
            (obs, prof)
        };
        let pair = Uuid::new_v4();
        let secret = [89; 32];
        let expires = Instant::now() + PHASE_BOUND;
        for (foreign, expected_ready, expected_step) in [
            (20u16, usize::from(READY_SOCKETS), None),           // 40/s <= 50/s -> no bracket
            (50u16, usize::from(READY_SOCKETS), Some(1i16)),     // 100/s > 50/s -> bracket batch 8
            (150u16, VERY_BUSY_BRACKET_SOCKETS, Some(1i16)),     // 300/s > 200/s -> bracket batch 16
        ] {
            let (obs, prof) = make_pool_obs_prof(25_000, foreign, 500);
            let mut probe_survey = Survey {
                preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
                initiator: true,
                observation: obs,
                profile: Some(prof),
                model: None,
                began: Instant::now(),
                answered_stun: None,
                answer_sent: None,
                retained: None,
            };
            let plan = probe_survey.probe_plan(&obs_search, Some(&prof_search))?;
            assert!(matches!(
                plan.mode,
                CheckMode::Pool { ready_after, bracket_step, .. }
                    if ready_after == expected_ready && bracket_step == expected_step
            ));
        }

        // End-to-end Pool x Search on a busy counter (100/s) where the initial forecast is stale.
        let (bracket_socks, first_pool_port) = bind_contiguous_sockets(usize::from(READY_SOCKETS), 36_000).await?;
        let pre_port = first_pool_port - 1;
        let post_port = first_pool_port + READY_SOCKETS + 3; // Simulates 3 interleaved foreign allocations.
        let stale_first = pre_port - 500;
        let (obs_pool, prof_pool) = make_pool_obs_prof(stale_first, 50, 500);

        let stun = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(stun_addr) = stun.local_addr()? else { unreachable!() };
        let stun_task = tokio::spawn(async move {
            let mut buf = [0u8; 1024];
            for mapped_port in [pre_port, post_port] {
                let (n, peer) = recv_datagram(&stun, &mut buf).await?;
                let asked = piik_nat::stun::asked(&buf[..n]).context("invalid bracket STUN probe")?;
                let reply = piik_nat::stun::success(asked.transaction, SocketAddrV4::new(pub_pool, mapped_port), None);
                stun.send_to(&reply, peer).await?;
            }
            Ok::<_, anyhow::Error>(())
        });

        let mut pool_survey = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
            initiator: true,
            observation: obs_pool.clone(),
            profile: Some(prof_pool.clone()),
            model: None,
            began: Instant::now(),
            answered_stun: Some(stun_addr),
            answer_sent: None,
            retained: Some(UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?),
        };
        let mut search_survey = Survey {
            preparation: Preparation::new(Exchange::fixture(pair), secret, Ipv4Addr::LOCALHOST, expires)?,
            initiator: false,
            observation: obs_search.clone(),
            profile: Some(prof_search.clone()),
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: Some(search_sock),
        };
        let mut pool_plan = pool_survey.probe_plan(&obs_search, Some(&prof_search))?;
        let mut search_plan = search_survey.probe_plan(&obs_pool, Some(&prof_pool))?;
        assert!(matches!(pool_plan.mode, CheckMode::Pool { ready_after, bracket_step: Some(1), .. } if ready_after == usize::from(READY_SOCKETS)));
        assert!(matches!(search_plan.mode, CheckMode::Search));
        assert_eq!(search_plan.targets.len(), 64 + RANDOM_TARGETS);
        pool_plan.set_loopback();
        search_plan.set_loopback();

        let (tx_p, mut rx_p) = mpsc::channel(4);
        let (tx_s, mut rx_s) = mpsc::channel(4);
        let (in_p, mut msgs_p) = mpsc::channel(4);
        let (in_s, mut msgs_s) = mpsc::channel(4);
        let observed_bracket = Arc::new(std::sync::Mutex::new(None::<Option<UdpWindow>>));
        let cap_bracket = observed_bracket.clone();
        let fwd_ps = tokio::spawn(async move {
            while let Some(sig) = udp(rx_p.recv().await) {
                if let UdpSignal::Ready { bracket, .. } = &sig {
                    *cap_bracket.lock().unwrap() = Some(*bracket);
                }
                if in_s.send(sig).await.is_err() {
                    break;
                }
            }
        });
        let fwd_sp = tokio::spawn(async move {
            while let Some(sig) = udp(rx_s.recv().await) {
                if in_p.send(sig).await.is_err() {
                    break;
                }
            }
        });

        let mut scripted = VecDeque::from(bracket_socks);
        let (prep_pool, prep_search) = tokio::time::timeout(
            Duration::from_secs(4),
            async {
                tokio::try_join!(
                    pool_survey.check_plan_with_bind(pool_plan, &tx_p, &mut msgs_p, move || {
                        let next = scripted.pop_front();
                        async move {
                            match next {
                                Some(sock) => Ok(sock),
                                None => UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await,
                            }
                        }
                    }),
                    search_survey.check_plan(search_plan, &tx_s, &mut msgs_s),
                )
            },
        )
        .await??;
        fwd_ps.abort();
        fwd_sp.abort();
        stun_task.await??;

        assert_eq!(
            *observed_bracket.lock().unwrap(),
            Some(Some(UdpWindow { first: first_pool_port, step: 1, count: READY_SOCKETS + 3 }))
        );
        assert!(
            prep_search.checks.search_targets_sent <= usize::from(READY_SOCKETS + 3),
            "search did not hit inside bracket: sent {} probes",
            prep_search.checks.search_targets_sent
        );
        assert!(prep_pool.checks.pool_primed < RANDOM_PORTS / 2);

        let (win_p, rem_p) = prep_pool.commit()?;
        let (win_s, rem_s) = prep_search.commit()?;
        assert_eq!(win_p.local_addr()?, SocketAddr::V4(rem_s));
        assert_eq!(win_s.local_addr()?, SocketAddr::V4(rem_p));
        assert!((first_pool_port..first_pool_port + READY_SOCKETS).contains(&rem_s.port()));

        win_p.set_nonblocking(true)?;
        win_s.set_nonblocking(true)?;
        let (u_p, u_s) = (UdpSocket::from_std(win_p)?, UdpSocket::from_std(win_s)?);
        u_p.send_to(b"bracket-ok", rem_p).await?;
        let mut buf = [0u8; 1024];
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let (n, from) = u_s.recv_from(&mut buf).await?;
                if &buf[..n] == b"bracket-ok" {
                    assert_eq!(from, SocketAddr::V4(rem_s));
                    return Ok::<_, anyhow::Error>(());
                }
            }
        })
        .await??;
        drop((u_p, u_s));
        assert_eq!(POOL_SOCKETS.available_permits(), 2 * RANDOM_PORTS);
        Ok(())
    }
}

#[cfg(test)]
pub(super) async fn loopback_winners(pair: Uuid) -> Result<[(Prepared, SocketAddr); 2]> {
    loopback_winners_until(pair, Instant::now() + Duration::from_secs(5), false).await
}

#[cfg(test)]
async fn loopback_winners_until(
    pair: Uuid,
    deadline: Instant,
    delay_completion: bool,
) -> Result<[(Prepared, SocketAddr); 2]> {
    async fn survey(pair: Uuid, deadline: Instant) -> Result<(Survey, SocketAddrV4)> {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let SocketAddr::V4(address) = socket.local_addr()? else { unreachable!() };
        Ok((Survey {
            preparation: Preparation::new(Exchange::fixture(pair), [29; 32], Ipv4Addr::LOCALHOST, deadline)?,
            initiator: false,
            observation: Observation::Stable { address: *address.ip(), port: address.port() },
            profile: None,
            model: None,
            began: Instant::now(),
            answered_stun: None,
            answer_sent: None,
            retained: Some(socket),
        }, address))
    }
    async fn signal_complete(pair: Uuid, mut events: mpsc::Receiver<NativeEvent>, input: mpsc::Sender<UdpSignal>) -> Result<()> {
        let Some(NativeEvent::Command(Command::Signal {pair_id, payload})) = events.recv().await else { bail!("missing signal") };
        ensure!(pair_id == pair && matches!(payload.udp, Some(UdpSignal::Complete)));
        input.send(UdpSignal::Complete).await?;
        Ok(())
    }
    let (a, a_addr) = survey(pair, deadline).await?;
    let (b, b_addr) = survey(pair, deadline).await?;
    let (a_tx, a_rx) = mpsc::channel(4);
    let (b_tx, b_rx) = mpsc::channel(4);
    let (a_in, mut a_msgs) = mpsc::channel(4);
    let (b_in, mut b_msgs) = mpsc::channel(4);
    let (a, b, (), ()) = tokio::try_join!(a.check_target(b_addr, &a_tx, &mut a_msgs),
        b.check_target(a_addr, &b_tx, &mut b_msgs), async {
            if delay_completion {
                // Let the peer finish its checks but hold mutual completion across
                // the real deadline before Tokio can poll the timeout again.
                let mut a_rx = a_rx;
                let Some(NativeEvent::Command(Command::Signal { pair_id, payload })) =
                    a_rx.recv().await else { bail!("missing signal") };
                ensure!(pair_id == pair && matches!(payload.udp, Some(UdpSignal::Complete)));
                tokio::time::pause();
                std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
                b_in.send(UdpSignal::Complete).await?;
                Ok(())
            } else {
                signal_complete(pair, a_rx, b_in).await
            }
        }, signal_complete(pair, b_rx, a_in))?;
    Ok([(a, a_addr.into()), (b, b_addr.into())])
}
