//! One external encoded stream uses the ordinary local-source and output owners.
use super::*;
use crate::media::{
    clock::{InputClock, SourceTime},
    incoming::Incoming, supported,
};
use futures_util::{future::BoxFuture, stream::FuturesUnordered, FutureExt};

pub(super) struct Producer {
    pub control: ExternalControl,
    pub(super) diagnostic_transport: Option<(Uuid, Uuid)>,
    video: Uuid,
    audio: Option<Uuid>,
    task: Option<JoinHandle<Option<String>>>,
    joining: Option<oneshot::Sender<()>>,
}
impl Producer {
    #[cfg(test)]
    pub(super) fn fixture(video: Uuid) -> Self {
        Self {
            control: ExternalControl(watch::channel(None).0, Default::default()),
            diagnostic_transport: None,
            video,
            audio: None,
            task: None,
            joining: None,
        }
    }
    pub fn owns(&self, id: Uuid, kind: MediaKind) -> bool {
        self.source_id(kind) == Some(id)
    }
    pub(super) fn source_id(&self, kind: MediaKind) -> Option<Uuid> {
        match kind {
            MediaKind::Video => Some(self.video),
            MediaKind::Audio => self.audio,
        }
    }
    pub(super) fn retire_audio(&mut self, id: Uuid) {
        if self.audio == Some(id) {
            self.audio = None;
        }
    }
    pub fn is_stopped(&self) -> bool {
        self.control.is_stopped()
    }
    pub fn stop(&self) {
        self.control.stop();
    }
    pub async fn close(&mut self) -> Option<String> {
        self.stop();
        if let Some(joining) = self.joining.take() {
            let _ = joining.send(());
        }
        if let Some(task) = self.task.as_mut() {
            let result = (&mut *task).await;
            self.task = None;
            match result {
                Ok(error) => error,
                Err(error) if error.is_panic() => Some("external_input_failed".into()),
                Err(error) => Some(error.to_string()),
            }
        } else {
            None
        }
    }
}

impl Driver {
    pub(super) async fn prepare_external(
        &mut self,
        scope: CaptureScope,
        replaces: Option<Uuid>,
        offer: String,
    ) -> Result<PreparedExternal> {
        self.cancelled_audio().await;
        self.check_local_preparation(&scope, replaces)?;
        let accepted = self.transport.accept_local_input(&offer).await?;
        let diagnostic_transport = Some((accepted.transport.pair, accepted.transport.instance));
        let answer = accepted.answer.clone();
        let video = Uuid::new_v4();
        let audio = Uuid::new_v4();
        let control = ExternalControl(watch::channel(None).0, Default::default());
        let (ready, started) = oneshot::channel();
        let (ended, completed) = oneshot::channel();
        let (joining, joined) = oneshot::channel();
        let task = tokio::spawn(run(
            accepted,
            scope.publication_id,
            video,
            audio,
            control.clone(),
            ready,
            self.ready_sources.clone(),
            self.events.clone(),
            self.relay.clone(),
            self.cancel.clone(),
            joined,
        ));
        self.local_producers.insert(
            video,
            PreparedSource {
                scope: scope.clone(),
                selected: false,
                prepared: Vec::new(),
                ended,
                producer: LocalProducer::External(Producer {
                    control: control.clone(),
                    diagnostic_transport,
                    video,
                    audio: Some(audio),
                    task: Some(task),
                    joining: Some(joining),
                }),
            },
        );
        Ok(PreparedExternal {
            answer,
            lease: ExternalLease {
                id: video,
                session_id: self.session,
                scope,
                ready: started,
                ended: Some(completed),
                control,
            },
        })
    }
}

async fn run(
    mut input: transport::AcceptedInput,
    publication: Uuid,
    video: Uuid,
    audio: Uuid,
    control: ExternalControl,
    ready: oneshot::Sender<Result<()>>,
    sources: mpsc::Sender<SourceReady>,
    events: mpsc::Sender<Event>,
    relay: Relay,
    mut cancelled: watch::Receiver<bool>,
    mut joined: oneshot::Receiver<()>,
) -> Option<String> {
    let mut stopped = control.0.subscribe();
    let mut ready = Some(ready);
    let clock = Arc::new(InputClock::default());
    let mut readers: FuturesUnordered<BoxFuture<'static, (MediaKind, Result<()>)>> =
        FuturesUnordered::new();
    // The transport and the completion belong to this task, even if a reader unwinds.
    let outcome = std::panic::AssertUnwindSafe(async {
        loop {
            tokio::select! {
                _ = cancelled.wait_for(|cancelled| *cancelled).map(|_| ()) => break Ok(()),
                _ = stopped.wait_for(Option::is_some).map(|_| ()) => {
                    match *stopped.borrow() {
                        Some("room_unavailable") => break Err(anyhow!("room_unavailable")),
                        _ => break Ok(()),
                    }
                },
                _ = input.ended.changed() => {
                    break input.ended.borrow().clone().unwrap_or(Err("external_input_ended".into())).map_err(anyhow::Error::msg);
                },
                next = readers.next(), if !readers.is_empty() => {
                    if let Some((kind, result)) = next {
                        if kind == MediaKind::Video { break result; }
                        // Audio has its own output lifetime; it cannot end a working picture.
                        report_audio_end(&events, publication, audio, &mut cancelled, &mut stopped).await;
                    }
                },
                track = input.tracks.recv() => {
                    let Some(track) = track else { break Err(anyhow!("external_input_ended")) };
                    let kind = track.kind;
                    let first_frame = if kind == MediaKind::Video { ready.take() } else { None };
                    let sources = sources.clone(); let relay = relay.clone(); let control = control.clone();
                    let clock = clock.clone();
                    readers.push(async move {
                        (kind, receive_track(track, publication, if kind == MediaKind::Video { video } else { audio }, sources, relay, first_frame, control, clock).await)
                    }.boxed());
                },
            }
        }
    }).catch_unwind().await;
    // Close transport and its socket readers before reporting this generation ended.
    let closed = input.transport.close().await;
    drop(readers);
    control.stop();
    let (result, panic) = match outcome {
        Ok(result) => (result, None),
        Err(payload) => (Err(anyhow!("external_input_failed")), Some(payload)),
    };
    let error = result.and(closed).err().map(|error| {
        log::warn!("Native external input ended: {error:#}");
        failure_reason(&error).to_owned()
    });
    if let Some(ready) = ready {
        let _ = ready.send(Err(anyhow!(error
            .clone()
            .unwrap_or_else(|| "external_input_ended".into()))));
    }
    if !*cancelled.borrow() {
        tokio::select! {
            _ = events.send(Event::CaptureEnded { publication_id: publication, source: video }) => {},
            _ = cancelled.wait_for(|cancelled| *cancelled).map(|_| ()) => {},
            _ = &mut joined => {},
        }
    }
    if let Some(payload) = panic { std::panic::resume_unwind(payload); }
    error
}

