//! Browser-facing remote NAT hole punching and RFC 8828 `.local` mDNS resolution.
//!
//! 1. Remote symmetric NAT sweep: when a stock Browser exposes >= 2 distinct public IPv4 UDP
//!    `srflx` ports on the same IP, pace authenticated RFC 8445 STUN Binding Requests (without
//!    `USE-CANDIDATE`) from Native's IPv4 base sockets. When an authenticated `BINDING_SUCCESS`
//!    arrives, inject only that single proven winning candidate into `str0m` and cancel the sweep.
//! 2. RFC 8828 `.local` mDNS resolution: strictly match `<uuidv4>.local` hostnames and race the
//!    OS resolver with a zero-dependency RFC 6762 one-shot multicast query (`224.0.0.251:5353`).
use super::*;
use futures_util::{future::FusedFuture, FutureExt};
use piik_core::wire::UdpObservation;
use piik_nat::mapping::{wrap_port, PortBlock, LOWEST_PORT, PORT_SPAN};
use piik_nat::search::{block_order, focused_block_prefix};
use rtc_crypto::RTCCryptoProvider;
use rtc_stun::{
    attributes::{
        RawAttribute, ATTR_FINGERPRINT, ATTR_ICE_CONTROLLED, ATTR_ICE_CONTROLLING, ATTR_PRIORITY,
        ATTR_USERNAME,
    },
    fingerprint::FINGERPRINT,
    integrity::MessageIntegrity,
    message::{
        is_stun_message, Message, TransactionId, BINDING_REQUEST, BINDING_SUCCESS,
        CLASS_ERROR_RESPONSE,
    },
    textattrs::Username,
};
use socket2::{Domain, Protocol as SocketProtocol, Socket as RawSocket, Type};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4};
use std::sync::OnceLock;
use str0m::{CandidateKind, IceCreds};
use tokio::task::AbortHandle;

/// Standard RFC 8445 §5.1.2.1 `prflx` priority (type_pref=110, local_pref=65535, component=1).
const PRFLX_PRIORITY: u32 = (110 << 24) | (65535 << 8) | 255;

const DEBOUNCE_DELAY: Duration = Duration::from_millis(250);
const PROBE_PACE: Duration = Duration::from_millis(4);
const MAX_SWEEP_DURATION: Duration = Duration::from_secs(2);
const TAIL_WAIT: Duration = Duration::from_millis(350);
const MDNS_TIMEOUT: Duration = Duration::from_secs(2);

const MAX_TRACKED_IPS: usize = 8;
const MAX_TRACKED_PORTS_PER_IP: usize = 8;
const MAX_SEQ_SPAN: u32 = 64;
const MAX_SEQ_TARGETS: usize = 64;
const MAX_SEQ_IN_GAP: usize = 20;
const MAX_PBA_SPAN: u32 = 1024;
const MAX_PBA_TARGETS: usize = 128;
const MAX_MDNS_LOOKUPS: usize = 16;
const MAX_MDNS_IPS_PER_HOST: usize = 4;

const MDNS_MULTICAST_ADDR: SocketAddr =
    SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(224, 0, 0, 251), 5353));

fn crypto_provider() -> Result<&'static dyn RTCCryptoProvider> {
    static PROVIDER: OnceLock<Arc<dyn RTCCryptoProvider>> = OnceLock::new();
    if let Some(provider) = PROVIDER.get() {
        return Ok(provider.as_ref());
    }
    let provider = rtc_crypto::default_provider().map_err(|e| anyhow!("crypto provider: {e}"))?;
    Ok(PROVIDER.get_or_init(|| provider).as_ref())
}

/// Extract remote ICE credentials and `a=ice-lite` from an SDP offer or answer.
///
/// Mirrors `str0m`'s BUNDLE-first media lookup with session-level inheritance for either field.
pub(super) fn parse_remote_ice(sdp: &str) -> Option<(IceCreds, bool)> {
    let mut in_media = false;
    let mut session_ufrag: Option<&str> = None;
    let mut session_pwd: Option<&str> = None;
    let mut ice_lite = false;
    let mut bundle_mid: Option<&str> = None;
    let mut media: Vec<(Option<&str>, Option<&str>, Option<&str>)> = Vec::new();

    for raw_line in sdp.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.starts_with("m=") {
            in_media = true;
            media.push((None, None, None));
            continue;
        }
        if !in_media {
            if let Some(value) = line.strip_prefix("a=ice-ufrag:") {
                let value = value.trim();
                if !value.is_empty() {
                    session_ufrag = Some(value);
                }
            } else if let Some(value) = line.strip_prefix("a=ice-pwd:") {
                let value = value.trim();
                if !value.is_empty() {
                    session_pwd = Some(value);
                }
            } else if line == "a=ice-lite" {
                ice_lite = true;
            } else if let Some(value) = line.strip_prefix("a=group:BUNDLE ") {
                bundle_mid = value.split_whitespace().next();
            }
        } else if let Some(current) = media.last_mut() {
            if let Some(value) = line.strip_prefix("a=mid:") {
                let value = value.trim();
                if !value.is_empty() {
                    current.0 = Some(value);
                }
            } else if let Some(value) = line.strip_prefix("a=ice-ufrag:") {
                let value = value.trim();
                if !value.is_empty() {
                    current.1 = Some(value);
                }
            } else if let Some(value) = line.strip_prefix("a=ice-pwd:") {
                let value = value.trim();
                if !value.is_empty() {
                    current.2 = Some(value);
                }
            }
        }
    }

    let resolve = |u: Option<&str>, p: Option<&str>| -> Option<IceCreds> {
        Some(IceCreds {
            ufrag: u.or(session_ufrag)?.to_owned(),
            pass: p.or(session_pwd)?.to_owned(),
        })
    };

    if let Some(mid) = bundle_mid {
        if let Some(creds) = media
            .iter()
            .filter(|(m, _, _)| *m == Some(mid))
            .find_map(|(_, u, p)| resolve(*u, *p))
        {
            return Some((creds, ice_lite));
        }
    }
    if let Some(creds) = media.iter().find_map(|(_, u, p)| resolve(*u, *p)) {
        return Some((creds, ice_lite));
    }
    resolve(session_ufrag, session_pwd).map(|creds| (creds, ice_lite))
}

fn min_circular_arc(sorted: &[u16]) -> (u16, u16, u32) {
    let len = sorted.len();
    let mut best_gap = 0u32;
    let mut best_idx = 0usize;
    for i in 0..len {
        let gap = if i + 1 < len {
            u32::from(sorted[i + 1] - sorted[i])
        } else {
            PORT_SPAN - u32::from(sorted[len - 1] - sorted[0])
        };
        if gap > best_gap {
            best_gap = gap;
            best_idx = i;
        }
    }
    let low = sorted[(best_idx + 1) % len];
    let high = sorted[best_idx];
    (low, high, PORT_SPAN - best_gap)
}

