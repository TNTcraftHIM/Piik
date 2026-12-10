#![cfg(feature = "sqlite")]
#[allow(dead_code)]
mod support;
use piik_core::{
    conversation::ConversationCommand,
    forwarding::ForwardingBudget,
    host::{ServiceEndpoint, TransitMode, TransitPolicy},
    wire::{Event, ReplyResult, RoomAccess},
    AttachmentDescriptor,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use support::RoomNetwork;
use uuid::Uuid;
const N: usize = 8;
fn command(net: &mut RoomNetwork, s: Uuid, v: Value) {
    command_at(net, s, v, 100);
}
fn command_at(net: &mut RoomNetwork, s: Uuid, v: Value, now: u64) {
    let kind = v["type"].as_str().unwrap().to_owned();
    let out = net.command_at(s, v, now);
    let errors: Vec<_> = out
        .events
        .iter()
        .filter_map(|(_, e)| match e {
            Event::Error { code, .. }
            | Event::Reply {
                result: ReplyResult::Error { code },
                ..
            } => Some(code),
            _ => None,
        })
        .collect();
    assert!(errors.is_empty(), "{kind}:{errors:?}");
}
fn join(net: &mut RoomNetwork, s: Uuid, c: Option<&str>, owner: bool) -> (Uuid, String) {
    net.command(s,json!({"type":"join","name":"Generated peer","credential":c,"ownerKey":owner.then_some("owner")})).events.into_iter().find_map(|(_,e)|match e{Event::Welcome{session_id,credential,..}=>Some((session_id,credential)),_=>None}).unwrap()
}
struct Net {
    net: RoomNetwork,
    sockets: [Uuid; N],
    sessions: [Uuid; N],
    room: String,
    seen: BTreeSet<Uuid>,
    direct: bool,
    reverse: bool,
    mixed: bool,
    linked_auto: bool,
    observed: BTreeSet<(usize, usize)>,
}
impl Net {
    fn new() -> Self {
        Self::with_linked_auto(false)
    }

    fn with_linked_auto(linked_auto: bool) -> Self {
        let mut net = RoomNetwork::new();
        let sockets = [(); N].map(|_| Uuid::new_v4());
        let (a, ca) = join(&mut net, sockets[0], None, false);
        let na = if linked_auto {
            net.command(sockets[1], json!({"type":"join","name":"App","credential":ca,"appForwardingLimit":null}))
                .events.into_iter().find_map(|(_, e)| match e {
                    Event::Welcome { session_id, .. } => Some(session_id),
                    _ => None,
                }).unwrap()
        } else {
            join(&mut net, sockets[1], Some(&ca), false).0
        };
        let (b, cb) = join(&mut net, sockets[3], None, false);
        let (nb, _) = join(&mut net, sockets[2], Some(&cb), false);
        let (s, _) = join(&mut net, sockets[4], None, true);
        let (x, _) = join(&mut net, sockets[5], None, false);
        let (y, _) = join(&mut net, sockets[6], None, false);
        let (unlinked, _) = join(&mut net, sockets[7], Some(&cb), false);
        let sessions = [a, na, nb, b, s, x, y, unlinked];
        let room = net.create(sockets[0], RoomAccess::Public, false);
        for (i, j) in [(0, 1), (3, 2)] {
            command(
                &mut net,
                sockets[i],
                json!({"type":"set_helper","helperSessionId":sessions[j]}),
            );
        }
        Self {
            net,
            sockets,
            sessions,
            room,
            seen: BTreeSet::new(),
            direct: false,
            reverse: false,
            mixed: false,
            linked_auto,
            observed: BTreeSet::new(),
        }
    }
    fn policy(&mut self, mode: TransitMode) {
        self.net
            .authority
            .set_transit_policy(TransitPolicy::uniform(mode));
        let effect = self.net.authority.set_service_endpoint(
            Some(ServiceEndpoint {
                session_id: self.sessions[4],
                connection_id: self.sockets[4],
            }),
            100,
        );
        self.net.deliver(effect);
    }
    fn settle(&mut self) {
        let (linked_auto, reverse, mixed, direct) =
            (self.linked_auto, self.reverse, self.mixed, self.direct);
        self.settle_links(100, |edge| {
            if linked_auto {
                [(0, 1), (0, 3), (0, 5), (1, 6), (1, 7)].contains(&edge)
            } else if reverse {
                [(0, 1), (0, 4), (2, 4), (2, 3)].contains(&edge)
            } else if mixed {
                [(0, 1), (1, 2), (2, 3), (2, 5), (2, 6), (1, 7)].contains(&edge)
            } else if direct {
                // This control makes the Apps' service legs unavailable, so a
                // retained working helper route cannot mask Browser independence.
                [(0, 1), (1, 2), (2, 3), (0, 4), (3, 4)].contains(&edge)
            } else {
                [(0, 1), (1, 2), (2, 3), (1, 4), (2, 4)].contains(&edge)
            }
        });
    }

    fn settle_links(&mut self, now: u64, connects: impl Fn((usize, usize)) -> bool) {
        let mut turns = 0;
        while let Some((a, pair, peer)) = self.sockets.iter().enumerate().find_map(|(a, s)| {
            self.net
                .state(*s)
                .pairs
                .iter()
                .find(|p| !self.seen.contains(&p.id))
                .map(|p| (a, p.id, p.peer_id))
        }) {
            turns += 1;
            assert!(turns < 100, "fixture did not settle");
            self.seen.insert(pair);
            let b = self.sessions.iter().position(|s| *s == peer).unwrap();
            let edge = (a.min(b), a.max(b));
            self.observed.insert(edge);
            if connects(edge) {
                for i in [a, b] {
                    command_at(
                        &mut self.net,
                        self.sockets[i],
                        json!({"type":"link_state","pairId":pair,"state":"connected"}),
                        now,
                    );
                }
            } else {
                command_at(
                    &mut self.net,
                    self.sockets[a],
                    json!({"type":"link_state","pairId":pair,"state":"failed"}),
                    now,
                );
            }
        }
    }
    fn voice(&mut self) -> Uuid {
        for i in [0, 3] {
            command(
                &mut self.net,
                self.sockets[i],
                json!({"type":"voice","roomId":self.room,"joined":true,"muted":i!=0,"deafened":false}),
            );
        }
        let pubid = Uuid::new_v4();
        command(
            &mut self.net,
            self.sockets[0],
            json!({"type":"publish","publication":{"id":pubid,"roomId":self.room,"kind":"voice"}}),
        );
        pubid
    }
    fn file(&mut self) -> Uuid {
        let a = AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "generated.bin".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: piik_core::attachment::sha256_hex(b"abc"),
        };
        assert!(self
            .net
            .peer_request(
                self.sockets[0],
                &self.room,
                ConversationCommand::Chat {
                    mentions: vec![],
                    reply: None,
                    inline_images: Default::default(),
                    text: "generated".into(),
                    nonce: "file".into(),
                    attachments: vec![a.clone()]
                }
            )
            .result
            .is_ok());
        command(
            &mut self.net,
            self.sockets[0],
            json!({"type":"file_offer","roomId":self.room,"messageSeq":1,"attachmentId":a.id,"sha256":a.sha256,"available":true}),
        );
        command(
            &mut self.net,
            self.sockets[3],
            json!({"type":"file_receive","roomId":self.room,"messageSeq":1,"attachmentId":a.id,"enabled":true}),
        );
        a.id
    }
    fn watch(&mut self, source: usize) -> Uuid {
        let id = Uuid::new_v4();
        command(
            &mut self.net,
            self.sockets[0],
            json!({"type":"start_watch","roomId":self.room,"id":id,"source":{"kind":"media","url":"https://example.com/generated.mp4"},"playback":{"timeline":"media","position":0,"paused":false,"rate":1,"anchorTime":100},"byteSource":{"sessionId":self.sessions[source],"resourceId":Uuid::new_v4(),"format":"file"}}),
        );
        command(
            &mut self.net,
            self.sockets[3],
            json!({"type":"join_watch","roomId":self.room,"id":id,"mode":"peer"}),
        );
        id
    }
    fn screen(&mut self, publisher: usize) -> Uuid {
        let id = Uuid::new_v4();
        command(
            &mut self.net,
            self.sockets[publisher],
            json!({"type":"publish","publication":{"id":id,"roomId":self.room,"kind":"screen","source":{"kind":"screen","name":null},"videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":30,"maxBitrate":2500000},"degradationPreference":"balanced"}}}),
        );
        command(
            &mut self.net,
            self.sockets[3],
            json!({"type":"subscribe","publicationId":id,"enabled":true}),
        );
        id
    }
    fn prove_screen(&mut self, id: Uuid) {
        for _ in 0..6 {
            self.settle();
            let reports: Vec<_> = self
                .sockets
                .iter()
                .enumerate()
                .flat_map(|(i, s)| {
                    self.net.state(*s).pairs.iter().flat_map(move |p| {
                        p.incoming
                            .iter()
                            .filter(move |f| f.publication_id == id)
                            .map(move |f| (i, p.id, f.id))
                    })
                })
                .collect();
            for (i, p, f) in reports {
                command(
                    &mut self.net,
                    self.sockets[i],
                    json!({"type":"flow_state","pairId":p,"flowId":f,"state":if i==3{"decoded"}else{"forwardable"}}),
                );
            }
        }
    }
    fn edges(&self, kind: &str, id: Uuid) -> Vec<(usize, usize)> {
        let mut r = Vec::new();
        for (i, s) in self.sockets.iter().enumerate() {
            let snap = self.net.state(*s);
            if kind == "voice" || kind == "screen" {
                for p in &snap.pairs {
                    for f in &p.outgoing {
                        if f.publication_id == id && f.selected {
                            r.push((
                                i,
                                self.sessions.iter().position(|x| *x == p.peer_id).unwrap(),
                            ));
                        }
                    }
                }
            } else if kind == "file" {
                for p in &snap.files {
                    if p.attachment.id == id {
                        r.extend(p.downstream.iter().map(|peer| {
                            (i, self.sessions.iter().position(|x| x == peer).unwrap())
                        }));
                    }
                }
            } else {
                for p in &snap.watch_bytes {
                    if p.activity_id == id {
                        r.extend(p.downstream.iter().map(|peer| {
                            (i, self.sessions.iter().position(|x| x == peer).unwrap())
                        }));
                    }
                }
            }
        }
        r.sort();
        r
    }
    fn budget(&self, node: usize, kind: &str, id: Uuid, limit: u32) -> (BTreeSet<Uuid>, Vec<piik_core::wire::Command>) {
        let mut snapshot = self.net.state(self.sockets[node]).clone();
        let mut budget = ForwardingBudget::default();
        let commands = budget.apply(Some(limit), &mut snapshot);
        let mut retained = self.net.state(self.sockets[node]).clone();
        budget.apply_retained(Some(limit), &mut retained);
        assert_eq!(json!(retained.pairs), json!(snapshot.pairs));
        assert!(retained.files == snapshot.files);
        assert_eq!(retained.watch_bytes, snapshot.watch_bytes);
        let retained = if kind == "voice" || kind.ends_with("screen") {
            snapshot.pairs.iter().filter(|pair| {
                pair.outgoing.iter().any(|flow| flow.publication_id == id)
            }).map(|pair| pair.peer_id).collect()
        } else if kind == "file" {
            snapshot.files.iter().filter(|plan| plan.attachment.id == id)
                .flat_map(|plan| plan.downstream.iter().copied()).collect()
        } else {
            snapshot.watch_bytes.iter().filter(|plan| plan.activity_id == id)
                .flat_map(|plan| plan.downstream.iter().copied()).collect()
        };
        (retained, commands)
    }
}

