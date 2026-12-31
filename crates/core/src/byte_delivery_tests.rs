//! The engine's rules on watch keys, where a reply describes itself. The file reader
//! and file keys are exercised across peers in `tests/byte_delivery.rs`.
use super::*;
use crate::wire::WatchFormat;

#[test]
fn oversized_control_frame_is_rejected() {
    assert!(decode_control(&vec![0; CONTROL_FRAME_BYTES + 1]).is_err());
}

fn id(value: u128) -> Uuid {
    Uuid::from_u128(value)
}
fn watch_plan(upstream: Option<Uuid>, downstream: Vec<Uuid>, receiving: bool) -> WatchBytePlan {
    WatchBytePlan {
        room_id: "room".into(),
        activity_id: id(10),
        source: WatchByteSource {
            session_id: id(1),
            resource_id: id(11),
            format: WatchFormat::File,
        },
        upstream,
        downstream,
        receiving,
    }
}
/// The plan as the session `session` holds it. Session 1 reads the origin.
fn plan(
    session: u128,
    upstream: Option<u128>,
    downstream: &[u128],
    receiving: bool,
) -> Vec<BytePlan> {
    let downstream = downstream.iter().copied().map(id).collect();
    let plan = watch_plan(upstream.map(id), downstream, receiving);
    vec![BytePlan::watch(&plan, id(session))]
}
fn peers() -> Vec<(Uuid, Vec<String>)> {
    (1..=3)
        .map(|peer| (id(peer), vec!["room".into()]))
        .collect()
}
fn roomless() -> Vec<(Uuid, Vec<String>)> {
    vec![(id(2), vec!["other-room".into()])]
}
fn watch_key() -> WatchKey {
    WatchKey {
        room_id: "room".into(),
        activity_id: id(10),
        resource_id: id(12),
    }
}
fn key() -> ByteKey {
    ByteKey::Watch(watch_key())
}
fn scope() -> ByteScope {
    key().scope()
}
fn pull(request: u128, offset: u64, length: usize) -> ControlFrame {
    ControlFrame::Watch(ByteControl::Pull {
        key: watch_key(),
        request_id: id(request),
        offset,
        length: Some(length),
    })
}
fn cancel(request: Uuid) -> ControlFrame {
    ControlFrame::Watch(ByteControl::Cancel {
        key: watch_key(),
        request_id: request,
    })
}
fn error(request: Uuid, code: &str) -> ControlFrame {
    ControlFrame::Watch(ByteControl::Error {
        key: watch_key(),
        request_id: request,
        code: code.into(),
    })
}
fn reply(bytes: Vec<u8>, total_size: Option<u64>, eof: bool) -> ByteReply {
    ByteReply {
        media_type: Some("video/mp4".into()),
        total_size,
        bytes,
        eof,
    }
}
fn request_of(frame: &ControlFrame) -> Uuid {
    match frame.clone() {
        ControlFrame::File(control) => incoming(control).1,
        ControlFrame::Watch(control) => incoming(control).1,
    }
}
/// The controls sent to `peer`, as they arrive after the control carrier.
fn sent(effects: &[ByteEffect], peer: Uuid) -> Vec<ControlFrame> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::SendControl { peer: to, control } if *to == peer => {
                Some(decode_control(&encode_control(control).unwrap()).unwrap())
            }
            _ => None,
        })
        .collect()
}
fn pulls(effects: &[ByteEffect], peer: Uuid) -> Vec<ControlFrame> {
    let is_pull = |frame: &ControlFrame| {
        matches!(
            frame,
            ControlFrame::Watch(ByteControl::Pull { .. })
                | ControlFrame::File(ByteControl::Pull { .. })
        )
    };
    sent(effects, peer).into_iter().filter(is_pull).collect()
}
fn the_pull(effects: &[ByteEffect], peer: Uuid) -> ControlFrame {
    let [pull] = pulls(effects, peer).try_into().ok().expect("one pull");
    pull
}
fn errors(effects: &[ByteEffect], peer: Uuid) -> Vec<(Uuid, String)> {
    sent(effects, peer)
        .into_iter()
        .filter_map(|frame| match frame {
            ControlFrame::Watch(ByteControl::Error {
                request_id, code, ..
            }) => Some((request_id, code)),
            _ => None,
        })
        .collect()
}
fn cancels(effects: &[ByteEffect], peer: Uuid) -> usize {
    sent(effects, peer)
        .iter()
        .filter(|frame| matches!(frame, ControlFrame::Watch(ByteControl::Cancel { .. })))
        .count()
}
/// The origin reads asked for: request, offset, length.
fn reads(effects: &[ByteEffect]) -> Vec<(Uuid, u64, usize)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::Read {
                request_id,
                offset,
                length,
                ..
            } => Some((*request_id, *offset, length.unwrap())),
            _ => None,
        })
        .collect()
}
fn the_read(effects: &[ByteEffect]) -> Uuid {
    let [(request, ..)] = reads(effects).try_into().ok().expect("one read");
    request
}
fn frames(effects: &[ByteEffect], peer: Uuid) -> Vec<Vec<u8>> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::SendReply {
                peer: to, frames, ..
            } if *to == peer => Some(frames.clone()),
            _ => None,
        })
        .flatten()
        .collect()
}
fn received(effects: &[ByteEffect]) -> Vec<(Uuid, ByteReply)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::Received { request_id, result } => Some((*request_id, result.clone())),
            _ => None,
        })
        .collect()
}
fn failed(effects: &[ByteEffect]) -> Vec<(Uuid, String)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::Failed { request_id, code } => Some((*request_id, code.clone())),
            _ => None,
        })
        .collect()
}
fn pass(to: &mut ByteDelivery, from: Uuid, frames: Vec<Vec<u8>>) -> Vec<ByteEffect> {
    frames
        .iter()
        .flat_map(|frame| to.chunk(from, frame).unwrap())
        .collect()
}
/// A source, a relay and a viewer in a line: sessions 1, 2 and 3.
fn line() -> (ByteDelivery, ByteDelivery, ByteDelivery) {
    let (mut source, mut relay, mut viewer) = (
        ByteDelivery::new(),
        ByteDelivery::new(),
        ByteDelivery::new(),
    );
    source.update(plan(1, None, &[2], false), peers());
    relay.update(plan(2, Some(1), &[3], false), peers());
    viewer.update(plan(3, Some(2), &[], true), peers());
    (source, relay, viewer)
}

#[test]
fn twenty_receivers_at_a_full_window_fit_the_bound_with_bounded_frames() {
    let viewers: Vec<_> = (100..120).collect();
    let room: Vec<_> = viewers
        .iter()
        .map(|peer| (id(*peer), vec!["room".to_string()]))
        .collect();
    let mut source = ByteDelivery::new();
    source.update(plan(1, None, &viewers, false), room);
    let top = u64::MAX - RANGE_BYTES as u64 - 1;
    let mut requests = Vec::new();
    for (index, peer) in viewers.iter().enumerate() {
        for slot in 0..READ_WINDOW {
            let request = (index * READ_WINDOW + slot) as u128;
            let effects =
                source.control(id(*peer), pull(request, top - request as u64, RANGE_BYTES));
            assert_eq!(effects.len(), 1);
            requests.push((the_read(&effects), top - request as u64));
        }
    }
    assert_eq!(source.engine.ranges.len(), MAX_RANGES);
    assert_eq!(MAX_RANGES, 320);
    assert_eq!(source.engine.requests_out()[&None], MAX_RANGES);
    assert!(
        source
            .control(id(100), pull(1001, top, RANGE_BYTES))
            .is_empty(),
        "a second request of a peer under its bound joins the range it consumes"
    );
    for (index, (request, offset)) in requests.into_iter().enumerate() {
        let result = ByteReply {
            // Quotes take the most room a printable media type can after JSON escaping.
            media_type: Some("\"".repeat(128)),
            total_size: Some(u64::MAX),
            bytes: vec![7; RANGE_BYTES],
            eof: false,
        };
        let effects = source.read_result(request, result);
        let peer = id(viewers[index / READ_WINDOW]);
        let sent = frames(&effects, peer);
        // The first extent has the joined request of the same peer as a second consumer.
        let consumers = if index == 0 { 2 } else { 1 };
        assert!(sent.len() > consumers);
        assert_eq!(effects.len(), consumers);
        for frame in sent {
            assert!(frame.len() <= FRAME_BYTES);
            let header = u16::from_be_bytes([frame[0], frame[1]]) as usize;
            assert!(header + 2 < FRAME_BYTES);
            let header: serde_json::Value = serde_json::from_slice(&frame[2..2 + header]).unwrap();
            assert!(header["offset"].as_u64().unwrap() >= offset);
        }
    }
    assert!(source.engine.ranges.is_empty());
}

