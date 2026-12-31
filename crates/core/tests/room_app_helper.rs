#![cfg(feature = "sqlite")]
#[allow(dead_code)]
mod support;

use std::collections::BTreeSet;
use piik_core::wire::{Event, ReplyResult, RoomAccess};
use serde_json::{json, Value};
use support::RoomNetwork;
use uuid::Uuid;

fn command(net: &mut RoomNetwork, socket: Uuid, request: Value) {
    let kind = request["type"].as_str().unwrap().to_owned();
    let effects = net.command(socket, request);
    let errors: Vec<_> = effects.events.iter().filter_map(|(_, event)| match event {
        Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } => Some(code),
        _ => None,
    }).collect();
    assert!(errors.is_empty(), "{kind}: {errors:?}");
}
fn join(net: &mut RoomNetwork, socket: Uuid, credential: Option<&str>) -> (Uuid, String) {
    net.command(socket,json!({"type":"join","name":"Generated participant","credential":credential})).events.into_iter()
        .find_map(|(_,event)| match event {Event::Welcome{session_id,credential,..}=>Some((session_id,credential)),_=>None}).unwrap()
}
fn allowed(a: usize, b: usize) -> bool { (a.max(b) < 4 && a.abs_diff(b) == 1) || (a.min(b), a.max(b)) == (2, 4) }
fn settle(net: &mut RoomNetwork, sockets: &[Uuid], sessions: &[Uuid], observed: &mut BTreeSet<Uuid>) {
    loop {
        let next=sockets.iter().enumerate().find_map(|(a,&socket)| net.state(socket).pairs.iter()
            .find(|p| !observed.contains(&p.id)).map(|p|(a,p.id,p.peer_id)));
        let Some((a,id,peer))=next else {break};
        observed.insert(id);
        let b=sessions.iter().position(|candidate|*candidate==peer).expect("fixture endpoint");
        if allowed(a,b) {
            command(net,sockets[a],json!({"type":"link_state","pairId":id,"state":"connected"}));
            command(net,sockets[b],json!({"type":"link_state","pairId":id,"state":"connected"}));
        } else {
            command(net,sockets[a],json!({"type":"link_state","pairId":id,"state":"failed"}));
        }
    }
}
fn deliveries(net: &RoomNetwork,sockets:&[Uuid],publication:Uuid)->Vec<(usize,usize)> {
    let sessions:Vec<_>=sockets.iter().map(|s|net.authority.session_for_connection(*s).unwrap()).collect();
    sockets.iter().enumerate().flat_map(|(sender,&socket)|net.state(socket).pairs.iter().flat_map(move|pair|
        pair.outgoing.iter().filter(move|f|f.publication_id==publication&&f.selected).map(move |_|(sender,pair.peer_id))))
        .map(|(sender,peer)|(sender,sessions.iter().position(|s|*s==peer).unwrap())).collect()
}

#[test]
fn helper_binding_requires_a_current_same_member_endpoint_and_grants_no_room_access() {
    let mut net = RoomNetwork::new();
    let [browser, native, other, text] = [(); 4].map(|_| Uuid::new_v4());
    let (owner, credential) = join(&mut net, browser, None);
    let (helper, _) = join(&mut net, native, Some(&credential));
    let (stranger, _) = join(&mut net, other, None);
    let text_peer = net.command(text, json!({"type":"join","name":"Text only","credential":credential,"canUsePeerTransport":false}))
        .events.into_iter().find_map(|(_, e)| match e { Event::Welcome { session_id, .. } => Some(session_id), _ => None }).unwrap();
    for (target, expected) in [(owner, "invalid_subscription"), (stranger, "forbidden"), (text_peer, "helper_unavailable"), (Uuid::new_v4(), "helper_unavailable")] {
        let effects = net.command(browser, json!({"type":"set_helper","helperSessionId":target}));
        assert!(effects.events.iter().any(|(_, event)| matches!(event,
            Event::Error { code, .. } | Event::Reply { result: ReplyResult::Error { code }, .. } if code == expected)));
    }
    let room = net.create(other, RoomAccess::Private, false);
    let durable = serde_json::to_value(net.authority.export_state()).unwrap();
    command(&mut net, browser, json!({"type":"set_helper","helperSessionId":helper}));
    assert_eq!(serde_json::to_value(net.authority.export_state()).unwrap(), durable);
    assert_eq!(net.state(browser).sessions.iter().find(|s| s.id == owner).unwrap().helper_session_id, Some(helper));
    assert!(!net.state(native).channel.rooms.iter().find(|r| r.id == room).unwrap().reads());
    assert!(net.state(native).pairs.iter().all(|p| p.rooms.is_empty() && p.incoming.is_empty() && p.outgoing.is_empty()));
    command(&mut net, native, json!({"type":"leave"}));
    assert_eq!(net.state(browser).sessions.iter().find(|s| s.id == owner).unwrap().helper_session_id, None);
}

