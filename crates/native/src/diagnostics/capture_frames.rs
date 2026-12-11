use super::{Buffer, RECORDER};
use log::{Level, Record};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Instant,
};

// The recorder lock serializes registration, final summaries and ZIP snapshots.
// On the capture thread only the counters are accessed.

pub(super) struct Captures {
    next_source: u64,
    active: BTreeMap<u64, Arc<Counts>>,
}

impl Captures {
    pub(super) const fn new() -> Self {
        Self {
            next_source: 1,
            active: BTreeMap::new(),
        }
    }

    pub(super) fn samples(&self) -> Vec<Sample> {
        let now = Instant::now();
        self.active
            .iter()
            .map(|(&source, counts)| counts.sample(source, now))
            .collect()
    }
}

struct Counts {
    started: Instant,
    callbacks: AtomicU64,
    published: AtomicU64,
    cadence_skipped: AtomicU64,
    received: AtomicU64,
    handoff_waits: AtomicU64,
}

impl Counts {
    fn sample(&self, source: u64, now: Instant) -> Sample {
        Sample {
            source,
            elapsed_ms: now.duration_since(self.started).as_millis(),
            encoded_aus_read_all_outputs: self.received.load(Ordering::Relaxed),
            raw_published: self.published.load(Ordering::Relaxed),
            cadence_skipped: self.cadence_skipped.load(Ordering::Relaxed),
            wgc_callbacks: self.callbacks.load(Ordering::Relaxed),
            handoff_waits: self.handoff_waits.load(Ordering::Relaxed),
        }
    }
}

#[derive(Serialize)]
pub(super) struct Sample {
    pub(super) source: u64,
    pub(super) elapsed_ms: u128,
    pub(super) wgc_callbacks: u64,
    pub(super) raw_published: u64,
    pub(super) cadence_skipped: u64,
    pub(super) encoded_aus_read_all_outputs: u64,
    pub(super) handoff_waits: u64,
}

pub(crate) struct CaptureFrames {
    source: u64,
    counts: Arc<Counts>,
}

impl CaptureFrames {
    pub(crate) fn start() -> Arc<Self> {
        let mut state = RECORDER.lock();
        let captures = &mut state.captures;
        let source = captures.next_source;
        captures.next_source += 1;
        let counts = Arc::new(Counts {
            started: Instant::now(),
            callbacks: 0.into(),
            published: 0.into(),
            cadence_skipped: 0.into(),
            received: 0.into(),
            handoff_waits: 0.into(),
        });
        captures.active.insert(source, counts.clone());
        Arc::new(Self { source, counts })
    }

    fn increment(counter: &AtomicU64) {
        counter.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn callback(&self) {
        Self::increment(&self.counts.callbacks);
    }
    pub(crate) fn published(&self) {
        Self::increment(&self.counts.published);
    }
    pub(crate) fn cadence_skipped(&self) {
        Self::increment(&self.counts.cadence_skipped);
    }
    pub(crate) fn received(&self) {
        Self::increment(&self.counts.received);
    }
    pub(crate) fn handoff_wait(&self) {
        Self::increment(&self.counts.handoff_waits);
    }
    pub(crate) fn snapshot(&self) -> (u64, u64) {
        (
            self.counts.published.load(Ordering::Relaxed),
            self.counts.handoff_waits.load(Ordering::Relaxed),
        )
    }
}

impl Drop for CaptureFrames {
    fn drop(&mut self) {
        let mut state = RECORDER.lock();
        state.captures.active.remove(&self.source);
        if let Some(buffer) = state.buffer.as_mut() {
            buffer.capture_finished(&self.counts.sample(self.source, Instant::now()));
        }
    }
}

impl Buffer {
    fn capture_finished(&mut self, sample: &Sample) {
        let json = serde_json::to_string(sample).unwrap();
        self.push(
            &Record::builder()
                .level(Level::Info)
                .args(format_args!("Capture frame summary: {json}"))
                .build(),
            "piik.capture",
        );
    }
}
