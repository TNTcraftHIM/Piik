use super::*;
use crate::identity::StoredUser;
use crate::wire::{Event, HostingMode, ReplyResult, Request, RoomCreationPolicy};
use serde_json::{json, Value};
use std::path::Path;

fn request(body: Value) -> Request {
    Request::parse(&body.to_string()).unwrap()
}

fn login(store: &mut DomainStorage, site: &mut Authority, name: &str, key: Option<&str>) -> (Uuid, Uuid, Uuid, String) {
    let socket = Uuid::new_v4();
    let input = request(json!({"type":"join","name":name,"credential":key,
        "major":crate::PRODUCT_VERSION.major,"minor":crate::PRODUCT_VERSION.minor}));
    let events = store.handle(site, socket, input, 0).events;
    events.into_iter().find_map(|(_, event)| match event {
        Event::Welcome { session_id, self_profile, credential, .. } =>
            Some((socket, session_id, self_profile.id, credential)),
        _ => None,
    }).expect("admitted")
}

fn user(n: u128) -> StoredUser {
    StoredUser {
        id: Uuid::from_u128(n), name: if n % 2 == 0 { "Cafe\u{301}" } else { "Other" }.into(),
        avatar: None, credential: crate::access::digest(&n.to_string()), unlisted: n % 5 == 0,
    }
}

