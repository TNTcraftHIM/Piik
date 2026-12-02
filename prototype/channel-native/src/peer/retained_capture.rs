use super::*;
use std::collections::BTreeMap;
use std::sync::Mutex;

/// Owned by the site's Session across NativePeers generations. The controlling page
/// retains cancellation. The old Driver returns only committed, still-live captures.
#[derive(Clone, Default)]
pub(crate) struct RetainedCaptures(
    Arc<Mutex<BTreeMap<Uuid, HeldCapture>>>,
    Arc<tokio::sync::Mutex<Vec<JoinHandle<()>>>>,
);

struct HeldCapture {
    capture: PreparedSource,
    audio: crate::media::local::AudioProducer,
    publication: PublicationInfo,
    next: Option<(Uuid, Uuid)>,
    admitted: bool,
    confirmed: bool,
}

impl RetainedCaptures {
    pub(crate) fn candidates(&self, session: Uuid) -> Vec<(Uuid, PublicationInfo, Option<Uuid>, bool, bool)> {
        let mut held = self.0.lock().unwrap();
        held.iter_mut()
            .filter_map(|(id, capture)| {
                if capture.capture.producer.is_stopped() {
                    return None;
                }
                if capture.next.is_none_or(|(owner, _)| owner != session) {
                    let id = if capture.publication.session_id == session {
                        capture.publication.id
                    } else {
                        Uuid::new_v4()
                    };
                    capture.next = Some((session, id));
                    capture.admitted = false;
                    capture.confirmed = false;
                }
                let publication_id = capture.next.unwrap().1;
                let mut publication = capture.publication.clone();
                publication.id = publication_id;
                publication.session_id = session;
                let previous_id = (publication_id != capture.publication.id).then_some(capture.publication.id);
                Some((*id, publication, previous_id, capture.admitted, capture.confirmed))
            })
            .collect()
    }

    pub(crate) fn entered(&self, id: Uuid) {
        if let Some(c) = self.0.lock().unwrap().get_mut(&id) {
            c.admitted = true;
        }
    }

    pub(crate) fn confirmed(&self, id: Uuid) {
        if let Some(c) = self.0.lock().unwrap().get_mut(&id) {
            if let Some((session, publication)) = c.next {
                c.publication.session_id = session;
                c.publication.id = publication;
                c.confirmed = true;
            }
        }
    }

    pub(crate) fn current_publications(&self, session: Uuid) -> Vec<Uuid> {
        self.0
            .lock()
            .unwrap()
            .values()
            .filter(|c| !c.capture.producer.is_stopped())
            .filter_map(|c| {
                c.next
                    .filter(|(owner, _)| *owner == session)
                    .map(|(_, id)| id)
            })
            .collect()
    }

    pub(crate) fn stop(&self, id: Uuid) {
        if let Some(capture) = self.0.lock().unwrap().get(&id) {
            capture.capture.producer.stop();
            capture.audio.control.stop();
        }
    }

    pub(crate) async fn ended(&self) {
        let sources: Vec<_> = self
            .0
            .lock()
            .unwrap()
            .values()
            .filter_map(|c| {
                c.capture
                    .producer
                    .capture()
                    .map(|c| c.producer.control.clone())
            })
            .collect();
        if sources.is_empty() {
            return std::future::pending().await;
        }
        let waits: futures_util::stream::FuturesUnordered<_> =
            sources.iter().map(|c| c.stopped()).collect();
        futures_util::pin_mut!(waits);
        waits.next().await;
    }

    pub(crate) async fn reap(&self, all: bool) {
        let mut retiring = self.1.lock().await;
        let ids: Vec<_> = self
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, c)| all || c.capture.producer.is_stopped())
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            let item = self.0.lock().unwrap().remove(&id);
            if let Some(mut c) = item {
                c.capture.producer.stop();
                c.audio.control.stop();
                retiring.push(tokio::spawn(async move {
                    let result = c.capture.producer.close().await;
                    c.audio.close().await;
                    let _ = c.capture.ended.send(result.map_or(Ok(()), Err));
                }));
            }
        }
        while let Some(task) = retiring.last_mut() {
            let _ = task.await;
            retiring.pop();
        }
    }
}

