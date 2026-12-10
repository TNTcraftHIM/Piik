#![cfg(feature = "sqlite")]
// Probe, not a regression test and not for merge: prints what the authority grants after
// pair failures. It plays the endpoints (connected, failed, decoded, forwardable) and ticks
// the authority once a second, as the Server does. No socket is opened.
//   cargo test --features sqlite --test after_failure_probe -- --nocapture --test-threads=1
#[allow(dead_code)]
mod support;

use piik_core::wire::{Event, ReplyResult, RoomAccess};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use support::RoomNetwork;
use uuid::Uuid;

#[derive(Clone, Copy)]
enum Verdict {
    Connect,
    FailAfter(u64),
}

struct Lab {
    net: RoomNetwork,
    sockets: Vec<Uuid>,
    sessions: Vec<Uuid>,
    names: Vec<&'static str>,
    now: u64,
    seen: BTreeSet<Uuid>,
    told: BTreeSet<Uuid>,
    due: Vec<(u64, usize, Uuid)>,
    grants: BTreeMap<(usize, usize), Vec<u64>>,
    errors: Vec<String>,
    watched: Option<Uuid>,
    timeline: Vec<(u64, Vec<String>)>,
}

impl Lab {
    fn new() -> Self {
        Self {
            net: RoomNetwork::new(),
            sockets: vec![],
            sessions: vec![],
            names: vec![],
            now: 1_000,
            seen: BTreeSet::new(),
            told: BTreeSet::new(),
            due: vec![],
            grants: BTreeMap::new(),
            errors: vec![],
            watched: None,
            timeline: vec![],
        }
    }
    fn note(&mut self) {
        if let Some(publication) = self.watched {
            let edges = self.deliveries(publication);
            if self.timeline.last().is_none_or(|(_, last)| *last != edges) {
                self.timeline.push((self.now, edges));
            }
        }
    }
    fn join(&mut self, name: &'static str, credential: Option<&str>) -> (usize, String) {
        let socket = Uuid::new_v4();
        let effects = self.net.command_at(
            socket,
            json!({"type":"join","name":name,"credential":credential}),
            self.now,
        );
        let (session, credential) = effects
            .events
            .into_iter()
            .find_map(|(_, event)| match event {
                Event::Welcome { session_id, credential, .. } => Some((session_id, credential)),
                _ => None,
            })
            .expect("welcome");
        self.sockets.push(socket);
        self.sessions.push(session);
        self.names.push(name);
        (self.sockets.len() - 1, credential)
    }
    fn send(&mut self, from: usize, value: Value) {
        let kind = value["type"].as_str().unwrap_or("?").to_owned();
        let effects = self.net.command_at(self.sockets[from], value, self.now);
        for (_, event) in &effects.events {
            if let Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } = event {
                self.errors.push(format!("t={} {} {}: {}", self.now / 1000, self.names[from], kind, code));
            }
        }
    }
    fn index(&self, session: Uuid) -> usize {
        self.sessions.iter().position(|s| *s == session).expect("known session")
    }
    fn screen(&mut self, from: usize, room: &str) -> Uuid {
        let id = Uuid::new_v4();
        self.send(from, json!({"type":"publish","publication":{"id":id,"roomId":room,"kind":"screen",
            "source":{"kind":"screen","name":null},
            "videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":30,"maxBitrate":2500000},
            "degradationPreference":"balanced"}}}));
        id
    }
    /// Answers every new grant and every new incoming flow until nothing changes.
    fn settle(&mut self, policy: &dyn Fn(usize, usize, u64) -> Verdict) {
        loop {
            let mut acted = false;
            let fire: Vec<_> = self.due.iter().copied().filter(|(at, _, _)| *at <= self.now).collect();
            self.due.retain(|(at, _, _)| *at > self.now);
            for (_, a, id) in fire {
                if self.net.state(self.sockets[a]).pairs.iter().any(|p| p.id == id) {
                    self.send(a, json!({"type":"link_state","pairId":id,"state":"failed"}));
                    acted = true;
                }
            }
            for a in 0..self.sockets.len() {
                let pairs = self.net.state(self.sockets[a]).pairs.clone();
                for pair in pairs {
                    let b = self.index(pair.peer_id);
                    if self.seen.insert(pair.id) {
                        acted = true;
                        self.grants.entry((a.min(b), a.max(b))).or_default().push(self.now);
                        match policy(a.min(b), a.max(b), self.now) {
                            Verdict::Connect => {
                                for end in [a, b] {
                                    self.send(end, json!({"type":"link_state","pairId":pair.id,"state":"connected"}));
                                }
                            }
                            Verdict::FailAfter(delay) => self.due.push((self.now + delay, a, pair.id)),
                        }
                    }
                }
                // A viewer proves a flow by decoding it, a carrier by being able to forward it.
                let state = self.net.state(self.sockets[a]);
                let (pairs, subscriptions) = (state.pairs.clone(), state.subscriptions.clone());
                for pair in pairs {
                    for flow in pair.incoming {
                        if self.told.insert(flow.id) {
                            acted = true;
                            let proof = if subscriptions.contains(&flow.publication_id) { "decoded" } else { "forwardable" };
                            self.send(a, json!({"type":"flow_state","pairId":pair.id,"flowId":flow.id,"state":proof}));
                        }
                    }
                }
            }
            if !acted {
                break;
            }
        }
    }
    /// One authority tick a second, as the Server drives it.
    fn run(&mut self, until: u64, policy: &dyn Fn(usize, usize, u64) -> Verdict) {
        self.settle(policy);
        self.note();
        while self.now < until {
            self.now += 1_000;
            let effects = self.net.authority.expire(self.now);
            self.net.deliver(effects);
            self.note();
            self.settle(policy);
            self.note();
        }
    }
    fn deliveries(&self, publication: Uuid) -> Vec<String> {
        let mut edges = vec![];
        for (a, socket) in self.sockets.iter().enumerate() {
            for pair in &self.net.state(*socket).pairs {
                for flow in &pair.outgoing {
                    if flow.publication_id == publication {
                        edges.push(format!(
                            "{}->{}{}",
                            self.names[a],
                            self.names[self.index(pair.peer_id)],
                            if flow.selected { "" } else { "(unselected)" }
                        ));
                    }
                }
            }
        }
        edges
    }
    fn report(&self, title: &str) {
        println!("PROBE {title}");
        for ((a, b), times) in &self.grants {
            let seconds: Vec<_> = times.iter().map(|t| t / 1000).collect();
            let shown = if seconds.len() > 14 {
                format!("{:?} .. {:?}", &seconds[..8], &seconds[seconds.len() - 4..])
            } else {
                format!("{seconds:?}")
            };
            println!("  pair {}-{}: {} grants at s {}", self.names[*a], self.names[*b], seconds.len(), shown);
        }
        for (at, edges) in self.timeline.iter().take(14) {
            println!("  s {}: flows {:?}", at / 1000, edges);
        }
        if self.timeline.len() > 14 {
            println!("  ... {} flow changes in all, last {:?}", self.timeline.len(), self.timeline.last().unwrap());
        }
        for error in self.errors.iter().take(6) {
            println!("  error {error}");
        }
        if self.errors.len() > 6 {
            println!("  ... {} errors in all", self.errors.len());
        }
    }
}

