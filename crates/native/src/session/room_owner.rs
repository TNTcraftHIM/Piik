use super::*;
use std::{collections::VecDeque, sync::LazyLock};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinSet;

pub(super) type Writes = Vec<(Command, Option<String>)>;
pub(super) struct Delivery {
    pub current: bool,
    pub connected: bool,
}
pub(super) type Finish = Box<dyn FnOnce(&mut Session, Delivery) -> Result<Writes> + Send>;
type Execute = Box<dyn FnOnce(&mut Option<HostedRoom>) -> Result<Finish> + Send>;
pub(super) type Admission = Option<Arc<OwnedSemaphorePermit>>;
pub(super) type DiagnosticRead = (String, Result<oneshot::Receiver<Option<serde_json::Value>>, String>);

pub(super) struct Slot {
    send: mpsc::UnboundedSender<Request>,
    pub identity: Arc<AtomicBool>,
    creator: Uuid,
    binding: watch::Receiver<Option<Uuid>>,
    pub source: Option<PathBuf>,
    pub installing: bool,
    released: watch::Receiver<bool>,
}
impl Slot {
    pub fn binding(&self) -> Option<Uuid> {
        *self.binding.borrow()
    }
    pub fn creator_id(&self) -> Uuid {
        self.creator
    }
}
// Bound live exports, including snapshots held by a slow archive consumer.
const MAX_CONCURRENT_SNAPSHOTS: usize = 4;

// All network and administrative work holds its byte or local request permit through delivery.
// The unbounded mailbox only transports work already admitted by those owners.
struct Request {
    execute: Execute,
    accepted: Admission,
    carrier: Arc<AtomicBool>,
    local: bool,
    survive_retirement: bool,
    maintenance: bool,
    #[cfg(test)]
    _turn: Arc<()>,
}
pub(super) struct Completion {
    pub id: String,
    pub identity: Arc<AtomicBool>,
    pub carrier: Arc<AtomicBool>,
    pub result: Result<Finish>,
    _accepted: Admission,
    _delivered: oneshot::Sender<()>,
    #[cfg(test)]
    _turn: Arc<()>,
}

// A command must not cancel the writer's place in the maintenance queue.
// If the permit arrives while the writer is still busy, return it immediately
// and rejoin only after delivery. A parked acquire can itself hold a permit.
async fn while_busy<F: Future, W: Future + Unpin>(work: F, waiting: &mut Option<W>) -> F::Output {
    let Some(next) = waiting.as_mut() else { return work.await };
    tokio::pin!(work);
    tokio::select! {
        biased;
        output = &mut work => output,
        permit = next => {
            drop(permit);
            *waiting = None;
            work.await
        }
    }
}

pub(super) struct Rooms {
    slots: BTreeMap<String, Slot>,
    retiring: BTreeMap<String, watch::Receiver<bool>>,
    output: Option<mpsc::UnboundedSender<Completion>>,
    pub finished: mpsc::UnboundedReceiver<Completion>,
    pub(super) tasks: JoinSet<()>,
    execution: Arc<Semaphore>,
    // One permit serializes compaction across active and dormant rooms.
    maintenance: Arc<Semaphore>,
    snapshots: Arc<Semaphore>,
    pub carrier: Arc<AtomicBool>,
    #[cfg(test)]
    turns: Arc<()>,
    pub admission: Admission,
}
impl std::ops::Deref for Rooms {
    type Target = BTreeMap<String, Slot>;
    fn deref(&self) -> &Self::Target {
        &self.slots
    }
}
impl From<BTreeMap<String, HostedRoom>> for Rooms {
    fn from(hosts: BTreeMap<String, HostedRoom>) -> Self {
        static EXECUTION: LazyLock<Arc<Semaphore>> = LazyLock::new(|| {
            let n = std::thread::available_parallelism().map_or(2, |n| n.get().max(2));
            Arc::new(Semaphore::new(n))
        });
        Self::with_execution(hosts, EXECUTION.clone())
    }
}
impl Rooms {
    pub(super) fn with_execution(
        hosts: BTreeMap<String, HostedRoom>,
        execution: Arc<Semaphore>,
    ) -> Self {
        let (output, finished) = mpsc::unbounded_channel();
        let mut rooms = Self {
            slots: BTreeMap::new(),
            retiring: BTreeMap::new(),
            output: Some(output),
            finished,
            tasks: JoinSet::new(),
            execution,
            maintenance: Arc::new(Semaphore::new(1)),
            snapshots: Arc::new(Semaphore::new(MAX_CONCURRENT_SNAPSHOTS)),
            carrier: Arc::new(AtomicBool::new(true)),
            #[cfg(test)]
            turns: Arc::new(()),
            admission: None,
        };
        for (id, host) in hosts {
            rooms.insert(id, host);
        }
        rooms
    }
}
impl Rooms {
    pub(super) fn snapshot_permits(&self) -> Arc<Semaphore> {
        self.snapshots.clone()
    }

