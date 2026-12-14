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
const BOOKMARKS: u32 = 3;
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
    bookmarks: PCWSTR,
    exit: PCWSTR,
}

fn labels(language: Language) -> Labels {
    let (hide, open, bookmarks, exit) = match language {
        Language::En => (w!("Hide to tray"), w!("Open Piik"), w!("My channels"), w!("Quit Piik")),
        Language::Zh => (w!("收起到托盘"), w!("打开 Piik"), w!("我的频道"), w!("退出 Piik")),
        Language::ZhHant => (w!("收起到系統匣"), w!("開啟 Piik"), w!("我的頻道"), w!("結束 Piik")),
        Language::Ja => (w!("トレイにしまう"), w!("Piik を開く"), w!("マイチャンネル"), w!("Piik を終了")),
        Language::Ko => (w!("트레이로 숨기기"), w!("Piik 열기"), w!("내 채널 목록"), w!("Piik 종료")),
    };
    Labels { hide, open, bookmarks, exit }
}

pub(super) enum Choice {
    Open,
    Bookmarks,
    Exit,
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

    pub(super) fn menu(&self, language: Language) -> Result<Option<Choice>> {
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
            let result = AppendMenuW(menu, MF_STRING, OPEN as usize, labels.open)
                .and_then(|_| AppendMenuW(menu, MF_STRING, BOOKMARKS as usize, labels.bookmarks))
                .and_then(|_| AppendMenuW(menu, MF_STRING, EXIT as usize, labels.exit));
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
        Ok(match choice {
            OPEN => Some(Choice::Open),
            BOOKMARKS => Some(Choice::Bookmarks),
            EXIT => Some(Choice::Exit),
            _ => {
                let _ = unsafe { Shell_NotifyIconW(NIM_SETFOCUS, &self.data) };
                None
            }
        })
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
}
