//! What a survey tells about a NAT's port allocator, and where its next mappings will be.
//!
//! A survey is a table of samples: which socket asked which observer when, and the address the
//! observer saw. This module reads one of three allocators from it: a point (one mapping whatever
//! the destination), cursors (a new mapping lands one step past one of a few counters, which other
//! traffic advances too), or draws. It also infers RFC 4787 mapping granularity, filtering behavior
//! from RFC 5780 probes, and bounded CGNAT port blocks. For cursors [`Model::aim`] gives the ports
//! a peer should send to, [`Model::landing_ports`] ranks where a peer's flows are likeliest to
//! land, and [`replay`] says how often aims would have held the survey's own mappings.
use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddrV4};

/// The lowest port a mapping is expected on; lower ports are not aimed at.
pub const LOWEST_PORT: u16 = 1024;
/// Number of ports in the allocatable range `[LOWEST_PORT..=u16::MAX]` (`64,512`).
pub const PORT_SPAN: u32 = (u16::MAX - LOWEST_PORT) as u32 + 1;
/// Maximum inferred width for a CGNAT port block (`PortBlock`).
const MAX_PORT_BLOCK_WIDTH: u32 = 2048;
/// Minimum new mappings required to infer a bounded CGNAT port block.
const PORT_BLOCK_MIN_SAMPLES: usize = 8;
/// Minimum earlier cross-address samples before a port-block holdout judgement counts.
const PORT_BLOCK_KNOWN_BEFORE: usize = 4;
/// Minimum judged cross-address holdout samples to accept a port block.
const PORT_BLOCK_MIN_JUDGED: u32 = 4;
/// A cursor's step is at most this.
const MAX_STEP: u32 = 16;
/// A port joins a run when it lies at most this far past one of the run's ends.
const MAX_GAP: i32 = 32;
/// A run of this many ports is taken at its word for its step and its traffic; a port seen once
/// borrows both from such runs.
const BELIEVED: usize = 3;
/// The fewest ports a NAT that draws is taken to draw from: the smallest block a carrier hands
/// one subscriber. Without it three ports in a row would pass for draws from a set of three.
const SMALLEST_SET: f64 = 64.0;
/// How often a mapping begins a cursor not seen before, as far as anything is known beforehand.
const NEW_CURSOR: f64 = 0.5;
/// How often a follower turns up among a run's ports and not past one of its ends: mappings made
/// close together reach the NAT in any order.
const LATE: f64 = 0.1;
/// A cursor's ports leave this much of its predicted traffic outside at each end.
const TAIL: f64 = 0.0005;
/// A cursor whose traffic could carry it over more ports than this has no ports to aim at.
const WIDEST_WINDOW: u32 = 512;

/// Advances `port` by `offset` modulo [`PORT_SPAN`] within `[LOWEST_PORT..=u16::MAX]`.
pub fn wrap_port(port: u16, offset: i64) -> u16 {
    let index = i64::from(port) - i64::from(LOWEST_PORT);
    LOWEST_PORT + (index + offset).rem_euclid(i64::from(PORT_SPAN)) as u16
}

/// Signed shortest modular distance from `from` to `to` on `[LOWEST_PORT..=u16::MAX]`.
/// Falls back to a plain signed difference if either port lies below [`LOWEST_PORT`].
fn port_delta(from: u16, to: u16) -> i32 {
    let delta = i32::from(to) - i32::from(from);
    if from < LOWEST_PORT || to < LOWEST_PORT {
        return delta;
    }
    let span = PORT_SPAN as i32;
    (delta + span / 2).rem_euclid(span) - span / 2
}

/// One answer of a survey.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sample {
    pub socket: u16,
    /// The port the socket is bound to on this machine.
    pub local_port: u16,
    pub observer: SocketAddrV4,
    /// Milliseconds since the survey began.
    pub sent_ms: u32,
    pub mapped: SocketAddrV4,
}

