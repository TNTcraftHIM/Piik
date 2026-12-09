//! Each encoding owns its pipeline, bus and bounded complete-AU output.
use super::{message_error, Clock, Frames, Pipeline, RawFrame};
use crate::capture::{
    adaptation::{Input, QualityPolicy},
    cadence::{AdmissionRate, Cadence},
    frame_dropper::FrameDropper,
    processing_feedback::ProcessingFeedback,
    qp,
    ActualEncoderExecution, EncoderImplementation, EncodingExecution, FrameTiming, Settings,
    VideoCodec, KEYFRAME_INTERVAL_FRAMES,
};
use crate::{media::clock::VIDEO_RTP_TICK_NS, EncodedFrame};
use anyhow::{anyhow, bail, ensure, Context as _, Result};
use futures_util::{SinkExt, StreamExt};
use gst::{glib, prelude::*};
use std::{
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tokio::sync::Notify;

#[derive(Default)]
struct State {
    stop: bool,
    done: bool,
    limitation: Option<crate::capture::adaptation::LimitationDurations>,
    aom_output: bool,
    error: Option<String>,
    force: bool,
    bitrate: Option<u32>,
}
#[derive(Default)]
struct Shared {
    encoder: u64,
    state: Mutex<State>,
    changed: Notify,
    available: Notify,
}
impl Shared {
    fn stop(&self) {
        self.state.lock().unwrap().stop = true;
        self.changed.notify_waiters();
    }
    fn supervise(&self, work: impl FnOnce() -> Result<()>) -> Result<()> {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
            .unwrap_or_else(|_| Err(anyhow!("encoding worker panicked")));
        self.finish(&result);
        result
    }
    fn finish(&self, result: &Result<()>) {
        if let Err(error) = result {
            log::warn!(target: "piik.encoder", "Linux encoding ended: {error:#}");
        }
        let mut state = self.state.lock().unwrap();
        state.stop = true;
        state.done = true;
        if state.error.is_none() {
            state.error = result.as_ref().err().map(|error| format!("{error:#}"));
        }
        drop(state);
        self.changed.notify_waiters();
        self.available.notify_waiters();
    }
}
#[derive(Clone)]
pub struct EncodingControl(Arc<Shared>);
impl EncodingControl {
    pub(crate) fn implementation_reader(
        &self,
    ) -> impl Fn() -> Option<EncoderImplementation> + Send + Sync {
        let worker = Arc::downgrade(&self.0);
        move || {
            let worker = worker.upgrade()?;
            let state = worker.state.lock().ok()?;
            (!state.stop && state.aom_output).then(|| EncoderImplementation {
                provider: Some("libaom".into()),
                execution: ActualEncoderExecution::Software,
            })
        }
    }

    pub(crate) fn limitation_reader(&self) -> impl Fn() -> Option<crate::capture::adaptation::LimitationReading> + Send + Sync {
        let worker = Arc::downgrade(&self.0);
        move || {
            let worker = worker.upgrade()?;
            let state = worker.state.lock().ok()?;
            if state.stop { return None; }
            Some(crate::capture::adaptation::LimitationReading { encoder: worker.encoder, durations: state.limitation? })
        }
    }
    pub fn stop(&self) {
        self.0.stop();
    }
    pub fn is_stopped(&self) -> bool {
        self.0.state.lock().unwrap().stop
    }
    pub async fn stopped(&self) {
        loop {
            let changed = self.0.changed.notified();
            if self.is_stopped() {
                return;
            }
            changed.await;
        }
    }
    pub fn force_keyframe(&self) -> Result<()> {
        let mut state = self.0.state.lock().unwrap();
        ensure!(!state.stop, "encoding stopped");
        state.force = true;
        drop(state);
        self.0.changed.notify_waiters();
        Ok(())
    }
    pub fn set_bitrate(&self, bitrate: u32) -> Result<()> {
        ensure!(bitrate > 0, "invalid bitrate");
        let mut state = self.0.state.lock().unwrap();
        ensure!(!state.stop, "encoding stopped");
        state.bitrate = Some(bitrate);
        drop(state);
        self.0.changed.notify_waiters();
        Ok(())
    }
}
pub struct Encoding {
    shared: Arc<Shared>,
    samples: gst_app::app_sink::AppSinkStream,
    clock: Clock,
    thread: Option<thread::JoinHandle<Result<()>>>,
}
impl Encoding {
    pub fn start(frames: Frames, settings: Settings, codec: VideoCodec, execution: EncodingExecution) -> Result<Self> {
        Self::start_inner(frames, settings, codec, execution, None)
    }
    /// An explicit encoder keeps finite tests independent of GPU availability.
    #[cfg(test)]
    pub(super) fn start_with_encoder(
        frames: Frames,
        settings: Settings,
        encoder: gst::Element,
    ) -> Result<Self> {
        Self::start_inner(frames, settings, VideoCodec::H264, EncodingExecution::Auto, Some(encoder))
    }
    fn start_inner(
        frames: Frames,
        settings: Settings,
        codec: VideoCodec,
        execution: EncodingExecution,
        encoder: Option<gst::Element>,
    ) -> Result<Self> {
        settings.validate()?;
        ensure!(settings.fps <= i32::MAX as u32, "invalid encoder FPS");
        let runtime = tokio::runtime::Handle::try_current()?;
        let clock = frames.clock();
        // This is the only encoded queue. A full sink blocks this encoding's
        // streaming thread; appsrc's async sink remains cancellable by its owner.
        let sink = gst_app::AppSink::builder()
            .caps(&encoded_caps(codec))
            .max_buffers(2)
            .drop(false)
            .sync(false)
            .async_(false)
            .wait_on_eos(false)
            .build();
        let samples = sink.stream();
        let shared = Arc::new(Shared {
            encoder: super::super::adaptation::next_encoder_id(),
            state: Mutex::new(State {
                force: true,
                ..State::default()
            }),
            ..Shared::default()
        });
        let worker = shared.clone();
        let thread = thread::Builder::new()
            .name("piik-linux-encoding".into())
            .spawn(move || {
                worker.supervise(|| runtime.block_on(run(&worker, frames, settings, codec, execution, sink, encoder)))
            })?;
        Ok(Self {
            shared,
            samples,
            clock,
            thread: Some(thread),
        })
    }
    pub fn control(&self) -> EncodingControl {
        EncodingControl(self.shared.clone())
    }
    pub async fn recv(&mut self) -> Option<Result<EncodedFrame>> {
        loop {
            let available = self.shared.available.notified();
            tokio::pin!(available);
            available.as_mut().enable();
            let waiting = {
                let mut state = self.shared.state.lock().unwrap();
                if state.done {
                    return state.error.take().map(|error| Err(anyhow!(error)));
                }
                state.stop
            };
            if waiting {
                available.await;
                continue;
            }
            tokio::select! {
                sample = self.samples.next() => match sample {
                    Some(sample) => return Some(access_unit(&sample, &self.clock)),
                    None => available.await,
                },
                _ = &mut available => {},
            }
        }
    }
    /// Blocking owner joins outside media/input locks and signaling turns.
    pub fn stop(mut self) -> Result<()> {
        self.shared.stop();
        self.thread
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow!("encoding worker panicked"))?
    }
}
impl Drop for Encoding {
    fn drop(&mut self) {
        self.shared.stop();
        if let Some(thread) = self.thread.take() {
            if let Err(error) = thread
                .join()
                .map_err(|_| anyhow!("encoding worker panicked"))
                .and_then(|result| result)
            {
                log::warn!("Linux encoding cleanup: {error:#}");
            }
        }
    }
}

