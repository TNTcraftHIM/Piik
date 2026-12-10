//! Capture startup and shutdown; encoder selection is shared with relay derivation.
use super::*;
use crate::{
    capture::Encoding,
    media::{
        encodings::{first_codec, startup_codec, stop, Encodings},
        video::Layers,
    },
};
use futures_util::{future::Aborted, StreamExt};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

fn source_candidates(capture: &Capture, mode: VideoCodecMode, baseline: VideoCodec, execution: EncodingExecution) -> Arc<[VideoCodec]> {
    let mut candidates = mode.candidates(baseline, execution);
    if execution != EncodingExecution::Software && mode.flexible_floor() {
        // Nominate the HEVC family here. Each output binds its negotiated ceiling.
        for codec in [VideoCodec::Av1, VideoCodec::Hevc { main_tier_ceiling: 30 }] {
            if mode.allows_picture(codec) && !candidates.contains(&codec) && capture.has_encoder(codec) {
                candidates.push(codec);
            }
        }
    }
    candidates.into()
}

async fn publish_formats(
    published: &watch::Sender<Option<Source>>, route: &watch::Receiver<Option<CaptureOutput>>,
    frames: &Video, candidates: Arc<[VideoCodec]>,
) {
    let mut source = published.borrow().as_ref().unwrap().clone();
    source.feed = SourceFeed::Video(frames.clone());
    source.origin = SourceOrigin::Capture(candidates);
    published.send_replace(Some(source.clone()));
    let output = route.borrow().clone();
    if let Some(output) = output {
        source.publication_id = output.publication;
        let _ = output.sources.send(SourceReady { source, media: InitialMedia::AttachedVideo }).await;
    }
}

struct Prepared {
    encoding: Encoding,
    first: crate::EncodedFrame,
}

/// A paused ordinary receiver still constrains a manual change. Supplementary
/// supply follows the source's available formats.
fn accepts_replacement(demands: &[VideoDemand], high: &Video, low: Option<&Video>, candidates: &[VideoCodec]) -> bool {
    demands.iter().all(|demand| {
        demand.input.upgrade().is_some_and(|input| input.is_carrier_supply() || input.is_optional_trial())
            || demand.codecs.is_empty()
            || high.codec().is_some_and(|format| demand.accepts(format))
            || (demand.rid != "h" && low.and_then(Video::codec).is_some_and(|format| demand.accepts(format)))
            || candidates.iter().any(|c| demand.accepts(&c.matching_format()))
    })
}

/// Driver notifications may have been resolved against the previous capture
/// settings. The worker may only act on its current source and the same grant.
fn current_demands(source: &Source, inputs: &[VideoDemand], now: std::time::Instant) -> Vec<VideoDemand> {
    inputs.chunk_by(|a,b| a.output == b.output).flat_map(|group| {
        let output = &group[0];
        crate::media::encodings::demands(
            source, output.output, group.iter().map(|d| (d.rid.clone(), d.input.clone())).collect(),
            output.allocation, &output.codecs, output.can_receive_large_h264, now,
        )
    }).collect()
}

fn encode_granted(capture: &Capture, source: Settings, bitrate: u32, codec: VideoCodec, execution: EncodingExecution) -> Result<Encoding> {
    // The output type stays stable through grant changes and fitted-size changes.
    let codec = crate::capture::hevc_worker_codec(codec, source);
    capture.encode_with_execution(Settings { bitrate, ..source }, codec, execution)
}