/// One counter of an allocator: the next mapping that lands on it takes `last + step`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cursor {
    pub last: u16,
    /// When `last` was seen, in milliseconds since the survey began.
    pub at_ms: u32,
    pub step: i16,
    /// How many of the survey's mappings landed on it.
    pub landings: u16,
    /// Ports it passed that the survey did not get, over `watched_ms`: other traffic.
    pub foreign: u16,
    pub watched_ms: u32,
}
impl Cursor {
    /// The port `steps` allocations past the last one seen, wrapping across `[LOWEST_PORT..=u16::MAX]`.
    fn port(&self, steps: u32) -> Option<u16> {
        let offset = i64::from(self.step) * i64::from(steps);
        if self.last >= LOWEST_PORT {
            Some(wrap_port(self.last, offset))
        } else {
            u16::try_from(i64::from(self.last) + offset).ok().filter(|port| *port >= LOWEST_PORT)
        }
    }
    /// The traffic the survey saw, in mappings a second.
    pub fn per_second(&self) -> f64 {
        f64::from(self.foreign) * 1000.0 / f64::from(self.watched_ms.max(1))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Allocator {
    /// One mapping whatever the destination, on the socket's own port when `preserved`.
    Point { port: u16, preserved: bool },
    /// Each new mapping lands one step past one of these, the most used first.
    Cursors(Vec<Cursor>),
    /// Each new mapping is a draw; these are the lowest and highest ports seen.
    Drawn { low: u16, high: u16 },
}
impl Allocator {
    /// The allocator behind new mappings, each given as its time in milliseconds and its port, in
    /// the order they were made.
    pub fn of(allocations: &[(u32, u16)]) -> Self {
        let ports = || allocations.iter().map(|&(_, port)| port);
        cursors(allocations).map_or_else(|| Self::Drawn { low: ports().min().unwrap_or(LOWEST_PORT), high: ports().max().unwrap_or(u16::MAX) }, Self::Cursors)
    }
}

/// The new mappings of a survey in the order they were made: a socket that shows a port again is
/// reading the mapping it already has.
pub fn made(samples: &[Sample]) -> Vec<Sample> {
    let mut ordered = samples.to_vec();
    ordered.sort_by_key(|sample| sample.sent_ms);
    let mut made: Vec<Sample> = Vec::with_capacity(ordered.len());
    for sample in ordered {
        if !made.iter().any(|earlier| earlier.socket == sample.socket && earlier.mapped == sample.mapped) {
            made.push(sample);
        }
    }
    made
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Model {
    pub address: Ipv4Addr,
    pub allocator: Allocator,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unusable {
    /// No socket asked two observers, so nothing shows whether the mapping depends on them.
    TooFew,
    /// The observers saw different addresses.
    AddressesDiffer,
}

/// How finely a NAT keys its outgoing port mappings (RFC 4787 section 4.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Granularity {
    /// Endpoint-Independent Mapping (EIM): one external port per socket regardless of destination IP.
    EndpointIndependent,
    /// Address-Dependent Mapping (ADM): external port depends on destination IP, not destination port.
    AddressDependent,
    /// Address- and Port-Dependent Mapping (APDM): external port depends on destination IP and port.
    AddressAndPortDependent,
}

/// Infers RFC 4787 mapping granularity from survey samples.
///
/// Requires at least two distinct observer IPs queried by the same socket before asserting
/// [`Granularity::EndpointIndependent`] so an address-dependent NAT surveyed against only one IP
/// is never promoted to a point. Detects [`Granularity::AddressDependent`] when same-socket,
/// same-IP, distinct-port pairs preserve the external port, and otherwise falls back conservatively
/// to [`Granularity::AddressAndPortDependent`].
pub fn granularity(samples: &[Sample]) -> Result<Granularity, Unusable> {
    let first = samples.first().ok_or(Unusable::TooFew)?;
    let address = *first.mapped.ip();
    if samples.iter().any(|sample| *sample.mapped.ip() != address) {
        return Err(Unusable::AddressesDiffer);
    }
    let compared = samples.iter().any(|sample| samples.iter().any(|other| other.socket == sample.socket && other.observer != sample.observer));
    if !compared {
        return Err(Unusable::TooFew);
    }
    let has_cross_ip = samples.iter().any(|sample| {
        samples.iter().any(|other| other.socket == sample.socket && other.observer.ip() != sample.observer.ip())
    });
    let all_same_per_socket = samples.iter().all(|sample| {
        samples.iter().all(|other| other.socket != sample.socket || other.mapped == sample.mapped)
    });
    if has_cross_ip && all_same_per_socket {
        return Ok(Granularity::EndpointIndependent);
    }
    let mut saw_same_ip_diff_port = false;
    let mut all_same_ip_same_mapped = true;
    for (i, sample) in samples.iter().enumerate() {
        for other in &samples[i + 1..] {
            if other.socket == sample.socket && other.observer.ip() == sample.observer.ip() && other.observer.port() != sample.observer.port() {
                saw_same_ip_diff_port = true;
                if other.mapped != sample.mapped {
                    all_same_ip_same_mapped = false;
                }
            }
        }
    }
    if saw_same_ip_diff_port && all_same_ip_same_mapped {
        Ok(Granularity::AddressDependent)
    } else {
        Ok(Granularity::AddressAndPortDependent)
    }
}

/// How a NAT filters incoming packets toward an existing mapping (RFC 4787 section 5).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Filtering {
    /// Endpoint-Independent Filtering (EIF): admits packets from any remote address and port.
    EndpointIndependent,
    /// Address-Dependent Filtering (ADF): admits packets from any port of an address sent to.
    AddressDependent,
    /// Address- and Port-Dependent Filtering (APDF): admits packets only from an exact tuple sent to.
    AddressAndPortDependent,
    /// Filtering was not measured or probing was inconclusive.
    Unknown,
}

impl Filtering {
    /// Classifies filtering from RFC 5780 CHANGE-REQUEST probe outcomes.
    /// Returns [`Filtering::Unknown`] whenever probing was skipped or inconclusive.
    pub fn from_probes(from_other_address: Option<bool>, from_other_port: Option<bool>) -> Self {
        match (from_other_address, from_other_port) {
            (Some(true), _) => Self::EndpointIndependent,
            (_, Some(true)) => Self::AddressDependent,
            (Some(false), Some(false)) => Self::AddressAndPortDependent,
            _ => Self::Unknown,
        }
    }
}

/// A bounded CGNAT Port Block Allocation (RFC 6431) inferred from survey samples.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PortBlock {
    pub observed_low: u16,
    pub observed_high: u16,
    pub low: u16,
    pub high: u16,
}

impl PortBlock {
    /// Number of ports in the estimated `[low..=high]` block.
    pub fn len(&self) -> u16 {
        self.high - self.low + 1
    }
    pub fn is_empty(&self) -> bool {
        false
    }
    /// Number of ports in the observed `[observed_low..=observed_high]` core.
    pub fn observed_len(&self) -> u16 {
        self.observed_high - self.observed_low + 1
    }
    pub fn contains(&self, port: u16) -> bool {
        (self.low..=self.high).contains(&port)
    }
    pub fn contains_observed(&self, port: u16) -> bool {
        (self.observed_low..=self.observed_high).contains(&port)
    }
}

/// Distribution-free German Tank block estimator with margin `ceil(2 * span / (n - 1))`
/// on each end, clamped to `[LOWEST_PORT, u16::MAX]` and bounded by [`MAX_PORT_BLOCK_WIDTH`].
fn estimate_port_block(ports: &[u16]) -> Option<PortBlock> {
    if ports.len() < 2 {
        return None;
    }
    let observed_low = *ports.iter().min()?;
    let observed_high = *ports.iter().max()?;
    if observed_high < LOWEST_PORT {
        return None;
    }
    let span = u32::from(observed_high - observed_low);
    let margin = (2 * span).div_ceil((ports.len() - 1) as u32);
    let low = u32::from(observed_low).saturating_sub(margin).max(u32::from(LOWEST_PORT)) as u16;
    let high = (u32::from(observed_high) + margin).min(u32::from(u16::MAX)) as u16;
    if low > high || u32::from(high - low) + 1 > MAX_PORT_BLOCK_WIDTH {
        return None;
    }
    Some(PortBlock { observed_low, observed_high, low, high })
}

/// Infers a bounded CGNAT port block from survey samples using a German Tank margin and a
/// cross-address holdout gate (`>= 8` new mappings, `>= 2` observer IPs, `>= 4` earlier cross-IP
/// samples per judgement, `>= 4` judged, `>= 75%` held, final width `<= 2048`).
pub fn port_block(samples: &[Sample]) -> Option<PortBlock> {
    let address = *samples.first()?.mapped.ip();
    if samples.iter().any(|sample| *sample.mapped.ip() != address) {
        return None;
    }
    let made = made(samples);
    if made.len() < PORT_BLOCK_MIN_SAMPLES {
        return None;
    }
    let mut observer_ips: Vec<Ipv4Addr> = Vec::new();
    for sample in &made {
        if !observer_ips.contains(sample.observer.ip()) {
            observer_ips.push(*sample.observer.ip());
        }
    }
    if observer_ips.len() < 2 {
        return None;
    }
    let (mut judged, mut held) = (0u32, 0u32);
    for (index, target) in made.iter().enumerate() {
        let earlier: Vec<u16> = made[..index]
            .iter()
            .filter(|sample| sample.observer.ip() != target.observer.ip())
            .map(|sample| sample.mapped.port())
            .collect();
        if earlier.len() < PORT_BLOCK_KNOWN_BEFORE {
            continue;
        }
        judged += 1;
        if let Some(block) = estimate_port_block(&earlier) {
            if block.contains(target.mapped.port()) {
                held += 1;
            }
        }
    }
    if judged < PORT_BLOCK_MIN_JUDGED || held * 4 < judged * 3 {
        return None;
    }
    let ports: Vec<u16> = made.iter().map(|sample| sample.mapped.port()).collect();
    estimate_port_block(&ports)
}

impl Model {
    /// Reads the allocator from a survey. Samples may come in any order.
    pub fn read(samples: &[Sample]) -> Result<Self, Unusable> {
        let first = samples.first().ok_or(Unusable::TooFew)?;
        let address = *first.mapped.ip();
        if samples.iter().any(|sample| *sample.mapped.ip() != address) {
            return Err(Unusable::AddressesDiffer);
        }
        let compared = samples.iter().any(|sample| samples.iter().any(|other| other.socket == sample.socket && other.observer != sample.observer));
        if !compared {
            return Err(Unusable::TooFew);
        }
        let mut ordered = samples.to_vec();
        ordered.sort_by_key(|sample| sample.sent_ms);
        // A socket that shows one port to every observer has one mapping. The model speaks for
        // the earliest socket; the caller keeps that socket.
        let independent = ordered.iter().all(|sample| ordered.iter().all(|other| other.socket != sample.socket || other.mapped == sample.mapped));
        if independent {
            let preserved = ordered.iter().all(|sample| sample.mapped.port() == sample.local_port);
            return Ok(Self { address, allocator: Allocator::Point { port: ordered[0].mapped.port(), preserved } });
        }
        // What remains is one new mapping for each port not seen before on its socket.
        let allocations: Vec<(u32, u16)> = made(samples).iter().map(|sample| (sample.sent_ms, sample.mapped.port())).collect();
        Ok(Self { address, allocator: Allocator::of(&allocations) })
    }

