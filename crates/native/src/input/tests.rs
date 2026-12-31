use super::*;
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::StreamExt;
use serde_json::{json, Value};

#[derive(Default)]
pub(super) struct Recording {
    events: Vec<Action>,
    suspended: bool,
    lost: bool,
    fail_release: bool,
    fail_press: bool,
    deny_permission: bool,
    permission_requests: usize,
}
struct Recorder(Arc<Mutex<Recording>>);
impl Sink for Recorder {
    fn authorize(&mut self) -> Result<()> {
        let mut r = self.0.lock().unwrap();
        r.permission_requests += 1;
        ensure!(!r.deny_permission, "OS input permission denied");
        Ok(())
    }
    fn observe(&mut self, _: &Target) -> TargetState {
        let r = self.0.lock().unwrap();
        if r.lost {
            TargetState::Lost
        } else if r.suspended {
            TargetState::Suspended
        } else {
            TargetState::Ready(Bounds {
                left: -1920,
                top: 0,
                width: 1920,
                height: 1080,
            })
        }
    }
    fn apply(&mut self, _: Bounds, action: &Action) -> Result<()> {
        let mut r = self.0.lock().unwrap();
        r.events.push(action.clone());
        ensure!(
            !(r.fail_release && matches!(action, Action::Held(_, false)))
                && !(r.fail_press && matches!(action, Action::Held(_, true))),
            "injected_failure"
        );
        Ok(())
    }
}
pub(super) fn desktop() -> (Desktop, Arc<Mutex<Recording>>) {
    let r = Arc::new(Mutex::new(Recording::default()));
    (Desktop::with_sink(Box::new(Recorder(r.clone()))), r)
}

pub(crate) fn held_input_fixture(
    publication: Uuid,
    controller: Uuid,
    flow: Uuid,
) -> (Source, String, HeldInputFixture) {
    let (d, recorded) = desktop();
    let (s, mut replies, view) = d
        .source(
            publication,
            Uuid::new_v4(),
            Target {
                kind: crate::capture::TargetKind::Display,
                source_id: "fixture".into(),
                title: "fixture".into(),
                pid: 0,
                creation_time: None,
            },
        )
        .unwrap();
    let mut client = Client {
        id: controller,
        flow,
        sequence: 0,
        key: [7; 32],
    };
    s.register(Registration {
        controller,
        flow,
        secret: client.key,
    })
    .unwrap();
    s.set_mode(Mode::Ask).unwrap();
    let grant = client.approve(&s, &mut replies);
    let key = client.packet(json!({"type":"key","code":"KeyA","down":true,"grant":grant}));
    s.receive(controller, flow, &key).unwrap();
    client.send(
        &s,
        json!({"type":"button","button":0,"down":true,"grant":grant}),
    );
    assert_eq!(recorded.lock().unwrap().events.len(), 2);
    let sync = client.packet(json!({"type":"sync"}));
    (s.clone(), sync, HeldInputFixture { source: s, client, replies, view, recorded, key, grant })
}

pub(crate) struct HeldInputFixture {
    source: Source,
    client: Client,
    pub replies: mpsc::Receiver<Reply>,
    view: watch::Receiver<SourceView>,
    recorded: Arc<Mutex<Recording>>,
    key: String,
    grant: String,
}

impl HeldInputFixture {
    pub fn verify(&mut self, released: bool) {
        assert!(!self.replies.is_closed());
        if !released {
            assert_eq!(self.view.borrow().requests.len(), 1);
            assert_eq!(self.recorded.lock().unwrap().events.len(), 2);
            return;
        }
        assert!(self.view.borrow().requests.is_empty());
        self.verify_released_input();
    }

    pub fn verify_reroute(&mut self, intent: Uuid) {
        assert_eq!(self.view.borrow().requests, [RequestView {
            id: intent.simple().to_string(), peer_id: self.client.id,
            state: "suspended", reason: Some("route"),
        }]);
        self.verify_released_input();
    }

    pub fn resume(&mut self, flow: Uuid, key: [u8; 32], intent: Uuid) -> String {
        self.client.flow = flow;
        self.client.key = key;
        self.client.packet(json!({"type":"resume", "intent":intent}))
    }

    fn verify_released_input(&mut self) {
        let expected = vec![
            Action::Held(Held::Key(keyboard::scan("KeyA").unwrap()), true),
            Action::Held(Held::Button(0), true),
            Action::Held(Held::Key(keyboard::scan("KeyA").unwrap()), false),
            Action::Held(Held::Button(0), false),
        ];
        assert_eq!(self.recorded.lock().unwrap().events, expected);
        self.source.receive(self.client.id, self.client.flow, &self.key).unwrap();
        let old = self.stale_input();
        self.source.receive(self.client.id, self.client.flow, &old).unwrap();
        assert_eq!(self.recorded.lock().unwrap().events, expected);
    }

    pub fn stale_input(&mut self) -> String {
        self.client.packet(json!({"type":"button","button":0,"down":true,"grant":self.grant}))
    }

    pub fn request(&mut self, intent: Uuid) -> String {
        self.client.packet(json!({"type":"request","intent":intent.simple().to_string()}))
    }

    pub fn decode(&self, data: &str) -> Value {
        self.client.decode(data).1
    }
}

#[cfg(any(feature = "capture", target_os = "windows"))]
pub(crate) fn lifecycle_fixture_desktop() -> Desktop {
    desktop().0
}