    // A test flush waits for its posted turns through delivery, including compaction
    // posted by a cutoff completion.
    #[cfg(test)]
    pub(super) fn has_pending_turns(&self) -> bool {
        Arc::strong_count(&self.turns) > 1
    }

    pub(super) fn diagnostic_state(&self) -> serde_json::Value {
        serde_json::json!({
            "writers":self.slots.iter().map(|(id, slot)| serde_json::json!({
                "roomId":id,"bindingId":slot.binding(),"installing":slot.installing,
                "storeAssigned":slot.source.is_some(),"ownerStopped":slot.send.is_closed(),
            })).collect::<Vec<_>>(),
            "retiring":self.retiring.iter().map(|(id, released)| serde_json::json!({
                "roomId":id,"released":*released.borrow(),
            })).collect::<Vec<_>>(),
            "trackedTasks":self.tasks.len(),
        })
    }

    /// Storage stays on its serialized writer. Return to the session loop so
    /// preceding room completions can settle while these reads are queued.
    pub(super) fn diagnostic_reads(&mut self) -> Vec<DiagnosticRead> {
        self.slots.keys().cloned().collect::<Vec<_>>().into_iter().map(|room_id| {
            let (send, receive) = oneshot::channel();
            let posted = self.post(&room_id, true, false, move |host| {
                if !send.is_closed() {
                    let _ = send.send(host.as_ref().map(HostedRoom::diagnostic_state));
                }
                Ok(Box::new(|_, _| Ok(Vec::new())))
            });
            (room_id, posted.map(|()| receive).map_err(|error| error.to_string()))
        }).collect()
    }

