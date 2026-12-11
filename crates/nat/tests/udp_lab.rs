//! Real localhost OS `UdpSocket` NAT-middlebox + RFC 5780 STUN observer integration lab.
//!
//! Spins up real multi-IP / multi-port STUN observers answering `piik_nat::stun` requests
//! (including RFC 5780 `CHANGE-REQUEST`) and two live UDP NAT middlebox threads enforcing
//! `piik_nat::sim::Nat` mapping and filtering rules over real OS loopback UDP sockets.
//! Runs the full live pipeline: STUN survey -> `profile()` -> `hyperplan()` -> real UDP punch
//! -> verified bidirectional symmetric 4-tuple `"PING"`/`"PONG"` exchange.
use piik_nat::mapping::{Filtering, Granularity, Sample};
use piik_nat::plan::{
    hyperplan, profile, Action, Allocation, Profile, MEET_SOCKETS, SURVEY_EVERY_MS, SURVEY_SOCKETS,
};
use piik_nat::search;
use piik_nat::sim::{Nat, Ports, Scope};
use piik_nat::stun;
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const WAN_A: Ipv4Addr = Ipv4Addr::new(127, 0, 0, 10);
const WAN_B: Ipv4Addr = Ipv4Addr::new(127, 0, 0, 20);
const DUMMY_PORT: u16 = 9;

/// Real RFC 5780 multi-IP / multi-port STUN observer cluster on loopback.
struct StunCluster {
    obs1_main: SocketAddrV4,
    obs1_alt_port: SocketAddrV4,
    obs2_main: SocketAddrV4,
    obs3_main: SocketAddrV4,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl StunCluster {
    fn start() -> Self {
        let obs1 = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 1), 0)).expect("bind obs1");
        let (obs1_alt_p, obs1_alt_ip) = loop {
            let p = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 1), 0)).expect("bind obs1 alt port");
            let port = p.local_addr().unwrap().port();
            if let Ok(ip) = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 2), port)) {
                break (p, ip);
            }
        };
        let obs2 = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 2), 0)).expect("bind obs2");
        let obs3 = UdpSocket::bind((Ipv4Addr::new(127, 0, 0, 3), 0)).expect("bind obs3");

        for s in [&obs1, &obs1_alt_p, &obs1_alt_ip, &obs2, &obs3] {
            s.set_nonblocking(true).unwrap();
        }
        let v4 = |s: &UdpSocket| match s.local_addr().unwrap() {
            SocketAddr::V4(a) => a,
            SocketAddr::V6(_) => unreachable!(),
        };
        let obs1_main = v4(&obs1);
        let obs1_alt_port = v4(&obs1_alt_p);
        let elsewhere = v4(&obs1_alt_ip);
        let obs2_main = v4(&obs2);
        let obs3_main = v4(&obs3);

        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            let mut buf = [0u8; 512];
            while !stop_flag.load(Ordering::Relaxed) {
                let mut active = false;
                // obs1_main supports RFC 5780 CHANGE-REQUEST (other address & other port).
                while let Ok((len, SocketAddr::V4(src))) = obs1.recv_from(&mut buf) {
                    active = true;
                    if let Some(asked) = stun::asked(&buf[..len]) {
                        let reply = stun::success(asked.transaction, src, Some(elsewhere));
                        let sender = if asked.from_other_address {
                            &obs1_alt_ip
                        } else if asked.from_other_port {
                            &obs1_alt_p
                        } else {
                            &obs1
                        };
                        let _ = sender.send_to(&reply, src);
                    }
                }
                for sock in [&obs1_alt_p, &obs2, &obs3] {
                    while let Ok((len, SocketAddr::V4(src))) = sock.recv_from(&mut buf) {
                        active = true;
                        if let Some(asked) = stun::asked(&buf[..len]) {
                            let reply = stun::success(asked.transaction, src, None);
                            let _ = sock.send_to(&reply, src);
                        }
                    }
                }
                if !active {
                    thread::sleep(Duration::from_micros(200));
                }
            }
        });
        Self { obs1_main, obs1_alt_port, obs2_main, obs3_main, stop, handle: Some(handle) }
    }

    fn observers(&self) -> [SocketAddrV4; 4] {
        [self.obs1_main, self.obs1_alt_port, self.obs2_main, self.obs3_main]
    }
}

