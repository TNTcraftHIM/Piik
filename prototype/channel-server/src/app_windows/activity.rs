use super::{tray, ServiceEvent};
use anyhow::{ensure, Result};
use tao::{
    event_loop::EventLoopProxy,
    platform::windows::WindowExtWindows,
    window::{Window, WindowId},
};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{GetForegroundWindow, WM_ACTIVATE, WM_NCDESTROY},
    },
};
use wry::WebView;

struct Listener {
    window: WindowId,
    events: EventLoopProxy<ServiceEvent>,
    main: bool,
}

pub(super) fn install(
    window: &Window,
    events: EventLoopProxy<ServiceEvent>,
    main: bool,
) -> Result<()> {
    let listener = Box::new(Listener {
        window: window.id(),
        events,
        main,
    });
    let hwnd = HWND(window.hwnd() as _);
    // The UI thread owns the listener until this HWND receives WM_NCDESTROY.
    let installed = unsafe {
        SetWindowSubclass(
            hwnd,
            Some(activation),
            1,
            &*listener as *const Listener as usize,
        )
    };
    ensure!(installed.as_bool(), "register window activation listener");
    let _ = Box::into_raw(listener);
    Ok(())
}

unsafe extern "system" fn activation(
    hwnd: HWND,
    message: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    unsafe {
        if message == WM_NCDESTROY {
            let _ = RemoveWindowSubclass(hwnd, Some(activation), id);
            drop(Box::from_raw(data as *mut Listener));
        } else {
            let listener = &*(data as *const Listener);
            if message == WM_ACTIVATE {
                let _ = listener
                    .events
                    .send_event(ServiceEvent::Activity(listener.window));
            } else if listener.main {
                if let Some(action) = tray::event(message, w, l) {
                    let _ = listener.events.send_event(ServiceEvent::Tray(action));
                    if !matches!(action, tray::Event::TaskbarCreated) {
                        return LRESULT(0);
                    }
                }
            }
        }
        DefSubclassProc(hwnd, message, w, l)
    }
}

pub(super) fn foreground(window: &Window) -> bool {
    unsafe { GetForegroundWindow() }.0 as isize == window.hwnd()
}

pub(super) fn sync(window: &Window, content: &WebView) {
    let active = foreground(window);
    let _ = content.evaluate_script(&format!(
        "if (window.piikNativeActive !== {active}) {{ window.piikNativeActive = {active}; window.dispatchEvent(new Event('piik-window-activity')); }}"
    ));
}
