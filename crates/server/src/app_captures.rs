use super::*;
use futures_util::future::Aborted;
use piik_native::{
    capture::VideoCodec,
    peer::{CaptureLifetime, CaptureScope},
    session::{
        CaptureEdit, CommitCapture, EditCapture, PrepareCapture, PublishCaptureSettings,
        TransferSource,
    },
};

#[path = "app_captures_external.rs"]
mod external;

type Authorization = (
    String,
    Uuid,
    String,
    AbortHandle,
    Result<piik_native::peer::InputAuthority>,
);
type Offer = (
    Arc<whip::Permit>,
    AbortHandle,
    oneshot::Sender<Result<(Uuid, String), StatusCode>>,
    Result<piik_native::peer::PreparedExternal>,
);
type Readiness = (Arc<whip::Permit>, Uuid, Result<ExternalLease>);
type ExternalEnd = (Uuid, Uuid, Result<(), String>);

type Preparation = (
    String,
    Uuid,
    AbortHandle,
    Result<(CaptureLease, VideoCodec)>,
);
type CommitCompletion = (String, Uuid, AbortHandle, Result<SourceLease>);
type StopCompletion = (String, Uuid, Uuid, Result<()>);

pub(super) struct PageCaptures<'a> {
    commands: mpsc::Sender<HostCommand>,
    inputs: &'a whip::Inputs,
    port: u16,
    pending: FuturesUnordered<BoxFuture<'static, Completion>>,
    external_requests: mpsc::Sender<whip::Request>,
    external_page: whip::Page,
    external_queue: mpsc::Receiver<whip::Request>,
    publications: BTreeMap<Uuid, Capture>,
}

pub(super) enum CaptureOutput {
    Event(ControlEvent),
    Reply(Value),
}

fn control_reply(id: String, result: Result<Value>) -> CaptureOutput {
    CaptureOutput::Reply(super::control_reply(id, result))
}

enum Completion {
    Authorized(Authorization),
    Revoked((Uuid, Uuid)),
    Request(whip::Request),
    Offered(Offer),
    Ready(Readiness),
    Ended(ExternalEnd),
    Prepared(Preparation),
    Committed(CommitCompletion),
    Stop(StopCompletion),
    Observed(Uuid, Observation),
}

enum Observation {
    Mixer(Option<SourceAudioState>),
    Input(SourceView),
    Rebound(piik_native::peer::CaptureBinding),
    AudioError,
    Ignored,
    Ended(Uuid, Option<Result<(), String>>),
}

async fn receive<T>(receiver: &mut Option<oneshot::Receiver<T>>) -> Option<T> {
    match receiver {
        Some(rx) => rx.await.ok(),
        None => std::future::pending().await,
    }
}

async fn changed<T: Clone>(receiver: &mut Option<watch::Receiver<T>>) -> Option<T> {
    let Some(rx) = receiver else {
        return std::future::pending().await;
    };
    rx.changed().await.ok()?;
    Some(rx.borrow_and_update().clone())
}

async fn observe_native(
    lease: &mut CaptureLease,
    input_updates: &mut Option<watch::Receiver<SourceView>>,
) -> Observation {
    tokio::select! {
        result = receive(&mut lease.ended) => Observation::Ended(lease.id, result),
        state = changed(input_updates) => match state {
            Some(state) if !lease.is_stopped() => Observation::Input(state),
            _ => { *input_updates = None; Observation::Ignored }
        },
        binding = changed(&mut lease.binding) => match binding {
            Some(Some(binding)) if !lease.is_stopped() => Observation::Rebound(binding),
            _ => { lease.binding = None; Observation::Ignored }
        },
        error = receive(&mut lease.audio_error) => {
            lease.audio_error = None;
            if error.is_some() && !lease.is_stopped() { Observation::AudioError } else { Observation::Ignored }
        }
    }
}

async fn observe(capture: &mut Capture, publication: Uuid) -> (Uuid, Observation) {
    let native = async {
        match &mut capture.active {
            Some(SourceLease::Capture {
                lease,
                input_updates,
            }) => observe_native(lease, input_updates).await,
            _ => std::future::pending().await,
        }
    };
    let mixer = async {
        match &mut capture.audio {
            Some(audio) => changed(&mut audio.updates).await,
            None => std::future::pending().await,
        }
    };
    let observation = tokio::select! {
        event = native => event,
        state = mixer => Observation::Mixer(state),
    };
    (publication, observation)
}

impl<'a> PageCaptures<'a> {
    pub(super) fn new(
        commands: mpsc::Sender<HostCommand>,
        inputs: &'a whip::Inputs,
        port: u16,
    ) -> Self {
        let (external_requests, external_queue) = mpsc::channel(8);
        Self {
            commands,
            inputs,
            port,
            pending: FuturesUnordered::new(),
            external_requests,
            external_page: whip::Page::default(),
            external_queue,
            publications: BTreeMap::new(),
        }
    }

