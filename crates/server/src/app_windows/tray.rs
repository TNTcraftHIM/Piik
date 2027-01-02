//! The Windows shell owns the icon and menus. Tao owns all window and App actions.
use super::Language;
use anyhow::{ensure, Result};
use std::{mem::size_of, sync::OnceLock};
use tao::{platform::windows::WindowExtWindows, window::Window};
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{HWND, LPARAM, POINT, WPARAM},
        UI::{
            Shell::{
                Shell_NotifyIconGetRect, Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE,
                NIF_REALTIME, NIF_SHOWTIP, NIIF_NOSOUND, NIIF_RESPECT_QUIET_TIME, NIN_BALLOONUSERCLICK,
                NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY, NIM_SETFOCUS, NIM_SETVERSION, NINF_KEY,
                NIN_SELECT, NOTIFYICONDATAW, NOTIFYICONDATAW_0, NOTIFYICONIDENTIFIER,
                NOTIFYICON_VERSION_4,
            },
            WindowsAndMessaging::{
                AppendMenuW, ChangeWindowMessageFilterEx, CreatePopupMenu, DeleteMenu, DestroyMenu,
                GetCursorPos, GetSystemMenu, InsertMenuW, ModifyMenuW, PostMessageW,
                RegisterWindowMessageW, SendMessageW, SetForegroundWindow, TrackPopupMenuEx, HICON,
                HMENU, ICON_SMALL, MF_BYCOMMAND, MF_STRING, MSGFLT_ALLOW, SC_CLOSE,
                TPM_BOTTOMALIGN, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_APP, WM_CONTEXTMENU,
                WM_GETICON, WM_NULL, WM_SYSCOMMAND,
            },
        },
    },
};

const CALLBACK: u32 = WM_APP + 0x425;
pub(super) const REOPEN: u32 = WM_APP + 0x426;
const HIDE: u32 = 0x1230;
const OPEN: u32 = 1;
const EXIT: u32 = 2;
const OPEN_IN_BROWSER: u32 = 3;
const RETURN_LAUNCHER: u32 = 4;
const ICON: u32 = 1;
const KEY_SELECT: u32 = NIN_SELECT | NINF_KEY;
static TASKBAR_CREATED: OnceLock<u32> = OnceLock::new();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Event {
    Reopen,
    Hide,
    Open,
    ControlNotice,
    Menu,
    TaskbarCreated,
}

pub(super) fn event(message: u32, wparam: WPARAM, lparam: LPARAM) -> Option<Event> {
    match message {
        REOPEN => Some(Event::Reopen),
        WM_SYSCOMMAND if wparam.0 == HIDE as usize => Some(Event::Hide),
        CALLBACK if (lparam.0 as u32 >> 16) == ICON => match lparam.0 as u32 & 0xffff {
            NIN_SELECT | KEY_SELECT => Some(Event::Open),
            NIN_BALLOONUSERCLICK => Some(Event::ControlNotice),
            WM_CONTEXTMENU => Some(Event::Menu),
            _ => None,
        },
        _ if message != 0 && TASKBAR_CREATED.get() == Some(&message) => Some(Event::TaskbarCreated),
        _ => None,
    }
}

struct Labels {
    hide: PCWSTR,
    open: PCWSTR,
    open_in_browser: PCWSTR,
    exit: PCWSTR,
}

