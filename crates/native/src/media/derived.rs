//! One received video owns at most one decoder; its original AU feed stays live.
use super::{
    encodings::{self, DecodedFormat, EncodingRequest, Encodings, VideoDemand},
    video::{Input, Layers, Video, WeakVideo},
};
use crate::{
    capture::{Format, FrameTiming, Frames, Settings, VideoCodec},
    peer::Event,
};
use anyhow::Result;
use futures_util::{future::pending, FutureExt, StreamExt};
use piik_core::wire::DegradationPreference;
use std::sync::Arc;
use tokio::{
    sync::{mpsc, watch},
    task::JoinHandle,
};
use uuid::Uuid;

pub(crate) struct Producer {
    demands: Option<watch::Sender<Demand>>,
    refresh: mpsc::Sender<Vec<WeakVideo>>,
    task: JoinHandle<()>,
}
#[derive(Clone, PartialEq)]
struct Demand {
    demands: Vec<VideoDemand>,
    preference: DegradationPreference,
    forward_only: bool,
}
impl Demand {
    fn empty(preference: DegradationPreference) -> Self {
        Self { demands: Vec::new(), preference, forward_only: false }
    }
}
impl Producer {
    pub fn start(
        publication: Uuid,
        source: Uuid,
        baseline: Video,
        layers: Option<Layers>,
        codec: VideoCodec,
        preference: DegradationPreference,
        events: mpsc::Sender<Event>,
    ) -> Self {
        let (demands, rx) = watch::channel(Demand::empty(preference));
        let (refresh, ticks) = mpsc::channel(1);
        let task = tokio::spawn(run(publication, source, (baseline, layers), codec, rx, ticks, events));
        Self {
            refresh,
            demands: Some(demands),
            task,
        }
    }
    #[cfg(test)]
    pub(crate) fn observe_refresh(&mut self) -> mpsc::Receiver<Vec<WeakVideo>> {
        let (sender, ticks) = mpsc::channel(1);
        self.refresh = sender;
        ticks
    }
    pub(crate) fn refresh(&self, requested: Vec<WeakVideo>) {
        // A slow decoder needs one outstanding tick, never a catch-up burst.
        let _ = self.refresh.try_send(requested);
    }
    // Return requests that lost their worker to the driver. The next turn
    // also checks an unchanged plan: the receiver can exit after a send.
    pub fn set_demands(&self, demands: Vec<VideoDemand>, preference: DegradationPreference) -> Vec<Video> {
        let Some(tx) = &self.demands else { return Vec::new() };
        // Loss of the worker changes the plan once, even if all grants
        // stayed the same. Never replace a failed input on every tick.
        let forward_only = tx.is_closed();
        let next = Demand { demands, preference, forward_only };
        let changed = tx.send_if_modified(|current| {
            if *current == next {
                false
            } else {
                *current = next;
                true
            }
        });
        if !forward_only || !changed {
            return Vec::new();
        }
        let current = tx.borrow();
        direct(&current.demands);
        let source = decoder_inputs(&current.demands).next();
        source.map(|video| failed_allocations(&current.demands, video)).unwrap_or_default()
    }
    pub(crate) fn with_diagnostic_demands<T>(&self, read: impl FnOnce(&[VideoDemand]) -> T) -> Option<T> {
        self.demands.as_ref().filter(|tx| !tx.is_closed()).map(|tx| read(&tx.borrow().demands))
    }

    /// Signal the worker without giving up its join handle.
    pub(crate) fn request_stop(&mut self) {
        self.demands.take();
    }

    pub async fn stop(&mut self) {
        self.request_stop();
        if (&mut self.task).await.is_err() {
            log::warn!("Native relay producer exited unexpectedly");
        }
    }
}