impl Net {
    fn start(&mut self, kind: &str) -> Uuid {
        match kind {
            "native-screen" => self.screen(1),
            "browser-screen" => self.screen(0),
            "voice" => self.voice(),
            "file" => self.file(),
            "watch" => self.watch(0),
            "native-watch" => self.watch(1),
            _ => panic!("unknown fixture activity"),
        }
    }
    fn settle_activity(&mut self, kind: &str, id: Uuid) {
        if kind.ends_with("screen") {
            self.prove_screen(id)
        } else {
            self.settle()
        }
    }
    fn activity_edges(&self, kind: &str, id: Uuid) -> Vec<(usize, usize)> {
        self.edges(
            if kind.ends_with("screen") {
                "screen"
            } else {
                kind
            },
            id,
        )
    }
    fn set_limit(&mut self, endpoint: usize, capacity: u32) {
        command(&mut self.net, self.sockets[endpoint],
            json!({"type":"relay_capacity","roomId":self.room,"capacity":capacity}));
    }

    fn receive(&mut self, kind: &str, id: Uuid, endpoint: usize) {
        let intent = match kind {
            "file" => json!({"type":"file_receive","roomId":self.room,"messageSeq":1,"attachmentId":id,"enabled":true}),
            "voice" => json!({"type":"voice","roomId":self.room,"joined":true,"muted":true,"deafened":false}),
            kind if kind.ends_with("screen") => json!({"type":"subscribe","publicationId":id,"enabled":true}),
            _ => json!({"type":"join_watch","roomId":self.room,"id":id,"mode":"peer"}),
        };
        command(&mut self.net, self.sockets[endpoint], intent);
    }

