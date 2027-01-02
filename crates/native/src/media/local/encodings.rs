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

pub(super) fn check_codec(codec: VideoCodec) -> Result<()> {
    // Optional formats prove availability with the actual encoder and first AU.
    anyhow::ensure!(codec.is_picture_candidate() || codec.supported(), "capture_codec_unsupported");
    Ok(())
}

fn replacement_codec(current: VideoCodec, mode: VideoCodecMode, execution: EncodingExecution) -> VideoCodec {
    if mode.flexible_floor() && !current.is_picture_candidate()
        && !(current == VideoCodec::Vp8 && execution == EncodingExecution::HardwareOnly)
    {
        current
    } else {
        mode.initial()
    }
}

fn can_retry_vp8(mode: VideoCodecMode, execution: EncodingExecution) -> bool {
    mode.flexible_floor() && execution != EncodingExecution::HardwareOnly && VideoCodec::Vp8.supported()
}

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
            || candidates.iter().any(|c| demand.accepts(&c.encoder_format()))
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

fn changed_demands(
    source: &watch::Sender<Option<Source>>,
    demands: &watch::Receiver<Vec<VideoDemand>>,
) -> Option<Vec<VideoDemand>> {
    match demands.has_changed() {
        Ok(false) => None,
        Ok(true) => Some(current_demands(
            source.borrow().as_ref().unwrap(), &demands.borrow(), std::time::Instant::now(),
        )),
        Err(_) => Some(Vec::new()),
    }
}

fn encode_granted(capture: &Capture, source: Settings, bitrate: u32, codec: VideoCodec, execution: EncodingExecution) -> Result<Encoding> {
    // The output type stays stable through grant changes and fitted-size changes.
    let codec = crate::capture::hevc_worker_codec(codec, source);
    capture.encode_with_execution(Settings { bitrate, ..source }, codec, execution)
}

