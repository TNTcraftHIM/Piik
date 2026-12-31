/// Select original capture timestamps (100 ns units); never retimestamp frames.
pub(super) struct Cadence {
    interval: i64,
    next: Option<i64>,
}
impl Cadence {
    pub fn new(fps: u32) -> Self {
        Self {
            interval: 10_000_000 / fps as i64,
            next: None,
        }
    }
    pub fn set_fps(&mut self, fps: u32) {
        let interval = 10_000_000 / fps as i64;
        if self.interval != interval {
            self.interval = interval;
            self.next = None;
        }
    }
    // The capture or encoder worker owns the picture. Give a newer frame one
    // interval to replace them, then spend the next turn on this frame once.
    #[cfg(any(test, all(feature = "capture", any(windows, target_os = "android"))))]
    pub fn admit_latest(&mut self, qpc: i64, now: std::time::Instant, wake: &mut Option<std::time::Instant>) -> bool {
        if self.accept(qpc) {
            *wake = None;
            return true;
        }
        let due = wake.get_or_insert_with(|| now + std::time::Duration::from_nanos(self.interval as u64 * 100));
        if now < *due {
            return false;
        }
        *wake = None;
        self.accept(self.next.unwrap())
    }

    pub fn accept(&mut self, timestamp: i64) -> bool {
        // Accumulate deadlines rather than measuring from the last selected frame.
        // The half-period phase and idle reset follow libwebrtc's cadence policy:
        // https://webrtc.googlesource.com/src/+/59947d28711f9ecec460e7ae83a769be5bd70794/common_video/framerate_controller.cc
        let next = self.next.get_or_insert(timestamp - self.interval / 2);
        if timestamp.abs_diff(*next) >= 2 * self.interval as u64 {
            *next = timestamp - self.interval / 2;
        }
        if timestamp < *next {
            return false;
        }
        *next += self.interval;
        true
    }
}

// Encoder admission only: after its Cadence, before FrameDropper/MFT input.
// Dropped inputs count; repeated static-IDR requests do not call observe().
#[cfg(feature = "capture")]
#[derive(Default)]
pub(super) struct AdmissionRate {
    buckets: std::collections::VecDeque<AdmissionBucket>,
    samples: usize,
    pub fps: Option<f32>,
}

#[cfg(feature = "capture")]
struct AdmissionBucket {
    first: i64,
    samples: usize,
}

