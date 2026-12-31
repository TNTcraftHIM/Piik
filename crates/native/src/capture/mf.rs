//! One hardware MFT worker; capture clocks and feed lifetime retain their owners.
use super::{
    adaptation::{Input, QualityPolicy},
    cadence::{AdmissionRate, Cadence},
    converter::Converter,
    frame_dropper::FrameDropper,
    frames::RawFrame,
    mf_common::{media_type, normalize_level_1b, Com},
    output::{fitted, OutputStatus, Presentation, Shared},
    processing_feedback::ProcessingFeedback,
    qp, CaptureClock, FrameTiming, Settings, VideoCodec,
};
use crate::EncodedFrame;
use anyhow::{anyhow, ensure, Context as _, Result};
use std::{mem::ManuallyDrop, ptr, sync::Arc, time::Instant};
use windows::{
    core::{implement, IUnknown, Interface, Ref},
    Win32::{
        Foundation::E_NOTIMPL,
        Graphics::{
            Direct3D11::{ID3D11Device, ID3D11Texture2D},
            Dxgi::IDXGIDevice,
        },
        Media::MediaFoundation::*,
        System::{Com::CoTaskMemFree, Variant::VARIANT},
    },
};

// A higher input rate lowers the per-frame budget. Correct it immediately
// after a pause, but keep the one-second gate on budget increases.
fn bitrate_rate_update(
    fps: f32,
    limit: Option<u32>,
    current: u32,
    elapsed_ms: Option<u64>,
) -> Option<u32> {
    let measured = (fps.round() as u32).min(limit.unwrap_or(u32::MAX));
    (measured > current
        || (measured > 0 && measured < current && elapsed_ms.is_none_or(|ms| ms >= 1_000)))
        .then_some(measured)
}

#[cfg(test)]
#[test]
fn bitrate_correction_respects_the_limit_and_only_delays_budget_increases() {
    assert_eq!(bitrate_rate_update(60.0, Some(30), 30, None), None);
    assert_eq!(bitrate_rate_update(60.0, Some(30), 1, Some(17)), Some(30));
    assert_eq!(bitrate_rate_update(60.0, None, 30, Some(17)), Some(60));
    assert_eq!(bitrate_rate_update(1.0, None, 60, Some(999)), None);
    assert_eq!(bitrate_rate_update(1.0, None, 60, Some(1_000)), Some(1));
    assert_eq!(bitrate_rate_update(0.1, None, 60, None), None);
}

#[implement(IMFAsyncCallback)]
struct Events {
    generator: IMFMediaEventGenerator,
    shared: Arc<Shared>,
}
impl IMFAsyncCallback_Impl for Events_Impl {
    fn GetParameters(&self, _: *mut u32, _: *mut u32) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn Invoke(&self, result: Ref<IMFAsyncResult>) -> windows::core::Result<()> {
        // Complete the platform request even if the encoder has stopped.
        let event = unsafe {
            self.generator.EndGetEvent(result.ok()?).map_err(anyhow::Error::from).and_then(|event| {
                // Only a failed encoder status is an encode failure. Keep event API errors intact.
                event.GetStatus()?.ok().map_err(super::mf_common::encode_failure)?;
                Ok(event.GetType()?)
            })
        };
        let mut state = self.shared.state.lock().map_err(|_| MF_E_SHUTDOWN)?;
        if state.stop {
            return Err(MF_E_SHUTDOWN.into());
        }
        state.event = Some(event);
        drop(state);
        self.shared.wake();
        Ok(())
    }
}
pub(super) struct Encoder {
    sequence: crate::media::av1::Sequence,
    codec: VideoCodec,
    activate: IMFActivate,
    transform: IMFTransform,
    events: IMFMediaEventGenerator,
    callback: IMFAsyncCallback,
    api: ICodecAPI,
    info: MFT_OUTPUT_STREAM_INFO,
    hevc_max_bitrate: Option<u32>,
    qp: qp::H264,
    _manager: IMFDXGIDeviceManager,
    _com: Com,
}
struct AccessUnit {
    bytes: Vec<u8>,
    pts: i64,
    keyframe: bool,
    completed: Instant,
}