#[test]
fn offline_public_room_keeps_only_the_readers_current_helper_until_binding_retirement() {
    for unlink in [false, true] {
        let mut net = RoomNetwork::new();
        let [writer, browser, app, sibling, visitor] = [(); 5].map(|_| Uuid::new_v4());
        join(&mut net, writer, None);
        let (_, credential) = join(&mut net, browser, None);
        let (helper, _) = join(&mut net, app, Some(&credential));
        join(&mut net, sibling, Some(&credential));
        join(&mut net, visitor, None);
        command(&mut net, browser, json!({"type":"set_helper","helperSessionId":helper}));
        let revoked = net.create(writer, RoomAccess::Public, false);
        command(&mut net, browser, json!({"type":"browse","roomId":revoked,"active":true}));
        command(&mut net, writer, json!({"type":"update_room","roomId":revoked,
            "name":"Private","icon":"couch","access":"private","hidden":false}));
        let denied = net.state(app).channel.rooms.iter().find(|r| r.id == revoked).unwrap();
        assert!(!denied.reads() && denied.delivery.is_none());

        let room = net.create(writer, RoomAccess::Public, false);
        net.create(writer, RoomAccess::Public, false);
        command(&mut net, browser, json!({"type":"browse","roomId":room,"active":true}));
        let online = net.state(app).channel.rooms.iter().find(|r| r.id == room).unwrap();
        assert!(online.available && online.reads() && !online.reading);
        assert!(!online.participant_session_ids.contains(&helper));
        let binding = online.delivery.as_ref().unwrap().binding_id;

        let lost = net.authority.disconnect(writer, 200);
        net.deliver(lost);
        for socket in [browser, app] {
            let rooms = &net.state(socket).channel.rooms;
            assert_eq!(rooms.len(), 1);
            assert_eq!(rooms[0].id, room);
            assert!(!rooms[0].available && rooms[0].reads());
            assert_eq!(rooms[0].delivery.as_ref().unwrap().binding_id, binding);
        }
        for socket in [sibling, visitor] {
            assert!(net.state(socket).channel.rooms.is_empty());
        }
        if unlink {
            command(&mut net, browser, json!({"type":"set_helper","helperSessionId":null}));
            assert!(net.state(browser).channel.rooms[0].delivery.is_some());
        } else {
            let expired = net.authority.expire(200 + piik_core::RECOVERY_MS);
            net.deliver(expired);
            assert!(net.state(browser).channel.rooms[0].delivery.is_none());
        }
        assert!(net.state(app).channel.rooms.is_empty());
    }
}

#[test]
fn pending_room_reply_survives_a_new_zero_forwarding_limit() {
    use piik_core::wire::Request;
    for case in ["limit", "bind", "resume"] {
        let mut net = RoomNetwork::new();
        let [writer, app, reader] = [(); 3].map(|_| Uuid::new_v4());
        let (writer_id, credential) = join(&mut net, writer, None);
        let app_id = net.command(app, json!({"type":"join","name":"App","credential":credential,"appForwardingLimit":if case == "bind" { 0 } else { 1 }}))
            .events.into_iter().find_map(|(_, event)| match event {
                Event::Welcome { session_id, .. } => Some(session_id), _ => None,
            }).unwrap();
        join(&mut net, reader, None);
        if case != "bind" { command(&mut net, writer, json!({"type":"set_helper","helperSessionId":app_id})); }
        let room = net.create(writer, RoomAccess::Public, false);
        let request = |value: Value| Request::parse(&value.to_string()).unwrap();
        let browse = request(json!({"type":"browse","roomId":room,"active":true,"requestId":"browse"}));
        let issued = net.authority.handle(reader, browse, 101);
        let input = issued.events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input), _ => None,
        }).unwrap();
        let output = net.host_turn(&room, input);
        assert!(output.projection.relay_session_ids.contains(&writer_id));
        let (socket, change) = match case {
            "bind" => (writer, json!({"type":"set_helper","helperSessionId":app_id})),
            "resume" => (Uuid::new_v4(), json!({"type":"join","name":"App","credential":credential,
                "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,
                "sessionId":app_id,"canUsePeerTransport":true,"appForwardingLimit":0,"appForwardingSeq":1})),
            _ => (app, json!({"type":"set_app_forwarding_limit","limit":0,"seq":1})),
        };
        let covering = net.authority.handle(socket, request(change), 102);
        assert!(covering.events.iter().any(|(_, event)| matches!(event, Event::HostInput { .. })));
        let early = net.command_at(writer, json!({"type":"host_output","roomId":room,"output":output}), 103);
        let settled = net.deliver(covering);
        let replies = |effects: &piik_core::Effects| effects.events.iter().filter(|(to, event)| {
            *to == reader && matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "browse")
        }).count();
        assert!(net.state(reader).channel.rooms.iter().any(|r| r.id == room && r.reading));
        assert!(early.events.is_empty(), "{case}: wait for the covering projection");
        assert_eq!(replies(&settled), 1, "{case}");
    }
}

