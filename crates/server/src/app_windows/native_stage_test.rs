use super::*;
use crate::app_windows::{download, ContentMessage, MainWindow, CONTROLS};
use axum::{response::Html, routing::get, Router};
use std::{path::Path, sync::mpsc, time::{Duration, Instant}};
use tao::{event::Event, event_loop::{ControlFlow, EventLoop}, platform::run_return::EventLoopExtRunReturn};

pub(super) fn routes(bundle: &Path) -> Router {
    let js = std::fs::read_to_string(bundle).unwrap();
    let css = std::fs::read_to_string(bundle.with_extension("css")).unwrap();
    Router::new()
        .route("/stage", get(|| async {
            Html(r#"<!doctype html><html lang="en" data-theme="light"><meta charset="utf-8">
            <link rel="stylesheet" href="/stage.css"><style>
            .c3-watch-native-slot { width:50vw;height:24vh } .c3-site-bar {height:48px}
            </style><main></main><script type="module" src="/stage.js"></script></html>"#)
        }))
        .route("/stage.js", get(move || async move { ([("content-type", "text/javascript")], js) }))
        .route("/stage.css", get(move || async move { ([("content-type", "text/css")], css) }))
}

pub(super) fn check(target: &mut EventLoop<ServiceEvent>, pages: &mut Pages, site: &str, page: Uuid, candidate: Uuid) {
    let profile = tempfile::tempdir().unwrap();

    let controls = serde_json::from_str(CONTROLS).unwrap();
    let main = MainWindow::new(target, target.create_proxy(), &mut pages.context,
        Rc::new(download::ReceiptBook::new(profile.path().join("receipts"))),
        Rc::default(), Rc::default(), Default::default(), &controls).unwrap();
    main.origins.borrow_mut().site = Some(url::Url::parse(site).unwrap().origin());
    main.content.load_url(&format!("{site}stage?page={page}&candidate={candidate}")).unwrap();
    main.window.set_visible(true);
    let key = pages.pages.values().find(|entry| entry.id == page).unwrap().selected_view();
    {
        let selected = pages.pages.values().find(|entry| entry.id == page).unwrap();
        let views = selected.views.borrow();
        let player = &views[&key];
        player.window.set_visible(true);
        for active in [true, false, true] {
            pages.fullscreen(key, active);
            assert_eq!(player.window.fullscreen().is_some(), active);
            let bounds = player.view.bounds().unwrap();
            let scale = player.window.scale_factor();
            assert_eq!(bounds.position.to_physical::<i32>(scale).y == 0, active);
            if active {
                assert_eq!(bounds.size.to_physical::<u32>(scale), player.window.inner_size());
            }
        }
    }

    let mut theme = Theme::Light;
    let mut language = Language::En;
    let mounted = "document.querySelector('[data-native-mounted]')";
    let click = |surface, name| format!(r#"document.querySelector("{surface} button[aria-label='{name}']").click()"#);
    let theme_choice = |value| format!(r#"document.querySelector("input[type=radio][value='{value}']").click()"#);
    let more = || click(".c3-site-bar", "More options");
    for (name, action, condition, in_caption, expect_mount) in [
        ("mounted", String::new(), mounted, false, true),
        ("more-open", more(), "document.querySelector('.lr-more-menu:popover-open')", false, false),
        // Move to Appearance so a keyboard tooltip on the restored trigger does not cover the stage.
        ("more-close", format!("{}; document.querySelector('input[type=radio]:checked').focus()", more()), mounted, false, true),
        ("caption-dark", theme_choice("dark"), "document.documentElement.dataset.theme === 'dark'", true, true),
        ("caption-light", theme_choice("light"), "document.documentElement.dataset.theme === 'light'", true, true),
        ("playback-open", click(".c3-watch-player", "Playback settings"), "document.querySelector('.c3-watch-receiving:popover-open')", false, false),
        ("playback-close", click(".c3-watch-receiving:popover-open", "Close"),
            mounted, false, true),
    ] {
        if !action.is_empty() { main.content.evaluate_script(&action).unwrap(); }
        let start = Instant::now();
        let deadline = start + Duration::from_secs(10);
        let (send, received) = mpsc::channel();
        let mut dispatched = false;
        let mut passed = false;
        target.run_return(|event, _, flow| {
            match event {
                Event::UserEvent(ServiceEvent::Mount(request, source, generation)) => request.apply(&main, pages, &source, generation),
                Event::UserEvent(ServiceEvent::Content(ContentMessage::Appearance {theme: next, language: lang, material})) => {
                    theme = next; language = lang;
                    main.caption.appearance(&theme, language, material);
                }
                Event::UserEvent(ServiceEvent::CaptionReady(id)) if id == main.window.id() => main.caption.ready(&theme, language),
                Event::UserEvent(ServiceEvent::Content(ContentMessage::Header {slot})) => main.position_caption(&controls, slot),
                Event::UserEvent(ServiceEvent::PageMessage(id, body)) => pages.message(id, &body),
                _ => {}
            }
            if let Ok(result) = received.try_recv() {
                dispatched = false;
                let selected = pages.pages.values().find(|entry| entry.id == page).unwrap();
                let actual = selected.views.borrow()[&selected.selected_view()].mounted;
                if actual.is_some() {
                    pages.fullscreen(key, true);
                    assert!(selected.views.borrow()[&key].window.fullscreen().is_none());
                }
                passed = result == "true" && actual == expect_mount.then(|| main.window.hwnd());
            }
            if passed || Instant::now() >= deadline { *flow = ControlFlow::Exit; return; }
            if !dispatched {
                let sender = send.clone();
                let view = if in_caption { &main.caption.view } else { &main.content };
                view.evaluate_script_with_callback(&format!("Boolean({condition})"), move |result| { let _ = sender.send(result); }).unwrap();
                dispatched = true;
            }
            *flow = ControlFlow::WaitUntil((Instant::now() + Duration::from_millis(20)).min(deadline));
        });
        assert!(passed, "timed out during {name}");
        eprintln!("native-stage {name} observed after {:?}", start.elapsed());
    }
    pages.release_mounts();
    let selected = pages.pages.values().find(|entry| entry.id == page).unwrap();
    let views = selected.views.borrow();
    let player = &views[&key];
    assert!(player.window.fullscreen().is_none());
    assert!(player.view.bounds().unwrap().position.to_physical::<i32>(player.window.scale_factor()).y > 0);
}
