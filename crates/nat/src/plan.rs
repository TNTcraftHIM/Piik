//! What two sides do to meet, from what each read of its own NAT.
//!
//! A side whose socket shows one port to every destination keeps that socket, and its peer sends
//! to the port. A side whose sockets take a new port for each destination opens several toward
//! its peer, and the peer has to find a port one of them took. Where the survey shows that those
//! ports can be named, the side says where: a peer with one port searches there first, and a peer
//! that has no one port either is given a single port to meet on. Where they cannot be named,
//! this plan searches for them from a peer with one port, across the whole range.
//!
//! Whether ports can be named toward a destination never sent to is read from the survey itself:
//! each of its mappings is judged by the aim read from the mappings made before it toward other
//! addresses. In the field, networks whose counters serve every destination were held in four of
//! five or more, and networks with a counter for each destination in fewer than one of three.
//!
//! A name is a hint. A survey judges only the destinations it asked: where a NAT keeps a counter
//! for each group of destinations and every observer falls in one group, the survey reads one
//! counter for all, and a peer in another group is not where the name says. So a search goes on
//! from the named ports to the whole range. A wrong name adds packets and time before that range;
//! the active deadline still applies. Two sides that meet on named ports and miss have what they
//! had before, no prepared path.
use crate::mapping::{
    self, made, replay_with_window_limit, Allocator, Filtering, Granularity, Holdout, Model,
    PortBlock, Sample, Unusable, Window, PORT_SPAN,
};
use crate::search;

/// The packets a searching side spends on named ports before the whole range, and the budget a
/// survey's own mappings are judged with.
pub const NAMED_PACKETS: u16 = 256;
/// The sockets a side opens toward the one port of a peer that has no one port to give.
pub const MEET_SOCKETS: u16 = 32;
/// The sockets a survey asks from when its first showed another port to another destination.
/// With four, simulated surveys told three counters apart in two of three and read a counter
/// that cannot be named as one that can.
pub const SURVEY_SOCKETS: u16 = 8;
/// One socket of a survey asks this long after the one before it. At this pace a counter that
/// other traffic moves four hundred ports a second is still read as one counter; at 150 ms that
/// ends near two hundred.
pub const SURVEY_EVERY_MS: u32 = 60;
/// The sockets a side that named its ports has open when its peer begins to search: enough for
/// the search to find one among the named ports while the rest open.
pub const READY_SOCKETS: u16 = 8;
/// A mapping is judged when at least this many were made before it toward other addresses.
const KNOWN_BEFORE: usize = 4;
/// Fewer judged mappings than this say nothing either way.
const JUDGED: u16 = 4;
/// Maximum per-side flows allowed for bounded collision plans (`BlockCollide`).
pub const MAX_COLLIDE_FLOWS: u16 = 1024;
/// Target expected symmetric 4-tuple collisions (`1 - exp(-4) ≈ 98.2%`) before capping at [`MAX_COLLIDE_FLOWS`].
pub const TARGET_COLLISION_LAMBDA: f64 = 4.0;
/// Minimum expected collisions required to attempt a bounded collision plan (`1 - exp(-0.5) ≈ 39.3%`).
pub const MIN_COLLISION_LAMBDA: f64 = 0.5;
/// Standard pool size for random / one-sided searches.
pub const POOL_SOCKETS: u16 = 256;
/// Maximum single-socket window width for `ADM+APDF(Cursors) × Random` weighted pooling.
const ADM_CURSOR_MAX_WINDOW: u16 = 16;

/// What a side tells its peer of where its sockets can be found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Told {
    /// One mapping whatever the destination: the survey's socket, kept, on this port.
    Point(u16),
    /// New sockets take ports that can be named: the ports to search for one of several sockets,
    /// and the one port likeliest to be taken by one of [`MEET_SOCKETS`].
    Named { windows: Vec<Window>, meet: u16 },
    /// New sockets take ports nobody can name before they are made.
    Unnamed,
}

/// Reads what to tell a peer from a survey, for sockets opened `lead_ms` after the survey began.
pub fn tell(samples: &[Sample], lead_ms: u32) -> Result<Told, Unusable> {
    tell_with_window_limit(samples, lead_ms, usize::MAX)
}

/// Reads an observation under the adapter's limit on linear windows.
pub fn tell_with_window_limit(samples: &[Sample], lead_ms: u32, window_limit: usize) -> Result<Told, Unusable> {
    let model = Model::read(samples)?;
    if let Allocator::Point { port, .. } = model.allocator {
        return Ok(Told::Point(port));
    }
    let judged = replay_with_window_limit(&made(samples), KNOWN_BEFORE, Holdout::Address, NAMED_PACKETS, window_limit);
    let all = judged.held + judged.missed + judged.no_aim;
    let windows = model.aim_with_window_limit(lead_ms, NAMED_PACKETS, window_limit);
    Ok(match model.meet(lead_ms, MEET_SOCKETS) {
        Some(meet) if all >= JUDGED && judged.held * 3 >= all * 2 && !windows.is_empty() => Told::Named { windows, meet },
        _ => Told::Unnamed,
    })
}

/// What a side does toward its peer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Part {
    /// Keeps the survey's socket and sends to the peer's one port.
    Send { port: u16 },
    /// Keeps the survey's socket and sends to these ports of the peer, then to the whole range
    /// in the search order.
    Search { named: Vec<Window> },
    /// Opens sockets toward the peer's one port, one after another until one is found.
    Pool { port: u16 },
    /// Opens [`MEET_SOCKETS`] sockets toward this one port of the peer.
    Meet { port: u16 },
}

/// The predictive part of the side that told `local` toward the peer that told `remote`.
/// `None` leaves the adapter to check retained measured endpoints: these mapping samples
/// do not establish filtering behavior or prove that a direct path is impossible.
pub fn part(local: &Told, remote: &Told) -> Option<Part> {
    Some(match (local, remote) {
        (Told::Point(_), Told::Point(port)) => Part::Send { port: *port },
        (Told::Point(_), Told::Named { windows, .. }) => Part::Search { named: windows.clone() },
        (Told::Point(_), Told::Unnamed) => Part::Search { named: Vec::new() },
        (Told::Named { .. } | Told::Unnamed, Told::Point(port)) => Part::Pool { port: *port },
        (Told::Named { .. }, Told::Named { meet, .. }) => Part::Meet { port: *meet },
        (Told::Named { .. }, Told::Unnamed) | (Told::Unnamed, _) => return None,
    })
}