async fn report_audio_end(
    events: &mpsc::Sender<Event>,
    publication: Uuid,
    audio: Uuid,
    cancelled: &mut watch::Receiver<bool>,
    stopped: &mut watch::Receiver<Option<&'static str>>,
) {
    tokio::select! {
        _ = events.send(Event::CaptureAudioEnded { publication_id: publication, source: audio }) => {},
        _ = cancelled.wait_for(|value| *value) => {},
        _ = stopped.wait_for(Option::is_some) => {},
    }
}

fn failure_reason(error: &anyhow::Error) -> &'static str {
    if error.is::<crate::media::UnsupportedH264Format>() {
        "external_video_format_unsupported"
    } else {
        match error.to_string().as_str() {
            "room_unavailable" => "room_unavailable",
            "external_video_offer_unsupported" => "external_video_offer_unsupported",
            _ => "external_input_failed",
        }
    }
}

struct VideoInputAdmission {
    source: Uuid,
    count: u64,
}

impl VideoInputAdmission {
    fn sample(&self, phase: &str) {
        crate::diagnostics::video_input_admission(self.source, self.count, phase);
    }
}

impl Drop for VideoInputAdmission {
    fn drop(&mut self) {
        self.sample("ended");
    }
}

async fn receive_track(
    track: Track,
    publication: Uuid,
    id: Uuid,
    sources: mpsc::Sender<SourceReady>,
    relay: Relay,
    mut ready: Option<oneshot::Sender<Result<()>>>,
    control: ExternalControl,
    clock: Arc<InputClock>,
) -> Result<()> {
    let result = async {
    let kind = track.kind;
    let ssrc = track.first_ssrc;
    let codec = track.first_codec.rtp_codec.clone();
    let codec_error = if kind == MediaKind::Video {
        "external_video_offer_unsupported"
    } else {
        "external_codec_unsupported"
    };
    anyhow::ensure!(supported(&codec, kind), "{codec_error}");
    let h264 = codec.mime_type.eq_ignore_ascii_case("video/H264");
    let mut video_admission = (kind == MediaKind::Video)
        .then(|| VideoInputAdmission { source: id, count: 0 });
    let mut timing = clock.track(kind, codec.clock_rate);
    if let Some(initial) = track.report(ssrc).lock().unwrap().clone() {
        timing.update(initial);
    }
    let mut source = Source {
        id,
        publication_id: publication,
        origin: SourceOrigin::Local,
        kind,
        feed: SourceFeed::Rtp {
            codec: codec.clone(),
            report: timing.report.clone(),
        },
        layers: None,
    };
    let mut incoming: Option<Incoming> = None;
    let mut requests: Option<watch::Receiver<u64>> = None;
    let changed = Arc::new(Notify::new());
    let mut first = true;
    loop {
        let event = tokio::select! {
            event = track.poll() => match event { Some(event) => event, None => break },
            _ = async { match requests.as_mut() { Some(requests) => { let _ = requests.changed().await; }, None => std::future::pending().await } } => {
                track.request_keyframe(ssrc).await?;
                continue;
            },
        };
        match event {
            TrackEvent::End => break,
            TrackEvent::Report(reports) => {
                let mut matched = false;
                for (received, at) in reports {
                    if received.ssrc == ssrc {
                        timing.update((received, at));
                        matched = true;
                    }
                }
                if let Some(admission) = video_admission.as_ref().filter(|_| matched) {
                    admission.sample("sample");
                }
                if kind == MediaKind::Video
                    && incoming.as_ref().is_none_or(Incoming::waiting_for_keyframe)
                {
                    if let Some(requests) = &mut requests {
                        requests.mark_unchanged();
                    }
                    track.request_keyframe(ssrc).await?;
                }
            }
            TrackEvent::Rtp(packet, sequence, time, received_codec) => {
                if packet.header.ssrc != ssrc {
                    continue;
                }
                anyhow::ensure!(
                    packet.payload.is_empty() || crate::media::compatible(&codec, &received_codec),
                    "{codec_error}"
                );
                let at = if packet.payload.is_empty() {
                    None
                } else {
                    let Some(at) = timing.observe(packet.header.timestamp, Instant::now()) else { continue };
                    Some(at)
                };
                if kind == MediaKind::Video {
                    if incoming.is_none() {
                        let Some(at) = at else {
                            continue;
                        };
                        let input = Incoming::external(
                            &codec.mime_type,
                            SourceTime::incoming(at, packet.header.timestamp, timing.report.clone()),
                            changed.clone(),
                        );
                        requests = Some(input.video().requests());
                        input.video().request_keyframe();
                        incoming = Some(input);
                    }
                    let input = incoming.as_mut().unwrap();
                    input.push(sequence, time, packet);
                    while let Some(mut frame) = input.pop()? {
                        if h264 {
                            // The RTP payloader omits filler. Charge only the picture
                            // that can be forwarded, while SDK ingress counts the wire.
                            crate::media::h264::strip_filler(&mut frame.bytes)?;
                        }
                        let admission = video_admission.as_mut().unwrap();
                        admission.count += 1;
                        if first {
                            admission.sample("first");
                            first = false;
                            source.feed = SourceFeed::Video(input.video().clone());
                            sources
                                .send(SourceReady {
                                    source: source.clone(),
                                    media: InitialMedia::Video(frame, ready.take()),
                                })
                                .await?;
                        } else {
                            input.video().write(frame);
                        }
                    }
                } else {
                    if at.is_none() && (first || !packet.header.padding) {
                        continue;
                    }
                    if first {
                        first = false;
                        sources
                            .send(SourceReady {
                                source: source.clone(),
                                media: InitialMedia::Rtp(vec![packet]),
                            })
                            .await?;
                    } else {
                        relay.write(id, packet);
                    }
                }
            }
        }
    }
    Ok(())
    }.await;
    // Both completion paths describe the same producer failure, whichever the page polls first.
    if let Err(error) = &result {
        control.record_failure(error);
    }
    if let Some(ready) = ready.take() {
        let reason = result
            .as_ref()
            .err()
            .map(failure_reason)
            .unwrap_or("external_input_failed");
        let _ = ready.send(Err(anyhow!(reason)));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer::tests::support::{endpoint, h264, send, sps, video_payloads, Fixture};
    use anyhow::ensure;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn external_sender_handoff_keeps_output_and_rejects_stale_failure() -> Result<()> {
        for compatible in [true, false] {
            let mut f = Fixture::new(h264()).await?;
            let result = async {
                let publication = f.publication.id;
                let pair = f.sink;
                f.publication.session_id = f.driver.session;
                f.plans.retain(|plan| plan.id == pair);
                f.parents.clear();
                let flow = &mut f.plans[0].outgoing;
                flow.truncate(1);
                flow[0].input_flow_id = None;
                let key = (flow[0].id, MediaKind::Video);
                f.driver.update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![]).await;
                let scope = CaptureScope {
                    publication_id: publication,
                    room_id: f.publication.room_id.clone(),
                    binding_id: Uuid::new_v4(),
                };
                let frame = || crate::EncodedFrame {
                    bytes: [vec![0, 0, 0, 1], sps(),
                        vec![0, 0, 0, 1, 0x68, 0xce, 0x33, 0, 0, 0, 1, 0x65, 0xb8],
                        vec![0x55; 700]].concat(),
                    presentation_time: Instant::now(),
                    keyframe: true,
                    vp8: None,
                };
                let mut incumbent = None;
                for generation in 0..2 {
                    let id = Uuid::new_v4();
                    f.driver.local_producers.insert(id, PreparedSource {
                        scope: scope.clone(), selected: false, prepared: vec![],
                        ended: oneshot::channel().0,
                        producer: LocalProducer::External(Producer::fixture(id)),
                    });
                    let now = Instant::now();
                    let video = crate::media::video::Video::new(
                        SourceTime::local(now, rtc_shared::time::SystemInstant::now(now)),
                        Arc::new(Notify::new()),
                    );
                    video.set_codec(if generation == 0 || compatible {
                        h264()
                    } else {
                        RtpCodec::h264([0x64, 0, 0x1f])
                    })?;
                    f.driver.source_ready(SourceReady {
                        source: Source { id, publication_id: publication, origin: SourceOrigin::Local,
                            kind: MediaKind::Video, feed: SourceFeed::Video(video.clone()), layers: None },
                        media: InitialMedia::Video(frame(), None),
                    }).await;
                    if compatible {
                        if let Some((source, output)) = incumbent {
                            f.driver.events.send(Event::OutputFailed { pair, key, source, output }).await?;
                        }
                    }
                    f.driver.commit_capture(id, CaptureLifetime::NetworkSession, false).await?;
                    if let Some((old_source, old_output)) = incumbent {
                        let output = f.driver.pairs[&pair].outputs[&key].id;
                        ensure!((old_output == output) == compatible, "incorrect sender reuse");
                        ensure!(f.driver.pairs[&pair].outputs[&key].source == id);
                        if compatible {
                            let failure = tokio::time::timeout(Duration::from_secs(3), async {
                                loop {
                                    let event = f.events.recv().await.context("driver events closed")?;
                                    if matches!(event, Event::OutputFailed { source, output, .. }
                                        if source == old_source && output == old_output) {
                                        break Ok::<_, anyhow::Error>(event);
                                    }
                                }
                            }).await??;
                            f.driver.event(failure).await?;
                            ensure!(f.driver.pairs[&pair].outputs[&key].source == id);
                            tokio::time::timeout(Duration::from_secs(12), async {
                                while !f.driver.pairs[&pair].outputs[&key].delivered.load(Ordering::Relaxed) {
                                    video.write(frame());
                                    f.step().await?;
                                }
                                Ok::<_, anyhow::Error>(())
                            }).await??;
                            let (_, stream) = f.output(key.0, key.1);
                            let (track, ssrc, _) = f.observed(&stream, MediaKind::Video)
                                .context("retained viewer track")?;
                            let mut requests = video.requests();
                            f.tracks[&track].request_keyframe(ssrc).await?;
                            // No Driver turns run while waiting. This request must
                            // reach this source through the retained carrier's RTCP.
                            tokio::time::timeout(Duration::from_secs(3), requests.changed()).await??;
                            // The retained carrier now fails a real successor write.
                            f.driver.pairs[&pair].pc.retire_output(output).await?;
                            video.write(frame());
                            let failure = tokio::time::timeout(Duration::from_secs(3), async {
                                loop {
                                    let event = f.events.recv().await.context("driver events closed")?;
                                    if matches!(event, Event::OutputFailed { output: failed, .. } if failed == output) {
                                        break Ok::<_, anyhow::Error>(event);
                                    }
                                }
                            }).await??;
                            ensure!(matches!(failure, Event::OutputFailed { source, .. } if source == id));
                            f.driver.event(failure).await?;
                            ensure!(!f.driver.pairs[&pair].outputs.contains_key(&key));
                            ensure!(f.driver.pairs[&pair].rejected_source(&key) == Some(&id));
                        }
                    } else {
                        let (output, stream) = f.output(key.0, key.1);
                        incumbent = Some((id, output));
                        tokio::time::timeout(Duration::from_secs(12), async {
                            while f.observed(&stream, MediaKind::Video).is_none() {
                                video.write(frame());
                                f.step().await?;
                            }
                            Ok::<_, anyhow::Error>(())
                        }).await??;
                    }
                }
                Ok(())
            }.await;
            f.close().await;
            result?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn stopping_external_input_releases_backpressured_audio_end() {
        let (events, _receiver) = mpsc::channel(1);
        let _capacity = events.reserve().await.unwrap();
        let (_session, mut cancelled) = watch::channel(false);
        let control = ExternalControl(watch::channel(None).0, Default::default());
        let mut stopped = control.0.subscribe();
        let report = report_audio_end(
            &events,
            Uuid::new_v4(),
            Uuid::new_v4(),
            &mut cancelled,
            &mut stopped,
        );
        tokio::pin!(report);
        assert!(futures_util::poll!(&mut report).is_pending());
        control.stop();
        assert!(futures_util::poll!(&mut report).is_ready());
    }

    #[tokio::test]
    async fn audio_end_before_ready_retires_only_that_external_source() -> Result<()> {
        let (mut driver, mut events, mut commands, _stop) = crate::peer::tests::driver();
        let (sources, mut ready) = mpsc::channel(2);
        driver.ready_sources = sources;
        let publication = Uuid::new_v4();
        let video_id = Uuid::new_v4();
        let audio_id = Uuid::new_v4();
        let control = ExternalControl(watch::channel(None).0, Default::default());
        let (joining, joined) = oneshot::channel();
        let (ended, _ended) = oneshot::channel();
        driver.local_producers.insert(
            video_id,
            PreparedSource {
                scope: CaptureScope {
                    publication_id: publication,
                    room_id: "owned".into(),
                    binding_id: Uuid::new_v4(),
                },
                selected: true,
                prepared: vec![],
                ended,
                producer: LocalProducer::External(Producer {
                    control: control.clone(),
                    diagnostic_transport: None,
                    video: video_id,
                    audio: Some(audio_id),
                    task: Some(tokio::spawn(async move {
                        let _ = joined.await;
                        None
                    })),
                    joining: Some(joining),
                }),
            },
        );
        driver.publications.insert(
            publication,
            PublicationInfo {
                id: publication,
                room_id: "owned".into(),
                session_id: driver.session,
                user_id: Uuid::new_v4(),
                kind: piik_core::wire::Kind::Screen,
                paused: false,
                audience: vec![],
                video_settings: None,
                screen: Some(piik_core::wire::ScreenInfo {
                    predecessor: None,
                    direct_limit: None,
                    source: Default::default(),
                    title: None,
                }),
            },
        );
        let now = Instant::now();
        let video = crate::media::video::Video::new(
            SourceTime::local(now, rtc_shared::time::SystemInstant::now(now)),
            Arc::new(Notify::new()),
        );
        video.set_codec(h264())?;
        let result = async {
            driver.source_ready(SourceReady {
                source: Source { id: video_id, publication_id: publication, origin: SourceOrigin::Local,
                    kind: MediaKind::Video, feed: SourceFeed::Video(video.clone()), layers: None },
                media: InitialMedia::Video(crate::EncodedFrame { bytes: vec![1], presentation_time: now,
                    keyframe: true, vp8: None }, None),
            }).await;
            // A predecessor's audio event cannot withdraw this generation's source.
            driver.event(Event::CaptureAudioEnded { publication_id: publication, source: Uuid::new_v4() }).await?;
            anyhow::ensure!(driver.local_producers[&video_id].producer.owns(audio_id, MediaKind::Audio));
            driver.ready_sources.send(SourceReady {
                source: Source { id: audio_id, publication_id: publication, origin: SourceOrigin::Local,
                    kind: MediaKind::Audio, layers: None, feed: SourceFeed::Rtp {
                        codec: codec(), report: Default::default(),
                    } },
                media: InitialMedia::Rtp(vec![]),
            }).await.map_err(|_| anyhow!("fixture Ready queue closed"))?;
            driver.events.send(Event::CaptureAudioEnded { publication_id: publication, source: audio_id }).await?;
            driver.event(events.recv().await.context("audio End")?).await?;
            anyhow::ensure!(!driver.sources.contains_key(&audio_id), "ended audio was not removed");
            driver.source_ready(ready.recv().await.context("late audio Ready")?).await;
            let resurrected = driver.sources.contains_key(&audio_id);
            let output = video.subscribe();
            video.write(crate::EncodedFrame { bytes: vec![2], presentation_time: now + Duration::from_millis(1),
                keyframe: true, vp8: None });
            anyhow::ensure!(output.recv().await.context("video stopped")?.bytes == [2]);
            let video_alive = driver.sources.contains_key(&video_id)
                && driver.local_producers[&video_id].producer.owns(video_id, MediaKind::Video)
                && !control.is_stopped();
            let whole_publication_failed = commands.try_recv().is_ok();
            anyhow::ensure!(video_alive && driver.capture_audio.is_empty() && !whole_publication_failed, "optional audio ended its picture owner");
            anyhow::ensure!(!resurrected, "late Ready reinstalled the ended OBS audio source");
            Ok(())
        }.await;
        for (_, mut capture) in driver.local_producers.drain() {
            capture.producer.close().await;
        }
        for (_, mut producer) in driver.derived.drain() {
            producer.stop().await;
        }
        driver.bytes.close().await;
        driver.transport.close().await;
        result
    }

    #[tokio::test]
    async fn external_reader_unwind_closes_transport_before_reporting_once() -> Result<()> {
        use tokio::time::{timeout, Duration};
        #[derive(Clone, Copy, PartialEq)]
        enum End { Normal, Cancel, Reading, Selected }
        for case in [End::Normal, End::Cancel, End::Reading, End::Selected] {
            let (mut driver, mut events, mut commands, stop) = crate::peer::tests::driver();
            let (transport, closing) = transport::external_close_gate();
            let (send, tracks) = mpsc::channel(1);
            let (end, ended) = watch::channel(None);
            let input = transport::AcceptedInput { answer: String::new(), transport, tracks, ended };
            let (publication, video) = (Uuid::new_v4(), Uuid::new_v4());
            let mut actor = Producer::fixture(video);
            let control = actor.control.clone();
            let (ready, started) = oneshot::channel();
            let (joining, joined) = oneshot::channel();
            match case {
                End::Cancel => { stop.send_replace(true); }
                End::Normal => { end.send_replace(Some(Ok(()))); }
                _ => ensure!(send.try_send(transport::interrupted_input_track(&input.transport, h264())).is_ok()),
            }
            actor.task = Some(tokio::spawn(run(input, publication, video, Uuid::new_v4(), control.clone(),
                ready, driver.ready_sources.clone(), driver.events.clone(), driver.relay.clone(), driver.cancel.clone(), joined)));
            actor.joining = Some(joining);
            let mut actor = Some(actor);
            let (ended, completion) = oneshot::channel();
            if matches!(case, End::Normal | End::Selected) {
                driver.local_producers.insert(video, PreparedSource {
                    scope: CaptureScope { publication_id: publication, room_id: "fixture".into(), binding_id: Uuid::new_v4() },
                    selected: true, prepared: vec![], ended, producer: LocalProducer::External(actor.take().unwrap()),
                });
                driver.sources.insert(video, Source {
                    id: video, publication_id: publication, origin: SourceOrigin::Local, kind: MediaKind::Video,
                    layers: None, feed: SourceFeed::Rtp { codec: h264(), report: Default::default() },
                });
            }
            let ack = timeout(Duration::from_secs(2), closing).await?.context("missing transport removal")?;
            ensure!(!control.is_stopped() && events.try_recv().is_err());
            ack.send(()).unwrap();
            if let Some(mut actor) = actor {
                let exit = actor.task.take().unwrap().await;
                ensure!(control.is_stopped() && !matches!(started.await, Ok(Ok(()))));
                if case == End::Reading {
                    ensure!(exit.unwrap_err().is_panic());
                    ensure!(matches!(events.try_recv(), Ok(Event::CaptureEnded { publication_id, source })
                        if publication_id == publication && source == video));
                } else {
                    ensure!(exit?.is_none());
                }
            } else {
                let event = timeout(Duration::from_secs(2), events.recv()).await?.context("missing external exit")?;
                ensure!(matches!(&event, Event::CaptureEnded { publication_id, source }
                    if *publication_id == publication && *source == video));
                timeout(Duration::from_secs(2), driver.event(event)).await??;
                let expected = (case == End::Selected).then(|| "external_input_failed".to_owned());
                ensure!(completion.await?.err() == expected && control.is_stopped());
                ensure!(!driver.local_producers.contains_key(&video) && !driver.sources.contains_key(&video));
                ensure!(matches!(commands.try_recv(), Ok(NativeEvent::CaptureEnded { publication_id, error })
                    if publication_id == publication && error == expected));
            }
            ensure!(events.try_recv().is_err() && commands.try_recv().is_err());
            driver.close().await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_external_close_retains_its_actor_join() {
        use std::future::Future;
        let (release, blocked) = oneshot::channel::<()>();
        let (finished, finished_rx) = oneshot::channel();
        let (joining, joined) = oneshot::channel();
        let mut producer = Producer {
            control: ExternalControl(watch::channel(None).0, Default::default()),
            diagnostic_transport: None,
            video: Uuid::new_v4(),
            audio: Some(Uuid::new_v4()),
            joining: Some(joining),
            task: Some(tokio::spawn(async move {
                joined.await.unwrap();
                blocked.await.unwrap();
                let _ = finished.send(());
                Some("actor-finished".to_owned())
            })),
        };
        let mut first = Box::pin(producer.close());
        assert!(
            std::future::poll_fn(|cx| {
                std::task::Poll::Ready(first.as_mut().poll(cx).is_pending())
            })
            .await
        );
        drop(first);
        let mut second = Box::pin(producer.close());
        let premature = std::future::poll_fn(|cx| {
            std::task::Poll::Ready(match second.as_mut().poll(cx) {
                std::task::Poll::Pending => None,
                std::task::Poll::Ready(result) => Some(result),
            })
        })
        .await;
        release.send(()).unwrap();
        finished_rx.await.unwrap();
        let result = match premature.as_ref() {
            Some(result) => result.clone(),
            None => second.await,
        };
        assert!(
            premature.is_none(),
            "second close returned before external actor completion"
        );
        assert_eq!(result.as_deref(), Some("actor-finished"));
    }


    #[test]
    fn unsupported_obs_video_retains_the_actionable_error() {
        assert_eq!(failure_reason(&anyhow!("external_video_offer_unsupported")), "external_video_offer_unsupported");
        assert_eq!(failure_reason(&anyhow!("external_codec_unsupported")), "external_input_failed");
        let error = anyhow::Error::new(crate::media::UnsupportedH264Format([0x6e, 0, 0x34]))
            .context("external input first complete access unit");
        assert_eq!(failure_reason(&error), "external_video_format_unsupported");
        assert!(format!("{error:#}").contains("High 10 profile"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unsupported_sps_fact_precedes_both_ready_and_ended_completions() -> Result<()> {
        // libx264 High 3.1, 320x180 8-bit monochrome.
        let high_mono = [0x67, 0x64, 0, 0x1f, 0xf3, 0x65, 5, 6, 0x7e, 0x37, 1, 0x6c,
            0x80, 0, 0, 3, 0, 0x80, 0, 0, 0x0a, 7, 0x8c, 0x18, 0xcb];
        let high10 = [0x67, 0x6e, 0, 0x34];
        for (ended_first, rejected) in [(false, high10.as_slice()), (true, &high10), (true, &high_mono)] {
            let (mut driver, mut events, _commands, _stop) = crate::peer::tests::driver();
            let sender_runtime = transport::Runtime::ipv4_loopback();
            let (sender, _events) = endpoint(&sender_runtime, Uuid::new_v4()).await?;
            let video = Uuid::new_v4();
            let (_, writable, _) = sender.add_output(video, h264(), MediaKind::Video, "obs".into(), vec![]).await?;
            let offer = sender.offer()
                .await?
                .and_then(|offer| offer.sdp)
                .ok_or_else(|| anyhow!("missing local offer"))?;
            let mut prepared = driver.prepare_external(CaptureScope {
                publication_id: Uuid::new_v4(), room_id: "external-room".into(), binding_id: Uuid::new_v4(),
            }, None, offer).await?;
            let control = prepared.lease.control();
            sender.accept("answer".into(), prepared.answer).await?;
            let mut tick = tokio::time::interval(Duration::from_millis(20));
            let mut frame = 0u32;
            let result = tokio::time::timeout(Duration::from_secs(10), async {
                // Send real local RTC packets carrying a complete synthetic SPS AU.
                // SDP remains Baseline, as stock OBS's default declaration does.
                while control.unsupported_video_format().is_none() {
                    tick.tick().await;
                    frame += 1;
                    let packet = rtp::Packet {
                        header: rtp::header::Header { version: 2, marker: true, timestamp: frame * 1800, ..Default::default() },
                        payload: rejected.to_vec().into(),
                    };
                    send(&sender, video, vec![packet], Instant::now(), &writable).await?;
                }
                let expected = Some(UnsupportedVideoFormat { codec: "h264", profile_idc: rejected[1], constraint_flags: rejected[2], level_idc: rejected[3] });
                assert_eq!(control.unsupported_video_format(), expected);
                if !ended_first {
                    assert_eq!(prepared.lease.ready().await.unwrap_err().to_string(), "external_video_format_unsupported");
                    assert_eq!(control.unsupported_video_format(), expected);
                }
                while driver.local_producers.contains_key(&prepared.lease.id) {
                    driver.event(events.recv().await.context("failed input never ended")?).await?;
                }
                assert_eq!(prepared.lease.ended.take().unwrap().await?, Err("external_video_format_unsupported".into()));
                if ended_first {
                    assert_eq!(prepared.lease.ready().await.unwrap_err().to_string(), "external_video_format_unsupported");
                }
                assert_eq!(control.unsupported_video_format(), expected);
                assert!(driver.sources.is_empty());
                Ok::<_, anyhow::Error>(())
            }).await;
            prepared.lease.stop();
            for (_, mut source) in driver.local_producers.drain() { source.producer.close().await; }
            sender.close().await?;
            sender_runtime.close().await;
            driver.transport.close().await;
            result??;
        }
        Ok(())
    }

    #[tokio::test]
    async fn cancelled_external_preparation_leaves_its_same_room_sibling_and_successor_live() -> Result<()> {
        let (mut driver, mut events, mut commands, _stop) = crate::peer::tests::driver();
        let sender_runtime = transport::Runtime::ipv4_loopback();
        let (sender, _events) = endpoint(&sender_runtime, Uuid::new_v4())
        .await?;
        sender
            .add_output(
                Uuid::new_v4(),
                h264(),
                MediaKind::Video,
                "obs".into(),
                vec![],
            )
            .await?;
        let offer = sender.offer()
            .await?
            .and_then(|offer| offer.sdp)
            .ok_or_else(|| anyhow!("missing local offer"))?;
        let scope = CaptureScope {
            publication_id: Uuid::new_v4(),
            room_id: "external-room".into(),
            binding_id: Uuid::new_v4(),
        };
        let mut old = driver
            .prepare_external(scope.clone(), None, offer.clone())
            .await?
            .lease;
        let sibling_scope = CaptureScope {
            publication_id: Uuid::new_v4(),
            ..scope.clone()
        };
        let sibling = driver
            .prepare_external(sibling_scope, None, offer.clone())
            .await?
            .lease;
        assert_eq!(
            driver.check_local_preparation(&scope, None).unwrap_err().to_string(),
            "capture_pending"
        );
        driver.local_producers.get_mut(&old.id).unwrap().selected = true;
        assert_eq!(
            driver.check_local_preparation(&scope, Some(sibling.id)).unwrap_err().to_string(),
            "capture_not_owned"
        );
        driver.check_local_preparation(&scope, Some(old.id))?;
        driver.local_producers.get_mut(&old.id).unwrap().selected = false;
        let old_control = old.control();
        old_control.record_failure(&crate::media::UnsupportedH264Format([0x6e, 0, 0x34]).into());
        old.stop();
        let mut next = driver.prepare_external(scope, None, offer).await?.lease;
        assert!(next.control().unsupported_video_format().is_none());
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            while driver.local_producers.contains_key(&old.id) {
                driver
                    .event(events.recv().await.context("cancelled input never ended")?)
                    .await?;
            }
            assert_eq!(old.ended.take().unwrap().await?, Ok(()));
            assert!(old.ready().await.is_err());
            old_control.stop();
            assert!(!next.is_stopped());
            assert!(driver.capture_current(next.id, false));
            assert!(driver.capture_current(sibling.id, false));
            assert!(
                commands.try_recv().is_err(),
                "retiring a predecessor cannot withdraw its successor"
            );
            next.stop();
            while driver.local_producers.contains_key(&next.id) {
                driver
                    .event(events.recv().await.context("successor never ended")?)
                    .await?;
            }
            assert_eq!(next.ended.take().unwrap().await?, Ok(()));
            assert!(driver.capture_current(sibling.id, false));
            sibling.stop();
            Ok::<_, anyhow::Error>(())
        })
        .await;
        for (_, mut source) in driver.local_producers.drain() {
            source.producer.close().await;
        }
        sender.close().await?;
        sender_runtime.close().await;
        driver.transport.close().await;
        result??;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn external_generation_waits_for_complete_video_commits_without_capture_and_retires(
    ) -> Result<()> {
        let admissions = || -> Result<Vec<serde_json::Value>> {
            let mut bytes = Vec::new();
            crate::diagnostics::snapshot().write_archive(
                &mut bytes, "test", "revision", "fixture", crate::diagnostics::ExportOptions::default(),
            )?;
            let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
            let events = serde_json::Deserializer::from_reader(archive.by_name("events.ndjson")?)
                .into_iter::<serde_json::Value>();
            let mut admissions = Vec::new();
            for event in events {
                let event = event?;
                let Ok(fact) = serde_json::from_str::<serde_json::Value>(
                    event["message"].as_str().unwrap_or_default(),
                ) else { continue };
                if fact["event"] == "video_input_admission" {
                    admissions.push(fact);
                }
            }
            Ok(admissions)
        };
        crate::diagnostics::install()?;
        let (mut driver, mut events, _commands, _stop) = crate::peer::tests::driver();
        let (sources, mut received) = mpsc::channel(16);
        driver.ready_sources = sources;
        let sender_runtime = transport::Runtime::ipv4_loopback();
        let (sender, _events) = endpoint(&sender_runtime, Uuid::new_v4())
        .await?;
        let video = Uuid::new_v4();
        let audio = Uuid::new_v4();
        let (_, video_writable, _) = sender
            .add_output(video, h264(), MediaKind::Video, "obs".into(), vec![])
            .await?;
        let (_, audio_writable, _) = sender
            .add_output(audio, codec(), MediaKind::Audio, "obs".into(), vec![])
            .await?;
        let offer = sender.offer()
            .await?
            .and_then(|offer| offer.sdp)
            .ok_or_else(|| anyhow!("missing local offer"))?;
        let scope = CaptureScope {
            publication_id: Uuid::new_v4(),
            room_id: "external-room".into(),
            binding_id: Uuid::new_v4(),
        };
        let mut prepared = driver.prepare_external(scope.clone(), None, offer).await?;
        assert!(matches!(
            prepared.lease.ready.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        assert!(driver.capture_audio.is_empty());
        sender.accept("answer".into(), prepared.answer).await?;
        let mut tick = tokio::time::interval(Duration::from_millis(20));
        let mut frame = 0u32;
        let result = tokio::time::timeout(Duration::from_secs(10), async {
            while driver.local_producers[&prepared.lease.id].prepared.len() < 2 {
                tokio::select! {
                    source = received.recv() => driver.source_ready(source.context("source receiver closed")?).await,
                    _ = tick.tick() => {
                        frame += 1;
                        let audio_packet = rtp::Packet { header: rtp::header::Header { version:2,marker:true,timestamp:frame*960,..Default::default() }, payload:vec![0xf8,0xff,0xfe].into() };
                        send(&sender,audio,vec![audio_packet],Instant::now(),&audio_writable).await?;
                        let payloads = video_payloads(&h264(), frame, true)?;
                        let last = payloads.len()-1;
                        let packets = payloads.into_iter().enumerate().map(|(index,payload)|rtp::Packet { header:rtp::header::Header { version:2,marker:index==last,timestamp:frame*1800,..Default::default() },payload }).collect();
                        send(&sender,video,packets,Instant::now(),&video_writable).await?;
                    }
                }
            }
            prepared.lease.ready().await?;
            assert!(driver.sources.is_empty(), "uncommitted input cannot reach ordinary outputs");
            assert!(driver.local_producers[&prepared.lease.id].prepared.iter().any(|ready| matches!(&ready.media, InitialMedia::Video(frame, None) if frame.keyframe)));
            driver.publications.insert(scope.publication_id, PublicationInfo {
                id: scope.publication_id, room_id: scope.room_id.clone(), session_id: driver.session,
                user_id: Uuid::new_v4(), kind: piik_core::wire::Kind::Screen,
                paused: false, audience: vec![], screen: Some(piik_core::wire::ScreenInfo { predecessor: None, direct_limit: None, source: Default::default(), title: None }),
                video_settings: None,
            });
            let input = driver.commit_capture(prepared.lease.id, CaptureLifetime::NetworkSession, false).await?;
            assert!(input.remote.is_none() && input.state.is_none());
            assert!(driver.capture_audio.is_empty());
            assert_eq!(driver.sources.len(), 2);
            assert!(driver.sources.values().any(|source| matches!(source.feed, SourceFeed::Video(_))));
            assert!(driver.sources.values().any(|source| source.kind == MediaKind::Audio && matches!(source.feed, SourceFeed::Rtp { .. })));
            let audio_source = driver.sources.values().find(|source| source.kind == MediaKind::Audio).unwrap().id.to_string();
            #[cfg(any(target_os="windows",target_os="linux",target_os="macos"))]
            assert!(driver.derived.contains_key(&prepared.lease.id));
            let feed = driver.sources[&prepared.lease.id].video().unwrap().clone();
            let output = feed.subscribe();
            // Keep the same live ingress and subscription across a signaling outage.
            let mut state = crate::peer::input::tests::state();
            state.channel.rooms.push(serde_json::from_value(serde_json::json!({
                "id": scope.room_id, "name":"Room", "icon":"couch", "creatorId":Uuid::new_v4(),
                "access":"private", "hidden":false, "hasPassword":false, "voiceBitrate":64000,
                "relayCapacity":2, "relayOverride":null, "can":["read"], "available":true, "reading":false,
                "lastMessageSeq":0, "participantSessionIds":[], "fileActivity":[], "capabilities":{"attachments":true},
                "delivery":{"hostSessionId":Uuid::new_v4(),"bindingId":scope.binding_id}
            }))?);
            state.publications = driver.publications.values().cloned().collect();
            let (projection, snapshot) = watch::channel(Some(state.clone()));
            driver.snapshot = snapshot.clone();
            let mut authority = InputAuthority { scope: scope.clone(), snapshot };
            for keyframe in [true, false] {
                if !keyframe {
                    projection.send_replace(None);
                    assert!(!authority.is_current());
                    assert!(authority.retired().now_or_never().is_none());
                }
                frame += 1;
                let timestamp = frame * 1800;
                if !keyframe {
                    // An empty RTP event on another negotiated PT consumes a sequence number.
                    let high = RtpCodec::h264([0x64, 0, 0x1f]);
                    let mut empty = vec![rtp::Packet::default()];
                    empty[0].header.timestamp = timestamp;
                    loop {
                        let writable = video_writable.notified();
                        tokio::pin!(writable);
                        writable.as_mut().enable();
                        match sender.write_au(video, String::new(), high.clone(), empty, Instant::now(), None).await? {
                            None => break,
                            Some(pending) => empty = pending,
                        }
                        writable.await;
                    }
                }
                let payloads = video_payloads(&h264(), frame, keyframe)?;
                let count = payloads.len();
                let packets = payloads.into_iter().enumerate().map(|(index, payload)| rtp::Packet {
                    header: rtp::header::Header { marker: index + 1 == count, timestamp, ..Default::default() },
                    payload,
                }).collect();
                send(&sender, video, packets, Instant::now(), &video_writable).await?;
                loop {
                    let received = tokio::select! {
                        value = output.recv() => value.context("external video ended")?,
                        value = events.recv() => {
                            if matches!(value, Some(Event::CaptureEnded { .. })) {
                                anyhow::bail!("empty RTP ended external video");
                            }
                            continue;
                        }
                    };
                    if received.bytes.ends_with(&frame.to_be_bytes()) {
                        assert_eq!(received.keyframe, keyframe);
                        break;
                    }
                }
            }
            driver.resumed().await;
            projection.send_replace(Some(state.clone()));
            driver.update(vec![], state.publications, vec![], vec![]).await;
            assert!(authority.is_current());
            assert!(!prepared.lease.is_stopped());
            // Bypass the H264 RTP payloader, which already discards filler. The
            // external sender may put it on the wire as its own NAL packets.
            const FILLER_BYTES: usize = 1_000;
            const FILLER_PACKETS: usize = 12;
            let mut filler = vec![0xff; FILLER_BYTES];
            filler[0] = rtc_rtp::codec::h264::FILLER_NALU_TYPE;
            filler[FILLER_BYTES - 1] = 0x80;
            let picture_id = frame + 1;
            let mut picture = video_payloads(&h264(), picture_id, false)?;
            let tail = picture.last_mut().context("empty H264 fixture picture")?;
            let mut with_zero_word = tail.to_vec();
            with_zero_word.extend_from_slice(&[0, 0]);
            *tail = with_zero_word.into();
            let mut received_pictures = Vec::new();
            for padded in [false, true] {
                frame += 1;
                let mut payloads = picture.clone();
                if padded {
                    payloads.extend(std::iter::repeat_n(bytes::Bytes::from(filler.clone()), FILLER_PACKETS));
                }
                let count = payloads.len();
                let packets = payloads.into_iter().enumerate().map(|(index, payload)| rtp::Packet {
                    header: rtp::header::Header { marker: index + 1 == count, timestamp: frame * 1800, ..Default::default() },
                    payload,
                }).collect();
                send(&sender, video, packets, Instant::now(), &video_writable).await?;
                loop {
                    let received = output.recv().await.context("external video ended")?;
                    let mut nals = crate::media::h264::nals(&received.bytes)?;
                    if nals.any(|nal| nal.ends_with(&picture_id.to_be_bytes())) {
                        drop(nals);
                        received_pictures.push(received);
                        break;
                    }
                }
            }
            assert_eq!(received_pictures[0].bytes, received_pictures[1].bytes);
            assert!(received_pictures[0].bytes.ends_with(&[0, 0]));
            assert!(received_pictures[0].presentation_time < received_pictures[1].presentation_time);
            // Both pictures cost the same to forward. Even including the
            // setup frames, the cost window stays well below filler alone.
            let supply = feed.bitrate(Instant::now() + Duration::from_secs(1))
                .context("external forwarding cost")?;
            assert!((1..50_000).contains(&supply), "external forwarding cost: {supply}");
            // Keep the real sender alive but stop offering frames. Its next
            // RTCP report must still produce an in-flight admission sample.
            let video_source = prepared.lease.id.to_string();
            let sample_count = || -> Result<usize> {
                Ok(admissions()?.iter().filter(|fact| {
                    fact["sourceId"] == video_source && fact["phase"] == "sample"
                }).count())
            };
            let before = sample_count()?;
            while sample_count()? <= before {
                tick.reset_after(Duration::from_millis(100));
                tick.tick().await;
            }
            let diagnostic = driver.local_diagnostics().await?;
            let inputs = diagnostic["externalInputs"].as_array().context("external inputs")?;
            let video_input = inputs.iter().find(|input| input["sourceId"] == video_source)
                .context("video source SDK sample")?;
            let audio_input = inputs.iter().find(|input| input["sourceId"] == audio_source)
                .context("audio source SDK sample")?;
            assert_eq!(video_input["media"], "video");
            assert!(video_input["bytes"].as_u64().unwrap_or(0) >= (FILLER_BYTES * FILLER_PACKETS) as u64);
            assert_eq!(audio_input["media"], "audio");
            assert!(video_input["connectionId"].is_string());
            assert_eq!(video_input["connectionId"], audio_input["connectionId"]);
            for input in [video_input, audio_input] {
                assert_eq!(input["publicationId"], scope.publication_id.to_string());
                assert!(input["ageMs"].as_f64().is_some_and(|age| age >= 0.0));
                assert!(input["bytes"].as_u64().is_some_and(|bytes| bytes > 0));
                assert!(input["packets"].as_u64().is_some_and(|packets| packets > 0));
            }
            assert!(diagnostic["connections"].as_array().unwrap().is_empty());
            // The normal authoritative update retires the same local owner.
            driver.update(vec![], vec![], vec![], vec![]).await;
            while driver.local_producers.contains_key(&prepared.lease.id) {
                driver.event(events.recv().await.context("source never ended")?).await?;
            }
            assert_eq!(prepared.lease.ended.take().unwrap().await?, Err("room_unavailable".into()));
            assert!(driver.sources.is_empty());
            assert!(driver.local_diagnostics().await?["externalInputs"].as_array().unwrap().is_empty());
            driver.reconcile_encodings().await;
            let mut first = None;
            let mut sample = None;
            let mut ended = None;
            for fact in admissions()? {
                assert_ne!(fact["sourceId"], audio_source);
                if fact["sourceId"] == video_source {
                    match fact["phase"].as_str() {
                        Some("first") => first = fact["admittedVideoAus"].as_u64(),
                        Some("sample") => sample = fact["admittedVideoAus"].as_u64(),
                        Some("ended") => ended = fact["admittedVideoAus"].as_u64(),
                        _ => {}
                    }
                }
            }
            assert_eq!(first, Some(1));
            assert!(ended.is_some_and(|count| count >= 3), "final sample includes both delivered AUs");
            assert_eq!(sample, ended, "a sender report samples the count while video is idle");
            Ok::<_,anyhow::Error>(())
        }).await;
        prepared.lease.stop();
        for (_, mut source) in driver.local_producers.drain() {
            source.producer.close().await;
        }
        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
        for (_, mut producer) in driver.derived.drain() {
            producer.stop().await;
        }
        sender.close().await?;
        sender_runtime.close().await;
        driver.transport.close().await;
        result??;
        Ok(())
    }
    #[tokio::test]
    async fn source_stop_before_and_after_selection() -> Result<()> {
        for (early, stop_during_cleanup, advanced) in [
            (true, false, false), (false, true, false), (false, false, false), (false, false, true),
        ] {
            let (mut driver, _events, mut commands, _stop) = crate::peer::tests::driver();
            let publication = Uuid::new_v4();
            let old = Uuid::new_v4();
            let candidate = Uuid::new_v4();
            driver.inputs = input::Inputs::new(
                driver.session,
                watch::channel(None).1,
                Some(crate::input::lifecycle_fixture_desktop()),
            );
            let (old_source, _) = driver
                .inputs
                .source(
                    publication,
                    old,
                    crate::capture::Target {
                        kind: crate::capture::TargetKind::Display,
                        source_id: "fixture".into(),
                        title: "synthetic lifecycle target".into(),
                        pid: 0,
                        creation_time: None,
                    },
                    false,
                )?
                .unwrap();
            old_source.set_mode(crate::input::Mode::Ask)?;
            let scope = CaptureScope {
                publication_id: publication,
                room_id: "fixture".into(),
                binding_id: Uuid::new_v4(),
            };
            let candidate_control = ExternalControl(watch::channel(None).0, Default::default());
            for (id, selected, control) in [
                (
                    old,
                    true,
                    ExternalControl(watch::channel(None).0, Default::default()),
                ),
                (candidate, false, candidate_control.clone()),
            ] {
                driver.local_producers.insert(
                    id,
                    PreparedSource {
                        scope: scope.clone(),
                        selected,
                        prepared: vec![],
                        ended: oneshot::channel().0,
                        producer: LocalProducer::External(Producer {
                            control,
                            diagnostic_transport: None,
                            video: id,
                            audio: None,
                            task: None,
                            joining: None,
                        }),
                    },
                );
            }
            driver.publications.insert(
                publication,
                PublicationInfo {
                    id: publication,
                    room_id: scope.room_id.clone(),
                    session_id: driver.session,
                    user_id: Uuid::new_v4(),
                    kind: piik_core::wire::Kind::Screen,
                    paused: false,
                    audience: vec![],
                    video_settings: None,
                    screen: None,
                },
            );
            let (started, waiting) = oneshot::channel();
            let (release, blocked) = std::sync::mpsc::channel();
            let (finished, completed) = oneshot::channel();
            let audio =
                crate::media::local::tests::controlled_audio_retirement(started, blocked, finished);
            let old_audio_id = Uuid::new_v4();
            let (old_audio_state, old_audio_source) = watch::channel(Some(old_audio_id));
            let mut audio = audio;
            audio.control.source = old_audio_source;
            driver.capture_audio.insert(publication, (scope, audio));
            let make_audio = |id| {
                SourceReady {
                    source: Source { id, publication_id: publication, origin: SourceOrigin::Local,
                        kind: MediaKind::Audio, layers: None, feed: SourceFeed::Rtp {
                            codec: codec(), report: Default::default(),
                        } },
                    media: InitialMedia::Rtp(vec![]),
                }
            };
            // The controlled audio owner already stopped accepting commands,
            // but its previously admitted source still needs removal on join.
            driver.sources.insert(old_audio_id, make_audio(old_audio_id).source);
            if early {
                assert_eq!(
                    driver
                        .commit_capture(candidate, CaptureLifetime::NetworkSession, false)
                        .await
                        .err()
                        .unwrap()
                        .to_string(),
                    "capture_unavailable"
                );
                assert!(driver.local_producers[&old].selected);
                old_source.set_mode(crate::input::Mode::Ask)?;
                assert!(driver.capture_audio.contains_key(&publication));
                assert!(driver.sources.contains_key(&old_audio_id));
                candidate_control.stop();
                release.send(())?;
            } else {
                let audio_id = Uuid::new_v4();
                let LocalProducer::External(producer) =
                    &mut driver.local_producers.get_mut(&candidate).unwrap().producer
                else { unreachable!() };
                producer.audio = Some(audio_id);
                driver.source_ready(make_audio(audio_id)).await;
                let (ack, mut staged) = oneshot::channel();
                let now = Instant::now();
                let video = crate::media::video::Video::new(
                    SourceTime::local(now, rtc_shared::time::SystemInstant::now(now)),
                    Arc::new(Notify::new()),
                );
                video.set_codec(h264())?;
                let initial = video.subscribe();
                assert!(matches!(staged.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
                driver.source_ready(SourceReady {
                    source: Source { id: candidate, publication_id: publication,
                        origin: SourceOrigin::Local, kind: MediaKind::Video,
                        feed: SourceFeed::Video(video.clone()), layers: None },
                    media: InitialMedia::Video(crate::EncodedFrame {
                        bytes: vec![1], presentation_time: now, keyframe: true, vp8: None,
                    }, Some(ack)),
                }).await;
                staged.await??;
                assert_eq!(driver.local_producers[&candidate].prepared[0].source.id, audio_id);
                let next = |n: u8, keyframe| crate::EncodedFrame {
                    bytes: vec![n], presentation_time: now + Duration::from_millis(u64::from(n)), keyframe, vp8: None,
                };
                {
                    let commit = driver.commit_capture(candidate, CaptureLifetime::NetworkSession, false);
                    tokio::pin!(commit);
                    tokio::select! {
                        ready = waiting => ready?,
                        _ = &mut commit => anyhow::bail!("commit did not await the audio owner"),
                    }
                    if stop_during_cleanup {
                        candidate_control.stop();
                    }
                    if advanced {
                        video.write(next(2, false));
                    }
                    release.send(())?;
                    commit.await?;
                };
                assert!(driver.local_producers[&candidate].selected);
                assert!(!driver.local_producers[&old].selected);
                assert!(!driver.sources.contains_key(&old_audio_id));
                assert_eq!(driver.sources.contains_key(&audio_id), !stop_during_cleanup);
                assert_eq!(driver.sources.contains_key(&candidate), !stop_during_cleanup);
                if advanced {
                    // Publishing the staged IDR now would let frame 3 follow it without frame 2.
                    video.write(next(3, false));
                    let requests = video.requests();
                    let mut read = std::pin::pin!(initial.recv());
                    assert!(futures_util::poll!(read.as_mut()).is_pending(), "stale IDR opened a broken reference chain");
                    assert!(requests.has_changed()?);
                    video.write(next(4, true));
                    assert_eq!(tokio::time::timeout(Duration::from_secs(1), read).await?.unwrap().bytes, [4]);
                } else if !stop_during_cleanup {
                    let frame = tokio::time::timeout(Duration::from_secs(1), initial.recv()).await?
                        .context("initial committed video was not delivered")?;
                    assert_eq!(frame.bytes, [1]);
                }
                assert!(old_source.set_mode(crate::input::Mode::Ask).is_err());
                candidate_control.stop();
                driver.capture_ended(publication, candidate).await;
                assert!(
                    matches!(commands.try_recv(), Ok(NativeEvent::CaptureEnded { publication_id, .. }) if publication_id == publication)
                );
            }
            driver.close().await?;
            drop(old_audio_state);
            completed.await?;
        }
        Ok(())
    }
}
