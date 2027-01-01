//! One codec thread per encoding; one VT frame in flight and two ordered AUs.
use super::{checked, Clock, Frames, Image, RawFrame};
pub use crate::capture::encoding::{Encoding, EncodingControl};
use crate::capture::{
    adaptation::{Input, QualityPolicy},
    cadence::{AdmissionRate, Cadence},
    encoding::{Shared, Work},
    frame_dropper::FrameDropper,
    processing_feedback::ProcessingFeedback,
    qp, ActualEncoderExecution, EncoderImplementation, EncodingExecution, FrameTiming, Settings, VideoCodec,
};
use crate::{media::clock::VIDEO_RTP_TICK_NS, EncodedFrame};
use anyhow::{anyhow, ensure, Result};
use cidre::{arc, cf, cm, cv, objc, vt};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};

#[path = "software_av1.rs"]
mod software_av1;
use software_av1::SoftwareAv1;

fn vt_codec(codec: VideoCodec) -> Result<cm::VideoCodec> {
    match codec {
        VideoCodec::H264 => Ok(cm::VideoCodec::H264),
        VideoCodec::Hevc { .. } => Ok(cm::VideoCodec::HEVC),
        _ => anyhow::bail!("capture_codec_unsupported"),
    }
}

fn specification(execution: EncodingExecution) -> Result<arc::R<cf::Dictionary>> {
    use vt::compression::encoder_spec_keys as keys;
    let key = match execution {
        EncodingExecution::HardwareOnly => keys::require_hw_accelerated_video_encoder(),
        _ => keys::enable_hw_accelerated_video_encoder(),
    };
    let hardware = if execution == EncodingExecution::Software {
        cf::Boolean::value_false()
    } else {
        cf::Boolean::value_true()
    };
    cf::Dictionary::with_keys_values(&[key], &[hardware])
        .ok_or_else(|| anyhow!("encoder specification allocation failed"))
}

pub(super) fn available(codec: VideoCodec, execution: EncodingExecution) -> bool {
    if codec == VideoCodec::Av1 { return execution != EncodingExecution::HardwareOnly; }
    let (Ok(kind), Ok(spec)) = (vt_codec(codec), specification(execution)) else { return false };
    let mut id = None;
    let mut properties = None;
    vt::video_encoder_list::supported_props_for_encoder(
        640, 360, kind, Some(&spec), &mut id, &mut properties,
    ).is_ok() && id.is_some()
}

pub fn platform_video_codecs(execution: EncodingExecution) -> Result<Vec<VideoCodec>> {
    Ok([VideoCodec::H264, VideoCodec::Av1, VideoCodec::Hevc { main_tier_ceiling: 30 }]
        .into_iter().filter(|codec| available(*codec, execution)).collect())
}

impl Encoding {
    pub fn start(frames: Frames, settings: Settings, codec: VideoCodec, execution: EncodingExecution) -> Result<Self> {
        if codec == VideoCodec::Av1 {
            ensure!(available(codec, execution), "unsupported_encoding_execution");
        } else {
            vt_codec(codec)?;
        }
        settings.validate()?;
        ensure!(settings.fps <= i32::MAX as u32, "invalid encoder FPS");
        let runtime = tokio::runtime::Handle::try_current()?;
        Self::spawn("piik-mac-encoding", move |shared| {
            let mut result = Ok(());
            objc::ar_pool(|| result = run(shared, frames, settings, codec, execution, &runtime));
            result
        })
    }
}

async fn next(
    shared: &Shared,
    frames: &Frames,
    previous: Option<Instant>,
) -> Result<Option<Work<RawFrame>>> {
    let source = frames.control();
    shared
        .next(
            |keyframe| {
                frames.recv_after(if keyframe && frames.timing() == FrameTiming::Capture {
                    None
                } else {
                    previous
                })
            },
            || source.stopped(),
        )
        .await
}

struct Codec {
    session: arc::R<vt::CompressionSession>,
    transfer: arc::R<vt::PixelTransferSession>,

    format: VideoCodec,
    qp: qp::H264,
}
impl Codec {
    fn new(settings: Settings, format: VideoCodec, execution: EncodingExecution) -> Result<Self> {
        match Self::start(settings, format, execution) {
            Err(error) if matches!(execution, EncodingExecution::Auto | EncodingExecution::Hardware) => {
                log::info!(target: "piik.encoder", "{format:?} VideoToolbox startup failed: {error:#}; trying software");
                Self::start(settings, format, EncodingExecution::Software)
            }
            result => result,
        }
    }