/// Allocator summary carried in a [`Profile`].
#[derive(Clone, Debug, PartialEq)]
pub enum Allocation {
    /// Endpoint-independent mapping: one external port per local socket.
    Point(u16),
    /// Predictable cursor(s) that passed cross-address holdout.
    Cursors {
        windows: Vec<Window>,
        meet: u16,
        model: Model,
        lead_ms: u32,
    },
    /// Bounded CGNAT Port Block Allocation that passed cross-address holdout.
    Block(PortBlock),
    /// Unpredictable full-range allocation.
    Random,
}

/// Complete RFC 4787/5780 NAT profile inferred from a survey and filtering probes.
#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    pub granularity: Granularity,
    pub filtering: Filtering,
    pub allocation: Allocation,
}

/// Builds a [`Profile`] from survey samples, measured [`Filtering`], and target `lead_ms`.
pub fn profile(samples: &[Sample], filtering: Filtering, lead_ms: u32) -> Result<Profile, Unusable> {
    profile_with_window_limit(samples, filtering, lead_ms, usize::MAX)
}

/// Builds a [`Profile`] under the adapter's limit on linear windows.
pub fn profile_with_window_limit(
    samples: &[Sample],
    filtering: Filtering,
    lead_ms: u32,
    window_limit: usize,
) -> Result<Profile, Unusable> {
    let granularity = mapping::granularity(samples)?;
    let model = Model::read(samples)?;
    if granularity == Granularity::EndpointIndependent {
        let port = match model.allocator {
            Allocator::Point { port, .. } => port,
            _ => samples.iter().min_by_key(|s| s.sent_ms).ok_or(Unusable::TooFew)?.mapped.port(),
        };
        return Ok(Profile { granularity, filtering, allocation: Allocation::Point(port) });
    }
    if matches!(model.allocator, Allocator::Cursors(_)) {
        let judged = replay_with_window_limit(&made(samples), KNOWN_BEFORE, Holdout::Address, NAMED_PACKETS, window_limit);
        let all = judged.held + judged.missed + judged.no_aim;
        let windows = model.aim_with_window_limit(lead_ms, NAMED_PACKETS, window_limit);
        if let Some(meet) = model.meet(lead_ms, MEET_SOCKETS) {
            if all >= JUDGED && judged.held * 3 >= all * 2 && !windows.is_empty() {
                return Ok(Profile {
                    granularity,
                    filtering,
                    allocation: Allocation::Cursors { windows, meet, model, lead_ms },
                });
            }
        }
    }
    if let Some(block) = mapping::port_block(samples) {
        return Ok(Profile { granularity, filtering, allocation: Allocation::Block(block) });
    }
    Ok(Profile { granularity, filtering, allocation: Allocation::Random })
}

/// Action chosen by [`hyperplan`] for one side of a peer pair.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    /// Keep one socket and send directly to the peer's known external port.
    Send { port: u16 },
    /// Keep one socket, send one priming packet to the peer's IP (any port) to open an ADF/EIF
    /// pinhole, and accept + reply to the peer's incoming packet on the same socket.
    PrimeAndAccept,
    /// Keep one socket and probe `focused` ports first, optionally followed by a full-range search.
    Search { focused: Vec<u16>, fallback_full_range: bool },
    /// Open `sockets` sockets, sending from each toward `targets` (`targets[i % targets.len()]`,
    /// or a dummy port on the peer's IP when `targets` is empty).
    Pool { targets: Vec<u16>, sockets: u16 },
    /// Open [`MEET_SOCKETS`] sockets toward the peer's predicted meet port.
    Meet { port: u16 },
    /// Open `sockets` sockets sending `total_flows` distinct `(socket, target_port)` probes over
    /// `targets` (via [`search::block_flows`]).
    BlockCollide { targets: Vec<u16>, sockets: u16, total_flows: u16 },
}

fn is_relaxed_filter(filtering: Filtering) -> bool {
    matches!(filtering, Filtering::EndpointIndependent | Filtering::AddressDependent)
}

fn window_ports(windows: &[Window]) -> Vec<u16> {
    let mut ports = Vec::new();
    for port in windows.iter().flat_map(Window::ports) {
        if !ports.contains(&port) {
            ports.push(port);
        }
    }
    ports
}

fn adm_block_eligible(block: &PortBlock) -> bool {
    block.observed_len() <= MAX_COLLIDE_FLOWS
}

/// Allocates `sockets` pool targets across single-socket landing probabilities via greedy concave
/// marginal-gain water-filling to maximize expected collision against a 1,024-port search.
fn weighted_pool_targets(model: &Model, lead_ms: u32, windows: &[Window], sockets: u16) -> Vec<u16> {
    let mut dist = model.landing_ports(lead_ms, 1, ADM_CURSOR_MAX_WINDOW);
    if dist.is_empty() {
        let ports = window_ports(windows);
        if ports.is_empty() {
            return Vec::new();
        }
        let p = 1.0 / ports.len() as f64;
        dist = ports.into_iter().map(|port| (port, p)).collect();
    }
    let q = f64::from(MAX_COLLIDE_FLOWS) / f64::from(PORT_SPAN);
    let mut marginals: Vec<f64> = dist.iter().map(|&(_, p)| p * q).collect();
    let mut counts = vec![0u16; dist.len()];
    for _ in 0..sockets {
        let Some((best, _)) = marginals.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)) else {
            break;
        };
        counts[best] += 1;
        marginals[best] *= 1.0 - q;
    }
    let mut out = Vec::with_capacity(usize::from(sockets));
    for (&(port, _), &count) in dist.iter().zip(&counts) {
        for _ in 0..count {
            out.push(port);
        }
    }
    out
}

