//! Carries out the Core byte-delivery engine's effects for one session: sends on the
//! pairs' lanes, and reads of the media a page of this App supplies. The engine admits
//! and bounds. Of a plan this actor keeps only which reader an origin read uses. It
//! holds no file and has no sink.
use crate::data::{Lane, Message, MessageScope, Senders};
use piik_channel_core::{
    byte_delivery::{ByteControl, ByteDelivery, ByteEffect, ByteKey, BytePlan, ByteScope},
    conversation::{encode_control, ControlFrame},
    file_room::FilePlan,
    wire::{PairInfo, WatchBytePlan},
};
use std::{
    collections::{BTreeMap, VecDeque},
    future::Future,
    pin::Pin,
    sync::Arc,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
};
use uuid::Uuid;

pub use piik_channel_core::byte_delivery::ByteReply as ReadResult;
/// One source lease resolves opaque resources. Dropping a read future cancels it.
pub trait Reader: Send + Sync {
    fn read(
        &self,
        resource_id: Uuid,
        offset: u64,
        length: u32,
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
    /// A control or bulk lane to the peer closed, or a write on it failed.
    pub async fn closed(&self, peer: Uuid, lane: Lane, token: Uuid) {
        let _ = self.input.send(Input::Closed(peer, lane, token)).await;
    }
}
pub(crate) struct Delivery {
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

impl Delivery {
    pub fn new(session: Uuid) -> Self {
        let (input, mut messages) = mpsc::channel(INPUT_QUEUE);
        let completed = input.clone();
        let (cancel, mut cancelled) = watch::channel(false);
        let task = tokio::spawn(async move {
            let mut core = ByteDelivery::new();
            let mut links: BTreeMap<Uuid, Senders> = BTreeMap::new();
            let mut readers: BTreeMap<Uuid, Arc<dyn Reader>> = BTreeMap::new();
            // The reader of each scope whose origin is a page of this session.
            let mut origins: BTreeMap<ByteScope, Uuid> = BTreeMap::new();
            // Origin reads in flight, each with its reader.
            let mut reads: BTreeMap<Uuid, (Uuid, JoinHandle<()>)> = BTreeMap::new();
            loop {
                let message = tokio::select! {
                    _ = cancelled.changed() => break,
                    message = messages.recv() => match message { Some(message) => message, None => break },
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
                                link.bulk.drop_frames(|queued, _| queued == scope);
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
                                        report_failure: pull.is_some(),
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
                        ByteEffect::SendChunk {
                            peer,
                            key,
                            request_id,
                            frame,
                        } => match standing(peer) {
                            None => effects.extend(core.peer_lost(peer)),
                            Some(link) => {
                                if link.bulk.try_send(key.scope(), request_id, frame).is_err() {
                                    // One report for the request, and the rest of its
                                    // reply goes: what is queued and what is still to queue.
                                    link.bulk.drop_frames(|_, queued| queued == request_id);
                                    effects.retain(|effect| {
                                        !matches!(effect, ByteEffect::SendChunk { peer: to, request_id: id, .. }
                                            if (*to, *id) == (peer, request_id))
                                    });
                                    effects
                                        .extend(core.send_failed(peer, &key, request_id, "busy"));
                                }
                            }
                        },
                        ByteEffect::DropScope { peer, scope } => {
                            if let Some(link) = links.get(&peer) {
                                link.bulk.drop_frames(|queued, _| *queued == scope);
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
                                    let completed = completed.clone();
                                    let task = tokio::spawn(async move {
                                        let result = reader
                                            .read(key.resource_id, offset, length as u32)
                                            .await
                                            .ok();
                                        let _ =
                                            completed.send(Input::Read(request_id, result)).await;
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
            for (_, (_, task)) in reads {
                task.abort();
                let _ = task.await;
            }
        });
        Self {
            input,
            cancel,
            task,
        }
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
        let _ = self.task.await;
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
            _: u32,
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
            source: piik_channel_core::wire::WatchByteSource {
                session_id: session,
                resource_id: resource,
                format: piik_channel_core::wire::WatchFormat::File,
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
}
