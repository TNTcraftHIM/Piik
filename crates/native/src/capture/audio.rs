//! Event-driven WASAPI loopback. This worker owns PCM only, not its video's lifetime.
use super::{AudioCapabilities, AudioDevice, AudioFrame, AudioProcess, CaptureClock, Target, TargetKind};
use anyhow::{anyhow, ensure, Context as _, Result};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};
use wasapi::{
    AudioClient, BufferFlags, BufferInfo, DeviceEnumerator, Direction, SampleType, StreamMode,
    WaveFormat,
};
use windows::core::{implement, Interface, Ref, HSTRING};
use windows::Win32::{
    Foundation::{FILETIME, HANDLE, HWND, WAIT_FAILED, WAIT_OBJECT_0},
    Media::Audio::{
        ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
        IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
        IAudioClient, DEVINTERFACE_AUDIO_RENDER,
    },
    System::Threading::{
        CreateEventW, GetProcessTimes, OpenProcess, SetEvent, WaitForMultipleObjects,
        WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    },
    UI::WindowsAndMessaging::{GetWindowThreadProcessId, IsWindow},
};

#[derive(Clone)]
pub struct AudioControl(Arc<OwnedHandle>);
impl AudioControl {
    fn handle(&self) -> HANDLE {
        HANDLE(self.0.as_raw_handle())
    }
    pub fn stop(&self) {
        let _ = unsafe { SetEvent(self.handle()) };
    }
    pub fn is_stopped(&self) -> bool {
        unsafe { WaitForSingleObject(self.handle(), 0) == WAIT_OBJECT_0 }
    }
}

pub struct AudioCapture {
    control: AudioControl,
    ready: Option<oneshot::Receiver<Result<()>>>,
    frames: mpsc::Receiver<AudioFrame>,
    completion: Option<oneshot::Receiver<Result<()>>>,
    thread: Option<thread::JoinHandle<()>>,
}
enum Input {
    System(Target, bool, Option<AudioProcess>),
    RenderEndpoint(String),
    Microphone(String),
}
impl AudioCapture {
    #[cfg(test)]
    pub(crate) fn fixture(
        ready_now: bool,
    ) -> Result<(Self, mpsc::Sender<AudioFrame>, oneshot::Receiver<()>)> {
        Self::fixture_with_teardown(ready_now, || {})
    }
    #[cfg(test)]
    pub(crate) fn fixture_with_teardown(
        ready_now: bool,
        teardown: impl FnOnce() + Send + 'static,
    ) -> Result<(Self, mpsc::Sender<AudioFrame>, oneshot::Receiver<()>)> {
        Self::fixture_with_completion(ready_now, move || { teardown(); Ok(()) })
    }

    #[cfg(test)]
    pub(crate) fn fixture_with_completion(
        ready_now: bool,
        completion_result: impl FnOnce() -> Result<()> + Send + 'static,
    ) -> Result<(Self, mpsc::Sender<AudioFrame>, oneshot::Receiver<()>)> {
        Self::fixture_with_start_gate(ready_now, || {}, completion_result)
    }

