//! Carries out the Core byte-delivery engine's effects for one session: sends on the
//! pairs' lanes, and reads of the media a page of this App supplies. The engine admits
//! and bounds. Of a plan this actor keeps only which reader an origin read uses. It
//! holds no file and has no sink.
use crate::data::{Lane, Message, MessageScope, Senders, WriteFailure};
use piik_core::{
    byte_delivery::{control_queue_frames, encode_control, ByteControl, ByteDelivery, ByteEffect, ByteKey, BytePlan, ByteScope, ControlFrame},
    file_room::FilePlan,
    wire::{PairInfo, WatchBytePlan},
};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    future::Future,
    pin::Pin,
    sync::Arc,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::{AbortHandle, JoinHandle, JoinSet},
};
use uuid::Uuid;

pub use piik_core::byte_delivery::ByteReply as ReadResult;
/// One source lease resolves opaque resources. Dropping a read future cancels it.
pub trait Reader: Send + Sync {
    fn read(
        &self,
        resource_id: Uuid,
        offset: u64,
        length: Option<usize>,
    ) -> Pin<Box<dyn Future<Output = anyhow::Result<ReadResult>> + Send + '_>>;
}

/// Senders wait for a place, so this bounds what stands before the actor and nothing
/// that delivery may hold.
const INPUT_QUEUE: usize = 128;

enum Input {
    Update(
        Vec<FilePlan>,
        Vec<WatchBytePlan>,
        Vec<(Uuid, Vec<String>)>,
        oneshot::Sender<()>,
    ),
    Register(Uuid, Arc<dyn Reader>, oneshot::Sender<()>),
    Revoke(Uuid),
    Attach(Uuid, Senders),
    Detach(Uuid),
    Lost(Uuid),
    Opened(Uuid),
    Closed(Uuid, Lane, Uuid, oneshot::Sender<()>),
    WriteFailed {
        peer: Uuid,
        lane: Lane,
        token: Uuid,
        key: ByteKey,
        request_id: Uuid,
    },
    Control(Uuid, Uuid, ControlFrame),
    Chunk(Uuid, Uuid, Vec<u8>),
    Read(Uuid, Option<ReadResult>),
}
#[derive(Clone)]
pub(crate) struct Receiver {
    input: mpsc::Sender<Input>,
}
impl Receiver {
    pub async fn register(&self, resource: Uuid, reader: Arc<dyn Reader>) -> anyhow::Result<()> {
        let (done, completed) = oneshot::channel();
        self.input
            .send(Input::Register(resource, reader, done))
            .await?;
        Ok(completed.await?)
    }
    pub async fn revoke(&self, resource: Uuid) -> anyhow::Result<()> {
        self.input.send(Input::Revoke(resource)).await?;
        Ok(())
    }
    pub async fn control(&self, peer: Uuid, token: Uuid, control: ControlFrame) {
        let _ = self.input.send(Input::Control(peer, token, control)).await;
    }
    pub async fn chunk(&self, peer: Uuid, token: Uuid, bytes: &[u8]) {
        let _ = self
            .input
            .send(Input::Chunk(peer, token, bytes.to_vec()))
            .await;
    }
    /// A control or bulk lane to the peer opened.
    pub async fn opened(&self, peer: Uuid) {
        let _ = self.input.send(Input::Opened(peer)).await;
    }
    /// A control or bulk lane to the peer closed.
    pub async fn closed(&self, peer: Uuid, lane: Lane, token: Uuid) {
        // The peer task can bind a successor as soon as this returns.
        let (done, completed) = oneshot::channel();
        if self.input.send(Input::Closed(peer, lane, token, done)).await.is_ok() {
            let _ = completed.await;
        }
    }
    pub async fn write_failed(&self, peer: Uuid, lane: Lane, token: Uuid, key: ByteKey, request_id: Uuid) {
        let _ = self.input.send(Input::WriteFailed { peer, lane, token, key, request_id }).await;
    }
}
// Disconnect and actor exit retire the same readers. Neither stops the other owner.
#[derive(Clone)]
pub(crate) struct ReaderRetirement(watch::Sender<bool>);

impl ReaderRetirement {
    pub(crate) fn subscribe(&self) -> watch::Receiver<bool> {
        self.0.subscribe()
    }