    pub fn insert(&mut self, id: String, host: HostedRoom) {
        let (path, _, creator) = host.snapshot_source();
        self.start(id, creator, Some(path), Some(host));
    }
    pub fn reserve(&mut self, id: &str, creator: Uuid) {
        if !self.slots.contains_key(id) {
            self.start(id.to_string(), creator, None, None)
        }
    }
    fn start(
        &mut self,
        id: String,
        creator: Uuid,
        source: Option<PathBuf>,
        mut host: Option<HostedRoom>,
    ) {
        let (send, mut inbox) = mpsc::unbounded_channel::<Request>();
        let (binding, bound) = watch::channel(None);
        if let Some(host) = host.as_mut() {
            host.publish_binding(binding.clone());
        }
        let (released, done) = watch::channel(false);
        let prior = self.retiring.remove(&id);
        let identity = Arc::new(AtomicBool::new(true));
        self.slots.insert(
            id.clone(),
            Slot {
                send,
                identity: identity.clone(),
                creator,
                binding: bound,
                source,
                installing: false,
                released: done,
            },
        );
        let output = self.output.as_ref().expect("live room registry").clone();
        let execution = self.execution.clone();
        let maintenance = self.maintenance.clone();
        self.tasks.spawn(async move {
            if let Some(mut prior) = prior {
                let _ = prior.wait_for(|released| *released).await;
            }
            // Only the writer acquires capacity, after delivery of its preceding turn.
            // An active room can serve commands while waiting to compact. A dormant
            // room's exclusive clear must finish before the next writer opens its file.
            let mut deferred = VecDeque::<Request>::new();
            let mut waiting = None;
            loop {
                if !deferred.is_empty() && waiting.is_none() {
                    waiting = Some(Box::pin(maintenance.clone().acquire_owned()));
                }
                let (request, permit) = tokio::select! {
                    biased;
                    permit = async { waiting.as_mut().unwrap().await }, if waiting.is_some() => {
                        waiting = None;
                        (deferred.pop_front().unwrap(), permit.expect("native maintenance capacity"))
                    }
                    request = inbox.recv(), if !deferred.front().is_some_and(|r| r.survive_retirement) => {
                        let Some(request) = request else { break };
                        if request.maintenance {
                            deferred.push_back(request);
                            continue;
                        }
                        let permit = while_busy(execution.clone().acquire_owned(), &mut waiting)
                            .await.expect("native execution capacity");
                        (request, permit)
                    }
                };
                let active = identity.clone();
                let carrier = request.carrier.clone();
                let binding = binding.clone();
                let joined = tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    let result = if (active.load(Ordering::Acquire) || request.survive_retirement)
                        && (request.local || carrier.load(Ordering::Acquire))
                    {
                        let first = host.is_none();
                        let result = (request.execute)(&mut host);
                        if first {
                            if let Some(opened) = host.as_mut() {
                                opened.publish_binding(binding);
                            }
                        }
                        result
                    } else {
                        Ok(Box::new(|_: &mut Session, _| Ok(Vec::new())) as Finish)
                    };
                    (host, result)
                });
                let joined = while_busy(joined, &mut waiting).await;
                // A failed blocking task lost the writer. Close admission before the
                // session receives its terminal error. Drop queued replies through
                // their existing failure guards, even for work surviving retirement.
                let writer_lost = joined.is_err();
                if writer_lost {
                    inbox.close();
                    deferred.clear();
                    while inbox.try_recv().is_ok() {}
                }
                let (next, result) = joined.unwrap_or_else(|e| (None, Err(e.into())));
                host = next;
                let (sent, received) = oneshot::channel();
                if output
                    .send(Completion {
                        id: id.clone(),
                        identity: identity.clone(),
                        carrier: request.carrier,
                        result,
                        _accepted: request.accepted,
                        _delivered: sent,
                        #[cfg(test)]
                        _turn: request._turn,
                    })
                    .is_err()
                {
                    break;
                }
                let _ = while_busy(received, &mut waiting).await;
                if writer_lost {
                    break;
                }
            }
            // Cancel pending capacity before the final blocking SQLite checkpoint.
            drop(waiting);
            drop(deferred);
            // Close the SQLite WAL handle on the blocking pool so last-connection checkpoint I/O
            // never runs on a Tokio worker thread.
            if let Some(host) = host.take() {
                let _ = tokio::task::spawn_blocking(move || drop(host)).await;
            }
            log::info!(target: "piik.app", "{}", serde_json::json!({"component":"storage","operation":"retire-room","roomId":id,"outcome":"completed"}));
            released.send_replace(true);
        });
    }
    pub fn post(
        &mut self,
        id: &str,
        local: bool,
        survive_retirement: bool,
        run: impl FnOnce(&mut Option<HostedRoom>) -> Result<Finish> + Send + 'static,
    ) -> Result<()> {
        self.enqueue(id, local, survive_retirement, false, run)
    }
    pub fn post_maintenance(
        &mut self,
        id: &str,
        survive_retirement: bool,
        run: impl FnOnce(&mut Option<HostedRoom>) -> Result<Finish> + Send + 'static,
    ) -> Result<()> {
        self.enqueue(id, true, survive_retirement, true, run)
    }
    fn enqueue(
        &mut self,
        id: &str,
        local: bool,
        survive_retirement: bool,
        maintenance: bool,
        run: impl FnOnce(&mut Option<HostedRoom>) -> Result<Finish> + Send + 'static,
    ) -> Result<()> {
        let slot = self
            .slots
            .get(id)
            .ok_or_else(|| anyhow!("room_unavailable"))?;
        slot.send
            .send(Request {
                execute: Box::new(run),
                accepted: self.admission.clone(),
                carrier: self.carrier.clone(),
                local,
                survive_retirement,
                maintenance,
                #[cfg(test)]
                _turn: self.turns.clone(),
            })
            .map_err(|_| anyhow!("room_owner_stopped"))?;
        Ok(())
    }
    pub fn remove(&mut self, id: &str) -> Option<Slot> {
        let slot = self.slots.remove(id)?;
        slot.identity.store(false, Ordering::Release);
        self.retiring.insert(id.to_string(), slot.released.clone());
        Some(slot)
    }
    pub fn retain(&mut self, mut keep: impl FnMut(&String, &Slot) -> bool) {
        let retired: Vec<_> = self
            .slots
            .iter()
            .filter_map(|(id, s)| (!keep(id, s)).then(|| id.clone()))
            .collect();
        for id in retired {
            self.remove(&id);
        }
    }
    pub fn slot_mut(&mut self, id: &str) -> Option<&mut Slot> {
        self.slots.get_mut(id)
    }
    pub fn completed(&mut self, first_error: &mut Option<anyhow::Error>) {
        while let Some(task) = self.tasks.try_join_next() {
            if let Err(error) = task {
                first_error.get_or_insert_with(|| error.into());
            }
        }
        self.retiring.retain(|_, released| !*released.borrow());
    }
    pub fn disconnected(&mut self) {
        self.carrier.store(false, Ordering::Release);
        self.admission = None;
    }
    pub fn connected(&mut self) {
        self.disconnected();
        self.carrier = Arc::new(AtomicBool::new(true));
    }
    pub fn stop(&mut self) {
        // Already delivered exports may outlive this session. Do not wait for them to admit a queued copy.
        self.snapshots.close();
        self.disconnected();
        self.retain(|_, _| false);
        self.output.take();
    }
    pub async fn join(&mut self, first_error: &mut Option<anyhow::Error>) {
        while let Some(task) = self.tasks.join_next().await {
            if let Err(error) = task {
                first_error.get_or_insert_with(|| error.into());
            }
        }
        self.retiring.clear();
    }
}

