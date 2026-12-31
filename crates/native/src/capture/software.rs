//! One synchronous NV12/readback/adaptation owner for CPU encoders.
use super::{
    adaptation::{Input, QualityPolicy},
    aom_software,
    cadence::{AdmissionRate, Cadence},
    converter::Converter,
    frame_dropper::FrameDropper,
    frames::RawFrame,
    mf_software,
    output::{fitted, OutputStatus, Presentation, Shared},
    processing_feedback::ProcessingFeedback,
    qp, vp8, ActualEncoderExecution, CaptureClock, EncoderImplementation, FrameTiming, Settings,
    VideoCodec,
};
use anyhow::Result;
use std::{slice, sync::Arc, time::Instant};
use windows::Win32::Graphics::Direct3D11::*;

struct AccessUnit {
    bytes: Vec<u8>,
    keyframe: bool,
    qp: Option<i32>,
    vp8: Option<crate::Vp8FrameMetadata>,
}
enum Encoder {
    Av1(aom_software::Encoder),
    Vp8(vp8::Encoder),
    H264(mf_software::Encoder, qp::H264),
}
impl Encoder {
    fn new(codec: VideoCodec, settings: Settings) -> Result<Self> {
        Ok(match codec {
            VideoCodec::Hevc { .. } => anyhow::bail!("no software HEVC encoder"),
            VideoCodec::Av1 => Self::Av1(aom_software::Encoder::new(settings)?),
            VideoCodec::Vp8 => Self::Vp8(vp8::Encoder::new(settings)?),
            VideoCodec::H264 => {
                Self::H264(mf_software::Encoder::new(settings)?, qp::H264::default())
            }
        })
    }
    fn set_bitrate(&mut self, bitrate: u32) -> Result<()> {
        match self {
            Self::Av1(encoder) => encoder.set_bitrate(bitrate),
            Self::Vp8(encoder) => encoder.set_bitrate(bitrate),
            Self::H264(encoder, _) => encoder.set_bitrate(bitrate),
        }
    }
    fn implementation(&self) -> EncoderImplementation {
        EncoderImplementation {
            provider: match self {
                Self::Av1(_) => Some("libaom".into()),
                Self::Vp8(_) => Some("libvpx".into()),
                Self::H264(encoder, _) => encoder.name(),
            },
            execution: ActualEncoderExecution::Software,
        }
    }
    fn encode(
        &mut self,
        pixels: &[u8],
        pitch: usize,
        pts: i64,
        duration: u32,
        force: bool,
    ) -> Result<Option<AccessUnit>> {
        match self {
            Self::Av1(encoder) => Ok(encoder
                .encode_nv12(pixels, pitch, pts, duration, force)?
                .map(|unit| AccessUnit {
                    bytes: unit.bytes,
                    keyframe: unit.keyframe,
                    qp: None,
                    vp8: None,
                })),
            Self::Vp8(encoder) => {
                Ok(encoder
                    .encode(pixels, pitch, pts, duration, force)?
                    .map(|unit| AccessUnit {
                        bytes: unit.bytes,
                        keyframe: unit.keyframe,
                        qp: unit.qp,
                        vp8: Some(crate::Vp8FrameMetadata {
                            non_reference: unit.non_reference,
                            ..Default::default()
                        }),
                    }))
            }
            Self::H264(encoder, qp) => {
                let unit = encoder.encode(pixels, pitch, pts, duration, force)?;
                let quantizer = qp.parse(&unit.bytes);
                Ok(Some(AccessUnit {
                    bytes: unit.bytes,
                    keyframe: unit.keyframe,
                    qp: quantizer,
                    vp8: None,
                }))
            }
        }
    }
}