impl Drop for Encoder {
    fn drop(&mut self) {
        unsafe {
            let _ = self.activate.ShutdownObject();
        }
    }
}
fn output_subtype(codec: VideoCodec) -> windows::core::GUID {
    match codec { VideoCodec::Hevc { .. } => MFVideoFormat_HEVC, VideoCodec::Av1 => MFVideoFormat_AV1, VideoCodec::H264 => MFVideoFormat_H264,
        VideoCodec::Vp8 => unreachable!("VP8 uses libvpx") }
}

fn activation(device: Option<&ID3D11Device>, subtype: windows::core::GUID) -> Result<Option<IMFActivate>> {
    unsafe {
            let mut attributes = None;
            MFCreateAttributes(&mut attributes, 1)?;
            let attributes = attributes.unwrap();
            if let Some(device) = device {
                let adapter = device.cast::<IDXGIDevice>()?.GetAdapter()?.GetDesc()?;
                attributes.SetBlob(
                    &MFT_ENUM_ADAPTER_LUID,
                    std::slice::from_raw_parts(
                        (&adapter.AdapterLuid as *const _) as *const u8,
                        std::mem::size_of_val(&adapter.AdapterLuid),
                    ),
                )?;
            }
            let input = MFT_REGISTER_TYPE_INFO {
                guidMajorType: MFMediaType_Video,
                guidSubtype: MFVideoFormat_NV12,
            };
            let output = MFT_REGISTER_TYPE_INFO {
                guidMajorType: MFMediaType_Video,
                guidSubtype: subtype,
            };
            let mut list: *mut Option<IMFActivate> = ptr::null_mut();
            let mut count = 0;
            MFTEnum2(
                MFT_CATEGORY_VIDEO_ENCODER,
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                Some(&input),
                Some(&output),
                &attributes,
                &mut list,
                &mut count,
            )?;
            if count == 0 {
                CoTaskMemFree(Some(list as _));
                return Ok(None);
            }
            let entries = std::slice::from_raw_parts_mut(list, count as usize);
            let activate = entries[0].take();
            for entry in entries {
                drop(entry.take());
            }
            CoTaskMemFree(Some(list as _));
        Ok(activate)
    }
}

pub(super) fn has_encoder(device: Option<&ID3D11Device>, codec: VideoCodec) -> Result<bool> {
    let _com = Com::start()?;
    Ok(activation(device, output_subtype(codec))?.is_some())
}

fn set_format(transform: &IMFTransform, settings: Settings, codec: VideoCodec) -> Result<MFT_OUTPUT_STREAM_INFO> {
    unsafe {
        let output = super::mf_common::encoder_output(settings, codec)?;
        transform.SetOutputType(0, &output, 0)?;
        transform.SetInputType(0, &media_type(&MFVideoFormat_NV12, settings)?, 0)?;
        if codec == VideoCodec::Av1 {
            let actual = transform.GetOutputCurrentType(0)?;
            ensure!(actual.GetGUID(&MF_MT_SUBTYPE)? == MFVideoFormat_AV1 && actual.GetUINT32(&MF_MT_MPEG2_PROFILE)? == eAVEncAV1VProfile_Main_420_8.0 as u32, "AV1 encoder did not accept Main 8-bit 4:2:0");
        }
        Ok(transform.GetOutputStreamInfo(0)?)
    }
}