#[cfg(target_os = "windows")]
#[test]
fn partial_unicode_cleanup_survives_source_retirement() {
    use ::windows::Win32::UI::Input::KeyboardAndMouse::{
        INPUT_KEYBOARD, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    };

    struct Scripted(Arc<Mutex<Vec<Vec<(u16, u32)>>>>);
    impl Sink for Scripted {
        fn observe(&mut self, _: &Target) -> TargetState {
            TargetState::Ready(Bounds::default())
        }
        fn apply(&mut self, bounds: Bounds, action: &Action) -> Result<()> {
            windows::System::apply_with(bounds, action, |inputs| {
                let mut calls = self.0.lock().unwrap();
                calls.push(
                    inputs
                        .iter()
                        .map(|input| {
                            assert_eq!(input.r#type, INPUT_KEYBOARD);
                            let key = unsafe { input.Anonymous.ki };
                            (key.wScan, key.dwFlags.0)
                        })
                        .collect(),
                );
                // Accept 'A' and the high surrogate press. Refuse its release
                // immediately and on the first tick, then accept it at close.
                [3, 0, 0, 1][calls.len() - 1]
            })
        }
    }
    let calls = Arc::new(Mutex::new(Vec::new()));
    let d = Desktop::with_sink(Box::new(Scripted(calls.clone())));
    let (s, mut replies, _) = source(&d);
    s.set_mode(Mode::Ask).unwrap();
    let mut client = Client::new(&s);
    let grant = client.approve(&s, &mut replies);
    let text = "A\u{1f600}Z";
    client.send(&s, json!({"type":"text","text":text,"grant":grant}));
    let state = client.state(&mut replies);
    assert_eq!(state["grant"], grant);
    assert_eq!(state["inputFailed"], true);
    s.retire_capture();
    d.tick();
    d.close();
    d.tick();

    let down = KEYEVENTF_UNICODE.0;
    let up = (KEYEVENTF_UNICODE | KEYEVENTF_KEYUP).0;
    let batch = text
        .encode_utf16()
        .flat_map(|u| [(u, down), (u, up)])
        .collect();
    let release = vec![(0xd83d, up)];
    assert_eq!(
        *calls.lock().unwrap(),
        vec![batch, release.clone(), release.clone(), release]
    );
}

pub(super) fn source(d: &Desktop) -> (Source, mpsc::Receiver<Reply>, watch::Receiver<SourceView>) {
    d.source(
        Uuid::new_v4(),
        Uuid::new_v4(),
        Target {
            kind: crate::capture::TargetKind::Display,
            source_id: "1".into(),
            title: "fixture".into(),
            pid: 0,
            creation_time: None,
        },
    )
    .unwrap()
}

#[tokio::test]
async fn pending_os_permission_obeys_current_source_consent() {
    let (desktop, _) = desktop();
    let (source, _, state) = source(&desktop);
    let initial = state.borrow().mode;
    let (permit, granted) = tokio::sync::oneshot::channel();
    let pending = source
        .configure(Mode::Room, None, Some(true), |_| async move {
            granted.await?;
            Ok(())
        })
        .unwrap();
    tokio::pin!(pending);
    assert!(futures_util::poll!(&mut pending).is_pending());
    desktop.revoke();
    permit.send(()).unwrap();
    assert!(pending.await.is_err());
    assert_eq!(state.borrow().mode, initial);
    assert!(!state.borrow().simultaneous);

    // A newer request takes ownership even before the old future is polled.
    let older = source
        .configure(Mode::Room, None, None, |_| async { Ok(()) })
        .unwrap();
    source
        .configure(Mode::Off, None, None, |_| async { Ok(()) })
        .unwrap()
        .await
        .unwrap();
    assert!(older.await.is_err());
    assert_eq!(state.borrow().mode, Mode::Off);

    source
        .configure(
            Mode::Password,
            Some("friends".into()),
            Some(true),
            |_| async { Ok(()) },
        )
        .unwrap()
        .await
        .unwrap();
    source
        .configure(Mode::Password, None, Some(false), |_| async { Ok(()) })
        .unwrap()
        .await
        .unwrap();
    assert_eq!(state.borrow().mode, Mode::Password);
    assert!(!state.borrow().simultaneous);
    let pending = source
        .configure(Mode::Room, None, None, |_| async { Ok(()) })
        .unwrap();
    source.retire_capture();
    assert!(pending.await.is_err());
}

struct Client {
    id: Uuid,
    flow: Uuid,
    sequence: u64,
    key: [u8; 32],
}

#[test]
fn participant_projection_follows_device_consent_not_encrypted_registration() {
    let (desktop, _) = desktop();
    let (source, mut replies, _) = source(&desktop);
    source.set_mode(Mode::Ask).unwrap();
    let mut client = Client::new(&source);
    assert!(source.participants().is_empty());
    let intent = Uuid::new_v4();
    client.send(&source, json!({"type":"request","intent":intent.simple().to_string()}));
    assert!(source.participants().is_empty(), "asking is not approval");
    source.decide(client.id, intent, true).unwrap();
    client.state(&mut replies);
    assert_eq!(source.participants(), vec![piik_core::input::InputParticipant {
        controller_session_id: client.id, flow_id: client.flow,
    }]);
    let visible = serde_json::to_value(source.participants()).unwrap();
    assert_eq!(visible[0].as_object().unwrap().len(), 2, "no grant, secret, password or request payload");
    client.send(&source, json!({"type":"release","intent":intent.simple().to_string()}));
    assert!(source.participants().is_empty());
    client.approve(&source, &mut replies);
    source.set_share_paused(true);
    assert!(source.participants().is_empty(), "pausing sharing releases consent");
}

#[tokio::test]
async fn source_notifications_feed_only_the_current_host_participation() {
    let (desktop, _) = desktop();
    let (source, mut replies, changes) = source(&desktop);
    source.set_mode(Mode::Ask).unwrap();
    let mut client = Client::new(&source);
    let mut reported = crate::peer::presence_fixture(&source, changes);
    assert!(matches!(reported.next().await, Some(piik_core::wire::Command::InputPresence { controllers, .. }) if controllers.is_empty()));
    client.approve(&source, &mut replies);
    let next = reported.next().await.unwrap();
    assert!(matches!(next, piik_core::wire::Command::InputPresence { publication_id, ref controllers }
        if publication_id == source.publication() && controllers.len() == 1 && controllers[0].controller_session_id == client.id));
    source.set_share_paused(true);
    assert!(matches!(reported.next().await, Some(piik_core::wire::Command::InputPresence { controllers, .. }) if controllers.is_empty()));
}
impl Client {
    fn new(s: &Source) -> Self {
        let c = Self {
            id: Uuid::new_v4(),
            flow: Uuid::new_v4(),
            sequence: 0,
            key: [7; 32],
        };
        s.register(Registration {
            controller: c.id,
            flow: c.flow,
            secret: c.key,
        })
        .unwrap();
        c
    }
    fn packet(&mut self, value: Value) -> String {
        self.sequence += 1;
        let mut bytes = vec![0; 20];
        bytes[..8].copy_from_slice(&self.sequence.to_be_bytes());
        bytes[8..16].copy_from_slice(&self.sequence.to_le_bytes());
        let encrypted = Aes256Gcm::new((&self.key).into())
            .encrypt(
                Nonce::from_slice(&bytes[8..]),
                Payload {
                    msg: &serde_json::to_vec(&value).unwrap(),
                    aad: &auth(0, &bytes[..8], self.flow),
                },
            )
            .unwrap();
        bytes.extend(encrypted);
        STANDARD.encode(bytes)
    }
    fn send(&mut self, s: &Source, value: Value) {
        let packet = self.packet(value);
        s.receive(self.id, self.flow, &packet).unwrap();
    }
    fn state(&self, replies: &mut mpsc::Receiver<Reply>) -> Value {
        self.state_packet(replies).1
    }
    fn state_packet(&self, replies: &mut mpsc::Receiver<Reply>) -> (u64, Value) {
        let mut last = None;
        while let Ok(reply) = replies.try_recv() {
            if reply.controller != self.id {
                continue;
            }
            assert_eq!(reply.flow, self.flow);
            last = Some(self.decode(&reply.data));
        }
        last.expect("encrypted state reply")
    }
    fn decode(&self, data: &str) -> (u64, Value) {
        let bytes = STANDARD.decode(data).unwrap();
        let plain = Aes256Gcm::new((&self.key).into())
            .decrypt(
                Nonce::from_slice(&bytes[8..20]),
                Payload {
                    msg: &bytes[20..],
                    aad: &auth(1, &bytes[..8], self.flow),
                },
            )
            .unwrap();
        (u64::from_be_bytes(bytes[..8].try_into().unwrap()), serde_json::from_slice(&plain).unwrap())
    }
    fn approve(&mut self, s: &Source, replies: &mut mpsc::Receiver<Reply>) -> String {
        let intent = Uuid::new_v4();
        self.send(
            s,
            json!({"type":"request","intent":intent.simple().to_string()}),
        );
        s.decide(self.id, intent, true).unwrap();
        self.state(replies)["grant"].as_str().unwrap().to_string()
    }
}
fn auth(direction: u8, sequence: &[u8], flow: Uuid) -> Vec<u8> {
    [
        vec![direction],
        sequence.to_vec(),
        flow.simple().to_string().into_bytes(),
    ]
    .concat()
}

#[cfg(target_os = "windows")]
#[test]
fn notification_requires_a_live_matching_request() {
    let (desktop, recording) = desktop();
    let (source, mut replies, _) = source(&desktop);
    let mut client = Client::new(&source);
    let intent = Uuid::new_v4();
    let publication = source.publication();
    assert!(!desktop.pending_control(publication, client.id, intent));
    client.send(&source, json!({"type":"request","intent":intent}));
    assert_eq!(client.state(&mut replies)["state"], "pending");
    assert!(desktop.pending_control(publication, client.id, intent));
    assert!(!desktop.pending_control(Uuid::new_v4(), client.id, intent));
    assert!(!desktop.pending_control(publication, Uuid::new_v4(), intent));
    assert!(!desktop.pending_control(publication, client.id, Uuid::new_v4()));
    assert!(source.ensure_decision_shortcut(client.id, intent, Some(0)).is_err());
    assert!(desktop.pending_control(publication, client.id, intent));
    source.decide(client.id, intent, false).unwrap();
    assert!(!desktop.pending_control(publication, client.id, intent));
    assert!(source.ensure_decision_shortcut(client.id, intent, None).is_err());
    assert_eq!(recording.lock().unwrap().permission_requests, 0);
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
#[tokio::test]
async fn ask_checks_permission_only_for_current_approval_before_exclusive_handover() -> Result<()> {
    let (desktop, recording) = desktop();
    let (source, mut replies, view) = source(&desktop);
    assert_eq!(view.borrow().mode, Mode::Ask);
    let mut first = Client::new(&source);
    assert_eq!(first.state(&mut replies)["state"], "ready");
    let denied = Uuid::new_v4();
    first.send(&source, json!({"type":"request","intent":denied}));
    assert_eq!(first.state(&mut replies)["state"], "pending");
    source.decide(first.id, denied, false)?;
    assert!(source.decide(first.id, denied, true).is_err());
    assert_eq!(recording.lock().unwrap().permission_requests, 0);

    let grant = first.approve(&source, &mut replies);
    assert_eq!(recording.lock().unwrap().permission_requests, 1);
    first.send(&source, json!({"type":"button","button":0,"down":true,"grant":grant}));
    let mut next = Client::new(&source);
    let intent = Uuid::new_v4();
    next.send(&source, json!({"type":"request","intent":intent}));
    assert_eq!(next.state(&mut replies)["state"], "pending");
    recording.lock().unwrap().deny_permission = true;
    assert!(source.decide(next.id, intent, true).is_err());
    assert_eq!(source.participants()[0].controller_session_id, first.id);
    assert!(view.borrow().requests.iter().any(|r| r.peer_id == next.id && r.state == "pending"));
    assert_eq!(recording.lock().unwrap().events.len(), 1);
    recording.lock().unwrap().deny_permission = false;
    source.decide(next.id, intent, true)?;
    assert_eq!(source.participants()[0].controller_session_id, next.id);
    assert_eq!(recording.lock().unwrap().events.len(), 2);
    source.decide(next.id, intent, true)?;
    assert_eq!(recording.lock().unwrap().permission_requests, 3);
    Ok(())
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
#[tokio::test]
async fn ask_needs_no_permission_to_configure_and_off_survives_replacement() -> Result<()> {
    let (desktop, recording) = desktop();
    let (s, _, _) = source(&desktop);
    let window = Target { kind: crate::capture::TargetKind::Window, source_id: "2".into(),
        title: "fixture".into(), pid: 1, creation_time: None };
    s.set_mode(Mode::Off)?;
    let (s, _, view) = s.replace(Uuid::new_v4(), window.clone())?;
    assert!(view.borrow().ask_before_permission);
    assert_eq!(view.borrow().mode, Mode::Off);
    recording.lock().unwrap().deny_permission = true;
    for simultaneous in [false, true, false] {
        s.configure(Mode::Ask, None, Some(simultaneous), |_| async { bail!("unexpected authorization") })?.await?;
        assert_eq!(view.borrow().mode, Mode::Ask);
        assert_eq!(view.borrow().simultaneous, simultaneous);
    }
    assert_eq!(recording.lock().unwrap().permission_requests, 0);
    assert!(s.set_mode(Mode::Room).is_err());
    assert!(s.set_policy(Mode::Password, "separate").is_err());
    assert_eq!(view.borrow().mode, Mode::Ask);
    recording.lock().unwrap().deny_permission = false;
    s.set_policy(Mode::Password, "separate")?;
    s.set_simultaneous(true)?;
    let (_s, _, view) = s.replace(Uuid::new_v4(), window)?;
    assert_eq!(view.borrow().mode, Mode::Ask);
    assert!(!view.borrow().simultaneous);
    Ok(())
}

#[test]
fn ask_requires_matching_intent_and_keeps_holds_until_reset_release_or_route_retirement() {
    let (d, recording) = desktop();
    let (s, mut replies, view) = source(&d);
    let mut c = Client::new(&s);
    s.set_mode(Mode::Off).unwrap();
    c.send(&s, json!({"type":"request","intent":Uuid::new_v4()}));
    assert_eq!(c.state(&mut replies)["state"], "unavailable");
    s.set_mode(Mode::Ask).unwrap();
    let intent = Uuid::new_v4();
    c.send(
        &s,
        json!({"type":"request","intent":intent.simple().to_string()}),
    );
    assert_eq!(view.borrow().requests[0].id, intent.simple().to_string());
    assert!(s.decide(c.id, Uuid::new_v4(), true).is_err());
    s.decide(c.id, intent, true).unwrap();
    let state = c.state(&mut replies);
    let grant = &state["grant"];
    for value in [
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
        json!({"type":"move","x":0.5,"y":0.2,"grant":grant}),
        json!({"type":"button","button":0,"down":true,"grant":grant}),
        json!({"type":"wheel","delta":120,"grant":grant}),
    ] {
        c.send(&s, value);
    }
    assert_eq!(recording.lock().unwrap().events.len(), 4);
    c.send(&s, json!({"type":"reset","grant":grant}));
    assert_eq!(
        &recording.lock().unwrap().events[4..],
        &[
            Action::Held(Held::Key(keyboard::scan("KeyA").unwrap()), false),
            Action::Held(Held::Button(0), false)
        ]
    );
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );
    s.retire(c.id, Uuid::new_v4()).unwrap();
    assert_eq!(view.borrow().requests.len(), 1);
    s.retire(c.id, c.flow).unwrap();
    assert!(view.borrow().requests.is_empty());
    assert_eq!(
        recording.lock().unwrap().events.last(),
        Some(&Action::Held(
            Held::Key(keyboard::scan("KeyA").unwrap()),
            false
        ))
    );
    c.send(
        &s,
        json!({"type":"key","code":"KeyB","down":true,"grant":grant}),
    );
    assert_eq!(recording.lock().unwrap().events.len(), 8);
}

#[test]
fn terminal_replies_keep_request_identity_after_consent_ends() {
    let (desktop, recording) = desktop();
    let (source, mut replies, view) = source(&desktop);
    source.set_mode(Mode::Ask).unwrap();
    let mut client = Client::new(&source);
    let ready = client.state(&mut replies);
    let first = Uuid::from_u128(101);
    client.send(&source, json!({"type":"request", "intent":first}));
    let pending_first = client.state(&mut replies);
    source.decide(client.id, first, true).unwrap();
    let active_first = client.state(&mut replies);
    let grant = active_first["grant"].as_str().unwrap();
    client.send(
        &source,
        json!({"type":"key", "code":"ShiftLeft", "down":true, "grant":grant}),
    );
    source
        .receive(client.id, client.flow, "invalid ciphertext")
        .unwrap();
    source.decide(client.id, first, false).unwrap();
    let stopped_first = client.state(&mut replies);
    assert_eq!(stopped_first["state"], "ready");
    assert_eq!(stopped_first["intent"], first.simple().to_string());
    assert!(stopped_first.get("grant").is_none());
    assert!(view.borrow().requests.is_empty());
    assert_eq!(
        recording.lock().unwrap().events.len(),
        2,
        "held Shift released"
    );
    client.send(
        &source,
        json!({"type":"key", "code":"KeyB", "down":true, "grant":grant}),
    );
    assert_eq!(
        recording.lock().unwrap().events.len(),
        2,
        "retired grant cannot execute"
    );
    desktop.tick();
    assert!(
        replies.try_recv().is_err(),
        "ordinary ticks do not force a reply"
    );
    client.send(&source, json!({"type":"sync"}));
    let synced_first = client.state(&mut replies);
    assert_eq!(synced_first, stopped_first);

    let second = Uuid::from_u128(102);
    client.send(&source, json!({"type":"request", "intent":second}));
    let pending_second = client.state(&mut replies);
    assert_eq!(pending_second["state"], "pending");
    assert_eq!(pending_second["intent"], second.simple().to_string());
    client.send(&source, json!({"type":"release", "intent":first}));
    assert!(
        replies.try_recv().is_err(),
        "old release cannot end the new request"
    );
    assert_eq!(view.borrow().requests[0].id, second.simple().to_string());
    source.decide(client.id, second, false).unwrap();
    let declined_second = client.state(&mut replies);
    assert_eq!(declined_second["state"], "ready");
    assert_eq!(declined_second["intent"], second.simple().to_string());
    assert!(declined_second.get("grant").is_none());

    source.set_policy(Mode::Password, "private").unwrap();
    let mut newcomer = Client::new(&source);
    let password_ready = newcomer.state(&mut replies);
    let third = Uuid::from_u128(103);
    newcomer.send(
        &source,
        json!({"type":"request", "intent":third, "password":"wrong"}),
    );
    let password_denied = newcomer.state(&mut replies);
    assert_eq!(password_denied["state"], "ready");
    assert_eq!(password_denied["intent"], third.simple().to_string());
    assert_eq!(password_denied["reason"], "password");
    assert!(view.borrow().requests.is_empty());
    println!(
        "PIIK_INPUT_REPLY_FIXTURE:{}",
        json!({
            "first":first, "second":second, "third":third,
            "ready":ready, "pendingFirst":pending_first, "activeFirst":active_first,
            "stoppedFirst":stopped_first, "syncedFirst":synced_first,
            "pendingSecond":pending_second, "declinedSecond":declined_second,
            "passwordReady":password_ready, "passwordDenied":password_denied,
        })
    );
}

#[test]
fn focus_suspend_releases_and_resume_retains_grant_but_target_loss_retires() {
    let (d, r) = desktop();
    let (s, mut replies, _) = source(&d);
    s.set_mode(Mode::Ask).unwrap();
    let mut c = Client::new(&s);
    let grant = c.approve(&s, &mut replies);
    let participants = vec![piik_core::input::InputParticipant { controller_session_id: c.id, flow_id: c.flow }];
    assert_eq!(s.participants(), participants);
    c.send(
        &s,
        json!({"type":"key","code":"ShiftLeft","down":true,"grant":grant}),
    );
    r.lock().unwrap().suspended = true;
    d.tick();
    let state = c.state(&mut replies);
    assert_eq!(state["state"], "suspended");
    assert_eq!(state["grant"], grant);
    assert_eq!(s.participants(), participants, "suspension keeps consent, not active injection");
    assert_eq!(r.lock().unwrap().events.len(), 2);
    r.lock().unwrap().suspended = false;
    d.tick();
    assert_eq!(c.state(&mut replies)["state"], "active");
    assert_eq!(s.participants(), participants);
    r.lock().unwrap().lost = true;
    d.tick();
    let state = c.state(&mut replies);
    assert_eq!(state["state"], "unavailable");
    assert!(state.get("grant").is_none());
    assert!(s.participants().is_empty());
}

#[test]
fn target_loss_cancels_pending_permission_and_releases_all_controllers() {
    use futures_util::FutureExt;

    enum During {
        Tick,
        Grant,
        Input,
    }
    for during in [During::Tick, During::Grant, During::Input] {
        let (d, recording) = desktop();
        let (s, mut replies, view) = source(&d);
        s.set_mode(Mode::Ask).unwrap();
        s.set_simultaneous(true).unwrap();
        let mut active = Client::new(&s);
        let grant = active.approve(&s, &mut replies);
        active.send(&s, json!({"type":"button","button":0,"down":true,"grant":grant}));
        let mut waiting = Client::new(&s);
        let intent = Uuid::new_v4();
        waiting.send(&s, json!({"type":"request","intent":intent}));
        let permission = s
            .configure(Mode::Room, None, Some(false), |_| std::future::pending())
            .unwrap();
        let mut permission = std::pin::pin!(permission);
        assert!(permission.as_mut().now_or_never().is_none());

        recording.lock().unwrap().lost = true;
        match during {
            During::Tick => d.tick(),
            During::Grant => s.decide(waiting.id, intent, true).unwrap(),
            During::Input => active.send(&s, json!({"type":"wheel","delta":120,"grant":grant})),
        }
        let state = active.state(&mut replies);
        assert_eq!(state["state"], "unavailable");
        assert!(state.get("grant").is_none());
        assert!(view.borrow().requests.is_empty());
        assert!(d.0.lock().unwrap().owner.is_none());
        assert_eq!(
            recording.lock().unwrap().events,
            [Action::Held(Held::Button(0), true), Action::Held(Held::Button(0), false)]
        );
        let result = permission.now_or_never().expect("permission still pending");
        assert_eq!(result.unwrap_err().to_string(), "input_authorization_cancelled");
    }
}

fn supports_remote_control(state: &Value) -> bool {
    state["capabilities"].as_array().unwrap().contains(&json!("remoteControl"))
}

#[test]
fn stop_shortcut_tracks_pending_consent_and_paused_automatic_policy() {
    let (desktop, _) = desktop();
    let (source, _replies, _) = source(&desktop);
    let available = || desktop.0.lock().unwrap().stop_available();
    source.set_mode(Mode::Ask).unwrap();
    assert!(!available());
    let mut client = Client::new(&source);
    let intent = Uuid::new_v4();
    client.send(&source, json!({"type":"request","intent":intent}));
    assert!(available());
    source.decide(client.id, intent, true).unwrap();
    assert!(available());
    desktop.revoke();
    assert!(!available());
    source.set_mode(Mode::Room).unwrap();
    source.set_share_paused(true);
    assert!(available());
    desktop.revoke();
    assert!(!available());
}

#[test]
fn replacement_reports_the_ended_request_on_the_new_video() {
    for approved in [false, true] {
        let (desktop, _) = desktop();
        let (old, mut replies, _) = source(&desktop);
        old.set_mode(Mode::Ask).unwrap();
        let mut client = Client::new(&old);
        let intent = Uuid::new_v4();
        client.send(&old, json!({"type":"request","intent":intent}));
        if approved {
            old.decide(client.id, intent, true).unwrap();
        }
        let before = client.state(&mut replies);
        assert_eq!(before["state"], if approved { "active" } else { "pending" });
        let target = Target {
            kind: crate::capture::TargetKind::Display,
            source_id: "2".into(),
            title: "replacement".into(),
            pid: 0,
            creation_time: None,
        };
        let (next, mut replies, view) = old.replace(Uuid::new_v4(), target).unwrap();
        next.register(Registration { controller: client.id, flow: client.flow, secret: client.key }).unwrap();
        let terminal = client.state(&mut replies);
        assert_eq!(terminal["intent"], intent.simple().to_string());
        assert!(terminal.get("grant").is_none());
        assert!(view.borrow().requests.is_empty());
        assert_eq!(terminal["state"], if view.borrow().mode == Mode::Off { "unavailable" } else { "ready" });
    }
}

#[test]
fn an_off_source_reports_retirement_and_replacement_on_the_same_route() {
    let (desktop, _) = desktop();
    let (source, mut replies, _) = source(&desktop);
    source.set_mode(Mode::Off).unwrap();
    let client = Client::new(&source);
    let (initial, off) = client.state_packet(&mut replies);
    assert_eq!(off["mode"], "off");
    assert_eq!(off["state"], "unavailable");
    assert!(supports_remote_control(&off));

    // Only the capability changes. It must be delivered exactly once.
    source.retire_capture();
    source.retire_capture();
    assert_eq!(replies.len(), 1);
    let (retired, gone) = client.state_packet(&mut replies);
    assert_eq!(gone["mode"], "off");
    assert_eq!(gone["state"], "unavailable");
    assert!(!supports_remote_control(&gone));

    let target = Target {
        kind: crate::capture::TargetKind::Display,
        source_id: "2".into(),
        title: "replacement".into(),
        pid: 0,
        creation_time: None,
    };
    let (next, mut replies, _) = source.replace(Uuid::new_v4(), target).unwrap();
    next.register(Registration { controller: client.id, flow: client.flow, secret: client.key }).unwrap();
    let (restored, state) = client.state_packet(&mut replies);
    assert!(initial < retired && retired < restored);
    assert_eq!(state, off);
}

#[tokio::test]
async fn share_pause_releases_input_and_only_fresh_consent_resumes() {
    let (desktop, recording) = desktop();
    let (sibling, _sibling_replies, sibling_view) = source(&desktop);
    let (source, mut replies, view) = source(&desktop);
    let mut pause = crate::peer::share_pause_projection(&source, &sibling);
    sibling.set_mode(Mode::Ask).unwrap();
    let mut other = Client::new(&sibling);
    other.send(&sibling, json!({"type":"request","intent":Uuid::new_v4()}));
    source.set_mode(Mode::Ask).unwrap();
    let mut active = Client::new(&source);
    let old = active.approve(&source, &mut replies);
    active.send(&source, json!({"type":"button","button":0,"down":true,"grant":old}));
    active.send(&source, json!({"type":"key","code":"ShiftLeft","down":true,"grant":old}));
    let mut waiting = Client::new(&source);
    let intent = Uuid::new_v4();
    waiting.send(&source, json!({"type":"request","intent":intent}));
    let permission = source.configure(Mode::Room, None, None, |_| async { Ok(()) }).unwrap();

    let pending_moves = [0.25, 0.75].map(|x| active.packet(json!({
        "type":"move", "x":x, "y":0.5, "grant":old
    })));
    pause(true);
    let released = recording.lock().unwrap().events.clone();
    assert_eq!(released.len(), 4);
    source.receive(active.id, active.flow, &pending_moves[0]).unwrap();
    assert_eq!(recording.lock().unwrap().events, released);
    assert!(permission.await.is_err());
    assert_eq!(view.borrow().mode, Mode::Ask);
    assert!(view.borrow().requests.is_empty());
    assert!(source.decide(waiting.id, intent, true).is_err());
    let paused = active.state(&mut replies);
    assert_eq!(paused["state"], "unavailable");
    assert_eq!(paused["mode"], "ask");
    assert!(supports_remote_control(&paused));
    assert!(paused.get("grant").is_none());
    pause(true);
    waiting.send(&source, json!({"type":"request","intent":Uuid::new_v4()}));
    assert!(view.borrow().requests.is_empty());
    pause(false);
    let resumed = active.state(&mut replies);
    assert_eq!(resumed["state"], "ready");
    assert!(supports_remote_control(&resumed));
    assert!(resumed.get("grant").is_none());
    source.receive(active.id, active.flow, &pending_moves[1]).unwrap();
    assert_eq!(recording.lock().unwrap().events, released);
    assert!(view.borrow().requests.is_empty());
    assert_eq!(sibling_view.borrow().requests.len(), 1);
    for held in [Held::Button(0), Held::Key(keyboard::scan("ShiftLeft").unwrap())] {
        assert!(released.contains(&Action::Held(held, true)));
        assert!(released.contains(&Action::Held(held, false)));
    }
    let fresh = active.approve(&source, &mut replies);
    assert_ne!(fresh, old);
    source.retire_capture();
    let retired = active.state(&mut replies);
    assert_eq!(retired["state"], "unavailable");
    assert_eq!(retired["mode"], "off");
    assert!(!supports_remote_control(&retired));
    assert!(retired.get("grant").is_none());
    assert_eq!(view.borrow().mode, Mode::Ask);
    pause(false);
    assert!(source.set_mode(Mode::Room).is_err());
}

#[tokio::test(start_paused = true)]
async fn desktop_ticks_follow_sources_and_pending_releases() {
    use std::{
        future::{poll_fn, Future},
        sync::atomic::{AtomicUsize, Ordering},
    };
    use tokio::{task::yield_now, time::sleep};

    let (desktop, recording) = desktop();
    let driver_polls = Arc::new(AtomicUsize::new(0));
    let driver = tokio::spawn({
        let desktop = desktop.clone();
        let driver_polls = driver_polls.clone();
        async move {
            let mut timer = None;
            loop {
                let tick = desktop.tick_when_needed(&mut timer);
                tokio::pin!(tick);
                poll_fn(|cx| {
                    driver_polls.fetch_add(1, Ordering::Relaxed);
                    tick.as_mut().poll(cx)
                })
                .await;
            }
        }
    });
    yield_now().await;
    let idle_polls = driver_polls.load(Ordering::Relaxed);
    assert!(idle_polls > 0);
    sleep(Duration::from_secs(1)).await;
    assert_eq!(driver_polls.load(Ordering::Relaxed), idle_polls);

    let (source, mut replies, _) = source(&desktop);
    source.set_mode(Mode::Ask).unwrap();
    let mut client = Client::new(&source);
    let grant = client.approve(&source, &mut replies);
    recording.lock().unwrap().suspended = true;
    sleep(Duration::from_millis(110)).await;
    let state = client.state(&mut replies);
    assert_eq!(state["state"], "suspended");
    assert_eq!(state["grant"], grant);

    recording.lock().unwrap().suspended = false;
    sleep(Duration::from_millis(100)).await;
    assert_eq!(client.state(&mut replies)["state"], "active");
    client.send(
        &source,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );

    recording.lock().unwrap().fail_release = true;
    source.close();
    assert!(desktop.0.lock().unwrap().sources.is_empty());
    assert_eq!(recording.lock().unwrap().events.len(), 2);
    sleep(Duration::from_millis(100)).await;
    assert_eq!(recording.lock().unwrap().events.len(), 3);

    recording.lock().unwrap().fail_release = false;
    sleep(Duration::from_millis(100)).await;
    assert!(desktop.0.lock().unwrap().releases.is_empty());
    let idle_polls = driver_polls.load(Ordering::Relaxed);
    sleep(Duration::from_secs(1)).await;
    assert_eq!(driver_polls.load(Ordering::Relaxed), idle_polls);
    let release = Action::Held(Held::Key(keyboard::scan("KeyA").unwrap()), false);
    assert_eq!(
        recording.lock().unwrap().events[1..],
        [release.clone(), release.clone(), release]
    );

    driver.abort();
    assert!(driver.await.unwrap_err().is_cancelled());
}

#[test]
fn os_failure_keeps_permission_and_only_failed_releases_are_retried() {
    let (d, r) = desktop();
    let (s, mut replies, _) = source(&d);
    s.set_mode(Mode::Ask).unwrap();
    let mut c = Client::new(&s);
    let grant = c.approve(&s, &mut replies);
    c.send(&s, json!({"type":"gamepad","gamepad":{"buttons":1,"leftTrigger":0,"rightTrigger":0,"leftX":0,"leftY":0,"rightX":0,"rightY":0},"grant":grant}));
    let state = c.state(&mut replies);
    assert_eq!(state["grant"], grant);
    assert_eq!(state["reason"], "gamepad");
    assert!(!state["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("gamepad")));
    r.lock().unwrap().fail_press = true;
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );
    let state = c.state(&mut replies);
    assert_eq!(state["grant"], grant);
    assert_eq!(state["inputFailed"], true);
    d.tick();
    assert_eq!(r.lock().unwrap().events.len(), 1);
    r.lock().unwrap().fail_press = false;
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );
    r.lock().unwrap().fail_release = true;
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":false,"grant":grant}),
    );
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":false,"grant":grant}),
    );
    let state = c.state(&mut replies);
    assert_eq!(state["grant"], grant);
    assert_eq!(
        state["inputFailed"], true,
        "a no-op release cannot hide pending OS releases"
    );
    c.send(&s, json!({"type":"reset","grant":grant}));
    c.send(&s, json!({"type":"sync"}));
    assert_eq!(c.state(&mut replies)["inputFailed"], true);
    r.lock().unwrap().fail_release = false;
    d.tick();
    c.send(&s, json!({"type":"move","x":0.5,"y":0.5,"grant":grant}));
    let state = c.state(&mut replies);
    assert_eq!(state["grant"], grant);
    assert_ne!(state["inputFailed"], true);
    assert_eq!(
        r.lock().unwrap().events.last(),
        Some(&Action::Move(0.5, 0.5))
    );
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );
    let before_close = r.lock().unwrap().events.len();
    r.lock().unwrap().fail_release = true;
    s.close();
    d.tick();
    assert_eq!(r.lock().unwrap().events.len(), before_close + 2);
    r.lock().unwrap().fail_release = false;
    d.tick();
    d.tick();
    assert_eq!(r.lock().unwrap().events.len(), before_close + 3);
    assert!(r.lock().unwrap().events[before_close..]
        .iter()
        .all(|e| *e == Action::Held(Held::Key(keyboard::scan("KeyA").unwrap()), false)));
}

