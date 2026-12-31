//! File downloads and HLS watch ranges across peers.
use piik_core::{
    attachment::sha256_hex,
    byte_delivery::{
        decode_control, encode_control, ByteControl, ByteDelivery, ByteEffect, ByteKey, BytePlan,
        ByteReply, ControlFrame, FRAME_BYTES, MAX_RANGES, RANGE_BYTES, READ_WINDOW,
    },
    file_room::{FileKey, FilePlan},
    AttachmentDescriptor,
};
use std::collections::{BTreeMap, VecDeque};
use uuid::Uuid;

const EXTENT: u64 = RANGE_BYTES as u64;

fn id(n: u128) -> Uuid {
    Uuid::from_u128(n)
}
fn room_peers() -> Vec<(Uuid, Vec<String>)> {
    (1..=5)
        .map(|peer| (id(peer), vec!["room".into()]))
        .collect()
}
/// Two whole extents and a tail.
fn content() -> Vec<u8> {
    sized(RANGE_BYTES * 2 + 17)
}
fn sized(length: usize) -> Vec<u8> {
    (0..length).map(|i| (i % 251) as u8).collect()
}
fn key() -> FileKey {
    FileKey {
        room_id: "room".into(),
        message_seq: 7,
        attachment_id: id(99),
    }
}
fn plan(
    source: u128,
    upstream: Option<u128>,
    downstream: &[u128],
    receiving: bool,
    bytes: &[u8],
) -> FilePlan {
    FilePlan {
        author_id: id(source),
        room_id: key().room_id,
        message_seq: key().message_seq,
        attachment: AttachmentDescriptor {
            id: key().attachment_id,
            name: "content.bin".into(),
            size: bytes.len() as u64,
            media_type: "application/octet-stream".into(),
            sha256: sha256_hex(bytes),
        },
        source_id: Some(id(source)),
        upstream: upstream.map(id),
        downstream: downstream.iter().copied().map(id).collect(),
        receiving,
    }
}
/// The plans as the session `session` holds them.
fn plans(session: u128, files: &[FilePlan]) -> Vec<BytePlan> {
    files
        .iter()
        .map(|file| BytePlan::file(file, id(session)))
        .collect()
}
fn pull(file: FileKey, request: u128, offset: u64) -> ControlFrame {
    ControlFrame::File(ByteControl::Pull {
        key: file,
        request_id: id(request),
        offset,
        length: Some(RANGE_BYTES),
    })
}
fn error(request: Uuid, code: &str) -> ControlFrame {
    ControlFrame::File(ByteControl::Error {
        key: key(),
        request_id: request,
        code: code.into(),
    })
}
/// The controls sent to `peer`.
fn controls(effects: &[ByteEffect], peer: Uuid) -> Vec<ControlFrame> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::SendControl { peer: to, control } if *to == peer => Some(control.clone()),
            _ => None,
        })
        .collect()
}
struct Pull {
    peer: Uuid,
    file: FileKey,
    request: Uuid,
    offset: u64,
    length: usize,
}
fn pulls(effects: &[ByteEffect]) -> Vec<Pull> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::SendControl {
                peer,
                control:
                    ControlFrame::File(ByteControl::Pull {
                        key,
                        request_id,
                        offset,
                        length,
                    }),
            } => Some(Pull {
                peer: *peer,
                file: key.clone(),
                request: *request_id,
                offset: *offset,
                length: length.unwrap(),
            }),
            _ => None,
        })
        .collect()
}
fn cancels(effects: &[ByteEffect], peer: Uuid) -> usize {
    controls(effects, peer)
        .iter()
        .filter(|control| matches!(control, ControlFrame::File(ByteControl::Cancel { .. })))
        .count()
}
fn errors(effects: &[ByteEffect], peer: Uuid) -> Vec<(Uuid, String)> {
    controls(effects, peer)
        .into_iter()
        .filter_map(|control| match control {
            ControlFrame::File(ByteControl::Error {
                request_id, code, ..
            }) => Some((request_id, code)),
            _ => None,
        })
        .collect()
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
fn writes(effects: &[ByteEffect]) -> Vec<(u64, Vec<u8>)> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::Write { offset, bytes, .. } => Some((*offset, bytes.clone())),
            _ => None,
        })
        .collect()
}
fn failures(effects: &[ByteEffect]) -> Vec<&str> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            ByteEffect::DownloadFailed { code, .. } => Some(code.as_str()),
            _ => None,
        })
        .collect()
}
fn whole(bytes: &[u8]) -> ByteReply {
    ByteReply {
        bytes: bytes.to_vec(),
        ..ByteReply::default()
    }
}
/// A holder (session 1) and a receiver (session 2) of one file, joined directly.
struct Pair {
    bytes: Vec<u8>,
    source: ByteDelivery,
    receiver: ByteDelivery,
}
impl Pair {
    fn new(bytes: Vec<u8>) -> Self {
        let (mut source, mut receiver) = (ByteDelivery::new(), ByteDelivery::new());
        source.update(
            plans(1, &[plan(1, None, &[2], false, &bytes)]),
            room_peers(),
        );
        receiver.update(
            plans(2, &[plan(1, Some(1), &[], true, &bytes)]),
            room_peers(),
        );
        Self {
            bytes,
            source,
            receiver,
        }
    }
    /// Carries the receiver's pulls to the holder. Returns its reads by offset.
    fn ask(&mut self, effects: &[ByteEffect]) -> BTreeMap<u64, Uuid> {
        let mut asked = BTreeMap::new();
        for control in controls(effects, id(1)) {
            for (request, offset, _) in reads(&self.source.control(id(2), control)) {
                asked.insert(offset, request);
            }
        }
        asked
    }
    /// Answers one read of the holder and carries the reply to the receiver.
    fn answer(&mut self, offset: u64, request: Uuid) -> Vec<ByteEffect> {
        let end = self.bytes.len().min(offset as usize + RANGE_BYTES);
        let reply = whole(&self.bytes[offset as usize..end]);
        let mut effects = Vec::new();
        for effect in self.source.read_result(request, reply) {
            let ByteEffect::SendReply { frames, .. } = effect else {
                panic!("the holder answers with frames")
            };
            effects.extend(frames.flat_map(|frame| self.receiver.chunk(id(1), &frame).unwrap()));
        }
        effects
    }
}

#[test]
fn a_download_keeps_a_window_of_extents_on_request() {
    let mut pair = Pair::new(sized(RANGE_BYTES * (READ_WINDOW + 4)));
    let asked = pulls(&pair.receiver.start_download(key()));
    assert_eq!(asked.len(), READ_WINDOW, "before any reply");
    for (index, pull) in asked.iter().enumerate() {
        assert_eq!(
            (pull.peer, pull.offset, pull.length),
            (id(1), index as u64 * EXTENT, RANGE_BYTES)
        );
        assert_eq!(pull.file, key());
    }
    let mut requests: Vec<_> = asked.iter().map(|pull| pull.request).collect();
    requests.sort();
    requests.dedup();
    assert_eq!(requests.len(), READ_WINDOW);
    assert!(
        pair.receiver.start_download(key()).is_empty(),
        "started once"
    );
}

