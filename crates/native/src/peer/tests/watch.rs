use super::*;
use crate::{
    byte_delivery::{ReadResult, Reader, Receiver},
    data::{bulk_queue, BulkSender, DataLink, Incoming, Lane, Message, MessageScope, Ready},
};
use piik_core::{
    attachment::AttachmentDescriptor,
    byte_delivery::{
        decode_control, ByteControl, ByteDelivery, ByteEffect, ByteKey, BytePlan, ByteReply,
        ControlFrame, RANGE_BYTES,
    },
    file_room::{FileKey, FilePlan},
    wire::{WatchBytePlan, WatchByteSource, WatchFormat, WatchKey},
};
use std::{future::Future, pin::Pin, sync::atomic::AtomicUsize};

const SOURCE_SIZE: u64 = 1_000_000;
const PANIC_OFFSET: u64 = 17_000;
const ERROR_OFFSET: u64 = 18_000;
const GATED_OFFSET: u64 = RANGE_BYTES as u64 + 99;

fn source_bytes(offset: u64, length: usize) -> Vec<u8> {
    (0..length).map(|n| ((offset + n as u64) % 251) as u8).collect()
}

struct Source {
    calls: Arc<AtomicUsize>,
    entered: Arc<Notify>,
    dropped: Arc<Notify>,
    release: Option<Arc<Notify>>,
}
impl Reader for Source {
    fn read(
        &self,
        _: Uuid,
        offset: u64,
        length: Option<usize>,
    ) -> Pin<Box<dyn Future<Output = Result<ReadResult>> + Send + '_>> {
        Box::pin(async move {
            assert_ne!(offset, PANIC_OFFSET, "injected source read panic");
            if offset == ERROR_OFFSET {
                return Err(std::io::Error::from_raw_os_error(5)).context("injected origin read failure");
            }
            self.calls.fetch_add(1, Ordering::SeqCst);
            if offset == GATED_OFFSET {
                struct Guard(Arc<Notify>);
                impl Drop for Guard {
                    fn drop(&mut self) {
                        self.0.notify_one();
                    }
                }
                let _guard = Guard(self.dropped.clone());
                self.entered.notify_one();
                if let Some(release) = &self.release {
                    release.notified().await;
                } else {
                    std::future::pending::<()>().await;
                }
            }
            let available = (SOURCE_SIZE - offset) as usize;
            let available = if offset == 37 { available.min(RANGE_BYTES - 17) } else { available };
            let length = length.unwrap().min(available);
            Ok(ReadResult {
                bytes: source_bytes(offset, length),
                media_type: Some("video/mp4".into()),
                total_size: Some(SOURCE_SIZE),
                eof: offset + length as u64 == SOURCE_SIZE,
            })
        })
    }
}

fn pair(peer_id: Uuid, room: &str) -> PairInfo {
    PairInfo {
        id: Uuid::new_v4(),
        peer_id,
        rooms: vec![room.into()],
        incoming: vec![],
        outgoing: vec![],
        udp_preparation: None,
        can_receive_large_h264: false,
        can_receive_video_layers: false,
    }
}

enum Ask {
    Pull(u64, usize),
    Cancel,
}
fn control(key: &ByteKey, request_id: Uuid, ask: Ask) -> ControlFrame {
    fn body<K>(key: K, request_id: Uuid, ask: Ask) -> ByteControl<K> {
        match ask {
            Ask::Pull(offset, length) => ByteControl::Pull {
                key,
                request_id,
                offset,
                length: Some(length),
            },
            Ask::Cancel => ByteControl::Cancel { key, request_id },
        }
    }
    match key.clone() {
        ByteKey::File(key) => ControlFrame::File(body(key, request_id, ask)),
        ByteKey::Watch(key) => ControlFrame::Watch(body(key, request_id, ask)),
    }
}

/// The request and code of an error sent on a control lane.
fn error(message: &[u8]) -> Result<(Uuid, String)> {
    match decode_control(message).map_err(anyhow::Error::msg)? {
        ControlFrame::File(ByteControl::Error {
            request_id, code, ..
        })
        | ControlFrame::Watch(ByteControl::Error {
            request_id, code, ..
        }) => Ok((request_id, code)),
        _ => Err(anyhow!("expected an error")),
    }
}

/// The request a frame of a reply answers.
fn request_of(frame: &[u8]) -> Result<Uuid> {
    let length = u16::from_be_bytes([frame[0], frame[1]]) as usize;
    let header: serde_json::Value = serde_json::from_slice(&frame[2..2 + length])?;
    Ok(header["requestId"]
        .as_str()
        .context("frame without a request")?
        .parse()?)
}

async fn eventually(what: &'static str, mut holds: impl FnMut() -> bool) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(3), async {
        while !holds() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .context(what)
}

async fn within<T>(what: &'static str, future: impl Future<Output = Option<T>>) -> Result<T> {
    tokio::time::timeout(Duration::from_secs(3), future)
        .await
        .context(what)?
        .context(what)
}