fn encoded_caps(codec: VideoCodec) -> gst::Caps {
    let (media, profile) = codec_profile(codec);
    let caps = gst::Caps::builder(media).field("profile", profile);
    if codec == VideoCodec::Av1 {
        caps.field("stream-format", "obu-stream").field("alignment", "tu").build()
    } else {
        caps.field("stream-format", "byte-stream").field("alignment", "au").build()
    }
}

fn codec_profile(codec: VideoCodec) -> (&'static str, &'static str) {
    match codec {
        VideoCodec::Hevc { .. } => ("video/x-h265", "main"),
        VideoCodec::Av1 => ("video/x-av1", "main"),
        _ => ("video/x-h264", "constrained-baseline"),
    }
}

fn parser_factory(codec: VideoCodec) -> &'static str {
    match codec {
        VideoCodec::Hevc { .. } => "h265parse",
        VideoCodec::Av1 => "av1parse",
        _ => "h264parse",
    }
}
fn access_unit(sample: &gst::Sample, clock: &Clock) -> Result<EncodedFrame> {
    let buffer = sample.buffer().context("missing encoded AU")?;
    let bytes = buffer.map_readable()?;
    ensure!(!bytes.is_empty(), "empty encoded AU");
    Ok(EncodedFrame {
        vp8: None,
        bytes: bytes.as_slice().to_vec(),
        presentation_time: clock.sample_time(sample)?,
        keyframe: !buffer.flags().contains(gst::BufferFlags::DELTA_UNIT),
    })
}

#[derive(Clone, Copy)]
enum NumericRange {
    Strict,
    CapAtMaximum,
}

/// The encoder plugin owns its numeric property types and legal range.
fn numeric(element: &gst::Element, name: &str, value: u64, range: NumericRange) -> Result<bool> {
    let Some(property) = element.find_property(name) else {
        return Ok(false);
    };
    ensure!(
        property.flags().contains(glib::ParamFlags::WRITABLE),
        "{name} is read-only"
    );
    let bounded = |minimum: i128, maximum: i128| -> Result<i128> {
        let value = i128::from(value);
        let value = match range {
            NumericRange::Strict => value,
            NumericRange::CapAtMaximum => value.min(maximum),
        };
        ensure!((minimum..=maximum).contains(&value), "{name} out of range");
        Ok(value)
    };
    let setting = if let Some(p) = property.downcast_ref::<glib::ParamSpecUInt>() {
        (bounded(p.minimum().into(), p.maximum().into())? as u32).to_value()
    } else if let Some(p) = property.downcast_ref::<glib::ParamSpecInt>() {
        (bounded(p.minimum().into(), p.maximum().into())? as i32).to_value()
    } else if let Some(p) = property.downcast_ref::<glib::ParamSpecUInt64>() {
        (bounded(p.minimum().into(), p.maximum().into())? as u64).to_value()
    } else if let Some(p) = property.downcast_ref::<glib::ParamSpecInt64>() {
        (bounded(p.minimum().into(), p.maximum().into())? as i64).to_value()
    } else {
        bail!("unsupported numeric property {name}");
    };
    element.set_property_from_value(name, &setting);
    Ok(true)
}

fn aom_encoder(encoder: &gst::Element) -> bool {
    encoder.factory().is_some_and(|factory| {
        factory.name() == "av1enc" && factory.plugin_name().as_deref() == Some("aom")
    })
}

