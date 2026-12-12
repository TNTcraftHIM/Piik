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
use crate::mapping::{estimate_port_block, made, PortBlock, LOWEST_PORT, replay_with_window_limit, Allocator, Holdout, Model, Sample, Unusable, Window};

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
const JUDGED: u32 = 4;

fn supported(held: u32, judged: u32) -> bool {
    judged >= JUDGED && held * 3 >= judged * 2
}

/// Reuse the naming survey's independent-address evidence floor. A search-only
/// block also has to justify diverting packets from the full-range search.
pub fn port_block(samples: &[Sample], range_packets: u16) -> Option<PortBlock> {
    let address = *samples.first()?.mapped.ip();
    if samples.iter().any(|sample| *sample.mapped.ip() != address) {
        return None;
    }
    let made = made(samples);
    let (mut judged, mut held) = (0u32, 0u32);
    for (index, target) in made.iter().enumerate() {
        let earlier: Vec<u16> = made[..index]
            .iter()
            .filter(|sample| sample.observer.ip() != target.observer.ip())
            .map(|sample| sample.mapped.port())
            .collect();
        if earlier.len() < KNOWN_BEFORE {
            continue;
        }
        judged += 1;
        if let Some(block) = estimate_port_block(&earlier) {
            if (block.low..=block.high).contains(&target.mapped.port()) {
                held += 1;
            }
        }
    }
    if !supported(held, judged) {
        return None;
    }
    let ports: Vec<u16> = made.iter().map(|sample| sample.mapped.port()).collect();
    let block = estimate_port_block(&ports)?;
    let width = u64::from(block.high - block.low) + 1;
    let span = u64::from(u16::MAX - LOWEST_PORT) + 1;
    let focused = u64::from(NAMED_PACKETS).min(width);
    // At the observed holdout rate, the prefix should cover a newly drawn port
    // at least as often as spending the entire baseline budget across the range.
    (u64::from(held) * focused * span > u64::from(judged) * width * u64::from(range_packets)).then_some(block)
}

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
        Some(meet) if supported(u32::from(judged.held), u32::from(all)) && !windows.is_empty() => Told::Named { windows, meet },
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
}