#[test]
fn extents_answered_in_reverse_are_written_in_file_order() {
    let mut pair = Pair::new(sized(RANGE_BYTES * 5 + 17));
    let started = pair.receiver.start_download(key());
    let asked = pair.ask(&started);
    assert_eq!(asked.len(), 6);
    let mut effects = Vec::new();
    for (offset, request) in asked.iter().rev() {
        assert!(effects.is_empty(), "an extent waits for every earlier one");
        effects = pair.answer(*offset, *request);
    }
    let mut sink = Vec::new();
    for _ in 0..6 {
        let [ByteEffect::Write { key, offset, bytes }] = effects.as_slice() else {
            panic!("one write at a time: {effects:?}")
        };
        assert_eq!(*offset as usize, sink.len());
        sink.extend_from_slice(bytes);
        effects = pair.receiver.written(key, *offset, bytes.len());
    }
    assert_eq!(sink, pair.bytes);
    assert!(matches!(effects.as_slice(), [ByteEffect::Complete { .. }]));
}

#[test]
fn a_slow_sink_stops_new_reads_at_the_window() {
    let mut pair = Pair::new(sized(RANGE_BYTES * (READ_WINDOW + 4)));
    let started = pair.receiver.start_download(key());
    let asked = pair.ask(&started);
    let mut effects = Vec::new();
    for (offset, request) in &asked {
        effects.extend(pair.answer(*offset, *request));
    }
    assert_eq!(effects.len(), 1, "sixteen extents held, none asked for");
    assert_eq!(writes(&effects)[0].0, 0);
    assert!(pair.receiver.written(&key(), 0, RANGE_BYTES - 1).is_empty());
    assert!(pair
        .receiver
        .written(&key(), EXTENT, RANGE_BYTES)
        .is_empty());
    // The sink's answer releases the next held extent and tops the window up by one.
    let effects = pair.receiver.written(&key(), 0, RANGE_BYTES);
    assert_eq!(effects.len(), 2);
    assert_eq!(writes(&effects)[0].0, EXTENT);
    let [next] = pulls(&effects).try_into().ok().expect("one pull");
    assert_eq!(next.offset, READ_WINDOW as u64 * EXTENT);
}

#[test]
fn a_code_on_a_later_extent_ends_the_download_and_cancels_the_rest() {
    for written in [false, true] {
        let mut pair = Pair::new(sized(RANGE_BYTES * (READ_WINDOW + 4)));
        let started = pair.receiver.start_download(key());
        let asked = pulls(&started);
        if written {
            let first = pair.ask(&started)[&0];
            assert_eq!(pair.answer(0, first).len(), 1);
            assert_eq!(
                pulls(&pair.receiver.written(&key(), 0, RANGE_BYTES)).len(),
                1
            );
        }
        let ended = pair
            .receiver
            .control(id(1), error(asked[5].request, "source_failed"));
        assert_eq!(failures(&ended), ["source_failed"]);
        assert_eq!(
            cancels(&ended, id(1)),
            READ_WINDOW - 1,
            "every other read it has out"
        );
        assert_eq!(ended.len(), READ_WINDOW);
        assert!(pair
            .receiver
            .control(id(1), error(asked[6].request, "busy"))
            .is_empty());
        assert!(pair
            .receiver
            .written(&key(), EXTENT, RANGE_BYTES)
            .is_empty());
    }
}

#[test]
fn a_withdrawn_plan_ends_a_download_once_with_every_read_it_has_out() {
    let mut pair = Pair::new(sized(RANGE_BYTES * 4));
    assert_eq!(pulls(&pair.receiver.start_download(key())).len(), 4);
    let ended = pair.receiver.update(vec![], room_peers());
    assert_eq!(failures(&ended), ["unavailable"]);
    assert_eq!(cancels(&ended, id(1)), 4);
    assert_eq!(ended.len(), 5, "{ended:?}");
    assert!(pair.receiver.update(vec![], room_peers()).is_empty());
}

#[test]
fn a_writer_handoff_keeps_one_outstanding_write_but_no_old_pulls() {
    for acknowledge_while_suspended in [true, false] {
        let mut pair = Pair::new(sized(5 * RANGE_BYTES + 17));
        let first = pair.receiver.start_download(key());
        let asked = pair.ask(&first);
        for index in 0..4 {
            let offset = index * EXTENT;
            let sent = pair.answer(offset, asked[&offset]);
            assert!(matches!(sent.as_slice(), [ByteEffect::Write { offset: at, .. }] if *at == offset));
            if index != 3 {
                assert!(pair.receiver.written(&key(), offset, RANGE_BYTES).is_empty());
            }
        }
        // One buffered tail and one unanswered pull, with write #4 at the sink.
        assert!(pair.answer(5 * EXTENT, asked[&(5 * EXTENT)]).is_empty());
        // The file plan is gone but the room grant still admits cancellation.
        let cancelled = pair.receiver.update_retiring(vec![], room_peers(), vec![(key(), true)]);
        assert_eq!(cancels(&cancelled, id(1)), 1);
        assert!(pair.receiver.update_retiring(vec![], vec![], vec![(key(), true)]).is_empty());
        assert!(pair.receiver.start_download(key()).is_empty());
        if acknowledge_while_suspended {
            assert!(pair.receiver.written(&key(), 3 * EXTENT, RANGE_BYTES).is_empty());
        }

        let file = plan(1, Some(1), &[], true, &pair.bytes);
        assert!(pair.receiver.update(plans(2, &[file]), room_peers()).is_empty());
        let restart = pair.receiver.start_download(key());
        let resumed = pulls(&restart);
        assert_eq!(resumed.iter().map(|p| p.offset).collect::<Vec<_>>(), [4 * EXTENT, 5 * EXTENT]);
        assert!(resumed.iter().all(|p| pulls(&first).iter().all(|old| p.request != old.request)));
        assert!(pair.receiver.start_download(key()).is_empty());
        // Late bytes cannot satisfy the fresh request even on the same upstream.
        assert!(pair.answer(4 * EXTENT, asked[&(4 * EXTENT)]).is_empty());
        let next = pair.ask(&restart);
        let mut effects = pair.answer(4 * EXTENT, next[&(4 * EXTENT)]);
        if !acknowledge_while_suspended {
            assert!(effects.is_empty());
            effects = pair.receiver.written(&key(), 3 * EXTENT, RANGE_BYTES);
        }
        assert!(matches!(effects.as_slice(), [ByteEffect::Write { offset: 262144, .. }]));
        assert!(pair.receiver.written(&key(), 3 * EXTENT, RANGE_BYTES).is_empty());
        assert!(pair.receiver.written(&key(), 4 * EXTENT, RANGE_BYTES).is_empty());
        let last = pair.answer(5 * EXTENT, next[&(5 * EXTENT)]);
        assert!(matches!(last.as_slice(), [ByteEffect::Write { offset: at, .. }] if *at == 5 * EXTENT));
        assert!(matches!(pair.receiver.written(&key(), 5 * EXTENT, 17).as_slice(),
            [ByteEffect::Complete { .. }]));
    }
}

#[test]
fn digest_letter_case_does_not_replace_a_file_or_its_suspended_prefix() {
    for suspend in [true, false] {
        let mut receiver = ByteDelivery::new();
        let mut file = plan(1, Some(1), &[], true, b"file");
        receiver.update(plans(2, &[file.clone()]), room_peers());
        assert_eq!(pulls(&receiver.start_download(key())).len(), 1);
        if suspend {
            assert!(receiver.update_retiring(vec![], vec![], vec![(key(), true)]).is_empty());
        }
        file.attachment.sha256.make_ascii_uppercase();
        assert!(receiver.update(plans(2, &[file]), room_peers()).is_empty());
        let effects = receiver.start_download(key());
        assert_eq!(effects.len(), usize::from(suspend));
        assert_eq!(pulls(&effects).len(), effects.len());
    }
}

