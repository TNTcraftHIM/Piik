//! 400-seed deterministic Monte Carlo before-vs-after benchmark suite for the 3.1 HyperPunch engine.
//!
//! Simulates realistic multi-IP + same-IP dual-port STUN surveys and RFC 5780 filtering probes,
//! compares baseline 3.0 (`plan::tell` + `plan::part`) against 3.1 (`plan::profile` + `plan::hyperplan`),
//! and verifies exact bidirectional symmetric 4-tuple admission on both `sim::Nat` instances.
use piik_nat::mapping::{self, Filtering, Granularity, Model, Sample, Window, LOWEST_PORT};
use piik_nat::plan::{
    hyperplan, part, profile, tell, Action, Allocation, Part, Profile, MEET_SOCKETS,
    READY_SOCKETS, SURVEY_EVERY_MS, SURVEY_SOCKETS,
};
use piik_nat::search;
use piik_nat::sim::{local_port, Nat, Ports, Scope};
use std::net::{Ipv4Addr, SocketAddrV4};

const A_IP: Ipv4Addr = Ipv4Addr::new(203, 0, 113, 7);
const B_IP: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 9);
const DUMMY_PORT: u16 = 9;
const TRIALS: u64 = 400;
const LEAD_MS: u32 = 300;
const POOL_EVERY_MS: u32 = 5;
const SEARCH_EVERY_MS: u32 = 2;
const COLLIDE_EVERY_MS: u32 = 1;
const RANGE_PACKETS: u32 = 1024;
const BASELINE_POOL: u32 = 256;

/// Four observers across three distinct IPs (IP 1 offers two ports so ADM vs APDM is measured).
const OBSERVERS: [SocketAddrV4; 4] = [
    SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 1), 3478),
    SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 1), 3479),
    SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 2), 3478),
    SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 3), 3478),
];

#[derive(Clone, Copy)]
struct NatSpec {
    mapping: Scope,
    filtering: Scope,
    ports: Ports,
    foreign_per_second: f64,
    /// When true, shifts the carrier PBA block to a disjoint range after the survey.
    shift_block_after_survey: bool,
}

impl NatSpec {
    fn new(mapping: Scope, filtering: Scope, ports: Ports, foreign_per_second: f64) -> Self {
        Self { mapping, filtering, ports, foreign_per_second, shift_block_after_survey: false }
    }
    fn build(&self, seed: u64, ip: Ipv4Addr) -> Nat {
        Nat::new(seed, ip, self.mapping, self.filtering, self.ports, self.foreign_per_second)
    }
}

/// Runs RFC 5780 filtering probes on a dedicated socket, then a realistic multi-IP + dual-port
/// survey over `SURVEY_SOCKETS` sockets. Returns `(samples, filtering, ended_ms)`.
fn run_survey(nat: &mut Nat) -> (Vec<Sample>, Filtering, u32) {
    // Filtering probe runs first on socket 90 so it never shifts a sequential cursor after survey.
    let probe_port = nat.send(90, OBSERVERS[0], 0);
    let from_other_address = nat.receive(probe_port, SocketAddrV4::new(*OBSERVERS[2].ip(), 3479)) == Some(90);
    let from_other_port = nat.receive(probe_port, OBSERVERS[1]) == Some(90);
    let filtering = Filtering::from_probes(Some(from_other_address), Some(from_other_port));

    let start_ms = 20u32;
    let mut samples = Vec::with_capacity(usize::from(SURVEY_SOCKETS) * OBSERVERS.len());
    for socket in 0..u32::from(SURVEY_SOCKETS) {
        for (obs_idx, &observer) in OBSERVERS.iter().enumerate() {
            let now_ms = start_ms + socket * SURVEY_EVERY_MS + obs_idx as u32;
            let mapped = SocketAddrV4::new(nat.address, nat.send(socket, observer, now_ms));
            samples.push(Sample {
                socket: socket as u16,
                local_port: local_port(socket),
                observer,
                sent_ms: now_ms,
                mapped,
            });
        }
    }
    let ended_ms = samples.last().unwrap().sent_ms;
    (samples, filtering, ended_ms)
}

fn full_range_order(seed: u64) -> Vec<u16> {
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut draw = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    let start = draw() as u16;
    search::order(RANGE_PACKETS, start, move || Ok::<_, std::convert::Infallible>(draw() as u16))
        .map(Result::unwrap)
        .collect()
}

fn symmetric_established(nat_a: &Nat, sock_a: u32, port_a: u16, nat_b: &Nat, sock_b: u32, port_b: u16) -> bool {
    let a_ep = SocketAddrV4::new(nat_a.address, port_a);
    let b_ep = SocketAddrV4::new(nat_b.address, port_b);
    nat_a.receive(port_a, b_ep) == Some(sock_a) && nat_b.receive(port_b, a_ep) == Some(sock_b)
}

