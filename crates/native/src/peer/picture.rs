//! A temporary video carrier on an existing selected flow. The source generation
//! and the receiver's exact SDP exchange belong to this Output, not to the room.
use super::*;
use piik_core::wire::{PictureSignal, PictureState};

pub(super) struct Picture {
    pub(super) flow: Uuid,
    pub(super) incumbent: Uuid,
    pub(super) source_feed: crate::media::video::Video,
    pub(super) output: Output,
    pub(super) exchange: Option<Uuid>,
    pub(super) accepted: bool,
    pub(super) deadline: Instant,
}
impl Picture {
    pub(super) fn new(flow: Uuid, incumbent: Uuid, source_feed: crate::media::video::Video,
        output: Output, now: Instant) -> Self
    {
        Self { flow, incumbent, source_feed, output, exchange: None, accepted: false,
            deadline: now + Duration::from_millis(piik_core::SCREEN_PREPARE_MS) }
    }

    pub(super) fn begin_exchange(&mut self, exchange: Uuid) {
        self.exchange = Some(exchange);
        self.output.set_paused(true);
        // Pause retires the writable feed before a new offer can reuse its MSID.
        // The new receiver proof belongs to the first write under its own answer.
        if self.accepted {
            if let Some(input) = self.output.video_input().and_then(|input| input.upgrade()) {
                input.mark_trial();
            }
        }
        self.accepted = false;
    }

    pub(super) fn floor_format_negotiated(&self) -> bool {
        self.output.floor_format_negotiated(&self.source_feed)
    }

    pub(super) fn binding(&self, exchange: Uuid) -> PictureSignal {
        PictureSignal {
            flow_id: self.flow,
            stream_id: self.output.stream.clone(),
            exchange_id: exchange,
            state: PictureState::Offered,
        }
    }
    fn source_is_current(&self, source: &Source) -> bool {
        if self.output.carrier_picture.is_some() {
            return source.video().is_some_and(|current| current.same(&self.source_feed));
        }
        #[cfg(feature = "capture")]
        {
            source
                .video()
                .is_some_and(|current| current.same(&self.source_feed))
                && self.output.same_capture_encoding(source)
        }
        #[cfg(not(feature = "capture"))]
        {
            let _ = source;
            false
        }
    }
    fn matches(&self, event: &PictureSignal) -> bool {
        self.flow == event.flow_id
            && self.exchange == Some(event.exchange_id)
            && self.output.stream == event.stream_id
    }
}

#[cfg(feature = "capture")]
pub(super) fn live_capture(producers: &HashMap<Uuid, PreparedSource>, id: Uuid) -> Option<Source> {
    let owner = producers.get(&id)?;
    if !owner.selected || owner.producer.is_stopped() {
        return None;
    }
    owner
        .producer
        .capture()?
        .producer
        .source
        .borrow()
        .as_ref()
        .filter(|s| s.id == id)
        .cloned()
}

#[cfg(feature = "capture")]
pub(super) fn picture_slot(
    pair: &Pair,
    producers: &HashMap<Uuid, PreparedSource>,
    publications: &HashMap<Uuid, PublicationInfo>,
) -> Option<(Uuid, Uuid)> {
    if !pair.connected()
        || pair.pending_offer.is_some()
        || pair.plan.outgoing.iter().any(|f| !f.selected)
    {
        return None;
    }
    pair.plan.outgoing.iter().find_map(|flow| {
        let old = pair.outputs.get(&(flow.id, MediaKind::Video))?;
        if publications.get(&flow.publication_id)?.paused
            || old.wants_picture()
            || !old.delivered.load(Ordering::Relaxed)
            || !pair.stable_outputs.as_ref()?.contains(&old.id)
        {
            return None;
        }
        let source = live_capture(producers, old.source)?;
        if !old.same_capture_encoding(&source) { return None; }
        if source
            .video()
            .zip(old.trial_attempt.as_ref())
            .is_some_and(|(feed, tried)| tried.same(feed))
        {
            return None;
        }
        let available = source.picture_candidates()
            .any(|codec| old.picture_encoder_available(&codec.matching_format()));
        available.then_some((flow.id, old.id))
    })
}

#[cfg(feature = "capture")]
impl Pair {
    pub(super) fn reject_picture_encoder(&mut self, trial: &mut Picture, source: &Source, codec: crate::capture::VideoCodec) {
        if trial.output.carrier_picture.is_some() || !trial.source_is_current(source) {
            return;
        }
        let Some(family) = codec.matching_format().carrier_family() else { return };
        let Some(old) = self.outputs.get_mut(&(trial.flow, MediaKind::Video))
            .filter(|output| output.id == trial.incumbent && output.same_capture_encoding(source))
        else { return };
        if !old.failed_picture_encoders.contains(&family) {
            old.failed_picture_encoders.push(family);
        }
        trial.output.failed_picture_encoders.clone_from(&old.failed_picture_encoders);
        if trial.output.has_trial_codec() {
            old.trial_attempt = None;
        }
    }

    pub(super) fn clear_trial_attempt(&mut self, trial: &Picture) {
        if let Some(old) = self
            .outputs
            .get_mut(&(trial.flow, MediaKind::Video))
            .filter(|o| o.id == trial.incumbent)
        {
            old.trial_attempt = None;
        }
    }
}