/// Pure predictor for a remote Browser's symmetric NAT port mappings.
///
/// Sorts observed ports (immune to STUN RTT arrival order) and excludes already-observed ports:
/// - Sequential / small-drift (`span <= 64`, `>= 2` samples): up to 64 interleaved upward,
///   downward, and stratified in-gap ports around `[min..max]`.
/// - Bounded CGNAT PBA (`>= 3` samples, `span <= 1024`): up to 128 stratified ports via
///   [`piik_nat::search::focused_block_prefix`].
/// - EIM (`< 2` distinct ports) or wide random (`span > 1024`): returns empty (`Vec::new()`).
pub(super) fn predict_remote_ports(observed: &[u16]) -> Vec<u16> {
    let mut unique: Vec<u16> = observed
        .iter()
        .copied()
        .filter(|&port| port >= LOWEST_PORT)
        .collect();
    unique.sort_unstable();
    unique.dedup();
    if unique.len() < 2 {
        return Vec::new();
    }
    let (arc_low, arc_high, span) = min_circular_arc(&unique);
    if span <= MAX_SEQ_SPAN {
        let in_gap: Vec<u16> = if span > 1 {
            block_order(1, (span - 1) as u16, 0)
                .into_iter()
                .map(|offset| wrap_port(arc_low, i64::from(offset)))
                .filter(|port| !unique.contains(port))
                .take(MAX_SEQ_IN_GAP)
                .collect()
        } else {
            Vec::new()
        };
        let mut out = Vec::with_capacity(MAX_SEQ_TARGETS);
        let mut up_step = 1i64;
        let mut down_step = 1i64;
        let mut gap_idx = 0usize;
        let push_if_new = |out: &mut Vec<u16>, port: u16| {
            if out.len() < MAX_SEQ_TARGETS && !unique.contains(&port) && !out.contains(&port) {
                out.push(port);
            }
        };
        while out.len() < MAX_SEQ_TARGETS {
            let before = out.len();
            push_if_new(&mut out, wrap_port(arc_high, up_step));
            up_step += 1;
            push_if_new(&mut out, wrap_port(arc_low, -down_step));
            down_step += 1;
            if gap_idx < in_gap.len() {
                push_if_new(&mut out, in_gap[gap_idx]);
                gap_idx += 1;
            }
            if out.len() == before {
                break;
            }
        }
        return out;
    }
    if unique.len() >= 3 && span <= MAX_PBA_SPAN {
        let margin = (span / 2).min(256) as u16;
        let request = (MAX_PBA_TARGETS + unique.len()) as u16;
        let raw_ports = if arc_low <= arc_high {
            let block = PortBlock {
                observed_low: arc_low,
                observed_high: arc_high,
                low: arc_low.saturating_sub(margin).max(LOWEST_PORT),
                high: arc_high.saturating_add(margin),
            };
            focused_block_prefix(block, request, 0)
        } else {
            let base = LOWEST_PORT + margin;
            let block = PortBlock {
                observed_low: base,
                observed_high: base + span as u16,
                low: LOWEST_PORT,
                high: base + span as u16 + margin,
            };
            focused_block_prefix(block, request, 0)
                .into_iter()
                .map(|shifted| wrap_port(arc_low, i64::from(shifted) - i64::from(base)))
                .collect()
        };
        return raw_ports
            .into_iter()
            .filter(|port| !unique.contains(port))
            .take(MAX_PBA_TARGETS)
            .collect();
    }
    Vec::new()
}

/// Build an RFC 8445 authenticated STUN Binding Request without `USE-CANDIDATE`.
pub(super) fn build_binding_request(
    tx_id: TransactionId,
    local_ufrag: &str,
    remote_creds: &IceCreds,
    controlling: bool,
    tie_breaker: u64,
    crypto: &dyn rtc_crypto::RTCCrypto,
) -> Result<Vec<u8>> {
    let mut message = Message::new();
    let username = Username::new(ATTR_USERNAME, format!("{}:{local_ufrag}", remote_creds.ufrag));
    let priority = RawAttribute {
        typ: ATTR_PRIORITY,
        length: 0,
        value: PRFLX_PRIORITY.to_be_bytes().to_vec(),
    };
    let role = RawAttribute {
        typ: if controlling {
            ATTR_ICE_CONTROLLING
        } else {
            ATTR_ICE_CONTROLLED
        },
        length: 0,
        value: tie_breaker.to_be_bytes().to_vec(),
    };
    let integrity =
        MessageIntegrity::new_short_term_integrity_with_provider(remote_creds.pass.clone(), crypto);
    message.build(&[
        Box::new(BINDING_REQUEST),
        Box::new(tx_id),
        Box::new(username),
        Box::new(priority),
        Box::new(role),
        Box::new(integrity),
        Box::new(FINGERPRINT),
    ])?;
    Ok(message.raw)
}

fn verify_binding_success(
    message: &mut Message,
    remote_pass: &str,
    crypto: &dyn rtc_crypto::RTCCrypto,
) -> bool {
    if message.typ != BINDING_SUCCESS {
        return false;
    }
    if MessageIntegrity::check(message, remote_pass.as_bytes(), crypto).is_err() {
        return false;
    }
    if message.attributes.get(ATTR_FINGERPRINT).1 && FINGERPRINT.check(message).is_err() {
        return false;
    }
    true
}

pub(super) struct Route {
    socket: usize,
    local: SocketAddr,
    target: SocketAddr,
}

pub(super) enum Trigger {
    Debounce(Ipv4Addr),
    Immediate(Ipv4Addr),
}

struct Probe {
    base_idx: usize,
    target: SocketAddr,
    bytes: Vec<u8>,
}

pub(super) struct SweepPlan {
    sweep_id: u64,
    bases: Vec<(Weak<UdpIo>, SocketAddr)>,
    probes: Vec<Probe>,
}

pub(super) struct State {
    ufrag: Option<String>,
    by_ip: HashMap<Ipv4Addr, Vec<u16>>,
    sweep_id: u64,
    active_pass: Option<String>,
    active_task: Option<AbortHandle>,
    launched: bool,
    retired: bool,
}

impl State {
    pub(super) fn new() -> Self {
        Self {
            ufrag: None,
            by_ip: HashMap::new(),
            sweep_id: 0,
            active_pass: None,
            active_task: None,
            launched: false,
            retired: false,
        }
    }

