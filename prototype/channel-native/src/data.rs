//! One pair owns its reliable channel writers. Consumers own queued-work validity.
use crate::peer::{transport::Channel, PeerState};
use piik_channel_core::{byte_delivery::ByteScope, wire::Snapshot};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};
use tokio::{
    sync::{mpsc, watch},
    task::JoinHandle,
};
use uuid::Uuid;

pub(crate) const BULK_QUEUE: usize = piik_channel_core::conversation::data_queue_frames(true);
pub(crate) const CONTROL_QUEUE: usize = piik_channel_core::conversation::data_queue_frames(false);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lane {
    Control,
    Bulk,
    Input,
}
impl Lane {
    pub(crate) fn from_label(label: &str) -> Option<Self> {
        match label {
            "piik-room" => Some(Self::Control),
            "piik-file" => Some(Self::Bulk),
            "piik-input" => Some(Self::Input),
            _ => None,
        }
    }
}

pub(crate) struct Message {
    pub bytes: Vec<u8>,
    pub scope: MessageScope,
    pub report_failure: bool,
}
#[derive(Clone)]
pub(crate) enum MessageScope {
    /// A delivery message. The engine admitted it, so nothing here asks again. Only
    /// the bulk frame at the writer carries the signal that a drop retires it with.
    Bytes(Option<watch::Receiver<()>>),
    Input {
        snapshot: watch::Receiver<Option<Snapshot>>,
        local: Uuid,
        binding: piik_channel_core::input::InputBinding,
    },
}
impl MessageScope {
    pub(crate) fn allowed(&self) -> bool {
        match self {
            Self::Bytes(retired) => retired
                .as_ref()
                .is_none_or(|retired| matches!(retired.has_changed(), Ok(false))),
            Self::Input {
                snapshot,
                local,
                binding,
            } => snapshot
                .borrow()
                .as_ref()
                .is_some_and(|state| binding.current(*local, state)),
        }
    }
    async fn changed(&mut self) -> bool {
        match self {
            Self::Bytes(Some(retired)) => {
                let _ = retired.changed().await;
                false
            }
            Self::Bytes(None) => std::future::pending().await,
            Self::Input { snapshot, .. } => snapshot.changed().await.is_ok(),
        }
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum BindingState {
    Connecting,
    Open,
    Closed,
}

#[derive(Clone)]
struct Binding {
    token: Uuid,
    channel: Arc<Channel>,
    state: BindingState,
}
#[derive(Clone)]
pub(crate) struct Ready {
    binding: watch::Sender<Option<Binding>>,
    token: Uuid,
}
impl Ready {
    pub fn open(&self) -> bool {
        self.binding.borrow().as_ref().is_some_and(|binding| {
            binding.token == self.token && binding.state == BindingState::Open
        })
    }
    pub fn set(&self, open: bool) -> bool {
        let mut current = false;
        self.binding.send_if_modified(|value| {
            if let Some(binding) = value {
                if binding.token == self.token {
                    current = true;
                    binding.state = if open {
                        BindingState::Open
                    } else {
                        BindingState::Closed
                    };
                    return true;
                }
            }
            false
        });
        current
    }
}
/// A queued frame of a reply, with what a drop names it by.
struct Frame {
    scope: ByteScope,
    request_id: Uuid,
    bytes: Vec<u8>,
}
// Only the bulk lane needs selective removal. The active write carries its
// cancellation signal through the runtime command queue to the SDK call.
#[derive(Default)]
pub(crate) struct BulkState {
    closed: bool,
    pending: std::collections::VecDeque<Frame>,
    active: Option<(ByteScope, Uuid)>,
}
#[derive(Clone)]
pub(crate) struct BulkSender {
    state: watch::Sender<BulkState>,
    retire_active: watch::Sender<()>,
    capacity: usize,
}
impl BulkSender {
    pub fn try_send(&self, scope: ByteScope, request_id: Uuid, bytes: Vec<u8>) -> Result<(), ()> {
        let accepted = self.state.send_if_modified(|state| {
            if state.closed || state.pending.len() == self.capacity {
                return false;
            }
            state.pending.push_back(Frame {
                scope,
                request_id,
                bytes,
            });
            true
        });
        if accepted {
            Ok(())
        } else {
            Err(())
        }
    }
    /// Removes the queued frames the engine's drop names, the one being written included.
    pub fn drop_frames(&self, gone: impl Fn(&ByteScope, Uuid) -> bool) {
        self.state.send_if_modified(|state| {
            state
                .pending
                .retain(|frame| !gone(&frame.scope, frame.request_id));
            if state
                .active
                .as_ref()
                .is_some_and(|(scope, request_id)| gone(scope, *request_id))
            {
                state.active = None;
                self.retire_active.send_replace(());
            }
            false // Removing frames cannot make a waiting receiver readable.
        });
    }
    #[cfg(test)]
    pub(crate) fn queued(&self) -> usize {
        self.state.borrow().pending.len()
    }
}
pub(crate) enum Incoming {
    Fifo(mpsc::Receiver<Message>),
    Bulk(BulkSender, watch::Receiver<BulkState>),
}
fn fifo(capacity: usize) -> (mpsc::Sender<Message>, Incoming) {
    let (sender, receiver) = mpsc::channel(capacity);
    (sender, Incoming::Fifo(receiver))
}
pub(crate) fn bulk_queue(capacity: usize) -> (BulkSender, Incoming) {
    let (state, changed) = watch::channel(BulkState::default());
    let sender = BulkSender {
        state,
        capacity,
        retire_active: watch::channel(()).0,
    };
    (sender.clone(), Incoming::Bulk(sender, changed))
}
impl Incoming {
    pub(crate) async fn recv(&mut self) -> Option<Message> {
        match self {
            Self::Fifo(queue) => queue.recv().await,
            Self::Bulk(queue, changed) => loop {
                let mut next = None;
                queue.state.send_if_modified(|state| {
                    if state.active.take().is_some() {
                        queue.retire_active.send_replace(());
                    }
                    if let Some(frame) = state.pending.pop_front() {
                        state.active = Some((frame.scope, frame.request_id));
                        next = Some(Message {
                            bytes: frame.bytes,
                            scope: MessageScope::Bytes(Some(queue.retire_active.subscribe())),
                            report_failure: true,
                        });
                    }
                    false
                });
                if next.is_some() {
                    return next;
                }
                changed.changed().await.ok()?;
            },
        }
    }
    fn clear(&mut self) {
        match self {
            Self::Fifo(queue) => while queue.try_recv().is_ok() {},
            Self::Bulk(queue, _) => queue.state.send_modify(|state| state.pending.clear()),
        }
    }
}
impl Drop for Incoming {
    fn drop(&mut self) {
        if let Self::Bulk(queue, _) = self {
            queue.state.send_modify(|state| {
                state.closed = true;
                state.pending.clear();
                state.active = None;
                queue.retire_active.send_replace(());
            });
        }
    }
}
struct Writer<S> {
    input: S,
    binding: watch::Sender<Option<Binding>>,
    cancel: watch::Sender<bool>,
    task: JoinHandle<()>,
}
#[derive(Clone)]
pub(crate) struct Senders {
    pub control: mpsc::Sender<Message>,
    pub bulk: BulkSender,
    pub input: mpsc::Sender<Message>,
    control_binding: watch::Sender<Option<Binding>>,
    bulk_binding: watch::Sender<Option<Binding>>,
    input_binding: watch::Sender<Option<Binding>>,
}
impl Senders {
    pub fn current(&self, lane: Lane, token: Uuid, open: bool) -> bool {
        let state = match lane {
            Lane::Control => &self.control_binding,
            Lane::Bulk => &self.bulk_binding,
            Lane::Input => &self.input_binding,
        };
        state.borrow().as_ref().is_some_and(|binding| {
            binding.token == token && (!open || binding.state == BindingState::Open)
        })
    }
    fn delivery(&self, state: BindingState) -> impl Iterator<Item = bool> + '_ {
        [&self.control_binding, &self.bulk_binding]
            .into_iter()
            .map(move |binding| {
                binding
                    .borrow()
                    .as_ref()
                    .is_some_and(|binding| binding.state == state)
            })
    }
    /// The control and bulk lanes are both open: what delivery calls a ready peer.
    pub fn open(&self) -> bool {
        self.delivery(BindingState::Open).all(|open| open)
    }
    /// A delivery lane closed and has no successor yet. A lane that is still opening
    /// is not closed: it takes messages, and its writer sends them when it opens.
    pub fn closed(&self) -> bool {
        self.delivery(BindingState::Closed).any(|closed| closed)
    }
}
pub(crate) struct DataLink {
    control: Writer<mpsc::Sender<Message>>,
    bulk: Writer<BulkSender>,
    input: Writer<mpsc::Sender<Message>>,
}
impl DataLink {
    pub fn new(pair: Uuid, events: mpsc::Sender<crate::peer::Event>) -> Self {
        Self {
            control: writer(pair, Lane::Control, fifo(CONTROL_QUEUE), events.clone()),
            bulk: writer(pair, Lane::Bulk, bulk_queue(BULK_QUEUE), events.clone()),
            input: writer(pair, Lane::Input, fifo(8), events),
        }
    }
    pub fn control_open(&self) -> bool {
        self.control.binding.borrow().as_ref()
            .is_some_and(|binding| binding.state == BindingState::Open)
    }