struct Decoding {
    encodings: Encodings,
    frames: Frames,
    input: Arc<Input>,
    format: watch::Receiver<Option<Format>>,
    task: JoinHandle<Result<()>>,
}
impl Decoding {
    fn start(baseline: &Video, codec: VideoCodec) -> Result<Self> {
        let frames = Frames::new(FrameTiming::Source)?;
        let worker = frames.clone();
        let input = baseline.subscribe();
        let feed = input.clone();
        let (format, formats) = watch::channel(None);
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        let task = {
            #[cfg(target_os = "windows")]
            let epoch = baseline.time().epoch;
            #[cfg(target_os = "macos")]
            let clock = frames.clock();
            let runtime = tokio::runtime::Handle::current();
            tokio::task::spawn_blocking(move || {
                let result = (|| -> Result<()> {
                    #[cfg(target_os = "windows")]
                    let mut decoder = crate::capture::Decoder::new(epoch, codec)?;
                    #[cfg(target_os = "macos")]
                    let mut decoder = crate::capture::Decoder::new(clock)?;
                    while let Some(frame) = runtime.block_on(feed.recv()) {
                        decoder.decode(&frame, &mut |texture, time, current| {
                            worker.publish(texture, time);
                            format.send_if_modified(|previous| {
                                if *previous == Some(current) {
                                    false
                                } else {
                                    *previous = Some(current);
                                    true
                                }
                            });
                            Ok(())
                        })?;
                    }
                    Ok(())
                })();
                worker.finish(result.as_ref().err().map(|error| format!("{error:#}")));
                result
            })
        };
        #[cfg(target_os = "linux")]
        let task = tokio::spawn(async move {
            let access_units = futures_util::stream::unfold(feed, |input| async move {
                input.recv().await.map(|frame| (frame, input))
            });
            crate::capture::decoder::run(access_units, worker, format).await
        });
        Ok(Self {
            encodings: Encodings::new(baseline.time(), baseline.changed()),
            frames,
            input,
            format: formats,
            task,
        })
    }
    async fn stop(self) {
        self.encodings.stop().await;
        self.input.close();
        self.frames.control().stop();
        let _ = self.task.await;
    }
    // The actor has already consumed the decoder JoinHandle. A published format
    // does not imply its notification was handled and encoder owners created.
    async fn ended(mut self, current: &[VideoDemand], baseline: &Video) -> Vec<Video> {
        self.input.close();
        let mut failed = self.encodings.take_failed();
        self.encodings.stop().await;
        if failed.is_empty() {
            failed = failed_allocations(current, baseline);
        }
        failed
    }
}
fn direct(next: &[VideoDemand]) {
    for demand in next {
        if demand.encoding == EncodingRequest::Paused {
            if let Some(input) = demand.input.upgrade() {
                input.set_active(false);
            }
        } else if demand.encoding == EncodingRequest::Forward {
            if let Some(video) = &demand.source {
                encodings::select(demand, video, false);
            }
        }
    }
}
fn decoder_inputs(next: &[VideoDemand]) -> impl Iterator<Item = &Video> {
    next.iter().filter(|d| {
        matches!(d.encoding, EncodingRequest::Encode(..))
            && d.input.upgrade().is_some_and(|input| !input.is_closed())
    }).filter_map(|d| d.source.as_ref())
}

// Per-viewer forwarding limits may leave different inputs for the same decoder.
// Only live requests participate, in the source's declared layer order.
pub(crate) fn decoder_source(next: &[VideoDemand], layers: Option<&Layers>) -> Option<Video> {
    let Some(layers) = layers else { return decoder_inputs(next).next().cloned() };
    let requested: Vec<_> = decoder_inputs(next).collect();
    if requested.is_empty() { return None; }
    layers.snapshot().into_iter().rev().filter_map(|(_, feed)| feed)
        .find(|feed| requested.iter().any(|video| video.same(feed)))
}
fn changed_demands(rx: &watch::Receiver<Demand>, preference: DegradationPreference) -> Option<Vec<VideoDemand>> {
    match rx.has_changed() {
        Ok(false) => None,
        Ok(true) => {
            let latest = rx.borrow();
            Some(if latest.preference == preference { latest.demands.clone() } else { Vec::new() })
        }
        Err(_) => Some(Vec::new()),
    }
}

