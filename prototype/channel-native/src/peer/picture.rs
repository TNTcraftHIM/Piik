//! A temporary video carrier on an existing selected flow. The source generation
//! and the receiver's exact SDP exchange belong to this Output, not to the room.
use super::*;
use piik_channel_core::wire::{Av1Picture, PictureState};

pub(super) struct Picture {
    pub(super) flow: Uuid,
    pub(super) incumbent: Uuid,
    source_feed: crate::media::video::Video,
    pub(super) output: Output,
    pub(super) exchange: Option<Uuid>,
    pub(super) accepted: bool,
    pub(super) deadline: Instant,
}
impl Picture {
    pub(super) fn has_floor(&self) -> bool {
        self.output.has_floor(&self.source_feed)
    }

    pub(super) fn binding(&self, exchange: Uuid) -> Av1Picture {
        Av1Picture {
            flow_id: self.flow,
            stream_id: self.output.stream.clone(),
            exchange_id: exchange,
            state: PictureState::Offered,
        }
    }
    fn source_is_current(&self, source: &Source) -> bool {
        #[cfg(all(windows, feature = "capture"))]
        {
            source
                .video()
                .is_some_and(|current| current.same(&self.source_feed))
                && source
                    .encoder_candidates()
                    .contains(&crate::capture::VideoCodec::Av1)
        }
        #[cfg(not(all(windows, feature = "capture")))]
        {
            let _ = source;
            false
        }
    }
    fn matches(&self, event: &Av1Picture) -> bool {
        self.flow == event.flow_id
            && self.exchange == Some(event.exchange_id)
            && self.output.stream == event.stream_id
    }
}

#[cfg(all(windows, feature = "capture"))]
fn live_capture(producers: &HashMap<Uuid, PreparedSource>, id: Uuid) -> Option<Source> {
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

#[cfg(all(windows, feature = "capture"))]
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
            || old.wants_av1()
            || !old.delivered.load(Ordering::Relaxed)
            || !pair.stable_outputs.as_ref()?.contains(&old.id)
        {
            return None;
        }
        let source = live_capture(producers, old.source)?;
        if source
            .video()
            .zip(old.trial_attempt.as_ref())
            .is_some_and(|(feed, tried)| tried.same(feed))
        {
            return None;
        }
        source
            .encoder_candidates()
            .contains(&crate::capture::VideoCodec::Av1)
            .then_some((flow.id, old.id))
    })
}

#[cfg(all(windows, feature = "capture"))]
impl Pair {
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
    pub(super) async fn picture_receipt(&mut self, pair: Uuid, event: Av1Picture) {
        let grant = if event.state == PictureState::Presented {
            let Some(trial) = self.pairs.get(&pair).and_then(|p| p.picture.as_ref()) else {
                return;
            };
            self.bandwidth_plans(Instant::now())
                .get(&pair)
                .and_then(|plan| plan.video.get(&trial.output.id))
                .is_some_and(|allocation| allocation.encoder_bps > 0)
        } else {
            true
        };
        #[cfg(all(windows, feature = "capture"))]
        let authoritative = self
            .pairs
            .get(&pair)
            .and_then(|p| p.picture.as_ref())
            .is_some_and(|trial| {
                live_capture(&self.local_producers, trial.output.source)
                    .is_some_and(|s| trial.source_is_current(&s))
            });
        #[cfg(not(all(windows, feature = "capture")))]
        let authoritative = false;
        let Some(p) = self.pairs.get_mut(&pair) else {
            return;
        };
        let Some(trial) = &p.picture else { return };
        if !trial.matches(&event) {
            return;
        }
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
            PictureState::Accepted => {
                let trial = p.picture.as_mut().unwrap();
                trial.accepted = true;
                trial.output.set_paused(false);
            }
            PictureState::Presented
                if grant
                    && trial.accepted
                    && trial.has_floor()
                    && trial
                        .output
                        .video_input()
                        .and_then(|i| i.upgrade())
                        .is_some_and(|i| i.promote_trial()) =>
            {
                let trial = p.picture.take().unwrap();
                let selected = p.outputs.get_mut(&key).unwrap();
                let old = std::mem::replace(selected, trial.output);
                #[cfg(all(windows, feature = "capture"))]
                {
                    // The selected carrier inherits this source's attempt, including after encoder failure.
                    selected.trial_attempt = Some(trial.source_feed);
                }
                // The other media kind retains its existing Output/stream/SSRC.
                old.close(&p.pc).await;
            }
            PictureState::Failed | PictureState::Presented => {
                let trial = p.picture.take().unwrap();
                #[cfg(all(windows, feature = "capture"))]
                if !grant {
                    p.clear_trial_attempt(&trial);
                }
                trial.output.close(&p.pc).await;
            }
            _ => {}
        }
    }

    #[cfg(all(windows, feature = "capture"))]
    pub(super) async fn update_pictures(
        &mut self,
        plans: &HashMap<Uuid, bandwidth::BandwidthPlan>,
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
                            s.encoder_candidates()
                                .contains(&crate::capture::VideoCodec::Av1)
                        }))
                {
                    output.trial_attempt = None;
                }
            }
            if let Some(trial) = &p.picture {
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
                                && src
                                    .encoder_candidates()
                                    .contains(&crate::capture::VideoCodec::Av1)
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
                false,
            )
            .await
            {
                if candidate.prepare_picture(&p.pc).await.is_err() {
                    candidate.close(&p.pc).await;
                    continue;
                }
                p.picture = Some(Picture {
                    flow: key.0,
                    incumbent,
                    source_feed: source.video().expect("raw video was selected").clone(),
                    output: candidate,
                    exchange: None,
                    accepted: false,
                    deadline: now + Duration::from_millis(piik_channel_core::SCREEN_PREPARE_MS),
                });
            }
        }
    }
}

