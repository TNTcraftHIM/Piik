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