impl Driver {
    /// Project current owner facts without advancing sampling windows or publishing demand.
    pub(super) fn picture_diagnostics(&self) -> Vec<serde_json::Value> {
        self.pairs.values().flat_map(|pair| {
            #[cfg(feature = "capture")]
            let slot = picture_slot(pair, &self.local_producers, &self.publications);
            #[cfg(not(feature = "capture"))]
            let slot: Option<(Uuid, Uuid)> = None;
            let estimate = *pair.bandwidth.borrow();
            pair.plan.outgoing.iter().filter(|flow| flow.selected).filter_map(move |flow| {
                let output = pair.outputs.get(&(flow.id, MediaKind::Video))?;
                let trial = pair.picture.as_ref().filter(|trial| trial.flow == flow.id);
                #[cfg(feature = "capture")]
                let capture = live_capture(&self.local_producers, output.source);
                #[cfg(feature = "capture")]
                let attempted = capture.as_ref().and_then(Source::video)
                    .zip(output.trial_attempt.as_ref())
                    .is_some_and(|(feed, previous)| previous.same(feed));
                #[cfg(feature = "capture")]
                let live_capture = capture.is_some();
                #[cfg(not(feature = "capture"))]
                let (attempted, live_capture) = (false, false);
                let grants = |out: &Output| {
                    #[cfg(feature = "capture")]
                    {
                        let collect = |demands: &[crate::media::encodings::VideoDemand]| {
                            demands.iter().filter(|demand| demand.output == out.id).map(|demand| {
                                let (kind, codec, bps) = match demand.encoding {
                                    crate::media::encodings::EncodingRequest::Forward => ("forward", None, None),
                                    crate::media::encodings::EncodingRequest::Paused => ("paused", None, None),
                                    crate::media::encodings::EncodingRequest::Encode(codec, bps) => ("encode", Some(codec), Some(bps.get())),
                                };
                                serde_json::json!({"rid":demand.rid, "allocationEncoderBps":demand.allocation.encoder_bps,
                                    "request":kind, "encoder":codec, "requestedEncoderBps":bps})
                            }).collect::<Vec<_>>()
                        };
                        if let Some(producer) = self.local_producers.get(&out.source)
                            .filter(|source| source.selected && !source.producer.is_stopped())
                            .and_then(|source| source.producer.capture())
                        {
                            return Some(collect(&producer.producer.diagnostics_demands()));
                        }
                        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
                        if let Some(grants) = self.derived.get(&out.source)
                            .and_then(|producer| producer.with_diagnostic_demands(collect))
                        {
                            return Some(grants);
                        }
                    }
                    let _ = out;
                    None::<Vec<serde_json::Value>>
                };
                let formats = |out: &Output| out.codecs().iter().map(|codec| {
                    crate::media::diagnostic_format(&codec.rtp_codec)
                }).collect::<Vec<_>>();
                let trial_state = trial.map(|trial| serde_json::json!({
                    "outputId":trial.output.id, "incumbentOutputId":trial.incumbent,
                    "sourceId":trial.output.source, "exchangeId":trial.exchange,
                    "accepted":trial.accepted, "candidateFormatNegotiated":trial.output.has_trial_codec(),
                    "floorFormatNegotiated":trial.output.floor_format_negotiated(&trial.source_feed),
                    "negotiatedFormats":formats(&trial.output), "publishedGrants":grants(&trial.output),
                }));
                Some(serde_json::json!({
                    "pairId":pair.plan.id, "flowId":flow.id, "outputId":output.id, "sourceId":output.source,
                    "connected":pair.connected(), "feedbackBps":estimate.feedback(),
                    "pendingOffer":pair.pending_offer.is_some(),
                    "hasUnselectedFlow":pair.plan.outgoing.iter().any(|flow| !flow.selected),
                    "publicationPaused":self.publications.get(&flow.publication_id).map(|info|info.paused),
                    "stableOutput":pair.stable_outputs.as_ref().map(|stable|stable.contains(&output.id)),
                    "deliveredFloor":output.delivered.load(Ordering::Relaxed),
                    "wantsPicture":output.wants_picture(), "liveCaptureSource":live_capture, "attemptedForCurrentFeed":attempted,
                    "selectedPictureSlot":slot == Some((flow.id, output.id)),
                    "trialAllocationState":if trial.is_some() {"created"} else {"not_created"},
                    "negotiatedFormats":formats(output), "publishedGrants":grants(output), "trial":trial_state,
                }))
            })
        }).collect()
    }

    pub(super) async fn picture_receipt(&mut self, pair: Uuid, event: PictureSignal) {
        let Some(trial) = self.pairs.get(&pair).and_then(|p| p.picture.as_ref()) else { return };
        // A receipt can run before the end-of-turn expiry sweep. Leave a
        // timed-out trial to the same owner that retires it without a receipt.
        let now = Instant::now();
        if !trial.matches(&event) || now >= trial.deadline {
            return;
        }
        let local_accept = event.state == PictureState::Accepted && trial.output.carrier_picture.is_none();
        let grant = if event.state == PictureState::Presented || local_accept {
            self.bandwidth_plans(now)
                .get(&pair)
                .and_then(|plan| plan.video.get(&trial.output.id))
                .is_some_and(|allocation| allocation.encoder_bps > 0)
        } else {
            true
        };
        let authoritative = if let Some(picture) = &trial.output.carrier_picture {
            self.carrier_picture_current(pair, trial.flow, trial.output.source, picture)
        } else {
            #[cfg(feature = "capture")]
            { live_capture(&self.local_producers, trial.output.source).is_some_and(|s| trial.source_is_current(&s)) }
            #[cfg(not(feature = "capture"))]
            { false }
        };
        let Some(p) = self.pairs.get_mut(&pair) else {
            return;
        };
        let Some(trial) = &p.picture else { return };
        let key = (trial.flow, MediaKind::Video);
        let current = p
            .outputs
            .get(&key)
            .is_some_and(|old| old.id == trial.incumbent && old.source == trial.output.source)
            && p.plan.outgoing.iter().any(|flow| {
                flow.selected
                    && self
                        .publications
                        .get(&flow.publication_id)
                        .is_some_and(|i| !i.paused)
                    && flow.id == trial.flow
                    && self.sources.get(&trial.output.source).is_some_and(|s| {
                        s.matches(flow, MediaKind::Video) && trial.source_is_current(s)
                    })
            });
        if !current || !authoritative {
            return;
        }
        match event.state {
            PictureState::Accepted if grant => {
                let trial = p.picture.as_mut().unwrap();
                trial.accepted = true;
                trial.output.set_paused(false);
            }
            PictureState::Presented
                if grant
                    && trial.accepted
                    && trial.floor_format_negotiated()
                    && trial
                        .output
                        .video_input()
                        .and_then(|i| i.upgrade())
                        .is_some_and(|i| i.promote_trial()) =>
            {
                let trial = p.picture.take().unwrap();
                let selected = p.outputs.get_mut(&key).unwrap();
                let old = std::mem::replace(selected, trial.output);
                #[cfg(feature = "capture")]
                {
                    // The selected carrier inherits this source's attempt, including after encoder failure.
                    if selected.carrier_picture.is_none() {
                        selected.trial_attempt = Some(trial.source_feed);
                    }
                }
                // The other media kind retains its existing Output/stream/SSRC.
                old.close(&p.pc).await;
            }
            PictureState::Accepted | PictureState::Failed | PictureState::Presented => {
                let trial = p.picture.take().unwrap();
                if grant {
                    p.reject_carrier_picture(&trial);
                }
                #[cfg(feature = "capture")]
                if !grant {
                    p.clear_trial_attempt(&trial);
                }
                trial.output.close(&p.pc).await;
            }
            _ => {}
        }
    }

