use super::cadence::Cadence;

/// The watch channel holds the latest image. Reading a frame early advances
/// only the wait cursor, not the input accounted to the rate and drop policy.
pub(super) struct EncoderCadence {
    cadence: Cadence,
    seen: Option<i64>,
    consumed: Option<i64>,
    wake: Option<std::time::Instant>,
}

impl EncoderCadence {
    pub fn new(fps: u32) -> Self {
        Self {
            cadence: Cadence::new(fps),
            seen: None,
            consumed: None,
            wake: None,
        }
    }

    pub async fn read<T, F: std::future::Future<Output = T>>(
        &self,
        keyframe: bool,
        receive: impl Fn(Option<i64>) -> F,
    ) -> T {
        if keyframe {
            return receive(None).await;
        }
        let Some(due) = self.wake else {
            return receive(self.seen).await;
        };
        match tokio::time::timeout_at(due.into(), receive(self.seen)).await {
            Ok(result) => result,
            Err(_) => receive(self.consumed).await,
        }
    }

    /// None defers the frame. An admitted frame is fresh unless an explicit
    /// key request reads the last consumed image again.
    pub fn admit(&mut self, nanos: i64, fps: u32, reset: bool, force: bool) -> Option<bool> {
        self.seen = Some(nanos);
        if reset {
            self.cadence = Cadence::new(fps);
        }
        if reset || !force {
            self.cadence.set_fps(fps);
            if !self.cadence.admit_latest(
                nanos / 100,
                tokio::time::Instant::now().into_std(),
                &mut self.wake,
            ) {
                return None;
            }
        }
        self.wake = None;
        let fresh = self.consumed.is_none_or(|last| nanos > last);
        self.consumed = Some(nanos);
        Some(fresh)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_new_image_wins_at_the_deadline_and_continuous_input_keeps_the_cap() {
        let mut encoder = EncoderCadence::new(30);
        assert_eq!(encoder.admit(0, 30, true, true), Some(true));
        assert_eq!(encoder.admit(8_000_000, 30, false, false), None);
        tokio::time::advance(std::time::Duration::from_millis(34)).await;
        let nanos = encoder
            .read(false, |_| std::future::ready(34_000_000))
            .await;
        assert_eq!(encoder.admit(nanos, 30, false, false), Some(true));
        assert!(encoder.wake.is_none());
        assert!(
            futures_util::poll!(std::pin::pin!(encoder.read(false, |after| {
                assert_eq!(after, Some(34_000_000));
                std::future::pending::<()>()
            })))
            .is_pending()
        );

        let mut encoder = EncoderCadence::new(30);
        let mut admitted = 0;
        for n in 0..120 {
            let nanos = n * 1_000_000_000_i64 / 120;
            if encoder.admit(nanos, 30, n == 0, false) == Some(true) {
                admitted += 1;
            }
            tokio::time::advance(std::time::Duration::from_nanos(1_000_000_000 / 120)).await;
        }
        assert!((30..=31).contains(&admitted));
    }

    #[tokio::test(start_paused = true)]
    async fn an_early_last_image_is_consumed_once_at_its_original_time() {
        let mut encoder = EncoderCadence::new(30);
        assert_eq!(encoder.admit(0, 30, true, true), Some(true));
        assert_eq!(encoder.admit(8_000_000, 30, false, false), None);
        let due = encoder.wake.unwrap();
        let receive = |after: Option<i64>| async move {
            if after == Some(8_000_000) {
                std::future::pending::<()>().await;
            }
            8_000_000
        };
        let nanos = encoder.read(false, receive).await;
        assert!(tokio::time::Instant::now().into_std() >= due);
        assert_eq!(nanos, 8_000_000);
        assert_eq!(encoder.admit(nanos, 30, false, false), Some(true));
        assert!(encoder.wake.is_none());
        assert!(futures_util::poll!(std::pin::pin!(encoder.read(false, receive))).is_pending());
        assert_eq!(encoder.read(true, receive).await, nanos);
        assert_eq!(encoder.admit(nanos, 30, false, true), Some(false));
    }

    #[tokio::test(start_paused = true)]
    async fn a_replacement_keeps_the_deadline_and_an_explicit_request_consumes_it_now() {
        let mut encoder = EncoderCadence::new(30);
        assert_eq!(encoder.admit(0, 30, true, true), Some(true));
        assert_eq!(encoder.admit(4_000_000, 30, false, false), None);
        let due = encoder.wake;
        tokio::time::advance(std::time::Duration::from_millis(5)).await;
        let latest = encoder.read(false, |_| std::future::ready(8_000_000)).await;
        assert_eq!(encoder.admit(latest, 30, false, false), None);
        assert_eq!(encoder.wake, due);
        let now = tokio::time::Instant::now();
        let forced = encoder
            .read(true, |after| {
                assert!(after.is_none());
                std::future::ready(latest)
            })
            .await;
        assert_eq!(tokio::time::Instant::now(), now);
        assert_eq!(encoder.admit(forced, 30, false, true), Some(true));
        assert!(encoder.wake.is_none());
        assert_eq!(encoder.admit(12_000_000, 30, false, false), None);
        assert_eq!(encoder.admit(13_000_000, 30, true, false), Some(true));
        assert!(encoder.wake.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_read_keeps_the_deadline_and_source_end_wins() {
        let mut encoder = EncoderCadence::new(30);
        assert_eq!(encoder.admit(0, 30, true, true), Some(true));
        assert_eq!(encoder.admit(8_000_000, 30, false, false), None);
        let due = encoder.wake;
        // Shared::next cancels the frame wait to service a bitrate change.
        assert!(futures_util::poll!(std::pin::pin!(
            encoder.read(false, |_| std::future::pending::<()>())
        ))
        .is_pending());
        assert_eq!(encoder.wake, due);
        let end = encoder
            .read(false, |_| std::future::ready(None::<i64>))
            .await;
        assert_eq!(end, None);
        assert!(tokio::time::Instant::now().into_std() < due.unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn high_rate_capture_samples_real_timestamps_without_synthesizing_frames() {
        for (hz, target, expected) in [
            (60, 125, 600),
            (120, 125, 1200),
            (125, 125, 1250),
            (144, 125, 1250),
            (120, 64, 640),
        ] {
            let mut source = Cadence::new(125);
            let mut wake = None;
            let mut encoder = EncoderCadence::new(target);
            let mut kept = 0;
            let start = tokio::time::Instant::now();
            for i in 0..10 * hz {
                let nanos = i * 1_000_000_000_i64 / hz;
                let elapsed = std::time::Duration::from_nanos(nanos as u64);
                tokio::time::advance(elapsed - start.elapsed()).await;
                if source.admit_latest(nanos / 100, (start + elapsed).into_std(), &mut wake)
                    && encoder.admit(nanos, target, i == 0, false) == Some(true)
                {
                    kept += 1;
                }
            }
            assert_eq!(kept, expected, "{hz} Hz input at {target} fps");
        }
    }

    #[test]
    fn last_rotation_frame_survives_both_cadences() {
        // 120 Hz source, either the projection or only the worker limited to 30 Hz.
        for source_fps in [120, 30] {
            let mut source = Cadence::new(source_fps);
            let mut encoder = EncoderCadence::new(30);
            let mut wake = None;
            let start = std::time::Instant::now();
            let mut encoded = None;
            let portrait = (1080, 1920);
            let landscape = (1920, 1080);
            for (tick, size) in [(0, portrait), (4, portrait), (5, landscape)] {
                let nanos = tick * 1_000_000_000_i64 / 120;
                if size == landscape {
                    source = Cadence::new(source_fps);
                    wake = None;
                }
                let at = start + std::time::Duration::from_nanos(nanos as u64);
                if source.admit_latest(nanos / 100, at, &mut wake)
                    && encoder.admit(nanos, 30, encoded != Some(size), false) == Some(true)
                {
                    encoded = Some(size);
                }
            }
            assert_eq!(encoded, Some(landscape));
            assert_eq!(encoder.admit(50_000_000, 30, false, false), None);
            assert_eq!(encoder.admit(75_000_000, 30, false, false), Some(true));
        }
    }
}
