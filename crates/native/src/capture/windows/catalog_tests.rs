use super::*;
use std::{sync::mpsc, time::Duration};
use windows::{
    core::{w, BOOL},
    Win32::{
        Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK},
        UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, ShowWindow, SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW,
        },
    },
};

#[test]
fn independent_catalog_failures_preserve_selectable_sources() {
    let failed = || Err(anyhow!("injected enumeration failure"));
    let source = |kind| Target {
        kind,
        source_id: "1".into(),
        title: "Fixture".into(),
        pid: 0,
        creation_time: None,
    };
    let windows = combine_catalogs(Ok(vec![source(TargetKind::Window)]), failed()).unwrap();
    assert!(matches!(windows.as_slice(), [Target { kind: TargetKind::Window, .. }]));
    let displays = combine_catalogs(failed(), Ok(vec![source(TargetKind::Display)])).unwrap();
    assert!(matches!(displays.as_slice(), [Target { kind: TargetKind::Display, .. }]));
    for result in [combine_catalogs(failed(), failed()), combine_catalogs(failed(), Ok(vec![]))] {
        assert_eq!(result.unwrap_err().to_string(), "capture_targets_failed");
    }
    assert!(combine_catalogs(Ok(vec![]), Ok(vec![])).unwrap().is_empty());
}

struct Fixture(HWND);

impl Fixture {
    fn new() -> Self {
        Self(unsafe {
            CreateWindowExW(WINDOW_EX_STYLE::default(), w!("STATIC"), w!("Fixture"), WS_OVERLAPPEDWINDOW,
                0, 0, 10, 10, None, None, None, None).unwrap()
        })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = unsafe { DestroyWindow(self.0) };
    }
}

#[test]
fn catalog_reads_caption_while_own_window_thread_is_busy() {
    let fixture = Fixture::new();
    let hwnd = fixture.0;
    let handle = hwnd.0 as usize;
    let (send, read) = mpsc::channel();
    let worker = thread::spawn(move || {
        let window = Window::from_raw_hwnd(handle as _);
        let _ = send.send(catalog_window_title(&window, window.process_id().unwrap()));
    });
    // This window belongs to the waiting thread, which is not pumping messages.
    let title = read.recv_timeout(Duration::from_secs(2));
    drop(fixture);
    worker.join().unwrap();
    assert_eq!(title.unwrap().as_deref(), Some("Fixture"));
}

#[test]
fn windows_without_a_picture_are_left_out_or_answered_at_once() {
    let fixture = Fixture::new();
    let hwnd = fixture.0;
    let id = std::num::NonZeroUsize::new(hwnd.0 as usize).unwrap();
    let source = Target {
        kind: TargetKind::Window, source_id: id.to_string(), title: "Fixture".into(),
        pid: std::process::id(), creation_time: None,
    };
    let cloak = |on: BOOL| unsafe {
        DwmSetWindowAttribute(hwnd, DWMWA_CLOAK, (&raw const on).cast(), size_of::<BOOL>() as u32).unwrap()
    };
    assert!(can_preview(source.kind, id));
    // Cloaked before it is shown, so the test draws nothing on the screen.
    cloak(BOOL::from(true));
    let _ = unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
    assert_eq!(cloaked_windows(std::slice::from_ref(&source)), [id.to_string()]);
    assert!(!can_preview(source.kind, id));
    assert!(can_preview(TargetKind::Display, id));
    let _ = unsafe { ShowWindow(hwnd, SW_SHOWMINNOACTIVE) };
    cloak(BOOL::from(false));
    assert!(cloaked_windows(&[source]).is_empty());
    assert!(!can_preview(TargetKind::Window, id));
}