#[test]
fn controls_and_chunk_headers_accept_extra_members() {
    let request = id(20);
    let mut packet = serde_json::json!({
        "kind": "watch", "extra": true, "body": {
            "type": "pull", "role": "request", "key": watch_key(), "requestId": request,
            "offset": 0, "length": 1, "extra": 2
        }
    });
    packet["body"]["key"]["extra"] = true.into();
    let decode = |packet: &serde_json::Value| decode_control(&serde_json::to_vec(packet).unwrap());
    assert!(matches!(
        decode(&packet),
        Ok(ControlFrame::Watch(ByteControl::Pull { request_id, .. })) if request_id == request
    ));
    packet["body"]["role"] = "reply".into();
    assert!(decode(&packet).is_err());
    packet["body"].as_object_mut().unwrap().remove("role");
    assert!(decode(&packet).is_err());
    packet["body"]["role"] = "request".into();
    packet["body"]["length"] = "one".into();
    assert!(decode(&packet).is_err());

    let (_, _, mut viewer) = line();
    let supply = request_of(&the_pull(&viewer.read(key(), request, 0, 1), id(2)));
    let header = serde_json::to_vec(&serde_json::json!({
        "requestId": supply, "offset": 0, "mediaType": "video/mp4",
        "totalSize": 1, "length": 1, "eof": true, "extra": true
    }))
    .unwrap();
    let mut frame = (header.len() as u16).to_be_bytes().to_vec();
    frame.extend_from_slice(&header);
    frame.push(7);
    let mut unparsed = frame.clone();
    unparsed[2] = b'[';
    for malformed in [&frame[..1], &frame[..3], &unparsed] {
        assert_eq!(viewer.chunk(id(2), malformed).err(), Some("invalid_frame"));
    }
    let effects = viewer.chunk(id(2), &frame).unwrap();
    assert!(
        matches!(received(&effects).as_slice(), [(read, result)] if *read == request && result.bytes == [7])
    );
}

#[test]
fn unaligned_window_crosses_transit_and_keeps_frames_bounded() {
    let (_, mut relay, mut viewer) = line();
    let mut source = ByteDelivery::new();
    source.update(vec![], peers());
    let request = id(20);
    let offset = 7;
    let pull = the_pull(&viewer.read(key(), request, offset, RANGE_BYTES + 2), id(2));
    let pull = the_pull(&relay.control(id(3), pull), id(1));
    assert!(
        source.control(id(2), pull).is_empty(),
        "a pull of a room peer waits for the plan that lists it"
    );
    let effects = source.update(plan(1, None, &[2], false), peers());
    assert!(matches!(
        effects.as_slice(),
        [ByteEffect::Read { offset: 7, .. }]
    ));
    let bytes: Vec<_> = (0..RANGE_BYTES - 1).map(|i| i as u8).collect();
    let total = Some(offset + bytes.len() as u64);
    let response = source.read_result(the_read(&effects), reply(bytes.clone(), total, true));
    let response = frames(&response, id(2));
    assert!(response.iter().all(|frame| frame.len() <= FRAME_BYTES));
    let forwarded = pass(&mut relay, id(1), response);
    let delivered = pass(&mut viewer, id(2), frames(&forwarded, id(3)));
    assert!(
        matches!(received(&delivered).as_slice(), [(read, result)] if *read == request && result.bytes == bytes && result.eof)
    );
    for node in [source, relay, viewer] {
        assert!(node.engine.ranges.is_empty() && node.engine.held.is_empty());
    }
}

#[test]
fn a_complete_playlist_crosses_a_relay_in_one_read() {
    let (mut source, mut relay, mut viewer) = line();
    let request = id(20);
    let pull = the_pull(&viewer.read(key(), request, 0, None), id(2));
    let pull = the_pull(&relay.control(id(3), pull), id(1));
    let effects = source.control(id(2), pull);
    let [ByteEffect::Read { request_id: read, offset: 0, length: None, .. }] = effects.as_slice() else { panic!("expected complete playlist read"); };
    let read = *read;
    let bytes = vec![b'p'; RANGE_BYTES * 2 + 1];
    let mut snapshot = reply(bytes.clone(), Some(bytes.len() as u64), true);
    snapshot.media_type = Some("application/vnd.apple.mpegurl".into());
    let response = source.read_result(read, snapshot);
    let forwarded = pass(&mut relay, id(1), frames(&response, id(2)));
    let delivered = pass(&mut viewer, id(2), frames(&forwarded, id(3)));
    assert!(matches!(received(&delivered).as_slice(),
        [(id, result)] if *id == request && result.eof && result.bytes == bytes));
}

#[test]
fn errors_cross_transit_in_the_one_set_without_exposing_source_errors() {
    for (failure, expected) in [
        ("unavailable", "unavailable"),
        ("busy", "busy"),
        ("unsupported", "unsupported"),
        ("future_reply", "unknown_outcome"),
        // A code of the old families is no longer one of the set.
        ("watch_path_unavailable", "source_failed"),
        (
            "https://source.invalid/private?grant=secret",
            "source_failed",
        ),
    ] {
        let (mut source, mut relay, mut viewer) = line();
        let request = id(20);
        let pull = the_pull(&viewer.read(key(), request, 7, 10), id(2));
        let supply = request_of(&the_pull(&relay.control(id(3), pull), id(1)));
        let sibling = id(21);
        let pull = the_pull(&viewer.read(key(), sibling, 17, 1), id(2));
        let pull = the_pull(&relay.control(id(3), pull), id(1));
        let read = source.control(id(2), pull);
        assert!(matches!(reads(&read).as_slice(), [(_, 17, 1)]));

        let response = if failure == "future_reply" {
            let future = |role: &str, key: WatchKey| {
                let packet = serde_json::json!({"kind": "watch", "body": {
                    "role": role, "type": "future", "key": key, "requestId": supply
                }});
                decode_control(&serde_json::to_vec(&packet).unwrap()).unwrap()
            };
            assert!(relay
                .control(id(1), future("notice", watch_key()))
                .is_empty());
            assert!(relay
                .control(id(3), future("reply", watch_key()))
                .is_empty());
            let mut other = watch_key();
            other.activity_id = id(99);
            assert!(relay
                .control(id(1), future("reply", other.clone()))
                .is_empty());
            assert!(relay
                .control(id(9), future("request", other.clone()))
                .is_empty());
            let refused = relay.control(id(3), future("request", other.clone()));
            assert!(matches!(sent(&refused, id(3)).as_slice(),
                [ControlFrame::Watch(ByteControl::Error { key, request_id, code })]
                if *request_id == supply && key == &other && code == "unsupported"));
            future("reply", watch_key())
        } else {
            error(supply, failure)
        };
        let failure = relay.control(id(1), response);
        assert_eq!(
            failure.len(),
            1,
            "the supplier has answered: nothing to cancel"
        );
        let [failure] = sent(&failure, id(3)).try_into().ok().unwrap();
        assert_eq!(
            failed(&viewer.control(id(2), failure)),
            [(request, expected.to_string())]
        );

        // Rule 7: the failed range ends alone.
        let response = source.read_result(the_read(&read), reply(vec![42], Some(18), true));
        let forwarded = pass(&mut relay, id(1), frames(&response, id(2)));
        let delivered = pass(&mut viewer, id(2), frames(&forwarded, id(3)));
        assert!(
            matches!(received(&delivered).as_slice(), [(read, result)] if *read == sibling && result.bytes == [42])
        );
        assert!(relay.engine.ranges.is_empty() && viewer.engine.ranges.is_empty());
    }
}

#[test]
fn source_replacement_and_cancellation_retire_only_their_reads() {
    let mut source = ByteDelivery::new();
    source.update(plan(1, None, &[2], false), peers());
    assert!(source.control(id(9), pull(20, 0, 10)).is_empty());
    let first = the_read(&source.control(id(2), pull(20, 0, 10)));
    let second = the_read(&source.control(id(2), pull(21, 10, 10)));
    let cancelled = source.control(id(2), cancel(id(20)));
    assert!(matches!(
        cancelled.as_slice(),
        [
            ByteEffect::CancelRead { request_id },
            ByteEffect::DropRequest { peer, request_id: dropped },
        ] if *request_id == first && *peer == id(2) && *dropped == id(20)
    ));
    assert_eq!(source.engine.ranges.len(), 1);
    let mut replacement = watch_plan(None, vec![id(2)], false);
    replacement.source.resource_id = id(13);
    let replaced = source.update(vec![BytePlan::watch(&replacement, id(1))], peers());
    assert!(matches!(
        replaced.as_slice(),
        [
            ByteEffect::DropScope { peer, scope: dropped },
            ByteEffect::CancelRead { request_id },
        ] if *peer == id(2) && *dropped == scope() && *request_id == second
    ));
    assert!(sent(&replaced, id(2)).is_empty(), "peers are not told");
    assert!(source.read_failed(second, "source_failed").is_empty());
    assert!(source.engine.ranges.is_empty());
}