impl Encoder {
    fn new(device: &ID3D11Device, settings: Settings, codec: VideoCodec, shared: Arc<Shared>) -> Result<Self> {
        unsafe {
            let com = Com::start()?;
            let activate = activation(Some(device), output_subtype(codec))?.context("no hardware encoder for this capture adapter and format")?;
            let transform: IMFTransform = activate.ActivateObject()?;
            // Until the Encoder owner is complete, every failed initialization still
            // shuts down the activated asynchronous MFT before MF/COM are released.
            let result = (|| -> Result<_> {
                transform
                    .GetAttributes()?
                    .SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
                let mut token = 0;
                let mut manager = None;
                MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
                let manager = manager.unwrap();
                manager.ResetDevice(device, token)?;
                transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)?;
                let api = transform.cast::<ICodecAPI>()?;
                api.SetValue(
                    &CODECAPI_AVEncCommonRateControlMode,
                    &VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32),
                )?;
                api.SetValue(
                    &CODECAPI_AVEncCommonMeanBitRate,
                    &VARIANT::from(settings.bitrate),
                )?;
                // Keep the driver default when this optional GOP setting is rejected.
                let _ = api.SetValue(
                    &CODECAPI_AVEncMPVGOPSize,
                    &VARIANT::from(super::KEYFRAME_INTERVAL_FRAMES),
                );
                if matches!(codec, VideoCodec::Av1 | VideoCodec::Hevc { .. }) {
                    api.SetValue(&CODECAPI_AVLowLatencyMode, &VARIANT::from(true))?;
                } else if codec == VideoCodec::H264 {
                    // Keep the driver defaults when these optional controls are rejected.
                    let _ = api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &VARIANT::from(0u32));
                    let _ = api.SetValue(&CODECAPI_AVLowLatencyMode, &VARIANT::from(true));
                }
                let info = set_format(&transform, settings, codec)?;
                let events = transform.cast::<IMFMediaEventGenerator>()?;
                let callback: IMFAsyncCallback = Events {
                    generator: events.clone(),
                    shared,
                }
                .into();
                events.BeginGetEvent(&callback, None::<&IUnknown>)?;
                transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
                transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
                Ok((api, manager, info, events, callback))
            })();
            match result {
                Ok((api, manager, info, events, callback)) => Ok(Self {
                    sequence: Default::default(), codec, activate,
                    transform,
                    hevc_max_bitrate: match codec {
                        VideoCodec::Hevc { main_tier_ceiling } => super::hevc_max_bitrate(main_tier_ceiling),
                        _ => None,
                    },
                    api,
                    info,
                    events,
                    callback,
                    qp: qp::H264::default(),
                    _manager: manager,
                    _com: com,
                }),
                Err(error) => {
                    let _ = activate.ShutdownObject();
                    Err(error)
                }
            }
        }
    }
    // Chromium MFVEA keeps media-type FPS fixed and compensates the hardware
    // bitrate in both directions instead of restarting for cadence changes:
    // https://chromium.googlesource.com/chromium/src/+/6ffa76bb4156526eb14d582183f2bd725e3cd262/media/gpu/windows/media_foundation_video_encode_accelerator_win.cc#119
    fn bitrate(&self, bitrate: u32, configured_fps: u32, input_fps: u32) -> Result<u32> {
        let max = self.hevc_max_bitrate.unwrap_or(u32::MAX);
        ensure!(bitrate <= max, "HEVC bitrate exceeds active level");
        let adjusted = (u64::from(bitrate) * u64::from(configured_fps) / u64::from(input_fps))
            .clamp(1, u64::from(max)) as u32;
        unsafe {
            self.api
                .SetValue(&CODECAPI_AVEncCommonMeanBitRate, &VARIANT::from(adjusted))
                .context("hardware video live bitrate")?;
        }
        Ok(adjusted)
    }

    /// Called only after DrainComplete has delivered every old-format output.
    fn resize(&mut self, settings: Settings, input_fps: u32) -> Result<()> {
        unsafe {
            self.transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0)?;
            self.transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0)?;
            self.transform.SetInputType(0, None::<&IMFMediaType>, 0)?;
            self.transform.SetOutputType(0, None::<&IMFMediaType>, 0)?;
            self.info = set_format(&self.transform, settings, self.codec)?;
            self.sequence = Default::default();
            self.bitrate(settings.bitrate, settings.fps, input_fps)?;
            self.transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            self.transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
        }
        Ok(())
    }

    fn input(
        &self,
        texture: &ID3D11Texture2D,
        pts: i64,
        duration: i64,
        force: bool,
        discontinuity: bool,
    ) -> Result<Instant> {
        unsafe {
            if force {
                self.api
                    .SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &VARIANT::from(1u32))?;
            }
            let sample = MFCreateSample()?;
            sample.AddBuffer(&MFCreateDXGISurfaceBuffer(
                &ID3D11Texture2D::IID,
                texture,
                0,
                false,
            )?)?;
            sample.SetSampleTime(pts)?;
            sample.SetSampleDuration(duration)?;
            if discontinuity {
                sample.SetUINT32(&MFSampleExtension_Discontinuity, 1)?;
            }
            let admitted = Instant::now();
            self.transform
                .ProcessInput(0, &sample, 0)
                .map_err(super::mf_common::encode_failure)
                .context("hardware video ProcessInput")?;
            Ok(admitted)
        }
    }
    fn output(
        &mut self,
        settings: Settings,
        input_fps: u32,
    ) -> Result<Option<AccessUnit>> {
        unsafe {
            let mut buffer = MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: 0,
                pSample: ManuallyDrop::new(None),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            };
            if self.info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 == 0 {
                let sample = MFCreateSample()?;
                sample.AddBuffer(&MFCreateAlignedMemoryBuffer(
                    self.info.cbSize,
                    self.info.cbAlignment.saturating_sub(1),
                )?)?;
                buffer.pSample = ManuallyDrop::new(Some(sample));
            }
            let mut status = 0;
            let result =
                self.transform
                    .ProcessOutput(0, std::slice::from_mut(&mut buffer), &mut status);
            let completed = Instant::now();
            let sample = ManuallyDrop::take(&mut buffer.pSample);
            drop(ManuallyDrop::take(&mut buffer.pEvents));
            if result
                .as_ref()
                .is_err_and(|e| e.code() == MF_E_TRANSFORM_STREAM_CHANGE)
                && status & MFT_PROCESS_OUTPUT_STATUS_NEW_STREAMS.0 as u32 == 0
            {
                drop(sample);
                self.info = super::mf_common::renegotiate_output(&self.transform, settings, self.codec)?;
                let target = self.bitrate(settings.bitrate, settings.fps, input_fps)?;
                super::mf_common::verify_h264_bitrate(&self.api, target)?;
                return Ok(None);
            }
            result
                .map_err(super::mf_common::encode_failure)
                .context("hardware video ProcessOutput")?;
            let sample = sample.ok_or_else(|| anyhow!("hardware video omitted output sample"))?;
            let pts = sample.GetSampleTime()?;
            let mut keyframe = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0;
            let buffer = sample.ConvertToContiguousBuffer()?;
            let mut p = ptr::null_mut();
            let mut size = 0;
            buffer.Lock(&mut p, None, Some(&mut size))?;
            let mut bytes = std::slice::from_raw_parts(p, size as usize).to_vec();
            buffer.Unlock()?;
            if self.codec == VideoCodec::H264 {
            ensure!(
                bytes.starts_with(&[0, 0, 1]) || bytes.starts_with(&[0, 0, 0, 1]),
                "hardware encoder did not emit Annex B"
            );
            normalize_level_1b(&mut bytes);
            } else if self.codec == VideoCodec::Av1 { keyframe = self.sequence.prepare(&mut bytes, keyframe)?; }
            Ok(Some(AccessUnit {
                bytes,
                pts,
                keyframe,
                completed,
            }))
        }
    }
    pub fn run(
        shared: &Arc<Shared>,
        settings: Settings,
        codec: VideoCodec,
        clock: CaptureClock,
        timing: super::FrameTiming,
    ) -> Result<()> {
        let requested_max = (timing == FrameTiming::Capture).then_some(settings.fps);
        let Some((device, fitted_initial)) = shared.first_frame(settings)? else {
            return Ok(());
        };
        let (mut current, initial_limit) = codec.encoding_settings(fitted_initial, requested_max);
        let mut encoder = Self::new(&device, current, codec, shared.clone()).map_err(|error| {
            if matches!(codec, VideoCodec::H264 | VideoCodec::Av1) {
                error.context(super::mf_common::HardwareEncoderFailed)
            } else {
                error
            }
        })?;
        let implementation = super::EncoderImplementation {
            provider: super::mf_common::encoder_name(&encoder.activate),
            execution: super::ActualEncoderExecution::Hardware,
        };
        let mut converter = Converter::new(&device, current)?;
        let mut need_input = 0;
        let mut resizing = false;
        let mut discontinuity = false;
        let mut last_capture = None;
        let mut origin: Option<i64> = None;
        let mut presentation = Presentation::default();
        let started = Instant::now();
        let mut rate_control_fps = current.fps;
        let mut last_rate_update_ms = None;
        let mut policy = QualityPolicy::new(codec, settings.degradation_preference, 0);
        let mut usage =
            ProcessingFeedback::new(implementation.execution, requested_max.unwrap_or(30), 0);
        let mut codec_limit = initial_limit;
        let mut frame_limit = initial_limit;
        let mut cadence = Cadence::new(initial_limit.unwrap_or(settings.fps));
        let mut dropper = FrameDropper::new();
        let mut admission_rate = AdmissionRate::default();
        let mut target_kbps = settings.bitrate as f32 / 1000.0;
        dropper.set_rates(target_kbps, 0.0);
        enum Work {
            Stop,
            Event(Result<u32>),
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
                    if let Some(event) = state.event.take() {
                        break Work::Event(event);
                    }
                    if let Some(bitrate) = state.bitrate.take() {
                        break Work::Bitrate(bitrate);
                    }
                    if !resizing && need_input > 0 {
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
                        continue;
                    }
                    state = shared.changed.wait(state).unwrap();
                }
            };
            let mut input = Input {
                pixels: current.width * current.height,
                fps: admission_rate.fps.unwrap_or(0.0).round() as u32,
            };
            policy.tick(started.elapsed().as_millis() as u64, input);
            let next_limit = policy.restrictions().frame_rate_limit(codec_limit);
            if next_limit != frame_limit {
                frame_limit = next_limit;
                usage.target_frame_rate(
                    policy.restrictions().frame_rate_limit(requested_max).unwrap_or(30),
                );
                cadence = Cadence::new(frame_limit.unwrap_or(settings.fps));
                if let (Some(_), Work::Frame(frame, false)) = (frame_limit, &work) {
                    cadence.accept(frame.qpc);
                }
                admission_rate = AdmissionRate::default();
                last_rate_update_ms = None;
                input.fps = 0;
            }
            match work {
                Work::Stop => break,
                Work::Bitrate(bitrate) => {
                    encoder.bitrate(bitrate, current.fps, rate_control_fps)?;
                    target_kbps = bitrate as f32 / 1000.0;
                    current.bitrate = bitrate;
                    dropper.set_rates(target_kbps, admission_rate.fps.unwrap_or(0.0));
                }
                Work::Event(event) => {
                    let kind = event?;
                    unsafe {
                        // Exactly one outstanding event request; no unbounded event queue.
                        encoder
                            .events
                            .BeginGetEvent(&encoder.callback, None::<&IUnknown>)?;
                        if kind == METransformNeedInput.0 as u32 {
                            if !resizing {
                                need_input += 1;
                            }
                        } else if kind == METransformHaveOutput.0 as u32 {
                            let Some(AccessUnit {
                                bytes,
                                pts,
                                keyframe,
                                completed,
                            }) = encoder.output(current, rate_control_fps)?
                            else {
                                continue;
                            };
                            usage.completed(
                                pts,
                                input,
                                (completed - started).as_micros() as i64,
                                &mut policy,
                            );
                            let qp = (codec == VideoCodec::H264).then(|| encoder.qp.parse(&bytes)).flatten();
                            policy.report_encoded(qp, started.elapsed().as_micros() as u64);
                            dropper.fill(bytes.len(), !keyframe);
                            let presentation_time = clock.instant(origin.unwrap() + pts);
                            match shared.output(
                                EncodedFrame {
                                    vp8: None,
                                    bytes,
                                    presentation_time,
                                    keyframe,
                                },
                                &implementation,
                            ) {
                                OutputStatus::Queued => {}
                                // The worker could not observe MFT completions while
                                // downstream held the queue. Keep the completed sample.
                                OutputStatus::Waited => usage.discard_incomplete(),
                                OutputStatus::Stopped => break,
                            }
                        } else if kind == METransformDrainComplete.0 as u32 && resizing {
                            let next = {
                                let mut state = shared.state.lock().unwrap();
                                let Some(frame) = &state.latest else { break };
                                let next = policy.restrictions().apply(
                                    fitted(
                                        Settings {
                                            bitrate: current.bitrate,
                                            ..settings
                                        },
                                        frame,
                                    ),
                                    requested_max,
                                );
                                let (next, limit) = codec.encoding_settings(next, requested_max);
                                codec_limit = limit;
                                state.force_keyframe = true;
                                next
                            };
                            current = next;
                            encoder
                                .resize(current, rate_control_fps)
                                .context("hardware video resize")?;
                            converter = Converter::new(&device, current)?;
                            resizing = false;
                            discontinuity = true;
                        }
                    }
                }
                Work::Frame(frame, force) => {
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
                    let (next, _) = codec.encoding_settings(next, requested_max);
                    if (next.width, next.height) != (current.width, current.height) {
                        // The raw slot retains the latest source during the drain;
                        // old access units keep their order and the same clock.
                        resizing = true;
                        need_input = 0;
                        unsafe {
                            encoder
                                .transform
                                .ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0)?
                        };
                        continue;
                    }
                    // A retained source frame can predate live decoder output.
                    // Submit it immediately without measuring that startup gap.
                    let bootstrap = timing == FrameTiming::Source && last_capture.is_none();
                    let repeated = last_capture == Some(frame.qpc);
                    last_capture = Some(frame.qpc);
                    // Cadence has already admitted this raw frame. A skipped
                    // candidate still counts as input, never as encoded output.
                    if !bootstrap && !repeated {
                        if let Some(fps) = admission_rate.observe(frame.qpc) {
                            let now_ms = started.elapsed().as_millis() as u64;
                            if let Some(measured_fps) = bitrate_rate_update(
                                fps,
                                frame_limit,
                                rate_control_fps,
                                last_rate_update_ms.map(|last| now_ms - last),
                            ) {
                                encoder.bitrate(current.bitrate, current.fps, measured_fps)?;
                                rate_control_fps = measured_fps;
                                last_rate_update_ms = Some(now_ms);
                            }
                            let dropped = dropper.should_drop_at_rate(target_kbps, fps) && !force;
                            if dropped {
                                policy.report_drop();
                                continue;
                            }
                        }
                    }
                    let qpc = presentation.next_qpc(clock, timing, frame.qpc)?;
                    let pts = qpc - *origin.get_or_insert(qpc);
                    let texture = converter.convert(&frame.texture, frame.color_space)?;
                    let duration = (10_000_000.0 / admission_rate.fps.unwrap_or(current.fps as f32))
                        .round()
                        .max(1.0) as i64;
                    let admitted = encoder.input(&texture, pts, duration, force, discontinuity)?;
                    input.fps = admission_rate.fps.unwrap_or(0.0).round() as u32;
                    usage.started_with_id(
                        pts,
                        input,
                        (admitted - started).as_micros() as i64,
                        &mut policy,
                    );
                    discontinuity = false;
                    need_input -= 1;
                    presentation.submitted(frame.qpc, qpc);
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::output::Encoding;
    use std::{sync::mpsc, time::Duration};
    use windows::{
        core::{GUID, HRESULT},
        Win32::Foundation::{E_FAIL, S_OK},
    };

    #[implement(IMFAsyncCallback)]
    struct ObserveCallback {
        callback: IMFAsyncCallback,
        invoked: mpsc::Sender<Result<(), HRESULT>>,
    }

    impl IMFAsyncCallback_Impl for ObserveCallback_Impl {
        fn GetParameters(&self, _: *mut u32, _: *mut u32) -> windows::core::Result<()> {
            Err(E_NOTIMPL.into())
        }

        fn Invoke(&self, result: Ref<IMFAsyncResult>) -> windows::core::Result<()> {
            let result = unsafe { self.callback.Invoke(result.ok()?) };
            let _ = self
                .invoked
                .send(result.as_ref().map(|()| ()).map_err(|error| error.code()));
            result
        }
    }

    #[test]
    fn late_mf_callback_preserves_the_encoder_thread_failure() -> Result<()> {
        let _com = Com::start()?;
        let session = unsafe { MFCreateMediaSession(None::<&IMFAttributes>)? };
        let generator = session.cast::<IMFMediaEventGenerator>()?;
        let (requests, _frames) = tokio::sync::mpsc::channel(1);
        let (fail, start) = mpsc::channel();
        let (encoding, ended) = Encoding::spawn(requests, move |worker| {
            start.recv().unwrap();
            let _state = worker.state.lock().unwrap();
            panic!("synthetic encoder panic with an MF callback outstanding");
        })?;
        let callback = Events {
            generator: generator.clone(),
            shared: encoding.shared.clone(),
        }
        .into();
        let (invoked, completed) = mpsc::channel();
        let observed: IMFAsyncCallback = ObserveCallback { callback, invoked }.into();
        let begin = || unsafe { generator.BeginGetEvent(&observed, None::<&IUnknown>) };
        let queue_event = |status| unsafe {
            generator.QueueEvent(
                MEExtendedType.0 as u32,
                &GUID::zeroed(),
                status,
                ptr::null(),
            )
        };

        use windows::Win32::Graphics::Dxgi::DXGI_ERROR_DEVICE_REMOVED;
        for status in [S_OK, E_FAIL, DXGI_ERROR_DEVICE_REMOVED] {
            begin()?;
            queue_event(status)?;
            assert_eq!(completed.recv_timeout(Duration::from_secs(3))?, Ok(()));
            let event = encoding.shared.state.lock().unwrap().event.take().unwrap();
            assert_eq!(
                event.map_err(|error| {
                    assert_eq!(error.is::<crate::capture::mf_common::HardwareEncoderFailed>(), status == E_FAIL);
                    assert_eq!(crate::capture::gpu::device_lost(&error), (status == DXGI_ERROR_DEVICE_REMOVED).then_some(status));
                    error.downcast_ref::<windows::core::Error>().unwrap().code()
                }),
                status
                    .ok()
                    .map(|()| MEExtendedType.0 as u32)
                    .map_err(|error| error.code())
            );
        }

        begin()?;
        fail.send(())?;
        assert!(ended.blocking_recv().is_err());
        queue_event(S_OK)?;
        assert_eq!(
            completed.recv_timeout(Duration::from_secs(3))?,
            Err(MF_E_SHUTDOWN)
        );
        assert_eq!(
            encoding.stop().unwrap_err().to_string(),
            "encoder worker panicked"
        );
        unsafe { session.Shutdown()? };
        Ok(())
    }
}
