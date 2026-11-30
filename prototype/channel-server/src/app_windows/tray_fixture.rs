use super::*;
use crate::app_windows::{run, Config, MainWindow, APP_ICON};
use std::{
    cell::Cell, io::{Read, Write}, net::{TcpListener,TcpStream}, sync::mpsc, thread,
    time::{Duration,Instant},
};
use windows::Win32::{
    Foundation::RECT, Graphics::Gdi::ClientToScreen,
    UI::Input::KeyboardAndMouse::{SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEINPUT, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP},
    UI::WindowsAndMessaging::*,
};

const MENU_SCRIPT: &str = "window.ipc.postMessage(JSON.stringify({kind:'header',slot:[36,24]}));window.ipc.postMessage(JSON.stringify({kind:'systemmenu'}))";
// A whole-document link stays clickable in the scriptless middle page.
fn document(next: &str, script: &str) -> String {
    format!("<!doctype html><title>Caption fixture</title><a style='position:fixed;inset:0;display:block' href='{next}'>Next</a>{script}")
}

fn config(dir: &std::path::Path) -> Config {
    std::fs::create_dir(dir.join("assets")).unwrap();
    std::fs::write(dir.join("index.html"), document("/plain.html","<script src='/assets/menu.js'></script>")).unwrap();
    std::fs::write(dir.join("plain.html"), document("/reported.html","")).unwrap();
    std::fs::write(dir.join("reported.html"), "<!doctype html><title>Final</title><script src='/assets/reported.js'></script>").unwrap();
    std::fs::write(dir.join("assets/reported.js"), "window.ipc.postMessage(JSON.stringify({kind:'header',slot:[72,40]}))").unwrap();
    std::fs::write(dir.join("assets/menu.js"), MENU_SCRIPT).unwrap();
    Config { data_root: dir.join("data"), assets: dir.into(), open_browser: false,
        terminal_notice: None, page_player: None, website_permission_reset: None, window_navigation: None,
        cloudflared: Default::default(), ice_servers: vec![], update: Default::default() }
}

thread_local! { static INSTALLED: Cell<Option<mpsc::Sender<(usize,usize,f64)>>> = const { Cell::new(None) }; }
pub(in crate::app_windows) fn installed(main: &MainWindow) {
    use wry::WebViewExtWindows;
    if let Some(sender) = INSTALLED.take() {
        sender.send((main.window.hwnd() as usize,main.caption.view.hwnd().0 as usize,main.window.scale_factor())).unwrap();
    }
}
fn until<T>(label: &str, mut check: impl FnMut()->Option<T>) -> T {
    let deadline=Instant::now()+Duration::from_secs(8);
    loop {
        if let Some(value)=check() { return value }
        assert!(Instant::now()<deadline,"Timeout: {label}");
        thread::sleep(Duration::from_millis(20));
    }
}

unsafe fn verify_caption_documents(hwnd: HWND, caption: HWND, scale: f64) {
    let client = || unsafe {
        let mut rect = RECT::default();
        GetClientRect(hwnd, &mut rect).unwrap();
        rect
    };
    let origin = || unsafe {
        let mut point = POINT::default();
        assert!(ClientToScreen(hwnd, &mut point).as_bool());
        point
    };
    let bounds = || unsafe {
        let mut rect = RECT::default();
        GetWindowRect(caption, &mut rect).unwrap();
        let point = origin();
        (rect.left-point.x, rect.top-point.y, rect.right-point.x)
    };
    let click_next = || unsafe {
        let rect = client();
        let corner = origin();
        let p = POINT { x: corner.x + rect.right/2, y: corner.y + rect.bottom/2 };
        let target = WindowFromPoint(p);
        assert!(IsChild(hwnd,target).as_bool());
        assert_ne!(target,caption);
        assert!(!IsChild(caption,target).as_bool());
        SetCursorPos(p.x,p.y).unwrap();
        let clicks = [MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP].map(|dwFlags| INPUT {
            r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT {dwFlags,..Default::default()} }
        });
        assert_eq!(SendInput(&clicks,size_of::<INPUT>() as i32),2);
    };
    let slot = |x: f64,y: f64| {
        let (left,top,_)=bounds();
        (left-(x*scale).round() as i32).abs()<=1 && (top-(y*scale).round() as i32).abs()<=1
    };
    let right_edge = || {
        let (_,top,right)=bounds();
        top==0 && (client().right-right).abs()<=1
    };
    until("first document reported caption position",||slot(36.,24.).then_some(()));
    click_next();
    until("scriptless document defaults to top right",||right_edge().then_some(()));
    let width = client().right;
    let mut outer = RECT::default();
    unsafe {
        GetWindowRect(hwnd,&mut outer).unwrap();
        SetWindowPos(hwnd,None,0,0,outer.right-outer.left+43,outer.bottom-outer.top,
            SWP_NOMOVE|SWP_NOZORDER|SWP_NOACTIVATE).unwrap();
    }
    until("scriptless document stays right-aligned after resize",||
        (client().right!=width && right_edge()).then_some(()));
    click_next();
    until("next document supplied its own caption slot",||slot(72.,40.).then_some(()));
}

