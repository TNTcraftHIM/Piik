// A declared upstream representation belongs to the existing incoming Source.
// Only an exact linked page output can request and present it.
use super::*;
use crate::media::{carrier::CarrierPictures, video::Video};
use piik_core::wire::CarrierFamily;
use transport::CarrierSupply;

#[derive(Default)]
pub(super) struct PairCarriers {
    pub(super) supplies: Vec<CarrierSupply>,
    pub(super) receiving: HashMap<Uuid, CarrierInput>,
    pub(super) outputs: Vec<CarrierOutput>,
    failed: Vec<(Uuid, Video, CarrierSupply)>,
}

impl Pair {
    pub(super) fn reject_carrier_picture(&mut self, trial: &Picture) {
        if let Some(family) = trial
            .output
            .carrier_picture
            .as_ref()
            .and_then(Video::codec)
            .and_then(RtpCodec::carrier_family)
        {
            if let Some(incumbent) = self
                .outputs
                .get_mut(&(trial.flow, MediaKind::Video))
                .filter(|output| output.id == trial.incumbent)
            {
                incumbent.reject_carrier(&trial.source_feed, family);
            }
        }
    }
}

pub(super) struct CarrierInput {
    pub(super) supply: CarrierSupply,
    pub(super) pictures: CarrierPictures,
    pub(super) reader: Option<Uuid>,
    source: Uuid,
    floor: Video,
    first_picture_by: Instant,
}

pub(super) struct CarrierOutput {
    pub(super) flow: Uuid,
    pub(super) family: CarrierFamily,
    pub(super) output: Output,
}

fn sole_linked_output(
    pairs: &[PairInfo],
    linked: &piik_core::wire::LinkedOutputs,
    input: Uuid,
    publication: Uuid,
) -> Option<(Uuid, Uuid)> {
    let mut outputs = pairs.iter().flat_map(|pair| {
        pair.outgoing.iter().filter_map(move |flow| {
            (flow.input_flow_id == Some(input) && flow.publication_id == publication)
                .then_some((pair.id, flow))
        })
    });
    let (pair, flow) = outputs.next()?;
    (outputs.next().is_none() && flow.selected && linked.local_media.contains(&flow.id))
        .then_some((pair, flow.id))
}

impl Driver {
    fn carrier_page(&self, source: &Source) -> Option<(Uuid, Uuid, Uuid, Uuid)> {
        source.carrier_pictures()?;
        if self.publications.get(&source.publication_id)?.paused {
            return None;
        }
        let (upstream, input) = self.incoming_source_flow(source)?;
        let pair = &self.pairs[&upstream];
        if !pair.connected()
            || !pair
                .plan
                .incoming
                .iter()
                .any(|flow| flow.id == input && flow.selected)
        {
            return None;
        }
        let snapshot = self.snapshot.borrow();
        let snapshot = snapshot.as_ref()?;
        let (page, flow) = sole_linked_output(
            &snapshot.pairs,
            &snapshot.linked_outputs,
            input,
            source.publication_id,
        )?;
        if self.pairs.values().any(|pair| {
            pair.plan.outgoing.iter().any(|output| {
                output.input_flow_id == Some(input)
                    && output.publication_id == source.publication_id
                    && (pair.plan.id, output.id) != (page, flow)
            })
        }) {
            return None;
        }
        let downstream = self.pairs.get(&page)?;
        if !downstream.connected()
            || !downstream.plan.outgoing.iter().any(|output| {
                output.id == flow && output.selected && source.matches(output, MediaKind::Video)
            })
        {
            return None;
        }
        Some((upstream, input, page, flow))
    }

