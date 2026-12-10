/*
 * Copyright (c) 2011, 2013, 2014, 2015, 2018, 2019, 2020 The WebRTC project authors.
 * All Rights Reserved.
 *
 * Rust semantic port of QualityScaler, VideoStreamAdapter and the default
 * BalancedDegradationSettings at 3710345e71ad3a7c1f4ed4efef152fd4fc24869a,
 * and of the quality limitation reason and its durations in SendStatisticsProxy,
 * RateTracker and QualityLimitationReasonTracker at
 * 8991c9a3c51f4dff78f3d5dfb1946e2c22691a01, which counts dropped frames.
 * Sources, scope and BSD licensing: native/third_party/webrtc-adaptation/.
 */
use super::encode_usage::UsageSignal;
use super::{DegradationPreference as Mode, Settings, VideoCodec as Codec};

const MIN_PIXELS: u32 = 320 * 180;
const SAMPLE_WINDOW: usize = 150;
const MIN_SAMPLES: usize = 60;
const SAMPLE_PERIOD_MS: u64 = 2_000;
const DROP_PERCENT_THRESHOLD: u32 = 60;
const UNLIMITED: u32 = i32::MAX as u32;
// SendStatisticsProxy's frame rate trackers: 100 ms buckets over one second.
const RATE_BUCKET_MS: u64 = 100;
const RATE_BUCKETS: usize = 10;
// kIsBandwidthLimitedFrameDropThreshold, in percent of that second's frames.
const BANDWIDTH_DROP_PERCENT: u64 = 20;

// Exact BalancedDegradationSettings::DefaultConfigs, not Piik quality tiers.
// Codec-specific QP/FPS and bitrate overrides are unset in those defaults.
const BALANCED: [(u32, u32, Option<i32>); 3] = [
    (320 * 240, 7, None),
    (480 * 360, 10, Some(1)),
    (640 * 480, 15, Some(1)),
];

fn balanced_min_fps(pixels: u32) -> u32 {
    BALANCED
        .iter()
        .find(|row| pixels <= row.0)
        .map_or(UNLIMITED, |row| row.1)
}

fn balanced_max_fps(pixels: u32) -> u32 {
    BALANCED
        .windows(2)
        .find(|rows| pixels <= rows[0].0)
        .map_or(UNLIMITED, |rows| rows[1].1)
}