// Inspect the menu shown by the fixture UI thread and click its actual labelled row.
unsafe fn choose(hwnd: HWND, command: u32, label: &str) {
    let mut pid=0;
    let tid=unsafe { GetWindowThreadProcessId(hwnd,Some(&mut pid)) };
    assert_eq!(pid,std::process::id());
    until(label,|| unsafe {
        let mut info=GUITHREADINFO {cbSize:size_of::<GUITHREADINFO>() as u32,..Default::default()};
        GetGUIThreadInfo(tid,&mut info).ok()?;
        if info.hwndMenuOwner!=hwnd || !info.flags.contains(GUI_INMENUMODE) { return None; }
        let mut after=None;
        while let Ok(popup)=FindWindowExW(None,after,w!("#32768"),PCWSTR::null()) {
            after=Some(popup);
            if GetWindowThreadProcessId(popup,None)!=tid { continue; }
            let menu=HMENU(SendMessageW(popup,MN_GETHMENU,None,None).0 as _);
            if menu.is_invalid() { continue; }
            let mut name=[0;80];
            let len=GetMenuStringW(menu,command,Some(&mut name),MF_BYCOMMAND);
            if len<=0 || String::from_utf16_lossy(&name[..len as usize])!=label {continue;}
            let pos=(0..GetMenuItemCount(Some(menu))).find(|&i|GetMenuItemID(menu,i)==command)?;
            let mut rect=Default::default();
            GetMenuItemRect(None,menu,pos as u32,&mut rect).ok()?;
            let point=POINT{x:(rect.left+rect.right)/2,y:(rect.top+rect.bottom)/2};
            if WindowFromPoint(point)!=popup { continue; }
            SetCursorPos(point.x,point.y).ok()?;
            let clicks=[MOUSEEVENTF_LEFTDOWN,MOUSEEVENTF_LEFTUP].map(|dwFlags| INPUT {
                r#type:INPUT_MOUSE,Anonymous:INPUT_0{mi:MOUSEINPUT{dwFlags,..Default::default()}}
            });
            assert_eq!(SendInput(&clicks,size_of::<INPUT>() as i32),2);
            return Some(());
        }
        None
    });
}