    pub(super) fn next(&mut self) -> impl Future<Output = Vec<CaptureOutput>> + use<'_, 'a> {
        self.publications.retain(|_, capture| capture.pending.is_some() || capture.active.is_some());
        self.next_completion()
    }

    async fn next_completion(&mut self) -> Vec<CaptureOutput> {
        let completion = {
            let mut observations: FuturesUnordered<_> = self
                .publications
                .iter_mut()
                .map(|(&id, capture)| observe(capture, id))
                .collect();
            tokio::select! {
                Some(work) = self.pending.next() => work,
                Some(work) = self.external_queue.recv() => Completion::Request(work),
                Some((publication, observation)) = observations.next() => Completion::Observed(publication, observation),
                else => std::future::pending().await,
            }
        };
        match completion {
            Completion::Authorized(work) => self.finish_authorization(work),
            Completion::Revoked(work) => self.finish_revocation(work),
            Completion::Request(work) => self.finish_request(work),
            Completion::Offered(work) => self.finish_offer(work),
            Completion::Ready(work) => self.finish_ready(work),
            Completion::Ended(work) => self.finish_end(work),
            Completion::Stop(stop) => self.finish_stop(stop),
            Completion::Prepared(work) => self.finish_preparation(work),
            Completion::Committed(work) => self.finish_commit(work),
            Completion::Observed(publication, observation) => self
                .finish_observation(publication, observation)
                .into_iter()
                .map(CaptureOutput::Event)
                .collect(),
        }
    }

    fn finish_observation(
        &mut self,
        publication: Uuid,
        observation: Observation,
    ) -> Option<ControlEvent> {
        let capture = self.publications.get_mut(&publication).unwrap();
        match observation {
            Observation::Mixer(state) => {
                if state.is_none() {
                    capture.audio.as_mut().unwrap().updates = None;
                }
                state.map(|state| ControlEvent::CaptureAudioState {
                    publication_id: publication,
                    state,
                })
            }
            Observation::Ignored => None,
            Observation::Rebound(binding) => {
                let mut capture = self.publications.remove(&publication).unwrap();
                capture.pending.take();
                let Some(SourceLease::Capture {
                    lease,
                    input_updates,
                }) = &mut capture.active
                else {
                    unreachable!()
                };
                lease.scope = binding.scope;
                lease.session_id = binding.session_id;
                lease.remote = binding.remote;
                lease.input_state = binding.input_state;
                *input_updates = lease.input_state.clone();
                let destination = lease.scope.publication_id;
                let event = ControlEvent::CaptureRebound {
                    previous_publication_id: publication,
                    publication_id: destination,
                    capture_id: lease.id,
                    session_id: lease.session_id,
                    room_id: lease.scope.room_id.clone(),
                };
                self.publications.insert(destination, capture);
                Some(event)
            }
            Observation::Input(state) => Some(ControlEvent::InputState {
                publication_id: publication,
                state,
            }),
            Observation::AudioError => Some(ControlEvent::CaptureAudioFailed {
                publication_id: publication,
            }),
            Observation::Ended(capture_id, result) => {
                capture.active = None;
                Some(capture_end_event(publication, capture_id, result))
            }
        }
    }

    fn finish_preparation(
        &mut self,
        (id, publication_id, request, result): Preparation,
    ) -> Vec<CaptureOutput> {
        if request.is_aborted() {
            drop(result);
            return vec![control_reply(id, Err(anyhow!("capture_cancelled")))];
        }
        let result =
            result.and_then(|(lease, codec)| self.install_prepared(publication_id, lease, codec));
        if result.is_err() {
            self.publications
                .get_mut(&publication_id)
                .expect("a live capture request owns its slot")
                .pending = None;
        }
        vec![control_reply(id, result)]
    }

