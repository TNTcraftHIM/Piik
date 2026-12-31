//! The capture thread owns the session, frame pool and GPU context. WinRT
//! callbacks only count and signal arrivals. No borrowed surface leaves this thread.
use super::{wgc_qpc, DrawBorderSettings, GraphicsCaptureApi, Shared, Target};
use crate::{
    capture::{
        cadence::Cadence,
        frames::RawFrame,
        gpu,
        sdr::{DisplayColor, Sdr},
        CaptureClock,
    },
    deadline::WaitableTimer,
};
use anyhow::{ensure, Result};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use windows::{
    core::Interface,
    Foundation::TypedEventHandler,
    Graphics::{
        Capture::{
            Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
        },
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        SizeInt32,
    },
    Win32::{
        Foundation::HANDLE,
        Graphics::{
            Direct3D11::{ID3D11Device4, ID3D11Multithread, ID3D11Texture2D},
            Dxgi::Common::DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
        },
        System::{
            Threading::{CreateEventW, ResetEvent, SetEvent},
            WinRT::{
                Direct3D11::IDirect3DDxgiInterfaceAccess, RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
            },
        },
    },
};
use windows_capture::{
    d3d11::{create_d3d_device, create_direct3d_device},
    settings::GraphicsCaptureItemType,
};

// The process-wide capture Runtime keeps the MTA alive between source threads.
pub(super) struct Apartment;
impl Apartment {
    pub(super) fn enter() -> Result<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

fn event() -> Result<OwnedHandle> {
    let handle = unsafe { CreateEventW(None, false, false, None)? };
    Ok(unsafe { OwnedHandle::from_raw_handle(handle.0) })
}

struct Source {
    item: GraphicsCaptureItem,
    closed: Arc<OwnedHandle>,
    token: i64,
    device: ID3D11Device4,
    removed: OwnedHandle,
    cookie: u32,
}

enum Wake {
    Stop,
    Ready,
    Deadline,
}

impl Source {
    fn new(target: &Target, device: ID3D11Device4) -> Result<Self> {
        let item = match target.clone().try_into()? {
            GraphicsCaptureItemType::Window((item, _)) | GraphicsCaptureItemType::Monitor((item, _)) => item,
            GraphicsCaptureItemType::Unknown(_) => anyhow::bail!("unsupported capture item"),
        };
        let closed = Arc::new(event()?);
        let signal = closed.clone();
        let removed = event()?;
        let token = item.Closed(&TypedEventHandler::new(move |_, _| unsafe {
            SetEvent(HANDLE(signal.as_raw_handle()))
        }))?;
        let cookie = unsafe { device.RegisterDeviceRemovedEvent(HANDLE(removed.as_raw_handle())) }
            .inspect_err(|_| {
                let _ = item.RemoveClosed(token);
            })?;
        Ok(Self {
            item,
            closed,
            token,
            device,
            removed,
            cookie,
        })
    }