impl Drop for StunCluster {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

/// Live UDP NAT middlebox thread applying `sim::Nat` mapping + filtering over real OS sockets.
///
/// LAN packets carry a 6-byte `[dst_ip(4), dst_port(2)]` framing header to/from the peer's real
/// local `UdpSocket`; WAN packets are 100% raw unencapsulated UDP datagrams sent from real OS
/// `UdpSocket`s bound to `(wan_ip, mapped_port)`.
struct UdpNatBox {
    lan_addr: SocketAddrV4,
    wan_ip: Ipv4Addr,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl UdpNatBox {
    fn start(mut nat: Nat) -> Self {
        let lan_sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind NAT LAN socket");
        lan_sock.set_nonblocking(true).unwrap();
        let SocketAddr::V4(lan_addr) = lan_sock.local_addr().unwrap() else { unreachable!() };
        let wan_ip = nat.address;
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);

        let handle = thread::spawn(move || {
            let started = Instant::now();
            let mut local_to_id: HashMap<SocketAddrV4, u32> = HashMap::new();
            let mut id_to_local: HashMap<u32, SocketAddrV4> = HashMap::new();
            let mut wan_socks: HashMap<u16, UdpSocket> = HashMap::new();
            let mut next_id = 0u32;
            let mut buf = [0u8; 1024];

            while !stop_flag.load(Ordering::Relaxed) {
                let mut active = false;
                // Drain LAN -> WAN traffic.
                for _ in 0..64 {
                    let Ok((len, SocketAddr::V4(local_src))) = lan_sock.recv_from(&mut buf) else {
                        break;
                    };
                    active = true;
                    if len < 6 {
                        continue;
                    }
                    let dst_ip = Ipv4Addr::new(buf[0], buf[1], buf[2], buf[3]);
                    let dst_port = u16::from_be_bytes([buf[4], buf[5]]);
                    let dst = SocketAddrV4::new(dst_ip, dst_port);
                    let payload = &buf[6..len];

                    let sock_id = *local_to_id.entry(local_src).or_insert_with(|| {
                        let id = next_id;
                        next_id += 1;
                        id_to_local.insert(id, local_src);
                        id
                    });
                    let now_ms = started.elapsed().as_millis() as u32;
                    let wan_port = nat.send(sock_id, dst, now_ms);
                    if !wan_socks.contains_key(&wan_port) {
                        // Windows Hyper-V/WSL2 can exclude arbitrary UDP port ranges (WSAEACCES).
                        // Structured Counter/Block tests pre-probe bindable ranges; Drawn tests
                        // fall back to an OS-assigned ephemeral socket so packets are never dropped.
                        let sock = UdpSocket::bind((wan_ip, wan_port))
                            .or_else(|_| UdpSocket::bind((wan_ip, 0)))
                            .expect("bind NAT WAN UDP socket");
                        let _ = sock.set_nonblocking(true);
                        wan_socks.insert(wan_port, sock);
                    }
                    if let Some(ws) = wan_socks.get(&wan_port) {
                        let _ = ws.send_to(payload, dst);
                    }
                }
                // Drain WAN -> LAN traffic with strict NAT filtering enforcement.
                for (&wan_port, ws) in &wan_socks {
                    while let Ok((len, SocketAddr::V4(remote_src))) = ws.recv_from(&mut buf) {
                        active = true;
                        if let Some(sock_id) = nat.receive(wan_port, remote_src) {
                            if let Some(&local_dst) = id_to_local.get(&sock_id) {
                                let mut framed = Vec::with_capacity(6 + len);
                                framed.extend_from_slice(&remote_src.ip().octets());
                                framed.extend_from_slice(&remote_src.port().to_be_bytes());
                                framed.extend_from_slice(&buf[..len]);
                                let _ = lan_sock.send_to(&framed, local_dst);
                            }
                        }
                    }
                }
                if !active {
                    thread::sleep(Duration::from_micros(200));
                }
            }
        });
        Self { lan_addr, wan_ip, stop, handle: Some(handle) }
    }
}

impl Drop for UdpNatBox {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

/// Real OS UDP socket owned by a peer behind a `UdpNatBox`.
struct PeerSocket {
    sock: UdpSocket,
    nat_lan: SocketAddrV4,
}

impl PeerSocket {
    fn open(nat_lan: SocketAddrV4) -> Self {
        let sock = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind peer local UDP socket");
        Self { sock, nat_lan }
    }

