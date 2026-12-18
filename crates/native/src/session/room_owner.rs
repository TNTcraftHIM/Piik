use super::*;
use std::sync::LazyLock;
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
// Cap concurrent read-only backup snapshot copies per hosting session so bursts of export
// requests cannot exhaust blocking threads or scratch disk space.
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
    preacquired_permit: Option<OwnedSemaphorePermit>,
    #[cfg(test)]
    counted: bool,
}
pub(super) struct Completion {
    pub id: String,
    pub identity: Arc<AtomicBool>,
    pub carrier: Arc<AtomicBool>,
    pub result: Result<Finish>,
    _accepted: Admission,
    _delivered: oneshot::Sender<()>,
    #[cfg(test)]
    counted: bool,
}
pub(super) struct WeakReclaim {
    send: mpsc::WeakUnboundedSender<Request>,
    carrier: Arc<AtomicBool>,
}
impl WeakReclaim {
    /// Deliver a pre-permitted maintenance turn to a still-live room without keeping its mailbox
    /// open across `Rooms::stop()` or room retirement.
    pub(super) fn send(
        self,
        permit: OwnedSemaphorePermit,
        run: impl FnOnce(&mut Option<HostedRoom>) -> Result<Finish> + Send + 'static,
    ) -> bool {
        let Some(sender) = self.send.upgrade() else {
            return false;
        };
        sender
            .send(Request {
                execute: Box::new(run),
                accepted: None,
                carrier: self.carrier,
                local: true,
                survive_retirement: false,
                maintenance: true,
                preacquired_permit: Some(permit),
                #[cfg(test)]
                counted: false,
            })
            .is_ok()
    }
}

pub(super) struct Rooms {
    slots: BTreeMap<String, Slot>,
    retiring: BTreeMap<String, watch::Receiver<bool>>,
    output: Option<mpsc::UnboundedSender<Completion>>,
    pub finished: mpsc::UnboundedReceiver<Completion>,
    pub(super) tasks: JoinSet<()>,
    execution: Arc<Semaphore>,
    // Dedicated 1-permit lane serializes heavy maintenance (clear_media VACUUM + checkpoint)
    // without starving interactive room commands on the execution semaphore.
    maintenance: Arc<Semaphore>,
    snapshots: Arc<Semaphore>,
    pub carrier: Arc<AtomicBool>,
    #[cfg(test)]
    pub pending: usize,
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
            pending: 0,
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

    pub(super) fn maintenance_permits(&self) -> Arc<Semaphore> {
        self.maintenance.clone()
    }

    pub(super) fn weak_reclaim_handle(&self, id: &str) -> Option<WeakReclaim> {
        let slot = self.slots.get(id)?;
        Some(WeakReclaim {
            send: slot.send.downgrade(),
            carrier: self.carrier.clone(),
        })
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
            while let Some(request) = inbox.recv().await {
                let permit = match request.preacquired_permit {
                    Some(permit) => permit,
                    None if request.maintenance => maintenance
                        .clone()
                        .acquire_owned()
                        .await
                        .expect("native maintenance capacity"),
                    None => execution
                        .clone()
                        .acquire_owned()
                        .await
                        .expect("native execution capacity"),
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
                })
                .await;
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
                        counted: request.counted,
                    })
                    .is_err()
                {
                    break;
                }
                let _ = received.await;
            }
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
        local: bool,
        survive_retirement: bool,
        run: impl FnOnce(&mut Option<HostedRoom>) -> Result<Finish> + Send + 'static,
    ) -> Result<()> {
        self.enqueue(id, local, survive_retirement, true, run)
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
                preacquired_permit: None,
                #[cfg(test)]
                counted: true,
            })
            .map_err(|_| anyhow!("room_owner_stopped"))?;
        #[cfg(test)]
        {
            self.pending += 1;
        }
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
    pub fn completed(&mut self, done: &Completion, first_error: &mut Option<anyhow::Error>) {
        #[cfg(test)]
        if done.counted {
            self.pending -= 1;
        }
        #[cfg(not(test))]
        let _ = done;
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
        rooms.post_maintenance("maint", true, false, move |_| {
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
    async fn weak_reclaim_keeps_other_rooms_interactive_and_never_blocks_stop() -> Result<()> {
        let mut rooms = Rooms::with_execution(BTreeMap::new(), Arc::new(Semaphore::new(2)));
        rooms.reserve("room-a", Uuid::new_v4());
        rooms.reserve("room-b", Uuid::new_v4());

        let maint = rooms.maintenance_permits();
        let handle_a = rooms.weak_reclaim_handle("room-a").unwrap();
        let handle_b = rooms.weak_reclaim_handle("room-b").unwrap();

        let (a_started_tx, a_started_rx) = oneshot::channel();
        let (a_release_tx, a_release_rx) = std::sync::mpsc::channel();
        let permit_a = maint.clone().acquire_owned().await.unwrap();
        assert!(handle_a.send(permit_a, move |_| {
            let _ = a_started_tx.send(());
            let _ = a_release_rx.recv();
            Ok(Box::new(|_, _| Ok(vec![])))
        }));
        time::timeout(Duration::from_secs(2), a_started_rx).await??;

        // While room-a holds the single maintenance permit and room-b awaits its turn via
        // WeakReclaim (not queued in room-b's inbox yet), room-b stays completely responsive.
        let (b_chat_tx, b_chat_rx) = oneshot::channel();
        rooms.post("room-b", true, false, move |_| {
            let _ = b_chat_tx.send(());
            Ok(Box::new(|_, _| Ok(vec![])))
        })?;
        time::timeout(Duration::from_secs(2), b_chat_rx).await??;
        let b_done = time::timeout(Duration::from_secs(2), rooms.finished.recv()).await?.unwrap();
        assert!(b_done.counted);
        let mut error = None;
        rooms.completed(&b_done, &mut error);
        drop(b_done);
        assert!(error.is_none());
        assert_eq!(rooms.pending, 0);

        // Holding handle_b across `rooms.stop()` must not keep room-b's mailbox open or deadlock.
        let _ = a_release_tx.send(());
        let a_done = time::timeout(Duration::from_secs(2), rooms.finished.recv()).await?.unwrap();
        assert!(!a_done.counted);
        rooms.completed(&a_done, &mut error);
        drop(a_done);
        assert_eq!(rooms.pending, 0);

        rooms.stop();
        assert!(time::timeout(Duration::from_secs(2), rooms.finished.recv()).await?.is_none());
        rooms.join(&mut error).await;
        assert!(error.is_none());

        // Sending through the weak handle after stop returns false cleanly.
        let permit_after = maint.acquire_owned().await.unwrap();
        assert!(!handle_b.send(permit_after, |_| Ok(Box::new(|_, _| Ok(vec![])))));
        Ok(())
    }
}