#[test]
fn a_cancelled_or_changed_file_cannot_resume_its_suspended_prefix() {
    for cause in ["cancel", "size", "digest"] {
        let mut pair = Pair::new(content());
        let first = pair.receiver.start_download(key());
        let asked = pair.ask(&first);
        pair.answer(0, asked[&0]);
        pair.receiver.written(&key(), 0, RANGE_BYTES);
        // Losing the room grant too must not send a cancel on the old route.
        assert!(pair.receiver.update_retiring(vec![], vec![], vec![(key(), true)]).is_empty());
        let mut file = plan(1, Some(1), &[], true, &pair.bytes);
        match cause {
            "size" => file.attachment.size += 1,
            "digest" => file.attachment.sha256 = sha256_hex(b"other"),
            _ => assert!(pair.receiver.cancel_download(&key()).is_empty()),
        }
        assert!(pair.receiver.update(plans(2, &[file]), room_peers()).is_empty());
        if cause != "cancel" {
            let rejected = pair.receiver.start_download(key());
            assert_eq!(failures(&rejected), ["interrupted"]);
            assert!(pulls(&rejected).is_empty());
        }
        // Only an explicit new task starts at zero.
        assert_eq!(pulls(&pair.receiver.start_download(key()))[0].offset, 0);
    }
}

#[test]
fn a_download_waits_through_a_lost_lane_and_resumes_from_its_position() {
    let mut pair = Pair::new(content());
    let started = pair.receiver.start_download(key());
    let first = pair.ask(&started)[&0];
    assert_eq!(pair.answer(0, first).len(), 1);
    assert!(pair.receiver.written(&key(), 0, RANGE_BYTES).is_empty());
    assert!(pair.receiver.peer_lost(id(1)).is_empty());
    let resumed = pair.receiver.peer_ready(id(1));
    assert_eq!(
        pulls(&resumed)
            .iter()
            .map(|pull| pull.offset)
            .collect::<Vec<_>>(),
        [EXTENT, 2 * EXTENT]
    );
    assert_eq!(resumed.len(), 2);
}

#[test]
fn a_file_pull_needs_no_alignment_and_is_checked_against_the_files_size() {
    let bytes = content();
    let size = bytes.len() as u64;
    let mut source = ByteDelivery::new();
    source.update(
        plans(1, &[plan(1, None, &[2], false, &bytes)]),
        room_peers(),
    );
    let ask = |source: &mut ByteDelivery, offset: u64| source.control(id(2), ControlFrame::File(ByteControl::Pull {
        key: key(), request_id: id(20), offset, length: Some(RANGE_BYTES + 1),
    }));
    assert!(matches!(
        reads(&ask(&mut source, 7)).as_slice(),
        [(_, 7, n)] if *n == RANGE_BYTES
    ));
    // The read is cut to what the file holds, and its reply says that it ends there.
    let tail = ask(&mut source, size - 5);
    let [(request, _, 5)] = reads(&tail)[..] else {
        panic!("{tail:?}")
    };
    assert_eq!(
        errors(&ask(&mut source, size + 1), id(2)),
        [(id(20), "invalid_range".to_string())]
    );
    let answered = source.read_result(request, whole(&bytes[bytes.len() - 5..]));
    let [ByteEffect::SendReply { frames, .. }] = answered.as_slice() else {
        panic!("{answered:?}")
    };
    let frame = frames.clone().next().unwrap();
    drop(answered); // The simulated writer has finished this request.
    let header = u16::from_be_bytes([frame[0], frame[1]]) as usize;
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&frame[2..2 + header]).unwrap(),
        serde_json::json!({"requestId": id(20), "offset": size - 5, "length": 5, "eof": true})
    );
    // A positive prefix can finish this peer request.
    let (request, ..) = reads(&ask(&mut source, 0))[0];
    let short = source.read_result(request, whole(&bytes[..9]));
    assert!(matches!(short.as_slice(), [ByteEffect::SendReply { .. }]));
}

#[test]
fn a_fatal_code_at_a_relay_ends_one_range() {
    let bytes = content();
    let mut relay = ByteDelivery::new();
    relay.update(
        plans(2, &[plan(1, Some(1), &[3, 4], false, &bytes)]),
        room_peers(),
    );
    let first = pulls(&relay.control(id(3), pull(key(), 30, 0)));
    let second = pulls(&relay.control(id(4), pull(key(), 40, EXTENT)));
    let ended = relay.control(id(1), error(first[0].request, "unavailable"));
    assert_eq!(ended.len(), 1);
    assert_eq!(errors(&ended, id(3)), [(id(30), "unavailable".to_string())]);
    // The file's other range is still served.
    let mut source = ByteDelivery::new();
    source.update(
        plans(1, &[plan(1, None, &[2], false, &bytes)]),
        room_peers(),
    );
    let asked = source.control(id(2), pull(key(), second[0].request.as_u128(), EXTENT));
    let [(request, ..)] = reads(&asked).try_into().ok().expect("one read");
    let mut delivered = Vec::new();
    for effect in source.read_result(request, whole(&bytes[RANGE_BYTES..2 * RANGE_BYTES])) {
        let ByteEffect::SendReply { frames, .. } = effect else {
            panic!()
        };
        delivered.extend(frames.flat_map(|frame| relay.chunk(id(1), &frame).unwrap()));
    }
    assert!(!delivered.is_empty());
    assert!(
        delivered.iter().all(|effect| matches!(effect,
        ByteEffect::SendReply { peer, request_id, .. } if *peer == id(4) && *request_id == id(40)))
    );
}

#[test]
fn first_pull_survives_the_sources_later_plan_without_a_receiver_retry() {
    let mut network = Network::new();
    network.update(1, 1, None, &[], false);
    network.update(2, 1, Some(1), &[], true);
    network.start(2);
    network.run();
    assert!(network.reads.is_empty() && network.complete.is_empty());
    network.update(1, 1, None, &[2], false);
    network.run();
    assert_eq!(network.complete, vec![id(2)]);
    assert_eq!(network.sinks[&id(2)], network.bytes);
}

#[test]
fn held_pull_uses_room_grants_and_exact_cancellation() {
    let bytes = content();
    let mut source = ByteDelivery::new();
    let mut receiver = ByteDelivery::new();
    receiver.update(
        plans(2, &[plan(1, Some(1), &[], true, &bytes)]),
        room_peers(),
    );
    let listed = || plans(1, &[plan(1, None, &[2], false, &bytes)]);
    let first = controls(&receiver.start_download(key()), id(1));
    assert_eq!(first.len(), 3);
    for pull in &first {
        assert!(source.control(id(2), pull.clone()).is_empty());
    }
    assert!(
        source.update(listed(), room_peers()).is_empty(),
        "a peer with no pair cannot hold a place"
    );
    source.update(vec![], room_peers());
    // A pull sent again is the same held pull.
    for pull in first.iter().chain(&first) {
        assert!(source.control(id(2), pull.clone()).is_empty());
    }
    let cancelled = controls(&receiver.cancel_download(&key()), id(1));
    assert_eq!(cancelled.len(), 3);
    let retry = controls(&receiver.start_download(key()), id(1));
    // The old cancellation cannot retire the replacement request, before or after it.
    for control in cancelled.iter().chain(&retry).chain(&cancelled) {
        source.control(id(2), control.clone());
    }
    // A held pull is served when a later plan lists its peer, however long after.
    let served = source.update(listed(), room_peers());
    assert_eq!(reads(&served).len(), 3);
    assert_eq!(served.len(), 3, "cancelled work is not read");
}