    pub(super) fn reset_for_ufrag(
        &mut self,
        ufrag: &str,
        routes: &mut HashMap<TransactionId, Route>,
    ) {
        if self.ufrag.as_deref() == Some(ufrag) {
            return;
        }
        self.cancel(routes);
        self.by_ip.clear();
        self.launched = false;
        self.ufrag = Some(ufrag.to_owned());
    }

    pub(super) fn observe_srflx(&mut self, candidate: &Candidate) {
        if self.retired || self.launched {
            return;
        }
        if candidate.kind() != CandidateKind::ServerReflexive
            || candidate.proto() != Protocol::Udp
        {
            return;
        }
        let SocketAddr::V4(v4) = candidate.addr() else {
            return;
        };
        if v4.port() < LOWEST_PORT || !UdpObservation::valid_address(*v4.ip()) {
            return;
        }
        if let (Some(cand_ufrag), Some(current)) = (candidate.ufrag(), self.ufrag.as_deref()) {
            if cand_ufrag != current {
                return;
            }
        }
        if !self.by_ip.contains_key(v4.ip()) && self.by_ip.len() >= MAX_TRACKED_IPS {
            return;
        }
        let ports = self.by_ip.entry(*v4.ip()).or_default();
        if !ports.contains(&v4.port()) && ports.len() < MAX_TRACKED_PORTS_PER_IP {
            ports.push(v4.port());
        }
    }

    pub(super) fn next_trigger(&self) -> Option<Trigger> {
        if self.retired || self.launched {
            return None;
        }
        if let Some((&ip, _)) = self.by_ip.iter().find(|(_, ports)| ports.len() >= 3) {
            return Some(Trigger::Immediate(ip));
        }
        if self.active_task.is_none() {
            if let Some((&ip, _)) = self.by_ip.iter().find(|(_, ports)| ports.len() >= 2) {
                return Some(Trigger::Debounce(ip));
            }
        }
        None
    }

    pub(super) fn set_active_task(&mut self, handle: AbortHandle) {
        if let Some(previous) = self.active_task.replace(handle) {
            previous.abort();
        }
    }

    pub(super) fn prepare_sweep_for_ip(
        &mut self,
        ip: Ipv4Addr,
        bases: &[discovery::Base],
        local_ufrag: &str,
        remote_creds: &IceCreds,
        controlling: bool,
        routes: &mut HashMap<TransactionId, Route>,
    ) -> Option<SweepPlan> {
        if self.retired || self.launched || self.ufrag.as_deref() != Some(remote_creds.ufrag.as_str()) {
            return None;
        }
        let observed = self.by_ip.get(&ip)?;
        let targets = predict_remote_ports(observed);
        self.launched = true;
        if targets.is_empty() || bases.is_empty() {
            return None;
        }
        self.prepare_sweep_ports(ip, &targets, bases, local_ufrag, remote_creds, controlling, routes)
    }

    fn prepare_sweep_ports(
        &mut self,
        ip: Ipv4Addr,
        targets: &[u16],
        bases: &[discovery::Base],
        local_ufrag: &str,
        remote_creds: &IceCreds,
        controlling: bool,
        routes: &mut HashMap<TransactionId, Route>,
    ) -> Option<SweepPlan> {
        let provider = crypto_provider().ok()?;
        let mut tie_bytes = [0u8; 8];
        provider.random().fill(&mut tie_bytes).ok()?;
        let tie_breaker = u64::from_be_bytes(tie_bytes);

        routes.clear();
        self.sweep_id = self.sweep_id.wrapping_add(1);
        let sweep_id = self.sweep_id;
        self.active_pass = Some(remote_creds.pass.clone());

        let selected: Vec<&discovery::Base> = bases.iter().filter(|b| b.local.is_ipv4()).take(2).collect();
        if selected.is_empty() {
            self.active_pass = None;
            return None;
        }
        let mut probes = Vec::with_capacity(targets.len() * selected.len());
        for &port in targets {
            let target = SocketAddr::V4(SocketAddrV4::new(ip, port));
            for (base_idx, base) in selected.iter().enumerate() {
                let tx_id = TransactionId::new();
                let Ok(bytes) = build_binding_request(
                    tx_id,
                    local_ufrag,
                    remote_creds,
                    controlling,
                    tie_breaker,
                    provider.crypto(),
                ) else {
                    continue;
                };
                routes.insert(
                    tx_id,
                    Route {
                        socket: Arc::as_ptr(&base.socket) as usize,
                        local: base.local,
                        target,
                    },
                );
                probes.push(Probe {
                    base_idx,
                    target,
                    bytes,
                });
            }
        }
        if probes.is_empty() {
            self.active_pass = None;
            return None;
        }
        Some(SweepPlan {
            sweep_id,
            bases: selected
                .into_iter()
                .map(|b| (Arc::downgrade(&b.socket), b.local))
                .collect(),
            probes,
        })
    }

    pub(super) fn finish(&mut self, sweep_id: u64, routes: &mut HashMap<TransactionId, Route>) {
        if self.sweep_id == sweep_id {
            routes.clear();
            self.active_pass = None;
            self.active_task = None;
        }
    }

    pub(super) fn cancel(&mut self, routes: &mut HashMap<TransactionId, Route>) {
        if let Some(task) = self.active_task.take() {
            task.abort();
        }
        routes.clear();
        self.active_pass = None;
    }

    pub(super) fn retire(&mut self, routes: &mut HashMap<TransactionId, Route>) {
        self.retired = true;
        self.cancel(routes);
        self.by_ip.clear();
    }
}

pub(super) async fn debounce_and_sweep(
    handle: Transport,
    ufrag: String,
    ip: Ipv4Addr,
    source: Option<Arc<()>>,
) {
    let _source = source;
    tokio::time::sleep(DEBOUNCE_DELAY).await;
    let plan = handle
        .call(move |e| Ok(e.begin_remote_punch_for_ip(&ufrag, ip)))
        .await
        .ok()
        .flatten();
    if let Some(plan) = plan {
        run_sweep(handle, plan, None).await;
    }
}