    fn wait(&self, shared: &Shared, ready: HANDLE, timer: Option<HANDLE>) -> Result<Wake> {
        let handles = [
            HANDLE(self.removed.as_raw_handle()),
            HANDLE(self.closed.as_raw_handle()),
            ready,
            timer.unwrap_or_default(),
        ];
        let events = if timer.is_some() {
            &handles[..]
        } else {
            &handles[..3]
        };
        match shared.wait_for_stop_or(events)? {
            None | Some(1) => Ok(Wake::Stop),
            Some(0) => {
                unsafe { self.device.GetDeviceRemovedReason()? };
                anyhow::bail!("capture device removed")
            }
            Some(2) => Ok(Wake::Ready),
            Some(_) => Ok(Wake::Deadline),
        }
    }
}

impl Drop for Source {
    fn drop(&mut self) {
        let _ = self.item.RemoveClosed(self.token);
        unsafe { self.device.UnregisterDeviceRemoved(self.cookie) };
    }
}

// One slot for the picture due next, one for the capture producer. Keeping
// the pool full until the deadline can strand the final repaint on Windows.
const BUFFERS: i32 = 2;
struct Session {
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    arrived: Arc<OwnedHandle>,
    token: i64,
}

impl Session {
    fn start(
        source: &Source,
        device: &IDirect3DDevice,
        format: DirectXPixelFormat,
        size: SizeInt32,
        border: DrawBorderSettings,
        cursor: Option<bool>,
        shared: &Shared,
    ) -> Result<Self> {
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(device, format, BUFFERS, size)?;
        let session = pool.CreateCaptureSession(&source.item)?;
        let arrived = Arc::new(event()?);
        // A late callback can only signal this generation's own handle.
        let signal = arrived.clone();
        let metrics = shared.capture_metrics.as_ref().map(Arc::downgrade);
        let token = pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
            if let Some(counts) = metrics.as_ref().and_then(|counts| counts.upgrade()) {
                counts.callback();
            }
            unsafe { SetEvent(HANDLE(signal.as_raw_handle())) }
        }))?;
        let active = Self {
            pool,
            session,
            arrived,
            token,
        };
        if let Some(show) = cursor {
            active.session.SetIsCursorCaptureEnabled(show)?;
        }
        if border != DrawBorderSettings::Default {
            active
                .session
                .SetIsBorderRequired(border == DrawBorderSettings::WithBorder)?;
        }
        // The WGC default can throttle high-rate sources before Cadence.
        if GraphicsCaptureApi::is_minimum_update_interval_supported().unwrap_or(false) {
            active
                .session
                .SetMinUpdateInterval(Duration::from_millis(4).into())?;
        }
        active.session.StartCapture()?;
        Ok(active)
    }

    fn pull(&self, shared: &Shared, clock: CaptureClock, pending: &mut Option<Picture>) -> Result<()> {
        // Reset only before reading, so an update during the pull wakes us.
        unsafe { ResetEvent(HANDLE(self.arrived.as_raw_handle()))? };
        // At most one poolful per wake. Continuous arrivals cannot starve stop.
        for _ in 0..BUFFERS {
            match self.pool.TryGetNextFrame() {
                Ok(frame) => {
                    let mut picture = Picture { frame, qpc: clock.now()? };
                    picture.qpc = wgc_qpc(picture.frame.SystemRelativeTime()?.Duration, picture.qpc);
                    if pending.replace(picture).is_some() {
                        if let Some(counts) = &shared.capture_metrics {
                            counts.cadence_skipped();
                        }
                    }
                }
                // A coalesced notification may refer to an already drained
                // frame. windows-rs maps a successful null result to Error::empty.
                Err(error) if error.code().0 == 0 => break,
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.pool.RemoveFrameArrived(self.token);
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

// Keep one frame checked out on this thread until replaced or due. Close
// before resizing or stopping the pool. Only owned textures leave the thread.
struct Picture {
    frame: Direct3D11CaptureFrame,
    qpc: i64,
}
impl Drop for Picture {
    fn drop(&mut self) {
        let _ = self.frame.Close();
    }
}

pub(super) fn capture(
    target: &Target,
    fps: &AtomicU32,
    shared: &Shared,
    border: DrawBorderSettings,
    cursor: Option<bool>,
    delivered: &mut bool,
) -> Result<()> {
    ensure!(GraphicsCaptureApi::is_supported()?, "screen capture unavailable");
    let (device, context) = create_d3d_device()?;
    unsafe {
        let _ = context.cast::<ID3D11Multithread>()?.SetMultithreadProtected(true);
    }
    let source = Source::new(target, device.cast()?)?;
    let mut display = DisplayColor::new(target)?;
    let timer = WaitableTimer::new()?;
    let clock = CaptureClock::new()?;
    let mut cadence = Cadence::new(fps.load(Ordering::Relaxed));
    let mut size = source.item.Size()?;
    let mut sdr = Sdr::new(&device)?;
    let winrt = create_direct3d_device(&device)?;
    let mut run = || -> Result<()> {
        'session: while !shared.state.lock().unwrap().stop {
            let format = DirectXPixelFormat(display.resolve().format() as i32);
            let active = Session::start(&source, &winrt, format, size, border, cursor, shared)?;
            let arrived = HANDLE(active.arrived.as_raw_handle());
            let mut resizing = false;
            let mut pending = None;
            let mut wake = None;
            loop {
                let armed = resizing || wake.is_some();
                match source.wait(shared, arrived, armed.then(|| timer.handle()))? {
                    Wake::Stop => return Ok(()),
                    Wake::Deadline if resizing => continue 'session,
                    Wake::Deadline => {}
                    Wake::Ready => active.pull(shared, clock, &mut pending)?,
                }
                let Some(frame) = pending.take() else { continue };
                let rate = fps.load(Ordering::Relaxed);
                cadence.set_fps(rate);
                let qpc = frame.qpc;
                // A newer picture may replace an early one. Once the first
                // early picture's wait expires, deliver even a silent source.
                if !resizing && !cadence.admit_latest(qpc, Instant::now(), &mut wake) {
                    pending = Some(frame);
                    timer.arm(wake.unwrap().saturating_duration_since(Instant::now()))?;
                    continue;
                }
                let content = frame.frame.ContentSize()?;
                if content.Width <= 0 || content.Height <= 0 {
                    continue;
                }
                let color = display.resolve();
                if DirectXPixelFormat(color.format() as i32) != format {
                    size = content;
                    continue 'session;
                }
                // A smaller picture already fits. Copy only its valid rectangle.
                if content.Width > size.Width || content.Height > size.Height {
                    drop(frame);
                    size = content;
                    active.pool.Recreate(&winrt, format, BUFFERS, size)?;
                    timer.arm(Duration::from_secs_f64(1.0 / rate as f64))?;
                    resizing = true;
                    continue;
                }
                let texture: ID3D11Texture2D = unsafe {
                    frame
                        .frame
                        .Surface()?
                        .cast::<IDirect3DDxgiInterfaceAccess>()?
                        .GetInterface()?
                };
                let mut desc = Default::default();
                unsafe { texture.GetDesc(&mut desc) };
                // A queued surface from before Recreate can already report
                // the new ContentSize while its backing texture is still old.
                let (width, height) = (content.Width as u32, content.Height as u32);
                if desc.Width < width || desc.Height < height {
                    if !resizing {
                        timer.arm(Duration::from_secs_f64(1.0 / rate as f64))?;
                        resizing = true;
                    }
                    continue;
                }
                if resizing {
                    cadence = Cadence::new(rate);
                    cadence.accept(qpc);
                    resizing = false;
                }
                let texture = sdr.convert_region(&texture, color, width, height)?;
                shared.publish(RawFrame {
                    texture,
                    qpc,
                    color_space: DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709,
                });
                *delivered = true;
            }
        }
        Ok(())
    };
    run().map_err(|error| gpu::failure(error, &device))
}
