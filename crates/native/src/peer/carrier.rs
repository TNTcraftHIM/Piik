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
    pub(super) floor: Video,
    first_picture_by: Instant,
}

pub(super) struct CarrierOutput {
    pub(super) flow: Uuid,
    pub(super) family: CarrierFamily,
    pub(super) incumbent: Uuid,
    #[cfg(feature = "capture")]
    pub(super) floor: Video,
    pub(super) output: Output,
}

impl CarrierOutput {
    pub(super) fn belongs_to(&self, incumbent: &Output) -> bool {
        self.incumbent == incumbent.id && self.output.source == incumbent.source
    }

    #[cfg(feature = "capture")]
    pub(super) fn matches_source(&self, source: &Source) -> bool {
        self.output.source == source.id
            && source.video().is_some_and(|floor| floor.same(&self.floor))
            && self.output.same_capture_encoding(source)
    }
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
            // Keep a valid active supply; otherwise use the sender's first choice.
            .min_by_key(|supply| !active.is_some_and(|current| current.supply == **supply))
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
        (page, flow) == (target_page, target_flow) && self.live_carrier(source, video).is_some()
    }

    fn live_carrier(&self, source: &Source, video: &Video) -> Option<(Uuid, Uuid, &CarrierInput)> {
        let (upstream, flow) = self.incoming_source_flow(source)?;
        let pair = &self.pairs[&upstream];
        let receiving = pair.carriers.receiving.get(&flow)?;
        (pair.connected() && receiving.source == source.id
            && source.video().is_some_and(|floor| floor.same(&receiving.floor))
            && pair.carriers.supplies.contains(&receiving.supply)
            && receiving.pictures.video(&receiving.supply.stream_id)
                .is_some_and(|feed| feed.same(video)))
            .then_some((upstream, flow, receiving))
    }

    pub(super) async fn update_floor_receiving(&self, plans: &HashMap<Uuid, bandwidth::BandwidthPlan>) {
        let mut held: HashMap<Uuid, HashSet<_>> = HashMap::new();
        for source in self.sources.values() {
            let Some((upstream, input, page, flow)) = self.carrier_page(source) else { continue };
            let Some(output) = self.pairs[&page].outputs.get(&(flow, MediaKind::Video)) else { continue };
            let Some(picture) = output.carrier_picture.as_ref() else { continue };
            if output.source != source.id || self.live_carrier(source, picture).is_none()
                || !plans[&page].video.get(&flow).is_some_and(|grant| {
                    !matches!(grant.forwarding, crate::media::video::EncodingDemand::Paused | crate::media::video::EncodingDemand::Limited(0))
                })
                || !output.video_input().and_then(|input| input.upgrade()).is_some_and(|input| {
                    !input.returning_ordinary() && input.presented_feed().is_some_and(|feed| feed.same(picture))
                })
            {
                continue;
            }
            let pair = &self.pairs[&upstream];
            if let Some(reader) = pair.latest.get(&(input, MediaKind::Video)).and_then(|id| pair.tasks.get(id)) {
                held.entry(upstream).or_default().insert((reader.mid, reader.track.clone()));
            }
        }
        for (&id, pair) in &self.pairs {
            if !pair.plan.incoming.is_empty() {
                let _ = pair.pc.set_floor_receiving(held.remove(&id).unwrap_or_default()).await;
            }
        }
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
                    Some((flow.id, floor, source))
                })
                .flat_map(|(flow, incumbent, source)| {
                    let floor = source.video().expect("selected capture has video");
                    source
                        .picture_candidates()
                        .filter_map(|codec| {
                            let codec = codec.matching_format();
                            let family = codec.carrier_family()?;
                            (!incumbent.rejected_carrier(floor, family))
                                .then(|| (flow, incumbent.id, family, codec, source.clone()))
                        })
                        .collect::<Vec<_>>()
                })
                .collect();
            let mut previous = std::mem::take(&mut pair.carriers.outputs);
            let mut next: Vec<CarrierOutput> = Vec::new();
            for (flow, incumbent, family, codec, source) in expected {
                if next.iter().any(|existing| existing.flow == flow && existing.family == family) {
                    continue;
                }
                if let Some(index) = previous.iter().position(|existing| {
                    existing.flow == flow
                        && existing.incumbent == incumbent
                        && existing.family == family
                        && existing.matches_source(&source)
                }) {
                    next.push(previous.swap_remove(index));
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
                    pair.plan.can_receive_large_h264,
                )
                .await
                {
                    Ok(output) => next.push(CarrierOutput {
                        flow,
                        family,
                        incumbent,
                        floor: source.video().unwrap().clone(),
                        output,
                    }),
                    Err(error) => log::warn!("Native carrier declaration failed: {error}"),
                }
            }
            for retired in previous {
                retired.output.close(&pair.pc).await;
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
            if floor.video_input().and_then(|input| input.upgrade()).is_some_and(|input| input.returning_ordinary()) {
                continue;
            }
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
                // A trial created this turn still has its preflight grant on the incumbent.
                plans[&page_id].video.get(&trial.output.id)
                    .or_else(|| plans[&page_id].video.get(&trial.incumbent))
            } else if self.carrier_slot(page) == Some((flow, floor.id)) && page.picture.is_none() {
                plans[&page_id].video.get(&floor.id)
            } else {
                None
            };
            let granted = demand.is_some_and(|grant| {
                if floor.carrier_picture.is_some() {
                    !matches!(grant.forwarding, crate::media::video::EncodingDemand::Paused | crate::media::video::EncodingDemand::Limited(0))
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
        // A previously promoted page may finish its return while the new
        // consumer receives only the compatible source.
        for page in self.pairs.values().filter(|pair| pair.connected()) {
            for (key, output) in &page.outputs {
                let Some(picture) = output.carrier_picture.as_ref() else { continue };
                let Some(source) = self.sources.get(&output.source) else { continue };
                let Some((upstream, flow, receiving)) = self.live_carrier(source, picture) else { continue };
                if plans[&page.plan.id].video.get(&key.0).is_some_and(|grant| {
                    !matches!(grant.forwarding, crate::media::video::EncodingDemand::Paused | crate::media::video::EncodingDemand::Limited(0))
                }) && output.video_input().and_then(|input| input.upgrade()).is_some_and(|input| {
                    input.returning_ordinary() && input.presented_feed().is_some_and(|feed| feed.same(picture))
                }) {
                    expected.insert((upstream, flow), (source.id, receiving.floor.clone(),
                        receiving.pictures.clone(), receiving.supply.clone()));
                }
            }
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
            let retired = pair.outputs.iter().filter_map(|(key, output)| {
                let picture = output.carrier_picture.as_ref()?;
                let input = output.video_input().and_then(|input| input.upgrade());
                if input.as_ref().and_then(|input| input.presented_feed()).is_none() {
                    return Some(*key);
                }
                if self.carrier_picture_current(id, key.0, output.source, picture)
                    && output.has_trial_codec() && output.wants_picture()
                {
                    return None;
                }
                let input = input.unwrap();
                if let Some(source) = self.sources.get(&output.source) {
                    let live = self.live_carrier(source, picture).is_some() && output.has_trial_codec();
                    if let Some(floor) = source.video().filter(|floor| output.has_floor(floor)) {
                        if input.select_ordinary_return(picture, floor, live).is_ok() {
                            return None;
                        }
                    }
                }
                input.resume_ordinary(Some(picture));
                Some(*key)
            }).collect::<Vec<_>>();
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
                pair.plan.can_receive_large_h264,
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

#[cfg(all(test, feature = "capture"))]
#[tokio::test]
async fn carrier_selection_preserves_sender_order_and_an_active_supply() -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};

    let mut fixture = Fixture::new(vp8()).await?;
    let result = async {
        let upstream = fixture.plans[0].id;
        let input = fixture.plans[0].incoming[0].id;
        let key = (fixture.plans.last().unwrap().outgoing[0].id, MediaKind::Video);
        fixture.until(|f| f.driver.pairs[&f.sink].outputs.contains_key(&key)
            && f.driver.pairs.values().all(|pair| pair.pending_offer.is_none())).await?;
        let remote = &fixture.remote[&upstream];
        let mut tracks = vec![WireTrack {
            flow_id: input,
            stream_id: fixture.parents.iter().find(|parent| parent.pair == upstream).unwrap().stream.clone(),
            family: None,
        }];
        // The wire preference deliberately differs from the SDP creation order.
        for (family, mime) in [(CarrierFamily::Av1, "video/AV1"), (CarrierFamily::H265, "video/H265")] {
            let stream = Uuid::new_v4().to_string();
            remote.add_carrier_output(Uuid::new_v4(), RtpCodec {
                mime_type: mime.into(), clock_rate: 90_000, ..Default::default()
            }, stream.clone()).await?;
            tracks.insert(1, WireTrack { flow_id: input, stream_id: stream, family: Some(family.as_str().into()) });
        }
        let offer = remote.offer().await?.context("missing publisher declaration")?;
        fixture.driver.signal(upstream, Signal {
            description: Some(offer), exchange_id: Some(Uuid::new_v4()), tracks: Some(tracks),
            picture: None, udp: None, candidate: None, resync: None,
        }).await?;

        let pair = &fixture.driver.pairs[&upstream];
        assert_eq!(pair.carriers.supplies.iter().map(|supply| supply.family).collect::<Vec<_>>(),
            [CarrierFamily::H265, CarrierFamily::Av1]);
        let incumbent = &fixture.driver.pairs[&fixture.sink].outputs[&key];
        let source = fixture.driver.sources[&incumbent.source].clone();
        assert_eq!(fixture.driver.available_carrier(&source, upstream, input, incumbent)
            .map(|supply| supply.family), Some(CarrierFamily::H265));

        let av1 = pair.carriers.supplies[1].clone();
        fixture.driver.pairs.get_mut(&upstream).unwrap().carriers.receiving.insert(input, CarrierInput {
            supply: av1, source: source.id, floor: source.video().unwrap().clone(),
            pictures: CarrierPictures::new(fixture.driver.bandwidth_changed.clone()),
            reader: None, first_picture_by: Instant::now(),
        });
        let incumbent = &fixture.driver.pairs[&fixture.sink].outputs[&key];
        assert_eq!(fixture.driver.available_carrier(&source, upstream, input, incumbent)
            .map(|supply| supply.family), Some(CarrierFamily::Av1));
        Ok(())
    }.await;
    fixture.close().await;
    result
}

#[cfg(all(test, feature = "capture"))]
#[tokio::test]
async fn carrier_metrics_follow_actual_outputs_and_receiving_mids() -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};
    use str0m::media::Mid;

    let mut fixture = Fixture::new(vp8()).await?;
    let result = async {
        let sink = fixture.sink;
        let outgoing = fixture.plans.last().unwrap().outgoing[0].id;
        let key = (outgoing, MediaKind::Video);
        fixture
            .until(|f| f.driver.pairs[&sink].outputs.contains_key(&key))
            .await?;
        let incoming = fixture.plans[0].incoming[0];
        let pair = fixture.driver.pairs.get_mut(&sink).unwrap();
        let source = &fixture.driver.sources[&pair.outputs[&key].source];
        let output = Output::new_carrier_supply(
            &pair.pc,
            source,
            crate::capture::VideoCodec::Av1.matching_format(),
            sink,
            key,
            fixture.driver.events.clone(),
            pair.reports.clone(),
            pair.plan.can_receive_large_h264,
        )
        .await?;
        let output_id = output.id;
        let stream_id = output.stream.clone();
        pair.carriers.outputs.push(CarrierOutput {
            flow: outgoing,
            family: CarrierFamily::Av1,
            incumbent: pair.outputs[&key].id,
            floor: source.video().unwrap().clone(),
            output,
        });
        pair.plan.incoming.push(incoming);
        let supply = CarrierSupply {
            mid: Mid::from("receive"),
            flow_id: incoming.id,
            stream_id: stream_id.clone(),
            family: CarrierFamily::Av1,
        };
        pair.carriers.supplies.push(supply.clone());
        pair.carriers.receiving.insert(
            incoming.id,
            CarrierInput {
                supply,
                pictures: CarrierPictures::new(fixture.driver.bandwidth_changed.clone()),
                reader: None,
                source: source.id,
                floor: source.video().unwrap().clone(),
                first_picture_by: Instant::now(),
            },
        );
        let sample = |outgoing, output_id, mid: &str, packets| transport::TransportStreamMetric {
            stream: stream_id.clone(),
            outgoing,
            media: MediaKind::Video,
            counters: metrics::StreamCounters {
                output_id,
                mid: mid.into(),
                rid: Some("high".into()),
                codec: Some("video/AV1".into()),
                sample_timestamp_ms: 1000.0,
                age_ms: 0.0,
                bytes: packets * 100,
                packets,
                video_output: None,
                send_bps: None,
                rtt_ms: None,
                loss_fraction: None,
                jitter_ms: None,
            },
        };
        let measured = transport::TransportMetrics {
            connection_id: pair.pc.instance,
            sample_timestamp_ms: None,
            age_ms: None,
            rtt_ms: None,
            bwe_bps: None,
            streams: vec![
                sample(true, Some(output_id), "send", 0),
                sample(true, Some(Uuid::new_v4()), "send", 13),
                sample(false, None, "other", 17),
                sample(true, Some(output_id), "send", 2),
                sample(false, None, "receive", 3),
            ],
        };
        let projected = pair.project_metrics(measured, |id| id == incoming.publication_id);
        assert_eq!(projected.streams.len(), 2);
        let send = &projected.streams[0];
        assert_eq!(
            (send.flow_id, send.direction, send.counters.bytes),
            (outgoing, "send", 200)
        );
        let receive = &projected.streams[1];
        assert_eq!(
            (receive.flow_id, receive.direction, receive.counters.bytes),
            (incoming.id, "receive", 300)
        );
        assert_eq!(receive.counters.rid.as_deref(), Some("high"));
        Ok(())
    }
    .await;
    fixture.close().await;
    result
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
        can_receive_large_h264: false,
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

#[cfg(all(test, feature = "capture"))]
#[tokio::test]
async fn signal_retains_current_inactive_carrier_declaration_and_drops_retired_binding(
) -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};

    let mut fixture = Fixture::new(vp8()).await?;
    let result = async {
        let sink = fixture.sink;
        let flow = fixture.plans.last().unwrap().outgoing[0].id;
        let key = (flow, MediaKind::Video);
        fixture
            .until(|f| {
                f.driver.pairs[&sink].outputs.contains_key(&key)
                    && f.driver.pairs[&sink].pending_offer.is_none()
            })
            .await?;
        let pair = fixture.driver.pairs.get_mut(&sink).unwrap();
        let source = &fixture.driver.sources[&pair.outputs[&key].source];
        let floor = pair.outputs[&key].stream.clone();
        let codec = crate::capture::VideoCodec::Av1.matching_format();
        let output = Output::new_carrier_supply(
            &pair.pc,
            source,
            codec,
            sink,
            key,
            fixture.driver.events.clone(),
            pair.reports.clone(),
            pair.plan.can_receive_large_h264,
        )
        .await?;
        let stream = output.stream.clone();
        pair.carriers.outputs.push(CarrierOutput {
            flow,
            family: CarrierFamily::Av1,
            incumbent: pair.outputs[&key].id,
            floor: source.video().unwrap().clone(),
            output,
        });

        fixture.driver.offer(sink).await?;
        let offered = fixture.driver.pairs[&sink]
            .pending_offer
            .as_ref()
            .unwrap()
            .signal
            .clone();
        let exchange = offered.exchange_id;
        async fn signal(
            commands: &mut mpsc::Receiver<NativeEvent>,
            sink: Uuid,
            exchange: Option<Uuid>,
        ) -> Signal {
            tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(command) = commands.recv().await {
                    if let NativeEvent::Command(Command::Signal { pair_id, payload }) = command {
                        if pair_id == sink && payload.exchange_id == exchange {
                            return payload;
                        }
                    }
                }
                panic!("signal channel closed");
            })
            .await
            .expect("pending SDP must be emitted")
        }
        let first = signal(&mut fixture.commands, sink, exchange).await;
        let tracks = first.tracks.unwrap();
        assert!(tracks
            .iter()
            .any(|t| t.flow_id == flow && t.stream_id == floor && t.family.is_none()));
        assert!(tracks.iter().any(|t| t.flow_id == flow
            && t.stream_id == stream
            && t.carrier_family() == Some(CarrierFamily::Av1)));
        assert!(first.picture.is_none());

        let pair = fixture.driver.pairs.get_mut(&sink).unwrap();
        pair.carriers
            .outputs
            .pop()
            .unwrap()
            .output
            .close(&pair.pc)
            .await;
        fixture.driver.replay_pending(sink).await;
        let replay = signal(&mut fixture.commands, sink, exchange).await;
        let tracks = replay.tracks.unwrap();
        assert!(tracks
            .iter()
            .any(|t| t.flow_id == flow && t.stream_id == floor && t.family.is_none()));
        assert!(!tracks.iter().any(|t| t.stream_id == stream));
        assert_eq!(
            replay.description.unwrap().sdp,
            first.description.unwrap().sdp
        );
        Ok(())
    }
    .await;
    fixture.close().await;
    result
}