    fn available_carrier<'a>(
        &'a self,
        source: &Source,
        upstream: Uuid,
        input: Uuid,
        incumbent: &Output,
    ) -> Option<&'a CarrierSupply> {
        let carriers = &self.pairs[&upstream].carriers;
        let floor = source.video()?;
        let active = carriers
            .receiving
            .get(&input)
            .filter(|active| active.source == source.id && active.floor.same(floor));
        carriers
            .supplies
            .iter()
            .filter(|supply| {
                supply.flow_id == input
                    && !incumbent.rejected_carrier(floor, supply.family)
                    && !carriers.failed.iter().any(|(generation, floor, failed)| {
                        *generation == source.id
                            && source.video().is_some_and(|current| current.same(floor))
                            && failed == *supply
                    })
            })
            .min_by(|a, b| {
                let priority = |supply: &CarrierSupply| {
                    (
                        !active.is_some_and(|current| current.supply == *supply),
                        match supply.family {
                            CarrierFamily::Av1 => 0,
                            CarrierFamily::H265 => 1,
                        },
                    )
                };
                priority(a)
                    .cmp(&priority(b))
                    .then_with(|| a.stream_id.cmp(&b.stream_id))
            })
    }

    pub(super) fn carrier_slot(&self, page: &Pair) -> Option<(Uuid, Uuid)> {
        if page.pending_offer.is_some() || page.bandwidth.borrow().feedback().is_none() {
            return None;
        }
        page.plan.outgoing.iter().find_map(|flow| {
            let floor = page.outputs.get(&(flow.id, MediaKind::Video))?;
            let source = self.sources.get(&floor.source)?;
            let (upstream, input, page_id, flow_id) = self.carrier_page(source)?;
            (page_id == page.plan.id
                && flow_id == flow.id
                && !floor.wants_picture()
                && floor.delivered.load(Ordering::Relaxed)
                && page.stable_outputs.as_ref()?.contains(&floor.id)
                && self
                    .available_carrier(source, upstream, input, floor)
                    .is_some())
            .then_some((flow.id, floor.id))
        })
    }

    pub(super) fn carrier_picture_current(
        &self,
        page: Uuid,
        flow: Uuid,
        source: Uuid,
        video: &Video,
    ) -> bool {
        let Some(source) = self.sources.get(&source) else {
            return false;
        };
        let Some((upstream, input, target_page, target_flow)) = self.carrier_page(source) else {
            return false;
        };
        (page, flow) == (target_page, target_flow)
            && self.pairs[&upstream]
                .carriers
                .receiving
                .get(&input)
                .is_some_and(|receiving| {
                    receiving.source == source.id
                        && source
                            .video()
                            .is_some_and(|floor| floor.same(&receiving.floor))
                        && self.pairs[&upstream]
                            .carriers
                            .supplies
                            .contains(&receiving.supply)
                        && receiving
                            .pictures
                            .video(&receiving.supply.stream_id)
                            .is_some_and(|feed| feed.same(video))
                })
    }

    pub(super) async fn finish_carrier_reader(
        &mut self,
        pair: Uuid,
        flow: Uuid,
        reader: Uuid,
    ) -> bool {
        let Some(pair) = self.pairs.get_mut(&pair) else {
            return false;
        };
        let Some(input) = pair
            .carriers
            .receiving
            .get_mut(&flow)
            .filter(|input| input.reader == Some(reader))
        else {
            return false;
        };
        input.reader = None;
        if input.pictures.video(&input.supply.stream_id).is_some() {
            input.first_picture_by =
                Instant::now() + Duration::from_millis(piik_core::SCREEN_PREPARE_MS);
        }
        input.pictures.end(&input.supply.stream_id, reader);
        if let Some(task) = pair.tasks.remove(&reader) {
            task.task.abort();
            let _ = task.task.await;
        }
        true
    }

    #[cfg(feature = "capture")]
    pub(super) async fn update_carrier_outputs(&mut self) {
        for pair in self.pairs.values_mut() {
            let expected: Vec<_> = pair
                .plan
                .outgoing
                .iter()
                .filter(|flow| flow.input_flow_id.is_none() && !flow.presentation)
                .filter_map(|flow| {
                    let floor = pair.outputs.get(&(flow.id, MediaKind::Video))?;
                    let source = super::picture::live_capture(&self.local_producers, floor.source)?;
                    if !source.matches(flow, MediaKind::Video) || source.codec().is_picture_family()
                    {
                        return None;
                    }
                    Some((flow.id, source))
                })
                .flat_map(|(flow, source)| {
                    let formats = source
                        .picture_candidates()
                        .map(|codec| codec.matching_format())
                        .collect::<Vec<_>>();
                    formats.into_iter().filter_map(move |codec| {
                        Some((flow, codec.carrier_family()?, codec, source.clone()))
                    })
                })
                .collect();
            let mut next = Vec::new();
            for existing in std::mem::take(&mut pair.carriers.outputs) {
                if expected.iter().any(|(flow, family, _, source)| {
                    existing.flow == *flow
                        && existing.family == *family
                        && existing.output.source == source.id
                }) {
                    next.push(existing);
                } else {
                    existing.output.close(&pair.pc).await;
                }
            }
            for (flow, family, codec, source) in expected {
                if next
                    .iter()
                    .any(|existing| existing.flow == flow && existing.family == family)
                {
                    continue;
                }
                match Output::new_carrier_supply(
                    &pair.pc,
                    &source,
                    codec,
                    pair.plan.id,
                    (flow, MediaKind::Video),
                    self.events.clone(),
                    pair.reports.clone(),
                )
                .await
                {
                    Ok(output) => next.push(CarrierOutput {
                        flow,
                        family,
                        output,
                    }),
                    Err(error) => log::warn!("Native carrier declaration failed: {error}"),
                }
            }
            pair.carriers.outputs = next;
        }
    }

    pub(super) async fn update_carrier_inputs(
        &mut self,
        plans: &HashMap<Uuid, bandwidth::BandwidthPlan>,
    ) {
        let now = Instant::now();
        let mut expected = HashMap::new();
        let mut failed = Vec::new();
        for source in self.sources.values() {
            let Some((upstream, input, page_id, flow)) = self.carrier_page(source) else {
                continue;
            };
            let page = &self.pairs[&page_id];
            let Some(floor) = page
                .outputs
                .get(&(flow, MediaKind::Video))
                .filter(|output| output.source == source.id)
            else {
                continue;
            };
            let trial = page
                .picture
                .as_ref()
                .filter(|trial| trial.flow == flow && trial.output.source == source.id);
            let source_floor = source.video().unwrap();
            let receiving = self.pairs[&upstream].carriers.receiving.get(&input);
            if let Some(active) = receiving
                .filter(|active| active.source == source.id && active.floor.same(source_floor))
            {
                if now >= active.first_picture_by
                    && active.pictures.video(&active.supply.stream_id).is_none()
                {
                    failed.push((
                        upstream,
                        source.id,
                        source_floor.clone(),
                        active.supply.clone(),
                    ));
                    continue;
                }
            }
            let demand = if floor.carrier_picture.is_some() {
                plans[&page_id].video.get(&flow)
            } else if let Some(trial) = trial {
                plans[&page_id].video.get(&trial.output.id)
            } else if self.carrier_slot(page) == Some((flow, floor.id)) && page.picture.is_none() {
                plans[&page_id].video.get(&floor.id)
            } else {
                None
            };
            let granted = demand.is_some_and(|grant| {
                if floor.carrier_picture.is_some() {
                    grant.forwarding != crate::media::video::EncodingDemand::Paused
                } else {
                    grant.encoder_bps > 0
                }
            });
            if !granted {
                continue;
            }
            let Some(supply) = self.available_carrier(source, upstream, input, floor) else {
                continue;
            };
            expected.insert(
                (upstream, input),
                (
                    source.id,
                    source_floor.clone(),
                    source.carrier_pictures().unwrap().clone(),
                    supply.clone(),
                ),
            );
        }
        for (upstream, source, floor, supply) in failed {
            self.pairs
                .get_mut(&upstream)
                .unwrap()
                .carriers
                .failed
                .push((source, floor, supply));
        }

        for (&id, pair) in &mut self.pairs {
            pair.carriers.failed.retain(|(source, floor, supply)| {
                self.sources
                    .get(source)
                    .and_then(Source::video)
                    .is_some_and(|current| current.same(floor))
                    && pair.carriers.supplies.contains(supply)
            });
            let old = std::mem::take(&mut pair.carriers.receiving);
            for (flow, previous) in old {
                if expected
                    .get(&(id, flow))
                    .is_some_and(|(source, floor, _, supply)| {
                        previous.source == *source
                            && previous.floor.same(floor)
                            && previous.supply == *supply
                    })
                {
                    pair.carriers.receiving.insert(flow, previous);
                    expected.remove(&(id, flow));
                    continue;
                }
                let _ = pair
                    .pc
                    .set_carrier_receiving(previous.supply.clone(), false)
                    .await;
                if let Some(reader) = previous.reader {
                    previous.pictures.end(&previous.supply.stream_id, reader);
                    if let Some(task) = pair.tasks.remove(&reader) {
                        task.task.abort();
                        let _ = task.task.await;
                    }
                }
            }
        }
        for ((id, flow), (source, floor, pictures, supply)) in expected {
            let pair = self.pairs.get_mut(&id).unwrap();
            if pair
                .pc
                .set_carrier_receiving(supply.clone(), true)
                .await
                .unwrap_or(false)
            {
                pair.carriers.receiving.insert(
                    flow,
                    CarrierInput {
                        supply,
                        pictures,
                        source,
                        floor,
                        reader: None,
                        first_picture_by: now + Duration::from_millis(piik_core::SCREEN_PREPARE_MS),
                    },
                );
            }
        }
    }

    pub(super) async fn update_carrier_pictures(
        &mut self,
        plans: &HashMap<Uuid, bandwidth::BandwidthPlan>,
    ) {
        let now = Instant::now();
        for id in self.pairs.keys().copied().collect::<Vec<_>>() {
            let pair = &self.pairs[&id];
            let retired = pair
                .outputs
                .iter()
                .filter_map(|(key, output)| {
                    let picture = output.carrier_picture.as_ref()?;
                    (!self.carrier_picture_current(id, key.0, output.source, picture)
                        || !output.has_trial_codec()
                        || !output.wants_picture())
                    .then_some(*key)
                })
                .collect::<Vec<_>>();
            let end_trial = pair.picture.as_ref().and_then(|trial| {
                let picture = trial.output.carrier_picture.as_ref()?;
                let current =
                    self.carrier_picture_current(id, trial.flow, trial.output.source, picture)
                        && pair
                            .outputs
                            .get(&(trial.flow, MediaKind::Video))
                            .is_some_and(|o| o.id == trial.incumbent);
                let expired = now >= trial.deadline;
                (!current || expired).then_some(current && expired)
            });
            let pair = self.pairs.get_mut(&id).unwrap();
            for key in retired {
                let output = pair.outputs.get_mut(&key).unwrap();
                if let Some(input) = output.video_input().and_then(|input| input.upgrade()) {
                    input.resume_ordinary(output.carrier_picture.as_ref());
                }
                output.carrier_picture = None;
            }
            if let Some(expired) = end_trial {
                let trial = pair.picture.take().unwrap();
                if expired {
                    pair.reject_carrier_picture(&trial);
                }
                trial.output.close(&pair.pc).await;
                continue;
            }
            if pair.picture.is_some() {
                continue;
            }
            let pair = &self.pairs[&id];
            let Some((flow, incumbent)) = self.carrier_slot(pair) else {
                continue;
            };
            let source = &self.sources[&pair.outputs[&(flow, MediaKind::Video)].source];
            let Some((upstream, input, _, _)) = self.carrier_page(source) else {
                continue;
            };
            if !plans[&id]
                .video
                .get(&incumbent)
                .is_some_and(|grant| grant.encoder_bps > 0)
            {
                continue;
            }
            let Some(picture) = self.pairs[&upstream]
                .carriers
                .receiving
                .get(&input)
                .and_then(|input| input.pictures.video(&input.supply.stream_id))
            else {
                continue;
            };
            let pair = self.pairs.get_mut(&id).unwrap();
            let key = (flow, MediaKind::Video);
            let Ok(mut output) = Output::new(
                &pair.pc,
                source,
                Uuid::new_v4().to_string(),
                id,
                key,
                self.events.clone(),
                pair.reports.clone(),
                false,
                false,
            )
            .await
            else {
                continue;
            };
            output.carrier_picture = Some(picture);
            if output.prepare_picture(&pair.pc).await.is_err() {
                output.close(&pair.pc).await;
                continue;
            }
            pair.picture = Some(Picture::new(
                flow,
                incumbent,
                source.video().unwrap().clone(),
                output,
                now,
            ));
        }
    }
}

