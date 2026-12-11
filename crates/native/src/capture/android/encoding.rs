//! One MediaCodec/GL owner per encoding; one submitted image and two complete AUs.
use super::{
    frames::{Clock, Frames, RawFrame},
    graphics::Graphics,
    platform::{surface_encoder, SurfaceEncoder},
};
pub use crate::capture::encoding::{Encoding, EncodingControl};
use crate::{
    capture::{
        adaptation::{Input, QualityPolicy},
        encoding::{Shared, Work},
        processing_feedback::ProcessingFeedback, qp, ActualEncoderExecution, EncoderImplementation,
        EncodingExecution, Settings, VideoCodec,
    },
    media::clock::VIDEO_RTP_TICK_NS,
    EncodedFrame,
};
use anyhow::{anyhow, ensure, Context, Result};
use ndk::media::{
    media_codec::{DequeuedOutputBufferInfoResult, MediaCodec, MediaCodecDirection},
    media_format::MediaFormat,
};
use std::time::{Duration, Instant};

const NS_PER_MICROSECOND: u64 = 1_000;
const BUFFER_FLAG_CODEC_CONFIG: u32 = 2;
const BUFFER_FLAG_END_OF_STREAM: u32 = 4;
const BUFFER_FLAG_PARTIAL_FRAME: u32 = 8;

pub(super) fn mime(codec: VideoCodec) -> &'static str {
    match codec {
        VideoCodec::H264 => "video/avc",
        VideoCodec::Vp8 => "video/x-vnd.on2.vp8",
        VideoCodec::Hevc { .. } => "video/hevc",
        VideoCodec::Av1 => "video/av01",
    }
}

impl Encoding {
    pub(super) fn start(
        frames: Frames, settings: Settings, codec: VideoCodec, execution: EncodingExecution, capture_id: uuid::Uuid,
    ) -> Result<Self> {
        settings.validate()?;
        ensure!(settings.fps <= i32::MAX as u32, "invalid encoder FPS");
        ensure!(
            settings.bitrate <= i32::MAX as u32,
            "invalid encoder bitrate"
        );
        let runtime = tokio::runtime::Handle::try_current()?;
        Self::spawn("piik-android-encoding", move |shared| {
            log::info!(target: "piik.encoder", "Android encoder requested capture={capture_id} tid={} codec={codec:?} execution={execution:?}", unsafe { libc::gettid() });
            let result = run(shared, frames, settings, codec, execution, &runtime);
            match &result {
                Ok(()) => log::info!(target: "piik.encoder", "Android encoder finished tid={} codec={codec:?}", unsafe { libc::gettid() }),
                Err(error) => log::warn!(target: "piik.encoder", "Android encoder failed tid={} codec={codec:?}: {error:#}", unsafe { libc::gettid() }),
            }
            result
        })
    }
}

struct Codec {
    // Release the codec while its input surface and EGL resources remain alive.
    codec: MediaCodec,
    // Destroy the window EGL surface before releasing the codec's native window.
    graphics: Graphics,
    _window: ndk::native_window::NativeWindow,
    video_codec: VideoCodec,
    size: (u32, u32),
    config: Vec<u8>,
    qp: qp::H264,
    av1: crate::media::av1::Sequence,
    first_output: bool,
    implementation: Option<EncoderImplementation>,
}

enum StartupError {
    Provider {
        name: Option<String>,
        error: anyhow::Error,
    },
    Other(anyhow::Error),
}

impl From<anyhow::Error> for StartupError {
    fn from(error: anyhow::Error) -> Self {
        Self::Other(error)
    }
}

impl Codec {
    fn new(
        shared: &Shared,
        frames: &Frames,
        settings: Settings,
        video_codec: VideoCodec,
        execution: EncodingExecution,
    ) -> Result<Self> {
        let select = |execution| surface_encoder(mime(video_codec), Some(settings), execution);
        let attempt = if execution == EncodingExecution::Auto && video_codec == VideoCodec::Vp8 {
            Self::start(frames, settings, video_codec, execution, None)
        } else {
            match select(execution)? {
                Some(selection) => Self::start(frames, settings, video_codec, execution, Some(selection)),
                None => Err(StartupError::Provider {
                    name: None,
                    error: anyhow!("{video_codec:?} {execution:?} Surface encoder unavailable for requested format"),
                }),
            }
        };
        let (failed_name, error) = match attempt {
            Ok(codec) => return Ok(codec),
            Err(StartupError::Provider { name, error }) => (name, error),
            Err(StartupError::Other(error)) => return Err(error),
        };
        if execution == EncodingExecution::Software
            || (video_codec.is_picture_candidate()
                && !(execution == EncodingExecution::Auto && video_codec == VideoCodec::Av1))
        {
            return Err(error);
        }
        let Some(software) = select(EncodingExecution::Software)
            .with_context(|| format!("{error:#}; look up compatible {video_codec:?} software encoder"))?
        else {
            return Err(error);
        };
        if failed_name.as_deref() == Some(software.name.as_str())
            || shared.is_stopped()
            || frames.is_stopped()
        {
            return Err(error);
        }
        log::info!(target: "piik.encoder", "{video_codec:?} {execution:?} startup failed: {error:#}; trying software provider {}", software.name);
        Self::start(frames, settings, video_codec, EncodingExecution::Software, Some(software))
            .map_err(|failure| match failure {
                StartupError::Provider { error: fallback, .. } | StartupError::Other(fallback) => {
                    fallback.context(format!("{error:#}; {video_codec:?} software startup failed"))
                }
            })
    }