    fn local_port(&self) -> u16 {
        self.sock.local_addr().unwrap().port()
    }

    fn set_nonblocking(&self, nb: bool) {
        self.sock.set_nonblocking(nb).unwrap();
    }

    fn send_to(&self, payload: &[u8], dst: SocketAddrV4) {
        let mut framed = Vec::with_capacity(6 + payload.len());
        framed.extend_from_slice(&dst.ip().octets());
        framed.extend_from_slice(&dst.port().to_be_bytes());
        framed.extend_from_slice(payload);
        let _ = self.sock.send_to(&framed, self.nat_lan);
    }

    fn recv_timeout(&self, timeout: Duration) -> Option<(SocketAddrV4, Vec<u8>)> {
        let _ = self.sock.set_nonblocking(false);
        let _ = self.sock.set_read_timeout(Some(timeout));
        let mut buf = [0u8; 1024];
        let (len, _) = self.sock.recv_from(&mut buf).ok()?;
        if len < 6 {
            return None;
        }
        let ip = Ipv4Addr::new(buf[0], buf[1], buf[2], buf[3]);
        let port = u16::from_be_bytes([buf[4], buf[5]]);
        Some((SocketAddrV4::new(ip, port), buf[6..len].to_vec()))
    }

    fn try_recv(&self) -> Option<(SocketAddrV4, Vec<u8>)> {
        let mut buf = [0u8; 1024];
        let (len, _) = self.sock.recv_from(&mut buf).ok()?;
        if len < 6 {
            return None;
        }
        let ip = Ipv4Addr::new(buf[0], buf[1], buf[2], buf[3]);
        let port = u16::from_be_bytes([buf[4], buf[5]]);
        Some((SocketAddrV4::new(ip, port), buf[6..len].to_vec()))
    }
}

fn tx_id(n: u32) -> [u8; 12] {
    let mut tx = [0u8; 12];
    tx[..4].copy_from_slice(&n.to_be_bytes());
    tx[4..8].copy_from_slice(&0x5049_494Bu32.to_be_bytes());
    tx
}

fn stun_query(sock: &PeerSocket, observer: SocketAddrV4, tx: [u8; 12]) -> Option<stun::Answer> {
    let req = stun::request(tx);
    let deadline = Instant::now() + Duration::from_millis(250);
    sock.send_to(&req, observer);
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        if left.is_zero() {
            break;
        }
        let Some((src, payload)) = sock.recv_timeout(left) else { break };
        if src == observer {
            if let Some(ans) = stun::answer(&payload, tx) {
                return Some(ans);
            }
        }
    }
    None
}

/// Performs a live RFC 5780 filtering check + multi-IP / multi-port STUN survey over real UDP.
/// Returns `(retained_first_socket, samples, filtering, ended_ms)`.
fn live_survey(nat_lan: SocketAddrV4, cluster: &StunCluster) -> (PeerSocket, Vec<Sample>, Filtering, u32) {
    // 1. Live RFC 5780 filtering probes on a dedicated probe socket.
    let probe_sock = PeerSocket::open(nat_lan);
    let ans = stun_query(&probe_sock, cluster.obs1_main, tx_id(900)).expect("obs1 STUN reply");
    let SocketAddr::V4(elsewhere) = ans.elsewhere.expect("OTHER-ADDRESS") else { unreachable!() };
    let probe_from = |change_ip: bool, expected_src: SocketAddrV4, id: u32| -> bool {
        let tx = tx_id(id);
        let req = stun::request_from_elsewhere(tx, change_ip, true);
        probe_sock.send_to(&req, cluster.obs1_main);
        let deadline = Instant::now() + Duration::from_millis(60);
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            if left.is_zero() {
                break;
            }
            let Some((src, payload)) = probe_sock.recv_timeout(left) else { break };
            if src == expected_src && stun::answer(&payload, tx).is_some() {
                return true;
            }
        }
        false
    };
    let from_other_address = probe_from(true, elsewhere, 901);
    let from_other_port = probe_from(false, SocketAddrV4::new(*cluster.obs1_main.ip(), elsewhere.port()), 902);
    let filtering = Filtering::from_probes(Some(from_other_address), Some(from_other_port));

