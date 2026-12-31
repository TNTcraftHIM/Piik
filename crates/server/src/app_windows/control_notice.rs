//! A notification points back to a pending decision. It never handles the decision.
use super::{activity, app, tray::Tray, Language, MainWindow};
use serde::Deserialize;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub(super) struct Request {
    publication: Uuid,
    peer: Uuid,
    intent: Uuid,
}

impl Request {
    fn reveal_script(self) -> String {
        // Pass only the three parsed identifiers. The page owns the live row and its layout.
        format!(
            "window.dispatchEvent(new CustomEvent('piik-control-notice',{{detail:'{}:{}:{}'}}))",
            self.publication, self.peer, self.intent.simple()
        )
    }
}

#[derive(Default)]
pub(super) struct Notice {
    shown: Option<(u64, Request)>,
}

impl Notice {
    pub(super) fn clear(&mut self, tray: Option<&Tray>, language: Language) {
        if self.shown.take().is_some() {
            if let Some(tray) = tray {
                tray.control_notice(language, false);
            }
        }
    }

    pub(super) fn update(
        &mut self,
        request: Option<Request>,
        main: &MainWindow,
        app: &app::QuitCheck,
        tray: Option<&Tray>,
        language: Language,
    ) {
        let Some(request) = request else {
            self.clear(tray, language);
            return;
        };
        let generation = main.document.get();
        if self.shown == Some((generation, request)) || activity::foreground(&main.window) {
            return;
        }
        if app.pending_control(request.publication, request.peer, request.intent)
            && tray.is_some_and(|tray| tray.control_notice(language, true))
        {
            self.shown = Some((generation, request));
        }
    }

    pub(super) fn open(&mut self, main: &MainWindow, app: &app::QuitCheck) {
        let Some((generation, request)) = self.shown.take() else { return };
        if generation != main.document.get() || !main.navigation.available()
            || !app.pending_control(request.publication, request.peer, request.intent)
        {
            return;
        }
        main.present();
        let _ = main.content.evaluate_script(&request.reveal_script());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_reveals_the_request_for_the_selected_viewer() {
        let publication = Uuid::from_u128(1);
        let peer = Uuid::from_u128(2);
        let intent = Uuid::from_u128(3);
        let wire = serde_json::json!({
            "kind": "controlnotice",
            "request": { "publication": publication, "peer": peer, "intent": intent.simple().to_string() }
        });
        let super::super::ContentMessage::ControlNotice { request: Some(request) } =
            serde_json::from_value(wire).unwrap() else { panic!("missing control request") };
        let action = request.reveal_script();
        assert!(action.contains(&format!("{publication}:{peer}:{}", intent.simple())));
        assert_ne!(action, Request { peer: Uuid::from_u128(4), ..request }.reveal_script());
        assert!(!action.contains("click") && !action.contains("allow"));
        assert!(matches!(
            serde_json::from_str::<super::super::ContentMessage>(r#"{"kind":"controlnotice","request":null}"#),
            Ok(super::super::ContentMessage::ControlNotice { request: None })
        ));
    }
}
