//! Evidence probe, not for merge. Two full RTC peers in memory, no sockets, synthetic RTP both ways.
//!
//! Each peer is behind a NAT. At the fault the mapping of B's socket moves to a new port (B keeps its
//! socket, as after a rebinding or a handoff on a wildcard socket); the old mapping passes nothing from then
//! on. An optional gap passes nothing at all first. A NAT either lets any source in (open) or only a
//! source its socket has already sent to (restricted, the common home router). Optionally, some seconds after the
//! fault, either each side is given one more socket with a path already opened between the two, as a
//! finished preparation adopted into the RTC would give it, or B's new mapping is given to both sides as one
//! more server-reflexive candidate of the SAME socket, as a repeated STUN observation would give it.
//!
//! The questions: does the same RTC carry media again, when, and what does each side's consented send path
//! say meanwhile?
//!
//!   cargo test --locked --test mapping_change_probe -- --nocapture
//!   PROBE_RUNS (default 10) repeats each case; PROBE_SECONDS (default 60) is the time watched after the fault.
use std::{
    collections::{HashSet, VecDeque},
    net::SocketAddr,
    time::{Duration, Instant},
};
use str0m::{
    Candidate, Event, Input, Output, Rtc,
    format::Codec,
    media::{Direction, MediaKind, Mid, Pt},
    net::{Protocol, Receive, Transmit},
    rtp::RtpWrite,
};

const A: usize = 0;
const B: usize = 1;

fn addr(text: &str) -> SocketAddr {
    text.parse().unwrap()
}

/// One local UDP socket behind its NAT.
struct Socket {
    owner: usize,
    local: SocketAddr,
    /// The mapping before the fault and after it.
    public: [SocketAddr; 2],
    /// The NAT admits only sources this socket has sent to.
    restricted: bool,
    sent_to: HashSet<SocketAddr>,
}

struct Case {
    offerer: usize,
    gap: Duration,
    /// Whether A's and B's NAT admit only sources their socket has sent to.
    restricted: [bool; 2],
    adopt_after: Option<Duration>,
    /// B's new mapping is signalled as a candidate this long after the fault.
    trickle_after: Option<Duration>,
}

struct Lab {
    peers: [Rtc; 2],
    deadlines: [Instant; 2],
    sockets: Vec<Socket>,
    packets: VecDeque<(Instant, usize, Protocol, SocketAddr, SocketAddr, Vec<u8>)>,
    fault: Instant,
    gap: Duration,
    log: Vec<(Instant, String)>,
    rtp: [Vec<Instant>; 2],
    path: [Option<String>; 2],
    consent: [bool; 2],
}

impl Lab {
    /// The network between the two: who receives this packet, from which address, or nobody.
    fn carry(&mut self, from: usize, packet: Transmit, now: Instant) {
        if now >= self.fault && now < self.fault + self.gap {
            return;
        }
        let era = usize::from(now >= self.fault);
        let Some(sender) = self.sockets.iter().position(|s| s.owner == from && s.local == packet.source) else {
            return;
        };
        self.sockets[sender].sent_to.insert(packet.destination);
        let source = self.sockets[sender].public[era];
        let Some(receiver) = self.sockets.iter().find(|s| s.owner != from && s.public[era] == packet.destination) else {
            return;
        };
        if receiver.restricted && !receiver.sent_to.contains(&source) {
            return;
        }
        self.packets.push_back((
            now + Duration::from_millis(15), receiver.owner, packet.proto, source, receiver.local, packet.contents.to_vec(),
        ));
    }

    fn note(&mut self, now: Instant, text: String) {
        self.log.push((now, text));
    }

    fn drain(&mut self, peer: usize, now: Instant) {
        for _ in 0..10_000 {
            match self.peers[peer].poll_output().expect("SDK output") {
                Output::Timeout(at) => {
                    self.deadlines[peer] = at;
                    self.sample(peer, now);
                    return;
                }
                Output::Transmit(packet) => self.carry(peer, packet, now),
                Output::Event(Event::IceConnectionStateChange(state)) => {
                    self.note(now, format!("{} ICE {state:?}", name(peer)));
                }
                Output::Event(Event::RtpPacket(_)) => self.rtp[peer].push(now),
                Output::Event(_) => {}
            }
        }
        panic!("output drain must terminate");
    }

