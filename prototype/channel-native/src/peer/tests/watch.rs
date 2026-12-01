use super::*;
use crate::{
    byte_delivery::{ReadResult, Reader, Receiver},
    data::{bulk_queue, BulkSender, DataLink, Incoming, Lane, Message, Ready},
};
use piik_channel_core::{
    attachment::AttachmentDescriptor,
    byte_delivery::{
        ByteControl, ByteDelivery, ByteEffect, ByteKey, BytePlan, ByteReply, RANGE_BYTES,
        RANGE_FRAMES,
    },
    conversation::{decode_control, ControlFrame},
    file_room::{FileKey, FilePlan},
    wire::{WatchBytePlan, WatchByteSource, WatchFormat, WatchKey},
};
use std::{future::Future, pin::Pin, sync::atomic::AtomicUsize};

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
        length: u32,
    ) -> Pin<Box<dyn Future<Output = Result<ReadResult>> + Send + '_>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if offset == 99 {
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
            Ok(ReadResult {
                bytes: (0..length)
                    .map(|n| ((offset + n as u64) % 251) as u8)
                    .collect(),
                media_type: Some("video/mp4".into()),
                total_size: Some(1_000_000),
                eof: false,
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
                length,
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
async fn watch_reader_transfers_ranges_and_cancels_on_authority_retirement() -> Result<()> {
    use support::{endpoint, open};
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
            if let Event::Channel(_, channel) = event {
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
    link.bind(Lane::Control, token, control_lane).set(true);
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
    for effect in consumer.read(watch_key.clone(), request, 37, RANGE_BYTES) {
        if let ByteEffect::SendControl { control, .. } = effect {
            receiver.control(peer, token, control).await;
        }
    }
    // The same Pull survives the source snapshot arriving later; the consumer
    // receives no second snapshot and never resubmits it.
    delivery.update(vec![], vec![], &pairs).await;
    ensure!(calls.load(Ordering::SeqCst) == 0);
    delivery.update(vec![], vec![plan.clone()], &pairs).await;
    let bytes = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(ChannelEvent::Message(bytes)) = remote_bulk.poll().await {
                for effect in consumer
                    .chunk(session, bytes.as_slice())
                    .map_err(anyhow::Error::msg)?
                {
                    if let ByteEffect::Received { result, .. } = effect {
                        return Ok::<_, anyhow::Error>(result.bytes);
                    }
                }
            }
        }
    })
    .await
    .context("range delivery")??;
    ensure!(
        bytes
            == (0..RANGE_BYTES)
                .map(|n| ((37 + n) % 251) as u8)
                .collect::<Vec<_>>()
    );
    // One place short of a whole reply: the request is reported busy once, and none
    // of its frames stays queued. Observe both bounded application queues in place
    // of their physical writers.
    let mut senders = link.senders();
    let (bulk_tx, _chunks) = bulk_queue(RANGE_FRAMES - 1);
    let (control_tx, mut errors) = mpsc::channel(2);
    senders.bulk = bulk_tx.clone();
    senders.control = control_tx;
    delivery.attach(peer, senders).await;
    let request = Uuid::new_v4();
    for effect in consumer.read(watch_key.clone(), request, 0, RANGE_BYTES) {
        if let ByteEffect::SendControl { control, .. } = effect {
            receiver.control(peer, token, control).await;
        }
    }
    let terminal = within("range error", errors.recv()).await?;
    ensure!(bulk_tx.queued() == 0, "frames of a refused reply stayed queued");
    let terminal_effects = consumer.control(
        session,
        decode_control(&terminal.bytes).map_err(anyhow::Error::msg)?,
    );
    ensure!(
        terminal_effects
            .iter()
            .filter(|effect| matches!(effect,
            ByteEffect::Failed { request_id, code } if *request_id == request && code == "busy"))
            .count()
            == 1
    );
    delivery.update(vec![], vec![plan.clone()], &pairs).await;
    ensure!(errors.try_recv().is_err());
    delivery.attach(peer, link.senders()).await;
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
        for effect in consumer.read(ByteKey::Watch(key), request, 99, 1024) {
            if let ByteEffect::SendControl { control, .. } = effect {
                receiver.control(peer, token, control).await;
            }
        }
    }
    tokio::time::timeout(Duration::from_secs(3), entered.notified())
        .await
        .context("A read start")?;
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
                                ensure!(request_id == surviving && result.bytes == (0..1024).map(|n| ((99+n)%251) as u8).collect::<Vec<_>>());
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
    let (bulk, mut frames) = bulk_queue(1);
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
            .control(peer, token, control(&watch_key, request, Ask::Pull(99, 1024)))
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
    async fn new(upstream_controls: usize, consumer_frames: usize) -> Result<Self> {
        use support::{endpoint, open};
        let runtime = transport::Runtime::new(None);
        let (left, _left_events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (right, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        // A binding needs a channel. Nothing is written to it: the queues stand in.
        let (channel, _) = open(&left, &right, &mut events).await?;
        let session = Uuid::new_v4();
        let delivery = Delivery::new(session);
        let lanes = async |controls: usize, frames: usize| {
            let peer = Uuid::new_v4();
            let link = DataLink::new(Uuid::new_v4(), mpsc::channel(1).0);
            let (control_token, bulk_token) = (Uuid::new_v4(), Uuid::new_v4());
            link.bind(Lane::Control, control_token, channel.clone())
                .set(true);
            let bulk_ready = link.bind(Lane::Bulk, bulk_token, channel.clone());
            bulk_ready.set(true);
            let mut senders = link.senders();
            let (control_tx, control) = mpsc::channel(controls);
            let (queue, bulk) = bulk_queue(frames);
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
        let upstream = lanes(upstream_controls, 1).await;
        let consumer = lanes(8, consumer_frames).await;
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
                bytes: vec![7; length],
                ..Default::default()
            };
            for effect in self.origin.read_result(request_id, reply) {
                let ByteEffect::SendChunk { frame, .. } = effect else {
                    anyhow::bail!("the origin did not reply");
                };
                self.receiver
                    .chunk(self.upstream.peer, self.upstream.bulk_token, &frame)
                    .await;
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
    let mut relayed = Relayed::new(8, 8).await?;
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
    // A reply's last frame finds the consumer's queue full, behind another request's frame.
    let mut relayed = Relayed::new(1, RANGE_FRAMES).await?;
    let watch = relayed.watch.clone();
    let (small, large) = (Uuid::new_v4(), Uuid::new_v4());
    relayed.ask(&watch, small, Ask::Pull(0, 10)).await;
    relayed.serve().await?;
    relayed
        .ask(&watch, large, Ask::Pull(RANGE_BYTES as u64, RANGE_BYTES))
        .await;
    relayed.serve().await?;
    let refused = within("busy reply", relayed.consumer.control.recv()).await?;
    ensure!(error(&refused.bytes)? == (large, "busy".into()));
    relayed.settle().await;
    ensure!(relayed.consumer.control.try_recv().is_err());
    ensure!(relayed.consumer.queue.queued() == 1);
    let kept = within("the other request's frame", relayed.consumer.bulk.recv()).await?;
    ensure!(request_of(&kept.bytes)? == small);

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
    let mut relayed = Relayed::new(8, 8).await?;
    let file = relayed.file.clone();
    let request = Uuid::new_v4();
    relayed.ask(&file, request, Ask::Pull(0, 10)).await;
    within("first pull", relayed.upstream.control.recv()).await?;

    // The upstream's bulk lane closes before it answers. The read waits: nothing is
    // sent to either peer, and a plan does not bring the upstream back.
    relayed.upstream.bulk_ready.set(false);
    relayed
        .receiver
        .closed(relayed.upstream.peer, Lane::Bulk, relayed.upstream.bulk_token)
        .await;
    relayed.settle().await;
    ensure!(relayed.upstream.control.try_recv().is_err());
    ensure!(relayed.consumer.control.try_recv().is_err());

    // The lane opens again: the read is pulled again and answered.
    relayed.upstream.bulk_token = Uuid::new_v4();
    relayed.upstream.bulk_ready = relayed.upstream.link.bind(
        Lane::Bulk,
        relayed.upstream.bulk_token,
        relayed.channel.clone(),
    );
    relayed.upstream.bulk_ready.set(true);
    relayed.receiver.opened(relayed.upstream.peer).await;
    relayed.serve().await?;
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
