use super::RECORDER;
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

// Process-local ordinals only. One projection may feed several encoder workers.
#[derive(Clone, Copy)]
pub(crate) struct Source(u64);

impl Source {
    pub(crate) fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self(NEXT.fetch_add(1, Ordering::Relaxed))
    }

    pub(crate) fn capture(self) -> Window<Capture> {
        Window::new(self, None)
    }

    pub(crate) fn encode(self) -> Window<Encode> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Window::new(self, Some(NEXT.fetch_add(1, Ordering::Relaxed)))
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Capture {
    pub latched: u64,
    pub distinct: u64,
    pub published: u64,
    pub cadence_deferred: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Encode {
    pub admitted: u64,
    pub repeated: u64,
    pub cadence_deferred: u64,
    pub rate_dropped: u64,
    pub submitted: u64,
    pub encoded: u64,
    pub unconfirmed: u64,
    pub queued: u64,
}

// Worker-owned. Start at the first frame, excluding permission and startup waits.
pub(crate) struct Window<T: Default + Serialize> {
    source: Source,
    encoder: Option<u64>,
    start: Option<Instant>,
    size: (u32, u32),
    fps: u32,
    counts: T,
}

impl<T: Default + Serialize> Window<T> {
    fn new(source: Source, encoder: Option<u64>) -> Self {
        Self {
            source,
            encoder,
            start: None,
            size: (0, 0),
            fps: 0,
            counts: T::default(),
        }
    }

    pub(crate) fn frame(&mut self, size: (u32, u32), fps: u32) -> &mut T {
        if let Some(fact) = self.advance(Instant::now(), size, fps) {
            self.record(fact);
        }
        &mut self.counts
    }

    fn record(&self, fact: serde_json::Value) {
        let target = if self.encoder.is_some() {
            "piik.encoder"
        } else {
            "piik.capture"
        };
        RECORDER.retained_media_fact(target, log::Level::Info, fact);
    }

    fn advance(&mut self, now: Instant, size: (u32, u32), fps: u32) -> Option<serde_json::Value> {
        if self.start.is_some_and(|start| {
            self.size == size
                && self.fps == fps
                && now.duration_since(start) < Duration::from_secs(10)
        }) {
            return None;
        }
        let previous = self.finish(now, false);
        self.start = Some(now);
        self.size = size;
        self.fps = fps;
        previous
    }

    fn finish(&mut self, now: Instant, retired: bool) -> Option<serde_json::Value> {
        let start = self.start.take()?;
        Some(serde_json::json!({
            "event": if self.encoder.is_some() { "android_encode_window" } else { "android_capture_window" },
            "source": self.source.0, "encoder": self.encoder, "retired": retired,
            "width": self.size.0, "height": self.size.1, "fps": self.fps,
            "elapsedMs": now.duration_since(start).as_millis(),
            "counts": std::mem::take(&mut self.counts),
        }))
    }
}

impl<T: Default + Serialize> Drop for Window<T> {
    fn drop(&mut self) {
        if let Some(fact) = self.finish(Instant::now(), true) {
            self.record(fact);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_splits_before_the_changed_frame_and_flushes_once() {
        let mut window = Source::new().capture();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        assert!(window.finish(start, true).is_none());
        assert!(window.advance(start, (640, 360), 60).is_none());
        window.counts.latched = 2;
        window.counts.cadence_deferred = 1;
        assert!(window.advance(at(9999), (640, 360), 60).is_none());
        let full = window.advance(at(10000), (640, 360), 60).unwrap();
        assert_eq!(full["event"], "android_capture_window");
        assert_eq!(full["elapsedMs"], 10000);
        assert_eq!(full["counts"]["cadenceDeferred"], 1);
        let resized = window.advance(at(10400), (360, 640), 60).unwrap();
        assert_eq!(resized["width"], 640);
        assert_eq!(resized["counts"]["latched"], 0);
        let slower = window.advance(at(10500), (360, 640), 30).unwrap();
        assert_eq!(slower["fps"], 60);
        let tail = window.finish(at(10550), true).unwrap();
        assert_eq!(tail["retired"], true);
        assert_eq!(tail["fps"], 30);
        assert_eq!(tail["elapsedMs"], 50);
        assert!(window.finish(at(10550), true).is_none());
    }

    #[test]
    fn deferred_capture_can_publish_in_the_next_rate_window_without_another_latch() {
        let mut capture = Source::new().capture();
        let start = Instant::now();
        let size = (640, 360);
        assert!(capture.advance(start, size, 30).is_none());
        capture.counts.latched += 1;
        capture.counts.distinct += 1;
        capture.counts.cadence_deferred += 1;

        // A rate-change wake retries the pending image without latching the texture.
        let wake = start + Duration::from_millis(8);
        let prior = capture.advance(wake, size, 60).unwrap();
        capture.counts.published += 1;
        let tail = capture.finish(wake + Duration::from_millis(2), true).unwrap();
        assert_eq!(prior["fps"], 30);
        assert_eq!(prior["counts"]["published"], 0);
        assert_eq!(prior["counts"]["cadenceDeferred"], 1);
        assert_eq!(tail["fps"], 60);
        assert_eq!(tail["counts"]["latched"], 0);
        assert_eq!(tail["counts"]["distinct"], 0);
        assert_eq!(tail["counts"]["published"], 1);
    }

    #[test]
    fn long_encode_counts_each_turn_once_before_the_session_tail_evicts_old_windows() {
        use super::super::{Buffer, SESSION_EVENTS};

        let mut buffer = Buffer::new();
        let mut encoder = Source::new().encode();
        let start = Instant::now();
        let windows = SESSION_EVENTS as u64 + 1;
        let frames = windows * 1600;
        for i in 0..frames {
            let at = start + Duration::from_micros(i * 6250);
            if let Some(fact) = encoder.advance(at, (854, 390), 160) {
                assert_eq!(fact["elapsedMs"], 10000);
                assert_eq!(fact["counts"]["admitted"], 1600);
                assert_eq!(fact["counts"]["queued"], 1600);
                buffer.fact("piik.encoder", log::Level::Info, fact);
            }
            let counts = &mut encoder.counts;
            counts.admitted += 1;
            counts.submitted += 1;
            counts.encoded += 1;
            counts.queued += 1;
        }
        let end = start + Duration::from_secs(windows * 10);
        let tail = encoder.finish(end, true).unwrap();
        assert_eq!(tail["counts"]["encoded"], 1600);
        buffer.fact("piik.encoder", log::Level::Info, tail);
        assert!(encoder.finish(end, true).is_none());
        assert_eq!(buffer.events.len() as u64, windows);
        assert_eq!(buffer.session.len(), SESSION_EVENTS);
        assert_eq!(buffer.session_evictions, 1);
        assert_eq!(buffer.session.back().unwrap().detail["retired"], true);
    }

    #[test]
    fn encoder_windows_share_only_the_projection_ordinal() {
        let source = Source::new();
        let mut a = source.encode();
        let mut b = source.encode();
        a.frame((640, 360), 60).rate_dropped += 1;
        b.frame((320, 180), 30).encoded += 1;
        let now = Instant::now();
        let a = a.finish(now, true).unwrap();
        let b = b.finish(now, true).unwrap();
        assert_eq!(a["event"], "android_encode_window");
        assert_eq!(a["source"], b["source"]);
        assert_ne!(a["encoder"], b["encoder"]);
        assert_eq!(a["counts"]["rateDropped"], 1);
        assert_eq!(b["counts"]["rateDropped"], 0);
    }
}
