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
    collections::VecDeque,
    sync::{atomic::{AtomicU64, Ordering}, Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};
use tokio::sync::Notify;

#[derive(Default)]
struct State {
    stop: bool,
    done: bool,
    accepting: bool,
    started: bool,
    limitation: Option<crate::capture::adaptation::LimitationObservation>,
    implementation: Option<EncoderImplementation>,
    output: VecDeque<gst::Sample>,
    error: Option<String>,
    force: bool,
    bitrate: Option<u32>,
}
#[derive(Default)]
struct Shared {
    encoder: u64,
    state: Mutex<State>,
    space: Condvar,
    // Odd during an actual wait on the full AU handoff. A changed value retires
    // older submissions even if both endpoints of the wait fell between probes.
    output_wait: AtomicU64,
    changed: Notify,
    available: Notify,
}
impl Shared {
    fn stop(&self) {
        let mut state = self.state.lock().unwrap();
        state.stop = true;
        state.output.clear();
        drop(state);
        self.space.notify_all();
        self.changed.notify_waiters();
    }
    /// Called by the sole appsink streaming callback, after pulling its sample.
    fn deliver(
        &self,
        sample: gst::Sample,
        clock: &Clock,
        family: VideoCodec,
        implementation: Option<&EncoderImplementation>,
    ) -> Result<bool> {
        let mut state = self.state.lock().unwrap();
        let accepting = |state: &State| state.accepting && !state.stop;
        if state.output.len() == 2 && accepting(&state) {
            self.output_wait.fetch_add(1, Ordering::Release);
            state = self
                .space
                .wait_while(state, |state| state.output.len() == 2 && accepting(state))
                .unwrap();
            self.output_wait.fetch_add(1, Ordering::Release);
        }
        if !accepting(&state) {
            return Ok(false);
        }
        if !state.started {
            let first = access_unit(&sample, clock)
                .and_then(|frame| crate::media::encodings::first_codec(family, &frame));
            if let Err(error) = first {
                state.accepting = false;
                return Err(error);
            }
            state.implementation = implementation.cloned();
            state.started = true;
        }
        state.output.push_back(sample);
        drop(state);
        self.available.notify_one();
        Ok(true)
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
            if state.stop { None } else { state.implementation.clone() }
        }
    }

    pub(crate) fn limitation_reader(&self) -> impl Fn() -> Option<crate::capture::adaptation::LimitationReading> + Send + Sync {
        let worker = Arc::downgrade(&self.0);
        move || {
            let worker = worker.upgrade()?;
            let state = worker.state.lock().ok()?;
            if state.stop { return None; }
            Some(crate::capture::adaptation::LimitationReading { encoder: worker.encoder, observation: state.limitation? })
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
        Self::start_inner(frames, settings, VideoCodec::H264, EncodingExecution::Auto, Some(vec![encoder]))
    }
    fn start_inner(
        frames: Frames,
        settings: Settings,
        codec: VideoCodec,
        execution: EncodingExecution,
        encoders: Option<Vec<gst::Element>>,
    ) -> Result<Self> {
        settings.validate()?;
        ensure!(settings.fps <= i32::MAX as u32, "invalid encoder FPS");
        let runtime = tokio::runtime::Handle::try_current()?;
        let clock = frames.clock();
        let shared = Arc::new(Shared {
            encoder: super::super::adaptation::next_encoder_id(),
            ..Shared::default()
        });
        let worker = shared.clone();
        let thread = thread::Builder::new()
            .name("piik-linux-encoding".into())
            .spawn(move || {
                worker.supervise(|| runtime.block_on(run(&worker, frames, settings, codec, execution, encoders)))
            })?;
        Ok(Self {
            shared,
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
            let sample = {
                let mut state = self.shared.state.lock().unwrap();
                if state.done {
                    return state.error.take().map(|error| Err(anyhow!(error)));
                }
                state.output.pop_front()
            };
            if let Some(sample) = sample {
                self.shared.space.notify_one();
                return Some(access_unit(&sample, &self.clock));
            }
            available.await;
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
    let software = if execution == EncodingExecution::Software
        || codec == VideoCodec::H264
        || (execution == EncodingExecution::Auto && codec == VideoCodec::Av1)
    {
        match codec {
            VideoCodec::H264 => gst::ElementFactory::find("x264enc"),
            VideoCodec::Hevc { .. } => gst::ElementFactory::find("x265enc"),
            VideoCodec::Av1 => gst::ElementFactory::find("av1enc"),
            _ => None,
        }
    } else {
        None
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
            boolean(&encoder, "row-mt", true);
            let tile_columns = if settings.width >= 2560 || settings.height >= 1440 {
                2
            } else if settings.width >= 1280 || settings.height >= 720 {
                1
            } else {
                0
            };
            if tile_columns > 0 {
                let _ = numeric(&encoder, "tile-columns", tile_columns, NumericRange::CapAtMaximum);
            }
            let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(64) as u64);
            let _ = numeric(&encoder, "threads", threads, NumericRange::CapAtMaximum);
            let content = match settings.degradation_preference {
                crate::capture::DegradationPreference::MaintainFramerate => "default",
                crate::capture::DegradationPreference::MaintainResolution
                | crate::capture::DegradationPreference::Balanced => "screen",
            };
            enum_nick(&encoder, "tune-content", content);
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

struct SoftwareInput {
    id: Option<i64>,
    started_us: i64,
    thread: thread::ThreadId,
    input: Input,
    previous_pending: bool,
}

#[derive(Default)]
struct SoftwareService {
    pending: Option<SoftwareInput>,
}

enum Timing {
    Software(SoftwareService),
    Hardware { aligned: bool, output_wait: u64 },
}

struct EncoderService {
    usage: ProcessingFeedback,
    input: Input,
    timing: Timing,
}

/// Encoders can offset output timestamps and compensate in their TIME segment.
fn frame_id(pad: &gst::Pad, buffer: &gst::BufferRef) -> Option<i64> {
    let segment = pad.sticky_event::<gst::event::Segment>(0)?;
    let time = segment.segment().downcast_ref::<gst::ClockTime>()?
        .to_running_time(buffer.pts()?)?;
    time.nseconds().try_into().ok()
}

fn stamp_admission(buffer: &mut gst::BufferRef, reference: &gst::Caps, start_us: i64) {
    gst::ReferenceTimestampMeta::add(buffer, reference, gst::ClockTime::from_useconds(start_us as u64), None);
}

fn admission_time(buffer: &gst::BufferRef, reference: &gst::Caps) -> Option<i64> {
    buffer.iter_meta::<gst::ReferenceTimestampMeta>()
        .find(|meta| meta.reference() == reference.as_ref())
        .and_then(|meta| meta.timestamp().useconds().try_into().ok())
}

impl SoftwareService {
    fn entered(&mut self, id: Option<i64>, started_us: i64, input: Input) {
        self.pending = Some(SoftwareInput {
            id,
            started_us,
            thread: thread::current().id(),
            input,
            previous_pending: self.pending.is_some(),
        });
    }

    fn emitted(&mut self, id: Option<i64>) -> Option<SoftwareInput> {
        let frame = self.pending.take()?;
        (!frame.previous_pending
            && id.is_some()
            && frame.id == id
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
    service: Option<EncoderService>,
}

fn install_encoder_probes(
    encoder: &gst::Element,
    feedback: &Arc<Mutex<Feedback>>,
    started: Instant,
    shared: &Arc<Shared>,
) -> Result<()> {
    let probe_types = gst::PadProbeType::BUFFER
        | gst::PadProbeType::EVENT_DOWNSTREAM
        | gst::PadProbeType::EVENT_FLUSH;
    // ReferenceTimestampMeta travels with GstVideoCodecFrame's input. The
    // encoder copies it to the corresponding output, or releases it on drop.
    let reference = gst::Caps::builder("timestamp/x-piik-encoder-admission")
        .field("worker", shared.encoder)
        .build();
    for (pad, ingress) in [("sink", true), ("src", false)] {
        let feedback = feedback.clone();
        let worker = shared.clone();
        let reference = reference.clone();
        encoder
            .static_pad(pad)
            .with_context(|| format!("encoder {pad} pad missing"))?
            .add_probe(probe_types, move |observed, info| {
                let now_us = started.elapsed().as_micros() as i64;
                let id = info.buffer().and_then(|buffer| frame_id(observed, buffer));
                let mut feedback = feedback.lock().unwrap();
                let Feedback { service, policy, .. } = &mut *feedback;
                let service = service.as_mut().unwrap();
                if let Some(buffer) = info.buffer_mut() {
                    match &mut service.timing {
                        Timing::Software(software) if ingress => {
                            software.entered(id, started.elapsed().as_micros() as i64, service.input);
                        }
                        Timing::Software(software) => {
                            if let Some(frame) = software.emitted(id).filter(|_| buffer.size() > 0)
                            {
                                let id =
                                    service.usage.started(frame.input, frame.started_us, policy);
                                service.usage.completed(id, frame.input, now_us, policy);
                            }
                        }
                        Timing::Hardware { aligned, output_wait } => {
                            let current = worker.output_wait.load(Ordering::Acquire);
                            if *output_wait != current {
                                service.usage.discard_incomplete();
                                *output_wait = current;
                            }
                            if ingress {
                                let writable = if current % 2 == 0 && id.is_some() {
                                    Some(buffer.make_mut())
                                } else { None };
                                let start_us = started.elapsed().as_micros() as i64;
                                service.usage.admitted(id, service.input, start_us, policy);
                                if let Some(writable) = writable {
                                    stamp_admission(writable, &reference, start_us);
                                }
                            } else if (*aligned || buffer.flags().contains(gst::BufferFlags::MARKER))
                                && buffer.size() > 0 && !buffer.flags().intersects(
                                    gst::BufferFlags::HEADER | gst::BufferFlags::CORRUPTED | gst::BufferFlags::GAP,
                                )
                            {
                                let id = id.filter(|_| current % 2 == 0);
                                let start = id.and_then(|_| admission_time(buffer, &reference));
                                service.usage.paired_output(id, start, service.input, now_us, policy);
                            }
                        }
                    }
                } else if let Some(event) = info.event() {
                    match event.view() {
                        gst::EventView::Caps(caps) => {
                            if ingress {
                                service.input.pixels = gst_video::VideoInfo::from_caps(caps.caps())
                                    .ok().and_then(|info| info.width().checked_mul(info.height())).unwrap_or(0);
                            } else if let Timing::Hardware { aligned, .. } = &mut service.timing {
                                *aligned = caps.caps().structure(0)
                                    .and_then(|s| s.get::<&str>("alignment").ok())
                                    .is_some_and(|value| matches!(value, "au" | "tu" | "frame"));
                            }
                        }
                        gst::EventView::Segment(_) | gst::EventView::FlushStart(_) | gst::EventView::FlushStop(_) => {}
                        _ => return gst::PadProbeReturn::Ok,
                    }
                    // Output CAPS/SEGMENT may arrive during the first encode.
                    // Input reconfiguration owns retirement of pending samples.
                    match &mut service.timing {
                        Timing::Software(software)
                            if ingress
                                || matches!(event.type_(), gst::EventType::FlushStart | gst::EventType::FlushStop) =>
                        {
                            software.pending = None;
                        }
                        Timing::Hardware { .. } if ingress => service.usage.discard_incomplete(),
                        _ => {}
                    }
                }
                gst::PadProbeReturn::Ok
            })
            .with_context(|| format!("could not observe encoder {pad}"))?;
    }
    Ok(())
}

async fn run(
    shared: &Arc<Shared>,
    frames: Frames,
    mut settings: Settings,
    family: VideoCodec,
    execution: EncodingExecution,
    encoders: Option<Vec<gst::Element>>,
) -> Result<()> {
    let factories = encoders
        .is_none()
        .then(|| encoder_factories(family, execution));
    let mut candidates =
        encoders
            .into_iter()
            .flatten()
            .map(Ok)
            .chain(factories.into_iter().flatten().map(|factory| {
                factory
                    .create()
                    .build()
                    .with_context(|| format!("{} initialization failed", factory.name()))
            }));
    let source = frames.control();
    let mut error: Option<anyhow::Error> = None;
    loop {
        if source.is_stopped() {
            return source.stopped().await;
        }
        if shared.state.lock().unwrap().stop {
            return Ok(());
        }
        let Some(encoder) = candidates.next() else {
            return Err(
                error.unwrap_or_else(|| anyhow!("no {family:?} encoder with live bitrate control"))
            );
        };
        if let Some(previous) = error.take() {
            log::info!(target: "piik.encoder", "Linux encoder startup skipped: {previous:#}");
        }
        let failure = match encoder {
            Ok(encoder) => {
                let provider = encoder.name();
                match run_pipeline(shared, &frames, &mut settings, family, encoder).await? {
                    Some(error) => error.context(format!("{provider} encoding failed")),
                    None => return Ok(()),
                }
            }
            Err(error) => error,
        };
        if shared.state.lock().unwrap().started {
            return Err(failure);
        }
        error = Some(failure);
    }
}

/// Returns an encoder failure separately from capture termination or failure.
async fn run_pipeline(
    shared: &Arc<Shared>,
    frames: &Frames,
    settings: &mut Settings,
    family: VideoCodec,
    encoder: gst::Element,
) -> Result<Option<anyhow::Error>> {
    let clock = frames.clock();
    let capture_timing = frames.timing() == FrameTiming::Capture;
    let requested_max = capture_timing.then_some(settings.fps);
    let source = frames.control();
    let sink = gst_app::AppSink::builder()
        .caps(&encoded_caps(family))
        .sync(false)
        .async_(false)
        .wait_on_eos(false)
        .build();
    let output_pad = sink.static_pad("sink").context("encoded sink pad missing")?;
    let (codec, messages) = match Codec::new(&clock, *settings, family, &sink, encoder) {
        Ok(pipeline) => pipeline,
        Err(error) => return Ok(Some(error)),
    };
    let implementation = codec.encoder.factory().and_then(|factory| {
        let name = factory.name();
        let (provider, execution) = if factory
            .metadata("klass")
            .is_some_and(|class| class.split('/').any(|part| part == "Hardware"))
        {
            (name.as_str(), ActualEncoderExecution::Hardware)
        } else if aom_encoder(&codec.encoder) {
            ("libaom", ActualEncoderExecution::Software)
        } else if matches!(name.as_str(), "x264enc" | "x265enc") {
            (name.as_str(), ActualEncoderExecution::Software)
        } else {
            return None;
        };
        Some(EncoderImplementation {
            provider: Some(provider.into()),
            execution,
        })
    });
    let started = Instant::now();
    let mut dropper = FrameDropper::new();
    dropper.set_rates(settings.bitrate as f32 / 1_000.0, 0.0);
    let feedback = Arc::new(Mutex::new(Feedback {
        policy: QualityPolicy::new(family, settings.degradation_preference, 0),
        dropper,
        qp: (family == VideoCodec::H264).then(qp::H264::default),
        service: implementation.as_ref().map(|provider| EncoderService {
            usage: ProcessingFeedback::new(provider.execution, requested_max.unwrap_or(30), 0),
            input: Input { pixels: 0, fps: 0 },
            timing: match provider.execution {
                ActualEncoderExecution::Hardware => Timing::Hardware {
                    aligned: false,
                    output_wait: 0,
                },
                ActualEncoderExecution::Software => Timing::Software(SoftwareService::default()),
            },
        }),
    }));
    if implementation.is_some() {
        if let Err(error) = install_encoder_probes(&codec.encoder, &feedback, started, shared) {
            return Ok(Some(error));
        }
    }
    // Close this handoff before dropping the pipeline. Its streaming callback
    // can be waiting for space, and a retired attempt must not publish a frame.
    struct Delivery<'a>(&'a Shared);
    impl Drop for Delivery<'_> {
        fn drop(&mut self) {
            let mut state = self.0.state.lock().unwrap();
            state.accepting = false;
            let started = state.started;
            drop(state);
            if started {
                self.0.stop();
            } else {
                self.0.space.notify_all();
            }
        }
    }
    let _delivery = Delivery(shared);
    {
        let mut state = shared.state.lock().unwrap();
        state.accepting = true;
        state.force = true;
        state.limitation = None;
    }
    let handoff = shared.clone();
    let output_clock = clock.clone();
    sink.set_callbacks(gst_app::AppSinkCallbacks::builder().new_sample(move |sink| {
        let sample = sink.pull_sample().map_err(|_| gst::FlowError::Flushing)?;
        match handoff.deliver(sample, &output_clock, family, implementation.as_ref()) {
            Ok(true) => Ok(gst::FlowSuccess::Ok),
            Ok(false) => Err(gst::FlowError::Flushing),
            Err(error) => {
                gst::element_error!(sink, gst::StreamError::Encode, ("invalid initial picture: {error:#}"));
                Err(gst::FlowError::Error)
            }
        }
    }).build());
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
        }
        gst::PadProbeReturn::Ok
    });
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
    let mut current = *settings;
    let mut previous = None;
    let mut submitted: Option<(Instant, Instant)> = None;
    loop {
        let changed = shared.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        let (force, next_bitrate) = {
            let mut state = shared.state.lock().unwrap();
            if state.stop {
                return Ok(None);
            }
            (state.force, state.bitrate.take())
        };
        if let Some(next) = next_bitrate {
            settings.bitrate = next;
            if let Err(error) = codec.bitrate(next) {
                return Ok(Some(error));
            }
            current.bitrate = next;
            feedback.lock().unwrap().dropper.set_rates(
                current.bitrate as f32 / 1_000.0,
                admission_rate.fps.unwrap_or(0.0),
            );
        }
        let raw = tokio::select! {
            biased;
            stopped = source.stopped() => return stopped.map(|()| None),
            message = messages.next() => {
                return Ok(Some(message.as_deref().and_then(message_error)
                    .unwrap_or_else(|| anyhow!("encoder bus closed"))));
            },
            _ = &mut changed => continue,
            raw = frames.recv_after(if force && capture_timing { None } else { previous }) => match raw? {
                Some(raw) => raw,
                None => return Ok(None),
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
                ..*settings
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
            if let Some(service) = feedback.lock().unwrap().service.as_mut() {
                service.input.fps = 0;
                service.usage.target_frame_rate(frame_limit.unwrap_or(30));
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
                if let Some(service) = feedback.service.as_mut() {
                    service.input.fps = fps.round() as u32;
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
        let sample = match codec.sample(raw, time, current, rate, duration, &clock, force) {
            Ok(sample) => sample,
            Err(error) => return Ok(Some(error)),
        };
        loop {
            let changed = shared.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let next_bitrate = {
                let mut state = shared.state.lock().unwrap();
                if state.stop {
                    return Ok(None);
                }
                state.bitrate.take()
            };
            if let Some(next) = next_bitrate {
                settings.bitrate = next;
                if let Err(error) = codec.bitrate(next) {
                    return Ok(Some(error));
                }
                current.bitrate = next;
                feedback.lock().unwrap().dropper.set_rates(
                    current.bitrate as f32 / 1_000.0,
                    admission_rate.fps.unwrap_or(0.0),
                );
            }
            tokio::select! {
                biased;
                stopped = source.stopped() => return stopped.map(|()| None),
                message = messages.next() => {
                    return Ok(Some(message.as_deref().and_then(message_error)
                        .unwrap_or_else(|| anyhow!("encoder bus closed"))));
                },
                _ = &mut changed => {},
                sent = input.send(sample.clone()) => {
                    if let Err(error) = sent {
                        return Ok(Some(error.into()));
                    }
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

    #[test]
    fn hardware_frame_id_matches_across_encoder_segment_offsets() -> Result<()> {
        gst::init()?;
        let observed = |offset| -> Result<_> {
            let pad = gst::Pad::builder(gst::PadDirection::Src).build();
            pad.set_active(true)?;
            let mut segment = gst::FormattedSegment::<gst::ClockTime>::new();
            segment.set_start(gst::ClockTime::from_seconds(offset));
            pad.store_sticky_event(&gst::event::Segment::new(&segment))?;
            let mut buffer = gst::Buffer::new();
            assert!(frame_id(&pad, &buffer).is_none());
            buffer.make_mut().set_pts(gst::ClockTime::from_mseconds(offset * 1000 + 37));
            Ok(frame_id(&pad, &buffer))
        };
        assert_eq!(observed(0)?, Some(37_000_000));
        assert_eq!(observed(3600)?, observed(0)?);
        Ok(())
    }

    fn software_encoder() -> Result<gst::Element> {
        Ok(gst::ElementFactory::make("x264enc").build()?)
    }

    #[test]
    #[ignore = "requires the system GStreamer x264 encoder"]
    fn codec_frame_preserves_admission_stamp_and_pairs_software_timing() -> Result<()> {
        verify_software_timing("x264enc")
    }

    #[test]
    #[ignore = "requires the system GStreamer x265 encoder"]
    fn x265_frame_pairs_software_timing() -> Result<()> {
        verify_software_timing("x265enc")
    }

    fn verify_software_timing(factory: &str) -> Result<()> {
        gst::init()?;
        let pipeline = Pipeline(gst::Pipeline::new());
        let raw = gst::Caps::builder("video/x-raw")
            .field("format", "I420").field("width", 64i32).field("height", 64i32)
            .field("framerate", gst::Fraction::new(25, 1)).build();
        let input = gst_app::AppSrc::builder().format(gst::Format::Time).caps(&raw).build();
        let encoder = gst::ElementFactory::make(factory).build()?;
        encoder.set_property_from_str("tune", "zerolatency");
        encoder.set_property_from_str("speed-preset", "ultrafast");
        if factory == "x265enc" {
            encoder.set_property("option-string", "bframes=0:open-gop=0:scenecut=0");
        }
        let output = gst_app::AppSink::builder().sync(false).async_(false).build();
        let elements: [&gst::Element; 3] = [input.upcast_ref(), &encoder, output.upcast_ref()];
        pipeline.0.add_many(elements)?;
        gst::Element::link_many(elements)?;
        let reference = gst::Caps::builder("timestamp/x-piik-encoder-admission").field("worker", 1u64).build();
        let src = encoder.static_pad("src").context("missing encoder src pad")?;
        let feedback = Arc::new(Mutex::new(Feedback {
            policy: QualityPolicy::new(
                VideoCodec::H264,
                piik_core::wire::DegradationPreference::Balanced,
                0,
            ),
            dropper: FrameDropper::new(),
            qp: None,
            service: Some(EncoderService {
                usage: ProcessingFeedback::new(ActualEncoderExecution::Software, 25, 0),
                input: Input { pixels: 0, fps: 25 },
                timing: Timing::Software(SoftwareService::default()),
            }),
        }));
        let paired = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let probe = src.add_probe(gst::PadProbeType::BUFFER, {
            let feedback = feedback.clone();
            let paired = paired.clone();
            move |pad, info| {
                let feedback = feedback.lock().unwrap();
                let service = feedback.service.as_ref().unwrap();
                let Timing::Software(software) = &service.timing else { unreachable!() };
                let id = info.buffer().and_then(|buffer| frame_id(pad, buffer));
                paired.store(software.pending.as_ref().is_some_and(|pending| {
                    id.is_some() && pending.id == id && !pending.previous_pending
                        && pending.input.pixels == 64 * 64
                        && pending.thread == thread::current().id()
                }), Ordering::Release);
                gst::PadProbeReturn::Ok
            }
        }).context("missing timing observer")?;
        install_encoder_probes(&encoder, &feedback, Instant::now(), &Arc::new(Shared::default()))?;
        pipeline.0.set_state(gst::State::Playing)?;
        for (pts_ms, start) in [(40, Some(51_000)), (80, None)] {
            let mut buffer = gst::Buffer::from_mut_slice(vec![128u8; 64 * 64 * 3 / 2]);
            let writable = buffer.make_mut();
            writable.set_pts(gst::ClockTime::from_mseconds(pts_ms));
            writable.set_duration(gst::ClockTime::from_mseconds(40));
            if let Some(start) = start { stamp_admission(writable, &reference, start); }
            input.push_buffer(buffer)?;
            let sample = output.try_pull_sample(gst::ClockTime::from_seconds(3)).context("missing software encoder output")?;
            let encoded = sample.buffer().context("missing software encoder AU")?;
            assert_eq!(frame_id(&src, encoded), Some((pts_ms * 1_000_000) as i64));
            if factory == "x264enc" {
                assert_ne!(encoded.pts(), Some(gst::ClockTime::from_mseconds(pts_ms)));
            }
            assert_eq!(admission_time(encoded, &reference), start);
            assert!(paired.swap(false, Ordering::AcqRel));
            let feedback = feedback.lock().unwrap();
            let service = feedback.service.as_ref().unwrap();
            assert!(matches!(&service.timing, Timing::Software(software) if software.pending.is_none()));
        }
        src.remove_probe(probe);
        Ok(())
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
    fn software_service_only_accepts_unambiguous_frame_pairs() {
        let mut service = SoftwareService::default();
        let input = Input { pixels: 320 * 192, fps: 24 };
        service.entered(Some(1), 2_000, input);
        let frame = service.emitted(Some(1)).unwrap();
        assert_eq!(
            (frame.started_us, frame.input.pixels, frame.input.fps),
            (2_000, 320 * 192, 24)
        );

        service.entered(Some(2), 35_000, input);
        service.entered(Some(3), 68_000, input);
        assert!(service.emitted(Some(3)).is_none());
        service.entered(Some(4), 101_000, input);
        assert!(service.emitted(Some(2)).is_none());
        assert!(service.emitted(Some(4)).is_none());
        service.entered(None, 134_000, input);
        assert!(service.emitted(None).is_none());
        service.entered(Some(5), 167_000, input);
        assert_eq!(service.emitted(Some(5)).unwrap().started_us, 167_000);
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
    async fn encoder_failure_retries_only_before_first_usable_picture() -> Result<()> {
        use std::sync::atomic::AtomicBool;

        gst::init()?;
        let frames = Frames::new(FrameTiming::Capture)?;
        let settings = Settings {
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
            width: 160,
            height: 96,
            fps: 30,
            bitrate: 600_000,
        };
        let failing = software_encoder()?;
        let winning = software_encoder()?;
        let unused = software_encoder()?;
        let first_failed_while_playing = Arc::new(AtomicBool::new(false));
        let fail_winner = Arc::new(AtomicBool::new(false));
        let unused_received_input = Arc::new(AtomicBool::new(false));
        for (encoder, inject, observed) in [
            (
                &failing,
                Arc::new(AtomicBool::new(true)),
                first_failed_while_playing.clone(),
            ),
            (
                &winning,
                fail_winner.clone(),
                Arc::new(AtomicBool::new(false)),
            ),
            (
                &unused,
                Arc::new(AtomicBool::new(false)),
                unused_received_input.clone(),
            ),
        ] {
            let pad = encoder
                .static_pad("sink")
                .context("missing fixture input pad")?;
            let encoder = encoder.downgrade();
            pad.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
                let encoder = encoder.upgrade().unwrap();
                observed.store(
                    encoder.current_state() == gst::State::Playing,
                    Ordering::Release,
                );
                if inject.load(Ordering::Acquire) {
                    gst::element_error!(
                        encoder,
                        gst::StreamError::Encode,
                        ("injected encoder input failure")
                    );
                    gst::PadProbeReturn::Drop
                } else {
                    gst::PadProbeReturn::Ok
                }
            })
            .context("could not inject encoder input failure")?;
        }
        let mut encoding = Encoding::start_inner(
            frames.clone(),
            settings,
            VideoCodec::H264,
            EncodingExecution::Auto,
            Some(vec![failing.clone(), winning.clone(), unused.clone()]),
        )?;
        let implementation = encoding.control().implementation_reader();
        assert_eq!(implementation(), None);
        let captured = publish(&frames, 160, 96, 0)?;
        let first = next(&mut encoding).await?;
        assert!(first_failed_while_playing.load(Ordering::Acquire));
        assert_eq!(failing.current_state(), gst::State::Null);
        crate::media::encodings::first_codec(VideoCodec::H264, &first)?;
        assert_eq!(dimensions(&first)?, (160, 96));
        assert_eq!(first.presentation_time, captured);
        assert_eq!(
            implementation(),
            Some(EncoderImplementation {
                provider: Some("x264enc".into()),
                execution: ActualEncoderExecution::Software,
            })
        );

        fail_winner.store(true, Ordering::Release);
        encoding.control().force_keyframe()?;
        let error = next(&mut encoding).await.unwrap_err();
        assert!(format!("{error:#}").contains("injected encoder input failure"));
        let error = tokio::time::timeout(
            Duration::from_secs(3),
            tokio::task::spawn_blocking(move || encoding.stop()),
        )
        .await??
        .unwrap_err();
        assert!(format!("{error:#}").contains("injected encoder input failure"));
        assert_eq!(winning.current_state(), gst::State::Null);
        assert!(!unused_received_input.load(Ordering::Acquire));
        assert_eq!(implementation(), None);
        Ok(())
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
        let implementation = healthy.control().implementation_reader();
        assert_eq!(implementation(), None);
        let first_time = publish(&frames, 1920, 1080, 0)?;
        let first = next(&mut healthy).await.context("initial healthy AU")?;
        assert_eq!(
            implementation(),
            Some(EncoderImplementation {
                provider: Some("x264enc".into()),
                execution: ActualEncoderExecution::Software,
            })
        );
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
        // Leave the other handoff unread until both its AU slots and input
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
        ensure!(slow.shared.output_wait.load(Ordering::Acquire) % 2 == 1,
            "the slow encoder never waited for its full output");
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
        assert_eq!(implementation(), None);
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