#[tokio::test]
async fn a_pull_after_remote_bulk_open_waits_for_the_replacement() -> Result<()> {
    let (mut driver, mut events, _commands, _stop) = super::driver();
    let peer = Uuid::new_v4();
    let plan = pair(peer, "watch");
    let id = plan.id;
    driver.create_pair(&plan).await?;
    let pair = driver.pairs.get_mut(&id).unwrap();
    pair.polite = true;
    let left = pair.pc.clone();
    let (right, _remote_events) = support::endpoint(&driver.transport, Uuid::new_v4()).await?;
    let result = tokio::time::timeout(Duration::from_secs(12), async {
        let control_lane = right.create_channel("piik-room").await?;
        let bulk = right.create_channel("piik-file").await?;
        let offer = right.offer().await?.context("missing offer")?;
        let answer = left.accept(offer.kind, offer.sdp.unwrap()).await?.context("missing answer")?;
        right.accept(answer.kind, answer.sdp.unwrap()).await?;
        while driver.pairs[&id].dc.is_none() || driver.pairs[&id].bulk.is_none() {
            if let event @ Event::Channel(..) = events.recv().await.context("pair ended")? {
                driver.event(event).await?;
            }
        }
        for lane in [&control_lane, &bulk] {
            ensure!(matches!(lane.poll().await, Some(ChannelEvent::Open)));
        }
        eventually("initial pair", || driver.pairs[&id].data.senders().open()).await?;
        let key = WatchKey {
            activity_id: Uuid::new_v4(), room_id: "watch".into(), resource_id: Uuid::new_v4(),
        };
        let watch = WatchBytePlan {
            room_id: key.room_id.clone(), activity_id: key.activity_id,
            source: WatchByteSource { session_id: driver.session, resource_id: key.resource_id, format: WatchFormat::File },
            upstream: None, downstream: vec![peer], receiving: false,
        };
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        driver.bytes.receiver().register(key.resource_id, Arc::new(Source {
            calls: Default::default(), entered: entered.clone(), dropped: Default::default(), release: Some(release.clone()),
        })).await?;
        driver.bytes.update(vec![], vec![watch], &[plan]).await;
        bulk.close().await?;
        eventually("bulk closed", || driver.pairs[&id].data.senders().closed()).await?;
        // The pump cannot tell which control channel the driver will retain.
        let duplicate = right.create_channel("piik-room").await?;
        ensure!(right.offer().await?.is_none());
        let duplicate_event = loop {
            if let event @ Event::Channel(..) = events.recv().await.context("pair ended")? {
                break event;
            }
        };
        ensure!(matches!(duplicate.poll().await, Some(ChannelEvent::Open)));
        let fresh = right.create_channel("piik-file").await?;
        ensure!(right.offer().await?.is_none());
        let replacement = loop {
            if let event @ Event::Channel(..) = events.recv().await.context("pair ended")? {
                break event;
            }
        };
        ensure!(matches!(fresh.poll().await, Some(ChannelEvent::Open)));
        ensure!(matches!(&replacement, Event::Channel(_, _, Some(done)) if done.receiver_count() == 2));
        driver.event(duplicate_event).await?;
        ensure!(matches!(duplicate.poll().await, Some(ChannelEvent::Close)));
        // The remote can already send its next pull. Hold the driver's channel
        // event while the independent control reader is free to run.
        let request = Uuid::new_v4();
        let pull = control(&ByteKey::Watch(key), request, Ask::Pull(GATED_OFFSET, 32));
        let bytes = piik_core::byte_delivery::encode_control(&pull).map_err(anyhow::Error::msg)?;
        ensure!(control_lane.write(false, bytes, MessageScope::Bytes(None), false).await?);
        ensure!(tokio::time::timeout(Duration::from_millis(250), entered.notified()).await.is_err(),
            "pull overtook bulk replacement");
        driver.event(replacement).await?;
        entered.notified().await;
        release.notify_one();
        let Some(ChannelEvent::Message(bytes)) = fresh.poll().await else {
            anyhow::bail!("missing reply on the new bulk lane");
        };
        ensure!(request_of(&bytes)? == request && bytes.ends_with(&source_bytes(GATED_OFFSET, 32)));
        Ok::<_, anyhow::Error>(())
    }).await;
    right.close().await?;
    driver.close().await?;
    result?
}

#[tokio::test]
async fn one_rejected_sctp_reply_settles_without_losing_the_other_request() -> Result<()> {
    use support::endpoint;
    let (mut driver, mut driver_events, _commands, _stop) = super::driver();
    let peer = Uuid::new_v4();
    let session = driver.session;
    let plan = pair(peer, "watch");
    let id = plan.id;
    driver.create_pair(&plan).await?;
    let left = driver.pairs[&id].pc.clone();
    let (right, mut events) = endpoint(&driver.transport, Uuid::new_v4()).await?;
    let result = async {
        let local_control = left.create_channel("piik-room").await?;
        let local_bulk = left.create_channel("piik-file").await?;
        let offer = left.offer().await?.context("missing offer")?;
        let answer = right.accept(offer.kind, offer.sdp.unwrap()).await?.context("missing answer")?;
        let sdp = answer.sdp.unwrap();
        let maximum = sdp.lines().find(|line| line.starts_with("a=max-message-size:"))
            .context("missing SCTP message size")?;
        left.accept(answer.kind, sdp.replace(maximum, "a=max-message-size:1024")).await?;
        let mut remote = std::collections::HashMap::new();
        while remote.len() < 2 {
            if let Event::Channel(_, channel, _) = within("remote channel", events.recv()).await? {
                remote.insert(channel.label.clone(), channel);
            }
        }
        let remote_control = &remote["piik-room"];
        let remote_bulk = &remote["piik-file"];
        for channel in [&local_control, &local_bulk, remote_control, remote_bulk] {
            ensure!(matches!(within("SCTP channel open", channel.poll()).await?, ChannelEvent::Open));
        }
        let link = &driver.pairs[&id].data;
        let control_token = Uuid::new_v4();
        let bulk_token = Uuid::new_v4();
        link.bind(Lane::Control, control_token, local_control.clone()).set(true);
        // Keep the actual SCTP stream open while its writer waits for readiness.
        let bulk_ready = link.bind(Lane::Bulk, bulk_token, local_bulk);
        let senders = link.senders();
        let receiver = driver.bytes.receiver();
        let key = WatchKey {
            activity_id: Uuid::new_v4(), room_id: "watch".into(), resource_id: Uuid::new_v4(),
        };
        let watch = WatchBytePlan {
            room_id: key.room_id.clone(), activity_id: key.activity_id,
            source: WatchByteSource { session_id: session, resource_id: key.resource_id, format: WatchFormat::File },
            upstream: None, downstream: vec![peer], receiving: false,
        };
        receiver.register(key.resource_id, Arc::new(Source {
            calls: Default::default(), entered: Default::default(), dropped: Default::default(), release: None,
        })).await?;
        driver.bytes.update(vec![], vec![watch.clone()], &[plan]).await;
        let mut consumer = ByteDelivery::new();
        consumer.update(vec![BytePlan::watch(&WatchBytePlan {
            upstream: Some(session), downstream: vec![], receiving: true, ..watch
        }, peer)], vec![(session, vec![key.room_id.clone()])]);
        let large = Uuid::new_v4();
        let small = Uuid::new_v4();
        let mut wire_requests = std::collections::HashMap::new();
        for (request, offset, length) in [(large, 0, RANGE_BYTES), (small, SOURCE_SIZE - 32, 32)] {
            let pull = consumer.read(ByteKey::Watch(key.clone()), request, offset, length).into_iter()
                .find_map(|effect| match effect { ByteEffect::SendControl { control, .. } => Some(control), _ => None })
                .context("request did not issue a Pull")?;
            let ControlFrame::Watch(ByteControl::Pull { request_id, .. }) = &pull else {
                anyhow::bail!("expected Watch Pull");
            };
            wire_requests.insert(request, *request_id);
            let bytes = piik_core::byte_delivery::encode_control(&pull).map_err(anyhow::Error::msg)?;
            ensure!(remote_control.write(false, bytes, MessageScope::Bytes(None), false).await?);
            let ChannelEvent::Message(bytes) = within("reader Pull", local_control.poll()).await? else {
                anyhow::bail!("missing reader Pull");
            };
            receiver.control(peer, control_token, decode_control(&bytes).map_err(anyhow::Error::msg)?).await;
            if request == large {
                eventually("large reply did not reach writer", || senders.bulk.writing()).await?;
            }
        }
        eventually("independent reply was not queued", || senders.bulk.queued() == 1).await?;
        assert!(bulk_ready.set(true));
        loop {
            let event = within("SDK did not reject the oversize reply", driver_events.recv()).await?;
            if matches!(&event, Event::DataWriteFailed { pair, lane: Lane::Bulk, token, .. }
                if *pair == id && *token == bulk_token)
            {
                driver.event(event).await?;
                break;
            }
        }
        let ChannelEvent::Message(bytes) = within("large requester never received failure", remote_control.poll()).await? else {
            anyhow::bail!("control closed instead of returning the request failure");
        };
        assert_eq!(error(&bytes)?, (wire_requests[&large], "source_failed".into()));
        let effects = consumer.control(session, decode_control(&bytes).map_err(anyhow::Error::msg)?);
        ensure!(effects.iter().any(|effect| matches!(effect, ByteEffect::Failed { request_id, .. } if *request_id == large)));
        let ChannelEvent::Message(bytes) = within("independent requester never received data", remote_bulk.poll()).await? else {
            anyhow::bail!("bulk closed instead of serving the independent request");
        };
        assert_eq!(request_of(&bytes)?, wire_requests[&small]);
        let effects = consumer.chunk(session, &bytes).map_err(anyhow::Error::msg)?;
        ensure!(effects.iter().any(|effect| matches!(effect, ByteEffect::Received { request_id, result }
            if *request_id == small && result.bytes == source_bytes(SOURCE_SIZE - 32, 32))));
        ensure!(senders.open());
        Ok(())
    }.await;
    right.close().await?;
    driver.close().await?;
    result
}