fn boolean(element: &gst::Element, name: &str, value: bool) {
    if element.find_property(name).is_some_and(|p| {
        p.value_type() == bool::static_type() && p.flags().contains(glib::ParamFlags::WRITABLE)
    }) {
        element.set_property(name, value);
    }
}
fn enum_nick(element: &gst::Element, name: &str, nick: &str) {
    let Some(property) = element.find_property(name) else {
        return;
    };
    if !property.flags().contains(glib::ParamFlags::WRITABLE) {
        return;
    }
    if let Some(value) = glib::EnumClass::with_type(property.value_type())
        .and_then(|class| class.to_value_by_nick(nick))
    {
        element.set_property_from_value(name, &value);
    }
}
/// These H264 plugin families explicitly define bitrate in kbit/s:
/// https://gstreamer.freedesktop.org/documentation/va/vah264enc.html#vah264enc:bitrate
/// https://gstreamer.freedesktop.org/documentation/nvcodec/nvh264enc.html#nvh264enc:bitrate
/// https://gstreamer.freedesktop.org/documentation/msdk/msdkh264enc.html#msdkh264enc:bitrate
/// https://gstreamer.freedesktop.org/documentation/qsv/qsvh264enc.html#qsvh264enc:bitrate
/// https://gstreamer.freedesktop.org/documentation/x264/index.html#x264enc:bitrate
/// https://github.com/GStreamer/gstreamer-vaapi/blob/c3ddb29cb2860374f9efbed495af7b0eead08312/gst-libs/gst/vaapi/gstvaapiencoder.c
fn supports_live_kbps(encoder: &gst::Element) -> bool {
    // Stock AOM applies live target-bitrate through aom_codec_enc_config_set.
    if aom_encoder(encoder) {
        return [
            ("target-bitrate", u32::static_type()),
            ("lag-in-frames", u32::static_type()),
            ("max-quantizer", u32::static_type()),
            ("cpu-used", i32::static_type()),
        ]
        .into_iter()
        .all(|(name, ty)| {
            encoder.find_property(name).is_some_and(|property| {
                property.flags().contains(glib::ParamFlags::WRITABLE)
                    && property.value_type() == ty
            })
        }) && [("usage-profile", "realtime"), ("end-usage", "cbr")]
            .into_iter()
            .all(|(name, nick)| {
                encoder.find_property(name).is_some_and(|property| {
                    property.flags().contains(glib::ParamFlags::WRITABLE)
                        && glib::EnumClass::with_type(property.value_type())
                            .is_some_and(|class| class.value_by_nick(nick).is_some())
                })
            });
    }
    let Some(factory) = encoder.factory() else {
        return false;
    };
    let supported = matches!(
        factory.plugin_name().as_deref(),
        Some("va" | "nvcodec" | "msdk" | "qsv" | "vaapi" | "x264" | "x265")
    );
    supported
        && encoder.find_property("bitrate").is_some_and(|property| {
            property
                .flags()
                .contains(glib::ParamFlags::WRITABLE | gst::PARAM_FLAG_MUTABLE_PLAYING)
                && [
                    u32::static_type(),
                    i32::static_type(),
                    u64::static_type(),
                    i64::static_type(),
                ]
                .contains(&property.value_type())
        })
}
fn encoder_factories(codec: VideoCodec, execution: EncodingExecution) -> Vec<gst::ElementFactory> {
    if codec == VideoCodec::Vp8 || gst::ElementFactory::find(parser_factory(codec)).is_none() {
        return Vec::new();
    }
    let (media, profile) = codec_profile(codec);
    let required = gst::Caps::builder(media).field("profile", profile).build();
    let mut factories: Vec<_> = gst::ElementFactory::factories_with_type(
        gst::ElementFactoryType::VIDEO_ENCODER,
        gst::Rank::NONE,
    )
    .into_iter()
    .filter(|factory| {
        execution != EncodingExecution::Software
            && factory.metadata("klass")
            .is_some_and(|class| class.split('/').any(|part| part == "Hardware"))
            && factory.static_pad_templates().iter().any(|pad| {
                pad.direction() == gst::PadDirection::Src && pad.caps().can_intersect(&required)
            })
    })
    .collect();
    let software = match codec {
        VideoCodec::H264 => gst::ElementFactory::find("x264enc"),
        VideoCodec::Hevc { .. } => gst::ElementFactory::find("x265enc"),
        VideoCodec::Av1 => gst::ElementFactory::find("av1enc"),
        _ => None,
    };
    if let Some(software) = software {
        factories.push(software);
    }
    factories
}

pub(crate) fn encoding_available() -> Result<bool> {
    available(VideoCodec::H264, EncodingExecution::Auto)
}

pub(super) fn available(codec: VideoCodec, execution: EncodingExecution) -> Result<bool> {
    gst::init()?;
    Ok(encoder_factories(codec, execution).into_iter().any(|factory| {
        factory
            .create()
            .build()
            .is_ok_and(|encoder| supports_live_kbps(&encoder))
    }))
}