async fn initial(
    capture: &Capture,
    control: &VideoControl,
    settings: Settings,
    codec: VideoCodec,
    execution: EncodingExecution,
    deadline: Option<Duration>,
    cancelled: &mut watch::Receiver<bool>,
) -> Result<(Prepared, RtpCodec)> {
    let mut encoding = capture.encode_with_execution(settings, codec, execution)?;
    let frame = async {
        if let Some(deadline) = deadline {
            #[cfg(target_os = "android")]
            capture.wait_for_input().await?;
            tokio::time::timeout(deadline, encoding.recv())
                .await
                .map_err(|_| anyhow!("H264 startup proof timed out"))?
        } else {
            encoding.recv().await
        }
        .unwrap_or_else(|| Err(anyhow!("capture encoding ended before its first frame")))
    };
    let result = tokio::select! {
        biased;
        stopped = control.stopped() => stopped.and(Err(Aborted.into())),
        _ = cancelled.wait_for(|value| *value) => Err(Aborted.into()),
        frame = frame => frame.and_then(|frame| first_codec(codec, &frame).map(|rtp| (frame, rtp))),
    };
    match result {
        Ok((first, rtp)) => Ok((Prepared { encoding, first }, rtp)),
        Err(error) => {
            let _ = stop(encoding).await;
            Err(error)
        }
    }
}

async fn prepare(
    candidate: Result<Encoding>,
    frames: &Video,
    control: &VideoControl,
    codec: VideoCodec,
    request: &mut VideoSettingsRequest,
) -> Result<Prepared> {
    let mut encoding = candidate?;
    let result = tokio::select! {
        biased;
        _ = control.stopped() => Err(anyhow!("capture_unavailable")),
        _ = request.result.closed() => Err(Aborted.into()),
        frame = encoding.recv() => frame.unwrap_or_else(|| Err(anyhow!("capture encoding ended before its first frame"))),
    }.and_then(|frame| {
        frames.set_codec(first_codec(codec, &frame)?)?;
        Ok(frame)
    });
    match result {
        Ok(first) => Ok(Prepared { encoding, first }),
        Err(error) => {
            let _ = stop(encoding).await;
            Err(error)
        }
    }
}

fn install_lower(
    encodings: &mut Encodings,
    codec: VideoCodec,
    layers: &Layers,
    low: &Video,
    candidate: Result<Encoding>,
) {
    match candidate {
        Ok(encoding) => {
            layers.insert("q".into(), low.clone());
            encodings.supplied(codec, encoding, low.clone());
        }
        Err(error) => {
            layers.remove("q");
            log::warn!(target: "piik.encoder", "Lower source encoding unavailable: {error:#}");
        }
    }
}

async fn report_failure(
    route: &watch::Receiver<Option<CaptureOutput>>,
    capture: &VideoControl,
    source: Uuid,
    video: Video,
    layers: &Layers,
    startup_codec: Option<VideoCodec>,
) -> Result<()> {
    // SourceReady and failure events have separate queues. Retire the shared
    // inventory here even when the Driver has not registered SourceReady yet.
    let retired_supply = layers.retire(&video).then(|| layers.clone());
    tokio::select! {
        biased;
        _ = capture.stopped() => Ok(()),
        _ = CaptureOutput::event(route, |publication_id| Event::EncodingFailed { publication_id, source, video, retired_supply, startup_codec }) => Ok(()),
    }
}