    fn assert_required_path(&self, kind: &str, id: Uuid) {
        let want = if kind.starts_with("native-") {
            vec![(1, 4), (2, 3), (4, 2)]
        } else {
            vec![(0, 1), (1, 4), (2, 3), (4, 2)]
        };
        assert_eq!(self.activity_edges(kind, id), want, "{kind}");
        for endpoint in [1, 2] {
            assert!(
                self.net
                    .state(self.sockets[endpoint])
                    .voice
                    .iter()
                    .all(|v| v.session_id != self.sessions[endpoint]),
                "helper must not acquire a microphone"
            );
        }
        if !kind.ends_with("screen") {
            assert!(
                self.sockets.iter().all(|s| self
                    .net
                    .state(*s)
                    .pairs
                    .iter()
                    .flat_map(|p| &p.outgoing)
                    .filter(|f| f.publication_id == id)
                    .all(|f| !f.presentation)),
                "voice is not a presentation flag"
            );
        }
    }
}

#[test]
fn required_business_uses_approved_local_carriage_at_both_ends() {
    for kind in ["native-screen", "browser-screen", "voice", "file", "watch", "native-watch"] {
        let mut n = Net::new();
        n.policy(TransitMode::Required);
        let id = n.start(kind);
        if kind == "file" {
            let plan = n
                .net
                .state(n.sockets[3])
                .files
                .iter()
                .find(|p| p.attachment.id == id)
                .unwrap();
            assert_eq!(
                plan.source_id,
                Some(n.sessions[0]),
                "cold holder identity must exist before routing"
            );
            assert_eq!(plan.upstream, None);
        }
        n.settle_activity(kind, id);
        n.assert_required_path(kind, id);
        assert!(
            n.observed.contains(&(1, 4)) && n.observed.contains(&(2, 4)),
            "both App service legs must be demanded from cold intent"
        );
        println!("required {kind}: {:?}", n.activity_edges(kind, id));
        let effect = n.net.authority.set_service_endpoint(None, 100);
        n.net.deliver(effect);
        n.settle_activity(kind, id);
        assert!(
            !n.activity_edges(kind, id).iter().any(|(_, to)| *to == 3),
            "service withdrawal cannot use the known inter-user shortcut: {kind}"
        );
        n.policy(TransitMode::Required);
        n.settle_activity(kind, id);
        n.assert_required_path(kind, id);
        command(
            &mut n.net,
            n.sockets[3],
            json!({"type":"set_helper","helperSessionId":null}),
        );
        n.settle_activity(kind, id);
        assert!(
            !n.activity_edges(kind, id).iter().any(|(_, to)| *to == 3),
            "same-user alone cannot substitute for a receiver binding: {kind}"
        );
    }
}

#[test]
fn required_local_carriage_is_available_with_personal_zero_on_both_helpers() {
    for kind in ["native-screen", "browser-screen", "voice", "file", "watch", "native-watch"] {
        let mut n = Net::new();
        n.policy(TransitMode::Required);
        for helper in [1, 2] {
            n.set_limit(helper, 0);
        }
        let id = n.start(kind);
        n.settle_activity(kind, id);
        n.assert_required_path(kind, id);
        for (helper, target) in [(1, 4), (2, 3)] {
            let (outputs, refusals) = n.budget(helper, kind, id, 0);
            assert_eq!(outputs, [n.sessions[target]].into(), "{kind}: {helper}");
            assert!(refusals.is_empty(), "{kind}: {helper}: {}", json!(refusals));
        }
    }
}

