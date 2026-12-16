use super::{message_box, Language, APP_NAME};
use windows::{
    core::{HRESULT, PCWSTR},
    Win32::{
        Foundation::{GlobalFree, HANDLE, HWND, LPARAM, S_FALSE, S_OK, WPARAM},
        Globalization::GetUserDefaultUILanguage,
        System::{
            Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
            DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
            Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
        },
        UI::{
            Controls::{
                TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON,
                TASKDIALOG_NOTIFICATIONS, TDE_FOOTER, TDF_ALLOW_DIALOG_CANCELLATION,
                TDM_SET_ELEMENT_TEXT, TDN_BUTTON_CLICKED, TD_ERROR_ICON,
            },
            WindowsAndMessaging::SendMessageW,
        },
    },
};

struct Copy {
    title: &'static str,
    generic: &'static str,
    storage: &'static str,
    show: &'static str,
    hide: &'static str,
    copy: &'static str,
    close: &'static str,
    sharing_note: &'static str,
    copied: &'static str,
    copy_failed: &'static str,
}

fn copy_for(language: Language) -> Copy {
    match language {
        Language::En => Copy {
            title: "Piik couldn’t start",
            generic: "Copy the details if you need help with this startup error.",
            storage: "This version of Piik cannot open these local App settings. Open them with the version of Piik that created them.",
            show: "Show details", hide: "Hide details", copy: "Copy details", close: "Close",
            sharing_note: "Review the details before sharing.",
            copied: "Details copied.", copy_failed: "Could not copy details.",
        },
        Language::Zh => Copy {
            title: "Piik 未能启动",
            generic: "如果需要帮助，请复制此启动错误的详细信息。",
            storage: "此版本的 Piik 无法打开这份本机 App 设置。请使用创建这份设置的 Piik 版本打开。",
            show: "显示详情", hide: "隐藏详情", copy: "复制详情", close: "关闭",
            sharing_note: "分享前请先查看详情。",
            copied: "已复制详情。", copy_failed: "无法复制详情。",
        },
        Language::ZhHant => Copy {
            title: "Piik 未能啟動",
            generic: "如果需要協助，請複製此啟動錯誤的詳細資訊。",
            storage: "此版本的 Piik 無法開啟這份本機 App 設定。請使用建立這份設定的 Piik 版本開啟。",
            show: "顯示詳細資訊", hide: "隱藏詳細資訊", copy: "複製詳細資訊", close: "關閉",
            sharing_note: "分享前請先查看詳細資訊。",
            copied: "已複製詳細資訊。", copy_failed: "無法複製詳細資訊。",
        },
        Language::Ja => Copy {
            title: "Piik を起動できませんでした",
            generic: "サポートが必要な場合は、起動エラーの詳細をコピーしてください。",
            storage: "このバージョンの Piik ではローカルのアプリ設定を開けません。設定を作成したバージョンの Piik で開いてください。",
            show: "詳細を表示", hide: "詳細を隠す", copy: "詳細をコピー", close: "閉じる",
            sharing_note: "共有する前に詳細を確認してください。",
            copied: "詳細をコピーしました。", copy_failed: "詳細をコピーできませんでした。",
        },
        Language::Ko => Copy {
            title: "Piik을 시작할 수 없습니다",
            generic: "도움이 필요하면 시작 오류의 세부 정보를 복사하세요.",
            storage: "이 버전의 Piik은 이 기기의 앱 설정을 열 수 없습니다. 해당 설정을 만든 Piik 버전으로 여세요.",
            show: "세부 정보 표시", hide: "세부 정보 숨기기", copy: "세부 정보 복사", close: "닫기",
            sharing_note: "공유하기 전에 세부 정보를 확인하세요.",
            copied: "세부 정보를 복사했습니다.", copy_failed: "세부 정보를 복사할 수 없습니다.",
        },
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.chars()
        .filter(|&character| character != '\0')
        .collect::<String>()
        .encode_utf16()
        .chain(Some(0))
        .collect()
}

const COPY_DETAILS: i32 = 100;
const CLOSE: i32 = 2;
const CF_UNICODETEXT: u32 = 13;

struct CopyStatus<'a> {
    details: &'a [u16],
    copied: Vec<u16>,
    failed: Vec<u16>,
}

pub(crate) fn copy_text(text: &str) -> bool {
    // SAFETY: GetConsoleWindow borrows the window associated with the current console.
    let window = unsafe { windows::Win32::System::Console::GetConsoleWindow() };
    // EmptyClipboard with a null owner prevents SetClipboardData from succeeding.
    !window.is_invalid() && copy_details(window, &wide(text))
}