#[test]
fn held_pulls_count_toward_their_peer_and_retire_without_reading() {
    let mut source = ByteDelivery::new();
    assert!(source.control(id(2), pull(20, 7, 10)).is_empty());
    assert!(
        source.engine.held.is_empty(),
        "a peer with no pair cannot hold a place"
    );
    source.update(vec![], peers());
    let held = 20..20 + MAX_RANGES as u128;
    for request in held.clone() {
        assert!(source.control(id(2), pull(request, 7, 10)).is_empty());
    }
    assert!(
        source.control(id(2), pull(20, 7, 10)).is_empty(),
        "a pull that is already held is not counted again"
    );
    assert_eq!(
        errors(&source.control(id(2), pull(held.end, 7, 10)), id(2)),
        [(id(held.end), "busy".into())]
    );
    assert!(
        source.control(id(3), pull(held.end, 7, 10)).is_empty(),
        "another peer's pull is held beside them"
    );
    source.control(id(3), cancel(id(20)));
    assert_eq!(source.engine.held.len(), MAX_RANGES + 1);
    source.control(id(2), cancel(id(20)));
    assert_eq!(source.engine.held.len(), MAX_RANGES);
    assert!(
        source.control(id(2), pull(held.end, 7, 10)).is_empty(),
        "a request that ended leaves the peer room for one more"
    );
    source.update(plan(1, None, &[], true), peers());
    // The session's own reads take no place from a pull that waits for its plan.
    for (request, offset) in [(1000, 7), (1001, 17)] {
        let effects = source.read(key(), id(request), offset, 10);
        assert!(matches!(effects.as_slice(), [ByteEffect::Read { .. }]));
    }
    assert_eq!(source.engine.held.len(), MAX_RANGES + 1);
    assert!(source.peer_lost(id(2)).is_empty());
    assert_eq!(source.engine.held.len(), 1, "the other peer's pull remains");
    assert_eq!(
        source.engine.ranges.len(),
        2,
        "another consumer's reads remain"
    );
    source.control(id(2), pull(20, 7, 10));
    assert_eq!(source.engine.held.len(), 2);
    let retired = source.update(plan(1, None, &[], true), vec![]);
    assert!(source.engine.held.is_empty() && retired.is_empty());
}

#[test]
fn early_watch_pull_waits_for_a_grant_and_can_be_cancelled() {
    let mut source = ByteDelivery::new();
    let listed = || plan(1, None, &[2], false);
    // A pull held before the grant is served when grant and plan arrive, however late.
    source.update(vec![], roomless());
    assert!(source.control(id(2), pull(20, 0, 10)).is_empty());
    assert!(source.update(listed(), roomless()).is_empty());
    assert_eq!(source.engine.held.len(), 1);
    assert_eq!(reads(&source.update(listed(), peers())).len(), 1);

    // The peer cancels.
    source.update(vec![], roomless());
    assert!(source.control(id(2), pull(24, 0, 10)).is_empty());
    assert!(source.control(id(2), cancel(id(24))).is_empty());
    assert!(source.update(listed(), peers()).is_empty());
}

#[test]
fn one_failed_send_ends_one_read_and_a_route_change_waits() {
    let (_, _, mut viewer) = line();
    let first = request_of(&the_pull(&viewer.read(key(), id(20), 7, 10), id(2)));
    viewer.read(key(), id(21), 17, 10);
    let effects = viewer.send_failed(id(2), &key(), first, "busy");
    assert_eq!(failed(&effects), [(id(20), "busy".to_string())]);
    assert_eq!(
        effects.len(),
        1,
        "a pull that was not sent is not cancelled"
    );
    assert_eq!(viewer.engine.ranges.len(), 1);
    // Rule 8: the read moves to the upstream the plan now names.
    let changed = viewer.update(plan(3, Some(1), &[], true), peers());
    assert!(failed(&changed).is_empty());
    assert_eq!(cancels(&changed, id(2)), 1);
    assert!(matches!(
        the_pull(&changed, id(1)),
        ControlFrame::Watch(ByteControl::Pull {
            offset: 17,
            length: Some(10),
            ..
        })
    ));
}

#[test]
fn read_bounds_and_empty_eof_have_one_terminal_result() {
    let mut source = ByteDelivery::new();
    let mut viewer = ByteDelivery::new();
    source.update(plan(1, None, &[2], false), peers());
    viewer.update(plan(2, Some(1), &[], true), peers());
    for (offset, length) in [(u64::MAX, 1), (0, 0), (1, 0)] {
        assert_eq!(
            failed(&viewer.read(key(), id(19), offset, length)),
            [(id(19), "invalid_range".to_string())]
        );
        assert_eq!(
            errors(&source.control(id(2), pull(19, offset, length)), id(2)),
            [(id(19), "invalid_range".to_string())]
        );
    }
    let pull = the_pull(&viewer.read(key(), id(20), 10, 1), id(1));
    let read = the_read(&source.control(id(2), pull));
    let response = source.read_result(read, reply(vec![], Some(10), true));
    let [frame] = frames(&response, id(2)).try_into().ok().expect("one frame");
    assert!(matches!(
        received(&viewer.chunk(id(1), &frame).unwrap()).as_slice(),
        [(read, result)] if *read == id(20) && result.bytes.is_empty() && result.eof
    ));
    for request in 0..MAX_RANGES as u128 {
        assert_eq!(
            pulls(
                &viewer.read(key(), id(30 + request), request as u64, 1),
                id(1)
            )
            .len(),
            1
        );
    }
    assert!(
        viewer
            .read(key(), id(1000), MAX_RANGES as u64, 1)
            .is_empty(),
        "the session's own reader is never answered busy: the read waits its turn"
    );
    assert!(
        viewer.read(key(), id(1001), 0, 1).is_empty(),
        "a joined read"
    );
    // Rule 8: the lost supplier ends none of them.
    assert!(viewer.peer_lost(id(1)).is_empty());
    assert_eq!(viewer.engine.ranges.len(), MAX_RANGES + 1);
}

/// One read of one byte at each of `offsets`. The request of offset `n` is `5000 + n`.
fn read_each(viewer: &mut ByteDelivery, offsets: impl IntoIterator<Item = u64>) -> Vec<ByteEffect> {
    offsets
        .into_iter()
        .flat_map(|offset| viewer.read(key(), id(5000 + offset as u128), offset, 1))
        .collect()
}
fn pulled_offset(pull: &ControlFrame) -> u64 {
    match pull {
        ControlFrame::Watch(ByteControl::Pull { offset, .. }) => *offset,
        _ => panic!("a watch pull"),
    }
}

#[test]
fn ranges_beyond_the_bound_wait_their_turn_at_one_upstream_in_opening_order() {
    let (_, _, mut viewer) = line();
    let bound = MAX_RANGES as u64;
    let out = pulls(&read_each(&mut viewer, 0..bound), id(2));
    assert_eq!(out.len(), MAX_RANGES);
    // Three more, opened against the order of their offsets.
    let waiting = read_each(&mut viewer, [bound + 2, bound + 1, bound]);
    assert!(waiting.is_empty(), "no pull, and no busy");
    // A request that is delivered gives its turn to the range that opened first.
    let header = serde_json::to_vec(&serde_json::json!({
        "requestId": request_of(&out[0]), "offset": 0, "length": 1, "eof": false,
        "mediaType": "video/mp4"
    }))
    .unwrap();
    let frame = [&(header.len() as u16).to_be_bytes()[..], &header, &[1]].concat();
    let delivered = viewer.chunk(id(2), &frame).unwrap();
    assert_eq!(received(&delivered).len(), 1);
    assert_eq!(pulled_offset(&the_pull(&delivered, id(2))), bound + 2);
    // A request that fails gives the next.
    let ended = viewer.control(id(2), error(request_of(&out[1]), "source_failed"));
    assert_eq!(failed(&ended).len(), 1);
    assert_eq!(pulled_offset(&the_pull(&ended, id(2))), bound + 1);
    // A request the reader cancels gives the next.
    let cancelled = viewer.cancel(id(5002));
    assert_eq!(cancels(&cancelled, id(2)), 1);
    assert_eq!(pulled_offset(&the_pull(&cancelled, id(2))), bound);
    assert!(pulls(&viewer.cancel(id(5003)), id(2)).is_empty());
    assert_eq!(viewer.engine.requests_out()[&Some(id(2))], MAX_RANGES - 1);

    // Requests the plan releases give their turns at the new upstream, oldest first.
    assert_eq!(read_each(&mut viewer, 1000..1005).len(), 1);
    let moved = viewer.update(plan(3, Some(1), &[], true), peers());
    assert_eq!(cancels(&moved, id(2)), MAX_RANGES);
    let again = pulls(&moved, id(1));
    assert_eq!(again.len(), MAX_RANGES);
    assert!(again.iter().all(|pull| pulled_offset(pull) <= 1000));
    assert_eq!(viewer.engine.ranges.len(), MAX_RANGES + 4);
}