    fn start(
        frames: &Frames,
        settings: Settings,
        video_codec: VideoCodec,
        execution: EncodingExecution,
        selection: Option<SurfaceEncoder>,
    ) -> std::result::Result<Self, StartupError> {
        let mime = mime(video_codec);
        let create_codec = || {
            match &selection {
                Some(selection) => MediaCodec::from_codec_name(&selection.name),
                None => MediaCodec::from_encoder_type(mime),
            }
            .ok_or_else(|| StartupError::Provider {
                name: selection.as_ref().map(|selection| selection.name.clone()),
                error: anyhow!("{video_codec:?} {execution:?} encoder unavailable"),
            })
        };
        let mut codec = create_codec()?;
        let name = codec.name().context("read Android encoder name")?;
        let metadata = super::platform::encoder_metadata(&name, mime)?;
        let provider_error = |error: anyhow::Error| {
            let error = error.context(format!("Android encoder provider {name}"));
            if metadata.execution == Some(ActualEncoderExecution::Software) {
                return StartupError::Other(error);
            }
            StartupError::Provider { name: Some(name.clone()), error }
        };
        let cbr = metadata.cbr;
        log::info!(target: "piik.encoder",
            "Android encoder create tid={} codec={video_codec:?} execution={execution:?} size={}x{} fps={} bitrate={} mode={} provider={name}",
            unsafe { libc::gettid() },
            settings.width,
            settings.height,
            settings.fps,
            settings.bitrate,
            if cbr { "cbr" } else { "default" },
        );
        let mut format = MediaFormat::new();
        format.set_str("mime", mime);
        for (key, value) in [
            ("width", settings.width as i32),
            ("height", settings.height as i32),
            ("frame-rate", settings.fps as i32),
            ("bitrate", settings.bitrate as i32),
            ("color-format", 0x7F000789),
            // Match libwebrtc's long periodic interval while keeping MediaCodec initialization
            // compatible with encoders that reject a negative interval.
            ("i-frame-interval", 3600),
            ("priority", 0),
        ] {
            format.set_i32(key, value);
        }
        if cbr {
            format.set_i32("bitrate-mode", 2);
        }
        if matches!(video_codec, VideoCodec::H264 | VideoCodec::Hevc { .. }) {
            format.set_i32("max-bframes", 0);
        }
        if let Some((profile, level)) = selection.as_ref().and_then(|selection| selection.avc) {
            format.set_i32("profile", profile);
            format.set_i32("level", level);
            log::info!(target: "piik.encoder", "Android AVC encoder configuration provider={name} profile={profile} level={level}");
        }
        // Best-effort API 26+ encoder-only KEY_LATENCY ("latency" = 1); KEY_LOW_LATENCY
        // ("low-latency") is decoder-only per AOSP CCodecConfig. Drop and recreate a clean
        // codec without the key if a vendor HAL rejects it at configure().
        let mut low_latency = format
            .try_clone()
            .context("clone Android MediaFormat")
            .map_err(provider_error)?;
        low_latency.set_i32("latency", 1);
        if let Err(error) = codec.configure(&low_latency, None, MediaCodecDirection::Encoder) {
            log::info!(target: "piik.encoder", "Android encoder {name} rejected latency key ({error}); retrying without it");
            drop(codec);
            codec = create_codec()?;
            codec.configure(&format, None, MediaCodecDirection::Encoder)
                .context("configure Android MediaCodec")
                .map_err(provider_error)?;
        }
        let window = codec
            .create_input_surface()
            .context("create Android encoder input surface")
            .map_err(provider_error)?;
        let graphics = Graphics::new(frames.display.clone(), Some(&window), false)
            .context("initialize Android encoder graphics")?;
        codec.start()
            .context("start Android MediaCodec")
            .map_err(provider_error)?;
        Ok(Self {
            codec,
            graphics,
            _window: window,
            video_codec,
            size: (settings.width, settings.height),
            config: Vec::new(),
            qp: qp::H264::default(),
            av1: Default::default(),
            first_output: true,
            implementation: metadata.execution.map(|execution| EncoderImplementation {
                provider: Some(name),
                execution,
            }),
        })
    }
    fn bitrate(&self, value: u32) -> Result<()> {
        let mut params = MediaFormat::new();
        params.set_i32("video-bitrate", value.try_into()?);
        self.codec.set_parameters(params)?;
        Ok(())
    }
    fn submit(&self, raw: &RawFrame, nanos: i64, force: bool) -> Result<()> {
        // AOSP software AV1 and HEVC encoders can ignore later sync requests
        // if one is already set when the first input initializes the codec.
        if force && !self.first_output {
            let mut params = MediaFormat::new();
            params.set_i32("request-sync", 0);
            self.codec.set_parameters(params)?;
        }
        self.graphics.submit(&raw.image, self.size, nanos)
    }
    fn receive(
        &mut self,
        shared: &Shared,
        frames: &Frames,
        submitted_pts_us: Option<i64>,
        epoch: Instant,
    ) -> Result<Option<(EncodedFrame, Option<i32>, Option<i64>)>> {
        let mut bytes = Vec::new();
        let mut keyframe = false;
        loop {
            if shared.is_stopped() || frames.is_stopped() {
                return Ok(None);
            }
            match self
                .codec
                .dequeue_output_buffer(Duration::from_millis(10))?
            {
                DequeuedOutputBufferInfoResult::OutputFormatChanged => {
                    let format = self.codec.output_format();
                    log::info!(target: "piik.encoder",
                        "Android encoder output format tid={} codec={:?} width={:?} height={:?} profile={:?} level={:?} bitrate_mode={:?}",
                        unsafe { libc::gettid() }, self.video_codec, format.i32("width"),
                        format.i32("height"), format.i32("profile"), format.i32("level"), format.i32("bitrate-mode"));
                    self.config.clear();
                    if matches!(self.video_codec, VideoCodec::H264 | VideoCodec::Hevc { .. }) {
                        for key in ["csd-0", "csd-1"] {
                            if let Some(data) = format.buffer(key) {
                                ensure!(data.len() <= crate::media::MAX_AU - self.config.len(), "Android codec configuration exceeds source limit");
                                self.config.extend_from_slice(data);
                            }
                        }
                    } else if self.video_codec == VideoCodec::Av1 {
                        self.av1 = Default::default();
                        if let Some(data) = format.buffer("csd-0") {
                            av1_config(&mut self.av1, data)?;
                        }
                    }
                }
                DequeuedOutputBufferInfoResult::Buffer(buffer) => {
                    let info = buffer.info();
                    let flags = info.flags();
                    let pts = info.presentation_time_us();
                    let non_frame =
                        BUFFER_FLAG_CODEC_CONFIG | BUFFER_FLAG_END_OF_STREAM | BUFFER_FLAG_PARTIAL_FRAME;
                    let completed = (submitted_pts_us == Some(pts)
                        && flags & non_frame == 0
                        && (!bytes.is_empty() || info.size() > 0))
                        .then(|| epoch.elapsed().as_micros() as i64);
                    let data = buffer
                        .buffer()
                        .context("invalid codec buffer range")?;
                    if flags & BUFFER_FLAG_CODEC_CONFIG != 0 {
                        ensure!(data.len() <= crate::media::MAX_AU, "Android codec configuration exceeds source limit");
                        if matches!(self.video_codec, VideoCodec::H264 | VideoCodec::Hevc { .. }) {
                            self.config = data.to_vec();
                        } else if self.video_codec == VideoCodec::Av1 {
                            av1_config(&mut self.av1, data)?;
                        }
                    } else {
                        ensure!(data.len() <= crate::media::MAX_AU - bytes.len(), "Video access unit exceeds source limit");
                        bytes.extend_from_slice(data);
                        keyframe |= flags & 1 != 0;
                    }
                    self.codec.release_output_buffer(buffer, false)?;
                    ensure!(
                        bytes.len() + if keyframe { self.config.len() } else { 0 }
                            <= crate::media::MAX_AU,
                        "Video access unit exceeds source limit"
                    );
                    if flags & (BUFFER_FLAG_CODEC_CONFIG | BUFFER_FLAG_PARTIAL_FRAME) != 0 {
                        continue;
                    }
                    ensure!(
                        flags & BUFFER_FLAG_END_OF_STREAM == 0,
                        "unexpected encoder end of stream"
                    );
                    if bytes.is_empty() {
                        return Ok(None);
                    }
                    if matches!(self.video_codec, VideoCodec::H264 | VideoCodec::Hevc { .. }) {
                        ensure!(
                            bytes.starts_with(&[0, 0, 1]) || bytes.starts_with(&[0, 0, 0, 1]),
                            "encoder did not produce Annex B video"
                        );
                        if keyframe && !self.config.is_empty() {
                            let mut complete = self.config.clone();
                            complete.extend(bytes);
                            bytes = complete;
                        }
                    }
                    if self.video_codec == VideoCodec::Av1 {
                        keyframe = self.av1.prepare(&mut bytes, keyframe)?;
                    }
                    if std::mem::take(&mut self.first_output) {
                        log::info!(target: "piik.encoder",
                            "Android encoder first output tid={} codec={:?} keyframe={keyframe} bytes={}",
                            unsafe { libc::gettid() }, self.video_codec, bytes.len());
                        if self.video_codec == VideoCodec::H264 {
                            match crate::media::H264Sps::initial_codec(&bytes) {
                                Ok(format) => log::info!(
                                    target: "piik.encoder",
                                    "Android encoder first H264 format tid={} {}",
                                    unsafe { libc::gettid() },
                                    format.sdp_fmtp_line,
                                ),
                                Err(error) => log::warn!(target: "piik.encoder", "Android encoder first H264 format unavailable tid={}: {error:#}", unsafe { libc::gettid() }),
                            }
                        }
                    }
                    let qp = match self.video_codec {
                        VideoCodec::H264 => self.qp.parse(&bytes),
                        VideoCodec::Vp8 => qp::vp8(&bytes),
                        VideoCodec::Av1 | VideoCodec::Hevc { .. } => None,
                    };
                    return Ok(Some((
                        EncodedFrame {
                            vp8: None,
                            bytes,
                            keyframe,
                            presentation_time: frames.clock.project(pts * NS_PER_MICROSECOND as i64),
                        },
                        qp,
                        completed,
                    )));
                }
                _ => {}
            }
        }
    }
}
impl Drop for Codec {
    fn drop(&mut self) {
        log::info!(target: "piik.encoder",
            "Android encoder release tid={} codec={:?} size={}x{}",
            unsafe { libc::gettid() },
            self.video_codec,
            self.size.0,
            self.size.1
        );
    }
}

