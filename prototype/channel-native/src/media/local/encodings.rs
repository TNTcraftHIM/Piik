//! Capture startup and shutdown; encoder selection is shared with relay derivation.
use super::*;
use crate::{
    capture::Encoding,
    media::{
        encodings::{stop, Encodings},
        video::Layers,
    },
};
use futures_util::{future::Aborted, StreamExt};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

struct Prepared {
    encoding: Encoding,
    first: crate::EncodedFrame,
}

/// Negotiation constrains formats. The live bandwidth grant separately tells
/// the pool which bitrate to reuse or allocate when the new family commits.
fn accepts_replacement(demands: &[VideoDemand], high: &Video, incumbent_low: &Video, low: Option<&Video>) -> bool {
    demands.iter().all(|demand| {
        let forwarding_low = demand.encoding == crate::media::encodings::EncodingRequest::Forward
            && demand.source.as_ref().is_some_and(|feed| feed.same(incumbent_low));
        let feed = if forwarding_low { low.unwrap_or(high) } else { high };
        demand.codecs.is_empty() || feed.codec().is_some_and(|codec| demand.accepts(codec))
    })
}

fn first_codec(codec: VideoCodec, frame: &crate::EncodedFrame) -> Result<RtpCodec> {
    anyhow::ensure!(
        frame.keyframe,
        "capture encoding did not start independently"
    );
    match codec {
        VideoCodec::H264 => H264Sps::initial_codec(&frame.bytes),
        VideoCodec::Vp8 => Ok(RtpCodec {
            mime_type: "video/VP8".into(),
            clock_rate: 90_000,
            ..Default::default()
        }),
    }
}

