//! A NAT in memory, for trying plans without a network.
//!
//! It gives public ports to outgoing packets the way a chosen kind of NAT does, lets other
//! subscribers take ports meanwhile, and decides what may come back in. Nothing here opens a
//! socket or sends a packet: a test asks it where a packet would leave from, and whether one
//! arriving would get through.
use crate::mapping::{wrap_port, LOWEST_PORT, PORT_SPAN};
use std::net::{Ipv4Addr, SocketAddrV4};

/// How much of a destination a mapping or a filter is tied to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    /// Nothing: one mapping per socket, or packets let in from anywhere.
    Any,
    /// The destination's address.
    Address,
    /// Its address and port.
    AddressAndPort,
}

/// How a new mapping gets its port.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ports {
    /// The socket's own port.
    Kept,
    /// One counter for every mapping.
    Counter { step: u16 },
    /// One counter advancing by a signed step, wrapping across `[LOWEST_PORT..=u16::MAX]`.
    CounterSigned { step: i16 },
    /// Several counters. Each walks a block of `block` ports and moves on `stride` blocks at the
    /// block's end. A destination uses a few of them, the first half the time, the second a
    /// quarter and so on, and which one a mapping takes does not follow its socket from one
    /// destination to another.
    Lanes { counters: u16, block: u16, stride: u16 },
    /// A counter for each of `counters` groups of destinations, counting up by one. A
    /// destination's address and its port without the lowest bit choose its group, so with many
    /// groups a destination nobody else sends to has a counter to itself. A campus network showed
    /// this: toward sixteen ports of one address, each even port and the odd one above it shared
    /// a counter, and 33 of 34 mappings took the port after the last.
    Destinations { counters: u16 },
    /// A few counters shared by every destination, counting up by one: a new mapping takes the
    /// next port of the one its flow falls on. A home line showed this, three counters within
    /// 120 ports that other traffic moved by less than a port a second, and a mobile network six
    /// that moved by sixteen.
    Shared { counters: u16 },
    /// CGNAT Port Block Allocation: uniform 5-tuple collision-free draws from an unaligned
    /// contiguous block of `size` ports inside `[LOWEST_PORT..=u16::MAX]`.
    Block { size: u16 },
    /// A draw from all ports.
    Drawn,
}

struct Mapped {
    socket: u32,
    to: SocketAddrV4,
    port: u16,
    sent: Vec<SocketAddrV4>,
}

pub struct Nat {
    pub address: Ipv4Addr,
    mapping: Scope,
    filtering: Scope,
    ports: Ports,
    /// Mappings that other subscribers make on each counter in a second.
    foreign_per_second: f64,
    secret: u64,
    random: u64,
    /// The port each counter gives next.
    counters: Vec<u16>,
    /// Start port for [`Ports::Block`].
    block_base: u16,
    now_ms: u32,
    mappings: Vec<Mapped>,
}

const SPAN: u32 = PORT_SPAN;
/// The local port of socket `socket`, which a NAT that keeps ports shows.
pub fn local_port(socket: u32) -> u16 {
    50_000 + (socket % 10_000) as u16
}