fn balanced_min_fps_diff(pixels: u32) -> Option<i32> {
    BALANCED
        .iter()
        .find(|row| pixels <= row.0)
        .and_then(|row| row.2)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum QpUsage {
    InsufficientSamples,
    Normal,
    High,
    Low,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Input {
    /// Actual per-encoding input dimensions after applying the source restriction.
    pub pixels: u32,
    /// Actual input cadence after source adaptation, before media-optimization drops.
    /// Zero represents initially unknown cadence. Never substitute a decoder hint.
    pub fps: u32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Restrictions {
    pub max_pixels: Option<u32>,
    pub target_pixels: Option<u32>,
    pub max_fps: Option<u32>,
}

impl Restrictions {
    /// Source format FPS is a nominal hint; only an explicit request is a cap.
    pub fn frame_rate_limit(self, requested_max: Option<u32>) -> Option<u32> {
        match (requested_max, self.max_fps) {
            (Some(requested), Some(limit)) => Some(requested.min(limit)),
            (requested, limit) => requested.or(limit),
        }
    }

    /// `settings` already fits the natural source and requested spatial ceiling.
    pub fn apply(self, settings: Settings, requested_max: Option<u32>) -> Settings {
        let pixels = u64::from(settings.width) * u64::from(settings.height);
        let wanted = self
            .target_pixels
            .or(self.max_pixels)
            .map(u64::from)
            .unwrap_or(pixels);
        let scale = (wanted as f64 / pixels as f64).sqrt().min(1.0);
        Settings {
            width: ((settings.width as f64 * scale) as u32 & !1).max(2),
            height: ((settings.height as f64 * scale) as u32 & !1).max(2),
            // This remains the codec's nominal rate. Source admission uses
            // frame_rate_limit separately, including caps above this hint.
            fps: self
                .frame_rate_limit(requested_max)
                .map_or(settings.fps, |cap| settings.fps.min(cap)),
            ..settings
        }
    }
}

#[cfg(test)]
#[path = "adaptation_tests.rs"]
mod tests;

struct QpSmoother {
    alpha: f32,
    last_sample_ms: u64,
    filtered: Option<f32>,
}

impl QpSmoother {
    fn new(alpha: f32) -> Self {
        Self {
            alpha,
            last_sample_ms: 0,
            filtered: None,
        }
    }

    fn add(&mut self, qp: i32, time_sent_us: u64) {
        let now_ms = time_sent_us / 1_000;
        let sample = qp as f32;
        self.filtered = Some(match self.filtered {
            None => sample,
            Some(filtered) => {
                let exponent = (now_ms - self.last_sample_ms) as f32;
                let alpha = if exponent == 1.0 {
                    self.alpha
                } else {
                    self.alpha.powf(exponent)
                };
                alpha * filtered + (1.0 - alpha) * sample
            }
        });
        self.last_sample_ms = now_ms;
    }

    fn average(&self) -> Option<i32> {
        self.filtered.map(|value| value as i32)
    }

    fn reset(&mut self) {
        self.filtered = None;
    }
}

struct DropWindow {
    samples: [u8; SAMPLE_WINDOW],
    count: usize,
    cursor: usize,
    sum: u32,
}

impl DropWindow {
    fn new() -> Self {
        Self {
            samples: [0; SAMPLE_WINDOW],
            count: 0,
            cursor: 0,
            sum: 0,
        }
    }

    fn add(&mut self, sample: u8) {
        self.sum -= u32::from(self.samples[self.cursor]);
        self.samples[self.cursor] = sample;
        self.sum += u32::from(sample);
        self.cursor = (self.cursor + 1) % SAMPLE_WINDOW;
        self.count = (self.count + 1).min(SAMPLE_WINDOW);
    }

    fn reset(&mut self) {
        *self = Self::new();
    }
}

#[derive(Clone, Copy, Default)]
struct Adaptation {
    restrictions: Restrictions,
    resolution_adaptations: u32,
    fps_adaptations: u32,
}

impl Adaptation {
    fn reduced(&self) -> bool {
        self.resolution_adaptations > 0 || self.fps_adaptations > 0
    }
}

#[derive(Default)]
struct ProcessingRestriction {
    adaptation: Adaptation,
    awaiting_size: Option<(bool, u32)>,
}

/// Milliseconds an encoding has spent under each quality limitation reason since its policy
/// began, as a Browser's sender gives them in `qualityLimitationDurations`. They only grow:
/// a reader subtracts two readings to learn what held the picture between them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct LimitationDurations {
    pub none: u64,
    pub bandwidth: u64,
    pub cpu: u64,
}

impl LimitationDurations {
    /// The time this record has counted, from its policy's start through its last tick: each
    /// millisecond of it is under exactly one reason.
    pub fn counted(&self) -> u64 {
        self.none + self.bandwidth + self.cpu
    }
}

/// One encoder tick's diagnostics and the start of its current processing restriction,
/// measured on the same clock as the durations.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct LimitationObservation {
    pub durations: LimitationDurations,
    pub processing_since: Option<u64>,
}

/// One reading of an encoding's record, and which of the encoding's encoders kept it. An
/// encoder that replaces another begins its own record, so a reader subtracts only the
/// readings of one encoder.
#[cfg_attr(not(feature = "capture"), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct LimitationReading {
    pub encoder: u64,
    pub observation: LimitationObservation,
}

/// Identifies one record writer across replacement encodings and supervised child restarts.
#[cfg(any(feature = "capture", test))]
pub(super) fn next_encoder_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LimitationReason {
    None,
    Bandwidth,
    Cpu,
}

/// SendStatisticsProxy::UpdateAdaptationStats for one stream, with its frame rate trackers
/// and QualityLimitationReasonTracker. Upstream finds the reason at each frame and this at
/// each tick, where the worker has its clock.
struct Limitation {
    /// Frames encoded and dropped in each bucket of the last second; `newest` numbers the latest.
    frames: [(u32, u32); RATE_BUCKETS + 1],
    newest: u64,
    reason: LimitationReason,
    /// Up to when the durations hold the time under the reason in force.
    accounted_ms: u64,
    observation: LimitationObservation,
}

impl Limitation {
    fn new(start_ms: u64) -> Self {
        Self {
            frames: [(0, 0); RATE_BUCKETS + 1],
            newest: start_ms / RATE_BUCKET_MS,
            reason: LimitationReason::None,
            accounted_ms: start_ms,
            observation: LimitationObservation::default(),
        }
    }