#[cfg(test)]
#[test]
fn linked_output_must_be_the_only_active_or_requested_reader_of_this_source() {
    let input = Uuid::new_v4();
    let publication = Uuid::new_v4();
    let linked = FlowBinding {
        id: Uuid::new_v4(),
        publication_id: publication,
        input_flow_id: Some(input),
        selected: true,
        presentation: true,
    };
    let mut pairs = vec![PairInfo {
        id: Uuid::new_v4(),
        peer_id: Uuid::new_v4(),
        udp_preparation: None,
        can_receive_video_layers: false,
        rooms: vec![],
        incoming: vec![],
        outgoing: vec![linked],
    }];
    let local = piik_core::wire::LinkedOutputs {
        local_media: [linked.id].into_iter().collect(),
        ..Default::default()
    };
    let target = Some((pairs[0].id, linked.id));
    assert_eq!(
        sole_linked_output(&pairs, &local, input, publication),
        target
    );
    pairs.push(PairInfo {
        id: Uuid::new_v4(),
        peer_id: Uuid::new_v4(),
        ..pairs[0].clone()
    });
    pairs[1].outgoing[0].id = Uuid::new_v4();
    pairs[1].outgoing[0].input_flow_id = Some(Uuid::new_v4());
    assert_eq!(
        sole_linked_output(&pairs, &local, input, publication),
        target
    );
    pairs[1].outgoing[0].input_flow_id = Some(input);
    pairs[1].outgoing[0].selected = false;
    assert_eq!(sole_linked_output(&pairs, &local, input, publication), None);
    pairs.pop();
    assert_eq!(
        sole_linked_output(&pairs, &local, input, publication),
        target
    );
}