#[cfg(test)]
mod shutdown_tests {
    use super::*;

    #[tokio::test]
    async fn local_diagnostics_reads_the_real_writer_without_waiting_in_its_session() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let room_id = "background";
        let policy = RoomState::new(room_id.into(), "PRIVATE-ROOM-NAME".into(), Default::default(),
            Uuid::new_v4(), RoomAccess::Public, false, None).unwrap();
        let host = HostedRoom::create(&folder.path().join("room.sqlite"), policy)?;
        let installation = host.installation();
        let mut rooms = Rooms::from(BTreeMap::from([(room_id.to_string(), host)]));
        let binding = Uuid::new_v4();
        // A prior room turn must be consumed by the ordinary session loop;
        // collecting diagnostics must not await its own turn inline.
        rooms.post(room_id, true, false, move |host| {
            host.as_mut().unwrap().bind(binding)?;
            Ok(Box::new(|_, _| Ok(Vec::new())))
        })?;
        let snapshot = LocalDiagnostics {
            snapshot: serde_json::json!({"storage":{}}),
            reads: Some(rooms.diagnostic_reads()),
            metrics: None,
        };
        let first = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
        drop(first);
        let report = snapshot.finish(Instant::now() + Duration::from_secs(5)).await;
        assert_eq!(report["storage"]["rooms"][0]["installation"], installation.to_string());
        assert_eq!(report["storage"]["rooms"][0]["bindingId"], binding.to_string());
        assert_eq!(report["storage"]["rooms"][0]["schemaVersion"], piik_core::storage::Storage::SCHEMA_VERSION);
        assert!(!report.to_string().contains("PRIVATE-ROOM-NAME"));
        assert_eq!(report["partial"], false);
        let second = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
        drop(second);
        rooms.remove(room_id);
        assert_eq!(rooms.diagnostic_state()["retiring"][0]["roomId"], room_id);
        rooms.stop();
        let mut error = None;
        rooms.join(&mut error).await;
        assert!(error.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn diagnostics_deadline_keeps_base_and_available_room_when_a_writer_is_busy() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let creator = Uuid::new_v4();
        let policy = RoomState::new("available".into(), "Available".into(), Default::default(),
            creator, RoomAccess::Public, false, None).unwrap();
        let host = HostedRoom::create(&folder.path().join("available.sqlite"), policy)?;
        let installation = host.installation();
        let mut rooms = Rooms::from(BTreeMap::from([("available".into(), host)]));
        rooms.reserve("busy", creator);
        rooms.post("busy", true, false, |_| Ok(Box::new(|_, _| Ok(Vec::new()))))?;
        let busy_turn = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
        assert_eq!(busy_turn.id, "busy");

        // Keep the prior busy turn outstanding so its writer cannot run the diagnostic read.
        for peer_ready in [false, true] {
            let (send, receive) = oneshot::channel();
            let snapshot = LocalDiagnostics {
                snapshot: serde_json::json!({"admitted":true,"storage":{"savedRooms":["available"]}}),
                reads: Some(rooms.diagnostic_reads()),
                metrics: Some(receive),
            };
            let mut pending_peer = Some(send);
            if peer_ready {
                pending_peer.take().unwrap().send(Ok(serde_json::json!({"connections":[]}))).unwrap();
            }
            let completed = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
            assert_eq!(completed.id, "available");
            drop(completed);
            let report = snapshot.finish(Instant::now()).await;
            assert_eq!(report["admitted"], true);
            assert_eq!(report["storage"]["savedRooms"], serde_json::json!(["available"]));
            assert_eq!(report["storage"]["rooms"][0]["installation"], installation.to_string());
            assert!(report["storage"]["rooms"][0].get("collectorError").is_none());
            assert_eq!(report["storage"]["rooms"][1], serde_json::json!({"roomId":"busy","collectorError":"timeout"}));
            assert_eq!(report["partial"], true);
            if let Some(pending_peer) = pending_peer {
                assert!(pending_peer.is_closed());
                assert_eq!(report["collectorError"], "peer_metrics_timeout");
            } else {
                assert!(report.get("collectorError").is_none());
                assert_eq!(report["connections"], serde_json::json!([]));
            }
        }

        drop(busy_turn);
        drop(time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap());
        drop(time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap());
        rooms.stop();
        let mut error = None;
        rooms.join(&mut error).await;
        assert!(error.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn a_lost_writer_rejects_queued_and_late_requests_before_session_release() -> Result<()> {
        let execution = Arc::new(Semaphore::new(0));
        let folder = tempfile::tempdir()?;
        let policy = RoomState::new("room".into(), "Room".into(), Default::default(),
            Uuid::new_v4(), RoomAccess::Public, false, None).unwrap();
        let host = HostedRoom::create(&folder.path().join("room.sqlite"), policy)?;
        let mut rooms = Rooms::with_execution(BTreeMap::from([("room".into(), host)]), execution.clone());
        let _maintenance = rooms.maintenance.clone().acquire_owned().await?;
        let (send, deferred) = oneshot::channel();
        let reply = LocalAnswer::new(send, false);
        rooms.post_maintenance("room", false, move |_| {
            let _ = reply.take().send(true);
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
        rooms.post("room", true, false, |_| panic!("lost writer"))?;
        let (send, queued) = oneshot::channel();
        let reply = LocalAnswer::new(send, false);
        rooms.post("room", true, true, move |_| {
            let _ = reply.take().send(true);
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
        execution.add_permits(1);
        let timeout = Duration::from_secs(5);
        let done = time::timeout(timeout, rooms.finished.recv()).await?.unwrap();
        let error = done.result.as_ref().err().unwrap();
        assert!(error.downcast_ref::<tokio::task::JoinError>().unwrap().is_panic());
        assert!(!time::timeout(timeout, deferred).await??);
        assert!(!time::timeout(timeout, queued).await??);
        let late = rooms.post("room", true, true, |_| unreachable!());
        assert_eq!(late.unwrap_err().to_string(), "room_owner_stopped");
        let mut released = rooms["room"].released.clone();
        rooms.stop();
        assert!(!*released.borrow());
        drop(done);
        assert!(*time::timeout(timeout, released.wait_for(|done| *done)).await??);
        assert!(time::timeout(timeout, rooms.finished.recv()).await?.is_none());
        assert!(!rooms.has_pending_turns());
        let mut error = None;
        rooms.join(&mut error).await;
        assert!(error.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn stopped_actor_closes_completion_stream_and_reports_join_error() {
        let mut rooms = Rooms::with_execution(BTreeMap::new(), Arc::new(Semaphore::new(0)));
        rooms.reserve("pending", Uuid::new_v4());
        rooms
            .post("pending", false, false, |_| Ok(Box::new(|_, _| Ok(vec![]))))
            .unwrap();
        rooms.tasks.abort_all();
        rooms["pending"].send.closed().await;
        let (send, receive) = oneshot::channel();
        let reply = OpeningReply::new(None, send, Some("room_restored_connection_failed"));
        let rejected = rooms.post("pending", false, false, move |_| {
            Ok(Box::new(move |_, _| {
                reply.finish(Err("room_unavailable".into()));
                Ok(vec![])
            }))
        });
        assert!(rejected.is_err());
        assert!(matches!(receive.await,Ok(Err(code)) if code.reason()=="room_restored_connection_failed"));
        rooms.stop();
        // The task exited before publishing its accepted request.
        assert!(time::timeout(Duration::from_secs(2), rooms.finished.recv())
            .await
            .unwrap()
            .is_none());
        let mut error = None;
        rooms.join(&mut error).await;
        assert!(error
            .unwrap()
            .downcast_ref::<tokio::task::JoinError>()
            .unwrap()
            .is_cancelled());
    }

    #[tokio::test]
    async fn maintenance_lane_does_not_starve_interactive_execution_permits() -> Result<()> {
        let mut rooms = Rooms::with_execution(BTreeMap::new(), Arc::new(Semaphore::new(1)));
        rooms.reserve("maint", Uuid::new_v4());
        rooms.reserve("interactive", Uuid::new_v4());

        let (maint_started_tx, maint_started_rx) = oneshot::channel();
        let (release_maint_tx, release_maint_rx) = std::sync::mpsc::channel();
        rooms.post_maintenance("maint", false, move |_| {
            let _ = maint_started_tx.send(());
            let _ = release_maint_rx.recv();
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
        time::timeout(Duration::from_secs(2), maint_started_rx).await??;

        // While maintenance holds its 1-permit lane, interactive work on another room must still
        // execute immediately on the execution semaphore.
        let (interactive_tx, interactive_rx) = oneshot::channel();
        rooms.post("interactive", true, false, move |_| {
            let _ = interactive_tx.send(());
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
        time::timeout(Duration::from_secs(2), interactive_rx).await??;

        let _ = release_maint_tx.send(());
        drop(time::timeout(Duration::from_secs(2), rooms.finished.recv()).await?.unwrap());
        drop(time::timeout(Duration::from_secs(2), rooms.finished.recv()).await?.unwrap());
        rooms.stop();
        let mut error = None;
        rooms.join(&mut error).await;
        assert!(error.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn queued_reclaim_cannot_reserve_maintenance_before_its_writer_is_ready() -> Result<()> {
        let mut rooms = Rooms::from(BTreeMap::new());
        rooms.reserve("active", Uuid::new_v4());
        rooms.reserve("dormant", Uuid::new_v4());
        rooms.post("active", true, false, |_| Ok(Box::new(|_, _| Ok(vec![]))))?;
        let prior = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
        assert!(rooms.has_pending_turns());

        rooms.post_maintenance("active", false, |_| Ok(Box::new(|_, _| Ok(vec![]))))?;
        rooms.post_maintenance("dormant", true, |_| Ok(Box::new(|_, _| Ok(vec![]))))?;
        rooms.remove("dormant");
        // Keep the preceding active completion outstanding through the dormant clear.
        let done = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
        assert_eq!(done.id, "dormant");
        drop(done);
        drop(prior);
        let compacted = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
        assert_eq!(compacted.id, "active");
        drop(compacted);
        assert!(!rooms.has_pending_turns());
        rooms.stop();
        let mut error = None;
        time::timeout(Duration::from_secs(5), rooms.join(&mut error)).await?;
        assert!(error.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn interactive_delivery_keeps_queue_order_without_holding_maintenance() -> Result<()> {
        for busy_at_release in [false, true] {
            let mut rooms = Rooms::from(BTreeMap::new());
            rooms.reserve("b", Uuid::new_v4());
            let a = rooms.maintenance.clone().acquire_owned().await?;
            rooms.post_maintenance("b", false, |_| Ok(Box::new(|_, _| Ok(vec![]))))?;
            rooms.post("b", true, false, |_| Ok(Box::new(|_, _| Ok(vec![]))))?;
            // The writer polled its maintenance wait before taking this command.
            let first = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
            let c = rooms.maintenance.clone().acquire_owned();
            tokio::pin!(c);
            assert!(futures_util::poll!(&mut c).is_pending());
            drop(first);
            rooms.post("b", true, false, |_| Ok(Box::new(|_, _| Ok(vec![]))))?;
            let second = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
            assert!(rooms.has_pending_turns());
            if busy_at_release {
                // B cannot compact while its completion is outstanding. C must progress.
                drop(a);
                let c = time::timeout(Duration::from_secs(5), &mut c).await??;
                drop(second);
                drop(c);
            } else {
                // Both ordinary turns completed while A was busy. B is still ahead
                // of C, even though C joined before B took its second command.
                drop(second);
                drop(a);
            }
            let done = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
            assert_eq!(done.id, "b");
            drop(done);
            assert!(!rooms.has_pending_turns());
            if !busy_at_release {
                drop(time::timeout(Duration::from_secs(5), &mut c).await??);
            }
            rooms.stop();
            let mut error = None;
            time::timeout(Duration::from_secs(5), rooms.join(&mut error)).await?;
            assert!(error.is_none());
        }
        Ok(())
    }

    #[tokio::test]
    async fn waiting_reclaim_allows_interactive_turns_and_retires_with_its_writer() -> Result<()> {
        let mut rooms = Rooms::from(BTreeMap::new());
        let creator = Uuid::new_v4();
        rooms.reserve("active", creator);
        let held = rooms.maintenance.clone().acquire_owned().await?;
        let (ran, cancelled) = oneshot::channel();
        rooms.post_maintenance("active", false, move |_| {
            let _ = ran.send(());
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
        rooms.post("active", true, false, |_| Ok(Box::new(|_, _| Ok(vec![]))))?;
        let done = time::timeout(Duration::from_secs(5), rooms.finished.recv()).await?.unwrap();
        assert!(rooms.has_pending_turns());
        let mut released = rooms.remove("active").unwrap().released;
        rooms.reserve("active", creator);
        drop(done);
        assert!(time::timeout(Duration::from_secs(5), cancelled).await?.is_err());
        time::timeout(Duration::from_secs(5), released.wait_for(|closed| *closed)).await??;
        assert!(!rooms.has_pending_turns());
        let (ran, stopped) = oneshot::channel();
        rooms.post_maintenance("active", false, move |_| {
            let _ = ran.send(());
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
        rooms.stop();
        let mut error = None;
        time::timeout(Duration::from_secs(5), rooms.join(&mut error)).await?;
        assert!(error.is_none());
        assert!(stopped.await.is_err());
        drop(held);
        Ok(())
    }
}