#[cfg(all(test, windows, feature = "capture"))]
#[tokio::test]
async fn withdrawing_headroom_rearms_the_same_output_but_timeout_does_not() -> Result<()> {
    use crate::capture::{VideoCodec, VideoCodecMode};
    use crate::peer::tests::support::{h264, Fixture};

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
        let plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&plans).await;
        let pair = fixture.driver.pairs.get_mut(&fixture.sink).unwrap();
        let first = pair
            .picture
            .as_mut()
            .expect("positive headroom starts a trial");
        first.accepted = true;
        pair.bandwidth = watch::channel(transport::Estimate::Feedback(0.)).1;
        let plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&plans).await;
        assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());
        let plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&plans).await;
        assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());
        fixture
            .driver
            .pairs
            .get_mut(&fixture.sink)
            .unwrap()
            .bandwidth = watch::channel(transport::Estimate::Feedback(3_000_000.)).1;
        let plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&plans).await;
        let retry = fixture
            .driver
            .pairs
            .get_mut(&fixture.sink)
            .unwrap()
            .picture
            .as_mut()
            .expect("restored grant rearms");
        retry.accepted = true;
        retry.deadline = Instant::now();
        for _ in 0..3 {
            let plans = drive(&fixture.driver);
            fixture.driver.update_pictures(&plans).await;
            assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());
        }
        assert_eq!(fixture.driver.pairs[&fixture.sink].outputs[&key].id, id);

        // A fresh source opportunity may present, then lose that worker after promotion.
        let pair = fixture.driver.pairs.get_mut(&fixture.sink).unwrap();
        pair.outputs.get_mut(&key).unwrap().trial_attempt = None;
        let plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&plans).await;
        let trial = fixture.driver.pairs.get_mut(&fixture.sink).unwrap().picture.as_mut().unwrap();
        let exchange = Uuid::new_v4();
        trial.exchange = Some(exchange);
        trial.accepted = true;
        let mut receipt = trial.binding(exchange);
        receipt.state = PictureState::Presented;
        let output = trial.output.id;
        let floor = source.video().unwrap();
        let av1 = crate::media::video::Video::new(floor.time(), floor.changed());
        let codec = VideoCodec::Av1.matching_format();
        av1.set_codec(codec.clone())?;
        let input = trial.output.video_input().unwrap().upgrade().unwrap();
        trial.output.confirm(Some(vec![
            crate::media::RtpCodecParameters { rtp_codec: source.codec().clone(), payload_type: 96 },
            crate::media::RtpCodecParameters { rtp_codec: codec.clone(), payload_type: 45 },
        ]), Some(&source));
        input.select(&av1, true)?;
        input.set_active(true);
        av1.write(crate::EncodedFrame { bytes: vec![1], keyframe: true, vp8: None, presentation_time: Instant::now() });
        input.sent_trial_packet(&av1, codec);
        fixture.driver.picture_receipt(fixture.sink, receipt).await;
        assert_eq!(fixture.driver.pairs[&fixture.sink].outputs[&key].id, output);
        fixture.driver.event(Event::EncodingFailed {
            publication_id: scope.publication_id, source: source.id, video: av1, retired_supply: None,
        }).await?;
        let pair = fixture.driver.pairs.get_mut(&fixture.sink).unwrap();
        let selected = &pair.outputs[&key];
        assert!(!selected.wants_av1());
        selected.delivered.store(true, Ordering::Relaxed);
        pair.stable_outputs.as_mut().unwrap().insert(output);
        let plans = drive(&fixture.driver);
        fixture.driver.update_pictures(&plans).await;
        assert!(fixture.driver.pairs[&fixture.sink].picture.is_none());
        Ok(())
    }
    .await;
    fixture.close().await;
    result
}