async fn apply(
    decoding: &mut Decoding,
    next: &[VideoDemand],
    preference: DegradationPreference,
    updates: impl FnOnce() -> Option<Vec<VideoDemand>>,
) -> Vec<Video> {
    let Some(format) = *decoding.format.borrow_and_update() else {
        return vec![];
    };
    let profile = DecodedFormat {
        width: format.width,
        height: format.height,
        preference,
    };
    decoding
        .encodings
        .reconcile_current(
            next,
            Some((&decoding.input, profile)),
            crate::capture::EncodingExecution::Auto,
            || {
                if matches!(decoding.format.has_changed(), Ok(false)) { updates() } else { Some(Vec::new()) }
            },
            |target, bitrate, _| decoding.frames.encode(
                Settings {
                    degradation_preference: preference,
                    width: format.width,
                    height: format.height,
                    fps: format.fps,
                    bitrate,
                },
                target,
            ),
        )
        .await
        .into_iter()
        .map(|(video, _)| video)
        .collect()
}
// Without an encoder owner, fail only Inputs requiring a derived encoding;
// the original feed remains usable.
fn failed_allocations(next: &[VideoDemand], baseline: &Video) -> Vec<Video> {
    next.iter()
        .filter(|d| matches!(d.encoding, EncodingRequest::Encode(..)))
        .filter_map(|demand| {
            let video = Video::new(baseline.time(), baseline.changed());
            encodings::select(demand, &video, true).then_some(video)
        })
        .collect()
}
async fn run(
    publication: Uuid,
    source: Uuid,
    (baseline, layers): (Video, Option<Layers>),
    codec: VideoCodec,
    mut demands: watch::Receiver<Demand>,
    mut ticks: mpsc::Receiver<Vec<WeakVideo>>,
    events: mpsc::Sender<Event>,
) {
    let changed = baseline.changed();
    let mut current = Vec::new();
    let mut preference = demands.borrow().preference;
    let mut decoding: Option<Decoding> = None;
    enum Wake {
        Demand(Result<(), watch::error::RecvError>),
        Format,
        Decoded(Result<Result<()>, tokio::task::JoinError>),
        Encoded((Video, Result<()>)),
        Selection,
        Refresh(Vec<WeakVideo>),
    }
    let drive = async {
        'running: loop {
            let wake = {
                let (format, task, pumps) = match decoding.as_mut() {
                    Some(decoder) => (
                        Some(&mut decoder.format),
                        Some(&mut decoder.task),
                        Some(&mut decoder.encodings.pumps),
                    ),
                    None => (None, None, None),
                };
                tokio::select! {
                    result = demands.changed() => Wake::Demand(result),
                    _ = async {
                        if let Some(format) = format {
                            if format.changed().await.is_ok() { return; }
                        }
                        pending::<()>().await;
                    } => Wake::Format,
                    result = async { if let Some(task) = task { task.await } else { pending().await } } => Wake::Decoded(result),
                    result = async { if let Some(pumps) = pumps { if !pumps.is_empty() { return pumps.next().await.unwrap(); } } pending().await } => Wake::Encoded(result),
                    _ = changed.notified() => Wake::Selection,
                    Some(requested) = ticks.recv(), if matches!(demands.has_changed(), Ok(false)) => Wake::Refresh(requested),
                }
            };
            let mut failed = Vec::new();
            match wake {
                Wake::Demand(Err(_)) => break,
                Wake::Demand(Ok(())) => {
                    let next = demands.borrow_and_update().clone();
                    current = next.demands;
                    preference = next.preference;
                    direct(&current);
                    let chosen = decoder_source(&current, layers.as_ref());
                    if let (None, Some(feed)) = (&decoding, chosen.as_ref()) {
                        match Decoding::start(feed, codec) {
                            Ok(decoder) => decoding = Some(decoder),
                            Err(error) => {
                                log::warn!("Native derived decoder initialization failed: {error:#}");
                                failed = failed_allocations(&current, &baseline);
                            }
                        }
                    }
                    if let Some(decoder) = &mut decoding {
                        let selected = chosen.as_ref().map(|source| decoder.input.select(source, false));
                        if let Some(Err(error)) = selected {
                            log::warn!("Native decoder input selection failed: {error:#}");
                            decoding.take().unwrap().stop().await;
                            failed = failed_allocations(&current, &baseline);
                        } else {
                            failed = apply(decoder, &current, preference, || changed_demands(&demands, preference)).await;
                        }
                    }
                }
                Wake::Format => {
                    if let Some(decoder) = &mut decoding {
                        failed = apply(decoder, &current, preference, || changed_demands(&demands, preference)).await;
                    }
                }
                Wake::Encoded((video, result)) => {
                    if decoding
                        .as_mut()
                        .unwrap()
                        .encodings
                        .retired_or_failed(&video, result)
                        .is_some()
                    {
                        failed.push(video);
                    }
                }
                Wake::Decoded(result) => {
                    log::log!(if matches!(&result, Ok(Ok(()))) { log::Level::Info } else { log::Level::Warn }, "Native derived decoder ended: {result:?}");
                    failed = decoding.take().unwrap().ended(&current, &baseline).await;
                }
                Wake::Refresh(requested) => {
                    // A withdrawal racing this tick takes priority. A still-waiting
                    // reader remains eligible on the next driver tick.
                    if matches!(demands.has_changed(), Ok(false)) {
                        if let Some(decoder) = &decoding {
                            decoder.encodings.refresh_derived(&decoder.input, &requested);
                        }
                    }
                }
                Wake::Selection => {}
            }
            for video in failed {
                let sent = events.send(Event::EncodingFailed {
                    retired_supply: None,
                    startup_codec: None,
                    publication_id: publication,
                    source,
                    video,
                });
                tokio::pin!(sent);
                let mut updated = false;
                loop {
                    tokio::select! {
                        result = &mut sent => { if result.is_err() { break 'running; } break; },
                        result = demands.changed() => { if result.is_err() { break 'running; } updated = true; },
                    }
                }
                if updated {
                    demands.mark_changed();
                }
            }
            if let Some(decoder) = &mut decoding {
                decoder.encodings.retire_unused();
            }
            // Full-rate demand alone cannot retire the current limited encoder:
            // it remains needed until the original feed supplies an adopted IDR.
            // This also cancels initialization if its demand disappears first.
            if decoder_inputs(&current).next().is_none()
                && decoding
                    .as_ref()
                    .is_none_or(|decoder| !decoder.encodings.has_derived())
            {
                if let Some(decoder) = decoding.take() {
                    decoder.stop().await;
                }
            }
        }
    };
    let outcome = std::panic::AssertUnwindSafe(drive).catch_unwind().await;
    drop(demands);
    if let Some(decoder) = decoding {
        decoder.stop().await;
    }
    if let Err(payload) = outcome {
        std::panic::resume_unwind(payload);
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{media::clock::SourceTime, EncodedFrame};
    use rtc_shared::time::SystemInstant;
    use std::time::{Duration, Instant};
    use tokio::sync::Notify;

    #[tokio::test]
    async fn outer_exit_keeps_forwarding_and_resumes_paused_reader() -> Result<()> {
        use crate::media::video::{EncodingDemand, VideoAllocation};

        let preference = DegradationPreference::Balanced;
        let (demands, rx) = watch::channel(Demand::empty(preference));
        let mut producer = Producer {
            task: tokio::spawn(async move {
                let _receiver = rx;
                panic!("injected outer producer failure");
            }),
            demands: Some(demands),
            refresh: mpsc::channel(1).0,
        };
        producer.demands.as_ref().unwrap().closed().await;
        let epoch = Instant::now();
        let baseline = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Default::default(),
        );
        let healthy = baseline.subscribe();
        let resumed = baseline.subscribe();
        resumed.set_active(false);
        let mut next: Vec<_> = [&healthy, &resumed].into_iter().map(|input| VideoDemand {
            can_receive_large_h264: false,
            allocation: VideoAllocation { forwarding: EncodingDemand::Original, encoder_bps: 0 },
            codecs: Default::default(),
            output: Uuid::new_v4(),
            rid: String::new(),
            source: Some(baseline.clone()),
            input: Arc::downgrade(input),
            encoding: EncodingRequest::Forward,
        }).collect();
        let limited = baseline.subscribe();
        let paused = baseline.subscribe();
        next.push(VideoDemand {
            input: Arc::downgrade(&limited),
            encoding: EncodingRequest::Encode(VideoCodec::H264, 200_000u32.try_into()?),
            ..next[0].clone()
        });
        next.push(VideoDemand {
            input: Arc::downgrade(&paused), encoding: EncodingRequest::Paused, ..next[0].clone()
        });
        let failed = producer.set_demands(next.clone(), preference);
        assert!(producer.set_demands(next, preference).is_empty());
        assert!((&mut producer.task).await.unwrap_err().is_panic());
        assert_eq!(failed.len(), 1);
        assert!(limited.failed(&failed[0]));
        assert!(!healthy.failed(&failed[0]));
        assert!(!paused.is_active());
        assert!(producer.with_diagnostic_demands(|_| ()).is_none());
        baseline.write(EncodedFrame {
            vp8: None,
            bytes: vec![1],
            presentation_time: epoch + Duration::from_millis(1),
            keyframe: true,
        });
        for input in [healthy, resumed] {
            assert!(input.is_active());
            let frame = tokio::time::timeout(Duration::from_secs(1), input.recv()).await?;
            assert_eq!(frame.unwrap().bytes, vec![1]);
        }
        Ok(())
    }

    pub(crate) async fn abort_worker(producer: &Producer) {
        producer.task.abort();
        producer.demands.as_ref().unwrap().closed().await;
    }

    pub(crate) fn controlled_retirement(
        started: tokio::sync::oneshot::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
        finished: tokio::sync::oneshot::Sender<()>,
    ) -> Producer {
        let (demands, mut incoming) = watch::channel(Demand::empty(DegradationPreference::Balanced));
        let worker = tokio::task::spawn_blocking(move || {
            let _ = release.recv_timeout(std::time::Duration::from_secs(3));
        });
        let task = tokio::spawn(async move {
            while incoming.changed().await.is_ok() {}
            let _ = started.send(());
            let _ = worker.await;
            let _ = finished.send(());
        });
        Producer {
            refresh: mpsc::channel(1).0,
            demands: Some(demands),
            task,
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn equal_grants_share_and_diverging_grants_split() -> Result<()> {
        let epoch = Instant::now();
        let source = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Default::default(),
        );
        let mut owner = Encodings::new(source.time(), source.changed());
        let readers = [source.subscribe(), source.subscribe()];
        let mut demands = readers.each_ref().map(|input| VideoDemand {
            can_receive_large_h264: false,
            allocation: crate::media::video::VideoAllocation {forwarding: crate::media::video::EncodingDemand::Original, encoder_bps: 0},
            codecs: Default::default(),
            output: Uuid::new_v4(),
            rid: String::new(),
            input: Arc::downgrade(input),
            encoding: EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(200_000).unwrap()),
            source: Some(source.clone()),
        });
        let frame = |n: u8| EncodedFrame {
            bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, n],
            presentation_time: epoch + Duration::from_millis(u64::from(n)),
            keyframe: true,
            vp8: None,
        };
        let upstream = source.subscribe();
        upstream.set_active(true);
        let mut upstream_requests = source.requests();
        let profile = DecodedFormat {
            width: 640,
            height: 360,
            preference: DegradationPreference::Balanced,
        };
        let external = Some((&upstream, profile));
        let mut controls = Vec::new();
        assert!(owner
            .reconcile(&demands, external, |_, _| {
                let encoder = crate::capture::Encoding::with_test_frame(frame(1));
                controls.push(encoder.control());
                Ok(encoder)
            })
            .await
            .is_empty());
        assert_eq!(controls.len(), 1);
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                result = upstream_requests.changed() => result.unwrap(),
                _ = owner.pumps.next() => panic!("worker ended before upstream keyframe request"),
            }
        })
        .await?;
        let ((shared, a), (other, b)) = tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                (a,b) = async { tokio::join!(readers[0].recv_with_source(), readers[1].recv_with_source()) } => (a.unwrap(), b.unwrap()),
                _ = owner.pumps.next() => panic!("shared worker ended early"),
            }
        }).await?;
        assert!(shared.same(&other));
        assert_eq!(shared.origin(), crate::media::video::EncodingOrigin::Transcoded);
        assert!(a.keyframe && b.keyframe);
        assert_eq!(a.presentation_time, frame(1).presentation_time);
        assert_eq!(a.presentation_time, b.presentation_time);
        for d in &mut demands {
            d.encoding = EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(210_000).unwrap());
        }
        assert!(owner
            .reconcile(&demands, external, |_, _| panic!(
                "shared rate change allocated"
            ))
            .await
            .is_empty());
        demands[0].encoding = EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(150_000).unwrap());
        assert!(owner
            .reconcile(&demands, external, |_, _| {
                let encoder = crate::capture::Encoding::with_test_frame(frame(2));
                controls.push(encoder.control());
                Ok(encoder)
            })
            .await
            .is_empty());
        assert_eq!(controls.len(), 2);
        let (split, a) = tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                a = readers[0].recv_with_source() => a.unwrap(),
                _ = owner.pumps.next() => panic!("worker ended during split"),
            }
        })
        .await?;
        assert!(!split.same(&shared));
        assert!(a.keyframe);
        assert_eq!(a.presentation_time, frame(2).presentation_time);
        shared.write(frame(3));
        let (sibling, b) =
            tokio::time::timeout(Duration::from_secs(1), readers[1].recv_with_source())
                .await?
                .unwrap();
        assert!(sibling.same(&shared));
        assert_eq!(b.presentation_time, frame(3).presentation_time);
        // Two different encoders still need only one fresh upstream picture.
        // Drain immediate resume feedback before exercising the periodic retry.
        for reader in &readers {
            reader.set_active(false);
            reader.set_active(true);
        }
        assert!(futures_util::poll!(owner.pumps.next()).is_pending());
        for control in &controls {
            assert!(control.take_test_keyframe_request());
        }
        let before = *upstream_requests.borrow();
        assert!(source.request_pending_keyframe());
        owner.refresh_derived(&upstream, &[source.downgrade()]);
        assert!(futures_util::poll!(owner.pumps.next()).is_pending());
        assert_eq!(*upstream_requests.borrow(), before + 1);
        for control in &controls {
            assert!(control.take_test_keyframe_request());
        }

        source.write(frame(4));
        assert!(!source.request_pending_keyframe());
        owner.refresh_derived(&upstream, &[]);
        assert_eq!(*upstream_requests.borrow(), before + 2);
        for control in &controls {
            assert!(control.take_test_keyframe_request());
        }
        split.write(frame(4));
        shared.write(frame(4));
        owner.refresh_derived(&upstream, &[]);
        assert_eq!(*upstream_requests.borrow(), before + 2);
        assert!(controls.iter().all(|control| !control.take_test_keyframe_request()));

        demands[0].encoding = demands[1].encoding;
        assert!(owner
            .reconcile(&demands, external, |_, _| panic!("convergence allocated"))
            .await
            .is_empty());
        shared.write(frame(5));
        for reader in &readers {
            let (adopted, au) =
                tokio::time::timeout(Duration::from_secs(1), reader.recv_with_source())
                    .await?
                    .unwrap();
            assert!(adopted.same(&shared));
            assert_eq!(au.presentation_time, frame(5).presentation_time);
        }
        owner.retire_unused();
        assert!(controls[1].is_stopped());
        readers[0].close();
        owner.retire_unused();
        assert!(!controls[0].is_stopped());
        readers[1].close();
        owner.retire_unused();
        assert!(controls.iter().all(|control| control.is_stopped()));
        let failed_readers = [source.subscribe(), source.subscribe()];
        for (d, input) in demands.iter_mut().zip(&failed_readers) {
            d.input = Arc::downgrade(input);
        }
        let failed = owner
            .reconcile(&demands, external, |_, _| {
                anyhow::bail!("controlled allocation failure")
            })
            .await;
        assert_eq!(failed.len(), 1);
        assert!(failed[0].1.is_err());
        for input in failed_readers {
            assert!(input.failed(&failed[0].0));
        }
        owner.stop().await;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn reconfigure_keeps_each_incumbent_until_its_original_is_adopted() -> Result<()> {
        use crate::capture::Encoding;

        let epoch = Instant::now();
        let baseline = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Default::default(),
        );
        let first = baseline.subscribe();
        let second = baseline.subscribe();
        let mut next = [&first, &second].map(|viewer| VideoDemand {
            can_receive_large_h264: false,
            allocation: crate::media::video::VideoAllocation {forwarding: crate::media::video::EncodingDemand::Original, encoder_bps: 0},
            codecs: Default::default(),
            output: Uuid::new_v4(),
            rid: String::new(),
            input: Arc::downgrade(viewer),
            encoding: EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(300_000).unwrap()),
            source: Some(baseline.clone()),
        });
        next[1].encoding = EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(350_000).unwrap());
        let format = Format {
            width: 640,
            height: 360,
            fps: 30,
        };
        let (formats, rx) = watch::channel(Some(format));
        let mut decoder = Decoding {
            encodings: Encodings::new(baseline.time(), baseline.changed()),
            frames: Frames::new(FrameTiming::Source)?,
            input: baseline.subscribe(),
            format: rx,
            task: tokio::spawn(async { Ok(()) }),
        };
        let frame = |n: u8| EncodedFrame {
            bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, n],
            presentation_time: epoch + Duration::from_millis(u64::from(n)),
            keyframe: true,
            vp8: None,
        };
        let mut controls = Vec::new();
        let mut allocate = |_, _| {
            let worker = Encoding::with_test_frame(frame(1));
            controls.push(worker.control());
            Ok(worker)
        };
        let profile = DecodedFormat {
            width: format.width,
            height: format.height,
            preference: DegradationPreference::Balanced,
        };
        assert!(decoder
            .encodings
            .reconcile(&next, Some((&decoder.input, profile)), &mut allocate)
            .await
            .is_empty());
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                (a,b) = async { tokio::join!(first.recv(), second.recv()) } => {
                    assert_eq!(a.unwrap().bytes, frame(1).bytes);
                    assert_eq!(b.unwrap().bytes, frame(1).bytes);
                }
                _ = decoder.encodings.pumps.next() => panic!("incumbent ended early"),
            }
        })
        .await?;

        formats.send_replace(Some(Format { fps: 60, ..format }));
        assert!(apply(&mut decoder, &next, profile.preference, || None)
            .await
            .is_empty());
        assert!(controls.iter().all(|worker| !worker.is_stopped()));
        next[0].encoding = EncodingRequest::Forward;
        direct(&next);
        let resized = DecodedFormat {
            width: 320,
            height: 180,
            ..profile
        };
        let replacement = Encoding::with_test_frame(frame(2));
        let new_control = replacement.control();
        let mut candidate = Some(replacement);
        assert!(decoder
            .encodings
            .reconcile(&next, Some((&decoder.input, resized)), |_, _| Ok(candidate
                .take()
                .unwrap()))
            .await
            .is_empty());
        assert!(!controls[0].is_stopped());
        assert!(controls[1].is_stopped());
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                au = second.recv() => assert_eq!(au.unwrap().bytes, frame(2).bytes),
                _ = decoder.encodings.pumps.next() => panic!("replacement ended early"),
            }
        })
        .await?;

        // A failed optional upgrade must leave the constrained worker usable.
        assert!(!first.failed(&baseline));
        decoder.encodings.retire_unused();
        assert!(!controls[0].is_stopped());
        next[1].encoding = EncodingRequest::Forward;
        direct(&next);
        assert!(apply(
            &mut decoder,
            &next,
            DegradationPreference::MaintainFramerate,
            || None,
        )
        .await
        .is_empty());
        assert!(!controls[0].is_stopped() && !new_control.is_stopped());
        // One reader leaves while the other still waits for the original IDR.
        first.close();
        decoder.encodings.retire_unused();
        assert!(controls[0].is_stopped() && !new_control.is_stopped());
        baseline.write(frame(3));
        assert_eq!(second.recv().await.unwrap().bytes, frame(3).bytes);
        decoder.encodings.retire_unused();
        assert!(new_control.is_stopped() && !decoder.encodings.has_derived());
        decoder.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn decoder_ends_after_format_before_allocation_fails_only_limited() -> Result<()> {
        let epoch = Instant::now();
        let baseline = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Arc::new(Notify::new()),
        );
        let healthy = baseline.subscribe();
        let limited = baseline.subscribe();
        let current = vec![
            VideoDemand {
                can_receive_large_h264: false,
                allocation: crate::media::video::VideoAllocation {forwarding: crate::media::video::EncodingDemand::Original, encoder_bps: 0},
                codecs: Default::default(),
                output: Uuid::new_v4(),
                rid: String::new(),
                source: Some(baseline.clone()),
                input: Arc::downgrade(&healthy),
                encoding: EncodingRequest::Forward,
            },
            VideoDemand {
                can_receive_large_h264: false,
                allocation: crate::media::video::VideoAllocation {forwarding: crate::media::video::EncodingDemand::Original, encoder_bps: 0},
                codecs: Default::default(),
                output: Uuid::new_v4(),
                rid: String::new(),
                source: Some(baseline.clone()),
                input: Arc::downgrade(&limited),
                encoding: EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(500_000).unwrap()),
            },
        ];
        let frames = Frames::new(FrameTiming::Source)?;
        let worker = frames.clone();
        let (format, formats) = watch::channel(None);
        let mut decoding = Decoding {
            encodings: Encodings::new(baseline.time(), baseline.changed()),
            frames,
            input: baseline.subscribe(),
            format: formats,
            task: tokio::spawn(async move {
                format.send_replace(Some(Format {
                    width: 640,
                    height: 360,
                    fps: 30,
                }));
                worker.finish(Some("decoder ended after publishing format".into()));
                Ok(())
            }),
        };
        (&mut decoding.task).await??;
        assert!(decoding.format.borrow().is_some());
        let failed = decoding.ended(&current, &baseline).await;
        assert_eq!(failed.len(), 1);
        assert!(limited.failed(&failed[0]));
        assert!(!healthy.failed(&failed[0]));
        assert!(limited.recv().await.is_none());
        baseline.write(EncodedFrame {
            vp8: None,
            bytes: vec![1],
            presentation_time: epoch + Duration::from_millis(1),
            keyframe: true,
        });
        assert_eq!(healthy.recv().await.unwrap().bytes, vec![1]);
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn decoder_sps_rejection_releases_only_derived_reader() -> Result<()> {
        let epoch = Instant::now();
        let baseline = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Default::default(),
        );
        let original = baseline.subscribe();
        let mut decoding = Decoding::start(&baseline, VideoCodec::H264)?;
        let frame = |bytes, millis| EncodedFrame {
            bytes,
            presentation_time: epoch + Duration::from_millis(millis),
            keyframe: true,
            vp8: None,
        };
        // A truncated small SPS takes the actual pre-MFT rejection path.
        baseline.write(frame(vec![0, 0, 1, 0x67, 0x42], 0));
        let result = tokio::time::timeout(Duration::from_secs(5), &mut decoding.task).await??;
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("invalid decoder H264 SPS"));
        assert!(decoding.format.borrow().is_none());
        decoding.ended(&[], &baseline).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), original.recv())
                .await?
                .unwrap()
                .bytes,
            [0, 0, 1, 0x67, 0x42]
        );
        baseline.write(frame(vec![1], 1));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), original.recv())
                .await?
                .unwrap()
                .bytes,
            [1]
        );
        Ok(())
    }
}
