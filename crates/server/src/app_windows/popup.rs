//! Popup geometry stays ordinary until its own document identifies a PiP panel.
use serde::Deserialize;
use super::{caption, WindowControls};
use tao::{
    dpi::{LogicalPosition, LogicalSize},
    window::WindowBuilder,
};

pub(super) fn builder(
    builder: WindowBuilder,
    size: Option<LogicalSize<f64>>,
    position: Option<LogicalPosition<f64>>,
    controls: &WindowControls,
) -> WindowBuilder {
    let mut builder = builder
        .with_inner_size(caption::window_size(size.unwrap_or_else(|| LogicalSize::new(720.0, 760.0)), controls));
    if let Some(position) = position {
        builder = builder.with_position(position);
    }
    builder
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(super) enum Message {
    Panel { width: f64, height: f64, scale: f64 },
}

impl Message {
    pub(super) fn panel_size(&self, controls: &WindowControls) -> Option<tao::dpi::PhysicalSize<u32>> {
        let Self::Panel { width, height, scale } = *self;
        (width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0 && scale.is_finite() && scale > 0.0)
            .then(|| caption::window_size(LogicalSize::new(width, height), controls).to_physical::<u32>(scale))
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    #[serde(rename = "panel-pinned")]
    PanelPinned,
    Pinned,
    Editing,
    Panel,
}

impl Mode {
    pub(super) fn pinned(self) -> bool {
        matches!(self, Self::Pinned | Self::PanelPinned)
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Overlay {
    pub token: uuid::Uuid,
    pub voice_overlay: Mode,
    pub opacity: u8,
}

pub(super) fn overlay_script(token: uuid::Uuid) -> String {
    let modes = serde_json::json!([Mode::Panel, Mode::Editing, Mode::Pinned, Mode::PanelPinned]);
    format!(r#"(() => {{
      if (location.href !== 'about:blank' || window !== top) return;

      const supportedModes = Object.freeze({modes});
      function isRoomTool() {{
        return window.opener?.documentPictureInPicture?.window === window &&
          document.querySelector('.c3-room-tool') !== null;
      }}
      Object.defineProperty(window, 'piikVoiceOverlayTransparency', {{
        get() {{ return isRoomTool() ? 'per-pixel' : undefined; }}
      }});
      function setOverlay(mode, opacity) {{
        if (!isRoomTool() || !supportedModes.includes(mode) ||
            !Number.isInteger(opacity) || opacity < 0 || opacity > 100) return false;
        window.opener.ipc.postMessage(JSON.stringify({{token:'{token}',voice_overlay:mode,opacity}}));
        return true;
      }}
      Object.defineProperty(setOverlay, 'supportedModes', {{value: supportedModes}});
      Object.defineProperty(window, 'piikSetVoiceOverlay', {{value: setOverlay}});
    }})()"#)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tao::dpi::{Position, Size};

    #[test]
    fn ordinary_popup_retains_requested_content_geometry_without_becoming_topmost() {
        let controls = WindowControls { width: 138.0, height: 58.0 };
        let size = LogicalSize::new(420.0, 346.0);
        let position = LogicalPosition::new(30.0, 40.0);
        let popup = builder(WindowBuilder::new(), Some(size), Some(position), &controls);
        assert_eq!(popup.window.inner_size, Some(Size::Logical(LogicalSize::new(420.0, 404.0))));
        assert_eq!(popup.window.position, Some(Position::Logical(position)));
        assert!(!popup.window.always_on_top);
        let default = builder(WindowBuilder::new(), None, None, &controls);
        assert_eq!(
            default.window.inner_size,
            Some(Size::Logical(LogicalSize::new(720.0, 818.0)))
        );
        assert!(!default.window.always_on_top);
    }

    #[test]
    fn panel_requires_its_explicit_kind_and_valid_content_geometry() {
        let controls = WindowControls { width: 176., height: 58. };
        let message: Message =
            serde_json::from_str(r#"{"kind":"panel","width":304,"height":346,"scale":1.25,"future":true}"#).unwrap();
        assert_eq!(message.panel_size(&controls), Some(tao::dpi::PhysicalSize::new(380, 505)));
        assert!(
            serde_json::from_str::<Message>(r#"{"kind":"login","width":304,"height":346}"#)
                .is_err()
        );
        assert!(Message::Panel {
            width: 0.0,
            height: 346.0,
            scale: 1.0,
        }
        .panel_size(&controls)
        .is_none());
        assert!(Message::Panel {
            width: f64::NAN,
            height: 346.0,
            scale: 1.0,
        }
        .panel_size(&controls)
        .is_none());
    }
}
