//! One pair-wide batch of hypotheses from a real IPv4 base.
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, SocketAddrV4};
use piik_core::wire::UdpObservation;
use piik_nat::mapping::{wrap_port, LOWEST_PORT, PORT_SPAN};
use piik_nat::search::block_order;
use str0m::Candidate;

const MAX_CANDIDATES: usize = 16;
const MAX_STEP: u32 = 16;
const MAX_DRIFT_SPAN: u32 = 64;
const MAX_PBA_SPAN: u32 = 256;

enum Outcome {
    Pending,
    Mapped(SocketAddr),
    Failed,
}

struct Sample {
    server: SocketAddr,
    outcome: Outcome,
}

pub(super) struct Linear {
    ufrag: String,
    cohorts: Option<HashMap<SocketAddr, Cohort>>,
}

impl Linear {
    pub fn new(ufrag: String) -> Self {
        Self {
            ufrag,
            cohorts: Some(HashMap::new()),
        }
    }

    pub fn ufrag(&self) -> &str {
        &self.ufrag
    }

    pub fn sent(&mut self, local: SocketAddr, server: SocketAddr) -> Option<usize> {
        self.cohorts
            .as_mut()?
            .entry(local)
            .or_insert_with(Cohort::new)
            .sent(server)
    }

    pub fn candidates(
        &mut self,
        local: SocketAddr,
        slot: Option<usize>,
        mapped: Option<SocketAddr>,
        registered: Option<Candidate>,
    ) -> anyhow::Result<Vec<Candidate>> {
        let Some(cohort) = self
            .cohorts
            .as_mut()
            .and_then(|cohorts| cohorts.get_mut(&local))
        else {
            return Ok(vec![]);
        };
        let candidates = cohort.candidates(slot, mapped, registered)?;
        if !candidates.is_empty() {
            self.retire();
        }
        Ok(candidates)
    }

    pub fn retire(&mut self) {
        self.cohorts = None;
    }
}

struct Cohort {
    samples: Option<Vec<Sample>>,
    templates: HashMap<IpAddr, Candidate>,
}

impl Cohort {
    fn new() -> Self {
        Self {
            samples: Some(Vec::with_capacity(3)),
            templates: HashMap::new(),
        }
    }

    // Called once per original transaction, immediately after its first
    // successful UDP send. Completion order cannot replace this cohort.
    fn sent(&mut self, server: SocketAddr) -> Option<usize> {
        let samples = self.samples.as_mut()?;
        if samples.len() == 3 || samples.iter().any(|sample| sample.server == server) {
            return None;
        }
        let slot = samples.len();
        samples.push(Sample {
            server,
            outcome: Outcome::Pending,
        });
        Some(slot)
    }

    // RTC exposes the registered candidate only on first insertion. Keep one
    // template per observed IP until this single base's cohort resolves.
    fn candidates(
        &mut self,
        slot: Option<usize>,
        mapped: Option<SocketAddr>,
        registered: Option<Candidate>,
    ) -> anyhow::Result<Vec<Candidate>> {
        if self.samples.is_none() {
            return Ok(vec![]);
        }
        if let Some(candidate) = registered {
            self.templates.insert(candidate.addr().ip(), candidate);
        }
        let targets = self.resolved(slot, mapped);
        if self.samples.is_some() {
            return Ok(vec![]);
        }
        let templates = std::mem::take(&mut self.templates);
        let Some(template) = targets
            .first()
            .and_then(|target| templates.get(&IpAddr::V4(*target.ip())))
        else {
            return Ok(vec![]);
        };
        targets
            .into_iter()
            .map(|target| hypothesis(template, target))
            .collect()
    }

    fn resolved(&mut self, slot: Option<usize>, mapped: Option<SocketAddr>) -> Vec<SocketAddrV4> {
        let Some(slot) = slot else {
            return vec![];
        };
        let Some(samples) = self.samples.as_mut() else {
            return vec![];
        };
        samples[slot].outcome = match mapped {
            Some(address) => Outcome::Mapped(address),
            None => Outcome::Failed,
        };
        if samples.len() != 3
            || samples
                .iter()
                .any(|sample| matches!(sample.outcome, Outcome::Pending))
        {
            return vec![];
        }
        let samples = self.samples.take().unwrap();
        let mut observed = Vec::with_capacity(3);
        let mut ip = None;
        for (index, sample) in samples.into_iter().enumerate() {
            let Outcome::Mapped(address) = sample.outcome else {
                continue;
            };
            let SocketAddr::V4(v4) = address else {
                return vec![];
            };
            if v4.port() < LOWEST_PORT || !UdpObservation::valid_address(*v4.ip()) {
                return vec![];
            }
            if let Some(expected) = ip {
                if expected != *v4.ip() {
                    return vec![];
                }
            } else {
                ip = Some(*v4.ip());
            }
            observed.push((index, v4.port()));
        }
        let Some(ip) = ip else {
            return vec![];
        };
        predict_ports(&observed)
            .into_iter()
            .map(|port| SocketAddrV4::new(ip, port))
            .collect()
    }
}