    /// Ranks up to `max_targets` ports by the probability that at least one of `own_flows` new
    /// mappings opened toward a destination `lead_ms` after the survey began lands on that port.
    ///
    /// Uses [`spread`] for foreign-allocation drift and a log-space binomial tail around the mode
    /// so large `own_flows` (e.g. `1024`) never underflows.
    pub fn landing_ports(&self, lead_ms: u32, own_flows: u16, max_targets: u16) -> Vec<(u16, f64)> {
        if own_flows == 0 || max_targets == 0 {
            return Vec::new();
        }
        let cursors = match &self.allocator {
            Allocator::Cursors(cursors) => cursors,
            Allocator::Drawn { low, high } => {
                if u32::from(high - low) >= WIDEST_WINDOW || *high < LOWEST_PORT {
                    return Vec::new();
                }
                let lo = (*low).max(LOWEST_PORT);
                let hi = *high;
                let width = f64::from(hi - lo) + 1.0;
                let prob = -((f64::from(own_flows)) * (-1.0 / width).ln_1p()).exp_m1();
                let mid = low + (high - low) / 2;
                let mut out = Vec::new();
                if mid >= lo && mid <= hi {
                    out.push((mid, prob));
                }
                let max_offset = (hi - lo).max(1);
                for offset in 1..=max_offset {
                    if out.len() >= usize::from(max_targets) {
                        break;
                    }
                    if let Some(up) = mid.checked_add(offset) {
                        if up >= lo && up <= hi {
                            out.push((up, prob));
                        }
                    }
                    if out.len() >= usize::from(max_targets) {
                        break;
                    }
                    if let Some(down) = mid.checked_sub(offset) {
                        if down >= lo && down <= hi {
                            out.push((down, prob));
                        }
                    }
                }
                out.truncate(usize::from(max_targets));
                return out;
            }
            Allocator::Point { .. } => return Vec::new(),
        };
        let total: f64 = cursors.iter().map(|cursor| f64::from(cursor.landings)).sum();
        if total <= 0.0 {
            return Vec::new();
        }
        // Track per-port `(miss_prob, best_steps)` so multiple cursors predicting the same port
        // combine cleanly and exact probability ties prefer the furthest step (matching `meet`).
        let mut by_port: BTreeMap<u16, (f64, u32)> = BTreeMap::new();
        for cursor in cursors {
            let Some((low, terms)) = spread(cursor.foreign, cursor.watched_ms, lead_ms.saturating_sub(cursor.at_ms)) else {
                continue;
            };
            let landed = at_least(own_flows, f64::from(cursor.landings) / total);
            let max_steps = low + terms.len() as u32 + u32::from(own_flows);
            for steps in (low + 1)..=max_steps {
                let start_before = low.max(steps.saturating_sub(u32::from(own_flows)));
                let end_before = (low + terms.len() as u32).min(steps);
                if start_before >= end_before {
                    continue;
                }
                let mut chance = 0.0;
                for before in start_before..end_before {
                    let term = terms[(before - low) as usize];
                    let need = (steps - before) as usize;
                    chance += term * landed[need];
                }
                if chance <= 0.0 {
                    continue;
                }
                let Some(port) = cursor.port(steps) else { continue };
                let clamped = chance.min(1.0);
                by_port
                    .entry(port)
                    .and_modify(|(miss, best_steps)| {
                        *miss *= 1.0 - clamped;
                        *best_steps = (*best_steps).max(steps);
                    })
                    .or_insert((1.0 - clamped, steps));
            }
        }
        let mut ranked: Vec<(u16, f64, u32)> = by_port
            .into_iter()
            .map(|(port, (miss, steps))| (port, (1.0 - miss).clamp(0.0, 1.0), steps))
            .collect();
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| b.2.cmp(&a.2)).then_with(|| a.0.cmp(&b.0)));
        ranked.truncate(usize::from(max_targets));
        ranked.into_iter().map(|(port, prob, _)| (port, prob)).collect()
    }

    /// The port likeliest to be taken when `sockets` new sockets are opened toward one destination
    /// `lead_ms` after the survey began: where a peer that has no one port of its own to give
    /// sends from all of its sockets. `None` when no port can be named.
    pub fn meet(&self, lead_ms: u32, sockets: u16) -> Option<u16> {
        self.landing_ports(lead_ms, sockets, 1).first().map(|&(port, _)| port)
    }

    /// The ports a peer allowed `packets` should send to for a mapping made `lead_ms` after the
    /// survey began, splitting a cursor's ports into linear windows at the wrap boundary.
    /// Empty when nothing can be aimed at.
    ///
    /// A port's worth is its cursor's share of landings times the chance that other traffic
    /// carries the cursor exactly there, and the worthiest are taken first. So a cursor whose
    /// traffic could carry it further than the packets reach still gets the ports around its
    /// likeliest one.
    ///
    /// Draws seen within a few ports are a block a carrier gave this subscriber: the next mapping
    /// is somewhere in it, so the aim is the block, and packets left over reach past both ends of
    /// what was seen, where the block may go on.
    pub fn aim(&self, lead_ms: u32, packets: u16) -> Vec<Window> {
        self.aim_with_window_limit(lead_ms, packets, usize::MAX)
    }

    pub(crate) fn aim_with_window_limit(&self, lead_ms: u32, packets: u16, window_limit: usize) -> Vec<Window> {
        if window_limit == 0 {
            return Vec::new();
        }
        let cursors = match &self.allocator {
            Allocator::Cursors(cursors) => cursors,
            Allocator::Drawn { low, high } => {
                let (seen, packets) = (u32::from(high - low) + 1, u32::from(packets));
                if seen > WIDEST_WINDOW || packets == 0 {
                    return Vec::new();
                }
                let (first, last) = match packets.checked_sub(seen) {
                    Some(spare) => (u32::from(*low).saturating_sub(spare / 2), u32::from(*high) + spare / 2),
                    None => (u32::from(*low) + (seen - packets) / 2, u32::from(*low) + (seen - packets) / 2 + packets - 1),
                };
                let first = first.max(u32::from(LOWEST_PORT));
                let last = last.min(u32::from(u16::MAX));
                if first > last {
                    return Vec::new();
                }
                return vec![Window { first: first as u16, step: 1, count: (last - first + 1) as u16 }];
            }
            Allocator::Point { .. } => return Vec::new(),
        };
        let total: f64 = cursors.iter().map(|cursor| f64::from(cursor.landings)).sum();
        /// One cursor that can be aimed at: its share of landings, the least count of foreign
        /// allocations, the chance of each count from there, and the counts taken so far.
        struct Reach {
            share: f64,
            low: u32,
            terms: Vec<f64>,
            taken: Option<(usize, usize)>,
        }
        let mut reaches: Vec<Option<Reach>> = cursors
            .iter()
            .map(|cursor| {
                let (low, terms) = spread(cursor.foreign, cursor.watched_ms, lead_ms.saturating_sub(cursor.at_ms))?;
                cursor.port(low + 1)?;
                cursor.port(low + terms.len() as u32)?;
                Some(Reach { share: f64::from(cursor.landings) / total, low, terms, taken: None })
            })
            .collect();
        let mut windows_used = 0;
        for _ in 0..packets {
            // The worthiest port not yet taken is the likeliest count of a cursor, or a neighbour
            // of the counts already taken on it: the chances fall away on both sides.
            // A new cursor or a wrap uses another linear window.
            let best = reaches
                .iter()
                .enumerate()
                .filter_map(|(index, reach)| {
                    let reach = reach.as_ref()?;
                    let candidates = match reach.taken {
                        None => [reach.terms.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).map(|(at, _)| at), None],
                        Some((first, last)) => [first.checked_sub(1), (last + 1 < reach.terms.len()).then_some(last + 1)],
                    };
                    let cursor = &cursors[index];
                    candidates.into_iter().flatten().filter_map(|at| {
                        let needs_window = match reach.taken {
                            None => true,
                            Some((first, last)) => {
                                let low = if at < first { at } else { last };
                                let before = cursor.port(reach.low + low as u32 + 1)?;
                                let after = cursor.port(reach.low + low as u32 + 2)?;
                                i32::from(after) - i32::from(before) != i32::from(cursor.step)
                            }
                        };
                        if needs_window && windows_used == window_limit {
                            return None;
                        }
                        Some((reach.share * reach.terms[at], index, at, needs_window))
                    }).max_by(|a, b| a.0.total_cmp(&b.0))
                })
                .max_by(|a, b| a.0.total_cmp(&b.0));
            let Some((_, index, at, needs_window)) = best else { break };
            windows_used += usize::from(needs_window);
            let taken = &mut reaches[index].as_mut().unwrap().taken;
            *taken = Some(taken.map_or((at, at), |(first, last)| (first.min(at), last.max(at))));
        }
        let mut windows: Vec<Window> = Vec::new();
        for (cursor, reach) in cursors.iter().zip(reaches) {
            let Some(reach) = reach else { continue };
            let Some((first, last)) = reach.taken else { continue };
            let mut ports = (first..=last).filter_map(|index| cursor.port(reach.low + index as u32 + 1));
            let Some(first) = ports.next() else { continue };
            let mut window = Window { first, step: cursor.step, count: 1 };
            for port in ports {
                if i32::from(window.first) + i32::from(window.step) * i32::from(window.count) == i32::from(port) {
                    window.count += 1;
                } else {
                    windows.push(window);
                    window = Window { first: port, step: cursor.step, count: 1 };
                }
            }
            windows.push(window);
        }
        windows
    }
}

