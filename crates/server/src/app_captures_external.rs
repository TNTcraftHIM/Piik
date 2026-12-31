use super::*;

impl PageCaptures<'_> {
    fn begin_external(
        &mut self,
        publication: Uuid,
    ) -> Result<(AbortHandle, futures_util::future::AbortRegistration)> {
        let capture = self.publications.entry(publication).or_default();
        capture.prepare(SourceKind::External, capture.audio_settings)
    }

    fn wait_for_external(
        &mut self,
        publication: Uuid,
        generation: Uuid,
    ) -> futures_util::future::AbortRegistration {
        let (cancel, registration) = AbortHandle::new_pair();
        let pending = self
            .publications
            .get_mut(&publication)
            .unwrap()
            .pending
            .as_mut()
            .unwrap();
        pending.request = cancel;
        pending.phase = CapturePhase::WaitingForExternal(generation);
        registration
    }

    pub(in crate::app) fn prepare_external_input(
        &mut self,
        id: &str,
        publication_id: Uuid,
        room_id: String,
    ) -> Result<Option<Value>> {
        anyhow::ensure!(
            piik_native::peer::supports_external_input(),
            "external_input_unavailable"
        );
        if let Some(permit) = self.external_page.permits.get(&publication_id) {
            anyhow::ensure!(
                permit.authority.scope.room_id == room_id && !permit.stopped(),
                "capture_room_mismatch"
            );
            return Ok(Some(permit.descriptor(self.port)));
        }
        let commands = self.commands.clone();
        let (cancel, registration) = self.begin_external(publication_id)?;
        let id = id.to_owned();
        self.pending.push(
            async move {
                let authority = Abortable::new(
                    async {
                        session::request(commands.reserve().await, |result| {
                            HostCommand::AuthorizeInput {
                                publication_id,
                                room_id: room_id.clone(),
                                result,
                            }
                        })
                        .await?
                        .map_err(anyhow::Error::msg)
                    },
                    registration,
                )
                .await
                .unwrap_or_else(|_| Err(anyhow!("capture_cancelled")));
                Completion::Authorized((id, publication_id, room_id, cancel, authority))
            }
            .boxed(),
        );
        Ok(None)
    }

    pub(super) fn finish_authorization(
        &mut self,
        (id, publication_id, room_id, cancel, authority): Authorization,
    ) -> Vec<CaptureOutput> {
        let cancelled = cancel.is_aborted();
        if !cancelled {
            if let Some(capture) = self.publications.get_mut(&publication_id) {
                capture.pending = None;
            }
        }
        let result = authority.and_then(|authority| {
            anyhow::ensure!(!cancelled, "capture_cancelled");
            anyhow::ensure!(authority.is_current(), "room_unavailable");
            if let Some(permit) = self.external_page.permits.get(&publication_id) {
                anyhow::ensure!(
                    permit.authority.scope.room_id == room_id && !permit.stopped(),
                    "capture_room_mismatch"
                );
                return Ok(permit.descriptor(self.port));
            }
            let permit = self.inputs.permit(self.external_requests.clone(), authority);
            let watching = permit.clone();
            self.pending.push(
                async move {
                    let mut authority = watching.authority.clone();
                    let mut cancelled = watching.cancelled();
                    tokio::select! {
                        _ = authority.retired() => {},
                        _ = cancelled.wait_for(|cancelled| *cancelled) => {},
                    }
                    Completion::Revoked((watching.authority.scope.publication_id, watching.id))
                }
                .boxed(),
            );
            let descriptor = permit.descriptor(self.port);
            self.external_page.permits.insert(publication_id, permit);
            Ok(descriptor)
        });
        vec![control_reply(id, result)]
    }

    pub(super) fn finish_revocation(
        &mut self,
        (publication_id, permit_id): (Uuid, Uuid),
    ) -> Vec<CaptureOutput> {
        if !self
            .external_page
            .permits
            .get(&publication_id)
            .is_some_and(|permit| permit.id == permit_id)
        {
            return Vec::new();
        }
        self.external_page.remove(publication_id);
        let event = external_input_event(publication_id, None, None, true, None, None);
        vec![CaptureOutput::Event(event)]
    }

    pub(super) fn finish_request(&mut self, request: whip::Request) -> Vec<CaptureOutput> {
        match request {
            whip::Request::Inspect {
                permit,
                generation,
                response,
            } => {
                let result =
                    if permit.stopped() {
                        Err(StatusCode::GONE)
                    } else if self.external_page.resources.get(&generation).is_some_and(
                        |resource| resource.permit == permit.id && !resource.control.is_stopped(),
                    ) {
                        Ok(())
                    } else {
                        Err(StatusCode::NOT_FOUND)
                    };
                let _ = response.send(result);
            }
            whip::Request::Offer {
                permit,
                offer,
                response,
            } => {
                let publication_id = permit.authority.scope.publication_id;
                if permit.stopped()
                    || !self
                        .external_page
                        .permits
                        .get(&publication_id)
                        .is_some_and(|p| Arc::ptr_eq(p, &permit))
                {
                    let _ = response.send(Err(StatusCode::GONE));
                    return Vec::new();
                }
                let commands = self.commands.clone();
                let Ok((cancel, registration)) = self.begin_external(publication_id)
                else {
                    let _ = response.send(Err(StatusCode::CONFLICT));
                    return Vec::new();
                };
                let replaces = self.publications[&publication_id]
                    .source()
                    .map(SourceLease::producer_id);
                self.pending.push(
                    async move {
                        let mut response = response;
                        let result = whip::prepare(
                            &permit,
                            commands,
                            offer,
                            replaces,
                            registration,
                            &mut response,
                        )
                        .await;
                        Completion::Offered((permit, cancel, response, result))
                    }
                    .boxed(),
                );
            }
            whip::Request::Delete {
                permit,
                generation,
                response,
            } => {
                let Some(resource) = self
                    .external_page
                    .resources
                    .get_mut(&generation)
                    .filter(|r| r.permit == permit.id)
                else {
                    response.send_replace(Some(StatusCode::NOT_FOUND));
                    return Vec::new();
                };
                if resource.termination.request_delete(response) {
                    resource.control.stop();
                }
            }
        }

        Vec::new()
    }

    pub(super) fn finish_offer(
        &mut self,
        (permit, cancel, response, prepared): Offer,
    ) -> Vec<CaptureOutput> {
        let publication_id = permit.authority.scope.publication_id;
        if cancel.is_aborted() || permit.stopped() || response.is_closed() {
            if !cancel.is_aborted() {
                if let Some(capture) = self.publications.get_mut(&publication_id) {
                    capture.pending = None;
                }
            }
            drop(prepared);
            let _ = response.send(Err(StatusCode::GONE));
            return Vec::new();
        }
        match prepared {
            Ok(mut prepared) => {
                let generation = prepared.lease.id;
                let registration = self.wait_for_external(publication_id, generation);
                let ended = prepared
                    .lease
                    .ended
                    .take()
                    .expect("external generation owns completion");
                self.external_page.resources.insert(
                    generation,
                    whip::Resource {
                        permit: permit.id,
                        control: prepared.lease.control(),
                        termination: Default::default(),
                    },
                );
                self.pending.push(
                    async move {
                        Completion::Ended((
                            publication_id,
                            generation,
                            ended
                                .await
                                .unwrap_or_else(|_| Err("external_input_stopped".into())),
                        ))
                    }
                    .boxed(),
                );
                if response.send(Ok((generation, prepared.answer))).is_err() {
                    prepared.lease.stop();
                }
                self.pending.push(
                    async move {
                        let mut revoked = permit.cancelled();
                        let work = async {
                            prepared.lease.ready().await?;
                            Ok(prepared.lease)
                        };
                        let result = tokio::select! {
                            result = Abortable::new(work, registration) => result.unwrap_or_else(|_| Err(anyhow!("capture_cancelled"))),
                            _ = revoked.wait_for(|value| *value) => Err(anyhow!("capture_cancelled")),
                        };
                        Completion::Ready((permit, generation, result))
                    }
                    .boxed(),
                );
            }
            Err(error) => {
                let capture = self.publications.get_mut(&publication_id).unwrap();
                capture.pending = None;
                let _ = response.send(Err(StatusCode::UNPROCESSABLE_ENTITY));
                let reason = error.to_string();
                let retired = reason == "room_unavailable";
                if retired {
                    self.external_page.remove(publication_id);
                }
                let event =
                    capture.external_event(publication_id, false, retired, Some(&reason), None);
                return vec![CaptureOutput::Event(event)];
            }
        }

        Vec::new()
    }

    pub(super) fn finish_ready(
        &mut self,
        (permit, generation, result): Readiness,
    ) -> Vec<CaptureOutput> {
        let publication_id = permit.authority.scope.publication_id;
        let Some(capture) = self.publications.get_mut(&publication_id) else {
            drop(result);
            return Vec::new();
        };
        let Some(pending) = capture.pending_for(generation) else {
            drop(result);
            return Vec::new();
        };
        if permit.stopped() {
            capture.pending = None;
            drop(result);
            return Vec::new();
        }
        let event = match result {
            Ok(lease) if !lease.is_stopped() => {
                pending.phase = CapturePhase::Prepared(SourceLease::External(lease));
                capture.external_event(publication_id, true, false, None, None)
            }
            // The producer ended after reporting readiness. Its terminal
            // result owns the error and retirement of this generation.
            Ok(_) => return Vec::new(),
            Err(error) => {
                let error = error.to_string();
                let retired = error == "room_unavailable";
                capture.pending = None;
                if retired {
                    self.external_page.remove(publication_id);
                }
                let format = self
                    .external_page
                    .resources
                    .get(&generation)
                    .and_then(|resource| resource.control.unsupported_video_format());
                capture.external_event(publication_id, false, retired, Some(&error), format)
            }
        };
        vec![CaptureOutput::Event(event)]
    }

    pub(super) fn finish_end(
        &mut self,
        (publication_id, generation, ended): ExternalEnd,
    ) -> Vec<CaptureOutput> {
        let Some(resource) = self.external_page.resources.get_mut(&generation) else {
            return Vec::new();
        };
        resource.termination.finish(ended);
        if self
            .publications
            .get(&publication_id)
            .and_then(|capture| capture.pending.as_ref())
            .is_some_and(
                |pending| matches!(pending.phase, CapturePhase::Committing(id) if id == generation),
            )
        {
            return Vec::new();
        }
        self.retire_external(publication_id, generation)
            .into_iter()
            .map(CaptureOutput::Event)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use whip::{prepare, Inputs};

    #[cfg(feature = "capture")]
    #[test]
    fn old_external_ready_and_end_cannot_retire_the_successor_pending_source() {
        let inputs = whip::Inputs::default();
        let mut captures = PageCaptures::new(mpsc::channel(1).0, &inputs, 0);
        let publication = Uuid::new_v4();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        captures.begin_external(publication).unwrap();
        let old = captures.wait_for_external(publication, first).handle();
        captures.cancel_external_input(publication).unwrap();
        captures.begin_external(publication).unwrap();
        let current = captures.wait_for_external(publication, second).handle();
        let capture = captures.publications.get_mut(&publication).unwrap();
        assert!(old.is_aborted());
        assert!(capture.pending_for(first).is_none());
        assert!(!capture.retire_producer(first));
        assert_eq!(
            capture.pending.as_ref().unwrap().phase.candidate_id(),
            Some(second)
        );
        assert!(!current.is_aborted());
        assert!(capture.retire_producer(second));
        assert!(current.is_aborted());
        assert!(capture.pending.is_none());
    }

    #[tokio::test]
    async fn offer_preparation_retires_when_its_page_permit_or_http_caller_cancels() {
        for cause in ["page", "permit", "http"] {
            let (snapshot, observed) = watch::channel(None);
            let publication = Uuid::new_v4();
            let (requests, _queue) = mpsc::channel(1);
            let inputs = Inputs::default();
            let permit = inputs.permit(
                requests,
                piik_native::peer::InputAuthority {
                    scope: piik_native::peer::CaptureScope {
                        publication_id: publication,
                        room_id: "owned-room".into(),
                        binding_id: Uuid::new_v4(),
                    },
                    snapshot: observed,
                },
            );
            let (commands, mut native) = mpsc::channel(1);
            let (response, http) = oneshot::channel();
            let mut http = Some(http);
            let mut captures = PageCaptures::new(commands.clone(), &inputs, 0);
            captures
                .external_page
                .permits
                .insert(publication, permit.clone());
            let (_cancel, registration) = captures.begin_external(publication).unwrap();
            let source = permit.clone();
            let work = tokio::spawn(async move {
                let mut response = response;
                prepare(
                    &source,
                    commands,
                    "owned-offer".into(),
                    None,
                    registration,
                    &mut response,
                )
                .await
            });
            let HostCommand::PrepareExternal(pending) = native.recv().await.unwrap() else {
                panic!("expected Native external preparation")
            };
            assert!(!pending.result.is_closed());
            match cause {
                "page" => {
                    let event = captures.cancel_external_input(publication).unwrap().unwrap();
                    assert_eq!(json!(event)["state"], "closed");
                    assert!(!captures.external_page.permits.contains_key(&publication));
                }
                "permit" => permit.revoke(),
                "http" => {
                    drop(http.take());
                }
                _ => unreachable!(),
            }
            let result = timeout(Duration::from_secs(1), work)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                result.err().unwrap().to_string(),
                "capture_cancelled",
                "{cause}"
            );
            assert!(
                pending.result.is_closed(),
                "{cause} must cancel Native's pending preparation result"
            );
            assert_eq!(*permit.cancelled().borrow(), cause != "http");
            drop(snapshot);
        }
    }

    #[test]
    fn cancelling_external_waiting_or_first_frame_retires_the_permit_not_the_next_candidate() {
        for first_frame in [false, true] {
            let publication = Uuid::new_v4();
            let binding = Uuid::new_v4();
            let state: piik_core::wire::Snapshot = serde_json::from_value(json!({
                "channel":{"id":Uuid::new_v4(),"name":"Owned fixture","icon":"couch","ownerId":null,"userCount":1,"historyWindow":100,
                    "hostingMode":"lightweight","roomCreationPolicy":"ordinary","askUnnamedMemberName":false,"managedRoomIds":[],
                    "rooms":[{"id":"room","name":"Room","icon":"couch","creatorId":Uuid::new_v4(),"access":"private","hidden":false,
                        "hasPassword":false,"voiceBitrate":64000,"relayCapacity":2,"relayOverride":null,"can":["read"],"available":true,"reading":false,
                        "lastMessageSeq":0,"participantSessionIds":[],"fileActivity":[],"capabilities":{"attachments":true},
                        "delivery":{"hostSessionId":Uuid::new_v4(),"bindingId":binding}}]},
                "files":[],"users":[],"sessions":[],"publications":[],"voice":[],"subscriptions":[],"pairs":[],"iceServers":[],
                "watchActivities":[],"watchSubscriptions":[],"watchBytes":[]
            })).unwrap();
            let (snapshot, observed) = watch::channel(Some(state));
            let inputs = Inputs::default();
            let mut captures = PageCaptures::new(mpsc::channel(1).0, &inputs, 0);
            let (cancel, _) = captures.begin_external(publication).unwrap();
            let authority = piik_native::peer::InputAuthority {
                scope: piik_native::peer::CaptureScope {
                    publication_id: publication,
                    room_id: "room".into(),
                    binding_id: binding,
                },
                snapshot: observed,
            };
            captures.finish_authorization(("arm".into(), publication, "room".into(), cancel, Ok(authority)));
            let permit = captures.external_page.permits[&publication].clone();
            let mut headers = HeaderMap::new();
            headers.insert(
                header::AUTHORIZATION,
                format!("Bearer {}", permit.descriptor(0)["token"].as_str().unwrap())
                    .parse()
                    .unwrap(),
            );
            assert!(inputs.authorized(permit.id, &headers).is_some());
            let current = snapshot.send_replace(None);
            assert!(inputs.authorized(permit.id, &headers).is_none());
            assert!(captures.next().now_or_never().is_none(), "signaling loss sent closed");
            snapshot.send_replace(current);
            assert!(captures.next().now_or_never().is_none());
            assert!(inputs.authorized(permit.id, &headers).is_some());
            let previous = Uuid::new_v4();
            let cancelled = first_frame.then(|| {
                captures.begin_external(publication).unwrap();
                captures.wait_for_external(publication, previous).handle()
            });
            let audio_settings = SourceAudioSettings {
                bitrate: 96_000,
                gain: 0.5,
            };
            captures
                .publications
                .entry(publication)
                .or_default()
                .audio_settings = audio_settings;
            let event = captures.cancel_external_input(publication).unwrap().unwrap();
            assert_eq!(
                json!(event),
                json!(external_input_event(
                    publication,
                    None,
                    None,
                    true,
                    None,
                    None
                ))
            );
            let capture = captures.publications.get_mut(&publication).unwrap();
            assert!(capture.pending.is_none());
            assert_eq!(capture.audio_settings, audio_settings);
            assert!(cancelled.is_none_or(|request| request.is_aborted()));
            assert!(
                inputs.authorized(permit.id, &headers).is_none(),
                "late offers must lose their original permit"
            );
            assert!(!captures.external_page.permits.contains_key(&publication));

            let next = Uuid::new_v4();
            captures.begin_external(publication).unwrap();
            let current = captures.wait_for_external(publication, next).handle();
            let capture = captures.publications.get_mut(&publication).unwrap();
            assert!(
                capture.pending_for(previous).is_none(),
                "late readiness cannot install the cancelled source"
            );
            assert!(
                !capture.retire_producer(previous),
                "late end cannot retire the successor"
            );
            assert!(!current.is_aborted());
            assert_eq!(
                capture.pending.as_ref().unwrap().phase.candidate_id(),
                Some(next)
            );
        }
    }
}