    fn start(settings: Settings, format: VideoCodec, execution: EncodingExecution) -> Result<Self> {
        use vt::compression::{keys, profile_level};
        let attrs = cf::Dictionary::with_keys_values(
            &[
                cv::pixel_buffer_keys::pixel_format(),
                cv::pixel_buffer_keys::io_surf_props(),
            ],
            &[
                cv::PixelFormat::_32_BGRA.to_cf_number(),
                &*cf::Dictionary::new(),
            ],
        )
        .ok_or_else(|| anyhow!("image attributes allocation failed"))?;
        let transfer = checked(vt::PixelTransferSession::new())?;
        let hardware = specification(execution)?;
        let session = checked(vt::CompressionSession::new::<()>(
            settings.width,
            settings.height,
            vt_codec(format)?,
            Some(&hardware),
            Some(&attrs),
            None,
            None,
            std::ptr::null_mut(),
        ))?;
        // Construct the complete owner before property/prepare calls so every
        // partial initialization error still invalidates both sessions.
        let mut codec = Self {
            session,
            transfer,

            format,
            qp: qp::H264::default(),
        };
        checked(codec.transfer.set_scaling_normal())?;
        checked(
            codec
                .session
                .set_prop(keys::real_time(), Some(cf::Boolean::value_true())),
        )?;
        checked(codec.session.set_prop(
            keys::allow_frame_reordering(),
            Some(cf::Boolean::value_false()),
        ))?;
        checked(codec.session.set_prop(
            keys::profile_lvl(),
            Some(match format {
                VideoCodec::H264 => profile_level::h264::constrained_baseline_auto_lvl(),
                VideoCodec::Hevc { .. } => profile_level::hevc::main_auto_lvl(),
                _ => anyhow::bail!("capture_codec_unsupported"),
            }),
        ))?;
        checked(codec.session.set_prop(
            keys::expected_frame_rate(),
            Some(&cf::Number::from_i32(settings.fps as i32)),
        ))?;
        codec.bitrate(settings.bitrate)?;
        checked(codec.session.prepare())?;
        Ok(codec)
    }
    fn implementation(&self) -> Option<EncoderImplementation> {
        // cidre exposes the decoder counterpart but not this compression key.
        unsafe extern "C" {
            static kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder: &'static cf::String;
        }
        let property = self.session.prop(unsafe {
            kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder
        }).ok()??;
        let execution = if property.try_as_boolean()?.value() {
            ActualEncoderExecution::Hardware
        } else {
            ActualEncoderExecution::Software
        };
        let provider = self.session.prop(vt::compression::keys::encoder_id()).ok().flatten()
            .and_then(|id| id.try_as_string().map(ToString::to_string));
        Some(EncoderImplementation { execution, provider })
    }
    fn bitrate(&mut self, bitrate: u32) -> Result<()> {
        checked(self.session.set_prop(
            vt::compression::keys::avarage_bit_rate(),
            Some(&cf::Number::from_i64(i64::from(bitrate))),
        ))
    }
    fn encode(
        &mut self,
        image: &Image,
        time: Instant,
        duration: cm::Time,
        force: bool,
        clock: Clock,
    ) -> Result<(EncodeOutcome, Instant, Instant)> {
        // VT may retain an input after its AU callback. Its pool alone decides
        // when that pixel buffer can be reused; never overwrite a submitted image.
        let pool = self
            .session
            .pixel_buf_pool()
            .ok_or_else(|| anyhow!("missing VT input pool"))?;
        let destination = checked(pool.pixel_buf())?;
        checked(self.transfer.transfer(image.pixels(), &destination))?;
        let props = if force {
            Some(
                cf::Dictionary::with_keys_values(
                    &[vt::compression_props::frame_keys::force_key_frame()],
                    &[cf::Boolean::value_true()],
                )
                .ok_or_else(|| anyhow!("frame properties allocation failed"))?,
            )
        } else {
            None
        };
        let pts = clock.timestamp(time);
        let format = self.format;
        let (reply, result) = mpsc::sync_channel(1);
        let submitted = Instant::now();
        checked(self.session.enc_frame_with_output_handler(
            &destination,
            pts,
            duration,
            props.as_deref(),
            std::ptr::null_mut(),
            move |status, flags, sample| {
                let completed = Instant::now();
                let output = checked(status.result()).and_then(|_| {
                    if flags.contains(vt::EncodeInfoFlags::FRAME_DROPPED) {
                        return Ok(EncodeOutcome::Dropped);
                    }
                    match sample {
                        Some(sample) => access_unit(sample, clock, format).map(EncodeOutcome::Frame),
                        None => Ok(EncodeOutcome::NoOutput),
                    }
                });
                let _ = reply.send(output.map(|outcome| (outcome, submitted, completed)));
            },
        ))?;
        drop(destination);
        match result.try_recv() {
            Ok(frame) => frame,
            Err(mpsc::TryRecvError::Disconnected) => {
                Err(anyhow!("VT callback closed before output"))
            }
            Err(mpsc::TryRecvError::Empty) => {
                // Same public completion pattern used by the prior mature VT
                // wrapper: force only this accepted frame out if still pending.
                checked(self.session.complete_frames(pts))?;
                result
                    .recv()
                    .map_err(|_| anyhow!("VT callback closed before output"))?
            }
        }
    }
}
impl Drop for Codec {
    fn drop(&mut self) {
        self.session.invalidate();
        self.transfer.invalidate();
    }
}
fn access_unit(sample: &cm::SampleBuf, clock: Clock, codec: VideoCodec) -> Result<EncodedFrame> {
    let keyframe = sample.is_key_frame();
    let format = sample
        .format_desc()
        .ok_or_else(|| anyhow!("missing VT output format"))?;
    let hevc = matches!(codec, VideoCodec::Hevc { .. });
    let (count, header) = checked(if hevc {
        format.hevc_params_count_and_header_len()
    } else {
        format.h264_params_count_and_header_len()
    })?;
    ensure!((1..=4).contains(&header), "invalid VT length header");
    let mut bytes = Vec::new();
    if keyframe {
        for index in 0..count {
            bytes.extend_from_slice(&[0, 0, 0, 1]);
            bytes.extend_from_slice(checked(if hevc { format.hevc_param_set_at(index) } else { format.h264_param_set_at(index) })?);
        }
    }
    let block = sample
        .data_buf()
        .ok_or_else(|| anyhow!("missing VT data"))?;
    let data = checked(Vec::<u8>::try_from(block))?;
    ensure!(!data.is_empty(), "empty VT output");
    let mut data = data.as_slice();
    while !data.is_empty() {
        let header = header as usize;
        ensure!(data.len() >= header, "truncated VT length");
        let length = data[..header]
            .iter()
            .fold(0usize, |size, byte| (size << 8) | usize::from(*byte));
        data = &data[header..];
        ensure!(length > 0 && length <= data.len(), "truncated VT NAL");
        bytes.extend_from_slice(&[0, 0, 0, 1]);
        bytes.extend_from_slice(&data[..length]);
        data = &data[length..];
    }
    Ok(EncodedFrame {
        vp8: None,
        bytes,
        keyframe,
        presentation_time: clock.project(sample.pts())?,
    })
}