#[test]
fn origin_reads_beyond_the_bound_wait_their_turn_in_opening_order() {
    let mut source = ByteDelivery::new();
    source.update(plan(1, None, &[2, 3], false), peers());
    let out: Vec<_> = (0..MAX_RANGES as u128)
        .map(|request| the_read(&source.control(id(2), pull(request, request as u64, 1))))
        .collect();
    // Another peer is admitted, and its ranges wait for the origin.
    assert!(source.control(id(3), pull(901, 901, 1)).is_empty());
    assert!(source.control(id(3), pull(900, 900, 1)).is_empty());
    let answered = source.read_result(out[0], reply(vec![1], None, false));
    assert_eq!(frames(&answered, id(2)).len(), 1);
    assert!(matches!(reads(&answered).as_slice(), [(_, 901, 1)]));
    let ended = source.read_failed(out[1], "source_failed");
    assert_eq!(errors(&ended, id(2)).len(), 1);
    assert!(matches!(reads(&ended).as_slice(), [(_, 900, 1)]));
    assert!(reads(&source.read_failed(out[2], "source_failed")).is_empty());
    assert_eq!(source.engine.requests_out()[&None], MAX_RANGES - 1);
}

#[test]
fn each_supplier_has_its_own_turns() {
    // Session 3 reads one activity from peer 2, another from peer 1, and is the origin
    // of a third.
    let other = |activity: u128, session: u128, upstream: Option<u128>| {
        let mut other = watch_plan(upstream.map(id), vec![], true);
        other.activity_id = id(activity);
        other.source.session_id = id(session);
        BytePlan::watch(&other, id(3))
    };
    let resource = |activity: u128| {
        ByteKey::Watch(WatchKey {
            activity_id: id(activity),
            ..watch_key()
        })
    };
    let mut plans = plan(3, Some(2), &[], true);
    plans.extend([other(30, 1, Some(1)), other(31, 3, None)]);
    let mut viewer = ByteDelivery::new();
    viewer.update(plans, peers());
    let bound = MAX_RANGES as u64;
    assert_eq!(
        pulls(&read_each(&mut viewer, 0..bound), id(2)).len(),
        MAX_RANGES
    );
    assert!(read_each(&mut viewer, [bound]).is_empty());
    assert_eq!(
        pulls(&viewer.read(resource(30), id(1), 0, 1), id(1)).len(),
        1
    );
    assert_eq!(reads(&viewer.read(resource(31), id(2), 0, 1)).len(), 1);
    let out = viewer.engine.requests_out();
    assert_eq!(
        (out[&Some(id(2))], out[&Some(id(1))], out[&None]),
        (MAX_RANGES, 1, 1)
    );
}

#[test]
fn a_peer_beyond_its_bound_is_answered_busy_and_another_peer_is_admitted() {
    let mut source = ByteDelivery::new();
    source.update(plan(1, None, &[2, 3], false), peers());
    for request in 0..MAX_RANGES as u128 {
        assert_eq!(
            reads(&source.control(id(2), pull(request, request as u64, 1))).len(),
            1
        );
    }
    let busy = |effects: Vec<ByteEffect>, request: u128| {
        assert_eq!(effects.len(), 1);
        errors(&effects, id(2)) == [(id(request), "busy".to_string())]
    };
    assert!(busy(source.control(id(2), pull(1000, 1000, 1)), 1000));
    assert!(
        busy(source.control(id(2), pull(1001, 0, 1)), 1001),
        "a second request for an extent it consumes counts like any other"
    );
    assert!(
        source.control(id(2), pull(0, 0, 1)).is_empty(),
        "a request sent again is the same request"
    );
    // Another peer joins a range and opens one, which waits for the origin.
    assert!(source.control(id(3), pull(2000, 0, 1)).is_empty());
    assert!(source.control(id(3), pull(2001, 2001, 1)).is_empty());
    assert_eq!(source.engine.ranges.len(), MAX_RANGES + 1);
    // A request of the peer that ends leaves it room for one more.
    assert_eq!(reads(&source.control(id(2), cancel(id(5)))).len(), 1);
    assert!(source.control(id(2), pull(1000, 1000, 1)).is_empty());
    assert_eq!(source.engine.requests_of(id(2)), MAX_RANGES);
    assert_eq!(source.engine.requests_of(id(3)), 2);
}

#[test]
fn a_held_pull_counts_toward_its_peers_bound() {
    let mut source = ByteDelivery::new();
    source.update(plan(1, None, &[2], false), peers());
    // A pull of an activity no plan lists yet is held.
    let unplanned = WatchKey {
        activity_id: id(30),
        ..watch_key()
    };
    let held = |request: u128| {
        ControlFrame::Watch(ByteControl::Pull {
            key: unplanned.clone(),
            request_id: id(request),
            offset: 0,
            length: Some(1),
        })
    };
    assert!(source.control(id(2), held(1)).is_empty());
    for request in 1..MAX_RANGES as u128 {
        assert_eq!(
            reads(&source.control(id(2), pull(100 + request, request as u64, 1))).len(),
            1
        );
    }
    for refused in [pull(5000, 5000, 1), held(2)] {
        let request = request_of(&refused);
        assert_eq!(
            errors(&source.control(id(2), refused), id(2)),
            [(request, "busy".to_string())]
        );
    }
    let cancel = ControlFrame::Watch(ByteControl::Cancel {
        key: unplanned.clone(),
        request_id: id(1),
    });
    source.control(id(2), cancel);
    assert_eq!(reads(&source.control(id(2), pull(5000, 5000, 1))).len(), 1);
}

#[test]
fn the_sessions_own_reader_is_never_answered_busy() {
    let mut viewer = ByteDelivery::new();
    let twice = 2 * MAX_RANGES as u64;
    // Before a plan, behind an upstream, and at the origin.
    assert!(read_each(&mut viewer, 0..twice).is_empty());
    let supplied = viewer.update(plan(3, Some(2), &[], true), peers());
    assert_eq!(supplied.len(), MAX_RANGES);
    assert_eq!(pulls(&supplied, id(2)).len(), MAX_RANGES);
    let mut origin = ByteDelivery::new();
    origin.update(plan(1, None, &[], true), peers());
    let effects = read_each(&mut origin, 0..twice);
    assert_eq!(effects.len(), MAX_RANGES);
    assert_eq!(reads(&effects).len(), MAX_RANGES);
    for node in [viewer, origin] {
        assert_eq!(node.engine.ranges.len(), 2 * MAX_RANGES);
    }
}

#[test]
fn a_lost_peer_is_forgotten_when_its_pair_is_gone() {
    let (_, mut relay, _) = line();
    relay.control(id(3), pull(20, 0, 4));
    relay.peer_lost(id(1));
    let listed = || plan(2, Some(1), &[3], false);
    assert!(relay.update(listed(), peers()).is_empty());
    assert_eq!(
        relay.engine.lost.len(),
        1,
        "a pair that stands keeps its lost lane"
    );
    let without: Vec<_> = peers()
        .into_iter()
        .filter(|(peer, _)| *peer != id(1))
        .collect();
    assert!(relay.update(listed(), without).is_empty());
    assert!(relay.engine.lost.is_empty());
    // A pair that returns is taken to have its lane until a failed send says otherwise.
    assert_eq!(pulls(&relay.update(listed(), peers()), id(1)).len(), 1);
}

#[test]
fn one_party_may_ask_for_one_extent_twice() {
    let (mut source, mut relay, mut viewer) = line();
    // Two reads of the session's own reader: every fetch starts with the same stat read.
    let pull = the_pull(&viewer.read(key(), id(20), 0, 1), id(2));
    assert!(viewer.read(key(), id(21), 0, 1).is_empty());
    // Two pulls of one peer.
    let pull = the_pull(&relay.control(id(3), pull), id(1));
    assert!(relay.control(id(3), self::pull(77, 0, 1)).is_empty());
    let read = the_read(&source.control(id(2), pull));
    let response = source.read_result(read, reply(vec![9], Some(5), false));
    let forwarded = pass(&mut relay, id(1), frames(&response, id(2)));
    let to_viewer = frames(&forwarded, id(3));
    assert_eq!(
        to_viewer.len(),
        2,
        "each request of the peer has its own reply"
    );
    let delivered = pass(&mut viewer, id(2), to_viewer);
    let mut readers: Vec<_> = received(&delivered)
        .into_iter()
        .map(|(read, result)| (read, result.bytes))
        .collect();
    readers.sort();
    assert_eq!(readers, [(id(20), vec![9]), (id(21), vec![9])]);
    // Each consumer has its own cancel.
    viewer.read(key(), id(22), 0, 1);
    viewer.read(key(), id(23), 0, 1);
    assert!(viewer.cancel(id(22)).is_empty());
    assert_eq!(cancels(&viewer.cancel(id(23)), id(2)), 1);
}

