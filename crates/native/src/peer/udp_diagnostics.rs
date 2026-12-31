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
}
#[derive(Debug, Default)]
pub(super) struct TurnSendDrops {
    pub permission_capacity: u64,
    pub service_udp_backpressure: u64,
    pub service_stream_capacity: u64,
}

impl std::fmt::Display for UdpSendFailures {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "classification=[active_path,other_candidate,no_active_path] ipv4={:?} ipv6={:?} note=counts_are_send_attempts",
            self.ipv4, self.ipv6
        )
    }
}

impl UdpSendFailures {
    /// Report the first or changed cause in this bucket's existing summary window.
    pub fn record(
        &mut self,
        source: SocketAddr,
        destination: SocketAddr,
        error: &std::io::Error,
        selected: Option<(SocketAddr, SocketAddr)>,
    ) -> Option<Level> {
        let bucket = match selected {
            Some(path) if path == (source, destination) => 0,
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
            log::log!(target: "piik.rtc", window.summary_level(), "UDP send failures: pair={} {window}",
                pair.map(|id| id.to_string()).unwrap_or_else(|| "local-input".into()));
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
        let selected = Some((source, destination));
        let error = std::io::Error::from_raw_os_error(10051);
        let mut failures = UdpSendFailures::default();
        for index in 0..32 {
            assert_eq!(
                failures.record(source, destination, &error, selected),
                (index == 0).then_some(Level::Warn)
            );
        }
        let changed = std::io::Error::from_raw_os_error(10065);
        assert_eq!(failures.record(source, destination, &changed, selected), Some(Level::Warn));
        assert_eq!(failures.record(source, destination, &changed, selected), None);
        // A probe can share the selected local socket while targeting another candidate.
        let other = "192.0.2.13:31003".parse().unwrap();
        let local6 = "[2001:db8::11]:31001".parse().unwrap();
        let remote6 = "[2001:db8::12]:31002".parse().unwrap();
        assert_eq!(failures.record(source, other, &error, selected), Some(Level::Info));
        assert_eq!(failures.record(local6, remote6, &error, None), Some(Level::Info));
        let window = failures.take().unwrap();
        assert_eq!(window.summary_level(), Level::Warn);
        assert_eq!(window.ipv4[0].count, 34);
        assert_eq!(window.ipv4[1].count, 1);
        assert_eq!(window.ipv4[2].count, 0);
        assert_eq!(window.ipv6[2].count, 1);
        assert_eq!(window.ipv4[0].last_os_error, Some(10065));
        assert!(failures.take().is_none());
        assert_eq!(failures.record(source, other, &error, selected), Some(Level::Info));
        assert_eq!(failures.record(local6, remote6, &error, None), Some(Level::Info));
        let probes = failures.take().unwrap();
        assert_eq!(probes.ipv6[2].count, 1);
        assert_eq!(probes.summary_level(), Level::Info);
        for kind in [
            std::io::ErrorKind::NetworkUnreachable,
            std::io::ErrorKind::ConnectionReset,
        ] {
            let error = std::io::Error::from(kind);
            assert_eq!(failures.record(source, destination, &error, selected), Some(Level::Warn));
            assert_eq!(failures.record(source, destination, &error, selected), None);
        }
        let kinds = failures.take().unwrap();
        assert_eq!(kinds.ipv4[0].count, 4);
        assert_eq!(kinds.ipv4[0].last_os_error, None);
        assert_eq!(
            kinds.ipv4[0].last_error_kind,
            Some(std::io::ErrorKind::ConnectionReset)
        );
        assert_eq!(failures.record(source, destination, &error, selected), Some(Level::Warn));
        assert_eq!(failures.record(source, destination, &error, selected), None);
        assert_eq!(failures.take().unwrap().ipv4[0].count, 2);
        let local = "192.0.2.21:31001".parse().unwrap();
        let remote = "192.0.2.22:31002".parse().unwrap();
        let next = Some((local, remote));
        assert_eq!(failures.record(local, remote, &error, next), Some(Level::Warn));
        assert_eq!(failures.record(local, remote, &error, next), None);
        assert_eq!(failures.record(local, remote, &error, None), Some(Level::Info));
        assert_eq!(failures.record(local, remote, &error, None), None);
        let next_window = failures.take().unwrap();
        assert_eq!(next_window.ipv4[0].count, 2);
        assert_eq!(next_window.ipv4[2].count, 2);
        let next = Some((local6, remote6));
        assert_eq!(failures.record(local6, remote6, &error, next), Some(Level::Warn));
        assert_eq!(failures.take().unwrap().summary_level(), Level::Warn);
        let text = window.to_string();
        assert!(text.contains("classification=[active_path,other_candidate,no_active_path]"));
        assert!(text.contains("note=counts_are_send_attempts"));
        assert!(text.contains("10051"));
        assert!(!text.contains("192.0.2") && !text.contains("2001:db8") && !text.contains("31001"));
    }
}
