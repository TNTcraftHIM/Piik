use super::{Confirmation, Uuid};
use crate::app_windows::{
    caption, download, permission, Language, MainWindow, PendingPermissions, Prompt,
    ServiceEvent, Theme, WindowAction, APP_ICON, CONTROLS,
};
use std::{mem::size_of, rc::Rc, thread, time::{Duration, Instant}};
use tao::{
    event::{Event, WindowEvent}, event_loop::{ControlFlow, EventLoopBuilder},
    platform::{run_return::EventLoopExtRunReturn, windows::{EventLoopBuilderExtWindows, WindowExtWindows}},
};
use windows::Win32::{
    Foundation::{HWND, RECT, WPARAM, LPARAM},
    UI::{Input::KeyboardAndMouse::{
        IsWindowEnabled, SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEINPUT,
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    }, WindowsAndMessaging::*},
};

// TrackPopupMenuEx runs a nested Windows loop. Read the actual displayed HMENU
// from another thread, then click the item in its screen-coordinate rectangle.
fn choose(owner: HWND, disabled: &[u32], command: u32, open: impl FnOnce()) {
    let raw = owner.0 as usize;
    thread::scope(|scope| {
        let driver = scope.spawn(move || unsafe {
            let hwnd = HWND(raw as _);
            let ui_thread = GetWindowThreadProcessId(hwnd, None);
            let deadline = Instant::now() + Duration::from_secs(5);
            let result = std::panic::catch_unwind(|| loop {
                assert!(Instant::now() < deadline, "system menu did not appear for {command:#x}");
                let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
                GetGUIThreadInfo(ui_thread, &mut info).unwrap();
                let menu = GetSystemMenu(hwnd, false);
                if info.hwndMenuOwner == hwnd && info.flags.contains(GUI_INMENUMODE) {
                    let position = (0..GetMenuItemCount(Some(menu)))
                        .find(|&i| GetMenuItemID(menu, i) == command).expect("missing menu item");
                    let mut rect = RECT::default();
                    if GetMenuItemRect(None, menu, position as u32, &mut rect).is_ok()
                        && rect.right > rect.left && rect.bottom > rect.top {
                        for id in [SC_RESTORE, SC_MOVE, SC_SIZE, SC_MINIMIZE, SC_MAXIMIZE, SC_CLOSE] {
                            let state = GetMenuState(menu, id, MF_BYCOMMAND);
                            assert_ne!(state, u32::MAX, "missing system command {id:#x}");
                            assert_eq!(state & (MF_DISABLED | MF_GRAYED).0 != 0, disabled.contains(&id), "system command {id:#x}");
                        }
                        SetCursorPos((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2).unwrap();
                        let inputs = [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP].map(|flags| INPUT {
                            r#type: INPUT_MOUSE,
                            Anonymous: INPUT_0 { mi: MOUSEINPUT { dwFlags: flags, ..Default::default() } },
                        });
                        assert_eq!(SendInput(&inputs, size_of::<INPUT>() as i32), 2);
                        return;
                    }
                }
                thread::sleep(Duration::from_millis(10));
            });
            if result.is_err() {
                let _ = PostMessageW(Some(hwnd), WM_CANCELMODE, WPARAM(0), LPARAM(0));
            }
            result
        });
        open();
        if let Err(error) = driver.join().unwrap() { std::panic::resume_unwind(error); }
    });
}

#[test]
#[ignore = "opens native menus and clicks them on an isolated interactive Windows desktop"]
fn native_system_menu_targets_main_and_permission() {
    assert_eq!(std::env::var("PIIK_ISOLATED_WINDOWS_DESKTOP").as_deref(), Ok("1"));
    let profile = tempfile::tempdir().unwrap();
    let mut context = wry::WebContext::new(Some(profile.path().into()));
    let mut events = EventLoopBuilder::<ServiceEvent>::with_user_event().with_any_thread(true).build();
    APP_ICON.with(|icon| *icon.borrow_mut() = Some(tao::window::Icon::from_rgba(vec![0; 4], 1, 1).unwrap()));
    let pending: PendingPermissions = Rc::default();
    let main = MainWindow::new(&events, events.create_proxy(), &mut context,
        Rc::new(download::ReceiptBook::new(profile.path().join("receipts"))),
        pending.clone(), Rc::default(), &serde_json::from_str(CONTROLS).unwrap()).unwrap();
    main.window.set_visible(true);
    main.window.set_focus();
    let owner = HWND(main.window.hwnd() as _);

    for (command, disabled, maximized) in [
        (SC_MAXIMIZE, &[SC_RESTORE][..], true),
        (SC_RESTORE, &[SC_MOVE, SC_SIZE, SC_MAXIMIZE][..], false),
    ] {
        choose(owner, disabled, command, || caption::apply(&main.window, &WindowAction::SystemMenu));
        let deadline = Instant::now() + Duration::from_secs(4);
        events.run_return(|_, _, flow| {
            *flow = if unsafe { IsZoomed(owner).as_bool() } == maximized || Instant::now() >= deadline {
                ControlFlow::Exit
            } else { ControlFlow::WaitUntil(deadline) };
        });
        assert_eq!(unsafe { IsZoomed(owner).as_bool() }, maximized);
    }

    let request = permission::Action::Reveal(Confirmation {
        receipt: Uuid::nil(), id: Uuid::nil(), origin: "http://localhost".into(),
        generation: 0, filename: "fixture.txt".into(),
    });
    let mut prompt = Some(Prompt::new(&events, events.create_proxy(), &mut context, request,
        main.window.clone(), &Theme::Light, Language::En).unwrap());
    let dialog = prompt.as_ref().unwrap();
    dialog.show();
    let prompt_id = dialog.id();
    let popup = unsafe { GetWindow(owner, GW_ENABLEDPOPUP).unwrap() };
    assert_ne!(popup, owner);
    assert_eq!(unsafe { GetWindow(popup, GW_OWNER).unwrap() }, owner);
    assert!(!unsafe { IsWindowEnabled(owner).as_bool() });
    choose(popup, &[SC_RESTORE, SC_SIZE, SC_MINIMIZE, SC_MAXIMIZE], SC_CLOSE,
        || dialog.window_action(&WindowAction::SystemMenu));

    let deadline = Instant::now() + Duration::from_secs(4);
    events.run_return(|event, _, flow| {
        if let Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } = event {
            assert_eq!(window_id, prompt_id);
            prompt.take().unwrap().answer(false, Some(&main), &pending);
        }
        *flow = if prompt.is_none() || Instant::now() >= deadline { ControlFlow::Exit }
            else { ControlFlow::WaitUntil(deadline) };
    });
    assert!(prompt.is_none(), "no close request for the permission window");
    assert!(unsafe { IsWindowEnabled(owner).as_bool() });
    assert!(!unsafe { IsZoomed(owner).as_bool() });
}

