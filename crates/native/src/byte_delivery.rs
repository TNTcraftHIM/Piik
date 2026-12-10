//! Carries out the Core byte-delivery engine's effects for one session: sends on the
//! pairs' lanes, and reads of the media a page of this App supplies. The engine admits
//! and bounds. Of a plan this actor keeps only which reader an origin read uses. It
//! holds no file and has no sink.
use crate::data::{Lane, Message, MessageScope, Senders, WriteFailure};
use piik_core::{
    byte_delivery::{encode_control, ByteControl, ByteDelivery, ByteEffect, ByteKey, BytePlan, ByteScope, ControlFrame},
    file_room::FilePlan,
    wire::{PairInfo, WatchBytePlan},
};
use std::{
    collections::{BTreeMap, VecDeque},
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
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
    Closed(Uuid, Lane, Uuid),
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
struct ActorState {
    session: Uuid,
    exit: watch::Receiver<Option<String>>,
    closed_warned: AtomicBool,
}
impl ActorState {
    fn warn_closed(&self, operation: &'static str) {
        let Some(reason) = self.exit.borrow().clone() else {
            return;
        };
        if !self.closed_warned.swap(true, Ordering::Relaxed) {
            log::warn!(
                target: "piik.app",
                "Native byte delivery actor stopped before {operation}: session={} ({reason})",
                self.session
            );
        }
    }
}

struct ExitGuard {
    session: Uuid,
    exit: watch::Sender<Option<String>>,
    expected: bool,
}
impl Drop for ExitGuard {
    fn drop(&mut self) {
        if self.expected {
            return;
        }
        let reason = if std::thread::panicking() {
            log::error!(
                target: "piik.app",
                "Native byte delivery task panicked unexpectedly: session={}",
                self.session
            );
            "panicked"
        } else {
            log::error!(
                target: "piik.app",
                "Native byte delivery task exited unexpectedly: session={}",
                self.session
            );
            "exited unexpectedly"
        };
        self.exit.send_replace(Some(reason.to_owned()));
    }
}

#[derive(Clone)]
pub(crate) struct Receiver {
    input: mpsc::Sender<Input>,
    state: Arc<ActorState>,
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
        if self.input.send(Input::Control(peer, token, control)).await.is_err() {
            self.state.warn_closed("control");
        }
    }
    pub async fn chunk(&self, peer: Uuid, token: Uuid, bytes: &[u8]) {
        if self
            .input
            .send(Input::Chunk(peer, token, bytes.to_vec()))
            .await
            .is_err()
        {
            self.state.warn_closed("chunk");
        }
    }
    /// A control or bulk lane to the peer opened.
    pub async fn opened(&self, peer: Uuid) {
        if self.input.send(Input::Opened(peer)).await.is_err() {
            self.state.warn_closed("opened");
        }
    }
    /// A control or bulk lane to the peer closed.
    pub async fn closed(&self, peer: Uuid, lane: Lane, token: Uuid) {
        if self.input.send(Input::Closed(peer, lane, token)).await.is_err() {
            self.state.warn_closed("closed");
        }
    }
    pub async fn write_failed(&self, peer: Uuid, lane: Lane, token: Uuid, key: ByteKey, request_id: Uuid) {
        if self
            .input
            .send(Input::WriteFailed { peer, lane, token, key, request_id })
            .await
            .is_err()
        {
            self.state.warn_closed("write_failed");
        }
    }
}
pub(crate) struct Delivery {
    input: mpsc::Sender<Input>,
    cancel: watch::Sender<bool>,
    state: Arc<ActorState>,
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

impl Delivery {
    pub fn new(session: Uuid) -> Self {
        let (input, messages) = mpsc::channel(INPUT_QUEUE);
        let (cancel, mut cancelled) = watch::channel(false);
        let (exit_tx, exit_rx) = watch::channel(None);
        let state = Arc::new(ActorState {
            session,
            exit: exit_rx,
            closed_warned: AtomicBool::new(false),
        });
        let task = tokio::spawn(async move {
            // Keep `messages` declared before `guard` so `guard` drops first on panic/abort
            // and publishes the exit reason before senders observe the closed channel.
            let mut messages = messages;
            let mut guard = ExitGuard {
                session,
                exit: exit_tx,
                expected: false,
            };
            let mut core = ByteDelivery::new();
            let mut links: BTreeMap<Uuid, Senders> = BTreeMap::new();
            let mut readers: BTreeMap<Uuid, Arc<dyn Reader>> = BTreeMap::new();
            // The reader of each scope whose origin is a page of this session.
            let mut origins: BTreeMap<ByteScope, Uuid> = BTreeMap::new();
            // Origin reads in flight, each with its reader.
            let mut reads: BTreeMap<Uuid, (Uuid, AbortHandle)> = BTreeMap::new();
            let mut tasks = JoinSet::new();
            let mut graceful = false;
            loop {
                let message = tokio::select! {
                    _ = cancelled.changed() => {
                        graceful = true;
                        break;
                    }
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
                        let effects = core.update(files.chain(watches).collect(), peers);
                        let _ = done.send(());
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
                        for scope in origins
                            .iter()
                            .filter(|(_, reader)| **reader == resource)
                            .map(|(scope, _)| scope)
                        {
                            for link in links.values() {
                                link.bulk.drop_frames(|queued, _| queued.scope() == *scope);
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
                    Input::Closed(peer, lane, token) if current(peer, lane, token, false) => {
                        core.peer_lost(peer)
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
                            let link = standing(peer);
                            let sent = link.zip(encode_control(&control).ok()).is_some_and(
                                |(link, bytes)| {
                                    let message = Message {
                                        bytes,
                                        scope: MessageScope::Bytes(None),
                                        report_failure: pull.clone().map(|(key, request_id)| WriteFailure::Request { key, request_id }),
                                    };
                                    link.control.try_send(message).is_ok()
                                },
                            );
                            match (pull, link) {
                                (Some(_), None) => effects.extend(core.peer_lost(peer)),
                                (Some((key, request_id)), Some(_)) if !sent => {
                                    effects.extend(core.send_failed(peer, &key, request_id, "busy"))
                                }
                                _ => {}
                            }
                        }
                        ByteEffect::SendReply { peer, key, request_id, frames } => {
                            if standing(peer).is_none_or(|link| link.bulk.send(key, request_id, frames).is_err()) {
                                effects.extend(core.peer_lost(peer));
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
            }
            tasks.shutdown().await;
            guard.expected = graceful;
        });
        Self {
            input,
            cancel,
            state,
            task,
        }
    }
    pub fn receiver(&self) -> Receiver {
        Receiver {
            input: self.input.clone(),
            state: self.state.clone(),
        }
    }
    #[allow(dead_code)]
    pub fn is_finished(&self) -> bool {
        self.task.is_finished()
    }
    /// Resolves with the failure reason if the delivery actor exits unexpectedly before `close`.
    /// Pending while the actor is running; returns `None` after an expected `close`.
    #[allow(dead_code)]
    pub async fn failed(&self) -> Option<String> {
        let mut exit = self.state.exit.clone();
        loop {
            if let Some(reason) = exit.borrow_and_update().clone() {
                return Some(reason);
            }
            if exit.changed().await.is_err() {
                return exit.borrow().clone();
            }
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
            .is_err()
            || completed.await.is_err()
        {
            self.state.warn_closed("update");
        }
    }
    pub async fn attach(&self, peer: Uuid, senders: Senders) {
        if self.input.send(Input::Attach(peer, senders)).await.is_err() {
            self.state.warn_closed("attach");
        }
    }
    /// The pair's lanes were taken down without a close from their channels.
    pub async fn lost(&self, peer: Uuid) {
        if self.input.send(Input::Lost(peer)).await.is_err() {
            self.state.warn_closed("lost");
        }
    }
    pub async fn detach(&self, peer: Uuid) {
        if self.input.send(Input::Detach(peer)).await.is_err() {
            self.state.warn_closed("detach");
        }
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

    struct PanicOnDrop;
    impl Drop for PanicOnDrop {
        fn drop(&mut self) {
            panic!("simulated_delivery_panic");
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
        use std::{io::Read, time::Duration};

        let _ = crate::diagnostics::install();
        let session = Uuid::new_v4();
        let resource = Uuid::new_v4();
        let delivery = Delivery::new(session);
        let receiver = delivery.receiver();
        let reader: Arc<dyn Reader> = Arc::new(PanicOnDrop);
        receiver.register(resource, reader).await.unwrap();
        assert!(!delivery.is_finished());

        // Revoking the sole registered reference drops PanicOnDrop inside the actor task.
        receiver.revoke(resource).await.unwrap();
        let reason = tokio::time::timeout(Duration::from_secs(5), delivery.failed())
            .await
            .expect("failed() resolves on actor panic");
        assert_eq!(reason.as_deref(), Some("panicked"));
        tokio::time::timeout(Duration::from_secs(5), async {
            while !delivery.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("task handle marks finished");

        // Subsequent operations warn once instead of silently dropping on the floor.
        delivery.update(vec![], vec![], &[]).await;
        delivery.detach(Uuid::new_v4()).await;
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
        let session_text = session.to_string();
        assert!(
            events.lines().any(|line| line.contains(&session_text)
                && line.contains("Native byte delivery task panicked unexpectedly")),
            "expected unexpected-panic error log for {session_text} in:\n{events}"
        );
        let closed_warnings: Vec<_> = events
            .lines()
            .filter(|line| line.contains(&session_text)
                && line.contains("Native byte delivery actor stopped before"))
            .collect();
        assert_eq!(
            closed_warnings.len(),
            1,
            "expected exactly one closed-actor warning for {session_text}, got: {closed_warnings:?}"
        );
        assert!(
            closed_warnings[0].contains("before update"),
            "expected first failing operation to be logged: {:?}",
            closed_warnings[0]
        );
        assert!(
            events
                .lines()
                .any(|line| line.contains("Native byte delivery task panicked:")
                    && line.contains("simulated_delivery_panic")),
            "expected close() to log JoinError panic payload in:\n{events}"
        );
    }
}