    #[cfg(test)]
    pub(crate) fn fixture_with_start_gate(
        ready_now: bool,
        before_cancel_ready: impl FnOnce() + Send + 'static,
        completion_result: impl FnOnce() -> Result<()> + Send + 'static,
    ) -> Result<(Self, mpsc::Sender<AudioFrame>, oneshot::Receiver<()>)> {
        let event = unsafe { CreateEventW(None, true, false, None)? };
        let control = AudioControl(Arc::new(unsafe { OwnedHandle::from_raw_handle(event.0) }));
        let worker = control.clone();
        let (frames, receiver) = mpsc::channel(2);
        let (ready, started) = oneshot::channel();
        let (complete, completion) = oneshot::channel();
        let (joined, finished) = oneshot::channel();
        let thread = thread::spawn(move || {
            let mut ready = Some(ready);
            if ready_now {
                let _ = ready.take().unwrap().send(Ok(()));
            }
            unsafe {
                WaitForSingleObject(worker.handle(), INFINITE);
            }
            if let Some(ready) = ready {
                before_cancel_ready();
                let _ = ready.send(Err(anyhow!("candidate cancelled")));
            }
            let _ = complete.send(completion_result());
            let _ = joined.send(());
        });
        Ok((
            Self {
                control,
                ready: Some(started),
                frames: receiver,
                completion: Some(completion),
                thread: Some(thread),
            },
            frames,
            finished,
        ))
    }
    pub fn start(target: Target) -> Result<Self> {
        Self::spawn(Input::System(target, true, None))
    }
    pub(crate) fn start_scoped(target: Target, scope: super::AudioScope) -> Result<Option<Self>> {
        use super::AudioScope;
        match scope {
            AudioScope::Off => Ok(None),
            AudioScope::Source(process) => Self::spawn(Input::System(target, true, process.map_err(anyhow::Error::msg)?)).map(Some),
            AudioScope::ExcludeProcessTree(window, process) => Self::spawn(Input::System(window, false, process.map_err(anyhow::Error::msg)?)).map(Some),
            AudioScope::RenderEndpoint(id) => Self::spawn(Input::RenderEndpoint(id)).map(Some),
        }
    }
    pub fn microphone(device_id: String) -> Result<Self> {
        Self::spawn(Input::Microphone(device_id))
    }
    fn spawn(input: Input) -> Result<Self> {
        let event = unsafe { CreateEventW(None, true, false, None)? };
        let control = AudioControl(Arc::new(unsafe { OwnedHandle::from_raw_handle(event.0) }));
        let worker = control.clone();
        // Raw PCM can be dropped under backpressure; its sample positions retain the gap.
        let (frames, receiver) = mpsc::channel(2);
        let (ready, started) = oneshot::channel();
        let (complete, completion) = oneshot::channel();
        let thread = thread::Builder::new()
            .name("piik-audio".into())
            .spawn(move || {
                let mut ready = Some(ready);
                let result = run(input, &worker, frames, &mut ready);
                if let Some(ready) = ready {
                    let error = result
                        .as_ref()
                        .err()
                        .map(|error| format!("{error:#}"))
                        .unwrap_or_else(|| "audio capture stopped before startup".into());
                    let _ = ready.send(Err(anyhow!(error)));
                }
                worker.stop();
                let _ = complete.send(result);
            })?;
        Ok(Self {
            control,
            ready: Some(started),
            frames: receiver,
            completion: Some(completion),
            thread: Some(thread),
        })
    }
    /// Activation/Start succeeds even when the selected process is silent.
    pub async fn ready(&mut self) -> Result<()> {
        self.ready
            .take()
            .context("audio startup already observed")?
            .await
            .context("audio worker ended before startup")?
    }
    pub fn control(&self) -> AudioControl {
        self.control.clone()
    }
    pub async fn recv(&mut self) -> Option<Result<AudioFrame>> {
        if let Some(frame) = self.frames.recv().await {
            return Some(Ok(frame));
        }
        let result = self
            .completion
            .as_mut()?
            .await
            .context("audio capture worker ended without completion")
            .and_then(|result| result);
        self.completion = None;
        result.err().map(Err)
    }
    /// Call from a blocking owner. Drop requests stop; this also joins the worker.
    pub fn stop(mut self) -> Result<()> {
        self.control.stop();
        if let Some(thread) = self.thread.take() {
            thread
                .join()
                .map_err(|_| anyhow!("audio capture worker panicked"))?;
        }
        if let Some(completion) = self.completion.take() {
            completion
                .blocking_recv()
                .context("audio capture worker ended without completion")??;
        }
        Ok(())
    }
}
impl Drop for AudioCapture {
    fn drop(&mut self) {
        self.control.stop();
    }
}
struct Com;
impl Com {
    fn start() -> Result<Self> {
        wasapi::initialize_mta().ok()?;
        Ok(Self)
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        wasapi::deinitialize();
    }
}

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct DefaultRenderActivation(std::sync::mpsc::Sender<()>);

impl IActivateAudioInterfaceCompletionHandler_Impl for DefaultRenderActivation_Impl {
    fn ActivateCompleted(
        &self,
        _: Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let _ = self.0.send(());
        Ok(())
    }
}

fn default_render_client() -> Result<AudioClient> {
    // The render interface class opts this stream into Windows' default-device routing.
    let path = HSTRING::from(format!("{{{DEVINTERFACE_AUDIO_RENDER:?}}}"));
    let (done, activation) = std::sync::mpsc::channel();
    let callback: IActivateAudioInterfaceCompletionHandler = DefaultRenderActivation(done).into();
    let operation =
        unsafe { ActivateAudioInterfaceAsync(&path, &IAudioClient::IID, None, &callback)? };
    activation.recv()?;
    let mut result = Default::default();
    let mut interface = None;
    unsafe { operation.GetActivateResult(&mut result, &mut interface)? };
    result.ok()?;
    let client = interface
        .context("missing default render audio client")?
        .cast()?;
    Ok(AudioClient::from_iaudioclient(client, Direction::Render))
}