#[test]
fn held_pull_capacity_is_bounded_for_each_peer_and_losing_the_pair_clears_it() {
    let bytes = content();
    let mut source = ByteDelivery::new();
    source.update(vec![], room_peers());
    for request in 0..MAX_RANGES as u128 {
        assert!(source.control(id(2), pull(key(), request, 0)).is_empty());
    }
    let refused = source.control(id(2), pull(key(), 1000, 0));
    assert_eq!(refused.len(), 1);
    assert_eq!(errors(&refused, id(2)), [(id(1000), "busy".to_string())]);
    assert!(
        source.control(id(3), pull(key(), 1000, 0)).is_empty(),
        "another peer's pull is held"
    );
    assert!(source.update(vec![], vec![]).is_empty());
    let listed = plans(1, &[plan(1, None, &[2, 3], false, &bytes)]);
    assert!(source.update(listed, room_peers()).is_empty());
}

#[test]
fn early_pull_waits_for_grant_and_plan_and_retires_with_either_peer_or_grant() {
    let mut source = ByteDelivery::new();
    let listed = || plans(1, &[plan(1, None, &[2], false, b"file")]);
    let roomless = || vec![(id(2), vec!["other-room".to_string()])];
    let served = |effects: Vec<ByteEffect>| {
        matches!(
            effects.as_slice(),
            [ByteEffect::Read {
                offset: 0,
                length: Some(4),
                ..
            }]
        )
    };
    // Held before the grant, and served when the grant and the plan arrive.
    source.update(vec![], roomless());
    assert!(source.control(id(2), pull(key(), 20, 0)).is_empty());
    assert!(source.update(listed(), roomless()).is_empty());
    assert!(served(source.update(listed(), room_peers())));

    // The pair loses the room's grant.
    source.update(vec![], room_peers());
    assert!(source.control(id(2), pull(key(), 21, 0)).is_empty());
    assert!(source.update(vec![], roomless()).is_empty());
    assert!(source.update(listed(), room_peers()).is_empty());

    // The pair goes.
    source.update(vec![], roomless());
    assert!(source.control(id(2), pull(key(), 22, 0)).is_empty());
    assert!(source.update(vec![], vec![]).is_empty());
    assert!(source.update(listed(), room_peers()).is_empty());

    // The peer's lane closes.
    source.update(vec![], roomless());
    assert!(source.control(id(2), pull(key(), 23, 0)).is_empty());
    assert!(source.peer_lost(id(2)).is_empty());
    assert!(source.update(listed(), room_peers()).is_empty());

    // A snapshot that changes nothing for the pull leaves it held.
    source.update(vec![], roomless());
    assert!(source.control(id(2), pull(key(), 24, 0)).is_empty());
    assert!(source.update(vec![], roomless()).is_empty());
    assert!(served(source.update(listed(), room_peers())));
}

#[test]
fn twenty_one_downloads_at_a_full_window_all_proceed() {
    // Each file is one window long, and all come from one holder.
    let bytes = sized(RANGE_BYTES * READ_WINDOW);
    let file = plan(1, Some(1), &[], true, &bytes);
    let files: Vec<_> = (0..21)
        .map(|index| FilePlan {
            message_seq: 100 + index,
            ..file.clone()
        })
        .collect();
    let held: Vec<_> = files
        .iter()
        .map(|file| FilePlan {
            upstream: None,
            downstream: vec![id(2)],
            receiving: false,
            ..file.clone()
        })
        .collect();
    let (mut source, mut receiver) = (ByteDelivery::new(), ByteDelivery::new());
    source.update(plans(1, &held), room_peers());
    receiver.update(plans(2, &files), room_peers());
    let mut started = Vec::new();
    for file in &files {
        let key = FileKey {
            message_seq: file.message_seq,
            ..key()
        };
        started.extend(receiver.start_download(key));
    }
    assert_eq!(
        pulls(&started).len(),
        MAX_RANGES,
        "twenty windows are out, and the twenty-first waits its turn"
    );
    assert_eq!(started.len(), MAX_RANGES);
    // Carry every effect between the two until both are quiet. `true` is the receiver.
    let mut queue: VecDeque<_> = started.into_iter().map(|effect| (true, effect)).collect();
    let mut complete = 0;
    while let Some((from_receiver, effect)) = queue.pop_front() {
        let (owner, next) = match effect {
            ByteEffect::SendControl { control, .. } if from_receiver => {
                (false, source.control(id(2), control))
            }
            ByteEffect::Read {
                request_id,
                offset,
                length,
                ..
            } => {
                let reply = whole(&bytes[offset as usize..offset as usize + length.unwrap()]);
                (false, source.read_result(request_id, reply))
            }
            ByteEffect::SendReply { frames, .. } => (true, frames.flat_map(|frame| receiver.chunk(id(1), &frame).unwrap()).collect()),
            ByteEffect::Write { key, offset, bytes } => {
                (true, receiver.written(&key, offset, bytes.len()))
            }
            ByteEffect::Complete { .. } => {
                complete += 1;
                continue;
            }
            effect => panic!("no download is refused or ended: {effect:?}"),
        };
        queue.extend(next.into_iter().map(|effect| (owner, effect)));
    }
    assert_eq!(complete, 21);
}

#[test]
fn downloads_waiting_for_a_route_do_not_hold_up_readable_files() {
    let mut receiver = ByteDelivery::new();
    let waiting = plan(1, None, &[], true, b"file");
    let mut files = vec![plan(1, Some(1), &[], true, b"file")];
    let waiting_keys: Vec<_> = (0..=MAX_RANGES)
        .map(|index| {
            let mut key = key();
            key.message_seq = 100 + index as u64;
            files.push(FilePlan {
                message_seq: key.message_seq,
                ..waiting.clone()
            });
            key
        })
        .collect();
    assert!(receiver.update(plans(2, &files), room_peers()).is_empty());
    let waiting_effects: Vec<_> = waiting_keys
        .iter()
        .flat_map(|key| receiver.start_download(key.clone()))
        .collect();
    let effects = receiver.start_download(key());
    assert!(
        matches!(pulls(&effects).as_slice(), [pull] if pull.peer == id(1) && pull.file == key() && pull.offset == 0),
        "{effects:?}"
    );
    assert_eq!(effects.len(), 1);
    assert!(waiting_effects.is_empty(), "{waiting_effects:?}");

    assert!(receiver.cancel_download(&waiting_keys[0]).is_empty());
    files[1].upstream = Some(id(1));
    files.last_mut().unwrap().upstream = Some(id(1));
    let effects = receiver.update(plans(2, &files), room_peers());
    assert!(
        matches!(pulls(&effects).as_slice(), [pull] if pull.peer == id(1) && Some(&pull.file) == waiting_keys.last()),
        "{effects:?}"
    );
    assert_eq!(effects.len(), 1);
}