/// Runs baseline 3.0 (`tell` + `part`) and returns `(planned, connected_packets)`.
fn run_baseline(seed: u64, spec_a: NatSpec, spec_b: NatSpec) -> (bool, Option<u32>) {
    let mut nat_a = spec_a.build(seed, A_IP);
    let mut nat_b = spec_b.build(seed + 50_000, B_IP);
    let (samples_a, _, ended_a) = run_survey(&mut nat_a);
    let (samples_b, _, ended_b) = run_survey(&mut nat_b);
    if spec_a.shift_block_after_survey {
        nat_a.shift_block();
    }
    if spec_b.shift_block_after_survey {
        nat_b.shift_block();
    }
    let planned_ms = ended_a.max(ended_b) + LEAD_MS;
    let (Ok(told_a), Ok(told_b)) = (tell(&samples_a, planned_ms), tell(&samples_b, planned_ms)) else {
        return (false, None);
    };
    let (Some(part_a), Some(part_b)) = (part(&told_a, &told_b), part(&told_b, &told_a)) else {
        return (false, None);
    };
    let open_ms = planned_ms;
    let hit = match (part_a, part_b) {
        (Part::Send { port: pb }, Part::Send { port: pa }) => {
            let ea = nat_a.send(0, SocketAddrV4::new(B_IP, pb), open_ms);
            let eb = nat_b.send(0, SocketAddrV4::new(A_IP, pa), open_ms);
            symmetric_established(&nat_a, 0, ea, &nat_b, 0, eb).then_some(2)
        }
        (Part::Search { named }, Part::Pool { port: pa }) => {
            sim_baseline_search_pool(seed, &mut nat_a, &mut nat_b, pa, &named, open_ms)
        }
        (Part::Pool { port: pb }, Part::Search { named }) => {
            sim_baseline_search_pool(seed, &mut nat_b, &mut nat_a, pb, &named, open_ms)
        }
        (Part::Meet { port: pb }, Part::Meet { port: pa }) => {
            let to_b = SocketAddrV4::new(B_IP, pb);
            let to_a = SocketAddrV4::new(A_IP, pa);
            let mut packets = 0u32;
            let mut found = None;
            for i in 0..u32::from(MEET_SOCKETS) {
                let now_ms = open_ms + i * POOL_EVERY_MS;
                let ea = nat_a.send(1000 + i, to_b, now_ms);
                let eb = nat_b.send(1000 + i, to_a, now_ms);
                packets += 2;
                if let (Some(sa), Some(sb)) = (nat_a.receive(pa, to_b), nat_b.receive(pb, to_a)) {
                    if symmetric_established(&nat_a, sa, pa, &nat_b, sb, pb) {
                        found = Some(packets);
                        break;
                    }
                }
                let _ = (ea, eb);
            }
            found
        }
        _ => None,
    };
    (true, hit)
}

fn sim_baseline_search_pool(
    seed: u64,
    searcher: &mut Nat,
    pooler: &mut Nat,
    searcher_port: u16,
    named: &[Window],
    open_ms: u32,
) -> Option<u32> {
    let searcher_ep = SocketAddrV4::new(searcher.address, searcher_port);
    let start_ms = open_ms + POOL_EVERY_MS * if named.is_empty() { BASELINE_POOL } else { u32::from(READY_SOCKETS) };
    let mut opened = 0u32;
    let mut sent_search = 0u32;
    for (idx, target) in named.iter().flat_map(Window::ports).chain(full_range_order(seed)).enumerate() {
        let now_ms = start_ms + idx as u32 * SEARCH_EVERY_MS;
        while opened < BASELINE_POOL && open_ms + opened * POOL_EVERY_MS <= now_ms {
            pooler.send(1000 + opened, searcher_ep, open_ms + opened * POOL_EVERY_MS);
            opened += 1;
        }
        let src_port = searcher.send(0, SocketAddrV4::new(pooler.address, target), now_ms);
        sent_search += 1;
        if let Some(pool_sock) = pooler.receive(target, SocketAddrV4::new(searcher.address, src_port)) {
            if symmetric_established(searcher, 0, src_port, pooler, pool_sock, target) {
                return Some(sent_search + opened);
            }
        }
    }
    None
}