    #[cfg(feature = "capture")]
    pub(super) async fn update_pictures(
        &mut self,
        plans: &mut HashMap<Uuid, bandwidth::BandwidthPlan>,
    ) {
        let now = Instant::now();
        for (id, p) in &mut self.pairs {
            for flow in &p.plan.outgoing {
                let Some(output) = p.outputs.get_mut(&(flow.id, MediaKind::Video)) else {
                    continue;
                };
                if output.trial_attempt.is_some()
                    && (!flow.selected
                        || !self
                            .publications
                            .get(&flow.publication_id)
                            .is_some_and(|p| !p.paused)
                        || !live_capture(&self.local_producers, output.source).is_some_and(|s| {
                            s.picture_candidates().next().is_some()
                        }))
                {
                    output.trial_attempt = None;
                }
            }
            if let Some(trial) = &p.picture {
                if trial.output.carrier_picture.is_some() { continue; }
                let serving = p
                    .outputs
                    .get(&(trial.flow, MediaKind::Video))
                    .is_some_and(|o| o.id == trial.incumbent && o.source == trial.output.source);
                let watching = p.plan.outgoing.iter().any(|f| {
                    f.id == trial.flow
                        && f.selected
                        && self
                            .publications
                            .get(&f.publication_id)
                            .is_some_and(|info| !info.paused)
                        && self.sources.get(&trial.output.source).is_some_and(|src| {
                            src.matches(f, MediaKind::Video)
                                && trial.source_is_current(src)
                        })
                });
                let withdrawn = !serving
                    || !watching
                    || !live_capture(&self.local_producers, trial.output.source)
                        .is_some_and(|s| trial.source_is_current(&s))
                    || plans[id].rejected.contains(&trial.output.id)
                    || trial.accepted
                        && plans[id]
                            .video
                            .get(&trial.output.id)
                            .is_none_or(|v| v.encoder_bps == 0)
                    || !p.connected();
                if withdrawn || now >= trial.deadline {
                    plans.get_mut(id).unwrap().retire_local_picture(trial.output.id);
                    let trial = p.picture.take().unwrap();
                    if withdrawn {
                        p.clear_trial_attempt(&trial);
                    }
                    trial.output.close(&p.pc).await;
                }
                continue;
            }
            if !p.connected()
                || p.bandwidth.borrow().feedback().is_none()
                || p.pending_offer.is_some()
                || p.plan.outgoing.iter().any(|f| !f.selected)
            {
                continue;
            }
            let Some((flow, slot)) = picture_slot(p, &self.local_producers, &self.publications)
            else {
                continue;
            };
            if !plans[id]
                .video
                .get(&slot)
                .is_some_and(|v| v.encoder_bps > 0)
            {
                continue;
            }
            let key = (flow, MediaKind::Video);
            let old = p.outputs.get_mut(&key).unwrap();
            let Some(source) = live_capture(&self.local_producers, old.source) else {
                continue;
            };
            old.trial_attempt = source.video().cloned();
            let incumbent = old.id;
            let failed_picture_encoders = old.failed_picture_encoders.clone();
            let stream = Uuid::new_v4().to_string();
            if let Ok(mut candidate) = Output::new(
                &p.pc,
                &source,
                stream,
                *id,
                key,
                self.events.clone(),
                p.reports.clone(),
                false,
                p.plan.can_receive_large_h264,
                false,
            )
            .await
            {
                candidate.failed_picture_encoders = failed_picture_encoders;
                if candidate.prepare_picture(&p.pc).await.is_err() {
                    candidate.close(&p.pc).await;
                    continue;
                }
                p.picture = Some(Picture::new(key.0, incumbent,
                    source.video().expect("raw video was selected").clone(), candidate, now));
            }
        }
    }
}