#[cfg(target_os = "windows")]
#[tokio::test]
async fn gamepad_reprobe_on_reenable_preserves_consent_and_keyboard_release() -> Result<()> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let attempts = Arc::new(AtomicUsize::new(0));
    let calls = attempts.clone();
    let recording = Arc::new(Mutex::new(Recording::default()));
    let desktop = Desktop::with_backend(Box::new(Recorder(recording.clone())), Some(Arc::new(move || {
        if calls.fetch_add(1, Ordering::SeqCst) < 2 { bail!("no test bus"); }
        Ok(gamepad::Backend::with_open(Arc::new(|| panic!("probe allocated a device"))))
    })));
    let (s, mut replies, view) = source(&desktop);
    let (other, mut other_replies, other_view) = source(&desktop);
    let mut client = Client::new(&s);
    let configure = |mode| s.configure(mode, None, None, |_| async { bail!("unexpected OS prompt") });
    assert_eq!(view.borrow().gamepad, Some(false));
    configure(Mode::Off)?.await?;
    configure(Mode::Ask)?.await?;
    assert_eq!(view.borrow().gamepad, Some(false));
    configure(Mode::Ask)?.await?;
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    let grant = client.approve(&s, &mut replies);
    client.send(&s, json!({"type":"key","code":"KeyA","down":true,"grant":grant}));
    let off = configure(Mode::Off)?;
    assert!(s.participants().is_empty());
    assert_eq!(recording.lock().unwrap().events, [
        Action::Held(Held::Key(keyboard::scan("KeyA").unwrap()), true),
        Action::Held(Held::Key(keyboard::scan("KeyA").unwrap()), false),
    ]);
    off.await?;
    let mut viewer = Client::new(&other);
    let live = viewer.approve(&other, &mut other_replies);
    viewer.send(&other, json!({"type":"key","code":"KeyB","down":true,"grant":live}));
    configure(Mode::Ask)?.await?;
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    assert_eq!(view.borrow().gamepad, Some(true));
    assert_eq!(other_view.borrow().gamepad, Some(true));
    // The active source learns about the bus on its ordinary observation tick.
    desktop.tick();
    let updated = viewer.state(&mut other_replies);
    assert_eq!(updated["grant"], live);
    assert!(updated["capabilities"].as_array().unwrap().contains(&json!("gamepad")));
    let ready = client.state(&mut replies);
    assert_eq!(ready["state"], "ready");
    assert!(ready["capabilities"].as_array().unwrap().contains(&json!("gamepad")));
    assert!(ready["grant"].is_null() && s.participants().is_empty());
    configure(Mode::Off)?.await?;
    configure(Mode::Ask)?.await?;
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    assert_eq!(recording.lock().unwrap().events.len(), 3);
    desktop.revoke();
    desktop.revoke();
    viewer.send(&other, json!({"type":"key","code":"KeyB","down":true,"grant":live}));
    assert_eq!(&recording.lock().unwrap().events[2..], &[
        Action::Held(Held::Key(keyboard::scan("KeyB").unwrap()), true),
        Action::Held(Held::Key(keyboard::scan("KeyB").unwrap()), false),
    ]);
    desktop.close();
    Ok(())
}