fn labels(language: Language) -> Labels {
    let (hide, open, open_in_browser, exit) = match language {
        Language::En => (w!("Hide to tray"), w!("Open Piik"), w!("Open in browser"), w!("Quit Piik")),
        Language::Zh => (w!("收起到托盘"), w!("打开 Piik"), w!("在浏览器中打开"), w!("退出 Piik")),
        Language::ZhHant => (w!("收起到系統匣"), w!("開啟 Piik"), w!("在瀏覽器中開啟"), w!("結束 Piik")),
        Language::Ja => (w!("トレイにしまう"), w!("Piik を開く"), w!("ブラウザーで開く"), w!("Piik を終了")),
        Language::Ko => (w!("트레이로 숨기기"), w!("Piik 열기"), w!("브라우저에서 열기"), w!("Piik 종료")),
    };
    Labels { hide, open, open_in_browser, exit }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Menu {
    Browser,
    Workspace,
    ErrorPage(u64),
}

impl Menu {
    pub(super) fn workspace(document: u64, error_page: Option<u64>) -> Self {
        if error_page == Some(document) { Self::ErrorPage(document) } else { Self::Workspace }
    }

    pub(super) fn can_return(self, current: Self) -> bool {
        matches!(self, Self::ErrorPage(_)) && self == current
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Choice {
    Open,
    ReturnLauncher,
    OpenInBrowser,
    Exit,
}

fn return_launcher(language: Language) -> PCWSTR {
    match language {
        Language::En => w!("Return to launcher"),
        Language::Zh => w!("返回启动页"),
        Language::ZhHant => w!("返回啟動頁"),
        Language::Ja => w!("起動ページに戻る"),
        Language::Ko => w!("시작 페이지로 돌아가기"),
    }
}

fn switch_to_browser(language: Language) -> PCWSTR {
    match language {
        Language::En => w!("Switch to browser mode (ends calls and shares in this window)"),
        Language::Zh => w!("切换到浏览器模式（会结束此窗口的通话和分享）"),
        Language::ZhHant => w!("切換至瀏覽器模式（會結束此視窗的通話和分享）"),
        Language::Ja => w!("ブラウザーモードに切り替える（このウィンドウの通話と共有が終了します）"),
        Language::Ko => w!("브라우저 모드로 전환 (이 창의 통화 및 공유 종료)"),
    }
}

fn menu_choice(command: u32) -> Option<Choice> {
    match command {
        OPEN => Some(Choice::Open),
        RETURN_LAUNCHER => Some(Choice::ReturnLauncher),
        OPEN_IN_BROWSER => Some(Choice::OpenInBrowser),
        EXIT => Some(Choice::Exit),
        _ => None,
    }
}

fn menu_commands(mode: Menu) -> &'static [u32] {
    match mode {
        Menu::Browser => &[OPEN_IN_BROWSER, EXIT],
        Menu::Workspace => &[OPEN, OPEN_IN_BROWSER, EXIT],
        Menu::ErrorPage(_) => &[OPEN, RETURN_LAUNCHER, OPEN_IN_BROWSER, EXIT],
    }
}

// Modify only the balloon. An empty message withdraws it without changing the tray icon.
fn notice_data(icon: &NOTIFYICONDATAW, text: Option<(&str, &str)>) -> NOTIFYICONDATAW {
    let mut data = NOTIFYICONDATAW {
        cbSize: icon.cbSize,
        hWnd: icon.hWnd,
        uID: icon.uID,
        uFlags: NIF_INFO,
        ..Default::default()
    };
    if let Some((title, message)) = text {
        data.uFlags |= NIF_REALTIME;
        data.dwInfoFlags = NIIF_RESPECT_QUIET_TIME | NIIF_NOSOUND;
        for (target, unit) in data.szInfoTitle.iter_mut().zip(title.encode_utf16()) {
            *target = unit;
        }
        for (target, unit) in data.szInfo.iter_mut().zip(message.encode_utf16()) {
            *target = unit;
        }
    }
    data
}

fn control_notice_data(icon: &NOTIFYICONDATAW, language: Language, show: bool) -> NOTIFYICONDATAW {
    notice_data(icon, show.then(|| match language {
        Language::En => ("Someone requested remote control", "Return to Piik to review the request and choose Allow or Decline."),
        Language::Zh => ("有人请求远程控制", "回到 Piik 查看请求，选择允许或拒绝。"),
        Language::ZhHant => ("有人請求遠端控制", "回到 Piik 查看請求，選擇允許或拒絕。"),
        Language::Ja => ("リモート操作のリクエストが届きました", "Piik に戻ってリクエストを確認し、許可または拒否を選んでください。"),
        Language::Ko => ("원격 제어 요청이 도착했어요", "Piik으로 돌아가 요청을 확인하고 허용 또는 거절을 선택하세요."),
    }))
}

fn browser_failure_notice(icon: &NOTIFYICONDATAW, language: Language, port: u16) -> NOTIFYICONDATAW {
    let message = match language {
        Language::En => "Couldn’t open the browser. Open this address on this computer.",
        Language::Zh => "无法打开浏览器。请在这台电脑上打开下方地址。",
        Language::ZhHant => "無法開啟瀏覽器。請在這台電腦上開啟下方網址。",
        Language::Ja => "ブラウザーを開けませんでした。このパソコンで次のアドレスを開いてください。",
        Language::Ko => "브라우저를 열 수 없어요. 이 컴퓨터에서 아래 주소를 열어 주세요.",
    };
    notice_data(icon, Some(("Piik", &format!("{message}\n{}", crate::app::launcher_address(port)))))
}

pub(super) struct Tray {
    data: NOTIFYICONDATAW,
    system_menu: HMENU,
}

impl Tray {
    pub(super) fn install(window: &Window, language: Language) -> Result<Self> {
        let hwnd = HWND(window.hwnd() as _);
        let taskbar_created = *TASKBAR_CREATED
            .get_or_init(|| unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) });
        ensure!(
            taskbar_created != 0,
            "register Windows taskbar recovery message"
        );

        // Tao keeps the main window's small application icon alive.
        let icon =
            unsafe { SendMessageW(hwnd, WM_GETICON, Some(WPARAM(ICON_SMALL as usize)), None) };
        ensure!(icon.0 != 0, "read Piik window icon");
        let system_menu = unsafe { GetSystemMenu(hwnd, false) };
        ensure!(!system_menu.is_invalid(), "read Piik window system menu");

        let mut data = NOTIFYICONDATAW {
            cbSize: size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: hwnd,
            uID: ICON,
            uFlags: NIF_ICON | NIF_MESSAGE | NIF_SHOWTIP | NIF_TIP,
            uCallbackMessage: CALLBACK,
            hIcon: HICON(icon.0 as _),
            Anonymous: NOTIFYICONDATAW_0 {
                uVersion: NOTIFYICON_VERSION_4,
            },
            ..Default::default()
        };
        for (target, unit) in data.szTip.iter_mut().zip(super::APP_NAME.encode_utf16()) {
            *target = unit;
        }

        let tray = Self { data, system_menu };
        // Explorer's broadcast also needs to reach a Piik run elevated by the user.
        let _ = unsafe { ChangeWindowMessageFilterEx(hwnd, taskbar_created, MSGFLT_ALLOW, None) };
        tray.register()?;
        unsafe {
            InsertMenuW(
                system_menu,
                SC_CLOSE,
                MF_BYCOMMAND | MF_STRING,
                HIDE as usize,
                labels(language).hide,
            )?;
        }
        Ok(tray)
    }

    fn register(&self) -> Result<()> {
        unsafe {
            ensure!(
                Shell_NotifyIconW(NIM_ADD, &self.data).as_bool(),
                "register Piik tray icon"
            );
            ensure!(
                Shell_NotifyIconW(NIM_SETVERSION, &self.data).as_bool(),
                "enable keyboard access to Piik tray icon"
            );
        }
        Ok(())
    }

    pub(super) fn control_notice(&self, language: Language, show: bool) -> bool {
        let data = control_notice_data(&self.data, language, show);
        unsafe { Shell_NotifyIconW(NIM_MODIFY, &data).as_bool() }
    }

    pub(super) fn browser_failed(&self, language: Language, port: u16) {
        let data = browser_failure_notice(&self.data, language, port);
        unsafe { let _ = Shell_NotifyIconW(NIM_MODIFY, &data); }
    }

    pub(super) fn quit_failed(&self, language: Language) {
        let message = match language {
            Language::En => "Couldn’t confirm quitting. Piik is still running. Try Quit again from the tray.",
            Language::Zh => "无法确认退出，Piik 仍在运行。请从托盘重试退出。",
            Language::ZhHant => "無法確認結束，Piik 仍在執行。請從系統匣再試一次。",
            Language::Ja => "終了を確認できなかったため、Piik は実行中です。トレイからもう一度終了してください。",
            Language::Ko => "종료를 확인하지 못해 Piik이 계속 실행 중이에요. 트레이에서 다시 종료해 주세요.",
        };
        let data = notice_data(&self.data, Some(("Piik", message)));
        unsafe { let _ = Shell_NotifyIconW(NIM_MODIFY, &data); }
    }

    pub(super) fn can_hide(&self) -> bool {
        // The Shell can disappear between startup and the user's hide command.
        unsafe { Shell_NotifyIconW(NIM_MODIFY, &self.data).as_bool() }
    }

    pub(super) fn restore(&self) -> Result<()> {
        // A queued broadcast may arrive after the icon was already registered.
        if !self.can_hide() {
            self.register()?;
        }
        Ok(())
    }

    pub(super) fn set_language(&self, language: Language) {
        let _ = unsafe {
            ModifyMenuW(
                self.system_menu,
                HIDE,
                MF_BYCOMMAND | MF_STRING,
                HIDE as usize,
                labels(language).hide,
            )
        };
    }

    pub(super) fn menu(&self, language: Language, mode: Menu) -> Result<Option<Choice>> {
        let hwnd = self.data.hWnd;
        let identifier = NOTIFYICONIDENTIFIER {
            cbSize: size_of::<NOTIFYICONIDENTIFIER>() as u32,
            hWnd: hwnd,
            uID: ICON,
            ..Default::default()
        };
        let labels = labels(language);
        let choice = unsafe {
            let point = match Shell_NotifyIconGetRect(&identifier) {
                Ok(rect) => POINT {
                    x: rect.left,
                    y: rect.top,
                },
                Err(_) => {
                    let mut point = POINT::default();
                    GetCursorPos(&mut point)?;
                    point
                }
            };
            let menu = CreatePopupMenu()?;
            let result = menu_commands(mode).iter().try_for_each(|&command| {
                let label = match command {
                    OPEN => labels.open,
                    RETURN_LAUNCHER => return_launcher(language),
                    OPEN_IN_BROWSER if mode != Menu::Browser => switch_to_browser(language),
                    OPEN_IN_BROWSER => labels.open_in_browser,
                    EXIT => labels.exit,
                    _ => unreachable!(),
                };
                AppendMenuW(menu, MF_STRING, command as usize, label)
            });
            let choice = result.map(|_| {
                let _ = SetForegroundWindow(hwnd);
                let flags = TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_BOTTOMALIGN;
                let selected = TrackPopupMenuEx(menu, flags.0, point.x, point.y, hwnd, None).0;
                // The owner needs a posted message after tracking a notification-area menu.
                let _ = PostMessageW(Some(hwnd), WM_NULL, WPARAM(0), LPARAM(0));
                selected as u32
            });
            let _ = DestroyMenu(menu);
            choice?
        };
        let choice = menu_choice(choice);
        if choice.is_none() {
            let _ = unsafe { Shell_NotifyIconW(NIM_SETFOCUS, &self.data) };
        }
        Ok(choice)
    }
}