#[test]
#[ignore="uses the notification area and two menus on a disposable Windows runner"]
fn native_tray_hide_open_and_restore() {
    assert_eq!(std::env::var("PIIK_ISOLATED_WINDOWS_DESKTOP").as_deref(),Ok("1"));
    let dir=tempfile::tempdir().unwrap();
    APP_ICON.with(|icon| *icon.borrow_mut()=Some(tao::window::Icon::from_rgba(vec![255;16],2,2).unwrap()));
    let socket=TcpListener::bind(("127.0.0.1",0)).unwrap();
    let address=socket.local_addr().unwrap();
    drop(socket);
    let (tx,rx)=mpsc::channel();
    INSTALLED.set(Some(tx));
    let driver=thread::spawn(move || {
        let (raw,child,scale)=rx.recv_timeout(Duration::from_secs(40)).unwrap();
        let hwnd=HWND(raw as _);
        let result=std::panic::catch_unwind(|| unsafe {
            let id=NOTIFYICONIDENTIFIER{cbSize:size_of::<NOTIFYICONIDENTIFIER>() as u32,hWnd:hwnd,uID:ICON,..Default::default()};
            until("Shell registered the icon",||Shell_NotifyIconGetRect(&id).ok());
            assert!(IsWindowVisible(hwnd).as_bool());
            choose(hwnd,HIDE,"Hide to tray");
            until("main window hidden",||(!IsWindowVisible(hwnd).as_bool()).then_some(()));
            let mut client=TcpStream::connect_timeout(&address,Duration::from_secs(3)).unwrap();
            client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            write!(client,"GET /connect-discovery HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n").unwrap();
            let mut reply=String::new();client.read_to_string(&mut reply).unwrap();
            assert!(reply.starts_with("HTTP/1.1 200") && reply.contains(&format!("http://{address}/client")));
            // Enter through the Shell callback on the real HWND, then choose the displayed menu row.
            PostMessageW(Some(hwnd),CALLBACK,WPARAM(0),LPARAM(((ICON<<16)|WM_CONTEXTMENU) as isize)).unwrap();
            choose(hwnd,OPEN,"Open Piik");
            until("original window visible",||IsWindowVisible(hwnd).as_bool().then_some(()));
            let icon=NOTIFYICONDATAW{cbSize:size_of::<NOTIFYICONDATAW>() as u32,hWnd:hwnd,uID:ICON,..Default::default()};
            assert!(Shell_NotifyIconW(NIM_DELETE,&icon).as_bool());
            until("fixture icon removed",||Shell_NotifyIconGetRect(&id).is_err().then_some(()));
            let message=RegisterWindowMessageW(w!("TaskbarCreated"));
            assert_ne!(message,0);
            PostMessageW(Some(hwnd),message,WPARAM(0),LPARAM(0)).unwrap();
            until("fixture icon re-registered",||Shell_NotifyIconGetRect(&id).ok());
            // A failed hide retires the Tray and drops its menu item. Observe that
            // transition before sending the single recovery broadcast to this HWND.
            let menu = GetSystemMenu(hwnd,false);
            assert_ne!(GetMenuState(menu,HIDE,MF_BYCOMMAND),u32::MAX);
            assert!(Shell_NotifyIconW(NIM_DELETE,&icon).as_bool());
            until("icon absent before failed hide",||Shell_NotifyIconGetRect(&id).is_err().then_some(()));
            PostMessageW(Some(hwnd),WM_SYSCOMMAND,WPARAM(HIDE as usize),LPARAM(0)).unwrap();
            until("failed hide retired tray menu",||(GetMenuState(menu,HIDE,MF_BYCOMMAND)==u32::MAX).then_some(()));
            assert!(IsWindowVisible(hwnd).as_bool());
            PostMessageW(Some(hwnd),message,WPARAM(0),LPARAM(0)).unwrap();
            until("empty tray owner reinstalled icon and menu",|| {
                (Shell_NotifyIconGetRect(&id).is_ok() && GetMenuState(menu,HIDE,MF_BYCOMMAND)!=u32::MAX).then_some(())
            });
            assert!(IsWindowVisible(hwnd).as_bool());
            verify_caption_documents(hwnd, HWND(child as _), scale);
        });
        unsafe {
            let _=PostMessageW(Some(hwnd),WM_CANCELMODE,WPARAM(0),LPARAM(0));
            PostMessageW(Some(hwnd),WM_CLOSE,WPARAM(0),LPARAM(0)).unwrap();
        }
        result
    });
    let result=run(config(dir.path()),Some(address.port()));
    if let Err(failure)=driver.join().unwrap(){std::panic::resume_unwind(failure)}
    result.unwrap();
}