/// `count` ports from `first` in steps of `step`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window {
    pub first: u16,
    pub step: i16,
    pub count: u16,
}
impl Window {
    /// Its ports from the first on.
    pub fn ports(&self) -> impl Iterator<Item = u16> {
        let (first, step) = (i32::from(self.first), i32::from(self.step));
        (0..i32::from(self.count)).map(move |index| (first + step * index) as u16)
    }
    pub fn holds(&self, port: u16) -> bool {
        let distance = i32::from(port) - i32::from(self.first);
        let step = i32::from(self.step);
        distance % step == 0 && (0..i32::from(self.count)).contains(&(distance / step))
    }
}

/// Which of the mappings made before a target a replayed aim may read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Holdout {
    /// All of them.
    Nothing,
    /// Those toward other destinations, an address and a port being one destination.
    Destination,
    /// Those toward other addresses, which is what is known about a peer never sent to.
    Address,
}

/// How a survey's own mappings fare against the aims read from the mappings before them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Replay {
    /// The aim held the mapping's port.
    pub held: u16,
    pub missed: u16,
    /// The mappings before it gave no ports to aim at.
    pub no_aim: u16,
    /// Fewer mappings came before it than a reading is asked to have.
    pub too_early: u16,
}

/// Replays a survey: for each new mapping, would the aim read from the mappings before it, for a
/// peer allowed `packets`, have held its port? `made` are the new mappings in the order made, each
/// made after the answer to the one before it was read.
pub fn replay(made: &[Sample], least: usize, holdout: Holdout, packets: u16) -> Replay {
    replay_with_window_limit(made, least, holdout, packets, usize::MAX)
}

pub(crate) fn replay_with_window_limit(made: &[Sample], least: usize, holdout: Holdout, packets: u16, window_limit: usize) -> Replay {
    let mut replay = Replay::default();
    for (index, target) in made.iter().enumerate() {
        let known: Vec<(u32, u16)> = made[..index]
            .iter()
            .filter(|earlier| match holdout {
                Holdout::Nothing => true,
                Holdout::Destination => earlier.observer != target.observer,
                Holdout::Address => earlier.observer.ip() != target.observer.ip(),
            })
            .map(|earlier| (earlier.sent_ms, earlier.mapped.port()))
            .collect();
        let aim = Model { address: *target.mapped.ip(), allocator: Allocator::of(&known) }.aim_with_window_limit(target.sent_ms, packets, window_limit);
        let outcome = match () {
            () if known.len() < least => &mut replay.too_early,
            () if aim.is_empty() => &mut replay.no_aim,
            () if aim.iter().any(|window| window.holds(target.mapped.port())) => &mut replay.held,
            () => &mut replay.missed,
        };
        *outcome += 1;
    }
    replay
}

/// The cursors behind allocations in the order they were made, the most used first, or `None`
/// when the ports are likelier draws.
fn cursors(allocations: &[(u32, u16)]) -> Option<Vec<Cursor>> {
    let (runs, odds) = runs(allocations);
    if odds <= 0.0 {
        return None;
    }
    let mut cursors: Vec<Cursor> = Vec::with_capacity(runs.len());
    let mut unresolved: Vec<&Run> = Vec::new();
    for run in &runs {
        if let Some(c) = cursor(run) {
            cursors.push(c);
        } else {
            unresolved.push(run);
        }
    }
    if cursors.is_empty() {
        return None;
    }
    // A port seen once — or multiple times within the same millisecond so its own timing cannot
    // name a direction — may be a cursor of its own. Keep it when the established cursors agree
    // on a signed step and its offsets (if more than one) are multiples of that step.
    let believed = |cursor: &Cursor| usize::from(cursor.landings) >= BELIEVED;
    let reference: Vec<Cursor> = if cursors.iter().any(believed) {
        cursors.iter().copied().filter(believed).collect()
    } else {
        cursors.clone()
    };
    if let Some(first) = reference.first() {
        let step = first.step;
        if reference.iter().all(|cursor| cursor.step == step) {
            let (foreign, watched_ms) = reference.iter().fold((0u16, 0u32), |(foreign, watched), cursor| {
                (foreign.saturating_add(cursor.foreign), watched + cursor.watched_ms)
            });
            let step_abs = step.unsigned_abs() as u32;
            for run in unresolved {
                let mut offsets: Vec<i32> = run.iter().map(|&(_, _, offset)| offset).collect();
                offsets.sort_unstable();
                offsets.dedup();
                if offsets.len() >= 2
                    && !offsets
                        .windows(2)
                        .all(|pair| ((pair[1] - pair[0]) as u32) % step_abs == 0)
                {
                    continue;
                }
                let end = if step < 0 { offsets[0] } else { offsets[offsets.len() - 1] };
                let Some(&(_, last, _)) = run.iter().find(|&&(_, _, offset)| offset == end) else {
                    continue;
                };
                let at_ms = run.iter().map(|&(at, _, _)| at).max().unwrap_or(0);
                cursors.push(Cursor {
                    last,
                    at_ms,
                    step,
                    landings: run.len() as u16,
                    foreign,
                    watched_ms,
                });
            }
        }
    }
    cursors.sort_by(|a, b| b.landings.cmp(&a.landings).then(b.at_ms.cmp(&a.at_ms)));
    Some(cursors)
}

/// The runs of ports that follow one another, and the logarithm of how many times likelier the
/// ports are as followers of cursors than as draws.
///
/// As a follower a port belongs to one of the runs so far, each as likely as another. Most often
/// it lies past one of the run's two ends, `g` ports out with a chance that falls as `1/g` up to
/// [`MAX_GAP`], which favours no step and no direction; now and then ([`LATE`]) it is a port
/// between the ends that no mapping holds yet. As the first of a cursor it may be any port. A
/// port joins the run that gives it the larger chance. As a draw, a port is one of those left in
/// a set as large as the span the ports cover, and no smaller than [`SMALLEST_SET`].
// Keep each run in signed offsets from its first port so its ends survive a wrap.
type Run = Vec<(u32, u16, i32)>;