#[test]
fn retiring_downloads_refill_only_under_the_next_plan() {
    let file = plan(1, Some(1), &[], true, b"x");
    let files: Vec<_> = (0..MAX_RANGES + 2).map(|n| FilePlan {
        message_seq: n as u64 + 1, ..file.clone()
    }).collect();
    let at = |n: usize| FileKey { message_seq: files[n].message_seq, ..key() };
    for suspend in [true, false] {
        let mut receiver = ByteDelivery::new();
        receiver.update(plans(2, &files), room_peers());
        for index in 0..files.len() {
            let effects = receiver.start_download(at(index));
            assert_eq!(pulls(&effects).len(), usize::from(index < MAX_RANGES));
        }
        let kept: Vec<_> = files.iter().enumerate()
            .filter(|(n, _)| *n != 0 && *n != MAX_RANGES)
            .map(|(_, file)| file.clone()).collect();
        let effects = receiver.update_retiring(plans(2, &kept), room_peers(),
            vec![(at(0), suspend), (at(MAX_RANGES), true)]);
        assert_eq!(cancels(&effects, id(1)), 1);
        assert!(matches!(pulls(&effects).as_slice(), [pull] if pull.file == at(MAX_RANGES + 1)));
        assert_eq!(effects.len(), 2);
    }
}

#[test]
fn lost_routes_release_download_ranges_before_new_plans_start() {
    for disconnect in [false, true] {
        let mut receiver = ByteDelivery::new();
        let routed = plan(1, Some(1), &[], true, b"file");
        let mut files: Vec<_> = (0..MAX_RANGES)
            .map(|index| FilePlan {
                message_seq: 100 + index as u64,
                ..routed.clone()
            })
            .collect();
        let readable = plan(3, Some(3), &[], true, b"file");
        if disconnect {
            files.push(readable.clone());
        }
        assert!(receiver.update(plans(2, &files), room_peers()).is_empty());
        for file in &files[..MAX_RANGES] {
            let mut key = key();
            key.message_seq = file.message_seq;
            assert_eq!(pulls(&receiver.start_download(key)).len(), 1);
        }
        let mut effects = if disconnect {
            assert!(receiver.peer_lost(id(1)).is_empty());
            receiver.start_download(key())
        } else {
            files.push(readable);
            assert!(receiver.start_download(key()).is_empty());
            Vec::new()
        };
        for file in &mut files[..MAX_RANGES] {
            file.upstream = None;
        }
        effects.extend(receiver.update(plans(2, &files), room_peers()));
        assert!(
            matches!(pulls(&effects).as_slice(), [pull] if pull.peer == id(3) && pull.file == key() && pull.offset == 0),
            "{effects:?}"
        );
        // An upstream whose lane stands is told; a closed lane is sent nothing.
        let cancelled = if disconnect { 0 } else { MAX_RANGES };
        assert_eq!(cancels(&effects, id(1)), cancelled);
        assert_eq!(effects.len(), cancelled + 1);

        let mut resumed = key();
        resumed.message_seq = files[0].message_seq;
        files[0].upstream = Some(id(4));
        let effects = receiver.update(plans(2, &files), room_peers());
        assert!(
            matches!(pulls(&effects).as_slice(), [pull] if pull.peer == id(4) && pull.file == resumed && pull.offset == 0),
            "{effects:?}"
        );
        assert_eq!(effects.len(), 1);
    }
}

/// Runs the actual effects across peer identities; reads and sink acknowledgements
/// remain adapter operations, so a stalled sink does not masquerade as progress.
struct Network {
    nodes: BTreeMap<Uuid, ByteDelivery>,
    queue: VecDeque<(Uuid, ByteEffect)>,
    bytes: Vec<u8>,
    sinks: BTreeMap<Uuid, Vec<u8>>,
    reads: BTreeMap<(Uuid, u64), usize>,
    complete: Vec<Uuid>,
    failed: Vec<(Uuid, String)>,
    hold_write: Option<Uuid>,
    pending_writes: Vec<(Uuid, FileKey, u64, usize)>,
    corrupt: Option<Uuid>,
    pause_chunk: Option<Uuid>,
    hold_read: Option<Uuid>,
    /// Node, offset, request, length.
    pending_reads: Vec<(Uuid, u64, Uuid, usize)>,
}
impl Network {
    fn new() -> Self {
        Self::with(content())
    }
    fn with(bytes: Vec<u8>) -> Self {
        Self {
            nodes: (1..=5).map(|n| (id(n), ByteDelivery::new())).collect(),
            queue: VecDeque::new(),
            bytes,
            sinks: BTreeMap::new(),
            reads: BTreeMap::new(),
            complete: vec![],
            failed: vec![],
            hold_write: None,
            pending_writes: vec![],
            corrupt: None,
            pause_chunk: None,
            hold_read: None,
            pending_reads: vec![],
        }
    }
    fn node(&mut self, node: Uuid) -> &mut ByteDelivery {
        self.nodes.get_mut(&node).unwrap()
    }
    fn update(
        &mut self,
        node: u128,
        source: u128,
        upstream: Option<u128>,
        downstream: &[u128],
        receiving: bool,
    ) {
        let file = plan(source, upstream, downstream, receiving, &self.bytes);
        let effects = self
            .node(id(node))
            .update(plans(node, &[file]), room_peers());
        self.push(id(node), effects);
    }
    fn push(&mut self, from: Uuid, effects: Vec<ByteEffect>) {
        self.queue
            .extend(effects.into_iter().map(|effect| (from, effect)));
    }
    fn start(&mut self, node: u128) {
        let effects = self.node(id(node)).start_download(key());
        self.push(id(node), effects);
    }
    fn stop(&mut self, node: u128) {
        let effects = self.node(id(node)).cancel_download(&key());
        self.push(id(node), effects);
    }
    fn read(&mut self, from: Uuid, offset: u64, request_id: Uuid, length: usize) {
        *self.reads.entry((from, offset)).or_default() += 1;
        let reply = whole(&self.bytes[offset as usize..offset as usize + length]);
        let effects = self.node(from).read_result(request_id, reply);
        self.push(from, effects);
    }
    fn release_reads(&mut self) {
        self.hold_read = None;
        for (node, offset, request_id, length) in std::mem::take(&mut self.pending_reads) {
            self.read(node, offset, request_id, length);
        }
    }
    fn release_writes(&mut self) {
        self.hold_write = None;
        for (node, key, offset, length) in std::mem::take(&mut self.pending_writes) {
            let effects = self.node(node).written(&key, offset, length);
            self.push(node, effects);
        }
    }
    fn run(&mut self) {
        let mut turns = 0;
        while let Some((from, effect)) = self.queue.pop_front() {
            if matches!(&effect, ByteEffect::SendReply { peer, .. } if Some(*peer) == self.pause_chunk)
            {
                self.queue.push_front((from, effect));
                return;
            }
            turns += 1;
            assert!(turns < 20000, "delivery did not quiesce");
            match effect {
                ByteEffect::SendControl { peer, control } => {
                    // Exercise the control carrier too.
                    let control = decode_control(&encode_control(&control).unwrap()).unwrap();
                    let effects = self.node(peer).control(from, control);
                    self.push(peer, effects);
                }
                ByteEffect::SendReply {
                    peer, frames, ..
                } => {
                    for mut frame in frames {
                    assert!(frame.len() <= FRAME_BYTES);
                    if self.corrupt == Some(peer) {
                        *frame.last_mut().unwrap() ^= 1;
                        self.corrupt = None;
                    }
                    let effects = self.node(peer).chunk(from, &frame).unwrap();
                    self.push(peer, effects);
                    }
                }
                ByteEffect::Read {
                    key: file,
                    offset,
                    length,
                    request_id,
                } => {
                    assert_eq!(file, ByteKey::File(key()));
                    let length = length.unwrap();
                    assert!(length <= RANGE_BYTES);
                    if self.hold_read == Some(from) {
                        self.pending_reads.push((from, offset, request_id, length));
                    } else {
                        self.read(from, offset, request_id, length);
                    }
                }
                ByteEffect::Write { key, offset, bytes } => {
                    let sink = self.sinks.entry(from).or_default();
                    assert_eq!(sink.len() as u64, offset);
                    sink.extend_from_slice(&bytes);
                    if self.hold_write == Some(from) {
                        self.pending_writes.push((from, key, offset, bytes.len()));
                    } else {
                        let effects = self.node(from).written(&key, offset, bytes.len());
                        self.push(from, effects);
                    }
                }
                ByteEffect::DropScope { .. }
                | ByteEffect::DropRequest { .. }
                | ByteEffect::CancelRead { .. } => {}
                ByteEffect::Complete { .. } => self.complete.push(from),
                ByteEffect::DownloadFailed { code, .. } => self.failed.push((from, code)),
                ByteEffect::Received { .. } | ByteEffect::Failed { .. } => {
                    panic!("no reader but the file reader asks here")
                }
            }
        }
    }
    fn fanout(&mut self) {
        self.update(1, 1, None, &[2], false);
        self.update(2, 1, Some(1), &[3, 4], false);
        self.update(3, 1, Some(2), &[], true);
        self.update(4, 1, Some(2), &[], true);
    }
}