    pub fn senders(&self) -> Senders {
        Senders {
            control: self.control.input.clone(),
            bulk: self.bulk.input.clone(),
            input: self.input.input.clone(),
            control_binding: self.control.binding.clone(),
            bulk_binding: self.bulk.binding.clone(),
            input_binding: self.input.binding.clone(),
        }
    }
    pub fn bind(&self, lane: Lane, token: Uuid, channel: Arc<Channel>) -> Ready {
        let binding = match lane {
            Lane::Control => &self.control.binding,
            Lane::Bulk => &self.bulk.binding,
            Lane::Input => &self.input.binding,
        };
        binding.send_replace(Some(Binding {
            token,
            channel,
            state: BindingState::Connecting,
        }));
        Ready {
            binding: binding.clone(),
            token,
        }
    }
    pub fn unbind(&self, lane: Lane) {
        match lane {
            Lane::Control => &self.control.binding,
            Lane::Bulk => &self.bulk.binding,
            Lane::Input => &self.input.binding,
        }
        .send_if_modified(|value| {
            if let Some(binding) = value {
                binding.state = BindingState::Closed;
                true
            } else {
                false
            }
        });
    }
    pub async fn close(self) {
        for (cancel, task) in [
            (self.control.cancel, self.control.task),
            (self.bulk.cancel, self.bulk.task),
            (self.input.cancel, self.input.task),
        ] {
            let _ = cancel.send(true);
            let _ = task.await;
        }
    }
}

pub(crate) fn terminal(state: &AtomicU8) -> bool {
    let state = state.load(Ordering::Acquire);
    state == PeerState::Failed as u8 || state == PeerState::Closed as u8
}
fn writer<S>(
    pair: Uuid,
    lane: Lane,
    (input, mut queue): (S, Incoming),
    events: mpsc::Sender<crate::peer::Event>,
) -> Writer<S> {
    let (binding, mut channel) = watch::channel::<Option<Binding>>(None);
    let (cancel, mut cancelled) = watch::channel(false);
    let task = tokio::spawn(async move {
        loop {
            let message = tokio::select! {
                _ = cancelled.changed() => break,
                _ = channel.changed() => {
                    let binding = channel.borrow();
                    if binding.as_ref().is_some_and(|binding| binding.state == BindingState::Closed) {
                        queue.clear();
                    }
                    continue;
                }
                message = queue.recv() => match message { Some(message) => message, None => break }
            };
            let Message {
                bytes,
                mut scope,
                report_failure,
            } = message;
            let dc = loop {
                if !scope.allowed() {
                    break None;
                }
                if let Some(binding) = channel
                    .borrow()
                    .as_ref()
                    .filter(|binding| binding.state == BindingState::Open)
                {
                    break Some(binding.clone());
                }
                tokio::select! {
                    _ = cancelled.changed() => return,
                    _ = channel.changed() => {
                        let binding = channel.borrow();
                        if binding.as_ref().is_some_and(|binding| binding.state == BindingState::Closed) {
                            queue.clear();
                            break None;
                        }
                    }
                    alive = scope.changed() => { if !alive { break None; } }
                }
            };
            let Some(dc) = dc else {
                continue;
            };
            let write_scope = scope.clone();
            let send = async {
                loop {
                    let notified = dc.channel.low.notified();
                    if !write_scope.allowed() {
                        return Ok(());
                    }
                    if dc
                        .channel
                        .write(
                            lane == Lane::Bulk,
                            bytes.clone(),
                            write_scope.clone(),
                            lane == Lane::Input,
                        )
                        .await?
                    {
                        return Ok::<_, anyhow::Error>(());
                    }
                    notified.await;
                }
            };
            tokio::pin!(send);
            let result = loop {
                tokio::select! {
                    _ = cancelled.changed() => return,
                    _ = channel.changed() => {
                        if let Some(binding) = channel.borrow().as_ref() {
                            if binding.token != dc.token {
                                // The pair's queue may already contain work for the new channel.
                                break None;
                            }
                            if binding.state == BindingState::Closed {
                                queue.clear();
                                break None;
                            }
                        }
                    }
                    alive = scope.changed() => { if !alive || !scope.allowed() { break None; } }
                    result = &mut send => break Some(result),
                }
            };
            let should_report = result.is_some_and(|result| result.is_err()) && report_failure && {
                let binding = channel.borrow();
                let current = binding.as_ref().is_some_and(|binding| {
                    binding.token == dc.token && binding.state == BindingState::Open
                });
                if current {
                    queue.clear();
                }
                current
            };
            if should_report {
                let failed = crate::peer::Event::DataWriteFailed {
                    pair,
                    lane,
                    token: dc.token,
                };
                tokio::select! {
                    _ = cancelled.changed() => return,
                    _ = events.send(failed) => {}
                }
            }
        }
    });
    Writer {
        input,
        binding,
        cancel,
        task,
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use piik_channel_core::{
        byte_delivery::{
            ByteControl, ByteDelivery, ByteEffect, BytePlan, ByteReply, MAX_RANGES, RANGE_BYTES,
            RANGE_FRAMES,
        },
        conversation::ControlFrame,
        file_room::FileKey,
        wire::{WatchBytePlan, WatchByteSource, WatchFormat, WatchKey},
    };

    #[tokio::test]
    async fn drops_reclaim_only_matching_bulk_slots_and_retire_the_active_write() {
        let file = ByteScope::File(FileKey {
            room_id: "room".into(),
            message_seq: 1,
            attachment_id: Uuid::new_v4(),
        });
        let watch = ByteScope::Watch {
            room_id: "room".into(),
            activity_id: Uuid::new_v4(),
        };
        let old = Uuid::new_v4();
        let other = Uuid::new_v4();
        let fresh = Uuid::new_v4();
        let (bulk, mut queue) = bulk_queue(3);
        bulk.try_send(file.clone(), old, vec![0]).unwrap();
        let mut active = queue.recv().await.unwrap().scope;
        let sdk_scope = active.clone();
        bulk.try_send(file.clone(), old, vec![1]).unwrap();
        bulk.try_send(watch.clone(), other, vec![2]).unwrap();
        bulk.try_send(file.clone(), old, vec![3]).unwrap();
        assert!(bulk.try_send(file.clone(), fresh, vec![4]).is_err());
        // A request's drop takes its queued frames and the one at the writer.
        bulk.drop_frames(|_, request_id| request_id == old);
        assert!(!active.changed().await);
        assert!(!sdk_scope.allowed());
        bulk.try_send(file.clone(), fresh, vec![4]).unwrap();
        bulk.drop_frames(|_, request_id| request_id == old);
        let frame = queue.recv().await.unwrap();
        assert!(frame.scope.allowed());
        assert_eq!(frame.bytes, [2]);
        // A scope's drop does the same, and leaves the other kind's frames.
        bulk.drop_frames(|scope, _| *scope == watch);
        assert!(!frame.scope.allowed());
        let frame = queue.recv().await.unwrap();
        assert!(frame.scope.allowed());
        assert_eq!(frame.bytes, [4]);
        drop(queue);
        assert!(bulk.try_send(file, fresh, vec![5]).is_err());
    }

    #[test]
    fn bulk_queue_holds_the_bound_of_ranges_at_their_longest_replies() {
        let session = Uuid::new_v4();
        let peer = Uuid::new_v4();
        let key = WatchKey {
            room_id: "watch".into(),
            activity_id: Uuid::new_v4(),
            resource_id: Uuid::new_v4(),
        };
        let plan = WatchBytePlan {
            room_id: key.room_id.clone(),
            activity_id: key.activity_id,
            source: WatchByteSource {
                session_id: session,
                resource_id: key.resource_id,
                format: WatchFormat::File,
            },
            upstream: None,
            downstream: vec![peer],
            receiving: false,
        };
        let mut source = ByteDelivery::new();
        source.update(
            vec![BytePlan::watch(&plan, session)],
            vec![(peer, vec![key.room_id.clone()])],
        );
        let reads: Vec<_> = (0..MAX_RANGES)
            .map(|range| {
                let pull = ByteControl::Pull {
                    key: key.clone(),
                    request_id: Uuid::new_v4(),
                    offset: (range * RANGE_BYTES) as u64,
                    length: RANGE_BYTES,
                };
                match source.control(peer, ControlFrame::Watch(pull)).as_slice() {
                    [ByteEffect::Read { request_id, .. }] => *request_id,
                    _ => panic!("expected a read"),
                }
            })
            .collect();
        let (queue, _writer) = bulk_queue(BULK_QUEUE);
        for request in reads {
            let reply = ByteReply {
                media_type: Some("\"".repeat(128)),
                total_size: Some(u64::MAX),
                bytes: vec![7; RANGE_BYTES],
                eof: false,
            };
            for effect in source.read_result(request, reply) {
                let ByteEffect::SendChunk {
                    key,
                    request_id,
                    frame,
                    ..
                } = effect
                else {
                    panic!("expected a frame")
                };
                queue
                    .try_send(key.scope(), request_id, frame)
                    .expect("the bound of ranges fits without draining the writer");
            }
        }
        assert_eq!(queue.queued(), MAX_RANGES * RANGE_FRAMES);
    }
}