/// Runs HyperPunch 3.1 (`profile` + `hyperplan`) and returns `(planned, connected_packets)`.
fn run_hyperpunch(seed: u64, spec_a: NatSpec, spec_b: NatSpec) -> (bool, Option<u32>) {
    let mut nat_a = spec_a.build(seed, A_IP);
    let mut nat_b = spec_b.build(seed + 50_000, B_IP);
    let (samples_a, filt_a, ended_a) = run_survey(&mut nat_a);
    let (samples_b, filt_b, ended_b) = run_survey(&mut nat_b);
    if spec_a.shift_block_after_survey {
        nat_a.shift_block();
    }
    if spec_b.shift_block_after_survey {
        nat_b.shift_block();
    }
    let planned_ms = ended_a.max(ended_b) + LEAD_MS;
    let (Ok(prof_a), Ok(prof_b)) = (profile(&samples_a, filt_a, planned_ms), profile(&samples_b, filt_b, planned_ms)) else {
        return (false, None);
    };
    let (Some(act_a), Some(act_b)) = (hyperplan(&prof_a, &prof_b, true), hyperplan(&prof_b, &prof_a, false)) else {
        return (false, None);
    };
    let open_ms = planned_ms;
    let hit = execute_hyperplan(seed, &mut nat_a, &prof_a, act_a, &mut nat_b, &prof_b, act_b, open_ms);
    (true, hit)
}

fn retained_or_fresh_socket(prof: &Profile) -> u32 {
    if matches!(prof.allocation, Allocation::Point(_)) { 0 } else { 1000 }
}

fn execute_hyperplan(
    seed: u64,
    nat_a: &mut Nat,
    prof_a: &Profile,
    act_a: Action,
    nat_b: &mut Nat,
    prof_b: &Profile,
    act_b: Action,
    open_ms: u32,
) -> Option<u32> {
    match (act_a, act_b) {
        (Action::Send { port: pb }, Action::Send { port: pa }) => {
            let sa = retained_or_fresh_socket(prof_a);
            let sb = retained_or_fresh_socket(prof_b);
            let ea = nat_a.send(sa, SocketAddrV4::new(B_IP, pb), open_ms);
            let eb = nat_b.send(sb, SocketAddrV4::new(A_IP, pa), open_ms);
            symmetric_established(nat_a, sa, ea, nat_b, sb, eb).then_some(2)
        }
        (Action::PrimeAndAccept, Action::Send { port: pa }) => {
            sim_prime_and_send(nat_a, retained_or_fresh_socket(prof_a), nat_b, retained_or_fresh_socket(prof_b), pa, open_ms)
        }
        (Action::Send { port: pb }, Action::PrimeAndAccept) => {
            sim_prime_and_send(nat_b, retained_or_fresh_socket(prof_b), nat_a, retained_or_fresh_socket(prof_a), pb, open_ms)
        }
        (Action::PrimeAndAccept, Action::Search { focused, fallback_full_range }) => {
            sim_prime_and_search(seed, nat_a, retained_or_fresh_socket(prof_a), nat_b, retained_or_fresh_socket(prof_b), &focused, fallback_full_range, open_ms)
        }
        (Action::Search { focused, fallback_full_range }, Action::PrimeAndAccept) => {
            sim_prime_and_search(seed, nat_b, retained_or_fresh_socket(prof_b), nat_a, retained_or_fresh_socket(prof_a), &focused, fallback_full_range, open_ms)
        }
        (Action::Search { focused, fallback_full_range }, Action::Pool { targets, sockets }) => {
            sim_search_and_pool(seed, nat_a, retained_or_fresh_socket(prof_a), &focused, fallback_full_range, nat_b, &targets, sockets, open_ms)
        }
        (Action::Pool { targets, sockets }, Action::Search { focused, fallback_full_range }) => {
            sim_search_and_pool(seed, nat_b, retained_or_fresh_socket(prof_b), &focused, fallback_full_range, nat_a, &targets, sockets, open_ms)
        }
        (Action::Meet { port: pb }, Action::Meet { port: pa }) => {
            let to_b = SocketAddrV4::new(B_IP, pb);
            let to_a = SocketAddrV4::new(A_IP, pa);
            let mut packets = 0u32;
            for i in 0..u32::from(MEET_SOCKETS) {
                let now_ms = open_ms + i * POOL_EVERY_MS;
                nat_a.send(1000 + i, to_b, now_ms);
                nat_b.send(1000 + i, to_a, now_ms);
                packets += 2;
                if let (Some(sa), Some(sb)) = (nat_a.receive(pa, to_b), nat_b.receive(pb, to_a)) {
                    if symmetric_established(nat_a, sa, pa, nat_b, sb, pb) {
                        return Some(packets);
                    }
                }
            }
            None
        }
        (
            Action::BlockCollide { targets: ta, total_flows: fa, .. },
            Action::BlockCollide { targets: tb, total_flows: fb, .. },
        ) => sim_block_collide(seed, nat_a, &ta, fa, nat_b, &tb, fb, open_ms),
        _ => None,
    }
}