    /// Records each change of a side's consented send path and of its send consent.
    fn sample(&mut self, peer: usize, now: Instant) {
        let path = self.peers[peer].consented_send_path().map(|path| {
            format!("{} -> {} ({:?}/{:?})", path.source, path.destination, path.local_kind, path.remote_kind)
        });
        if path != self.path[peer] {
            self.note(now, format!("{} consented path: {}", name(peer), path.as_deref().unwrap_or("none")));
            self.path[peer] = path;
        }
        let consent = self.peers[peer].has_send_consent();
        if consent != self.consent[peer] {
            self.note(now, format!("{} send consent: {consent}", name(peer)));
            self.consent[peer] = consent;
        }
    }

    fn receive_due(&mut self, now: Instant) {
        while self.packets.front().is_some_and(|(at, ..)| *at <= now) {
            let (_, to, proto, source, destination, contents) = self.packets.pop_front().unwrap();
            let Ok(incoming) = Receive::new(proto, source, destination, &contents) else {
                continue;
            };
            let input = Input::Receive(now, incoming);
            if self.peers[to].accepts(&input) {
                self.peers[to].handle_input(input).expect("SDK packet input");
            }
            self.drain(to, now);
        }
    }

    /// What a finished preparation hands the RTC: one more socket a side, each knowing the other's mapping,
    /// with the path between them already open. The same candidates `Adopt` adds in Native.
    fn adopt(&mut self, now: Instant) {
        let locals = [addr("192.168.1.2:10001"), addr("10.0.0.2:20001")];
        let publics = [addr("203.0.113.5:40001"), addr("198.51.100.7:30002")];
        for peer in [A, B] {
            let restricted = self.sockets.iter().any(|s| s.owner == peer && s.restricted);
            self.sockets.push(Socket {
                owner: peer, local: locals[peer], public: [publics[peer]; 2], restricted,
                sent_to: HashSet::from([publics[1 - peer]]),
            });
        }
        for peer in [A, B] {
            self.peers[peer].add_local_candidate(Candidate::host(locals[peer], "udp").unwrap());
            self.peers[peer].add_remote_candidate(Candidate::host(publics[1 - peer], "udp").unwrap());
            self.drain(peer, now);
        }
        self.note(now, "one more socket a side, with an open path between them (as an adopted preparation)".into());
    }
}

impl Lab {
    /// What observing the mapping again hands the RTC: the same socket's new server-reflexive candidate,
    /// local on B and remote on A. Nothing else changes.
    fn trickle(&mut self, now: Instant) {
        let socket = self.sockets.iter().find(|s| s.owner == B).unwrap();
        let (mapping, base) = (socket.public[1], socket.local);
        self.peers[B].add_local_candidate(Candidate::server_reflexive(mapping, base, "udp").unwrap());
        self.peers[A].add_remote_candidate(Candidate::server_reflexive(mapping, base, "udp").unwrap());
        for peer in [A, B] {
            self.drain(peer, now);
        }
        self.note(now, "B's new mapping signalled as one more candidate of the same socket".into());
    }
}

fn name(peer: usize) -> &'static str {
    ["A (stays)", "B (rebinds)"][peer]
}

fn vp8(rtc: &Rtc) -> Pt {
    rtc.codec_config().params().iter().find(|p| p.spec().codec == Codec::Vp8).unwrap().pt()
}

/// One run, in seconds after the fault: when each direction carried media again and when each side's send
/// consent ended. `None` is never within the watched time.
struct Seen {
    resumed: [Option<f64>; 2],
    consent_ended: [Option<f64>; 2],
    timeline: Vec<String>,
}