    fn finish_commit(
        &mut self,
        (id, publication_id, request, result): CommitCompletion,
    ) -> Vec<CaptureOutput> {
        if request.is_aborted() {
            drop(result);
            return vec![control_reply(id, Err(anyhow!("capture_cancelled")))];
        }
        let capture = self
            .publications
            .get_mut(&publication_id)
            .expect("a live capture request owns its slot");
        let pending = capture
            .pending
            .as_ref()
            .expect("a live capture request owns its pending slot");
        let ended = match (pending.kind, &pending.phase) {
            (SourceKind::External, CapturePhase::Committing(generation)) => self
                .external_page
                .resources
                .get(generation)
                .is_some_and(|resource| resource.termination.result.is_some())
                .then_some(*generation),
            _ => None,
        };

        let (external_event, initial_audio, initial_input, result) = match result {
            Ok(SourceLease::Capture {
                lease,
                input_updates,
            }) => {
                let (audio, input) = capture.install_native(lease, input_updates);
                let closed = self.external_page.remove(publication_id).then(|| {
                    external_input_event(publication_id, None, None, true, None, None)
                });
                (closed, audio, input, Ok(Value::Null))
            }
            Ok(SourceLease::External(lease)) => {
                capture.pending = None;
                capture.audio = None;
                capture.active = Some(SourceLease::External(lease));
                let event = capture.external_event(publication_id, false, false, None, None);
                (Some(event), None, None, Ok(Value::Null))
            }
            Err(error) => {
                let external = pending.kind == SourceKind::External;
                let event = if ended.is_none() {
                    capture.pending = None;
                    (external && self.external_page.permits.contains_key(&publication_id)).then(
                        || {
                            capture.external_event(
                                publication_id,
                                false,
                                false,
                                Some("external_input_failed"),
                                None,
                            )
                        },
                    )
                } else {
                    None
                };
                (event, None, None, Err(error))
            }
        };
        let mut events = Vec::new();
        events.extend(external_event.map(CaptureOutput::Event));
        // The commit reply lets the Browser expose the new selection and its
        // controls. Its mixer snapshot must already describe the selected source.
        if let Some(state) = initial_audio {
            events.push(CaptureOutput::Event(ControlEvent::CaptureAudioState {
                publication_id,
                state,
            }));
        }
        let response = control_reply(id, result);
        events.push(response);
        if let Some(generation) = ended {
            events.extend(
                self.retire_external(publication_id, generation)
                    .map(CaptureOutput::Event),
            );
        }
        if let Some(state) = initial_input {
            events.push(CaptureOutput::Event(ControlEvent::InputState {
                publication_id,
                state,
            }));
        }
        events
    }

    pub(super) fn prepare(
        &mut self,
        id: &str,
        publication_id: Uuid,
        room_id: String,
        options: CaptureOptions,
        audio_settings: SourceAudioSettings,
        picker: Option<&mpsc::Sender<ControlEvent>>,
        windows: Option<&page::Dispatcher>,
    ) -> Result<()> {
        let capture = self.publications.entry(publication_id).or_default();
        let (cancel, registration) = capture.prepare(SourceKind::Capture, audio_settings)?;
        let replaces = capture.source().map(SourceLease::producer_id);
        let id = id.to_owned();
        let picker = picker.cloned();
        let commands = self.commands.clone();
        let windows = windows.cloned();
        self.pending.push(
            async move {
                let result = Abortable::new(
                    prepare_capture(
                        &commands,
                        publication_id,
                        room_id,
                        options,
                        replaces,
                        picker.as_ref().map(|events| (events, id.as_str())),
                        windows.as_ref(),
                    ),
                    registration,
                )
                .await
                .unwrap_or_else(|_| Err(anyhow!("capture_cancelled")));
                Completion::Prepared((id, publication_id, cancel, result))
            }
            .boxed(),
        );
        Ok(())
    }

    pub(super) fn commit(
        &mut self,
        id: &str,
        publication_id: Uuid,
        capture_id: Uuid,
        control_off: bool,
    ) -> Result<()> {
        let capture = self
            .publications
            .get_mut(&publication_id)
            .ok_or_else(|| anyhow!("capture_unavailable"))?;
        let pending = capture
            .pending
            .as_mut()
            .ok_or_else(|| anyhow!("capture_unavailable"))?;
        let replacing = capture.active.is_some();
        let lease =
            match std::mem::replace(&mut pending.phase, CapturePhase::Committing(capture_id)) {
                CapturePhase::Prepared(lease)
                    if lease.id() == capture_id && !lease.is_stopped() =>
                {
                    lease
                }
                phase => {
                    pending.phase = phase;
                    bail!("capture_unavailable");
                }
            };
        let (cancel, registration) = AbortHandle::new_pair();
        pending.request.abort();
        pending.request = cancel.clone();
        let id = id.to_owned();
        let commands = self.commands.clone();
        self.pending.push(
            async move {
                let result = Abortable::new(
                    commit_capture(&commands, lease, replacing, control_off),
                    registration,
                )
                .await
                .unwrap_or_else(|_| Err(anyhow!("capture_cancelled")));
                Completion::Committed((id, publication_id, cancel, result))
            }
            .boxed(),
        );
        Ok(())
    }

    /// A submitted commit is the host's to answer: neither cancellation takes it back.
    fn refuse_while_committing(&self, publication_id: Uuid) -> Result<()> {
        let committing = self
            .publications
            .get(&publication_id)
            .and_then(|capture| capture.pending.as_ref())
            .is_some_and(|pending| matches!(pending.phase, CapturePhase::Committing(_)));
        anyhow::ensure!(!committing, "capture_pending");
        Ok(())
    }