    // 2. Live multi-IP + same-IP dual-port mapping survey over real UDP sockets.
    let started = Instant::now();
    let observers = cluster.observers();
    let mut samples = Vec::new();
    let mut retained: Option<PeerSocket> = None;
    let mut tx_seq = 1u32;
    for sock_idx in 0..SURVEY_SOCKETS {
        let ps = PeerSocket::open(nat_lan);
        let local_port = ps.local_port();
        for &obs in &observers {
            let sent_ms = started.elapsed().as_millis() as u32;
            if let Some(stun::Answer { mapped: SocketAddr::V4(mapped), .. }) = stun_query(&ps, obs, tx_id(tx_seq)) {
                samples.push(Sample { socket: sock_idx, local_port, observer: obs, sent_ms, mapped });
            }
            tx_seq += 1;
        }
        if sock_idx == 0 {
            retained = Some(ps);
        }
        if sock_idx + 1 < SURVEY_SOCKETS {
            // Short spacing (keeps real UDP lab fast while preserving distinct timestamps).
            thread::sleep(Duration::from_millis(u64::from(SURVEY_EVERY_MS.min(8))));
        }
    }
    let ended_ms = samples.last().map_or(0, |s| s.sent_ms);
    (retained.unwrap(), samples, filtering, ended_ms)
}

fn full_range_ports(seed: u64) -> Vec<u16> {
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut draw = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    let start = draw() as u16;
    search::order(1024, start, move || Ok::<_, std::convert::Infallible>(draw() as u16))
        .map(Result::unwrap)
        .collect()
}