struct Codec {
    pipeline: Pipeline,
    input: gst_app::AppSrc,
    fitted: gst::Element,
    encoder: gst::Element,
}
impl Codec {
    fn new(
        clock: &Clock,
        settings: Settings,
        codec: VideoCodec,
        execution: EncodingExecution,
        sink: gst_app::AppSink,
        encoder: Option<gst::Element>,
    ) -> Result<(Self, gst::bus::BusStream)> {
        if let Some(encoder) = encoder {
            return Self::attempt(clock, settings, codec, &sink, encoder);
        }
        let mut error = None::<anyhow::Error>;
        for factory in encoder_factories(codec, execution) {
            if let Some(previous) = error.take() {
                log::info!(target: "piik.encoder", "Linux encoder initialization skipped: {previous:#}");
            }
            let attempt = factory
                .create()
                .build()
                .map_err(anyhow::Error::from)
                .and_then(|encoder| Self::attempt(clock, settings, codec, &sink, encoder));
            match attempt {
                Ok(codec) => return Ok(codec),
                Err(failure) => {
                    error =
                        Some(failure.context(format!("{} initialization failed", factory.name())))
                }
            }
        }
        Err(error.unwrap_or_else(|| anyhow!("no {codec:?} encoder with live bitrate control")))
    }
    fn attempt(
        clock: &Clock,
        settings: Settings,
        codec: VideoCodec,
        sink: &gst_app::AppSink,
        encoder: gst::Element,
    ) -> Result<(Self, gst::bus::BusStream)> {
        let result = Self::with_encoder(clock, settings, codec, sink, encoder);
        if result.is_err() {
            // with_encoder's Pipeline RAII has already moved the failed
            // pipeline to NULL. Remove its sink before the next device attempt.
            if let Some(parent) = sink
                .parent()
                .and_then(|parent| parent.downcast::<gst::Bin>().ok())
            {
                if let Err(error) = parent.remove(sink) {
                    log::warn!("Linux encoder sink cleanup: {error}");
                }
            }
        }
        result
    }
    fn with_encoder(
        clock: &Clock,
        settings: Settings,
        codec: VideoCodec,
        sink: &gst_app::AppSink,
        encoder: gst::Element,
    ) -> Result<(Self, gst::bus::BusStream)> {
        ensure!(
            supports_live_kbps(&encoder),
            "encoder has no supported live kbps contract"
        );
        if encoder
            .factory()
            .is_some_and(|factory| factory.name() == "x264enc" || factory.name() == "x265enc")
        {
            encoder.set_property_from_str("tune", "zerolatency");
            encoder.set_property_from_str("speed-preset", "ultrafast");
            if matches!(codec, VideoCodec::Hevc { .. }) {
                encoder.set_property("option-string", "bframes=0:open-gop=0:scenecut=0");
            }
        }
        if aom_encoder(&encoder) {
            encoder.set_property_from_str("usage-profile", "realtime");
            encoder.set_property_from_str("end-usage", "cbr");
            encoder.set_property("lag-in-frames", 0u32);
            encoder.set_property("max-quantizer", 63u32);
            encoder.set_property("cpu-used", 8i32);
        }
        let pipeline = Pipeline(gst::Pipeline::with_name("video-encoding"));
        clock.pipeline(&pipeline.0);
        let input = gst_app::AppSrc::builder()
            .is_live(true)
            .format(gst::Format::Time)
            .block(false)
            .max_bytes(1)
            .build();
        let convert = gst::ElementFactory::make("videoconvert").build()?;
        let scale = gst::ElementFactory::make("videoscale").build()?;
        let fitted = gst::ElementFactory::make("capsfilter").build()?;
        let (media, codec_profile) = codec_profile(codec);
        let profile = gst::ElementFactory::make("capsfilter")
            .property("caps", gst::Caps::builder(media).field("profile", codec_profile).build())
            .build()?;
        let parser = gst::ElementFactory::make(parser_factory(codec));
        let parser = if codec == VideoCodec::Av1 { parser } else { parser.property("config-interval", -1i32) };
        let parser = parser.build()?;
        let elements: [&gst::Element; 8] = [
            input.upcast_ref(),
            &convert,
            &scale,
            &fitted,
            &encoder,
            &profile,
            &parser,
            sink.upcast_ref(),
        ];
        pipeline.0.add_many(elements)?;
        gst::Element::link_many(elements)?;
        let codec = Self {
            pipeline,
            input,
            fitted,
            encoder,
        };
        codec.bitrate(settings.bitrate)?;
        for property in ["key-int-max", "gop-size", "keyframe-max-dist"] {
            numeric(
                &codec.encoder,
                property,
                u64::from(KEYFRAME_INTERVAL_FRAMES),
                NumericRange::CapAtMaximum,
            )?;
        }
        for property in ["b-frames", "bframes"] {
            numeric(&codec.encoder, property, 0, NumericRange::Strict)?;
        }
        boolean(&codec.encoder, "cabac", false);
        boolean(&codec.encoder, "aud", true);
        boolean(&codec.encoder, "zerolatency", true);
        enum_nick(&codec.encoder, "rate-control", "cbr");
        enum_nick(&codec.encoder, "rc-mode", "cbr");
        // Hardware factories can exist without a usable device. READY opens
        // that actual encoder; retain this same pipeline when initialization wins.
        let mut messages = codec
            .pipeline
            .0
            .bus()
            .context("encoder bus missing")?
            .stream();
        codec.pipeline.set_state(gst::State::Ready, &mut messages)?;
        codec
            .pipeline
            .set_state(gst::State::Playing, &mut messages)?;
        Ok((codec, messages))
    }
    fn bitrate(&self, bitrate: u32) -> Result<()> {
        numeric(
            &self.encoder,
            if aom_encoder(&self.encoder) { "target-bitrate" } else { "bitrate" },
            u64::from(bitrate).div_ceil(1_000),
            NumericRange::Strict,
        )?;
        Ok(())
    }
    fn sample(
        &self,
        mut raw: RawFrame,
        time: Instant,
        settings: Settings,
        rate: gst::Fraction,
        duration: gst::ClockTime,
        clock: &Clock,
        force: bool,
    ) -> Result<gst::Sample> {
        let fitted_caps = gst::Caps::builder("video/x-raw")
            .field("width", settings.width as i32)
            .field("height", settings.height as i32)
            .field("pixel-aspect-ratio", gst::Fraction::new(1, 1));
        let fitted_caps = if aom_encoder(&self.encoder) {
            fitted_caps.field("format", "I420")
        } else {
            fitted_caps
        }.build();
        if self.fitted.property::<Option<gst::Caps>>("caps").as_ref() != Some(&fitted_caps) {
            self.fitted.set_property("caps", &fitted_caps);
        }
        let mut caps = raw.info.to_caps()?;
        caps.make_mut()
            .structure_mut(0)
            .unwrap()
            .set("framerate", rate);
        self.input.set_max_bytes(raw.info.size() as u64);
        let pts = clock.timestamp(time)?;
        let buffer = raw.buffer.make_mut();
        buffer.set_pts(pts);
        buffer.set_dts(gst::ClockTime::NONE);
        buffer.set_duration(duration);
        if force {
            ensure!(
                self.encoder.send_event(
                    gst_video::UpstreamForceKeyUnitEvent::builder()
                        .running_time(pts)
                        .all_headers(true)
                        .build()
                ),
                "encoder rejected keyframe request"
            );
        }
        Ok(gst::Sample::builder()
            .buffer(&raw.buffer)
            .caps(&caps)
            .build())
    }
}

struct AomInput {
    pts: Option<gst::ClockTime>,
    started_us: i64,
    thread: thread::ThreadId,
    input: Input,
    previous_pending: bool,
}

struct AomService {
    usage: ProcessingFeedback,
    pending: Option<AomInput>,
    pixels: u32,
    fps: u32,
}

impl AomService {
    fn entered(&mut self, pts: Option<gst::ClockTime>, started_us: i64) {
        self.pending = Some(AomInput {
            pts,
            started_us,
            thread: thread::current().id(),
            input: Input {
                pixels: self.pixels,
                fps: self.fps,
            },
            previous_pending: self.pending.is_some(),
        });
    }

    fn emitted(&mut self, pts: Option<gst::ClockTime>) -> Option<AomInput> {
        let frame = self.pending.take()?;
        (!frame.previous_pending
            && pts.is_some()
            && frame.pts == pts
            && frame.input.pixels > 0
            && frame.thread == thread::current().id())
            .then_some(frame)
    }
}

// The pipeline's streaming thread reports completed AUs before the bounded sink.
// The encoding worker owns admission; neither side holds this lock during GStreamer calls.
struct Feedback {
    policy: QualityPolicy,
    dropper: FrameDropper,
    qp: Option<qp::H264>,
    aom: Option<AomService>,
}

