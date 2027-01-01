//! One WGC capture publishes owned BGRA textures to independent encoding workers.
use super::{
    frames::Shared,
    gpu,
    process::Encoding,
    Control, EncodingExecution, FrameTiming, Frames, Settings, Target, TargetKind, VideoCodec,
};
use anyhow::{anyhow, ensure, Context as _, Result};
use std::{
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    thread,
};
use windows::{
    Foundation::Metadata::ApiInformation,
    Graphics::Capture::{GraphicsCaptureAccess, GraphicsCaptureAccessKind, GraphicsCaptureSession},
    Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus,
    Win32::{
        Foundation::{CloseHandle, FILETIME, HWND},
        Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
        System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        },
        UI::WindowsAndMessaging::{GetWindowThreadProcessId, InternalGetWindowText, IsIconic, IsWindow},
    },
};
use windows_capture::{
    graphics_capture_api::GraphicsCaptureApi,
    monitor::Monitor,
    settings::DrawBorderSettings,
    window::Window,
};

mod wgc;

#[cfg(test)]
type TestEncoder = Box<dyn Fn(Settings, VideoCodec, EncodingExecution) -> Result<Encoding> + Send + Sync>;

pub struct Capture {
    #[cfg(test)]
    test_encoder: Option<TestEncoder>,
    frames: Frames,
    fps: Arc<AtomicU32>,
    thread: Option<thread::JoinHandle<Result<()>>>,
}
impl Capture {
    #[cfg(test)]
    pub(crate) fn with_test_encoders(
        encode: impl Fn(Settings, VideoCodec, EncodingExecution) -> Result<Encoding> + Send + Sync + 'static,
    ) -> Result<Self> {
        Ok(Self {
            test_encoder: Some(Box::new(encode)),
            frames: Frames::new(FrameTiming::Source)?,
            fps: Arc::new(AtomicU32::new(30)),
            thread: Some(thread::spawn(|| Ok(()))),
        })
    }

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
            #[cfg(test)]
            test_encoder: None,
        })
    }
    pub(crate) fn has_encoder(&self, codec: VideoCodec) -> bool {
        self.frames.has_encoder(codec).unwrap_or(false)
    }
    pub fn encode_with_execution(&self, settings: Settings, codec: VideoCodec, execution: EncodingExecution) -> Result<Encoding> {
        #[cfg(test)]
        if let Some(encode) = &self.test_encoder {
            return encode(settings, codec, execution);
        }
        self.frames
            .encode_with_execution(settings, codec, execution)
    }
    pub fn control(&self) -> Control {
        self.frames.control()
    }
    pub async fn set_fps(&self, fps: u32) -> Result<()> {
        ensure!(fps > 0, "capture fps must be positive");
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

// A window on another desktop can pass the ordinary visibility check.
fn cloaked(window: HWND) -> bool {
    let mut cloaked = 0u32;
    unsafe { DwmGetWindowAttribute(window, DWMWA_CLOAKED, (&raw mut cloaked).cast(), size_of::<u32>() as u32) }.is_ok()
        && cloaked != 0
}

// Keep the process identity for audio exclusion even when its last window is cloaked.
pub(super) fn cloaked_windows(sources: &[Target]) -> Vec<String> {
    sources.iter().filter(|target| target.kind == TargetKind::Window
        && target.source_id.parse::<usize>().is_ok_and(|id| cloaked(HWND(id as _))))
        .map(|target| target.source_id.clone()).collect()
}

pub(super) fn can_preview(kind: TargetKind, id: std::num::NonZeroUsize) -> bool {
    if kind != TargetKind::Window {
        return true;
    }
    let window = HWND(id.get() as _);
    !unsafe { IsIconic(window) }.as_bool() && !cloaked(window)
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
        // The thumbnail worker can collapse a conversion failure to ItemConvertFailed.
        // Record only the operation and HRESULT at the source boundary.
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

// Only the failed check and its optional HRESULT cross the picker pipe.
#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize, PartialEq)]
pub enum CaptureSupportFailure {
    Contract(Option<i32>),
    Session(Option<i32>),
}

impl CaptureSupportFailure {
    pub(super) fn error(self) -> anyhow::Error {
        let code = match self {
            Self::Contract(code) | Self::Session(code) => code,
        };
        // Retain the HRESULT for device recovery, without provider-supplied text.
        match code {
            Some(hr) => anyhow!(windows::core::Error::from_hresult(windows::core::HRESULT(hr))),
            None => anyhow!("screen capture unavailable"),
        }.context(self)
    }
}

impl std::fmt::Display for CaptureSupportFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Contract(_) => "WGC contract check",
            Self::Session(_) => "WGC session support check",
        })
    }
}