fn encode(capture: &Capture, settings: Settings, codec: VideoCodec, execution: EncodingExecution) -> Result<Encoding> {
    #[cfg(target_os = "windows")]
    return capture.encode_with_execution(settings, codec, execution);
    #[cfg(not(target_os = "windows"))]
    {
        execution.validate()?;
        capture.encode(settings, codec)
    }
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
    let mut encoding = encode(capture, settings, codec, execution)?;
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
    layers: &Layers,
    low: &Video,
    candidate: Result<Encoding>,
) {
    match candidate {
        Ok(encoding) => {
            layers.insert("q".into(), low.clone());
            encodings.supplied(encoding, low.clone());
        }
        Err(error) => {
            layers.remove("q");
            eprintln!("Native lower source encoding unavailable: {error:#}");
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
) -> Result<()> {
    // SourceReady and failure events have separate queues. Retire the shared
    // inventory here even when the Driver has not registered SourceReady yet.
    let retired_supply = layers.retire(&video).then(|| layers.clone());
    tokio::select! {
        biased;
        _ = capture.stopped() => Ok(()),
        _ = CaptureOutput::event(route, |publication_id| Event::EncodingFailed { publication_id, source, video, retired_supply }) => Ok(()),
    }
}

pub(super) async fn run(
    capture: Capture,
    mut settings: Settings,
    mode: VideoCodecMode,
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
        let fallback = mode == VideoCodecMode::Auto && VideoCodec::Vp8.supported();
        let prepared = initial(&capture, &control.video, settings, codec, execution,
            fallback.then_some(Duration::from_secs(4)), &mut cancelled).await;
        let (prepared, rtp) = match prepared {
            Err(error) if fallback && !error.is::<Aborted>() && !control.video.is_stopped() && !*cancelled.borrow() => {
                eprintln!("Native Auto H264 startup was not proved: {error:#}; trying VP8");
                log::warn!(target: "piik.encoder", "H264 startup proof failed: {error:#}");
                codec = VideoCodec::Vp8;
                initial(&capture, &control.video, settings, codec, execution, None, &mut cancelled).await?
            }
            result => result?,
        };
        control.encoding.send_replace(Some((codec, execution)));
        frames.set_codec(rtp)?;
        let encodings = encodings.insert(Encodings::new(time.clone(), changed.clone(), codec));
        encoding = Some(prepared.encoding);
        let frame = prepared.first;
        let mut low = Video::new(time.clone(), changed.clone());
        // Keep the declared RIDs when the lower encoder is unavailable.
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("h".into(), frames.clone());
        install_lower(encodings, &layers, &low, encode(&capture, settings.lower_layer(), codec, execution));
        let source = Source {
            id: source_id, publication_id, origin: SourceOrigin::Local, kind: MediaKind::Video,
            layers: Some(layers.clone()),
            feed: SourceFeed::Video(frames.clone()),
        };
        published_source.send_replace(Some(source.clone()));
        tokio::select! {
            _ = control.video.stopped() => return Ok(()),
            _ = cancelled.changed() => return Ok(()),
            sent = ready_sources.send(SourceReady { source, media: InitialMedia::Video(frame) }) => sent?,
        }
        drop(ready_sources);
        drop(cancelled);
        let _ = ready.take().unwrap().send(Ok(()));
        encodings.baseline(encoding.take().unwrap(), frames.clone(), requests);
        let mut ended = Ok(());
        while !encodings.pumps.is_empty() || preparing.is_some() {
            tokio::select! {
                _ = control.video.stopped() => return Ok(()),
                request = changes.recv(), if preparing.is_none() => {
                    let Some(request) = request else { return Ok(()); };
                    if request.result.is_closed() { continue; }
                    let (next_settings, next_codec, next_execution) = match request.change {
                        VideoChange::Quality(next) => (next, codec, execution),
                        VideoChange::Encoding(mode, next_execution) => {
                            let target = if mode == VideoCodecMode::Auto { codec } else { mode.initial() };
                            if !target.supported() {
                                let _ = request.result.send(Err(anyhow!("capture_codec_unsupported")));
                                continue;
                            }
                            (settings, target, next_execution)
                        }
                    };
                    if (next_settings, next_codec, next_execution) == (settings, codec, execution) {
                        let _ = request.result.send(Ok(codec));
                    } else {
                        let candidate = encode(&capture, next_settings, next_codec, next_execution);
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
                                    let candidate = encode(capture, next_settings.lower_layer(), next_codec, next_execution);
                                    Some(prepare(candidate, &next_low, &video, next_codec, &mut request).await?)
                                } else { None };
                                Ok::<_, anyhow::Error>((high, lower))
                            }.await;
                            (request, prepared, target, next_low, next_settings, next_codec, next_execution)
                        }));
                    }
                },
                prepared = async { preparing.as_mut().unwrap().await }, if preparing.is_some() => {
                    preparing = None;
                    let (request, prepared, target, next_low, next_settings, next_codec, next_execution) = prepared;
                    let (prepared, prepared_low) = match prepared {
                        Ok(prepared) => prepared,
                        Err(error) => { let _ = request.result.send(Err(error)); continue; },
                    };
                    if request.result.is_closed() || control.video.is_stopped() {
                        let _ = stop(prepared.encoding).await;
                        continue;
                    }
                    let family_changed = codec != next_codec;
                    let encoding_changed = family_changed || execution != next_execution;
                    let mut next = demands.borrow().clone();
                    if encoding_changed && !accepts_replacement(&next, &target, &low, prepared_low.as_ref().map(|_| &next_low)) {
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
                        None => (encode(&capture, next_settings.lower_layer(), next_codec, next_execution), None),
                    };
                    if encoding_changed && low.needed() && lower.is_err() {
                        let _ = stop(prepared.encoding).await;
                        let _ = request.result.send(Err(lower.err().unwrap()));
                        continue;
                    }
                    if family_changed {
                        for demand in &mut next {
                            if let Some(feed) = &demand.source {
                                if feed.same(&frames) { demand.source = Some(target.clone()); }
                                else if feed.same(&low) { demand.source = Some(next_low.clone()); }
                            }
                        }
                        frames = target;
                        low = next_low;
                    }
                    codec = next_codec;
                    execution = next_execution;
                    // Reuse the existing fresh-IDR admission boundary. A prepared
                    // AU can precede the incumbent's last sent source timestamp.
                    for demand in &next {
                        if let Some(input) = demand.input.upgrade() { input.set_active(false); }
                    }
                    let previous = std::mem::replace(encodings, Encodings::new(time.clone(), changed.clone(), codec));
                    previous.stop().await;
                    ended = Ok(());
                    settings = next_settings;
                    encodings.baseline(prepared.encoding, frames.clone(), frames.requests());
                    layers.insert("h".into(), frames.clone());
                    install_lower(encodings, &layers, &low, lower);
                    control.video_settings.send_replace(settings);
                    let failed = encodings.reconcile(&next, None, |bitrate| {
                        encode(&capture, Settings { bitrate, ..settings }, codec, execution)
                    }).await;
                    if family_changed {
                        let mut source = published_source.borrow().as_ref().unwrap().clone();
                        source.feed = SourceFeed::Video(frames.clone());
                        published_source.send_replace(Some(source.clone()));
                        let output = route.borrow().clone();
                        if let Some(output) = output {
                            source.publication_id = output.publication;
                            let _ = output.sources.send(SourceReady { source, media: InitialMedia::AttachedVideo }).await;
                        }
                    }
                    if let Some(first) = lower_first { low.write(first); }
                    frames.write(prepared.first);
                    control.encoding.send_replace(Some((codec, execution)));
                    if let Some(output) = route.borrow().as_ref() { output.bandwidth.notify_one(); }
                    for (video, result) in failed {
                        ended = result;
                        report_failure(&route, &control.video, source_id, video, &layers).await?;
                    }
                    let _ = request.result.send(Ok(codec));
                },
                update = demands.changed() => {
                    if update.is_err() { return Ok(()); }
                    let next = demands.borrow_and_update().clone();
                    let failed = encodings.reconcile(&next, None, |bitrate| {
                        encode(&capture, Settings { bitrate, ..settings }, codec, execution)
                    }).await;
                    for (video, result) in failed {
                        ended = result;
                        report_failure(&route, &control.video, source_id, video, &layers).await?;
                    }
                },
                _ = changed.notified() => {},
                Some((video, result)) = encodings.pumps.next(), if !encodings.pumps.is_empty() => {
                    if let Some(result) = encodings.retired_or_failed(&video, result) {
                        ended = result;
                        report_failure(&route, &control.video, source_id, video, &layers).await?;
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
            VideoAllocation { forwarding: grant, encoder_bps: 500_000 }, codecs, now + Duration::from_secs(2));
        let original = resolve(EncodingDemand::Limited(200_000), &codecs);
        assert_eq!(original[0].encoding, EncodingRequest::Encode(200_000));
        let first = frame(vec![0x10, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0], now + Duration::from_secs(1));
        vp8.set_codec(first_codec(VideoCodec::Vp8, &first)?)?;
        let next = resolve(EncodingDemand::Limited(300_000), &codecs);
        assert_eq!(next[0].encoding, EncodingRequest::Encode(300_000));
        assert!(accepts_replacement(&next, &vp8, &incumbent, None));
        assert!(!accepts_replacement(&resolve(EncodingDemand::Paused, &codecs[..1]), &vp8, &incumbent, None));
        let newly_needed = resolve(EncodingDemand::Original, &codecs);
        assert!(accepts_replacement(&newly_needed, &vp8, &incumbent, None));
        assert!(!accepts_replacement(&resolve(EncodingDemand::Original, &codecs[..1]), &vp8, &incumbent, None));
        let mut pool = Encodings::new(time, changed, VideoCodec::Vp8);
        let mut worker = Some(Encoding::with_test_frame(first));
        let failures = pool.reconcile(&next, None, |rate| {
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
        let mut encodings = Encodings::new(time.clone(), changed.clone(), VideoCodec::Vp8);
        install_lower(&mut encodings, &layers, &low, Err(anyhow!("encoder busy")));

        let old_inventory = layers.snapshot();
        assert_eq!(old_inventory[0].0, "q");
        assert!(old_inventory[0].1.is_none());
        assert!(old_inventory[1].1.as_ref().unwrap().same(&high));
        let incumbent = crate::media::video::Input::new(time, changed);
        let frame = crate::EncodedFrame {
            bytes: vec![1],
            presentation_time: now + Duration::from_millis(1),
            keyframe: true,
            vp8: None,
        };
        install_lower(
            &mut encodings,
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
                bytes: vec![0x10, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0],
            };
            let (result, _reply) = oneshot::channel();
            let prepared = prepare(Ok(Encoding::with_test_frame(frame)), &candidate, &frames.control(),
                VideoCodec::Vp8, &mut VideoSettingsRequest {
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
                &mut VideoSettingsRequest { change: VideoChange::Quality(settings), result },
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