    fn count(&mut self, dropped: bool) {
        let frames = &mut self.frames[(self.newest % self.frames.len() as u64) as usize];
        if dropped {
            frames.1 += 1;
        } else {
            frames.0 += 1;
        }
    }

    /// The time since the last tick passed under the reason found then. Bandwidth comes
    /// before processing where both hold, because upstream reports one reason.
    fn advance(&mut self, now_ms: u64, quality_reduced: bool, processing_reduced: bool) {
        let elapsed = now_ms.saturating_sub(self.accounted_ms);
        self.accounted_ms += elapsed;
        match self.reason {
            LimitationReason::None => self.observation.durations.none += elapsed,
            LimitationReason::Bandwidth => self.observation.durations.bandwidth += elapsed,
            LimitationReason::Cpu => self.observation.durations.cpu += elapsed,
        }
        if processing_reduced {
            let counted = self.observation.durations.counted();
            self.observation.processing_since.get_or_insert(counted);
        } else {
            self.observation.processing_since = None;
        }
        let buckets = self.frames.len() as u64;
        let newest = (now_ms / RATE_BUCKET_MS).max(self.newest);
        for expired in 1..=(newest - self.newest).min(buckets) {
            self.frames[((self.newest + expired) % buckets) as usize] = (0, 0);
        }
        self.newest = newest;
        let (encoded, dropped) = self.frames.iter().fold((0, 0), |sum, frames| {
            (sum.0 + u64::from(frames.0), sum.1 + u64::from(frames.1))
        });
        let starved = dropped > 0 && dropped * 100 >= (encoded + dropped) * BANDWIDTH_DROP_PERCENT;
        self.reason = if quality_reduced || starved {
            LimitationReason::Bandwidth
        } else if processing_reduced {
            LimitationReason::Cpu
        } else {
            LimitationReason::None
        };
    }
}

/// One policy belongs to one encoding with trusted codec QP when present.
/// The QP resource requires supported thresholds and resolution scaling;
/// detail keeps its existing FrameDropper. In every mode the policy also says what holds
/// the picture down, as upstream's sender statistics do. Retire the policy with its worker.
/// Calls are serialized by the worker; all timestamps share a monotonic epoch.
pub(super) struct QualityPolicy {
    qp_thresholds: Option<(i32, i32)>,
    mode: Mode,
    qp_high: QpSmoother,
    qp_low: QpSmoother,
    drops: DropWindow,
    fast_rampup: bool,
    next_check_ms: u64,
    adaptation: Adaptation,
    // Like upstream, the wait is directional: reversing an adaptation is allowed.
    awaiting_size: Option<(bool, u32)>,
    processing: Option<ProcessingRestriction>,
    limitation: Limitation,
}

impl QualityPolicy {
    pub fn new(codec: Codec, mode: Mode, start_ms: u64) -> Self {
        let qp_thresholds = if mode == Mode::MaintainResolution {
            None
        } else {
            match codec {
                Codec::Vp8 => Some((29, 95)),
                Codec::H264 => Some((24, 37)),
                #[cfg(feature = "capture")]
                Codec::Av1 | Codec::Hevc { .. } => None,
            }
        };
        Self {
            qp_thresholds,
            mode,
            qp_high: QpSmoother::new(0.9995),
            qp_low: QpSmoother::new(0.9999),
            drops: DropWindow::new(),
            fast_rampup: true,
            next_check_ms: start_ms + SAMPLE_PERIOD_MS,
            adaptation: Adaptation::default(),
            awaiting_size: None,
            processing: None,
            limitation: Limitation::new(start_ms),
        }
    }

    /// Matches QualityScalerResource::OnEncodeCompleted: unavailable QP does
    /// not create a sample or reuse the preceding frame's QP. VP8 uses its
    /// internal 0..127 quantizer; H264 uses the 0..51 slice-QP scale.
    pub fn report_encoded(&mut self, qp: Option<i32>, time_sent_us: u64) {
        self.limitation.count(false);
        let Some(qp) = qp.filter(|qp| *qp >= 0) else {
            return;
        };
        if self.qp_thresholds.is_none() {
            return;
        }
        self.drops.add(0);
        self.qp_high.add(qp, time_sent_us);
        self.qp_low.add(qp, time_sent_us);
    }

    pub fn report_drop(&mut self) {
        self.limitation.count(true);
        self.report_unconfirmed_drop();
    }