#[cfg(target_os = "windows")]
#[tokio::test]
async fn gamepad_reprobe_cannot_reopen_a_cancelled_policy() -> Result<()> {
    let (desktop, _) = desktop();
    let (s, _, view) = source(&desktop);
    s.set_mode(Mode::Off)?;
    let (started, mut starts) = mpsc::unbounded_channel();
    let (release, gate) = std::sync::mpsc::channel();
    let gate = Mutex::new(gate);
    desktop.0.lock().unwrap().gamepad_probe = Some(Arc::new(move || {
        started.send(())?;
        gate.lock().unwrap().recv_timeout(Duration::from_secs(3))?;
        Ok(gamepad::Backend::with_open(Arc::new(|| panic!("unexpected device"))))
    }));
    let pending = s.configure(Mode::Ask, None, None, |_| async { Ok(()) })?;
    tokio::pin!(pending);
    tokio::select! {
        result = &mut pending => panic!("probe did not wait: {result:?}"),
        started = starts.recv() => assert!(started.is_some()),
    }
    // The shared executor must be available even while the bus lookup waits.
    let unlocked = desktop.0.try_lock().is_ok();
    let off = s.configure(Mode::Off, None, None, |_| async { Ok(()) })?;
    release.send(())?;
    off.await?;
    assert!(pending.await.is_err());
    assert!(unlocked);
    assert_eq!(view.borrow().mode, Mode::Off);
    assert_eq!(view.borrow().gamepad, Some(false));
    assert!(desktop.0.lock().unwrap().gamepad.is_none());
    desktop.close();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gamepads_follow_grants_without_blocking_or_revoking_keyboard_input() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    #[derive(Clone, Debug, PartialEq, Eq)]
    enum PadEvent {
        Report(usize, u32),
        Reset(usize),
        Closed(usize),
    }
    struct Device {
        id: usize,
        events: Arc<Mutex<Vec<PadEvent>>>,
        fail_first: Arc<AtomicBool>,
    }
    impl gamepad::Device for Device {
        fn update(&mut self, report: gamepad::Report) -> Result<()> {
            ensure!(
                !(self.id == 1 && self.fail_first.load(Ordering::SeqCst)),
                "fixture_device_failed"
            );
            self.events
                .lock()
                .unwrap()
                .push(PadEvent::Report(self.id, report.buttons));
            Ok(())
        }
        fn reset(&mut self) -> Result<()> {
            self.events.lock().unwrap().push(PadEvent::Reset(self.id));
            Ok(())
        }
    }
    impl Drop for Device {
        fn drop(&mut self) {
            self.events.lock().unwrap().push(PadEvent::Closed(self.id));
        }
    }
    let events = Arc::new(Mutex::new(vec![]));
    let created = Arc::new(AtomicUsize::new(0));
    let fail_first = Arc::new(AtomicBool::new(false));
    let backend = gamepad::Backend::with_open(Arc::new({
        let (events, created, fail_first) = (events.clone(), created.clone(), fail_first.clone());
        move || {
            Ok(Box::new(Device {
                id: created.fetch_add(1, Ordering::SeqCst) + 1,
                events: events.clone(),
                fail_first: fail_first.clone(),
            }))
        }
    }));
    let recording = Arc::new(Mutex::new(Recording::default()));
    let d = Desktop::with_sink(Box::new(Recorder(recording.clone())));
    d.0.lock().unwrap().gamepad = Some(backend);
    let (s, mut replies, view) = source(&d);
    assert_eq!(
        view.borrow().gamepad,
        cfg!(target_os = "windows").then_some(true)
    );
    s.set_mode(Mode::Ask).unwrap();
    s.set_simultaneous(true).unwrap();
    let mut a = Client::new(&s);
    let ga = a.approve(&s, &mut replies);
    let mut b = Client::new(&s);
    let gb = b.approve(&s, &mut replies);
    let report = |grant: &str, buttons: u32| json!({"type":"gamepad","grant":grant,"gamepad":{"buttons":buttons,"leftTrigger":0,"rightTrigger":0,"leftX":0,"leftY":0,"rightX":0,"rightY":0}});
    a.send(&s, report(&ga, 1 << 17));
    assert_eq!(
        created.load(Ordering::SeqCst),
        0,
        "invalid reports cannot allocate or fail a Pad"
    );
    s.run(|_, state| {
        assert!(!state.controllers[&a.id].pad_failed);
        Ok(())
    })
    .unwrap();
    async fn until(mut check: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while !check() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
    }
    until(|| {
        a.send(&s, report(&ga, 1));
        events.lock().unwrap().contains(&PadEvent::Report(1, 1))
    })
    .await;
    until(|| {
        b.send(&s, report(&gb, 2));
        events.lock().unwrap().contains(&PadEvent::Report(2, 2))
    })
    .await;
    a.send(&s, json!({"type":"gamepad-reset","grant":ga}));
    until(|| events.lock().unwrap().contains(&PadEvent::Reset(1))).await;
    assert!(!events.lock().unwrap().contains(&PadEvent::Closed(1)));
    recording.lock().unwrap().suspended = true;
    d.tick();
    until(|| {
        let events = events.lock().unwrap();
        events
            .iter()
            .filter(|event| **event == PadEvent::Reset(1))
            .count()
            >= 2
            && events.contains(&PadEvent::Reset(2))
    })
    .await;
    assert!(!events
        .lock()
        .unwrap()
        .iter()
        .any(|event| matches!(event, PadEvent::Closed(_))));
    recording.lock().unwrap().suspended = false;
    d.tick();
    assert_eq!(created.load(Ordering::SeqCst), 2);
    a.send(&s, json!({"type":"sync"}));
    assert_eq!(a.state(&mut replies)["grant"], ga);
    fail_first.store(true, Ordering::SeqCst);
    a.send(&s, report(&ga, 4));
    until(|| {
        d.tick();
        let executor = d.0.lock().unwrap();
        executor.sources.values().next().unwrap().controllers[&a.id].pad_failed
    })
    .await;
    a.send(&s, json!({"type":"sync"}));
    let state = a.state(&mut replies);
    assert_eq!(state["grant"], ga);
    assert_eq!(state["reason"], "gamepad");
    assert!(!state["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("gamepad")));
    a.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":ga}),
    );
    assert_eq!(
        recording.lock().unwrap().events.last(),
        Some(&Action::Held(
            Held::Key(keyboard::scan("KeyA").unwrap()),
            true
        ))
    );
    until(|| {
        b.send(&s, report(&gb, 8));
        events.lock().unwrap().contains(&PadEvent::Report(2, 8))
    })
    .await;
    b.send(&s, json!({"type":"sync"}));
    assert!(b.state(&mut replies)["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("gamepad")));
    // Observe the submitted report directly: the worker can coalesce updates.
    let controller = b.id;
    let submitted = || {
        let executor = d.0.lock().unwrap();
        executor.sources[&s.0.key].controllers[&controller]
            .pad.as_ref().unwrap().latest_report().map(|r| r.buttons)
    };
    b.send(&s, json!({"type":"key","code":"KeyB","down":true,"grant":gb}));
    recording.lock().unwrap().fail_release = true;
    b.send(&s, json!({"type":"key","code":"KeyB","down":false,"grant":gb}));
    for _ in 0..2 {
        b.send(&s, report(&gb, 64));
        assert_eq!(submitted(), Some(8));
    }
    b.send(&s, json!({"type":"gamepad-reset","grant":gb}));
    assert_eq!(submitted(), None);
    b.send(&s, report(&gb, 64));
    assert_eq!(submitted(), None);
    assert_eq!(b.state(&mut replies)["inputFailed"], true);
    b.send(&s, json!({"type":"gamepad-stop","grant":gb}));
    until(|| events.lock().unwrap().contains(&PadEvent::Closed(2))).await;
    b.send(&s, report(&gb, 64));
    assert!(d.0.lock().unwrap().sources[&s.0.key].controllers[&controller].pad.is_none());
    recording.lock().unwrap().fail_release = false;
    d.tick();
    assert!(d.0.lock().unwrap().releases.is_empty());
    assert_eq!(created.load(Ordering::SeqCst), 2);
    until(|| {
        b.send(&s, report(&gb, 16));
        events.lock().unwrap().contains(&PadEvent::Report(3, 16))
    })
    .await;
    s.retire(b.id, b.flow).unwrap();
    until(|| events.lock().unwrap().contains(&PadEvent::Closed(3))).await;
    let mut last = Client::new(&s);
    let grant = last.approve(&s, &mut replies);
    until(|| {
        last.send(&s, report(&grant, 32));
        events.lock().unwrap().contains(&PadEvent::Report(4, 32))
    })
    .await;
    d.close();
    assert!(events.lock().unwrap().contains(&PadEvent::Closed(4)));
    assert!(recording.lock().unwrap().events.contains(&Action::Held(
        Held::Key(keyboard::scan("KeyA").unwrap()),
        false
    )));
}

#[test]
fn focus_loss_releases_both_controllers_chords_once_before_the_next_tick() {
    let (desktop, recording) = desktop();
    let (source, mut replies, _) = source(&desktop);
    source.set_mode(Mode::Ask).unwrap();
    source.set_simultaneous(true).unwrap();
    let mut a = Client::new(&source);
    let ga = a.approve(&source, &mut replies);
    let mut b = Client::new(&source);
    let gb = b.approve(&source, &mut replies);
    for (client, grant, key) in [(&mut a, &ga, "KeyA"), (&mut b, &gb, "KeyB")] {
        for code in ["ControlLeft", key] {
            client.send(&source, json!({"type":"key","code":code,"down":true,"grant":grant}));
        }
    }
    recording.lock().unwrap().suspended = true;
    a.send(&source, json!({"type":"key","code":"KeyA","down":false,"grant":ga}));
    {
        let events = &recording.lock().unwrap().events;
        assert_eq!(events.len(), 6);
        for code in ["ControlLeft", "KeyA", "KeyB"] {
            let key = Held::Key(keyboard::scan(code).unwrap());
            assert!(events[..3].contains(&Action::Held(key, true)));
            assert!(events[3..].contains(&Action::Held(key, false)));
        }
    }
    recording.lock().unwrap().suspended = false;
    desktop.tick();
    for code in ["ControlLeft", "KeyB"] {
        b.send(&source, json!({"type":"key","code":code,"down":false,"grant":gb}));
    }
    assert_eq!(recording.lock().unwrap().events.len(), 6);
}

#[test]
fn approving_another_controller_while_unfocused_releases_existing_holds() {
    let (desktop, recording) = desktop();
    let (source, mut replies, _) = source(&desktop);
    source.set_mode(Mode::Ask).unwrap();
    source.set_simultaneous(true).unwrap();
    let mut a = Client::new(&source);
    let grant = a.approve(&source, &mut replies);
    let mut b = Client::new(&source);
    a.send(&source, json!({"type":"key","code":"KeyA","down":true,"grant":grant}));
    recording.lock().unwrap().suspended = true;
    b.approve(&source, &mut replies);
    let key = Held::Key(keyboard::scan("KeyA").unwrap());
    assert_eq!(recording.lock().unwrap().events, [Action::Held(key, true), Action::Held(key, false)]);
}

#[test]
fn simultaneous_keyboard_grants_release_the_shared_key_only_after_the_last_controller() {
    let (desktop, recording) = desktop();
    let (source, mut replies, _) = source(&desktop);
    source.set_mode(Mode::Ask).unwrap();
    source.set_simultaneous(true).unwrap();
    let mut controllers = Vec::new();
    for _ in 0..21 {
        let mut client = Client::new(&source);
        let intent = Uuid::new_v4();
        client.send(&source, json!({"type":"request","intent":intent}));
        source.decide(client.id, intent, true).unwrap();
        let state = client.state(&mut replies);
        let grant = state["grant"].as_str().unwrap();
        client.send(&source, json!({"type":"key","code":"KeyA","down":true,"grant":grant}));
        controllers.push((client, intent));
    }
    let key = Held::Key(keyboard::scan("KeyA").unwrap());
    assert_eq!(recording.lock().unwrap().events, [Action::Held(key, true)]);
    while let Some((mut client, intent)) = controllers.pop() {
        client.send(&source, json!({"type":"release","intent":intent}));
        assert!(client.state(&mut replies).get("grant").is_none());
        if !controllers.is_empty() {
            assert_eq!(recording.lock().unwrap().events, [Action::Held(key, true)]);
        }
    }
    assert_eq!(recording.lock().unwrap().events, [Action::Held(key, true), Action::Held(key, false)]);
}

#[test]
fn simultaneous_holds_are_per_grant_text_is_single_controller_and_drop_cleans_up() {
    let (d, r) = desktop();
    let (s, mut replies, _) = source(&d);
    s.set_mode(Mode::Ask).unwrap();
    s.set_simultaneous(true).unwrap();
    let mut a = Client::new(&s);
    let ga = a.approve(&s, &mut replies);
    let mut b = Client::new(&s);
    let gb = b.approve(&s, &mut replies);
    a.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":ga}),
    );
    b.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":gb}),
    );
    b.send(&s, json!({"type":"text","text":"不能插入","grant":gb}));
    assert_eq!(r.lock().unwrap().events.len(), 1);
    s.retire(a.id, a.flow).unwrap();
    assert_eq!(r.lock().unwrap().events.len(), 1);
    b.send(&s, json!({"type":"text","text":"Piik 😀","grant":gb}));
    assert_eq!(
        &r.lock().unwrap().events[1..],
        &[
            Action::Held(Held::Key(keyboard::scan("KeyA").unwrap()), false),
            Action::Text("Piik 😀".into())
        ]
    );
    b.send(
        &s,
        json!({"type":"button","button":2,"down":true,"grant":gb}),
    );
    let clone = s.clone();
    drop(s);
    assert_eq!(r.lock().unwrap().events.len(), 4);
    drop(clone);
    assert_eq!(
        r.lock().unwrap().events.last(),
        Some(&Action::Held(Held::Button(2), false))
    );
}

#[tokio::test]
async fn control_password_fits_the_encrypted_request() -> Result<()> {
    let (desktop, _) = desktop();
    let (source, mut replies, _) = source(&desktop);
    let mut client = Client::new(&source);
    let intent = Uuid::new_v4().simple().to_string();
    let request = |password: &str| json!({"type":"request", "intent":intent, "password":password});
    let mut password = "編😀\"\\".repeat(200);
    let remaining = piik_core::input::INPUT_COMMAND_BYTES - serde_json::to_vec(&request(&password))?.len();
    password.push_str(&"a".repeat(remaining));
    source.configure(Mode::Password, Some(password.clone()), None, |_| async { Ok(()) })?.await?;
    let error = source.configure(Mode::Password, Some(format!("{password}a")), None, |_| async { Ok(()) })
        .err().expect("oversized request accepted");
    assert_eq!(error.to_string(), "invalid_input_policy");
    client.send(&source, request(&password));
    assert_eq!(client.state(&mut replies)["state"], "active");
    Ok(())
}

#[test]
fn room_password_and_exclusive_source_ownership_share_the_same_grant_path() {
    let (d, _) = desktop();
    let (a, mut ra, _) = source(&d);
    let (b, mut rb, _) = source(&d);
    a.set_mode(Mode::Room).unwrap();
    b.set_policy(Mode::Password, "private").unwrap();
    let mut ca = Client::new(&a);
    let mut cb = Client::new(&b);
    cb.send(
        &b,
        json!({"type":"request","intent":Uuid::new_v4(),"password":"bad"}),
    );
    assert_eq!(cb.state(&mut rb)["reason"], "password");
    cb.send(
        &b,
        json!({"type":"request","intent":Uuid::new_v4(),"password":"private"}),
    );
    assert_eq!(cb.state(&mut rb)["reason"], "retry");
    ca.send(&a, json!({"type":"request","intent":Uuid::new_v4()}));
    assert_eq!(ca.state(&mut ra)["state"], "active");
    // Advance the existing policy deadline rather than sleeping in a test.
    b.run(|_, source| {
        source.password_retry = None;
        Ok(())
    })
    .unwrap();
    let rejected = Uuid::new_v4();
    let packet = cb.packet(json!({"type":"request","intent":rejected,"password":"private"}));
    assert!(b.receive(cb.id, cb.flow, &packet).is_err());
    let response = cb.state(&mut rb);
    assert_eq!(response["reason"], "busy");
    assert_eq!(response["intent"], rejected.simple().to_string());
    a.close();
    b.run(|_, source| {
        source.password_retry = None;
        Ok(())
    })
    .unwrap();
    cb.send(
        &b,
        json!({"type":"request","intent":Uuid::new_v4(),"password":"private"}),
    );
    assert_eq!(cb.state(&mut rb)["state"], "active");
    b.set_mode(Mode::Off).unwrap();
    assert!(cb.state(&mut rb).get("grant").is_none());
}

#[test]
fn unmapped_key_reports_failure_without_touching_the_sink_or_revoking_control() {
    let (desktop, recording) = desktop();
    let (s, mut replies, _) = source(&desktop);
    s.set_mode(Mode::Ask).unwrap();
    let mut client = Client::new(&s);
    let grant = client.approve(&s, &mut replies);
    client.send(&s, json!({"type":"key","code":"invented","down":true,"grant":grant}));
    let failed = client.state(&mut replies);
    assert_eq!(failed["inputFailed"], true);
    assert_eq!(failed["grant"], grant);
    assert!(recording.lock().unwrap().events.is_empty());
    client.send(&s, json!({"type":"key","code":"KeyA","down":true,"grant":grant}));
    assert_eq!(client.state(&mut replies)["inputFailed"], false);
    assert_eq!(recording.lock().unwrap().events.len(), 1);
}

impl Client {
    fn register_new_flow(&mut self, source: &Source) {
        self.flow = Uuid::new_v4();
        self.key[0] += 1;
        self.sequence = 0;
        source
            .register(Registration {
                controller: self.id,
                flow: self.flow,
                secret: self.key,
            })
            .unwrap();
    }
}

#[tokio::test]
async fn reroute_cannot_resume_between_disabling_control_and_polling_its_reply() {
    let (desktop, _) = desktop();
    let (source, mut replies, view) = source(&desktop);
    source.set_mode(Mode::Ask).unwrap();
    let mut viewer = Client::new(&source);
    viewer.approve(&source, &mut replies);
    let intent = view.borrow().requests[0].id.clone();
    source.reroute(viewer.id, viewer.flow).unwrap();
    viewer.register_new_flow(&source);
    let off = source.configure(Mode::Off, None, None, |_| async { Ok(()) }).unwrap();
    viewer.send(&source, json!({"type":"resume","intent":intent}));
    assert_eq!(viewer.state(&mut replies)["state"], "unavailable");
    assert!(source.participants().is_empty());
    assert!(view.borrow().requests.is_empty());
    off.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn reroute_keeps_only_confirmed_consent_for_less_than_thirty_seconds() {
    for elapsed in [29_999, 30_000] {
        let (d, recording) = desktop();
        let (s, mut replies, view) = source(&d);
        s.set_mode(Mode::Ask).unwrap();
        let mut c = Client::new(&s);
        let old = c.approve(&s, &mut replies);
        let intent = view.borrow().requests[0].id.clone();
        let key = |grant: &str| json!({"type":"key","code":"KeyA","down":true,"grant":grant});
        c.send(&s, key(&old));
        c.send(
            &s,
            json!({"type":"button","button":0,"down":true,"grant":old}),
        );
        let stale = c.packet(key(&old));
        let previous = c.flow;
        s.reroute(c.id, previous).unwrap();
        assert_eq!(recording.lock().unwrap().events.len(), 4);
        assert!(s.participants().is_empty());
        assert!(d.0.lock().unwrap().owner.is_none());
        assert!(d.0.lock().unwrap().stop_available());
        assert_eq!(
            view.borrow().requests,
            [RequestView {
                id: intent.clone(),
                peer_id: c.id,
                state: "suspended",
                reason: Some("route"),
            }]
        );
        assert!(s.decide(c.id, intent.parse().unwrap(), true).is_err());
        c.register_new_flow(&s);
        let ready = c.state(&mut replies);
        assert_eq!(ready["state"], "ready");
        assert!(ready["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("route-resume")));
        c.send(&s, json!({"type":"resume", "intent":Uuid::new_v4()}));
        assert_eq!(c.state(&mut replies)["state"], "ready");
        tokio::time::advance(Duration::from_millis(10_000)).await;
        // A second switch before the viewer resumes cannot extend the original window.
        s.reroute(c.id, c.flow).unwrap();
        c.register_new_flow(&s);
        c.state(&mut replies);
        tokio::time::advance(Duration::from_millis(elapsed - 10_000)).await;
        let resume = json!({"type":"resume","intent":intent});
        c.send(&s, resume.clone());
        let state = c.state(&mut replies);
        if elapsed == 30_000 {
            assert_eq!(state["state"], "ready");
            assert_eq!(state["intent"], intent);
            assert!(state.get("grant").is_none());
            assert!(view.borrow().requests.is_empty());
            continue;
        }
        assert_eq!(state["state"], "active");
        let fresh = state["grant"].as_str().unwrap();
        assert_ne!(fresh, old);
        c.send(&s, resume);
        assert_eq!(c.state(&mut replies)["grant"], fresh);
        s.receive(c.id, previous, &stale).unwrap();
        c.send(&s, key(&old));
        assert_eq!(recording.lock().unwrap().events.len(), 4);
        c.send(&s, key(fresh));
        assert_eq!(recording.lock().unwrap().events.len(), 5);
        c.send(&s, json!({"type":"release","intent":intent}));
        assert_eq!(recording.lock().unwrap().events.len(), 6);
        c.send(&s, json!({"type":"resume","intent":intent}));
        assert_eq!(c.state(&mut replies)["state"], "ready");
        assert!(s.participants().is_empty());
    }
}

#[tokio::test(start_paused = true)]
async fn reroute_never_survives_revocation_or_a_change_of_owner() {
    for end in [
        "pending",
        "pause",
        "policy",
        "simultaneous",
        "shortcut",
        "deny",
        "authority",
        "expired",
        "other",
        "desktop",
        "lost",
        "release",
        "retire",
        "replacement",
    ] {
        let (d, recording) = desktop();
        let (s, mut replies, view) = source(&d);
        s.set_mode(Mode::Ask).unwrap();
        let mut c = Client::new(&s);
        let intent = Uuid::new_v4();
        c.send(&s, json!({"type":"request","intent":intent}));
        if end != "pending" {
            s.decide(c.id, intent, true).unwrap();
        }
        c.state(&mut replies);
        s.reroute(c.id, c.flow).unwrap();
        let resume = json!({"type":"resume","intent":intent});
        match end {
            "pending" => {}
            "pause" => {
                s.set_share_paused(true);
                s.set_share_paused(false);
            }
            "policy" => s.set_mode(Mode::Room).unwrap(),
            "simultaneous" => s.set_simultaneous(true).unwrap(),
            "shortcut" => d.revoke(),
            "deny" => s.decide(c.id, intent, false).unwrap(),
            "authority" => s.cancel_reroute(c.id).unwrap(),
            "expired" => {
                tokio::time::advance(Duration::from_secs(30)).await;
                d.tick();
            }
            "other" => {
                let mut other = Client::new(&s);
                other.send(&s, resume.clone());
                assert_eq!(other.state(&mut replies)["state"], "ready");
                other.approve(&s, &mut replies);
                assert_eq!(s.participants()[0].controller_session_id, other.id);
            }
            "desktop" => {
                let (next, mut next_replies, _) = source(&d);
                next.set_mode(Mode::Ask).unwrap();
                Client::new(&next).approve(&next, &mut next_replies);
                next.close();
            }
            "lost" => {
                recording.lock().unwrap().lost = true;
                d.tick();
                assert!(view.borrow().requests.is_empty());
                continue;
            }
            "release" => {
                c.register_new_flow(&s);
                c.send(&s, json!({"type":"release","intent":intent}));
                c.state(&mut replies);
            }
            "retire" => {
                s.retire_capture();
                assert!(view.borrow().requests.is_empty());
                continue;
            }
            "replacement" => {
                let (next, mut next_replies, _) = s
                    .replace(
                        Uuid::new_v4(),
                        Target {
                            kind: TargetKind::Display,
                            source_id: "2".into(),
                            title: "fixture".into(),
                            pid: 0,
                            creation_time: None,
                        },
                    )
                    .unwrap();
                next.set_mode(Mode::Ask).unwrap();
                c.register_new_flow(&next);
                c.send(&next, resume);
                assert_eq!(c.state(&mut next_replies)["state"], "ready");
                continue;
            }
            _ => unreachable!(),
        }
        assert!(
            !view.borrow().requests.iter().any(|r| r.peer_id == c.id),
            "{end}"
        );
        c.register_new_flow(&s);
        c.send(&s, resume);
        assert_eq!(c.state(&mut replies)["state"], "ready", "{end}");
    }
}

#[test]
fn registered_route_replacement_and_cipher_replay_cannot_reuse_a_grant() {
    let (d, r) = desktop();
    let (s, mut replies, _) = source(&d);
    s.set_mode(Mode::Ask).unwrap();
    let mut c = Client::new(&s);
    let grant = c.approve(&s, &mut replies);
    let packet = c.packet(json!({"type":"key","code":"KeyA","down":true,"grant":grant}));
    s.receive(c.id, c.flow, &packet).unwrap();
    s.receive(c.id, c.flow, &packet).unwrap();
    assert_eq!(r.lock().unwrap().events.len(), 1);
    let old = c.flow;
    c.flow = Uuid::new_v4();
    s.register(Registration {
        controller: c.id,
        flow: c.flow,
        secret: c.key,
    })
    .unwrap();
    s.receive(c.id, old, &packet).unwrap();
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );
    assert_eq!(r.lock().unwrap().events.len(), 2);
    assert_eq!(c.state(&mut replies)["state"], "ready");
}

#[test]
fn a_retired_handle_leaves_the_registration_that_reuses_its_video() {
    let (desktop, _) = desktop();
    let video = Uuid::new_v4();
    let target = || Target {
        kind: crate::capture::TargetKind::Display,
        source_id: "1".into(),
        title: "fixture".into(),
        pid: 0,
        creation_time: None,
    };
    // The page keeps the handle its session published while that session's Driver closes its input.
    let (old, _, _) = desktop.source(Uuid::new_v4(), video, target()).unwrap();
    let page = old.clone();
    old.close();
    drop(old);
    // A retained picture is registered again under its video by the session that replaces the first.
    let (current, _replies, _) = desktop.source(Uuid::new_v4(), video, target()).unwrap();
    // The page takes the new handle, and the old one goes.
    assert_eq!(page.set_mode(Mode::Ask).unwrap_err().to_string(), "input_source_retired");
    drop(page);
    current.set_mode(Mode::Ask).unwrap();
}

#[test]
fn source_replacement_retires_consent_without_rewinding_registered_cipher() {
    for ended_before_replacement in [false, true] {
        let (desktop, recording) = desktop();
        let (old, mut replies, old_view) = source(&desktop);
        old.set_mode(Mode::Room).unwrap();
        let mut client = Client::new(&old);
        let request = client.packet(json!({"type":"request","intent":Uuid::new_v4()}));
        old.receive(client.id, client.flow, &request).unwrap();
        let grant = client.state(&mut replies)["grant"]
            .as_str()
            .unwrap()
            .to_string();
        client.send(
            &old,
            json!({"type":"key","code":"ShiftLeft","down":true,"grant":grant}),
        );
        client.send(
            &old,
            json!({"type":"button","button":0,"down":true,"grant":grant}),
        );
        for _ in 0..4 {
            client.send(&old, json!({"type":"sync"}));
        }
        let (previous_sequence, _) = client.state_packet(&mut replies);
        let target = Target {
            kind: crate::capture::TargetKind::Display,
            source_id: "2".into(),
            title: "replacement".into(),
            pid: 0,
            creation_time: None,
        };
        if ended_before_replacement {
            old.retire_capture();
            desktop.tick();
            assert!(old.set_mode(Mode::Room).is_err());
            client.send(
                &old,
                json!({"type":"key","code":"KeyB","down":true,"grant":grant}),
            );
            client.send(&old, json!({"type":"request","intent":Uuid::new_v4()}));
            let state = client.state(&mut replies);
            assert_eq!(state["state"], "unavailable");
            assert!(state.get("grant").is_none());
            assert!(old_view.borrow().requests.is_empty());
            assert_eq!(recording.lock().unwrap().events.len(), 4);
            old.retire_capture(); // A later completion/lease stop is idempotent.
            desktop.tick();
        }
        let (current, mut replies, view) = old.replace(Uuid::new_v4(), target).unwrap();
        current
            .register(Registration {
                controller: client.id,
                flow: client.flow,
                secret: client.key,
            })
            .unwrap();
        let (next_sequence, state) = client.state_packet(&mut replies);
        let ask = cfg!(any(target_os = "windows", target_os = "macos"));
        assert_eq!(state["state"], if ask { "ready" } else { "unavailable" });
        assert!(state.get("grant").is_none());
        assert_eq!(view.borrow().mode, if ask { Mode::Ask } else { Mode::Off });
        assert_eq!(
            recording.lock().unwrap().events.len(),
            4,
            "both holds were released"
        );
        current.set_mode(Mode::Room).unwrap();
        client.state(&mut replies);
        current.receive(client.id, client.flow, &request).unwrap();
        assert!(next_sequence > previous_sequence && view.borrow().requests.is_empty(),
        "replacement reset cipher: previous={previous_sequence}, next={next_sequence}, replayed requests={}", view.borrow().requests.len());
        old.retire_capture();
        old.close();
        drop(old);
        let next_grant = client.approve(&current, &mut replies);
        assert_ne!(grant, next_grant);
        assert_eq!(view.borrow().mode, Mode::Room);
        client.send(
            &current,
            json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
        );
        assert_eq!(
            recording.lock().unwrap().events.len(),
            4,
            "old grant cannot execute input"
        );
        client.send(
            &current,
            json!({"type":"key","code":"KeyA","down":true,"grant":next_grant}),
        );
        current.close();
        assert_eq!(recording.lock().unwrap().events.len(), 6);
    }
}

#[test]
fn input_event_parse_and_bounds_reject_unrecognized_or_unbounded_input() {
    for value in [
        json!({"type":"key","grant":"token","code":"KeyA","down":true}),
        json!({"type":"reset","grant":"token"}),
    ] {
        assert!(matches!(
            serde_json::from_value::<Command>(value).unwrap(),
            Command::Input { .. }
        ));
    }
    assert!(InputEvent::Move { x: 1.1, y: 0.0 }.action().is_none());
    assert!(InputEvent::Text {
        text: "x".repeat(2049)
    }
    .action()
    .is_none());
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    assert_eq!(keyboard::scan("ControlRight"), Some(0xe01d));
    #[cfg(target_os = "linux")]
    {
        assert_eq!(keyboard::scan("ControlRight"), Some(97));
        assert_eq!(
            InputEvent::Key {
                code: "Pause".into(),
                down: true,
            }
            .action(),
            Some(Action::Held(Held::Key(119), true))
        );
    }
    #[cfg(target_os = "macos")]
    assert_eq!(keyboard::scan("ControlRight"), Some(62));
    assert_eq!(keyboard::scan("invented"), None);
}

#[test]
fn browser_webcrypto_vector_authenticates_direction_epoch_and_sequence() {
    // Generated by Node WebCrypto AES-GCM, matching EncryptedInput's browser API:
    // key=00..1f, nonce=20..2b, seq=1, direction=0, ASCII simple UUID epoch.
    let secret = std::array::from_fn(|i| i as u8);
    let flow = Uuid::parse_str("0123456789abcdef0123456789abcdef").unwrap();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/input-cipher.json"
    )).unwrap();
    let packet = fixture["packet"].as_str().unwrap();
    let ready = serde_json::to_vec(&fixture["state"]).unwrap();
    let mut cipher = Cipher::new(&secret);
    assert!(cipher.open(packet, Uuid::new_v4()).is_err());
    assert_eq!(cipher.open(packet, flow).unwrap(), br#"{"type":"sync"}"#);
    assert!(cipher.open(packet, flow).is_err());
    let state = cipher.seal(&ready, flow).unwrap();
    let bytes = STANDARD.decode(&state).unwrap();
    let plain = Aes256Gcm::new((&secret).into())
        .decrypt(
            Nonce::from_slice(&bytes[8..20]),
            Payload {
                msg: &bytes[20..],
                aad: &auth(1, &bytes[..8], flow),
            },
        )
        .unwrap();
    assert_eq!(plain, ready);
    assert!(
        Cipher::new(&secret).open(&state, flow).is_err(),
        "reflected reply is not controller input"
    );
}

#[test]
fn local_stop_requires_fresh_consent_and_reply_backpressure_cleans_up_holds() {
    let (d, r) = desktop();
    let (s, mut replies, view) = source(&d);
    s.set_mode(Mode::Room).unwrap();
    let mut c = Client::new(&s);
    let intent = Uuid::new_v4();
    c.send(&s, json!({"type":"request","intent":intent}));
    let grant = c.state(&mut replies)["grant"].as_str().unwrap().to_string();
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );
    for _ in 0..65 {
        c.send(&s, json!({"type":"sync"}));
    }
    assert!(view.borrow().requests.is_empty());
    assert_eq!(
        r.lock().unwrap().events.last(),
        Some(&Action::Held(
            Held::Key(keyboard::scan("KeyA").unwrap()),
            false
        ))
    );
    // Local stop changes the terminal snapshot while the reply queue is still full.
    d.revoke();
    replies.try_recv().unwrap();
    s.reply_dequeued();
    let state = c.state(&mut replies);
    assert_eq!(state["mode"], "ask");
    assert_eq!(state["state"], "ready");
    assert_eq!(state["intent"], intent.simple().to_string());
    assert!(state.get("grant").is_none());
    assert_eq!(view.borrow().mode, Mode::Ask);
    c.send(&s, json!({"type":"request","intent":Uuid::new_v4()}));
    assert_eq!(c.state(&mut replies)["state"], "pending");
}

#[test]
fn carrier_release_preserves_replay_counter_and_allows_fresh_consent() {
    let (d, r) = desktop();
    let (s, mut replies, view) = source(&d);
    s.set_mode(Mode::Room).unwrap();
    let mut c = Client::new(&s);
    let request = c.packet(json!({"type":"request","intent":Uuid::new_v4()}));
    s.receive(c.id, c.flow, &request).unwrap();
    let grant = c.state(&mut replies)["grant"].as_str().unwrap().to_string();
    c.send(
        &s,
        json!({"type":"key","code":"KeyA","down":true,"grant":grant}),
    );
    s.release(c.id, c.flow, "remote_close").unwrap();
    assert!(view.borrow().requests.is_empty());
    assert_eq!(r.lock().unwrap().events.len(), 2);
    s.receive(c.id, c.flow, &request).unwrap();
    assert!(
        view.borrow().requests.is_empty(),
        "reopening a carrier cannot replay its old request"
    );
    c.send(&s, json!({"type":"request","intent":Uuid::new_v4()}));
    let state = c.state(&mut replies);
    assert_eq!(state["state"], "active");
    assert_ne!(state["grant"], grant);
}

#[cfg(target_os = "windows")]
#[tokio::test]
#[ignore = "scoped Windows hotkey registration; posts only to its own queue, never types desktop input"]
async fn windows_hotkey_revokes_and_unregisters_on_process_close() {
    let (d, _) = desktop();
    let (s, mut replies, mut view) = source(&d);
    s.set_mode(Mode::Room).unwrap();
    let mut c = Client::new(&s);
    c.send(&s, json!({"type":"request","intent":Uuid::new_v4()}));
    assert_eq!(c.state(&mut replies)["state"], "active");
    assert!(view.borrow().stop_shortcut.is_none());
    let key = (1..=11)
        .find(|key| d.set_shortcut(*key).is_ok())
        .expect("one free Ctrl+Alt+Fn key for scoped fixture");
    assert_eq!(view.borrow().stop_shortcut, Some(key));
    d.set_shortcut(key).unwrap();
    d.1.lock().unwrap().as_ref().unwrap().notify_test().unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if view.borrow().mode == Mode::Ask && view.borrow().requests.is_empty() {
                break;
            }
            view.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    d.close();
    assert!(d.1.lock().unwrap().is_none());
    // The exact same chord can be acquired by another process owner afterward.
    let (other, _) = desktop();
    other.set_shortcut(key).unwrap();
    other.close();
}

#[cfg(target_os = "windows")]
#[tokio::test]
#[ignore = "injects actual Windows keys on an explicitly isolated CI desktop"]
async fn windows_stop_shortcut_on_isolated_desktop() -> Result<()> {
    ensure!(
        std::env::var("CI").as_deref() == Ok("true")
            && std::env::var("PIIK_ISOLATED_WINDOWS_DESKTOP").as_deref() == Ok("1"),
        "requires an isolated interactive Windows CI desktop"
    );

    struct Chord(Vec<Held>);
    impl Chord {
        fn press(&mut self, code: &str) -> Result<()> {
            let key = Held::Key(keyboard::scan(code).expect("known fixture key"));
            windows::System.apply(Bounds::default(), &Action::Held(key, true))?;
            self.0.push(key);
            Ok(())
        }

        fn release(&mut self) -> Result<()> {
            self.0.reverse();
            self.0.retain(|key| {
                windows::System.apply(Bounds::default(), &Action::Held(*key, false)).is_err()
            });
            ensure!(self.0.is_empty(), "Windows rejected fixture key release");
            Ok(())
        }
    }
    impl Drop for Chord {
        fn drop(&mut self) {
            let _ = self.release();
        }
    }

    let mut selected = None;
    for (shift, win) in [(false, false), (true, false), (false, true), (true, true)] {
        let (desktop, recorded) = desktop();
        let key = match selected {
            Some(key) => {
                desktop.set_shortcut(key)?;
                key
            }
            None => (1..=11).rev().find(|key| desktop.set_shortcut(*key).is_ok())
                .ok_or_else(|| anyhow!("no available Windows fixture shortcut"))?,
        };
        selected = Some(key);
        let (source, mut replies, mut view) = source(&desktop);
        source.set_mode(Mode::Room)?;
        let mut client = Client::new(&source);
        client.send(&source, json!({"type":"request","intent":Uuid::new_v4()}));
        let grant = client.state(&mut replies)["grant"].as_str().unwrap().to_owned();
        client.send(&source, json!({"type":"key","code":"KeyA","down":true,"grant":grant}));

        let mut chord = Chord(Vec::new());
        if shift { chord.press("ShiftLeft")?; }
        if win { chord.press("MetaLeft")?; }
        chord.press("ControlLeft")?;
        chord.press("AltLeft")?;
        chord.press(&format!("F{key}"))?;
        tokio::time::timeout(Duration::from_secs(5), async {
            drop(view.wait_for(|state| state.mode == Mode::Ask).await.unwrap());
        }).await.map_err(|_| anyhow!("stop timed out with Shift={shift}, Win={win}"))?;
        chord.release()?;
        assert_eq!(view.borrow().mode, Mode::Ask);
        let held = Held::Key(keyboard::scan("KeyA").unwrap());
        assert_eq!(recorded.lock().unwrap().events, [Action::Held(held, true), Action::Held(held, false)]);
        desktop.close();
    }
    let (again, _) = desktop();
    again.set_shortcut(selected.unwrap())?;
    again.close();
    Ok(())
}

#[cfg(all(feature = "capture", target_os = "linux"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires isolated desktop Portal consent, cancellation marker and actual shortcut activation"]
async fn linux_global_shortcut_cancels_revokes_and_closes() -> Result<()> {
    let stage = std::env::var("PIIK_LINUX_SHORTCUT_STAGE")?;
    let cancel = std::env::var("PIIK_LINUX_SHORTCUT_CANCEL")?;
    let (desktop, recording) = desktop();
    let (source, mut replies, mut view) = source(&desktop);
    tokio::time::timeout(Duration::from_secs(10), async {
        while !view.borrow().can_set_stop_shortcut {
            view.changed().await?;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    assert_eq!(view.borrow().stop_shortcut_label, Some(None));
    assert!(view.borrow().stop_shortcut.is_none());
    let pending = source.set_shortcut(10)?;
    std::fs::write(&stage, "cancel-pending")?;
    tokio::time::timeout(Duration::from_secs(90), async {
        while !std::path::Path::new(&cancel).exists() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await?;
    source.set_mode(Mode::Off)?;
    assert!(tokio::time::timeout(Duration::from_secs(5), pending)
        .await?
        .is_err());
    assert_eq!(view.borrow().stop_shortcut_label, Some(None));

    std::fs::write(&stage, "approve")?;
    tokio::time::timeout(Duration::from_secs(90), source.set_shortcut(10)?).await??;
    let label = view
        .borrow()
        .stop_shortcut_label
        .clone()
        .flatten()
        .ok_or_else(|| anyhow!("missing actual shortcut"))?;
    source.set_shortcut(10)?.await?;
    source.set_mode(Mode::Room)?;
    let mut client = Client::new(&source);
    client.send(&source, json!({"type":"request","intent":Uuid::new_v4()}));
    let state = client.state(&mut replies);
    assert_eq!(state["state"], "active");
    client.send(
        &source,
        json!({"type":"key","code":"KeyA","down":true,"grant":state["grant"]}),
    );
    std::fs::write(&stage, format!("activate:{label}"))?;
    tokio::time::timeout(Duration::from_secs(90), async {
        while view.borrow().mode != Mode::Ask || !view.borrow().requests.is_empty() {
            view.changed().await?;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    assert_eq!(
        recording.lock().unwrap().events.len(),
        2,
        "held key must be released by local stop"
    );
    assert_eq!(view.borrow().stop_shortcut, Some(10));
    assert_eq!(view.borrow().stop_shortcut_label, Some(Some(label)));
    assert!(
        source.run(|_, _| Ok(())).is_ok(),
        "stop preserves the source"
    );
    desktop.close();
    assert!(!desktop.1.view().available);
    assert!(desktop.1.view().key.is_none());
    std::fs::write(&stage, "complete")?;
    Ok(())
}

#[cfg(all(feature = "capture", target_os = "linux"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires the isolated desktop's owned input window and attended Portal consent"]
async fn linux_portal_grant_delivers_encrypted_input_to_owned_window() -> Result<()> {
    let events = std::env::var("PIIK_LINUX_INPUT_EVENTS")?;
    let before = std::fs::read_to_string(&events)?;
    ensure!(
        before.contains("piik-linux-input"),
        "owned input fixture is not ready"
    );
    let target = tokio::task::spawn_blocking(crate::capture::targets)
        .await??
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("no system picker"))?;
    let capture = crate::capture::Capture::start(target.clone(), 30)?;
    let desktop = Desktop::new();
    let (source, mut replies, _) = desktop.source(Uuid::new_v4(), Uuid::new_v4(), target)?;
    let control = capture.control();
    let authorized = source.clone();
    eprintln!("Input check: approve the owned screen, then its Remote Desktop permission");
    let result: Result<()> = async {
        tokio::time::timeout(Duration::from_secs(90), source.configure(Mode::Room, None, None,
            move |request| async move { control.authorize(authorized, request).await })?).await??;
        ensure!(source.has_endpoint(), "Portal input endpoint was not installed");
        let mut client = Client::new(&source);
        client.send(&source, json!({"type":"request","intent":Uuid::new_v4()}));
        let state = client.state(&mut replies);
        ensure!(state["state"] == "active", "controller is not active: {state}");
        let grant = state["grant"].as_str().ok_or_else(|| anyhow!("missing grant"))?;
        client.send(&source, json!({"type":"move","x":0.5,"y":0.5,"grant":grant}));
        for down in [true, false] {
            client.send(&source, json!({"type":"button","button":0,"down":down,"grant":grant}));
        }
        for code in ["KeyP", "KeyI", "KeyI", "KeyK", "Enter"] {
            for down in [true, false] {
                client.send(&source, json!({"type":"key","code":code,"down":down,"grant":grant}));
            }
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let actual = std::fs::read_to_string(&events)?;
                let actual = &actual[before.len()..];
                if actual.contains("\"text\": \"piik\"") && actual.contains("\"key\": \"Return\"")
                    && actual.contains("\"event\": \"button-press\"") && actual.contains("\"event\": \"motion\"") {
                    eprintln!("Input check: the owned GTK window received piik, Enter, mouse motion and click");
                    return Ok::<_, anyhow::Error>(());
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await??;
        Ok(())
    }.await;
    source.close();
    desktop.close();
    let stopped = tokio::task::spawn_blocking(move || capture.stop()).await?;
    result.and(stopped)
}