fn install_aom_probes(
    encoder: &gst::Element,
    feedback: &Arc<Mutex<Feedback>>,
    started: Instant,
) -> Result<()> {
    let probe_types = gst::PadProbeType::BUFFER
        | gst::PadProbeType::EVENT_DOWNSTREAM
        | gst::PadProbeType::EVENT_FLUSH;
    for (pad, ingress) in [("sink", true), ("src", false)] {
        let feedback = feedback.clone();
        encoder
            .static_pad(pad)
            .with_context(|| format!("AOM {pad} pad missing"))?
            .add_probe(probe_types, move |_, info| {
                let now_us = started.elapsed().as_micros() as i64;
                let mut feedback = feedback.lock().unwrap();
                let Feedback { aom, policy, .. } = &mut *feedback;
                let aom = aom.as_mut().unwrap();
                if let Some(buffer) = info.buffer() {
                    if ingress {
                        aom.entered(buffer.pts(), started.elapsed().as_micros() as i64);
                    } else if let Some(frame) = aom.emitted(buffer.pts()).filter(|_| buffer.size() > 0) {
                        // Replay only matched pairs. The src probe runs
                        // before pushing this output downstream.
                        let id = aom.usage.started(frame.input, frame.started_us, policy);
                        aom.usage.completed(id, frame.input, now_us, policy);
                    }
                } else if let Some(event) = info.event() {
                    match event.view() {
                        gst::EventView::Caps(caps) => {
                            aom.pending = None;
                            if ingress {
                                aom.pixels = gst_video::VideoInfo::from_caps(caps.caps())
                                    .ok()
                                    .and_then(|info| info.width().checked_mul(info.height()))
                                    .unwrap_or(0);
                            }
                        }
                        gst::EventView::Segment(_)
                        | gst::EventView::FlushStart(_)
                        | gst::EventView::FlushStop(_) => aom.pending = None,
                        _ => {}
                    }
                }
                gst::PadProbeReturn::Ok
            })
            .with_context(|| format!("could not observe AOM {pad}"))?;
    }
    Ok(())
}