fn mix(value: u64) -> u64 {
    let value = (value ^ (value >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    let value = (value ^ (value >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    value ^ (value >> 31)
}

impl Nat {
    pub fn new(seed: u64, address: Ipv4Addr, mapping: Scope, filtering: Scope, ports: Ports, foreign_per_second: f64) -> Self {
        let mut nat = Self {
            address,
            mapping,
            filtering,
            ports,
            foreign_per_second,
            secret: mix(seed),
            random: mix(seed.wrapping_add(1)) | 1,
            counters: Vec::new(),
            block_base: LOWEST_PORT,
            now_ms: 0,
            mappings: Vec::new(),
        };
        let counters = match ports {
            Ports::Lanes { counters, .. } | Ports::Destinations { counters } | Ports::Shared { counters } => counters,
            _ => 1,
        };
        nat.counters = (0..counters).map(|_| LOWEST_PORT + (nat.draw() % u64::from(SPAN)) as u16).collect();
        if let Ports::Block { size } = ports {
            assert!(size >= 1 && u32::from(size) <= SPAN, "block size {size}");
            let max_base = u16::MAX - size;
            let choices = u32::from(max_base - LOWEST_PORT) + 1;
            nat.block_base = LOWEST_PORT + (nat.draw() % u64::from(choices)) as u16;
        }
        nat
    }

    /// Sets the next port emitted by counter `index` (clamped to `[LOWEST_PORT..=u16::MAX]`).
    pub fn set_counter(&mut self, index: usize, port: u16) {
        if let Some(counter) = self.counters.get_mut(index) {
            *counter = port.max(LOWEST_PORT);
        }
    }

    /// The inclusive `[low, high]` range of a [`Ports::Block`] allocator, if any.
    pub fn block_range(&self) -> Option<(u16, u16)> {
        match self.ports {
            Ports::Block { size } => Some((self.block_base, self.block_base + size - 1)),
            _ => None,
        }
    }

    /// Moves a [`Ports::Block`] allocator's base to `base` (when `[base..base+size)` fits in
    /// `[LOWEST_PORT..=u16::MAX]`).
    pub fn set_block_base(&mut self, base: u16) {
        if let Ports::Block { size } = self.ports {
            assert!(base >= LOWEST_PORT && u32::from(base) + u32::from(size) - 1 <= u32::from(u16::MAX));
            self.block_base = base;
        }
    }

    /// Shifts a [`Ports::Block`] allocator to a disjoint block elsewhere in `[LOWEST_PORT..=u16::MAX]`
    /// to model a carrier reassigning a subscriber's port block between survey and punch.
    pub fn shift_block(&mut self) {
        let Ports::Block { size } = self.ports else { return };
        let old_low = self.block_base;
        let old_high = old_low + size - 1;
        let max_base = u16::MAX - size;
        let choices = u32::from(max_base - LOWEST_PORT) + 1;
        for _ in 0..64 {
            let candidate = LOWEST_PORT + (self.draw() % u64::from(choices)) as u16;
            let cand_high = candidate + size - 1;
            if cand_high < old_low || candidate > old_high {
                self.block_base = candidate;
                return;
            }
        }
        // Deterministic fallback if random attempts overlapped.
        let shifted = if u32::from(old_high) + u32::from(size) + 16 <= u32::from(u16::MAX) {
            old_high + 16
        } else {
            LOWEST_PORT
        };
        self.block_base = shifted;
    }

    fn draw(&mut self) -> u64 {
        self.random ^= self.random >> 12;
        self.random ^= self.random << 25;
        self.random ^= self.random >> 27;
        self.random.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    /// The port a counter gives after `port`.
    fn after(&self, port: u16) -> u16 {
        let next = match self.ports {
            Ports::Counter { step } => u32::from(port) + u32::from(step),
            Ports::CounterSigned { step } => return wrap_port(port, i64::from(step)),
            Ports::Lanes { block, stride, .. } => {
                let offset = (u32::from(port) - u32::from(LOWEST_PORT)) % u32::from(block);
                match offset + 1 < u32::from(block) {
                    true => u32::from(port) + 1,
                    false => u32::from(port) + 1 + u32::from(stride - 1) * u32::from(block),
                }
            }
            Ports::Kept | Ports::Drawn | Ports::Block { .. } | Ports::Destinations { .. } | Ports::Shared { .. } => u32::from(port) + 1,
        };
        (u32::from(LOWEST_PORT) + (next - u32::from(LOWEST_PORT)) % SPAN) as u16
    }

    fn take(&mut self, counter: usize) -> u16 {
        let port = self.counters[counter];
        self.counters[counter] = self.after(port);
        port
    }

    /// Lets time pass: other subscribers take ports from every counter.
    fn pass(&mut self, now_ms: u32) {
        let mean = self.foreign_per_second * f64::from(now_ms.saturating_sub(self.now_ms)) / 1000.0;
        self.now_ms = self.now_ms.max(now_ms);
        if mean <= 0.0 {
            return;
        }
        for counter in 0..self.counters.len() {
            // A Poisson count by multiplying uniform draws down to its floor.
            let (floor, mut product) = ((-mean).exp(), 1.0);
            loop {
                product *= (self.draw() >> 11) as f64 / (1u64 << 53) as f64;
                if product <= floor {
                    break;
                }
                self.take(counter);
            }
        }
    }

    /// The counter a new mapping from `socket` to `to` takes.
    fn lane(&self, socket: u32, to: SocketAddrV4, counters: u16) -> usize {
        let destination = mix(self.secret ^ (u64::from(u32::from(*to.ip())) << 16) ^ u64::from(to.port()));
        let rank = mix(destination ^ u64::from(socket).wrapping_mul(0x9E37_79B9_7F4A_7C15)).trailing_ones().min(5);
        (mix(destination.wrapping_add(u64::from(rank))) % u64::from(counters)) as usize
    }

    /// A packet leaves `socket` for `to` at `now_ms`. Returns the public port it leaves from.
    pub fn send(&mut self, socket: u32, to: SocketAddrV4, now_ms: u32) -> u16 {
        self.pass(now_ms);
        let mapping = self.mapping;
        let shares = |mapped: &Mapped| {
            mapped.socket == socket
                && match mapping {
                    Scope::Any => true,
                    Scope::Address => mapped.to.ip() == to.ip(),
                    Scope::AddressAndPort => mapped.to == to,
                }
        };
        if let Some(mapped) = self.mappings.iter_mut().find(|mapped| shares(mapped)) {
            if !mapped.sent.contains(&to) {
                mapped.sent.push(to);
            }
            return mapped.port;
        }
        let port = match self.ports {
            Ports::Kept => local_port(socket),
            Ports::Counter { .. } | Ports::CounterSigned { .. } => self.take(0),
            Ports::Lanes { counters, .. } => self.take(self.lane(socket, to, counters)),
            Ports::Destinations { counters } => {
                let group = mix(self.secret ^ (u64::from(u32::from(*to.ip())) << 16) ^ u64::from(to.port() >> 1)) % u64::from(counters);
                self.take(group as usize)
            }
            Ports::Shared { counters } => {
                let flow = mix(self.secret ^ (u64::from(socket) << 48) ^ (u64::from(u32::from(*to.ip())) << 16) ^ u64::from(to.port()));
                self.take((flow % u64::from(counters)) as usize)
            }
            Ports::Block { size } => {
                let start = (self.draw() % u64::from(size)) as u16;
                let filtering = self.filtering;
                let conflicts = |candidate: u16| {
                    self.mappings.iter().any(|mapped| {
                        mapped.port == candidate
                            && match (mapping, filtering) {
                                (Scope::Any, _) | (_, Scope::Any) => true,
                                (Scope::Address, _) | (_, Scope::Address) => mapped.to.ip() == to.ip(),
                                (Scope::AddressAndPort, Scope::AddressAndPort) => mapped.to == to,
                            }
                    })
                };
                (0..size)
                    .map(|offset| self.block_base + (start + offset) % size)
                    .find(|&candidate| !conflicts(candidate))
                    .unwrap_or(self.block_base + start)
            }
            Ports::Drawn => LOWEST_PORT + (self.draw() % u64::from(SPAN)) as u16,
        };
        self.mappings.push(Mapped { socket, to, port, sent: vec![to] });
        port
    }

    /// A packet arrives at public port `port` from `from`. Returns the socket it reaches, when the
    /// NAT lets it in.
    pub fn receive(&self, port: u16, from: SocketAddrV4) -> Option<u32> {
        let filtering = self.filtering;
        self.mappings
            .iter()
            .find(|mapped| {
                mapped.port == port
                    && match filtering {
                        Scope::Any => true,
                        Scope::Address => mapped.sent.iter().any(|sent| sent.ip() == from.ip()),
                        Scope::AddressAndPort => mapped.sent.contains(&from),
                    }
            })
            .map(|mapped| mapped.socket)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mapping::{Allocator, Model, Sample};

    const LANES: Ports = Ports::Lanes { counters: 32, block: 31, stride: 8 };
    const HARD: Ipv4Addr = Ipv4Addr::new(203, 0, 113, 7);
    const EASY: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 9);

    fn observer(index: u32) -> SocketAddrV4 {
        // Two ports on each of several addresses, as public servers offer.
        SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 1 + (index / 2) as u8), 3478 + (index % 2) as u16)
    }

    /// A survey as the tool makes it: two sockets ask every observer, then `extra` new sockets ask
    /// one observer each, a tenth of a second apart. Returns the samples and the time it ended.
    fn survey(nat: &mut Nat, observers: u32, extra: u32) -> (Vec<Sample>, u32) {
        let (mut samples, mut now_ms) = (Vec::new(), 0);
        let asks = (0..2).flat_map(|socket| (0..observers).map(move |index| (socket, index))).chain((2..2 + extra).map(|socket| (socket, socket % observers)));
        for (socket, index) in asks {
            now_ms += 100;
            let mapped = SocketAddrV4::new(nat.address, nat.send(socket, observer(index), now_ms));
            samples.push(Sample { socket: socket as u16, local_port: local_port(socket), observer: observer(index), sent_ms: now_ms, mapped });
        }
        (samples, now_ms)
    }

    #[test]
    fn the_model_reads_each_kind_of_nat() {
        let read = |mapping, ports| {
            let mut nat = Nat::new(7, HARD, mapping, Scope::AddressAndPort, ports, 0.2);
            Model::read(&survey(&mut nat, 6, 24).0).unwrap().allocator
        };
        assert_eq!(read(Scope::Any, Ports::Kept), Allocator::Point { port: local_port(0), preserved: true });
        assert!(matches!(read(Scope::Any, Ports::Drawn), Allocator::Point { preserved: false, .. }));
        assert!(matches!(read(Scope::AddressAndPort, Ports::Counter { step: 1 }), Allocator::Cursors(cursors) if cursors.len() == 1));
        assert!(matches!(read(Scope::AddressAndPort, LANES), Allocator::Cursors(cursors) if cursors.len() > 3));
        assert!(matches!(read(Scope::AddressAndPort, Ports::Drawn), Allocator::Drawn { .. }));
    }

    #[test]
    fn a_filter_lets_in_what_its_scope_allows() {
        let peer = SocketAddrV4::new(EASY, 40_000);
        let other_port = SocketAddrV4::new(EASY, 40_001);
        let stranger = SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 77), 40_000);
        let admits = |filtering| {
            let mut nat = Nat::new(1, HARD, Scope::AddressAndPort, filtering, Ports::Counter { step: 1 }, 0.0);
            let port = nat.send(3, peer, 10);
            [peer, other_port, stranger].map(|from| nat.receive(port, from) == Some(3))
        };
        assert_eq!(admits(Scope::Any), [true, true, true]);
        assert_eq!(admits(Scope::Address), [true, true, false]);
        assert_eq!(admits(Scope::AddressAndPort), [true, false, false]);
    }

    /// A NAT with one mapping per socket against one with lanes: the hard side opens `sockets`
    /// toward the easy side's mapping, and the easy side sends to the ports the model aims at.
    /// Returns how many of `trials` pairs met.
    fn point_meets_lanes(observers: u32, extra: u32, sockets: u32, trials: u64) -> u64 {
        (0..trials)
            .filter(|&seed| {
                let mut hard = Nat::new(seed, HARD, Scope::AddressAndPort, Scope::AddressAndPort, LANES, 0.5);
                let mut easy = Nat::new(seed + 9_000, EASY, Scope::Any, Scope::AddressAndPort, Ports::Kept, 0.0);
                let (samples, ended_ms) = survey(&mut hard, observers, extra);
                let peer = SocketAddrV4::new(EASY, easy.send(0, observer(0), 0));
                let open_ms = ended_ms + 300;
                let windows = Model::read(&samples).unwrap().aim(open_ms, 1_024);
                let opened: Vec<u16> = (0..sockets).map(|socket| hard.send(1_000 + socket, peer, open_ms)).collect();
                windows.iter().any(|window| {
                    window.ports().any(|port| {
                        easy.send(0, SocketAddrV4::new(HARD, port), open_ms + 50);
                        // A packet that finds a mapping of the hard side gets in, and its answer comes back.
                        opened.contains(&port) && hard.receive(port, peer).is_some() && easy.receive(peer.port(), SocketAddrV4::new(HARD, port)) == Some(0)
                    })
                })
            })
            .count() as u64
    }

    #[test]
    fn more_destinations_read_and_more_sockets_opened_meet_more_often() {
        const TRIALS: u64 = 400;
        let few = [point_meets_lanes(4, 10, 1, TRIALS), point_meets_lanes(4, 10, 8, TRIALS)];
        let many = [point_meets_lanes(12, 36, 1, TRIALS), point_meets_lanes(12, 36, 8, TRIALS)];
        eprintln!("point x lanes, met of {TRIALS} with one and with eight sockets: four destinations read {few:?}, twelve read {many:?}");
        assert!(few[1] > few[0] && many[1] > many[0] && many[0] > few[0] && many[1] > few[1]);
        assert!(many[1] * 2 > TRIALS);
    }
}