    pub(super) fn cancel_native(
        &mut self,
        publication_id: Uuid,
    ) -> Result<Option<impl Future<Output = Result<()>> + Send + 'static>> {
        self.refuse_while_committing(publication_id)?;
        self.publications
            .get_mut(&publication_id)
            .and_then(|capture| {
                capture
                    .pending
                    .take_if(|pending| pending.kind == SourceKind::Capture);
                capture.lease().map(CaptureLease::cancel_microphone)
            })
            .transpose()
    }

    fn source_request(
        &self,
        publication_id: Uuid,
        expected_capture: Option<Uuid>,
        command: impl FnOnce(CaptureScope, Uuid, oneshot::Sender<Result<(), String>>) -> HostCommand
            + Send
            + 'static,
    ) -> Result<impl Future<Output = Result<()>> + Send + 'static> {
        let lease = self
            .publications
            .get(&publication_id)
            .and_then(Capture::source)
            .filter(|lease| expected_capture.is_none_or(|id| lease.id() == id))
            .ok_or_else(|| anyhow!("capture_unavailable"))?;
        let scope = lease.scope().clone();
        let producer = lease.producer_id();
        let commands = self.commands.clone();
        Ok(async move {
            session::request(commands.reserve().await, |result| {
                command(scope, producer, result)
            })
            .await?
            .map_err(anyhow::Error::msg)
        })
    }

    pub(super) fn transfer_source(
        &self,
        publication_id: Uuid,
        capture_id: Uuid,
        to_session_id: Uuid,
    ) -> Result<impl Future<Output = Result<()>> + Send + 'static> {
        self.source_request(
            publication_id,
            Some(capture_id),
            move |scope, capture_id, result| {
                HostCommand::TransferSource(TransferSource {
                    scope,
                    capture_id,
                    to_session_id,
                    result,
                })
            },
        )
    }

    pub(super) fn edit(
        &self,
        publication_id: Uuid,
        expected_capture: Option<Uuid>,
        edit: CaptureEdit,
    ) -> Result<impl Future<Output = Result<()>> + Send + 'static> {
        self.source_request(
            publication_id,
            expected_capture,
            move |scope, capture_id, result| {
                HostCommand::EditCapture(EditCapture {
                    scope,
                    capture_id,
                    edit,
                    result,
                })
            },
        )
    }

    pub(super) fn stop_with_successor(
        &mut self,
        id: &str,
        publication_id: Uuid,
        capture_id: Uuid,
        successor_watch_id: Uuid,
    ) -> Result<()> {
        let stop = self.edit(
            publication_id,
            Some(capture_id),
            CaptureEdit::Stop { successor_watch_id },
        )?;
        let id = id.to_owned();
        self.pending.push(
            async move { Completion::Stop((id, publication_id, capture_id, stop.await)) }.boxed(),
        );
        Ok(())
    }

    pub(super) fn retire_page_capture(&mut self, publication_id: Uuid) -> Option<ControlEvent> {
        let closed = self.external_page.remove(publication_id).then(|| {
            external_input_event(publication_id, None, None, true, None, None)
        });
        if let Some(capture) = self.publications.remove(&publication_id) {
            if let Some(CapturePhase::Committing(generation)) =
                capture.pending.as_ref().map(|p| &p.phase)
            {
                if self
                    .external_page
                    .resources
                    .get(generation)
                    .is_some_and(|resource| resource.termination.result.is_some())
                {
                    self.external_page.resources.remove(generation);
                }
            }
        }
        closed
    }

    pub(super) fn stop_selected(&mut self, capture_id: Uuid) -> Option<ControlEvent> {
        let publication = self.publications.iter().find_map(|(publication, capture)| {
            matches!(&capture.active, Some(SourceLease::Capture { lease, .. }) if lease.id == capture_id)
                .then_some(*publication)
        });
        publication.and_then(|id| self.retire_page_capture(id))
    }

    fn retire_external(&mut self, publication: Uuid, generation: Uuid) -> Option<ControlEvent> {
        let mut resource = self.external_page.resources.remove(&generation)?;
        let ended = resource.termination.result.take()?;
        let capture = self.publications.get_mut(&publication)?;
        if !capture.retire_producer(generation)
            || !self
                .external_page
                .permits
                .get(&publication)
                .is_some_and(|permit| permit.id == resource.permit)
        {
            return None;
        }
        let retired = ended
            .as_ref()
            .err()
            .is_some_and(|error| error == "room_unavailable");
        if retired {
            self.external_page.remove(publication);
        }
        Some(capture.external_event(
            publication,
            false,
            retired,
            ended.as_ref().err().map(String::as_str),
            resource.control.unsupported_video_format(),
        ))
    }

    pub(super) fn cancel_external_input(
        &mut self,
        publication: Uuid,
    ) -> Result<Option<ControlEvent>> {
        self.refuse_while_committing(publication)?;
        let active = self.publications.get_mut(&publication).and_then(|capture| {
            if capture
                .pending
                .as_ref()
                .is_some_and(|pending| pending.kind == SourceKind::External)
            {
                capture.pending = None;
            }
            capture
                .active
                .as_ref()
                .and_then(SourceLease::external_identity)
        });
        Ok(if active.is_some() {
            Some(external_input_event(
                publication,
                active,
                None,
                false,
                None,
                None,
            ))
        } else {
            self.external_page.remove(publication).then(|| {
                external_input_event(publication, None, None, true, None, None)
            })
        })
    }

    fn finish_stop(
        &mut self,
        (id, publication_id, capture_id, result): StopCompletion,
    ) -> Vec<CaptureOutput> {
        let result = result.and_then(|()| {
            let capture = self
                .publications
                .get_mut(&publication_id)
                .ok_or_else(|| anyhow!("capture_unavailable"))?;
            anyhow::ensure!(
                capture
                    .active
                    .as_ref()
                    .is_some_and(|lease| lease.id() == capture_id),
                "capture_unavailable"
            );
            capture.active = None;
            if capture.pending.is_none() {
                self.publications.remove(&publication_id);
                self.external_page.remove(publication_id);
            }
            Ok(Value::Null)
        });
        vec![control_reply(id, result)]
    }

    pub(super) fn configure_audio(
        &mut self,
        publication_id: Uuid,
        settings: SourceAudioSettings,
    ) -> Result<()> {
        self.publications
            .get_mut(&publication_id)
            .ok_or_else(|| anyhow!("capture_unavailable"))?
            .configure_audio(settings)
    }

    fn selected_lease(&self, publication_id: Uuid, capture_id: Uuid) -> Result<&CaptureLease> {
        self.publications
            .get(&publication_id)
            .and_then(Capture::lease)
            .filter(|lease| lease.id == capture_id)
            .ok_or_else(|| anyhow!("capture_unavailable"))
    }

    fn settings_publisher(&self, lease: &CaptureLease) -> impl Fn(piik_core::wire::VideoSettings) -> BoxFuture<'static, Result<()>> + Send + 'static {
        let commands = self.commands.clone();
        let scope = lease.scope.clone();
        let producer = lease.producer_id();
        move |settings| {
            let commands = commands.clone();
            let scope = scope.clone();
            async move { publish_capture_settings(&commands, scope, producer, settings).await }.boxed()
        }
    }

    pub(super) fn configure_encoding(
        &self,
        publication_id: Uuid,
        capture_id: Uuid,
        mode: VideoCodecMode,
        execution: EncodingExecution,
    ) -> Result<impl Future<Output = Result<VideoCodec>> + Send + 'static> {
        let lease = self.selected_lease(publication_id, capture_id)?;
        lease.configure_encoding(mode, execution, self.settings_publisher(lease))
    }

    pub(super) fn configure_video(
        &self,
        publication_id: Uuid,
        capture_id: Uuid,
        settings: Settings,
    ) -> Result<impl Future<Output = Result<()>> + Send + 'static> {
        let lease = self.selected_lease(publication_id, capture_id)?;
        lease.configure_video(settings, self.settings_publisher(lease))
    }

    pub(super) fn configure_microphone(
        &self,
        publication_id: Uuid,
        capture_id: Uuid,
        room_id: &str,
        settings: SourceMicrophoneSettings,
        picker: oneshot::Sender<Uuid>,
    ) -> Result<impl Future<Output = Result<SourceMicrophoneSettings>> + Send + 'static> {
        let capture = self
            .publications
            .get(&publication_id)
            .ok_or_else(|| anyhow!("capture_unavailable"))?;
        let audio = capture
            .audio()
            .ok_or_else(|| anyhow!("capture_unavailable"))?;
        audio.configure_microphone(
            room_id,
            capture_id,
            capture.lease().map(|lease| lease.id),
            settings,
            picker,
        )
    }

    pub(super) fn set_input_policy(
        &self,
        publication_id: Uuid,
        capture_id: Uuid,
        mode: Mode,
        password: Option<String>,
        simultaneous: Option<bool>,
    ) -> Result<impl Future<Output = Result<()>> + Send + 'static> {
        self.publications
            .get(&publication_id)
            .and_then(Capture::lease)
            .filter(|lease| lease.id == capture_id)
            .ok_or_else(|| anyhow!("input_source_unavailable"))?
            .set_input_policy(mode, password, simultaneous)
    }

    fn input_source(&self, publication_id: Uuid, capture_id: Option<Uuid>) -> Result<&piik_native::input::Source> {
        self.publications
            .get(&publication_id)
            .and_then(Capture::lease)
            .filter(|lease| capture_id.is_none_or(|id| id == lease.id))
            .and_then(|lease| lease.remote.as_ref())
            .ok_or_else(|| anyhow!("input_source_unavailable"))
    }

    pub(super) fn decide_input(
        &self,
        publication_id: Uuid,
        controller_session_id: Uuid,
        intent: Uuid,
        allow: bool,
        stop_shortcut: Option<u8>,
    ) -> Result<()> {
        let source = self.input_source(publication_id, None)?;
        if allow {
            source.ensure_decision_shortcut(controller_session_id, intent, stop_shortcut)?;
        }
        source.decide(controller_session_id, intent, allow)
    }

    pub(super) fn set_input_shortcut(
        &self,
        publication_id: Uuid,
        capture_id: Option<Uuid>,
        key: u8,
    ) -> Result<impl Future<Output = Result<()>> + Send + 'static> {
        self.input_source(publication_id, capture_id)?.set_shortcut(key)
    }

    fn install_prepared(
        &mut self,
        publication_id: Uuid,
        mut lease: CaptureLease,
        codec: VideoCodec,
    ) -> Result<Value> {
        let capture = self
            .publications
            .get_mut(&publication_id)
            .expect("a live capture request owns its slot");
        let value = json!({"captureId":lease.id,"sessionId":lease.session_id,"codec":codec.wire_name()});
        if let Some(audio) = lease.audio.take() {
            capture.audio = Some(PublicationAudio {
                updates: audio.audio_state(),
                mixer: audio,
            });
        }
        if let Some(audio) = capture.audio() {
            audio.configure(capture.audio_settings)?;
        }
        let pending = capture
            .pending
            .as_mut()
            .expect("a live capture request owns its pending slot");
        pending.phase = CapturePhase::Prepared(SourceLease::Capture {
            lease,
            input_updates: None,
        });
        Ok(value)
    }
}