const MINUTES_10: u64 = 600_000;

#[test]
fn p1_screen_two_endpoints_every_attempt_fails_for_ten_minutes() {
    let mut lab = Lab::new();
    let (s, _) = lab.join("S", None);
    let (v, _) = lab.join("V", None);
    let room = lab.net.create(lab.sockets[s], RoomAccess::Public, false);
    lab.send(v, json!({"type":"browse","roomId":room,"active":true}));
    let screen = lab.screen(s, &room);
    lab.send(v, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    lab.watched = Some(screen);
    let policy = |_: usize, _: usize, now: u64| if now < MINUTES_10 { Verdict::FailAfter(30_000) } else { Verdict::Connect };
    lab.run(MINUTES_10 + 60_000, &policy);
    lab.report("p1 screen, two endpoints, each attempt fails 30 s after its grant until 600 s");
    println!("  deliveries at the end: {:?}", lab.deliveries(screen));
}

#[test]
fn p2_voice_two_endpoints_every_attempt_fails_for_ten_minutes() {
    let mut lab = Lab::new();
    let (s, _) = lab.join("S", None);
    let (v, _) = lab.join("V", None);
    let room = lab.net.create(lab.sockets[s], RoomAccess::Public, false);
    lab.send(v, json!({"type":"browse","roomId":room,"active":true}));
    let microphone = Uuid::new_v4();
    for end in [s, v] {
        lab.send(end, json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}));
    }
    lab.send(s, json!({"type":"publish","publication":{"id":microphone,"roomId":room,"kind":"voice"}}));
    lab.watched = Some(microphone);
    let policy = |_: usize, _: usize, now: u64| if now < MINUTES_10 { Verdict::FailAfter(30_000) } else { Verdict::Connect };
    lab.run(MINUTES_10 + 60_000, &policy);
    lab.report("p2 voice, two endpoints, each attempt fails 30 s after its grant until 600 s");
    println!("  deliveries at the end: {:?}", lab.deliveries(microphone));
}