fn runs(allocations: &[(u32, u16)]) -> (Vec<Run>, f64) {
    let ports = || allocations.iter().map(|&(_, port)| f64::from(port));
    let set = (ports().fold(f64::MIN, f64::max) - ports().fold(f64::MAX, f64::min) + 1.0).max(SMALLEST_SET);
    let every = f64::from(PORT_SPAN);
    let gaps: f64 = (1..=MAX_GAP).map(|gap| 1.0 / f64::from(gap)).sum();
    let mut runs: Vec<Run> = Vec::new();
    let mut odds = 0.0;
    for (index, &(at_ms, port)) in allocations.iter().enumerate() {
        // The chance of this port as a follower of each run, and the run that gives the most.
        let follows = runs
            .iter()
            .enumerate()
            .filter_map(|(run_index, run)| {
                let anchor = run[0].1;
                if (anchor < LOWEST_PORT) != (port < LOWEST_PORT) {
                    return None;
                }
                let offsets = || run.iter().map(|&(_, _, offset)| offset);
                let (low, high) = (offsets().min()?, offsets().max()?);
                let mid = (low + high) / 2;
                let offset = if anchor >= LOWEST_PORT {
                    mid + port_delta(wrap_port(anchor, i64::from(mid)), port)
                } else {
                    port_delta(anchor, port)
                };
                let beyond = (low - offset).max(offset - high);
                let chance = match beyond {
                    1..=MAX_GAP => (1.0 - LATE) / 2.0 / (f64::from(beyond) * gaps),
                    // A port a mapping already holds cannot be given again.
                    _ if beyond < 0 && run.iter().all(|&(_, member, _)| member != port) => LATE / f64::from(high - low + 1),
                    _ => return None,
                };
                Some((chance, run_index, offset))
            })
            .max_by(|a, b| a.0.total_cmp(&b.0));
        let drawn = 1.0 / (set - index as f64).max(1.0);
        match follows {
            Some((chance, run_index, offset)) => {
                odds += ((1.0 - NEW_CURSOR) / runs.len() as f64 * chance / drawn).ln();
                runs[run_index].push((at_ms, port, offset));
            }
            None => {
                if !runs.is_empty() {
                    odds += (NEW_CURSOR / every / drawn).ln();
                }
                // A port seen twice stays with the run that has it; any other begins one.
                match runs.iter_mut().find_map(|run| {
                    let offset = run.iter().find(|&&(_, member, _)| member == port)?.2;
                    Some((run, offset))
                }) {
                    Some((run, offset)) => run.push((at_ms, port, offset)),
                    None => runs.push(vec![(at_ms, port, 0)]),
                }
            }
        }
    }
    (runs, odds)
}

/// A run gives a cursor when its gaps support a step and its timing gives a direction.
fn cursor(run: &[(u32, u16, i32)]) -> Option<Cursor> {
    let times = || run.iter().map(|&(at_ms, _, _)| at_ms);
    let (first_ms, at_ms) = (times().min()?, times().max()?);
    let offsets_at = |time| run.iter().filter(move |&&(at, _, _)| at == time).map(|&(_, _, offset)| offset);
    let downward = if offsets_at(at_ms).max()? < offsets_at(first_ms).min()? {
        true
    } else if offsets_at(at_ms).min()? > offsets_at(first_ms).max()? {
        false
    } else {
        return None;
    };
    let mut offsets: Vec<i32> = run.iter().map(|&(_, _, offset)| offset).collect();
    offsets.sort_unstable();
    offsets.dedup();
    let divisor = offsets.windows(2).fold(0, |divisor, pair| gcd(divisor, (pair[1] - pair[0]) as u32));
    if !(1..=MAX_STEP).contains(&divisor) {
        return None;
    }
    let (low, high) = (offsets[0], offsets[offsets.len() - 1]);
    let foreign = (high - low) as u32 / divisor + 1 - offsets.len() as u32;
    let end = if downward { low } else { high };
    let last = run.iter().find(|&&(_, _, offset)| offset == end)?.1;
    let step = divisor as i16;
    Some(Cursor {
        last,
        at_ms,
        step: if downward { -step } else { step },
        landings: run.len() as u16,
        foreign: foreign.min(u32::from(u16::MAX)) as u16,
        watched_ms: at_ms - first_ms,
    })
}

/// The chance of each count of foreign allocations `lead_ms` after a cursor showed `foreign` of
/// them in `watched_ms`: the least count worth considering, and the chances from there up to the
/// greatest, leaving [`TAIL`] outside at each end. The count is negative binomial, which is a
/// Poisson count whose rate is known only through the watch (Jeffreys' prior on the rate), so a
/// short watch gives a wide range. `None` when the range would pass [`WIDEST_WINDOW`].
fn spread(foreign: u16, watched_ms: u32, lead_ms: u32) -> Option<(u32, Vec<f64>)> {
    if lead_ms == 0 {
        return Some((0, vec![1.0]));
    }
    let shape = f64::from(foreign) + 0.5;
    let watched = f64::from(watched_ms.max(1));
    let stay = watched / (watched + f64::from(lead_ms));
    let mut log_term = shape * stay.ln();
    let (mut total, mut low, mut terms) = (0.0, None, Vec::new());
    for count in 0..=WIDEST_WINDOW {
        let term = log_term.exp();
        if low.is_none() && total + term > TAIL {
            low = Some(count);
        }
        if low.is_some() {
            terms.push(term);
        }
        total += term;
        if total >= 1.0 - TAIL {
            return Some((low?, terms));
        }
        log_term += ((f64::from(count) + shape) / f64::from(count + 1)).ln() + (1.0 - stay).ln();
    }
    None
}

/// For each count up to `trials`, the chance that at least so many of `trials` land where each
/// lands with chance `share`, computed in log space around the mode so large `trials` never underflow.
fn at_least(trials: u16, share: f64) -> Vec<f64> {
    let n = usize::from(trials);
    let mut tail = vec![0.0; n + 1];
    if n == 0 || share <= 0.0 {
        tail[0] = 1.0;
        return tail;
    }
    if share >= 1.0 {
        tail.fill(1.0);
        return tail;
    }
    let mut ln_fact = vec![0.0f64; n + 1];
    for k in 1..=n {
        ln_fact[k] = ln_fact[k - 1] + (k as f64).ln();
    }
    let (ln_p, ln_q) = (share.ln(), (1.0 - share).ln());
    let mode = (((n + 1) as f64) * share).floor().clamp(0.0, n as f64) as usize;
    let log_pmf = |k: usize| {
        ln_fact[n] - ln_fact[k] - ln_fact[n - k] + (k as f64) * ln_p + ((n - k) as f64) * ln_q
    };
    let mut pmf = vec![0.0; n + 1];
    pmf[mode] = log_pmf(mode).exp();
    for k in (mode + 1)..=n {
        let lp = log_pmf(k);
        if lp < -745.0 {
            break;
        }
        pmf[k] = lp.exp();
    }
    for k in (0..mode).rev() {
        let lp = log_pmf(k);
        if lp < -745.0 {
            break;
        }
        pmf[k] = lp.exp();
    }
    let mut total = 0.0;
    for k in (0..=n).rev() {
        total += pmf[k];
        tail[k] = total.min(1.0);
    }
    tail[0] = 1.0;
    tail
}