#[tokio::test]
async fn watch_reader_transfers_ranges_and_cancels_on_authority_retirement() -> Result<()> {
    use support::{endpoint, open};
    crate::diagnostics::install()?;
    let runtime = transport::Runtime::new(None);
    let (left, _left_events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (right, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (control_lane, remote_control) = open(&left, &right, &mut events).await?;
    let bulk = left.create_channel("piik-file").await?;
    if let Some(Description { kind, sdp }) = left.offer().await? {
        let sdp = sdp.unwrap();
        let Description { kind, sdp } = right
            .accept(kind, sdp)
            .await?
            .context("missing local answer")?;
        let sdp = sdp.unwrap();
        left.accept(kind, sdp).await?;
    }
    let remote_bulk = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if let Event::Channel(_, channel, _) = event {
                return Ok::<_, anyhow::Error>(channel);
            }
        }
        Err(anyhow!("bulk channel missing"))
    })
    .await
    .context("bulk channel discovery")??;
    for channel in [&bulk, &remote_bulk] {
        ensure!(matches!(
            tokio::time::timeout(Duration::from_secs(5), channel.poll())
                .await
                .context("bulk open")?,
            Some(ChannelEvent::Open)
        ));
    }
    let (failures, _failed) = mpsc::channel(8);
    let link = DataLink::new(Uuid::new_v4(), failures);
    let token = Uuid::new_v4();
    link.bind(Lane::Control, token, control_lane.clone()).set(true);
    link.bind(Lane::Bulk, Uuid::new_v4(), bulk).set(true);
    let session = Uuid::new_v4();
    let peer = Uuid::new_v4();
    let resource = Uuid::new_v4();
    let key = WatchKey {
        room_id: "watch".into(),
        activity_id: Uuid::new_v4(),
        resource_id: resource,
    };
    let plan = WatchBytePlan {
        room_id: key.room_id.clone(),
        activity_id: key.activity_id,
        source: WatchByteSource {
            session_id: session,
            resource_id: resource,
            format: WatchFormat::File,
        },
        upstream: None,
        downstream: vec![peer],
        receiving: false,
    };
    let pairs = [pair(peer, &key.room_id)];
    let delivery = Delivery::new(session);
    let calls = Arc::new(AtomicUsize::new(0));
    let entered = Arc::new(Notify::new());
    let dropped = Arc::new(Notify::new());
    delivery
        .receiver()
        .register(
            resource,
            Arc::new(Source {
                calls: calls.clone(),
                entered: entered.clone(),
                dropped: dropped.clone(),
                release: None,
            }),
        )
        .await?;
    delivery.attach(peer, link.senders()).await;
    let receiver = delivery.receiver();
    delivery.update(vec![], vec![], &pairs).await;
    // The peer's own engine, at the other end of the lanes.
    let consuming = |plan: &WatchBytePlan| {
        let plan = WatchBytePlan {
            upstream: Some(session),
            downstream: vec![],
            receiving: true,
            ..plan.clone()
        };
        BytePlan::watch(&plan, peer)
    };
    let granted = || vec![(session, vec![key.room_id.clone()])];
    let mut consumer = ByteDelivery::new();
    consumer.update(vec![consuming(&plan)], granted());
    let watch_key = ByteKey::Watch(key.clone());
    let request = Uuid::new_v4();
    for effect in consumer.read(watch_key.clone(), request, 37, RANGE_BYTES + 1) {
        if let ByteEffect::SendControl { control, .. } = effect {
            receiver.control(peer, token, control).await;
        }
    }
    // The same Pull survives the source snapshot arriving later; the consumer
    // receives no second snapshot and never resubmits it.
    delivery.update(vec![], vec![], &pairs).await;
    ensure!(calls.load(Ordering::SeqCst) == 0);
    delivery.update(vec![], vec![plan.clone()], &pairs).await;
    for (request, offset, expected, eof) in [
        (request, 37, RANGE_BYTES + 1, false),
        (Uuid::new_v4(), SOURCE_SIZE - RANGE_BYTES as u64 - 1, RANGE_BYTES + 1, true),
        (Uuid::new_v4(), SOURCE_SIZE, 0, true),
    ] {
        if offset != 37 {
            for effect in consumer.read(watch_key.clone(), request, offset, RANGE_BYTES + 2) {
                if let ByteEffect::SendControl { control, .. } = effect {
                    receiver.control(peer, token, control).await;
                }
            }
        }
        let reply = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(ChannelEvent::Message(bytes)) = remote_bulk.poll().await {
                    for effect in consumer.chunk(session, &bytes).map_err(anyhow::Error::msg)? {
                        match effect {
                            ByteEffect::SendControl { control, .. } => {
                                receiver.control(peer, token, control).await;
                            }
                            ByteEffect::Received { request_id, result } => {
                                ensure!(request_id == request);
                                return Ok::<_, anyhow::Error>(result);
                            }
                            _ => {}
                        }
                    }
                }
            }
        })
        .await
        .context("range delivery")??;
        ensure!(reply.bytes == source_bytes(offset, expected) && reply.eof == eof);
        ensure!(reply.total_size == Some(SOURCE_SIZE));
        println!("SCTP exact read at {offset}: {} source bytes, eof={eof}", reply.bytes.len());
    }
    ensure!(calls.load(Ordering::SeqCst) == 5);

    // The failed read settles through the same lane. The next pull uses the same registration.
    for offset in [PANIC_OFFSET, ERROR_OFFSET] {
        let failed = Uuid::new_v4();
        receiver.control(peer, token, control(&watch_key, failed, Ask::Pull(offset, 32))).await;
        let ChannelEvent::Message(response) = within("failed origin reader", remote_control.poll()).await? else {
            anyhow::bail!("missing origin failure");
        };
        ensure!(error(&response)? == (failed, "source_failed".into()));
        let mut report = Vec::new();
        crate::diagnostics::snapshot().write_archive(&mut report, "test", "revision", "fixture", crate::diagnostics::ExportOptions::default())?;
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(report))?;
        let mut events = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("events.ndjson")?, &mut events)?;
        // Core allocates source reads independently of the downstream wire request.
        let phase = if offset == ERROR_OFFSET { "Native origin read failed:" } else { "Native origin read task failed:" };
        let source = format!("source={resource}");
        let line = events.lines().find(|line| line.contains(phase) && line.contains(&source)).context("origin failure missing from diagnostic export")?;
        let read = line.split_whitespace().find_map(|field| field.strip_prefix("sourceRead=")).context("origin failure missing source read ID")?;
        Uuid::parse_str(read).context("invalid source read ID")?;
        ensure!(line.contains(if offset == ERROR_OFFSET { "os error 5" } else { "injected source read panic" }));
        if offset == ERROR_OFFSET { ensure!(line.contains("injected origin read failure") && line.contains("offset=18000")); }
    }

    let raw = Uuid::new_v4();
    let raw_length = 3 * RANGE_BYTES + 19;
    let raw_offset = 137;
    let command = piik_core::byte_delivery::encode_control(
        &control(&watch_key, raw, Ask::Pull(raw_offset, raw_length)),
    ).map_err(anyhow::Error::msg)?;
    ensure!(remote_control.write(false, command, crate::data::MessageScope::Bytes(None), false).await?);
    let ChannelEvent::Message(command) = within("raw peer Pull", control_lane.poll()).await? else {
        anyhow::bail!("expected a control message");
    };
    receiver.control(peer, token, decode_control(&command).map_err(anyhow::Error::msg)?).await;
    let reply = tokio::time::timeout(Duration::from_secs(5), async {
        let mut reply = Vec::new();
        while reply.len() < RANGE_BYTES {
            if let Some(ChannelEvent::Message(frame)) = remote_bulk.poll().await {
                ensure!(request_of(&frame)? == raw);
                let header_end = 2 + u16::from_be_bytes([frame[0], frame[1]]) as usize;
                let header: serde_json::Value = serde_json::from_slice(&frame[2..header_end])?;
                ensure!(header["length"] == RANGE_BYTES && header["eof"] == false);
                ensure!(header["offset"] == raw_offset + reply.len() as u64);
                reply.extend_from_slice(&frame[header_end..]);
            }
        }
        Ok::<_, anyhow::Error>(reply)
    })
    .await
    .context("raw peer prefix")??;
    ensure!(reply == source_bytes(raw_offset, RANGE_BYTES));
    ensure!(calls.load(Ordering::SeqCst) == 6);
    println!("SCTP raw pull for {raw_length}: {} source bytes via one read", reply.len());
    // Retiring A tells its peer nothing: the peer learns from its own plan. B's real
    // consumer keeps receiving through the same physical peer.
    let other_key = WatchKey {
        activity_id: Uuid::new_v4(),
        resource_id: Uuid::new_v4(),
        ..key.clone()
    };
    let other_plan = WatchBytePlan {
        activity_id: other_key.activity_id,
        source: WatchByteSource {
            resource_id: other_key.resource_id,
            ..plan.source.clone()
        },
        ..plan.clone()
    };
    let other_entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    delivery
        .receiver()
        .register(
            other_key.resource_id,
            Arc::new(Source {
                calls: Arc::new(AtomicUsize::new(0)),
                entered: other_entered.clone(),
                dropped: Arc::new(Notify::new()),
                release: Some(release.clone()),
            }),
        )
        .await?;
    delivery
        .update(vec![], vec![plan.clone(), other_plan.clone()], &pairs)
        .await;
    consumer.update(
        vec![consuming(&plan), consuming(&other_plan)],
        granted(),
    );
    let stopped = Uuid::new_v4();
    let surviving = Uuid::new_v4();
    for (key, request) in [(key.clone(), stopped), (other_key.clone(), surviving)] {
        let length = if request == stopped { RANGE_BYTES + 1 } else { 1024 };
        let offset = if request == stopped { 99 } else { GATED_OFFSET };
        for effect in consumer.read(ByteKey::Watch(key), request, offset, length) {
            if let ByteEffect::SendControl { control, .. } = effect {
                receiver.control(peer, token, control).await;
            }
        }
    }
    // A has a buffered prefix by the time its continuation is blocked.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(ChannelEvent::Message(bytes)) = remote_bulk.poll().await {
                for effect in consumer.chunk(session, &bytes).map_err(anyhow::Error::msg)? {
                    match effect {
                        ByteEffect::SendControl { control, .. } => {
                            receiver.control(peer, token, control).await;
                            return Ok::<_, anyhow::Error>(());
                        }
                        ByteEffect::Received { .. } => anyhow::bail!("A completed before its continuation"),
                        _ => {}
                    }
                }
            }
        }
    })
    .await
    .context("A's first prefix")??;
    tokio::time::timeout(Duration::from_secs(3), entered.notified())
        .await
        .context("A continuation start")?;
    tokio::time::timeout(Duration::from_secs(3), other_entered.notified())
        .await
        .context("B read start")?;
    delivery
        .update(vec![], vec![other_plan.clone()], &pairs)
        .await;
    tokio::time::timeout(Duration::from_secs(3), dropped.notified())
        .await
        .context("A read cancelled")?;
    let mut ended = 0;
    for effect in consumer.update(vec![consuming(&other_plan)], granted()) {
        match effect {
            ByteEffect::Failed { request_id, code } => {
                ensure!(
                    request_id == stopped && code == "unavailable",
                    "retiring A failed B"
                );
                ended += 1;
            }
            ByteEffect::SendControl { control, .. } => {
                receiver.control(peer, token, control).await
            }
            _ => {}
        }
    }
    ensure!(ended == 1, "the consumer's own plan did not end its read of A");
    release.notify_one();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            tokio::select! {
                event = remote_control.poll() => {
                    if let Some(ChannelEvent::Message(_)) = event {
                        anyhow::bail!("the source told its peer of a withdrawn plan");
                    }
                }
                event = remote_bulk.poll() => {
                    if let Some(ChannelEvent::Message(bytes)) = event {
                        for effect in consumer.chunk(session, bytes.as_slice()).map_err(anyhow::Error::msg)? {
                            if let ByteEffect::Received { request_id, result } = effect {
                                ensure!(request_id == surviving && result.bytes == source_bytes(GATED_OFFSET, 1024));
                                println!("SCTP retired A during its continuation; B returned {} source bytes", result.bytes.len());
                                return Ok::<_, anyhow::Error>(());
                            }
                        }
                    }
                }
            }
        }
    }).await.context("B survives A retirement")??;
    delivery
        .receiver()
        .revoke(other_key.resource_id)
        .await
        .unwrap();
    delivery.update(vec![], vec![plan.clone()], &pairs).await;
    // Hold a completed source read at the bulk writer across each way its read can end.
    let mut senders = link.senders();
    let (bulk, mut frames) = bulk_queue();
    senders.bulk = bulk;
    delivery.attach(peer, senders).await;
    let mut queued = None;
    for retirement in ["cancel", "route", "provider"] {
        let completed = control(&watch_key, Uuid::new_v4(), Ask::Pull(0, 32));
        receiver.control(peer, token, completed).await;
        let held = within("completed watch read", frames.recv()).await?;
        ensure!(held.scope.allowed());
        let request = Uuid::new_v4();
        receiver
            .control(peer, token, control(&watch_key, request, Ask::Pull(GATED_OFFSET, 1024)))
            .await;
        tokio::time::timeout(Duration::from_secs(3), entered.notified())
            .await
            .context("reader started")?;
        if retirement == "provider" {
            delivery.receiver().revoke(resource).await.unwrap();
        } else if retirement == "route" {
            delivery.update(vec![], vec![], &pairs).await;
        } else {
            receiver
                .control(peer, token, control(&watch_key, request, Ask::Cancel))
                .await;
        }
        tokio::time::timeout(Duration::from_secs(3), dropped.notified())
            .await
            .context("reader cancelled")?;
        // Another request's cancel leaves the write. A withdrawn plan and a revoked
        // reader retire it.
        ensure!(held.scope.allowed() == (retirement == "cancel"));
        if retirement == "route" {
            delivery.update(vec![], vec![plan.clone()], &pairs).await;
        }
        queued = Some(held);
    }
    // A room snapshot can still advertise the source after its reader was revoked.
    delivery.update(vec![], vec![plan], &pairs).await;
    ensure!(
        queued.is_some_and(|held| !held.scope.allowed()),
        "snapshot revived the revoked source write"
    );
    delivery.close().await;
    link.close().await;
    left.close().await?;
    right.close().await?;
    runtime.close().await;
    Ok(())
}