struct PublicationAudio {
    mixer: CaptureAudio,
    updates: Option<watch::Receiver<SourceAudioState>>,
}

#[derive(Default)]
struct Capture {
    active: Option<SourceLease>,
    pending: Option<PendingCapture>,
    audio: Option<PublicationAudio>,
    audio_settings: SourceAudioSettings,
}
enum SourceLease {
    Capture {
        lease: CaptureLease,
        input_updates: Option<watch::Receiver<SourceView>>,
    },
    External(ExternalLease),
}
impl SourceLease {
    fn external_identity(&self) -> Option<(Uuid, Uuid)> {
        match self {
            Self::External(lease) if !lease.is_stopped() => Some((lease.id, lease.session_id)),
            _ => None,
        }
    }
    fn id(&self) -> Uuid {
        match self {
            Self::Capture { lease, .. } => lease.id,
            Self::External(lease) => lease.id,
        }
    }
    fn producer_id(&self) -> Uuid {
        match self {
            Self::Capture { lease, .. } => lease.producer_id(),
            Self::External(lease) => lease.id,
        }
    }
    fn is_stopped(&self) -> bool {
        match self {
            Self::Capture { lease, .. } => lease.is_stopped(),
            Self::External(lease) => lease.is_stopped(),
        }
    }
    fn scope(&self) -> &piik_native::peer::CaptureScope {
        match self {
            Self::Capture { lease, .. } => &lease.scope,
            Self::External(lease) => &lease.scope,
        }
    }
    fn capture(&self) -> Option<&CaptureLease> {
        match self {
            Self::Capture { lease, .. } => Some(lease),
            _ => None,
        }
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum SourceKind {
    Capture,
    External,
}
struct PendingCapture {
    kind: SourceKind,
    request: AbortHandle,
    phase: CapturePhase,
}
enum CapturePhase {
    Preparing,
    WaitingForExternal(Uuid),
    Prepared(SourceLease),
    // The host result owns a submitted switch even if the source ends first.
    Committing(Uuid),
}
impl CapturePhase {
    fn candidate_id(&self) -> Option<Uuid> {
        match self {
            Self::Preparing => None,
            Self::WaitingForExternal(id) | Self::Committing(id) => Some(*id),
            Self::Prepared(lease) => Some(lease.id()),
        }
    }

    fn prepared(&self) -> Option<&SourceLease> {
        match self {
            Self::Prepared(lease) => Some(lease),
            _ => None,
        }
    }
}
impl Capture {
    fn install_native(
        &mut self,
        mut lease: CaptureLease,
        mut input_updates: Option<watch::Receiver<SourceView>>,
    ) -> (Option<SourceAudioState>, Option<SourceView>) {
        let retained = lease.retains_video();
        if let Some(SourceLease::Capture {
            lease: previous,
            input_updates: previous_updates,
        }) = self.active.as_mut()
        {
            if previous.producer_id() == lease.producer_id() {
                input_updates = previous_updates.take();
            }
            lease.adopt_previous(previous);
        }
        let initial_input = lease.input_state.as_ref().map(|state| {
            let snapshot = state.borrow().clone();
            if !retained {
                input_updates = Some(state.clone());
            }
            snapshot
        });
        let initial_audio = lease.audio_state().map(|state| state.borrow().clone());
        self.pending = None;
        self.active = Some(SourceLease::Capture {
            lease,
            input_updates,
        });
        (initial_audio, initial_input)
    }

    fn audio(&self) -> Option<&CaptureAudio> {
        self.audio.as_ref().map(|audio| &audio.mixer)
    }

    fn pending_for(&mut self, producer: Uuid) -> Option<&mut PendingCapture> {
        self.pending
            .as_mut()
            .filter(|pending| pending.phase.candidate_id() == Some(producer))
    }
    fn retire_producer(&mut self, producer: Uuid) -> bool {
        let active = self
            .active
            .as_ref()
            .is_some_and(|source| source.id() == producer);
        let pending = self.pending_for(producer).is_some();
        if active {
            self.active = None;
        }
        if pending {
            self.pending = None;
        }
        active || pending
    }
    fn external_event(
        &self,
        publication: Uuid,
        prepared: bool,
        closed: bool,
        error: Option<&str>,
        format: Option<piik_native::peer::UnsupportedVideoFormat>,
    ) -> ControlEvent {
        external_input_event(
            publication,
            self.active
                .as_ref()
                .and_then(SourceLease::external_identity),
            prepared
                .then(|| {
                    self.pending
                        .as_ref()
                        .and_then(|pending| pending.phase.prepared())
                        .and_then(SourceLease::external_identity)
                })
                .flatten(),
            closed,
            error,
            format,
        )
    }
    fn lease(&self) -> Option<&CaptureLease> {
        self.source().and_then(SourceLease::capture)
    }
    fn source(&self) -> Option<&SourceLease> {
        self.active.as_ref().filter(|lease| !lease.is_stopped())
    }
    fn prepare(
        &mut self,
        kind: SourceKind,
        settings: SourceAudioSettings,
    ) -> Result<(AbortHandle, futures_util::future::AbortRegistration)> {
        settings.validate()?;
        anyhow::ensure!(self.pending.is_none(), "capture_pending");
        if self.lease().is_none() {
            self.audio_settings = settings;
        }
        let (request, registration) = AbortHandle::new_pair();
        self.pending = Some(PendingCapture {
            kind,
            request: request.clone(),
            phase: CapturePhase::Preparing,
        });
        Ok((request, registration))
    }
    fn configure_audio(&mut self, settings: SourceAudioSettings) -> Result<()> {
        settings.validate()?;
        anyhow::ensure!(
            self.lease().is_some() || self.pending.is_some(),
            "capture_unavailable"
        );
        if let Some(audio) = self.audio().filter(|audio| !audio.is_stopped()) {
            audio.configure(settings)?;
        } else {
            anyhow::ensure!(self.pending.is_some(), "capture_unavailable");
        }
        self.audio_settings = settings;
        Ok(())
    }
}

impl Drop for PendingCapture {
    fn drop(&mut self) {
        self.request.abort();
    }
}

pub(super) fn capture_end_event(
    publication_id: Uuid,
    capture_id: Uuid,
    result: Option<Result<(), String>>,
) -> ControlEvent {
    ControlEvent::CaptureEnded {
        publication_id,
        capture_id,
        failed: result.is_some_and(|result| result.is_err()),
    }
}

fn capture_start_error(error: anyhow::Error) -> anyhow::Error {
    #[cfg(all(windows, feature = "capture"))]
    if error.is::<piik_native::capture::CaptureSupportFailure>() {
        return anyhow!("capture_windows_unavailable");
    }
    if error.is::<Aborted>() {
        anyhow!("capture_cancelled")
    } else if error.is::<piik_native::capture::WorkerExecutableMissing>() {
        anyhow!("{}", piik_native::capture::WorkerExecutableMissing)
    } else if error.is::<piik_native::capture::EncoderConfigurationFailed>() {
        anyhow!("{}", piik_native::capture::EncoderConfigurationFailed)
    } else {
        anyhow!("capture_failed")
    }
}

pub(super) async fn prepare_capture(
    commands: &mpsc::Sender<HostCommand>,
    publication_id: Uuid,
    room_id: String,
    options: CaptureOptions,
    replaces: Option<Uuid>,
    picker: Option<(&mpsc::Sender<ControlEvent>, &str)>,
    windows: Option<&page::Dispatcher>,
) -> Result<(CaptureLease, VideoCodec)> {
    options.settings.validate()?;
    #[cfg(target_os = "windows")]
    let mut options = options;
    #[cfg(target_os = "windows")]
    if options.audio {
        let selected = options.exclude_audio.as_ref().or_else(||
            matches!(options.target.kind, piik_native::capture::TargetKind::Window).then_some(&options.target));
        if let (Some(target), Some(dispatch)) = (selected, windows) {
            // Native owns retiring a previous unfiltered input before applying an explicit exclusion.
            options.audio_process = page::audio_process(target, dispatch).await;
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = windows;
    let mut lease = session::request(commands.reserve().await, |result| {
        HostCommand::PrepareCapture(PrepareCapture {
            publication_id,
            room_id,
            options,
            replaces,
            result,
        })
    })
    .await?
    .map_err(anyhow::Error::msg)?;
    if let Some((events, request_id)) = picker {
        events
            .send(ControlEvent::PickerReady {
                request_id: request_id.to_owned(),
                capture_id: lease.id,
            })
            .await?;
    }
    lease.ready().await.map_err(capture_start_error)?;
    let codec = lease.video_codec()?;
    Ok((lease, codec))
}

async fn commit_capture(
    commands: &mpsc::Sender<HostCommand>,
    mut lease: SourceLease,
    replacing: bool,
    control_off: bool,
) -> Result<SourceLease> {
    anyhow::ensure!(!lease.is_stopped(), "capture_cancelled");
    let capture = lease.capture();
    let retaining = capture.is_some_and(CaptureLease::retains_video);
    let video_settings = capture.and_then(CaptureLease::video_settings);
    let input = session::request(commands.reserve().await, |result| {
        HostCommand::CommitCapture(CommitCapture {
            scope: lease.scope().clone(),
            capture_id: lease.id(),
            lifetime: match &lease {
                SourceLease::Capture { .. } => CaptureLifetime::PageControl,
                SourceLease::External(_) => CaptureLifetime::NetworkSession,
            },
            replacing,
            control_off,
            retaining,
            video_settings,
            result,
        })
    })
    .await?
    .map_err(anyhow::Error::msg)?;
    if let SourceLease::Capture { lease, .. } = &mut lease {
        lease.remote = input.remote;
        lease.input_state = input.state;
    }
    Ok(lease)
}
pub(super) async fn publish_capture_settings(
    commands: &mpsc::Sender<HostCommand>,
    scope: piik_native::peer::CaptureScope,
    capture_id: Uuid,
    settings: piik_core::wire::VideoSettings,
) -> Result<()> {
    session::request(commands.reserve().await, |result| {
        HostCommand::PublishCaptureSettings(PublishCaptureSettings {
            scope,
            capture_id,
            settings,
            result,
        })
    })
    .await?
    .map_err(anyhow::Error::msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_start_reports_only_the_actionable_failure_code() {
        #[cfg(all(windows, feature = "capture"))]
        {
            let cause = piik_native::capture::CaptureSupportFailure::Session(Some(0x8007000eu32 as i32));
            let failure = anyhow!("private system detail").context(cause);
            assert_eq!(capture_start_error(failure).to_string(), "capture_windows_unavailable");
        }
        assert_eq!(capture_start_error(anyhow!("capture_windows_unavailable")).to_string(), "capture_failed");
        let missing = anyhow::Error::new(piik_native::capture::WorkerExecutableMissing).context("private detail");
        assert_eq!(capture_start_error(missing).to_string(), "capture_worker_executable_missing");
        assert_eq!(capture_start_error(anyhow!("capture_worker_executable_missing")).to_string(), "capture_failed");
        let failure = anyhow!("private provider detail").context(piik_native::capture::EncoderConfigurationFailed);
        assert_eq!(capture_start_error(failure).to_string(), "capture_encoder_configuration_failed");
        assert_eq!(capture_start_error(anyhow!("capture_encoder_configuration_failed")).to_string(), "capture_failed");
        assert_eq!(capture_start_error(Aborted.into()).to_string(), "capture_cancelled");
    }

    #[test]
    fn publication_audio_settings_survive_pending_picture_work_and_end_with_the_page_capture() {
        let old = SourceAudioSettings {
            bitrate: 96_000,
            gain: 1.0,
        };
        let muted = SourceAudioSettings { gain: 0.0, ..old };
        let mut capture = Capture::default();
        assert_eq!(
            capture.configure_audio(muted).unwrap_err().to_string(),
            "capture_unavailable"
        );
        let (_request, _registration) = capture.prepare(SourceKind::Capture, old).unwrap();
        capture.configure_audio(muted).unwrap();
        assert_eq!(capture.audio_settings, muted);
        // A duplicate preparation cannot replace accepted audio intent while
        // the existing request owns its first frame/commit wait.
        assert_eq!(
            capture
                .prepare(SourceKind::Capture, old)
                .unwrap_err()
                .to_string(),
            "capture_pending"
        );
        assert_eq!(capture.audio_settings, muted);
        assert!(capture
            .configure_audio(SourceAudioSettings {
                gain: f32::NAN,
                ..old
            })
            .is_err());
        assert_eq!(capture.audio_settings, muted);
        let publication = Uuid::new_v4();
        let inputs = whip::Inputs::default();
        let mut captures = PageCaptures::new(mpsc::channel(1).0, &inputs, 0);
        captures.publications.insert(publication, capture);
        captures.cancel_native(publication).unwrap();
        assert_eq!(
            captures
                .configure_audio(publication, old)
                .unwrap_err()
                .to_string(),
            "capture_unavailable"
        );
        drop(captures.next());
        assert!(captures.publications.is_empty());
    }

    #[cfg(feature = "capture")]
    #[tokio::test]
    async fn capture_completion_follows_the_active_producer_and_current_lease() {
        let publication = Uuid::new_v4();
        let audio_replacement = Uuid::new_v4();
        let (finished, ended) = oneshot::channel();
        finished
            .send(Err("private codec failure".to_owned()))
            .unwrap();
        assert_eq!(
            json!(capture_end_event(
                publication,
                audio_replacement,
                ended.await.ok()
            )),
            json!({
                "type":"capture_ended", "publicationId":publication, "captureId":audio_replacement, "failed":true,
            })
        );
        for result in [Some(Ok(())), None] {
            assert_eq!(
                json!(capture_end_event(publication, audio_replacement, result))["failed"],
                false
            );
        }
    }
}