unsafe extern "system" fn on_dialog(
    window: HWND,
    event: TASKDIALOG_NOTIFICATIONS,
    button: WPARAM,
    _: LPARAM,
    data: isize,
) -> HRESULT {
    if event == TDN_BUTTON_CLICKED && button.0 == COPY_DETAILS as usize {
        // SAFETY: TaskDialogIndirect is synchronous and show_dialog owns the borrowed buffer.
        let status = unsafe { &*(data as *const CopyStatus<'_>) };
        let message = if copy_details(window, status.details) {
            &status.copied
        } else {
            &status.failed
        };
        // SAFETY: SendMessageW reads the terminated footer text synchronously.
        unsafe {
            SendMessageW(
                window,
                TDM_SET_ELEMENT_TEXT.0 as u32,
                Some(WPARAM(TDE_FOOTER.0 as usize)),
                Some(LPARAM(message.as_ptr() as isize)),
            );
        }
        return S_FALSE;
    }
    S_OK
}

fn copy_details(window: HWND, text: &[u16]) -> bool {
    // SAFETY: Copy to a moveable Win32 allocation and transfer ownership only after SetClipboardData succeeds.
    unsafe {
        let Ok(memory) = GlobalAlloc(GMEM_MOVEABLE, std::mem::size_of_val(text)) else {
            return false;
        };
        let destination = GlobalLock(memory);
        let mut transferred = false;
        if !destination.is_null() {
            std::ptr::copy_nonoverlapping(text.as_ptr(), destination.cast::<u16>(), text.len());
            let _ = GlobalUnlock(memory);
            if OpenClipboard(Some(window)).is_ok() {
                transferred = EmptyClipboard().is_ok()
                    && SetClipboardData(CF_UNICODETEXT, Some(HANDLE(memory.0))).is_ok();
                let _ = CloseClipboard();
            }
        }
        if !transferred {
            let _ = GlobalFree(Some(memory));
        }
        transferred
    }
}

fn show_dialog(copy: &Copy, summary: &str, details: &str) -> windows::core::Result<()> {
    let app = wide(APP_NAME);
    let title = wide(copy.title);
    let summary = wide(summary);
    let details = wide(details);
    let show = wide(copy.show);
    let hide = wide(copy.hide);
    let footer = wide(copy.sharing_note);
    let copy_label = wide(copy.copy);
    let close_label = wide(copy.close);
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: COPY_DETAILS,
            pszButtonText: PCWSTR(copy_label.as_ptr()),
        },
        TASKDIALOG_BUTTON {
            nButtonID: CLOSE,
            pszButtonText: PCWSTR(close_label.as_ptr()),
        },
    ];
    let status = CopyStatus {
        details: &details,
        copied: wide(copy.copied),
        failed: wide(copy.copy_failed),
    };
    let config = TASKDIALOGCONFIG {
        cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION,
        pszWindowTitle: PCWSTR(app.as_ptr()),
        Anonymous1: TASKDIALOGCONFIG_0 {
            pszMainIcon: TD_ERROR_ICON,
        },
        pszMainInstruction: PCWSTR(title.as_ptr()),
        pszContent: PCWSTR(summary.as_ptr()),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: CLOSE,
        pszExpandedInformation: PCWSTR(details.as_ptr()),
        pszExpandedControlText: PCWSTR(hide.as_ptr()),
        pszCollapsedControlText: PCWSTR(show.as_ptr()),
        pszFooter: PCWSTR(footer.as_ptr()),
        pfCallback: Some(on_dialog),
        lpCallbackData: &status as *const CopyStatus<'_> as isize,
        ..Default::default()
    };
    // SAFETY: The dialog is synchronous. Strings, buttons and callback data outlive it.
    // Balance each successful initialization, including S_FALSE for an existing STA.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = TaskDialogIndirect(&config, None, None, None);
        CoUninitialize();
        result
    }
}

pub(super) fn show(error: &anyhow::Error, version: &str, revision: &str) {
    let language = match unsafe { GetUserDefaultUILanguage() } {
        0x0404 | 0x0c04 | 0x1404 => Language::ZhHant,
        id if id & 0x03ff == 4 => Language::Zh,
        id if id & 0x03ff == 17 => Language::Ja,
        id if id & 0x03ff == 18 => Language::Ko,
        _ => Language::En,
    };
    let copy = copy_for(language);
    let storage = error.chain().any(|cause| {
        let text = cause.to_string();
        text == "unsupported_storage_version" || text.starts_with("unsupported_storage_version:")
    });
    let summary = if storage { copy.storage } else { copy.generic };
    let details = format!("Piik App {version}\nRevision {revision}\n\n{error:#}");
    if show_dialog(&copy, summary, &details).is_err() {
        message_box(
            0,
            &format!("{}\n\n{summary}\n\n{details}", copy.title),
            0x10,
        );
    }
}