/// A peer's lanes as the actor sees them: open, with queues the test reads in place
/// of the writers.
struct Lanes {
    peer: Uuid,
    link: DataLink,
    control_token: Uuid,
    bulk_token: Uuid,
    bulk_ready: Ready,
    control: mpsc::Receiver<Message>,
    bulk: Incoming,
    queue: BulkSender,
}

/// A session between an upstream that is the origin of a file and of a page's media
/// and a consumer of both.
struct Relayed {
    runtime: transport::Runtime,
    ends: [Transport; 2],
    channel: Arc<Channel>,
    session: Uuid,
    delivery: Delivery,
    receiver: Receiver,
    origin: ByteDelivery,
    upstream: Lanes,
    consumer: Lanes,
    file: ByteKey,
    watch: ByteKey,
    file_plan: FilePlan,
    watch_plan: WatchBytePlan,
    pairs: Vec<PairInfo>,
}

impl Relayed {
    async fn new(upstream_controls: usize) -> Result<Self> {
        use support::{endpoint, open};
        let runtime = transport::Runtime::new(None);
        let (left, _left_events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (right, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        // A binding needs a channel. Nothing is written to it: the queues stand in.
        let (channel, _) = open(&left, &right, &mut events).await?;
        let session = Uuid::new_v4();
        let delivery = Delivery::new(session);
        let lanes = async |controls: usize| {
            let peer = Uuid::new_v4();
            let link = DataLink::new(Uuid::new_v4(), mpsc::channel(1).0);
            let (control_token, bulk_token) = (Uuid::new_v4(), Uuid::new_v4());
            link.bind(Lane::Control, control_token, channel.clone())
                .set(true);
            let bulk_ready = link.bind(Lane::Bulk, bulk_token, channel.clone());
            bulk_ready.set(true);
            let mut senders = link.senders();
            let (control_tx, control) = mpsc::channel(controls);
            let (queue, bulk) = bulk_queue();
            senders.control = control_tx;
            senders.bulk = queue.clone();
            delivery.attach(peer, senders).await;
            Lanes {
                peer,
                link,
                control_token,
                bulk_token,
                bulk_ready,
                control,
                bulk,
                queue,
            }
        };
        let upstream = lanes(upstream_controls).await;
        let consumer = lanes(8).await;
        let room = "room".to_string();
        let file = FileKey {
            room_id: room.clone(),
            message_seq: 1,
            attachment_id: Uuid::new_v4(),
        };
        let file_plan = FilePlan {
            author_id: upstream.peer,
            room_id: room.clone(),
            message_seq: file.message_seq,
            attachment: AttachmentDescriptor {
                id: file.attachment_id,
                name: "file.bin".into(),
                size: 4 * RANGE_BYTES as u64,
                media_type: "application/octet-stream".into(),
                sha256: String::new(),
            },
            source_id: Some(upstream.peer),
            upstream: Some(upstream.peer),
            downstream: vec![consumer.peer],
            receiving: false,
        };
        let watch = WatchKey {
            room_id: room.clone(),
            activity_id: Uuid::new_v4(),
            resource_id: Uuid::new_v4(),
        };
        let watch_plan = WatchBytePlan {
            room_id: room.clone(),
            activity_id: watch.activity_id,
            source: WatchByteSource {
                session_id: upstream.peer,
                resource_id: watch.resource_id,
                format: WatchFormat::File,
            },
            upstream: Some(upstream.peer),
            downstream: vec![consumer.peer],
            receiving: false,
        };
        let mut origin = ByteDelivery::new();
        let supplied_file = FilePlan {
            upstream: None,
            downstream: vec![session],
            ..file_plan.clone()
        };
        let supplied_watch = WatchBytePlan {
            upstream: None,
            downstream: vec![session],
            ..watch_plan.clone()
        };
        origin.update(
            vec![
                BytePlan::file(&supplied_file, upstream.peer),
                BytePlan::watch(&supplied_watch, upstream.peer),
            ],
            vec![(session, vec![room.clone()])],
        );
        let pairs = vec![pair(upstream.peer, &room), pair(consumer.peer, &room)];
        let relayed = Self {
            runtime,
            ends: [left, right],
            channel,
            session,
            receiver: delivery.receiver(),
            delivery,
            origin,
            upstream,
            consumer,
            file: file.into(),
            watch: watch.into(),
            file_plan,
            watch_plan,
            pairs,
        };
        relayed.settle().await;
        Ok(relayed)
    }

    /// Gives the session its plans again, which changes nothing and returns when the
    /// actor has carried out everything sent before it.
    async fn settle(&self) {
        self.delivery
            .update(
                vec![self.file_plan.clone()],
                vec![self.watch_plan.clone()],
                &self.pairs,
            )
            .await;
    }

    async fn ask(&self, key: &ByteKey, request_id: Uuid, ask: Ask) {
        let frame = control(key, request_id, ask);
        self.receiver
            .control(self.consumer.peer, self.consumer.control_token, frame)
            .await;
    }

    /// Answers the pull this session sent upstream, as the origin there would.
    async fn serve(&mut self) -> Result<()> {
        let pull = within("pull to the upstream", self.upstream.control.recv()).await?;
        let pull = decode_control(&pull.bytes).map_err(anyhow::Error::msg)?;
        for effect in self.origin.control(self.session, pull) {
            let ByteEffect::Read {
                key,
                request_id,
                length,
                ..
            } = effect
            else {
                anyhow::bail!("the origin did not read");
            };
            let reply = ByteReply {
                media_type: matches!(key, ByteKey::Watch(_)).then(|| "video/mp4".into()),
                bytes: vec![7; length.unwrap()],
                ..Default::default()
            };
            for effect in self.origin.read_result(request_id, reply) {
                let ByteEffect::SendReply { frames, .. } = effect else {
                    anyhow::bail!("the origin did not reply");
                };
                for frame in frames {
                    self.receiver.chunk(self.upstream.peer, self.upstream.bulk_token, &frame).await;
                }
            }
        }
        Ok(())
    }

    async fn close(self) -> Result<()> {
        self.delivery.close().await;
        self.upstream.link.close().await;
        self.consumer.link.close().await;
        for end in self.ends {
            end.close().await?;
        }
        self.runtime.close().await;
        Ok(())
    }
}

#[tokio::test]
async fn drops_remove_the_queued_frames_of_a_request_and_of_a_scope_for_both_kinds() -> Result<()> {
    let mut relayed = Relayed::new(8).await?;
    let (file, watch) = (relayed.file.clone(), relayed.watch.clone());
    let [file_one, watch_one, file_two, watch_two, file_three]: [Uuid; 5] =
        std::array::from_fn(|_| Uuid::new_v4());
    for (key, request, offset) in [
        (&file, file_one, 0),
        (&watch, watch_one, 0),
        (&file, file_two, 10),
        (&watch, watch_two, 10),
        (&file, file_three, 20),
    ] {
        relayed.ask(key, request, Ask::Pull(offset, 10)).await;
        relayed.serve().await?;
    }
    relayed.settle().await;
    ensure!(relayed.consumer.queue.queued() == 5);
    let writing = within("first frame", relayed.consumer.bulk.recv()).await?;
    ensure!(request_of(&writing.bytes)? == file_one && writing.scope.allowed());

    // A cancel drops its own request's frames, of either kind, and no other.
    relayed.ask(&watch, watch_one, Ask::Cancel).await;
    relayed.ask(&file, file_two, Ask::Cancel).await;
    relayed.settle().await;
    ensure!(relayed.consumer.queue.queued() == 2 && writing.scope.allowed());

    // The consumer leaves the file's downstream: its frames go, the one being
    // written included, and the watch frame stays.
    relayed.file_plan.downstream.clear();
    relayed.settle().await;
    eventually("the file's frames dropped", || {
        relayed.consumer.queue.queued() == 1 && !writing.scope.allowed()
    })
    .await?;
    let writing = within("second frame", relayed.consumer.bulk.recv()).await?;
    ensure!(request_of(&writing.bytes)? == watch_two && writing.scope.allowed());

    // The same for a watch scope, with a file frame queued behind it.
    relayed.file_plan.downstream = vec![relayed.consumer.peer];
    relayed.settle().await;
    relayed.ask(&file, file_three, Ask::Pull(20, 10)).await;
    relayed.serve().await?;
    relayed.watch_plan.downstream.clear();
    relayed.settle().await;
    eventually("the watch frame dropped", || !writing.scope.allowed()).await?;
    let writing = within("third frame", relayed.consumer.bulk.recv()).await?;
    ensure!(request_of(&writing.bytes)? == file_three && writing.scope.allowed());
    relayed.close().await
}

#[tokio::test]
async fn a_full_queue_reports_busy_once_for_a_request() -> Result<()> {
    let mut relayed = Relayed::new(1).await?;
    let watch = relayed.watch.clone();
    // A pull finds the upstream's control queue full: its read ends busy, once.
    let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
    relayed.ask(&watch, first, Ask::Pull(100, 10)).await;
    relayed.ask(&watch, second, Ask::Pull(200, 10)).await;
    let refused = within("busy pull", relayed.consumer.control.recv()).await?;
    ensure!(error(&refused.bytes)? == (second, "busy".into()));
    relayed.settle().await;
    ensure!(relayed.consumer.control.try_recv().is_err());
    relayed.serve().await?;
    let served = within("the queued pull's reply", relayed.consumer.bulk.recv()).await?;
    ensure!(request_of(&served.bytes)? == first);
    relayed.close().await
}

#[tokio::test]
async fn a_lane_that_closes_and_opens_again_resumes_a_waiting_read() -> Result<()> {
    let mut relayed = Relayed::new(8).await?;
    // The control writer queues pulls even before the channel opens.
    relayed.upstream.control_token = Uuid::new_v4();
    let control = relayed.upstream.link.bind(
        Lane::Control,
        relayed.upstream.control_token,
        relayed.channel.clone(),
    );
    let file = relayed.file.clone();
    let request = Uuid::new_v4();
    relayed.ask(&file, request, Ask::Pull(0, 10)).await;
    let first = within("first pull", relayed.upstream.control.recv()).await?;

    // Bulk closes with a pull still in the reliable control queue.
    relayed.upstream.bulk_ready.set(false);
    relayed
        .receiver
        .closed(relayed.upstream.peer, Lane::Bulk, relayed.upstream.bulk_token)
        .await;
    // Rebind immediately, before the actor can take another turn.
    relayed.upstream.bulk_token = Uuid::new_v4();
    relayed.upstream.bulk_ready = relayed.upstream.link.bind(
        Lane::Bulk,
        relayed.upstream.bulk_token,
        relayed.channel.clone(),
    );
    relayed.settle().await;
    control.set(true);
    relayed.origin.peer_lost(relayed.session);
    let first = decode_control(&first.bytes).map_err(anyhow::Error::msg)?;
    let effects = relayed.origin.control(relayed.session, first);
    let [ByteEffect::Read { request_id: old, .. }] = effects.as_slice() else {
        anyhow::bail!("late pull did not start its origin read");
    };
    let cancel = relayed.upstream.control.try_recv().context("cancel before repull")?;
    let cancel = decode_control(&cancel.bytes).map_err(anyhow::Error::msg)?;
    let cancelled = relayed.origin.control(relayed.session, cancel);
    ensure!(cancelled.iter().any(|effect| matches!(effect,
        ByteEffect::CancelRead { request_id } if request_id == old)));
    ensure!(relayed.upstream.control.try_recv().is_err());
    ensure!(relayed.consumer.control.try_recv().is_err());

    // The lane opens again: the read is pulled again and answered.
    relayed.upstream.bulk_ready.set(true);
    relayed.origin.peer_ready(relayed.session);
    relayed.receiver.opened(relayed.upstream.peer).await;
    // A second caller joining and leaving the same range must not cancel the retry.
    let other = Uuid::new_v4();
    relayed.ask(&file, other, Ask::Pull(0, 10)).await;
    relayed.ask(&file, other, Ask::Cancel).await;
    relayed.settle().await;
    relayed.serve().await?;
    ensure!(relayed.upstream.control.try_recv().is_err());
    let resumed = within("the resumed read's reply", relayed.consumer.bulk.recv()).await?;
    ensure!(request_of(&resumed.bytes)? == request);

    // A lane that is still opening takes a reply: its writer sends it when it opens.
    relayed
        .consumer
        .link
        .bind(Lane::Bulk, Uuid::new_v4(), relayed.channel.clone());
    let early = Uuid::new_v4();
    relayed.ask(&file, early, Ask::Pull(10, 10)).await;
    relayed.serve().await?;
    let queued = within("the early reply", relayed.consumer.bulk.recv()).await?;
    ensure!(request_of(&queued.bytes)? == early);
    ensure!(relayed.consumer.control.try_recv().is_err());
    relayed.close().await
}

#[tokio::test]
async fn replacing_a_closed_bulk_lane_retires_its_active_and_queued_frames() -> Result<()> {
    let mut relayed = Relayed::new(8).await?;
    for offset in [0, 10] {
        relayed.ask(&relayed.watch, Uuid::new_v4(), Ask::Pull(offset, 10)).await;
        relayed.serve().await?;
    }
    let active = within("active frame", relayed.consumer.bulk.recv()).await?;
    relayed.settle().await;
    ensure!(active.scope.allowed() && relayed.consumer.queue.queued() == 1);

    let lane = &mut relayed.consumer;
    let old = lane.bulk_token;
    lane.bulk_ready.set(false);
    relayed.receiver.closed(lane.peer, Lane::Bulk, old).await;
    lane.bulk_token = Uuid::new_v4();
    lane.bulk_ready = lane.link.bind(Lane::Bulk, lane.bulk_token, relayed.channel.clone());
    lane.bulk_ready.set(true);
    relayed.receiver.opened(lane.peer).await;
    relayed.settle().await;
    ensure!(!active.scope.allowed() && relayed.consumer.queue.queued() == 0);

    let fresh = Uuid::new_v4();
    relayed.ask(&relayed.watch, fresh, Ask::Pull(20, 10)).await;
    relayed.serve().await?;
    relayed.settle().await;
    relayed.receiver.closed(relayed.consumer.peer, Lane::Bulk, old).await;
    let frame = within("fresh frame", relayed.consumer.bulk.recv()).await?;
    ensure!(request_of(&frame.bytes)? == fresh);
    relayed.close().await
}

#[tokio::test]
async fn the_control_fifo_reserves_room_for_cancel() -> Result<()> {
    use piik_core::byte_delivery::{control_queue_frames, CONTROL_QUEUE};
    let mut f = Relayed::new(CONTROL_QUEUE).await?;
    let request = Uuid::new_v4();
    f.ask(&f.watch, request, Ask::Pull(0, 10)).await;
    f.ask(&f.watch, Uuid::new_v4(), Ask::Pull(10, 10)).await;
    for _ in 0..(control_queue_frames(false) - 2) / 2 {
        let id = Uuid::new_v4();
        f.ask(&f.file, id, Ask::Pull(0, 10)).await;
        f.ask(&f.file, id, Ask::Cancel).await;
    }
    f.settle().await;
    ensure!(f.upstream.control.len() == control_queue_frames(false));
    let refused = Uuid::new_v4();
    f.ask(&f.watch, refused, Ask::Pull(20, 10)).await;
    f.ask(&f.watch, request, Ask::Cancel).await;
    f.settle().await;
    ensure!(error(&f.consumer.control.try_recv()?.bytes)? == (refused, "busy".into()));
    ensure!(f.upstream.control.len() == control_queue_frames(false) + 1);
    let mut tail = f.upstream.control.try_recv()?;
    while let Ok(next) = f.upstream.control.try_recv() {
        tail = next;
    }
    ensure!(matches!(decode_control(&tail.bytes), Ok(ControlFrame::Watch(ByteControl::Cancel { .. }))));
    f.close().await
}

#[tokio::test]
async fn bulk_loss_does_not_cancel_a_batch_of_unsent_pulls() -> Result<()> {
    let mut f = Relayed::new(8).await?;
    f.delivery.update(vec![], vec![f.watch_plan.clone()], &f.pairs).await;
    f.ask(&f.watch, Uuid::new_v4(), Ask::Pull(0, 10)).await;
    let sent = within("sent watch pull", f.upstream.control.recv()).await?;
    let ControlFrame::Watch(ByteControl::Pull { request_id, .. }) =
        decode_control(&sent.bytes).map_err(anyhow::Error::msg)? else { anyhow::bail!("watch pull") };
    for offset in [0, 10] {
        f.ask(&f.file, Uuid::new_v4(), Ask::Pull(offset, 10)).await;
    }
    // The next plan admits both pulls before the close event reaches the actor.
    f.upstream.bulk_ready.set(false);
    f.settle().await;
    let cancel = f.upstream.control.try_recv()?;
    ensure!(matches!(decode_control(&cancel.bytes), Ok(ControlFrame::Watch(
        ByteControl::Cancel { request_id: id, .. })) if id == request_id));
    ensure!(f.upstream.control.try_recv().is_err());
    f.close().await
}

#[tokio::test]
async fn a_lost_consumer_withdraws_unsent_pulls_to_other_peers() -> Result<()> {
    let mut f = Relayed::new(8).await?;
    // The two peers supply different resources to each other through this relay.
    f.delivery.update(vec![], vec![], &f.pairs).await;
    f.file_plan.upstream = Some(f.consumer.peer);
    f.file_plan.source_id = Some(f.consumer.peer);
    f.file_plan.downstream = vec![f.upstream.peer];
    let file = control(&f.file, Uuid::new_v4(), Ask::Pull(0, 10));
    f.receiver.control(f.upstream.peer, f.upstream.control_token, file).await;
    f.ask(&f.watch, Uuid::new_v4(), Ask::Pull(0, 10)).await;
    f.ask(&f.watch, Uuid::new_v4(), Ask::Pull(10, 10)).await;

    // A second downstream still wants the next range from the same upstream.
    let other = Uuid::new_v4();
    let link = DataLink::new(Uuid::new_v4(), mpsc::channel(1).0);
    let token = Uuid::new_v4();
    link.bind(Lane::Control, token, f.channel.clone()).set(true);
    f.delivery.attach(other, link.senders()).await;
    f.pairs.push(pair(other, &f.watch_plan.room_id));
    f.watch_plan.downstream.push(other);
    f.delivery.update(vec![], vec![], &f.pairs).await;
    let shared = control(&f.watch, Uuid::new_v4(), Ask::Pull(10, 10));
    f.receiver.control(other, token, shared).await;

    // Admitting both together discovers the lost file supplier first. It was
    // the only consumer of the watch range still waiting in this batch.
    f.consumer.bulk_ready.set(false);
    f.settle().await;
    f.settle().await;
    let kept = f.upstream.control.try_recv()?;
    ensure!(matches!(decode_control(&kept.bytes), Ok(ControlFrame::Watch(
        ByteControl::Pull { offset: 10, .. }))));
    ensure!(f.upstream.control.try_recv().is_err(), "unexpected upstream control");
    ensure!(f.consumer.control.try_recv().is_err());
    link.close().await;
    f.close().await
}