/// Symmetric RFC 4787-sound planning ladder for `(initiator = a, responder = b)`.
fn hyperplan_pair(a: &Profile, b: &Profile) -> Option<(Action, Action)> {
    // 1. Point x Point -> Send
    if let (Allocation::Point(pa), Allocation::Point(pb)) = (&a.allocation, &b.allocation) {
        return Some((Action::Send { port: *pb }, Action::Send { port: *pa }));
    }

    // 2. Point+(ADF|EIF) x non-Point -> PrimeAndAccept / Send (1-RTT, 100%)
    if let Allocation::Point(pa) = a.allocation {
        if is_relaxed_filter(a.filtering) {
            return Some((Action::PrimeAndAccept, Action::Send { port: pa }));
        }
    }
    if let Allocation::Point(pb) = b.allocation {
        if is_relaxed_filter(b.filtering) {
            return Some((Action::Send { port: pb }, Action::PrimeAndAccept));
        }
    }

    // 3. Point+APDF x Cursors|Block|Random -> Search(focused + full-range fallback) / Pool
    let point_vs_hard = |point_port: u16, hard: &Profile| {
        let focused = match &hard.allocation {
            Allocation::Cursors { windows, .. } => window_ports(windows),
            Allocation::Block(block) => search::focused_block_prefix(*block, NAMED_PACKETS, 0),
            Allocation::Random | Allocation::Point(_) => Vec::new(),
        };
        (
            Action::Search { focused, fallback_full_range: true },
            Action::Pool { targets: vec![point_port], sockets: POOL_SOCKETS },
        )
    };
    if let Allocation::Point(pa) = a.allocation {
        return Some(point_vs_hard(pa, b));
    }
    if let Allocation::Point(pb) = b.allocation {
        let (act_b, act_a) = point_vs_hard(pb, a);
        return Some((act_a, act_b));
    }

    // 4. ADM+(ADF|EIF) x non-Point
    let is_adm_relaxed = |p: &Profile| p.granularity == Granularity::AddressDependent && is_relaxed_filter(p.filtering);
    let adm_relaxed_rank = |p: &Profile| match &p.allocation {
        Allocation::Cursors { .. } => 2u8,
        Allocation::Block(block) if adm_block_eligible(block) => 1u8,
        _ => 0u8,
    };
    let adm_relaxed_actions = |adm: &Profile| match &adm.allocation {
        Allocation::Cursors { windows, .. } => (
            Action::PrimeAndAccept,
            Action::Search { focused: window_ports(windows), fallback_full_range: false },
        ),
        Allocation::Block(block) if adm_block_eligible(block) => (
            Action::PrimeAndAccept,
            Action::Search {
                focused: search::focused_block_prefix(*block, MAX_COLLIDE_FLOWS, 0),
                fallback_full_range: false,
            },
        ),
        _ => (
            Action::Pool { targets: Vec::new(), sockets: POOL_SOCKETS },
            Action::Search { focused: Vec::new(), fallback_full_range: true },
        ),
    };
    match (is_adm_relaxed(a), is_adm_relaxed(b)) {
        (true, true) => {
            if adm_relaxed_rank(a) >= adm_relaxed_rank(b) {
                return Some(adm_relaxed_actions(a));
            } else {
                let (act_b, act_a) = adm_relaxed_actions(b);
                return Some((act_a, act_b));
            }
        }
        (true, false) => return Some(adm_relaxed_actions(a)),
        (false, true) => {
            let (act_b, act_a) = adm_relaxed_actions(b);
            return Some((act_a, act_b));
        }
        (false, false) => {}
    }

    // 5. ADM+APDF x non-Point (Cursors/Block leverage ADM's single-port multi-pinhole property)
    // 5c. ADM+APDF(Cursors) x Block (B <= 1024) -> BlockCollide(1 sock x B) / BlockCollide(1 sock x W)
    let adm_cursors_vs_block = |adm: &Profile, peer: &Profile| -> Option<(Action, Action)> {
        if adm.granularity != Granularity::AddressDependent {
            return None;
        }
        let Allocation::Cursors { windows, .. } = &adm.allocation else { return None };
        let Allocation::Block(block) = &peer.allocation else { return None };
        if !adm_block_eligible(block) {
            return None;
        }
        let w = window_ports(windows);
        let b_targets = search::focused_block_prefix(*block, MAX_COLLIDE_FLOWS, 0);
        if w.is_empty() || b_targets.is_empty() {
            return None;
        }
        Some((
            Action::BlockCollide { total_flows: b_targets.len() as u16, sockets: 1, targets: b_targets },
            Action::BlockCollide { total_flows: w.len() as u16, sockets: 1, targets: w },
        ))
    };
    if let Some(pair) = adm_cursors_vs_block(a, b) {
        return Some(pair);
    }
    if let Some((act_b, act_a)) = adm_cursors_vs_block(b, a) {
        return Some((act_a, act_b));
    }

    // 5b. ADM+APDF(Block) x Block (both <= 1024) -> BlockCollide(1 sock x B_peer) each
    if let (Allocation::Block(ba), Allocation::Block(bb)) = (&a.allocation, &b.allocation) {
        if (a.granularity == Granularity::AddressDependent || b.granularity == Granularity::AddressDependent)
            && adm_block_eligible(ba)
            && adm_block_eligible(bb)
        {
            let ta = search::focused_block_prefix(*bb, MAX_COLLIDE_FLOWS, 0);
            let tb = search::focused_block_prefix(*ba, MAX_COLLIDE_FLOWS, 0);
            if !ta.is_empty() && !tb.is_empty() {
                return Some((
                    Action::BlockCollide { total_flows: ta.len() as u16, sockets: 1, targets: ta },
                    Action::BlockCollide { total_flows: tb.len() as u16, sockets: 1, targets: tb },
                ));
            }
        }
    }

    // 5a. ADM+APDF(Cursors, |W| <= 16) x Random -> Search(1024) (1 sock) / Pool(256 -> weighted W)
    let adm_cursors_vs_random = |adm: &Profile, peer: &Profile| -> Option<(Action, Action)> {
        if adm.granularity != Granularity::AddressDependent || peer.allocation != Allocation::Random {
            return None;
        }
        let Allocation::Cursors { windows, model, lead_ms, .. } = &adm.allocation else { return None };
        let w_len: u32 = windows.iter().map(|w| u32::from(w.count)).sum();
        if w_len == 0 || w_len > u32::from(ADM_CURSOR_MAX_WINDOW) {
            return None;
        }
        let targets = weighted_pool_targets(model, *lead_ms, windows, POOL_SOCKETS);
        if targets.is_empty() {
            return None;
        }
        Some((
            Action::Search { focused: Vec::new(), fallback_full_range: true },
            Action::Pool { targets, sockets: POOL_SOCKETS },
        ))
    };
    if let Some(pair) = adm_cursors_vs_random(a, b) {
        return Some(pair);
    }
    if let Some((act_b, act_a)) = adm_cursors_vs_random(b, a) {
        return Some((act_a, act_b));
    }

    // 6. Cursors x Cursors -> Meet
    if let (Allocation::Cursors { meet: meet_a, .. }, Allocation::Cursors { meet: meet_b, .. }) =
        (&a.allocation, &b.allocation)
    {
        return Some((Action::Meet { port: *meet_b }, Action::Meet { port: *meet_a }));
    }

    // 7. Block x Block -> 2D BlockCollide (lambda_max >= 0.5, scaled to lambda = 4.0, capped at 1024)
    if let (Allocation::Block(ba), Allocation::Block(bb)) = (&a.allocation, &b.allocation) {
        let la = f64::from(ba.len());
        let lb = f64::from(bb.len());
        let max_f = f64::from(MAX_COLLIDE_FLOWS);
        let lambda_max = (max_f * max_f) / (la * lb);
        if lambda_max < MIN_COLLISION_LAMBDA {
            return None;
        }
        let total_flows = (TARGET_COLLISION_LAMBDA * la * lb).sqrt().ceil().clamp(1.0, max_f) as u16;
        let ta = search::focused_block_prefix(*bb, total_flows, 0);
        let tb = search::focused_block_prefix(*ba, total_flows, 0);
        if ta.is_empty() || tb.is_empty() {
            return None;
        }
        let sockets_a = total_flows.div_ceil(ta.len() as u16);
        let sockets_b = total_flows.div_ceil(tb.len() as u16);
        return Some((
            Action::BlockCollide { targets: ta, sockets: sockets_a, total_flows },
            Action::BlockCollide { targets: tb, sockets: sockets_b, total_flows },
        ));
    }

    // 8. Cursors x Block -> Asymmetric BlockCollide
    let cursors_vs_block = |cursors_prof: &Profile, block_prof: &Profile| -> Option<(Action, Action)> {
        if cursors_prof.granularity != Granularity::AddressAndPortDependent {
            return None;
        }
        let Allocation::Cursors { model, lead_ms, .. } = &cursors_prof.allocation else { return None };
        let Allocation::Block(block) = &block_prof.allocation else { return None };
        let max_landing = model.landing_ports(*lead_ms, MAX_COLLIDE_FLOWS, MAX_COLLIDE_FLOWS);
        if max_landing.is_empty() {
            return None;
        }
        let b_len = f64::from(block.len());
        let covered_max = f64::from(block.len().min(MAX_COLLIDE_FLOWS)) / b_len;
        let expected_max: f64 = max_landing.iter().map(|&(_, p)| p).sum();
        let lambda_max = (expected_max * covered_max) / b_len;
        if lambda_max < MIN_COLLISION_LAMBDA {
            return None;
        }
        let mut t = (TARGET_COLLISION_LAMBDA * b_len).ceil().clamp(1.0, f64::from(MAX_COLLIDE_FLOWS)) as u16;
        let landing = if t == MAX_COLLIDE_FLOWS {
            max_landing
        } else {
            let candidate = model.landing_ports(*lead_ms, t, t);
            let exp_c: f64 = candidate.iter().map(|&(_, p)| p).sum();
            if exp_c / b_len < TARGET_COLLISION_LAMBDA.min(lambda_max * 0.9) {
                t = MAX_COLLIDE_FLOWS;
                max_landing
            } else {
                candidate
            }
        };
        let block_targets = search::focused_block_prefix(*block, t, 0);
        if block_targets.is_empty() || landing.is_empty() {
            return None;
        }
        let cursors_sockets = t.div_ceil(block_targets.len() as u16);
        let landing_targets: Vec<u16> = landing.into_iter().map(|(port, _)| port).collect();
        Some((
            Action::BlockCollide { targets: block_targets, sockets: cursors_sockets, total_flows: t },
            Action::BlockCollide {
                total_flows: landing_targets.len() as u16,
                sockets: 1,
                targets: landing_targets,
            },
        ))
    };
    if let Some(pair) = cursors_vs_block(a, b) {
        return Some(pair);
    }
    if let Some((act_b, act_a)) = cursors_vs_block(b, a) {
        return Some((act_a, act_b));
    }

    // 9. Physically non-symmetric or infeasible pairs (including APDM+APDF x APDM+ADF and PBA-2048 x PBA-2048).
    None
}