impl Drop for Tray {
    fn drop(&mut self) {
        unsafe {
            let _ = Shell_NotifyIconW(NIM_DELETE, &self.data);
            let _ = DeleteMenu(self.system_menu, HIDE, MF_BYCOMMAND);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_failure_shows_the_plain_launcher_in_every_language() {
        for language in [Language::En, Language::Zh, Language::ZhHant, Language::Ja, Language::Ko] {
            let data = browser_failure_notice(&NOTIFYICONDATAW::default(), language, 65535);
            let message = String::from_utf16(&data.szInfo).unwrap();
            let (hint, address) = message.trim_end_matches('\0').split_once('\n').unwrap();
            assert!(!hint.is_empty());
            assert_eq!(address, "http://127.0.0.1:65535/app");
        }
    }

    #[test]
    fn control_notice_is_localized_silent_and_withdrawn_without_modifying_the_icon() {
        let icon = NOTIFYICONDATAW {
            cbSize: size_of::<NOTIFYICONDATAW>() as u32,
            uID: ICON,
            uFlags: NIF_ICON | NIF_TIP,
            ..Default::default()
        };
        for language in [Language::En, Language::Zh, Language::ZhHant, Language::Ja, Language::Ko] {
            let notice = control_notice_data(&icon, language, true);
            assert_eq!(notice.uID, ICON);
            assert_eq!(notice.uFlags, NIF_INFO | NIF_REALTIME);
            assert_eq!(notice.dwInfoFlags, NIIF_RESPECT_QUIET_TIME | NIIF_NOSOUND);
            assert_ne!(notice.szInfoTitle[0], 0);
            assert_eq!(notice.szInfoTitle[63], 0);
            assert_eq!(notice.szInfo[255], 0);
            assert!(String::from_utf16(&notice.szInfo).unwrap().contains("Piik"));
        }
        let clear = control_notice_data(&icon, Language::En, false);
        assert_eq!(clear.uFlags, NIF_INFO);
        assert_eq!(clear.szInfo[0], 0);
        assert_eq!(clear.szInfoTitle[0], 0);
    }

    #[test]
    fn shell_notifications_map_only_the_piik_icon_and_explicit_system_command() {
        let notification = |icon, message| LPARAM(((icon << 16) | message) as isize);
        assert_eq!(
            event(CALLBACK, WPARAM(0), notification(ICON, NIN_BALLOONUSERCLICK)),
            Some(Event::ControlNotice)
        );
        assert_eq!(event(CALLBACK, WPARAM(0), notification(ICON + 1, NIN_BALLOONUSERCLICK)), None);
        for message in [NIN_SELECT, KEY_SELECT] {
            assert_eq!(
                event(CALLBACK, WPARAM(0), notification(ICON, message)),
                Some(Event::Open)
            );
        }
        assert_eq!(
            event(CALLBACK, WPARAM(0), notification(ICON, WM_CONTEXTMENU)),
            Some(Event::Menu)
        );
        assert_eq!(
            event(CALLBACK, WPARAM(0), notification(ICON + 1, NIN_SELECT)),
            None
        );
        assert_eq!(
            event(WM_SYSCOMMAND, WPARAM(HIDE as usize), LPARAM(0)),
            Some(Event::Hide)
        );
        assert_eq!(
            event(WM_SYSCOMMAND, WPARAM(SC_CLOSE as usize), LPARAM(0)),
            None
        );
        assert_eq!(event(REOPEN, WPARAM(0), LPARAM(0)), Some(Event::Reopen));
        assert_eq!(event(WM_NULL, WPARAM(0), LPARAM(0)), None);
    }

    #[test]
    fn only_the_same_error_document_can_return_from_the_tray() {
        let menu = Menu::workspace(42, Some(42));
        assert_eq!(Menu::workspace(43, Some(42)), Menu::Workspace);
        assert_eq!(Menu::workspace(43, None), Menu::Workspace);
        assert!(menu.can_return(menu));
        assert!(!menu.can_return(Menu::ErrorPage(43)));
        assert!(!menu.can_return(Menu::Workspace));
        assert!(!Menu::Workspace.can_return(Menu::Workspace));
        assert!(!Menu::Browser.can_return(Menu::Browser));
    }

    #[test]
    fn tray_menu_maps_open_browser_and_exit_choices_with_localized_labels() {
        assert_eq!(menu_commands(Menu::Workspace), &[OPEN, OPEN_IN_BROWSER, EXIT]);
        assert_eq!(menu_commands(Menu::Browser), &[OPEN_IN_BROWSER, EXIT]);
        assert_eq!(menu_commands(Menu::ErrorPage(1)), &[OPEN, RETURN_LAUNCHER, OPEN_IN_BROWSER, EXIT]);
        assert_eq!(menu_choice(RETURN_LAUNCHER), Some(Choice::ReturnLauncher));
        assert_eq!(menu_choice(OPEN), Some(Choice::Open));
        assert_eq!(menu_choice(OPEN_IN_BROWSER), Some(Choice::OpenInBrowser));
        assert_eq!(menu_choice(EXIT), Some(Choice::Exit));
        assert_eq!(menu_choice(0), None);
        assert_eq!(menu_choice(99), None);

        for language in [Language::En, Language::Zh, Language::ZhHant, Language::Ja, Language::Ko] {
            let localized = labels(language);
            let text = unsafe { localized.open_in_browser.to_string() }.unwrap();
            let switch = unsafe { switch_to_browser(language).to_string() }.unwrap();
            let (action, warning) = match language {
                Language::En => ("Open in browser", "Switch to browser mode (ends calls and shares in this window)"),
                Language::Zh => ("在浏览器中打开", "切换到浏览器模式（会结束此窗口的通话和分享）"),
                Language::ZhHant => ("在瀏覽器中開啟", "切換至瀏覽器模式（會結束此視窗的通話和分享）"),
                Language::Ja => ("ブラウザーで開く", "ブラウザーモードに切り替える（このウィンドウの通話と共有が終了します）"),
                Language::Ko => ("브라우저에서 열기", "브라우저 모드로 전환 (이 창의 통화 및 공유 종료)"),
            };
            assert_eq!(text, action);
            assert_eq!(switch, warning);
        }
    }
}