fn sim_prime_and_send(
    primer: &mut Nat,
    primer_sock: u32,
    sender: &mut Nat,
    sender_sock: u32,
    target_port: u16,
    open_ms: u32,
) -> Option<u32> {
    // 1. Primer sends 1 priming packet toward peer IP to open ADF/EIF pinhole.
    let _primed = primer.send(primer_sock, SocketAddrV4::new(sender.address, DUMMY_PORT), open_ms);
    // 2. Sender sends 1 packet to primer's port.
    let sender_port = sender.send(sender_sock, SocketAddrV4::new(primer.address, target_port), open_ms + 1);
    let sender_ep = SocketAddrV4::new(sender.address, sender_port);
    // 3. Primer receives packet and replies on the same socket; verify symmetric 4-tuple.
    if primer.receive(target_port, sender_ep) != Some(primer_sock) {
        return None;
    }
    let reply_port = primer.send(primer_sock, sender_ep, open_ms + 2);
    symmetric_established(primer, primer_sock, reply_port, sender, sender_sock, sender_port).then_some(2)
}

fn sim_prime_and_search(
    seed: u64,
    primer: &mut Nat,
    primer_sock: u32,
    searcher: &mut Nat,
    searcher_sock: u32,
    focused: &[u16],
    fallback_full_range: bool,
    open_ms: u32,
) -> Option<u32> {
    let _primed = primer.send(primer_sock, SocketAddrV4::new(searcher.address, DUMMY_PORT), open_ms);
    let probes: Vec<u16> = if fallback_full_range {
        focused.iter().copied().chain(full_range_order(seed)).collect()
    } else {
        focused.to_vec()
    };
    let mut packets = 1u32;
    for (idx, target) in probes.into_iter().enumerate() {
        let now_ms = open_ms + 1 + idx as u32 * SEARCH_EVERY_MS;
        let src_port = searcher.send(searcher_sock, SocketAddrV4::new(primer.address, target), now_ms);
        packets += 1;
        let src_ep = SocketAddrV4::new(searcher.address, src_port);
        if primer.receive(target, src_ep) == Some(primer_sock) {
            let reply_port = primer.send(primer_sock, src_ep, now_ms + 1);
            if symmetric_established(primer, primer_sock, reply_port, searcher, searcher_sock, src_port) {
                return Some(packets);
            }
        }
    }
    None
}

fn sim_search_and_pool(
    seed: u64,
    searcher: &mut Nat,
    searcher_sock: u32,
    focused: &[u16],
    fallback_full_range: bool,
    pooler: &mut Nat,
    pool_targets: &[u16],
    pool_sockets: u16,
    open_ms: u32,
) -> Option<u32> {
    let probes: Vec<u16> = if fallback_full_range {
        focused.iter().copied().chain(full_range_order(seed)).collect()
    } else {
        focused.to_vec()
    };
    // If pool_targets is empty, pooler is ADM+(ADF|EIF)+Random priming dummy ports and replying.
    let dummy_prime_pool = pool_targets.is_empty();
    let pool_count = u32::from(pool_sockets);
    // When searcher is non-Point and not waiting on a dummy-primed random pool (i.e. ADM+APDF(Cursors)),
    // start searcher at `open_ms` so its single ADM mapping is pinned at `planned_ms`.
    let start_ms = if searcher_sock != 0 && !dummy_prime_pool {
        open_ms
    } else if !focused.is_empty() {
        open_ms + POOL_EVERY_MS * u32::from(READY_SOCKETS)
    } else {
        open_ms + POOL_EVERY_MS * pool_count
    };
    let mut opened = 0u32;
    let mut sent_search = 0u32;
    let mut probed_ports: Vec<(u16, u16)> = Vec::new(); // (searcher_src_port, target_port)

    let searcher_addr = searcher.address;
    let open_one_pool_sock = |pooler: &mut Nat, idx: u32, now_ms: u32| -> (u32, u16, u16) {
        let sock = 1000 + idx;
        let dst = if dummy_prime_pool {
            DUMMY_PORT
        } else {
            pool_targets[idx as usize % pool_targets.len()]
        };
        let mapped = pooler.send(sock, SocketAddrV4::new(searcher_addr, dst), now_ms);
        (sock, mapped, dst)
    };

    for (idx, target) in probes.into_iter().enumerate() {
        let now_ms = start_ms + idx as u32 * SEARCH_EVERY_MS;
        while opened < pool_count && open_ms + opened * POOL_EVERY_MS <= now_ms {
            let (psock, pport, pdst) = open_one_pool_sock(pooler, opened, open_ms + opened * POOL_EVERY_MS);
            opened += 1;
            if !dummy_prime_pool {
                if let Some(&(src_port, _)) = probed_ports.iter().find(|&&(sp, tp)| sp == pdst && tp == pport) {
                    if symmetric_established(searcher, searcher_sock, src_port, pooler, psock, pport) {
                        return Some(sent_search + opened);
                    }
                }
            }
        }
        let src_port = searcher.send(searcher_sock, SocketAddrV4::new(pooler.address, target), now_ms);
        sent_search += 1;
        probed_ports.push((src_port, target));
        let src_ep = SocketAddrV4::new(searcher.address, src_port);
        if let Some(pool_sock) = pooler.receive(target, src_ep) {
            if symmetric_established(searcher, searcher_sock, src_port, pooler, pool_sock, target) {
                return Some(sent_search + opened);
            }
            if dummy_prime_pool {
                let reply_port = pooler.send(pool_sock, src_ep, now_ms + 1);
                if symmetric_established(searcher, searcher_sock, src_port, pooler, pool_sock, reply_port) {
                    return Some(sent_search + opened);
                }
            }
        }
    }
    // Finish any remaining pool sockets if probes ended before pool finished.
    while opened < pool_count {
        let now_ms = open_ms + opened * POOL_EVERY_MS;
        let (psock, pport, pdst) = open_one_pool_sock(pooler, opened, now_ms);
        opened += 1;
        if !dummy_prime_pool {
            if let Some(&(src_port, _)) = probed_ports.iter().find(|&&(sp, tp)| sp == pdst && tp == pport) {
                if symmetric_established(searcher, searcher_sock, src_port, pooler, psock, pport) {
                    return Some(sent_search + opened);
                }
            }
        }
    }
    None
}

