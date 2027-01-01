use super::{Control, Result};
use crate::capture::{sdr, windows::creation_time, Capture, Runtime, Target, TargetKind};
use anyhow::ensure;
use std::{
    thread,
    time::{Duration, Instant},
};
use windows::{
    core::w,
    Win32::{
        Foundation::{HWND, RECT},
        Graphics::Gdi::{
            FillRect, GdiFlush, GetDC, GetStockObject, ReleaseDC, BLACK_BRUSH, HBRUSH, WHITE_BRUSH,
        },
        UI::{
            HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
            WindowsAndMessaging::*,
        },
    },
};

struct Fixture(HWND);
impl Drop for Fixture {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(self.0);
        }
    }
}

impl Fixture {
    fn new() -> Result<Self> {
        // No catalog, external handle, display, picker, audio or preview is involved.
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!("Piik owned WGC fixture"),
                WS_POPUP | WS_VISIBLE,
                50,
                50,
                480,
                270,
                None,
                None,
                None,
                None,
            )?
        };
        Ok(Self(hwnd))
    }
    fn target(&self) -> Result<Target> {
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(self.0, Some(&mut pid));
        }
        ensure!(
            pid == std::process::id() && pid != 0,
            "fixture owner changed"
        );
        Ok(Target {
            kind: TargetKind::Window,
            source_id: ((self.0).0 as usize).to_string(),
            pid,
            creation_time: Some(creation_time(pid)?.to_string()),
            title: "Piik owned WGC fixture".into(),
        })
    }
    fn pump(&self) {
        let mut msg = MSG::default();
        unsafe {
            while PeekMessageW(&mut msg, Some(self.0), 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&msg);
            }
        }
    }
    fn paint(&self, id: u32) -> Result<()> {
        self.pump();
        unsafe {
            let mut r = RECT::default();
            GetClientRect(self.0, &mut r)?;
            let dc = GetDC(Some(self.0));
            ensure!(!dc.0.is_null());
            let mut ok = true;
            for i in 0..10 {
                let band = RECT {
                    left: i * r.right / 10,
                    right: (i + 1) * r.right / 10,
                    ..r
                };
                let brush = GetStockObject(if id & (1 << i) == 0 {
                    BLACK_BRUSH
                } else {
                    WHITE_BRUSH
                });
                ok &= FillRect(dc, &band, HBRUSH(brush.0)) != 0;
            }
            ok &= GdiFlush().as_bool();
            ReleaseDC(Some(self.0), dc);
            ensure!(ok, "fixture paint failed");
        }
        Ok(())
    }
}

// Sample the same latest-frame slot seen by a new encoder, after releasing its mutex.
fn sample(control: &Control) -> Result<Option<(u32, u32, u32, i64)>> {
    let frame = control.0.state.lock().unwrap().latest.clone();
    let Some(frame) = frame else { return Ok(None) };
    let mut desc = Default::default();
    unsafe { frame.texture.GetDesc(&mut desc) };
    let (w, h) = (desc.Width, desc.Height);
    ensure!(w >= 10 && h > 0);
    let device = unsafe { frame.texture.GetDevice()? };
    let pixels = sdr::tests::pixels(&device, &frame.texture)?;
    let mut marker = 0;
    for i in 0..10 {
        let x = w * (2 * i + 1) / 20;
        let offset = ((h / 2 * w + x) * 4) as usize;
        if pixels[offset] > 127 {
            marker |= 1 << i;
        }
    }
    Ok(Some((marker, w, h, frame.qpc)))
}

#[test]
#[ignore = "interactive Windows WGC on a synthetic, process-owned window only"]
fn owned_window_last_frame() -> Result<()> {
    ensure!(std::env::var("PIIK_TEST_OWNED_WGC").as_deref() == Ok("1"));
    let previous =
        unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    ensure!(!previous.0.is_null());
    let result = exercise();
    unsafe {
        SetThreadDpiAwarenessContext(previous);
    }
    result
}

fn exercise() -> Result<()> {
    let _runtime = Runtime::new()?;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let fixture = Fixture::new()?;
    fixture.paint(341)?;
    let capture = {
        let _guard = rt.enter();
        Capture::start(fixture.target()?, 30, true, Some(false))?
    };
    let control = capture.control();
    let start = Instant::now();
    while !matches!(sample(&control)?, Some((341, 480, 270, _))) {
        ensure!(
            !control.is_stopped() && start.elapsed() < Duration::from_secs(5),
            "initial marker unavailable"
        );
        fixture.pump();
        thread::sleep(Duration::from_millis(25));
    }
    let mut wrong = 0;
    let mut id = 350;
    let mut previous = 0;
    let mut size = (480, 270);
    for (round, fps) in [30, 60, 30, 60].into_iter().enumerate() {
        rt.block_on(capture.set_fps(fps))?;
        for trial in 0..7 {
            let resize = trial == 6;
            if resize {
                size = if size.0 == 480 {
                    (640, 360)
                } else {
                    (480, 270)
                };
                unsafe {
                    SetWindowPos(
                        fixture.0,
                        None,
                        0,
                        0,
                        size.0,
                        size.1,
                        SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                    )?;
                }
            }
            for _ in 0..if resize { 1 } else { 7 + trial } {
                id += 1;
                fixture.paint(id)?;
                if !resize {
                    thread::sleep(Duration::from_millis(7));
                }
            }
            let stop = Instant::now();
            while stop.elapsed() < Duration::from_millis(250) {
                fixture.pump();
                thread::sleep(Duration::from_millis(5));
            }
            let (got, w, h, qpc) = sample(&control)?
                .ok_or_else(|| anyhow::anyhow!("capture ended before observation"))?;
            let pass = got == id && (w, h) == (size.0 as u32, size.1 as u32) && qpc > previous;
            println!("owned-wgc round={round} fps={fps} resize={resize} id={id} got={got} width={w} height={h} qpc={qpc} wait_ms={} pass={pass}",stop.elapsed().as_millis());
            previous = qpc;
            wrong += usize::from(!pass);
        }
    }
    drop(fixture);
    rt.block_on(async { tokio::time::timeout(Duration::from_secs(5), control.stopped()).await })??;
    capture.stop()?;
    ensure!(
        sample(&control)?.is_none(),
        "closed source retained its texture"
    );
    println!("owned-wgc closed=true joined=true wrong={wrong}");
    ensure!(wrong == 0, "wrong held frames: {wrong}");
    Ok(())
}

#[path = "owned_rate.rs"]
mod rate;