fn permission_caption_contact(kind: &str) {
    assert_eq!(std::env::var("PIIK_ISOLATED_WINDOWS_DESKTOP").as_deref(), Ok("1"));
    let probe = std::env::var_os("PIIK_CONTACT_PROBE").unwrap();
    let profile = tempfile::tempdir().unwrap();
    let mut context = wry::WebContext::new(Some(profile.path().into()));
    let mut events = EventLoopBuilder::<ServiceEvent>::with_user_event().with_any_thread(true).build();
    APP_ICON.with(|icon| *icon.borrow_mut() = Some(tao::window::Icon::from_rgba(vec![0; 4], 1, 1).unwrap()));
    let owner = Rc::new(tao::window::WindowBuilder::new().build(&events).unwrap());
    let request = permission::Action::Reveal(Confirmation {
        receipt: Uuid::nil(), id: Uuid::nil(), origin: "http://localhost".into(),
        generation: 0, filename: "fixture.txt".into(),
    });
    let prompt = Prompt::new(&events, events.create_proxy(), &mut context, request,
        owner.clone(), &Theme::Light, Language::En).unwrap();
    let mut ready = false;
    let mut child: Option<std::process::Child> = None;
    let mut status = None;
    let mut drags = 0;
    let deadline = Instant::now() + Duration::from_secs(15);
    events.run_return(|event, _, flow| {
        match event {
            Event::UserEvent(ServiceEvent::PermissionReady(id)) if id == prompt.id() => {
                prompt.show();
                ready = true;
            }
            Event::UserEvent(ServiceEvent::Caption(id, action @ WindowAction::Drag)) if id == prompt.id() => {
                drags += 1;
                prompt.window_action(&action);
            }
            _ => {}
        }
        if ready && child.is_none() {
            let hwnd = unsafe { GetWindow(HWND(owner.hwnd() as _), GW_ENABLEDPOPUP).unwrap() };
            let mut rect = RECT::default();
            unsafe { GetWindowRect(hwnd, &mut rect).unwrap() };
            let x = (rect.left + rect.right) / 2;
            let y = rect.top + (20.0 * owner.scale_factor()) as i32;
            child = Some(std::process::Command::new(&probe)
                .args([format!("{}", hwnd.0 as usize), x.to_string(), y.to_string(), kind.into()])
                .spawn().unwrap());
        }
        if let Some(child) = &mut child { status = child.try_wait().unwrap(); }
        *flow = if status.is_some() || Instant::now() >= deadline { ControlFlow::Exit }
            else { ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(20)) };
    });
    if status.is_none() {
        if let Some(mut child) = child { let _ = child.kill(); let _ = child.wait(); }
    }
    assert_eq!(drags, 1, "{kind} prompt drag IPC count");
    assert!(status.is_some_and(|s| s.success()), "{kind} probe {status:?}");
}

#[test]
#[ignore = "injects touch on an isolated interactive Windows desktop"]
fn native_permission_caption_touch() {
    permission_caption_contact("touch");
}

#[test]
#[ignore = "injects pen on an isolated interactive Windows desktop"]
fn native_permission_caption_pen() {
    permission_caption_contact("pen");
}