    pub(crate) fn retire(&self) {
        self.0.send_if_modified(|done| !std::mem::replace(done, true));
    }
}

// DataLink writers outlive the actor. Retire even the active write on unwind.
struct ActorState {
    links: BTreeMap<Uuid, Senders>,
    retired: ReaderRetirement,
}

impl Drop for ActorState {
    fn drop(&mut self) {
        for link in self.links.values() {
            link.bulk.drop_frames(|_, _| true);
        }
        self.retired.retire();
    }
}

pub(crate) struct Delivery {
    pub(crate) retired: ReaderRetirement,
    input: mpsc::Sender<Input>,
    cancel: watch::Sender<bool>,
    task: JoinHandle<()>,
}

/// The key and request of a pull: the one control whose failed send the engine hears of.
fn pull(control: &ControlFrame) -> Option<(ByteKey, Uuid)> {
    match control {
        ControlFrame::File(ByteControl::Pull {
            key, request_id, ..
        }) => Some((key.clone().into(), *request_id)),
        ControlFrame::Watch(ByteControl::Pull {
            key, request_id, ..
        }) => Some((key.clone().into(), *request_id)),
        _ => None,
    }
}

// A send can observe the closed bulk lane before its close event reaches the actor.
fn lane_lost(core: &mut ByteDelivery, peer: Uuid, link: Option<&Senders>) -> Vec<ByteEffect> {
    if link.is_some_and(Senders::accepts_control) {
        core.bulk_lost(peer)
    } else {
        core.peer_lost(peer)
    }
}

fn cancel_id(control: &ControlFrame) -> Option<Uuid> {
    match control {
        ControlFrame::File(ByteControl::Cancel { request_id, .. })
        | ControlFrame::Watch(ByteControl::Cancel { request_id, .. }) => Some(*request_id),
        _ => None,
    }
}

// The engine has already assigned every pull in this batch. Retire those that
// never reached the writer without spending the slots reserved for real cancels.
fn lost_during_send(
    core: &mut ByteDelivery,
    peer: Uuid,
    link: Option<&Senders>,
    effects: &mut VecDeque<ByteEffect>,
    rejected: Option<Uuid>,
) {
    // Losing a downstream can also cancel its last demand on another upstream.
    let lost = lane_lost(core, peer, link);
    let withdrawn: BTreeSet<_> = lost.iter().filter_map(|effect| match effect {
        ByteEffect::SendControl { peer, control } => cancel_id(control).map(|id| (*peer, id)),
        _ => None,
    }).collect();
    let mut unsent = BTreeSet::from_iter(rejected.map(|id| (peer, id)));
    effects.retain(|effect| {
        if let ByteEffect::SendControl { peer: to, control } = effect {
            if let Some((_, id)) = pull(control) {
                if *to == peer || withdrawn.contains(&(*to, id)) {
                    unsent.insert((*to, id));
                    return false;
                }
            }
        }
        true
    });
    effects.extend(lost.into_iter().filter(|effect| {
        !matches!(effect, ByteEffect::SendControl { peer: to, control }
            if cancel_id(control).is_some_and(|id| unsent.contains(&(*to, id))))
    }));
}

// Retiring an active write wakes its writer. Remove all its withdrawn siblings
// under the same queue lock before the writer can take another frame.
fn retire_scopes(effects: &mut Vec<ByteEffect>, mut retire: impl FnMut(Uuid, &BTreeSet<ByteScope>)) {
    let mut dropped = BTreeMap::<Uuid, BTreeSet<ByteScope>>::new();
    for effect in effects.extract_if(.., |e| matches!(e, ByteEffect::DropScope { .. })) {
        if let ByteEffect::DropScope { peer, scope } = effect {
            dropped.entry(peer).or_default().insert(scope);
        }
    }
    for (peer, scopes) in dropped {
        retire(peer, &scopes);
    }
}