#[test]
fn linked_endpoints_update_only_their_private_room_during_entry() {
    use piik_core::wire::{Request, RoomCreationPolicy};

    let request = |value: Value| Request::parse(&value.to_string()).unwrap();
    let issue = |net: &mut RoomNetwork, socket: Uuid, value: Value| {
        let effects = net.authority.handle(socket, request(value), 101);
        effects.events.into_iter().find_map(|(_, event)| match event {
            Event::HostInput { input, .. } => Some(input),
            _ => None,
        }).unwrap()
    };
    let invite_key = |net: &mut RoomNetwork, host: Uuid, room: &str| {
        net.command(host, json!({"type":"room_invite","roomId":room,"requestId":"inv"}))
            .events.into_iter().find_map(|(_, event)| match event {
                Event::Reply { result: ReplyResult::Invite { key }, .. } => Some(key),
                _ => None,
            }).unwrap()
    };
    let synced_rooms = |effects: &piik_core::Effects| -> BTreeSet<String> {
        effects.events.iter().filter_map(|(_, event)| match event {
            Event::HostInput { room_id, .. } => Some(room_id.clone()),
            _ => None,
        }).collect()
    };

    // Entry and browse can both be in flight before the first grant comes back.
    for case in ["granted", "limit", "resume", "unlink", "withdraw_peer_transport", "browser_leave", "app_leave"] {
        let mut net = RoomNetwork::new();
        net.authority.set_room_scoped_presence(true);
        net.authority.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
        let [host, other_host, browser, app] = [(); 4].map(|_| Uuid::new_v4());
        join(&mut net, host, None);
        join(&mut net, other_host, None);
        let (browser_id, credential) = join(&mut net, browser, None);
        let app_id = net.command(app, json!({"type":"join","name":"App","credential":credential,"appForwardingLimit":1}))
            .events.into_iter().find_map(|(_, event)| match event {
                Event::Welcome { session_id, .. } => Some(session_id), _ => None,
            }).unwrap();
        command(&mut net, browser, json!({"type":"set_helper","helperSessionId":app_id}));
        let room = net.create(host, RoomAccess::Private, true);
        net.create(other_host, RoomAccess::Private, true);
        let key = invite_key(&mut net, host, &room);

        if case == "granted" {
            command(&mut net, browser, json!({"type":"enter_room","roomId":room,"inviteKey":key}));
            for peer in [browser, app] {
                assert!(net.state(peer).channel.rooms.iter().any(|r| r.id == room && r.reads()));
            }
            let change = request(json!({"type":"set_app_forwarding_limit","limit":0,"seq":1}));
            assert_eq!(synced_rooms(&net.authority.handle(app, change, 102)), BTreeSet::from([room]));
            continue;
        }

        let (actor, actor_id) = if matches!(case, "unlink" | "browser_leave") { (app, app_id) } else { (browser, browser_id) };
        let entry_in = issue(&mut net, actor, json!({"type":"enter_room","roomId":room,"inviteKey":key,"requestId":"enter"}));
        let override_in = matches!(case, "unlink" | "withdraw_peer_transport" | "browser_leave" | "app_leave")
            .then(|| issue(&mut net, actor, json!({"type":"relay_capacity","roomId":room,"capacity":0,"requestId":"cap"})));
        let browse_in = issue(&mut net, actor, json!({"type":"browse","roomId":room,"active":true,"requestId":"browse"}));

        let entry_out = net.host_turn(&room, entry_in);
        let override_out = override_in.map(|input| net.host_turn(&room, input));
        let browse_out = net.host_turn(&room, browse_in);
        assert!(browse_out.projection.relay_session_ids.contains(&actor_id), "{case}: actor must be nominated relay");

        let (socket, change) = match case {
            "limit" => (app, json!({"type":"set_app_forwarding_limit","limit":0,"seq":1})),
            "resume" => (Uuid::new_v4(), json!({"type":"join","name":"App","credential":credential,
                "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,
                "sessionId":app_id,"canUsePeerTransport":true,"appForwardingLimit":0,"appForwardingSeq":1})),
            "unlink" => (browser, json!({"type":"set_helper","helperSessionId":null})),
            "browser_leave" => (browser, json!({"type":"leave"})),
            "app_leave" => (app, json!({"type":"leave"})),
            _ => (Uuid::new_v4(), json!({"type":"join","name":"App","credential":credential,
                "major":piik_core::PRODUCT_VERSION.major,"minor":piik_core::PRODUCT_VERSION.minor,
                "sessionId":app_id,"canUsePeerTransport":false,"appForwardingLimit":1,"appForwardingSeq":1})),
        };
        let covering = net.authority.handle(socket, request(change), 102);
        assert_eq!(synced_rooms(&covering), BTreeSet::from([room.clone()]), "{case}: sync only the tracked room");
        // The linked session affects planning without joining the writer's view.
        let sync_input = covering.events.iter().find_map(|(_, event)| match event {
            Event::HostInput { room_id, input } if room_id == &room => Some(input),
            _ => None,
        }).unwrap();
        let partner_id = if actor_id == app_id { browser_id } else { app_id };
        assert!(!sync_input.endpoints.contains_key(&partner_id), "{case}: scoped sync must not disclose ungranted sibling");

        let mut settled = piik_core::Effects::default();
        for output in std::iter::once(entry_out).chain(override_out).chain(std::iter::once(browse_out)) {
            let step = net.command_at(host, json!({"type":"host_output","roomId":room,"output":output}), 103);
            let errors: Vec<_> = step.events.iter().filter_map(|(_, event)| match event {
                Event::Error { code, .. } => Some(code.as_str()),
                _ => None,
            }).collect();
            assert!(errors.is_empty(), "{case}: unexpected error on early output: {errors:?}");
            settled.events.extend(step.events);
        }
        settled.events.extend(net.deliver(covering).events);
        let browse_replies = settled.events.iter().filter(|(to, event)| {
            *to == actor && matches!(event, Event::Reply { request_id, result: ReplyResult::Done, .. } if request_id == "browse")
        }).count();
        assert_eq!(browse_replies, 1, "{case}: pending browse reply must complete");
        assert!(net.state(actor).channel.rooms.iter().any(|r| r.id == room && r.reading), "{case}");
    }
}

