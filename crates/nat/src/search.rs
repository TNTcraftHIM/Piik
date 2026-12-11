//! The order in which one side sends to the ports of the other's address when it cannot be told
//! which port a mapping took.
//!
//! The side that cannot say opens a pool of sockets and sends from each to the one endpoint of
//! the side that can. The side that can then sends to ports of the pool's address until a packet
//! reaches a pool mapping. Which ports it sends to, and in which order, is this module.
use crate::mapping::{PortBlock, LOWEST_PORT};
use std::net::{Ipv4Addr, SocketAddrV4};

/// `parts` ports, one drawn from `draw` inside each of `parts` equal parts of the range from
/// [`LOWEST_PORT`] up. The parts are taken in the order of their number with its bits reversed,
/// turned by `start`, so every beginning of the order combs the whole range evenly. `parts` is a
/// power of two above one, with at least one port per part. The draw supplies a uniform
/// u16 and may fail; the port iterator propagates that failure.
///
/// Where a NAT gives neighbouring ports to the mappings made toward one destination, a pool of
/// `n` sockets is a run of about `n` ports, and the comb reaches it within about 65,536 / `n`
/// packets whatever port the run began at. The draw inside each part keeps the ports off any
/// fixed remainder. The count with its bits reversed, which this replaced, has its first 1,024
/// ports 64 apart: a pool on every second port was missed by half of its starts, and one on
/// every 64th by nearly all.
pub fn order<E>(
    parts: u32,
    start: u16,
    mut draw: impl FnMut() -> Result<u16, E>,
) -> impl Iterator<Item = Result<u16, E>> {
    let span = u32::from(u16::MAX - LOWEST_PORT) + 1;
    assert!(parts.is_power_of_two() && (2..=span).contains(&parts), "{parts} parts");
    let shift = u32::BITS - parts.trailing_zeros();
    (0..parts).map(move |index| {
        let part = ((index.reverse_bits() >> shift) + u32::from(start)) % parts;
        let lower = span * part / parts;
        let width = span * (part + 1) / parts - lower;
        let limit = (u32::from(u16::MAX) + 1) / width * width;
        // Discard the incomplete tail of the u16 range to keep offsets uniform.
        loop {
            let value = u32::from(draw()?);
            if value < limit {
                return Ok(LOWEST_PORT + (lower + value % width) as u16);
            }
        }
    })
}

/// `parts` targets in all, dealt in turn over the addresses the pool's side was seen to leave
/// through. Where its NAT picks the address by the destination, the pool is on one of them and
/// neither side can be told which. Each address takes the beginning of an order of its own, never
/// every n-th port of one order: the parts are taken by their number with its bits reversed, so
/// every second port of a single order lies in one half of the range. The first draw of each
/// address is its start, so one address gives exactly [`order`].
pub fn dealt_targets<E>(
    parts: u32,
    addresses: &[Ipv4Addr],
    mut draw: impl FnMut() -> Result<u16, E>,
) -> Result<Vec<SocketAddrV4>, E> {
    assert!(!addresses.is_empty());
    let mut targets = vec![SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0); parts as usize];
    for (index, &address) in addresses.iter().take(targets.len()).enumerate() {
        let ports = order(parts, draw()?, &mut draw);
        for (target, port) in targets[index..].iter_mut().step_by(addresses.len()).zip(ports) {
            *target = SocketAddrV4::new(address, port?);
        }
    }
    Ok(targets)
}

/// Bit-reversed stratified permutation covering `[low..=high]` exactly once with even early density.
fn block_order(low: u16, high: u16, start: u16, cap: usize) -> Vec<u16> {
    if low > high {
        return Vec::new();
    }
    let len = u32::from(high - low) + 1;
    if len == 1 {
        return vec![low];
    }
    let pow2 = len.next_power_of_two();
    let shift = u32::BITS - pow2.trailing_zeros();
    let rot = u32::from(start) % len;
    let mut out = Vec::with_capacity(cap.min(len as usize));
    for index in 0..pow2 {
        let slot = index.reverse_bits() >> shift;
        if slot < len {
            out.push(low + ((slot + rot) % len) as u16);
            if out.len() == cap { break; }
        }
    }
    out
}