impl Delivery {
    pub fn new(session: Uuid) -> Self {
        let (input, mut messages) = mpsc::channel(INPUT_QUEUE);
        let (cancel, mut cancelled) = watch::channel(false);
        let retired = ReaderRetirement(watch::channel(false).0);
        let mut state = ActorState { links: BTreeMap::new(), retired: retired.clone() };
        let task = tokio::spawn(async move {
            let mut core = ByteDelivery::new();
            let links = &mut state.links;
            let mut readers: BTreeMap<Uuid, Arc<dyn Reader>> = BTreeMap::new();
            // The reader of each scope whose origin is a page of this session.
            let mut origins: BTreeMap<ByteScope, Uuid> = BTreeMap::new();
            // Origin reads in flight, each with its reader.
            let mut reads: BTreeMap<Uuid, (Uuid, AbortHandle)> = BTreeMap::new();
            let mut tasks = JoinSet::new();
            loop {
                let message = tokio::select! {
                    _ = cancelled.changed() => break,
                    message = messages.recv() => match message { Some(message) => message, None => break },
                    Some(done) = tasks.join_next_with_id(), if !tasks.is_empty() => {
                        let (task, request, reply) = match done {
                            Ok((task, (request, reply))) => (task, request, reply),
                            Err(error) => {
                                let task = error.id();
                                let Some((request, resource)) = reads.iter().find_map(|(&id, (resource, handle))|
                                    (handle.id() == task).then_some((id, *resource))) else { continue };
                                log::warn!("Native origin read task failed: session={session} sourceRead={request} source={resource}: {error}");
                                (task, request, None)
                            }
                        };
                        // A cancelled read can finish after a replacement was admitted.
                        if reads.get(&request).is_none_or(|(_, handle)| handle.id() != task) { continue; }
                        Input::Read(request, reply)
                    }
                };
                let current = |peer: Uuid, lane: Lane, token: Uuid, open: bool| {
                    links
                        .get(&peer)
                        .is_some_and(|link| link.current(lane, token, open))
                };
                let mut completed = None;
                let effects = match message {
                    Input::Update(files, watches, peers, done) => {
                        origins = watches
                            .iter()
                            .filter(|plan| plan.source.session_id == session)
                            .map(|plan| {
                                let scope = ByteScope::Watch {
                                    room_id: plan.room_id.clone(),
                                    activity_id: plan.activity_id,
                                };
                                (scope, plan.source.resource_id)
                            })
                            .collect();
                        let files = files.iter().map(|plan| BytePlan::file(plan, session));
                        let watches = watches.iter().map(|plan| BytePlan::watch(plan, session));
                        let mut effects = core.update(files.chain(watches).collect(), peers);
                        retire_scopes(&mut effects, |peer, scopes| {
                            if let Some(link) = links.get(&peer) {
                                link.bulk.drop_frames(|key, _| scopes.contains(&key.scope()));
                            }
                        });
                        completed = Some(done);
                        effects
                    }
                    Input::Register(resource, reader, done) => {
                        readers.insert(resource, reader);
                        let _ = done.send(());
                        vec![]
                    }
                    // The page withdrew its media before the room's plan says so: nothing
                    // more of it is read or leaves.
                    Input::Revoke(resource) => {
                        readers.remove(&resource);
                        if origins.values().any(|reader| *reader == resource) {
                            for link in links.values() {
                                link.bulk.drop_frames(|queued, _| origins.get(&queued.scope()) == Some(&resource));
                            }
                        }
                        let mut effects = vec![];
                        reads.retain(|request_id, (reader, task)| {
                            if *reader == resource {
                                task.abort();
                                effects.extend(core.read_failed(*request_id, "source_failed"));
                            }
                            *reader != resource
                        });
                        effects
                    }
                    Input::Attach(peer, senders) => {
                        links.insert(peer, senders);
                        vec![]
                    }
                    Input::Detach(peer) => {
                        links.remove(&peer);
                        core.peer_lost(peer)
                    }
                    Input::Lost(peer) => core.peer_lost(peer),
                    // A retired channel cannot speak for the lane that replaced it.
                    Input::Closed(peer, lane, token, done) if current(peer, lane, token, false) => {
                        completed = Some(done);
                        let link = &links[&peer];
                        link.bulk.drop_frames(|_, _| true);
                        lane_lost(&mut core, peer, Some(link))
                    }
                    Input::WriteFailed { peer, lane, token, key, request_id }
                        if current(peer, lane, token, true) =>
                    {
                        core.send_failed(peer, &key, request_id, "source_failed")
                    }
                    Input::Opened(peer) if links.get(&peer).is_some_and(Senders::open) => {
                        core.peer_ready(peer)
                    }
                    Input::Control(peer, token, control)
                        if current(peer, Lane::Control, token, true) =>
                    {
                        core.control(peer, control)
                    }
                    // A malformed frame is dropped, and its sender's read waits.
                    Input::Chunk(peer, token, bytes) if current(peer, Lane::Bulk, token, true) => {
                        core.chunk(peer, &bytes).unwrap_or_default()
                    }
                    Input::Closed(..)
                    | Input::WriteFailed { .. }
                    | Input::Opened(_)
                    | Input::Control(..)
                    | Input::Chunk(..) => {
                        vec![]
                    }
                    Input::Read(request_id, result) => {
                        reads.remove(&request_id);
                        match result {
                            Some(reply) => core.read_result(request_id, reply),
                            None => core.read_failed(request_id, "source_failed"),
                        }
                    }
                };
                let mut effects: VecDeque<_> = effects.into();
                while let Some(effect) = effects.pop_front() {
                    // A lane that is still opening queues what it is given. A peer with a
                    // closed lane is reported lost, and `peer_ready` brings it back.
                    let standing = |peer: Uuid| links.get(&peer).filter(|link| !link.closed());
                    match effect {
                        ByteEffect::SendControl { peer, control } => {
                            let pull = pull(&control);
                            let cancel = cancel_id(&control).is_some();
                            let link = links.get(&peer).filter(|link| {
                                !link.closed() || cancel && link.accepts_control()
                            });
                            let sent = link.zip(encode_control(&control).ok()).is_some_and(
                                |(link, bytes)| {
                                    let queued = link.control.max_capacity() - link.control.capacity();
                                    if queued >= control_queue_frames(cancel) {
                                        return false;
                                    }
                                    let message = Message {
                                        bytes,
                                        scope: MessageScope::Bytes(None),
                                        report_failure: pull.clone().map(|(key, request_id)| WriteFailure::Request { key, request_id }),
                                    };
                                    link.control.try_send(message).is_ok()
                                },
                            );
                            match (pull, link) {
                                (Some((_, id)), None) => {
                                    lost_during_send(&mut core, peer, links.get(&peer), &mut effects, Some(id));
                                }
                                (Some((key, request_id)), Some(_)) if !sent => {
                                    effects.extend(core.send_failed(peer, &key, request_id, "busy"))
                                }
                                _ => {}
                            }
                        }
                        ByteEffect::SendReply { peer, key, request_id, frames } => {
                            if standing(peer).is_none_or(|link| link.bulk.send(key, request_id, frames).is_err()) {
                                lost_during_send(&mut core, peer, links.get(&peer), &mut effects, None);
                            }
                        }
                        ByteEffect::DropScope { peer, scope } => {
                            if let Some(link) = links.get(&peer) {
                                link.bulk.drop_frames(|queued, _| queued.scope() == scope);
                            }
                        }
                        ByteEffect::DropRequest { peer, request_id } => {
                            if let Some(link) = links.get(&peer) {
                                link.bulk.drop_frames(|_, queued| queued == request_id);
                            }
                        }
                        ByteEffect::Read {
                            key,
                            request_id,
                            offset,
                            length,
                        } => {
                            let reader = origins.get(&key.scope()).and_then(|resource| {
                                Some((*resource, readers.get(resource)?.clone()))
                            });
                            match (key, reader) {
                                (ByteKey::Watch(key), Some((resource, reader))) => {
                                    let task = tasks.spawn(async move {
                                        let reply = reader.read(key.resource_id, offset, length).await.map_err(|error| {
                                            log::warn!("Native origin read failed: session={session} sourceRead={request_id} source={resource} resource={} offset={offset} length={length:?}: {error:#}", key.resource_id);
                                            error
                                        }).ok();
                                        (request_id, reply)
                                    });
                                    reads.insert(request_id, (resource, task));
                                }
                                (ByteKey::Watch(_), None) => {
                                    effects.extend(core.read_failed(request_id, "source_failed"))
                                }
                                // Native holds no file.
                                (ByteKey::File(_), _) => {
                                    effects.extend(core.read_failed(request_id, "unavailable"))
                                }
                            }
                        }
                        ByteEffect::CancelRead { request_id } => {
                            if let Some((_, task)) = reads.remove(&request_id) {
                                task.abort();
                            }
                        }
                        // Native starts no download and no read of its own.
                        ByteEffect::Received { .. }
                        | ByteEffect::Failed { .. }
                        | ByteEffect::Write { .. }
                        | ByteEffect::Complete { .. }
                        | ByteEffect::DownloadFailed { .. } => {}
                    }
                }
                if let Some(done) = completed {
                    let _ = done.send(());
                }
            }
            tasks.shutdown().await;
        });
        Self {
            input,
            retired,
            cancel,
            task,
        }
    }
    pub fn stopped(&self) -> bool {
        self.input.is_closed()
    }
    pub fn receiver(&self) -> Receiver {
        Receiver {
            input: self.input.clone(),
        }
    }
    /// One snapshot's plans of both kinds, and the rooms each pair is granted.
    pub async fn update(
        &self,
        files: Vec<FilePlan>,
        watches: Vec<WatchBytePlan>,
        pairs: &[PairInfo],
    ) {
        let (done, completed) = oneshot::channel();
        let peers = pairs
            .iter()
            .map(|pair| (pair.peer_id, pair.rooms.clone()))
            .collect();
        if self
            .input
            .send(Input::Update(files, watches, peers, done))
            .await
            .is_ok()
        {
            let _ = completed.await;
        }
    }
    pub async fn attach(&self, peer: Uuid, senders: Senders) {
        let _ = self.input.send(Input::Attach(peer, senders)).await;
    }
    /// The pair's lanes were taken down without a close from their channels.
    pub async fn lost(&self, peer: Uuid) {
        let _ = self.input.send(Input::Lost(peer)).await;
    }
    pub async fn detach(&self, peer: Uuid) {
        let _ = self.input.send(Input::Detach(peer)).await;
    }
    #[cfg(test)]
    pub(crate) async fn hold_queue_capacity(&self) -> impl Drop + 'static {
        let mut permits = Vec::new();
        for _ in 0..self.input.max_capacity() {
            permits.push(self.input.clone().reserve_owned().await.unwrap());
        }
        permits
    }
    pub async fn close(self) {
        let _ = self.cancel.send(true);
        if let Err(error) = self.task.await {
            if !error.is_cancelled() {
                log::error!(target: "piik.app", "Native byte delivery task panicked: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn one_projection_retires_sibling_rooms_before_the_writer_can_resume() {
        use piik_core::{byte_delivery::{ByteReply, ReplyFrames, FRAME_BYTES}, file_room::FileKey};

        let peer = Uuid::new_v4();
        let file = |room: &str, seq| ByteKey::File(FileKey {
            room_id: room.into(), message_seq: seq, attachment_id: Uuid::new_v4(),
        });
        let a = file("a", 1);
        let b = file("b", 1);
        let kept = file("b", 2);
        let (bulk, mut queue) = crate::data::bulk_queue();
        let enqueue = |key: &ByteKey, byte, accepted| {
            let id = Uuid::new_v4();
            let reply = Arc::new(ByteReply { bytes: vec![byte; FRAME_BYTES * 2], ..Default::default() });
            let weak = Arc::downgrade(&reply);
            let frames = ReplyFrames::new(id, 0, reply).unwrap();
            assert_eq!(bulk.send(key.clone(), id, frames).is_ok(), accepted);
            weak
        };
        let active = enqueue(&a, 1, true);
        let writing = queue.recv().await.unwrap();
        let sibling = enqueue(&b, 2, true);
        let retained = enqueue(&kept, 3, true);
        let mut effects = vec![
            ByteEffect::DropScope { peer, scope: a.scope() },
            ByteEffect::DropScope { peer, scope: b.scope() },
        ];
        retire_scopes(&mut effects, |target, scopes| {
            assert_eq!(target, peer);
            bulk.drop_frames(|key, _| scopes.contains(&key.scope()));
            // The writer may run immediately after the queue lock is released.
            assert!(!writing.scope.allowed());
            assert_eq!(bulk.queued(), 1);
            assert!(active.upgrade().is_none() && sibling.upgrade().is_none());
        });
        assert!(effects.is_empty());
        let replacement = enqueue(&a, 4, true);
        for byte in [3, 4] {
            let next = queue.recv().await.unwrap();
            assert_eq!(next.bytes.last(), Some(&byte));
            assert!(next.scope.allowed());
        }
        drop(queue);
        assert!(retained.upgrade().is_none() && replacement.upgrade().is_none());
        assert!(enqueue(&b, 5, false).upgrade().is_none());
    }

    struct Unused;
    impl Reader for Unused {
        fn read(
            &self,
            _: Uuid,
            _: u64,
            _: Option<usize>,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<ReadResult>> + Send + '_>> {
            Box::pin(async { anyhow::bail!("unexpected_read") })
        }
    }
    #[tokio::test]
    async fn source_registration_outlives_remote_demand_and_retires_only_on_revoke() {
        let session = Uuid::new_v4();
        let resource = Uuid::new_v4();
        let delivery = Delivery::new(session);
        let reader = Arc::new(Unused);
        let lifetime = Arc::downgrade(&reader);
        delivery
            .receiver()
            .register(resource, reader.clone())
            .await
            .unwrap();
        drop(reader);
        let plan = WatchBytePlan {
            room_id: "owned".into(),
            activity_id: Uuid::new_v4(),
            source: piik_core::wire::WatchByteSource {
                session_id: session,
                resource_id: resource,
                format: piik_core::wire::WatchFormat::File,
            },
            upstream: None,
            downstream: vec![],
            receiving: false,
        };
        delivery.update(vec![], vec![plan.clone()], &[]).await;
        delivery.update(vec![], vec![], &[]).await;
        assert!(lifetime.upgrade().is_some());
        delivery.update(vec![], vec![plan], &[]).await;
        assert!(lifetime.upgrade().is_some());
        delivery.receiver().revoke(resource).await.unwrap();
        delivery.update(vec![], vec![], &[]).await;
        assert!(lifetime.upgrade().is_none());
        delivery.close().await;
    }

    impl Delivery {
        pub(crate) async fn simulate_actor_failure(&self) {
            let rx = self.receiver();
            let resource = Uuid::new_v4();
            rx.register(resource, Arc::new(PanicOnDrop("test actor failure".into()))).await.unwrap();
            rx.revoke(resource).await.unwrap();
            self.input.closed().await;
            let mut retirement = self.retired.subscribe();
            drop(retirement.wait_for(|done| *done).await.unwrap());
            assert!(rx.revoke(resource).await.is_err());
        }
    }

    struct PanicOnDrop(String);
    impl Drop for PanicOnDrop {
        fn drop(&mut self) {
            panic!("{}", self.0);
        }
    }
    impl Reader for PanicOnDrop {
        fn read(
            &self,
            _: Uuid,
            _: u64,
            _: Option<usize>,
        ) -> Pin<Box<dyn Future<Output = anyhow::Result<ReadResult>> + Send + '_>> {
            Box::pin(async { anyhow::bail!("unexpected_read") })
        }
    }

    #[tokio::test]
    async fn actor_panic_is_observed_and_logged_instead_of_silently_swallowed() {
        use std::io::Read;

        let _ = crate::diagnostics::install();
        let session = Uuid::new_v4();
        let resource = Uuid::new_v4();
        let payload = format!("simulated_delivery_panic_{session}");
        let delivery = Delivery::new(session);
        let receiver = delivery.receiver();
        let reader: Arc<dyn Reader> = Arc::new(PanicOnDrop(payload.clone()));
        receiver.register(resource, reader).await.unwrap();

        // Revoking the sole registered reference drops PanicOnDrop inside the actor task.
        receiver.revoke(resource).await.unwrap();
        // Waiting callers observe the stopped actor once the queued revoke panics.
        assert!(receiver.register(Uuid::new_v4(), Arc::new(Unused)).await.is_err());
        assert!(delivery.stopped());
        let mut retirement = delivery.retired.subscribe();
        drop(retirement.wait_for(|done| *done).await.unwrap());
        assert!(receiver.revoke(resource).await.is_err());
        delivery.close().await;

        let mut archive = Vec::new();
        crate::diagnostics::snapshot()
            .write_archive(
                &mut archive,
                "test",
                "revision",
                "fixture",
                crate::diagnostics::ExportOptions::default(),
            )
            .unwrap();
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(archive)).unwrap();
        let mut events = String::new();
        zip.by_name("events.ndjson")
            .unwrap()
            .read_to_string(&mut events)
            .unwrap();
        assert!(
            events
                .lines()
                .any(|line| line.contains("Native byte delivery task panicked:")
                    && line.contains(&payload)),
            "expected close() to log JoinError panic payload {payload} in:\n{events}"
        );
    }
}