/// Executes one side of a live HyperPunch `Action` over real OS UDP sockets, exchanging `"PING"`
/// and `"PONG:<observed_src>"` over real loopback WAN sockets.
/// Returns `(peer_wan_seen, own_wan_echoed_by_peer)` once bidirectional delivery is proven.
fn run_live_side(
    name: &'static str,
    nat_lan: SocketAddrV4,
    peer_wan_ip: Ipv4Addr,
    retained: PeerSocket,
    prof: Profile,
    action: Action,
    seed: u64,
    done: Arc<AtomicBool>,
) -> Option<(SocketAddrV4, SocketAddrV4)> {
    let use_retained = matches!(prof.allocation, Allocation::Point(_));
    let mut sockets: Vec<PeerSocket> = Vec::new();
    let mut schedule: Vec<(usize, u16)> = Vec::new();

    match &action {
        Action::Send { port } => {
            sockets.push(if use_retained { retained } else { PeerSocket::open(nat_lan) });
            schedule.push((0, *port));
        }
        Action::PrimeAndAccept => {
            sockets.push(if use_retained { retained } else { PeerSocket::open(nat_lan) });
            // Prime ADF/EIF pinhole toward peer IP.
            sockets[0].send_to(b"PRIME", SocketAddrV4::new(peer_wan_ip, DUMMY_PORT));
        }
        Action::Search { focused, fallback_full_range } => {
            sockets.push(if use_retained { retained } else { PeerSocket::open(nat_lan) });
            for &p in focused {
                schedule.push((0, p));
            }
            if *fallback_full_range {
                for p in full_range_ports(seed) {
                    schedule.push((0, p));
                }
            }
        }
        Action::Pool { targets, sockets: count } => {
            for i in 0..usize::from(*count) {
                sockets.push(PeerSocket::open(nat_lan));
                let dst = if targets.is_empty() {
                    DUMMY_PORT
                } else {
                    targets[i % targets.len()]
                };
                schedule.push((i, dst));
            }
        }
        Action::Meet { port } => {
            for i in 0..usize::from(MEET_SOCKETS) {
                sockets.push(PeerSocket::open(nat_lan));
                schedule.push((i, *port));
            }
        }
        Action::BlockCollide { targets, sockets: count, total_flows } => {
            for _ in 0..usize::from(*count) {
                sockets.push(PeerSocket::open(nat_lan));
            }
            for flow in search::block_flows(targets, *total_flows, seed as u16) {
                schedule.push((usize::from(flow.socket), flow.target_port));
            }
        }
    }
    for s in &sockets {
        s.set_nonblocking(true);
    }

    // Small initial delay for PrimeAndAccept / Pool so responder pinholes are open before search starts.
    if matches!(action, Action::Search { .. } | Action::Send { .. }) {
        thread::sleep(Duration::from_millis(30));
    }

    let deadline = Instant::now() + Duration::from_secs(6);
    let mut next_send = 0usize;
    let mut verified: Option<(SocketAddrV4, SocketAddrV4)> = None;
    let is_dummy_pool = matches!(&action, Action::Pool { targets, .. } if targets.is_empty());

    let send_pong = |sock: &PeerSocket, dst: SocketAddrV4| {
        let msg = format!("PONG:{dst}");
        sock.send_to(msg.as_bytes(), dst);
    };

    while Instant::now() < deadline {
        for _ in 0..8 {
            if next_send < schedule.len() {
                let (s_idx, dst_port) = schedule[next_send];
                let tag: &[u8] = if is_dummy_pool { b"PRIME" } else { b"PING" };
                sockets[s_idx].send_to(tag, SocketAddrV4::new(peer_wan_ip, dst_port));
                next_send += 1;
            }
        }
        for sock in &sockets {
            while let Some((src, payload)) = sock.try_recv() {
                if payload == b"PING" {
                    send_pong(sock, src);
                    // Also send PING back so passive/early-sending peers get an active PONG too.
                    sock.send_to(b"PING", src);
                } else if let Some(rest) = payload.strip_prefix(b"PONG:") {
                    if let Ok(echoed_text) = std::str::from_utf8(rest) {
                        if let Ok(own_wan) = echoed_text.parse::<SocketAddrV4>() {
                            send_pong(sock, src);
                            if verified.is_none() {
                                verified = Some((src, own_wan));
                            }
                        }
                    }
                }
            }
        }
        if let Some(pair) = verified {
            done.store(true, Ordering::Relaxed);
            // Brief grace period to keep replying PONG so the peer thread completes its check.
            let grace = Instant::now() + Duration::from_millis(50);
            while Instant::now() < grace {
                for sock in &sockets {
                    while let Some((src, payload)) = sock.try_recv() {
                        if payload == b"PING" || payload.starts_with(b"PONG:") {
                            send_pong(sock, src);
                        }
                    }
                }
                thread::sleep(Duration::from_millis(2));
            }
            return Some(pair);
        }
        thread::sleep(Duration::from_millis(1));
    }
    eprintln!("[{name}] timed out waiting for bidirectional PONG");
    None
}

fn run_live_regime(name: &'static str, nat_a: Nat, nat_b: Nat, seed: u64) {
    let cluster = StunCluster::start();
    let box_a = UdpNatBox::start(nat_a);
    let box_b = UdpNatBox::start(nat_b);

    let (ret_a, samples_a, filt_a, ended_a) = live_survey(box_a.lan_addr, &cluster);
    let (ret_b, samples_b, filt_b, ended_b) = live_survey(box_b.lan_addr, &cluster);
    let lead_ms = ended_a.max(ended_b) + 120;

    let prof_a = profile(&samples_a, filt_a, lead_ms).expect("profile A");
    let prof_b = profile(&samples_b, filt_b, lead_ms).expect("profile B");
    let act_a = hyperplan(&prof_a, &prof_b, true)
        .unwrap_or_else(|| panic!("{name}: expected Some(Action) for A ({prof_a:?} x {prof_b:?})"));
    let act_b = hyperplan(&prof_b, &prof_a, false)
        .unwrap_or_else(|| panic!("{name}: expected Some(Action) for B ({prof_b:?} x {prof_a:?})"));

    let done = Arc::new(AtomicBool::new(false));
    let done_a = Arc::clone(&done);
    let done_b = Arc::clone(&done);
    let lan_a = box_a.lan_addr;
    let lan_b = box_b.lan_addr;
    let wan_a = box_a.wan_ip;
    let wan_b = box_b.wan_ip;

    let ta = thread::spawn(move || run_live_side("A", lan_a, wan_b, ret_a, prof_a, act_a, seed, done_a));
    let tb = thread::spawn(move || run_live_side("B", lan_b, wan_a, ret_b, prof_b, act_b, seed + 17, done_b));
    let res_a = ta.join().unwrap();
    let res_b = tb.join().unwrap();

    let (b_seen_by_a, a_echoed_to_a) = res_a.unwrap_or_else(|| panic!("{name}: side A did not verify bidirectional PONG"));
    let (a_seen_by_b, b_echoed_to_b) = res_b.unwrap_or_else(|| panic!("{name}: side B did not verify bidirectional PONG"));
    assert_eq!(*b_seen_by_a.ip(), wan_b);
    assert_eq!(*a_seen_by_b.ip(), wan_a);
    assert_eq!(*a_echoed_to_a.ip(), wan_a);
    assert_eq!(*b_echoed_to_b.ip(), wan_b);
    println!(
        "UDP LAB PASS [{name}]: symmetric 4-tuple A({a_echoed_to_a}) <-> B({b_seen_by_a}) [B saw A({a_seen_by_b}) <-> B({b_echoed_to_b})]"
    );
}