fn sim_block_collide(
    seed: u64,
    nat_a: &mut Nat,
    targets_a: &[u16],
    flows_a_count: u16,
    nat_b: &mut Nat,
    targets_b: &[u16],
    flows_b_count: u16,
    open_ms: u32,
) -> Option<u32> {
    let flows_a = search::block_flows(targets_a, flows_a_count, seed as u16);
    let flows_b = search::block_flows(targets_b, flows_b_count, (seed.wrapping_add(13)) as u16);
    let max_len = flows_a.len().max(flows_b.len());
    let mut packets = 0u32;
    for i in 0..max_len {
        let now_ms = open_ms + i as u32 * COLLIDE_EVERY_MS;
        if let Some(fa) = flows_a.get(i) {
            let sa = 1000 + u32::from(fa.socket);
            let pa = nat_a.send(sa, SocketAddrV4::new(B_IP, fa.target_port), now_ms);
            packets += 1;
            if let Some(sb) = nat_b.receive(fa.target_port, SocketAddrV4::new(A_IP, pa)) {
                if symmetric_established(nat_a, sa, pa, nat_b, sb, fa.target_port) {
                    return Some(packets);
                }
            }
        }
        if let Some(fb) = flows_b.get(i) {
            let sb = 1000 + u32::from(fb.socket);
            let pb = nat_b.send(sb, SocketAddrV4::new(A_IP, fb.target_port), now_ms);
            packets += 1;
            if let Some(sa) = nat_a.receive(fb.target_port, SocketAddrV4::new(B_IP, pb)) {
                if symmetric_established(nat_a, sa, fb.target_port, nat_b, sb, pb) {
                    return Some(packets);
                }
            }
        }
    }
    None
}

struct Stats {
    planned: u64,
    connected: u64,
    median_packets: Option<u32>,
}

fn summarize(results: &[(bool, Option<u32>)]) -> Stats {
    let planned = results.iter().filter(|r| r.0).count() as u64;
    let mut pkts: Vec<u32> = results.iter().filter_map(|r| r.1).collect();
    let connected = pkts.len() as u64;
    pkts.sort_unstable();
    let median_packets = pkts.get(pkts.len() / 2).copied();
    Stats { planned, connected, median_packets }
}

fn fmt_med(med: Option<u32>) -> String {
    med.map_or_else(|| "-".to_string(), |v| v.to_string())
}