#[test]
fn the_same_read_after_delivery_is_read_again() {
    // A playlist changes under one address, so nothing delivered is kept.
    let mut source = ByteDelivery::new();
    source.update(plan(1, None, &[2], false), peers());
    for revision in [1, 2] {
        let read = the_read(&source.control(id(2), pull(20, 0, RANGE_BYTES)));
        let response = source.read_result(read, reply(vec![revision], None, true));
        assert_eq!(frames(&response, id(2)).len(), 1);
    }
    let mut viewer = ByteDelivery::new();
    viewer.update(plan(3, Some(2), &[], true), peers());
    for revision in [1, 2] {
        let pull = the_pull(&viewer.read(key(), id(20), 0, RANGE_BYTES), id(2));
        let header = serde_json::json!({
            "requestId": request_of(&pull), "offset": 0, "length": 1, "eof": true,
            "mediaType": "application/vnd.apple.mpegurl"
        });
        let header = serde_json::to_vec(&header).unwrap();
        let frame = [
            &(header.len() as u16).to_be_bytes()[..],
            &header,
            &[revision],
        ]
        .concat();
        assert!(matches!(
            received(&viewer.chunk(id(2), &frame).unwrap()).as_slice(),
            [(_, result)] if result.bytes == [revision]
        ));
    }
}

#[test]
fn a_reply_has_progress_and_agrees_with_its_total() {
    let mut source = ByteDelivery::new();
    source.update(plan(1, None, &[2], false), peers());
    let mut answer = |result: ByteReply| {
        let read = the_read(&source.control(id(2), pull(20, 10, 4)));
        let effects = source.read_result(read, result);
        match errors(&effects, id(2)).as_slice() {
            [] => Ok(frames(&effects, id(2)).len()),
            [(_, code)] => Err(code.clone()),
            _ => panic!("one outcome"),
        }
    };
    let invalid = Err("invalid_response".to_string());
    assert_eq!(answer(reply(vec![1; 4], None, false)), Ok(1));
    assert_eq!(answer(reply(vec![1; 4], Some(14), true)), Ok(1));
    assert_eq!(
        answer(reply(vec![1; 2], Some(12), true)),
        Ok(1),
        "short at the end"
    );
    assert_eq!(
        answer(reply(vec![], Some(10), true)),
        Ok(1),
        "empty at the end"
    );
    assert_eq!(answer(reply(vec![1; 2], None, true)), Ok(1));
    assert_eq!(
        answer(reply(vec![1; 5], None, false)),
        invalid,
        "longer than asked"
    );
    assert_eq!(
        answer(reply(vec![1; 2], None, false)),
        Ok(1),
        "short before the end"
    );
    assert_eq!(
        answer(reply(vec![1; 4], Some(13), false)),
        invalid,
        "beyond its total"
    );
    assert_eq!(
        answer(reply(vec![1; 4], Some(14), false)),
        invalid,
        "the end unsaid"
    );
    assert_eq!(
        answer(reply(vec![1; 4], Some(15), true)),
        invalid,
        "an end before the total"
    );
    let mut undescribed = reply(vec![1; 4], None, false);
    undescribed.media_type = None;
    assert_eq!(
        answer(undescribed),
        invalid,
        "a live reply describes itself"
    );
}

#[test]
fn a_relay_checks_each_frame_against_the_read() {
    let relay = || {
        let (_, mut relay, _) = line();
        let supply = request_of(&the_pull(&relay.control(id(3), pull(20, 10, 4)), id(1)));
        (relay, supply)
    };
    let frame = |supply: Uuid, offset: u64, length: usize, eof: bool, bytes: &[u8]| {
        let header = serde_json::json!({
            "requestId": supply, "offset": offset, "length": length, "eof": eof,
            "mediaType": "video/mp4"
        });
        let header = serde_json::to_vec(&header).unwrap();
        [&(header.len() as u16).to_be_bytes()[..], &header, bytes].concat()
    };
    let (mut whole, supply) = relay();
    assert!(whole
        .chunk(id(1), &frame(supply, 10, 4, false, &[1, 2]))
        .unwrap()
        .is_empty());
    assert!(
        whole
            .chunk(id(3), &frame(supply, 12, 4, false, &[3, 4]))
            .unwrap()
            .is_empty(),
        "only the supplier's frames count"
    );
    let effects = whole
        .chunk(id(1), &frame(supply, 12, 4, false, &[3, 4]))
        .unwrap();
    assert_eq!(frames(&effects, id(3)).len(), 1);

    // A second frame out of place, of another length, of another end, or too long.
    let second: [(u64, usize, bool, &[u8]); 4] = [
        (13, 4, false, &[3, 4]),
        (12, 3, true, &[3]),
        (12, 4, true, &[3, 4]),
        (12, 4, false, &[3, 4, 5]),
    ];
    for (offset, length, eof, bytes) in second {
        let (mut relay, supply) = relay();
        assert!(relay
            .chunk(id(1), &frame(supply, 10, 4, false, &[1, 2]))
            .unwrap()
            .is_empty());
        let effects = relay
            .chunk(id(1), &frame(supply, offset, length, eof, bytes))
            .unwrap();
        assert_eq!(
            errors(&effects, id(3)),
            [(id(20), "invalid_response".to_string())]
        );
        assert_eq!(
            cancels(&effects, id(1)),
            1,
            "the supplier may still be sending"
        );
        assert!(relay.engine.ranges.is_empty());
    }
}

#[test]
fn a_late_pull_is_retired_on_the_surviving_control_lane() {
    let (mut source, mut relay, _) = line();
    let pending = the_pull(&relay.control(id(3), pull(20, 0, 4)), id(1));
    // The two lanes close independently. Deliver the old pull after bulk closes.
    assert!(source.bulk_lost(id(2)).is_empty());
    let retired = relay.bulk_lost(id(1));
    assert!(relay.bulk_lost(id(1)).is_empty());
    let [stop] = sent(&retired, id(1)).try_into().ok().expect("one cancel");
    assert_eq!(cancels(&retired, id(1)), 1);
    assert_eq!(request_of(&stop), request_of(&pending));
    let old_read = the_read(&source.control(id(2), pending));
    let released = source.control(id(2), stop);
    assert!(released.iter().any(|e| matches!(e, ByteEffect::CancelRead { request_id } if *request_id == old_read)));

    // The new pull can reach the source before it sees its own replacement bulk lane.
    let retry = the_pull(&relay.peer_ready(id(1)), id(1));
    let new_read = the_read(&source.control(id(2), retry));
    assert!(source.peer_ready(id(2)).is_empty());
    let ending = relay.control(id(3), cancel(id(20)));
    let [stop] = sent(&ending, id(1)).try_into().ok().expect("one cancel");
    let released = source.control(id(2), stop);
    assert!(released.iter().any(|e| matches!(e, ByteEffect::CancelRead { request_id } if *request_id == new_read)));
    assert!(source.engine.ranges.is_empty());
}