#[cfg(all(test, windows, feature = "capture"))]
#[tokio::test]
async fn failed_publisher_carrier_waits_for_a_new_floor_generation() -> Result<()> {
    use crate::capture::{VideoCodec, VideoCodecMode};
    use crate::peer::tests::support::{h264, Fixture};

    let mut fixture = Fixture::new(h264()).await?;
    let result = async {
        let sink = fixture.sink;
        let flow = fixture.plans.last().unwrap().outgoing[0].id;
        let video_key = (flow, MediaKind::Video);
        let audio_key = (flow, MediaKind::Audio);
        fixture
            .until(|f| {
                let pair = &f.driver.pairs[&sink];
                pair.outputs.contains_key(&video_key) && pair.outputs.contains_key(&audio_key)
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
        let publish = |driver: &mut Driver, source: Source| {
            let owner = &driver.local_producers[&source.id];
            owner
                .producer
                .capture()
                .unwrap()
                .producer
                .source
                .send_replace(Some(source.clone()));
            driver.sources.insert(source.id, source);
        };
        let owner = fixture
            .driver
            .local_producers
            .values()
            .find(|owner| owner.scope.publication_id == scope.publication_id)
            .unwrap();
        let mut source = owner
            .producer
            .capture()
            .unwrap()
            .producer
            .source
            .borrow()
            .as_ref()
            .unwrap()
            .clone();
        source.origin = SourceOrigin::Capture(
            vec![
                VideoCodec::H264,
                VideoCodec::Av1,
                VideoCodec::Hevc {
                    main_tier_ceiling: 30,
                },
            ]
            .into(),
        );
        fixture
            .driver
            .publications
            .get_mut(&scope.publication_id)
            .unwrap()
            .session_id = fixture.driver.session;
        publish(&mut fixture.driver, source.clone());

        let pair = fixture.driver.pairs.get_mut(&sink).unwrap();
        pair.plan.outgoing.retain(|binding| binding.id == flow);
        pair.plan.outgoing[0].input_flow_id = None;
        pair.plan.outgoing[0].presentation = false;
        let audio = pair.outputs[&audio_key].id;
        let stream = pair.outputs[&video_key].stream.clone();
        let replacement = Output::new(
            &pair.pc,
            &source,
            stream,
            sink,
            video_key,
            fixture.driver.events.clone(),
            pair.reports.clone(),
            false,
            false,
            false,
        )
        .await?;
        let floor = replacement.id;
        pair.outputs
            .insert(video_key, replacement)
            .unwrap()
            .close(&pair.pc)
            .await;

        let active = |driver: &Driver, family| {
            driver.pairs[&sink]
                .carriers
                .outputs
                .iter()
                .find(|carrier| carrier.family == family)
                .map(|carrier| carrier.output.id)
        };
        fixture.driver.update_carrier_outputs().await;
        let av1 = active(&fixture.driver, CarrierFamily::Av1).context("missing AV1 supply")?;
        let hevc = active(&fixture.driver, CarrierFamily::H265).context("missing HEVC sibling")?;
        let failed = || Event::OutputFailed {
            pair: sink,
            key: video_key,
            source: source.id,
            output: av1,
        };
        fixture.driver.event(failed()).await?;
        for _ in 0..3 {
            fixture.driver.update_carrier_outputs().await;
            assert_eq!(active(&fixture.driver, CarrierFamily::Av1), None);
            assert_eq!(active(&fixture.driver, CarrierFamily::H265), Some(hevc));
            let pair = &fixture.driver.pairs[&sink];
            assert_eq!(pair.outputs[&video_key].id, floor);
            assert_eq!(pair.outputs[&audio_key].id, audio);
        }

        let feed = source.video().unwrap();
        let new_feed = Video::new(feed.time(), feed.changed());
        new_feed.set_codec(source.codec().clone())?;
        let replacement_source = Source {
            feed: SourceFeed::Video(new_feed),
            ..source.clone()
        };
        publish(&mut fixture.driver, replacement_source.clone());
        fixture.driver.update_carrier_outputs().await;
        let rearmed =
            active(&fixture.driver, CarrierFamily::Av1).context("missing rearmed AV1 supply")?;
        assert_ne!(rearmed, av1);
        fixture.driver.event(failed()).await?;
        fixture.driver.update_carrier_outputs().await;
        assert_eq!(active(&fixture.driver, CarrierFamily::Av1), Some(rearmed));
        let pair = &fixture.driver.pairs[&sink];
        assert_eq!(pair.outputs[&video_key].id, floor);
        assert_eq!(pair.outputs[&audio_key].id, audio);

        // Capability changes reset rejection on the same feed and incumbent.
        fixture
            .driver
            .event(Event::OutputFailed {
                pair: sink,
                key: video_key,
                source: source.id,
                output: rearmed,
            })
            .await?;
        let without_av1 = Source {
            origin: SourceOrigin::Capture(vec![VideoCodec::H264].into()),
            ..replacement_source.clone()
        };
        publish(&mut fixture.driver, without_av1.clone());
        fixture
            .driver
            .pairs
            .get_mut(&sink)
            .unwrap()
            .outputs
            .get_mut(&video_key)
            .unwrap()
            .refresh_picture_candidates(&without_av1);
        fixture.driver.update_carrier_outputs().await;
        assert_eq!(active(&fixture.driver, CarrierFamily::Av1), None);
        publish(&mut fixture.driver, replacement_source.clone());
        fixture
            .driver
            .pairs
            .get_mut(&sink)
            .unwrap()
            .outputs
            .get_mut(&video_key)
            .unwrap()
            .refresh_picture_candidates(&replacement_source);
        fixture.driver.update_carrier_outputs().await;
        assert!(active(&fixture.driver, CarrierFamily::Av1).is_some_and(|id| id != rearmed));
        Ok(())
    }
    .await;
    fixture.close().await;
    result
}

#[cfg(test)]
#[tokio::test]
async fn received_carrier_uses_the_floor_clock_with_its_own_sender_report() -> Result<()> {
    use crate::media::{clock::SourceTime, packetizer::Packetizer, RtpCodecParameters, SourceClockReport};
    use crate::peer::tests::support::{h264, Fixture};
    use rtc_shared::time::SystemInstant;
    use str0m::media::Mid;

    let mut fixture = Fixture::new(h264()).await?;
    let result = async {
        let sink = fixture.sink;
        let key = (fixture.plans.last().unwrap().outgoing[0].id, MediaKind::Video);
        let ingress = &fixture.plans[0];
        let pair = ingress.id;
        let flow = ingress.incoming[0].id;
        let ready = |source: &&Source| {
            matches!(source.origin, SourceOrigin::Incoming { pair: id, flow_id, .. } if id == pair && flow_id == flow)
                && source.video().is_some_and(|floor| floor.time().ntp(floor.time().epoch).is_some())
        };
        fixture.until(|f| f.driver.sources.values().any(|source| ready(&source))
            && f.driver.pairs[&sink].outputs.contains_key(&key)).await?;
        let source = fixture.driver.sources.values().find(ready).unwrap().clone();
        let floor = source.video().unwrap().clone();
        let time = floor.time();
        let pictures = source.carrier_pictures().unwrap().clone();
        let stream = "declared-av1".to_string();
        let mid = Mid::from("video");
        let clock = SourceClockReport {
            ssrc: 17,
            rtp_time: 0x2468_abcd,
            ntp_time: time.ntp(time.epoch + Duration::from_millis(250)).unwrap(),
        };
        let app = fixture.driver.pairs.get_mut(&pair).unwrap();
        let latest = app.latest[&(flow, MediaKind::Video)];
        app.carriers.receiving.insert(flow, CarrierInput {
            supply: CarrierSupply { mid, flow_id: flow, stream_id: stream.clone(), family: CarrierFamily::Av1 },
            pictures: pictures.clone(),
            reader: None,
            source: source.id,
            floor: floor.clone(),
            first_picture_by: Instant::now() + Duration::from_secs(2),
        });
        let pc = app.pc.clone();
        let arrival = time.epoch + Duration::from_secs(2);
        let (stale, _packets) = Track::fixture_av1_carrier(pc.clone(), flow, Mid::from("stale"),
            stream.clone(), clock.clone(), arrival);
        fixture.driver.track(pair, stale).await?;
        assert!(fixture.driver.pairs[&pair].carriers.receiving[&flow].reader.is_none());
        assert!(pictures.video(&stream).is_none());

        let (track, send) = Track::fixture_av1_carrier(pc, flow, mid, stream.clone(), clock.clone(), arrival);
        let codec = track.first_codec.rtp_codec.clone();
        fixture.driver.track(pair, track).await?;
        assert_eq!(fixture.driver.pairs[&pair].latest[&(flow, MediaKind::Video)], latest);

        // This Main/9/1 AU comes from the AV1 admission fixture. The carrier
        // RTP clock is offset from the floor, and arrival is later than its PTS.
        let keyframe = vec![0x0a, 0x0f, 0, 0, 0, 0x4e, 0xab, 0xbf, 0xc3, 0x7e,
            0, 0x10, 0xcc, 0x81, 0, 0x83, 2, 0x32, 1, 0x10];
        let now = Instant::now();
        let mut packetizer = Packetizer::new(&codec, 45, clock.ssrc,
            SourceTime::local(now, SystemInstant::now(now)), Default::default())?;
        for (sequence, mut packet) in packetizer.packetize(keyframe, now, None)?.into_iter().enumerate() {
            packet.header.timestamp = clock.rtp_time + 4500;
            send.send(TrackEvent::Rtp(packet, sequence as u64 + 1,
                u64::from(clock.rtp_time + 4500), codec.clone())).await?;
        }
        let picture = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let changed = fixture.driver.bandwidth_changed.notified();
                if let Some(video) = pictures.video(&stream) { break video; }
                changed.await;
            }
        }).await?;
        let output = floor.subscribe();
        output.select(&picture, true)?;
        let at = picture.time().presentation(clock.rtp_time + 4500);
        let projected = at.duration_since(time.epoch);
        assert!((Duration::from_millis(299)..=Duration::from_millis(301)).contains(&projected));
        let foreign = Video::new(SourceTime::local(now, SystemInstant::now(now)), Default::default());
        foreign.set_codec(picture.codec().unwrap().clone())?;
        assert!(output.select(&foreign, true).is_err());

        let output = fixture.driver.pairs.get_mut(&sink).unwrap().outputs.get_mut(&key).unwrap();
        assert_eq!(output.source, source.id);
        output.carrier_picture = Some(picture.clone());
        output.set_large_h264_capability(false);
        output.confirm(Some(vec![
            RtpCodecParameters { rtp_codec: floor.codec().unwrap().clone(), payload_type: 96 },
            RtpCodecParameters { rtp_codec: codec.clone(), payload_type: 45 },
        ]), Some(&source));
        let reader = output.video_input().unwrap().upgrade().unwrap();
        reader.mark_trial();
        reader.select(&picture, true)?;
        reader.set_active(true);
        picture.write(crate::EncodedFrame {
            bytes: vec![0x32, 1, 0x10], presentation_time: at, keyframe: true, vp8: None,
        });
        reader.sent_trial_packet(&picture, codec);
        assert!(reader.promote_trial());
        assert!(!fixture.driver.carrier_picture_current(sink, key.0, source.id, &picture));

        let mut bytes = vec![0x65];
        bytes.resize(3_000_000, 0xa5);
        floor.observe_initial_h264(&crate::EncodedFrame {
            bytes, presentation_time: at, keyframe: true, vp8: None,
        });
        let plans = fixture.driver.bandwidth_plans(Instant::now());
        fixture.driver.update_carrier_pictures(&plans).await;
        assert!(!reader.returning_ordinary());
        assert!(fixture.driver.pairs[&sink].outputs[&key].carrier_picture.is_none());
        Ok(())
    }.await;
    fixture.close().await;
    result
}
