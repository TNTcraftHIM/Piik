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

// Derive both keys from the handles used for locking, even if the directory is renamed.
fn profile_key(file: &std::fs::File) -> Option<windows::core::HSTRING> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{FileIdInfo, GetFileInformationByHandleEx, FILE_ID_INFO},
    };
    let mut info = FILE_ID_INFO::default();
    // SAFETY: the file remains open and the buffer matches the requested information class.
    unsafe {
        GetFileInformationByHandleEx(
            HANDLE(file.as_raw_handle()), FileIdInfo, std::ptr::from_mut(&mut info).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        ).ok()?;
    }
    let id = u128::from_le_bytes(info.FileId.Identifier);
    Some(format!("Piik.App.{:016x}.{id:032x}", info.VolumeSerialNumber).into())
}

const READY: windows::core::PCWSTR = windows::core::w!("Piik.App.Ready");

pub(super) struct Reopen(HWND, windows::core::HSTRING);

impl Reopen {
    pub(super) fn register(window: &Window, file: &std::fs::File) -> Option<Self> {
        use windows::Win32::{Foundation::HANDLE, UI::WindowsAndMessaging::SetPropW};
        let hwnd = HWND(window.hwnd() as _);
        let key = profile_key(file)?;
        unsafe { SetPropW(hwnd, &key, Some(HANDLE(hwnd.0))).ok()? };
        Some(Self(hwnd, key))
    }

    // Registration can accept a graphical reopen before the service starts. A silent
    // launch waits until this window has received its initial entry.
    pub(super) fn mark_ready(&self) {
        use windows::Win32::{Foundation::HANDLE, UI::WindowsAndMessaging::SetPropW};
        let hwnd = self.0;
        unsafe { let _ = SetPropW(hwnd, READY, Some(HANDLE(hwnd.0))); }
    }
}

impl Drop for Reopen {
    fn drop(&mut self) {
        use windows::Win32::UI::WindowsAndMessaging::RemovePropW;
        unsafe {
            let _ = RemovePropW(self.0, READY);
            let _ = RemovePropW(self.0, &self.1);
        }
    }
}

/// True for a delivered graphical reopen or, on a silent launch, a ready owner.
pub(crate) fn window_owner(file: &std::fs::File, open: bool) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetPropW, PostMessageW,
    };
    struct Search { key: windows::core::HSTRING, open: bool, found: bool }
    unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> windows::core::BOOL {
        // EnumWindows calls us synchronously while the search and its key are live.
        let search = unsafe { &mut *(data.0 as *mut Search) };
        if unsafe { GetPropW(hwnd, &search.key) }.0 != hwnd.0 { return true.into(); }
        search.found = if search.open {
            unsafe { PostMessageW(Some(hwnd), tray::REOPEN, WPARAM(0), LPARAM(0)) }.is_ok()
        } else {
            unsafe { GetPropW(hwnd, READY) }.0 == hwnd.0
        };
        (!search.found).into()
    }
    let Some(key) = profile_key(file) else { return false };
    let mut search = Search { key, open, found: false };
    unsafe { let _ = EnumWindows(Some(visit), LPARAM(&mut search as *mut Search as isize)); }
    search.found
}

#[tokio::test]
async fn reopen_matches_only_the_locked_profile() -> Result<()> {
    use std::{path::Path, time::Duration};
    use tao::{event_loop::EventLoopBuilder, platform::windows::EventLoopBuilderExtWindows, window::WindowBuilder};
    use windows::Win32::UI::WindowsAndMessaging::{PeekMessageW, MSG, PM_REMOVE};

    const PROFILE: &str = "PIIK_TEST_REOPEN_PROFILE";
    if let Some(profile) = std::env::var_os(PROFILE) {
        // A successful handoff must return without rotating the session or starting a second service.
        let expected = std::env::var("PIIK_TEST_REOPEN_EXPECTED").unwrap();
        if expected == "silent" {
            let root = Path::new(&profile);
            let busy = crate::app::lock_directory(root).unwrap_err().downcast()?;
            let lookup = crate::app::claim_busy(root, busy, crate::app::EXTERNAL_OPEN_TIMEOUT, false);
            let error = tokio::time::timeout(Duration::from_secs(2), lookup).await?.unwrap_err();
            ensure!(error.is::<crate::app::AppDirectoryInUse>());
            return Ok(());
        }
        return tokio::task::spawn_blocking(move || -> Result<()> {
            let mut entered = false;
            let result = super::with_session(Path::new(&profile), Duration::from_secs(2), |_, _| {
                entered = true;
                Ok(())
            });
            if expected == "busy" {
                assert!(result.unwrap_err().is::<crate::app::AppDirectoryInUse>());
            } else {
                result?;
            }
            assert_eq!(entered, expected == "start");
            Ok(())
        }).await?;
    }

    async fn launch(profile: &Path, expected: &str) -> Result<()> {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut command = tokio::process::Command::new(std::env::current_exe()?);
        command.args(["--exact", "app_windows::activity::reopen_matches_only_the_locked_profile"])
            .env(PROFILE, profile)
            .env("PIIK_TEST_REOPEN_EXPECTED", expected)
            .creation_flags(CREATE_NO_WINDOW)
            .kill_on_drop(true);
        let mut child = command.spawn()?;
        match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
            Ok(status) => ensure!(status?.success(), "reopen child failed"),
            Err(_) => {
                child.kill().await?;
                anyhow::bail!("reopen child timed out");
            }
        }
        Ok(())
    }

    let first = tempfile::tempdir()?;
    let second = tempfile::tempdir()?;
    let owner = crate::app::lock_directory(first.path())?;
    let _other = crate::app::lock_directory(second.path())?;
    let events = EventLoopBuilder::<ServiceEvent>::with_user_event().with_any_thread(true).build();
    let window = WindowBuilder::new().with_visible(false).build(&events)?;
    let registration = Reopen::register(&window, &owner).unwrap();
    let hwnd = registration.0;
    let received = || {
        let mut message = MSG::default();
        unsafe { PeekMessageW(&mut message, Some(hwnd), tray::REOPEN, tray::REOPEN, PM_REMOVE) }.as_bool()
    };

    launch(second.path(), "busy").await?;
    assert!(!received(), "another profile woke this window");
    launch(&first.path().join("."), "wake").await?;
    assert!(received(), "the owner did not receive the reopen request");
    assert!(!received(), "one launch posted multiple requests");
    assert!(!window_owner(&owner, false), "startup still needs the terminal fallback");
    registration.mark_ready();
    assert!(!window_owner(&_other, false));
    launch(first.path(), "silent").await?;
    assert!(!received(), "a silent launch woke the owner");
    drop(registration);
    assert!(!window_owner(&owner, false), "retirement must clear the ready marker");
    let (result, registration) = tokio::join!(launch(first.path(), "wake"), async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        Reopen::register(&window, &owner).unwrap()
    });
    result?;
    assert!(received());
    assert!(!received());
    assert!(!window_owner(&owner, false), "a later registration must start unready");
    drop(registration);
    let (result, ()) = tokio::join!(launch(first.path(), "start"), async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        drop(owner);
    });
    result?;
    assert!(!received(), "shutdown must stop accepting reopen requests");
    Ok(())
}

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
