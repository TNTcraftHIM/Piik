//! Compiled, trusted window controls; website WebViews never receive this handler.
use super::{
    Language, ModalMaterial, ServiceEvent, Theme, WindowAction, WindowControls, CAPTION, CONTROLS,
    MODAL_BACKDROP, PALETTE, TYPOGRAPHY,
};
use anyhow::Result;
use base64ct::{Base64, Encoding};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use tao::{
    dpi::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize},
    event_loop::EventLoopProxy,
    window::Window,
};
use wry::{NewWindowResponse, WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};

pub(super) struct Caption {
    pub(super) view: WebView,
    scale: Rc<Cell<Option<f64>>>,
    appearance: RefCell<Appearance>,
    title: RefCell<String>,
    panel: Cell<bool>,
    share_picker: Cell<bool>,
    top_edge: Cell<bool>,
}

#[derive(Default)]
struct Appearance(Option<(Theme, Language, Option<ModalMaterial>)>);

impl Appearance {
    fn update(
        &mut self,
        theme: &Theme,
        language: Language,
        material: Option<ModalMaterial>,
    ) -> String {
        self.0 = Some((theme.clone(), language, material.clone()));
        format!(
            "window.updateAppearance(...{})",
            serde_json::json!([theme.code(), language.code(), material])
        )
    }

    fn ready(&mut self, theme: &Theme, language: Language) -> String {
        let (theme, language, material) = self.0.clone().unwrap_or((theme.clone(), language, None));
        self.update(&theme, language, material)
    }

    fn content_loading(&mut self) -> Option<String> {
        let (theme, language, _) = self.0.clone()?;
        Some(self.update(&theme, language, None))
    }
}

impl Caption {
    pub(super) fn new(
        window: &Window,
        content: &WebView,
        events: EventLoopProxy<ServiceEvent>,
        controls: &WindowControls,
        standalone: bool,
    ) -> Result<Self> {
        let id = window.id();
        let initial = Cell::new(true);
        let scale = Rc::new(Cell::new(None));
        let reported_scale = scale.clone();
        let view = WebViewBuilder::new()
            .with_focused(false)
            .with_environment(content.environment())
            .with_transparent(!standalone)
            .with_browser_accelerator_keys(false)
            .with_default_context_menus(false)
            .with_initialization_script(format!("window.piikCaptionStandalone = {standalone};"))
            .with_bounds(wry::Rect {
                position: LogicalPosition::new(0.0, 0.0).into(),
                size: controls.size().into(),
            })
            .with_navigation_handler(move |url| {
                url.starts_with("data:text/html;charset=utf-8;base64,") && initial.replace(false)
            })
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_ipc_handler(move |request| {
                let event = match request.body().as_str() {
                    "share" => ServiceEvent::ShareWatchPage(id),
                    "ready" => ServiceEvent::CaptionReady(id),
                    "minimize" => ServiceEvent::Caption(id, WindowAction::Minimize),
                    "maximize" => ServiceEvent::Caption(id, WindowAction::Maximize),
                    "systemmenu" => ServiceEvent::Caption(id, WindowAction::SystemMenu),
                    "drag" => ServiceEvent::Caption(id, WindowAction::Drag),
                    "close" => ServiceEvent::Caption(id, WindowAction::Close),
                    other => {
                        if let Some(edge) = super::TopResize::from_ipc(other) {
                            ServiceEvent::Caption(id, WindowAction::Resize(edge))
                        } else if let Some(value) = other.strip_prefix("scale:") {
                            let Ok(scale) = value.parse::<f64>() else { return };
                            if !scale.is_finite() || scale <= 0.0 { return; }
                            reported_scale.set(Some(scale));
                            ServiceEvent::CaptionScale(id)
                        } else {
                            let Ok(motion) = serde_json::from_str(other) else { return };
                            ServiceEvent::Caption(id, WindowAction::Motion(motion))
                        }
                    }
                };
                let _ = events.send_event(event);
            })
            .build_as_child(window)?;
        super::on_process_exit(&view, "caption", || {})?;
        super::disable_drag_regions(&view);
        view.load_html(
            &CAPTION
                .replace("__PIIK_PANEL_ICON__", &Base64::encode_string(include_bytes!("../../../../public/favicon.svg")))
                .replace("__PIIK_CAPTION_TOUCH__", super::CAPTION_TOUCH)
                .replace("__PIIK_PALETTE__", PALETTE)
                .replace("__PIIK_TYPOGRAPHY__", TYPOGRAPHY)
                .replace("__PIIK_MODAL_BACKDROP__", MODAL_BACKDROP)
                .replace("__PIIK_WINDOW_CONTROLS__", CONTROLS),
        )?;
        Ok(Self {
            view,
            scale,
            appearance: RefCell::default(),
            title: RefCell::new(String::new()),
            panel: Cell::new(false),
            share_picker: Cell::new(false),
            top_edge: Cell::new(true),
        })
    }