fn gcd(a: u32, b: u32) -> u32 {
    if b == 0 { a } else { gcd(b, a % b) }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WAN: Ipv4Addr = Ipv4Addr::new(203, 0, 113, 7);
    /// The surveys of these tests ask every 400 ms, and their mappings are made 300 ms after the last.
    const EVERY_MS: u32 = 400;

    fn timed(ports: &[u16]) -> Vec<(u32, u16)> {
        ports.iter().enumerate().map(|(index, port)| (index as u32 * EVERY_MS, *port)).collect()
    }
    /// One sample for each port, from sockets and observers in turn.
    fn survey(sockets: u8, ports: &[u16]) -> Vec<Sample> {
        ports
            .iter()
            .enumerate()
            .map(|(index, port)| Sample {
                socket: u16::from(index as u8 % sockets),
                local_port: 50_000 + index as u16 % u16::from(sockets),
                observer: SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 1 + (index / sockets as usize) as u8), 3478),
                sent_ms: index as u32 * EVERY_MS,
                mapped: SocketAddrV4::new(WAN, *port),
            })
            .collect()
    }
    fn model(sockets: u8, ports: &[u16]) -> Model {
        Model::read(&survey(sockets, ports)).unwrap()
    }
    fn lead(ports: usize) -> u32 {
        (ports as u32 - 1) * EVERY_MS + 300
    }
    fn counter(last: u16, at_ms: u32, step: i16, landings: u16, foreign: u16) -> Allocator {
        Allocator::Cursors(vec![Cursor { last, at_ms, step, landings, foreign, watched_ms: at_ms }])
    }
    /// The least and greatest count of foreign allocations worth considering.
    fn range(foreign: u16, watched_ms: u32, lead_ms: u32) -> Option<(u32, u32)> {
        spread(foreign, watched_ms, lead_ms).map(|(low, terms)| (low, low + terms.len() as u32 - 1))
    }

    #[test]
    fn reads_a_point_a_counter_and_draws() {
        assert_eq!(model(1, &[40_000, 40_000, 40_000]).allocator, Allocator::Point { port: 40_000, preserved: false });
        assert_eq!(model(1, &[50_000, 50_000, 50_000]).allocator, Allocator::Point { port: 50_000, preserved: true });
        assert_eq!(model(1, &[40_000, 40_002, 40_004]).allocator, counter(40_004, 800, 2, 3, 0));
        assert_eq!(model(1, &[40_000, 39_999, 39_998]).allocator, counter(39_998, 800, -1, 3, 0));
        // Other traffic took 2, 0, 3, 1 and 1 allocations between six of ours.
        assert_eq!(model(2, &[40_000, 40_003, 40_004, 40_008, 40_010, 40_012]).allocator, counter(40_012, 2_000, 1, 6, 7));
        assert_eq!(model(2, &[51_200, 60_011, 50_333, 64_100, 57_000, 52_048]).allocator, Allocator::Drawn { low: 50_333, high: 64_100 });
        // One observer says nothing about dependence, and two addresses are not one NAT.
        let mut one = survey(1, &[40_000, 40_001]);
        one[1].observer = one[0].observer;
        assert_eq!(Model::read(&one), Err(Unusable::TooFew));
        let mut two = survey(1, &[40_000, 40_001]);
        two[1].mapped = SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 8), 40_001);
        assert_eq!(Model::read(&two), Err(Unusable::AddressesDiffer));
    }

    #[test]
    fn reads_several_cursors_and_keeps_draws_apart() {
        // A survey from the field: one cursor read four times, two read twice and three ports alone.
        let field = timed(&[14_194, 35_377, 8_225, 14_195, 35_379, 8_226, 14_197, 55_758, 14_198, 30_277, 14_418]);
        let Allocator::Cursors(cursors) = Allocator::of(&field) else { panic!("not cursors") };
        assert_eq!(cursors.iter().map(|cursor| (cursor.last, cursor.landings)).collect::<Vec<_>>(), [(14_198, 4), (8_226, 2), (35_379, 2), (14_418, 1), (30_277, 1), (55_758, 1)]);
        // Mappings that reached the NAT in another order than they were made are the same cursor.
        assert_eq!(Allocator::of(&[(0, 30_001), (0, 30_000), (500, 30_003), (500, 30_002)]), Allocator::Cursors(vec![Cursor { last: 30_003, at_ms: 500, step: 1, landings: 4, foreign: 0, watched_ms: 500 }]));
        // Eighteen draws from the whole range with two that fell close together are still draws.
        let wide = timed(&[51_200, 60_011, 50_333, 64_100, 57_000, 52_048, 9_100, 23_456, 31_000, 44_777, 12_345, 38_080, 60_020, 27_001, 5_150, 47_900, 19_090, 35_555]);
        assert_eq!(Allocator::of(&wide), Allocator::Drawn { low: 5_150, high: 64_100 });
        // So is a crowd inside a carrier's block of a thousand ports, where many come close by chance.
        let block = timed(&[20_512, 20_101, 20_877, 20_530, 20_120, 20_333, 20_890, 20_050, 20_700, 20_345, 20_990, 20_560, 20_222, 20_130, 20_640, 20_015, 20_800, 20_410]);
        assert!(matches!(Allocator::of(&block), Allocator::Drawn { .. }));
    }

    #[test]
    fn a_block_is_aimed_at_whole_and_draws_from_everywhere_not_at_all() {
        // A field survey: forty-two mappings toward nine destinations, all inside fifty-seven ports.
        let block = Model { address: Ipv4Addr::LOCALHOST, allocator: Allocator::Drawn { low: 60_523, high: 60_579 } };
        // Packets to spare reach equally past both ends of what was seen.
        assert_eq!(block.aim(0, 64), [Window { first: 60_520, step: 1, count: 63 }]);
        // Fewer packets than ports seen take the middle.
        assert_eq!(block.aim(0, 16), [Window { first: 60_543, step: 1, count: 16 }]);
        // The model only aims at ports from LOWEST_PORT up, even when a draw was below it.
        let low = model(1, &[900, 940, 910, 935, 920, 930, 905, 925]);
        for (packets, count) in [(64, 0), (16, 0), (256, 24)] {
            let windows = low.aim(0, packets);
            let aimed: u32 = windows.iter().map(|window| u32::from(window.count)).sum();
            assert!(aimed <= u32::from(packets));
            assert_eq!(aimed, count);
            assert!(windows.iter().all(|window| window.first >= LOWEST_PORT));
        }
        let everywhere = Model { address: Ipv4Addr::LOCALHOST, allocator: Allocator::Drawn { low: 5_150, high: 64_100 } };
        assert!(everywhere.aim(0, 1024).is_empty());
    }

    #[test]
    fn draws_seldom_pass_for_cursors() {
        // Draws from `set` ports in a row, with or without giving a port twice, from a seed.
        let draws = |seed: u64, set: u64, count: usize, again: bool| {
            let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
            let mut ports: Vec<u16> = Vec::new();
            while ports.len() < count {
                state ^= state >> 12;
                state ^= state << 25;
                state ^= state >> 27;
                let port = (20_000 + (state.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 33) % set) as u16;
                if again || !ports.contains(&port) {
                    ports.push(port);
                }
            }
            timed(&ports)
        };
        for (set, count, again) in [(64, 18, true), (64, 32, true), (64, 18, false), (1_000, 18, false), (64_000, 18, false), (64_000, 40, false)] {
            let surveys = 4_000;
            let read = (0..surveys).filter(|seed| matches!(Allocator::of(&draws(*seed, set, count, again)), Allocator::Cursors(_))).count();
            assert!(read * 20 <= surveys as usize, "{read} of {surveys} surveys of {count} draws from {set} were read as cursors");
        }
    }

    #[test]
    fn an_aim_follows_the_traffic_and_fits_the_packets() {
        // Nothing foreign in six seconds: 300 ms on, the next port or one of the two after it.
        assert_eq!(range(0, 6_000, 300), Some((0, 2)));
        // Fourteen in two seconds is seven a second: about two in 300 ms.
        let (low, high) = range(14, 2_000, 300).unwrap();
        assert!(low == 0 && (8..=11).contains(&high));
        // Nothing is predicted for no time, and heavy unknown traffic has no range.
        assert_eq!(range(40, 100, 0), Some((0, 0)));
        assert_eq!(range(2_000, 1_000, 2_000), None);

        let busy = model(2, &[40_000, 40_003, 40_004, 40_008, 40_010, 40_012]);
        let (low, high) = range(7, 2_000, 300).unwrap();
        assert_eq!(busy.aim(lead(6), 1_024), [Window { first: 40_012 + 1 + low as u16, step: 1, count: (high - low + 1) as u16 }]);
        // A counter past the last port wraps cleanly to `LOWEST_PORT..`, while draws give nothing.
        let wrapped = model(1, &[65_533, 65_534, 65_535]).aim(lead(3), 1_024);
        assert_eq!(wrapped.len(), 1);
        assert_eq!(wrapped[0].first, LOWEST_PORT);
        assert_eq!(wrapped[0].step, 1);
        assert!(wrapped[0].count >= 3);
        // The first predicted port can already be past the wrap.
        assert_eq!(model(1, &[65_533, 65_534, 65_535]).aim(800, 1), [Window { first: LOWEST_PORT, step: 1, count: 1 }]);
        assert!(model(2, &[51_200, 60_011, 50_333, 64_100, 57_000, 52_048]).aim(lead(6), 1_024).is_empty());

        // Sixty foreign allocations in a tenth of a second: a tenth of a second on, the cursor may
        // stand anywhere over more ports than 64 packets reach. The peer gets the 64 around the
        // likeliest, sixty past the cursor.
        let heavy = |last, landings| Cursor { last, at_ms: 1_000, step: 1, landings, foreign: 60, watched_ms: 100 };
        let (low, high) = range(60, 100, 100).unwrap();
        assert!(high - low + 1 > 64);
        let windows = Model { address: WAN, allocator: Allocator::Cursors(vec![heavy(40_000, 5)]) }.aim(1_100, 64);
        assert_eq!((windows.len(), windows[0].count), (1, 64));
        assert!(windows[0].holds(40_060) && !windows[0].holds(40_001));
        // Two cursors share the packets by what each port is worth: the one used more gets more.
        let shared = Model { address: WAN, allocator: Allocator::Cursors(vec![heavy(40_000, 9), heavy(50_000, 3)]) }.aim(1_100, 64);
        assert_eq!(shared.iter().map(|window| window.count).sum::<u16>(), 64);
        assert!(shared[0].count > shared[1].count && shared[1].count > 0);
        // A window counts its ports in its own direction.
        let down = Window { first: 39_997, step: -1, count: 3 };
        assert!(down.holds(39_997) && down.holds(39_995) && !down.holds(39_994) && !down.holds(39_998));
    }

    #[test]
    fn cursor_surveys_and_aims_wrap_in_both_directions() {
        for (ports, last, step) in [([65_534, 1_024, 1_026], 1_026, 2), ([1_025, 65_535, 65_533], 65_533, -2)] {
            assert_eq!(model(1, &ports).allocator, counter(last, 800, step, 3, 0));
        }
        for (last, step, before, after) in [(65_532, 2, 65_534, 1_024), (1_026, -2, 1_024, 65_534)] {
            let model = Model { address: WAN, allocator: counter(last, 800, step, 3, 0) };
            assert_eq!(model.aim(lead(3), 2), [
                Window { first: before, step, count: 1 },
                Window { first: after, step, count: 1 },
            ]);
            assert_eq!(model.meet(lead(3), 2), Some(after));
            assert_eq!(model.aim_with_window_limit(lead(3), 2, 1), [Window { first: before, step, count: 1 }]);
        }
    }

    #[test]
    fn unequal_gaps_with_a_supported_step_count_foreign_traffic() {
        for (ports, step, next) in [
            ([10_000, 10_002, 10_006], 2, 10_008),
            ([65_532, 65_534, 1_026], 2, 1_028),
            ([1_027, 1_025, 65_533], -2, 65_531),
        ] {
            let model = model(1, &ports);
            assert_eq!(model.allocator, counter(ports[2], 800, step, 3, 1));
            assert_eq!(model.aim(800, 1), [Window { first: next, step, count: 1 }]);
        }
    }

    #[test]
    fn named_windows_use_the_limit_before_ports_are_selected() {
        let mut cursors = vec![Cursor { last: 65_532, at_ms: 800, step: 2, landings: 20, foreign: 0, watched_ms: 800 }];
        for last in [12_000, 16_000, 20_000, 24_000, 28_000, 32_000, 36_000] {
            cursors.push(Cursor { last, landings: 1, ..cursors[0] });
        }
        // Put the wrapping cursor last, so truncating the output would lose one segment.
        cursors.rotate_left(1);
        let model = Model { address: WAN, allocator: Allocator::Cursors(cursors) };
        assert_eq!(model.aim(lead(3), 256).len(), 9);
        let windows = model.aim_with_window_limit(lead(3), 256, 8);
        assert_eq!(windows.len(), 8);
        assert!(windows.iter().any(|window| window.holds(65_534)));
        assert!(windows.iter().any(|window| window.holds(1_024)));
        assert!(windows.iter().map(|window| window.count).sum::<u16>() <= 256);
    }

    #[test]
    fn a_cursor_needs_a_supported_step_and_direction() {
        let model = model(1, &[65_500, 65_520, 1_028]);
        assert!(matches!(model.allocator, Allocator::Drawn { .. }));
        assert!(model.aim(lead(3), 256).is_empty());
        assert!(matches!(Allocator::of(&[(0, 65_534), (0, 1_024), (0, 1_026)]), Allocator::Drawn { .. }));
    }

    #[test]
    fn the_port_to_meet_on_is_as_far_on_as_the_sockets_and_the_traffic_carry_a_cursor() {
        // Every socket on the one cursor: eight sockets take the next eight ports, and the eighth
        // is still taken when up to seven foreign mappings come first. No nearer port is surer.
        let quiet = Model { address: WAN, allocator: counter(40_000, 6_000, 1, 6, 0) };
        assert_eq!(quiet.meet(6_300, 8), Some(40_008));
        assert_eq!(quiet.meet(6_300, 32), Some(40_032));
        // A cursor counting down is met below it.
        assert_eq!(Model { address: WAN, allocator: counter(40_000, 6_000, -2, 6, 0) }.meet(6_300, 8), Some(39_984));
        // Of two cursors used alike, either may get few of sixteen sockets: the port is a near one.
        let two = |landings| Cursor { last: 40_000, at_ms: 6_000, step: 1, landings, foreign: 0, watched_ms: 6_000 };
        let shared = Model { address: WAN, allocator: Allocator::Cursors(vec![two(6), Cursor { last: 50_000, ..two(6) }]) };
        let port = shared.meet(6_300, 16).unwrap();
        assert!((40_001..=40_003).contains(&port) || (50_001..=50_003).contains(&port), "{port}");
        // The middle of a block, and nothing for a point or for draws from everywhere.
        assert_eq!(Model { address: WAN, allocator: Allocator::Drawn { low: 60_523, high: 60_579 } }.meet(0, 8), Some(60_551));
        assert_eq!(Model { address: WAN, allocator: Allocator::Drawn { low: 5_150, high: 64_100 } }.meet(0, 8), None);
        assert_eq!(model(1, &[40_000, 40_000, 40_000]).meet(0, 8), None);
        // The chances of at least none, one, two and three of three at a half each.
        let tail = at_least(3, 0.5);
        for (got, want) in tail.iter().zip([1.0, 0.875, 0.5, 0.125]) {
            assert!((got - want).abs() < 1e-12, "got {tail:?}");
        }
        // Large trial count never underflows around the mode.
        let big = at_least(1024, 0.5);
        assert!((big[0] - 1.0).abs() < 1e-12);
        assert!((big[512] - 0.51247).abs() < 0.01, "big[512] = {}", big[512]);
        assert!(big[1024] >= 0.0 && big[1024] < 1e-100);
    }

    #[test]
    fn wrap_around_and_step_hygiene() {
        assert_eq!(wrap_port(65_535, 1), LOWEST_PORT);
        assert_eq!(wrap_port(LOWEST_PORT, -1), u16::MAX);
        // Upward wrap across 65535 -> 1024 stays one cursor with zero foreign count.
        assert_eq!(
            model(1, &[65_534, 65_535, 1_024, 1_025]).allocator,
            counter(1_025, 1_200, 1, 4, 0)
        );
        // Downward wrap across 1024 -> 65535 stays one cursor with zero foreign count.
        assert_eq!(
            model(1, &[1_025, 1_024, 65_535, 65_534]).allocator,
            counter(65_534, 1_200, -1, 4, 0)
        );
        // Aim that straddles the wrap splits into two strictly linear windows inside [1024..=65535].
        let straddle = model(1, &[65_532, 65_533, 65_534]).aim(lead(3), 1_024);
        assert_eq!(straddle.len(), 2, "{straddle:?}");
        assert_eq!(straddle[0], Window { first: 65_535, step: 1, count: 1 });
        assert_eq!(straddle[1].first, LOWEST_PORT);
        assert_eq!(straddle[1].step, 1);
        for w in &straddle {
            let last = i32::from(w.first) + i32::from(w.step) * (i32::from(w.count) - 1);
            assert!(w.count > 0 && w.first >= LOWEST_PORT && (i32::from(LOWEST_PORT)..=i32::from(u16::MAX)).contains(&last));
        }
        // MAX_STEP hygiene: 16 < divisor <= MAX_GAP must NOT force step = 1 with fake foreign.
        assert!(matches!(
            Allocator::of(&timed(&[10_000, 40_000, 40_020, 40_040])),
            Allocator::Drawn { .. }
        ));
    }

    #[test]
    fn granularity_filtering_and_port_block_inference() {
        // 1-IP dual-port survey must NOT claim EndpointIndependent (fixes ADM-as-Point bug).
        let one_ip = [
            Sample { socket: 0, local_port: 50_000, observer: "198.51.100.1:3478".parse().unwrap(), sent_ms: 0, mapped: SocketAddrV4::new(WAN, 40_000) },
            Sample { socket: 0, local_port: 50_000, observer: "198.51.100.1:3479".parse().unwrap(), sent_ms: 10, mapped: SocketAddrV4::new(WAN, 40_000) },
        ];
        assert_eq!(granularity(&one_ip), Ok(Granularity::AddressDependent));

        // Multi-IP same port -> EndpointIndependent.
        assert_eq!(granularity(&survey(1, &[40_000, 40_000, 40_000])), Ok(Granularity::EndpointIndependent));

        // Multi-IP differing + same-IP dual-port preserving -> AddressDependent.
        let adm = [
            Sample { socket: 0, local_port: 50_000, observer: "198.51.100.1:3478".parse().unwrap(), sent_ms: 0, mapped: SocketAddrV4::new(WAN, 40_000) },
            Sample { socket: 0, local_port: 50_000, observer: "198.51.100.1:3479".parse().unwrap(), sent_ms: 10, mapped: SocketAddrV4::new(WAN, 40_000) },
            Sample { socket: 0, local_port: 50_000, observer: "198.51.100.2:3478".parse().unwrap(), sent_ms: 20, mapped: SocketAddrV4::new(WAN, 40_001) },
        ];
        assert_eq!(granularity(&adm), Ok(Granularity::AddressDependent));

        // Same-IP dual-port differing -> AddressAndPortDependent.
        let apdm = [
            Sample { socket: 0, local_port: 50_000, observer: "198.51.100.1:3478".parse().unwrap(), sent_ms: 0, mapped: SocketAddrV4::new(WAN, 40_000) },
            Sample { socket: 0, local_port: 50_000, observer: "198.51.100.1:3479".parse().unwrap(), sent_ms: 10, mapped: SocketAddrV4::new(WAN, 40_001) },
            Sample { socket: 0, local_port: 50_000, observer: "198.51.100.2:3478".parse().unwrap(), sent_ms: 20, mapped: SocketAddrV4::new(WAN, 40_002) },
        ];
        assert_eq!(granularity(&apdm), Ok(Granularity::AddressAndPortDependent));

        // RFC 5780 filtering probes.
        assert_eq!(Filtering::from_probes(Some(true), Some(true)), Filtering::EndpointIndependent);
        assert_eq!(Filtering::from_probes(Some(true), None), Filtering::EndpointIndependent);
        assert_eq!(Filtering::from_probes(Some(false), Some(true)), Filtering::AddressDependent);
        assert_eq!(Filtering::from_probes(None, Some(true)), Filtering::AddressDependent);
        assert_eq!(Filtering::from_probes(Some(false), Some(false)), Filtering::AddressAndPortDependent);
        assert_eq!(Filtering::from_probes(Some(false), None), Filtering::Unknown);
        assert_eq!(Filtering::from_probes(None, Some(false)), Filtering::Unknown);
        assert_eq!(Filtering::from_probes(None, None), Filtering::Unknown);

        // Unaligned real-world block 60523..=60579 across 3 observer IPs.
        let mut state = 42u64;
        let block_samples: Vec<Sample> = (0..24u32)
            .map(|i| {
                state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
                let port = 60_523 + ((state >> 33) % 57) as u16;
                Sample {
                    socket: (i / 3) as u16,
                    local_port: 50_000 + (i / 3) as u16,
                    observer: SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 1 + (i % 3) as u8), 3478),
                    sent_ms: i * 50,
                    mapped: SocketAddrV4::new(WAN, port),
                }
            })
            .collect();
        let pb = port_block(&block_samples).expect("real-world unaligned block");
        assert!(pb.observed_low >= 60_523 && pb.observed_high <= 60_579);
        assert!(pb.low <= 60_523 && pb.high >= 60_579 && pb.len() <= 128);

        // Full-range draws do not produce a PortBlock.
        let wide = survey(2, &[51_200, 60_011, 50_333, 64_100, 57_000, 52_048, 9_100, 23_456, 31_000, 44_777, 12_345, 38_080]);
        assert!(port_block(&wide).is_none());

        // landing_ports with 1024 flows on 2 shared cursors ranks without underflow.
        let two = |last| Cursor { last, at_ms: 1_000, step: 1, landings: 6, foreign: 0, watched_ms: 1_000 };
        let shared = Model { address: WAN, allocator: Allocator::Cursors(vec![two(40_000), two(50_000)]) };
        let ranked = shared.landing_ports(1_300, 1024, 1024);
        assert_eq!(ranked.len(), 1024);
        assert!(ranked[0].1 > 0.99, "top prob = {}", ranked[0].1);
        assert!(ranked.iter().all(|&(_, p)| p.is_finite() && (0.0..=1.0).contains(&p)));
    }

    #[test]
    fn a_replay_judges_each_mapping_by_what_came_before_it() {
        let observer = |index: u8| SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 1 + index / 2), 3478 + u16::from(index % 2));
        let sample = |index: u32, port: u16| Sample { socket: index as u16, local_port: 50_000, observer: observer(index as u8 % 4), sent_ms: index * 100, mapped: SocketAddrV4::new(WAN, port) };
        // One counter read eight times toward four destinations on two addresses, then a ninth.
        let mut made: Vec<Sample> = (0..9).map(|index| sample(index, 40_000 + index as u16)).collect();
        // The first eight have too little before them, which is not a miss; the ninth is held.
        assert_eq!(replay(&made, 8, Holdout::Nothing, 1_024), Replay { held: 1, too_early: 8, ..Replay::default() });
        // Asked for four before it, more are judged, whichever the aim may read: other
        // destinations, or other addresses, which leaves fewer.
        assert_eq!(replay(&made, 4, Holdout::Destination, 1_024), Replay { held: 4, too_early: 5, ..Replay::default() });
        assert_eq!(replay(&made, 4, Holdout::Address, 1_024), Replay { held: 3, too_early: 6, ..Replay::default() });
        // A tenth on a counter nothing showed is missed, and one after draws has nothing to be held by.
        made.push(sample(9, 45_000));
        assert_eq!(replay(&made, 8, Holdout::Nothing, 1_024), Replay { held: 1, missed: 1, too_early: 8, ..Replay::default() });
        let drawn: Vec<Sample> = [51_200, 60_011, 50_333, 64_100, 57_000].iter().enumerate().map(|(index, port)| sample(index as u32, *port)).collect();
        assert_eq!(replay(&drawn, 4, Holdout::Nothing, 1_024), Replay { no_aim: 1, too_early: 4, ..Replay::default() });
    }
}
