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
                Shell_NotifyIconGetRect, Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_SHOWTIP,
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
const HIDE: u32 = 0x1230;
const OPEN: u32 = 1;
const EXIT: u32 = 2;
const OPEN_IN_BROWSER: u32 = 3;
const ICON: u32 = 1;
const KEY_SELECT: u32 = NIN_SELECT | NINF_KEY;
static TASKBAR_CREATED: OnceLock<u32> = OnceLock::new();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Event {
    Hide,
    Open,
    Menu,
    TaskbarCreated,
}

pub(super) fn event(message: u32, wparam: WPARAM, lparam: LPARAM) -> Option<Event> {
    match message {
        WM_SYSCOMMAND if wparam.0 == HIDE as usize => Some(Event::Hide),
        CALLBACK if (lparam.0 as u32 >> 16) == ICON => match lparam.0 as u32 & 0xffff {
            NIN_SELECT | KEY_SELECT => Some(Event::Open),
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
pub(super) enum Choice {
    Open,
    OpenInBrowser,
    Exit,
}

fn menu_choice(command: u32) -> Option<Choice> {
    match command {
        OPEN => Some(Choice::Open),
        OPEN_IN_BROWSER => Some(Choice::OpenInBrowser),
        EXIT => Some(Choice::Exit),
        _ => None,
    }
}

fn menu_commands(has_workspace: bool) -> &'static [u32] {
    if has_workspace { &[OPEN, OPEN_IN_BROWSER, EXIT] } else { &[OPEN_IN_BROWSER, EXIT] }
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

    pub(super) fn menu(&self, language: Language, has_workspace: bool) -> Result<Option<Choice>> {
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
            let result = menu_commands(has_workspace).iter().try_for_each(|&command| {
                let label = match command {
                    OPEN => labels.open,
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
    fn shell_notifications_map_only_the_piik_icon_and_explicit_system_command() {
        let notification = |icon, message| LPARAM(((icon << 16) | message) as isize);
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
        assert_eq!(event(WM_NULL, WPARAM(0), LPARAM(0)), None);
    }

    #[test]
    fn tray_menu_maps_open_browser_and_exit_choices_with_localized_labels() {
        assert_eq!(menu_commands(true), &[OPEN, OPEN_IN_BROWSER, EXIT]);
        assert_eq!(menu_commands(false), &[OPEN_IN_BROWSER, EXIT]);
        assert_eq!(menu_choice(OPEN), Some(Choice::Open));
        assert_eq!(menu_choice(OPEN_IN_BROWSER), Some(Choice::OpenInBrowser));
        assert_eq!(menu_choice(EXIT), Some(Choice::Exit));
        assert_eq!(menu_choice(0), None);
        assert_eq!(menu_choice(99), None);

        for language in [Language::En, Language::Zh, Language::ZhHant, Language::Ja, Language::Ko] {
            let localized = labels(language);
            let text = unsafe { localized.open_in_browser.to_string() }.unwrap();
            assert!(!text.trim().is_empty());
        }
    }
}