    pub(super) fn appearance(
        &self,
        theme: &Theme,
        language: Language,
        material: Option<ModalMaterial>,
    ) {
        let script = self.appearance.borrow_mut().update(theme, language, material);
        let _ = self.view.evaluate_script(&script);
    }

    pub(super) fn set_panel(&self) {
        self.panel.set(true);
        let _ = self.view.evaluate_script("window.usePanelSurface()");
    }

    pub(super) fn share_picker(&self, enabled: bool) {
        if self.share_picker.replace(enabled) != enabled {
            let _ = self.view.evaluate_script(&format!("window.sharePicker({enabled})"));
        }
    }

    pub(super) fn set_top_edge(&self, enabled: bool) {
        if self.top_edge.replace(enabled) != enabled {
            let _ = self.view.evaluate_script(&format!("window.updateTopEdge({enabled})"));
        }
    }

    pub(super) fn ready(&self, theme: &Theme, language: Language) {
        let _ = self.view.evaluate_script(&format!("window.sharePicker({})", self.share_picker.get()));
        let _ = self.view.evaluate_script(&format!("window.updateTopEdge({})", self.top_edge.get()));
        if self.panel.get() {
            self.set_panel();
        }
        let script = self.appearance.borrow_mut().ready(theme, language);
        let _ = self.view.evaluate_script(&script);
        let title = self.title.borrow().clone();
        self.title(&title);
    }

    pub(super) fn content_loading(&self) {
        if let Some(script) = self.appearance.borrow_mut().content_loading() {
            let _ = self.view.evaluate_script(&script);
        }
    }

    pub(super) fn title(&self, title: &str) {
        *self.title.borrow_mut() = title.into();
        let _ = self
            .view
            .evaluate_script(&format!("window.updateTitle({})", serde_json::json!(title)));
    }

    // WebView2's CSS scale can include Windows text scaling in addition to HWND DPI.
    pub(super) fn scale(&self, window: &Window) -> f64 {
        self.scale.get().unwrap_or_else(|| window.scale_factor())
    }

    pub(super) fn layout(&self, window: &Window, content: &WebView, controls: &WindowControls) {
        let size = window.inner_size();
        let height = caption_height(controls, self.scale(window), size.height);
        let _ = self.view.set_bounds(wry::Rect {
            position: PhysicalPosition::new(0, 0).into(),
            size: PhysicalSize::new(size.width, height).into(),
        });
        let _ = content.set_bounds(wry::Rect {
            position: PhysicalPosition::new(0, height as i32).into(),
            size: PhysicalSize::new(size.width, size.height - height).into(),
        });
        let _ = self.view.evaluate_script(&format!(
            "window.updateMaximized({})",
            window.is_maximized()
        ));
    }
}

fn caption_height(controls: &WindowControls, scale: f64, available: u32) -> u32 {
    controls.size().to_physical::<u32>(scale).height.min(available)
}

pub(super) fn window_size(
    content: LogicalSize<f64>,
    controls: &WindowControls,
) -> LogicalSize<f64> {
    LogicalSize::new(content.width, content.height + controls.height)
}

pub(super) fn apply(window: &Window, action: &WindowAction) {
    match action {
        WindowAction::Motion(super::CaptionMotion::CaptionMove { dx, dy }) => {
            if !window.is_maximized() && window.fullscreen().is_none() {
                if let Ok(mut position) = window.outer_position() {
                    position.x = position.x.saturating_add(*dx);
                    position.y = position.y.saturating_add(*dy);
                    window.set_outer_position(position);
                }
            }
        }
        WindowAction::Minimize => window.set_minimized(true),
        WindowAction::Maximize => window.set_maximized(!window.is_maximized()),
        WindowAction::SystemMenu => {
            if window.fullscreen().is_none() {
                show_system_menu(window);
            }
        }
        WindowAction::Drag => {
            if window.fullscreen().is_none() {
                let _ = window.drag_window();
            }
        }
        WindowAction::Resize(edge) => {
            if !window.is_maximized() && window.fullscreen().is_none() && window.is_resizable() {
                let _ = window.drag_resize_window(edge.direction());
            }
        }
        WindowAction::Close => {
            unreachable!("Close is routed by the exact window's lifecycle owner")
        }
    }
}