#[test]
fn hyperpunch_400_seed_monte_carlo_before_vs_after() {
    let apdm_apdf = |ports, foreign| NatSpec::new(Scope::AddressAndPort, Scope::AddressAndPort, ports, foreign);
    let apdm_adf = |ports, foreign| NatSpec::new(Scope::AddressAndPort, Scope::Address, ports, foreign);
    let adm_adf = |ports, foreign| NatSpec::new(Scope::Address, Scope::Address, ports, foreign);
    let adm_apdf = |ports, foreign| NatSpec::new(Scope::Address, Scope::AddressAndPort, ports, foreign);
    let eim_apdf = NatSpec::new(Scope::Any, Scope::AddressAndPort, Ports::Kept, 0.0);
    let eim_adf = NatSpec::new(Scope::Any, Scope::Address, Ports::Kept, 0.0);
    let mut stale_pba256 = apdm_apdf(Ports::Block { size: 256 }, 0.0);
    stale_pba256.shift_block_after_survey = true;

    // (name, spec_a, spec_b, min_hyper_hits, max_hyper_planned_if_negative, max_median_pkts)
    let scenarios: Vec<(&str, NatSpec, NatSpec, u64, Option<u64>, Option<u32>)> = vec![
        // 1. Symmetric CGNAT PBA x PBA (APDM+APDF)
        ("PBA-256 x PBA-256 (APDM+APDF)", apdm_apdf(Ports::Block { size: 256 }, 0.0), apdm_apdf(Ports::Block { size: 256 }, 0.0), 370, None, None),
        ("PBA-512 x PBA-512 (APDM+APDF)", apdm_apdf(Ports::Block { size: 512 }, 0.0), apdm_apdf(Ports::Block { size: 512 }, 0.0), 355, None, None),
        ("PBA-1024 x PBA-1024 (APDM+APDF)", apdm_apdf(Ports::Block { size: 1024 }, 0.0), apdm_apdf(Ports::Block { size: 1024 }, 0.0), 190, None, None),
        ("PBA-256 x PBA-512 (APDM+APDF)", apdm_apdf(Ports::Block { size: 256 }, 0.0), apdm_apdf(Ports::Block { size: 512 }, 0.0), 370, None, None),
        // 2. EDM-Seq x PBA (quiet & with concurrent foreign traffic)
        ("EDM-Seq(quiet) x PBA-256", apdm_apdf(Ports::Shared { counters: 1 }, 0.5), apdm_apdf(Ports::Block { size: 256 }, 0.0), 370, None, None),
        ("EDM-Seq(quiet) x PBA-512", apdm_apdf(Ports::Shared { counters: 1 }, 0.5), apdm_apdf(Ports::Block { size: 512 }, 0.0), 300, None, None),
        ("EDM-Seq(quiet) x PBA-1024", apdm_apdf(Ports::Shared { counters: 1 }, 0.5), apdm_apdf(Ports::Block { size: 1024 }, 0.0), 190, None, None),
        ("EDM-Seq(busy 16/s) x PBA-256", apdm_apdf(Ports::Shared { counters: 1 }, 16.0), apdm_apdf(Ports::Block { size: 256 }, 0.0), 350, None, None),
        ("EDM-Seq(busy 16/s) x PBA-512", apdm_apdf(Ports::Shared { counters: 1 }, 16.0), apdm_apdf(Ports::Block { size: 512 }, 0.0), 280, None, None),
        // 3. Point+APDF x PBA (focused block prefix + stale-block full-range fallback)
        ("Point+APDF x PBA-256", eim_apdf, apdm_apdf(Ports::Block { size: 256 }, 0.0), 390, None, Some(40)),
        ("Point+APDF x PBA-512", eim_apdf, apdm_apdf(Ports::Block { size: 512 }, 0.0), 390, None, Some(64)),
        ("Point+APDF x PBA-1024", eim_apdf, apdm_apdf(Ports::Block { size: 1024 }, 0.0), 390, None, Some(96)),
        ("Point+APDF x PBA-256 (stale shift)", eim_apdf, stale_pba256, 380, None, None),
        // 4. Point(EIM+ADF) x APDM+APDF(Random): 1-RTT 100%, 2 packets!
        ("Point(EIM+ADF) x APDM+APDF(Random)", eim_adf, apdm_apdf(Ports::Drawn, 0.0), 400, None, Some(2)),
        // 5. ADM+ADF x APDM+APDF(Random)
        ("ADM+ADF(Random) x APDM+APDF(Random)", adm_adf(Ports::Drawn, 0.0), apdm_apdf(Ports::Drawn, 0.0), 380, None, None),
        ("ADM+ADF(Cursors) x APDM+APDF(Random)", adm_adf(Ports::Shared { counters: 1 }, 0.5), apdm_apdf(Ports::Drawn, 0.0), 385, None, Some(16)),
        // 6. ADM+APDF x APDM+APDF
        ("ADM+APDF(Cursors) x APDM+APDF(Random)", adm_apdf(Ports::Shared { counters: 1 }, 0.5), apdm_apdf(Ports::Drawn, 0.0), 320, None, None),
        ("ADM+APDF(PBA-1024) x APDM+APDF(PBA-1024)", adm_apdf(Ports::Block { size: 1024 }, 0.0), apdm_apdf(Ports::Block { size: 1024 }, 0.0), 330, None, None),
        // 7. Negative controls (MUST cleanly decline!)
        ("NEG: APDM+APDF(Rand) x APDM+ADF(Rand)", apdm_apdf(Ports::Drawn, 0.0), apdm_adf(Ports::Drawn, 0.0), 0, Some(20), None),
        ("NEG: PBA-2048 x PBA-2048 (APDM+APDF)", apdm_apdf(Ports::Block { size: 2048 }, 0.0), apdm_apdf(Ports::Block { size: 2048 }, 0.0), 0, Some(20), None),
        ("NEG: Random x Random (APDM+APDF)", apdm_apdf(Ports::Drawn, 0.0), apdm_apdf(Ports::Drawn, 0.0), 0, Some(20), None),
    ];

    println!();
    println!("=== HyperPunch 3.1 vs Baseline 3.0 Monte Carlo ({TRIALS} seeds/scenario, verified symmetric 4-tuple) ===");
    println!(
        "{:<42} | {:>13} | {:>9} | {:>13} | {:>9} | {:>8}",
        "Scenario", "Base Hit", "Base Med", "3.1 Hit", "3.1 Med", "3.1 Plan"
    );
    println!("{}", "-".repeat(109));

    let mut failures: Vec<String> = Vec::new();
    for (name, spec_a, spec_b, min_hits, max_planned_neg, max_med) in scenarios {
        let base_runs: Vec<(bool, Option<u32>)> = (0..TRIALS).map(|seed| run_baseline(seed, spec_a, spec_b)).collect();
        let hyper_runs: Vec<(bool, Option<u32>)> = (0..TRIALS).map(|seed| run_hyperpunch(seed, spec_a, spec_b)).collect();
        let base = summarize(&base_runs);
        let hyper = summarize(&hyper_runs);
        println!(
            "{:<42} | {:>4}/{:<3} ({:>5.1}%) | {:>9} | {:>4}/{:<3} ({:>5.1}%) | {:>9} | {:>4}/{:<3}",
            name,
            base.connected,
            TRIALS,
            base.connected as f64 * 100.0 / TRIALS as f64,
            fmt_med(base.median_packets),
            hyper.connected,
            TRIALS,
            hyper.connected as f64 * 100.0 / TRIALS as f64,
            fmt_med(hyper.median_packets),
            hyper.planned,
            TRIALS,
        );
        if hyper.connected < min_hits {
            failures.push(format!("{name}: expected >= {min_hits}/{TRIALS} hits, got {}/{TRIALS}", hyper.connected));
        }
        if let Some(max_planned) = max_planned_neg {
            if hyper.planned > max_planned {
                failures.push(format!("{name}: expected <= {max_planned}/{TRIALS} planned, got {}/{TRIALS}", hyper.planned));
            }
        }
        if let Some(med_cap) = max_med {
            if !hyper.median_packets.is_some_and(|m| m <= med_cap) {
                failures.push(format!("{name}: expected median packets <= {med_cap}, got {:?}", hyper.median_packets));
            }
        }
    }
    println!("{}", "-".repeat(109));
    assert!(failures.is_empty(), "benchmark threshold failures:\n{}", failures.join("\n"));
}