#[cfg(all(test, windows, feature = "capture"))]
#[tokio::test]
async fn withdrawing_headroom_rearms_the_same_output_but_timeout_does_not() -> Result<()> {
    use crate::capture::{
        ActualEncoderExecution, EncoderImplementation, LimitationDurations, LimitationObservation, LimitationReading,
        VideoCodec, VideoCodecMode,
    };
    use crate::media::{video::{EncodingDemand, Layers, Video, VideoAllocation}, RtpCodecParameters, SourceFeed};
    use crate::media::encodings::{self, EncodingRequest, Encodings};
    use crate::peer::tests::support::{h264, vp8, Fixture};
    use futures_util::StreamExt;

    let mut fixture = Fixture::new(h264()).await?;
    let result = async {
        fixture
            .until(|f| f.driver.pairs[&f.sink].connected())
            .await?;
        let scope = CaptureScope {
            room_id: fixture.publication.room_id.clone(),
            publication_id: fixture.publication.id,
            binding_id: Uuid::new_v4(),
        };
        let _lease = fixture.driver.selected_fixture(
            scope.clone(),
            CaptureLifetime::PageControl,
            VideoCodecMode::Auto,
        )?;
        let owner = fixture
            .driver
            .local_producers
            .values()
            .find(|p| p.scope.publication_id == scope.publication_id)
            .unwrap();
        let capture = &owner.producer.capture().unwrap().producer;
        let mut source = capture.source.borrow().as_ref().unwrap().clone();
        let original = source.video().unwrap();
        let floor = Video::new(original.time(), original.changed());
        floor.set_codec(h264())?;
        source.feed = SourceFeed::Video(floor.clone());
        source.origin = SourceOrigin::Capture(vec![VideoCodec::Vp8, VideoCodec::Av1].into());
        capture.source.send_replace(Some(source.clone()));
        fixture
            .driver
            .publications
            .get_mut(&scope.publication_id)
            .unwrap()
            .session_id = fixture.driver.session;
        fixture.driver.sources.insert(source.id, source.clone());

        let pair = fixture.driver.pairs.get_mut(&fixture.sink).unwrap();
        pair.plan.outgoing.retain(|f| f.selected);
        let flow = &mut pair.plan.outgoing[0];
        flow.input_flow_id = None;
        let key = (flow.id, MediaKind::Video);
        let old = Output::new(
            &pair.pc,
            &source,
            "trial-lifetime".into(),
            fixture.sink,
            key,
            fixture.driver.events.clone(),
            pair.reports.clone(),
            false,
            false,
            false,
        )
        .await?;
        let id = old.id;
        old.delivered.store(true, Ordering::Relaxed);
        if let Some(other) = pair.outputs.insert(key, old) {
            other.close(&pair.pc).await;
        }
        pair.pending_offer = None;
        pair.stable_outputs
            .get_or_insert_with(Default::default)
            .insert(id);
        pair.bandwidth = watch::channel(transport::Estimate::Feedback(3_000_000.)).1;

        let drive = |driver: &Driver| driver.bandwidth_plans(Instant::now());
        let plan = drive(&fixture.driver);
        fixture.driver.reconcile_producers(&plan).await;
        let sampled = fixture.driver.local_diagnostics().await?;
        let row = sampled["pictureEligibility"].as_array().unwrap().iter()
            .find(|row| row["outputId"] == id.to_string()).unwrap();
        assert_eq!(row["feedbackBps"], 3_000_000.0);
        assert_eq!(row["selectedPictureSlot"], true);
        assert_eq!(row["trialAllocationState"], "not_created");
        assert_eq!(row["publishedGrants"][0]["allocationEncoderBps"],
            plan[&fixture.sink].video[&key.0].encoder_bps);
        let source_row = sampled["sources"].as_array().unwrap().iter()
            .find(|row| row["sourceId"] == source.id.to_string()).unwrap();
        assert_eq!(source_row["encoderCandidates"], serde_json::json!(["vp8", "av1"]));

        let mut plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&mut plans).await;
        let pair = fixture.driver.pairs.get_mut(&fixture.sink).unwrap();
        let first = pair
            .picture
            .as_mut()
            .expect("positive headroom starts a trial");
        first.accepted = true;
        pair.bandwidth = watch::channel(transport::Estimate::Feedback(0.)).1;
        let mut plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&mut plans).await;
        assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());
        let mut plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&mut plans).await;
        assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());
        fixture
            .driver
            .pairs
            .get_mut(&fixture.sink)
            .unwrap()
            .bandwidth = watch::channel(transport::Estimate::Feedback(3_000_000.)).1;
        let mut plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&mut plans).await;
        let retry = fixture
            .driver
            .pairs
            .get_mut(&fixture.sink)
            .unwrap()
            .picture
            .as_mut()
            .expect("restored grant rearms");
        let candidate = retry.output.id;
        let exchange = Uuid::new_v4();
        retry.exchange = Some(exchange);
        let mut accept = retry.binding(exchange);
        accept.state = PictureState::Accepted;
        let pair = fixture.driver.pairs.get_mut(&fixture.sink).unwrap();
        let incumbent = &pair.outputs[&key];
        assert!(incumbent.confirm(Some(vec![
            RtpCodecParameters { rtp_codec: h264(), payload_type: 96 },
            RtpCodecParameters { rtp_codec: vp8(), payload_type: 97 },
        ]), Some(&source)));
        let input = incumbent.video_input().unwrap().upgrade().unwrap();
        input.select(&floor, true)?;
        input.set_active(true);
        let frame = |bytes| crate::EncodedFrame {
            bytes: vec![0x65; bytes], keyframe: true, vp8: None, presentation_time: Instant::now(),
        };
        floor.write(frame(74_256));
        let measured = floor.bitrate(Instant::now() + Duration::from_secs(1)).unwrap() as u32;
        assert!((599_000..=600_000).contains(&measured));
        assert!(input.current_unblocked_feed().is_some_and(|video| video.same(&floor)));

        let audio_id = Uuid::new_v4();
        let (audio_source, audio_state) = watch::channel(Some(audio_id));
        let audio = &mut fixture.driver.capture_audio.get_mut(&scope.publication_id).unwrap().1;
        audio.control.source = audio_state;
        let opus_bps = audio.control.settings.borrow().bitrate;
        fixture.driver.sources.insert(audio_id, Source {
            id: audio_id,
            publication_id: source.publication_id,
            origin: SourceOrigin::Local,
            kind: MediaKind::Audio,
            layers: None,
            feed: SourceFeed::Rtp { codec: super::codec(), report: Default::default() },
        });
        pair.bandwidth = watch::channel(transport::Estimate::Feedback(f64::from(1_000_000 + opus_bps))).1;
        let plans = drive(&fixture.driver);
        let preview = &plans[&fixture.sink].video;
        let ordinary = preview[&key.0];
        assert_eq!(ordinary.encoder_bps, 1_000_000);
        assert_eq!(preview[&candidate].encoder_bps, 1_000_000 - measured);
        fixture.driver.picture_receipt(fixture.sink, accept).await;
        assert!(fixture.driver.pairs[&fixture.sink].picture.as_ref().unwrap().accepted);
        let plans = drive(&fixture.driver);
        assert_eq!(plans[&fixture.sink].video[&key.0].encoder_bps, measured);
        assert_eq!(plans[&fixture.sink].video[&candidate], preview[&candidate]);

        let higher = Video::new(floor.time(), floor.changed());
        higher.set_codec(h264())?;
        higher.write(frame(110_000));
        let higher_bps = higher.bitrate(Instant::now() + Duration::from_secs(1)).unwrap();
        assert!(higher_bps > u64::from(measured) && higher_bps < 1_000_000);
        let layers = Layers::new(vec!["low".into(), "high".into()]);
        layers.insert("low".into(), floor.clone());
        layers.insert("high".into(), higher);
        let mut layered_source = source.clone();
        layered_source.layers = Some(layers);
        fixture.driver.local_producers[&source.id].producer.capture().unwrap()
            .producer.source.send_replace(Some(layered_source.clone()));
        fixture.driver.sources.insert(source.id, layered_source);
        let recovery = drive(&fixture.driver);
        assert_eq!(recovery[&fixture.sink].video[&key.0], ordinary);
        assert!(recovery[&fixture.sink].video.get(&candidate).is_none_or(|grant| grant.encoder_bps == 0));
        fixture.driver.local_producers[&source.id].producer.capture().unwrap()
            .producer.source.send_replace(Some(source.clone()));
        fixture.driver.sources.insert(source.id, source.clone());

        fixture.driver.pairs.get_mut(&fixture.sink).unwrap().picture.as_mut().unwrap().deadline = Instant::now();
        let mut plans = drive(&fixture.driver);
        let unrelated = Uuid::new_v4();
        let unrelated_grant = VideoAllocation { forwarding: EncodingDemand::Original, encoder_bps: 120_000 };
        plans.get_mut(&fixture.sink).unwrap().video.insert(unrelated, unrelated_grant);
        let before = &plans[&fixture.sink].video;
        assert_eq!(before[&key.0].encoder_bps, measured);
        assert!(before.contains_key(&candidate));
        fixture.driver.update_pictures(&mut plans).await;
        assert_eq!(plans[&fixture.sink].video[&key.0], ordinary);
        assert_eq!(plans[&fixture.sink].video[&unrelated], unrelated_grant);
        assert!(!plans[&fixture.sink].video.contains_key(&candidate));
        assert_eq!(fixture.driver.capture_audio[&scope.publication_id].1.source(), Some(audio_id));
        drop(audio_source);
        fixture.driver.sources.remove(&audio_id);
        fixture.driver.pairs.get_mut(&fixture.sink).unwrap().bandwidth =
            watch::channel(transport::Estimate::Feedback(3_000_000.)).1;
        for _ in 0..3 {
            let mut plans = drive(&fixture.driver);
            fixture.driver.update_pictures(&mut plans).await;
            assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());
        }
        assert_eq!(fixture.driver.pairs[&fixture.sink].outputs[&key].id, id);

        // Reinstalling the same capture keeps the timeout. Rebuilding encoders under the
        // same floor and negotiated families reopens proof and retires any pending receipt.
        let attached = |source| SourceReady { source, media: InitialMedia::AttachedVideo };
        fixture.driver.install_source(attached(source.clone())).await.unwrap();
        assert!(picture_slot(&fixture.driver.pairs[&fixture.sink], &fixture.driver.local_producers,
            &fixture.driver.publications).is_none());
        for rebuild in 0..2 {
            source.origin = SourceOrigin::Capture(source.encoder_candidates().into());
            fixture.driver.local_producers[&source.id].producer.capture().unwrap()
                .producer.source.send_replace(Some(source.clone()));
            fixture.driver.install_source(attached(source.clone())).await.unwrap();
            if rebuild == 1 {
                let stale = fixture.driver.pairs[&fixture.sink].picture.as_ref().unwrap();
                assert!(!stale.source_is_current(&source));
                let mut plans = drive(&fixture.driver);
                fixture.driver.update_pictures(&mut plans).await;
                assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());
            }
            let mut plans = drive(&fixture.driver);
            fixture.driver.update_pictures(&mut plans).await;
            let pair = &fixture.driver.pairs[&fixture.sink];
            assert_eq!(pair.outputs[&key].id, id);
            assert!(pair.picture.as_ref().unwrap().source_is_current(&source));
        }
        let trial = fixture.driver.pairs.get_mut(&fixture.sink).unwrap().picture.as_mut().unwrap();
        let exchange = Uuid::new_v4();
        trial.exchange = Some(exchange);
        trial.accepted = true;
        let mut receipt = trial.binding(exchange);
        receipt.state = PictureState::Presented;
        let output = trial.output.id;
        let floor = source.video().unwrap().clone();
        let av1 = crate::media::video::Video::new(floor.time(), floor.changed());
        let point = |level| crate::media::RtpCodec {
            sdp_fmtp_line: format!("profile=0;level-idx={level};tier=0"),
            ..VideoCodec::Av1.matching_format()
        };
        let codec = point(8);
        av1.set_codec(codec.clone())?;
        av1.attach_limitation_reader(|| Some(LimitationReading {
            encoder: 42,
            observation: LimitationObservation {
                durations: LimitationDurations { none: 20, bandwidth: 300, cpu: 4_000 },
                processing_since: Some(320),
            },
        }));
        av1.attach_implementation_reader(|| Some(EncoderImplementation {
            provider: None,
            execution: ActualEncoderExecution::Software,
        }));
        let input = trial.output.video_input().unwrap().upgrade().unwrap();
        trial.output.confirm(Some(vec![
            crate::media::RtpCodecParameters { rtp_codec: source.codec().clone(), payload_type: 96 },
            crate::media::RtpCodecParameters { rtp_codec: point(5), payload_type: 45 },
        ]), Some(&source));
        input.select(&av1, true)?;
        input.set_active(true);
        let trial_row = |snapshot: &serde_json::Value| {
            snapshot["outputs"].as_array().unwrap().iter()
                .find(|row| row["outputId"] == output.to_string()).cloned().unwrap()
        };
        let pending = fixture.driver.local_diagnostics().await?;
        assert!(trial_row(&pending).get("encoderLimitations").is_none());
        // Reoffer the same stream after a write but before its presentation receipt.
        let trial = fixture.driver.pairs.get_mut(&fixture.sink).unwrap().picture.as_mut().unwrap();
        trial.output.set_paused(false);
        av1.write(frame(1));
        assert!(input.accepts_trial_packet(&av1, &codec, &point(5)));
        input.sent_trial_packet(&av1, point(5));
        let next = Uuid::new_v4();
        trial.begin_exchange(next);
        assert!(!trial.matches(&receipt));
        input.sent_trial_packet(&av1, point(5)); // A late completion while paused.
        assert!(trial.output.confirm(Some(vec![
            RtpCodecParameters { rtp_codec: source.codec().clone(), payload_type: 96 },
            RtpCodecParameters { rtp_codec: point(4), payload_type: 45 },
        ]), Some(&source)));
        trial.accepted = true;
        trial.output.set_paused(false);
        input.set_active(true);
        av1.write(frame(1));
        assert!(input.accepts_trial_packet(&av1, &codec, &point(4)));
        input.sent_trial_packet(&av1, point(4));
        receipt.exchange_id = next;
        fixture.driver.picture_receipt(fixture.sink, receipt).await;
        assert!(input.accepts_trial_packet(&av1, &codec, &point(4)));
        assert!(!input.accepts_trial_packet(&av1, &codec, &point(3)));
        assert_eq!(fixture.driver.pairs[&fixture.sink].outputs[&key].id, output);
        let live = trial_row(&crate::diagnostics::project_report(
            fixture.driver.local_diagnostics().await?,
            crate::diagnostics::ExportOptions::default(),
        ));
        assert_eq!(live["sourceId"], source.id.to_string());
        assert_eq!(live["flowId"], key.0.to_string());
        assert_eq!(live["pairId"], fixture.sink.to_string());
        let encoder = &live["encoderLimitations"][0];
        assert_eq!(encoder["encoderId"], 42);
        assert_eq!(encoder["format"]["mime"], "video/AV1");
        assert_eq!(encoder["implementation"]["execution"], "software");
        assert_eq!(encoder["durationsMs"], serde_json::json!({"none":20, "bandwidth":300, "cpu":4000}));
        assert_eq!(encoder["processingSinceMs"], 320);
        fixture.driver.event(Event::EncodingFailed {
            publication_id: scope.publication_id, source: source.id, video: av1, retired_supply: None,
            startup_codec: None,
        }).await?;
        let pair = fixture.driver.pairs.get_mut(&fixture.sink).unwrap();
        let selected = &pair.outputs[&key];
        assert!(!selected.wants_picture());
        selected.delivered.store(true, Ordering::Relaxed);
        pair.stable_outputs.as_mut().unwrap().insert(output);
        let mut plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&mut plans).await;
        assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());

        // A real worker startup error reopens proof for the other negotiated family.
        let hevc = VideoCodec::Hevc { main_tier_ceiling: 93 };
        source.origin = SourceOrigin::Capture(vec![VideoCodec::Vp8, VideoCodec::Av1, hevc].into());
        fixture.driver.local_producers[&source.id].producer.capture().unwrap()
            .producer.source.send_replace(Some(source.clone()));
        fixture.driver.install_source(attached(source.clone())).await.unwrap();
        let pair = &fixture.driver.pairs[&fixture.sink];
        let serving = pair.outputs[&key].video_input().unwrap().upgrade().unwrap();
        serving.select(&floor, true)?;
        serving.set_active(true);
        floor.write(frame(74_256));

        let formats = [source.codec().clone(), VideoCodec::Av1.matching_format(), hevc.matching_format()];
        let prepare = |trial: &mut Picture| {
            assert!(trial.output.confirm(Some(formats.iter().cloned().enumerate().map(|(n, rtp_codec)| {
                RtpCodecParameters { rtp_codec, payload_type: 96 + n as u8 }
            }).collect()), Some(&source)));
            trial.accepted = true;
            let exchange = Uuid::new_v4();
            trial.exchange = Some(exchange);
            let mut receipt = trial.binding(exchange);
            receipt.state = PictureState::Presented;
            receipt
        };
        async fn trial_demands(driver: &mut Driver, sink: Uuid, source: Uuid) -> Vec<encodings::VideoDemand> {
            let trial = driver.pairs[&sink].picture.as_ref().unwrap().output.id;
            let plans = driver.bandwidth_plans(Instant::now());
            driver.reconcile_producers(&plans).await;
            driver.local_producers[&source].producer.capture().unwrap()
                .producer.diagnostics_demands().iter().filter(|demand| demand.output == trial).cloned().collect()
        }
        let mut plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&mut plans).await;
        prepare(fixture.driver.pairs.get_mut(&fixture.sink).unwrap().picture.as_mut().unwrap());
        let mut pool = Encodings::new(floor.time(), floor.changed());
        let mut opened = Vec::new();
        let next = trial_demands(&mut fixture.driver, fixture.sink, source.id).await;
        assert!(pool.reconcile(&next, None, |codec, _| {
            opened.push(codec);
            Ok(crate::capture::Encoding::with_test_startup_failure())
        }).await.is_empty());
        assert_eq!(opened, [VideoCodec::Av1]);
        let (failed, ended) = tokio::time::timeout(Duration::from_secs(1), pool.pumps.next())
            .await?.unwrap();
        let ended = pool.retired_or_failed(&failed, ended).unwrap();
        let startup_codec = encodings::startup_codec(&ended);
        assert_eq!(startup_codec, Some(VideoCodec::Av1));
        fixture.driver.event(Event::EncodingFailed {
            publication_id: scope.publication_id, source: source.id, video: failed,
            retired_supply: None, startup_codec,
        }).await?;
        let pair = &fixture.driver.pairs[&fixture.sink];
        assert!(pair.picture.is_none());
        assert_eq!(pair.outputs[&key].id, output);
        assert!(serving.current_unblocked_feed().is_some_and(|feed| feed.same(&floor)));

        let mut plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&mut plans).await;
        let trial = fixture.driver.pairs.get_mut(&fixture.sink).unwrap().picture.as_mut().unwrap();
        let receipt = prepare(trial);
        let retry = trial.output.id;
        let input = trial.output.video_input().unwrap().upgrade().unwrap();
        // A large original needs a derived floor, but its negotiated format still
        // supports promotion of this compatible picture.
        trial.output.set_large_h264_capability(false);
        let mut bytes = vec![0x65];
        bytes.resize(3_000_000, 0xa5);
        floor.observe_initial_h264(&crate::EncodedFrame {
            bytes, presentation_time: Instant::now(), keyframe: true, vp8: None,
        });
        assert!(!trial.output.has_floor(&floor));
        assert!(trial.floor_format_negotiated());
        let next = trial_demands(&mut fixture.driver, fixture.sink, source.id).await;
        assert!(matches!(next.as_slice(), [demand] if matches!(demand.encoding, EncodingRequest::Encode(codec, _) if codec == hevc)));
        let candidate = Video::new(floor.time(), floor.changed());
        let actual = hevc.matching_format();
        candidate.set_codec(actual.clone())?;
        input.select(&candidate, true)?;
        input.set_active(true);
        // This fixture drives packetization, not decoding; HEVC still needs its
        // two-byte NAL header rather than the helper's one-byte H264 payload.
        candidate.write(crate::EncodedFrame {
            bytes: vec![0, 0, 0, 1, 0x26, 0x01, 0x80], ..frame(1)
        });
        input.sent_trial_packet(&candidate, actual);
        fixture.driver.picture_receipt(fixture.sink, receipt).await;
        assert_eq!(fixture.driver.pairs[&fixture.sink].outputs[&key].id, retry);
        pool.stop().await;
        Ok(())
    }
    .await;
    fixture.close().await;
    result
}