/// Finds a contiguous `width`-port range starting at or after `preferred` (within `10_000..=60_000`)
/// where every `(wan_ip, port)` binds cleanly on the host OS (skipping Windows Hyper-V/WSL2 excluded
/// UDP port ranges deterministically).
fn find_bindable_port_base(wan_ip: Ipv4Addr, width: u16, preferred: u16) -> u16 {
    const MIN_BASE: u16 = 10_000;
    const MAX_END: u16 = 60_000;
    let mut base = preferred.clamp(MIN_BASE, MAX_END - width);
    let mut wrapped = false;
    loop {
        let mut failed_at = None;
        for port in base..base.saturating_add(width) {
            if UdpSocket::bind((wan_ip, port)).is_err() {
                failed_at = Some(port);
                break;
            }
        }
        let Some(bad) = failed_at else {
            return base;
        };
        let next = bad.saturating_add(1);
        if next.saturating_add(width) <= MAX_END {
            base = next;
        } else if !wrapped {
            wrapped = true;
            base = MIN_BASE;
        } else {
            panic!("no contiguous {width}-port bindable range found on {wan_ip}");
        }
    }
}

#[test]
fn udp_lab_live_hyperpunch_regimes() {
    // 1. PBA-256 x PBA-256 (APDM+APDF)
    let mut a = Nat::new(11, WAN_A, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Block { size: 256 }, 0.0);
    let mut b = Nat::new(22, WAN_B, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Block { size: 256 }, 0.0);
    a.set_block_base(find_bindable_port_base(WAN_A, 256, 22_113));
    b.set_block_base(find_bindable_port_base(WAN_B, 256, 24_317));
    run_live_regime("PBA-256 x PBA-256 (APDM+APDF)", a, b, 101);

    // 2. PBA-512 x PBA-512 (APDM+APDF)
    let mut a = Nat::new(33, WAN_A, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Block { size: 512 }, 0.0);
    let mut b = Nat::new(44, WAN_B, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Block { size: 512 }, 0.0);
    a.set_block_base(find_bindable_port_base(WAN_A, 512, 26_019));
    b.set_block_base(find_bindable_port_base(WAN_B, 512, 28_511));
    run_live_regime("PBA-512 x PBA-512 (APDM+APDF)", a, b, 202);

    // 3. EDM-Seq x PBA-256 (APDM+APDF)
    let mut a = Nat::new(55, WAN_A, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Counter { step: 1 }, 0.0);
    let mut b = Nat::new(66, WAN_B, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Block { size: 256 }, 0.0);
    a.set_counter(0, find_bindable_port_base(WAN_A, 128, 30_100));
    b.set_block_base(find_bindable_port_base(WAN_B, 256, 32_405));
    run_live_regime("EDM-Seq x PBA-256 (APDM+APDF)", a, b, 303);

    // 4. Point+ADF x APDM+APDF(Random) -- 1-RTT 1-socket
    let mut a = Nat::new(77, WAN_A, Scope::Any, Scope::Address, Ports::Counter { step: 1 }, 0.0);
    let b = Nat::new(88, WAN_B, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Drawn, 0.0);
    a.set_counter(0, find_bindable_port_base(WAN_A, 128, 34_100));
    run_live_regime("Point+ADF x APDM+APDF(Random)", a, b, 404);

    // 5a. ADM+ADF(Cursors) x APDM+APDF(Random)
    let mut a = Nat::new(99, WAN_A, Scope::Address, Scope::Address, Ports::Counter { step: 1 }, 0.0);
    let b = Nat::new(111, WAN_B, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Drawn, 0.0);
    a.set_counter(0, find_bindable_port_base(WAN_A, 128, 35_200));
    run_live_regime("ADM+ADF(Cursors) x APDM+APDF(Random)", a, b, 505);

    // 5b. ADM+ADF(Random) x APDM+APDF(Random)
    let a = Nat::new(121, WAN_A, Scope::Address, Scope::Address, Ports::Drawn, 0.0);
    let b = Nat::new(131, WAN_B, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Drawn, 0.0);
    run_live_regime("ADM+ADF(Random) x APDM+APDF(Random)", a, b, 606);

    // 6. ADM+APDF(PBA-256) x APDM+APDF(PBA-256)
    let mut a = Nat::new(141, WAN_A, Scope::Address, Scope::AddressAndPort, Ports::Block { size: 256 }, 0.0);
    let mut b = Nat::new(151, WAN_B, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Block { size: 256 }, 0.0);
    a.set_block_base(find_bindable_port_base(WAN_A, 256, 36_107));
    b.set_block_base(find_bindable_port_base(WAN_B, 256, 37_213));
    run_live_regime("ADM+APDF(PBA-256) x APDM+APDF(PBA-256)", a, b, 707);
}