    /// An empty encoder result still supplies the scaler with its usual drop sample.
    pub fn report_unconfirmed_drop(&mut self) {
        if self.qp_thresholds.is_none() {
            return;
        }
        // The pinned non-iOS default sets use_all_drop_reasons=true.
        self.drops.add(100);
    }

    /// What has held this encoding's picture down, through its last tick.
    pub fn limitation(&self) -> LimitationObservation {
        self.limitation.observation
    }

    pub fn restrictions(&self) -> Restrictions {
        let quality = self.adaptation.restrictions;
        let Some(processing) = &self.processing else {
            return quality;
        };
        let processing = processing.adaptation.restrictions;
        let minimum = |a: Option<u32>, b: Option<u32>| match (a, b) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        Restrictions {
            max_pixels: minimum(quality.max_pixels, processing.max_pixels),
            target_pixels: minimum(
                quality.target_pixels.or(quality.max_pixels),
                processing.target_pixels.or(processing.max_pixels),
            ),
            max_fps: minimum(quality.max_fps, processing.max_fps),
        }
    }

    // The caller owns the detector; this owner alone publishes restrictions.
    pub fn report_processing(&mut self, usage: UsageSignal, input: Input) {
        if matches!(usage, UsageSignal::Underuse) && self.processing.is_none() {
            return;
        }
        let state = self
            .processing
            .get_or_insert_with(ProcessingRestriction::default);
        Self::adapt(
            self.mode,
            match usage {
                UsageSignal::Overuse => QpUsage::High,
                UsageSignal::Underuse => QpUsage::Low,
            },
            input,
            &mut state.adaptation,
            &mut state.awaiting_size,
        );
        if !state.adaptation.reduced() {
            self.processing = None;
        }
    }

    #[cfg(any(target_os = "android", target_os = "macos", test))]
    pub fn clear_processing(&mut self, now_ms: u64) {
        self.processing = None;
        self.limitation.advance(now_ms, self.adaptation.reduced(), false);
    }

    /// Perform one due check, then schedule relative to this call's time, as a
    /// delayed TaskQueue callback would. No catch-up checks are synthesized.
    /// The worker applies the resulting restriction before its next input; pass the
    /// actual applied input size on later ticks, not the requested target size.
    pub fn tick(&mut self, now_ms: u64, input: Input) {
        self.limitation.advance(
            now_ms,
            self.adaptation.reduced(),
            self.processing
                .as_ref()
                .is_some_and(|processing| processing.adaptation.reduced()),
        );
        let Some(thresholds) = self.qp_thresholds else {
            return;
        };
        if now_ms < self.next_check_ms {
            return;
        }
        let usage = self.check_qp(thresholds);
        match usage {
            QpUsage::High | QpUsage::Low => {
                if usage == QpUsage::High {
                    self.fast_rampup = false;
                }
                Self::adapt(
                    self.mode,
                    usage,
                    input,
                    &mut self.adaptation,
                    &mut self.awaiting_size,
                );
                // Upstream clears after reporting usage even if adaptation is blocked.
                self.drops.reset();
                self.qp_high.reset();
                self.qp_low.reset();
            }
            _ => {}
        };
        let delay = if self.fast_rampup {
            SAMPLE_PERIOD_MS
        } else if usage == QpUsage::InsufficientSamples {
            SAMPLE_PERIOD_MS / 2
        } else {
            SAMPLE_PERIOD_MS * 5 / 2
        };
        self.next_check_ms = now_ms + delay;
    }

    fn check_qp(&self, (low_threshold, high_threshold): (i32, i32)) -> QpUsage {
        if self.drops.count < MIN_SAMPLES {
            return QpUsage::InsufficientSamples;
        }
        if self.drops.sum / self.drops.count as u32 >= DROP_PERCENT_THRESHOLD {
            return QpUsage::High;
        }
        if let (Some(high), Some(low)) = (self.qp_high.average(), self.qp_low.average()) {
            if high > high_threshold {
                return QpUsage::High;
            }
            if low <= low_threshold {
                return QpUsage::Low;
            }
        }
        QpUsage::Normal
    }