#[test]
fn p4_no_demand_then_demand_after_ten_minutes() {
    let mut lab = Lab::new();
    let (s, _) = lab.join("S", None);
    let (v, _) = lab.join("V", None);
    let policy = |_: usize, _: usize, now: u64| if now < MINUTES_10 { Verdict::FailAfter(30_000) } else { Verdict::Connect };
    lab.run(MINUTES_10 - 1_000, &policy);
    lab.report("p4a nobody watches: the idle pair fails 30 s after its grant");
    let room = lab.net.create(lab.sockets[s], RoomAccess::Public, false);
    lab.send(v, json!({"type":"browse","roomId":room,"active":true}));
    let screen = lab.screen(s, &room);
    lab.send(v, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    println!("  demand begins at s {}", lab.now / 1000);
    lab.run(MINUTES_10 + 60_000, &policy);
    lab.report("p4b the same two, a screen is watched from 599 s");
    println!("  deliveries at the end: {:?}", lab.deliveries(screen));
}

fn linked(fail_source_to_app: bool) {
    linked_case(Some(fail_source_to_app));
}

fn linked_case(case: Option<bool>) {
    let fail_source_to_app = case.unwrap_or(false);
    let mut lab = Lab::new();
    let (s, _) = lab.join("S", None);
    let (p, credential) = lab.join("Page", None);
    let (h, _) = lab.join("App", Some(&credential));
    let room = lab.net.create(lab.sockets[s], RoomAccess::Public, false);
    lab.send(p, json!({"type":"browse","roomId":room,"active":true}));
    let helper = lab.sessions[h];
    lab.send(p, json!({"type":"set_helper","helperSessionId":helper}));
    let screen = lab.screen(s, &room);
    lab.send(p, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    lab.watched = Some(screen);
    let broken = if fail_source_to_app { (s.min(h), s.max(h)) } else { (p.min(h), p.max(h)) };
    let policy = move |a: usize, b: usize, _: u64| if case.is_some() && (a, b) == broken { Verdict::FailAfter(30_000) } else { Verdict::Connect };
    lab.run(300_000, &policy);
    lab.report(if case.is_none() {
        "p5 control, linked App: every pair connects (300 s)"
    } else if fail_source_to_app {
        "p5a linked App: the pair source-App always fails, every other pair connects (300 s)"
    } else {
        "p5b linked App: the pair App-Page always fails, every other pair connects (300 s)"
    });
    println!("  deliveries at the end: {:?}", lab.deliveries(screen));
    println!("  page sees failed screens: {:?}", lab.net.failed_screens(lab.sockets[p]).len());
}

#[test]
fn p5_control_linked_app_all_connect() {
    linked_case(None);
}

#[test]
fn p5a_linked_app_cannot_reach_the_source() {
    linked(true);
}

#[test]
fn p5b_linked_app_cannot_reach_its_page() {
    linked(false);
}

#[test]
fn p6_a_third_endpoint_can_carry() {
    let mut lab = Lab::new();
    let (s, _) = lab.join("S", None);
    let (r, _) = lab.join("R", None);
    let (v, _) = lab.join("V", None);
    let room = lab.net.create(lab.sockets[s], RoomAccess::Public, false);
    for end in [r, v] {
        lab.send(end, json!({"type":"browse","roomId":room,"active":true}));
    }
    let screen = lab.screen(s, &room);
    lab.send(v, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    lab.watched = Some(screen);
    let broken = (s.min(v), s.max(v));
    let policy = move |a: usize, b: usize, _: u64| if (a, b) == broken { Verdict::FailAfter(30_000) } else { Verdict::Connect };
    lab.run(300_000, &policy);
    lab.report("p6 three endpoints: the pair S-V always fails, S-R and R-V connect (300 s)");
    println!("  deliveries at the end: {:?}", lab.deliveries(screen));
}

impl Lab {
    fn view(&self, i: usize) -> String {
        let pairs: Vec<_> = self.net.state(self.sockets[i]).pairs.iter().map(|pair| {
            format!("{}:{}[in {} out {}{}]", self.names[self.index(pair.peer_id)], &pair.id.to_string()[..4],
                pair.incoming.iter().filter(|f| f.selected).count(), pair.outgoing.iter().filter(|f| f.selected).count(),
                if pair.udp_preparation.is_some() { " prep" } else { "" })
        }).collect();
        format!("{} sees {:?}", self.names[i], pairs)
    }
    fn tick(&mut self, to: u64) {
        while self.now < to {
            self.now += 1_000;
            let effects = self.net.authority.expire(self.now);
            self.net.deliver(effects);
        }
    }
    fn drop_socket(&mut self, i: usize) {
        let effects = self.net.authority.disconnect(self.sockets[i], self.now);
        self.net.deliver(effects);
    }
    fn resume(&mut self, i: usize, credential: &str) -> bool {
        let socket = Uuid::new_v4();
        let effects = self.net.command_at(socket, json!({"type":"join","name":self.names[i],
            "credential":credential,"sessionId":self.sessions[i],"canPrepareUdp":true}), self.now);
        let same = effects.events.iter().any(|(_, event)| matches!(event, Event::Welcome { session_id, .. } if *session_id == self.sessions[i]));
        self.sockets[i] = socket;
        same
    }
    fn pair_with(&self, i: usize, peer: usize) -> Option<Uuid> {
        self.net.state(self.sockets[i]).pairs.iter().find(|pair| pair.peer_id == self.sessions[peer]).map(|pair| pair.id)
    }
    fn link(&mut self, i: usize, id: Uuid, state: &str) {
        self.send(i, json!({"type":"link_state","pairId":id,"state":state}));
    }
    fn decoded(&mut self, i: usize) {
        let pairs = self.net.state(self.sockets[i]).pairs.clone();
        for pair in pairs {
            for flow in pair.incoming {
                self.send(i, json!({"type":"flow_state","pairId":pair.id,"flowId":flow.id,"state":"decoded"}));
            }
        }
    }
    fn watching(&mut self) -> (usize, usize, String, Uuid) {
        let socket = Uuid::new_v4();
        let effects = self.net.command_at(socket, json!({"type":"join","name":"S","canPrepareUdp":true}), self.now);
        let session = effects.events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, .. } => Some(session_id), _ => None }).unwrap();
        self.sockets.push(socket); self.sessions.push(session); self.names.push("S");
        let socket = Uuid::new_v4();
        let effects = self.net.command_at(socket, json!({"type":"join","name":"V","canPrepareUdp":true}), self.now);
        let (session, credential) = effects.events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, credential, .. } => Some((session_id, credential)), _ => None }).unwrap();
        self.sockets.push(socket); self.sessions.push(session); self.names.push("V");
        let room = self.net.create(self.sockets[0], RoomAccess::Public, false);
        self.send(1, json!({"type":"browse","roomId":room,"active":true}));
        let screen = self.screen(0, &room);
        self.send(1, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
        (0, 1, credential, screen)
    }
    fn show(&self, label: &str) {
        println!("  s {:>3} {label}: {} | {}", self.now / 1000, self.view(0), self.view(1));
    }
}

