//! Latest SDK measurements, scoped by the current Native session and flow leases.
use serde::Serialize;
use uuid::Uuid;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeConnectionMetrics {
    pub session_id: Uuid,
    pub binding_id: Uuid,
    pub connections: Vec<PeerConnectionMetrics>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerConnectionMetrics {
    pub pair_id: Uuid,
    pub connection_id: Uuid,
    pub peer_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relayed: Option<bool>,
    pub sample_timestamp_ms: Option<f64>,
    pub age_ms: Option<f64>,
    pub rtt_ms: Option<f64>,
    pub bwe_bps: Option<f64>,
    pub streams: Vec<NativeStreamMetric>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStreamMetric {
    pub flow_id: Uuid,
    pub publication_id: Uuid,
    pub selected: bool,
    pub direction: &'static str,
    pub media: &'static str,
    #[serde(flatten)]
    pub counters: StreamCounters,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct VideoOutput {
    pub frames: u64,
    pub dimensions: Option<(u32, u32)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoder: Option<crate::capture::EncoderImplementation>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamCounters {
    // Egress counters belong to an Output, even when its negotiated MID is reused.
    // SDK ingress counters accumulate across the MID's received SSRCs.
    pub output_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_output: Option<VideoOutput>,
    pub mid: String,
    pub rid: Option<String>,
    pub codec: Option<String>,
    // SDK sample time relative to this physical connection, not Browser performance time.
    pub sample_timestamp_ms: f64,
    pub age_ms: f64,
    pub bytes: u64,
    pub packets: u64,
    pub send_bps: Option<u64>,
    pub rtt_ms: Option<f64>,
    pub loss_fraction: Option<f32>,
    pub jitter_ms: Option<f64>,
}

#[derive(Clone, Copy)]
pub(super) struct SendRate {
    pub from: std::time::Instant,
    pub through: std::time::Instant,
    pub bps: u64,
}

impl SendRate {
    pub fn between(
        previous: (std::time::Instant, u64),
        current: (std::time::Instant, u64),
    ) -> Option<Self> {
        let bytes = current.1.checked_sub(previous.1)?;
        let elapsed = current.0.checked_duration_since(previous.0)?.as_nanos();
        let bps = u128::from(bytes)
            .saturating_mul(8_000_000_000)
            .checked_div(elapsed)?;
        Some(Self {
            from: previous.0,
            through: current.0,
            bps: bps.min(u128::from(u64::MAX)) as u64,
        })
    }

    pub fn within(self, window: Self) -> bool {
        self.from == window.from && self.through == window.through
    }
}

pub(super) struct TransportSendRates {
    pub path: piik_core::forwarding::PathRate,
    pub path_since: std::time::Instant,
    pub window: Option<SendRate>,
    pub outputs: std::collections::HashMap<Uuid, u64>,
    pub observed_video: std::collections::HashSet<Uuid>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn rates_require_monotonic_counters_and_the_same_physical_window() {
        let start = Instant::now();
        let half = start + Duration::from_millis(500);
        let end = half + Duration::from_millis(500);
        let path = SendRate::between((start, 100), (half, 1_100)).unwrap();
        assert_eq!(path.bps, 16_000);
        assert!(SendRate::between((start, 1_100), (half, 100)).is_none());
        assert!(SendRate::between((half, 100), (half, 200)).is_none());
        let quiet = SendRate::between((start, 100), (half, 100)).unwrap();
        assert_eq!(quiet.bps, 0);
        assert!(quiet.within(path));
        let next = SendRate::between((half, 100), (end, 200)).unwrap();
        assert!(!next.within(path));
    }
}