    fn adapt(
        mode: Mode,
        usage: QpUsage,
        input: Input,
        adaptation: &mut Adaptation,
        awaiting_size: &mut Option<(bool, u32)>,
    ) {
        // VideoStreamAdapter::HasSufficientInputForAdaptation.
        if mode == Mode::MaintainResolution && input.fps < 2 {
            return;
        }
        let increasing = usage == QpUsage::Low;
        if let Some((awaiting_increase, previous_pixels)) =
            (*awaiting_size).filter(|_| mode == Mode::MaintainFramerate)
        {
            if increasing == awaiting_increase
                && if increasing {
                    input.pixels <= previous_pixels
                } else {
                    input.pixels >= previous_pixels
                }
            {
                return;
            }
        }

        let step = if increasing {
            Self::up(mode, input, *adaptation)
        } else {
            Self::down(mode, input, *adaptation).and_then(|next| {
                // AdaptIfFpsDiffInsufficient retries once from the proposed state.
                // If the second step fails, upstream discards the first proposal.
                if mode == Mode::Balanced
                    && next.fps_adaptations > adaptation.fps_adaptations
                    && input.fps > 0
                    && balanced_min_fps_diff(input.pixels).is_some_and(|minimum| {
                        i64::from(input.fps) - i64::from(next.restrictions.max_fps.unwrap())
                            < i64::from(minimum)
                    })
                {
                    Self::down(mode, input, next)
                } else {
                    Some(next)
                }
            })
        };
        let Some(next) = step else {
            return;
        };
        let old_pixels = adaptation.restrictions.max_pixels.unwrap_or(UNLIMITED);
        let new_pixels = next.restrictions.max_pixels.unwrap_or(UNLIMITED);
        *awaiting_size = match new_pixels.cmp(&old_pixels) {
            std::cmp::Ordering::Greater => Some((true, input.pixels)),
            std::cmp::Ordering::Less => Some((false, input.pixels)),
            std::cmp::Ordering::Equal => None,
        };
        *adaptation = next;
    }

    fn down(
        mode: Mode,
        input: Input,
        mut state: Adaptation,
    ) -> Option<Adaptation> {
        if mode == Mode::MaintainResolution {
            let wanted = (input.fps * 2 / 3).max(2);
            if wanted >= state.restrictions.max_fps.unwrap_or(UNLIMITED) {
                return None;
            }
            state.restrictions.max_fps = Some(wanted);
            state.fps_adaptations += 1;
            return Some(state);
        }
        if mode == Mode::Balanced {
            let wanted = balanced_min_fps(input.pixels);
            if wanted < state.restrictions.max_fps.unwrap_or(UNLIMITED) {
                state.restrictions.max_fps = Some(wanted.max(2));
                state.fps_adaptations += 1;
                return Some(state);
            }
        }
        let target = input.pixels * 3 / 5;
        if target >= state.restrictions.max_pixels.unwrap_or(UNLIMITED) || target < MIN_PIXELS {
            return None;
        }
        state.restrictions.max_pixels = Some(target);
        state.restrictions.target_pixels = None;
        state.resolution_adaptations += 1;
        Some(state)
    }

    fn up(mode: Mode, input: Input, mut state: Adaptation) -> Option<Adaptation> {
        if mode == Mode::MaintainResolution {
            let wanted = if state.fps_adaptations == 1 {
                UNLIMITED
            } else {
                input.fps * 3 / 2
            };
            if wanted <= state.restrictions.max_fps.unwrap_or(UNLIMITED) {
                return None;
            }
            state.restrictions.max_fps = (wanted != UNLIMITED).then_some(wanted);
            state.fps_adaptations -= 1;
            return Some(state);
        }
        if mode == Mode::Balanced {
            let mut wanted = balanced_max_fps(input.pixels);
            // Upstream preserves one up step per prior down step when the next
            // FPS setting is unlimited but several FPS adaptations remain.
            if wanted == UNLIMITED && state.fps_adaptations > 1 {
                wanted -= state.fps_adaptations;
            }
            if wanted > state.restrictions.max_fps.unwrap_or(UNLIMITED) {
                if state.fps_adaptations == 1 {
                    wanted = UNLIMITED;
                }
                state.restrictions.max_fps = (wanted != UNLIMITED).then_some(wanted);
                state.fps_adaptations -= 1;
                return Some(state);
            }
        }
        let (max_pixels, target_pixels) = if state.resolution_adaptations == 1 {
            (None, None)
        } else {
            let target = input.pixels * 5 / 3;
            (Some(target * 12 / 5), Some(target))
        };
        if max_pixels.unwrap_or(UNLIMITED) <= state.restrictions.max_pixels.unwrap_or(UNLIMITED) {
            return None;
        }
        state.restrictions.max_pixels = max_pixels;
        state.restrictions.target_pixels = target_pixels;
        state.resolution_adaptations -= 1;
        Some(state)
    }
}