pub(super) async fn run_sweep(handle: Transport, plan: SweepPlan, source: Option<Arc<()>>) {
    let _source = source;
    let sweep_id = plan.sweep_id;
    let mut deadline = crate::deadline::Deadline::new().ok();
    let started = Instant::now();
    let end_at = started + MAX_SWEEP_DURATION;
    let mut next_send = started;
    let mut dead_bases = vec![false; plan.bases.len()];
    let mut sent_any = false;

    for probe in &plan.probes {
        if dead_bases[probe.base_idx] {
            continue;
        }
        let now = Instant::now();
        if now >= end_at {
            break;
        }
        if next_send > now {
            let wake = next_send.min(end_at);
            wait_until(&mut deadline, wake).await;
        }
        if Instant::now() >= end_at {
            break;
        }
        let (weak_socket, local) = &plan.bases[probe.base_idx];
        let Some(socket) = weak_socket.upgrade() else {
            dead_bases[probe.base_idx] = true;
            continue;
        };
        match socket.state.try_send(
            (&socket.socket).into(),
            &noq_udp::Transmit {
                destination: probe.target,
                ecn: None,
                contents: &probe.bytes,
                segment_size: None,
                src_ip: Some(local.ip()),
            },
        ) {
            Ok(()) => {
                sent_any = true;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => {
                dead_bases[probe.base_idx] = true;
                continue;
            }
        }
        next_send = Instant::now() + PROBE_PACE;
    }

    if sent_any {
        let now = Instant::now();
        if now < end_at {
            let tail = (now + TAIL_WAIT).min(end_at);
            wait_until(&mut deadline, tail).await;
        }
    }

    let _ = handle
        .call(move |e| {
            e.remote_punch
                .finish(sweep_id, &mut e.remote_punch_routes);
            Ok(())
        })
        .await;
}

async fn wait_until(deadline: &mut Option<crate::deadline::Deadline>, at: Instant) {
    if let Some(timer) = deadline.as_mut() {
        if timer.wait(at).await.is_ok() {
            return;
        }
    }
    if Instant::now() < at {
        tokio::time::sleep_until(at.into()).await;
    }
}

/// Route an incoming UDP STUN response matching an active remote-punch probe.
///
/// When an authenticated `BINDING_SUCCESS` arrives from the remote peer, injects ONLY that single
/// proven winning candidate into `engine.rtc`, drains immediately, and cancels the remaining sweep.
pub(super) fn route(engines: &mut HashMap<Uuid, Box<Engine>>, packet: &Datagram) -> bool {
    if !engines.values().any(|e| !e.remote_punch_routes.is_empty()) {
        return false;
    }
    if !is_stun_message(&packet.bytes) {
        return false;
    }
    let mut message = Message::new();
    if message.unmarshal_binary(&packet.bytes).is_err() {
        return false;
    }
    for (id, engine) in engines {
        if packet
            .owner
            .is_some_and(|owner| owner != (*id, engine.handle.instance))
        {
            continue;
        }
        let Some(route) = engine.remote_punch_routes.get(&message.transaction_id) else {
            continue;
        };
        if route.socket != packet.socket.as_ptr() as usize
            || route.local != packet.destination
            || packet.source.ip() != route.target.ip()
            || packet.source.port() == 0
        {
            continue;
        }
        if message.typ == BINDING_SUCCESS {
            let valid = engine
                .remote_punch
                .active_pass
                .as_deref()
                .zip(crypto_provider().ok())
                .is_some_and(|(pass, provider)| {
                    verify_binding_success(&mut message, pass, provider.crypto())
                });
            if valid {
                if let Ok(winning) =
                    Candidate::server_reflexive(packet.source, packet.source, "udp")
                {
                    engine.rtc.add_remote_candidate(winning);
                }
                engine
                    .remote_punch
                    .cancel(&mut engine.remote_punch_routes);
                engine.drain();
            }
            return true;
        }
        if message.typ.class == CLASS_ERROR_RESPONSE {
            return true;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// RFC 8828 `.local` mDNS candidate resolution
// ---------------------------------------------------------------------------

/// Strictly match an RFC 8828 mDNS ICE hostname: `<uuid-v4-36-chars>.local` (case-insensitive).
pub(super) fn is_rfc8828_mdns_host(host: &str) -> bool {
    let bytes = host.as_bytes();
    if bytes.len() != 42 {
        return false;
    }
    if !host[36..].eq_ignore_ascii_case(".local") {
        return false;
    }
    let uuid = &bytes[..36];
    for (index, &byte) in uuid.iter().enumerate() {
        if matches!(index, 8 | 13 | 18 | 23) {
            if byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    uuid[14] == b'4' && matches!(uuid[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

pub(super) struct MdnsCandidate {
    pub raw: String,
    pub host: String,
    pub port: u16,
    pub ufrag: Option<String>,
}

/// Detect and syntactically validate an RFC 8828 `<uuidv4>.local` candidate string.
pub(super) fn parse_mdns_candidate(raw: &str) -> Option<MdnsCandidate> {
    let trimmed = raw.trim();
    let fields: Vec<&str> = trimmed.split_whitespace().collect();
    if fields.len() < 8 {
        return None;
    }
    if !(fields[0].starts_with("candidate:") || fields[0].starts_with("a=candidate:")) {
        return None;
    }
    if !is_rfc8828_mdns_host(fields[4]) || !fields[6].eq_ignore_ascii_case("typ") {
        return None;
    }
    let port: u16 = fields[5].parse().ok()?;
    if port == 0 {
        return None;
    }
    let probe = rewrite_candidate_ip(trimmed, IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1)))?;
    Some(MdnsCandidate {
        raw: trimmed.to_owned(),
        host: fields[4].to_ascii_lowercase(),
        port,
        ufrag: probe.ufrag().map(str::to_owned),
    })
}

pub(super) fn rewrite_candidate_ip(raw: &str, ip: IpAddr) -> Option<Candidate> {
    let ip_text = ip.to_string();
    let mut fields: Vec<&str> = raw.split_whitespace().collect();
    if fields.len() < 8 {
        return None;
    }
    fields[4] = &ip_text;
    Candidate::from_sdp_string(&fields.join(" ")).ok()
}

pub(super) fn is_usable_mdns_ip(ip: IpAddr) -> Option<IpAddr> {
    let ip = match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        IpAddr::V4(v4) => IpAddr::V4(v4),
    };
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_unspecified()
                || v4.is_loopback()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_link_local()
                || v4.octets()[0] >= 240
            {
                return None;
            }
            Some(IpAddr::V4(v4))
        }
        IpAddr::V6(v6) => {
            if v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || v6.is_unicast_link_local()
            {
                return None;
            }
            Some(IpAddr::V6(v6))
        }
    }
}

/// Encode an RFC 6762 one-shot mDNS query with A (1) and AAAA (28) questions and QU bit set.
pub(super) fn encode_mdns_query(host: &str) -> Option<Vec<u8>> {
    if !is_rfc8828_mdns_host(host) {
        return None;
    }
    let lower = host.to_ascii_lowercase();
    let mut encoded_name = Vec::with_capacity(lower.len() + 2);
    for label in lower.split('.') {
        let len = u8::try_from(label.len()).ok()?;
        if len == 0 || len > 63 {
            return None;
        }
        encoded_name.push(len);
        encoded_name.extend_from_slice(label.as_bytes());
    }
    encoded_name.push(0);

    let mut packet = Vec::with_capacity(12 + 2 * (encoded_name.len() + 4));
    // Header: ID=0, FLAGS=0, QDCOUNT=2, ANCOUNT=0, NSCOUNT=0, ARCOUNT=0
    packet.extend_from_slice(&[0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0]);
    for qtype in [1u16, 28u16] {
        packet.extend_from_slice(&encoded_name);
        packet.extend_from_slice(&qtype.to_be_bytes());
        // QCLASS = IN (1) | QU unicast-response bit (0x8000)
        packet.extend_from_slice(&0x8001u16.to_be_bytes());
    }
    Some(packet)
}

fn decode_dns_name(packet: &[u8], start: usize) -> Option<(String, usize)> {
    const MAX_JUMPS: usize = 16;
    const MAX_NAME_LEN: usize = 255;

    let mut offset = start;
    let mut next_offset = None;
    let mut jumps = 0usize;
    let mut name = String::new();

    loop {
        let len = *packet.get(offset)?;
        if len == 0 {
            let end = next_offset.unwrap_or(offset + 1);
            return Some((name, end));
        }
        match len & 0xC0 {
            0xC0 => {
                if jumps >= MAX_JUMPS {
                    return None;
                }
                jumps += 1;
                let second = *packet.get(offset + 1)?;
                let pointer = (((len & 0x3F) as usize) << 8) | usize::from(second);
                if pointer >= packet.len() {
                    return None;
                }
                if next_offset.is_none() {
                    next_offset = Some(offset + 2);
                }
                offset = pointer;
            }
            0x00 => {
                let label_len = usize::from(len);
                let label = packet.get(offset + 1..offset + 1 + label_len)?;
                if !name.is_empty() {
                    name.push('.');
                }
                if name.len() + label_len > MAX_NAME_LEN {
                    return None;
                }
                for &byte in label {
                    if !byte.is_ascii() {
                        return None;
                    }
                    name.push(char::from(byte.to_ascii_lowercase()));
                }
                offset += 1 + label_len;
            }
            _ => return None,
        }
    }
}

/// Safely decode A and AAAA answer/additional records matching `expected_host` from an mDNS response.
pub(super) fn parse_mdns_response(packet: &[u8], expected_host: &str) -> Vec<IpAddr> {
    if packet.len() < 12 {
        return Vec::new();
    }
    let flags = u16::from_be_bytes([packet[2], packet[3]]);
    // Must be a DNS response (QR=1) with NOERROR (RCODE=0).
    if (flags & 0x8000) == 0 || (flags & 0x000F) != 0 {
        return Vec::new();
    }
    let qdcount = usize::from(u16::from_be_bytes([packet[4], packet[5]]));
    let ancount = usize::from(u16::from_be_bytes([packet[6], packet[7]]));
    let nscount = usize::from(u16::from_be_bytes([packet[8], packet[9]]));
    let arcount = usize::from(u16::from_be_bytes([packet[10], packet[11]]));
    if qdcount + ancount + nscount + arcount > 128 {
        return Vec::new();
    }

    let mut offset = 12usize;
    for _ in 0..qdcount {
        let Some((_, next)) = decode_dns_name(packet, offset) else {
            return Vec::new();
        };
        if next.checked_add(4).is_none_or(|end| end > packet.len()) {
            return Vec::new();
        }
        offset = next + 4;
    }

    let target = expected_host.trim_end_matches('.');
    let mut ips = Vec::new();
    let total_rrs = ancount + nscount + arcount;
    for rr_index in 0..total_rrs {
        let Some((name, next)) = decode_dns_name(packet, offset) else {
            break;
        };
        if next.checked_add(10).is_none_or(|end| end > packet.len()) {
            break;
        }
        let rtype = u16::from_be_bytes([packet[next], packet[next + 1]]);
        let rclass = u16::from_be_bytes([packet[next + 2], packet[next + 3]]) & 0x7FFF;
        let rdlength = usize::from(u16::from_be_bytes([packet[next + 8], packet[next + 9]]));
        let rdata_start = next + 10;
        let Some(rdata_end) = rdata_start.checked_add(rdlength) else {
            break;
        };
        if rdata_end > packet.len() {
            break;
        }
        let in_authority = rr_index >= ancount && rr_index < ancount + nscount;
        if !in_authority && rclass == 1 && name.eq_ignore_ascii_case(target) {
            let raw_ip = match (rtype, rdlength) {
                (1, 4) => Some(IpAddr::V4(Ipv4Addr::new(
                    packet[rdata_start],
                    packet[rdata_start + 1],
                    packet[rdata_start + 2],
                    packet[rdata_start + 3],
                ))),
                (28, 16) => {
                    let octets: [u8; 16] = packet[rdata_start..rdata_end].try_into().unwrap();
                    Some(IpAddr::V6(Ipv6Addr::from(octets)))
                }
                _ => None,
            };
            if let Some(ip) = raw_ip.and_then(is_usable_mdns_ip) {
                if !ips.contains(&ip) && ips.len() < MAX_MDNS_IPS_PER_HOST {
                    ips.push(ip);
                }
            }
        }
        offset = rdata_end;
    }
    ips
}

async fn lookup_os(host: &str, port: u16) -> Vec<IpAddr> {
    let Ok(addresses) = tokio::net::lookup_host((host, port)).await else {
        return Vec::new();
    };
    let mut ips = Vec::new();
    for addr in addresses {
        if let Some(ip) = is_usable_mdns_ip(addr.ip()) {
            if !ips.contains(&ip) && ips.len() < MAX_MDNS_IPS_PER_HOST {
                ips.push(ip);
            }
        }
    }
    ips
}

async fn lookup_multicast(host: &str) -> Vec<IpAddr> {
    let Some(query) = encode_mdns_query(host) else {
        return Vec::new();
    };
    let Ok(raw) = RawSocket::new(Domain::IPV4, Type::DGRAM, Some(SocketProtocol::UDP)) else {
        return Vec::new();
    };
    if raw.set_nonblocking(true).is_err()
        || raw.set_multicast_ttl_v4(255).is_err()
        || raw
            .bind(&SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0).into())
            .is_err()
    {
        return Vec::new();
    }
    let std_socket: std::net::UdpSocket = raw.into();
    let Ok(socket) = UdpSocket::from_std(std_socket) else {
        return Vec::new();
    };
    if socket.send_to(&query, MDNS_MULTICAST_ADDR).await.is_err() {
        return Vec::new();
    }
    let mut buf = [0u8; 1500];
    let mut retries = [Duration::from_millis(300), Duration::from_millis(500)].into_iter();
    let mut next_retry = retries.next().map(|d| tokio::time::Instant::now() + d);
    loop {
        tokio::select! {
            received = socket.recv_from(&mut buf) => {
                let Ok((len, _)) = received else { return Vec::new(); };
                let ips = parse_mdns_response(&buf[..len], host);
                if !ips.is_empty() {
                    return ips;
                }
            }
            _ = async { tokio::time::sleep_until(next_retry.unwrap()).await }, if next_retry.is_some() => {
                if socket.send_to(&query, MDNS_MULTICAST_ADDR).await.is_err() {
                    return Vec::new();
                }
                next_retry = retries.next().map(|d| tokio::time::Instant::now() + d);
            }
        }
    }
}

/// Race OS mDNS (`lookup_host`) against an RFC 6762 one-shot multicast query within 2 s.
pub(super) async fn resolve_mdns(host: String, port: u16) -> Vec<IpAddr> {
    tokio::time::timeout(MDNS_TIMEOUT, async {
        let mut os = std::pin::pin!(lookup_os(&host, port).fuse());
        let mut multicast = std::pin::pin!(lookup_multicast(&host).fuse());
        loop {
            tokio::select! {
                ips = &mut os, if !os.is_terminated() => {
                    if !ips.is_empty() {
                        return ips;
                    }
                }
                ips = &mut multicast, if !multicast.is_terminated() => {
                    if !ips.is_empty() {
                        return ips;
                    }
                }
                else => return Vec::new(),
            }
        }
    })
    .await
    .unwrap_or_default()
}

pub(super) struct MdnsState {
    seen: HashSet<(String, u16)>,
    tasks: Vec<AbortHandle>,
    retired: bool,
}

impl MdnsState {
    pub(super) fn new() -> Self {
        Self {
            seen: HashSet::new(),
            tasks: Vec::new(),
            retired: false,
        }
    }

    pub(super) fn admit(&mut self, host: &str, port: u16) -> bool {
        if self.retired || self.seen.len() >= MAX_MDNS_LOOKUPS {
            return false;
        }
        self.seen.insert((host.to_owned(), port))
    }

    pub(super) fn track(&mut self, handle: AbortHandle) {
        self.tasks.retain(|task| !task.is_finished());
        self.tasks.push(handle);
    }

    pub(super) fn retire(&mut self) {
        self.retired = true;
        for task in self.tasks.drain(..) {
            task.abort();
        }
    }
}

pub(super) async fn resolve_and_deliver_mdns(
    handle: Transport,
    candidate: MdnsCandidate,
    record_outcome: bool,
    source: Option<Arc<()>>,
) {
    let _source = source;
    let ips = resolve_mdns(candidate.host.clone(), candidate.port).await;
    if ips.is_empty() {
        return;
    }
    let _ = handle
        .call(move |e| {
            if e.mdns.retired || !e.rtc.is_alive() {
                return Ok(());
            }
            if let (Some(cand_ufrag), Some(remote)) = (candidate.ufrag.as_deref(), e.remote_ice.as_ref()) {
                if cand_ufrag != remote.ufrag {
                    return Ok(());
                }
            }
            for ip in ips {
                if let Some(resolved) = rewrite_candidate_ip(&candidate.raw, ip) {
                    e.rtc.add_remote_candidate(resolved.clone());
                    if record_outcome {
                        e.trace_pair(RtcPairEvent::OrdinaryRemoteCandidate {
                            connection_id: e.handle.instance,
                            outcome: OrdinaryRemoteCandidateOutcome::SubmittedToRtc,
                        });
                    }
                    e.nat64_candidate(resolved);
                }
            }
            Ok(())
        })
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtc_stun::attributes::ATTR_USE_CANDIDATE;
    use rtc_stun::message::Getter;
    use rtc_stun::xoraddr::XorMappedAddress;

    #[test]
    fn rfc8828_mdns_host_validation_is_strict_uuidv4_only() {
        // Valid lowercase and uppercase RFC 4122 UUIDv4 .local hostnames.
        assert!(is_rfc8828_mdns_host(
            "550e8400-e29b-41d4-a716-446655440000.local"
        ));
        assert!(is_rfc8828_mdns_host(
            "F47AC10B-58CC-4372-A567-0E02B2C3D479.LOCAL"
        ));
        assert!(is_rfc8828_mdns_host(
            "12345678-1234-4abc-8def-1234567890ab.Local"
        ));

        // Rejected: non-UUIDv4, arbitrary hostnames, wrong version/variant, wrong suffix.
        for rejected in [
            "private-mdns.local",
            "example.com",
            "localhost.local",
            "550e8400-e29b-11d4-a716-446655440000.local", // version 1
            "550e8400-e29b-41d4-0716-446655440000.local", // wrong variant
            "550e8400-e29b-41d4-c716-446655440000.local", // wrong variant
            "550e8400e29b41d4a716446655440000.local",     // missing hyphens
            "550e8400-e29b-41d4-a716-446655440000.local.", // trailing dot
            "550e8400-e29b-41d4-a716-446655440000.lan",
            "550e8400-e29b-41d4-a716-44665544000g.local", // non-hex
        ] {
            assert!(!is_rfc8828_mdns_host(rejected), "should reject {rejected}");
        }

        // Candidate parsing rejects private-mdns.local and accepts valid UUIDv4 .local.
        assert!(
            parse_mdns_candidate("candidate:1 1 udp 100 private-mdns.local 40000 typ host").is_none()
        );
        let parsed = parse_mdns_candidate(
            "candidate:1 1 udp 2113937151 550e8400-e29b-41d4-a716-446655440000.local 54321 typ host generation 0 ufrag abcd",
        )
        .expect("valid RFC 8828 candidate");
        assert_eq!(parsed.host, "550e8400-e29b-41d4-a716-446655440000.local");
        assert_eq!(parsed.port, 54321);
        assert_eq!(parsed.ufrag.as_deref(), Some("abcd"));

        let rewritten =
            rewrite_candidate_ip(&parsed.raw, IpAddr::V4(Ipv4Addr::new(192, 168, 1, 42)))
                .expect("rewritten candidate parses");
        assert_eq!(
            rewritten.addr(),
            SocketAddr::from(([192, 168, 1, 42], 54321))
        );
        assert_eq!(rewritten.ufrag(), Some("abcd"));
    }

    #[test]
    fn mdns_dns_query_encode_and_response_decode_with_compression_and_fuzz_safety() {
        let host = "550e8400-e29b-41d4-a716-446655440000.local";
        let query = encode_mdns_query(host).expect("query encodes");
        // Verify header: QDCOUNT=2, QR=0, ID=0.
        assert_eq!(&query[..12], &[0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0]);
        let (q1_name, next) = decode_dns_name(&query, 12).expect("q1 name");
        assert_eq!(q1_name, host);
        assert_eq!(u16::from_be_bytes([query[next], query[next + 1]]), 1); // A
        assert_eq!(u16::from_be_bytes([query[next + 2], query[next + 3]]), 0x8001); // IN | QU
        let (q2_name, next2) = decode_dns_name(&query, next + 4).expect("q2 name");
        assert_eq!(q2_name, host);
        assert_eq!(u16::from_be_bytes([query[next2], query[next2 + 1]]), 28); // AAAA
        assert_eq!(
            u16::from_be_bytes([query[next2 + 2], query[next2 + 3]]),
            0x8001
        );
        assert_eq!(next2 + 4, query.len());

        // Craft a DNS response with 1 question and 4 answers using compression pointers:
        // - usable LAN IPv4 (192.168.1.55) with cache-flush bit 0x8001
        // - unusable link-local IPv4 (169.254.10.1)
        // - unusable link-local IPv6 (fe80::1)
        // - usable ULA IPv6 (fd12:3456:789a::42)
        let mut resp = Vec::new();
        // ID=0, FLAGS=0x8400 (QR=1, AA=1), QD=1, AN=4, NS=0, AR=0
        resp.extend_from_slice(&[0, 0, 0x84, 0x00, 0, 1, 0, 4, 0, 0, 0, 0]);
        let name_offset = resp.len(); // 12
        resp.push(36);
        resp.extend_from_slice(b"550e8400-e29b-41d4-a716-446655440000");
        resp.push(5);
        resp.extend_from_slice(b"local");
        resp.push(0);
        resp.extend_from_slice(&[0, 1, 0, 1]); // QTYPE=A, QCLASS=IN

        let ptr = [0xC0, name_offset as u8];
        // Answer 1: A 192.168.1.55 (cache flush bit set)
        resp.extend_from_slice(&ptr);
        resp.extend_from_slice(&[0, 1, 0x80, 1, 0, 0, 0, 120, 0, 4, 192, 168, 1, 55]);
        // Answer 2: A 169.254.10.1 (link-local -> filtered)
        resp.extend_from_slice(&ptr);
        resp.extend_from_slice(&[0, 1, 0x80, 1, 0, 0, 0, 120, 0, 4, 169, 254, 10, 1]);
        // Answer 3: AAAA fe80::1 (link-local -> filtered)
        resp.extend_from_slice(&ptr);
        resp.extend_from_slice(&[0, 28, 0x80, 1, 0, 0, 0, 120, 0, 16]);
        resp.extend_from_slice(&"fe80::1".parse::<Ipv6Addr>().unwrap().octets());
        // Answer 4: AAAA fd12:3456:789a::42 (ULA -> kept)
        resp.extend_from_slice(&ptr);
        resp.extend_from_slice(&[0, 28, 0x80, 1, 0, 0, 0, 120, 0, 16]);
        resp.extend_from_slice(&"fd12:3456:789a::42".parse::<Ipv6Addr>().unwrap().octets());

        let ips = parse_mdns_response(&resp, host);
        assert_eq!(
            ips,
            vec![
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 55)),
                IpAddr::V6("fd12:3456:789a::42".parse().unwrap()),
            ]
        );

        // Malicious / cyclic pointer / truncated packets must return empty without panicking.
        let cyclic = [
            0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0, // header: AN=1
            0xC0, 0x0C, // self-pointing compression pointer!
            0, 1, 0, 1, 0, 0, 0, 10, 0, 4, 192, 168, 1, 1,
        ];
        assert!(parse_mdns_response(&cyclic, host).is_empty());

        let oob_ptr = [0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0xC0, 0xFF];
        assert!(parse_mdns_response(&oob_ptr, host).is_empty());

        // Truncate at every prefix length to prove zero panics.
        for cut in 0..resp.len() {
            let _ = parse_mdns_response(&resp[..cut], host);
        }
    }

    #[test]
    fn remote_srflx_predictor_handles_order_edm_seq_pba_random_and_eim() {
        // EIM (all identical ports): must emit nothing.
        assert!(predict_remote_ports(&[40000, 40000, 40000]).is_empty());
        assert!(predict_remote_ports(&[40000]).is_empty());

        // Arrival order immunity + EDM-Seq (span <= 64).
        let ordered = predict_remote_ports(&[40000, 40001, 40002]);
        let shuffled = predict_remote_ports(&[40002, 40000, 40001]);
        assert_eq!(ordered, shuffled);
        assert_eq!(ordered.len(), 64);
        assert!(ordered
            .iter()
            .all(|&p| p >= LOWEST_PORT && ![40000, 40001, 40002].contains(&p)));
        // Interleaves upward and downward immediately around [40000..40002].
        assert_eq!(&ordered[..4], &[40003, 39999, 40004, 39998]);
        let unique_seq: HashSet<u16> = ordered.iter().copied().collect();
        assert_eq!(unique_seq.len(), 64);

        // Two-sample sequential (e.g. after 250ms debounce).
        let two = predict_remote_ports(&[40000, 40003]);
        assert_eq!(two.len(), 64);
        assert!(two.contains(&40004) && two.contains(&39999));
        assert!(two.contains(&40001) || two.contains(&40002));
        assert!(!two.contains(&40000) && !two.contains(&40003));

        // CGNAT PBA (3 samples, 64 < span <= 1024): focused_block_prefix up to 128 ports.
        let pba = predict_remote_ports(&[20010, 20400, 20200]);
        assert_eq!(pba.len(), 128);
        let unique_pba: HashSet<u16> = pba.iter().copied().collect();
        assert_eq!(unique_pba.len(), 128);
        assert!(pba
            .iter()
            .all(|&p| (20010..=20400).contains(&p) && ![20010, 20400, 20200].contains(&p)));

        // Wide random (> 1024 span) or 2 wide samples (> 64 span): must reject.
        assert!(predict_remote_ports(&[15000, 42000, 61000]).is_empty());
        assert!(predict_remote_ports(&[20000, 20500]).is_empty());
    }

    #[test]
    fn parse_remote_ice_reads_media_and_session_credentials() {
        let sdp = concat!(
            "v=0\r\n",
            "o=- 1 2 IN IP4 127.0.0.1\r\n",
            "s=-\r\n",
            "t=0 0\r\n",
            "a=group:BUNDLE 0 1\r\n",
            "a=ice-ufrag:sessUfrag\r\n",
            "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
            "a=mid:0\r\n",
            "a=ice-pwd:mediaPassword0123456789\r\n",
        );
        let (creds, lite) = parse_remote_ice(sdp).expect("creds parsed");
        assert_eq!(creds.ufrag, "sessUfrag");
        assert_eq!(creds.pass, "mediaPassword0123456789");
        assert!(!lite);
    }

    #[tokio::test]
    async fn loopback_remote_punch_authenticates_stun_and_injects_single_winning_candidate(
    ) -> Result<()> {
        use crate::peer::tests::support::endpoint;

        let runtime = Runtime::ipv4_loopback();
        let (peer, _events) = endpoint(&runtime, Uuid::new_v4()).await?;

        // Bind a mock Browser UDP socket on loopback; its port is the "winning" predicted port.
        let mock_browser = UdpSocket::bind("127.0.0.1:0").await?;
        let winning_addr = mock_browser.local_addr()?;
        let winning_port = winning_addr.port();

        let remote_creds = IceCreds {
            ufrag: "browserUfrag".into(),
            pass: "browserPassword0123456789".into(),
        };
        let other_port = wrap_port(winning_port, 7);
        let missed_port = wrap_port(winning_port, 11);

        let local_ufrag = peer
            .call({
                let remote_creds = remote_creds.clone();
                move |e| {
                    let local_ufrag = e.rtc.direct_api().local_ice_credentials().ufrag;
                    e.remote_ice = Some(remote_creds.clone());
                    e.ice_controlling = Some(true);
                    e.remote_punch
                        .reset_for_ufrag(&remote_creds.ufrag, &mut e.remote_punch_routes);
                    let plan = e
                        .remote_punch
                        .prepare_sweep_ports(
                            Ipv4Addr::LOCALHOST,
                            &[other_port, winning_port, missed_port],
                            &e.ipv4_bases,
                            &local_ufrag,
                            &remote_creds,
                            true,
                            &mut e.remote_punch_routes,
                        )
                        .expect("sweep plan prepared");
                    let task = e
                        .connectivity_tasks
                        .spawn(run_sweep(e.handle.clone(), plan, None));
                    e.remote_punch.set_active_task(task);
                    Ok(local_ufrag)
                }
            })
            .await?;
        let provider = crypto_provider()?;

        // Mock Browser receives Native's RFC 8445 authenticated BINDING_REQUEST, verifies every
        // required attribute (and absence of USE-CANDIDATE), and replies BINDING_SUCCESS.
        let mut buf = [0u8; 1024];
        let (len, from) =
            tokio::time::timeout(Duration::from_secs(2), mock_browser.recv_from(&mut buf))
                .await??;
        let mut req = Message::new();
        req.unmarshal_binary(&buf[..len])?;
        assert_eq!(req.typ, BINDING_REQUEST);
        let mut username = Username {
            attr: ATTR_USERNAME,
            text: String::new(),
        };
        username.get_from(&req)?;
        assert_eq!(username.text, format!("{}:{local_ufrag}", remote_creds.ufrag));
        assert!(req.attributes.get(ATTR_PRIORITY).1);
        assert!(req.attributes.get(ATTR_ICE_CONTROLLING).1);
        assert!(!req.attributes.get(ATTR_ICE_CONTROLLED).1);
        assert!(
            !req.attributes.get(ATTR_USE_CANDIDATE).1,
            "probe must NOT carry USE-CANDIDATE"
        );
        MessageIntegrity::check(&mut req, remote_creds.pass.as_bytes(), provider.crypto())?;
        FINGERPRINT.check(&req)?;

        // Also verify ICE-CONTROLLED role encoding directly.
        let controlled_raw = build_binding_request(
            TransactionId::new(),
            &local_ufrag,
            &remote_creds,
            false,
            42,
            provider.crypto(),
        )?;
        let mut controlled = Message::new();
        controlled.unmarshal_binary(&controlled_raw)?;
        assert!(controlled.attributes.get(ATTR_ICE_CONTROLLED).1);
        assert!(!controlled.attributes.get(ATTR_ICE_CONTROLLING).1);
        assert!(!controlled.attributes.get(ATTR_USE_CANDIDATE).1);

        // A forged BINDING_SUCCESS with the wrong password must NOT inject or cancel the sweep.
        let mut forged = Message::new();
        let bad_integrity = MessageIntegrity::new_short_term_integrity_with_provider(
            "wrongPassword0123456789".into(),
            provider.crypto(),
        );
        forged.build(&[
            Box::new(BINDING_SUCCESS),
            Box::new(req.transaction_id),
            Box::new(XorMappedAddress {
                ip: from.ip(),
                port: from.port(),
            }),
            Box::new(bad_integrity),
            Box::new(FINGERPRINT),
        ])?;
        mock_browser.send_to(&forged.raw, from).await?;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !peer
                .call(|e| Ok(e.remote_punch_routes.is_empty()))
                .await?,
            "forged BINDING_SUCCESS must not cancel sweep"
        );

        let mut resp = Message::new();
        let integrity = MessageIntegrity::new_short_term_integrity_with_provider(
            remote_creds.pass.clone(),
            provider.crypto(),
        );
        resp.build(&[
            Box::new(BINDING_SUCCESS),
            Box::new(req.transaction_id),
            Box::new(XorMappedAddress {
                ip: from.ip(),
                port: from.port(),
            }),
            Box::new(integrity),
            Box::new(FINGERPRINT),
        ])?;
        mock_browser.send_to(&resp.raw, from).await?;

        // Wait until the pump processes BINDING_SUCCESS and clears remote_punch_routes.
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let done = peer
                    .call(|e| Ok(e.remote_punch_routes.is_empty()))
                    .await?;
                if done {
                    return Ok::<_, anyhow::Error>(());
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await??;

        // Verify ONLY the exact 1 winning candidate was injected into str0m.
        let expected_winner = Candidate::server_reflexive(winning_addr, winning_addr, "udp")?;
        let unhit = Candidate::server_reflexive(
            SocketAddr::from((Ipv4Addr::LOCALHOST, other_port)),
            SocketAddr::from((Ipv4Addr::LOCALHOST, other_port)),
            "udp",
        )?;
        peer.call(move |e| {
            let mut api = e.rtc.direct_api();
            assert!(
                api.invalidate_candidate(&expected_winner),
                "winning candidate was not injected into str0m"
            );
            assert!(
                !api.invalidate_candidate(&unhit),
                "unhit predicted port must not be injected into str0m"
            );
            assert!(
                e.remote_punch.active_task.is_none(),
                "remaining sweep task was not cancelled on BINDING_SUCCESS"
            );
            Ok(())
        })
        .await?;

        peer.close().await?;
        runtime.close().await;
        Ok(())
    }
}