#[test]
fn negative_control_port_block_false_positive_rate_on_lanes_and_destinations() {
    for (name, ports) in [
        ("Lanes(32, 31, 8)", Ports::Lanes { counters: 32, block: 31, stride: 8 }),
        ("Destinations(4096)", Ports::Destinations { counters: 4096 }),
        ("Drawn(full range)", Ports::Drawn),
    ] {
        let false_blocks = (0..TRIALS)
            .filter(|&seed| {
                let mut nat = Nat::new(seed, A_IP, Scope::AddressAndPort, Scope::AddressAndPort, ports, 0.5);
                let (samples, _, _) = run_survey(&mut nat);
                mapping::port_block(&samples).is_some()
            })
            .count() as u64;
        println!("port_block false positives on {name}: {false_blocks}/{TRIALS}");
        assert!(false_blocks * 20 <= TRIALS, "{name}: {false_blocks}/{TRIALS} > 5%");
    }
}

#[test]
fn apdm_apdf_vs_apdm_adf_physical_impossibility_proof() {
    // Direct RFC 4787 proof on sim::Nat: even when APDM+ADF primes B:p_b and APDM+APDF lands a
    // packet directly on B:p_b (opening A's APDF pinhole for B:p_b), APDM+ADF's reply to A:q_a
    // remaps to a DIFFERENT external port p_b' != p_b, which A's APDF filter drops.
    let mut remapped_and_dropped = 0u64;
    for seed in 0..TRIALS {
        let mut nat_a = Nat::new(seed, A_IP, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Drawn, 0.0);
        let mut nat_b = Nat::new(seed + 50_000, B_IP, Scope::AddressAndPort, Scope::Address, Ports::Drawn, 0.0);
        let (samples_a, filt_a, ended_a) = run_survey(&mut nat_a);
        let (samples_b, filt_b, ended_b) = run_survey(&mut nat_b);
        let planned_ms = ended_a.max(ended_b) + LEAD_MS;
        let prof_a = profile(&samples_a, filt_a, planned_ms).unwrap();
        let prof_b = profile(&samples_b, filt_b, planned_ms).unwrap();
        assert_eq!(prof_a.granularity, Granularity::AddressAndPortDependent);
        assert_eq!(prof_b.granularity, Granularity::AddressAndPortDependent);
        assert_eq!(prof_a.filtering, Filtering::AddressAndPortDependent);
        assert_eq!(prof_b.filtering, Filtering::AddressDependent);
        assert_eq!(hyperplan(&prof_a, &prof_b, true), None);
        assert_eq!(hyperplan(&prof_b, &prof_a, false), None);

        // Even with oracle knowledge of B's primed port, B's reply remaps under APDM and fails APDF!
        let primed_b = nat_b.send(1000, SocketAddrV4::new(A_IP, DUMMY_PORT), planned_ms);
        let q_a = nat_a.send(1000, SocketAddrV4::new(B_IP, primed_b), planned_ms + 1);
        // B's ADF lets A's packet into socket 1000...
        assert_eq!(nat_b.receive(primed_b, SocketAddrV4::new(A_IP, q_a)), Some(1000));
        // ...but when B replies to A:q_a (different port from DUMMY_PORT!), APDM assigns a NEW port!
        let reply_b = nat_b.send(1000, SocketAddrV4::new(A_IP, q_a), planned_ms + 2);
        if reply_b != primed_b {
            assert_eq!(nat_a.receive(q_a, SocketAddrV4::new(B_IP, reply_b)), None);
            remapped_and_dropped += 1;
        }
    }
    println!("APDM+APDF x APDM+ADF oracle proof: remapped & dropped by APDF in {remapped_and_dropped}/{TRIALS}");
    assert!(remapped_and_dropped >= 398, "expected ~100% remap drops, got {remapped_and_dropped}/{TRIALS}");
}