fn client(process: Option<(u32, bool)>) -> Result<AudioClient> {
    let client = match process {
        Some((pid, include_tree)) => {
            AudioClient::new_application_loopback_client(pid, include_tree)?
        }
        None => default_render_client()?,
    };
    initialize(client)
}

const BYTES_PER_FRAME: usize = 2 * std::mem::size_of::<f32>();

fn initialize(mut client: AudioClient) -> Result<AudioClient> {
    client.initialize_client(
        &WaveFormat::new(32, 32, SampleType::Float, 48_000, 2, None),
        Direction::Capture,
        StreamMode::EventsShared {
            autoconvert: true,
            buffer_duration_hns: 0,
        },
        None,
    )?;
    Ok(client)
}

pub fn microphones() -> Result<Vec<AudioDevice>> {
    devices(Direction::Capture)
}

pub fn render_endpoints() -> Result<Vec<AudioDevice>> {
    devices(Direction::Render)
}

fn devices(direction: Direction) -> Result<Vec<AudioDevice>> {
    let _com = Com::start()?;
    DeviceEnumerator::new()?
        .get_device_collection(direction)?
        .into_iter()
        .map(|device| {
            let device = device?;
            Ok(AudioDevice {
                id: device.get_id()?,
                label: device.get_friendlyname()?,
            })
        })
        .collect()
}

/// Process loopback is available from Windows 10 2004, the same floor used by OBS.
/// Only the selected capture opens an audio client.
pub fn audio_capabilities() -> AudioCapabilities {
    let process_loopback = windows_version::OsVersion::current()
        >= windows_version::OsVersion::new(10, 0, 0, 19041);
    AudioCapabilities {
        process_audio: process_loopback,
        process_audio_exclusion: process_loopback,
        system_audio: true,
    }
}

/// Hold the selected process itself, so process exit ends this capture rather
/// than allowing a recycled PID to acquire the sound grant.
fn process(target: &Target) -> Result<Option<OwnedHandle>> {
    if matches!(target.kind, TargetKind::Display) {
        return Ok(None);
    }
    let hwnd = HWND(target.source_id.parse::<usize>()? as _);
    unsafe {
        ensure!(IsWindow(Some(hwnd)).as_bool(), "audio window closed");
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        ensure!(
            pid > 0 && pid == target.pid,
            "audio window identity changed"
        );
        let expected = target
            .creation_time
            .as_deref()
            .context("missing window creationTime")?
            .parse::<u64>()?;
        pin_process(AudioProcess { pid, creation_time: expected }).map(Some)
    }
}