#[cfg(test)]
#[tokio::test]
async fn failed_outputs_keep_their_join_after_retirement() -> Result<()> {
    use crate::media::{clock::SourceTime, video::Video};
    use crate::peer::tests::support::{vp8, Fixture};
    use rtc_shared::time::SystemInstant;

    crate::diagnostics::install()?;
    let mut fixture = Fixture::new(vp8()).await?;
    let result = async {
        let pair = fixture.sink;
        let flow = fixture.plans.last().unwrap().outgoing[0].id;
        let key = (flow, MediaKind::Video);
        fixture.until(|f| f.driver.pairs[&pair].outputs.contains_key(&key)).await?;
        let live = &fixture.driver.pairs[&pair].outputs[&key];
        let floor = live.id;
        let source = live.source;
        let stale = Uuid::new_v4();
        let current = fixture.driver.sources[&source].clone();
        let before = fixture.driver.local_diagnostics().await?;
        let selected = |snapshot: &serde_json::Value| snapshot["pictureEligibility"].as_array().unwrap()
            .iter().find(|item| item["outputId"] == floor.to_string()).cloned().unwrap();
        let recorded = selected(&before);
        anyhow::ensure!(recorded["sourceId"] == source.to_string());
        anyhow::ensure!(recorded["trialAllocationState"] == "not_created" && recorded["trial"].is_null());
        let source_row = before["sources"].as_array().unwrap().iter()
            .find(|item| item["sourceId"] == source.to_string()).unwrap();
        anyhow::ensure!(source_row["encoderCandidates"].is_array() && source_row["format"]["mime"].is_string());
        let pc = fixture.driver.pairs[&pair].pc.clone();
        let output = Output::new(&pc, &current, Uuid::new_v4().to_string(), pair, key,
            fixture.driver.events.clone(), Default::default(), false, false, false).await?;
        let trial = output.id;
        let now = Instant::now();
        fixture.driver.pairs.get_mut(&pair).unwrap().picture = Some(Picture {
            flow, incumbent: floor, source_feed: Video::new(SourceTime::local(now, SystemInstant::now(now)), Default::default()),
            output, exchange: None, accepted: false, deadline: now + Duration::from_secs(5),
        });

        let sampled = fixture.driver.local_diagnostics().await?;
        let recorded = selected(&sampled);
        anyhow::ensure!(recorded["trial"]["outputId"] == trial.to_string());
        // No demand names the trial's output yet. Its source has no producer here, or has one that
        // published none for it: a Windows worker derives a producer for a received VP8 source.
        anyhow::ensure!(recorded["trial"]["publishedGrants"].as_array().is_none_or(|grants| grants.is_empty()));
        let mut picture_zip = Vec::new();
        crate::diagnostics::snapshot().with_app_state(sampled)
            .write_archive(&mut picture_zip, "test", "test", "fixture", crate::diagnostics::ExportOptions::default())?;
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(picture_zip))?;
        let exported: serde_json::Value = serde_json::from_reader(zip.by_name("app-state.json")?)?;
        anyhow::ensure!(selected(&exported) == recorded);
        anyhow::ensure!(!recorded.to_string().contains("candidate:") && !recorded.to_string().contains("sprop-parameter-sets"));

        fixture.driver.output_failed(pair, key, stale, trial).await;
        anyhow::ensure!(fixture.driver.pairs[&pair].picture.is_some());
        fixture.driver.output_failed(pair, key, source, trial).await;
        fixture.driver.output_failed(pair, key, source, trial).await;
        anyhow::ensure!(fixture.driver.pairs[&pair].picture.is_none());
        anyhow::ensure!(fixture.driver.pairs[&pair].outputs[&key].id == floor);
        fixture.driver.output_failed(pair, key, source, floor).await;

        let live = fixture.driver.local_diagnostics().await?;
        for id in [trial, floor] {
            anyhow::ensure!(!live["outputs"].as_array().unwrap().iter().any(|item| item["outputId"] == id.to_string()));
        }
        let mut bytes = Vec::new();
        crate::diagnostics::snapshot().write_archive(&mut bytes, "test", "test", "fixture",
            crate::diagnostics::ExportOptions::default())?;
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
        let events = serde_json::Deserializer::from_reader(zip.by_name("events.ndjson")?)
            .into_iter::<serde_json::Value>();
        let mut found = Vec::new();
        for event in events {
            let message = event?["message"].as_str().unwrap_or_default().to_owned();
            let Ok(fact) = serde_json::from_str::<serde_json::Value>(&message) else { continue; };
            if fact["event"] != "failed_output_retired" || fact["pairId"] != pair.to_string() { continue; }
            anyhow::ensure!(fact["flowId"] == flow.to_string() && fact["sourceId"] == source.to_string());
            anyhow::ensure!(fact.as_object().unwrap().len() == 6);
            found.push((fact["output"].as_str().unwrap().to_string(), fact["trial"].as_bool().unwrap()));
        }
        anyhow::ensure!(found == [(trial.to_string(), true), (floor.to_string(), false)], "{found:?}");
        Ok(())
    }.await;
    fixture.close().await;
    result
}

