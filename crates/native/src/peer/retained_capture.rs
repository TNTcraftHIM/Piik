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
    control_off: bool,
    audio: crate::media::local::AudioProducer,
    publication: PublicationInfo,
    next: Option<(Uuid, Uuid)>,
    admitted: bool,
    confirmed: bool,
}

impl RetainedCaptures {
    pub(crate) fn is_sharing(&self) -> bool {
        self.0.lock().unwrap().values().any(|held| !held.capture.producer.is_stopped())
    }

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
                // The room snapshot may predate the last successful encoder edit.
                publication.video_settings = capture.capture.producer.capture()?.producer.control.publication_settings();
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
    pub(super) fn selected_fixture(&mut self, scope: CaptureScope, lifetime: CaptureLifetime, mode: crate::capture::VideoCodecMode) -> Result<SelectedFixture> {
        let publication = scope.publication_id;
        let producer = crate::media::local::tests::selected_video(publication, mode)?;
        let id = producer.video;
        let feed = producer.source.borrow().as_ref().unwrap().video().unwrap().clone();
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
                    stage_system_audio: false,
                    show_capture_border: false,
                    show_cursor: None,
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
            let control_off = self.inputs.end_source(publication);
            capture.prepared.clear();
            held.insert(
                id,
                HeldCapture {
                    capture,
                    control_off,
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
        details.producer.output.send_replace(Some(output.clone()));
        let mut source = details
            .producer
            .source
            .borrow()
            .as_ref()
            .expect("committed capture has a proven source")
            .clone();
        source.publication_id = scope.publication_id;
        let input = self
            .inputs
            .source(scope.publication_id, id, details.target.clone(), held.control_off)
            .unwrap_or(None);
        let (remote, input_state) = input.map_or((None, None), |(r, s)| (Some(r), Some(s)));
        details.binding.send_replace(Some(CaptureBinding {
            scope: scope.clone(),
            session_id: self.session,
            remote,
            input_state,
        }));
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

#[cfg(all(test, windows))]
#[tokio::test]
async fn capture_retries_one_shared_derived_feed_until_adoption_or_retirement() -> Result<()> {
    use crate::capture::{Encoding, VideoCodec, VideoCodecMode};
    use crate::media::{encodings::{Encodings, EncodingRequest, VideoDemand}, video::{EncodingDemand, Input, VideoAllocation}};
    use futures_util::{FutureExt, StreamExt};

    let (mut driver, _events, _commands, _stop) = super::tests::driver();
    let scope = CaptureScope { room_id: "room".into(), publication_id: Uuid::new_v4(), binding_id: Uuid::new_v4() };
    let fixture = driver.selected_fixture(scope, CaptureLifetime::PageControl, VideoCodecMode::Vp8)?;
    let producer = &driver.local_producers.values().next().unwrap().producer.capture().unwrap().producer;
    let original = &fixture.feed;
    let original_requests = original.requests();
    let mut pool = Encodings::new(original.time(), original.changed());
    let readers = [(); 3].map(|_| Input::new(original.time(), original.changed()));
    let mut demands: Vec<_> = readers.iter().map(|reader| VideoDemand {
        output: Uuid::new_v4(),
        rid: String::new(),
        input: Arc::downgrade(reader),
        codecs: Arc::from([]),
        can_receive_large_h264: false,
        source: Some(original.clone()),
        allocation: VideoAllocation { forwarding: EncodingDemand::Limited(300_000), encoder_bps: 300_000 },
        encoding: EncodingRequest::Encode(VideoCodec::Vp8, 300_000.try_into().unwrap()),
    }).collect();
    producer.set_demands(demands.clone());
    let now = std::time::Instant::now();
    let frame = |n: u64, keyframe| crate::EncodedFrame {
        bytes: if keyframe { vec![0x30, 0, 0, 0x9d, 1, 0x2a, 16, 0, 16, 0, 1] } else { vec![1] },
        presentation_time: now + std::time::Duration::from_millis(n * 40),
        keyframe,
        vp8: None,
    };
    let mut worker = Some(Encoding::with_test_frame(frame(1, true)));
    assert!(pool.reconcile(&demands, None, |_, _| Ok(worker.take().unwrap())).await.is_empty());
    assert!(futures_util::poll!(pool.pumps.next()).is_pending());
    let [healthy, a, b] = readers;
    let (derived, _) = healthy.recv_with_source().now_or_never().flatten().unwrap();
    assert!(!derived.same(original));
    assert_eq!(derived.origin(), crate::media::video::EncodingOrigin::CaptureDerived);
    for reader in [&a, &b] {
        assert!(reader.recv_with_source().now_or_never().flatten().unwrap().0.same(&derived));
        reader.set_active(false);
        reader.set_active(true);
    }
    let mut requests = derived.requests();
    let before = *requests.borrow();
    let mut first = std::pin::pin!(a.recv());
    let mut second = std::pin::pin!(b.recv());
    // Dependent frames keep the incumbent playing while the requested key is absent.
    for n in 2..=26 {
        derived.write(frame(n, false));
        assert!(!healthy.recv().now_or_never().flatten().unwrap().keyframe);
        assert!(futures_util::poll!(first.as_mut()).is_pending());
        assert!(futures_util::poll!(second.as_mut()).is_pending());
    }
    assert!(!requests.has_changed()?);
    driver.request_pending_keyframes();
    assert_eq!(*requests.borrow_and_update(), before + 1, "one retry for both readers");
    assert!(!original_requests.has_changed()?);
    derived.write(frame(27, true));
    assert!(first.now_or_never().flatten().unwrap().keyframe);
    assert!(second.now_or_never().flatten().unwrap().keyframe);
    driver.request_pending_keyframes();
    assert!(!requests.has_changed()?);

    // The capture worker re-resolves each RID from the current source.
    // Its active choice may be newer than the driver's per-RID projection.
    a.set_active(false);
    a.set_active(true);
    requests.borrow_and_update();
    demands[1].encoding = EncodingRequest::Paused;
    producer.set_demands(demands.clone());
    driver.request_pending_keyframes();
    assert!(requests.has_changed()?);
    requests.borrow_and_update();

    // Stop as soon as the whole output loses its grant, even before the
    // worker reconciles its readers.
    demands[1].allocation.forwarding = EncodingDemand::Paused;
    producer.set_demands(demands);
    driver.request_pending_keyframes();
    assert!(!requests.has_changed()?);
    producer.set_demands(Vec::new());
    assert!(pool.reconcile(&[], None, |_, _| unreachable!()).await.is_empty());
    assert!(!pool.has_derived());
    // Retirement itself wakes the pump. No later tick may request another picture.
    requests.borrow_and_update();
    driver.request_pending_keyframes();
    assert!(!requests.has_changed()?);
    assert!(!original_requests.has_changed()?);
    pool.stop().await;
    driver.close().await?;
    Ok(())
}

#[cfg(all(test, windows))]
#[tokio::test]
async fn queued_raw_source_ready_uses_the_current_capture_feed() -> Result<()> {
    use super::tests::support::{h264, Fixture};
    let mut fixture = Fixture::new(h264()).await?;
    let result = async {
        let driver = &mut fixture.driver;
        let mut publication = fixture.publication.clone();
        publication.id = Uuid::new_v4();
        publication.session_id = driver.session;
        let scope = CaptureScope { room_id: publication.room_id.clone(), publication_id: publication.id, binding_id: Uuid::new_v4() };
        driver.publications.insert(publication.id, publication);
        let retained = driver.selected_fixture(scope.clone(), CaptureLifetime::PageControl, crate::capture::VideoCodecMode::Vp8)?;
        let producer = driver.local_producers.values().find(|p| p.scope.publication_id == scope.publication_id).unwrap()
            .producer.capture().unwrap();
        let old = producer.producer.source.borrow().clone().unwrap();
        let live = crate::media::video::Video::new(retained.feed.time(), retained.feed.changed());
        live.set_codec(h264())?;
        producer.producer.source.send_replace(Some(Source { feed: SourceFeed::Video(live.clone()), ..old.clone() }));
        let reader = live.subscribe();
        let id = old.id;
        driver.source_ready(SourceReady { source: old, media: InitialMedia::Video(crate::EncodedFrame {
            bytes: vec![1], vp8: None, presentation_time: std::time::Instant::now(), keyframe: true,
        }, None) }).await;
        assert!(driver.sources[&id].video().unwrap().same(&live));
        assert!(futures_util::poll!(Box::pin(reader.recv())).is_pending(), "old AU crossed into new feed");
        Ok(())
    }.await;
    fixture.close().await;
    result
}
