//! Resolve explicitly selected App windows to their live WebView audio process.
use super::{MainWindow, PopupWindow};
use anyhow::{anyhow, Result};
use piik_channel_native::capture::{AudioProcess, Target, TargetKind};
use tao::{platform::windows::WindowExtWindows, window::Window};
use wry::{WebView, WebViewExtWindows};

pub(super) fn process(
    selected: &Target,
    window: &Window,
    webview: &WebView,
) -> Option<Result<AudioProcess>> {
    if selected.source_id != (window.hwnd() as usize).to_string() {
        return None;
    }
    Some((|| {
        let mut pid = 0;
        unsafe { webview.webview().BrowserProcessId(&mut pid)?; }
        anyhow::ensure!(pid != 0, "audio_process_unavailable");
        AudioProcess::current(pid)
    })())
}

pub(super) fn selected_process(
    selected: &Target,
    main: Option<&MainWindow>,
    popups: &[PopupWindow],
    pages: &super::page::Pages,
    prompt: Option<&super::permission::Prompt>,
) -> Result<Option<AudioProcess>> {
    if selected.kind != TargetKind::Window || selected.pid != std::process::id() {
        return Ok(None);
    }
    let found = main.and_then(|main| process(selected, &main.window, &main.content))
        .or_else(|| popups.iter().find_map(|popup| process(selected, &popup.window, &popup.content)))
        .or_else(|| pages.audio_process(selected))
        .or_else(|| prompt.and_then(|prompt| prompt.audio_process(selected)));
    found.ok_or_else(|| anyhow!("audio_window_closed"))?.map(Some)
}