fn pin_process(process: AudioProcess) -> Result<OwnedHandle> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, false, process.pid)?;
        let owned = OwnedHandle::from_raw_handle(handle.0);
        let (mut created, mut exit, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        GetProcessTimes(handle, &mut created, &mut exit, &mut kernel, &mut user)?;
        ensure!(((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64 == process.creation_time,
            "audio process replaced");
        ensure!(WaitForSingleObject(handle, 0) != WAIT_OBJECT_0, "audio process ended");
        Ok(owned)
    }
}

#[derive(Default)]
struct CaptureCounts {
    stream_started: bool,
    packets: u64,
    input_frames: u64,
    silent_packets: u64,
    discontinuity_packets: u64,
    timestamp_error_packets: u64,
    timestamp_outlier_packets: u64,
    timestamp_reanchored_packets: u64,
    max_timestamp_lag_ms: u64,
    max_timestamp_lead_ms: u64,
    assembled_frames: u64,
    queued_frames: u64,
    dropped_frames: u64,
    closed_queue_frames: u64,
}

// No sample values or source/device identities are inspected.
impl CaptureCounts {
    fn packet(&mut self, frames: u32, flags: &BufferFlags) {
        self.packets += 1;
        self.input_frames += u64::from(frames);
        self.silent_packets += u64::from(flags.silent);
        self.discontinuity_packets += u64::from(flags.data_discontinuity);
        self.timestamp_error_packets += u64::from(flags.timestamp_error);
    }
    fn timing(&mut self, timing: PacketTiming) {
        self.timestamp_reanchored_packets += u64::from(timing.reanchored);
        let Some(offset) = timing.raw_offset else { return };
        self.timestamp_outlier_packets += u64::from(!valid_offset(offset));
        let ms = (offset.unsigned_abs() / TICKS_PER_MS as u128) as u64;
        if offset < 0 {
            self.max_timestamp_lag_ms = self.max_timestamp_lag_ms.max(ms);
        } else {
            self.max_timestamp_lead_ms = self.max_timestamp_lead_ms.max(ms);
        }
    }
    fn delivery(
        &mut self,
        result: &std::result::Result<(), mpsc::error::TrySendError<AudioFrame>>,
    ) {
        self.assembled_frames += 1;
        match result {
            Ok(()) => self.queued_frames += 1,
            Err(mpsc::error::TrySendError::Full(_)) => self.dropped_frames += 1,
            Err(mpsc::error::TrySendError::Closed(_)) => self.closed_queue_frames += 1,
        }
    }
    fn finish(self, mode: &str, ok: bool) {
        log::warn!(target: "piik.capture", "WASAPI capture summary: mode={mode} stream_started={} result={} packets={} input_frames={} silent_packets={} discontinuity_packets={} timestamp_error_packets={} timestamp_outlier_packets={} timestamp_reanchored_packets={} max_timestamp_lag_ms={} max_timestamp_lead_ms={} assembled_frames={} queued_frames={} dropped_frames={} closed_queue_frames={}",
            self.stream_started, if ok { "ok" } else { "error" }, self.packets, self.input_frames,
            self.silent_packets, self.discontinuity_packets, self.timestamp_error_packets,
            self.timestamp_outlier_packets, self.timestamp_reanchored_packets, self.max_timestamp_lag_ms, self.max_timestamp_lead_ms,
            self.assembled_frames, self.queued_frames, self.dropped_frames, self.closed_queue_frames);
    }
}

fn run(
    input: Input,
    control: &AudioControl,
    frames: mpsc::Sender<AudioFrame>,
    ready: &mut Option<oneshot::Sender<Result<()>>>,
) -> Result<()> {
    let mode = match &input {
        Input::System(target, _, _) if matches!(target.kind, TargetKind::Display) => {
            "default-endpoint"
        }
        Input::System(_, true, _) => "process-include",
        Input::System(_, false, _) => "process-exclude",
        Input::RenderEndpoint(_) => "selected-endpoint",
        Input::Microphone(_) => "microphone",
    };
    let mut counts = CaptureCounts::default();
    let result = run_capture(input, control, frames, ready, &mut counts);
    counts.finish(mode, result.is_ok());
    result
}

#[derive(Default)]
struct PacketAssembly {
    samples: Vec<f32>,
    first: Option<Instant>,
    next_packet: Option<Instant>,
    position: super::AudioPosition,
}

fn sample_duration(frames: usize) -> Duration {
    Duration::from_nanos(frames as u64 * 1_000_000_000 / 48_000)
}

const TIMESTAMP_ERROR_MAX_DRIFT: Duration = Duration::from_millis(100);
const TICKS_PER_MS: i128 = 10_000; // WASAPI GetBuffer returns 100 ns units.

struct PacketTiming {
    raw_offset: Option<i128>,
    reanchored: bool,
}

// Use the same two-second window as OBS (MAX_TS_VAR) for trusting a device
// clock. The tighter sample-clock drift limit only applies during fallback.
fn valid_offset(offset: i128) -> bool {
    offset.abs() < 2_000 * TICKS_PER_MS
}

impl PacketAssembly {
    fn packet(
        &mut self,
        clock: &CaptureClock,
        data: &[u8],
        info: &BufferInfo,
        now: Instant,
        mut deliver: impl FnMut(AudioFrame) -> bool,
    ) -> (bool, PacketTiming) {
        if info.flags.data_discontinuity {
            self.samples.clear();
            self.first = None;
            self.next_packet = None;
            self.position.discontinuity();
        }
        let duration = sample_duration(data.len() / BYTES_PER_FRAME);
        let estimated = now.checked_sub(duration).unwrap_or(now);
        // Some loopback endpoints report a time years ahead without setting the
        // error flag. Check the raw counter before converting it to an Instant.
        let mut timing = PacketTiming {
            raw_offset: (!info.flags.timestamp_error)
                .then(|| i128::from(info.timestamp) - i128::from(clock.presentation_qpc(now))),
            reanchored: false,
        };
        let packet_time = if timing.raw_offset.is_some_and(valid_offset) {
            clock.instant(info.timestamp as i64)
        } else {
            // Continue the sample clock across brief jitter, but re-anchor if an
            // unannounced silence or stall gap pushed the projected time far off now
            // so WebRTC A/V sync does not add matching delay to video.
            match self.next_packet {
                Some(projected) => {
                    let drift = if estimated >= projected {
                        estimated.duration_since(projected)
                    } else {
                        projected.duration_since(estimated)
                    };
                    if drift > TIMESTAMP_ERROR_MAX_DRIFT {
                        timing.reanchored = true;
                        self.samples.clear();
                        self.first = None;
                        self.position.discontinuity();
                        estimated
                    } else {
                        projected
                    }
                }
                None => estimated,
            }
        };
        self.next_packet = Some(packet_time + duration);

        for (index, stereo) in data.chunks_exact(BYTES_PER_FRAME).enumerate() {
            if self.samples.is_empty() {
                self.first = Some(packet_time + sample_duration(index));
            }
            self.samples.extend_from_slice(&[
                f32::from_le_bytes(stereo[..4].try_into().unwrap()),
                f32::from_le_bytes(stereo[4..].try_into().unwrap()),
            ]);
            if self.samples.len() == 1920 {
                let frame = self.position.frame(
                    std::mem::replace(&mut self.samples, Vec::with_capacity(1920)),
                    self.first.take().unwrap(),
                );
                if deliver(frame) {
                    return (true, timing);
                }
            }
        }
        (false, timing)
    }
}

fn capture_active(control: &AudioControl, processes: &[OwnedHandle]) -> Result<bool> {
    if control.is_stopped() {
        return Ok(false);
    }
    for process in processes {
        ensure!(
            unsafe { WaitForSingleObject(HANDLE(process.as_raw_handle()), 0) } != WAIT_OBJECT_0,
            "audio process ended"
        );
    }
    Ok(true)
}

fn capture_event(client: &AudioClient) -> Result<OwnedHandle> {
    // Own the event before registration, which can fail if the endpoint disappears.
    let raw = unsafe { CreateEventW(None, false, false, None)? };
    let event = unsafe { OwnedHandle::from_raw_handle(raw.0) };
    unsafe { client.as_iaudioclient().SetEventHandle(raw)? };
    Ok(event)
}

// WASAPI can open a render endpoint for capture, which would record system audio.
// Validate the selected endpoint before activating its audio client.
fn check_endpoint(actual: Direction, requested: Direction) -> Result<()> {
    ensure!(actual == requested, "selected audio endpoint has the wrong direction");
    Ok(())
}

fn run_capture(
    input: Input,
    control: &AudioControl,
    frames: mpsc::Sender<AudioFrame>,
    ready: &mut Option<oneshot::Sender<Result<()>>>,
    counts: &mut CaptureCounts,
) -> Result<()> {
    let _com = Com::start()?;
    let pinned = matches!(&input, Input::RenderEndpoint(_));
    let (processes, client) = match input {
        Input::System(target, include_tree, audio_process) => {
            let mut processes: Vec<_> = process(&target)?.into_iter().collect();
            let scope = if let Some(audio) = audio_process {
                ensure!(!processes.is_empty(), "audio process requires a window");
                processes.push(pin_process(audio)?);
                Some((audio.pid, include_tree))
            } else {
                (!processes.is_empty()).then_some((target.pid, include_tree))
            };
            let client = client(scope)?;
            crate::diagnostics::system_audio_source(scope);
            (processes, client)
        }
        Input::RenderEndpoint(id) => {
            let device = DeviceEnumerator::new()?
                .get_device(&id)
                .context("selected render endpoint unavailable")?;
            check_endpoint(device.get_direction(), Direction::Render)?;
            (Vec::new(), initialize(device.get_iaudioclient()?)?)
        }
        Input::Microphone(id) => {
            let devices = DeviceEnumerator::new()?;
            let device = if id.is_empty() {
                devices.get_default_device(Direction::Capture)?
            } else {
                devices.get_device(&id)?
            };
            check_endpoint(device.get_direction(), Direction::Capture)?;
            (Vec::new(), initialize(device.get_iaudioclient()?)?)
        }
    };
    let disconnected = if pinned {
        let raw = unsafe { CreateEventW(None, true, false, None)? };
        let signal = AudioControl(Arc::new(unsafe { OwnedHandle::from_raw_handle(raw.0) }));
        let worker_signal = signal.clone();
        let mut callbacks = wasapi::EventCallbacks::new();
        callbacks.set_disconnected_callback(move |_| worker_signal.stop());
        let registration = client
            .get_audiosessioncontrol()?
            .register_session_notification(callbacks)?;
        Some((signal, registration))
    } else {
        None
    };
    let event = capture_event(&client)?;
    let capture = client.get_audiocaptureclient()?;
    let clock = CaptureClock::new()?;
    let mut handles = vec![control.handle()];
    for process in &processes {
        handles.push(HANDLE(process.as_raw_handle()));
    }
    if let Some((signal, _)) = &disconnected {
        handles.push(signal.handle());
    }
    handles.push(HANDLE(event.as_raw_handle()));
    if !capture_active(control, &processes)? {
        return Ok(());
    }
    client.start_stream()?;
    counts.stream_started = true;
    if let Some(ready) = ready.take() {
        let _ = ready.send(Ok(()));
    }
    let result = (|| {
        let mut assembly = PacketAssembly::default();
        let mut packet = Vec::new();
        loop {
            let signaled = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };
            if signaled == WAIT_FAILED {
                return Err(windows::core::Error::from_thread().into());
            }
            if signaled == WAIT_OBJECT_0 {
                return Ok(());
            }
            if disconnected
                .as_ref()
                .is_some_and(|(signal, _)| signal.is_stopped())
            {
                anyhow::bail!("selected render endpoint unavailable");
            }
            ensure!(
                signaled.0 == WAIT_OBJECT_0.0 + handles.len() as u32 - 1,
                "audio process ended"
            );
            while let Some(next_frames @ 1..) = capture.get_next_packet_size()? {
                if !capture_active(control, &processes)? {
                    return Ok(());
                }
                let next_bytes = next_frames as usize * BYTES_PER_FRAME;
                if next_bytes > packet.len() {
                    packet.resize(next_bytes, 0);
                }
                let (count, info) = capture.read_from_device(&mut packet)?;
                counts.packet(count, &info.flags);
                let data = &packet[..count as usize * BYTES_PER_FRAME];
                let (closed, timing) = assembly.packet(&clock, data, &info, Instant::now(), |frame| {
                    let result = frames.try_send(frame);
                    counts.delivery(&result);
                    matches!(result, Err(mpsc::error::TrySendError::Closed(_)))
                });
                counts.timing(timing);
                if closed {
                    return Ok(());
                }
            }
        }
    })();
    result.and(client.stop_stream().map_err(Into::into))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_device_must_still_match_the_requested_audio_source() {
        assert!(check_endpoint(Direction::Render, Direction::Capture).is_err());
        assert!(check_endpoint(Direction::Capture, Direction::Render).is_err());
        assert!(check_endpoint(Direction::Capture, Direction::Capture).is_ok());
        assert!(check_endpoint(Direction::Render, Direction::Render).is_ok());
    }

    #[tokio::test]
    async fn missing_pinned_output_reports_failure_without_opening_default() -> Result<()> {
        let mut capture = AudioCapture::spawn(Input::RenderEndpoint(
            "piik-fixture-missing-endpoint".into(),
        ))?;
        assert!(capture
            .ready()
            .await
            .unwrap_err()
            .to_string()
            .contains("selected render endpoint unavailable"));
        assert!(capture.recv().await.unwrap().is_err());
        Ok(())
    }

    #[test]
    fn packet_drain_observes_process_exit_and_explicit_stop() -> Result<()> {
        let event = || -> Result<OwnedHandle> {
            let handle = unsafe { CreateEventW(None, true, false, None)? };
            Ok(unsafe { OwnedHandle::from_raw_handle(handle.0) })
        };
        let control = AudioControl(Arc::new(event()?));
        let processes = vec![event()?, event()?];
        assert!(capture_active(&control, &processes)?);
        unsafe { SetEvent(HANDLE(processes[1].as_raw_handle()))? };
        assert_eq!(
            capture_active(&control, &processes)
                .unwrap_err()
                .to_string(),
            "audio process ended"
        );
        control.stop();
        assert!(!capture_active(&control, &processes)?);
        Ok(())
    }

    #[test]
    fn explicit_webview_resolution_failure_remains_required_and_opens_no_capture() {
        let window = Target { kind: TargetKind::Window, source_id: "1".into(), title: String::new(),
            pid: std::process::id(), creation_time: Some("1".into()) };
        let scope = super::super::AudioScope::ExcludeProcessTree(window.clone(), Err("audio_window_closed".into()));
        assert!(scope.required());
        let result = AudioCapture::start_scoped(window, scope);
        assert!(matches!(result, Err(error) if error.to_string() == "audio_window_closed"));
    }

    #[test]
    fn resolved_webview_audio_process_is_pinned_to_its_creation() -> Result<()> {
        let current = AudioProcess::current(std::process::id())?;
        let held = pin_process(current)?;
        assert_eq!(unsafe { WaitForSingleObject(HANDLE(held.as_raw_handle()), 0) }, windows::Win32::Foundation::WAIT_TIMEOUT);
        assert!(pin_process(AudioProcess { creation_time: current.creation_time + 1, ..current }).is_err());
        Ok(())
    }

    #[test]
    #[ignore = "requires a Windows default render endpoint"]
    fn default_render_interface_provides_event_driven_loopback() -> Result<()> {
        let _com = Com::start()?;
        let client = client(None)?;
        let _event = capture_event(&client)?;
        let _capture = client.get_audiocaptureclient()?;
        Ok(())
    }

    #[test]
    fn loopback_clock_jitter_does_not_keep_discarding_partial_frames() -> Result<()> {
        let clock = CaptureClock::new()?;
        let chunk = [0.5_f32; 2].map(f32::to_le_bytes).concat().repeat(480);
        let mut assembly = PacketAssembly::default();
        let mut frames = 0;
        for i in 0..1_000 {
            let now = clock.instant + sample_duration((i + 1) * 480);
            let offset_ms = if i % 2 == 0 { 95 } else { 105 };
            let qpc = clock.presentation_qpc(now) + offset_ms * 10_000;
            let info = BufferInfo::new(0, 0, qpc as u64);
            let (_, timing) = assembly.packet(&clock, &chunk, &info, now, |frame| {
                assert_eq!((frame.segment, frame.sample_position), (0, frames * 960));
                frames += 1;
                false
            });
            assert!(!timing.reanchored);
        }
        assert_eq!(frames, 500);
        Ok(())
    }

    #[test]
    fn unflagged_loopback_clock_jumps_stay_on_the_sample_clock() -> Result<()> {
        let clock = CaptureClock::new()?;
        let start = clock.instant + Duration::from_secs(5);
        let data = [0.25_f32, -0.5].map(f32::to_le_bytes).concat().repeat(480);
        for offset_ms in [128_849_018_977_i128, 773_094_113_279, -3_000] {
            let mut assembly = PacketAssembly::default();
            let mut counts = CaptureCounts::default();
            let mut output = Vec::new();
            // Two seconds of 10 ms packets. Recover for half a second in the middle.
            for i in 0..200 {
                let now = start + Duration::from_millis((i + 1) * 10);
                let qpc = clock.presentation_qpc(now);
                let timestamp = match i {
                    100..=149 => (qpc - 100_000) as u64,
                    150 => u64::MAX,
                    151 => 0,
                    _ => (i128::from(qpc) + offset_ms * TICKS_PER_MS) as u64,
                };
                let info = BufferInfo::new(0, 0, timestamp);
                let (_, timing) = assembly.packet(&clock, &data, &info, now, |frame| {
                    output.push(frame);
                    false
                });
                counts.timing(timing);
                if i == 99 {
                    if offset_ms > 0 {
                        assert_eq!(counts.max_timestamp_lead_ms, offset_ms as u64);
                    } else {
                        assert_eq!(counts.max_timestamp_lag_ms, -offset_ms as u64);
                    }
                }
            }
            assert_eq!(counts.timestamp_outlier_packets, 150);
            assert_eq!(counts.timestamp_reanchored_packets, 0);
            assert_eq!(output.len(), 100);
            for (i, frame) in output.iter().enumerate() {
                assert_eq!((frame.segment, frame.sample_position), (0, i as u64 * 960));
                assert_eq!(frame.presentation_time, start + sample_duration(i * 960));
                assert!(frame.samples.chunks_exact(2).all(|s| s == [0.25, -0.5]));
            }
        }
        Ok(())
    }

    #[test]
    fn timestamp_errors_preserve_pcm_silence_and_sample_progression() -> Result<()> {
        let clock = CaptureClock::new()?;
        let qpc = clock.now()?;
        use windows::Win32::Media::Audio::{
            AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY, AUDCLNT_BUFFERFLAGS_SILENT,
            AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR,
        };
        let timestamp_error = AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32;
        let silent = AUDCLNT_BUFFERFLAGS_SILENT.0 as u32;
        let discontinuity = AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32;
        let mut assembly = PacketAssembly::default();
        let mut output = Vec::new();
        let mut packet = |stereo: [f32; 2], count, flags, timestamp| {
            let frame = stereo.map(f32::to_le_bytes).concat();
            let data = frame.repeat(count);
            let info = BufferInfo::new(flags, 0, timestamp);
            assert!(!assembly
                .packet(&clock, &data, &info, Instant::now(), |frame| {
                    output.push(frame);
                    false
                })
                .0);
        };
        packet([0.25; 2], 480, 0, qpc as u64);
        packet([0.5; 2], 480, timestamp_error, u64::MAX);
        packet([-0.5; 2], 480, timestamp_error, u64::MAX);
        packet([0.0; 2], 480, timestamp_error | silent, u64::MAX);
        packet([0.75; 2], 960, 0, (qpc + 400_000) as u64);
        packet([-0.25; 2], 480, 0, (qpc + 600_000) as u64);
        let earliest = Instant::now() - Duration::from_millis(20);
        packet([1.0, -1.0], 960, timestamp_error | discontinuity, u64::MAX);
        let latest = Instant::now() - Duration::from_millis(20);

        assert_eq!(output.len(), 4);
        for (index, (first, second)) in [(0.25, 0.5), (-0.5, 0.0), (0.75, 0.75)]
            .into_iter()
            .enumerate()
        {
            let frame = &output[index];
            assert_eq!(frame.segment, 0);
            assert_eq!(frame.sample_position, index as u64 * 960);
            assert_eq!(
                frame.presentation_time,
                clock.instant(qpc) + sample_duration(index * 960)
            );
            assert_eq!(frame.samples[..960], [first; 960]);
            assert_eq!(frame.samples[960..], [second; 960]);
        }
        let reset = &output[3];
        assert_eq!((reset.segment, reset.sample_position), (1, 0));
        assert!(reset.samples.chunks_exact(2).all(|stereo| stereo == [1.0, -1.0]));
        assert!((earliest..=latest).contains(&reset.presentation_time));

        // An unannounced silence gap during timestamp_error must re-anchor rather
        // than leaving audio permanently stamped in the past.
        assembly.next_packet = Some(Instant::now() - Duration::from_millis(500));
        let stale_data = [0.5_f32; 2].map(f32::to_le_bytes).concat().repeat(960);
        let stale_info = BufferInfo::new(timestamp_error, 0, u64::MAX);
        let before_reanchor = Instant::now() - Duration::from_millis(20);
        let (closed, timing) = assembly.packet(&clock, &stale_data, &stale_info, Instant::now(), |frame| {
            output.push(frame);
            false
        });
        let after_reanchor = Instant::now() - Duration::from_millis(20);
        assert!(!closed);
        assert!(timing.reanchored);
        let recovered = output.last().unwrap();
        assert_eq!((recovered.segment, recovered.sample_position), (2, 0));
        assert!((before_reanchor..=after_reanchor).contains(&recovered.presentation_time));
        Ok(())
    }

    #[test]
    #[ignore = "requires a running Windows audio service"]
    fn actual_process_loopback_supports_include_and_exclude_modes() -> Result<()> {
        let _com = Com::start()?;
        let pid = std::process::id();
        client(Some((pid, true)))?;
        client(Some((pid, false)))?;
        let capability = audio_capabilities();
        ensure!(
            capability.process_audio && capability.process_audio_exclusion,
            "working process loopback is missing from the source catalog"
        );
        eprintln!(
            "WASAPI process loopback: include=true exclude=true; no stream started or PCM read"
        );
        Ok(())
    }
}