#[test]
fn a_range_waits_through_a_lost_supplier() {
    // The lane opens again.
    let (_, mut relay, _) = line();
    let first = request_of(&the_pull(&relay.control(id(3), pull(20, 0, 4)), id(1)));
    assert!(
        relay.peer_lost(id(1)).is_empty(),
        "nothing can be sent to a closed lane"
    );
    assert!(
        relay.control(id(3), pull(21, 4, 4)).is_empty(),
        "a new range waits too"
    );
    assert!(
        relay
            .update(plan(2, Some(1), &[3], false), peers())
            .is_empty(),
        "a plan that still names the lost upstream sends nothing into its closed lane"
    );
    let again = pulls(&relay.peer_ready(id(1)), id(1));
    assert_eq!(again.len(), 2);
    let second = request_of(&again[0]);
    assert_ne!(first, second);
    let late = serde_json::to_vec(&serde_json::json!({
        "requestId": first, "offset": 0, "length": 4, "eof": false, "mediaType": "video/mp4"
    }))
    .unwrap();
    let late = [&(late.len() as u16).to_be_bytes()[..], &late, &[1; 4]].concat();
    assert!(
        relay.chunk(id(1), &late).unwrap().is_empty(),
        "the old request is over"
    );
    assert_eq!(relay.engine.ranges.len(), 2);

    // The plan names another upstream. What had arrived is dropped.
    let (_, mut relay, _) = line();
    let first = request_of(&the_pull(&relay.control(id(3), pull(20, 0, 4)), id(1)));
    let half = serde_json::to_vec(&serde_json::json!({
        "requestId": first, "offset": 0, "length": 4, "eof": false, "mediaType": "video/mp4"
    }))
    .unwrap();
    let half = [&(half.len() as u16).to_be_bytes()[..], &half, &[1; 2]].concat();
    assert!(relay.chunk(id(1), &half).unwrap().is_empty());
    assert!(relay.peer_lost(id(1)).is_empty());
    let mut everyone = peers();
    everyone.push((id(4), vec!["room".into()]));
    let moved = relay.update(plan(2, Some(4), &[3], false), everyone);
    assert_eq!(
        cancels(&moved, id(1)),
        0,
        "the lost upstream held no request"
    );
    let second = request_of(&the_pull(&moved, id(4)));
    let whole = serde_json::to_vec(&serde_json::json!({
        "requestId": second, "offset": 0, "length": 4, "eof": false, "mediaType": "video/mp4"
    }))
    .unwrap();
    let whole = [&(whole.len() as u16).to_be_bytes()[..], &whole, &[2; 4]].concat();
    let delivered = relay.chunk(id(4), &whole).unwrap();
    let [frame] = frames(&delivered, id(3))
        .try_into()
        .ok()
        .expect("one frame");
    assert!(frame.ends_with(&[2; 4]));

    // A plan without a supplier, then one with it again.
    let (_, _, mut viewer) = line();
    viewer.read(key(), id(20), 0, 4);
    let waiting = viewer.update(plan(3, None, &[], true), peers());
    assert_eq!(cancels(&waiting, id(2)), 1);
    assert!(failed(&waiting).is_empty());
    assert_eq!(
        pulls(&viewer.update(plan(3, Some(2), &[], true), peers()), id(2)).len(),
        1
    );
}

#[test]
fn an_upstream_change_cancels_the_old_upstream_while_its_lane_stands() {
    let mut everyone = peers();
    everyone.push((id(4), vec!["room".into()]));
    let (_, mut relay, _) = line();
    relay.update(plan(2, Some(1), &[3], false), everyone.clone());
    let first = request_of(&the_pull(&relay.control(id(3), pull(20, 0, 4)), id(1)));
    let moved = relay.update(plan(2, Some(4), &[3], false), everyone.clone());
    assert!(matches!(
        sent(&moved, id(1)).as_slice(),
        [ControlFrame::Watch(ByteControl::Cancel { request_id, .. })] if *request_id == first
    ));
    assert_eq!(pulls(&moved, id(4)).len(), 1);
    assert!(errors(&moved, id(3)).is_empty(), "the consumer waits");

    // The old upstream held the pull for a plan that never listed the relay: the
    // cancel is what ends it there.
    let mut old = ByteDelivery::new();
    old.update(vec![], everyone.clone());
    let pull = ControlFrame::Watch(ByteControl::Pull {
        key: watch_key(),
        request_id: first,
        offset: 0,
        length: Some(4),
    });
    old.control(id(2), pull);
    assert_eq!(old.engine.held.len(), 1);
    let [cancel] = sent(&moved, id(1)).try_into().ok().unwrap();
    old.control(id(2), cancel);
    assert!(old.engine.held.is_empty());

    // An upstream that lost the room is not sent to: it drops the pull with the grant.
    let (_, mut relay, _) = line();
    relay.control(id(3), self::pull(20, 0, 4));
    everyone.retain(|(peer, _)| *peer != id(1));
    let moved = relay.update(plan(2, Some(4), &[3], false), everyone);
    assert!(sent(&moved, id(1)).is_empty());
    assert_eq!(pulls(&moved, id(4)).len(), 1);
}

#[test]
fn a_peer_that_leaves_a_scope_has_its_queued_frames_dropped() {
    let drops = |effects: &[ByteEffect]| -> Vec<Uuid> {
        effects
            .iter()
            .filter_map(|effect| match effect {
                ByteEffect::DropScope {
                    peer,
                    scope: dropped,
                } if *dropped == scope() => Some(*peer),
                _ => None,
            })
            .collect()
    };
    let mut source = ByteDelivery::new();
    assert!(source
        .update(plan(1, None, &[2, 3], false), peers())
        .is_empty());
    assert!(source
        .update(plan(1, None, &[2, 3], false), peers())
        .is_empty());
    // It leaves the downstream, with a read in flight.
    let read = the_read(&source.control(id(3), pull(20, 0, 4)));
    let left = source.update(plan(1, None, &[2], false), peers());
    assert_eq!(drops(&left), [id(3)]);
    assert!(sent(&left, id(3)).is_empty(), "the peer is not told");
    assert!(
        matches!(left.as_slice(), [_, ByteEffect::CancelRead { request_id }] if *request_id == read)
    );
    // It loses the room's grant.
    let ungranted = source.update(plan(1, None, &[2], false), roomless());
    assert_eq!(drops(&ungranted), [id(2)]);
    assert!(source
        .update(plan(1, None, &[2], false), roomless())
        .is_empty());
    // The plan is withdrawn.
    source.update(plan(1, None, &[2, 3], false), peers());
    assert_eq!(drops(&source.update(vec![], peers())), [id(2), id(3)]);
    // A consumer's cancel drops that request alone.
    source.update(plan(1, None, &[2], false), peers());
    assert!(matches!(
        source.control(id(2), cancel(id(20))).as_slice(),
        [ByteEffect::DropRequest { peer, request_id }] if *peer == id(2) && *request_id == id(20)
    ));
}

#[test]
fn the_plan_is_the_authority_for_the_sessions_own_reads() {
    let mut viewer = ByteDelivery::new();
    // A read of a scope that has had no plan yet waits.
    assert!(viewer.read(key(), id(20), 0, 4).is_empty());
    assert_eq!(
        pulls(&viewer.update(plan(3, Some(2), &[], true), peers()), id(2)).len(),
        1
    );
    // A plan with another source ends it, and the peers are not told an error.
    let mut other = watch_plan(Some(id(2)), vec![], true);
    other.source.resource_id = id(13);
    let changed = viewer.update(vec![BytePlan::watch(&other, id(3))], peers());
    assert_eq!(failed(&changed), [(id(20), "unavailable".to_string())]);
    assert_eq!(cancels(&changed, id(2)), 1);
    assert!(errors(&changed, id(2)).is_empty());
    // A withdrawn plan ends it.
    viewer.read(key(), id(21), 0, 4);
    assert_eq!(
        failed(&viewer.update(vec![], peers())),
        [(id(21), "unavailable".to_string())]
    );
    // A plan that does not say this session receives admits no read.
    viewer.read(key(), id(22), 0, 4);
    assert_eq!(
        failed(&viewer.update(plan(3, Some(2), &[], false), peers())),
        [(id(22), "unavailable".to_string())]
    );
    assert_eq!(
        failed(&viewer.read(key(), id(23), 0, 4)),
        [(id(23), "forbidden".to_string())]
    );
    assert!(viewer.engine.ranges.is_empty());
}

#[test]
fn a_receiver_sets_no_frame_size_and_a_sender_keeps_to_sixteen_kib() {
    assert_eq!(FRAME_BYTES, 16 * 1024);
    let (mut source, mut relay, _) = line();
    let supply = the_pull(&relay.control(id(3), pull(20, 0, RANGE_BYTES)), id(1));
    // One message with the whole range, as a later build's sender may cut it.
    let header = serde_json::to_vec(&serde_json::json!({
        "requestId": request_of(&supply), "offset": 0, "length": RANGE_BYTES, "eof": false,
        "mediaType": "video/mp4", "padding": "x".repeat(FRAME_BYTES)
    }))
    .unwrap();
    let message = [
        &(header.len() as u16).to_be_bytes()[..],
        &header,
        &[5; RANGE_BYTES],
    ]
    .concat();
    assert!(message.len() > RANGE_BYTES + FRAME_BYTES);
    let forwarded = frames(&relay.chunk(id(1), &message).unwrap(), id(3));
    assert!(forwarded.len() > 1);
    assert!(forwarded.iter().all(|frame| frame.len() <= FRAME_BYTES));
    assert_eq!(forwarded.iter().map(Vec::len).max(), Some(FRAME_BYTES));

    // A header with no room left is not framed: only a source's media type does that.
    let read = the_read(&source.control(id(2), supply));
    let mut long = reply(vec![1], None, true);
    long.media_type = Some("m".repeat(FRAME_BYTES));
    let effects = source.read_result(read, long);
    assert!(frames(&effects, id(2)).is_empty());
    assert!(matches!(errors(&effects, id(2)).as_slice(), [(_, code)] if code == "source_failed"));
    assert!(source.engine.ranges.is_empty());
}