#[cfg(all(test, windows, feature = "capture"))]
#[tokio::test]
async fn withdrawing_optional_formats_retires_trials_supplies_and_proved_outputs() -> Result<()> {
    check_optional_format_withdrawal(false).await
}

#[cfg(all(test, windows, feature = "capture"))]
#[tokio::test]
async fn expired_picture_receipt_before_the_next_turn_keeps_the_floor() -> Result<()> {
    check_optional_format_withdrawal(true).await
}

#[cfg(all(test, windows, feature = "capture"))]
async fn check_optional_format_withdrawal(expired: bool) -> Result<()> {
    use crate::capture::{VideoCodec, VideoCodecMode};
    use crate::media::encodings::EncodingRequest;
    use crate::media::{video::Video, RtpCodecParameters, SourceFeed};
    use crate::peer::tests::support::{h264, vp8, Fixture};
    use piik_core::wire::CarrierFamily;

    let mut fixture = Fixture::new(h264()).await?;
    let result = async {
        let sink = fixture.sink;
        let flow_id = fixture.plans.last().unwrap().outgoing[0].id;
        let video_key = (flow_id, MediaKind::Video);
        let audio_key = (flow_id, MediaKind::Audio);
        fixture
            .until(|f| {
                let pair = &f.driver.pairs[&sink];
                pair.connected()
                    && pair.outputs.contains_key(&video_key)
                    && pair.outputs.contains_key(&audio_key)
            })
            .await?;

        let scope = CaptureScope {
            room_id: fixture.publication.room_id.clone(),
            publication_id: fixture.publication.id,
            binding_id: Uuid::new_v4(),
        };
        let _lease = fixture.driver.selected_fixture(
            scope.clone(),
            CaptureLifetime::PageControl,
            VideoCodecMode::Auto,
        )?;
        let owner = fixture
            .driver
            .local_producers
            .values()
            .find(|p| p.scope.publication_id == scope.publication_id)
            .unwrap();
        let capture = &owner.producer.capture().unwrap().producer;
        let mut source = capture.source.borrow().as_ref().unwrap().clone();
        let original = source.video().unwrap();
        let floor = Video::new(original.time(), original.changed());
        floor.set_codec(h264())?;
        source.feed = SourceFeed::Video(floor.clone());
        let with_formats = |formats: &[VideoCodec]| Source {
            origin: SourceOrigin::Capture(formats.into()), ..source.clone()
        };
        let ordinary = with_formats(&[VideoCodec::H264]);
        capture.source.send_replace(Some(ordinary.clone()));
        fixture.driver.publications.get_mut(&scope.publication_id).unwrap().session_id = fixture.driver.session;
        fixture.driver.sources.insert(ordinary.id, ordinary.clone());

        let formats = vec![
            RtpCodecParameters { rtp_codec: h264(), payload_type: 96 },
            RtpCodecParameters { rtp_codec: vp8(), payload_type: 97 },
            RtpCodecParameters { rtp_codec: VideoCodec::Av1.matching_format(), payload_type: 45 },
        ];
        let pair = fixture.driver.pairs.get_mut(&sink).unwrap();
        pair.plan.outgoing.retain(|f| f.id == flow_id);
        pair.plan.outgoing[0].input_flow_id = None;
        pair.plan.outgoing[0].presentation = false;
        let audio_id = pair.outputs[&audio_key].id;
        let old = Output::new(
            &pair.pc, &ordinary, "auto-floor".into(), sink, video_key,
            fixture.driver.events.clone(), pair.reports.clone(), false, false, false,
        ).await?;
        let floor_output_id = old.id;
        assert!(old.confirm(Some(formats.clone()), Some(&ordinary)));
        old.delivered.store(true, Ordering::Relaxed);
        if let Some(prev) = pair.outputs.insert(video_key, old) {
            prev.close(&pair.pc).await;
        }
        pair.pending_offer = None;
        pair.stable_outputs.get_or_insert_with(Default::default).insert(floor_output_id);
        pair.bandwidth = watch::channel(transport::Estimate::Feedback(3_000_000.)).1;

        // A lone H264 primary never creates direct advanced trials or carrier supplies.
        fixture.driver.reconcile_encodings().await;
        assert!(fixture.driver.pairs[&sink].picture.is_none());
        assert!(fixture.driver.pairs[&sink].carriers.outputs.is_empty());

        let publish_mode = |driver: &mut Driver, next: Source| {
            driver.local_producers[&next.id].producer.capture().unwrap()
                .producer.source.send_replace(Some(next.clone()));
            SourceReady { source: next, media: InitialMedia::AttachedVideo }
        };

        // Adding optional AV1 opens both a direct Picture trial and a CarrierSupply output.
        let optional_av1 = with_formats(&[VideoCodec::H264, VideoCodec::Av1]);
        assert!(optional_av1.picture_candidates().any(|c| c == VideoCodec::Av1));
        let ready = publish_mode(&mut fixture.driver, optional_av1.clone());
        fixture.driver.install_source(ready).await.unwrap();
        fixture.driver.reconcile_encodings().await;
        assert!(fixture.driver.pairs[&sink].picture.is_some());
        assert!(fixture.driver.pairs[&sink].carriers.outputs.iter().any(|c| c.family == CarrierFamily::Av1));

        // Removing AV1 withdraws the uncommitted trial and carrier supply while preserving audio.
        let ordinary_after_pending = with_formats(&[VideoCodec::H264]);
        let ready = publish_mode(&mut fixture.driver, ordinary_after_pending);
        fixture.driver.install_source(ready).await.unwrap();
        fixture.driver.reconcile_encodings().await;
        assert!(fixture.driver.pairs[&sink].picture.is_none());
        assert!(fixture.driver.pairs[&sink].carriers.outputs.is_empty());
        assert_eq!(fixture.driver.pairs[&sink].outputs[&video_key].id, floor_output_id);
        assert_eq!(fixture.driver.pairs[&sink].outputs[&audio_key].id, audio_id);

        // Reinstating optional AV1 and proving presentation promotes the AV1 output.
        let optional_av1_again = with_formats(&[VideoCodec::H264, VideoCodec::Av1]);
        let ready = publish_mode(&mut fixture.driver, optional_av1_again.clone());
        fixture.driver.install_source(ready).await.unwrap();
        fixture.driver.reconcile_encodings().await;
        let trial = fixture.driver.pairs.get_mut(&sink).unwrap().picture.as_mut().expect("optional AV1 trial");
        let promoted_id = trial.output.id;
        assert!(trial.output.confirm(Some(formats), Some(&optional_av1_again)));
        let exchange = Uuid::new_v4();
        trial.exchange = Some(exchange);
        let mut accepted = trial.binding(exchange);
        accepted.state = PictureState::Accepted;
        let mut presented = trial.binding(exchange);
        presented.state = PictureState::Presented;
        let trial_input = trial.output.video_input().unwrap().upgrade().unwrap();
        let av1_feed = Video::new(floor.time(), floor.changed());
        let av1_codec = VideoCodec::Av1.matching_format();
        av1_feed.set_codec(av1_codec.clone())?;
        trial_input.select(&av1_feed, true)?;
        trial_input.set_active(true);
        fixture.driver.picture_receipt(sink, accepted).await;
        av1_feed.write(crate::EncodedFrame {
            bytes: vec![1], keyframe: true, vp8: None, presentation_time: Instant::now(),
        });
        trial_input.sent_trial_packet(&av1_feed, av1_codec);
        if expired {
            // Receipt handling precedes the driver's end-of-turn expiry sweep.
            fixture.driver.pairs.get_mut(&sink).unwrap().picture.as_mut().unwrap().deadline = Instant::now();
            fixture.driver.picture_receipt(sink, presented).await;
            fixture.driver.reconcile_encodings().await;
            let pair = &fixture.driver.pairs[&sink];
            assert_eq!(pair.outputs[&video_key].id, floor_output_id);
            assert_eq!(pair.outputs[&audio_key].id, audio_id);
            assert!(pair.picture.is_none());
            assert!(trial_input.presented_feed().is_none());
            return Ok(());
        }
        fixture.driver.picture_receipt(sink, presented).await;
        fixture.driver.pairs.get_mut(&sink).unwrap().stable_outputs.as_mut().unwrap().insert(promoted_id);
        assert_eq!(fixture.driver.pairs[&sink].outputs[&video_key].id, promoted_id);
        assert!(fixture.driver.pairs[&sink].outputs[&video_key].wants_picture());
        assert!(trial_input.presented_feed().is_some_and(|f| f.same(&av1_feed)));

        // Withdrawing optional AV1 on a proved sender returns it to compatible floor and withdraws supplies.
        let ordinary_after_proved = with_formats(&[VideoCodec::H264]);
        let ready = publish_mode(&mut fixture.driver, ordinary_after_proved);
        fixture.driver.install_source(ready).await.unwrap();
        fixture.driver.reconcile_encodings().await;
        let pair = &fixture.driver.pairs[&sink];
        assert_eq!(pair.outputs[&video_key].id, promoted_id);
        assert!(!pair.outputs[&video_key].wants_picture());
        assert!(trial_input.presented_feed().is_none());
        assert!(pair.picture.is_none());
        assert!(pair.carriers.outputs.is_empty());
        assert_eq!(pair.outputs[&audio_key].id, audio_id);
        let demands = fixture.driver.local_producers[&source.id]
            .producer.capture().unwrap().producer.diagnostics_demands();
        let returned = demands.iter().find(|d| d.output == promoted_id).expect("returned floor demand");
        assert_eq!(returned.encoding, EncodingRequest::Forward);
        assert!(returned.source.as_ref().is_some_and(|video| video.same(&floor)));
        drop(demands);

        // A strict primary needs no secondary trial or compatible H264 payload.
        let lower = VideoCodec::Hevc { main_tier_ceiling: 93 };
        for family in [VideoCodec::Av1, VideoCodec::Hevc { main_tier_ceiling: 186 }] {
            let primary = Video::new(floor.time(), floor.changed());
            primary.set_codec(family.matching_format())?;
            let mut strict = with_formats(&[family]);
            strict.feed = SourceFeed::Video(primary);
            let ready = publish_mode(&mut fixture.driver, strict.clone());
            fixture.driver.install_source(ready).await.unwrap();
            let selected = &fixture.driver.pairs[&sink].outputs[&video_key];
            let remote = if family == VideoCodec::Av1 { family } else { lower };
            assert!(selected.confirm(Some(vec![RtpCodecParameters {
                rtp_codec: remote.matching_format(), payload_type: 100,
            }]), Some(&strict)));
            selected.delivered.store(true, Ordering::Relaxed);
            fixture.driver.reconcile_encodings().await;
            let pair = &fixture.driver.pairs[&sink];
            assert!(pair.picture.is_none() && pair.carriers.outputs.is_empty());
            assert!(!pair.outputs[&video_key].wants_picture());
            assert_eq!(pair.outputs[&audio_key].id, audio_id);
            assert!(!pair.outputs[&video_key].confirm(Some(vec![RtpCodecParameters {
                rtp_codec: h264(), payload_type: 96,
            }]), Some(&strict)));
        }
        Ok(())
    }
    .await;
    fixture.close().await;
    result
}