fn spread(label: &str, mut values: Vec<Option<f64>>) -> String {
    let never = values.iter().filter(|v| v.is_none()).count();
    values.retain(Option::is_some);
    let mut seen: Vec<f64> = values.into_iter().flatten().collect();
    seen.sort_by(f64::total_cmp);
    match (seen.first(), seen.last()) {
        (Some(low), Some(high)) => format!(
            "{label}: {low:.2} to {high:.2} s, median {:.2} s ({} runs){}",
            seen[seen.len() / 2], seen.len(),
            if never > 0 { format!(", NEVER in {never} runs") } else { String::new() },
        ),
        _ => format!("{label}: never ({never} runs)"),
    }
}

fn run(case: &Case, seconds: u64) -> Seen {
    let epoch = Instant::now();
    let sockets = vec![
        Socket {
            owner: A, local: addr("192.168.1.2:10000"), public: [addr("203.0.113.5:40000"); 2],
            restricted: case.restricted[A], sent_to: HashSet::new(),
        },
        Socket {
            owner: B, local: addr("10.0.0.2:20000"),
            public: [addr("198.51.100.7:30000"), addr("198.51.100.7:30001")],
            restricted: case.restricted[B], sent_to: HashSet::new(),
        },
    ];
    let mut peers = [Rtc::builder().set_rtp_mode(true).build(epoch), Rtc::builder().set_rtp_mode(true).build(epoch)];
    for socket in &sockets {
        peers[socket.owner].add_local_candidate(Candidate::host(socket.local, "udp").unwrap()).unwrap();
        peers[socket.owner].add_local_candidate(Candidate::server_reflexive(socket.public[0], socket.local, "udp").unwrap());
    }
    let answerer = 1 - case.offerer;
    let mid: Mid;
    {
        let mut change = peers[case.offerer].sdp_api();
        change.add_channel("probe".into());
        mid = change.add_media(MediaKind::Video, Direction::SendRecv, None, None, None);
        let (offer, pending) = change.apply().unwrap();
        let answer = peers[answerer].sdp_api().accept_offer(offer).unwrap();
        peers[case.offerer].sdp_api().accept_answer(pending, answer).unwrap();
    }
    let pts = [vp8(&peers[A]), vp8(&peers[B])];
    let fault = epoch + Duration::from_secs(20);
    let mut lab = Lab {
        peers, deadlines: [epoch; 2], sockets, packets: VecDeque::new(), fault, gap: case.gap,
        log: vec![], rtp: [vec![], vec![]], path: [None, None], consent: [false; 2],
    };
    let finish = fault + Duration::from_secs(seconds);
    let mut adopt_at = case.adopt_after.map(|after| fault + after);
    let mut trickle_at = case.trickle_after.map(|after| fault + after);
    let (mut now, mut write_at, mut sequence, mut turns) = (epoch, epoch, 0_u64, 0_u64);
    while now < finish {
        turns += 1;
        assert!(turns < 2_000_000, "driver must make progress");
        lab.receive_due(now);
        if adopt_at.is_some_and(|at| at <= now) {
            adopt_at = None;
            lab.adopt(now);
        }
        if trickle_at.is_some_and(|at| at <= now) {
            trickle_at = None;
            lab.trickle(now);
        }
        if write_at <= now {
            for peer in 0..2 {
                lab.peers[peer].handle_input(Input::Timeout(now)).expect("write clock");
                if lab.peers[peer].is_alive() {
                    if let Some(tx) = lab.peers[peer].direct_api().stream_tx_by_mid(mid, None) {
                        tx.write_rtp(
                            RtpWrite::new(pts[peer], sequence.into(), (sequence * 9_000) as u32, now, [0x10, 0x00, 0xAA, 0xBB])
                                .marker(true),
                        );
                    }
                }
                lab.drain(peer, now);
            }
            sequence += 1;
            write_at = now + Duration::from_millis(100);
        }
        for peer in 0..2 {
            if lab.deadlines[peer] <= now {
                lab.peers[peer].handle_input(Input::Timeout(now)).expect("SDK timeout");
                lab.drain(peer, now);
            }
        }
        let next_packet = lab.packets.front().map_or(finish, |(at, ..)| *at);
        let mut next = finish.min(write_at).min(next_packet).min(lab.deadlines[0]).min(lab.deadlines[1]);
        for edge in [Some(fault), Some(fault + case.gap), adopt_at, trickle_at].into_iter().flatten() {
            if now < edge {
                next = next.min(edge);
            }
        }
        now = if next > now { next } else { now + Duration::from_millis(1) };
    }
    let after = |at: &Instant| at.duration_since(fault).as_secs_f64();
    let mut timeline = vec![];
    let mut consent_ended = [None; 2];
    for (at, text) in &lab.log {
        if *at >= fault {
            for peer in [A, B] {
                if *text == format!("{} send consent: false", name(peer)) {
                    consent_ended[peer] = Some(after(at));
                }
            }
            timeline.push(format!("+{:6.2} s  {text}", after(at)));
        } else if fault.duration_since(*at) <= Duration::from_secs(5) {
            timeline.push(format!("-{:6.2} s  {text}", fault.duration_since(*at).as_secs_f64()));
        }
    }
    // Media into B is A's direction, and the reverse.
    let resumed = [B, A].map(|receiver| lab.rtp[receiver].iter().find(|at| **at >= fault).map(after));
    Seen { resumed, consent_ended, timeline }
}