#[cfg(test)]
#[tokio::test]
async fn terminal_rejection_follows_the_incumbent_and_floor_generation() -> Result<()> {
    use crate::media::clock::SourceTime;
    use crate::peer::tests::support::{vp8, Fixture};
    use rtc_shared::time::SystemInstant;

    let mut fixture = Fixture::new(vp8()).await?;
    let result = async {
        let flow = fixture.plans.last().unwrap().outgoing[0].id;
        let key = (flow, MediaKind::Video);
        fixture
            .until(|f| f.driver.pairs[&f.sink].outputs.contains_key(&key))
            .await?;
        let pair = fixture.driver.pairs.get_mut(&fixture.sink).unwrap();
        let incumbent = pair.outputs.get_mut(&key).unwrap();
        let source = &fixture.driver.sources[&incumbent.source];
        let floor = source.video().unwrap();
        let now = Instant::now();
        let new_floor = Video::new(
            SourceTime::local(now, SystemInstant::now(now)),
            Default::default(),
        );
        incumbent.reject_carrier(floor, CarrierFamily::Av1);
        assert!(incumbent.rejected_carrier(floor, CarrierFamily::Av1));
        assert!(!incumbent.rejected_carrier(floor, CarrierFamily::H265));
        assert!(!incumbent.rejected_carrier(&new_floor, CarrierFamily::Av1));

        let replacement = Output::new(
            &pair.pc,
            source,
            Uuid::new_v4().to_string(),
            fixture.sink,
            key,
            fixture.driver.events.clone(),
            pair.reports.clone(),
            false,
            false,
        )
        .await?;
        assert!(!replacement.rejected_carrier(floor, CarrierFamily::Av1));
        replacement.close(&pair.pc).await;
        Ok(())
    }
    .await;
    fixture.close().await;
    result
}