#[test]
fn p7_signaling_drops_before_the_pair_ever_connected() {
    let mut lab = Lab::new();
    let (s, v, credential, _) = lab.watching();
    println!("PROBE p7 the viewer's signaling drops while the pair is still connecting, back after 3 s");
    lab.show("granted, nobody has reported");
    lab.tick(10_000);
    lab.drop_socket(v);
    println!("  s {:>3} viewer's signaling gone: {}", lab.now / 1000, lab.view(s));
    lab.tick(13_000);
    let same = lab.resume(v, &credential);
    println!("  same session after the return: {same}");
    lab.show("after the return");
    let id = lab.pair_with(v, s).expect("a pair after the return");
    for end in [s, v] { lab.link(end, id, "connected"); }
    lab.decoded(v);
    lab.show("both report connected on that pair");
    lab.report("p7 errors");
}

#[test]
fn p8_signaling_drops_under_a_working_pair_whose_link_survives() {
    let mut lab = Lab::new();
    let (s, v, credential, _) = lab.watching();
    println!("PROBE p8 signaling drops for 3 s under a working pair, the link itself survives");
    let id = lab.pair_with(v, s).unwrap();
    for end in [s, v] { lab.link(end, id, "connected"); }
    lab.decoded(v);
    lab.show("watching");
    lab.tick(10_000);
    lab.drop_socket(v);
    println!("  s {:>3} viewer's signaling gone: {}", lab.now / 1000, lab.view(s));
    lab.tick(13_000);
    let same = lab.resume(v, &credential);
    println!("  same session after the return: {same}");
    lab.show("after the return, before any report");
    if let Some(now_id) = lab.pair_with(v, s) {
        println!("  pair id kept: {}", now_id == id);
        lab.link(v, now_id, "connected");
        lab.decoded(v);
    }
    lab.show("viewer reported connected again");
    lab.tick(40_000);
    lab.show("27 s later");
    lab.report("p8 errors");
}