#[cfg(feature = "capture")]
impl AdmissionRate {
    pub fn observe(&mut self, qpc: i64) -> Option<f32> {
        const TICKS_PER_MS: i64 = 10_000;
        const TICKS_PER_SECOND: i64 = 1_000 * TICKS_PER_MS;

        // Group counts per millisecond as in WebRTC RateStatistics, while
        // keeping exact source timestamps for the observed interval.
        // https://webrtc.googlesource.com/src/+/59947d28711f9ecec460e7ae83a769be5bd70794/rtc_base/rate_statistics.cc
        let bucket = self
            .buckets
            .back_mut()
            .filter(|bucket| bucket.first.div_euclid(TICKS_PER_MS) == qpc.div_euclid(TICKS_PER_MS));
        if let Some(bucket) = bucket {
            bucket.samples += 1;
        } else {
            self.buckets.push_back(AdmissionBucket {
                first: qpc,
                samples: 1,
            });
        }
        self.samples += 1;

        // Keep a crossing interval only when the window has no complete
        // interval of its own (for example, a sparse slide show).
        let cutoff = qpc - TICKS_PER_SECOND;
        while self.buckets.len() > 2 && self.buckets.front().unwrap().first < cutoff
        {
            self.samples -= self.buckets.pop_front().unwrap().samples;
        }
        let elapsed = qpc - self.buckets.front().unwrap().first;
        self.fps = (elapsed > 0)
            .then(|| (self.samples - 1) as f32 * TICKS_PER_SECOND as f32 / elapsed as f32);
        self.fps
    }
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "capture")]
    use super::AdmissionRate;
    use super::Cadence;

    #[cfg(feature = "capture")]
    #[test]
    fn admission_rate_rolls_past_second_boundaries_without_reset_noise() {
        let mut rate = AdmissionRate::default();
        for frame in (28..240).filter(|&frame| frame != 89) {
            let measured = rate.observe(frame * 10_000_000 / 60);
            if frame == 28 {
                assert_eq!(measured, None);
            } else {
                let measured = measured.unwrap();
                assert!(
                    (58.0..=60.001).contains(&measured),
                    "frame {frame}: {measured}"
                );
                if frame == 29 || frame >= 150 {
                    assert!((measured - 60.0).abs() < 0.001);
                }
            }
        }
    }

    #[cfg(feature = "capture")]
    #[test]
    fn resumed_motion_uses_the_first_complete_interval_in_the_window() {
        for pause in [10_000_001, 20_000_000, 100_000_000, 700_000_000] {
            let mut rate = AdmissionRate::default();
            for frame in 0..=120 {
                rate.observe(frame * 10_000_000 / 60);
            }
            let resume = 20_000_000 + pause;
            assert!(rate.observe(resume).unwrap() <= 1.0);
            for frame in 1..=120 {
                let fps = rate.observe(resume + frame * 10_000_000 / 60).unwrap();
                assert_eq!(fps.round(), 60.0);
            }
        }
    }

    #[cfg(feature = "capture")]
    #[test]
    fn admission_rate_measures_sparse_sources() {
        for (interval, expected) in [(2_000_000, 5.0), (5_000_000, 2.0), (20_000_000, 0.5)] {
            let mut rate = AdmissionRate::default();
            assert_eq!(rate.observe(0), None);
            for frame in 1..10 {
                assert_eq!(rate.observe(frame * interval), Some(expected));
            }
        }
    }

    #[cfg(feature = "capture")]
    #[test]
    fn admission_rate_counts_all_samples_in_a_millisecond_bucket() {
        let mut rate = AdmissionRate::default();
        assert_eq!(rate.observe(0), None);
        assert_eq!(rate.fps, None);
        for timestamp in 1..100 {
            rate.observe(timestamp);
        }
        assert_eq!(rate.buckets.len(), 1);
        assert_eq!(rate.observe(10_000_000), Some(100.0));
        assert_eq!(rate.observe(20_000_000), Some(1.0));
    }

    #[test]
    fn twenty_input_frames_per_second_produce_fifteen() {
        let mut cadence = Cadence::new(15);
        let kept = (0..200)
            .filter(|frame| cadence.accept(frame * 500_000))
            .count();
        assert_eq!(kept, 150);

        // Idle capture resumes immediately, without accumulating a catch-up burst.
        let resumed = 200_000_000;
        assert!(cadence.accept(resumed));
        assert!(!cadence.accept(resumed + 1));
        assert!(cadence.accept(resumed + 500_000));
    }

    #[test]
    fn sixty_to_thirty_keeps_rate_under_submillisecond_jitter() {
        let mut cadence = Cadence::new(30);
        let kept = (0..600)
            .map(|frame| 10_000_000 + frame * 10_000_000 / 60 + (frame % 3 - 1) * 1_000)
            .filter(|timestamp| cadence.accept(*timestamp))
            .count();
        assert!((300..=301).contains(&kept), "kept {kept} of 600 frames");
    }

    #[test]
    fn profile_changes_select_from_the_same_capture_clock() {
        let mut cadence = Cadence::new(15);
        let mut last = None;
        for (second, fps) in [15, 60, 30].into_iter().enumerate() {
            cadence.set_fps(fps);
            let mut count = 0;
            for frame in 0..60 {
                let timestamp = 10_000_000 + (second as i64 * 60 + frame) * 10_000_000 / 60;
                cadence.set_fps(fps); // Re-reading an unchanged setting keeps its phase.
                if cadence.accept(timestamp) {
                    assert!(last.is_none_or(|last| timestamp > last));
                    last = Some(timestamp);
                    count += 1;
                }
            }
            assert!(
                (fps..=fps + 1).contains(&count),
                "kept {count} at {fps} FPS"
            );
        }
    }
}

#[cfg(test)]
#[test]
fn a_quiet_capture_uses_one_turn_without_changing_its_timestamp() {
    use std::time::{Duration, Instant};
    let mut cadence = Cadence::new(30);
    let mut wake = None;
    let now = Instant::now();
    assert!(cadence.admit_latest(0, now, &mut wake));
    assert!(!cadence.admit_latest(80_000, now, &mut wake));
    let due = wake.unwrap();
    assert!(!cadence.admit_latest(80_000, now + Duration::from_millis(10), &mut wake));
    assert_eq!(wake, Some(due));
    assert!(cadence.admit_latest(80_000, due, &mut wake));
    assert!(wake.is_none());
    assert!(!cadence.accept(340_000));
    assert!(cadence.accept(510_000));
}

#[cfg(test)]
#[test]
fn projection_wait_uses_one_deadline_and_keeps_the_latest_input() {
    use std::time::{Duration, Instant};
    let now = Instant::now();
    let mut cadence = Cadence::new(125);
    let mut wake = None;
    for tick in 0..4 {
        let pts = tick * 10_000_000 / 144;
        assert!(cadence.admit_latest(pts, now + Duration::from_nanos(pts as u64 * 100), &mut wake));
    }
    let pts = 4 * 10_000_000 / 144;
    let at = now + Duration::from_nanos(pts as u64 * 100);
    assert!(!cadence.admit_latest(pts, at, &mut wake));
    let due = at + Duration::from_millis(8);
    assert_eq!(wake, Some(due));
    assert!(!cadence.admit_latest(pts + 1, due - Duration::from_nanos(1), &mut wake));
    assert_eq!(wake, Some(due));
    assert!(cadence.admit_latest(pts + 1, due, &mut wake));
    assert_eq!(wake, None);
}