#[test]
fn one_upstream_copy_serves_two_consumers_and_slow_cancel_does_not_stop_sibling() {
    let mut network = Network::new();
    network.fanout();
    network.hold_write = Some(id(3));
    network.start(3);
    network.start(4);
    network.run();
    assert_eq!(network.sinks[&id(3)].len(), RANGE_BYTES);
    assert_eq!(network.sinks[&id(4)], network.bytes);
    assert_eq!(network.complete, vec![id(4)]);
    assert!(network.failed.is_empty());
    assert_eq!(
        network.reads.values().sum::<usize>(),
        3,
        "shared range has one real source read"
    );
    assert!(network.reads.values().all(|count| *count == 1));
    network.stop(3);
    network.release_writes();
    network.run();
    assert_eq!(network.complete, vec![id(4)]);
}

#[test]
fn retired_plan_reports_interruption_only_after_a_written_range() {
    for acknowledged in [false, true] {
        let mut network = Network::new();
        network.fanout();
        network.hold_write = Some(id(3));
        network.start(3);
        network.run();
        let (node, key, offset, length) = network.pending_writes.pop().unwrap();
        let receiver = network.node(node);
        if acknowledged {
            receiver.written(&key, offset, length);
        }
        let effects = receiver.update(vec![], room_peers());
        let expected = if acknowledged {
            "interrupted"
        } else {
            "unavailable"
        };
        assert_eq!(failures(&effects), [expected]);
    }
}

#[test]
fn corrupted_content_never_completes_even_when_all_ranges_are_written() {
    let mut network = Network::new();
    network.fanout();
    network.corrupt = Some(id(3));
    network.start(3);
    network.start(4);
    network.run();
    assert_eq!(network.sinks[&id(3)].len(), network.bytes.len());
    assert_eq!(network.failed, vec![(id(3), "hash_mismatch".into())]);
    assert_eq!(network.complete, vec![id(4)]);
    assert_eq!(network.sinks[&id(4)], network.bytes);
}

#[test]
fn authorized_source_and_route_change_preserve_written_prefix_and_ignore_old_source() {
    // A window of extents, two more, and a tail: the reader asks three times past its
    // first window.
    let window = (RANGE_BYTES * READ_WINDOW) as u64;
    let mut network = Network::with(sized(RANGE_BYTES * (READ_WINDOW + 2) + 17));
    network.fanout();
    network.pause_chunk = Some(id(3));
    network.start(3);
    network.run();
    assert!(
        network.sinks.is_empty(),
        "the first window is actually in flight to the receiver"
    );
    assert_eq!(network.reads.len(), READ_WINDOW);
    // Changing the holder behind the same relay must preserve valid in-flight bytes.
    network.update(5, 5, None, &[2], false);
    network.update(2, 5, Some(5), &[3], false);
    network.update(3, 5, Some(2), &[], true);
    network.pause_chunk = None;
    network.hold_write = Some(id(3));
    network.run();
    assert_eq!(network.sinks[&id(3)].len(), RANGE_BYTES);
    network.hold_read = Some(id(5));
    let mut waiting = plan(5, None, &[], true, &network.bytes);
    waiting.source_id = None;
    let effects = network
        .node(id(3))
        .update(plans(3, &[waiting]), room_peers());
    assert!(
        effects.is_empty(),
        "source turnover preserves the in-flight write"
    );
    network.update(3, 5, Some(2), &[], true);
    network.release_writes();
    network.run();
    assert_eq!(network.sinks[&id(3)].len() as u64, window);
    assert_eq!(network.pending_reads.len(), 3);
    assert!(network.pending_reads.iter().all(|read| read.0 == id(5)));
    // A real connection loss pauses this prefix; an authorized replacement route resumes it.
    let effects = network.node(id(3)).peer_lost(id(2));
    network.push(id(3), effects);
    let effects = network.node(id(2)).peer_lost(id(5));
    network.push(id(2), effects);
    let effects = network.node(id(2)).update(vec![], room_peers());
    network.push(id(2), effects);
    network.update(1, 1, None, &[3], false);
    network.update(3, 1, Some(1), &[], true);
    network.release_reads();
    network.run();
    assert_eq!(network.sinks[&id(3)], network.bytes);
    assert_eq!(network.complete, vec![id(3)]);
    assert!(network.failed.is_empty());
    for ((node, offset), count) in &network.reads {
        assert_eq!(*count, 1);
        assert!(
            *node == id(1) || *offset >= window,
            "resume never rereads the written prefix"
        );
    }
    assert_eq!(network.reads.len(), READ_WINDOW + 3 + 3);
}

