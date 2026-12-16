//! One WGC capture publishes owned BGRA textures to independent encoding workers.
use super::{
    cadence::Cadence,
    frames::{RawFrame, Shared},
    gpu,
    process::Encoding,
    sdr::{Color, DisplayColor, Sdr},
    Control, EncodingExecution, FrameTiming, Frames, Settings, Target, TargetKind, VideoCodec,
};
use anyhow::{anyhow, ensure, Context as _, Result};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    thread,
};
use windows::{
    core::Interface,
    Foundation::Metadata::ApiInformation,
    Graphics::Capture::{GraphicsCaptureAccess, GraphicsCaptureAccessKind},
    Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus,
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HWND},
        Graphics::{Direct3D11::*, Dxgi::Common::*},
        System::Threading::{
            CreateEventW, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        },
        UI::WindowsAndMessaging::{GetWindowThreadProcessId, InternalGetWindowText, IsWindow},
    },
};
use windows_capture::{
    capture::{
        CaptureControl, CaptureControlError, Context, GraphicsCaptureApiError,
        GraphicsCaptureApiHandler,
    },
    frame::Frame,
    graphics_capture_api::{GraphicsCaptureApi, InternalCaptureControl},
    monitor::Monitor,
    settings::{
        CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings as WgcSettings,
    },
    window::Window,
};

pub struct Capture {
    frames: Frames,
    fps: Arc<AtomicU32>,
    thread: Option<thread::JoinHandle<Result<()>>>,
}
impl Capture {
    pub fn start(
        target: Target,
        fps: u32,
        show_capture_border: bool,
        show_cursor: Option<bool>,
    ) -> Result<Self> {
        ensure!(fps > 0, "capture fps must be positive");
        let frames = Frames::new(FrameTiming::Capture)?;
        let worker = frames.shared.clone();
        let fps = Arc::new(AtomicU32::new(fps));
        let rate = fps.clone();
        let runtime = tokio::runtime::Handle::current();
        let thread = thread::Builder::new()
            .name("piik-capture".into())
            .spawn(move || {
                super::source_thread::run(
                    || run(target, rate, worker.clone(), show_capture_border, show_cursor, runtime),
                    |error| { worker.stop(error); Ok(()) },
                )
            })?;
        Ok(Self {
            frames,
            fps,
            thread: Some(thread),
        })
    }
    pub(crate) fn has_encoder(&self, codec: VideoCodec) -> bool {
        self.frames.has_encoder(codec).unwrap_or(false)
    }
    pub fn encode_with_execution(&self, settings: Settings, codec: VideoCodec, execution: EncodingExecution) -> Result<Encoding> {
        self.frames
            .encode_with_execution(settings, codec, execution)
    }
    pub fn control(&self) -> Control {
        self.frames.control()
    }
    pub async fn set_fps(&self, fps: u32) -> Result<()> {
        ensure!(!self.control().is_stopped(), "capture unavailable");
        self.fps.store(fps, Ordering::Relaxed);
        Ok(())
    }
    /// Call from a blocking owner. Stop all outputs and join WGC; each Encoding
    /// remains responsible for joining its own converter/MFT worker.
    pub fn stop(mut self) -> Result<()> {
        self.frames.finish(None);
        self.thread
            .take()
            .unwrap()
            .join()
            .map_err(|_| anyhow!("capture worker panicked"))?
    }
}
impl Drop for Capture {
    fn drop(&mut self) {
        self.frames.finish(None);
        if let Some(thread) = self.thread.take() {
            match thread.join() {
                Ok(Ok(())) => {}
                Ok(Err(error)) => log::warn!("Native WGC cleanup failed: {error:#}"),
                Err(_) => log::warn!("Native WGC worker panicked"),
            }
        }
    }
}

pub(crate) fn creation_time(pid: u32) -> Result<u64> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)?;
        let (mut creation, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        let result = GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user);
        let _ = CloseHandle(process);
        result?;
        Ok(((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64)
    }
}
fn catalog_window_title(window: &Window, pid: u32) -> Option<String> {
    if pid != std::process::id() {
        return window.title().ok();
    }
    // GetWindowText synchronously messages same-process windows. Read the stored
    // caption so a busy App window cannot stall the shared source catalog.
    let mut caption = [0u16; 4097];
    let len = unsafe { InternalGetWindowText(HWND(window.as_raw_hwnd()), &mut caption) };
    (len > 0).then(|| String::from_utf16_lossy(&caption[..len as usize]))
}

