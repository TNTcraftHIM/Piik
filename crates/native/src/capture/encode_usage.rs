/*
 * Copyright (c) 2020 The WebRTC project authors. All Rights Reserved.
 * BSD-3-Clause; provenance, LICENSE, PATENTS and AUTHORS are owned by
 * native/third_party/webrtc-adaptation/.
 * Semantic port of the default SendProcessingUsage1 and OveruseFrameDetector
 * at 3710345e71ad3a7c1f4ed4efef152fd4fc24869a. No field-trial estimator2,
 * task queue, codec, resource manager or source restriction implementation.
 */
use super::ActualEncoderExecution;
use std::collections::VecDeque;

const MIN_SAMPLES: u64 = 120;
const OBSERVATION_US: i64 = 1_000_000;
const FRAME_TIMEOUT_US: i64 = 1_500_000;
const INITIAL_CHECKS: u64 = 3;
const HIGH_CHECKS: u32 = 2;
const STANDARD_RAMPUP_MS: i64 = 40_000;
const QUICK_RAMPUP_MS: i64 = 10_000;
const MAX_RAMPUP_MS: i64 = 240_000;

/// The owner supplies due checks; these are the unchanged upstream deadlines.
pub const FIRST_CHECK_US: i64 = 100_000;
pub const CHECK_INTERVAL_US: i64 = 5_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum UsageSignal {
    Overuse,
    Underuse,
}

#[derive(Clone, Copy)]
struct Thresholds {
    low: i32,
    high: i32,
}
impl Thresholds {
    fn for_execution(execution: ActualEncoderExecution) -> Self {
        // WebRTC's resource manager allows more in-flight work for pipelined hardware.
        match execution {
            ActualEncoderExecution::Hardware => Self { low: 150, high: 200 },
            ActualEncoderExecution::Software => Self { low: 42, high: 85 },
        }
    }
    fn midpoint(self) -> f32 {
        (self.low + self.high) as f32 / 2.0
    }
}

struct Filter {
    alpha: f32,
    value: f32,
}
impl Filter {
    fn apply(&mut self, exponent: f32, sample: f32) {
        // ExpFilter uses the original alpha directly for an exponent of one.
        let alpha = if exponent == 1.0 {
            self.alpha
        } else {
            self.alpha.powf(exponent)
        };
        self.value = alpha * self.value + (1.0 - alpha) * sample;
    }
}

struct FrameTiming {
    id: i64,
    started_us: i64,
    completed_us: Option<i64>,
}

struct ProcessingUsage {
    thresholds: Thresholds,
    pending: VecDeque<FrameTiming>,
    count: u64,
    last_processed_start_us: Option<i64>,
    last_completed_us: Option<i64>,
    max_sample_diff_ms: f32,
    processing_ms: Filter,
    frame_diff_ms: Filter,
}
impl ProcessingUsage {
    fn new(thresholds: Thresholds) -> Self {
        Self {
            thresholds,
            pending: VecDeque::new(),
            count: 0,
            last_processed_start_us: None,
            last_completed_us: None,
            max_sample_diff_ms: (1000.0 / 30.0) * 1.35,
            processing_ms: Filter {
                alpha: 0.995,
                value: thresholds.midpoint() * 40.0 / 100.0,
            },
            frame_diff_ms: Filter {
                alpha: 0.998,
                value: 40.0,
            },
        }
    }
    fn capture_interval(&mut self, now_us: i64, previous_start_us: Option<i64>) {
        if let Some(previous) = previous_start_us {
            let sample_ms = (1e-3_f64 * (now_us - previous) as f64) as f32;
            let exponent = (sample_ms / (1000.0_f32 / 30.0)).min(7.0);
            self.frame_diff_ms.apply(exponent, sample_ms);
        }
    }
    fn completed(&mut self, id: Option<i64>, now_us: i64) -> Option<i32> {
        if let Some(frame) = id.and_then(|id| self.pending.iter_mut().find(|frame| frame.id == id)) {
            frame.completed_us = Some(now_us);
            self.last_completed_us = Some(now_us);
        }
        let mut duration = None;
        // Match the one-second asynchronous/layer observation window. Missing
        // completions expire without inventing a duration or a healthy sample.
        while self
            .pending
            .front()
            .is_some_and(|frame| now_us - frame.started_us >= OBSERVATION_US)
        {
            let frame = self.pending.pop_front().unwrap();
            if let Some(completed) = frame.completed_us {
                let duration_us = (completed - frame.started_us) as i32;
                duration = Some(duration_us);
                if let Some(previous) = self.last_processed_start_us {
                    self.count += 1;
                    // C++ AddSample takes int64 milliseconds, truncating the
                    // double conversion before calculating the filter exponent.
                    let delta_ms = (1e-3_f64 * (frame.started_us - previous) as f64) as i64;
                    let exponent = (delta_ms as f32 / (1000.0_f32 / 30.0)).min(7.0);
                    let processing_ms = (1e-3_f64 * f64::from(duration_us)) as f32;
                    self.processing_ms.apply(exponent, processing_ms);
                }
                self.last_processed_start_us = Some(frame.started_us);
            }
        }
        duration
    }
    fn percent(&self) -> i32 {
        if self.count < MIN_SAMPLES {
            return (self.thresholds.midpoint() + 0.5) as i32;
        }
        let frame_diff = self
            .frame_diff_ms
            .value
            .max(1.0)
            .min(self.max_sample_diff_ms);
        (100.0 * self.processing_ms.value / frame_diff + 0.5) as i32
    }
}