fn show_system_menu(window: &Window) {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::{
        Foundation::{HWND, LPARAM, POINT, WPARAM},
        UI::WindowsAndMessaging::{
            EnableMenuItem, GetCursorPos, GetSystemMenu, PostMessageW, TrackPopupMenuEx,
            MF_BYCOMMAND, MF_ENABLED, MF_GRAYED, SC_MAXIMIZE, SC_MINIMIZE, SC_MOVE, SC_RESTORE,
            SC_SIZE, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_SYSCOMMAND,
        },
    };

    let hwnd = HWND(window.hwnd() as _);
    let mut point = POINT::default();
    // The window owns this menu. Windows returns zero when the user dismisses it.
    unsafe {
        let menu = GetSystemMenu(hwnd, false);
        if menu.is_invalid() || GetCursorPos(&mut point).is_err() {
            return;
        }
        // Opening the HMENU ourselves bypasses the standard caption's menu setup.
        // Tao manages SC_CLOSE when the window's closable flag changes.
        let maximized = window.is_maximized();
        let minimized = window.is_minimized();
        let normal = !maximized && !minimized;
        for (item, enabled) in [
            (SC_RESTORE, !normal),
            (SC_MOVE, normal),
            (SC_SIZE, normal && window.is_resizable()),
            (SC_MINIMIZE, !minimized && window.is_minimizable()),
            (SC_MAXIMIZE, !maximized && window.is_maximizable()),
        ] {
            let state = if enabled { MF_ENABLED } else { MF_GRAYED };
            let _ = EnableMenuItem(menu, item, MF_BYCOMMAND | state);
        }
        let flags = TPM_RETURNCMD | TPM_RIGHTBUTTON;
        let command = TrackPopupMenuEx(menu, flags.0, point.x, point.y, hwnd, None).0;
        if command != 0 {
            let position = (point.x as u16 as u32) | ((point.y as u16 as u32) << 16);
            let _ = PostMessageW(Some(hwnd), WM_SYSCOMMAND, WPARAM(command as usize), LPARAM(position as isize));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_caption_uses_the_webview_scale_within_the_client_height() {
        let controls = WindowControls { width: 176.0, height: 58.0 };
        assert_eq!(caption_height(&controls, 1.25, 400), 73);
        assert_eq!(caption_height(&controls, 2.25, 400), 131);
        assert_eq!(caption_height(&controls, 2.25, 20), 20);
    }

    #[test]
    fn replacing_the_document_clears_modal_material_from_delivery_and_ready_replay() {
        for material in [ModalMaterial::Surface, ModalMaterial::Image] {
            let mut appearance = Appearance::default();
            appearance.update(&Theme::Dark, Language::ZhHant, Some(material));
            let cleared = r#"window.updateAppearance(...["dark","zh-Hant",null])"#;
            assert_eq!(appearance.content_loading().as_deref(), Some(cleared));
            // A loading/error document need not send any appearance of its own.
            assert_eq!(appearance.ready(&Theme::Light, Language::En), cleared);

            let next = appearance.update(&Theme::Light, Language::Ja, Some(ModalMaterial::Surface));
            assert_eq!(
                next,
                r#"window.updateAppearance(...["light","ja","surface"])"#
            );
            assert_eq!(appearance.ready(&Theme::Dark, Language::En), next);
        }
    }

    #[test]
    fn without_document_replacement_the_current_modal_survives_ready_replay() {
        let mut appearance = Appearance::default();
        assert!(appearance.content_loading().is_none());
        assert_eq!(
            appearance.ready(&Theme::Light, Language::Ko),
            r#"window.updateAppearance(...["light","ko",null])"#
        );
        let current = appearance.update(&Theme::Dark, Language::Zh, Some(ModalMaterial::Image));
        assert_eq!(appearance.ready(&Theme::Light, Language::En), current);
    }
}