fn av1_config(sequence: &mut crate::media::av1::Sequence, data: &[u8]) -> Result<()> {
    ensure!(data.len() <= crate::media::MAX_AU, "Android AV1 configuration exceeds source limit");
    let obus = if data.first().is_some_and(|byte| byte & 0x80 != 0) {
        ensure!(data.len() >= 4 && data[0] == 0x81, "invalid Android AV1 configuration record");
        &data[4..]
    } else {
        data
    };
    sequence.configure(obus).context("read Android AV1 sequence configuration")
}

fn run(
    shared: &Shared,
    frames: Frames,
    settings: Settings,
    video_codec: VideoCodec,
    execution: EncodingExecution,
    runtime: &tokio::runtime::Handle,
) -> Result<()> {
    let mut codec: Option<Codec> = None;
    let mut previous_capture = None;
    let mut submitted: Option<(i64, i64)> = None;
    let mut bitrate = settings.bitrate;
    let epoch = Instant::now();
    let mut policy = QualityPolicy::new(video_codec, settings.degradation_preference, 0);
    let mut usage: Option<ProcessingFeedback> = None;
    let mut fps = settings.fps;
    let mut pending_keyframe = true;
    let mut cadence = crate::capture::cadence::Cadence::new(settings.fps);
    let mut rate = crate::capture::cadence::AdmissionRate::default();
    let mut dropper = crate::capture::frame_dropper::FrameDropper::new();
    dropper.set_rates(bitrate as f32 / 1000., settings.fps as f32);
    while let Some(work) = runtime.block_on(next(shared, &frames, previous_capture))? {
        let (raw, explicit) = match work {
            Work::Bitrate(value) => {
                bitrate = value;
                dropper.set_rates(value as f32 / 1000., rate.fps.unwrap_or(fps as f32));
                if let Some(codec) = &codec {
                    codec.bitrate(value)?;
                }
                continue;
            }
            Work::Frame(raw, force) => (raw, force),
        };
        if let Some(codec) = &codec {
            policy.tick(
                epoch.elapsed().as_millis() as u64,
                Input {
                    pixels: codec.size.0 * codec.size.1,
                    fps: rate.fps.map_or(0, |fps| fps.round() as u32),
                },
            );
            shared.publish_limitation(&policy);
        }
        let (w, h) = raw.image.size();
        let fitted = policy.restrictions().apply(
            Settings {
                bitrate,
                ..settings.fitted(w as f64, h as f64)
            },
            Some(settings.fps),
        );
        let (fitted, _) = video_codec.encoding_settings(fitted, Some(fitted.fps));
        if fps != fitted.fps {
            fps = fitted.fps;
            if let Some(usage) = &mut usage {
                usage.target_frame_rate(fps);
            }
            cadence.set_fps(fps);
            rate = crate::capture::cadence::AdmissionRate::default();
            dropper.set_rates(bitrate as f32 / 1000., fps as f32);
        }
        let fresh = previous_capture.is_none_or(|previous| raw.nanos > previous);
        previous_capture = Some(raw.nanos);
        let capture_timestamp = raw.nanos / 100;
        let mut force = explicit || pending_keyframe;
        if !force && !cadence.accept(capture_timestamp) {
            continue;
        }
        if fresh {
            if let Some(fps) = rate.observe(capture_timestamp) {
                dropper.set_rates(bitrate as f32 / 1000., fps);
            }
            dropper.leak(rate.fps.unwrap_or(fps as f32).round().max(1.) as u32);
            // Advance the drop schedule once per fresh input, including forced frames.
            if dropper.drop_frame() && !force {
                policy.report_drop();
                continue;
            }
        }
        if codec
            .as_ref()
            .is_none_or(|codec| codec.size != (fitted.width, fitted.height))
        {
            let previous = codec.take().and_then(|mut codec| codec.implementation.take());
            let next = Codec::new(shared, &frames, fitted, video_codec, execution)?;
            if previous != next.implementation {
                shared.retire_implementation();
                if previous.is_some() {
                    policy.clear_processing(epoch.elapsed().as_millis() as u64);
                    shared.publish_limitation(&policy);
                }
                usage = next.implementation.as_ref().map(|implementation| {
                    ProcessingFeedback::new(
                        implementation.execution,
                        fps,
                        epoch.elapsed().as_micros() as i64,
                    )
                });
            }
            codec = Some(next);
            force = true;
        }
        let mut nanos = raw.nanos;
        if let Some((last_capture, last_pts)) = submitted {
            if explicit && raw.nanos == last_capture {
                nanos = Clock::now();
            }
            // MediaCodec reports whole microseconds.
            const RTP_TICK_NS: i64 =
                (VIDEO_RTP_TICK_NS.div_ceil(NS_PER_MICROSECOND) * NS_PER_MICROSECOND) as i64;
            nanos = nanos.max(last_pts + RTP_TICK_NS);
        }
        let codec = codec.as_mut().unwrap();
        let input = Input {
            pixels: codec.size.0 * codec.size.1,
            fps: rate.fps.map_or(0, |fps| fps.round() as u32),
        };
        let started = usage.as_ref().map(|_| epoch.elapsed().as_micros() as i64);
        codec
            .submit(&raw, nanos, force)
            .context("submit Android encoder input")?;
        submitted = Some((raw.nanos, nanos));
        let pts_us = started.map(|_| nanos / NS_PER_MICROSECOND as i64);
        let first_output = codec.first_output;
        if let Some((frame, qp, completed)) = codec
            .receive(shared, &frames, pts_us, epoch)
            .context("receive Android encoder output")?
        {
            // One submit/receive pair owns the timing. Report only a matched pair so
            // missing outputs cannot accumulate unmatched starts in the estimator.
            if let Some((usage, (started, completed))) = usage.as_mut().zip(started.zip(completed)) {
                let id = usage.started(input, started, &mut policy);
                usage.completed(id, input, completed, &mut policy);
            }
            if first_output {
                if let Some(implementation) = &codec.implementation {
                    shared.publish_implementation(implementation.clone());
                }
            }
            policy.report_encoded(qp, epoch.elapsed().as_micros() as u64);
            pending_keyframe = force && !frame.keyframe;
            dropper.fill(frame.bytes.len(), !frame.keyframe);
            if !shared.push(frame) {
                break;
            }
        } else {
            if !shared.is_stopped() && !frames.is_stopped() {
                policy.report_unconfirmed_drop();
            }
            pending_keyframe = force;
        }
    }
    Ok(())
}

async fn next(
    shared: &Shared,
    frames: &Frames,
    previous: Option<i64>,
) -> Result<Option<Work<RawFrame>>> {
    shared
        .next(
            |keyframe| frames.recv_after(if keyframe { None } else { previous }),
            || frames.stopped(),
        )
        .await
}