#[test]
fn an_approved_page_can_carry_its_native_source_at_zero() {
    for kind in ["native-screen", "native-watch"] {
        let mut n = Net::new();
        n.reverse = true;
        n.policy(TransitMode::Required);
        n.set_limit(0, 0);
        n.set_limit(2, 0);
        let id = n.start(kind);
        if kind == "native-screen" {
            // This Browser both displays its partner's source and originates a WAN copy.
            n.receive(kind, id, 0);
        }
        n.settle_activity(kind, id);
        assert_eq!(n.activity_edges(kind, id), vec![(0, 4), (1, 0), (2, 3), (4, 2)], "{kind}");
        let (outputs, refusals) = n.budget(0, kind, id, 0);
        assert_eq!(outputs, [n.sessions[4]].into(), "{kind}");
        assert!(refusals.is_empty(), "{kind}: {}", json!(refusals));
        command(&mut n.net, n.sockets[0], json!({"type":"set_helper","helperSessionId":null}));
        n.settle_activity(kind, id);
        assert!(n.activity_edges(kind, id).is_empty(), "{kind}");
    }
}

#[test]
fn required_carriage_does_not_depend_on_a_linked_app() {
    for kind in ["browser-screen", "voice", "file", "watch"] {
        let mut n = Net::new();
        n.direct = true;
        n.policy(TransitMode::Required);
        let id = n.start(kind);
        n.settle_activity(kind, id);
        assert_eq!(
            n.activity_edges(kind, id),
            vec![(0, 4), (4, 3)],
            "a usable Browser does not depend on the App: {kind}"
        );
    }
}