#[test]
fn failed_commit_keeps_summary_pending_only_until_the_next_successful_write() {
    let mut db = DomainStorage::open(Path::new(":memory:")).unwrap();
    let mut site = Authority::new("owner".into(), vec![]).unwrap();
    db.save_header(&site).unwrap();
    let (socket, _, id, _) = login(&mut db, &mut site, "Before", None);
    let policy = crate::RoomState::new(
        "room".into(),
        "Room".into(),
        Default::default(),
        id,
        crate::wire::RoomAccess::Private,
        true,
        None,
    )
    .unwrap();
    let room = crate::remote::RemoteRoom::restored(crate::host::RoomSummary::from_policy(&policy));
    site.channel.remote.insert("room".into(), room);
    db.connection.execute_batch("PRAGMA foreign_keys=ON;
        CREATE TEMP TRIGGER reject_room BEFORE INSERT ON domain_room BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
    assert!(db
        .save_checkpoint(&site, &crate::Checkpoint::HostedSummary("room".into()))
        .is_err());
    db.connection.execute_batch("DROP TRIGGER reject_room;
        CREATE TABLE fault(id INTEGER REFERENCES checkpoint(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TEMP TRIGGER reject_commit AFTER UPDATE ON domain_user BEGIN INSERT INTO fault VALUES(2); END;").unwrap();
    let edit = |name: &str| request(json!({"type":"set_profile","name":name,"requestId":"edit"}));
    let failed = db.handle(&mut site, socket, edit("Changed"), 1);
    assert!(
        matches!(failed.events.as_slice(), [(_, Event::Reply {result: ReplyResult::Error {code}, ..})] if code=="storage_failed")
    );
    assert!(db.header_pending.get());
    assert_eq!(db.member(id).unwrap().unwrap().name, "Before");
    assert_eq!(site.channel.identity.users[&id].name, "Before");
    assert!(db
        .load()
        .unwrap()
        .unwrap()
        .state
        .header
        .hosted_rooms
        .is_empty());
    db.connection
        .execute_batch("DROP TRIGGER reject_commit")
        .unwrap();
    db.handle(&mut site, socket, edit("Changed"), 2);
    assert!(!db.header_pending.get());
    assert!(db
        .load()
        .unwrap()
        .unwrap()
        .state
        .header
        .hosted_rooms
        .contains_key("room"));
    db.connection.execute_batch("CREATE TEMP TRIGGER no_replay BEFORE INSERT ON domain_room BEGIN SELECT RAISE(ABORT,'unexpected replay'); END;").unwrap();
    db.handle(&mut site, socket, edit("Again"), 3);
    assert_eq!(db.member(id).unwrap().unwrap().name, "Again");
}

#[test]
fn cached_member_and_credential_lookups_follow_the_replacement_commit() {
    let mut db = DomainStorage::open(Path::new(":memory:")).unwrap();
    let candidate = |n| {
        let mut saved = Authority::new("owner".into(), vec![])
            .unwrap()
            .export_backup();
        saved.state.users = vec![user(n)];
        saved.into_authority(vec![]).unwrap()
    };
    db.replace(&mut candidate(1)).unwrap();
    let check = |db: &DomainStorage, present: u128, absent: u128| {
        let id = Uuid::from_u128(present);
        assert_eq!(db.member(id).unwrap().unwrap().id, id);
        assert_eq!(
            db.user_for_credential(&present.to_string())
                .unwrap()
                .unwrap()
                .id,
            id
        );
        assert!(db.member(Uuid::from_u128(absent)).unwrap().is_none());
        assert!(db
            .user_for_credential(&absent.to_string())
            .unwrap()
            .is_none());
    };
    check(&db, 1, 2);
    db.connection.execute_batch("PRAGMA foreign_keys=ON;
        CREATE TABLE fault(id INTEGER REFERENCES checkpoint(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TEMP TRIGGER reject_commit AFTER INSERT ON domain_user BEGIN INSERT INTO fault VALUES(2); END;").unwrap();
    let mut next = candidate(2);
    assert!(db.replace(&mut next).is_err());
    assert!(!next.channel.identity.persistent());
    check(&db, 1, 2);
    db.connection
        .execute_batch("DROP TRIGGER reject_commit")
        .unwrap();
    db.replace(&mut next).unwrap();
    assert!(next.channel.identity.persistent());
    check(&db, 2, 1);
}

#[test]
fn startup_and_pages_leave_unreferenced_members_on_disk() {
    let path = std::env::temp_dir().join(format!("piik-cold-{}.sqlite", Uuid::new_v4()));
    let mut saved = Authority::new("owner".into(), vec![]).unwrap().export_backup();
    saved.state.users = (1..=1024).map(|n| {
        let mut row = user(n);
        if matches!(n, 1 | 5 | 502 | 1024) {
            row.avatar = Some("data:image/png;base64,iVBORw0KGgo=".into());
        }
        row
    }).collect();
    let mut warm = saved.clone().into_authority(vec![]).unwrap();
    {
        let mut db = DomainStorage::open(&path).unwrap();
        db.replace(&mut warm).unwrap();
        assert!(warm.channel.identity.users.is_empty());
        assert!(db.replace(&mut warm).is_err());
        assert!(db.load().unwrap().unwrap() == saved);
    }
    let (mut db, opened) = DomainStorage::open_for_host(&path, |_| Ok(()), vec![]).unwrap();
    let mut site = opened.unwrap();
    assert!(site.channel.identity.users.is_empty());
    assert_eq!(site.channel.identity.listed_user_count(), 820);
    let (socket, _, id, _) = login(&mut db, &mut site, "New", Some("1"));
    assert_eq!(id, Uuid::from_u128(1));
    let full = saved.clone().into_authority(vec![]).unwrap();
    for (ids, mut after, query) in [
        (None, None, None), (None, Some(Uuid::from_u128(498)), Some(" CAFÉ ")),
        (Some(vec![id, Uuid::from_u128(5), Uuid::from_u128(2), id, Uuid::new_v4()]), None, None),
        (Some(vec![]), None, None),
    ] {
        loop {
            let expected = full.channel.identity.profiles(ids.as_deref(), after, query, None, None, None).unwrap();
            let mut body = json!({"type":"profiles","requestId":"page","ids":ids,"after":after,"query":query});
            let fx = db.handle(&mut site, socket, request(body.clone()), 1);
            let [(_, Event::Reply { result: ReplyResult::Profiles { profiles, total, next_cursor, omitted_avatars }, .. })] =
                fx.events.as_slice() else { panic!("missing page") };
            assert!(omitted_avatars.is_empty());
            assert_eq!(json!((profiles, total, next_cursor)), json!(expected));
            assert_eq!(site.channel.identity.users.len(), 1);

            body["omitAvatars"] = json!(true);
            let slim = db.handle(&mut site, socket, request(body), 1);
            let [(_, Event::Reply { result, .. })] = slim.events.as_slice() else { panic!("missing page") };
            let mut rows = profiles.clone();
            let omitted: Vec<_> = rows.iter_mut().filter_map(|p| p.avatar.take().map(|_| p.id)).collect();
            let mut expected = json!({"type":"profiles","profiles":rows,"total":total,"nextCursor":next_cursor});
            if !omitted.is_empty() {
                expected["omittedAvatars"] = json!(omitted);
            }
            assert_eq!(json!(result), expected);
            assert_eq!(site.channel.identity.users.len(), 1);
            after = *next_cursor;
            if after.is_none() { break; }
        }
    }
    site.disconnect(socket, 10);
    site.expire(9 + crate::RECOVERY_MS);
    assert_eq!(site.channel.identity.users.len(), 1);
    site.expire(10 + crate::RECOVERY_MS);
    assert!(site.channel.identity.users.is_empty());
    db.save_header(&site).unwrap();
    assert!(db.load().unwrap().unwrap() == saved);
    drop(db);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn directory_indexes_seek_by_digest_and_page_cursor() {
    let db = DomainStorage::open(Path::new(":memory:")).unwrap();
    for (sql, index) in [(BY_CREDENTIAL, "domain_user_digest"), (LISTED, "domain_user_listed")] {
        let mut explain = db.connection.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let plan = explain.query_map([""], |row| row.get::<_, String>(3)).unwrap()
            .collect::<Result<Vec<_>, _>>().unwrap().join(" ");
        assert!(plan.contains(index) && plan.contains("SEARCH") && !plan.contains("TEMP B-TREE"), "{plan}");
    }
}

#[test]
fn cold_profile_preserves_the_avatar_and_checks_both_sources_of_stored_users() {
    let mut row = user(1);
    row.avatar = Some("data:image/png;base64,iVBORw0KGgo=".into());
    let mut hot = crate::identity::Identity::new(String::new());
    hot.restore_users(Uuid::max(), vec![row.clone()]).unwrap();
    let db = DomainStorage::open(Path::new(":memory:")).unwrap();
    let cold = crate::identity::Identity::new(String::new());
    let ids = [row.id];
    let read = |row: &StoredUser| {
        db.connection.execute("INSERT OR REPLACE INTO domain_user(body) VALUES(?1)",
            [serde_json::to_string(row).unwrap()]).unwrap();
        cold.profiles(Some(&ids), None, None, None, Some(&db), None)
    };
    let expected = hot.profiles(Some(&ids), None, None, None, None, None).unwrap();
    assert_eq!(json!(read(&row).unwrap()), json!(expected));
    row.avatar = Some("data:image/png;base64,AAAA".into());
    assert!(matches!(read(&row), Err("storage_failed")));
    assert!(matches!(cold.profiles(Some(&ids), None, None, None, Some(&db), Some(&mut Vec::new())), Err("storage_failed")));
    assert_eq!(hot.restore_users(Uuid::max(), vec![row.clone()]), Err("invalid_state"));
    row.avatar = None;
    row.name = " padded ".into();
    assert!(matches!(read(&row), Err("storage_failed")));
}

#[test]
fn cold_row_is_validated_when_used_and_missing_creator_blocks_open() {
    let mut db = DomainStorage::open(Path::new(":memory:")).unwrap();
    let mut saved = Authority::new("owner".into(), vec![]).unwrap().export_backup();
    saved.state.header.hosting_mode = HostingMode::Lightweight;
    let id = user(63).id;
    saved.state.header.restorable_rooms.insert("former".into(), id);
    saved.state.users = (1..=64).map(user).collect();
    db.replace(&mut saved.into_authority(vec![]).unwrap()).unwrap();
    db.connection.execute("UPDATE domain_user SET body=json_set(body,'$.future',1) WHERE id=?1",
        [id.to_string()]).unwrap();
    let open = || DomainStorage::open_authority(&db.connection,
        DomainStorage::read_directory(&db.connection)?.unwrap(), vec![]);
    let site = open().unwrap();
    assert!(!site.channel.identity.knows(&id));
    let profiles = |ids| site.channel.identity.profiles(ids, None, None, None, Some(&db), None);
    assert_eq!(profiles(None).unwrap().0.len(), crate::PROFILE_PAGE_SIZE);
    assert!(matches!(profiles(Some(&[id])), Err("storage_failed")));
    assert!(db.user_for_credential("63").is_err());
    assert!(db.load().is_err());
    db.connection.execute("DELETE FROM domain_user WHERE id=?1", [id.to_string()]).unwrap();
    assert!(open().is_err());
}

#[test]
fn credential_order_and_failed_offline_edits_do_not_depend_on_residency() {
    let mut db = DomainStorage::open(Path::new(":memory:")).unwrap();
    let mut saved = Authority::new("owner".into(), vec![]).unwrap().export_backup();
    let first = user(1);
    let second = StoredUser { credential: first.credential, ..user(2) };
    saved.state.header.owner_id = second.id;
    saved.state.users = vec![first.clone(), second];
    let mut site = saved.into_authority(vec![]).unwrap();
    db.replace(&mut site).unwrap();
    assert_eq!(site.channel.identity.users.len(), 1);
    assert!(site.user_for_credential("1").is_none());
    assert_eq!(db.user_for_credential("1").unwrap().unwrap().id, first.id);
    let (socket, _, id, _) = login(&mut db, &mut site, "", Some("1"));
    assert_eq!(id, first.id);
    db.handle(&mut site, socket, request(json!({"type":"leave"})), 1);
    assert!(!site.channel.identity.users.contains_key(&id));
    let owner = Uuid::new_v4();
    db.handle(&mut site, owner, request(json!({"type":"join","ownerKey":"owner","name":"Operator",
        "major":crate::PRODUCT_VERSION.major, "minor":crate::PRODUCT_VERSION.minor})), 2);
    let hide = || request(json!({"type":"hide_offline_member","userId":id,"requestId":"h"}));
    db.connection.execute_batch("CREATE TRIGGER fail BEFORE UPDATE ON domain_user
        BEGIN SELECT RAISE(ABORT,'held'); END;").unwrap();
    let fx = db.handle(&mut site, owner, hide(), 3);
    assert!(matches!(fx.events.as_slice(), [(_, Event::Reply { result: ReplyResult::Error { code }, .. })]
        if code == "storage_failed"));
    assert_eq!(site.channel.identity.listed_user_count(), 2);
    assert!(!db.member(id).unwrap().unwrap().unlisted);
    db.connection.execute_batch("DROP TRIGGER fail").unwrap();
    db.handle(&mut site, owner, hide(), 4);
    assert_eq!(site.channel.identity.listed_user_count(), 1);
    assert!(db.member(id).unwrap().unwrap().unlisted);
    assert!(!site.channel.identity.users.contains_key(&id));
    assert_eq!(login(&mut db, &mut site, "", Some("1")).2, id);
    assert_eq!(site.channel.identity.listed_user_count(), 2);
    assert!(!db.member(id).unwrap().unwrap().unlisted);
}

#[test]
fn scoped_offline_grants_live_only_while_a_manager_view_references_them() {
    let mut db = DomainStorage::open(Path::new(":memory:")).unwrap();
    let mut site = Authority::new("owner".into(), vec![]).unwrap();
    site.set_hosting_mode(HostingMode::Lightweight);
    site.set_room_creation_policy(RoomCreationPolicy::InviteOnly);
    site.set_room_scoped_presence(true);
    let (visitor, _, id, _) = login(&mut db, &mut site, "Visitor", None);
    db.handle(&mut site, visitor, request(json!({
        "type":"set_profile","requestId":"picture","avatar":"data:image/png;base64,iVBORw0KGgo="
    })), 0);
    db.handle(&mut site, visitor, request(json!({"type":"leave"})), 1);
    let (writer, session, _, _) = login(&mut db, &mut site, "Writer", None);
    let (other, outsider, _, _) = login(&mut db, &mut site, "Other", None);
    let summary = site.channel.create_room(session, serde_json::from_value(json!({
        "name":"Chat","icon":"couch","access":"private","hidden":true
    })).unwrap(), false).unwrap();
    let mut policy = summary.new_policy(None, None, None).unwrap();
    policy.grants.insert(id);
    let mut host = crate::host::RoomHost::new(policy);
    let (events, _) = site.channel.register_host(session, writer, summary.clone(),
        host.installation(), None, 0, |_, _, _| Ok(())).unwrap();
    let input = events.into_iter().find_map(|(_, event)| match event {
        Event::HostInput { input, .. } => Some(input), _ => None,
    }).unwrap();
    let binding = input.binding_id;
    host.dispatch(input).unwrap();
    assert!(!site.channel.identity.users.contains_key(&id));
    site.channel.accept_host(&summary.id, session, writer, host.finish(None).unwrap(), 0, Some(&db)).unwrap();
    assert!(!site.channel.identity.users.contains_key(&id));
    assert!(site.channel.identity.summary(&id).is_some());
    assert!(site.channel.presence(session).unwrap().users.contains(&id));
    assert!(!site.channel.presence(outsider).unwrap().users.contains(&id));
    let page = request(json!({"type":"profiles","requestId":"p"}));
    let manager = db.handle(&mut site, writer, request(json!({"type":"profiles","requestId":"m"})), 2);
    assert!(matches!(manager.events.as_slice(), [(_, Event::Reply { result: ReplyResult::Profiles { profiles, .. }, .. })]
        if profiles.iter().any(|profile| profile.id == id)));
    let fx = db.handle(&mut site, other, page, 2);
    assert!(matches!(fx.events.as_slice(), [(_, Event::Reply { result: ReplyResult::Profiles { total: 1, .. }, .. })]));
    for (socket, visible) in [(writer, true), (other, false)] {
        let req = request(json!({"type":"profiles","requestId":"scoped","omitAvatars":true}));
        let fx = db.handle(&mut site, socket, req, 2);
        let [(_, Event::Reply { result: ReplyResult::Profiles { profiles, omitted_avatars, .. }, .. })] =
            fx.events.as_slice() else { panic!("missing scoped page") };
        assert_eq!(profiles.iter().any(|p| p.id == id), visible);
        assert!(profiles.iter().all(|p| p.avatar.is_none()));
        assert_eq!(*omitted_avatars, if visible { vec![id] } else { vec![] });
    }
    site.channel.stop_host(&summary.id, session, binding, 3).unwrap();
    assert!(!site.channel.identity.users.contains_key(&id));
    assert!(site.channel.identity.summary(&id).is_none());
    assert!(db.member(id).unwrap().is_some());
}