#[test]
fn room_helper_is_shared_by_screen_and_voice_until_its_owner_retires() {
    let mut net=RoomNetwork::new();
    // Browser A — Native A — Native B — Browser B. A third listener reaches only Native B.
    let sockets=[();5].map(|_|Uuid::new_v4());
    let (browser_a,credential_a)=join(&mut net,sockets[0],None);
    let (native_a,_)=join(&mut net,sockets[1],Some(&credential_a));
    let (browser_b,credential_b)=join(&mut net,sockets[3],None);
    let (native_b,_)=join(&mut net,sockets[2],Some(&credential_b));
    let (listener,_)=join(&mut net,sockets[4],None);
    let sessions=[browser_a,native_a,native_b,browser_b,listener];
    let room=net.create(sockets[1],RoomAccess::Public,false);
    for socket in [sockets[0],sockets[3]] {command(&mut net,socket,json!({"type":"browse","roomId":room,"active":true}));}
    let screen=Uuid::new_v4();
    command(&mut net,sockets[1],json!({"type":"publish","publication":{"id":screen,"roomId":room,"kind":"screen","source":{"kind":"screen","name":null},"videoSettings":{"ceiling":{"resolution":{"width":1280,"height":720},"maxFramerate":30,"maxBitrate":2500000},"degradationPreference":"balanced"}}}));
    for (browser,helper) in [(0,native_a),(3,native_b)] {
        command(&mut net,sockets[browser],json!({"type":"set_helper","helperSessionId":helper}));
        command(&mut net,sockets[browser],json!({"type":"subscribe","publicationId":screen,"enabled":true}));
    }
    let mut observed=BTreeSet::new();
    settle(&mut net,&sockets,&sessions,&mut observed);
    let screen_edges=deliveries(&net,&sockets,screen);
    assert!(screen_edges.contains(&(1,0))&&screen_edges.contains(&(1,2))&&screen_edges.contains(&(2,3)),"screen edges {screen_edges:?}");
    let voices=[Uuid::new_v4(),Uuid::new_v4()];
    for (browser,microphone) in [(0,voices[0]),(3,voices[1])] {
        command(&mut net,sockets[browser],json!({"type":"voice","roomId":room,"joined":true,"muted":false,"deafened":false}));
        command(&mut net,sockets[browser],json!({"type":"publish","publication":{"id":microphone,"roomId":room,"kind":"voice"}}));
    }
    settle(&mut net,&sockets,&sessions,&mut observed);
    let after=[deliveries(&net,&sockets,voices[0]),deliveries(&net,&sockets,voices[1])];
    println!("CONTROL shared_room_helpers voice_edges={after:?}");
    assert!(after[0].contains(&(0,1))&&after[0].contains(&(1,2))&&after[0].contains(&(2,3)),"A voice did not follow confirmed three-edge path");
    assert!(after[1].contains(&(3,2))&&after[1].contains(&(2,1))&&after[1].contains(&(1,0)),"B voice did not follow confirmed three-edge path");
    let summary=net.state(sockets[2]).channel.rooms.iter().find(|r|r.id==room).unwrap();
    assert!(!summary.reading && !summary.participant_session_ids.contains(&native_b), "assistance does not forge a Browser room visit");
    assert!(net.state(sockets[2]).voice.iter().all(|voice| ![native_a,native_b].contains(&voice.session_id)), "helpers do not join voice themselves");
    command(&mut net,sockets[1],json!({"type":"unpublish","publicationId":screen}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    assert_eq!([deliveries(&net,&sockets,voices[0]),deliveries(&net,&sockets,voices[1])],after,"stopping screen must not retire voice assistance");
    command(&mut net,sockets[3],json!({"type":"set_helper","helperSessionId":null}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    assert!(deliveries(&net,&sockets,voices[0]).is_empty());
    assert!(net.state(sockets[3]).voice.iter().any(|v|v.session_id==browser_b),"App removal preserves ordinary Browser voice intent");
    command(&mut net,sockets[3],json!({"type":"set_helper","helperSessionId":native_b}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    assert_eq!([deliveries(&net,&sockets,voices[0]),deliveries(&net,&sockets,voices[1])],after);
    command(&mut net,sockets[4],json!({"type":"voice","roomId":room,"joined":true,"muted":true,"deafened":false}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    assert!(deliveries(&net,&sockets,voices[0]).contains(&(2,4)));
    assert!(deliveries(&net,&sockets,voices[1]).contains(&(2,4)));
    command(&mut net,sockets[2],json!({"type":"relay_capacity","roomId":room,"capacity":0}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    let off=[deliveries(&net,&sockets,voices[0]),deliveries(&net,&sockets,voices[1])];
    println!("CONTROL explicit_native_b_off voice_edges={off:?}");
    assert_eq!(off[0], after[0], "Off must stop the third-party branch and retain linked final delivery");
    assert!(off[1].contains(&(2,4)), "Off preserves delivery of the linked Browser's own voice");
    command(&mut net,sockets[4],json!({"type":"voice","roomId":room,"joined":false,"muted":true,"deafened":false}));
    command(&mut net,sockets[2],json!({"type":"relay_capacity","roomId":room,"capacity":null}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    assert_eq!([deliveries(&net,&sockets,voices[0]),deliveries(&net,&sockets,voices[1])],after);
    command(&mut net,sockets[3],json!({"type":"voice","roomId":room,"joined":false,"muted":true,"deafened":false}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    command(&mut net,sockets[3],json!({"type":"browse","roomId":room,"active":false}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    assert!(net.state(sockets[2]).pairs.iter().all(|pair|pair.incoming.is_empty()&&pair.outgoing.is_empty()),"last room activity retires helper content grants");
    assert_eq!(net.state(sockets[0]).sessions.iter().find(|s|s.id==browser_b).unwrap().helper_session_id,Some(native_b),"idle Domain binding is not room participation");
    command(&mut net,sockets[3],json!({"type":"set_helper","helperSessionId":null}));
    assert_eq!(net.state(sockets[0]).sessions.iter().find(|s|s.id==browser_b).unwrap().helper_session_id,None);
    command(&mut net,sockets[3],json!({"type":"set_helper","helperSessionId":native_b}));
    command(&mut net,sockets[3],json!({"type":"voice","roomId":room,"joined":true,"muted":true,"deafened":false}));
    settle(&mut net,&sockets,&sessions,&mut observed);
    assert!(deliveries(&net,&sockets,voices[0]).contains(&(2,3)));
    command(&mut net,sockets[2],json!({"type":"leave"}));
    assert_eq!(net.state(sockets[0]).sessions.iter().find(|s|s.id==browser_b).unwrap().helper_session_id,None);
    assert!(net.state(sockets[3]).voice.iter().any(|v|v.session_id==browser_b));
    assert!(net.state(sockets[3]).pairs.iter().all(|pair|pair.incoming.iter().all(|flow|flow.publication_id!=voices[0])));
}

#[test]
fn a_former_display_helper_cannot_keep_screen_transit_on_read_permission_alone() {
    let mut net = RoomNetwork::new();
    let sockets = [(); 5].map(|_| Uuid::new_v4());
    let [idle, source, app, page, viewer] = sockets;
    let (idle_id, _) = join(&mut net, idle, None);
    let (source_id, _) = join(&mut net, source, None);
    let (page_id, credential) = join(&mut net, page, None);
    let app_id = net.command(app, json!({"type":"join","name":"App","credential":credential,
        "appForwardingLimit":2})).events.into_iter().find_map(|(_, event)| match event {
        Event::Welcome { session_id, .. } => Some(session_id),
        _ => None,
    }).unwrap();
    let (viewer_id, _) = join(&mut net, viewer, None);
    let sessions = [idle_id, source_id, app_id, page_id, viewer_id];
    let room = net.create(source, RoomAccess::Public, false);
    let screen = Uuid::new_v4();
    command(&mut net, page, json!({"type":"browse","roomId":room,"active":true}));
    command(&mut net, page, json!({"type":"set_helper","helperSessionId":app_id}));
    command(&mut net, source, json!({"type":"publish","publication":{"id":screen,"roomId":room,
        "kind":"screen","source":{"kind":"screen","name":null}}}));
    let watch = |enabled| json!({"type":"subscribe","publicationId":screen,"enabled":enabled});
    let mut observed = BTreeSet::new();
    command(&mut net, page, watch(true));
    settle(&mut net, &sockets, &sessions, &mut observed);
    command(&mut net, viewer, watch(true));
    settle(&mut net, &sockets, &sessions, &mut observed);
    // Only the App connects the two viewers to the source. It does not watch.
    let input = |net: &RoomNetwork, to, from| {
        let pair = net.state(to).pairs.iter().find(|p| p.peer_id == from)?;
        let flow = pair.incoming.iter().find(|f| f.selected && f.publication_id == screen)?;
        Some((pair.id, *flow))
    };
    let (up, feed) = input(&net, app, source_id).unwrap();
    let (local, display) = input(&net, page, app_id).unwrap();
    let (down, delivery) = input(&net, viewer, app_id).unwrap();
    assert!(display.presentation && !delivery.presentation);
    assert_eq!(delivery.input_flow_id, Some(feed.id));
    assert!(!net.state(app).subscriptions.contains(&screen));
    for (socket, pair, flow, proof) in [(app, up, feed.id, "forwardable"),
        (page, local, display.id, "decoded"), (viewer, down, delivery.id, "decoded")] {
        command(&mut net, socket, json!({"type":"flow_state","pairId":pair,"flowId":flow,"state":proof}));
    }
    command(&mut net, page, watch(false));
    let retained = |net: &RoomNetwork| {
        assert_eq!(input(net, app, source_id).unwrap().1.id, feed.id);
        assert_eq!(input(net, viewer, app_id).unwrap().1.id, delivery.id);
    };
    retained(&net);
    // The App still has an independent room role after unlinking.
    let own = Uuid::new_v4();
    command(&mut net, app, json!({"type":"publish","publication":{"id":own,"roomId":room,
        "kind":"screen","source":{"kind":"screen","name":null}}}));
    command(&mut net, page, json!({"type":"set_helper","helperSessionId":null}));
    retained(&net);
    command(&mut net, app, json!({"type":"unpublish","publicationId":own}));
    let view = net.state(app).channel.rooms.iter().find(|r| r.id == room).unwrap();
    assert!(view.reads() && !view.reading && !view.participant_session_ids.contains(&app_id));
    assert!(net.state(viewer).subscriptions.contains(&screen));
    assert!(input(&net, app, source_id).is_none() && input(&net, viewer, app_id).is_none(),
        "a public grant and a previous helper role do not authorize continuing transit");
}