pub(super) async fn run(
    capture: Capture,
    mut settings: Settings,
    mut mode: VideoCodecMode,
    mut execution: EncodingExecution,
    publication_id: Uuid,
    source_id: Uuid,
    time: SourceTime,
    control: Control,
    ready: oneshot::Sender<Result<()>>,
    ready_sources: mpsc::Sender<SourceReady>,
    route: watch::Receiver<Option<CaptureOutput>>,
    published_source: watch::Sender<Option<Source>>,
    mut cancelled: watch::Receiver<bool>,
    mut demands: watch::Receiver<Vec<VideoDemand>>,
    mut changes: mpsc::Receiver<VideoSettingsRequest>,
) -> Option<String> {
    let changed = Arc::new(Notify::new());
    let mut frames = Video::new(time.clone(), changed.clone());
    let requests = frames.requests();
    let mut encoding = None;
    let mut encodings = None;
    let mut ready = Some(ready);
    let mut preparing = None;
    let result = async {
        let mut codec = mode.initial();
        let fallback = mode.flexible_floor() && VideoCodec::Vp8.supported();
        let prepared = initial(&capture, &control.video, settings, codec, execution,
            fallback.then_some(Duration::from_secs(4)), &mut cancelled).await;
        let (prepared, rtp) = match prepared {
            Err(error) if fallback && !error.is::<Aborted>() && !control.video.is_stopped() && !*cancelled.borrow() => {
                log::warn!(target: "piik.encoder", "H264 startup proof failed: {error:#}; trying VP8");
                codec = VideoCodec::Vp8;
                initial(&capture, &control.video, settings, codec, execution, None, &mut cancelled).await?
            }
            result => result?,
        };
        control.encoding.send_replace(Some((codec, mode, execution)));
        frames.set_codec(rtp)?;
        let encodings = encodings.insert(Encodings::new(time.clone(), changed.clone()));
        encoding = Some(prepared.encoding);
        let frame = prepared.first;
        let mut low = Video::new(time.clone(), changed.clone());
        // Keep the declared RIDs when the lower encoder is unavailable.
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("h".into(), frames.clone());
        install_lower(encodings, codec, &layers, &low, capture.encode_with_execution(settings.lower_layer(), codec, execution));
        let source = Source {
            id: source_id, publication_id, origin: SourceOrigin::Capture(source_candidates(&capture, mode, codec, execution)), kind: MediaKind::Video,
            layers: Some(layers.clone()),
            feed: SourceFeed::Video(frames.clone()),
        };
        published_source.send_replace(Some(source.clone()));
        tokio::select! {
            _ = control.video.stopped() => return Ok(()),
            _ = cancelled.changed() => return Ok(()),
            sent = ready_sources.send(SourceReady { source, media: InitialMedia::Video(frame, None) }) => sent?,
        }
        drop(ready_sources);
        drop(cancelled);
        let _ = ready.take().unwrap().send(Ok(()));
        encodings.baseline(codec, encoding.take().unwrap(), frames.clone(), requests);
        let mut ended = Ok(());
        while !encodings.pumps.is_empty() || preparing.is_some() {
            tokio::select! {
                _ = control.video.stopped() => return Ok(()),
                request = changes.recv(), if preparing.is_none() => {
                    let Some(request) = request else { return Ok(()); };
                    if request.result.is_closed() { continue; }
                    let (next_settings, next_mode, next_codec, next_execution) = match request.change {
                        VideoChange::Quality(next) => (next, mode, codec, execution),
                        VideoChange::Encoding(mode, next_execution) => {
                            let target = if mode.flexible_floor() { codec } else { mode.initial() };
                            if !target.supported() {
                                let _ = request.result.send(Err(anyhow!("capture_codec_unsupported")));
                                continue;
                            }
                            (settings, mode, target, next_execution)
                        }
                    };
                    if (next_settings, next_mode, next_codec, next_execution) == (settings, mode, codec, execution) {
                        let _ = request.result.send(Ok(codec));
                    } else if next_mode != mode && next_mode.flexible_floor() && next_execution == execution {
                        // Only the allowed upgrade families changed. Keep capture, floor and its consumers.
                        let candidates = source_candidates(&capture, next_mode, codec, execution);
                        mode = next_mode;
                        let changed = published_source.borrow().as_ref().unwrap().encoder_candidates() != candidates.as_ref();
                        if changed { publish_formats(&published_source, &route, &frames, candidates).await; }
                        control.encoding.send_replace(Some((codec, mode, execution)));
                        if let Some(output) = route.borrow().as_ref() { output.bandwidth.notify_one(); }
                        let _ = request.result.send(Ok(codec));
                    } else {
                        let candidate = capture.encode_with_execution(next_settings, next_codec, next_execution);
                        let target = if next_codec == codec { frames.clone() } else { Video::new(time.clone(), changed.clone()) };
                        let video = control.video.clone();
                        let manual = matches!(request.change, VideoChange::Encoding(..));
                        let next_low = if next_codec == codec { low.clone() } else { Video::new(time.clone(), changed.clone()) };
                        let incumbent_low = low.clone();
                        let capture = &capture;
                        preparing = Some(Box::pin(async move {
                            let mut request = request;
                            let prepared = async {
                                let high = prepare(candidate, &target, &video, next_codec, &mut request).await?;
                                let lower = if manual && incumbent_low.needed() {
                                    let candidate = capture.encode_with_execution(next_settings.lower_layer(), next_codec, next_execution);
                                    Some(prepare(candidate, &next_low, &video, next_codec, &mut request).await?)
                                } else { None };
                                Ok::<_, anyhow::Error>((high, lower))
                            }.await;
                            (request, prepared, target, next_low, next_settings, next_mode, next_codec, next_execution)
                        }));
                    }
                },
                prepared = async { preparing.as_mut().unwrap().await }, if preparing.is_some() => {
                    preparing = None;
                    let (request, prepared, target, next_low, next_settings, next_mode, next_codec, next_execution) = prepared;
                    let (prepared, prepared_low) = match prepared {
                        Ok(prepared) => prepared,
                        Err(error) => { let _ = request.result.send(Err(error)); continue; },
                    };
                    if request.result.is_closed() || control.video.is_stopped() {
                        let _ = stop(prepared.encoding).await;
                        continue;
                    }
                    let family_changed = codec != next_codec;
                    let encoding_changed = family_changed || execution != next_execution || mode != next_mode;
                    let next = demands.borrow().clone();
                    let candidates: Arc<[VideoCodec]> = if encoding_changed {
                        source_candidates(&capture, next_mode, next_codec, next_execution)
                    } else {
                        published_source.borrow().as_ref().unwrap().encoder_candidates().into()
                    };
                    if encoding_changed && !accepts_replacement(&next, &target, prepared_low.as_ref().map(|_| &next_low), &candidates) {
                        let _ = stop(prepared.encoding).await;
                        let _ = request.result.send(Err(anyhow!("capture_codec_not_negotiated")));
                        continue;
                    }
                    if next_settings.fps != settings.fps {
                        if let Err(error) = capture.set_fps(next_settings.fps).await {
                            let _ = stop(prepared.encoding).await;
                            let _ = request.result.send(Err(error));
                            continue;
                        }
                    }
                    let (lower, lower_first) = match prepared_low {
                        Some(prepared) => (Ok(prepared.encoding), Some(prepared.first)),
                        None => (capture.encode_with_execution(next_settings.lower_layer(), next_codec, next_execution), None),
                    };
                    if encoding_changed && low.needed() && lower.is_err() {
                        let _ = stop(prepared.encoding).await;
                        let _ = request.result.send(Err(lower.err().unwrap()));
                        continue;
                    }
                    if family_changed {
                        frames = target;
                        low = next_low;
                    }
                    mode = next_mode;
                    codec = next_codec;
                    execution = next_execution;
                    // Reuse the existing fresh-IDR admission boundary. A prepared
                    // AU can precede the incumbent's last sent source timestamp.
                    for demand in &next {
                        if let Some(input) = demand.input.upgrade() { input.resume_ordinary(None); input.set_active(false); }
                    }
                    let previous = std::mem::replace(encodings, Encodings::new(time.clone(), changed.clone()));
                    previous.stop().await;
                    ended = Ok(());
                    settings = next_settings;
                    encodings.baseline(codec, prepared.encoding, frames.clone(), frames.requests());
                    layers.insert("h".into(), frames.clone());
                    install_lower(encodings, codec, &layers, &low, lower);
                    control.video_settings.send_replace(settings);
                    publish_formats(&published_source, &route, &frames, candidates).await;
                    let next = current_demands(published_source.borrow().as_ref().unwrap(), &demands.borrow(), std::time::Instant::now());
                    let failed = encodings.reconcile(&next, None, |target, bitrate| {
                        encode_granted(&capture, settings, bitrate, target, execution)
                    }).await;
                    if let Some(first) = lower_first { low.write(first); }
                    frames.write(prepared.first);
                    control.encoding.send_replace(Some((codec, mode, execution)));
                    if let Some(output) = route.borrow().as_ref() { output.bandwidth.notify_one(); }
                    for (video, result) in failed {
                        report_failure(&route, &control.video, source_id, video, &layers, startup_codec(&result)).await?;
                        ended = result;
                    }
                    let _ = request.result.send(Ok(codec));
                },
                update = demands.changed() => {
                    if update.is_err() { return Ok(()); }
                    let next = current_demands(published_source.borrow().as_ref().unwrap(), &demands.borrow_and_update(), std::time::Instant::now());
                    let failed = encodings.reconcile(&next, None, |target, bitrate| {
                        encode_granted(&capture, settings, bitrate, target, execution)
                    }).await;
                    for (video, result) in failed {
                        report_failure(&route, &control.video, source_id, video, &layers, startup_codec(&result)).await?;
                        ended = result;
                    }
                },
                _ = changed.notified() => {},
                Some((video, result)) = encodings.pumps.next(), if !encodings.pumps.is_empty() => {
                    if let Some(result) = encodings.retired_or_failed(&video, result) {
                        report_failure(&route, &control.video, source_id, video, &layers, startup_codec(&result)).await?;
                        ended = result;
                    }
                }
            }
            // Adoption/closure can retire an encoder, but never retries a failed
            // allocation. Only a real change to demands starts another attempt.
            encodings.retire_unused();
        }
        ended
    }.await;
    if let Err(error) = &result {
        if !error.is::<Aborted>() {
            log::warn!(target: "piik.capture", "Capture ended: {error:#}");
        }
    }
    control.stop();
    if let Some(preparing) = preparing.take() {
        let (request, prepared, ..) = preparing.await;
        if let Ok((prepared, _)) = prepared {
            let _ = stop(prepared.encoding).await;
        }
        let _ = request.result.send(Err(anyhow!("capture_unavailable")));
    }
    drop(preparing);
    if let Some(encodings) = encodings {
        encodings.stop().await;
    }
    let result = if let Some(encoding) = encoding {
        result.and(stop(encoding).await)
    } else {
        result
    };
    let joined = tokio::task::spawn_blocking(move || capture.stop())
        .await
        .map_err(anyhow::Error::from)
        .and_then(|result| result);
    if let Err(error) = &joined {
        log::warn!(target: "piik.capture", "Capture cleanup failed: {error:#}");
    }
    let result = result.and(joined);
    let error = result.as_ref().err().map(|error| format!("{error:#}"));
    if let Some(ready) = ready {
        let _ = ready.send(result.and(Err(Aborted.into())));
    }
    CaptureOutput::event(&route, |publication_id| Event::CaptureEnded {
        publication_id, source: source_id,
    }).await;
    error
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::capture::{DegradationPreference, FrameTiming, Frames};

    #[tokio::test]
    async fn changing_bandwidth_during_codec_preparation_uses_the_latest_grant() -> Result<()> {
        use crate::media::{
            encodings::{demands, EncodingRequest},
            video::{EncodingDemand, VideoAllocation},
            RtpCodecParameters,
        };
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let changed = Arc::new(Notify::new());
        let incumbent = Video::new(time.clone(), changed.clone());
        let vp8 = Video::new(time.clone(), changed.clone());
        let h264 = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        incumbent.set_codec(h264.clone())?;
        let codecs = [
            RtpCodecParameters { rtp_codec: h264, payload_type: 108 },
            RtpCodecParameters { rtp_codec: RtpCodec { mime_type: "video/VP8".into(), clock_rate: 90_000, ..Default::default() }, payload_type: 96 },
        ];
        let reader = incumbent.subscribe();
        let frame = |bytes, at| crate::EncodedFrame { bytes, vp8: None, keyframe: true, presentation_time: at };
        incumbent.write(frame(vec![1; 125_000], now));
        let source = Source { id: Uuid::new_v4(), publication_id: Uuid::new_v4(), origin: SourceOrigin::Local,
            kind: MediaKind::Video, layers: None, feed: SourceFeed::Video(incumbent.clone()) };
        let resolve = |grant, codecs: &[RtpCodecParameters]| demands(&source, Uuid::nil(),
            vec![(String::new(), Arc::downgrade(&reader))],
            VideoAllocation { forwarding: grant, encoder_bps: 500_000 }, codecs, false, now + Duration::from_secs(2));
        let original = resolve(EncodingDemand::Limited(200_000), &codecs);
        assert_eq!(original[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(200_000).unwrap()));
        let first = frame(vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 0], now + Duration::from_secs(1));
        vp8.set_codec(first_codec(VideoCodec::Vp8, &first)?)?;
        let old = resolve(EncodingDemand::Limited(300_000), &codecs);
        let sample = now + Duration::from_secs(2);
        let switched = Source { origin: SourceOrigin::Capture(vec![VideoCodec::Vp8].into()),
            feed: SourceFeed::Video(vp8.clone()), ..source.clone() };
        // The new VP8 baseline is already compatible and initially has no measured cost.
        let forward = current_demands(&switched, &old, sample);
        assert_eq!(forward[0].encoding, EncodingRequest::Forward);
        assert!(forward[0].source.as_ref().unwrap().same(&vp8));
        vp8.write(frame(vec![1; 125_000], now));
        let next = current_demands(&switched, &old, sample);
        assert_eq!(next[0].encoding, EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(300_000).unwrap()));
        let paused = resolve(EncodingDemand::Paused, &codecs[1..]);
        assert!(accepts_replacement(&paused, &incumbent, None, &[VideoCodec::H264, VideoCodec::Vp8]));
        assert!(!accepts_replacement(&paused, &incumbent, None, &[VideoCodec::H264]));
        let manual = Source { origin: SourceOrigin::Capture(vec![VideoCodec::H264].into()), ..source.clone() };
        assert_eq!(current_demands(&manual, &paused, sample)[0].encoding, EncodingRequest::Paused);
        // Simulate a late Auto resolution delivered after manual H264 is current.
        let stale_vp8 = current_demands(&switched, &old, sample);
        let refreshed = current_demands(&manual, &stale_vp8, sample);
        assert_eq!(refreshed[0].encoding, EncodingRequest::Encode(VideoCodec::H264, std::num::NonZeroU32::new(300_000).unwrap()));
        let auto = Source { origin: SourceOrigin::Capture(vec![VideoCodec::H264, VideoCodec::Vp8].into()), ..manual.clone() };
        let vp8_only = demands(&auto, Uuid::nil(), vec![(String::new(), Arc::downgrade(&reader))],
            VideoAllocation { forwarding: EncodingDemand::Limited(300_000), encoder_bps: 300_000 }, &codecs[1..], false, sample);
        assert_eq!(vp8_only[0].encoding, EncodingRequest::Encode(VideoCodec::Vp8, std::num::NonZeroU32::new(300_000).unwrap()));
        assert_eq!(current_demands(&manual, &vp8_only, sample)[0].encoding, EncodingRequest::Paused);
        let carrier_reader = incumbent.subscribe_with_supply(true);
        let auto = Source { origin: SourceOrigin::Capture(vec![VideoCodec::H264, VideoCodec::Av1].into()), ..manual.clone() };
        let av1 = [RtpCodecParameters { rtp_codec: VideoCodec::Av1.matching_format(), payload_type: 45 }];
        let allocation = VideoAllocation { forwarding: EncodingDemand::Limited(300_000), encoder_bps: 300_000 };
        let carrier = demands(&auto, Uuid::new_v4(), vec![(String::new(), Arc::downgrade(&carrier_reader))],
            allocation, &av1, false, sample);
        assert_eq!(carrier[0].encoding, EncodingRequest::Encode(VideoCodec::Av1, 300_000.try_into().unwrap()));
        assert!(!carrier_reader.is_optional_trial());
        assert!(!accepts_replacement(&resolve(EncodingDemand::Original, &av1), &vp8, None, &[VideoCodec::Vp8]));
        let mut with_compatible_floor = resolve(EncodingDemand::Original, &codecs);
        with_compatible_floor.extend(carrier.clone());
        assert!(accepts_replacement(&with_compatible_floor, &vp8, None, &[VideoCodec::Vp8]));
        assert!(accepts_replacement(&with_compatible_floor, &incumbent, None, &[VideoCodec::H264]));
        assert_eq!(current_demands(&manual, &carrier, sample)[0].encoding, EncodingRequest::Paused);
        let affordable = Video::new(time.clone(), changed.clone());
        affordable.set_codec(first_codec(VideoCodec::Vp8, &first)?)?;
        affordable.write(frame(vec![1; 1_000], now));
        let affordable = Source { feed: SourceFeed::Video(affordable), ..switched.clone() };
        assert!(affordable.video().unwrap().bitrate(sample).is_some_and(|rate| rate > 0 && rate < 300_000));
        assert_eq!(current_demands(&affordable, &vp8_only, sample)[0].encoding, EncodingRequest::Forward);
        let mut pool = Encodings::new(time, changed);
        let mut worker = Some(Encoding::with_test_frame(first));
        let failures = pool.reconcile(&next, None, |codec, rate| {
            assert_eq!(codec, VideoCodec::Vp8);
            assert_eq!(rate, 300_000);
            Ok(worker.take().expect("one shared encoder for the current bitrate"))
        }).await;
        assert!(failures.is_empty() && worker.is_none());
        let (feed, received) = tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                received = reader.recv_with_source() => received.unwrap(),
                _ = pool.pumps.next() => panic!("worker ended before delivering the candidate AU"),
            }
        }).await?;
        assert_eq!(feed.codec().unwrap().mime_type, "video/VP8");
        assert!(received.keyframe && received.presentation_time > now);
        pool.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn failed_initial_lower_allocation_keeps_a_recoverable_rid() -> Result<()> {
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let changed = Arc::new(Notify::new());
        let high = Video::new(time.clone(), changed.clone());
        let low = Video::new(time.clone(), changed.clone());
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("h".into(), high.clone());
        let mut encodings = Encodings::new(time.clone(), changed.clone());
        install_lower(&mut encodings, VideoCodec::Vp8, &layers, &low, Err(anyhow!("encoder busy")));

        let old_inventory = layers.snapshot();
        assert_eq!(old_inventory[0].0, "q");
        assert!(old_inventory[0].1.is_none());
        assert!(old_inventory[1].1.as_ref().unwrap().same(&high));
        let incumbent = crate::media::video::Input::new(time, changed);
        let frame = crate::EncodedFrame {
            bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1],
            presentation_time: now + Duration::from_millis(1),
            keyframe: true,
            vp8: None,
        };
        install_lower(
            &mut encodings, VideoCodec::Vp8,
            &layers,
            &low,
            Ok(Encoding::with_test_frame(frame)),
        );
        let new_inventory = layers.snapshot();
        assert_eq!(new_inventory[0].0, old_inventory[0].0);
        assert!(new_inventory[0].1.as_ref().unwrap().same(&low));
        crate::media::video::Supply(layers.snapshot()).supply(
            &[("q".into(), incumbent.clone())],
            crate::media::video::EncodingDemand::Original,
            now,
        )?;
        let newcomer = low.subscribe();
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                result = async {
                    let a = incumbent.recv().await.unwrap();
                    let b = newcomer.recv().await.unwrap();
                    assert!(a.keyframe);
                    assert!(b.keyframe);
                } => result,
                _ = encodings.pumps.next() => panic!("supplied encoder ended before delivery"),
            }
        })
        .await?;
        encodings.stop().await;
        Ok(())
    }

    #[tokio::test]
    async fn candidate_family_admission_preserves_incumbent_feed_and_capture() -> Result<()> {
        let frames = Frames::new(FrameTiming::Source)?;
        let now = Instant::now();
        let incumbent = Video::new(SourceTime::local(now, SystemInstant::now(now)), Arc::new(Notify::new()));
        let incumbent_codec = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        incumbent.set_codec(incumbent_codec.clone())?;
        let candidate = Video::new(incumbent.time(), incumbent.changed());
        for independent in [false, true] {
            let frame = crate::EncodedFrame {
                presentation_time: now, keyframe: independent, vp8: None,
                bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 0],
            };
            let (result, _reply) = oneshot::channel();
            let prepared = prepare(Ok(Encoding::with_test_frame(frame)), &candidate, &frames.control(),
                VideoCodec::Vp8, &mut VideoSettingsRequest {
                    _editing: VideoEdit::begin(&watch::channel(0).0),
                    change: VideoChange::Encoding(VideoCodecMode::Vp8, EncodingExecution::Software), result,
                }).await;
            if independent {
                let prepared = prepared?;
                assert_eq!(candidate.codec().unwrap().mime_type, "video/VP8");
                stop(prepared.encoding).await?;
            } else {
                assert!(prepared.is_err());
                assert!(candidate.codec().is_none());
            }
            assert!(!frames.control().is_stopped());
            assert_eq!(incumbent.codec().unwrap().mime_type, incumbent_codec.mime_type);
        }
        Ok(())
    }

    #[tokio::test]
    async fn replacement_first_au_preserves_the_live_profile() -> Result<()> {
        let now = Instant::now();
        let video = Video::new(
            SourceTime::local(now, SystemInstant::now(now)),
            Arc::new(Notify::new()),
        );
        let original = [0x42, 0xe0, 0x1f];
        video.set_codec(RtpCodec::h264(original))?;
        let reader = video.subscribe();
        let frame = |profile: [u8; 3], tail: &[u8], ms| crate::EncodedFrame {
            bytes: [vec![0, 0, 1, 0x67], profile.to_vec(), tail.to_vec()].concat(),
            presentation_time: now + Duration::from_millis(ms),
            keyframe: true,
            vp8: None,
        };
        let control = Frames::new(FrameTiming::Source)?.control();
        let settings = Settings {
            width: 640,
            height: 360,
            fps: 30,
            bitrate: 500_000,
            degradation_preference: DegradationPreference::Balanced,
        };
        let recovery = &[0, 0, 1, 0x68, 1, 0, 0, 1, 0x65, 1][..];
        let mut next_ms = 1;
        for (profile, tail, compatible) in [
            (original, &[0, 0, 1, 0x65, 1][..], false),
            (original, &[0, 0, 1, 0x68, 1, 0, 0, 1, 0x61, 1], false),
            ([0x4d, 0, 0x1f], recovery, false),
            ([0x42, 0xe0, 0x32], recovery, true),
        ] {
            let candidate = Encoding::with_test_frame(frame(profile, tail, next_ms));
            next_ms += 1;
            let candidate_control = candidate.control();
            let (result, _receiver) = oneshot::channel();
            let prepared = prepare(
                Ok(candidate),
                &video,
                &control,
                VideoCodec::H264,
                &mut VideoSettingsRequest { _editing: VideoEdit::begin(&watch::channel(0).0), change: VideoChange::Quality(settings), result },
            )
            .await;
            assert_eq!(prepared.is_ok(), compatible, "candidate {profile:x?}");
            if let Ok(prepared) = prepared {
                stop(prepared.encoding).await?;
            } else {
                assert!(candidate_control.is_stopped());
                assert!(!control.is_stopped());
                video.write(frame(original, recovery, next_ms));
                let delivered = tokio::time::timeout(Duration::from_secs(1), reader.recv()).await?;
                assert_eq!(
                    delivered.unwrap().bytes,
                    frame(original, recovery, next_ms).bytes
                );
                next_ms += 1;
            }
        }
        Ok(())
    }
}