#[test]
fn p9_network_replaced_under_a_working_pair() {
    let mut lab = Lab::new();
    let (s, v, credential, _) = lab.watching();
    println!("PROBE p9 the viewer's network is replaced: signaling back after 3 s, the old pair is dead");
    let id = lab.pair_with(v, s).unwrap();
    for end in [s, v] { lab.link(end, id, "connected"); }
    lab.decoded(v);
    lab.show("watching");
    lab.tick(10_000);
    lab.drop_socket(v);
    lab.tick(13_000);
    let same = lab.resume(v, &credential);
    println!("  same session after the return: {same}");
    if let Some(now_id) = lab.pair_with(v, s) { lab.link(v, now_id, "failed"); }
    lab.show("viewer reported the old pair failed");
    let mut granted = None;
    while lab.now < 60_000 && granted.is_none() {
        lab.tick(lab.now + 1_000);
        granted = lab.pair_with(v, s).filter(|new| *new != id);
    }
    lab.show("first new pair");
    if let Some(new) = granted {
        for end in [s, v] { lab.link(end, new, "connected"); }
        lab.decoded(v);
        lab.show("new pair connected");
    }
    lab.report("p9 errors");
}

// ---------------------------------------------------------------------------------------------
// The regrant boundary: what each side's snapshot says about a pair's preparation across a
// signaling drop and return. Native starts a preparation only with the first snapshot that
// shows it the pair (`crates/native/src/peer.rs`, `update`), and ends one when a later snapshot
// withdraws the grant; `sight` prints exactly those three facts for each side.
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct Sights {
    known: BTreeMap<usize, BTreeSet<Uuid>>,
}

impl Lab {
    /// A channel with three STUN authorities, so the authority may grant preparations.
    fn with_stun() -> Self {
        let mut lab = Self::new();
        lab.net.authority = piik_core::Authority::new("owner".into(),
            vec![json!({"urls":["stun:one.example", "stun:two.example", "stun:three.example"]})]).unwrap();
        lab
    }
    fn native(&mut self, name: &'static str) -> (usize, String) {
        let socket = Uuid::new_v4();
        let effects = self.net.command_at(socket, json!({"type":"join","name":name,"canPrepareUdp":true}), self.now);
        let (session, credential) = effects.events.into_iter().find_map(|(_, event)| match event {
            Event::Welcome { session_id, credential, .. } => Some((session_id, credential)), _ => None }).unwrap();
        self.sockets.push(socket);
        self.sessions.push(session);
        self.names.push(name);
        (self.sockets.len() - 1, credential)
    }
    /// What an online side would do with its present snapshot: FIRST SIGHT starts a preparation
    /// when granted, a known pair only ever ends one.
    fn sight(&self, sights: &mut Sights, label: &str, online: &[usize]) {
        let mut line = vec![];
        for &i in online {
            let known = sights.known.entry(i).or_default();
            let pairs = &self.net.state(self.sockets[i]).pairs;
            let present: BTreeSet<Uuid> = pairs.iter().map(|pair| pair.id).collect();
            known.retain(|id| present.contains(id));
            let mut shown = vec![];
            for pair in pairs {
                let first = known.insert(pair.id);
                shown.push(format!("{}:{} {}{}", self.names[self.index(pair.peer_id)], &pair.id.to_string()[..4],
                    pair.udp_preparation.map_or("not granted".into(), |grant| format!("grant {}", &grant.0.to_string()[..4])),
                    if first { ", FIRST SIGHT" } else { "" }));
            }
            line.push(format!("{} sees {:?}", self.names[i], shown));
        }
        println!("  s {:>3} {label}: {}", self.now / 1000, line.join(" | "));
    }
    fn voice(&mut self, i: usize, room: &str) -> Uuid {
        self.send(i, json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}));
        let id = Uuid::new_v4();
        self.send(i, json!({"type":"publish","publication":{"id":id,"roomId":room,"kind":"voice"}}));
        id
    }
    fn prove_all(&mut self, ends: &[usize]) {
        for &a in ends {
            let pairs = self.net.state(self.sockets[a]).pairs.clone();
            for pair in pairs {
                self.send(a, json!({"type":"link_state","pairId":pair.id,"state":"connected"}));
            }
        }
        for &a in ends {
            let state = self.net.state(self.sockets[a]);
            let (pairs, subscriptions) = (state.pairs.clone(), state.subscriptions.clone());
            for pair in pairs {
                for flow in pair.incoming {
                    let proof = if subscriptions.contains(&flow.publication_id) { "decoded" } else { "forwardable" };
                    self.send(a, json!({"type":"flow_state","pairId":pair.id,"flowId":flow.id,"state":proof}));
                }
            }
        }
    }
}