#[cfg(test)]
mod catalog_tests;

pub fn targets() -> Result<Vec<Target>> {
    catalog_targets(&mut |_| {})
}

pub(super) fn catalog_targets(progress: &mut impl FnMut(&'static str)) -> Result<Vec<Target>> {
    progress("windows");
    let windows = window_targets().inspect_err(|_| progress("window_enumeration_failed"));
    progress("displays");
    let displays = display_targets().inspect_err(|_| progress("display_enumeration_failed"));
    combine_catalogs(windows, displays)
}

fn combine_catalogs(
    windows: Result<Vec<Target>>,
    displays: Result<Vec<Target>>,
) -> Result<Vec<Target>> {
    let mut sources = Vec::new();
    let mut failed = false;
    for (catalog, reason) in [
        (windows, "window_enumeration_failed"),
        (displays, "display_enumeration_failed"),
    ] {
        match catalog {
            Ok(items) => sources.extend(items),
            Err(_) => {
                failed = true;
                crate::diagnostics::capture_catalog_failed(reason);
            }
        }
    }
    ensure!(!failed || !sources.is_empty(), "capture_targets_failed");
    Ok(sources)
}

fn window_targets() -> Result<Vec<Target>> {
    let mut targets = Vec::new();
    for window in Window::enumerate()? {
        // Inaccessible/protected processes are not selectable input identities.
        let Ok(pid) = window.process_id() else {
            continue;
        };
        let Some(title) = catalog_window_title(&window, pid) else { continue };
        if title.trim().is_empty() {
            continue;
        }
        let Ok(created) = creation_time(pid) else {
            continue;
        };
        targets.push(Target {
            kind: TargetKind::Window,
            source_id: (window.as_raw_hwnd() as usize).to_string(),
            title,
            pid,
            creation_time: Some(created.to_string()),
        });
    }
    Ok(targets)
}

fn display_targets() -> Result<Vec<Target>> {
    let mut targets = Vec::new();
    for monitor in Monitor::enumerate()? {
        // A monitor that reports no name is still a display to share: the catalog titles it.
        let title = monitor
            .name()
            .ok()
            .filter(|name| !name.trim().is_empty())
            .or_else(|| {
                monitor
                    .device_name()
                    .ok()
                    .filter(|name| !name.trim().is_empty())
            })
            .unwrap_or_default();
        targets.push(Target {
            kind: TargetKind::Display,
            source_id: (monitor.as_raw_hmonitor() as usize).to_string(),
            title,
            pid: 0,
            creation_time: None,
        });
    }
    Ok(targets)
}
impl TryInto<windows_capture::settings::GraphicsCaptureItemType> for Target {
    type Error = anyhow::Error;
    fn try_into(self) -> Result<windows_capture::settings::GraphicsCaptureItemType> {
        // windows-capture collapses every conversion error into ItemConvertFailed.
        // Record only the operation and HRESULT before the worker loses that detail.
        let kind = self.kind;
        let mut stage = "validate_source";
        self.capture_item(&mut stage).inspect_err(|error| {
            let code = error.downcast_ref::<windows::core::Error>().map(|e| e.code())
                .or_else(|| match error.downcast_ref::<windows_capture::monitor::Error>()? {
                    windows_capture::monitor::Error::WindowsError(e) => Some(e.code()),
                    _ => None,
                });
            let hresult = code.map_or_else(|| "none".to_owned(), |hr| format!("0x{:08X}", hr.0));
            log::warn!(target: "piik.capture", "WGC item failed kind={kind:?} stage={stage} hresult={hresult}");
        })
    }
}

impl Target {
    fn capture_item(self, stage: &mut &'static str) -> Result<windows_capture::settings::GraphicsCaptureItemType> {
        let target = self;
        let id = target
            .source_id
            .parse::<usize>()
            .context("invalid capture sourceId")?;
        ensure!(id > 0, "invalid capture sourceId");
        match target.kind {
            TargetKind::Picker => Err(anyhow!("system picker target unavailable")),
            TargetKind::Window => {
                *stage = "window_identity";
                unsafe {
                    ensure!(
                        IsWindow(Some(HWND(id as _))).as_bool(),
                        "capture window closed"
                    );
                    let mut pid = 0;
                    GetWindowThreadProcessId(HWND(id as _), Some(&mut pid));
                    ensure!(
                        pid == target.pid && pid > 0,
                        "capture window identity changed"
                    );
                }
                let created = target
                    .creation_time
                    .as_deref()
                    .ok_or_else(|| anyhow!("missing window creationTime"))?
                    .parse::<u64>()?;
                ensure!(
                    creation_time(target.pid)? == created,
                    "capture window process replaced"
                );
                *stage = "create_window_item";
                Ok(Window::from_raw_hwnd(id as _).try_into()?)
            }
            TargetKind::Display => {
                *stage = "resolve_monitor";
                let monitor = Monitor::enumerate()?
                    .into_iter()
                    .find(|m| m.as_raw_hmonitor() as usize == id)
                    .ok_or_else(|| anyhow!("capture display removed"))?;
                *stage = "create_monitor_item";
                Ok(monitor.try_into()?)
            }
        }
    }
}
pub fn capture_cursor_control() -> bool {
    ApiInformation::IsPropertyPresent(
        &"Windows.Graphics.Capture.GraphicsCaptureSession".into(),
        &"IsCursorCaptureEnabled".into(),
    )
    .unwrap_or(false)
}

pub fn capture_border_control() -> bool {
    GraphicsCaptureApi::is_border_settings_supported().unwrap_or(false)
        && ApiInformation::IsMethodPresent(
            &"Windows.Graphics.Capture.GraphicsCaptureAccess".into(),
            &"RequestAccessAsync".into(),
        )
        .unwrap_or(false)
}

fn border_settings(
    show: bool,
    control: &Control,
    runtime: &tokio::runtime::Handle,
) -> DrawBorderSettings {
    if !capture_border_control() {
        return DrawBorderSettings::Default;
    }
    if show {
        return DrawBorderSettings::WithBorder;
    }
    let access =
        match GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless) {
            Ok(access) => access,
            Err(error) => {
                log::warn!(target: "piik.capture", "Borderless capture access failed: {error}");
                return DrawBorderSettings::Default;
            }
        };
    let result = runtime.block_on(async {
        tokio::select! {
            biased;
            _ = control.stopped() => {
                let _ = access.Cancel();
                None
            },
            result = async { access.clone().await } => Some(result),
        }
    });
    match result {
        Some(Ok(AppCapabilityAccessStatus::Allowed)) => DrawBorderSettings::WithoutBorder,
        Some(Err(error)) => {
            log::warn!(target: "piik.capture", "Borderless capture access failed: {error}");
            DrawBorderSettings::Default
        }
        _ => DrawBorderSettings::Default,
    }
}

