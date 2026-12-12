//! LaunchServices owns the native Quit event; the App core owns ordered shutdown.
use crate::app::{QuitCheck, QuitImpact, QuitPreference};
use anyhow::{Context, Result};
use block2::RcBlock;
use objc2::{
    define_class, msg_send,
    rc::{autoreleasepool, Retained},
    runtime::{AnyObject, ProtocolObject},
    sel, DefinedClass, MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::{
    NSApplication, NSApplicationDelegate, NSEvent, NSEventModifierFlags, NSEventType, NSMenu,
    NSRunningApplication, NSAlert, NSAlertSecondButtonReturn, NSApplicationTerminateReply,
};
use objc2_foundation::{ns_string, NSObject, NSObjectProtocol, NSOperationQueue, NSPoint, NSString};
use std::{
    cell::{Cell, OnceCell, RefCell},
    thread,
};
use tokio::sync::oneshot;

fn confirm_quit(impact: QuitImpact, check: &QuitCheck, mtm: MainThreadMarker) -> bool {
    if !impact.rooms && !impact.sharing { return true; }
    let alert = NSAlert::new(mtm);
    let labels: serde_json::Value = serde_json::from_str(include_str!("../../../src/client/ui/window-controls.json")).expect("window controls");
    let language = objc2_foundation::NSLocale::preferredLanguages().firstObject().map(|s| s.to_string()).unwrap_or_default();
    let code = if language.starts_with("zh-Hant") { "zh-Hant" } else { language.split('-').next().unwrap_or("en") };
    let copy = labels["labels"].get(code).unwrap_or(&labels["labels"]["en"]);
    let title = |key: &str| NSString::from_str(copy[key].as_str().expect("quit label"));
    alert.setMessageText(&title("quitQuestion"));
    alert.setInformativeText(&title(if impact.rooms && impact.sharing { "quitBoth" } else if impact.rooms { "quitRooms" } else { "quitSharing" }));
    alert.addButtonWithTitle(&title("keepRunning"));
    alert.addButtonWithTitle(&title("quit"));
    alert.setShowsSuppressionButton(true);
    let suppression = alert.suppressionButton();
    if let Some(button) = &suppression { button.setTitle(&title("rememberQuit")); }
    let quit = alert.runModal() == NSAlertSecondButtonReturn;
    if quit && suppression.is_some_and(|button| button.state() == objc2_app_kit::NSControlStateValueOn) {
        if let Err(error) = check.remember(QuitPreference::Quit) { log::warn!(target: "piik.app", "Save quit preference: {error:#}"); }
    }
    quit
}

struct Entry {
    check: QuitCheck,
    stop: RefCell<Option<oneshot::Sender<()>>>,
    awaiting_reply: Cell<bool>,
    ready: RefCell<oneshot::Receiver<String>>,
    url: OnceCell<String>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements; all delegate calls and
    // its Rust ivars stay on the App main thread.
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    #[name = "PiikChannelAppDelegate"]
    #[ivars = Entry]
    struct Delegate;

    // SAFETY: NSObjectProtocol has no additional requirements.
    unsafe impl NSObjectProtocol for Delegate {}

    // SAFETY: NSApplicationDelegate has no additional requirements.
    unsafe impl NSApplicationDelegate for Delegate {
        #[unsafe(method(applicationShouldTerminate:))]
        fn should_terminate(&self, _app: &NSApplication) -> NSApplicationTerminateReply {
            if !self.ivars().awaiting_reply.replace(true) {
                self.ivars().check.ask(false, |impact, choice| {
                    let decide = RcBlock::new(move || {
                        let mtm = MainThreadMarker::new().expect("main queue");
                        let app = NSApplication::sharedApplication(mtm);
                        let delegate = app.delegate().expect("Piik delegate");
                        let object: &AnyObject = (*delegate).as_ref();
                        let delegate = object.downcast_ref::<Delegate>().expect("Piik delegate");
                        let entry = delegate.ivars();
                        if entry.stop.borrow().is_none() { return; }
                        let quit = choice == QuitPreference::Quit || confirm_quit(impact, &entry.check, mtm);
                        if !entry.awaiting_reply.get() { return; }
                        if quit {
                            if let Some(stop) = entry.stop.borrow_mut().take() { let _ = stop.send(()); }
                        } else {
                            entry.awaiting_reply.set(false);
                            app.replyToApplicationShouldTerminate(false);
                        }
                    });
                    // Only the impact crosses threads; the dialog and reply belong to AppKit.
                    unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&decide) };
                });
            }
            NSApplicationTerminateReply::TerminateLater
        }

        #[unsafe(method(applicationShouldHandleReopen:hasVisibleWindows:))]
        fn reopen(&self, _app: &NSApplication, _has_visible_windows: bool) -> bool {
            let entry = self.ivars();
            if entry.url.get().is_none() {
                if let Ok(url) = entry.ready.borrow_mut().try_recv() {
                    let _ = entry.url.set(url);
                }
            }
            if let Some(url) = entry.url.get() {
                // Dock/Finder returns to the launcher of the running App.
                let launcher = url.strip_suffix("?start=1").unwrap_or(url);
                if let Err(error) = webbrowser::open(launcher) {
                    eprintln!("Open the App address in your browser: {error}");
                }
            }
            // This App has no untitled document for AppKit to create.
            false
        }
    }
);