#[test]
fn r1_a_proved_pair_through_one_sides_signaling_drop() {
    let mut lab = Lab::with_stun();
    let (s, v, credential, _) = lab.watching();
    let mut sights = Sights::default();
    println!("PROBE r1 a proved pair, the viewer's signaling away for 3 s");
    lab.sight(&mut sights, "granted", &[s, v]);
    let id = lab.pair_with(v, s).unwrap();
    for end in [s, v] { lab.link(end, id, "connected"); }
    lab.decoded(v);
    lab.tick(10_000);
    lab.drop_socket(v);
    lab.sight(&mut sights, "viewer's signaling gone", &[s]);
    lab.tick(13_000);
    lab.resume(v, &credential);
    lab.sight(&mut sights, "viewer back", &[s, v]);
    lab.report("r1 errors");
}

#[test]
fn r2_the_sharer_is_away_when_a_viewer_asks_for_its_picture() {
    let mut lab = Lab::with_stun();
    let (h, _) = lab.native("H");
    let (s, credential) = lab.native("S");
    let (v, _) = lab.native("V");
    let room = lab.net.create(lab.sockets[h], RoomAccess::Public, false);
    for end in [s, v] { lab.send(end, json!({"type":"browse","roomId":room,"active":true})); }
    let screen = lab.screen(s, &room);
    let mut sights = Sights::default();
    println!("PROBE r2 the sharer's signaling is away when a viewer subscribes; back after 3 s");
    lab.sight(&mut sights, "sharing, nobody watches", &[h, s, v]);
    lab.tick(10_000);
    lab.drop_socket(s);
    lab.sight(&mut sights, "sharer's signaling gone", &[h, v]);
    lab.send(v, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    lab.sight(&mut sights, "viewer subscribed", &[h, v]);
    lab.tick(13_000);
    lab.resume(s, &credential);
    lab.sight(&mut sights, "sharer back", &[h, s, v]);
    lab.tick(40_000);
    lab.sight(&mut sights, "27 s later, nobody has reported", &[h, s, v]);
    lab.report("r2 errors");
}

#[test]
fn r3_a_member_joins_voice_while_another_is_away() {
    let mut lab = Lab::with_stun();
    let (h, _) = lab.native("H");
    let (a, _) = lab.native("A");
    let (b, credential) = lab.native("B");
    let (c, _) = lab.native("C");
    let room = lab.net.create(lab.sockets[h], RoomAccess::Public, false);
    for end in [a, b, c] { lab.send(end, json!({"type":"browse","roomId":room,"active":true})); }
    lab.voice(a, &room);
    lab.voice(b, &room);
    lab.prove_all(&[h, a, b, c]);
    lab.prove_all(&[h, a, b, c]);
    let mut sights = Sights::default();
    println!("PROBE r3 A and B talk; B's signaling goes, C joins the voice, B returns after 3 s");
    lab.sight(&mut sights, "A and B talking", &[h, a, b, c]);
    lab.tick(10_000);
    lab.drop_socket(b);
    lab.sight(&mut sights, "B's signaling gone", &[h, a, c]);
    lab.voice(c, &room);
    lab.sight(&mut sights, "C joined the voice", &[h, a, c]);
    lab.tick(13_000);
    lab.resume(b, &credential);
    lab.sight(&mut sights, "B back", &[h, a, b, c]);
    lab.tick(40_000);
    lab.sight(&mut sights, "27 s later, nobody has reported the new pairs", &[h, a, b, c]);
    lab.report("r3 errors");
}

#[test]
fn r4_voice_pairs_not_yet_proved_when_one_side_drops() {
    let mut lab = Lab::with_stun();
    let (h, _) = lab.native("H");
    let (a, _) = lab.native("A");
    let (b, credential) = lab.native("B");
    let room = lab.net.create(lab.sockets[h], RoomAccess::Public, false);
    for end in [a, b] { lab.send(end, json!({"type":"browse","roomId":room,"active":true})); }
    lab.voice(a, &room);
    lab.voice(b, &room);
    let mut sights = Sights::default();
    println!("PROBE r4 A and B join voice, nothing proved yet; B's signaling goes for 3 s");
    lab.sight(&mut sights, "granted", &[h, a, b]);
    lab.tick(10_000);
    lab.drop_socket(b);
    lab.sight(&mut sights, "B's signaling gone", &[h, a]);
    lab.tick(13_000);
    lab.resume(b, &credential);
    lab.sight(&mut sights, "B back", &[h, a, b]);
    lab.report("r4 errors");
}

#[test]
fn r5_both_sides_signaling_drops_under_a_proved_pair() {
    let mut lab = Lab::with_stun();
    let (h, _) = lab.native("H");
    let (a, credential_a) = lab.native("A");
    let (b, credential_b) = lab.native("B");
    let room = lab.net.create(lab.sockets[h], RoomAccess::Public, false);
    for end in [a, b] { lab.send(end, json!({"type":"browse","roomId":room,"active":true})); }
    lab.voice(a, &room);
    lab.voice(b, &room);
    lab.prove_all(&[h, a, b]);
    lab.prove_all(&[h, a, b]);
    let mut sights = Sights::default();
    println!("PROBE r5 A and B talk on a proved pair; both lose signaling, A returns at 12 s, B at 14 s");
    lab.sight(&mut sights, "talking", &[h, a, b]);
    lab.tick(10_000);
    lab.drop_socket(a);
    lab.drop_socket(b);
    lab.tick(12_000);
    lab.resume(a, &credential_a);
    lab.sight(&mut sights, "A back", &[h, a]);
    lab.tick(14_000);
    lab.resume(b, &credential_b);
    lab.sight(&mut sights, "B back", &[h, a, b]);
    lab.report("r5 errors");
}

// A network change as the endpoint lives it: its old socket is dead to it at once, the site
// keeps that socket until the endpoint returns on a new one. Nothing the site writes in between
// reaches the endpoint, so `sight` is not taken for it during the blackout.

#[test]
fn r6_a_pair_with_demand_is_granted_during_the_other_sides_blackout() {
    let mut lab = Lab::with_stun();
    let (h, _) = lab.native("H");
    let (b, credential) = lab.native("B");
    let room = lab.net.create(lab.sockets[h], RoomAccess::Public, false);
    lab.send(b, json!({"type":"browse","roomId":room,"active":true}));
    let screen = lab.screen(b, &room);
    lab.prove_all(&[h, b]);
    let mut sights = Sights::default();
    println!("PROBE r6 B shares; B's socket dies unnoticed at 10 s; N joins and watches B at 11 s; B returns on a new socket at 13 s");
    lab.sight(&mut sights, "B sharing", &[h, b]);
    lab.tick(11_000);
    let (n, _) = lab.native("N");
    lab.send(n, json!({"type":"browse","roomId":room,"active":true}));
    lab.send(n, json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    lab.sight(&mut sights, "N joined and subscribed (B hears nothing)", &[h, n]);
    lab.tick(13_000);
    lab.resume(b, &credential);
    lab.sight(&mut sights, "B back on a new socket", &[h, b, n]);
    lab.tick(40_000);
    lab.sight(&mut sights, "27 s later, nobody has reported", &[h, b, n]);
    lab.report("r6 errors");
}

#[test]
fn r7_an_idle_pair_is_granted_during_the_other_sides_blackout() {
    let mut lab = Lab::with_stun();
    let (h, _) = lab.native("H");
    let (b, credential) = lab.native("B");
    lab.prove_all(&[h, b]);
    let mut sights = Sights::default();
    println!("PROBE r7 nobody shares; B's socket dies unnoticed at 10 s; N joins at 11 s; B returns on a new socket at 13 s");
    lab.sight(&mut sights, "H and B", &[h, b]);
    lab.tick(11_000);
    let (n, _) = lab.native("N");
    lab.sight(&mut sights, "N joined (B hears nothing)", &[h, n]);
    lab.tick(13_000);
    lab.resume(b, &credential);
    lab.sight(&mut sights, "B back on a new socket", &[h, b, n]);
    lab.report("r7 errors");
}

#[test]
fn r8_a_proved_pair_when_one_side_returns_on_a_new_socket_with_no_drop_seen() {
    let mut lab = Lab::with_stun();
    let (s, v, credential, _) = lab.watching();
    let mut sights = Sights::default();
    println!("PROBE r8 a proved pair; the viewer returns on a new socket at 13 s, the site saw no drop");
    lab.sight(&mut sights, "granted", &[s, v]);
    let id = lab.pair_with(v, s).unwrap();
    for end in [s, v] { lab.link(end, id, "connected"); }
    lab.decoded(v);
    lab.tick(13_000);
    lab.resume(v, &credential);
    lab.sight(&mut sights, "viewer back on a new socket", &[s, v]);
    lab.report("r8 errors");
}

// The staying side loses the pair's path with the other side's network and says so while the
// other side is still away.

#[test]
fn r9_the_staying_side_reports_the_pair_failed_while_the_other_is_known_away() {
    let mut lab = Lab::with_stun();
    let (s, v, credential, _) = lab.watching();
    let mut sights = Sights::default();
    println!("PROBE r9 watching; the viewer's signaling is seen gone at 10 s; the sharer reports the pair failed at 11 s; the viewer returns at 13 s");
    lab.sight(&mut sights, "granted", &[s, v]);
    let id = lab.pair_with(v, s).unwrap();
    for end in [s, v] { lab.link(end, id, "connected"); }
    lab.decoded(v);
    lab.tick(10_000);
    lab.drop_socket(v);
    lab.sight(&mut sights, "viewer's signaling gone", &[s]);
    lab.tick(11_000);
    lab.link(s, id, "failed");
    lab.sight(&mut sights, "sharer reported the pair failed", &[s]);
    lab.tick(12_000);
    lab.sight(&mut sights, "one tick later", &[s]);
    lab.tick(13_000);
    lab.resume(v, &credential);
    lab.sight(&mut sights, "viewer back", &[s, v]);
    lab.tick(20_000);
    lab.sight(&mut sights, "7 s later, nobody has reported", &[s, v]);
    lab.report("r9 errors");
}

#[test]
fn r10_the_staying_side_reports_the_pair_failed_during_the_others_unseen_blackout() {
    let mut lab = Lab::with_stun();
    let (s, v, credential, _) = lab.watching();
    let mut sights = Sights::default();
    println!("PROBE r10 watching; the viewer's socket dies unnoticed at 10 s; the sharer reports the pair failed at 11 s; the viewer returns on a new socket at 13 s");
    lab.sight(&mut sights, "granted", &[s, v]);
    let id = lab.pair_with(v, s).unwrap();
    for end in [s, v] { lab.link(end, id, "connected"); }
    lab.decoded(v);
    lab.tick(11_000);
    lab.link(s, id, "failed");
    lab.sight(&mut sights, "sharer reported the pair failed (viewer hears nothing)", &[s]);
    for at in [12_000, 13_000] {
        lab.tick(at);
        lab.sight(&mut sights, "tick", &[s]);
    }
    lab.resume(v, &credential);
    lab.sight(&mut sights, "viewer back on a new socket", &[s, v]);
    for at in [14_000, 16_000, 18_000, 19_000, 25_000] {
        lab.tick(at);
        lab.sight(&mut sights, "later, nobody has reported", &[s, v]);
    }
    lab.report("r10 errors");
}

#[test]
fn r11_as_r10_with_voice_between_three() {
    let mut lab = Lab::with_stun();
    let (h, _) = lab.native("H");
    let (a, _) = lab.native("A");
    let (b, credential) = lab.native("B");
    let room = lab.net.create(lab.sockets[h], RoomAccess::Public, false);
    for end in [a, b] { lab.send(end, json!({"type":"browse","roomId":room,"active":true})); }
    lab.voice(a, &room);
    lab.voice(b, &room);
    lab.prove_all(&[h, a, b]);
    lab.prove_all(&[h, a, b]);
    let mut sights = Sights::default();
    println!("PROBE r11 A and B talk; B's socket dies unnoticed at 10 s; A and H report their pairs with B failed at 11 s; B returns on a new socket at 13 s");
    lab.sight(&mut sights, "talking", &[h, a, b]);
    lab.tick(11_000);
    for end in [a, h] {
        if let Some(id) = lab.pair_with(end, b) { lab.link(end, id, "failed"); }
    }
    lab.sight(&mut sights, "A and H reported (B hears nothing)", &[h, a]);
    for at in [12_000, 13_000] {
        lab.tick(at);
        lab.sight(&mut sights, "tick", &[h, a]);
    }
    lab.resume(b, &credential);
    lab.sight(&mut sights, "B back on a new socket", &[h, a, b]);
    for at in [16_000, 18_000, 19_000, 25_000] {
        lab.tick(at);
        lab.sight(&mut sights, "later, nobody has reported", &[h, a, b]);
    }
    lab.report("r11 errors");
}
