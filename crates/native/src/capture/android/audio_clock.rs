// AudioRecord delivers blocks of 960 frames at 48 kHz.
const BLOCK_NS: i64 = 20_000_000;
const DEVICE_WINDOW_NS: u64 = 2_000_000_000;

#[derive(Default)]
pub(super) struct BlockClock {
    // Expected read time and first sample time of the previous block.
    last: Option<(i64, i64)>,
}

impl BlockClock {
    pub(super) fn first(&mut self, now: i64, end: i64, stamp: Option<(i64, i64)>) -> i64 {
        let measured = stamp.and_then(|(frame, nanos)| {
            let offset = i128::from(end) - 960 - i128::from(frame);
            let first = i128::from(nanos) + offset * 1_000_000_000 / 48_000;
            i64::try_from(first).ok()
        });
        // The first sample of a completed read cannot be in the future.
        let mut expected = now;
        let first = measured
            .filter(|&t| t <= now && t.abs_diff(now) < DEVICE_WINDOW_NS)
            .filter(|&t| self.last.is_none_or(|(_, last)| t > last))
            .unwrap_or_else(|| {
                let estimate = now.saturating_sub(BLOCK_NS);
                // Keep established capture latency while measuring the total
                // slip since the last device report, including shorter stalls.
                if let Some((read, last)) = self.last {
                    let next = read.saturating_add(BLOCK_NS);
                    let projected = last.saturating_add(BLOCK_NS).min(now);
                    if now.saturating_sub(next) <= 100_000_000
                        && projected.abs_diff(now) < DEVICE_WINDOW_NS
                    {
                        expected = next.min(now);
                        return projected;
                    }
                }
                estimate
            });
        self.last = Some((expected, first));
        first
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_stamp_jitter_rollback_and_recovery() {
        let mut clock = BlockClock::default();
        assert_eq!(clock.first(20_000_000, 960, None), 0);
        assert_eq!(
            clock.first(45_000_000, 1920, Some((1920, 42_000_000))),
            22_000_000
        );
        assert_eq!(clock.first(70_000_000, 2880, None), 42_000_000);
        assert_eq!(
            clock.first(80_000_000, 3840, Some((3840, 30_000_000))),
            62_000_000
        );
        assert_eq!(
            clock.first(100_000_000, 4800, Some((4800, 101_000_000))),
            81_000_000
        );
        assert_eq!(clock.first(500_000_000, 5760, None), 480_000_000);
    }

    #[test]
    fn raw_time_is_checked_before_projection() {
        let now = 4_000_000_000;
        for sign in [-1, 1] {
            let inside = now + sign * 1_999_999_999;
            assert_eq!(
                BlockClock::default().first(now, 960, Some((0, inside))),
                if sign < 0 { inside } else { now - BLOCK_NS }
            );
            let edge = now + sign * 2_000_000_000;
            assert_eq!(
                BlockClock::default().first(now, 960, Some((0, edge))),
                now - BLOCK_NS
            );
        }
        for stamp in [(0, i64::MAX), (0, i64::MIN), (i64::MAX, 0), (i64::MIN, 0)] {
            assert_eq!(
                BlockClock::default().first(now, 960, Some(stamp)),
                now - BLOCK_NS
            );
        }
    }

    #[test]
    fn missing_after_valid_offset_keeps_sample_cadence() {
        let mut clock = BlockClock::default();
        let now = 5_000_000_000;
        let first = now - 100_000_000;
        assert_eq!(clock.first(now, 960, Some((0, first))), first);
        for i in 1..=100 {
            let jitter = if i % 2 == 0 { 5_000_000 } else { -5_000_000 };
            assert_eq!(
                clock.first(now + i * BLOCK_NS + jitter, (i + 1) * 960, None),
                first + i * BLOCK_NS
            );
        }
    }

    #[test]
    fn isolated_future_stamp_and_varying_delay_preserve_cadence() {
        let mut clock = BlockClock::default();
        let start = 5_000_000_000;
        for (i, lag) in [-1000, 20, 60, 60, 20, 60, 60, 20].into_iter().enumerate() {
            let now = start + i as i64 * BLOCK_NS;
            let end = (i as i64 + 1) * 960;
            let stamp = (end, now + BLOCK_NS - lag * 1_000_000);
            assert_eq!(clock.first(now, end, Some(stamp)), now - BLOCK_NS);
        }
    }

    #[test]
    fn draining_buffered_blocks_cannot_project_past_the_device_window() {
        let mut clock = BlockClock::default();
        let now = 5_000_000_000;
        let mut last = now - BLOCK_NS;
        for i in 1..=300 {
            let read = now + i * 1_000_000;
            let first = clock.first(read, i * 960, None);
            assert!((last..=read).contains(&first));
            last = first;
        }
    }

    #[test]
    fn a_missing_stamp_preserves_established_device_latency() {
        let mut clock = BlockClock::default();
        for i in 0..60 {
            let now = 5_000_000_000 + i * BLOCK_NS;
            let end = (i + 1) * 960;
            let first = now - 320_000_000;
            let stamp = (i != 10).then_some((end, first + BLOCK_NS));
            assert_eq!(clock.first(now, end, stamp), first);
        }
    }

    #[test]
    fn multiple_short_stalls_do_not_accumulate_during_missing_reports() {
        let mut clock = BlockClock::default();
        let start = 5_000_000_000;
        assert_eq!(clock.first(start, 960, Some((960, start))), start - BLOCK_NS);
        for i in 1..=20 {
            let now = start + i * 80_000_000;
            let first = clock.first(now, (i + 1) * 960, None);
            assert!(now - first <= BLOCK_NS + 100_000_000);
        }
    }
}