#[test]
fn request_ownership_survives_retry_coalescing_and_late_adapter_results() {
    let bytes = content();
    let mut source = ByteDelivery::new();
    source.update(
        plans(1, &[plan(1, None, &[2, 3], false, &bytes)]),
        room_peers(),
    );
    let (a, b, sibling) = (100, 101, 102);
    let cancel = |request| {
        ControlFrame::File(ByteControl::Cancel {
            key: key(),
            request_id: id(request),
        })
    };
    let read = |effects: Vec<ByteEffect>| reads(&effects)[0].0;
    let first_read = read(source.control(id(2), pull(key(), a, 0)));
    // Cancelling the only branch retires the exact source read; its late result
    // and failure must not apply to a new read for the same immutable file.
    let cancelled = source.control(id(2), cancel(a));
    assert!(matches!(cancelled.as_slice(),
        [ByteEffect::CancelRead { request_id }, ByteEffect::DropRequest { .. }] if *request_id == first_read));
    let retry_read = read(source.control(id(2), pull(key(), b, 0)));
    assert_ne!(first_read, retry_read);
    assert!(source
        .read_result(first_read, whole(&bytes[..RANGE_BYTES]))
        .is_empty());
    assert!(source.read_failed(first_read, "unavailable").is_empty());
    // A delayed Cancel from the old request cannot remove its replacement.
    assert!(matches!(source.control(id(2), cancel(a)).as_slice(),
        [ByteEffect::DropRequest { peer, request_id }] if *peer == id(2) && *request_id == id(a)));
    assert!(
        source.control(id(3), pull(key(), sibling, 0)).is_empty(),
        "shared range must not read a second copy"
    );
    let chunks = source.read_result(retry_read, whole(&bytes[..RANGE_BYTES]));
    for (peer, request) in [(id(2), id(b)), (id(3), id(sibling))] {
        // Inspect the supplier's actual serialized header, without constructing
        // a duplicate frame codec in this test.
        let mut frames = 0;
        for effect in &chunks {
            let ByteEffect::SendReply {
                peer: target,
                key: file,
                request_id,
                frames: reply,
            } = effect
            else {
                panic!("the source answers with frames")
            };
            if *target == peer {
                for frame in reply.clone() {
                frames += 1;
                assert_eq!(*request_id, request);
                assert_eq!(*file, ByteKey::File(key()));
                let length = u16::from_be_bytes([frame[0], frame[1]]) as usize;
                let header: serde_json::Value =
                    serde_json::from_slice(&frame[2..2 + length]).unwrap();
                assert_eq!(header["requestId"], request.to_string());
                assert_eq!(header["length"], RANGE_BYTES);
                assert!(
                    header.get("key").is_none(),
                    "a frame is found by its request"
                );
                }
            }
        }
        assert!(frames > 1);
    }
}

/// Receiver 4 has written the first extent and waits for the other two at a held
/// source when receiver 3 starts behind the same relay.
fn staggered_downloads() -> Network {
    let mut network = Network::new();
    network.fanout();
    network.hold_read = Some(id(1));
    network.start(4);
    network.run();
    assert_eq!(network.pending_reads.len(), 3);
    let (node, offset, request_id, length) = network.pending_reads.remove(0);
    assert_eq!(offset, 0);
    network.read(node, offset, request_id, length);
    network.run();
    assert_eq!(network.sinks[&id(4)].len(), RANGE_BYTES);
    network.start(3);
    network
}

#[test]
fn relay_serves_staggered_downloads_and_scopes_cancellation_to_one_range() {
    for cancel_late_receiver in [false, true] {
        let mut network = staggered_downloads();
        network.run();
        let reads = std::mem::take(&mut network.pending_reads);
        assert_eq!(
            reads
                .iter()
                .map(|read| (read.0, read.1))
                .collect::<Vec<_>>(),
            [(id(1), EXTENT), (id(1), 2 * EXTENT), (id(1), 0)],
            "ranges in flight are shared, and the delivered one is read again"
        );
        if cancel_late_receiver {
            network.stop(3);
            network.run();
        }
        network.hold_read = None;
        // Complete the late receiver's own source read first.
        for (node, offset, request_id, length) in reads.into_iter().rev() {
            network.read(node, offset, request_id, length);
            if cancel_late_receiver && offset == 0 {
                assert!(
                    network.queue.is_empty(),
                    "the cancelled read must be retired at the source"
                );
            }
            network.run();
        }
        assert!(network.failed.is_empty());
        assert_eq!(network.sinks[&id(4)], network.bytes);
        if cancel_late_receiver {
            assert!(!network.sinks.contains_key(&id(3)));
            assert_eq!(network.complete, [id(4)]);
        } else {
            assert_eq!(network.sinks[&id(3)], network.bytes);
            assert_eq!(network.complete, [id(3), id(4)]);
        }
    }
}

#[test]
fn busy_upstream_range_preserves_a_siblings_download() {
    let mut network = staggered_downloads();
    let (from, ByteEffect::SendControl { peer, control }) = network.queue.pop_front().unwrap()
    else {
        panic!("expected receiver pull");
    };
    let effects = network.node(peer).control(from, control);
    let [upstream] = pulls(&effects)
        .try_into()
        .ok()
        .expect("a distinct upstream pull");
    assert_eq!((upstream.peer, upstream.offset), (id(1), 0));
    let effects = network
        .node(peer)
        .control(upstream.peer, error(upstream.request, "busy"));
    network.push(peer, effects);
    network.run();
    network.release_reads();
    network.run();
    assert_eq!(network.failed, vec![(id(3), "busy".into())]);
    assert_eq!(network.complete, vec![id(4)]);
    assert_eq!(network.sinks[&id(4)], network.bytes);
}

#[test]
fn future_controls_settle_only_their_authorized_coalesced_range() {
    let bytes = content();
    let mut relay = ByteDelivery::new();
    let mut source = ByteDelivery::new();
    relay.update(
        plans(2, &[plan(1, Some(1), &[3, 4, 5], true, &bytes)]),
        room_peers(),
    );
    source.update(
        plans(1, &[plan(1, None, &[2], false, &bytes)]),
        room_peers(),
    );
    let future = |role: &str, file: FileKey, request_id: Uuid| {
        let packet = serde_json::json!({
            "kind":"file","body":{"role":role,"type":"future","key":file,"requestId":request_id}
        });
        decode_control(&serde_json::to_vec(&packet).unwrap()).unwrap()
    };
    // The relay's own download has the whole file on request.
    let started = relay.start_download(key());
    let own = pulls(&started);
    assert_eq!(own.len(), 3);
    let first = own[0].request;
    let sibling = controls(&started, id(1)).swap_remove(1);
    assert!(relay.control(id(3), pull(key(), 30, 0)).is_empty());
    assert!(relay.control(id(4), pull(key(), 40, 0)).is_empty());
    assert!(relay.control(id(5), pull(key(), 50, EXTENT)).is_empty());
    assert!(relay
        .control(id(1), future("notice", key(), first))
        .is_empty());
    assert!(relay
        .control(id(5), future("reply", key(), first))
        .is_empty());
    let mut other = key();
    other.message_seq += 1;
    assert!(relay
        .control(id(1), future("reply", other.clone(), first))
        .is_empty());
    assert!(relay
        .control(id(8), future("request", other.clone(), first))
        .is_empty());
    assert!(
        matches!(relay.control(id(3), future("request", other.clone(), first)).as_slice(),
        [ByteEffect::SendControl { peer, control: ControlFrame::File(ByteControl::Error { key, request_id, code }) }]
        if *peer == id(3) && key == &other && *request_id == first && code == "unsupported")
    );
    let ended = relay.control(id(1), future("reply", key(), first));
    for (consumer, original) in [(3, 30), (4, 40)] {
        assert_eq!(
            errors(&ended, id(consumer)),
            [(id(original), "unknown_outcome".to_string())]
        );
    }
    assert_eq!(failures(&ended), ["unknown_outcome"]);
    // The ended download cancels its other reads: the tail nobody else wants goes
    // upstream, and the extent another peer asked for stays.
    assert_eq!(cancels(&ended, id(1)), 1);
    assert_eq!(ended.len(), 4);
    assert!(relay
        .control(id(1), future("reply", key(), first))
        .is_empty());
    let wire = encode_control(&sibling).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&wire).unwrap()["body"]["role"],
        "request"
    );
    let asked = source.control(id(2), decode_control(&wire).unwrap());
    let [(request, offset, length)] = reads(&asked).try_into().ok().expect("the sibling read");
    assert_eq!(offset, EXTENT);
    let sibling_bytes = &bytes[offset as usize..offset as usize + length];
    let mut delivered = Vec::new();
    for chunk in source.read_result(request, whole(sibling_bytes)) {
        let ByteEffect::SendReply { frames, .. } = chunk else {
            panic!("source must return bytes")
        };
        delivered.extend(frames.flat_map(|frame| relay.chunk(id(1), &frame).unwrap()));
    }
    assert!(!delivered.is_empty());
    assert!(
        delivered.iter().all(|effect| matches!(effect,
        ByteEffect::SendReply { peer, request_id, .. } if *peer == id(5) && *request_id == id(50)))
    );
}