impl Driver {
    #[cfg(all(test, target_os = "windows"))]
    pub(super) fn selected_fixture(&mut self, scope: CaptureScope, lifetime: CaptureLifetime) -> Result<SelectedFixture> {
        let publication = scope.publication_id;
        let producer = crate::media::local::tests::selected_video(publication)?;
        let id = producer.video;
        let feed = producer.source.get().unwrap().video().unwrap().clone();
        let control = producer.control.clone();
        let (binding, changed) = watch::channel(None);
        let (completion, ended) = oneshot::channel();
        self.local_producers.insert(
            id,
            PreparedSource {
                scope: scope.clone(),
                selected: true,
                prepared: vec![],
                ended: completion,
                producer: LocalProducer::Capture(CaptureProducer {
                    lifetime,
                    target: crate::capture::Target {
                        kind: crate::capture::TargetKind::Display,
                        source_id: "1".into(),
                        title: "Fixture".into(),
                        pid: 0,
                        creation_time: None,
                    },
                    binding,
                    producer,
                    pending_audio: None,
                    show_capture_border: false,
                }),
            },
        );
        self.capture_audio.insert(
            publication,
            (scope, crate::media::local::tests::active_audio_fixture()),
        );
        Ok(SelectedFixture {
            feed,
            control,
            changed,
            ended,
        })
    }
    pub(super) fn detach_sources(&mut self, retained: &RetainedCaptures) {
        self.relay.retain(&HashSet::new());
        let mut held = retained.0.lock().unwrap();
        let ids: Vec<_> = self
            .local_producers
            .iter()
            .filter_map(|(id, c)| {
                (c.selected && c.producer.capture().is_some_and(|video| video.lifetime == CaptureLifetime::PageControl) && !c.producer.is_stopped())
                    .then_some(*id)
            })
            .collect();
        for id in ids {
            let publication = self.local_producers[&id].scope.publication_id;
            let Some(info) = self
                .publications
                .get(&publication)
                .filter(|p| p.session_id == self.session)
                .cloned()
            else {
                continue;
            };
            let Some((_, audio)) = self.capture_audio.remove(&publication) else {
                continue;
            };
            let mut capture = self.local_producers.remove(&id).unwrap();
            let video = capture.producer.capture_mut().unwrap();
            if let Some((_, pending)) = video.pending_audio.take() {
                pending.stop();
            }
            video.producer.set_demands(Vec::new());
            video.producer.output.send_replace(None);
            audio.output.send_replace(None);
            self.inputs.end_source(publication);
            capture.prepared.clear();
            held.insert(
                id,
                HeldCapture {
                    capture,
                    audio,
                    publication: info,
                    next: None,
                    admitted: false,
                    confirmed: false,
                },
            );
        }
    }

    pub(super) async fn attach_retained(
        &mut self,
        retained: RetainedCaptures,
        id: Uuid,
        scope: CaptureScope,
    ) -> Result<()> {
        let admitted = self
            .snapshot
            .borrow()
            .as_ref()
            .is_some_and(|s| scope.is_current(s));
        anyhow::ensure!(
            admitted
                && self
                    .publications
                    .get(&scope.publication_id)
                    .is_some_and(|p| p.session_id == self.session
                        && p.room_id == scope.room_id
                        && p.kind == Kind::Screen),
            "publication_unavailable"
        );
        let mut held = {
            let mut entries = retained.0.lock().unwrap();
            anyhow::ensure!(
                entries
                    .get(&id)
                    .is_some_and(|c| c.next == Some((self.session, scope.publication_id))
                        && !c.capture.producer.is_stopped()),
                "capture_unavailable"
            );
            entries.remove(&id).unwrap()
        };
        let output = crate::media::local::CaptureOutput {
            publication: scope.publication_id,
            sources: self.ready_sources.clone(),
            events: self.events.clone(),
            relay: self.relay.clone(),
            bandwidth: self.bandwidth_changed.clone(),
        };
        let details = held.capture.producer.capture_mut().unwrap();
        let mut source = details
            .producer
            .source
            .get()
            .expect("committed capture has a proven source")
            .clone();
        source.publication_id = scope.publication_id;
        let input = self
            .inputs
            .source(scope.publication_id, id, details.target.clone())
            .unwrap_or(None);
        let (remote, input_state) = input.map_or((None, None), |(r, s)| (Some(r), Some(s)));
        details.binding.send_replace(Some(CaptureBinding {
            scope: scope.clone(),
            session_id: self.session,
            remote,
            input_state,
        }));
        details.producer.output.send_replace(Some(output.clone()));
        held.audio.output.send_replace(Some(output));
        held.capture.scope = scope.clone();
        self.local_producers.insert(id, held.capture);
        self.capture_audio
            .insert(scope.publication_id, (scope, held.audio));
        self.source_ready(SourceReady {
            source,
            media: InitialMedia::AttachedVideo,
        })
        .await;
        Ok(())
    }
}