pub(super) fn check_capture_support() -> Result<(), CaptureSupportFailure> {
    check_support_results(
        ApiInformation::IsApiContractPresentByMajor(windows::core::h!("Windows.Foundation.UniversalApiContract"), 8),
        GraphicsCaptureSession::IsSupported,
    )
}

fn check_support_results(
    contract: windows::core::Result<bool>,
    session: impl FnOnce() -> windows::core::Result<bool>,
) -> Result<(), CaptureSupportFailure> {
    let require = |result: windows::core::Result<bool>| match result {
        Ok(true) => Ok(()),
        Ok(false) => Err(None),
        Err(error) => Err(Some(error.code().0)),
    };
    require(contract).map_err(CaptureSupportFailure::Contract)?;
    require(session()).map_err(CaptureSupportFailure::Session)
}

pub fn capture_cursor_control() -> bool {
    ApiInformation::IsPropertyPresent(
        &"Windows.Graphics.Capture.GraphicsCaptureSession".into(),
        &"IsCursorCaptureEnabled".into(),
    )
    .unwrap_or(false)
}

pub fn capture_border_control() -> bool {
    border_options_available() && check_capture_support().is_ok()
}

pub(super) fn border_options_available() -> bool {
    ApiInformation::IsPropertyPresent(
        windows::core::h!("Windows.Graphics.Capture.GraphicsCaptureSession"),
        windows::core::h!("IsBorderRequired"),
    ).unwrap_or(false)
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
    let _apartment = wgc::Apartment::enter()?;
    let control = Control(shared.clone());
    let border = border_settings(show_capture_border, &control, &runtime);
    let mut recovering = None;
    while !control.is_stopped() {
        let mut delivered = false;
        let result = wgc::capture(&target, &fps, &shared, border, show_cursor, &mut delivered);
        if delivered {
            recovering = None;
        }
        let Err(error) = result else { return Ok(()) };
        let Some(reason) = gpu::device_lost(&error) else {
            return Err(recovering.unwrap_or(error));
        };
        if recovering.is_some() || control.is_stopped() {
            return Err(recovering.unwrap_or(error));
        }
        shared.device_lost(reason);
        recovering = Some(error);
    }
    Ok(())
}

// The worker asks for a frame strictly newer than its last raw QPC. A
// future timestamp would block that request even after WGC recovers.
fn wgc_qpc(timestamp: i64, now: i64) -> i64 {
    if timestamp > 0 && timestamp <= now { timestamp } else { now }
}

#[test]
fn capture_support_distinguishes_unavailable_from_failed_queries() {
    use windows::{core::Error, Win32::Foundation::E_OUTOFMEMORY};

    let skipped = || -> windows::core::Result<bool> { panic!("session query must wait for the contract") };
    check_support_results(Ok(true), || Ok(true)).unwrap();
    assert_eq!(check_support_results(Ok(false), skipped), Err(CaptureSupportFailure::Contract(None)));
    assert_eq!(check_support_results(Ok(true), || Ok(false)), Err(CaptureSupportFailure::Session(None)));

    let oom = || Err(Error::from_hresult(E_OUTOFMEMORY));
    for (stage, failure) in [
        ("WGC contract check", check_support_results(oom(), skipped).unwrap_err()),
        ("WGC session support check", check_support_results(Ok(true), oom).unwrap_err()),
    ] {
        let error = failure.error();
        assert!(error.is::<CaptureSupportFailure>());
        assert_eq!(error.to_string(), stage);
        assert_eq!(error.downcast_ref::<Error>().unwrap().code(), E_OUTOFMEMORY);
        assert_eq!(format!("{error:#}").matches("0x8007000E").count(), 1);
    }
}

#[test]
fn invalid_wgc_time_cannot_strand_the_next_frame() {
    let now = 60_000_000;
    for bad in [i64::MIN, 0, now + 1_288_490_189_770_000, i64::MAX] {
        let after = wgc_qpc(bad, now);
        assert_eq!(after, now);
        let mut cadence = super::cadence::Cadence::new(30);
        assert!(cadence.accept(after));
        let next = wgc_qpc(now + 333_333, now + 400_000);
        assert!(next > after && cadence.accept(next));
    }
    assert_eq!(wgc_qpc(now - 30_000_000, now), now - 30_000_000);
}