#[test]
fn a_reply_that_cannot_be_sent_is_told_to_its_consumer() {
    let mut source = ByteDelivery::new();
    source.update(plan(1, None, &[2], false), peers());
    let read = the_read(&source.control(id(2), pull(20, 0, 4)));
    let response = source.read_result(read, reply(vec![1; 4], None, false));
    let [ByteEffect::SendReply {
        peer,
        key,
        request_id,
        ..
    }] = response.as_slice()
    else {
        panic!("one frame")
    };
    // The adapter's queue is full while the lane stands.
    let effects = source.send_failed(*peer, key, *request_id, "busy");
    assert_eq!(effects.len(), 1);
    assert_eq!(errors(&effects, id(2)), [(id(20), "busy".to_string())]);
}

#[test]
fn effects_and_keys_keep_their_json_shape() {
    let json = |effect: ByteEffect| serde_json::to_value(effect).unwrap();
    let file = FileKey {
        room_id: "room".into(),
        message_seq: 7,
        attachment_id: id(99),
    };
    assert_eq!(
        json(send(
            id(2),
            &key(),
            id(20),
            Outgoing::Pull {
                offset: 7,
                length: Some(9)
            }
        )),
        serde_json::json!({"type": "send_control", "peer": id(2), "control": {"kind": "watch", "body": {
            "type": "pull", "key": {"roomId": "room", "activityId": id(10), "resourceId": id(12)},
            "requestId": id(20), "offset": 7, "length": 9
        }}})
    );
    assert_eq!(
        json(send(
            id(2),
            &file.clone().into(),
            id(20),
            Outgoing::Error("busy")
        ))["control"],
        serde_json::json!({"kind": "file", "body": {
            "type": "error", "key": {"roomId": "room", "messageSeq": 7, "attachmentId": id(99)},
            "requestId": id(20), "code": "busy"
        }})
    );
    assert_eq!(
        json(ByteEffect::DropScope {
            peer: id(2),
            scope: scope()
        }),
        serde_json::json!({"type": "drop_scope", "peer": id(2),
            "scope": {"kind": "watch", "roomId": "room", "activityId": id(10)}})
    );
    assert_eq!(
        json(ByteEffect::DropScope {
            peer: id(2),
            scope: ByteKey::from(file.clone()).scope()
        })["scope"],
        serde_json::json!({"kind": "file", "roomId": "room", "messageSeq": 7, "attachmentId": id(99)})
    );
    assert_eq!(
        json(ByteEffect::DropRequest {
            peer: id(2),
            request_id: id(20)
        }),
        serde_json::json!({"type": "drop_request", "peer": id(2), "requestId": id(20)})
    );
    assert_eq!(
        json(ByteEffect::Read {
            key: file.clone().into(),
            request_id: id(20),
            offset: 7,
            length: Some(9)
        }),
        serde_json::json!({"type": "read", "requestId": id(20), "offset": 7, "length": 9,
            "key": {"kind": "file", "roomId": "room", "messageSeq": 7, "attachmentId": id(99)}})
    );
    assert_eq!(
        json(ByteEffect::CancelRead { request_id: id(20) }),
        serde_json::json!({"type": "cancel_read", "requestId": id(20)})
    );
    assert_eq!(
        json(ByteEffect::Received {
            request_id: id(20),
            result: reply(vec![1], Some(5), false)
        }),
        serde_json::json!({"type": "received", "requestId": id(20), "result": {
            "mediaType": "video/mp4", "totalSize": 5, "bytes": [1], "eof": false
        }})
    );
    assert_eq!(
        json(ByteEffect::Received {
            request_id: id(20),
            result: ByteReply::default()
        })["result"],
        serde_json::json!({"bytes": [], "eof": false})
    );
    assert_eq!(
        json(ByteEffect::Failed {
            request_id: id(20),
            code: "busy".into()
        }),
        serde_json::json!({"type": "failed", "requestId": id(20), "code": "busy"})
    );
    let plain = serde_json::json!({"roomId": "room", "messageSeq": 7, "attachmentId": id(99)});
    assert_eq!(
        json(ByteEffect::Write {
            key: file.clone(),
            offset: 7,
            bytes: vec![1]
        }),
        serde_json::json!({"type": "write", "key": plain, "offset": 7, "bytes": [1]})
    );
    assert_eq!(
        json(ByteEffect::Complete { key: file.clone() }),
        serde_json::json!({"type": "complete", "key": plain})
    );
    assert_eq!(
        json(ByteEffect::DownloadFailed {
            key: file.clone(),
            code: "interrupted".into()
        }),
        serde_json::json!({"type": "download_failed", "key": plain, "code": "interrupted"})
    );
    let tagged = serde_json::json!({"kind": "file", "roomId": "room", "messageSeq": 7, "attachmentId": id(99)});
    assert_eq!(
        serde_json::from_value::<ByteKey>(tagged).unwrap(),
        ByteKey::File(file)
    );
    assert_eq!(
        serde_json::from_value::<ByteReply>(serde_json::json!({"bytes": [1, 2]})).unwrap(),
        ByteReply {
            bytes: vec![1, 2],
            ..ByteReply::default()
        }
    );
    let frame = ReplyFrames::new(id(20), 7, Arc::new(reply(vec![1], Some(8), true))).unwrap().next().unwrap();
    let header = u16::from_be_bytes([frame[0], frame[1]]) as usize;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&frame[2..2 + header]).unwrap(),
        serde_json::json!({"requestId": id(20), "offset": 7, "length": 1, "eof": true,
            "mediaType": "video/mp4", "totalSize": 8})
    );
    assert_eq!(frame[2 + header..], [1]);
}
#[test]
fn local_exact_and_peer_prefix_share_a_read_but_only_local_continues() {
    let mut origin = ByteDelivery::new();
    origin.update(plan(1, None, &[2], true), peers());
    let effects = origin.control(id(2), pull(30, 0, RANGE_BYTES + 5));
    let [(supply, 0, RANGE_BYTES)] = reads(&effects)[..] else { panic!("bounded read") };
    assert!(origin.read(key(), id(40), 0, RANGE_BYTES + 3).is_empty());
    let effects = origin.read_result(supply, reply(vec![1; RANGE_BYTES], None, false));
    assert!(!frames(&effects, id(2)).is_empty());
    assert!(received(&effects).is_empty());
    let [(tail, offset, 3)] = reads(&effects)[..] else { panic!("local tail") };
    assert_eq!(offset, RANGE_BYTES as u64);
    origin.control(id(2), cancel(id(30)));
    let total = (RANGE_BYTES + 3) as u64;
    let mut tail_reply = reply(vec![2; 3], Some(total), true);
    tail_reply.media_type = Some("VIDEO/MP4".into());
    let complete = origin.read_result(tail, tail_reply);
    let results = received(&complete);
    let [(request, result)] = &results[..] else { panic!("local exact read did not complete") };
    assert_eq!(*request, id(40));
    assert_eq!(result.total_size, Some(total));
    assert_eq!(result.media_type.as_deref(), Some("VIDEO/MP4"));
    assert!(result.eof);
    assert_eq!(result.bytes, [vec![1; RANGE_BYTES], vec![2; 3]].concat());
    assert!(frames(&complete, id(2)).is_empty());
}

#[test]
fn two_hops_choose_a_block_and_local_cancellation_releases_just_its_reader() {
    let (mut source, mut relay, _) = line();
    relay.update(plan(2, Some(1), &[3], true), peers());
    let upstream = the_pull(&relay.control(id(3), pull(30, 7, RANGE_BYTES + 19)), id(1));
    assert!(relay.read(key(), id(40), 7, RANGE_BYTES + 8).is_empty());
    assert!(relay.cancel(id(40)).is_empty());
    let [(source_id, 7, RANGE_BYTES)] = reads(&source.control(id(2), upstream))[..] else {
        panic!("each hop reads one block");
    };
    let effects = source.read_result(source_id, reply(vec![1; 3], None, false));
    let effects = pass(&mut relay, id(1), frames(&effects, id(2)));
    assert!(!frames(&effects, id(3)).is_empty());
    assert!(received(&effects).is_empty());
    assert!(pulls(&effects, id(1)).is_empty());
    assert!(relay.engine.ranges.is_empty());
}

#[test]
fn prefix_descriptor_is_checked_before_buffering() {
    let live = plan(1, None, &[2], false).pop().unwrap().content;
    let description = reply(vec![], None, false);
    assert!(!live.accepts(0, Some(RANGE_BYTES), RANGE_BYTES + 1, &description));
    assert!(!live.accepts(0, Some(RANGE_BYTES), 0, &description));
    assert!(live.accepts(0, Some(RANGE_BYTES), 1, &description));
}