fn setting(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|value| value.parse().ok()).unwrap_or(default)
}

#[test]
fn a_changed_mapping_under_a_retained_socket() {
    let seconds = setting("PROBE_SECONDS", 60);
    let secs = Duration::from_secs;
    let mut cases = vec![];
    for offerer in [A, B] {
        for restricted in [[false, false], [true, false], [true, true]] {
            for gap in [0, 3] {
                cases.push(Case { offerer, gap: secs(gap), restricted, adopt_after: None, trickle_after: None });
            }
        }
        cases.push(Case { offerer, gap: secs(0), restricted: [true, true], adopt_after: Some(secs(3)), trickle_after: None });
        cases.push(Case { offerer, gap: secs(3), restricted: [true, true], adopt_after: Some(secs(6)), trickle_after: None });
        cases.push(Case { offerer, gap: secs(0), restricted: [true, false], adopt_after: Some(secs(3)), trickle_after: None });
        for restricted in [[true, false], [true, true]] {
            cases.push(Case { offerer, gap: secs(0), restricted, adopt_after: None, trickle_after: Some(secs(3)) });
            cases.push(Case { offerer, gap: secs(3), restricted, adopt_after: None, trickle_after: Some(secs(6)) });
        }
    }
    let runs = setting("PROBE_RUNS", 10);
    for case in &cases {
        let seen: Vec<Seen> = (0..runs).map(|_| run(case, seconds)).collect();
        println!(
            "\n== {} controls; NAT of A {}, of B {}; nothing passes for {:.0} s; {}",
            name(case.offerer),
            if case.restricted[A] { "restricted" } else { "open" },
            if case.restricted[B] { "restricted" } else { "open" },
            case.gap.as_secs_f64(),
            match (case.adopt_after, case.trickle_after) {
                (Some(after), _) => format!("a second socket {:.0} s after the fault", after.as_secs_f64()),
                (_, Some(after)) => format!("the new mapping signalled {:.0} s after the fault", after.as_secs_f64()),
                _ => "nothing added".into(),
            },
        );
        println!("  {}", spread("media A -> B again", seen.iter().map(|s| s.resumed[0]).collect()));
        println!("  {}", spread("media B -> A again", seen.iter().map(|s| s.resumed[1]).collect()));
        println!("  {}", spread("A's send consent ended", seen.iter().map(|s| s.consent_ended[A]).collect()));
        println!("  {}", spread("B's send consent ended", seen.iter().map(|s| s.consent_ended[B]).collect()));
        println!("  first run:");
        for line in &seen[0].timeline {
            println!("    {line}");
        }
    }
}