impl Delegate {
    fn new(ready: oneshot::Receiver<String>, check: QuitCheck, stop: oneshot::Sender<()>, mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(Entry {
            check, stop: RefCell::new(Some(stop)), awaiting_reply: Cell::new(false),
            ready: RefCell::new(ready),
            url: OnceCell::new(),
        });
        // SAFETY: Initialize NSObject once after installing the Rust ivars.
        unsafe { msg_send![super(this), init] }
    }
}

/// Return to the main thread even when the core exits before listening or panics.
struct Completed;
impl Drop for Completed {
    fn drop(&mut self) {
        let stop = RcBlock::new(|| {
            // SAFETY: NSOperationQueue's main queue executes on the main thread.
            let mtm = unsafe { MainThreadMarker::new_unchecked() };
            let app = NSApplication::sharedApplication(mtm);
            let delegate = app.delegate().expect("Piik delegate");
            let object: &AnyObject = (*delegate).as_ref();
            let delegate = object.downcast_ref::<Delegate>().expect("Piik delegate");
            let entry = delegate.ivars();
            entry.stop.borrow_mut().take();
            if app.modalWindow().is_some() { app.abortModal(); }
            if entry.awaiting_reply.replace(false) {
                app.replyToApplicationShouldTerminate(true);
                return;
            }
            app.stop(None);
            // stop: alone does not wake an event wait, as in SDL's Cocoa loop.
            let event = NSEvent::otherEventWithType_location_modifierFlags_timestamp_windowNumber_context_subtype_data1_data2(
                NSEventType::ApplicationDefined, NSPoint::new(0.0, 0.0),
                NSEventModifierFlags::empty(), 0.0, 0, None, 0, 0, 0,
            ).expect("ApplicationDefined wake event");
            app.postEvent_atStart(&event, true);
        });
        // SAFETY: This capture-free block is sendable; AppKit access is performed
        // only by the main queue, never by this finishing core thread.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&stop) };
    }
}

pub fn run(
    core: fn(Option<oneshot::Receiver<()>>, Option<oneshot::Sender<String>>, Option<QuitCheck>) -> Result<()>,
) -> Result<()> {
    autoreleasepool(|_| {
        // Query before creating NSApplication: direct CLI/pipes retain signal-only
        // execution. launchDate is documented as absent outside LaunchServices.
        if NSRunningApplication::currentApplication()
            .launchDate()
            .is_none()
        {
            return core(None, None, None);
        }
        let mtm = MainThreadMarker::new().context("AppKit requires the App main thread")?;
        let app = NSApplication::sharedApplication(mtm);
        let (stop, stopped) = oneshot::channel();
        let quit = QuitCheck::default();
        let (ready, entry) = oneshot::channel();
        // NSApplication holds its delegate weakly; retain it through run and join.
        let delegate = Delegate::new(entry, quit.clone(), stop, mtm);
        app.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));

        let menu = NSMenu::new(mtm);
        let app_menu = NSMenu::new(mtm);
        // SAFETY: terminate: is the standard NSApplication action.
        let item = unsafe {
            menu.addItemWithTitle_action_keyEquivalent(ns_string!("Piik App"), None, ns_string!(""))
        };
        item.setSubmenu(Some(&app_menu));
        unsafe {
            app_menu.addItemWithTitle_action_keyEquivalent(
                ns_string!("Quit Piik App"),
                Some(sel!(terminate:)),
                ns_string!("q"),
            );
        }
        app.setMainMenu(Some(&menu));

        let worker = thread::Builder::new()
            .name("piik-app".into())
            .spawn(move || {
                let _completed = Completed;
                core(Some(stopped), Some(ready), Some(quit))
            })?;
        app.run();
        match worker.join() {
            Ok(result) => result,
            Err(panic) => std::panic::resume_unwind(panic),
        }
    })
}