enum EncodeOutcome {
    Frame(EncodedFrame),
    Dropped,
    NoOutput,
}

enum WorkerCodec {
    VideoToolbox(Codec),
    Av1(SoftwareAv1),
}

fn run(
    shared: &Shared,
    frames: Frames,
    settings: Settings,
    format: VideoCodec,
    execution: EncodingExecution,
    runtime: &tokio::runtime::Handle,
) -> Result<()> {
    let clock = frames.clock();
    let started = Instant::now();
    let mut policy = QualityPolicy::new(format, settings.degradation_preference, 0);
    let requested_max = (frames.timing() == FrameTiming::Capture).then_some(settings.fps);
    let mut usage: Option<ProcessingFeedback> = None;
    let mut implementation = None;
    let mut pending_implementation = None;
    let mut frame_limit = requested_max;
    let mut cadence = Cadence::new(requested_max.unwrap_or(settings.fps));
    let mut admission_rate = AdmissionRate::default();
    let mut dropper = FrameDropper::new();
    dropper.set_rates(settings.bitrate as f32 / 1000.0, 0.0);
    let mut codec: Option<WorkerCodec> = None;
    let mut size = (0, 0);
    let mut bitrate = settings.bitrate;
    let mut previous_raw = None;
    let mut submitted: Option<(Instant, Instant)> = None;
    let mut pending_keyframe = false;
    let result = (|| {
        while let Some(work) = runtime.block_on(next(shared, &frames, previous_raw))? {
            let (raw, explicit_force) = match work {
                Work::Bitrate(next) => {
                    bitrate = next;
                    if let Some(codec) = &mut codec {
                        match codec { WorkerCodec::VideoToolbox(vt) => vt.bitrate(bitrate)?, WorkerCodec::Av1(aom) => aom.set_bitrate(bitrate)? }
                    }
                    dropper.set_rates(bitrate as f32 / 1000.0, admission_rate.fps.unwrap_or(0.0));
                    continue;
                }
                Work::Frame(raw, force) => (raw, force),
            };
            let repeated = previous_raw == Some(raw.time);
            previous_raw = Some(raw.time);
            let mut force = explicit_force || pending_keyframe;
            let (width, height) = raw.image.size();
            let fitted = Settings {
                bitrate,
                ..settings.fitted(width, height)
            };
            if codec.is_some() {
                policy.tick(
                    started.elapsed().as_millis() as u64,
                    Input {
                        pixels: size.0 * size.1,
                        fps: admission_rate.fps.unwrap_or(0.0).round() as u32,
                    },
                );
                shared.publish_limitation(&policy);
            }
            let restrictions = policy.restrictions();
            let fitted = restrictions.apply(fitted, requested_max);
            let (fitted, codec_limit) = format.encoding_settings(fitted, requested_max);
            let next_limit = restrictions.frame_rate_limit(codec_limit);
            if next_limit != frame_limit {
                frame_limit = next_limit;
                if let Some(usage) = &mut usage { usage.target_frame_rate(frame_limit.unwrap_or(30)); }
                cadence = Cadence::new(frame_limit.unwrap_or(settings.fps));
                admission_rate = AdmissionRate::default();
            }
            let source_time = clock.timestamp(raw.time).value / 100;
            if !force && frame_limit.is_some() && !cadence.accept(source_time) {
                continue;
            }
            if !repeated {
                if let Some(fps) = admission_rate.observe(source_time) {
                    if dropper.should_drop_at_rate(bitrate as f32 / 1000.0, fps) && !force {
                        policy.report_drop();
                        continue;
                    }
                }
            }
            if codec.is_none() || size != (fitted.width, fitted.height) {
                // Each encode returns only after its one callback; no old AU is
                // in flight when this session is invalidated on a size change.
                drop(codec.take());
                let (next, identity) = match format {
                    VideoCodec::Av1 => {
                        let encoder = SoftwareAv1::new(fitted)?;
                        (WorkerCodec::Av1(encoder), Some(EncoderImplementation {
                            provider: Some("libaom".into()),
                            execution: ActualEncoderExecution::Software,
                        }))
                    }
                    _ => {
                        let encoder = Codec::new(fitted, format, execution)?;
                        let identity = encoder.implementation();
                        (WorkerCodec::VideoToolbox(encoder), identity)
                    }
                };
                if implementation != identity {
                    shared.retire_implementation();
                    if implementation.is_some() {
                        policy.clear_processing(started.elapsed().as_millis() as u64);
                        shared.publish_limitation(&policy);
                    }
                    usage = identity.as_ref().map(|encoder| ProcessingFeedback::new(
                        encoder.execution, frame_limit.unwrap_or(30), started.elapsed().as_micros() as i64,
                    ));
                }
                pending_implementation = identity.clone();
                implementation = identity;
                codec = Some(next);
                size = (fitted.width, fitted.height);
                force = true;
            }
            // ExpectedFrameRate is only VT's startup hint. Actual admission and
            // sample duration follow this encoding's observed source cadence.
            let duration = admission_rate.fps.map_or(cm::Time::invalid(), |fps| {
                cm::Time::new(
                    (1_000_000_000.0 / fps).round().max(1.0) as i64,
                    1_000_000_000,
                )
            });
            let codec = codec.as_mut().unwrap();
            let mut time = raw.time;
            if frames.timing() == FrameTiming::Capture {
                if let Some((last_raw, last_pts)) = submitted {
                    if explicit_force && raw.time == last_raw {
                        time = clock.project(cm::Clock::host_time_clock().time())?;
                    }
                    time = time.max(last_pts + Duration::from_nanos(VIDEO_RTP_TICK_NS));
                }
            }
            let input = Input {
                pixels: fitted.width * fitted.height,
                fps: admission_rate.fps.unwrap_or(0.0).round() as u32,
            };
            let frame = match codec {
                WorkerCodec::VideoToolbox(vt) => {
                    let (outcome, submitted, completed) = vt.encode(&raw.image, time, duration, force, clock)?;
                    if let Some(usage) = &mut usage {
                        let submitted_us = (submitted - started).as_micros() as i64;
                        if matches!(outcome, EncodeOutcome::Frame(_)) {
                            let id = usage.started(input, submitted_us, &mut policy);
                            usage.completed(id, input, (completed - started).as_micros() as i64, &mut policy);
                        } else {
                            usage.admitted(None, input, submitted_us, &mut policy);
                        }
                    }
                    outcome
                }
                WorkerCodec::Av1(aom) => {
                    let pts = clock.timestamp(time).value / 100;
                    let duration = if duration.is_numeric() {
                        (duration.value as f64 * 10_000_000.0 / f64::from(duration.scale)).round() as u32
                    } else { 10_000_000 / fitted.fps.max(1) };
                    aom.with_planes(raw.image.pixels(), |encoder, y, ys, uv, uvs| {
                        let usage = usage.as_mut().expect("libaom has known software execution");
                        let id = usage.started(input, started.elapsed().as_micros() as i64, &mut policy);
                        // Both planes are validated and remain locked throughout this call.
                        let unit = unsafe { encoder.encode_planes(y, ys, uv, uvs, pts, duration.max(1), force) }?;
                        if unit.is_some() { usage.completed(id, input, started.elapsed().as_micros() as i64, &mut policy); }
                        Ok(unit)
                    })?.map_or(EncodeOutcome::NoOutput, |unit| EncodeOutcome::Frame(EncodedFrame {
                        bytes: unit.bytes, presentation_time: time, keyframe: unit.keyframe, vp8: None,
                    }))
                }
            };
            submitted = Some((raw.time, time));
            let frame = match frame {
                EncodeOutcome::Frame(frame) => frame,
                other => {
                    if matches!(other, EncodeOutcome::Dropped) {
                        policy.report_drop();
                    } else {
                        policy.report_unconfirmed_drop();
                    }
                    pending_keyframe = force;
                    continue;
                }
            };
            if let Some(identity) = pending_implementation.take() {
                shared.publish_implementation(identity);
            }
            policy.report_encoded(
                match codec { WorkerCodec::VideoToolbox(vt) if format == VideoCodec::H264 => vt.qp.parse(&frame.bytes), _ => None },
                started.elapsed().as_micros() as u64,
            );
            dropper.fill(frame.bytes.len(), !frame.keyframe);
            pending_keyframe = force && !frame.keyframe;
            if !shared.push(frame) {
                break;
            }
        }
        Ok(())
    })();
    // The sole codec owner completes and invalidates on this thread before joining.
    // A failure retires only this encoding; Frames/source/audio remain untouched.
    let completed = codec
        .as_ref()
        .map_or(Ok(()), |codec| match codec { WorkerCodec::VideoToolbox(vt) => checked(vt.session.complete_all()), WorkerCodec::Av1(_) => Ok(()) });
    drop(codec);
    result.and(completed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hardware_only_requires_videotoolbox_and_excludes_libaom() -> Result<()> {
        use vt::compression::encoder_spec_keys as keys;
        use EncodingExecution::*;
        let enable = keys::enable_hw_accelerated_video_encoder();
        let require = keys::require_hw_accelerated_video_encoder();
        for (execution, key, value) in [
            (Auto, enable, cf::Boolean::value_true()),
            (Hardware, enable, cf::Boolean::value_true()),
            (Software, enable, cf::Boolean::value_false()),
            (HardwareOnly, require, cf::Boolean::value_true()),
        ] {
            let spec = specification(execution)?;
            assert!(spec.value(key).unwrap().equal(value));
            assert_eq!(available(VideoCodec::Av1, execution), execution != HardwareOnly);
        }
        let settings = Settings {
            degradation_preference: crate::capture::DegradationPreference::Balanced,
            width: 320, height: 180, fps: 10, bitrate: 1_000_000,
        };
        let result = Encoding::start(Frames::new(FrameTiming::Capture)?, settings, VideoCodec::Av1, HardwareOnly);
        assert_eq!(result.err().unwrap().to_string(), "unsupported_encoding_execution");
        Ok(())
    }
}