/// One encoder's processing detector. All inputs use the same monotonic
/// wall-clock microseconds; source PTS is not processing time. No work is spawned.
/// Starts/finishes correspond only to work actually admitted to the encoder.
pub(super) struct EncodeUsage {
    usage: ProcessingUsage,
    percent: Option<i32>,
    process_count: u64,
    // (admission time, source id). The Linux frame-owned path has strictly
    // increasing source PTS, which orders admissions in the same microsecond.
    last_started: Option<(i64, Option<i64>)>,
    retired_through: Option<(i64, Option<i64>)>,
    pixels: u32,
    target_fps: u32,
    last_overuse_ms: i64,
    checks_above_threshold: u32,
    overuse_detections: u32,
    last_rampup_ms: i64,
    quick_rampup: bool,
    rampup_delay_ms: i64,
}
impl EncodeUsage {
    pub fn new(execution: ActualEncoderExecution, target_fps: u32) -> Self {
        let mut result = Self {
            usage: ProcessingUsage::new(Thresholds::for_execution(execution)),
            percent: None,
            process_count: 0,
            last_started: None,
            retired_through: None,
            pixels: 0,
            target_fps: 30,
            last_overuse_ms: -1,
            checks_above_threshold: 0,
            overuse_detections: 0,
            last_rampup_ms: -1,
            quick_rampup: false,
            rampup_delay_ms: STANDARD_RAMPUP_MS,
        };
        result.target_frame_rate(target_fps);
        result
    }
    pub fn target_frame_rate(&mut self, fps: u32) {
        self.target_fps = fps.min(30);
        // Upstream intentionally divides integers here (30fps gives33ms).
        self.usage.max_sample_diff_ms = (1000 / self.target_fps.max(7)) as f32 * 1.35;
    }
    pub fn started(&mut self, id: i64, pixels: u32, now_us: i64) {
        self.admitted(Some(id), pixels, now_us);
        self.usage.pending.push_back(FrameTiming {
            id,
            started_us: now_us,
            completed_us: None,
        });
    }

    pub(super) fn resets_on_admission(&self, pixels: u32, now_us: i64) -> bool {
        // Synchronous encode time is busy work, not an idle input gap.
        pixels != self.pixels
            || self
                .last_started.map(|(time, _)| time)
                .max(self.usage.last_completed_us)
                .is_some_and(|last| now_us - last > FRAME_TIMEOUT_US)
    }

    /// Record every admission. A codec that owns each frame's timing keeps
    /// its start until output and does not allocate an uncompleted entry here.
    pub fn admitted(&mut self, id: Option<i64>, pixels: u32, now_us: i64) {
        if self.resets_on_admission(pixels, now_us) {
            self.pixels = pixels;
            self.usage = ProcessingUsage::new(self.usage.thresholds);
            self.retired_through = self.retired_through.max(self.last_started);
            self.last_started = None;
            self.process_count = 0;
            self.percent = None;
            // Geometry/gap resets samples and initial checks, but preserves
            // target cadence and resource ramp-up history, exactly as ResetAll.
            self.target_frame_rate(self.target_fps);
        }
        self.usage.capture_interval(now_us, self.last_started.map(|(time, _)| time));
        // An admission without PTS advances cadence but has no matchable ID.
        // Preserve ordering against identified admissions within this clock tick.
        self.last_started = Some((now_us, id.or_else(|| self.last_started.and_then(|(_, id)| id))));
    }
    /// Default Usage1 ignores explicit duration and capture timestamp. Pairing
    /// the real admission/completion is essential; those extra arguments are
    /// omitted here rather than pretending they can correct delayed observations.
    pub fn completed(&mut self, id: i64, now_us: i64) {
        self.finish_output(Some(id), now_us);
    }
    fn finish_output(&mut self, id: Option<i64>, now_us: i64) {
        if self.usage.completed(id, now_us).is_some() {
            self.percent = Some(self.usage.percent());
        }
    }