/// CPU encoders share scheduling, adaptation and NV12 readback.
pub(super) fn run(
    shared: &Arc<Shared>,
    settings: Settings,
    codec: VideoCodec,
    clock: CaptureClock,
    timing: FrameTiming,
) -> Result<()> {
    let requested_max = (timing == FrameTiming::Capture).then_some(settings.fps);
    let Some((device, fitted_initial)) = shared.first_frame(settings)? else {
        return Ok(());
    };
    let context = unsafe { device.GetImmediateContext()? };
    let (mut current, initial_limit) = codec.encoding_settings(fitted_initial, requested_max);
    let mut encoder = Encoder::new(codec, current)?;
    let mut implementation = encoder.implementation();
    let mut converter = Converter::new(&device, current)?;
    let mut staging = None;
    let mut last_capture = None;
    let mut presentation = Presentation::default();
    let started = Instant::now();
    let mut policy = QualityPolicy::new(codec, settings.degradation_preference, 0);
    let usage_max = (timing == FrameTiming::Capture).then_some(settings.fps);
    let mut usage = ProcessingFeedback::new(
        ActualEncoderExecution::Software,
        usage_max.unwrap_or(30),
        0,
    );
    let mut frame_limit = initial_limit;
    let mut cadence = Cadence::new(initial_limit.unwrap_or(settings.fps));
    let mut admission_rate = AdmissionRate::default();
    let mut dropper = FrameDropper::new();
    dropper.set_rates(current.bitrate as f32 / 1000.0, 0.0);
    enum Work {
        Stop,
        Bitrate(u32),
        Frame(RawFrame, bool),
    }
    loop {
        let work = {
            let mut state = shared.state.lock().unwrap();
            state.limitation = policy.limitation();
            loop {
                if state.stop {
                    break Work::Stop;
                }
                if let Some(bitrate) = state.bitrate.take() {
                    break Work::Bitrate(bitrate);
                }
                if let Some((frame, force)) = state.admit_frame(
                    timing,
                    last_capture,
                    &presentation,
                    frame_limit,
                    &mut cadence,
                ) {
                    break Work::Frame(frame, force);
                }
                shared.request_frame(&mut state);
                state = shared.wait_for_frame(state);
            }
        };
        let (frame, mut force) = match work {
            Work::Stop => break,
            Work::Bitrate(bitrate) => {
                encoder.set_bitrate(bitrate)?;
                current.bitrate = bitrate;
                dropper.set_rates(bitrate as f32 / 1000.0, admission_rate.fps.unwrap_or(0.0));
                continue;
            }
            Work::Frame(frame, force) => (frame, force),
        };
        let repeated = last_capture == Some(frame.qpc);
        last_capture = Some(frame.qpc);
        policy.tick(
            started.elapsed().as_millis() as u64,
            Input {
                pixels: current.width * current.height,
                fps: admission_rate.fps.unwrap_or(0.0).round() as u32,
            },
        );
        let next = policy.restrictions().apply(
            fitted(
                Settings {
                    bitrate: current.bitrate,
                    ..settings
                },
                &frame,
            ),
            requested_max,
        );

        let (next, codec_limit) = codec.encoding_settings(next, requested_max);
        let next_limit = policy.restrictions().frame_rate_limit(codec_limit);
        if next_limit != frame_limit {
            frame_limit = next_limit;
            usage.target_frame_rate(policy.restrictions().frame_rate_limit(usage_max).unwrap_or(30));
            cadence = Cadence::new(frame_limit.unwrap_or(settings.fps));
            if frame_limit.is_some() && !force {
                cadence.accept(frame.qpc);
            }
            admission_rate = AdmissionRate::default();
        }
        if !repeated {
            if let Some(fps) = admission_rate.observe(frame.qpc) {
                if dropper.should_drop_at_rate(current.bitrate as f32 / 1000.0, fps) && !force {
                    policy.report_drop();
                    continue;
                }
            }
        }
        // VP8 and AV1 use per-frame durations. The software H.264 MFT takes
        // its frame rate from the negotiated media type.
        let rebuild = (next.width, next.height) != (current.width, current.height)
            || (next.fps != current.fps && !matches!(codec, VideoCodec::Vp8 | VideoCodec::Av1));
        current = next;
        if rebuild {
            encoder = Encoder::new(codec, current)?;
            implementation = encoder.implementation();
            converter = Converter::new(&device, current)?;
            staging = None;
            force = true;
        }
        let qpc = presentation.next_qpc(clock, timing, frame.qpc)?;
        let texture = converter.convert(&frame.texture, frame.color_space)?;
        if staging.is_none() {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe {
                texture.GetDesc(&mut desc);
            }
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            desc.MiscFlags = 0;
            unsafe {
                device.CreateTexture2D(&desc, None, Some(&mut staging))?;
            }
        }
        let staging = staging.as_ref().unwrap();
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        let unit = unsafe {
            context.CopyResource(staging, &texture);
            context.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let length = mapped.RowPitch as usize * current.height as usize * 3 / 2;
            let pixels = slice::from_raw_parts(mapped.pData.cast(), length);
            let input = Input {
                pixels: current.width * current.height,
                fps: admission_rate.fps.unwrap_or(0.0).round() as u32,
            };
            let usage_id = usage.started(input, started.elapsed().as_micros() as i64, &mut policy);
            let unit = encoder.encode(
                pixels,
                mapped.RowPitch as usize,
                qpc,
                (10_000_000.0 / admission_rate.fps.unwrap_or(current.fps as f32))
                    .round()
                    .max(1.0) as u32,
                force,
            );
            if unit.as_ref().is_ok_and(|unit| unit.is_some()) {
                usage.completed(
                    usage_id,
                    input,
                    started.elapsed().as_micros() as i64,
                    &mut policy,
                );
            }
            context.Unmap(staging, 0);
            unit?
        };
        presentation.submitted(frame.qpc, qpc);
        if let Some(unit) = unit {
            policy.report_encoded(unit.qp, started.elapsed().as_micros() as u64);
            dropper.fill(unit.bytes.len(), !unit.keyframe);
            if matches!(
                shared.output(
                    crate::EncodedFrame {
                        bytes: unit.bytes,
                        presentation_time: clock.instant(qpc),
                        keyframe: unit.keyframe,
                        vp8: unit.vp8,
                    },
                    &implementation,
                ),
                OutputStatus::Stopped
            ) {
                break;
            }
        } else {
            policy.report_drop();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::{
        decoder, output::Encoding, DegradationPreference, EncodingExecution, Runtime,
    };
    use futures_util::FutureExt;
    use std::time::Duration;
    use tokio::sync::mpsc;
    use windows::Win32::Graphics::Dxgi::Common::*;

    #[test]
    fn software_h264_output_over_its_target_reads_as_held_for_bandwidth() -> Result<()> {
        let _runtime = Runtime::new()?;
        let (width, height) = (640, 360);
        let settings = Settings {
            width, height, fps: 30, bitrate: 1_000_000,
            degradation_preference: DegradationPreference::Balanced,
        };
        let mut encoder = Encoder::new(VideoCodec::H264, settings)?;
        let mut dropper = FrameDropper::new();
        dropper.set_rates(1000.0, 30.0);
        let mut pixels = vec![128; width as usize * height as usize * 3 / 2];
        let mut rng = 1u32;
        let mut policy = QualityPolicy::new(VideoCodec::H264, settings.degradation_preference, 0);
        // Pressure varies with the MFT's rate-control reaction. Feed known actual output
        // through the unchanged production dropper and policy at each candidate input.
        for i in 0..120i64 {
            for pixel in &mut pixels {
                rng ^= rng << 13;
                rng ^= rng >> 17;
                rng ^= rng << 5;
                *pixel = rng as u8;
            }
            policy.tick(i as u64 * 33, Input { pixels: width * height, fps: 30 });
            if dropper.should_drop_at_rate(1000.0, 30.0) && i != 0 {
                policy.report_drop();
            } else if let Some(unit) = encoder.encode(&pixels, width as usize, i * 333_333, 333_333, i == 0)? {
                policy.report_encoded(unit.qp, i as u64 * 33_000);
                dropper.fill(unit.bytes.len(), !unit.keyframe);
            }
        }
        let held = policy.limitation().durations;
        assert!(held.bandwidth > 0, "actual encoder did not produce rate pressure: {held:?}");
        Ok(())
    }

    // A timer-driven keyframe re-sends a static screen and resets its quality.
    #[test]
    fn cpu_codecs_emit_keyframes_only_on_request() -> Result<()> {
        for codec in [VideoCodec::H264, VideoCodec::Vp8] {
            let settings = Settings {
                width: 160,
                height: 110,
                fps: 10,
                bitrate: 300_000,
                degradation_preference: super::super::DegradationPreference::Balanced,
            };
            let mut encoder = Encoder::new(codec, settings)?;
            let pixels = vec![128; 192 * 110 * 3 / 2];
            // Three seconds, past the two-second period these encoders once forced.
            for index in 0..30 {
                let unit = encoder
                    .encode(&pixels, 192, index * 1_000_000, 1_000_000, index == 0)?
                    .unwrap();
                assert_eq!(unit.keyframe, index == 0, "{codec:?} frame {index}");
            }
        }
        Ok(())
    }

    #[test]
    fn cpu_codecs_keep_controls_metadata_and_quality_feedback() -> Result<()> {
        for codec in [VideoCodec::H264, VideoCodec::Vp8] {
            for (width, height, pitch) in [(160, 110, 192), (320, 180, 384)] {
                let settings = Settings {
                    width,
                    height,
                    fps: 30,
                    bitrate: 300_000,
                    degradation_preference: super::super::DegradationPreference::Balanced,
                };
                let mut encoder = Encoder::new(codec, settings)?;
                let mut pixels = vec![128; pitch * height as usize * 3 / 2];
                let epoch = Instant::now();
                let mut usage = ProcessingFeedback::new(ActualEncoderExecution::Software, 30, 0);
                let mut policy = QualityPolicy::new(codec, settings.degradation_preference, 0);
                let input = Input {
                    pixels: width * height,
                    fps: 30,
                };
                for index in 0..12 {
                    if index == 6 {
                        encoder.set_bitrate(150_000)?;
                    }
                    for y in 0..height as usize {
                        for x in 0..width as usize {
                            pixels[y * pitch + x] = (32 + (x + y + index * 11) % 190) as u8;
                        }
                    }
                    let id = usage.started(input, epoch.elapsed().as_micros() as i64, &mut policy);
                    let unit = encoder
                        .encode(
                            &pixels,
                            pitch,
                            index as i64 * 333333,
                            333333,
                            index == 0 || index == 6,
                        )?
                        .unwrap();
                    usage.completed(id, input, epoch.elapsed().as_micros() as i64, &mut policy);
                    assert_eq!(unit.keyframe, index == 0 || index == 6);
                    assert_eq!(unit.vp8.is_some(), codec == VideoCodec::Vp8);
                    if codec == VideoCodec::H264 && unit.keyframe {
                        use h264_reader::nal::{sps::SeqParameterSet, Nal, RefNal};
                        let nal = crate::media::h264::nals(&unit.bytes)?
                            .find(|nal| nal[0] & 31 == 7)
                            .expect("software H264 keyframe SPS");
                        let sps =
                            SeqParameterSet::from_bits(RefNal::new(nal, &[], true).rbsp_bits())
                                .expect("software H264 SPS");
                        let signal = sps.vui_parameters.unwrap().video_signal_type.unwrap();
                        let color = signal.colour_description.unwrap();
                        assert!(!signal.video_full_range_flag);
                        assert_eq!(
                            (
                                color.colour_primaries,
                                color.transfer_characteristics,
                                color.matrix_coefficients
                            ),
                            (6, 1, 6)
                        );
                    }
                    assert!(unit.qp.is_some(), "{codec:?} lacks quality feedback");
                }
            }
        }
        Ok(())
    }

    fn image(device: &ID3D11Device, gray: u8) -> Result<ID3D11Texture2D> {
        image_pixels(device, &[gray, gray, gray, 255].repeat(640 * 360))
    }

    fn image_pixels(device: &ID3D11Device, pixels: &[u8]) -> Result<ID3D11Texture2D> {
        let mut texture = None;
        unsafe {
            device.CreateTexture2D(
                &D3D11_TEXTURE2D_DESC {
                    Width: 640,
                    Height: 360,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    BindFlags: (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
                    ..Default::default()
                },
                Some(&D3D11_SUBRESOURCE_DATA {
                    pSysMem: pixels.as_ptr().cast(),
                    SysMemPitch: 640 * 4,
                    ..Default::default()
                }),
                Some(&mut texture),
            )?;
        }
        Ok(texture.unwrap())
    }

    #[tokio::test]
    async fn software_av1_worker_accepts_rate_update_and_independent_unit() -> Result<()> {
        let _runtime = Runtime::new()?;
        let device = decoder::device()?;
        let pixels: Vec<_> = (0..640 * 360)
            .flat_map(|i| {
                if i / 640 < 180 {
                    [0, 0, 255, 255]
                } else {
                    [128, 128, 128, 255]
                }
            })
            .collect();
        let texture = image_pixels(&device, &pixels)?;
        let mut encoded = Vec::new();
        let clock = CaptureClock::new()?;
        let origin = clock.now()?;
        let (requests, mut pending) = mpsc::channel(1);
        let (mut encoding, _) = Encoding::start(
            Settings {
                width: 640,
                height: 360,
                fps: 30,
                bitrate: 2_000_000,
                degradation_preference: DegradationPreference::Balanced,
            },
            VideoCodec::Av1,
            EncodingExecution::Software,
            clock,
            FrameTiming::Capture,
            requests,
        )?;
        let exercise = async {
            assert_eq!(pending.recv().await, Some(None));
            for index in 0..3 {
                if index == 1 {
                    encoding.control().set_bitrate(1_000_000)?;
                }
                let qpc = origin + index * 10_000_000 / 30;
                encoding.shared.input(
                    Some(RawFrame {
                        texture: Arc::new(texture.clone()),
                        color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                        qpc,
                    }),
                    index == 2,
                )?;
                assert_eq!(pending.recv().await, Some(Some(qpc)));
                let (mut frame, implementation) = encoding
                    .recv()
                    .now_or_never()
                    .flatten()
                    .transpose()?
                    .expect("worker output");
                assert_eq!(implementation, (index == 0).then(|| EncoderImplementation {
                    provider: Some("libaom".into()),
                    execution: ActualEncoderExecution::Software,
                }));
                assert_eq!(clock.presentation_qpc(frame.presentation_time), qpc);
                encoded.extend_from_slice(&frame.bytes);
                if index != 1 {
                    assert!(frame.keyframe);
                    let mut sequence = crate::media::av1::Sequence::default();
                    assert!(sequence.prepare(&mut frame.bytes, true)?);
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        let result = tokio::time::timeout(Duration::from_secs(10), exercise).await;
        encoding.stop()?;
        result??;
        if let Some(output) = std::env::var_os("PIIK_TEST_AV1_OUTPUT") {
            std::fs::write(output, encoded)?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn fps_change_only_seeds_cadence_for_ordinary_input() -> Result<()> {
        let _runtime = Runtime::new()?;
        let device = decoder::device()?;
        let flat = image(&device, 28)?;
        let changed = image(&device, 160)?;
        let clock = CaptureClock::new()?;
        let origin = clock.now()?;
        let time = |index: i64| origin + index * 10_000_000 / 60;
        for force in [false, true] {
            let (requests, mut pending) = mpsc::channel(1);
            let (mut encoding, _) = Encoding::start(
                Settings {
                    width: 640,
                    height: 360,
                    fps: 60,
                    bitrate: 1_000,
                    degradation_preference: DegradationPreference::Balanced,
                },
                VideoCodec::Vp8,
                EncodingExecution::Software,
                clock,
                FrameTiming::Capture,
                requests,
            )?;
            let exercise = async {
                assert_eq!(pending.recv().await, Some(None));
                for index in 0..=61 {
                    // Starve the frame dropper, then clear its budget before probing cadence.
                    if index == 46 {
                        encoding.control().set_bitrate(30_000_000)?;
                    }
                    if index == 60 {
                        // Only now are the policy's 60 samples available. Even if setup
                        // ran slowly, the next input is the first eligible quality check.
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    }
                    let qpc = time(index);
                    let submitted = Instant::now();
                    let texture = if index == 61 { &changed } else { &flat };
                    encoding.shared.input(
                        Some(RawFrame {
                            texture: Arc::new(texture.clone()),
                            color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                            qpc,
                        }),
                        index == 0 || (index == 60 && force),
                    )?;
                    // Admitted inputs publish before the next request.
                    assert_eq!(pending.recv().await, Some(Some(qpc)));
                    // A request for newer input can precede the final deferred output.
                    // Balanced at 640x360 limits ordinary input to 15 fps here.
                    let output = if index == 61 && !force {
                        let output = encoding.recv().await;
                        assert!(submitted.elapsed() >= Duration::from_nanos(10_000_000 / 15 * 100));
                        output
                    } else {
                        encoding.recv().now_or_never().flatten()
                    }
                    .transpose()?
                    .map(|(frame, _)| frame);
                    match index {
                        60 => assert_eq!(output.expect("FPS transition frame").keyframe, force),
                        61 => assert_eq!(
                            output.map(|frame| (
                                clock.presentation_qpc(frame.presentation_time),
                                frame.keyframe
                            )),
                            Some((qpc, false)),
                            "forced transition = {force}"
                        ),
                        _ => {}
                    }
                }
                Ok::<_, anyhow::Error>(())
            };
            let result = tokio::time::timeout(Duration::from_secs(30), exercise).await;
            encoding.stop()?;
            result??;
        }
        Ok(())
    }
}