async fn run(
    shared: &Arc<Shared>,
    frames: Frames,
    settings: Settings,
    family: VideoCodec,
    execution: EncodingExecution,
    sink: gst_app::AppSink,
    encoder: Option<gst::Element>,
) -> Result<()> {
    let clock = frames.clock();
    let capture_timing = frames.timing() == FrameTiming::Capture;
    let requested_max = capture_timing.then_some(settings.fps);
    let source = frames.control();
    let output_pad = sink
        .static_pad("sink")
        .context("encoded sink pad missing")?;
    let (codec, messages) = Codec::new(&clock, settings, family, execution, sink, encoder)?;
    let aom = aom_encoder(&codec.encoder);
    let started = Instant::now();
    let mut dropper = FrameDropper::new();
    dropper.set_rates(settings.bitrate as f32 / 1_000.0, 0.0);
    let feedback = Arc::new(Mutex::new(Feedback {
        policy: QualityPolicy::new(family, settings.degradation_preference, 0),
        dropper,
        qp: (family == VideoCodec::H264).then(qp::H264::default),
        aom: aom.then(|| AomService {
            usage: ProcessingFeedback::new(
                ActualEncoderExecution::Software,
                requested_max.unwrap_or(30),
                0,
            ),
            pending: None,
            pixels: 0,
            fps: 0,
        }),
    }));
    if aom {
        install_aom_probes(&codec.encoder, &feedback, started)?;
    }
    let worker = Arc::downgrade(shared);
    let completed = feedback.clone();
    output_pad.add_probe(gst::PadProbeType::BUFFER, move |_, info| {
        if let Some(buffer) = info.buffer() {
            let Ok(bytes) = buffer.map_readable() else { return gst::PadProbeReturn::Ok };
            if bytes.is_empty() { return gst::PadProbeReturn::Ok; }
            let time = started.elapsed().as_micros() as u64;
            let mut feedback = completed.lock().unwrap();
            let qp = feedback.qp.as_mut().and_then(|parser| parser.parse(bytes.as_slice()));
            feedback.policy.report_encoded(qp, time);
            feedback.dropper.fill(
                buffer.size(),
                buffer.flags().contains(gst::BufferFlags::DELTA_UNIT),
            );
            if aom {
                if let Some(worker) = worker.upgrade() {
                    worker.state.lock().unwrap().aom_output = true;
                }
            }
        }
        gst::PadProbeReturn::Ok
    });
    shared.available.notify_waiters();
    let mut input = codec.input.sink();
    let mut messages = messages.filter(|message| {
        futures_util::future::ready(matches!(
            message.type_(),
            gst::MessageType::Error | gst::MessageType::Eos
        ))
    });
    let mut frame_limit = requested_max;
    let mut cadence = Cadence::new(requested_max.unwrap_or(settings.fps));
    let mut admission_rate = AdmissionRate::default();
    let mut input_rate = None;
    let mut last_rate_update_ms = 0;
    let mut current = settings;
    let mut previous = None;
    let mut submitted: Option<(Instant, Instant)> = None;
    loop {
        let changed = shared.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        let (force, next_bitrate) = {
            let mut state = shared.state.lock().unwrap();
            if state.stop {
                return Ok(());
            }
            (state.force, state.bitrate.take())
        };
        if let Some(next) = next_bitrate {
            codec.bitrate(next)?;
            current.bitrate = next;
            feedback.lock().unwrap().dropper.set_rates(
                current.bitrate as f32 / 1_000.0,
                admission_rate.fps.unwrap_or(0.0),
            );
        }
        let raw = tokio::select! {
            biased;
            _ = source.stopped() => {
                frames.recv_after(None).await?;
                return Ok(());
            },
            message = messages.next() => {
                return Err(message.as_deref().and_then(message_error)
                    .unwrap_or_else(|| anyhow!("encoder bus closed")));
            },
            _ = &mut changed => continue,
            raw = frames.recv_after(if force && capture_timing { None } else { previous }) => match raw? {
                Some(raw) => raw,
                None => return Ok(()),
            },
        };
        let force = shared.state.lock().unwrap().force
            || raw.buffer.flags().contains(gst::BufferFlags::DISCONT);
        let repeated = previous == Some(raw.time);
        previous = Some(raw.time);
        let timestamp = (clock.timestamp(raw.time)?.nseconds() / 100).try_into()?;
        if !force && frame_limit.is_some() && !cadence.accept(timestamp) {
            continue;
        }
        let capture = raw.time;
        let mut time = capture;
        if let Some((last_capture, last_pts)) = submitted {
            if capture_timing {
                if force && capture == last_capture {
                    time = clock.now()?;
                }
                time = time.max(last_pts + Duration::from_nanos(VIDEO_RTP_TICK_NS));
            } else if time <= last_pts {
                continue;
            }
        }
        let force = std::mem::take(&mut shared.state.lock().unwrap().force) || force;
        let restrictions = {
            let mut feedback = feedback.lock().unwrap();
            if submitted.is_some() {
                feedback.policy.tick(
                    started.elapsed().as_millis() as u64,
                    Input {
                        pixels: current.width * current.height,
                        fps: admission_rate.fps.unwrap_or(0.0).round() as u32,
                    },
                );
                shared.state.lock().unwrap().limitation = Some(feedback.policy.limitation());
            }
            feedback.policy.restrictions()
        };
        let next = restrictions.apply(
            Settings {
                bitrate: current.bitrate,
                ..settings
            }
            .fitted(f64::from(raw.info.width()), f64::from(raw.info.height())),
            requested_max,
        );

        let (next, codec_limit) = family.encoding_settings(next, requested_max);
        let next_limit = restrictions.frame_rate_limit(codec_limit);
        if next_limit != frame_limit {
            frame_limit = next_limit;
            cadence = Cadence::new(frame_limit.unwrap_or(settings.fps));
            if frame_limit.is_some() && !force {
                cadence.accept(timestamp);
            }
            admission_rate = AdmissionRate::default();
            if let Some(aom) = feedback.lock().unwrap().aom.as_mut() {
                aom.fps = 0;
                aom.usage.target_frame_rate(frame_limit.unwrap_or(30));
            }
        }
        if !repeated {
            if let Some(fps) = admission_rate.observe(timestamp) {
                let now_ms = started.elapsed().as_millis() as u64;
                if now_ms - last_rate_update_ms >= 1_000 {
                    last_rate_update_ms = now_ms;
                    let measured = fps.round() as u32;
                    if measured > 0 {
                        input_rate = Some(gst::Fraction::new(measured as i32, 1));
                    }
                }
                let mut feedback = feedback.lock().unwrap();
                if let Some(aom) = feedback.aom.as_mut() {
                    aom.fps = fps.round() as u32;
                }
                if feedback.dropper.should_drop_at_rate(current.bitrate as f32 / 1_000.0, fps) && !force {
                    feedback.policy.report_drop();
                    continue;
                }
            }
        }
        let force = force
            || (current.width, current.height, current.fps) != (next.width, next.height, next.fps);
        current = next;
        let duration = gst::ClockTime::from_nseconds(
            (1_000_000_000.0 / admission_rate.fps.unwrap_or(current.fps as f32) as f64)
                .round()
                .max(1.0) as u64,
        );
        // SPS/decoder FPS can be nominal even for variable-rate video. Use
        // observed input once available; refresh at the encoder parameter cadence.
        // Zero/VFR adds a frame of latency in x264, so static startup keeps a hint.
        let rate = input_rate.unwrap_or_else(|| match raw.info.fps() {
            rate if rate.numer() > 0 => rate,
            _ => gst::Fraction::new(settings.fps as i32, 1),
        });
        let rate = frame_limit.map_or(rate, |limit| rate.min(gst::Fraction::new(limit as i32, 1)));
        let sample = codec.sample(raw, time, current, rate, duration, &clock, force)?;
        loop {
            let changed = shared.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let next_bitrate = {
                let mut state = shared.state.lock().unwrap();
                if state.stop {
                    return Ok(());
                }
                state.bitrate.take()
            };
            if let Some(next) = next_bitrate {
                codec.bitrate(next)?;
                current.bitrate = next;
                feedback.lock().unwrap().dropper.set_rates(
                    current.bitrate as f32 / 1_000.0,
                    admission_rate.fps.unwrap_or(0.0),
                );
            }
            tokio::select! {
                biased;
                _ = source.stopped() => {
                    frames.recv_after(None).await?;
                    return Ok(());
                },
                message = messages.next() => {
                    return Err(message.as_deref().and_then(message_error)
                        .unwrap_or_else(|| anyhow!("encoder bus closed")));
                },
                _ = &mut changed => {},
                sent = input.send(sample.clone()) => {
                    sent?;
                    break;
                },
            }
        }
        submitted = Some((capture, time));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn software_encoder() -> Result<gst::Element> {
        Ok(gst::ElementFactory::make("x264enc").build()?)
    }
    fn publish(frames: &Frames, width: u32, height: u32, index: u8) -> Result<Instant> {
        publish_at(frames, width, height, index, frames.clock().now()?)
    }
    fn publish_at(
        frames: &Frames,
        width: u32,
        height: u32,
        index: u8,
        time: Instant,
    ) -> Result<Instant> {
        let info = gst_video::VideoInfo::builder(gst_video::VideoFormat::Bgra, width, height)
            .fps(gst::Fraction::new(30, 1))
            .build()?;
        let mut pixels = vec![0u8; info.size()];
        for (offset, pixel) in pixels.chunks_exact_mut(4).enumerate() {
            pixel.copy_from_slice(&[offset as u8, index, (offset >> 8) as u8, 255]);
        }
        let mut buffer = gst::Buffer::from_mut_slice(pixels);
        buffer.make_mut().set_pts(frames.clock().timestamp(time)?);
        let caps = info.to_caps()?;
        let segment = gst::FormattedSegment::<gst::ClockTime>::new();
        frames.publish(
            &gst::Sample::builder()
                .buffer(&buffer)
                .caps(&caps)
                .segment(&segment)
                .build(),
        )?;
        Ok(time)
    }

    #[test]
    fn aom_service_only_accepts_unambiguous_frame_pairs() {
        let mut service = AomService {
            usage: ProcessingFeedback::new(ActualEncoderExecution::Software, 30, 0),
            pending: None,
            pixels: 320 * 192,
            fps: 24,
        };
        let pts = |index| Some(gst::ClockTime::from_mseconds(index));
        service.entered(pts(1), 2_000);
        let frame = service.emitted(pts(1)).unwrap();
        assert_eq!(
            (frame.started_us, frame.input.pixels, frame.input.fps),
            (2_000, 320 * 192, 24)
        );

        service.entered(pts(2), 35_000);
        service.entered(pts(3), 68_000);
        assert!(service.emitted(pts(3)).is_none());
        service.entered(pts(4), 101_000);
        assert!(service.emitted(pts(2)).is_none());
        assert!(service.emitted(pts(4)).is_none());
        service.entered(None, 134_000);
        assert!(service.emitted(None).is_none());
        service.entered(pts(5), 167_000);
        assert_eq!(service.emitted(pts(5)).unwrap().started_us, 167_000);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires the system GStreamer AOM encoder and AV1 parser"]
    async fn av1_software_worker_produces_main_keyframes() -> Result<()> {
        gst::init()?;
        ensure!(crate::capture::software_video_codecs()?.contains(&VideoCodec::Av1));
        let frames = Frames::new(FrameTiming::Capture)?;
        let settings = Settings {
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
            width: 320, height: 192, fps: 30, bitrate: 600_000,
        };
        let mut encoding = Encoding::start(frames.clone(), settings, VideoCodec::Av1, EncodingExecution::Software)?;
        let control = encoding.control();
        let implementation = control.implementation_reader();
        assert_eq!(implementation(), None);
        publish(&frames, 320, 192, 0)?;
        let first = next(&mut encoding).await?;
        crate::media::encodings::first_codec(VideoCodec::Av1, &first)?;
        let expected = EncoderImplementation {
            provider: Some("libaom".into()),
            execution: ActualEncoderExecution::Software,
        };
        assert_eq!(implementation(), Some(expected.clone()));
        tokio::time::sleep(Duration::from_millis(40)).await;
        let resized_time = publish(&frames, 240, 144, 1)?;
        let resized = next(&mut encoding).await?;
        crate::media::encodings::first_codec(VideoCodec::Av1, &resized)?;
        ensure!(resized.presentation_time == resized_time && resized_time > first.presentation_time);
        assert_eq!(implementation(), Some(expected));
        control.set_bitrate(160_000)?;
        control.force_keyframe()?;
        let forced = next(&mut encoding).await?;
        crate::media::encodings::first_codec(VideoCodec::Av1, &forced)?;
        ensure!(forced.presentation_time > resized.presentation_time);
        frames.finish(None);
        stop(encoding).await?;
        assert_eq!(implementation(), None);
        Ok(())
    }

    #[tokio::test]
    async fn worker_unwind_releases_waiting_reader_and_fails_join() -> Result<()> {
        gst::init()?;
        let sink = gst_app::AppSink::builder().build();
        let shared = Arc::new(Shared::default());
        let worker = shared.clone();
        let (release, gate) = std::sync::mpsc::channel();
        let thread = thread::spawn(move || {
            worker.supervise(|| {
                gate.recv()?;
                panic!("injected encoding worker panic");
            })
        });
        let mut encoding = Encoding {
            shared,
            samples: sink.stream(),
            clock: Clock::new(),
            thread: Some(thread),
        };
        {
            let read = encoding.recv();
            tokio::pin!(read);
            assert!(futures_util::poll!(&mut read).is_pending());
            release.send(())?;
            let result = tokio::time::timeout(Duration::from_secs(3), read)
                .await?
                .context("reader missed worker failure")?;
            assert_eq!(result.err().context("unexpected frame")?.to_string(), "encoding worker panicked");
        }
        assert!(encoding.recv().await.is_none());
        assert_eq!(encoding.stop().unwrap_err().to_string(), "encoding worker panicked");
        Ok(())
    }

    async fn next(encoding: &mut Encoding) -> Result<EncodedFrame> {
        tokio::time::timeout(Duration::from_secs(3), encoding.recv())
            .await?
            .context("encoding ended before its frame")?
    }
    async fn stop(encoding: Encoding) -> Result<()> {
        tokio::time::timeout(
            Duration::from_secs(3),
            tokio::task::spawn_blocking(move || encoding.stop()),
        )
        .await???;
        Ok(())
    }
    // Parse the actual emitted SPS using GStreamer, rather than duplicate H264
    // dimension arithmetic in the test or trust the requested raw caps.
    fn dimensions(frame: &EncodedFrame) -> Result<(i32, i32)> {
        let pipeline = Pipeline(gst::Pipeline::new());
        let input = gst_app::AppSrc::builder().caps(&encoded_caps(VideoCodec::H264)).build();
        let parser = gst::ElementFactory::make("h264parse").build()?;
        let output = gst_app::AppSink::builder()
            .sync(false)
            .async_(false)
            .max_buffers(1)
            .build();
        let elements: [&gst::Element; 3] = [input.upcast_ref(), &parser, output.upcast_ref()];
        pipeline.0.add_many(elements)?;
        gst::Element::link_many(elements)?;
        pipeline.0.set_state(gst::State::Playing)?;
        input.push_buffer(gst::Buffer::from_mut_slice(frame.bytes.clone()))?;
        input.end_of_stream()?;
        let sample = output
            .try_pull_sample(gst::ClockTime::from_seconds(2))
            .context("H264 parser returned no AU")?;
        let info = sample
            .caps()
            .and_then(|caps| caps.structure(0))
            .context("missing encoded caps")?;
        Ok((info.get("width")?, info.get("height")?))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn independent_encodings_keep_pts_resize_and_stop_under_backpressure() -> Result<()> {
        gst::init()?;
        let frames = Frames::new(FrameTiming::Capture)?;
        let settings = Settings {
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
            width: 65_536,
            height: 65_536,
            fps: 30,
            bitrate: 1_000_000,
        };
        let mut slow = Encoding::start_with_encoder(frames.clone(), settings, software_encoder()?)?;
        let mut healthy =
            Encoding::start_with_encoder(frames.clone(), settings, software_encoder()?)?;
        let first_time = publish(&frames, 1920, 1080, 0)?;
        let first = next(&mut healthy).await.context("initial healthy AU")?;
        ensure!(
            first.keyframe && first.presentation_time == first_time,
            "first AU lost its capture clock"
        );
        ensure!(
            dimensions(&first)? == (1920, 1080),
            "small source was enlarged"
        );
        next(&mut slow).await.context("initial slow AU")?;
        let mut last = first.presentation_time;
        // Leave the other appsink unread until both its AU slots and input
        // backpressure are occupied. The healthy encoder must keep delivering.
        for index in 1..=16 {
            tokio::time::sleep(Duration::from_millis(40)).await;
            publish(&frames, 640, 360, index)?;
            let frame = next(&mut healthy)
                .await
                .context("healthy AU while sibling is unread")?;
            ensure!(
                frame.presentation_time > last,
                "healthy PTS did not advance"
            );
            last = frame.presentation_time;
        }
        slow.control().stop();
        ensure!(
            tokio::time::timeout(Duration::from_secs(3), slow.recv())
                .await?
                .is_none(),
            "stopped encoding still emitted an AU"
        );
        stop(slow).await?;

        let control = healthy.control();
        tokio::time::sleep(Duration::from_millis(40)).await;
        let resized_time = publish(&frames, 360, 640, 17)?;
        let resized = next(&mut healthy).await.context("resized AU")?;
        ensure!(
            resized.presentation_time == resized_time && resized.presentation_time > last,
            "resize changed source PTS"
        );
        ensure!(
            resized.keyframe && dimensions(&resized)? == (360, 640),
            "resize did not renegotiate an IDR at native size"
        );

        control.set_bitrate(400_000)?;
        control.force_keyframe()?;
        let repeated = next(&mut healthy)
            .await
            .context("static PLI after bitrate change")?;
        ensure!(
            repeated.keyframe && repeated.presentation_time > resized.presentation_time,
            "static PLI did not produce a fresh IDR"
        );
        ensure!(
            dimensions(&repeated)? == (360, 640),
            "static PLI changed dimensions"
        );
        ensure!(
            tokio::time::timeout(Duration::from_millis(100), healthy.recv())
                .await
                .is_err(),
            "static PLI caused repeated encoding"
        );

        frames.finish(None);
        ensure!(
            tokio::time::timeout(Duration::from_secs(3), healthy.recv())
                .await?
                .is_none(),
            "source stop did not finish its encoding"
        );
        stop(healthy).await?;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn static_refresh_preserves_the_next_due_capture() -> Result<()> {
        gst::init()?;
        for offset_us in [10_000, -20_000, 1] {
            let frames = Frames::new(FrameTiming::Capture)?;
            let settings = Settings {
                degradation_preference: piik_core::wire::DegradationPreference::Balanced,
                width: 160,
                height: 96,
                fps: 10,
                bitrate: 1_000_000,
            };
            let mut encoding =
                Encoding::start_with_encoder(frames.clone(), settings, software_encoder()?)?;
            let first = frames.clock().now()? - Duration::from_secs(1);
            publish_at(&frames, 160, 96, 0, first)?;
            ensure!(next(&mut encoding).await?.presentation_time == first);
            encoding.control().force_keyframe()?;
            let refresh = next(&mut encoding).await?;
            ensure!(refresh.keyframe && refresh.presentation_time > first);
            let raw = if offset_us < 0 {
                refresh.presentation_time - Duration::from_micros((-offset_us) as u64)
            } else {
                refresh.presentation_time + Duration::from_micros(offset_us as u64)
            };
            let expected = raw.max(refresh.presentation_time + Duration::from_nanos(11_112));
            tokio::time::sleep_until(tokio::time::Instant::from_std(raw)).await;
            publish_at(&frames, 160, 96, 1, raw)?;
            let fresh = next(&mut encoding)
                .await
                .context("first due capture after static refresh")?;
            ensure!(fresh.presentation_time == expected, "source offset {offset_us} us");
            if offset_us == 10_000 {
                // A normal frame that follows before the next deadline still gets skipped.
                let early = raw + Duration::from_millis(1);
                tokio::time::sleep_until(tokio::time::Instant::from_std(early)).await;
                publish_at(&frames, 160, 96, 2, early)?;
                ensure!(tokio::time::timeout(Duration::from_millis(150), encoding.recv())
                    .await
                    .is_err());
                let due = frames.clock().now()?;
                publish_at(&frames, 160, 96, 3, due)?;
                ensure!(next(&mut encoding).await?.presentation_time == due);
            }
            frames.finish(None);
            stop(encoding).await?;
        }
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn keyframe_request_recovers_a_budget_dropped_capture() -> Result<()> {
        gst::init()?;
        let frames = Frames::new(FrameTiming::Capture)?;
        let settings = Settings {
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
            width: 160,
            height: 96,
            fps: 10,
            bitrate: 1_000,
        };
        let mut encoding =
            Encoding::start_with_encoder(frames.clone(), settings, software_encoder()?)?;
        let first = frames.clock().now()? - Duration::from_millis(300);
        publish_at(&frames, 160, 96, 0, first)?;
        next(&mut encoding).await?;
        encoding.control().force_keyframe()?;
        let refresh = next(&mut encoding).await?;
        let late = refresh.presentation_time - Duration::from_millis(20);
        publish_at(&frames, 160, 96, 1, late)?;
        ensure!(
            tokio::time::timeout(Duration::from_millis(150), encoding.recv()).await.is_err(),
            "constrained worker emitted the ordinary picture"
        );
        encoding.control().force_keyframe()?;
        let recovered = next(&mut encoding).await?;
        ensure!(recovered.keyframe);
        ensure!(
            recovered.presentation_time == refresh.presentation_time + Duration::from_nanos(11_112),
            "first submission of the dropped capture used the PLI clock"
        );
        let requested = frames.clock().now()?;
        encoding.control().force_keyframe()?;
        ensure!(next(&mut encoding).await?.presentation_time >= requested);
        frames.finish(None);
        stop(encoding).await?;
        Ok(())
    }
}