fn gcd(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

fn wrap_delta(from: u16, to: u16) -> i32 {
    let span = PORT_SPAN as i32;
    let half = span / 2;
    let raw = (i32::from(to) - i32::from(from)).rem_euclid(span);
    if raw >= half { raw - span } else { raw }
}

fn min_circular_arc(ports: &[u16]) -> (u16, u16, u32) {
    let mut sorted = ports.to_vec();
    sorted.sort_unstable();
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

fn forward_weighted(first: u16, last: u16, step: i64, observed: &[u16]) -> Vec<u16> {
    let mut in_gap = Vec::with_capacity(3);
    let mut cursor = wrap_port(last, -step);
    let max_hops = MAX_DRIFT_SPAN;
    let mut hops = 0u32;
    while cursor != first && hops < max_hops {
        if !observed.contains(&cursor) && !in_gap.contains(&cursor) {
            in_gap.push(cursor);
            if in_gap.len() == 3 {
                break;
            }
        }
        cursor = wrap_port(cursor, -step);
        hops += 1;
    }
    let backward_count = if in_gap.is_empty() { 2 } else { 3 - in_gap.len() };
    let forward_count = MAX_CANDIDATES - in_gap.len() - backward_count;
    let mut out = Vec::with_capacity(MAX_CANDIDATES);
    for n in 1..=(forward_count as i64) {
        let port = wrap_port(last, n * step);
        if !observed.contains(&port) && !out.contains(&port) {
            out.push(port);
        }
    }
    for port in in_gap {
        if !observed.contains(&port) && !out.contains(&port) && out.len() < MAX_CANDIDATES {
            out.push(port);
        }
    }
    for n in 1..=(backward_count as i64) {
        let port = wrap_port(first, -n * step);
        if !observed.contains(&port) && !out.contains(&port) && out.len() < MAX_CANDIDATES {
            out.push(port);
        }
    }
    out
}

fn predict_ports(observed: &[(usize, u16)]) -> Vec<u16> {
    match observed {
        [(s0, p0), (s1, p1)] => {
            let delta = wrap_delta(*p0, *p1);
            if delta == 0 || delta.unsigned_abs() > MAX_STEP {
                return vec![];
            }
            let step = if s1 - s0 == 2 {
                if delta % 2 == 0 {
                    delta / 2
                } else {
                    delta.signum()
                }
            } else {
                delta
            };
            forward_weighted(*p0, *p1, i64::from(step), &[*p0, *p1])
        }
        [(_, p0), (_, p1), (_, p2)] => {
            if p0 == p1 || p1 == p2 || p0 == p2 {
                return vec![];
            }
            let d1 = wrap_delta(*p0, *p1);
            let d2 = wrap_delta(*p1, *p2);
            if d1.signum() == d2.signum() {
                let a1 = d1.unsigned_abs();
                let a2 = d2.unsigned_abs();
                let total_span = a1 + a2;
                let divisor = gcd(a1, a2);
                if total_span <= MAX_DRIFT_SPAN && (1..=MAX_STEP).contains(&divisor) {
                    let step = if d1 > 0 {
                        i64::from(divisor)
                    } else {
                        -i64::from(divisor)
                    };
                    return forward_weighted(*p0, *p2, step, &[*p0, *p1, *p2]);
                }
            }
            let (arc_low, arc_high, span) = min_circular_arc(&[*p0, *p1, *p2]);
            if span <= 4 {
                let dir = if wrap_delta(*p0, *p2) >= 0 { 1i64 } else { -1i64 };
                let (first, last) = if dir > 0 {
                    (arc_low, arc_high)
                } else {
                    (arc_high, arc_low)
                };
                return forward_weighted(first, last, dir, &[*p0, *p1, *p2]);
            }
            if span <= MAX_PBA_SPAN {
                return block_order(0, span as u16, 0)
                    .into_iter()
                    .map(|offset| wrap_port(arc_low, i64::from(offset)))
                    .filter(|port| *port != *p0 && *port != *p1 && *port != *p2)
                    .take(MAX_CANDIDATES)
                    .collect();
            }
            vec![]
        }
        _ => vec![],
    }
}

// This value is only signaled to the peer. It is never registered as a real
// local mapping in the sending RTC. Foundation, priority and ufrag stay intact.
pub(super) fn hypothesis(template: &Candidate, target: SocketAddrV4) -> anyhow::Result<Candidate> {
    let sdp = template.to_sdp_string();
    let mut fields: Vec<_> = sdp.split_whitespace().map(str::to_owned).collect();
    fields[5] = target.port().to_string();
    if let Some(index) = fields.iter().position(|field| field == "raddr") {
        fields[index + 1] = "0.0.0.0".into();
    }
    if let Some(index) = fields.iter().position(|field| field == "rport") {
        fields[index + 1] = "0".into();
    }
    Ok(Candidate::from_sdp_string(&fields.join(" "))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn servers() -> Vec<SocketAddr> {
        (1..=4)
            .map(|port| SocketAddr::from(([192, 0, 2, 2], port)))
            .collect()
    }

    fn public(port: u16) -> Option<SocketAddr> {
        Some(SocketAddr::from(([203, 0, 113, 1], port)))
    }

    #[test]
    fn fixed_sent_cohort_keeps_response_order_and_forward_weighted_batch() {
        let mut linear = Cohort::new();
        let servers = servers();
        let slots: Vec<_> = servers.iter().map(|server| linear.sent(*server)).collect();
        assert_eq!(slots, [Some(0), Some(1), Some(2), None]);
        assert!(linear.resolved(slots[3], public(40003)).is_empty());
        assert!(linear.resolved(slots[2], public(40002)).is_empty());
        assert!(linear.resolved(slots[1], public(40001)).is_empty());
        let targets = linear.resolved(slots[0], public(40000));
        let ports: Vec<u16> = targets.iter().map(|a| a.port()).collect();
        let expected: Vec<u16> = (40003..=40016).chain([39999, 39998]).collect();
        assert_eq!(ports, expected);
        assert!(linear.resolved(slots[0], public(40000)).is_empty());
    }

    #[test]
    fn noisy_drift_recovers_step_and_covers_in_gap_port() {
        let mut linear = Cohort::new();
        let servers = servers();
        for server in &servers[..3] {
            linear.sent(*server);
        }
        assert!(linear.resolved(Some(0), public(40000)).is_empty());
        assert!(linear.resolved(Some(1), public(40002)).is_empty());
        let targets = linear.resolved(Some(2), public(40003));
        let ports: Vec<u16> = targets.iter().map(|a| a.port()).collect();
        assert_eq!(ports.len(), 16);
        // 13 forward past 40003, plus the skipped 40001 in-gap, plus 2 backward.
        let expected: Vec<u16> = (40004..=40016)
            .chain([40001, 39999, 39998])
            .collect();
        assert_eq!(ports, expected);
    }

    #[test]
    fn two_of_three_stun_timeout_still_emits_forward_window_after_settling() {
        let servers = servers();
        // First STUN timed out, slots 1 & 2 replied sequentially.
        let mut first_failed = Cohort::new();
        for server in &servers[..3] {
            first_failed.sent(*server);
        }
        assert!(first_failed.resolved(Some(0), None).is_empty());
        assert!(first_failed.resolved(Some(1), public(40001)).is_empty());
        let ports: Vec<u16> = first_failed
            .resolved(Some(2), public(40002))
            .iter()
            .map(|a| a.port())
            .collect();
        assert_eq!(
            ports,
            (40003..=40016).chain([40000, 39999]).collect::<Vec<_>>()
        );

        // Middle STUN timed out (consumed port 40001), slots 0 & 2 replied 40000 & 40002.
        let mut middle_failed = Cohort::new();
        for server in &servers[..3] {
            middle_failed.sent(*server);
        }
        assert!(middle_failed.resolved(Some(0), public(40000)).is_empty());
        assert!(middle_failed.resolved(Some(2), public(40002)).is_empty());
        let ports: Vec<u16> = middle_failed
            .resolved(Some(1), None)
            .iter()
            .map(|a| a.port())
            .collect();
        assert_eq!(
            ports,
            (40003..=40015)
                .chain([40001, 39999, 39998])
                .collect::<Vec<_>>()
        );

        // Last STUN timed out after template was stored on earlier replies; candidates() still finds template.
        let mut last_failed = Cohort::new();
        for server in &servers[..3] {
            last_failed.sent(*server);
        }
        let template = Candidate::server_reflexive(
            public(40000).unwrap(),
            SocketAddr::from(([192, 168, 1, 10], 50000)),
            "udp",
        )
        .unwrap();
        assert!(last_failed
            .candidates(Some(0), public(40000), Some(template))
            .unwrap()
            .is_empty());
        assert!(last_failed
            .candidates(Some(1), public(40001), None)
            .unwrap()
            .is_empty());
        let emitted = last_failed.candidates(Some(2), None, None).unwrap();
        assert_eq!(emitted.len(), 16);
        assert_eq!(
            emitted.iter().map(|c| c.addr().port()).collect::<Vec<_>>(),
            (40002..=40015).chain([39999, 39998]).collect::<Vec<_>>()
        );

        // Two timeouts or identical EIM ports must emit nothing.
        let mut two_failed = Cohort::new();
        for server in &servers[..3] {
            two_failed.sent(*server);
        }
        assert!(two_failed.resolved(Some(0), None).is_empty());
        assert!(two_failed.resolved(Some(1), None).is_empty());
        assert!(two_failed.resolved(Some(2), public(40002)).is_empty());

        let mut eim = Cohort::new();
        for server in &servers[..3] {
            eim.sent(*server);
        }
        assert!(eim.resolved(Some(0), public(40000)).is_empty());
        assert!(eim.resolved(Some(1), public(40000)).is_empty());
        assert!(eim.resolved(Some(2), None).is_empty());
    }

    #[test]
    fn wrap_around_stays_within_valid_ephemeral_range() {
        let servers = servers();
        let mut up_wrap = Cohort::new();
        for server in &servers[..3] {
            up_wrap.sent(*server);
        }
        assert!(up_wrap.resolved(Some(0), public(65534)).is_empty());
        assert!(up_wrap.resolved(Some(1), public(65535)).is_empty());
        let ports: Vec<u16> = up_wrap
            .resolved(Some(2), public(1024))
            .iter()
            .map(|a| a.port())
            .collect();
        assert_eq!(
            ports,
            (1025..=1038).chain([65533, 65532]).collect::<Vec<_>>()
        );
        assert!(ports.iter().all(|&p| p >= LOWEST_PORT));

        let mut down_wrap = Cohort::new();
        for server in &servers[..3] {
            down_wrap.sent(*server);
        }
        assert!(down_wrap.resolved(Some(0), public(1025)).is_empty());
        assert!(down_wrap.resolved(Some(1), public(1024)).is_empty());
        let ports: Vec<u16> = down_wrap
            .resolved(Some(2), public(65535))
            .iter()
            .map(|a| a.port())
            .collect();
        assert_eq!(
            ports,
            (65521..=65534)
                .rev()
                .chain([1026, 1027])
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn tight_pba_emits_stratified_ports_and_rejects_wide_random() {
        let servers = servers();
        let mut pba = Cohort::new();
        for server in &servers[..3] {
            pba.sent(*server);
        }
        assert!(pba.resolved(Some(0), public(40050)).is_empty());
        assert!(pba.resolved(Some(1), public(40010)).is_empty());
        let targets = pba.resolved(Some(2), public(40180));
        let ports: Vec<u16> = targets.iter().map(|a| a.port()).collect();
        assert_eq!(ports.len(), 16);
        let unique: HashSet<u16> = ports.iter().copied().collect();
        assert_eq!(unique.len(), 16);
        assert!(ports
            .iter()
            .all(|&p| (40010..=40180).contains(&p) && ![40050, 40010, 40180].contains(&p)));
        // Stratified: covers both lower and upper halves within first 4 candidates.
        assert!(ports[..4].iter().any(|&p| p < 40095) && ports[..4].iter().any(|&p| p >= 40095));

        // Wide random (> 256 span) must not emit.
        let mut random = Cohort::new();
        for server in &servers[..3] {
            random.sent(*server);
        }
        assert!(random.resolved(Some(0), public(15000)).is_empty());
        assert!(random.resolved(Some(1), public(42000)).is_empty());
        assert!(random.resolved(Some(2), public(61000)).is_empty());
    }
}