/// Stratified target order for a [`PortBlock`]: visits `[observed_low..=observed_high]` in
/// bit-reversed order first, then interleaves the lower `[low..observed_low)` and upper
/// `(observed_high..=high]` margins in bit-reversed order, capped at `max_ports`.
pub fn focused_block_prefix(block: PortBlock, max_ports: u16, start: u16) -> Vec<u16> {
    let cap = usize::from(max_ports);
    if cap == 0 || block.low > block.high {
        return Vec::new();
    }
    let obs_low = block.observed_low.max(block.low).min(block.high);
    let obs_high = block.observed_high.max(obs_low).min(block.high);
    let mut out = block_order(obs_low, obs_high, start, cap);
    if out.len() >= cap {
        return out;
    }
    let left = if block.low < obs_low {
        block_order(block.low, obs_low - 1, start.wrapping_add(1), cap - out.len())
    } else {
        Vec::new()
    };
    let right = if obs_high < block.high {
        block_order(obs_high + 1, block.high, start.wrapping_add(2), cap - out.len())
    } else {
        Vec::new()
    };
    let (mut li, mut ri) = (0usize, 0usize);
    while out.len() < cap && (li < left.len() || ri < right.len()) {
        if li < left.len() {
            out.push(left[li]);
            li += 1;
        }
        if out.len() < cap && ri < right.len() {
            out.push(right[ri]);
            ri += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sim::{Nat, Ports, Scope};
    use std::collections::HashSet;

    /// What the product sends: 1,024 packets.
    const PACKETS: u32 = 1024;
    const POOL: u32 = 256;
    const SPAN: usize = (u16::MAX - LOWEST_PORT) as usize + 1;

    /// The order for one seed: a start and a sequence of draws that depend on nothing else.
    fn draws(seed: u64) -> impl FnMut() -> Result<u16, std::convert::Infallible> {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        move || {
            // xorshift64: enough for a draw inside a part.
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            Ok(state as u16)
        }
    }

    fn seeded(seed: u64) -> impl Iterator<Item = u16> {
        let mut draw = draws(seed);
        order(PACKETS, draw().unwrap(), draw).map(Result::unwrap)
    }

    #[test]
    fn matches_the_native_rejection_sampled_prefix() {
        let mut state = 7u64;
        let mut draw = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u16
        };
        let start = draw();
        let expected = [29691, 61978, 45868, 13587, 37813, 5503, 53896, 21646];
        let ports = order(1024, start, || Ok::<_, std::convert::Infallible>(draw()))
            .take(expected.len()).collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(ports, expected);
    }

    #[test]
    fn rejects_incomplete_draw_bucket_and_returns_source_error() {
        // Sixteen final u16 values are outside complete buckets for width 63.
        let mut draws = [Ok(u16::MAX), Ok(0), Err("RNG unavailable")].into_iter();
        let mut ports = order(1024, 0, || draws.next().unwrap());
        assert_eq!(ports.next(), Some(Ok(LOWEST_PORT)));
        assert_eq!(ports.next(), Some(Err("RNG unavailable")));
    }

    #[test]
    fn every_part_gets_one_port() {
        let ports: Vec<u16> = seeded(7).collect();
        assert_eq!(ports.len(), PACKETS as usize);
        let parts: HashSet<usize> = ports.iter().map(|port| usize::from(port - LOWEST_PORT) * PACKETS as usize / SPAN).collect();
        assert_eq!(parts.len(), PACKETS as usize);
    }

    #[test]
    fn half_of_the_packets_reach_every_run_as_long_as_the_pool() {
        for seed in 0..50 {
            let mut sent = vec![false; 65_536];
            for port in seeded(seed).take(PACKETS as usize / 2) {
                sent[usize::from(port)] = true;
            }
            let run = POOL as usize;
            let reached = (usize::from(LOWEST_PORT)..=65_536 - run).all(|first| sent[first..first + run].iter().any(|sent| *sent));
            assert!(reached, "seed {seed}");
        }
    }

    #[test]
    fn a_pool_at_a_fixed_distance_is_not_missed_by_its_remainder() {
        // The count with its bits reversed reached 50, 25, 13 and 4 in 100 of these pools.
        for stride in [2usize, 4, 8, 64] {
            let reached = (0..400u64)
                .filter(|seed| {
                    let first = (seed.wrapping_mul(0xD1B5_4A32_D192_ED03) >> 40) as usize % SPAN;
                    let pool: HashSet<u16> = (0..POOL as usize).map(|index| LOWEST_PORT + ((first + stride * index) % SPAN) as u16).collect();
                    seeded(*seed).any(|port| pool.contains(&port))
                })
                .count();
            assert!(reached >= 380, "stride {stride}: {reached} of 400");
        }
    }

    const PEER: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 9), 40_123);

    #[test]
    fn one_address_gets_the_whole_order() {
        let targets = dealt_targets(PACKETS, &[*PEER.ip()], draws(7)).unwrap();
        assert!(targets.into_iter().eq(seeded(7).map(|port| SocketAddrV4::new(*PEER.ip(), port))));
    }

    #[test]
    fn a_pool_on_one_of_three_busy_addresses_is_reached() {
        let addresses = [1, 2, 3].map(|last| Ipv4Addr::new(198, 51, 100, last));
        let reached = (0..400).filter(|&seed| {
            let mut nats = addresses.map(|address| Nat::new(seed, address, Scope::AddressAndPort,
                Scope::AddressAndPort, Ports::Counter { step: 1 }, 430.0));
            let pool = &mut nats[seed as usize % addresses.len()];
            for socket in 0..POOL { pool.send(socket, PEER, socket * 5); }
            dealt_targets(PACKETS, &addresses, draws(seed)).unwrap().into_iter()
                .any(|target| target.ip() == &pool.address && pool.receive(target.port(), PEER).is_some())
        }).count();
        assert!(reached >= 280, "{reached} of 400");
    }

    /// How many packets the side with one endpoint sends before one reaches a pool mapping, where
    /// the pool's NAT lets a packet in only from the endpoint its socket sent to.
    fn packets_until_reached(seed: u64, ports: Ports, foreign_per_second: f64) -> Option<usize> {
        let mut nat = Nat::new(seed, Ipv4Addr::new(198, 51, 100, 7), Scope::AddressAndPort, Scope::AddressAndPort, ports, foreign_per_second);
        // The pool is made at one socket every two milliseconds, as the product makes it.
        for socket in 0..POOL {
            nat.send(socket, PEER, socket * 2);
        }
        seeded(seed).position(|port| nat.receive(port, PEER).is_some()).map(|index| index + 1)
    }

    #[test]
    fn a_pool_on_one_destinations_counter_is_reached_by_half_of_the_packets() {
        // What a campus network showed: a counter for each destination, counting up by one, with
        // nobody else sending to that destination.
        for seed in 0..200 {
            let packets = packets_until_reached(seed, Ports::Destinations { counters: 4096 }, 0.0);
            assert!(packets.is_some_and(|packets| packets <= PACKETS as usize / 2), "seed {seed}: {packets:?}");
        }
        // Other subscribers taking fifty ports a second from the same counter stretch the run,
        // and a longer run is no harder to reach.
        for seed in 0..200 {
            assert!(packets_until_reached(seed, Ports::Destinations { counters: 4096 }, 50.0).is_some(), "seed {seed}");
        }
    }

    #[test]
    fn a_pool_drawn_at_random_is_reached_as_often_as_by_distinct_random_ports() {
        // 256 mappings and 1,024 ports among 64,512: about 98 in 100 whatever the ports.
        let reached = (0..400).filter(|seed| packets_until_reached(*seed, Ports::Drawn, 0.0).is_some()).count();
        assert!(reached >= 380, "{reached} of 400");
    }
}
