//! Bounded UDP failure summaries on the existing SDK observation cadence.
use super::*;
use log::Level;

#[derive(Clone, Copy, Debug, Default)]
struct FailureCount {
    count: u64,
    last_os_error: Option<i32>,
    last_error_kind: Option<std::io::ErrorKind>,
}

#[derive(Debug, Default)]
pub(super) struct UdpSendFailures {
    pub turn: TurnSendDrops,
    // Each family has selected / other / unknown buckets, never addresses or route IDs.
    ipv4: [FailureCount; 3],
    ipv6: [FailureCount; 3],
    selected_snapshot_max_age_ms: Option<u64>,
}
#[derive(Debug, Default)]
pub(super) struct TurnSendDrops {
    pub permission_capacity: u64,
    pub service_udp_backpressure: u64,
    pub service_stream_capacity: u64,
}

impl UdpSendFailures {
    /// Report the first or changed cause in this bucket's existing summary window.
    pub fn record(
        &mut self,
        source: SocketAddr,
        destination: SocketAddr,
        error: &std::io::Error,
        stats: Option<&PeerStats>,
    ) -> Option<Level> {
        let bucket = match stats.and_then(|stats| stats.selected_candidate_pair.as_ref()) {
            Some(pair) if pair.local.addr == source && pair.remote.addr == destination => 0,
            Some(_) => 1,
            None => 2,
        };
        let family = if source.is_ipv4() {
            &mut self.ipv4
        } else {
            &mut self.ipv6
        };
        let failure = &mut family[bucket];
        let report = failure.count == 0
            || failure.last_os_error != error.raw_os_error()
            || failure.last_error_kind != Some(error.kind());
        failure.count += 1;
        failure.last_os_error = error.raw_os_error();
        failure.last_error_kind = Some(error.kind());
        if let Some(stats) = stats {
            let age = stats.timestamp.elapsed().as_millis() as u64;
            self.selected_snapshot_max_age_ms =
                Some(self.selected_snapshot_max_age_ms.unwrap_or(0).max(age));
        }
        // Without a selected pair the failed send is not evidence that the active path failed.
        report.then_some(if bucket == 0 { Level::Warn } else { Level::Info })
    }
    fn summary_level(&self) -> Level {
        if self.ipv4[0].count != 0 || self.ipv6[0].count != 0 {
            Level::Warn
        } else {
            Level::Info
        }
    }
    pub fn flush(&mut self, pair: Option<Uuid>) {
        let turn = std::mem::take(&mut self.turn);
        if turn.permission_capacity != 0 || turn.service_udp_backpressure != 0 || turn.service_stream_capacity != 0 {
            log::warn!(target: "piik.rtc", "TURN local send drops: pair={} permission_capacity={} service_udp_backpressure={} service_stream_capacity={}", pair.map(|id| id.to_string()).unwrap_or_else(|| "local-input".into()), turn.permission_capacity, turn.service_udp_backpressure, turn.service_stream_capacity);
        }
        if let Some(window) = self.take() {
            log::log!(target: "piik.rtc", window.summary_level(), "UDP send failures: pair={} match_order=[selected,other,unknown] ipv4={:?} ipv6={:?} selected_snapshot_max_age_ms={:?}", pair.map(|id| id.to_string()).unwrap_or_else(|| "local-input".into()), window.ipv4, window.ipv6, window.selected_snapshot_max_age_ms);
        }
    }
    fn take(&mut self) -> Option<Self> {
        self.ipv4
            .iter()
            .chain(&self.ipv6)
            .any(|failure| failure.count != 0)
            .then(|| std::mem::take(self))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summaries_distinguish_full_tuple_and_reset_without_addresses() {
        let source: SocketAddr = "192.0.2.11:31001".parse().unwrap();
        let destination: SocketAddr = "192.0.2.12:31002".parse().unwrap();
        let stats = PeerStats {
            peer_bytes_rx: 0,
            peer_bytes_tx: 0,
            bytes_rx: 0,
            bytes_tx: 0,
            timestamp: Instant::now(),
            bwe_tx: None,
            egress_loss_fraction: None,
            ingress_loss_fraction: None,
            rtt: None,
            selected_candidate_pair: Some(str0m::stats::CandidatePairStats {
                protocol: Protocol::Udp,
                local: str0m::stats::CandidateStats { addr: source },
                remote: str0m::stats::CandidateStats { addr: destination },
                current_round_trip_time: None,
                total_round_trip_time: Duration::ZERO,
                responses_received: 0,
            }),
        };
        let error = std::io::Error::from_raw_os_error(10051);
        let mut failures = UdpSendFailures::default();
        for index in 0..32 {
            assert_eq!(
                failures.record(source, destination, &error, Some(&stats)),
                (index == 0).then_some(Level::Warn)
            );
        }
        let changed = std::io::Error::from_raw_os_error(10065);
        assert_eq!(failures.record(source, destination, &changed, Some(&stats)), Some(Level::Warn));
        assert_eq!(failures.record(source, destination, &changed, Some(&stats)), None);
        // A probe can share the selected local socket while targeting another candidate.
        let other = "192.0.2.13:31003".parse().unwrap();
        let local6 = "[2001:db8::11]:31001".parse().unwrap();
        let remote6 = "[2001:db8::12]:31002".parse().unwrap();
        assert_eq!(failures.record(source, other, &error, Some(&stats)), Some(Level::Info));
        assert_eq!(failures.record(local6, remote6, &error, None), Some(Level::Info));
        let window = failures.take().unwrap();
        assert_eq!(window.summary_level(), Level::Warn);
        assert_eq!(window.ipv4[0].count, 34);
        assert_eq!(window.ipv4[1].count, 1);
        assert_eq!(window.ipv4[2].count, 0);
        assert_eq!(window.ipv6[2].count, 1);
        assert_eq!(window.ipv4[0].last_os_error, Some(10065));
        assert!(window.selected_snapshot_max_age_ms.is_some());
        assert!(failures.take().is_none());
        let mut unselected = stats.clone();
        unselected.selected_candidate_pair = None;
        assert_eq!(failures.record(source, other, &error, Some(&stats)), Some(Level::Info));
        assert_eq!(failures.record(local6, remote6, &error, Some(&unselected)), Some(Level::Info));
        let probes = failures.take().unwrap();
        assert_eq!(probes.ipv6[2].count, 1);
        assert_eq!(probes.summary_level(), Level::Info);
        for kind in [
            std::io::ErrorKind::NetworkUnreachable,
            std::io::ErrorKind::ConnectionReset,
        ] {
            let error = std::io::Error::from(kind);
            assert_eq!(failures.record(source, destination, &error, Some(&stats)), Some(Level::Warn));
            assert_eq!(failures.record(source, destination, &error, Some(&stats)), None);
        }
        let kinds = failures.take().unwrap();
        assert_eq!(kinds.ipv4[0].count, 4);
        assert_eq!(kinds.ipv4[0].last_os_error, None);
        assert_eq!(
            kinds.ipv4[0].last_error_kind,
            Some(std::io::ErrorKind::ConnectionReset)
        );
        assert_eq!(failures.record(source, destination, &error, Some(&stats)), Some(Level::Warn));
        assert_eq!(failures.record(source, destination, &error, Some(&stats)), None);
        assert_eq!(failures.take().unwrap().ipv4[0].count, 2);
        // PeerStats flushes before installing the next selected tuple.
        let mut next = stats.clone();
        let pair = next.selected_candidate_pair.as_mut().unwrap();
        pair.local.addr = "192.0.2.21:31001".parse().unwrap();
        pair.remote.addr = "192.0.2.22:31002".parse().unwrap();
        let (local, remote) = (pair.local.addr, pair.remote.addr);
        assert_eq!(failures.record(local, remote, &error, Some(&next)), Some(Level::Warn));
        assert_eq!(failures.record(local, remote, &error, Some(&next)), None);
        assert_eq!(failures.record(local, remote, &error, None), Some(Level::Info));
        assert_eq!(failures.record(local, remote, &error, None), None);
        let next_window = failures.take().unwrap();
        assert_eq!(next_window.ipv4[0].count, 2);
        assert_eq!(next_window.ipv4[2].count, 2);
        let pair = next.selected_candidate_pair.as_mut().unwrap();
        pair.local.addr = local6;
        pair.remote.addr = remote6;
        assert_eq!(failures.record(local6, remote6, &error, Some(&next)), Some(Level::Warn));
        assert_eq!(failures.take().unwrap().summary_level(), Level::Warn);
        let text = format!("{window:?}");
        assert!(!text.contains("192.0.2") && !text.contains("2001:db8") && !text.contains("31001"));
    }
}