#[test]
fn wrap_around_controls_upward_and_downward() {
    // Upward wrap: CounterSigned(+1) starting at 65533 crosses 65535 -> 1024 -> 1026+
    // Downward wrap: CounterSigned(-1) starting at 1026 crosses 1024 -> 65535 -> 65533-
    for (name, step, start_a, start_b) in [
        ("upward +1 across 65535->1024", 1i16, 65_533u16, 65_530u16),
        ("downward -1 across 1024->65535", -1i16, 1_026u16, 1_030u16),
    ] {
        let mut nat_a = Nat::new(7, A_IP, Scope::AddressAndPort, Scope::AddressAndPort, Ports::CounterSigned { step }, 0.0);
        let mut nat_b = Nat::new(19, B_IP, Scope::AddressAndPort, Scope::AddressAndPort, Ports::CounterSigned { step }, 0.0);
        nat_a.set_counter(0, start_a);
        nat_b.set_counter(0, start_b);
        let (samples_a, filt_a, ended_a) = run_survey(&mut nat_a);
        let (samples_b, filt_b, ended_b) = run_survey(&mut nat_b);
        let planned_ms = ended_a.max(ended_b) + LEAD_MS;

        let model_a = Model::read(&samples_a).unwrap();
        let windows_a = model_a.aim(planned_ms, 256);
        assert!(!windows_a.is_empty(), "{name}: empty aim");
        for w in &windows_a {
            let last = i32::from(w.first) + i32::from(w.step) * (i32::from(w.count) - 1);
            assert!(
                w.count > 0 && w.first >= LOWEST_PORT && (i32::from(LOWEST_PORT)..=i32::from(u16::MAX)).contains(&last),
                "{name}: invalid wire window {w:?}"
            );
        }

        let prof_a = profile(&samples_a, filt_a, planned_ms).unwrap();
        let prof_b = profile(&samples_b, filt_b, planned_ms).unwrap();
        assert!(matches!(prof_a.allocation, Allocation::Cursors { .. }), "{name}: prof_a = {prof_a:?}");
        assert!(matches!(prof_b.allocation, Allocation::Cursors { .. }), "{name}: prof_b = {prof_b:?}");
        let act_a = hyperplan(&prof_a, &prof_b, true).expect("Meet action");
        let act_b = hyperplan(&prof_b, &prof_a, false).expect("Meet action");
        assert!(matches!(act_a, Action::Meet { .. }) && matches!(act_b, Action::Meet { .. }));
        let pkts = execute_hyperplan(7, &mut nat_a, &prof_a, act_a, &mut nat_b, &prof_b, act_b, planned_ms);
        println!("Wrap control {name}: connected in {pkts:?} packets");
        assert!(pkts.is_some(), "{name}: failed to meet across wrap boundary");
    }
}