fn shared_watch_relay() -> ByteDelivery {
    let mut relay = ByteDelivery::new();
    let mut grants = peers();
    grants.push((id(4), vec!["room".into()]));
    relay.update(plan(2, Some(1), &[3, 4], true), grants);
    relay
}

#[test]
fn a_waiting_window_shares_one_pull_after_its_first_consumer_cancels() {
    let mut relay = shared_watch_relay();
    // Close the supplier lane to force a queue independently of its credit policy.
    relay.peer_lost(id(1));
    for offset in 0..READ_WINDOW as u64 {
        assert!(relay
            .control(id(4), pull(100 + u128::from(offset), offset, 1))
            .is_empty());
    }
    // B, A and the local reader can independently choose the same request id.
    assert!(relay.control(id(3), pull(100, 0, 1)).is_empty());
    assert!(relay.read(key(), id(100), 0, 1).is_empty());
    assert!(matches!(
        relay.control(id(4), cancel(id(100))).as_slice(),
        [ByteEffect::DropRequest { peer, request_id }] if *peer == id(4) && *request_id == id(100)
    ));

    // An extent whose last reader leaves while it is queued must never be dispatched.
    let abandoned = READ_WINDOW as u64;
    assert!(relay.control(id(3), pull(80, abandoned, 1)).is_empty());
    assert!(relay.read(key(), id(80), abandoned, 1).is_empty());
    assert!(sent(&relay.control(id(3), cancel(id(80))), id(1)).is_empty());
    assert!(relay.cancel(id(80)).is_empty());

    // Drain any order and any number of pulls per turn. Each released credit
    // may make further waiting ranges runnable.
    let mut requests = pulls(&relay.peer_ready(id(1)), id(1));
    let mut served = BTreeSet::new();
    while let Some(request) = requests.pop() {
        let offset = pulled_offset(&request);
        assert!(served.insert(offset), "duplicate upstream read of {offset}");
        let data = reply(vec![9], None, false);
        let chunks =
            ReplyFrames::new(request_of(&request), offset, Arc::new(data.clone())).unwrap();
        let effects = pass(&mut relay, id(1), chunks.collect());
        requests.extend(pulls(&effects, id(1)));
        assert!(failed(&effects).is_empty());
        let replies: Vec<_> = effects
            .iter()
            .filter_map(|effect| match effect {
                ByteEffect::SendReply {
                    peer, request_id, ..
                } => Some((*peer, *request_id)),
                _ => None,
            })
            .collect();
        if offset == 0 {
            assert_eq!(received(&effects), [(id(100), data)]);
            assert_eq!(replies, [(id(3), id(100))]);
        } else {
            assert!(received(&effects).is_empty());
            assert_eq!(replies, [(id(4), id(100 + u128::from(offset)))]);
        }
    }
    assert_eq!(served, (0..READ_WINDOW as u64).collect::<BTreeSet<_>>());
}

#[test]
fn only_the_last_consumer_cancels_a_shared_pull_and_late_bytes_cannot_finish_its_replacement() {
    let mut relay = shared_watch_relay();
    let old = request_of(&the_pull(
        &relay.control(id(4), pull(20, 7, FRAME_BYTES)),
        id(1),
    ));
    let mut chunks =
        ReplyFrames::new(old, 7, Arc::new(reply(vec![1; FRAME_BYTES], None, false))).unwrap();
    assert!(relay
        .chunk(id(1), &chunks.next().unwrap())
        .unwrap()
        .is_empty());
    assert!(relay.control(id(3), pull(20, 7, FRAME_BYTES)).is_empty());
    assert!(relay.read(key(), id(20), 7, FRAME_BYTES).is_empty());
    assert!(relay.cancel(id(20)).is_empty());
    assert_eq!(cancels(&relay.control(id(4), cancel(id(20))), id(1)), 0);
    let ended = relay.control(id(3), cancel(id(20)));
    assert!(matches!(
        sent(&ended, id(1)).as_slice(),
        [ControlFrame::Watch(ByteControl::Cancel { request_id, .. })] if *request_id == old
    ));
    let next = request_of(&the_pull(&relay.read(key(), id(21), 7, FRAME_BYTES), id(1)));
    assert_ne!(old, next);
    assert!(!chunks.finished());
    for late in chunks {
        assert!(relay.chunk(id(1), &late).unwrap().is_empty());
    }
    assert!(relay.control(id(1), error(old, "source_failed")).is_empty());
    let data = reply(vec![2; FRAME_BYTES], None, false);
    let fresh = ReplyFrames::new(next, 7, Arc::new(data.clone())).unwrap();
    let effects = pass(&mut relay, id(1), fresh.collect());
    assert_eq!(received(&effects), [(id(21), data)]);
    assert_eq!(effects.len(), 1);
}

#[test]
fn moving_a_shared_pull_rechecks_both_room_grants_before_dispatch() {
    let mut relay = shared_watch_relay();
    let old = request_of(&the_pull(&relay.control(id(4), pull(20, 0, 1)), id(1)));
    assert!(relay.control(id(3), pull(21, 0, 1)).is_empty());
    assert!(relay.read(key(), id(22), 0, 1).is_empty());
    // The plan still lists B, but B and the old upstream lost the room.
    // The new supplier is paired and has yet to receive the room grant.
    let mut grants = vec![(id(3), vec!["room".into()])];
    for peer in [1, 4, 5] {
        grants.push((id(peer), vec!["other".into()]));
    }
    let route = || plan(2, Some(5), &[3, 4], true);
    let moved = relay.update(route(), grants.clone());
    assert!(
        matches!(moved.as_slice(), [ByteEffect::DropScope { peer, scope: lost }]
        if *peer == id(4) && *lost == scope())
    );
    grants
        .iter_mut()
        .find(|(peer, _)| *peer == id(5))
        .unwrap()
        .1
        .push("room".into());
    let next = request_of(&the_pull(&relay.update(route(), grants), id(5)));
    assert_ne!(old, next);
    let data = reply(vec![7], None, false);
    for (peer, request) in [(1, old), (1, next), (5, old)] {
        let late = ReplyFrames::new(request, 0, Arc::new(data.clone())).unwrap();
        assert!(pass(&mut relay, id(peer), late.collect()).is_empty());
    }
    let fresh = ReplyFrames::new(next, 0, Arc::new(data.clone())).unwrap();
    let effects = pass(&mut relay, id(5), fresh.collect());
    assert_eq!(received(&effects), [(id(22), data)]);
    assert!(!frames(&effects, id(3)).is_empty());
    assert_eq!(effects.len(), 2, "no reply to the revoked consumer");
}

#[test]
fn pulls_that_precede_their_plan_keep_arrival_order_across_peers() {
    let mut source = ByteDelivery::new();
    source.update(vec![], peers());
    // Start with a seek. Peer ids, request ids and byte offsets all differ from arrival order.
    for (peer, request, offset) in [(3, 90, 7), (2, 80, 9), (3, 10, 1), (2, 100, 7)] {
        assert!(source.control(id(peer), pull(request, offset, 1)).is_empty());
    }
    assert!(source.control(id(3), pull(90, 7, 1)).is_empty());
    assert!(source.control(id(2), pull(5, 6, 1)).is_empty());
    source.control(id(2), cancel(id(5)));
    let admitted = source.update(plan(1, None, &[2, 3], false), peers());
    let reads = reads(&admitted);
    assert_eq!(reads.iter().map(|entry| entry.1).collect::<Vec<_>>(), [7, 9, 1]);
    let shared = source.read_result(reads[0].0, reply(vec![8], None, false));
    assert!(!frames(&shared, id(2)).is_empty());
    assert!(!frames(&shared, id(3)).is_empty());
}

#[test]
fn a_held_window_keeps_its_head_when_credit_runs_out() {
    let mut relay = ByteDelivery::new();
    relay.update(plan(2, Some(1), &[], true), peers());
    let bound = MAX_RANGES as u64;
    let active = read_each(&mut relay, 0..bound);
    let mut upstream = pulls(&active, id(1)).into_iter();
    // Cancelling and resubmitting the earlier pull gives it a new place.
    relay.control(id(3), pull(20, bound + 1, 1));
    relay.control(id(3), pull(99, bound + 2, 1));
    relay.control(id(3), cancel(id(20)));
    relay.control(id(3), pull(20, bound + 1, 1));
    // A later local read is admitted first. Another peer request joins that same range.
    assert!(read_each(&mut relay, [bound]).is_empty());
    assert!(relay.control(id(3), pull(30, bound, 1)).is_empty());
    assert!(relay.update(plan(2, Some(1), &[3], true), peers()).is_empty());
    for offset in [bound, bound + 2, bound + 1] {
        let released = request_of(&upstream.next().unwrap());
        let effects = relay.control(id(1), error(released, "source_failed"));
        assert_eq!(pulled_offset(&the_pull(&effects, id(1))), offset);
    }
}