/// Computes this side's RFC 4787-sound HyperPunch [`Action`] toward `remote`.
///
/// `initiator` breaks ties symmetrically when both profiles qualify for the same asymmetric role
/// (such as `ADM+ADF x ADM+ADF`). Returns `None` when no bounded symmetric 4-tuple strategy exists.
pub fn hyperplan(local: &Profile, remote: &Profile, initiator: bool) -> Option<Action> {
    if initiator {
        hyperplan_pair(local, remote).map(|(action_a, _)| action_a)
    } else {
        hyperplan_pair(remote, local).map(|(_, action_b)| action_b)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search;
    use crate::sim::{local_port, Nat, Ports, Scope};
    use std::net::{Ipv4Addr, SocketAddrV4};

    const HERE: Ipv4Addr = Ipv4Addr::new(203, 0, 113, 7);
    const THERE: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 9);
    /// The sockets of a whole pool, one opened every five milliseconds.
    const POOL: u32 = 256;
    const POOL_EVERY_MS: u32 = 5;
    /// A searching side sends a packet every two milliseconds, 1,024 to the whole range.
    const SEARCH_EVERY_MS: u32 = 2;
    const RANGE_PACKETS: u32 = 1024;
    const TRIALS: u64 = 400;
    /// A side's sockets open about this long after its survey: the readings cross first.
    const LEAD_MS: u32 = 300;

    /// The three servers the product asks stand on three addresses.
    fn observer(index: u32) -> SocketAddrV4 {
        SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 1 + index as u8), 3478)
    }

    /// A NAT that gives every destination of a socket another port and lets in only what the
    /// socket sent to.
    fn hard(seed: u64, address: Ipv4Addr, ports: Ports, foreign_per_second: f64) -> Nat {
        Nat::new(seed, address, Scope::AddressAndPort, Scope::AddressAndPort, ports, foreign_per_second)
    }

    /// What a survey asks, as `(when, socket, observer)`: its sockets from `first` on, one after
    /// another from `start_ms`, each asking the three observers at once.
    fn asks(first: u32, start_ms: u32) -> impl Iterator<Item = (u32, u32, u32)> {
        (0..u32::from(SURVEY_SOCKETS)).flat_map(move |socket| (0..3).map(move |index| (start_ms + socket * SURVEY_EVERY_MS + index, first + socket, index)))
    }

    fn ask(nat: &mut Nat, (now_ms, socket, index): (u32, u32, u32)) -> Sample {
        let mapped = SocketAddrV4::new(nat.address, nat.send(socket, observer(index), now_ms));
        Sample { socket: socket as u16, local_port: local_port(socket), observer: observer(index), sent_ms: now_ms, mapped }
    }

    /// The survey a side makes before a pair. Returns the samples and when the last was sent.
    fn survey(nat: &mut Nat) -> (Vec<Sample>, u32) {
        let samples: Vec<Sample> = asks(0, 0).map(|asked| ask(nat, asked)).collect();
        let ended_ms = samples.last().unwrap().sent_ms;
        (samples, ended_ms)
    }

    /// The kinds of NAT tried: the mappings other traffic makes on each counter in a second, and
    /// whether a survey should say that the ports can be named. Three are left open. Six busy
    /// counters: a survey of this size reads too few mappings on each. One heavy counter: it is
    /// named and a search finds it in a third of the packets, but other traffic takes most of its
    /// ports, so two such sides rarely have a socket each on the port the other was given. Two
    /// groups of destinations: in one survey of four the three observers share a group and the
    /// ports are named, rightly for a peer of that group and wrongly for one of the other. The
    /// search then still reached every pool, and sooner than with no name, because a named pool
    /// is searched from its first sockets on.
    const KINDS: [(&str, Ports, f64, Option<bool>); 10] = [
        ("one counter, quiet", Ports::Shared { counters: 1 }, 0.5, Some(true)),
        ("one counter, busy", Ports::Shared { counters: 1 }, 16.0, Some(true)),
        ("three counters, quiet", Ports::Shared { counters: 3 }, 0.5, Some(true)),
        ("six counters, busy", Ports::Shared { counters: 6 }, 16.0, None),
        ("a counter for each destination", Ports::Destinations { counters: 4096 }, 0.5, Some(false)),
        ("lanes chosen by the destination", Ports::Lanes { counters: 32, block: 31, stride: 8 }, 0.5, Some(false)),
        ("draws", Ports::Drawn, 0.0, Some(false)),
        ("one counter, heavy", Ports::Shared { counters: 1 }, 400.0, None),
        ("one counter, crowded", Ports::Shared { counters: 1 }, 1200.0, Some(false)),
        ("a counter for each of two groups of destinations", Ports::Destinations { counters: 2 }, 0.5, None),
    ];

    #[test]
    fn a_survey_says_whether_its_ports_can_be_named() {
        let mut kept = Nat::new(1, HERE, Scope::Any, Scope::AddressAndPort, Ports::Kept, 0.0);
        let told = |nat: &mut Nat| {
            let (samples, ended_ms) = survey(nat);
            tell(&samples, ended_ms + LEAD_MS)
        };
        assert_eq!(told(&mut kept), Ok(Told::Point(local_port(0))));
        for (name, ports, foreign, expected) in KINDS {
            let named = (0..TRIALS).filter(|seed| matches!(told(&mut hard(*seed, HERE, ports, foreign)), Ok(Told::Named { .. }))).count() as u64;
            eprintln!("{name}: named in {named} of {TRIALS} surveys");
            match expected {
                Some(true) => assert!(named * 10 >= TRIALS * 9, "{name}: {named}"),
                Some(false) => assert!(named * 20 <= TRIALS, "{name}: {named}"),
                None => {}
            }
        }
    }

    #[test]
    fn each_pair_has_its_parts_or_none() {
        let named = |meet| Told::Named { windows: vec![Window { first: 40_001, step: 1, count: 8 }], meet };
        assert_eq!(part(&Told::Point(50_000), &Told::Point(50_001)), Some(Part::Send { port: 50_001 }));
        assert_eq!(part(&Told::Point(50_000), &named(40_004)), Some(Part::Search { named: vec![Window { first: 40_001, step: 1, count: 8 }] }));
        assert_eq!(part(&Told::Point(50_000), &Told::Unnamed), Some(Part::Search { named: Vec::new() }));
        assert_eq!(part(&named(40_004), &Told::Point(50_000)), Some(Part::Pool { port: 50_000 }));
        assert_eq!(part(&Told::Unnamed, &Told::Point(50_000)), Some(Part::Pool { port: 50_000 }));
        assert_eq!(part(&named(40_004), &named(30_002)), Some(Part::Meet { port: 30_002 }));
        for (local, remote) in [(named(40_004), Told::Unnamed), (Told::Unnamed, named(40_004)), (Told::Unnamed, Told::Unnamed)] {
            assert_eq!(part(&local, &remote), None);
        }
    }

    /// Two sides behind NATs of one kind. `None` when either says its ports cannot be named;
    /// otherwise whether a socket of each took the port the other's sockets were sent to, which
    /// is when a packet from either is let in by the other's NAT.
    fn meet(seed: u64, ports: Ports, foreign: f64) -> Option<bool> {
        let (mut here, mut there) = (hard(seed, HERE, ports, foreign), hard(seed + 50_000, THERE, ports, foreign));
        let ((here_samples, here_ended), (there_samples, there_ended)) = (survey(&mut here), survey(&mut there));
        // Each side plans for its sockets to open a while after its survey. The readings cross,
        // and the sockets open when both have the other's: up to as long again earlier or later.
        let planned_ms = here_ended.max(there_ended) + LEAD_MS;
        let open_ms = planned_ms - LEAD_MS + (seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 40) as u32 % (2 * LEAD_MS);
        let (told_here, told_there) = (tell(&here_samples, planned_ms).ok()?, tell(&there_samples, planned_ms).ok()?);
        let (Some(Part::Meet { port: at_there }), Some(Part::Meet { port: at_here })) = (part(&told_here, &told_there), part(&told_there, &told_here)) else {
            return None;
        };
        let (to_there, to_here) = (SocketAddrV4::new(THERE, at_there), SocketAddrV4::new(HERE, at_here));
        for socket in 0..u32::from(MEET_SOCKETS) {
            let now_ms = open_ms + socket * POOL_EVERY_MS;
            here.send(100 + socket, to_there, now_ms);
            there.send(100 + socket, to_here, now_ms);
        }
        Some(here.receive(at_here, to_there).is_some() && there.receive(at_there, to_here).is_some())
    }

    #[test]
    fn two_sides_that_name_their_ports_meet_without_either_having_one_port() {
        for (name, ports, foreign, expected) in KINDS {
            let outcomes: Vec<bool> = (0..TRIALS).filter_map(|seed| meet(seed, ports, foreign)).collect();
            let (tried, met) = (outcomes.len() as u64, outcomes.iter().filter(|met| **met).count() as u64);
            eprintln!("{name} x the same: both named in {tried} of {TRIALS}, met in {met}");
            match expected {
                // Of all pairs, tried or not.
                Some(true) => assert!(met * 5 >= TRIALS * 4, "{name}: {met}"),
                // Sides that cannot name their ports are not made to open sockets for nothing.
                Some(false) => assert!(tried * 20 <= TRIALS, "{name}: {tried}"),
                None => {}
            }
        }
    }

    /// One side prepares with three peers, each behind a NAT of its own. In turn, a preparation
    /// has the side's NAT to itself from its survey to the last of its new sockets. Together, the
    /// three surveys and then the three openings run side by side, as tasks started at once do.
    /// Returns how many of the three pairs named their ports on both sides, and how many met.
    fn one_side_meets_three(seed: u64, ports: Ports, foreign: f64, together: bool) -> (u64, u64) {
        let peer = |index: u32| Ipv4Addr::new(192, 0, 2, 9 + index as u8);
        let mut here = hard(seed, HERE, ports, foreign);
        let mut there: Vec<Nat> = (0..3).map(|index| hard(seed + 50_000 * u64::from(index + 1), peer(index), ports, foreign)).collect();
        let groups: Vec<Vec<u32>> = if together { vec![vec![0, 1, 2]] } else { vec![vec![0], vec![1], vec![2]] };
        let (mut start_ms, mut named, mut met) = (0, 0, 0);
        for group in groups {
            let mut asked: Vec<_> = group.iter().flat_map(|&index| asks(index * 1_000, start_ms).map(move |asked| (asked, index))).collect();
            asked.sort_by_key(|((now_ms, ..), index)| (*now_ms, *index));
            let mut samples = vec![Vec::new(); 3];
            for (asked, index) in asked {
                samples[index as usize].push(ask(&mut here, asked));
            }
            let open_ms = start_ms + (u32::from(SURVEY_SOCKETS) - 1) * SURVEY_EVERY_MS + 2 + LEAD_MS;
            let mut aims = Vec::new();
            for &index in &group {
                // The peer surveys over the same time, with nothing else of its own on its NAT.
                let there_samples: Vec<Sample> = asks(0, start_ms).map(|asked| ask(&mut there[index as usize], asked)).collect();
                let (Ok(told_here), Ok(told_there)) = (tell(&samples[index as usize], open_ms), tell(&there_samples, open_ms)) else { continue };
                if let (Some(Part::Meet { port: at_there }), Some(Part::Meet { port: at_here })) = (part(&told_here, &told_there), part(&told_there, &told_here)) {
                    aims.push((index, SocketAddrV4::new(peer(index), at_there), SocketAddrV4::new(HERE, at_here)));
                }
            }
            for socket in 0..u32::from(MEET_SOCKETS) {
                for &(index, to_there, to_here) in &aims {
                    let now_ms = open_ms + socket * POOL_EVERY_MS;
                    here.send(index * 1_000 + 100 + socket, to_there, now_ms);
                    there[index as usize].send(100 + socket, to_here, now_ms);
                }
            }
            for (index, to_there, to_here) in aims {
                named += 1;
                met += u64::from(here.receive(to_here.port(), to_there).is_some() && there[index as usize].receive(to_there.port(), to_here).is_some());
            }
            start_ms = open_ms + u32::from(MEET_SOCKETS) * POOL_EVERY_MS;
        }
        (named, met)
    }

    #[test]
    fn a_side_with_three_peers_meets_them_when_its_preparations_take_turns() {
        for (name, ports, foreign) in [("one counter, quiet", Ports::Shared { counters: 1 }, 0.5), ("three counters, quiet", Ports::Shared { counters: 3 }, 0.5)] {
            let pairs = |together| (0..TRIALS).map(|seed| one_side_meets_three(seed, ports, foreign, together)).fold((0, 0), |sum, pair| (sum.0 + pair.0, sum.1 + pair.1));
            let (in_turn, together) = (pairs(false), pairs(true));
            eprintln!("{name}, of {} pairs: in turn {} named and {} met, together {} named and {} met", 3 * TRIALS, in_turn.0, in_turn.1, together.0, together.1);
            // In turn, as often as a pair by itself. Together, ports one pair was told go to another.
            assert!(in_turn.1 * 5 >= 3 * TRIALS * 4, "{name}: {in_turn:?}");
            assert!(together.1 * 5 < in_turn.1 * 4, "{name}: {together:?}");
        }
    }

    /// The search order for one seed.
    fn range(seed: u64) -> impl Iterator<Item = u16> {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut draw = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let start = draw() as u16;
        search::order(RANGE_PACKETS, start, move || Ok::<_, std::convert::Infallible>(draw() as u16)).map(Result::unwrap)
    }

    /// A side with one port searches for the sockets of a side behind a NAT of this kind.
    /// Returns the packets it sent before one reached a socket, when one did, and the sockets the
    /// other side had opened by then. With `named` the search begins at the named ports when the
    /// first sockets are open; without, it has the whole range only, after the whole pool.
    fn search(seed: u64, ports: Ports, foreign: f64, named: bool) -> (Option<u32>, u32) {
        let mut nat = hard(seed, HERE, ports, foreign);
        let (samples, ended_ms) = survey(&mut nat);
        let peer = SocketAddrV4::new(THERE, 40_123);
        let open_ms = ended_ms + LEAD_MS;
        let told = if named { tell(&samples, open_ms).unwrap() } else { Told::Unnamed };
        let Some(Part::Search { named }) = part(&Told::Point(peer.port()), &told) else { unreachable!() };
        let start_ms = open_ms + POOL_EVERY_MS * if named.is_empty() { POOL } else { u32::from(READY_SOCKETS) };
        let mut opened = 0;
        for (index, port) in named.iter().flat_map(Window::ports).chain(range(seed)).enumerate() {
            let now_ms = start_ms + index as u32 * SEARCH_EVERY_MS;
            while opened < POOL && open_ms + opened * POOL_EVERY_MS <= now_ms {
                nat.send(100 + opened, peer, open_ms + opened * POOL_EVERY_MS);
                opened += 1;
            }
            if nat.receive(port, peer).is_some() {
                return (Some(index as u32 + 1), opened);
            }
        }
        (None, opened)
    }

    #[test]
    fn a_side_with_one_port_reaches_named_ports_with_few_packets_and_few_sockets() {
        for (name, ports, foreign, expected) in KINDS {
            let middle = |mut values: Vec<u32>| {
                values.sort_unstable();
                values.get(values.len() / 2).copied()
            };
            let summary = |named: bool| {
                let runs: Vec<(Option<u32>, u32)> = (0..TRIALS).map(|seed| search(seed, ports, foreign, named)).collect();
                let reached = runs.iter().filter(|run| run.0.is_some()).count() as u64;
                (reached, middle(runs.iter().filter_map(|run| run.0).collect()), middle(runs.iter().map(|run| run.1).collect()))
            };
            let (with, without) = (summary(true), summary(false));
            eprintln!("{name}: named ports first reached {} of {TRIALS}, median {:?} packets and {:?} sockets; the range alone {} of {TRIALS}, median {:?} packets and {:?} sockets", with.0, with.1, with.2, without.0, without.1, without.2);
            // Naming ports never costs reach, whatever the kind.
            assert!(with.0 * 100 >= without.0 * 97, "{name}: {} against {}", with.0, without.0);
            if expected == Some(true) {
                assert!(with.1.is_some_and(|packets| packets <= 16) && with.2.is_some_and(|sockets| sockets <= 16), "{name}: {with:?}");
            }
        }
    }

    #[test]
    fn hyperplan_ladder_symmetry_and_rfc4787_bounds() {
        let model_quiet = Model {
            address: HERE,
            allocator: Allocator::Cursors(vec![crate::mapping::Cursor {
                last: 40_000,
                at_ms: 1_000,
                step: 1,
                landings: 8,
                foreign: 0,
                watched_ms: 1_000,
            }]),
        };
        let cursors_alloc = Allocation::Cursors {
            windows: model_quiet.aim(1_300, NAMED_PACKETS),
            meet: model_quiet.meet(1_300, MEET_SOCKETS).unwrap(),
            model: model_quiet.clone(),
            lead_ms: 1_300,
        };
        let block_256 = Allocation::Block(PortBlock { observed_low: 20_010, observed_high: 20_245, low: 20_000, high: 20_255 });
        let block_1024 = Allocation::Block(PortBlock { observed_low: 30_040, observed_high: 30_980, low: 30_000, high: 31_023 });
        let block_2048 = Allocation::Block(PortBlock { observed_low: 40_100, observed_high: 41_900, low: 40_000, high: 42_047 });

        let prof = |granularity, filtering, allocation| Profile { granularity, filtering, allocation };
        let eim_adf = prof(Granularity::EndpointIndependent, Filtering::AddressDependent, Allocation::Point(50_000));
        let eim_apdf = prof(Granularity::EndpointIndependent, Filtering::AddressAndPortDependent, Allocation::Point(50_001));
        let adm_adf_rand = prof(Granularity::AddressDependent, Filtering::AddressDependent, Allocation::Random);
        let adm_adf_cur = prof(Granularity::AddressDependent, Filtering::AddressDependent, cursors_alloc.clone());
        let adm_apdf_cur = prof(Granularity::AddressDependent, Filtering::AddressAndPortDependent, cursors_alloc.clone());
        let adm_apdf_b1024 = prof(Granularity::AddressDependent, Filtering::AddressAndPortDependent, block_1024.clone());
        let apdm_adf_rand = prof(Granularity::AddressAndPortDependent, Filtering::AddressDependent, Allocation::Random);
        let apdm_apdf_rand = prof(Granularity::AddressAndPortDependent, Filtering::AddressAndPortDependent, Allocation::Random);
        let apdm_apdf_cur = prof(Granularity::AddressAndPortDependent, Filtering::AddressAndPortDependent, cursors_alloc.clone());
        let apdm_apdf_b256 = prof(Granularity::AddressAndPortDependent, Filtering::AddressAndPortDependent, block_256.clone());
        let apdm_apdf_b1024 = prof(Granularity::AddressAndPortDependent, Filtering::AddressAndPortDependent, block_1024.clone());
        let apdm_apdf_b2048 = prof(Granularity::AddressAndPortDependent, Filtering::AddressAndPortDependent, block_2048.clone());

        // Step 1: Point x Point -> Send
        assert_eq!(hyperplan(&eim_adf, &eim_apdf, true), Some(Action::Send { port: 50_001 }));
        assert_eq!(hyperplan(&eim_apdf, &eim_adf, false), Some(Action::Send { port: 50_000 }));

        // Step 2: Point+ADF x APDM+APDF(Random) -> PrimeAndAccept / Send
        assert_eq!(hyperplan(&eim_adf, &apdm_apdf_rand, true), Some(Action::PrimeAndAccept));
        assert_eq!(hyperplan(&apdm_apdf_rand, &eim_adf, false), Some(Action::Send { port: 50_000 }));

        // Step 3: Point+APDF x Block -> Search(focused, fallback=true) / Pool
        assert!(matches!(hyperplan(&eim_apdf, &apdm_apdf_b256, true), Some(Action::Search { focused, fallback_full_range: true }) if !focused.is_empty()));
        assert_eq!(hyperplan(&apdm_apdf_b256, &eim_apdf, false), Some(Action::Pool { targets: vec![50_001], sockets: POOL_SOCKETS }));

        // Step 4: ADM+ADF(Cursors) x APDM+APDF(Random) -> PrimeAndAccept / Search(focused, fallback=false)
        assert_eq!(hyperplan(&adm_adf_cur, &apdm_apdf_rand, true), Some(Action::PrimeAndAccept));
        assert!(matches!(hyperplan(&apdm_apdf_rand, &adm_adf_cur, false), Some(Action::Search { focused, fallback_full_range: false }) if !focused.is_empty()));

        // Step 4b: ADM+ADF(Random) x APDM+APDF(Random) -> Pool(dummy, 256) / Search(1024)
        assert_eq!(hyperplan(&adm_adf_rand, &apdm_apdf_rand, true), Some(Action::Pool { targets: Vec::new(), sockets: POOL_SOCKETS }));
        assert_eq!(hyperplan(&apdm_apdf_rand, &adm_adf_rand, false), Some(Action::Search { focused: Vec::new(), fallback_full_range: true }));

        // Step 5a: ADM+APDF(Cursors, |W|<=16) x Random -> Search / Pool(weighted 256)
        assert_eq!(hyperplan(&adm_apdf_cur, &apdm_apdf_rand, true), Some(Action::Search { focused: Vec::new(), fallback_full_range: true }));
        assert!(matches!(hyperplan(&apdm_apdf_rand, &adm_apdf_cur, false), Some(Action::Pool { targets, sockets: POOL_SOCKETS }) if targets.len() == usize::from(POOL_SOCKETS)));

        // Step 5b: ADM+APDF(PBA-1024) x APDM+APDF(PBA-1024) -> BlockCollide(1 sock x <=1024) each
        assert!(matches!(hyperplan(&adm_apdf_b1024, &apdm_apdf_b1024, true), Some(Action::BlockCollide { sockets: 1, total_flows, .. }) if total_flows <= MAX_COLLIDE_FLOWS));
        assert!(matches!(hyperplan(&apdm_apdf_b1024, &adm_apdf_b1024, false), Some(Action::BlockCollide { sockets: 1, total_flows, .. }) if total_flows <= MAX_COLLIDE_FLOWS));

        // Step 6: Cursors x Cursors -> Meet
        assert!(matches!(hyperplan(&apdm_apdf_cur, &apdm_apdf_cur, true), Some(Action::Meet { .. })));

        // Step 7: Block x Block -> 2D BlockCollide, and PBA-2048 x PBA-2048 declines!
        assert!(matches!(hyperplan(&apdm_apdf_b256, &apdm_apdf_b256, true), Some(Action::BlockCollide { sockets: 2, total_flows: 512, .. })));
        assert_eq!(hyperplan(&apdm_apdf_b2048, &apdm_apdf_b2048, true), None);

        // Step 8: Cursors x Block -> Asymmetric BlockCollide
        assert!(matches!(hyperplan(&apdm_apdf_cur, &apdm_apdf_b256, true), Some(Action::BlockCollide { sockets: 4, total_flows: 1024, .. })));
        assert!(matches!(hyperplan(&apdm_apdf_b256, &apdm_apdf_cur, false), Some(Action::BlockCollide { sockets: 1, total_flows, .. }) if total_flows <= MAX_COLLIDE_FLOWS));

        // Step 9: Explicit RFC 4787 negative controls: APDM+APDF x APDM+ADF and Random x Random return None.
        assert_eq!(hyperplan(&apdm_apdf_rand, &apdm_adf_rand, true), None);
        assert_eq!(hyperplan(&apdm_adf_rand, &apdm_apdf_rand, false), None);

        // Filtering::Unknown fails closed identically to AddressAndPortDependent across all pairs.
        let pairs_with_apdf = [
            (eim_apdf.clone(), apdm_apdf_rand.clone()),
            (eim_apdf.clone(), apdm_apdf_b256.clone()),
            (adm_apdf_cur.clone(), apdm_apdf_rand.clone()),
            (adm_apdf_b1024.clone(), apdm_apdf_b1024.clone()),
            (apdm_apdf_cur.clone(), apdm_apdf_b256.clone()),
            (apdm_apdf_rand.clone(), apdm_adf_rand.clone()),
        ];
        for (a_apdf, b_apdf) in pairs_with_apdf {
            let a_unk = Profile { filtering: Filtering::Unknown, ..a_apdf.clone() };
            let b_unk = Profile {
                filtering: if b_apdf.filtering == Filtering::AddressAndPortDependent {
                    Filtering::Unknown
                } else {
                    b_apdf.filtering
                },
                ..b_apdf.clone()
            };
            assert_eq!(hyperplan_pair(&a_unk, &b_apdf), hyperplan_pair(&a_apdf, &b_apdf));
            assert_eq!(hyperplan_pair(&a_apdf, &b_unk), hyperplan_pair(&a_apdf, &b_apdf));
            assert_eq!(hyperplan_pair(&a_unk, &b_unk), hyperplan_pair(&a_apdf, &b_apdf));
        }
        assert_eq!(hyperplan(&apdm_apdf_rand, &apdm_apdf_rand, true), None);

        // Symmetry and flow-budget invariant across the full Cartesian product of profiles.
        let all = [
            eim_adf, eim_apdf, adm_adf_rand, adm_adf_cur, adm_apdf_cur, adm_apdf_b1024,
            apdm_adf_rand, apdm_apdf_rand, apdm_apdf_cur, apdm_apdf_b256, apdm_apdf_b1024, apdm_apdf_b2048,
        ];
        for a in &all {
            for b in &all {
                let act_a = hyperplan(a, b, true);
                let act_b = hyperplan(b, a, false);
                assert_eq!(act_a.is_some(), act_b.is_some(), "asymmetric plan for {a:?} x {b:?}");
                for act in [act_a, act_b].into_iter().flatten() {
                    if let Action::BlockCollide { sockets, total_flows, targets } = act {
                        assert!(sockets >= 1 && total_flows <= MAX_COLLIDE_FLOWS && !targets.is_empty());
                    }
                }
            }
        }
    }
}