fn encode_layer(
    capture: &Capture, settings: Settings, codec: VideoCodec, execution: EncodingExecution,
) -> Result<Encoding> {
    capture.encode_with_execution(settings, crate::capture::hevc_worker_codec(codec, settings), execution)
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
    let mut encoding = encode_layer(capture, settings, codec, execution)?;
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

// One live screen edit has one first-picture budget, including a required lower layer.
fn edit_deadline() -> tokio::time::Instant {
    tokio::time::Instant::now() + Duration::from_millis(piik_core::SCREEN_PREPARE_MS)
}

async fn prepare(
    candidate: Result<Encoding>,
    frames: &Video,
    control: &VideoControl,
    codec: VideoCodec,
    request: &mut VideoSettingsRequest,
    deadline: tokio::time::Instant,
) -> Result<Prepared> {
    let mut encoding = candidate?;
    let result = tokio::select! {
        biased;
        _ = control.stopped() => Err(anyhow!("capture_unavailable")),
        _ = request.result.closed() => Err(Aborted.into()),
        frame = tokio::time::timeout_at(deadline, encoding.recv()) => frame
            .map_err(|elapsed| anyhow::Error::new(elapsed).context("capture_edit_no_frame"))
            .and_then(|frame| frame.unwrap_or_else(|| Err(anyhow!("capture encoding ended before its first frame")))),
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

async fn prepare_required_lower(
    high: Prepared,
    candidate: Result<Encoding>,
    low: &Video,
    control: &VideoControl,
    codec: VideoCodec,
    request: &mut VideoSettingsRequest,
    deadline: tokio::time::Instant,
) -> Result<(Prepared, Option<Prepared>)> {
    match prepare(candidate, low, control, codec, request, deadline).await {
        Ok(lower) => Ok((high, Some(lower))),
        Err(error) => {
            let _ = stop(high.encoding).await;
            Err(error)
        }
    }
}

async fn discard_prepared(high: Prepared, low: Option<Prepared>) {
    if let Some(low) = low {
        let _ = tokio::join!(stop(low.encoding), stop(high.encoding));
    } else {
        let _ = stop(high.encoding).await;
    }
}

/// Run inside the pending edit so the incumbent pumps stay live while the room replies.
async fn confirm_encoding(
    request: &mut VideoSettingsRequest,
    video: &VideoControl,
    settings: Settings,
    previous: VideoCodecMode,
    next: VideoCodecMode,
    accepted: impl Fn() -> bool,
) -> Result<()> {
    anyhow::ensure!(accepted(), "capture_codec_not_negotiated");
    if previous.strict_codec() == next.strict_codec() {
        return Ok(());
    }
    let publish = request.publish.take().ok_or_else(|| anyhow!("capture_unavailable"))?;
    tokio::select! {
        biased;
        _ = video.stopped() => return Err(anyhow!("capture_unavailable")),
        _ = request.result.closed() => return Err(Aborted.into()),
        result = publish(publication_settings(settings, next)) => result?,
    }
    // A new reader can require a lower layer or an incompatible format during the round trip.
    if !accepted() {
        tokio::select! {
            biased;
            _ = video.stopped() => return Err(anyhow!("capture_unavailable")),
            result = publish(publication_settings(settings, previous)) => result?,
        }
        anyhow::bail!("capture_codec_not_negotiated");
    }
    Ok(())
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
            encodings.allocation_error(&error);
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

// On Windows the same source failure can reach us through the frame or
// encoder stop signal before we join its thread. Prefer the original cause.
fn capture_result(result: Result<()>, joined: Result<()>) -> Result<()> {
    match (result, joined) {
        #[cfg(windows)]
        (Err(copy), Err(cause)) if copy.is::<crate::capture::SourceFailure>() => Err(cause),
        (result, Err(other)) => {
            log::warn!(target: "piik.capture", "Capture thread failed: {other:#}");
            result.and(Err(other))
        }
        (result, Ok(())) => result,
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
        let fallback = can_retry_vp8(mode, execution);
        let prepared = initial(&capture, &control.video, settings, codec, execution,
            fallback.then_some(Duration::from_secs(4)), &mut cancelled).await;
        let (prepared, rtp) = match prepared {
            Err(error) if fallback && !error.is::<crate::capture::WorkerExecutableMissing>()
                    && !error.is::<Aborted>() && !control.video.is_stopped() && !*cancelled.borrow() => {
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
        install_lower(encodings, codec, &layers, &low, encode_layer(&capture, settings.lower_layer(), codec, execution));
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
                request = changes.recv(), if preparing.is_none() && encodings.previous.is_empty() => {
                    let Some(request) = request else { return Ok(()); };
                    if request.result.is_closed() { continue; }
                    let (next_settings, next_mode, next_codec, next_execution) = match request.change {
                        VideoChange::Quality(next) => (next, mode, codec, execution),
                        VideoChange::Encoding(mode, next_execution) => {
                            let target = replacement_codec(codec, mode, next_execution);
                            if let Err(error) = check_codec(target) {
                                let _ = request.result.send(Err(error));
                                continue;
                            }
                            (settings, mode, target, next_execution)
                        }
                    };
                    if (next_settings, next_mode, next_codec, next_execution) == (settings, mode, codec, execution) {
                        let _ = request.result.send(Ok(codec));
                    } else {
                        let keep_floor = next_mode != mode && next_mode.flexible_floor() && next_codec == codec && next_execution == execution;
                        // A strict encoder may report a new level after a quality or provider change.
                        let reuse = next_codec == codec && !codec.is_picture_candidate();
                        let target = if reuse { frames.clone() } else { Video::new(time.clone(), changed.clone()) };
                        let video = control.video.clone();
                        let prove_low = matches!(request.change, VideoChange::Encoding(..)) || next_codec.is_picture_candidate();
                        let next_low = if reuse { low.clone() } else { Video::new(time.clone(), changed.clone()) };
                        let incumbent_low = low.clone();
                        let readers = demands.clone();
                        let capture = &capture;
                        preparing = Some(Box::pin(async move {
                            let mut request = request;
                            let mut next_codec = next_codec;
                            let prepared = async {
                                if keep_floor {
                                    confirm_encoding(&mut request, &video, settings, mode, next_mode, || true).await?;
                                    return Ok(None);
                                }
                                let candidate = encode_layer(capture, next_settings, next_codec, next_execution);
                                let deadline = edit_deadline();
                                let high = match prepare(candidate, &target, &video, next_codec, &mut request, deadline).await {
                                    Err(error) if !error.is::<crate::capture::WorkerExecutableMissing>()
                                        && !error.is::<tokio::time::error::Elapsed>()
                                        && codec.is_picture_candidate() && can_retry_vp8(next_mode, next_execution)
                                        && !request.result.is_closed() && !video.is_stopped() => {
                                        next_codec = VideoCodec::Vp8;
                                        let candidate = encode_layer(capture, next_settings, next_codec, next_execution);
                                        prepare(candidate, &target, &video, next_codec, &mut request, deadline).await?
                                    }
                                    result => result?,
                                };
                                let (high, lower) = if prove_low && incumbent_low.needed() {
                                    let candidate = encode_layer(capture, next_settings.lower_layer(), next_codec, next_execution);
                                    prepare_required_lower(high, candidate, &next_low, &video, next_codec, &mut request, deadline).await?
                                } else {
                                    (high, None)
                                };
                                let formats = if !reuse || execution != next_execution || mode != next_mode {
                                    let candidates = source_candidates(capture, next_mode, next_codec, next_execution);
                                    let proved_low = lower.as_ref().map(|_| &next_low);
                                    let accepted = || (!incumbent_low.needed() || proved_low.is_some())
                                        && accepts_replacement(&readers.borrow(), &target, proved_low, &candidates);
                                    if let Err(error) = confirm_encoding(&mut request, &video, settings, mode, next_mode, accepted).await {
                                        discard_prepared(high, lower).await;
                                        return Err(error);
                                    }
                                    Some(candidates)
                                } else {
                                    None
                                };
                                Ok(Some((high, lower, formats)))
                            }.await;
                            (request, prepared, target, next_low, next_settings, next_mode, next_codec, next_execution)
                        }));
                    }
                },
                prepared = async { preparing.as_mut().unwrap().await }, if preparing.is_some() => {
                    preparing = None;
                    let (request, prepared, target, next_low, next_settings, next_mode, next_codec, next_execution) = prepared;
                    let (prepared, prepared_low, formats) = match prepared {
                        Ok(Some(prepared)) => prepared,
                        Ok(None) => {
                            if request.result.is_closed() || control.video.is_stopped() { continue; }
                            // Only the allowed upgrade families changed. Keep the floor and its consumers.
                            let candidates = source_candidates(&capture, next_mode, codec, execution);
                            mode = next_mode;
                            let changed = published_source.borrow().as_ref().unwrap().encoder_candidates() != candidates.as_ref();
                            if changed { publish_formats(&published_source, &route, &frames, candidates).await; }
                            control.encoding.send_replace(Some((codec, mode, execution)));
                            if let Some(output) = route.borrow().as_ref() { output.bandwidth.notify_one(); }
                            let _ = request.result.send(Ok(codec));
                            continue;
                        }
                        Err(error) => {
                            encodings.allocation_error(&error);
                            let _ = request.result.send(Err(error));
                            continue;
                        },
                    };
                    if request.result.is_closed() || control.video.is_stopped() {
                        discard_prepared(prepared, prepared_low).await;
                        continue;
                    }
                    let replace_feeds = !frames.same(&target);
                    let next = demands.borrow().clone();
                    let candidates = formats.unwrap_or_else(|| published_source.borrow().as_ref().unwrap().encoder_candidates().into());
                    if next_settings.fps != settings.fps {
                        if let Err(error) = capture.set_fps(next_settings.fps).await {
                            discard_prepared(prepared, prepared_low).await;
                            let _ = request.result.send(Err(error));
                            continue;
                        }
                    }
                    let (lower, lower_first) = match prepared_low {
                        Some(prepared) => (Ok(prepared.encoding), Some(prepared.first)),
                        None => (encode_layer(&capture, next_settings.lower_layer(), next_codec, next_execution), None),
                    };
                    if replace_feeds {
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
                    encodings.retire_previous(previous);
                    ended = Ok(());
                    settings = next_settings;
                    encodings.baseline(codec, prepared.encoding, frames.clone(), frames.requests());
                    layers.insert("h".into(), frames.clone());
                    install_lower(encodings, codec, &layers, &low, lower);
                    control.video_settings.send_replace(settings);
                    publish_formats(&published_source, &route, &frames, candidates).await;
                    let next = current_demands(published_source.borrow().as_ref().unwrap(), &demands.borrow_and_update(), std::time::Instant::now());
                    let failed = encodings.reconcile_current(&next, None, execution, || changed_demands(&published_source, &demands), |target, bitrate, execution| {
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
                _ = encodings.previous.next(), if !encodings.previous.is_empty() => {
                    if encodings.previous.is_empty() {
                        // Deferred encodes must use current readers and budgets.
                        demands.mark_changed();
                    }
                }
                update = demands.changed() => {
                    if update.is_err() { return Ok(()); }
                    let next = current_demands(published_source.borrow().as_ref().unwrap(), &demands.borrow_and_update(), std::time::Instant::now());
                    let failed = encodings.reconcile_current(&next, None, execution, || changed_demands(&published_source, &demands), |target, bitrate, execution| {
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
        if let Ok(Some((prepared, prepared_low, _))) = prepared {
            discard_prepared(prepared, prepared_low).await;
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
    let result = capture_result(result, joined);
    let error = result.as_ref().err().map(|error| format!("{error:#}"));
    if let Some(ready) = ready {
        let _ = ready.send(result.and(Err(Aborted.into())));
    }
    error
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::capture::{DegradationPreference, FrameTiming, Frames};

    #[test]
    fn capture_join_recovers_only_the_forwarded_source_error() {
        use crate::capture::{CaptureSupportFailure, SourceFailure};
        let support = || Err(anyhow!("local HRESULT").context(CaptureSupportFailure::Session(None)));
        let copy = || Err(anyhow::Error::msg(SourceFailure("source stopped".into())));
        let error = capture_result(copy(), support()).unwrap_err();
        assert!(error.is::<CaptureSupportFailure>());
        assert!(capture_result(copy(), Ok(())).unwrap_err().is::<SourceFailure>());
        assert!(capture_result(Err(Aborted.into()), support()).unwrap_err().is::<Aborted>());
        assert_eq!(capture_result(Err(anyhow!("source stopped")), support()).unwrap_err().to_string(), "source stopped");
        assert!(capture_result(Ok(()), support()).unwrap_err().is::<CaptureSupportFailure>());
    }

    #[tokio::test]
    async fn live_codec_metadata_waits_for_the_room_and_rechecks_current_readers() -> Result<()> {
        use piik_core::wire::StrictCodec;
        use VideoCodecMode::{Auto, StrictAv1, Vp8};
        let frames = Frames::new(FrameTiming::Source)?;
        let control = frames.control();
        let settings = Settings { width: 1280, height: 720, fps: 30, bitrate: 3_000_000,
            degradation_preference: DegradationPreference::Balanced };
        let (sent, mut reads) = mpsc::unbounded_channel();
        let request = |next| {
            let sent = sent.clone();
            let (result, reply) = oneshot::channel();
            let publish: PublishSettings = Box::new(move |settings| {
                let (ack, result) = oneshot::channel::<Result<()>>();
                sent.send((settings, ack)).unwrap();
                Box::pin(async move { result.await? })
            });
            (VideoSettingsRequest { change: VideoChange::Encoding(next, EncodingExecution::Auto),
                result, publish: Some(publish) }, reply)
        };
        let (mut edit, _reply) = request(StrictAv1);
        let accepted = std::cell::Cell::new(true);
        let apply = confirm_encoding(&mut edit, &control, settings, Vp8, StrictAv1, || accepted.get());
        tokio::pin!(apply);
        assert!(futures_util::poll!(&mut apply).is_pending());
        let (sent, ack) = reads.try_recv()?;
        assert_eq!(sent.strict_codec, Some(StrictCodec::Av1));
        accepted.set(false);
        ack.send(Ok(())).unwrap();
        assert!(futures_util::poll!(&mut apply).is_pending());
        let (restored, ack) = reads.try_recv()?;
        assert_eq!(restored.strict_codec, Some(StrictCodec::Vp8));
        ack.send(Ok(())).unwrap();
        assert_eq!(apply.await.unwrap_err().to_string(), "capture_codec_not_negotiated");

        let (mut edit, _reply) = request(Auto);
        let clear = confirm_encoding(&mut edit, &control, settings, Vp8, Auto, || true);
        tokio::pin!(clear);
        assert!(futures_util::poll!(&mut clear).is_pending());
        let (sent, ack) = reads.try_recv()?;
        assert_eq!(sent.strict_codec, None);
        ack.send(Err(anyhow!("room_rejected"))).unwrap();
        assert_eq!(clear.await.unwrap_err().to_string(), "room_rejected");
        assert!(!control.is_stopped());

        let (mut edit, _reply) = request(StrictAv1);
        let pending = confirm_encoding(&mut edit, &control, settings, Auto, StrictAv1, || true);
        tokio::pin!(pending);
        assert!(futures_util::poll!(&mut pending).is_pending());
        let (_, ack) = reads.try_recv()?;
        control.stop();
        assert!(tokio::time::timeout(Duration::from_secs(1), pending).await?.is_err());
        assert!(ack.send(Ok(())).is_err());
        Ok(())
    }

    #[cfg(panic = "unwind")]
    #[tokio::test]
    async fn capture_reports_exit_if_a_pending_settings_publisher_panics() -> Result<()> {
        tokio::time::timeout(Duration::from_secs(5), async {
            let now = Instant::now();
            let settings = Settings {
                width: 1280, height: 720, fps: 30, bitrate: 2_000_000,
                degradation_preference: DegradationPreference::Balanced,
            };
            let capture = Capture::with_test_encoders(move |_, _, _| {
                Ok(Encoding::with_test_frame(crate::EncodedFrame {
                    bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1],
                    presentation_time: now, keyframe: true, vp8: None,
                }))
            })?;
            let (video_requests, changes) = mpsc::channel(1);
            let control = Control {
                video: capture.control(),
                video_settings: watch::channel(settings).0,
                encoding: watch::channel(None).0,
                video_requests,
            };
            let publication = Uuid::new_v4();
            let video = Uuid::new_v4();
            let (ready, started) = oneshot::channel();
            let (sources, mut published) = mpsc::channel(1);
            let (events, mut reports) = mpsc::channel(2);
            let (output, route) = watch::channel(Some(CaptureOutput {
                publication, sources: sources.clone(), events, relay: Relay::default(),
                bandwidth: Arc::new(Notify::new()),
            }));
            let (_demands, requests) = watch::channel(Vec::new());
            let (_cancel, cancelled) = watch::channel(false);
            let task = Producer::spawn_video(video, route.clone(), run(
                capture, settings, VideoCodecMode::Vp8, EncodingExecution::Auto,
                publication, video, SourceTime::local(now, SystemInstant::now(now)),
                control.clone(), ready, sources, route, watch::channel(None).0,
                cancelled, requests, changes,
            ));
            started.await??;
            assert_eq!(published.recv().await.unwrap().source.id, video);

            // VP8 -> Auto keeps the working floor but publishes a change of strictness.
            let change = |publish: PublishSettings| control.configure_encoding(
                VideoCodecMode::Auto, EncodingExecution::Auto, Some(publish),
            );
            let refused = change(Box::new(|_| Box::pin(async { Err(anyhow!("room_rejected")) })));
            assert_eq!(refused.await.unwrap_err().to_string(), "room_rejected");
            assert!(!control.is_stopped() && reports.try_recv().is_err());

            // The source may have been rebound while the same producer remained live.
            let current = Uuid::new_v4();
            output.send_modify(|value| value.as_mut().unwrap().publication = current);
            let injected = change(Box::new(|_| Box::pin(async {
                tokio::task::yield_now().await;
                panic!("fixture publisher");
            })));
            assert!(injected.await.is_err());
            assert!(task.await.unwrap_err().is_panic());
            assert!(control.is_stopped());
            assert!(matches!(reports.try_recv(), Ok(Event::CaptureEnded { publication_id, source })
                if publication_id == current && source == video));
            assert!(reports.try_recv().is_err());
            Ok::<_, anyhow::Error>(())
        }).await?
    }

    #[test]
    fn strict_formats_are_proved_by_workers_and_never_reused_as_compatible_floors() -> Result<()> {
        use EncodingExecution::{Auto, HardwareOnly};
        use VideoCodecMode::{StrictAv1, StrictHevc};

        for mode in [StrictAv1, StrictHevc] {
            let target = replacement_codec(VideoCodec::H264, mode, Auto);
            check_codec(target)?;
            assert!(target.is_picture_candidate());
            assert!(!can_retry_vp8(mode, Auto));
            assert_eq!(mode.candidates(target, Auto), [target]);
            for flexible in [VideoCodecMode::Auto, VideoCodecMode::Av1, VideoCodecMode::Hevc] {
                assert_eq!(replacement_codec(target, flexible, Auto), VideoCodec::H264);
                assert_eq!(replacement_codec(VideoCodec::Vp8, flexible, Auto), VideoCodec::Vp8);
                assert!(can_retry_vp8(flexible, Auto));
                assert!(!can_retry_vp8(flexible, HardwareOnly));
                assert_eq!(replacement_codec(VideoCodec::Vp8, flexible, HardwareOnly), VideoCodec::H264);
            }
        }
        let settings = Settings {
            width: 1920, height: 1080, fps: 60, bitrate: 12_000_000,
            degradation_preference: DegradationPreference::Balanced,
        };
        let hevc = StrictHevc.initial();
        assert_eq!(crate::capture::hevc_worker_codec(hevc, settings),
            VideoCodec::Hevc { main_tier_ceiling: 123 });
        assert_eq!(crate::capture::hevc_worker_codec(hevc, settings.lower_layer()),
            VideoCodec::Hevc { main_tier_ceiling: 93 });
        Ok(())
    }

    #[tokio::test]
    async fn discard_signals_both_candidates_before_waiting_for_exit() {
        let candidate = || {
            let (release, gate) = std::sync::mpsc::channel();
            let encoding = Encoding::with_test_exit_gate(gate);
            let control = encoding.control();
            let first = crate::EncodedFrame {
                bytes: vec![1], keyframe: true, presentation_time: Instant::now(), vp8: None,
            };
            (Prepared { encoding, first }, control, release)
        };
        let (high, h, release_h) = candidate();
        let (low, q, release_q) = candidate();
        let mut discard = Box::pin(discard_prepared(high, Some(low)));
        let waiting = futures_util::poll!(&mut discard).is_pending();
        let stopped = (h.is_stopped(), q.is_stopped());
        // Release both threads before asserting, including on the serial implementation.
        let released = (release_h.send(()), release_q.send(()));
        if waiting { discard.await; }
        assert!(waiting && released.0.is_ok() && released.1.is_ok());
        assert_eq!(stopped, (true, true));
    }

    #[tokio::test(start_paused = true)]
    async fn strict_av1_edit_proves_both_layers_before_retiring_the_incumbent() -> Result<()> {
        let capture = Frames::new(FrameTiming::Source)?;
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let new_feed = || Video::new(time.clone(), Arc::new(Notify::new()));
        let incumbent = new_feed();
        let original = VideoCodec::H264.matching_format();
        incumbent.set_codec(original.clone())?;
        let high = new_feed();
        let low = new_feed();
        let (result, _reply) = oneshot::channel();
        let mut request = VideoSettingsRequest {
            change: VideoChange::Encoding(VideoCodecMode::StrictAv1, EncodingExecution::Auto),
            publish: None,
            result,
        };
        // Main/9/1 sequence and displayed-key prefix from media::av1.
        let key = vec![
            0x0a, 0x0f, 0, 0, 0, 0x4e, 0xab, 0xbf, 0xc3, 0x7e, 0, 0x10, 0xcc, 0x81, 0, 0x83, 2,
            0x32, 1, 0x10,
        ];
        let worker = |bytes| Encoding::with_test_frame(crate::EncodedFrame {
            bytes, keyframe: true, presentation_time: now, vp8: None,
        });
        let main = worker(key.clone());
        let main_control = main.control();
        let deadline = edit_deadline();
        let prepared = prepare(Ok(main), &high, &capture.control(), VideoCodec::Av1, &mut request, deadline).await?;
        assert_eq!(high.codec().unwrap().mime_type, "video/AV1");
        let wrong = worker(vec![0, 0, 1, 0x65, 1]);
        let wrong_control = wrong.control();
        assert!(prepare_required_lower(prepared, Ok(wrong), &low, &capture.control(), VideoCodec::Av1, &mut request, deadline).await.is_err());
        assert!(wrong_control.is_stopped());
        assert!(main_control.is_stopped());
        assert!(low.codec().is_none());
        assert_eq!(incumbent.codec(), Some(&original));
        assert!(!capture.control().is_stopped());

        // Hold the high layer until only one second remains for the required lower layer.
        for (cancel, device_lost) in [(false, false), (true, false), (true, true)] {
            let control = capture.control();
            let (result, mut reply) = oneshot::channel();
            request.result = result;
            let mut main = worker(key.clone());
            let first = main.recv().await.unwrap()?;
            let main_control = main.control();
            let deadline = edit_deadline();
            let mut pending = Box::pin(prepare(Ok(main), &high, &control, VideoCodec::Av1, &mut request, deadline));
            assert!(futures_util::poll!(&mut pending).is_pending());
            tokio::time::advance(Duration::from_millis(piik_core::SCREEN_PREPARE_MS) - Duration::from_secs(1)).await;
            main_control.test_output(1, first);
            let prepared = pending.await?;

            let (release, gate) = std::sync::mpsc::channel();
            let lower = Encoding::with_test_exit_gate(gate);
            let lower_control = lower.control();
            let mut pair = Box::pin(prepare_required_lower(
                prepared, Ok(lower), &low, &control, VideoCodec::Av1, &mut request, deadline,
            ));
            assert!(futures_util::poll!(&mut pair).is_pending());
            assert!(!lower_control.is_stopped() && !main_control.is_stopped());
            tokio::time::advance(Duration::from_secs(2)).await;
            // Make all applicable events ready before polling the owner again.
            if cancel { reply.close(); }
            if device_lost { capture.finish(Some("device lost".into())); }
            let waiting = futures_util::poll!(&mut pair).is_pending();
            let stopped = lower_control.is_stopped();
            release.send(())?;
            assert!(waiting && stopped);
            let error = pair.await.err().expect("silent lower layer admitted");
            if device_lost {
                assert_eq!(error.to_string(), "capture_unavailable");
            } else if cancel {
                assert!(error.is::<Aborted>());
            } else {
                assert!(error.is::<tokio::time::error::Elapsed>());
                assert_eq!(error.to_string(), "capture_edit_no_frame");
            }
            assert!(main_control.is_stopped() && low.codec().is_none());
            assert_eq!(control.is_stopped(), device_lost);
            assert_eq!(incumbent.codec(), Some(&original));
        }
        Ok(())
    }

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
        let carrier_reader = incumbent.subscribe_as(crate::media::video::Subscription::Carrier);
        let auto = Source { origin: SourceOrigin::Capture(vec![VideoCodec::H264, VideoCodec::Av1].into()), ..manual.clone() };
        let av1 = [RtpCodecParameters { rtp_codec: VideoCodec::Av1.matching_format(), payload_type: 45 }];
        let allocation = VideoAllocation { forwarding: EncodingDemand::Limited(300_000), encoder_bps: 300_000 };
        let carrier = demands(&auto, Uuid::new_v4(), vec![(String::new(), Arc::downgrade(&carrier_reader))],
            allocation, &av1, false, sample);
        assert_eq!(carrier[0].encoding, EncodingRequest::Encode(VideoCodec::Av1, 300_000.try_into().unwrap()));
        assert!(!carrier_reader.is_optional_trial());
        // A strict HEVC source can encode within the receiver's lower level.
        let hevc = VideoCodec::Hevc { main_tier_ceiling: 93 };
        let negotiated = [RtpCodecParameters { rtp_codec: hevc.matching_format(), payload_type: 46 }];
        let hevc_only = resolve(EncodingDemand::Original, &negotiated);
        let strict = VideoCodecMode::StrictHevc.initial();
        assert!(accepts_replacement(&hevc_only, &vp8, None, &[strict]));
        assert!(!accepts_replacement(&paused, &incumbent, None, &[strict]));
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

    #[cfg(windows)]
    #[tokio::test]
    async fn strict_av1_only_uses_software_for_auto_readers_outside_the_supplied_tier() -> Result<()> {
        use crate::media::{encodings::demands, video::{EncodingDemand, Input, VideoAllocation}, RtpCodecParameters};
        use EncodingExecution::{Auto, Hardware, HardwareOnly, Software};

        for (execution, software_fits) in [(Auto, true), (HardwareOnly, true), (Hardware, true), (Auto, false)] {
            tokio::time::timeout(Duration::from_secs(5), async {
                let now = Instant::now();
                let time = SourceTime::local(now, SystemInstant::now(now));
                let settings = Settings { width: 1280, height: 720, fps: 30, bitrate: 2_000_000,
                    degradation_preference: DegradationPreference::Balanced };
                // The primary's Main/9/1 and a Main/9/0 reader differ only in tier.
                let frame = move |lower: bool| {
                    let mut bytes = vec![0x0a, 0x0f, 0, 0, 0, 0x4e, 0xab, 0xbf, 0xc3, 0x7e,
                        0, 0x10, 0xcc, 0x81, 0, 0x83, 2, 0x32, 1, 0x10];
                    if lower { bytes[5] &= !0x04; }
                    crate::EncodedFrame { bytes, keyframe: true, presentation_time: now, vp8: None }
                };
                let (opened, mut workers) = mpsc::unbounded_channel();
                let capture = Capture::with_test_encoders(move |profile, codec, provider| {
                    assert_eq!(codec, VideoCodec::Av1);
                    let encoding = Encoding::with_test_frame(frame(provider == Software && software_fits));
                    assert!(opened.send((profile, provider, encoding.control())).is_ok());
                    Ok(encoding)
                })?;
                let (video_requests, changes) = mpsc::channel(1);
                let control = Control { video: capture.control(), video_settings: watch::channel(settings).0,
                    encoding: watch::channel(None).0, video_requests };
                let publication = Uuid::new_v4();
                let video = Uuid::new_v4();
                let (ready, started) = oneshot::channel();
                let (sources, mut source_events) = mpsc::channel(4);
                let (events, _reports) = mpsc::channel(4);
                let (output, route) = watch::channel(Some(CaptureOutput {
                    publication, sources: sources.clone(), events, relay: Relay::default(), bandwidth: Arc::new(Notify::new()),
                }));
                let (tx, rx) = watch::channel(Vec::new());
                let source = watch::channel(None).0;
                let (_cancel, cancelled) = watch::channel(false);
                let task = Producer::spawn_video(video, route.clone(), run(capture, settings, VideoCodecMode::StrictAv1, execution, publication,
                    video, time.clone(), control.clone(), ready, sources, route, source.clone(), cancelled, rx, changes));
                let mut producer = Producer { video, output, source, control, task: Some(task), demands: tx, system_audio: None };
                started.await??;
                let source = source_events.recv().await.unwrap().source;
                let (full, chosen, primary) = workers.recv().await.unwrap();
                assert_eq!((full, chosen), (settings, execution));
                assert_eq!(workers.recv().await.unwrap().1, execution);
                let inputs = [(); 3].map(|_| Input::new(time.clone(), Arc::new(Notify::new())));
                let mut next = Vec::new();
                for (index, reader) in inputs.iter().enumerate() {
                    let rtp_codec = first_codec(VideoCodec::Av1, &frame(index != 0))?;
                    next.extend(demands(&source, Uuid::new_v4(), vec![(String::new(), Arc::downgrade(reader))],
                        VideoAllocation { forwarding: EncodingDemand::Original, encoder_bps: 300_000 },
                        &[RtpCodecParameters { rtp_codec, payload_type: 45 }], false, now));
                }
                producer.set_demands(next.clone());
                let (profile, provider, worker) = workers.recv().await.unwrap();
                assert_eq!(profile.bitrate, 300_000);
                assert_eq!(provider, if execution == Auto { Software } else { execution });
                for input in &inputs[1..] {
                    assert_eq!(input.recv().await.is_some(), execution == Auto && software_fits);
                }
                producer.set_demands(next);
                primary.test_output(2, frame(false));
                assert!(inputs[0].recv_with_source().await.unwrap().0.same(source.video().unwrap()));
                assert!(!primary.is_stopped());
                assert!(producer.close().await.is_none());
                assert!(workers.try_recv().is_err() && worker.is_stopped());
                Ok::<_, anyhow::Error>(())
            }).await??;
        }
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn silent_quality_candidate_releases_the_next_edit() -> Result<()> {
        use std::sync::Mutex;

        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let settings = Settings {
            width: 1280, height: 720, fps: 30, bitrate: 2_000_000,
            degradation_preference: DegradationPreference::Balanced,
        };
        let stalled = Settings { bitrate: 1_800_000, ..settings };
        let next = Settings { bitrate: 1_600_000, ..settings };
        let (release, gate) = std::sync::mpsc::channel();
        let gate = Mutex::new(Some(gate));
        let (opened, mut workers) = mpsc::unbounded_channel();
        let capture = Capture::with_test_encoders(move |profile, _, _| {
            let encoding = if profile == stalled {
                Encoding::with_test_exit_gate(gate.lock().unwrap().take().unwrap())
            } else {
                Encoding::with_test_frame(crate::EncodedFrame {
                    bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1],
                    keyframe: true, presentation_time: now, vp8: None,
                })
            };
            assert!(opened.send((profile, encoding.control())).is_ok());
            Ok(encoding)
        })?;
        let (video_requests, changes) = mpsc::channel(1);
        let control = Control {
            video: capture.control(), encoding: watch::channel(None).0,
            video_settings: watch::channel(settings).0, video_requests,
        };
        let (ready, mut started) = oneshot::channel();
        let (sources, mut published) = mpsc::channel(4);
        let (_route, route) = watch::channel(None);
        let (_cancel, cancelled) = watch::channel(false);
        let (_requests, demands) = watch::channel(Vec::new());
        let mut owner = Box::pin(run(
            capture, settings, VideoCodecMode::Vp8, EncodingExecution::Software,
            Uuid::new_v4(), Uuid::new_v4(), time, control.clone(), ready, sources,
            route, watch::channel(None).0, cancelled, demands, changes,
        ));
        assert!(futures_util::poll!(&mut owner).is_pending());
        started.try_recv()??;
        let _source = published.try_recv()?;
        let (_, high) = workers.try_recv()?;
        let (_, low) = workers.try_recv()?;
        let mut edit = Box::pin(control.configure_published_video(stalled, async {
            panic!("unproved quality reached the room")
        }));
        assert!(futures_util::poll!(&mut edit).is_pending());
        assert!(futures_util::poll!(&mut owner).is_pending());
        let (profile, silent) = workers.try_recv()?;
        assert_eq!(profile, stalled);
        let mut queued = Box::pin(control.configure_video(next));
        assert!(futures_util::poll!(&mut queued).is_pending());
        assert_eq!(control.video_requests.capacity(), 0);

        let budget = Duration::from_millis(piik_core::SCREEN_PREPARE_MS);
        tokio::time::advance(budget - Duration::from_secs(1)).await;
        assert!(futures_util::poll!(&mut owner).is_pending());
        assert!(!silent.is_stopped() && workers.try_recv().is_err());
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(futures_util::poll!(&mut owner).is_pending());
        let expired = silent.is_stopped();
        let preserved = !high.is_stopped() && !low.is_stopped()
            && !control.is_stopped() && control.settings() == settings;
        // Unblock the worker before checking the red case or awaiting any join.
        release.send(())?;
        if !expired {
            control.stop();
            let _ = owner.await;
            anyhow::bail!("silent candidate still owns the edit after the screen preparation budget");
        }
        assert!(preserved);
        let (failure, success) = tokio::select! {
            done = &mut owner => panic!("capture ended during edit: {done:?}"),
            replies = async { tokio::join!(edit, queued) } => replies,
        };
        assert_eq!(failure.unwrap_err().to_string(), "capture_edit_no_frame");
        success?;
        assert_eq!(control.settings(), next);
        assert_eq!(workers.try_recv()?.0, next);
        assert_eq!(workers.try_recv()?.0, next.lower_layer());
        assert!(workers.try_recv().is_err());
        control.stop();
        assert!(owner.await.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn failed_primary_keeps_lower_supply_until_a_proved_settings_change() -> Result<()> {
        check_primary(None).await
    }

    #[tokio::test]
    async fn direct_viewer_keeps_receiving_while_the_old_lower_worker_exits() -> Result<()> {
        check_primary(Some(10)).await?;
        check_primary(Some(2)).await // Older than the last picture the viewer received.
    }

    async fn check_primary(gated_first: Option<u64>) -> Result<()> {
        use crate::media::{
            encodings::demands,
            video::{EncodingDemand, Input, VideoAllocation},
            RtpCodecParameters,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};

        tokio::time::timeout(Duration::from_secs(5), async {
            let now = Instant::now();
            let time = SourceTime::local(now, SystemInstant::now(now));
            let settings = Settings {
                width: 1280, height: 720, fps: 30, bitrate: 2_000_000,
                degradation_preference: DegradationPreference::Balanced,
            };
            let frame = move |ms| crate::EncodedFrame {
                bytes: vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1],
                presentation_time: now + Duration::from_millis(ms),
                keyframe: true,
                vp8: None,
            };
            let (opened, mut workers) = mpsc::unbounded_channel();
            let attempts = Arc::new(AtomicUsize::new(0));
            let count = attempts.clone();
            let (release, exit) = std::sync::mpsc::channel();
            let exit = std::sync::Mutex::new(Some(exit));
            let capture = Capture::with_test_encoders(move |profile, codec, execution| {
                assert_eq!(codec, VideoCodec::Vp8);
                assert_eq!(execution, EncodingExecution::Software);
                let index = count.fetch_add(1, Ordering::SeqCst);
                let encoding = match index {
                    0 => Encoding::with_test_frame(frame(1)),
                    1 if gated_first.is_some() => Encoding::with_test_exit_gate(exit.lock().unwrap().take().unwrap()),
                    1 => Encoding::with_test_frame(frame(3)),
                    2 => Encoding::with_test_startup_failure(),
                    3 => Encoding::with_test_frame(frame(gated_first.unwrap_or(10))),
                    4 => Encoding::with_test_frame(frame(11)),
                    _ => panic!("unrequested encoder allocation"),
                };
                assert!(opened.send((profile, encoding.control())).is_ok());
                Ok(encoding)
            })?;
            let (video_requests, changes) = mpsc::channel(1);
            let control = Control {
                video: capture.control(),
                video_settings: watch::channel(settings).0,
                encoding: watch::channel(None).0,
                video_requests,
            };
            let publication = Uuid::new_v4();
            let video = Uuid::new_v4();
            let (ready, started) = oneshot::channel();
            let (sources, mut source_events) = mpsc::channel(4);
            let (events, mut reports) = mpsc::channel(4);
            let (output, route) = watch::channel(Some(CaptureOutput {
                publication, sources: sources.clone(), events, relay: Relay::default(),
                bandwidth: Arc::new(Notify::new()),
            }));
            let (tx, rx) = watch::channel(Vec::new());
            let source = watch::channel(None).0;
            let (_cancel, cancelled) = watch::channel(false);
            let task = Producer::spawn_video(video, route.clone(), run(
                capture, settings, VideoCodecMode::Vp8, EncodingExecution::Software,
                publication, video, time.clone(), control.clone(), ready, sources,
                route, source.clone(), cancelled, rx, changes,
            ));
            let mut producer = Producer {
                video, output, source, control: control.clone(), task: Some(task),
                demands: tx, system_audio: None,
            };
            started.await??;
            let first = source_events.recv().await.unwrap();
            let layers = first.source.layers.as_ref().unwrap().clone();
            let high = first.source.video().unwrap().clone();
            let low = layers.snapshot()[0].1.clone().unwrap();
            let (primary_settings, primary) = workers.recv().await.unwrap();
            let (lower_settings, lower) = workers.recv().await.unwrap();
            assert_eq!((primary_settings, lower_settings), (settings, settings.lower_layer()));
            let reader = || Input::new(time.clone(), high.changed());
            let grant = |input: &Arc<Input>, rid: &str, forwarding| {
                demands(&first.source, Uuid::new_v4(), vec![(rid.into(), Arc::downgrade(input))],
                    VideoAllocation { forwarding, encoder_bps: 0 },
                    &[RtpCodecParameters { rtp_codec: first.source.codec().clone(), payload_type: 96 }],
                    false, Instant::now())
            };
            let ordinary = reader();
            producer.set_demands(grant(&ordinary, "", EncodingDemand::Original));
            primary.test_output(2, frame(2));
            let (feed, _) = ordinary.recv_with_source().await.unwrap();
            assert!(feed.same(&high));

            if let Some(proof) = gated_first {
                let changed = Settings { fps: 15, ..settings };
                // A rejected candidate must leave this same reader on the incumbent.
                assert!(control.configure_video(changed).await.is_err());
                assert!(workers.recv().await.unwrap().1.is_stopped());
                primary.test_output(3, frame(3));
                assert_eq!(ordinary.recv().await.unwrap().presentation_time, frame(3).presentation_time);

                let observe = async {
                    let (_, renewed) = workers.recv().await.unwrap();
                    let (_, next_low) = workers.recv().await.unwrap();
                    lower.stopped().await;
                    if proof < 3 {
                        while !renewed.take_test_keyframe_request() { tokio::task::yield_now().await; }
                        renewed.test_output(10, frame(10));
                    }
                    for ms in [10, 11] {
                        if ms == 11 { renewed.test_output(11, frame(11)); }
                        let (feed, au) = ordinary.recv_with_source().await.unwrap();
                        assert!(feed.same(&high) && au.keyframe);
                        assert_eq!(au.presentation_time, frame(ms).presentation_time);
                    }
                    (renewed, next_low)
                };
                let deliver = async {
                    let result = tokio::time::timeout(Duration::from_secs(2), observe).await;
                    release.send(()).unwrap();
                    result.expect("new pictures waited for the old lower worker")
                };
                let (applied, (renewed, next_low)) = tokio::join!(control.configure_video(changed), deliver);
                applied?;
                assert_eq!(attempts.load(Ordering::SeqCst), 5);
                assert!(producer.close().await.is_none());
                assert!(renewed.is_stopped() && next_low.is_stopped());
                return Ok(());
            }
            primary.fail_test_worker();
            let Some(Event::EncodingFailed { video: failed, retired_supply: Some(inventory), .. }) =
                reports.recv().await else { panic!("missing primary failure") };
            assert!(failed.same(&high));
            assert!(!inventory.with_retired(&failed, |exhausted| {
                ordinary.retire(&failed);
                exhausted
            }));
            assert!(layers.snapshot()[1].1.is_none());
            producer.set_demands(grant(&ordinary, "", EncodingDemand::Original));
            let (feed, _) = ordinary.recv_with_source().await.unwrap();
            assert!(feed.same(&low) && !ordinary.is_closed());

            // A new reader after a route change gets the surviving layer.
            producer.set_demands(Vec::new());
            while ordinary.is_active() { tokio::task::yield_now().await; }
            let rejoined = reader();
            producer.set_demands(grant(&rejoined, "", EncodingDemand::Limited(0)));
            while rejoined.is_active() { tokio::task::yield_now().await; }
            producer.set_demands(grant(&rejoined, "", EncodingDemand::Original));
            // The old receive can still consume a frame while the layer sleeps.
            // This test encoder emits only the single frame supplied here.
            while !rejoined.needs(&low) { tokio::task::yield_now().await; }
            lower.test_output(4, frame(4));
            let (feed, _) = rejoined.recv_with_source().await.unwrap();
            assert!(feed.same(&low));
            producer.request_pending_keyframes();
            control.configure_video(settings).await?;
            assert_eq!(attempts.load(Ordering::SeqCst), 2);
            assert!(layers.snapshot()[1].1.is_none());

            let changed = Settings { bitrate: 1_800_000, ..settings };
            assert!(control.configure_video(changed).await.is_err());
            let (_, rejected) = workers.recv().await.unwrap();
            assert!(rejected.is_stopped() && !lower.is_stopped());
            assert_eq!(producer.settings(), settings);
            lower.test_output(5, frame(5));
            assert!(rejoined.recv_with_source().await.unwrap().0.same(&low));

            // A declared h reader cannot borrow q. Only the worker may reinstall h.
            let upper = reader();
            producer.set_demands(grant(&upper, "h", EncodingDemand::Original));
            while upper.is_active() { tokio::task::yield_now().await; }
            control.configure_video(changed).await?;
            let (new_settings, renewed) = workers.recv().await.unwrap();
            let (new_low_settings, renewed_low) = workers.recv().await.unwrap();
            assert_eq!((new_settings, new_low_settings), (changed, changed.lower_layer()));
            assert!(lower.is_stopped());
            assert!(matches!(source_events.recv().await.unwrap().media, InitialMedia::AttachedVideo));
            let (feed, au) = upper.recv_with_source().await.unwrap();
            assert!(feed.same(&high) && au.keyframe && au.presentation_time == frame(10).presentation_time);
            assert!(!inventory.with_retired(&failed, |_| panic!("late failure retired replacement")));
            control.configure_video(changed).await?;
            assert_eq!(attempts.load(Ordering::SeqCst), 5);

            renewed.fail_test_worker();
            assert!(matches!(reports.recv().await, Some(Event::EncodingFailed { .. })));
            assert!(layers.snapshot()[1].1.is_none() && !renewed_low.is_stopped());
            assert!(producer.close().await.is_none());
            assert!(renewed_low.is_stopped() && control.is_stopped());
            assert!(matches!(reports.try_recv(), Ok(Event::CaptureEnded { publication_id, source })
                if publication_id == publication && source == video));
            assert!(reports.try_recv().is_err());
            assert!(control.configure_video(settings).await.is_err());
            assert_eq!(attempts.load(Ordering::SeqCst), 5);
            Ok::<_, anyhow::Error>(())
        }).await?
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
                    change: VideoChange::Encoding(VideoCodecMode::Vp8, EncodingExecution::Software), publish: None, result,
                }, edit_deadline()).await;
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
                &mut VideoSettingsRequest { change: VideoChange::Quality(settings), publish: None, result },
                edit_deadline(),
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