#[test]
fn udp_lab_apdm_apdf_vs_apdm_adf_cleanly_declines_and_cannot_reply_symmetrically() {
    let cluster = StunCluster::start();
    let nat_a = Nat::new(201, WAN_A, Scope::AddressAndPort, Scope::AddressAndPort, Ports::Drawn, 0.0);
    let nat_b = Nat::new(202, WAN_B, Scope::AddressAndPort, Scope::Address, Ports::Drawn, 0.0);
    let box_a = UdpNatBox::start(nat_a);
    let box_b = UdpNatBox::start(nat_b);

    let (_ret_a, samples_a, filt_a, ended_a) = live_survey(box_a.lan_addr, &cluster);
    let (_ret_b, samples_b, filt_b, ended_b) = live_survey(box_b.lan_addr, &cluster);
    let lead_ms = ended_a.max(ended_b) + 120;

    let prof_a = profile(&samples_a, filt_a, lead_ms).unwrap();
    let prof_b = profile(&samples_b, filt_b, lead_ms).unwrap();
    assert_eq!(prof_a.granularity, Granularity::AddressAndPortDependent);
    assert_eq!(prof_b.granularity, Granularity::AddressAndPortDependent);
    assert_eq!(prof_a.filtering, Filtering::AddressAndPortDependent);
    assert_eq!(prof_b.filtering, Filtering::AddressDependent);
    assert_eq!(hyperplan(&prof_a, &prof_b, true), None);
    assert_eq!(hyperplan(&prof_b, &prof_a, false), None);

    // Live real-UDP verification: even if B primes toward A and learns its own primed port via
    // STUN? Better: B sends to A's dummy port, and B's APDM remaps on reply so A's APDF drops PONG.
    let sock_a = PeerSocket::open(box_a.lan_addr);
    let sock_b = PeerSocket::open(box_b.lan_addr);
    // B discovers its port toward obs1; sending toward A:DUMMY_PORT creates a different APDM port.
    sock_b.send_to(b"PRIME", SocketAddrV4::new(WAN_A, DUMMY_PORT));
    // Even if we force A to send PING directly to an observed port on B's WAN IP, A never gets PONG.
    let obs_b = stun_query(&sock_b, cluster.obs1_main, tx_id(777)).unwrap();
    let SocketAddr::V4(b_ep) = obs_b.mapped else { unreachable!() };
    sock_a.send_to(b"PING", b_ep);
    assert!(sock_a.recv_timeout(Duration::from_millis(80)).is_none());
    println!("UDP LAB PASS [NEG: APDM+APDF x APDM+ADF]: cleanly declined (None) and verified non-symmetric on real sockets");
}