    /// Each output advances the same window, even when its input is unknown.
    /// The codec supplies the observed start for a matched input; repeated
    /// layer outputs replace its last-send time until the window consumes it.
    #[cfg(any(target_os = "linux", test))]
    pub fn paired_output(&mut self, id: Option<i64>, started_us: Option<i64>, now_us: i64) {
        if let Some((id, start)) = id.zip(started_us) {
            let key = (start, Some(id));
            if Some(key) > self.retired_through {
                let pending = &mut self.usage.pending;
                let at = pending.partition_point(|f| (f.started_us, Some(f.id)) < key);
                if pending.get(at).is_none_or(|f| f.id != id) {
                    pending.insert(at, FrameTiming { id, started_us: start, completed_us: None });
                }
            }
        }
        // Match first. A first completion after a long silence can itself be
        // older than the window, provided no earlier output already retired it.
        self.finish_output(id, now_us);
        self.retired_through = self.retired_through.max(Some((now_us - OBSERVATION_US, Some(i64::MAX))));
    }

    #[cfg(any(windows, target_os = "linux", test))]
    pub fn discard_incomplete(&mut self) {
        self.usage.pending.retain(|frame| frame.completed_us.is_some());
        self.retired_through = self.retired_through.max(self.last_started);
    }

    /// Called on a due check by the existing owner. This is the algorithm body,
    /// not a second timer. Replaying checks preserves their actual event order.
    pub fn check(&mut self, now_us: i64) -> Option<UsageSignal> {
        self.process_count += 1;
        if self.process_count <= INITIAL_CHECKS {
            return None;
        }
        let usage = self.percent?;
        let now_ms = now_us / 1000;
        if usage >= self.usage.thresholds.high {
            self.checks_above_threshold += 1;
        } else {
            self.checks_above_threshold = 0;
        }
        if self.checks_above_threshold >= HIGH_CHECKS {
            if self.last_rampup_ms > self.last_overuse_ms {
                if now_ms - self.last_rampup_ms < STANDARD_RAMPUP_MS || self.overuse_detections > 4
                {
                    self.rampup_delay_ms = (self.rampup_delay_ms * 2).min(MAX_RAMPUP_MS);
                } else {
                    self.rampup_delay_ms = STANDARD_RAMPUP_MS;
                }
            }
            self.last_overuse_ms = now_ms;
            self.quick_rampup = false;
            self.checks_above_threshold = 0;
            self.overuse_detections += 1;
            Some(UsageSignal::Overuse)
        } else {
            let delay = if self.quick_rampup {
                QUICK_RAMPUP_MS
            } else {
                self.rampup_delay_ms
            };
            if now_ms < self.last_rampup_ms + delay || usage >= self.usage.thresholds.low {
                return None;
            }
            self.last_rampup_ms = now_ms;
            self.quick_rampup = true;
            Some(UsageSignal::Underuse)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_owned_timing_matches_eager_observations_after_every_event() {
        enum Event { Start(i64, u32), Output(i64, Option<i64>), Discard, Check }
        let mut events = vec![
            (0, Event::Start(0, 100)),
            // Match before eviction, including the first completion after 1s.
            (1_200_000, Event::Output(0, Some(0))),
            (1_200_000, Event::Start(1, 100)),
            (1_200_000, Event::Start(2, 100)),
            (1_200_000, Event::Output(2, Some(1_200_000))),
            (1_200_000, Event::Discard),
            (1_200_000, Event::Start(3, 100)),
            (1_200_001, Event::Output(1, Some(1_200_000))),
            (1_200_002, Event::Output(2, Some(1_200_000))),
            (1_200_002, Event::Output(2, None)),
            (1_200_003, Event::Output(3, Some(1_200_000))),
            (1_210_000, Event::Start(4, 100)),
            (1_210_001, Event::Start(5, 200)),
            (1_220_000, Event::Output(4, Some(1_210_000))),
            (2_210_001, Event::Output(-1, None)),
            (2_220_000, Event::Output(5, Some(1_210_001))),
        ];
        // Dropped inputs, overlapping completions in a different order from
        // admission, repeat layer outputs, and regular upstream due checks.
        for n in 0..3_200 {
            let start = 4_000_000 + n * 33_000;
            let id = n + 6;
            events.push((start, Event::Start(id, 200)));
            if n % 7 != 0 {
                let finish = start + if n < 1_800 { 150_000 } else { 5_000 }
                    + if n % 3 == 0 { 110_000 } else { 0 };
                events.push((finish, Event::Output(id, Some(start))));
                if n % 5 == 0 {
                    events.push((finish + 10_000, Event::Output(id, Some(start))));
                }
            }
        }
        for check in 0..24 {
            events.push((100_000 + check * CHECK_INTERVAL_US, Event::Check));
        }
        events.sort_by_key(|event| event.0);
        let mut eager = EncodeUsage::new(ActualEncoderExecution::Hardware, 30);
        let mut paired = EncodeUsage::new(ActualEncoderExecution::Hardware, 30);
        for (at, event) in events {
            match event {
                Event::Start(id, pixels) => {
                    eager.started(id, pixels, at);
                    paired.admitted(Some(id), pixels, at);
                }
                Event::Output(id, start) => {
                    eager.completed(id, at);
                    paired.paired_output((id >= 0).then_some(id), start, at);
                }
                Event::Discard => {
                    eager.discard_incomplete();
                    paired.discard_incomplete();
                }
                Event::Check => assert_eq!(eager.check(at), paired.check(at)),
            }
            let a = &eager.usage;
            let b = &paired.usage;
            assert_eq!(a.count, b.count);
            assert_eq!(a.frame_diff_ms.value.to_bits(), b.frame_diff_ms.value.to_bits());
            assert_eq!(a.processing_ms.value.to_bits(), b.processing_ms.value.to_bits());
            assert_eq!(a.last_completed_us, b.last_completed_us);
            assert_eq!(a.last_processed_start_us, b.last_processed_start_us);
            assert_eq!(eager.percent, paired.percent);
            assert!(b.pending.iter().all(|f| f.completed_us.is_some()));
        }
        assert!(paired.usage.count > MIN_SAMPLES);
        let mut drops = EncodeUsage::new(ActualEncoderExecution::Hardware, 30);
        for id in 0..100_000 {
            drops.admitted((id % 2 == 0).then_some(id), 200, id * 33_000);
        }
        assert!(drops.usage.pending.is_empty());
        assert_eq!(drops.usage.count, 0);
    }
    #[test]
    fn slow_successes_match_the_upstream_overuse_and_recovery_trace() {
        // Fixed actual-SDK reference at this file's pin: 100ms work/33ms input,
        // followed by 5ms work at60s. Overlap is intentional; source PTS unused.
        let mut events = Vec::new();
        for id in 0..2_800i64 {
            let start = id * 33_000;
            let finish = start + if start < 60_000_000 { 100_000 } else { 5_000 };
            events.push((start, 0, id));
            events.push((finish, 1, id));
        }
        for check in 0..19 {
            events.push((100_000 + check * 5_000_000, 2, 0));
        }
        events.sort_unstable();
        let mut detector = EncodeUsage::new(ActualEncoderExecution::Software, 30);
        let mut signals = Vec::new();
        for (at, event, id) in events {
            let now = 1_000_000 + at;
            match event {
                0 => detector.started(id, 230_400, now),
                1 => detector.completed(id, now),
                _ => {
                    if let Some(signal) = detector.check(now) {
                        signals.push((at, signal));
                    }
                }
            }
        }
        assert_eq!(signals.first(), Some(&(20_100_000, UsageSignal::Overuse)));
        assert_eq!(
            signals
                .iter()
                .find(|(_, signal)| *signal == UsageSignal::Underuse),
            Some(&(80_100_000, UsageSignal::Underuse))
        );
    }

    #[test]
    fn incomplete_work_is_not_a_success_and_reset_discards_pending_samples() {
        let mut detector = EncodeUsage::new(ActualEncoderExecution::Software, 30);
        detector.started(1, 230_400, 1_000_000);
        detector.completed(999, 2_100_000);
        assert_eq!(detector.percent, None);
        assert!(detector.usage.pending.is_empty());
        detector.started(2, 230_400, 2_200_000);
        detector.started(3, 57_600, 2_300_000);
        detector.completed(2, 2_400_000);
        assert_eq!(detector.percent, None);
        assert_eq!(detector.usage.pending.len(), 1);
        assert_eq!(detector.usage.pending.front().unwrap().id, 3);
        // No spawned work or borrowed callbacks: normal Rust Drop owns retirement.
    }

    #[test]
    fn a_downstream_wait_discards_only_incomplete_hardware_timings() {
        // Distinct MFT timestamps can have the same low 32 bits.
        let [a, b, c, d] = [1, 1 + (1i64 << 32), 2, 3];
        for waited in [false, true] {
            let mut detector = EncodeUsage::new(ActualEncoderExecution::Hardware, 30);
            detector.started(a, 230_400, 0);
            detector.started(b, 230_400, 10_000);
            detector.started(c, 230_400, 20_000);
            detector.completed(a, 25_000);

            if waited {
                // The observer resumes at 125ms. The completions for B and C
                // could have been ready at any time while the reader held A.
                detector.discard_incomplete();
            }
            detector.completed(b, if waited { 126_000 } else { 35_000 });
            detector.completed(c, if waited { 130_000 } else { 45_000 });
            detector.started(d, 230_400, 140_000);
            detector.completed(d, 155_000);

            // Age observations separately to inspect the estimator's actual samples.
            assert_eq!(detector.usage.completed(None, 1_000_000), Some(25_000));
            let overlap = (!waited).then_some(25_000);
            assert_eq!(detector.usage.completed(None, 1_010_000), overlap);
            assert_eq!(detector.usage.completed(None, 1_020_000), overlap);
            assert_eq!(detector.usage.completed(None, 1_140_000), Some(15_000));
        }
    }

    #[test]
    fn hardware_usage_bootstrap_and_geometry_reset_use_the_hardware_midpoint() {
        let mut detector = EncodeUsage::new(ActualEncoderExecution::Hardware, 30);
        for (id, pixels, now) in [(1, 230_400, 1_000_000), (2, 57_600, 2_100_000)] {
            detector.started(id, pixels, now);
            detector.completed(id, now + 1_000_000);
            assert_eq!(detector.percent, Some(175));
            assert_eq!(detector.usage.processing_ms.value, 70.0);
        }
    }

    #[test]
    fn same_processing_usage_has_different_meaning_for_pipelined_hardware() {
        let mut software = EncodeUsage::new(ActualEncoderExecution::Software, 30);
        let mut hardware = EncodeUsage::new(ActualEncoderExecution::Hardware, 30);
        for detector in [&mut software, &mut hardware] {
            detector.process_count = INITIAL_CHECKS;
            detector.percent = Some(120);
        }
        assert_eq!(software.check(40_000_000), None);
        assert_eq!(software.check(45_000_000), Some(UsageSignal::Overuse));
        assert_eq!(hardware.check(40_000_000), Some(UsageSignal::Underuse));
        hardware.percent = Some(200);
        assert_eq!(hardware.check(45_000_000), None);
        assert_eq!(hardware.check(50_000_000), Some(UsageSignal::Overuse));
    }

    #[test]
    fn long_synchronous_encodes_preserve_samples_until_real_idle() {
        let mut detector = EncodeUsage::new(ActualEncoderExecution::Software, 60);
        let mut next_check = FIRST_CHECK_US;
        let mut signals = Vec::new();
        let mut check_due = |detector: &mut EncodeUsage, now| {
            if now >= next_check {
                next_check = now + CHECK_INTERVAL_US;
                if let Some(signal) = detector.check(now) {
                    signals.push(signal);
                }
            }
        };
        let mut now = 1_000_000;
        // A ready source feeds the synchronous worker immediately after each
        // slow encode. Only successful encoder work supplies usage samples.
        for id in 0..=130 {
            check_due(&mut detector, now);
            detector.started(id, 1920 * 1080, now);
            now += 2_000_000;
            check_due(&mut detector, now);
            detector.completed(id, now);
            if id < MIN_SAMPLES as i64 {
                let usage = detector.percent.unwrap();
                assert_eq!(usage, 64);
            }
            now += 1_000;
        }
        assert!(signals.contains(&UsageSignal::Overuse));
        assert!(!signals.contains(&UsageSignal::Underuse));

        // A genuine idle interval still resets the observations. A completion
        // from absent work must not hide that gap.
        now += FRAME_TIMEOUT_US;
        detector.completed(i64::MAX, now - 1);
        detector.started(131, 1920 * 1080, now);
        assert_eq!(detector.percent, None);
        assert_eq!(detector.usage.count, 0);
    }
}