#[test]
fn retired_holder_leaves_readers_for_their_new_room_plan() {
    let mut network = Network::new();
    network.update(1, 1, None, &[3, 4], false);
    network.hold_read = Some(id(1));
    for reader in [3, 4] {
        network.update(reader, 1, Some(1), &[], true);
        network.start(reader);
    }
    network.run();
    assert_eq!(
        network.pending_reads.len(),
        3,
        "one read for each shared extent"
    );
    let retired = network.node(id(1)).update(vec![], room_peers());
    assert!(controls(&retired, id(3)).is_empty() && controls(&retired, id(4)).is_empty());
    network.push(id(1), retired);
    network.run();
    assert!(network.failed.is_empty(), "{:?}", network.failed);
    network.release_reads();
    network.update(5, 5, None, &[3, 4], false);
    for reader in [3, 4] {
        network.update(reader, 5, Some(5), &[], true);
    }
    network.run();
    assert_eq!(network.complete, [id(3), id(4)]);
    assert!(network.failed.is_empty());
}

mod watch_relay {
    use super::*;
    use piik_core::{
        byte_delivery::ReplyFrames,
        wire::{WatchBytePlan, WatchByteSource, WatchFormat, WatchKey},
    };

    // App 1 supplies the sharing page 2, which forwards to viewers 3 and 4.
    // A new upstream 5 still supplies the same App's segment.
    fn plan(session: u128, upstream: u128, downstream: &[u128]) -> Vec<BytePlan> {
        let plan = WatchBytePlan {
            room_id: "room".into(),
            activity_id: id(10),
            source: WatchByteSource {
                session_id: id(1),
                resource_id: id(11),
                format: WatchFormat::Hls,
            },
            upstream: Some(id(upstream)),
            downstream: downstream.iter().copied().map(id).collect(),
            receiving: session != 2,
        };
        vec![BytePlan::watch(&plan, id(session))]
    }

    fn segment() -> WatchKey {
        WatchKey { room_id: "room".into(), activity_id: id(10), resource_id: id(12) }
    }

    fn viewer(session: u128) -> (ByteDelivery, ControlFrame) {
        let mut viewer = ByteDelivery::new();
        viewer.update(plan(session, 2, &[]), room_peers());
        let effects = viewer.read(segment().into(), id(100), 0, RANGE_BYTES);
        let [pull]: [ControlFrame; 1] = controls(&effects, id(2)).try_into().unwrap();
        (viewer, pull)
    }

    fn reply() -> ByteReply {
        ByteReply {
            bytes: sized(RANGE_BYTES),
            media_type: Some("video/mp2t".into()),
            total_size: Some(EXTENT),
            eof: true,
        }
    }

    fn upstream(effects: &[ByteEffect], peer: u128) -> (Uuid, ReplyFrames) {
        let sent = controls(effects, id(peer));
        let [ControlFrame::Watch(ByteControl::Pull {
            key, request_id, offset: 0, length: Some(RANGE_BYTES),
        })] = sent.as_slice() else { panic!("expected one HLS segment pull: {effects:?}") };
        assert_eq!(*key, segment());
        (*request_id, ReplyFrames::new(*request_id, 0, reply().into()).unwrap())
    }

    fn feed(node: &mut ByteDelivery, peer: u128, frames: ReplyFrames) -> Vec<ByteEffect> {
        frames.flat_map(|frame| node.chunk(id(peer), &frame).unwrap()).collect()
    }

    fn receive(viewer: &mut ByteDelivery, session: u128, effects: Vec<ByteEffect>) {
        assert_eq!(effects.len(), 1);
        let ByteEffect::SendReply { peer, frames, .. } = effects.into_iter().next().unwrap()
            else { panic!("expected a forwarded segment") };
        assert_eq!(peer, id(session));
        let completed = feed(viewer, 2, frames);
        assert!(matches!(completed.as_slice(), [ByteEffect::Received { request_id, result }]
            if *request_id == id(100) && *result == reply()));
    }

    #[test]
    fn joining_and_leaving_preserve_the_first_viewers_partial_hls_range() {
        let mut relay = ByteDelivery::new();
        relay.update(plan(2, 1, &[3]), room_peers());
        let (mut first, pull) = viewer(3);
        let (_, mut frames) = upstream(&relay.control(id(3), pull), 1);
        assert!(relay.chunk(id(1), &frames.next().unwrap()).unwrap().is_empty());

        assert!(relay.update(plan(2, 1, &[3, 4]), room_peers()).is_empty());
        let (_second, same_range) = viewer(4);
        assert!(relay.control(id(4), same_range).is_empty());
        let left = relay.update(plan(2, 1, &[3]), room_peers());
        assert!(matches!(left.as_slice(), [ByteEffect::DropScope { peer, .. }] if *peer == id(4)));
        receive(&mut first, 3, feed(&mut relay, 1, frames));
    }

    #[test]
    fn changing_hls_upstream_repulls_once_and_discards_the_old_partial_reply() {
        let mut relay = ByteDelivery::new();
        relay.update(plan(2, 1, &[3]), room_peers());
        let (mut first, pull) = viewer(3);
        let (old, mut frames) = upstream(&relay.control(id(3), pull), 1);
        assert!(relay.chunk(id(1), &frames.next().unwrap()).unwrap().is_empty());

        let changed = relay.update(plan(2, 5, &[3]), room_peers());
        assert_eq!(changed.len(), 2);
        assert!(matches!(controls(&changed, id(1)).as_slice(),
            [ControlFrame::Watch(ByteControl::Cancel { request_id, key })]
                if *request_id == old && *key == segment()));
        let (new, replacement) = upstream(&changed, 5);
        assert_ne!(new, old);
        assert!(relay.update(plan(2, 5, &[3]), room_peers()).is_empty());
        assert!(feed(&mut relay, 1, frames).is_empty());
        receive(&mut first, 3, feed(&mut relay, 5, replacement));
    }

    #[test]
    fn staggered_hls_viewers_receive_the_same_segment_while_the_first_send_is_queued() {
        let mut relay = ByteDelivery::new();
        relay.update(plan(2, 1, &[3]), room_peers());
        let (mut first, pull) = viewer(3);
        let (_, frames) = upstream(&relay.control(id(3), pull), 1);
        let queued = feed(&mut relay, 1, frames);
        assert!(relay.update(plan(2, 1, &[3, 4]), room_peers()).is_empty());

        let (mut second, pull) = viewer(4);
        let mut effects = relay.control(id(4), pull);
        let extra = controls(&effects, id(1)).len();
        eprintln!("staggered HLS segment: additional upstream pulls={extra}");
        if extra != 0 {
            let (_, frames) = upstream(&effects, 1);
            effects = feed(&mut relay, 1, frames);
        }
        receive(&mut second, 4, effects);
        receive(&mut first, 3, queued);
    }
}