#[test]
fn failed_linked_display_recovers_while_the_browser_keeps_playing() {
    let mut n = Net::new();
    command(&mut n.net, n.sockets[3], json!({"type":"set_helper","helperSessionId":null}));
    let screen = n.screen(0);
    let link = |n: &Net, sender: usize, receiver: usize| {
        n.net.state(n.sockets[receiver]).pairs.iter()
            .find(|p| p.peer_id == n.sessions[sender])
            .map(|p| p.id)
    };
    let prove = |n: &mut Net, sender: usize, receiver: usize, proof: &str, now: u64| {
        let pair = link(n, sender, receiver).expect("transport exists");
        let flow = n.net.state(n.sockets[receiver]).pairs.iter()
            .find(|p| p.id == pair).unwrap().incoming.iter()
            .find(|f| f.publication_id == screen).expect("input is prepared").id;
        command_at(&mut n.net, n.sockets[receiver],
            json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":proof}), now);
    };

    let direct = link(&n, 0, 3).expect("Browser transport was offered");
    for endpoint in [0, 3] {
        command(&mut n.net, n.sockets[endpoint],
            json!({"type":"link_state","pairId":direct,"state":"connected"}));
    }
    n.seen.insert(direct);
    prove(&mut n, 0, 3, "decoded", 100);

    command(&mut n.net, n.sockets[3],
        json!({"type":"set_helper","helperSessionId":n.sessions[2]}));
    n.receive("browser-screen", screen, 3);
    n.settle_links(100, |edge| [(0, 2), (0, 3)].contains(&edge));
    assert!(n.observed.contains(&(2, 3)), "the original display transport was attempted");
    assert!(n.edges("screen", screen).contains(&(0, 3)));
    assert!(link(&n, 2, 3).is_none(), "the failed transport was retired");

    let retry_at = 5_100;
    let due = n.net.authority.expire(retry_at);
    n.net.deliver(due);
    let retried = link(&n, 2, 3).expect("a playing fallback still needs the local display transport");
    n.settle_links(retry_at, |edge| [(0, 2), (0, 3), (2, 3)].contains(&edge));
    prove(&mut n, 0, 2, "forwardable", retry_at);
    assert!(n.edges("screen", screen).contains(&(0, 3)), "old picture remains selected during preparation");
    assert!(!n.edges("screen", screen).contains(&(2, 3)), "App transport and forwarding proof cannot replace decoded Browser proof");
    prove(&mut n, 2, 3, "decoded", retry_at);
    assert!(n.edges("screen", screen).contains(&(0, 3)), "the incumbent stays selected until presentation proof");
    prove(&mut n, 2, 3, "switch_ready", retry_at);
    assert_eq!(n.edges("screen", screen), [(0, 2), (2, 3)]);

    let next = n.net.authority.expire(retry_at + 5_000);
    n.net.deliver(next);
    assert_eq!(link(&n, 2, 3), Some(retried), "the selected display keeps its working pair");
    assert_eq!(n.edges("screen", screen), [(0, 2), (2, 3)]);
}

#[test]
fn linked_app_capture_keeps_its_selected_local_display() {
    let mut n = Net::new();
    n.mixed = true;
    let screen = n.screen(2);
    n.prove_screen(screen);
    let display_pair = |n: &Net| {
        n.net.state(n.sockets[3]).pairs.iter()
            .find(|p| p.peer_id == n.sessions[2]).unwrap().id
    };
    let before = display_pair(&n);
    assert_eq!(n.edges("screen", screen), [(2, 3)]);

    let due = n.net.authority.expire(5_100);
    n.net.deliver(due);
    assert_eq!(display_pair(&n), before);
    assert_eq!(n.edges("screen", screen), [(2, 3)]);
}

#[test]
fn linked_final_delivery_does_not_use_a_slot_or_exempt_other_outputs() {
    for kind in ["native-screen", "browser-screen", "voice", "file", "watch", "native-watch"] {
        let mut n = Net::new();
        n.mixed = true;
        let id = n.start(kind);
        for endpoint in [5, 6, 7] {
            n.receive(kind, id, endpoint);
        }
        n.settle_activity(kind, id);
        let raw = n.activity_edges(kind, id);
        assert!(raw.contains(&(1, 7)), "{kind}: {raw:?}");
        assert!([3, 5, 6].iter().all(|peer| raw.contains(&(2, *peer))), "{kind}: {raw:?}");

        for (limit, want_refused) in [(0, 2), (1, 1)] {
            let (outputs, refusals) = n.budget(2, kind, id, limit);
            assert!(outputs.contains(&n.sessions[3]), "{kind}: limit {limit}");
            assert_eq!(outputs.len(), 1 + limit as usize, "{kind}: limit {limit}");
            assert_eq!(refusals.len(), want_refused, "{kind}: limit {limit}: {}", json!(refusals));
        }
        for limit in [1, 0] {
            n.set_limit(2, limit);
            n.settle_activity(kind, id);
            let edges = n.activity_edges(kind, id);
            assert!(edges.contains(&(2, 3)) && edges.contains(&(1, 7)), "{kind}: {edges:?}");
            assert_eq!(edges.iter().filter(|&&(sender, _)| sender == 2).count(), 1 + limit as usize,
                "{kind}: limit {limit}: {edges:?}");
        }
        command(&mut n.net, n.sockets[3], json!({"type":"set_helper","helperSessionId":null}));
        n.settle_activity(kind, id);
        let edges = n.activity_edges(kind, id);
        assert!(edges.contains(&(1, 7)) && !edges.iter().any(|&(_, to)| to == 3), "{kind}: {edges:?}");
    }
}

#[test]
fn a_recipient_and_its_linked_helper_cannot_supply_the_uploaders_file() {
    let mut n = Net::new();
    let id = n.file();
    let sha = piik_core::attachment::sha256_hex(b"abc");
    for endpoint in [2, 3] {
        let out = n.net.command(n.sockets[endpoint], json!({"type":"file_offer","roomId":n.room,
            "messageSeq":1,"attachmentId":id,"sha256":sha,"available":true,"requestId":"offer"}));
        assert!(out.events.iter().any(|(_, e)| matches!(e, Event::Reply {
            result: ReplyResult::Error { code }, .. } if code == "forbidden")));
    }
}

#[test]
fn required_source_binding_is_not_an_identity_wide_proxy() {
    for kind in ["browser-screen", "voice", "file", "watch"] {
        let mut n = Net::new();
        n.policy(TransitMode::Required);
        let id = n.start(kind);
        n.settle_activity(kind, id);
        n.assert_required_path(kind, id);
        command(
            &mut n.net,
            n.sockets[0],
            json!({"type":"set_helper","helperSessionId":null}),
        );
        n.settle_activity(kind, id);
        assert!(
            !n.activity_edges(kind, id).iter().any(|(_, to)| *to == 3),
            "source's same-user endpoint cannot proxy without its binding: {kind}"
        );
    }
}

#[test]
fn required_bytes_do_not_borrow_a_voice_shortcut_after_service_withdrawal() {
    for kind in ["file", "watch"] {
        let mut n = Net::new();
        let voice = n.voice();
        n.settle();
        let voice_path = vec![(0, 1), (1, 2), (2, 3)];
        assert_eq!(n.activity_edges("voice", voice), voice_path);
        n.net.authority.set_transit_policy(TransitPolicy {
            screen: TransitMode::Off,
            voice: TransitMode::Off,
            files: TransitMode::Required,
        });
        let service = Some(ServiceEndpoint {
            session_id: n.sessions[4],
            connection_id: n.sockets[4],
        });
        let effect = n.net.authority.set_service_endpoint(service, 100);
        n.net.deliver(effect);
        let bytes = n.start(kind);
        n.settle();
        n.assert_required_path(kind, bytes);
        assert_eq!(n.activity_edges("voice", voice), voice_path);
        let effect = n.net.authority.set_service_endpoint(None, 100);
        n.net.deliver(effect);
        n.settle();
        assert_eq!(n.activity_edges("voice", voice), voice_path,
            "the exact inter-user App pair remains in active P2P use");
        assert!(!n.activity_edges(kind, bytes).iter().any(|(_, receiver)| *receiver == 3),
            "required bytes cannot use the confirmed voice shortcut: {kind}");
    }
}

#[test]
fn required_local_source_survives_domain_pruning_without_a_service() {
    for kind in ["native-screen", "browser-screen", "voice", "file", "watch"] {
        let mut n = Net::new();
        n.net.authority.set_transit_policy(TransitPolicy::uniform(TransitMode::Required));
        let effect = n.net.authority.set_service_endpoint(None, 100);
        n.net.deliver(effect);
        let id = match kind {
            "native-screen" => {
                let id = n.screen(1);
                command(&mut n.net, n.sockets[0], json!({"type":"subscribe","publicationId":id,"enabled":true}));
                id
            }
            "browser-screen" => {
                let id = n.screen(0);
                command(&mut n.net, n.sockets[1], json!({"type":"subscribe","publicationId":id,"enabled":true}));
                id
            }
            "voice" => {
                let id = n.voice();
                // This App is deliberately a real local listener in this case,
                // unlike transport-only helpers in the other controls.
                command(&mut n.net, n.sockets[1], json!({"type":"voice","roomId":n.room,"joined":true,"muted":true,"deafened":false}));
                id
            }
            "file" => {
                let id = n.file();
                command(&mut n.net, n.sockets[1], json!({"type":"file_receive","roomId":n.room,"messageSeq":1,"attachmentId":id,"enabled":true}));
                id
            }
            "watch" => {
                let id = n.watch(0);
                command(&mut n.net, n.sockets[1], json!({"type":"join_watch","roomId":n.room,"id":id,"mode":"peer"}));
                id
            }
            _ => unreachable!(),
        };
        n.settle_activity(kind,id);
        let expected = if kind == "native-screen" { vec![(1,0)] } else { vec![(0,1)] };
        assert_eq!(n.activity_edges(kind,id),expected,"real local source lost without service: {kind}");
        // Force a fresh Domain projection pass, not just RoomRuntime output.
        let effect = n.net.authority.set_service_endpoint(None, 101);
        n.net.deliver(effect);
        assert_eq!(n.activity_edges(kind,id),expected,"Domain pruned local source: {kind}");
        n.policy(TransitMode::Required);
        n.settle_activity(kind,id);
        assert!(n.activity_edges(kind,id).iter().any(|(_,receiver)|*receiver==3));
        let effect = n.net.authority.set_service_endpoint(None,102);
        n.net.deliver(effect);
        n.settle_activity(kind,id);
        assert_eq!(n.activity_edges(kind,id),expected,"local source must survive service withdrawal: {kind}");
    }
}

#[test]
fn domain_service_withdrawal_retires_local_tail_before_the_writer_responds() {
    for kind in ["voice", "file", "watch"] {
        let mut n = Net::new();
        n.policy(TransitMode::Required);
        let id = n.start(kind);
        n.settle_activity(kind,id);
        n.assert_required_path(kind,id);
        // Hold the real writer's next turn. These are the Authority's immediate
        // published snapshots while its old room projection is being retired.
        let effects = n.net.authority.set_service_endpoint(None,101);
        let mut saw_target_state = false;
        for (socket,event) in &effects.events {
            if let Event::State{state} = event {
                if *socket == n.sockets[2] {
                    saw_target_state = true;
                    if kind == "voice" {
                        assert!(state.pairs.iter().flat_map(|p|&p.outgoing).all(|f|f.publication_id!=id),
                            "local voice tail outlived its service input");
                    } else if kind == "file" {
                        assert!(state.files.iter().filter(|p|p.attachment.id==id).all(|p|p.downstream.is_empty()),
                            "local file tail outlived its service input");
                    } else {
                        assert!(state.watch_bytes.iter().filter(|p|p.activity_id==id).all(|p|p.downstream.is_empty()),
                            "local watch tail outlived its service input");
                    }
                }
            }
        }
        assert!(saw_target_state, "target must receive an immediate Authority snapshot");
        n.net.deliver(effects);
        n.settle_activity(kind,id);
        assert!(!n.activity_edges(kind,id).iter().any(|(_,receiver)|*receiver==3));
    }
}

#[test]
fn proposed_browser_and_app_screen_copies_share_actual_startup_and_writer_refusal() {
    let mut n = Net::with_linked_auto(true);
    let screen = n.screen(0);
    for viewer in [5, 6, 7] {
        n.receive("browser-screen", screen, viewer);
    }
    n.settle();
    let raw = n.activity_edges("screen", screen);
    assert_eq!(raw, [(0, 1), (0, 3), (0, 5), (1, 6), (1, 7)]);

    let state = |n: &Net, endpoint: usize| n.net.state(n.sockets[endpoint]).clone();
    let mut page = ForwardingBudget::default();
    let mut app = ForwardingBudget::default();
    let (mut browser_state, mut native_state) = (state(&n, 0), state(&n, 1));
    assert!(page.apply(None, &mut browser_state).is_empty());
    assert!(app.apply(None, &mut native_state).is_empty());
    assert_eq!([&browser_state, &native_state].into_iter().map(|snapshot| {
        snapshot.pairs.iter().flat_map(|pair| &pair.outgoing).filter(|flow| {
            flow.publication_id == screen && !snapshot.linked_outputs.local_media.contains(&flow.id)
        }).count()
    }).sum::<usize>(), 2);
    let (endpoint, runtime, pending) = if let Some(check) = page.pending_screen_copy() {
        assert!(app.pending_screen_copy().is_none());
        (0, &mut page, check)
    } else {
        let check = app.pending_screen_copy().expect("one exact sender owns the extra check");
        (1, &mut app, check)
    };
    let target = state(&n, endpoint).pairs.iter().find(|p| p.id == pending.pair_id).unwrap().peer_id;
    assert!(runtime.resolve_screen_copy(pending, false));
    let refusal = runtime.apply(None, &mut state(&n, endpoint));
    assert_eq!(refusal.len(), 1);
    assert!(matches!(refusal[0], piik_core::wire::Command::ScreenCopyChecked { answer: piik_core::wire::ScreenCopyAnswer::Candidate { fits: false, .. }, .. }));
    command(&mut n.net, n.sockets[endpoint], serde_json::to_value(&refusal[0]).unwrap());
    assert!(!n.activity_edges("screen", screen).iter().any(|(sender, receiver)| {
        *sender == endpoint && n.sessions[*receiver] == target
    }), "the writer retires that exact branch");
    command(&mut n.net, n.sockets[0], json!({"type":"set_helper","helperSessionId":null}));
    assert!(state(&n, 0).linked_forwarding.is_none());
    let old_answer = json!({"type":"screen_copy_checked","checkId":pending.check_id,
        "answer":{"kind":"candidate","pairId":pending.pair_id,"flowId":pending.flow_id,"fits":true}});
    command(&mut n.net, n.sockets[endpoint], old_answer);
}


#[test]
fn linked_screen_reference_is_answered_by_the_measured_browser_for_the_native_copy() {
    use piik_core::wire::{Command, ScreenCopyAnswer};
    let mut n = Net::with_linked_auto(true);
    let screen = n.screen(0);
    n.receive("browser-screen", screen, 5);
    n.prove_screen(screen);
    let raw = |n: &Net, i: usize| n.net.state(n.sockets[i]).clone();
    let mut page = ForwardingBudget::default();
    let mut app = ForwardingBudget::default();
    assert_eq!(n.activity_edges("screen", screen), [(0,3), (0,5)]);
    assert!(page.apply(None, &mut raw(&n, 0)).is_empty());

    n.receive("browser-screen", screen, 6);
    n.settle();
    let input = raw(&n, 1).pairs.iter().find_map(|p| {
        p.incoming.iter().find(|f| f.publication_id == screen).map(|f| (p.id, f.id))
    }).unwrap();
    command(&mut n.net, n.sockets[1], json!({"type":"flow_state","pairId":input.0,"flowId":input.1,"state":"forwardable"}));
    n.settle();
    assert!(n.activity_edges("screen", screen).contains(&(1, 6)));
    assert!(app.apply(None, &mut raw(&n, 1)).is_empty());
    let pending = app.pending_screen_copy().expect("actual Native candidate first");
    assert!(app.resolve_screen_copy_without_reference(pending, Some(50_000)));
    let commands = app.apply(None, &mut raw(&n, 1));
    assert!(matches!(commands.as_slice(), [Command::ScreenCopyChecked { answer: ScreenCopyAnswer::NeedsReference { .. }, .. }]));
    command(&mut n.net, n.sockets[1], serde_json::to_value(&commands[0]).unwrap());

    assert!(page.apply(None, &mut raw(&n, 0)).is_empty());
    let reference = page.pending_screen_reference().expect("same operation uses proven browser");
    assert_eq!(Some(reference.check_id), pending.check_id);
    assert_eq!(reference.cost_bps, 50_000);
    assert!(page.resolve_screen_reference(reference, Some(true)));
    let commands = page.apply(None, &mut raw(&n, 0));
    assert!(matches!(commands.as_slice(), [Command::ScreenCopyChecked { answer: ScreenCopyAnswer::Reference { fits: Some(true) }, .. }]));
    command(&mut n.net, n.sockets[0], serde_json::to_value(&commands[0]).unwrap());
    let mut granted = raw(&n, 1);
    assert!(app.apply(None, &mut granted).is_empty());
    assert!(granted.pairs.iter().flat_map(|pair| &pair.outgoing).any(|flow| flow.id == pending.flow_id));
    assert!(n.activity_edges("screen", screen).iter().any(|&(sender, receiver)| sender == 1 && receiver == 6));
}


#[test]
fn measured_group_refusal_retries_through_domain_route_wake_after_older_host_output() {
    use piik_core::{Effects, host::HostAction, wire::{Command, Request, ScreenCopyAnswer}};
    let mut n = Net::with_linked_auto(true);
    let screen = n.screen(0);
    n.receive("browser-screen", screen, 5);
    n.prove_screen(screen);
    let healthy = n.net.state(n.sockets[0]).pairs.iter().flat_map(|p| p.outgoing.iter())
        .filter(|f| f.publication_id == screen).map(|f| f.id).collect::<BTreeSet<_>>();
    assert_eq!(healthy.len(), 2);
    n.receive("browser-screen", screen, 6);
    n.settle();
    let raw = |n: &Net| n.net.state(n.sockets[1]).clone();
    let input = raw(&n).pairs.iter().find_map(|p| p.incoming.iter()
        .find(|f| f.publication_id == screen).map(|f| (p.id, f.id))).unwrap();
    command(&mut n.net, n.sockets[1], json!({"type":"flow_state","pairId":input.0,"flowId":input.1,"state":"forwardable"}));
    let mut budget = ForwardingBudget::default();
    budget.apply(None, &mut raw(&n));
    let rejected = budget.pending_screen_copy().expect("Native owns the extra request");
    let reject = Command::ScreenCopyChecked { check_id: rejected.check_id.unwrap(), answer: ScreenCopyAnswer::Candidate {
        pair_id: rejected.pair_id, flow_id: rejected.flow_id, fits: false,
    }};
    let parse = |value:Value| Request::parse(&value.to_string()).unwrap();
    let effects = n.net.authority.handle(n.sockets[1], parse(serde_json::to_value(reject).unwrap()), 100);
    let mut rest=Effects::default();let mut reject_input=None;
    for (socket,event) in effects.events { match event {
        Event::HostInput { room_id, input } if room_id==n.room => {
            assert!(matches!(input.action,HostAction::FlowState{state:piik_core::wire::FlowState::CapacityUnavailable,..}));
            reject_input=Some((socket,input));
        }
        other=>rest.events.push((socket,other)),
    }}
    n.net.deliver(rest);
    let (writer,input)=reject_input.expect("Domain refusal reaches the real room writer");
    let refused=n.net.host_turn(&n.room,input);
    let retry_at=refused.projection.next_route_deadline.expect("writer retains its ordinary repair deadline");
    n.net.command_at(writer,json!({"type":"host_output","roomId":n.room,"output":refused}),100);
    assert!(raw(&n).linked_forwarding.as_ref().unwrap().screen.as_ref().unwrap().checking.is_none());
    assert!(!n.activity_edges("screen",screen).contains(&(1,6)));

    // Generate a genuine earlier writer turn, but hold its output until after
    // Domain has issued the due RouteWake and raised the projection floor.
    let older=n.net.authority.handle(n.sockets[0],parse(json!({"type":"browse","roomId":n.room,"active":false,"requestId":"older-host-turn"})),retry_at-1);
    let mut rest=Effects::default();let mut old_input=None;
    for (socket,event) in older.events { match event {
        Event::HostInput{room_id,input} if room_id==n.room=>old_input=Some((socket,input)),
        other=>rest.events.push((socket,other)),
    }}
    n.net.deliver(rest);
    let (older_writer,input)=old_input.expect("older command has a real writer turn");
    let older_output=n.net.host_turn(&n.room,input);
    let due=n.net.authority.expire(retry_at);
    let mut rest=Effects::default();let mut wake=None;
    for (socket,event) in due.events { match event {
        Event::HostInput{room_id,input} if room_id==n.room && matches!(input.action,HostAction::RouteWake)=>wake=Some((socket,input)),
        other=>rest.events.push((socket,other)),
    }}
    n.net.deliver(rest);
    let (wake_writer,wake_input)=wake.expect("the existing Domain expiry emits RouteWake");
    assert!(older_output.revision < wake_input.revision);
    let old=n.net.command_at(older_writer,json!({"type":"host_output","roomId":n.room,"output":older_output}),retry_at);
    let older_done = |event: &Event| matches!(event,Event::Reply{request_id,result:ReplyResult::Done,..}
        if request_id=="older-host-turn");
    assert!(!old.events.iter().any(|(_,event)| older_done(event)),
        "success waits for a covering projection");
    assert!(raw(&n).linked_forwarding.as_ref().unwrap().screen.as_ref().unwrap().checking.is_none(),
        "old HostOutput cannot spend cleared refusal before the current route wake returns");
    let current=n.net.host_turn(&n.room,wake_input);
    let covered = n.net.command_at(wake_writer,json!({"type":"host_output","roomId":n.room,"output":current}),retry_at);
    assert!(covered.events.iter().any(|(_,event)| older_done(event)),
        "covering writer output settles the older successful command");
    budget.apply(None,&mut raw(&n));
    let fresh=budget.pending_screen_copy().expect("the same still-wanted receiver can be measured after room retry");
    assert_ne!(fresh.check_id,rejected.check_id);
    let old_answer=Command::ScreenCopyChecked{check_id:rejected.check_id.unwrap(),answer:ScreenCopyAnswer::Candidate{
        pair_id:rejected.pair_id,flow_id:rejected.flow_id,fits:true}};
    n.net.command_at(n.sockets[1],serde_json::to_value(old_answer).unwrap(),retry_at);
    assert!(!raw(&n).linked_forwarding.as_ref().unwrap().screen.as_ref().unwrap().granted.contains(&fresh.flow_id));
    let now_fits=Command::ScreenCopyChecked{check_id:fresh.check_id.unwrap(),answer:ScreenCopyAnswer::Candidate{
        pair_id:fresh.pair_id,flow_id:fresh.flow_id,fits:true}};
    n.net.command_at(n.sockets[1],serde_json::to_value(now_fits).unwrap(),retry_at);
    let mut accepted=raw(&n);budget.apply(None,&mut accepted);
    assert!(accepted.pairs.iter().flat_map(|p|&p.outgoing).any(|f|f.id==fresh.flow_id));
    let kept=n.net.state(n.sockets[0]).pairs.iter().flat_map(|p|p.outgoing.iter()).map(|f|f.id).collect::<BTreeSet<_>>();
    assert!(healthy.is_subset(&kept),"capacity retry preserves both proven startup outputs");
    // Source originals and linked source carriage are exempt from personal forwarding slots:
    // both page and app projections must leave group_admitted empty for own-source screens.
    let page_lf = n.net.state(n.sockets[0]).linked_forwarding.clone().unwrap();
    let app_lf = n.net.state(n.sockets[1]).linked_forwarding.clone().unwrap();
    assert!(page_lf.group_admitted.is_empty() && page_lf.group_selected.is_empty());
    assert!(app_lf.group_admitted.is_empty(),
        "own screen originals and linked source carriage must stay exempt from group_admitted");
}

#[test]
fn linked_auto_projects_only_granted_third_party_contributions_to_app_not_browser() {
    use piik_core::forwarding::ForwardingKind;
    let mut n = Net::with_linked_auto(true);
    // Peer 5 (third party) publishes a screen; Browser (0) receives from 5, forwards to 3 & internal helper 1,
    // and App (1) forwards to 6 & 7.
    let screen = n.screen(5);
    n.receive("third-party-screen", screen, 0);
    n.receive("third-party-screen", screen, 6);
    n.receive("third-party-screen", screen, 7);
    n.settle();
    let page_in = n.net.state(n.sockets[0]).pairs.iter().find_map(|p| p.incoming.iter()
        .find(|f| f.publication_id == screen).map(|f| (p.id, f.id))).unwrap();
    command(&mut n.net, n.sockets[0], json!({"type":"flow_state","pairId":page_in.0,"flowId":page_in.1,"state":"forwardable"}));
    n.settle();
    let app_in = n.net.state(n.sockets[1]).pairs.iter().find_map(|p| p.incoming.iter()
        .find(|f| f.publication_id == screen).map(|f| (p.id, f.id))).unwrap();
    command(&mut n.net, n.sockets[1], json!({"type":"flow_state","pairId":app_in.0,"flowId":app_in.1,"state":"forwardable"}));
    n.settle();
    let page_lf = n.net.state(n.sockets[0]).linked_forwarding.clone().unwrap();
    let app_lf = n.net.state(n.sockets[1]).linked_forwarding.clone().unwrap();
    assert!(page_lf.group_admitted.is_empty() && page_lf.group_selected.is_empty(),
        "Browser projection must never carry group candidate/selected rosters");
    // Only the 2 Auto-granted third-party screen recipients (not the 3rd ungranted candidate!) appear in group_admitted.
    let screen_slots: BTreeSet<_> = app_lf.group_admitted.iter().filter(|(_, k, _)| *k == ForwardingKind::Screen).copied().collect();
    assert_eq!(screen_slots.len(), 2, "only granted third-party Auto screen copies belong in group_admitted: {screen_slots:?}");
}
