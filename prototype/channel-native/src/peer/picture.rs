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
    pub(super) fn binding(&self, exchange: Uuid) -> Av1Picture {
        Av1Picture {
            flow_id: self.flow,
            stream_id: self.output.stream.clone(),
            exchange_id: exchange,
            state: PictureState::Offered,
        }
    }
    fn source_is_current(&self, source: &Source) -> bool {
        #[cfg(all(windows, feature = "av1-picture-trial"))]
        {
            source
                .video()
                .is_some_and(|current| current.same(&self.source_feed))
                && source
                    .encoder_candidates()
                    .contains(&crate::capture::VideoCodec::Av1)
        }
        #[cfg(not(all(windows, feature = "av1-picture-trial")))]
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

#[cfg(all(windows, feature = "av1-picture-trial"))]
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

#[cfg(all(windows, feature = "av1-picture-trial"))]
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
            || old.picture_tried
            || old.av1_picture
            || !old.delivered.load(Ordering::Relaxed)
            || !pair.stable_outputs.as_ref()?.contains(&old.id)
        {
            return None;
        }
        let source = live_capture(producers, old.source)?;
        source
            .encoder_candidates()
            .contains(&crate::capture::VideoCodec::Av1)
            .then_some((flow.id, old.id))
    })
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
        #[cfg(all(windows, feature = "av1-picture-trial"))]
        let authoritative = self
            .pairs
            .get(&pair)
            .and_then(|p| p.picture.as_ref())
            .is_some_and(|trial| {
                live_capture(&self.local_producers, trial.output.source)
                    .is_some_and(|s| trial.source_is_current(&s))
            });
        #[cfg(not(all(windows, feature = "av1-picture-trial")))]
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
                    && !trial.output.codecs().is_empty()
                    && trial
                        .output
                        .video_input()
                        .and_then(|i| i.upgrade())
                        .is_some_and(|i| i.picture_is_current()) =>
            {
                let trial = p.picture.take().unwrap();
                let old = p.outputs.insert(key, trial.output).unwrap();
                // The other media kind retains its existing Output/stream/SSRC.
                old.close(&p.pc).await;
            }
            PictureState::Failed | PictureState::Presented => {
                p.picture.take().unwrap().output.close(&p.pc).await;
            }
            _ => {}
        }
    }

    #[cfg(all(windows, feature = "av1-picture-trial"))]
    pub(super) async fn update_pictures(
        &mut self,
        plans: &HashMap<Uuid, bandwidth::BandwidthPlan>,
    ) {
        let now = Instant::now();
        for (id, p) in &mut self.pairs {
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
                if !serving
                    || !watching
                    || !live_capture(&self.local_producers, trial.output.source)
                        .is_some_and(|s| trial.source_is_current(&s))
                    || now >= trial.deadline
                    || plans[id].rejected.contains(&trial.output.id)
                    || trial.accepted
                        && plans[id]
                            .video
                            .get(&trial.output.id)
                            .is_none_or(|v| v.encoder_bps == 0)
                    || !p.connected()
                {
                    p.picture.take().unwrap().output.close(&p.pc).await;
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
            old.picture_tried = true;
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
                    incumbent: old.id,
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