fn run(
    target: Target,
    fps: Arc<AtomicU32>,
    shared: Arc<Shared>,
    show_capture_border: bool,
    show_cursor: Option<bool>,
    runtime: tokio::runtime::Handle,
) -> Result<()> {
    let border = border_settings(show_capture_border, &Control(shared.clone()), &runtime);
    // WGC's default interval can throttle high-rate sources before our cadence.
    // Leave the requested output rate to Cadence, including the 240 FPS ceiling.
    let interval = if GraphicsCaptureApi::is_minimum_update_interval_supported().unwrap_or(false) {
        MinimumUpdateIntervalSettings::Custom(std::time::Duration::from_millis(4))
    } else {
        MinimumUpdateIntervalSettings::Default
    };
    let cursor = match show_cursor {
        Some(true) => CursorCaptureSettings::WithCursor,
        Some(false) => CursorCaptureSettings::WithoutCursor,
        None => CursorCaptureSettings::Default,
    };
    let mut recovering = None;
    while !shared.state.lock().unwrap().stop {
        let mut display = DisplayColor::new(&target)?;
        let color = display.resolve();
        let capture = match Wgc::start_free_threaded(WgcSettings::new(
            target.clone(),
            cursor,
            border,
            SecondaryWindowSettings::Default,
            interval,
            DirtyRegionSettings::Default,
            color.format(),
            (shared.clone(), fps.clone(), display),
        )) {
            Ok(capture) => capture,
            Err(error) => return Err(recovering.unwrap_or_else(|| error.into())),
        };
        let halt = capture.halt_handle();
        let callback = capture.callback();
        let thread = capture.into_thread_handle();
        let removed = HANDLE(callback.lock().removed.as_raw_handle());
        // Completion includes handler failures; device removal can happen while
        // WGC is idle and therefore needs the platform's event, not frame polling.
        let waited = shared.wait_for_stop_or(&[HANDLE(thread.as_raw_handle()), removed]);
        let reason = unsafe { callback.lock().device.GetDeviceRemovedReason() };
        let capture = CaptureControl::new(thread, halt, callback.clone());
        let stopped = capture.stop().map_err(|error| match error {
            CaptureControlError::GraphicsCaptureApiError(
                GraphicsCaptureApiError::FrameHandlerError(error),
            ) => error,
            error => error.into(),
        });
        waited?;
        let (delivered, format_changed) = {
            let callback = callback.lock();
            (callback.delivered, callback.format_changed)
        };
        drop(callback);
        let result = reason.map_err(anyhow::Error::from).and(stopped);
        if shared.state.lock().unwrap().stop {
            return result;
        }
        if format_changed && result.is_ok() {
            // Only WGC's pool format changes. Keep source, clock, encoders and
            // routes; no frame from the old color format crosses this boundary.
            continue;
        }
        if delivered {
            recovering = None;
        }
        match result {
            Err(error) if recovering.is_none() && gpu::device_lost(&error).is_some() => {
                shared.device_lost(gpu::device_lost(&error).unwrap());
                recovering = Some(error);
            }
            Err(error) => return Err(recovering.unwrap_or(error)),
            Ok(()) => return Ok(()),
        }
    }
    Ok(())
}
struct Wgc {
    shared: Arc<Shared>,
    cadence: Cadence,
    fps: Arc<AtomicU32>,
    device: ID3D11Device4,
    removed: OwnedHandle,
    cookie: u32,
    delivered: bool,
    display: DisplayColor,
    sdr: Sdr,
    format_changed: bool,
}
impl GraphicsCaptureApiHandler for Wgc {
    type Flags = (Arc<Shared>, Arc<AtomicU32>, DisplayColor);
    type Error = anyhow::Error;
    fn new(ctx: Context<Self::Flags>) -> Result<Self> {
        let sdr = Sdr::new(&ctx.device)?;
        unsafe {
            let _ = ctx
                .device_context
                .cast::<ID3D11Multithread>()?
                .SetMultithreadProtected(true);
        }
        let device: ID3D11Device4 = ctx.device.cast()?;
        let removed = unsafe { CreateEventW(None, true, false, None)? };
        let removed = unsafe { OwnedHandle::from_raw_handle(removed.0) };
        let cookie = unsafe { device.RegisterDeviceRemovedEvent(HANDLE(removed.as_raw_handle()))? };
        Ok(Self {
            shared: ctx.flags.0,
            cadence: Cadence::new(ctx.flags.1.load(Ordering::Relaxed)),
            fps: ctx.flags.1,
            device,
            removed,
            cookie,
            delivered: false,
            display: ctx.flags.2,
            sdr,
            format_changed: false,
        })
    }
    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        control: InternalCaptureControl,
    ) -> Result<()> {
        if let Some(metrics) = &self.shared.capture_metrics {
            metrics.callback();
        }
        let qpc = frame.timestamp()?.Duration;
        {
            let state = self.shared.state.lock().unwrap();
            if state.stop {
                control.stop();
                return Ok(());
            }
        }
        let color = self.display.resolve();
        if color.format() != frame.color_format() {
            self.format_changed = true;
            control.stop();
            return Ok(());
        }
        self.cadence.set_fps(self.fps.load(Ordering::Relaxed));
        if !self.cadence.accept(qpc) {
            if let Some(metrics) = &self.shared.capture_metrics {
                metrics.cadence_skipped();
            }
            return Ok(());
        }
        let frame = self.copy(frame, qpc, color)?;
        self.shared.publish(frame);
        self.delivered = true;
        Ok(())
    }
    fn on_closed(&mut self) -> Result<()> {
        Ok(())
    }
}
impl Drop for Wgc {
    fn drop(&mut self) {
        unsafe { self.device.UnregisterDeviceRemoved(self.cookie) };
    }
}
impl Wgc {
    fn copy(&mut self, frame: &Frame, qpc: i64, color: Color) -> Result<RawFrame> {
        Ok(RawFrame {
            texture: self.sdr.convert(frame.as_raw_texture(), color)?,
            qpc,
            color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
        })
    }
}
