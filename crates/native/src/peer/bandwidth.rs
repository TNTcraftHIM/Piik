//! Protect selected media when a physical connection also carries route trials.
use super::*;
use crate::media::video::{EncodingDemand, VideoAllocation};
use piik_core::forwarding::Window;
use std::collections::BTreeMap;

/// What every reading since the last report said of each selected screen copy, and since when.
/// A reading is made at each allocation, so at every estimate the driver saw.
#[derive(Default)]
pub(super) struct LimitedReadings(
    BTreeMap<(Uuid, Uuid), (u64, Option<bool>)>,
    #[cfg(feature = "capture")] BTreeMap<(Uuid, Uuid), EncoderReading>,
);

/// One reading of a copy this runtime encodes: its encoder's record, whether its grant was
/// under the copy's ceiling, and the window the reading closed.
#[cfg(feature = "capture")]
struct EncoderReading {
    video: crate::media::video::Video,
    record: crate::capture::LimitationReading,
    held: Option<bool>,
    window: Option<Window>,
}

#[cfg(feature = "capture")]
impl EncoderReading {
    /// The reading of `record` that follows `previous`. The same record read again is the same
    /// reading and closes no other window, as a Browser sender's unchanged report does.
    fn following(previous: Option<Self>, video: crate::media::video::Video,
        record: crate::capture::LimitationReading, held: Option<bool>) -> Self {
        match previous {
            Some(previous) if previous.video.same(&video) && previous.record.encoder == record.encoder
                && previous.record.observation.durations == record.observation.durations => previous,
            previous => {
                let mut reading = Self { video, record, held, window: None };
                reading.window = previous.and_then(|previous| reading.window_from(&previous));
                reading
            }
        }
    }

    /// The window between two readings of one encoder, by the rule a Browser's sender is read
    /// with: limited where the encoder was held for bandwidth through the whole of it and the
    /// grant was under the ceiling at both readings, clear where bandwidth held none of it or
    /// the grant was at the ceiling, and none where the reasons mixed, no time was counted or
    /// the record is another encoder's. The window is the time the record counted between
    /// the readings, on its encoder's clock: when it was read adds nothing to it.
    fn window_from(&self, previous: &Self) -> Option<Window> {
        let (now, before) = (self.record.observation.durations, previous.record.observation.durations);
        if !self.video.same(&previous.video) || self.record.encoder != previous.record.encoder {
            return None;
        }
        let none = now.none.checked_sub(before.none)?;
        let bandwidth = now.bandwidth.checked_sub(before.bandwidth)?;
        let cpu = now.cpu.checked_sub(before.cpu)?;
        let limited = if bandwidth == 0 {
            if (none > 0) == (cpu > 0) {
                return None;
            }
            false
        } else if none > 0 || cpu > 0 || self.held != previous.held {
            return None;
        } else {
            self.held?
        };
        Some(Window { from: before.counted(), to: now.counted(), limited })
    }
}

impl LimitedReadings {
    /// An output can become local and return between reporting ticks, retaining its flow ID.
    pub(super) fn refresh(&mut self, now: u64, copies: &BTreeMap<(Uuid, Uuid), Option<bool>>, reports: &mut LimitedCopies) {
        for &(pair, flow) in self.0.keys().filter(|key| !copies.contains_key(*key)) {
            reports.forget(pair, flow);
        }
        self.read(now, copies);
    }

    fn read(&mut self, now: u64, copies: &BTreeMap<(Uuid, Uuid), Option<bool>>) {
        self.0.retain(|key, _| copies.contains_key(key));
        #[cfg(feature = "capture")]
        self.1.retain(|key, _| copies.contains_key(key));
        for (key, reading) in copies {
            self.0
                .entry(*key)
                .and_modify(|(_, agreed)| {
                    if agreed != reading {
                        *agreed = None;
                    }
                })
                .or_insert((now, *reading));
        }
    }

    fn report_window(
        &mut self,
        now: u64,
        copies: BTreeMap<(Uuid, Uuid), Option<bool>>,
        missed_tick: bool,
    ) -> BTreeMap<(Uuid, Uuid), Option<Window>> {
        let mut windows = self.window(now, copies);
        // A later tick was already due. The latest watch value cannot speak for the gap.
        if missed_tick {
            windows.values_mut().for_each(|window| *window = None);
        }
        windows
    }

    /// The window each copy's readings vouch for up to `now`: one where they all agreed. The
    /// next window begins with `copies`, read at `now`.
    pub(super) fn window(
        &mut self,
        now: u64,
        copies: BTreeMap<(Uuid, Uuid), Option<bool>>,
    ) -> BTreeMap<(Uuid, Uuid), Option<Window>> {
        self.read(now, &copies);
        let windows = self
            .0
            .iter()
            .map(|(key, (from, agreed))| (*key, agreed.map(|limited| Window { from: *from, to: now, limited })))
            .collect();
        self.0 = copies.into_iter().map(|(key, reading)| (key, (now, reading))).collect();
        windows
    }
}

const PAUSED: VideoAllocation = VideoAllocation {
    forwarding: EncodingDemand::Paused,
    encoder_bps: 0,
};

#[derive(Default)]
pub(super) struct BandwidthPlan {
    pub waiting: HashSet<Uuid>,
    pub rejected: HashSet<Uuid>,
    pub(super) video: HashMap<Uuid, VideoAllocation>,
    #[cfg(feature = "capture")]
    local_picture_split: Option<(Uuid, Uuid, VideoAllocation)>,
    /// Selected original supply under a measured estimate: whether the estimate alone,
    /// before the floor keeps a representation, carries less than the supply's full rate.
    pub(super) limited: HashMap<Uuid, bool>,
    /// Whether the measured network grant for an encoded copy is under its ceiling,
    /// before temporarily sharing that grant with a local picture trial.
    #[cfg(feature = "capture")]
    under_ceiling: HashMap<Uuid, bool>,
}
impl BandwidthPlan {
    #[cfg(feature = "capture")]
    pub(super) fn retire_local_picture(&mut self, output: Uuid) {
        if let Some((candidate, flow, ordinary)) = self.local_picture_split.take() {
            debug_assert_eq!(candidate, output);
            self.video.remove(&candidate);
            self.video.insert(flow, ordinary);
        }
    }

    fn present_original(&mut self, flow: Uuid) {
        // Only measured original feeds enter limited. Encoder budgets remain independent.
        if self.limited.remove(&flow) != Some(true) { return; }
        let Some(grant) = self.video.get_mut(&flow) else { return };
        if matches!(grant.forwarding, EncodingDemand::Limited(bps) if bps > 0) {
            grant.forwarding = EncodingDemand::Original;
        }
    }

    /// An optional flow that does not fit ends its trial or waits to start one.
    fn decline(&mut self, request: &Request) {
        if request.started {
            self.rejected.insert(request.id);
        } else {
            self.waiting.insert(request.id);
        }
    }
}

fn desired_bitrate(
    configured: Option<u32>,
    intent: Option<u64>,
    original: Option<u64>,
    requires_conversion: bool,
) -> Option<u64> {
    // Original bytes cannot establish the cost of a different representation.
    configured
        .map(u64::from)
        .or_else(|| intent.max(original.filter(|_| !requires_conversion)))
}

impl Driver {
    #[cfg(feature = "capture")]
    fn has_video_producer(&self, source: Uuid) -> bool {
        if self.local_producers.values().any(|capture| {
            capture.selected
                && !capture.producer.is_stopped()
                && capture
                    .producer
                    .capture()
                    .is_some_and(|capture| capture.producer.video == source)
        }) {
            return true;
        }
        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
        if self.derived.contains_key(&source) {
            return true;
        }
        false
    }
    pub(super) fn bandwidth_plans(&self, now: Instant) -> HashMap<Uuid, BandwidthPlan> {
        self.pairs
            .iter()
            .map(|(id, pair)| {
                let mut minimum = 0;
                let mut known_desired = 0;
                let mut unspecified_conversions = Vec::new();
                let mut requests = pair
                    .plan
                    .outgoing
                    .iter()
                    .filter(|flow| {
                        !self.publications[&flow.publication_id].paused
                            && (flow.selected
                                || !pair.rejected_outputs.keys().any(|key| key.0 == flow.id))
                    })
                    .map(|flow| {
                        let publication = &self.publications[&flow.publication_id];
                        let video_intent = publication
                            .video_settings
                            .map(|settings| u64::from(settings.ceiling.max_bitrate));
                        let sources: Vec<_> = self
                            .sources
                            .values()
                            .filter(|source| source.matches(flow, source.kind))
                            .collect();
                        let mut measured = sources.iter()
                            .any(|source| establishes_flow(publication.kind, source.kind));
                        if !measured {
                            known_desired += video_intent.unwrap_or(0);
                        }
                        let mut opaque_bps = 0;
                        let mut video = None;
                        for source in &sources {
                            let output = pair
                                .outputs
                                .get(&(flow.id, source.kind))
                                .filter(|output| output.source == source.id);
                            if output.is_some_and(|out| out.network_muted) {
                                continue;
                            }
                            let accepts = |codec: &crate::media::RtpCodec| {
                                output.map_or_else(
                                    || crate::media::compatible(codec, source.codec()),
                                    |out| out.can_forward(codec),
                                )
                            };
                            #[cfg(feature = "capture")]
                            let producer = self.has_video_producer(source.id);
                            #[cfg(not(feature = "capture"))]
                            let producer = false;
                            let encodable = producer && source.encoder_target(accepts).is_some();
                            let mut requires_conversion = false;
                            let (rate, floor) = if let Some(picture) = output.and_then(|output| output.carrier_picture.as_ref()) {
                                let rate = picture.bitrate(now);
                                (rate, rate)
                            } else if source.video().is_some() {
                                let (supply, needs_encoding) = source.encoding_supply(
                                    accepts, encodable, pair.plan.can_receive_large_h264,
                                    (!pair.plan.can_receive_video_layers).then_some(now),
                                );
                                requires_conversion = producer && needs_encoding;
                                let (highest, aggregate) = supply.rates(now);
                                let rate = if pair.plan.can_receive_video_layers {
                                    aggregate
                                } else {
                                    highest
                                };
                                (
                                    rate,
                                    if encodable {
                                        Some(0)
                                    } else {
                                        supply.floor(now)
                                    },
                                )
                            } else {
                                (self.relay.bitrate(source.id, now), None)
                            };
                            if flow.selected && !requires_conversion {
                                // Original bytes are not this output's transmit demand
                                // when negotiation requires another representation.
                                minimum += rate.unwrap_or(0);
                            }
                            let configured =
                                self.configured_bitrate(source, pair.plan.can_receive_video_layers);
                            let intent = (source.kind == MediaKind::Video)
                                .then_some(video_intent)
                                .flatten();
                            let source_desired =
                                desired_bitrate(configured, intent, rate, requires_conversion);
                            known_desired += source_desired.unwrap_or(0);
                            let stable = output.is_some_and(|out| {
                                pair.stable_outputs.as_ref().is_some_and(|ids| ids.contains(&out.id))
                            });
                            if requires_conversion
                                && encodable
                                && source_desired.is_none()
                                && pair.rejected_source(&(flow.id, source.kind)) != Some(&source.id)
                            {
                                unspecified_conversions.push(flow.id);
                            }
                            if let Some(full_bps) = self.video_cap(source, configured, rate) {
                                measured &= full_bps.is_some();
                                video = Some(VideoRequest {
                                    full_bps,
                                    floor_bps: floor.map(|bps| bps.min(u64::from(u32::MAX)) as u32),
                                    requires_conversion,
                                    supplied: configured.is_none() && !requires_conversion,
                                    ceiling_bps: configured.or_else(|| {
                                        self.publications[&flow.publication_id]
                                            .video_settings
                                            .map(|settings| settings.ceiling.max_bitrate)
                                    }),
                                    stable,
                                });
                            } else {
                                let rate = configured
                                    .map(|bps| rate.unwrap_or(0).max(u64::from(bps)))
                                    .or(rate);
                                opaque_bps += rate.unwrap_or(0);
                                measured &= rate.is_some();
                            }
                        }
                        Request {
                            id: flow.id,
                            selected: flow.selected,
                            present: !sources.is_empty(),
                            started: pair.outputs.keys().any(|key| key.0 == flow.id),
                            opaque_bps,
                            measured,
                            video,
                        }
                    })
                    .collect::<Vec<_>>();
                // Preflight uses the incumbent Output ID. A pending trial or an active
                // publisher declaration uses its own Output ID in the same allocator.
                let carrier_slot = self.carrier_slot(pair);
                let slot = carrier_slot;
                #[cfg(feature = "capture")]
                let slot = slot.or_else(|| super::picture::picture_slot(pair,&self.local_producers,&self.publications));
                let picture = pair.picture.as_ref().map(|trial| {
                    (trial.flow, trial.output.id, trial.accepted, trial.output.carrier_picture.as_ref(),
                        trial.output.carrier_picture.is_some())
                }).or_else(|| slot.map(|(flow, output)| (flow, output, false, None, carrier_slot == Some((flow, output)))));
                let optional = picture.into_iter().chain(pair.carriers.outputs.iter()
                    .filter(|supply| !supply.output.codecs().is_empty())
                    .map(|supply| (supply.flow, supply.output.id, true, None, true)));
                for (flow, output, started, picture, carrier) in optional {
                    let Some(base) = requests.iter().find(|request| request.id == flow) else { continue; };
                    let ceiling = base.video.as_ref().and_then(|video| video.ceiling_bps).or_else(|| {
                        pair.plan.outgoing.iter().find(|binding| binding.id == flow)
                            .and_then(|binding| self.publications[&binding.publication_id].video_settings)
                            .map(|settings| settings.ceiling.max_bitrate)
                    });
                    let rate = picture.and_then(|picture| picture.bitrate(now))
                        .map(|rate| rate.min(u64::from(u32::MAX)) as u32);
                    if carrier {
                        known_desired += u64::from(rate.or(ceiling).unwrap_or(0));
                    }
                    requests.push(Request { id:output, selected:false, present:true,
                        started, opaque_bps:0, measured:base.measured,
                        video:Some(VideoRequest {full_bps:rate,floor_bps:rate,requires_conversion:rate.is_none(),
                            supplied:rate.is_some(),ceiling_bps:ceiling,stable:true}) });
                }
                // Sustain selected original supply with estimate-capped SDK padding.
                // Preferred original supply and source intent remain independent of
                // this output's current allocation and restricted transmit rate.
                let extra = self.screen_copy.as_ref()
                    .filter(|check| !check.result.is_closed())
                    .and_then(|check| check.reference.as_ref())
                    .filter(|reference| reference.pair == *id && reference.instance == pair.pc.instance)
                    .map_or(0, |reference| reference.extra_bps);
                let known_desired = known_desired.saturating_add(extra);
                let estimate = *pair.bandwidth.borrow();
                let mut plan = allocate(estimate, &requests);
                let unspecified = unspecified_conversions.into_iter().any(|flow| {
                    !plan.waiting.contains(&flow) && !plan.rejected.contains(&flow)
                });
                let presentation = pair.plan.outgoing.iter().any(|flow| {
                    flow.selected && flow.presentation && flow.input_flow_id.is_some()
                        && !self.publications[&flow.publication_id].paused
                });
                let requested = BandwidthDemand {
                    presentation,
                    minimum_bps: minimum,
                    // A conversion without an output ceiling can explore the link.
                    // Its encoder grant still comes from allocate above.
                    desired: if unspecified {
                        Bitrate::MAX
                    } else {
                        Bitrate::bps(known_desired)
                    },
                };
                pair.demand.send_if_modified(|current| {
                    if *current == requested {
                        return false;
                    }
                    *current = requested;
                    true
                });
                #[cfg(feature = "capture")]
                if estimate.feedback().is_some() && carrier_slot.is_none() {
                    if let Some((flow, output, accepted, _, false)) = picture {
                        let _ = self.split_local_picture_budget(pair, &requests, flow, output, accepted, &mut plan, now);
                    }
                }
                for flow in &pair.plan.outgoing {
                    if self.publications[&flow.publication_id].paused {
                        plan.video.insert(flow.id, PAUSED);
                    } else if matches!(estimate, transport::Estimate::SameDevice(_))
                        && flow.presentation && flow.selected && flow.input_flow_id.is_some()
                    {
                        plan.present_original(flow.id);
                    }
                }
                (*id, plan)
            })
            .collect()
    }

    #[cfg(feature = "capture")]
    fn split_local_picture_budget(
        &self, pair: &Pair, requests: &[Request], flow: Uuid, candidate: Uuid,
        accepted: bool, plan: &mut BandwidthPlan, now: Instant,
    ) -> Option<()> {
        // Natural headroom and prior carrier allocations keep their ordinary grants.
        if plan.video.get(&candidate).is_some_and(|grant| grant.encoder_bps > 0)
            || requests.iter().any(|r| (r.selected || r.started) && !r.measured)
        {
            return None;
        }
        let base = requests.iter().find(|r| r.id == flow && r.selected && r.measured)?;
        base.video.as_ref().filter(|v| v.stable && !v.floor_bps.is_some_and(|floor| floor > 0))?;
        let candidate_video = requests.iter().find(|r| r.id == candidate && !r.selected)?
            .video.as_ref()?;
        let ordinary = *plan.video.get(&flow)?;
        let incumbent = pair.outputs.get(&(flow, MediaKind::Video))?;
        let source = super::picture::live_capture(&self.local_producers, incumbent.source)?;
        let inputs = incumbent.video_inputs();
        let [(_, input)] = inputs.as_slice() else { return None; };
        let current = input.upgrade()?.current_unblocked_feed()?;
        let rate = u32::try_from(current.bitrate(now)?).ok().filter(|rate| *rate > 0)?;
        if !current.codec()?.mime_type.eq_ignore_ascii_case("video/H264") { return None; }
        let remaining = ordinary.encoder_bps.checked_sub(rate)?;
        let candidate_bps = remaining.min(candidate_video.ceiling_bps.unwrap_or(remaining));
        if candidate_bps == 0 { return None; }
        let reserved = VideoAllocation {
            forwarding: EncodingDemand::Limited(rate),
            encoder_bps: rate,
        };
        let codecs = incumbent.codecs();
        // Give ordinary quality recovery priority, then verify the reserved
        // grant still forwards the same feed under the real selector.
        for allocation in [ordinary, reserved] {
            let demands = crate::media::encodings::demands(
                &source, incumbent.id, inputs.clone(), allocation, &codecs, incumbent.can_receive_large_h264(), now,
            );
            let [demand] = demands.as_slice() else { return None; };
            if demand.encoding != crate::media::encodings::EncodingRequest::Forward
                || !demand.source.as_ref().is_some_and(|feed| feed.same(&current))
            {
                return None;
            }
        }
        plan.waiting.remove(&candidate);
        plan.rejected.remove(&candidate);
        plan.video.insert(candidate, VideoAllocation {
            forwarding: EncodingDemand::Limited(candidate_bps),
            encoder_bps: candidate_bps,
        });
        if accepted {
            plan.video.insert(flow, reserved);
            plan.local_picture_split = Some((candidate, flow, ordinary));
        }
        Some(())
    }

    pub(super) fn external_screen_copy(&self, flow: &FlowBinding) -> bool {
        flow.selected && !flow.presentation && !self.local_media.contains(&flow.id)
            && self.publications.get(&flow.publication_id).is_some_and(|p| p.kind == Kind::Screen && !p.paused)
    }

    /// An encoder's own reduction, not its grant, measures an encoded copy.
    pub(super) fn screen_copy_limits(&self, plans: &HashMap<Uuid, BandwidthPlan>) -> BTreeMap<(Uuid, Uuid), Option<bool>> {
        let mut copies = BTreeMap::new();
        for (id, pair) in &self.pairs {
            for flow in pair.plan.outgoing.iter().filter(|flow| self.external_screen_copy(flow)) {
                copies.insert((*id, flow.id), plans[id].limited.get(&flow.id).copied());
            }
        }
        copies
    }

    pub(super) async fn report_limited_copies(&mut self, next_due: tokio::time::Instant) {
        let now = self.started.elapsed().as_millis() as u64;
        let plans = self.bandwidth_plans(Instant::now());
        let copies = self.screen_copy_limits(&plans);
        let missed = tokio::time::Instant::now() >= next_due;
        let mut windows = self.limited_readings.report_window(now, copies, missed);
        #[cfg(feature = "capture")]
        self.encoder_windows(&plans, &mut windows);
        for command in self.limited_copies.observe(&windows) {
            self.send(command).await;
        }
    }

    /// The producer accumulates its record, so a reading covers what its encoder counted since
    /// the last one, however late it is read, and a read that finds nothing new leaves the last
    /// window standing.
    #[cfg(feature = "capture")]
    fn encoder_windows(&mut self, plans: &HashMap<Uuid, BandwidthPlan>,
        windows: &mut BTreeMap<(Uuid, Uuid), Option<Window>>) {
        let mut next = BTreeMap::new();
        for (&(pair_id, flow_id), window) in windows {
            let Some((video, record)) = self.pairs[&pair_id].outputs
                .get(&(flow_id, MediaKind::Video))
                .and_then(|output| output.video_input())
                .and_then(|input| input.upgrade())
                .and_then(|input| input.current_limitation()) else { continue; };
            let held = plans[&pair_id].under_ceiling.get(&flow_id).copied();
            let reading = EncoderReading::following(self.limited_readings.1.remove(&(pair_id, flow_id)), video, record, held);
            *window = reading.window;
            next.insert((pair_id, flow_id), reading);
        }
        self.limited_readings.1 = next;
    }

    fn configured_bitrate(&self, source: &Source, preserve_layers: bool) -> Option<u32> {
        #[cfg(feature = "capture")]
        {
            if source.kind == MediaKind::Audio {
                let (_, audio) = self.capture_audio.get(&source.publication_id)?;
                return (audio.source() == Some(source.id) && !audio.control.is_stopped())
                    .then(|| audio.control.settings.borrow().bitrate);
            }
            let capture = self.local_producers.values().find(|capture| {
                capture.selected
                    && !capture.producer.is_stopped()
                    && capture
                        .producer
                        .capture()
                        .is_some_and(|capture| capture.producer.video == source.id)
            })?;
            let producer = &capture.producer.capture()?.producer;
            Some(
                if let Some(layers) = source.layers.as_ref().filter(|_| preserve_layers) {
                    layers
                        .snapshot()
                        .iter()
                        .filter(|(_, video)| video.is_some())
                        .fold(0u32, |sum, (rid, _)| {
                            sum.saturating_add(if rid == "q" {
                                producer.settings().lower_layer().bitrate
                            } else {
                                producer.settings().bitrate
                            })
                        })
                } else {
                    producer.settings().bitrate
                },
            )
        }
        #[cfg(not(feature = "capture"))]
        {
            let _ = (source, preserve_layers);
            None
        }
    }

    // Outer None means opaque media; inner None means an adaptive source
    // whose original feed has not supplied a complete rate observation yet.
    fn video_cap(
        &self,
        source: &Source,
        configured: Option<u32>,
        rate: Option<u64>,
    ) -> Option<Option<u32>> {
        if source.kind != MediaKind::Video {
            return None;
        }
        if let Some(bps) = configured {
            return Some(Some(bps));
        }
        source
            .video()
            .map(|_| rate.map(|bps| bps.min(u64::from(u32::MAX)) as u32))
    }

    pub(super) async fn reconcile_encodings(&mut self) {
        #[cfg(feature = "capture")]
        self.update_carrier_outputs().await;
        let plans = self.bandwidth_plans(Instant::now());
        self.update_carrier_pictures(&plans).await;
        self.update_floor_receiving(&plans).await;
        self.update_carrier_inputs(&plans).await;
        #[cfg(feature = "capture")]
        let plans = {
            let mut plans = plans;
            self.update_pictures(&mut plans).await;
            plans
        };
        let mut failed = Vec::new();
        for (id, pair) in &self.pairs {
            let pictures = pair.picture.iter().filter(|trial| trial.accepted && trial.output.carrier_picture.is_some());
            for trial in pictures {
                let output = &trial.output;
                if let Some(input) = output.video_input().and_then(|input| input.upgrade()) {
                    let grant = plans[id].video.get(&output.id).map_or(EncodingDemand::Paused, |grant| grant.forwarding);
                    if let Err(error) = input.select_available(output.carrier_picture.iter(), grant, Instant::now()) {
                        log::warn!("Native received picture selection failed: {error}");
                        failed.push((*id, (trial.flow, MediaKind::Video), output.source, output.id));
                    }
                }
            }
            for (key, output) in &pair.outputs {
                if let Some(picture) = &output.carrier_picture {
                    if let Some(input) = output.video_input().and_then(|input| input.upgrade()) {
                        let grant = plans[id].video.get(&key.0).map_or(EncodingDemand::Paused, |grant| grant.forwarding);
                        let now = Instant::now();
                        let selected = if input.returning_ordinary() {
                            if let Some(source) = self.sources.get(&output.source).filter(|source| source.layers.is_some()) {
                                output.select_layers(source, grant, now)
                            } else {
                                input.set_active(!matches!(grant, EncodingDemand::Paused | EncodingDemand::Limited(0)));
                                Ok(())
                            }
                        } else {
                            input.select_available(std::iter::once(picture), grant, now)
                        };
                        if let Err(error) = selected {
                            log::warn!("Native promoted picture selection failed: {error}");
                            failed.push((*id, *key, output.source, output.id));
                        }
                    }
                    continue;
                }
                #[cfg(feature = "capture")]
                if self.has_video_producer(output.source) {
                    continue;
                }
                let Some(source) = self.sources.get(&output.source) else {
                    continue;
                };
                let Some(demand) = plans[id].video.get(&key.0) else {
                    continue;
                };
                let selected = if source.layers.is_some() {
                    output.select_layers(source, demand.forwarding, Instant::now())
                } else if let Some(video) = source.video() {
                    let Some(input) = output.video_input().and_then(|input| input.upgrade()) else {
                        continue;
                    };
                    input.select_available(
                        std::iter::once(video).filter(|v| output.can_forward_video(v)),
                        demand.forwarding,
                        Instant::now(),
                    )
                } else {
                    continue;
                };
                if let Err(error) = selected {
                    log::warn!("Native video layer selection failed: {error}");
                    failed.push((*id, *key, output.source, output.id));
                }
            }
        }
        for (pair, key, source, output) in failed {
            self.output_failed(pair, key, source, output).await;
        }
        #[cfg(feature = "capture")]
        self.reconcile_producers(&plans).await;
    }

    #[cfg(feature = "capture")]
    pub(super) async fn reconcile_producers(&mut self, plans: &HashMap<Uuid, BandwidthPlan>) {
        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
        {
            // Signal every lost source first. Keep each join in the driver until
            // it completes: shutdown can cancel this turn at any await.
            let mut retired = Vec::new();
            for (id, producer) in &mut self.derived {
                if !self.sources.contains_key(id) {
                    producer.request_stop();
                    retired.push(*id);
                }
            }
            for id in retired {
                self.derived.get_mut(&id).unwrap().stop().await;
                self.derived.remove(&id);
            }
        }
        use crate::media::encodings::{self, VideoDemand};
        let mut demands: HashMap<Uuid, Vec<VideoDemand>> = HashMap::new();
        for (id, pair) in &self.pairs {
            let carriers = pair.outputs.iter().map(|(key, output)| (key.0, output))
                .chain(pair.picture.iter().filter(|trial| trial.accepted).map(|trial| (trial.output.id, &trial.output)))
                .filter(|(_, output)| output.carrier_picture.is_none())
                .chain(pair.carriers.outputs.iter().map(|supply| (supply.output.id, &supply.output)))
                .filter(|(_, output)| !output.network_muted);
            for (request, output) in carriers {
                let Some(encoding) = plans[id].video.get(&request) else {
                    continue;
                };
                if !self.has_video_producer(output.source) {
                    continue;
                }
                demands
                    .entry(output.source)
                    .or_default()
                    .extend(encodings::demands(
                        &self.sources[&output.source],
                        output.id,
                        output.video_inputs(),
                        *encoding,
                        &output.encoding_codecs(),
                        output.can_receive_large_h264(),
                        Instant::now(),
                    ));
            }
        }
        for capture in self.local_producers.values() {
            let Some(details) = capture.producer.capture() else {
                continue;
            };
            let producer = &details.producer;
            let mut next = if capture.selected && !producer.control.is_stopped() {
                demands.remove(&producer.video).unwrap_or_default()
            } else {
                Vec::new()
            };
            // Keep each output's declared RID order when its producer resolves the grant again.
            next.sort_by_key(|d| d.output);
            producer.set_demands(next);
        }
        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
        let mut failures = Vec::new();
        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
        for (source, producer) in &self.derived {
            let Some(preference) = self
                .sources
                .get(source)
                .and_then(|source| self.publications.get(&source.publication_id))
                .map(|publication| {
                    publication.video_settings.map_or(
                        piik_core::wire::DegradationPreference::Balanced,
                        |settings| settings.degradation_preference,
                    )
                })
            else {
                continue;
            };
            let mut next = demands.remove(source).unwrap_or_default();
            next.sort_unstable_by(|a, b| (&a.output, &a.rid).cmp(&(&b.output, &b.rid)));
            for video in producer.set_demands(next, preference) {
                failures.push(Event::EncodingFailed {
                    publication_id: self.sources[source].publication_id,
                    source: *source,
                    video,
                    retired_supply: None,
                    startup_codec: None,
                });
            }
        }
        // We own the event queue. Apply local failures without waiting on
        // a send that would need this same driver to free space.
        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
        for event in failures {
            if let Err(error) = self.event(event).await {
                log::warn!("Native relay failure report failed: {error}");
            }
        }
    }
}

struct Request {
    id: Uuid,
    selected: bool,
    present: bool,
    started: bool,
    opaque_bps: u64,
    measured: bool,
    video: Option<VideoRequest>,
}
struct VideoRequest {
    full_bps: Option<u32>,
    /// Cheapest representation this output can deliver: unknown before a
    /// complete observation, zero while idle or when an encoder serves any grant.
    floor_bps: Option<u32>,
    requires_conversion: bool,
    /// The full rate is the measured rate of original supply. An encoder's is its ceiling,
    /// which a quiet screen never reaches, so a grant below it says nothing of the network.
    supplied: bool,
    ceiling_bps: Option<u32>,
    stable: bool,
}
impl VideoRequest {
    fn minimum_grant(&self) -> u32 {
        let active = self.requires_conversion || self.full_bps.is_some_and(|bps| bps > 0);
        self.floor_bps.unwrap_or(0).max(u32::from(active))
    }
    fn capacity(&self) -> Option<u32> {
        if self.requires_conversion {
            self.ceiling_bps
        } else {
            Some(self.full_bps.unwrap_or(0))
        }
    }

    fn allocation(&self, budget: u64, grant: u32) -> VideoAllocation {
        VideoAllocation {
            forwarding: if budget == 0 || self.requires_conversion && grant == 0 {
                EncodingDemand::Paused
            } else {
                encoding_demand(self.full_bps, grant)
            },
            encoder_bps: grant,
        }
    }
}

fn allocate(estimate: transport::Estimate, requests: &[Request]) -> BandwidthPlan {
    let mut plan = BandwidthPlan::default();
    let protected = requests
        .iter()
        .any(|r| r.selected && (r.present || r.started));
    let target = estimate.value() as u64;
    if estimate.feedback().is_none() {
        // Original supply still bootstraps without treating the SDK's initial
        // estimate as measured capacity. Required encoders need its finite seed.
        let opaque = requests
            .iter()
            .filter(|r| r.selected || !protected)
            .map(|r| r.opaque_bps)
            .sum::<u64>();
        share_video_budget(
            target.saturating_sub(opaque),
            requests
                .iter()
                .filter(|r| r.selected || !protected)
                .map(|r| (r, 0)),
            &mut plan,
        );
        for request in requests {
            if protected && !request.selected {
                plan.waiting.insert(request.id);
                if request.video.as_ref().is_some_and(|video| video.stable) {
                    plan.video.insert(request.id, PAUSED);
                }
            } else if let Some(video) = request.video.as_ref().filter(|v| v.stable) {
                let allocation = plan.video.get_mut(&request.id).unwrap();
                allocation.forwarding = if video.requires_conversion && allocation.encoder_bps == 0
                {
                    EncodingDemand::Paused
                } else {
                    EncodingDemand::Original
                };
            }
        }
        return plan;
    }
    let selected_opaque = requests
        .iter()
        .filter(|r| r.selected)
        .map(|r| r.opaque_bps)
        .sum::<u64>();
    share_video_budget(
        target.saturating_sub(selected_opaque),
        requests.iter().filter(|r| r.selected).map(|r| (r, 0)),
        &mut plan,
    );
    // Like libwebrtc's enforced minimum, established selected video keeps the
    // cheapest representation it can deliver; the SDK paces any excess.
    for request in requests.iter().filter(|r| r.selected) {
        let (Some(video), Some(allocation)) = (&request.video, plan.video.get_mut(&request.id))
        else {
            continue;
        };
        #[cfg(feature = "capture")]
        if let Some(ceiling) = video.ceiling_bps.filter(|ceiling| !video.supplied && *ceiling > 0 && allocation.encoder_bps > 0) {
            plan.under_ceiling.insert(request.id, allocation.encoder_bps < ceiling);
        }
        if let Some(full) = video.full_bps.filter(|bps| video.supplied && *bps > 0) {
            plan.limited.insert(request.id, allocation.encoder_bps < full);
        }
        if let Some(floor) = video.floor_bps.filter(|bps| *bps > allocation.encoder_bps) {
            *allocation = video.allocation(u64::from(floor), floor);
        }
    }
    if !protected {
        // Standalone opaque flows already run without admission. Reserve their
        // cost before admitting optional videos and each video's bundled audio.
        let opaque = requests
            .iter()
            .filter(|r| r.video.is_none())
            .map(|r| r.opaque_bps)
            .sum();
        let mut remaining = target.saturating_sub(opaque);
        let mut videos: Vec<_> = requests
            .iter()
            .filter_map(|r| r.video.as_ref().map(|v| (r, v)))
            .collect();
        videos.sort_by_key(|(request, _)| !request.started);
        let mut admitted = Vec::new();
        for (request, video) in videos {
            let floor = video.minimum_grant();
            let cost = request.opaque_bps + u64::from(floor);
            if cost > remaining {
                plan.decline(request);
                continue;
            }
            remaining -= cost;
            admitted.push((request, floor));
        }
        share_video_budget(remaining, admitted.into_iter(), &mut plan);
        return plan;
    }
    // Original supply, or a conversion's grant, already covers each selected
    // floor. Floors beyond the estimate leave nothing for optional flows.
    let selected_cap = requests
        .iter()
        .filter(|r| r.selected)
        .filter_map(|r| r.video.as_ref().map(|video| (r.id, video)))
        .map(|(id, video)| {
            u64::from(if video.requires_conversion && video.stable {
                plan.video[&id].encoder_bps
            } else {
                video.full_bps.unwrap_or(0)
            })
        })
        .sum::<u64>();
    let mut remaining = target
        .saturating_sub(selected_opaque)
        .saturating_sub(selected_cap);
    let mut known = requests.iter().filter(|r| r.selected).all(|r| r.measured);
    let mut optional: Vec<_> = requests.iter().filter(|r| !r.selected).collect();
    optional.sort_by_key(|r| !r.started);
    for request in optional {
        if !known || !request.measured {
            plan.waiting.insert(request.id);
            // Retain a trial until its observation completes, without admitting
            // more trials against the same unknown cost.
            if request.started {
                known = false;
            }
            if request.video.as_ref().is_some_and(|video| video.stable) {
                plan.video.insert(request.id, PAUSED);
            }
            continue;
        }
        let opaque = request.opaque_bps;
        let budget = remaining.saturating_sub(opaque);
        if opaque > remaining
            || request
                .video
                .as_ref()
                .is_some_and(|v| u64::from(v.minimum_grant()) > budget)
        {
            plan.decline(request);
            continue;
        }
        remaining = budget;
        if let Some(video) = &request.video {
            let bitrate = video
                .capacity()
                .map_or(remaining, |cap| remaining.min(u64::from(cap)))
                .min(u64::from(u32::MAX)) as u32;
            remaining -= u64::from(bitrate);
            if video.stable {
                plan.video
                    .insert(request.id, video.allocation(budget, bitrate));
            }
        }
    }
    plan
}

// Allocate by relative demand, redistributing capacity unused by capped outputs.
// Original supply uses its full demand as weight and capacity. Required conversion
// keeps that weight but only an explicit ceiling caps its encoded representation.
// Capped relative redistribution follows libwebrtc's bitrate allocator.
// https://webrtc.googlesource.com/src/+/c8e422dde9fd36e50fd8ca3e4267cf05a2b49852/call/bitrate_allocator.cc
fn share_video_budget<'a>(
    budget: u64,
    requests: impl Iterator<Item = (&'a Request, u32)>,
    plan: &mut BandwidthPlan,
) {
    let videos: Vec<_> = requests
        .filter_map(|(r, floor)| {
            r.video
                .as_ref()
                .filter(|video| video.stable)
                .map(|video| (r.id, video, floor))
        })
        .collect();
    let start_share = (budget / videos.len().max(1) as u64)
        .max(1)
        .min(u64::from(u32::MAX)) as u32;
    let mut weighted = Vec::new();
    for (id, video, floor) in videos {
        let available = budget + u64::from(floor);
        plan.video.insert(id, video.allocation(available, floor));
        let weight = video.full_bps.filter(|bps| *bps > 0).unwrap_or_else(|| {
            if video.requires_conversion {
                start_share
            } else {
                0
            }
        });
        if weight > 0 {
            let capacity = video.capacity().map(|cap| cap.saturating_sub(floor));
            weighted.push((id, video, u128::from(weight), capacity, floor));
        }
    }
    weighted.sort_by(|a, b| match (a.3, b.3) {
        (Some(a_cap), Some(b_cap)) => (u128::from(a_cap) * b.2).cmp(&(u128::from(b_cap) * a.2)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    });
    let mut remaining = u128::from(budget);
    let mut total: u128 = weighted.iter().map(|(_, _, weight, _, _)| weight).sum();
    let mut next = 0;
    while let Some((id, video, weight, Some(cap), floor)) = weighted.get(next) {
        if u128::from(*cap) * total > remaining * weight {
            break;
        }
        plan.video.insert(
            *id,
            video.allocation(budget + u64::from(*floor), floor.saturating_add(*cap)),
        );
        remaining -= u128::from(*cap);
        total -= weight;
        next += 1;
    }
    for (id, video, weight, _, floor) in weighted.into_iter().skip(next) {
        let grant = (remaining * weight / total).min(u128::from(u32::MAX)) as u32;
        plan.video.insert(
            id,
            video.allocation(budget + u64::from(floor), floor.saturating_add(grant)),
        );
    }
}

fn encoding_demand(full_bps: Option<u32>, grant: u32) -> EncodingDemand {
    match full_bps {
        Some(full) if full > 0 && grant == 0 => EncodingDemand::Paused,
        Some(full) if grant > 0 && grant < full => EncodingDemand::Limited(grant),
        _ => EncodingDemand::Original,
    }
}

#[cfg(test)]
mod tests {
    #[cfg(all(
        feature = "capture",
        any(target_os = "windows", target_os = "linux", target_os = "macos")
    ))]
    #[tokio::test]
    async fn lost_sources_stop_together_and_shutdown_joins_only_remaining_workers() -> anyhow::Result<()> {
        use tokio::sync::oneshot;
        for finish_first in [false, true] {
            let (mut driver, _events, _commands, _stop) = crate::peer::tests::driver();
            let mut gates = std::collections::HashMap::new();
            for _ in 0..2 {
                let id = uuid::Uuid::new_v4();
                let (started, stopping) = oneshot::channel();
                let (release, blocked) = std::sync::mpsc::channel();
                let (finished, completed) = oneshot::channel();
                let producer = crate::media::derived::tests::controlled_retirement(started, blocked, finished);
                driver.derived.insert(id, producer);
                gates.insert(id, (stopping, release, completed));
            }
            // Use the driver's traversal order, independent of the random map seed.
            let first = *driver.derived.keys().next().unwrap();
            let (stopping, release, mut completed) = gates.remove(&first).unwrap();
            let (other_stopping, other_release, other_completed) = gates.into_values().next().unwrap();
            let plans = Default::default();
            {
                let retiring = driver.reconcile_producers(&plans);
                tokio::pin!(retiring);
                assert!(futures_util::poll!(&mut retiring).is_pending());
                if finish_first {
                    stopping.await?;
                    release.send(())?;
                    (&mut completed).await?;
                    assert!(futures_util::poll!(&mut retiring).is_pending());
                }
                // The driver's stop select cancels the current turn here.
            }
            let retained = driver.derived.len();
            let notified = driver.derived.values()
                .all(|producer| producer.with_diagnostic_demands(|_| ()).is_none());
            let closing = driver.close();
            tokio::pin!(closing);
            assert!(futures_util::poll!(&mut closing).is_pending());
            if !finish_first { release.send(())?; }
            other_release.send(())?;
            closing.await?;
            other_stopping.await?;
            other_completed.await?;
            if !finish_first { completed.await?; }
            assert_eq!(retained, if finish_first { 1 } else { 2 });
            assert!(notified, "both workers must receive stop before the first join");
        }
        Ok(())
    }

    #[cfg(all(
        feature = "capture",
        any(target_os = "windows", target_os = "linux", target_os = "macos")
    ))]
    #[tokio::test]
    async fn cancelled_derived_retirement_keeps_the_worker_join_owned() -> anyhow::Result<()> {
        use tokio::sync::oneshot;
        let (mut driver, _events, _commands, _stop) = crate::peer::tests::driver();
        let id = uuid::Uuid::new_v4();
        let (started, stopping) = oneshot::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let (finished, mut completed) = oneshot::channel();
        driver.derived.insert(
            id,
            crate::media::derived::tests::controlled_retirement(started, blocked, finished),
        );
        {
            let retiring = driver.reconcile_encodings();
            tokio::pin!(retiring);
            tokio::select! {
                _ = stopping => {},
                _ = &mut retiring => anyhow::bail!("retirement returned before its worker"),
            }
            // Same work-future cancellation as the Driver's outer stop select.
        }
        let retained = driver.derived.contains_key(&id);
        let worker_pending = matches!(
            completed.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        let waited = {
            let closing = async {
                for (_, mut producer) in driver.derived.drain() {
                    producer.stop().await;
                }
            };
            tokio::pin!(closing);
            let waited = futures_util::poll!(&mut closing).is_pending();
            release.send(())?;
            if waited {
                closing.await;
            }
            waited
        };
        completed.await?;
        driver.bytes.close().await;
        driver.transport.close().await;
        anyhow::ensure!(
            retained && worker_pending && waited,
            "cancelled derived retirement lost its pending worker join"
        );
        Ok(())
    }

    use super::*;
    use crate::media::{
        clock::SourceTime,
        video::{Layers, Video},
    };
    use rtc_shared::time::SystemInstant;

    #[cfg(all(feature = "capture", any(windows, target_os = "linux", target_os = "macos")))]
    #[tokio::test]
    async fn a_limited_viewer_cannot_downgrade_the_shared_decoder_by_output_id() -> Result<()> {
        use crate::capture::VideoCodec;
        use crate::media::{derived::Producer, encodings::EncodingRequest, RtpCodecParameters};
        use crate::peer::tests::support::Fixture;
        use piik_core::wire::DegradationPreference::Balanced;

        let codec = VideoCodec::H264.matching_format();
        let mut f = Fixture::new(codec.clone()).await?;
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let q = Video::new(time.clone(), Default::default());
        let h = Video::new(time, Default::default());
        let layers = Layers::new(vec!["small".into(), "large".into()]);
        for (rid, video) in [("small", &q), ("large", &h)] {
            video.set_codec(codec.clone())?;
            layers.insert(rid.into(), video.clone());
        }
        let mut bytes = vec![1; 2_500_000];
        bytes[..5].copy_from_slice(&[0, 0, 0, 1, 0x65]);
        h.observe_initial_h264(&crate::EncodedFrame {
            bytes, presentation_time: epoch, keyframe: true, vp8: None,
        });
        assert!(!h.fits_receiver(false));
        let source = Source {
            id: Uuid::new_v4(), publication_id: f.publication.id, kind: MediaKind::Video,
            feed: SourceFeed::Video(q.clone()), layers: Some(layers),
            origin: SourceOrigin::Incoming {
                pair: Uuid::new_v4(), flow_id: Uuid::new_v4(), stream: "test".into(), reader: Uuid::new_v4(),
            },
        };
        f.driver.sources.insert(source.id, source.clone());
        let mut outputs = Vec::new();
        for _ in 0..2 {
            let flow = Uuid::new_v4();
            let pair = &f.driver.pairs[&f.sink];
            let output = Output::new(
                &pair.pc, &source, flow.to_string(), f.sink, (flow, MediaKind::Video),
                f.driver.events.clone(), pair.reports.clone(), false, false, false,
            ).await?;
            assert!(output.confirm(Some(vec![RtpCodecParameters {
                payload_type: 102, rtp_codec: codec.clone(),
            }]), None));
            outputs.push((output.id, flow));
            f.driver.pairs.get_mut(&f.sink).unwrap().outputs.insert((flow, MediaKind::Video), output);
        }
        outputs.sort_unstable();
        let mut plans: HashMap<_, _> = f.driver.pairs.keys().map(|id| (*id, BandwidthPlan::default())).collect();
        // Keep the producer unpolled. Inspect the actual requests delivered by the driver.
        f.driver.derived.insert(source.id, Producer::start(
            f.publication.id, source.id, q.clone(), source.layers.clone(),
            VideoCodec::H264, Balanced, f.driver.events.clone(),
        ));
        for old in [1, 0] {
            let (old_id, old_flow) = outputs[old];
            let (_, slow_flow) = outputs[1 - old];
            for (_, flow) in &outputs {
                f.driver.pairs[&f.sink].outputs[&(*flow, MediaKind::Video)]
                    .set_large_h264_capability(*flow == old_flow);
            }
            for (step, keep_old, keep_slow, high) in [
                ("old alone", true, false, true),
                ("slow joins", true, true, true),
                ("slow leaves", true, false, true),
                ("slow returns", true, true, true),
                ("h silent", true, true, false),
                ("h resumes", true, true, true),
                ("slow alone", false, true, true),
                ("old returns", true, true, true),
                ("empty", false, false, true),
            ] {
                q.set_test_rate_window(epoch, 125_000);
                h.set_test_rate_window(epoch, if high { 500_000 } else { 0 });
                let grants = &mut plans.get_mut(&f.sink).unwrap().video;
                grants.clear();
                for (flow, bps, active) in [(old_flow, 400_000, keep_old), (slow_flow, 200_000, keep_slow)] {
                    if active {
                        grants.insert(flow, VideoAllocation {
                            forwarding: EncodingDemand::Limited(bps), encoder_bps: bps,
                        });
                    }
                }
                f.driver.reconcile_producers(&plans).await;
                f.driver.derived[&source.id].with_diagnostic_demands(|next| {
                    assert_eq!(next.len(), usize::from(keep_old) + usize::from(keep_slow));
                    for d in next {
                        let bps: u32 = if d.output == old_id { 400_000 } else { 200_000 };
                        assert_eq!(d.encoding, EncodingRequest::Encode(VideoCodec::H264, bps.try_into().unwrap()));
                        let expected = if d.output == old_id && high { &h } else { &q };
                        assert!(d.source.as_ref().unwrap().same(expected), "{step}, old={old}");
                    }
                    let chosen = crate::media::derived::decoder_source(next, source.layers.as_ref());
                    if keep_old || keep_slow {
                        let expected = if keep_old && high { &h } else { &q };
                        assert!(chosen.as_ref().is_some_and(|v| v.same(expected)), "{step}, old={old}");
                    } else {
                        assert!(chosen.is_none());
                    }
                }).unwrap();
            }
        }
        // Lose the worker, not the source. The driver cannot drain its own queue this turn.
        crate::media::derived::tests::abort_worker(&f.driver.derived[&source.id]).await;
        let [direct, limited] = [outputs[0].1, outputs[1].1];
        let input = f.driver.pairs[&f.sink].outputs[&(direct, MediaKind::Video)]
            .video_input().unwrap().upgrade().unwrap();
        input.set_active(false);
        let grants = &mut plans.get_mut(&f.sink).unwrap().video;
        grants.insert(direct, VideoAllocation { forwarding: EncodingDemand::Original, encoder_bps: 0 });
        grants.insert(limited, VideoAllocation { forwarding: EncodingDemand::Limited(200_000), encoder_bps: 200_000 });
        let events = f.driver.events.clone();
        let reserved = events.try_reserve_many(events.capacity()).unwrap();
        assert_eq!(events.capacity(), 0);
        tokio::time::timeout(std::time::Duration::from_secs(2), f.driver.reconcile_producers(&plans)).await?;
        drop(reserved);
        let remaining = &f.driver.pairs[&f.sink].outputs;
        assert_eq!(remaining[&(direct, MediaKind::Video)].id, outputs[0].0);
        assert!(input.is_active() && !input.is_closed());
        assert!(!remaining.contains_key(&(limited, MediaKind::Video)));
        f.close().await;
        Ok(())
    }

    #[cfg(all(feature = "capture", any(windows, target_os = "linux", target_os = "macos")))]
    #[tokio::test]
    async fn driver_coalesces_refreshes_and_identifies_the_upstream_already_requested() -> anyhow::Result<()> {
        use crate::{capture::VideoCodec, media::derived::Producer};
        use piik_core::wire::DegradationPreference;
        let (mut driver, _events, _commands, _stop) = crate::peer::tests::driver();
        let now = Instant::now();
        let source = Video::new(SourceTime::local(now, SystemInstant::now(now)), Default::default());
        source.set_codec(RtpCodec::h264([0x42, 0xe0, 0x1f]))?;
        let id = Uuid::new_v4();
        let publication_id = Uuid::new_v4();
        let mut producer = Producer::start(
            publication_id, id, source.clone(), None, VideoCodec::H264, DegradationPreference::Balanced, driver.events.clone(),
        );
        let mut ticks = producer.observe_refresh();
        driver.derived.insert(id, producer);
        driver.sources.insert(id, Source {
            id, publication_id, kind: MediaKind::Video, layers: None,
            feed: SourceFeed::Video(source.clone()),
            origin: SourceOrigin::Incoming {
                pair: Uuid::new_v4(), flow_id: Uuid::new_v4(), stream: "incoming".into(), reader: Uuid::new_v4(),
            },
        });
        let reader = source.subscribe();
        let requests = source.requests();
        let before = *requests.borrow();
        driver.request_pending_keyframes();
        assert_eq!(*requests.borrow(), before + 1);
        reader.close();
        driver.request_pending_keyframes();
        let batch = ticks.try_recv()?;
        assert_eq!(batch.len(), 1);
        assert!(batch[0].points_to(&source));
        assert!(ticks.try_recv().is_err());
        driver.sources.get_mut(&id).unwrap().origin = SourceOrigin::Local;
        driver.request_pending_keyframes();
        assert!(ticks.try_recv()?.is_empty());
        assert_eq!(*requests.borrow(), before + 1);
        driver.close().await?;
        Ok(())
    }

    #[test]
    fn a_window_is_vouched_for_only_where_every_reading_in_it_agreed() {
        let copy = (Uuid::from_u128(1), Uuid::from_u128(2));
        let reading = |limited| BTreeMap::from([(copy, limited)]);
        let window = |from, to| Some(Window { from, to, limited: true });
        let mut readings = LimitedReadings::default();
        // A copy first read at a report has covered no time yet.
        assert_eq!(readings.window(1_000, reading(Some(true)))[&copy], window(1_000, 1_000));
        readings.read(1_400, &reading(Some(true)));
        assert_eq!(readings.window(2_000, reading(Some(true)))[&copy], window(1_000, 2_000));
        // One estimate that carried the copy, or one reading that could not tell, and the window says nothing.
        readings.read(2_300, &reading(Some(false)));
        assert_eq!(readings.window(3_000, reading(Some(true)))[&copy], None);
        readings.read(3_500, &reading(None));
        assert_eq!(readings.window(4_000, reading(Some(true)))[&copy], None);
        assert_eq!(readings.window(5_000, reading(Some(true)))[&copy], window(4_000, 5_000));
        // A copy no longer sent takes its readings with it.
        assert!(readings.window(6_000, BTreeMap::new()).is_empty());
        assert_eq!(readings.window(7_000, reading(Some(true)))[&copy], window(7_000, 7_000));
    }

    #[test]
    fn missed_report_breaks_coverage_without_withdrawing_a_report() {
        let key = (Uuid::from_u128(1), Uuid::from_u128(2));
        let mut readings = LimitedReadings::default();
        let mut copies = LimitedCopies::default();
        let mut report = |now, limited, missed| {
            copies.observe(&readings.report_window(now, BTreeMap::from([(key, Some(limited))]), missed))
        };
        assert!(report(10, true, false).is_empty());
        // While the driver was stalled the watch could coalesce clear -> limited.
        assert!(report(8_050, true, true).is_empty());
        for tick in 9..14 {
            assert!(report(tick * 1000 + 50, true, false).is_empty());
        }
        assert_eq!(report(14_050, true, false).len(), 1);
        assert!(report(25_100, false, true).is_empty());
        assert_eq!(report(26_100, false, false).len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn optional_original_picture_and_sound_wait_then_admit_without_replacing_selected() -> Result<()> {
        use anyhow::ensure;
        use crate::peer::tests::support::{Fixture, vp8};

        let mut f = Fixture::new(vp8()).await?;
        let result = async {
            let sink = f.sink;
            f.publication.video_settings = None;
            let mut optional = f.publication.clone();
            optional.id = Uuid::new_v4();
            optional.session_id = Uuid::new_v4();
            optional.user_id = Uuid::new_v4();
            let input = f.plans[1].incoming[0].id;
            f.plans[1].incoming[0].publication_id = optional.id;
            let plan = f.plans.iter_mut().find(|pair| pair.id == sink).unwrap();
            let selected = plan.outgoing[0].id;
            let mut trial = plan.outgoing.remove(1);
            trial.id = Uuid::new_v4();
            trial.publication_id = optional.id;
            trial.input_flow_id = Some(input);
            let trial_id = trial.id;
            let publications = vec![f.publication.clone(), optional.clone()];
            f.driver.update(f.plans.clone(), publications.clone(), vec![], vec![]).await;
            // This is the existing allocator feedback seam. Actual RTCs retain their
            // own estimators; these observations are not measured physical link rates.
            let (feedback, observation) = watch::channel(transport::Estimate::Feedback(180_000.0));
            f.driver.pairs.get_mut(&sink).unwrap().bandwidth = observation;
            f.until(|f| f.frame >= 120 && [MediaKind::Video, MediaKind::Audio].iter().all(|kind| {
                f.driver.pairs[&sink].outputs.get(&(selected, *kind))
                    .is_some_and(|output| f.observed(&output.stream, *kind).is_some())
            })).await?;
            // These packetized inputs exercise admission at the original video floor.
            #[cfg(all(feature = "capture", target_os = "windows"))]
            {
                f.until(|f| f.driver.derived.len() == 2).await?;
                for (_, mut producer) in f.driver.derived.drain() {
                    producer.stop().await;
                }
            }
            let selected_video = f.output(selected, MediaKind::Video);
            let selected_audio = f.output(selected, MediaKind::Audio);
            let before_video = f.observed(&selected_video.1, MediaKind::Video).unwrap();
            let before_audio = f.observed(&selected_audio.1, MediaKind::Audio).unwrap();
            f.driver.bandwidth_plans(Instant::now());
            let before_demand = *f.driver.pairs[&sink].demand.borrow();
            ensure!(before_demand.minimum_bps > 80_000 && before_demand.minimum_bps < 180_000,
                "fixture selected original cost is outside the controlled range: {before_demand:?}");

            let arrival = Instant::now();
            f.plans.iter_mut().find(|pair| pair.id == sink).unwrap().outgoing.push(trial);
            f.driver.update(f.plans.clone(), publications.clone(), vec![], vec![]).await;
            let start = f.frame;
            f.until(|f| f.frame >= start + 30).await?;
            let budgets = f.driver.bandwidth_plans(Instant::now());
            let waiting = &budgets[&sink];
            ensure!(waiting.waiting.contains(&trial_id) && !waiting.rejected.contains(&trial_id),
                "unstarted optional flow must wait for capacity");
            ensure!([MediaKind::Video, MediaKind::Audio].iter().all(|kind|
                !f.driver.pairs[&sink].outputs.contains_key(&(trial_id, *kind))),
                "optional picture and audio must not start separately");
            ensure!(f.output(selected, MediaKind::Video) == selected_video && f.output(selected, MediaKind::Audio) == selected_audio);
            let waiting_video = f.observed(&selected_video.1, MediaKind::Video).unwrap();
            let waiting_audio = f.observed(&selected_audio.1, MediaKind::Audio).unwrap();
            ensure!(waiting_video.0 == before_video.0 && waiting_video.1 == before_video.1
                && waiting_video.2.wrapping_sub(before_video.2) > 0);
            ensure!(waiting_audio.0 == before_audio.0 && waiting_audio.1 == before_audio.1
                && waiting_audio.2.wrapping_sub(before_audio.2) > 0);
            let waiting_demand = *f.driver.pairs[&sink].demand.borrow();
            let desired = waiting_demand.desired.as_u64();
            ensure!(desired > 180_000 && desired < 400_000,
                "known optional cost must reach SDK desired: {waiting_demand:?}");
            ensure!(waiting_demand.minimum_bps < 180_000,
                "unselected optional flow must not become the selected minimum");
            let raised = Instant::now();
            feedback.send(transport::Estimate::Feedback(400_000.0))?;
            f.driver.refresh_outputs().await;
            f.until(|f| [MediaKind::Video, MediaKind::Audio].iter().all(|kind| {
                f.driver.pairs[&sink].outputs.get(&(trial_id, *kind))
                    .is_some_and(|output| f.observed(&output.stream, *kind).is_some())
            })).await?;
            let admitted = Instant::now();
            let trial_video = f.output(trial_id, MediaKind::Video);
            let trial_audio = f.output(trial_id, MediaKind::Audio);
            ensure!(trial_video.1 == trial_audio.1, "optional companions must retain one flow stream");
            let progress_start = f.frame;
            let admitted_video = f.observed(&trial_video.1, MediaKind::Video).unwrap();
            let admitted_audio = f.observed(&trial_audio.1, MediaKind::Audio).unwrap();
            f.until(|f| f.frame >= progress_start + 30).await?;
            ensure!(f.output(selected, MediaKind::Video) == selected_video && f.output(selected, MediaKind::Audio) == selected_audio);
            let active_video = f.observed(&selected_video.1, MediaKind::Video).unwrap();
            let active_audio = f.observed(&selected_audio.1, MediaKind::Audio).unwrap();
            ensure!(active_video.2.wrapping_sub(waiting_video.2) > 0 && active_audio.2.wrapping_sub(waiting_audio.2) > 0);
            ensure!(f.observed(&trial_video.1, MediaKind::Video).unwrap().2.wrapping_sub(admitted_video.2) > 0);
            ensure!(f.observed(&trial_audio.1, MediaKind::Audio).unwrap().2.wrapping_sub(admitted_audio.2) > 0);
            let admitted_demand = *f.driver.pairs[&sink].demand.borrow();

            f.plans.iter_mut().find(|pair| pair.id == sink).unwrap().outgoing.retain(|flow| flow.id != trial_id);
            f.driver.update(f.plans.clone(), publications, vec![], vec![]).await;
            let release_start = f.frame;
            f.until(|f| f.frame >= release_start + 20).await?;
            ensure!([MediaKind::Video, MediaKind::Audio].iter().all(|kind|
                !f.driver.pairs[&sink].outputs.contains_key(&(trial_id, *kind))));
            ensure!(f.output(selected, MediaKind::Video) == selected_video && f.output(selected, MediaKind::Audio) == selected_audio);
            ensure!(f.observed(&selected_video.1, MediaKind::Video).unwrap().2.wrapping_sub(active_video.2) > 0);
            ensure!(f.observed(&selected_audio.1, MediaKind::Audio).unwrap().2.wrapping_sub(active_audio.2) > 0);
            f.driver.bandwidth_plans(Instant::now());
            let retired_demand = *f.driver.pairs[&sink].demand.borrow();
            ensure!(retired_demand.desired.as_u64() < 180_000);
            ensure!(!f.reported.iter().any(|command| matches!(command,
                Command::FlowState { flow_id, state: FlowState::Failed, .. } if *flow_id == selected)),
                "optional admission retired selected media");
            println!("NATIVE_ADMISSION before={before_demand:?} waiting={waiting_demand:?} admitted={admitted_demand:?} retired={retired_demand:?} wait_ms={} admitted_after_raise_ms={} selected_output_ids_retained=true picture_audio_progress=true trial_output_removed=true",
                raised.duration_since(arrival).as_millis(), admitted.duration_since(raised).as_millis());
            Ok::<_,anyhow::Error>(())
        }.await;
        f.close().await;
        result
    }

    #[tokio::test]
    async fn late_viewer_bootstraps_known_layers_before_feedback_then_keeps_its_floor() -> Result<()>
    {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let low = Video::new(time.clone(), Arc::new(Notify::new()));
        let high = Video::new(time, Arc::new(Notify::new()));
        let frame = |bytes, millis| crate::EncodedFrame {
            vp8: None,
            bytes: vec![1; bytes],
            presentation_time: epoch + Duration::from_millis(millis),
            keyframe: true,
        };
        low.write(frame(128_000, 0));
        high.write(frame(512_000, 0));
        let now = epoch + Duration::from_secs(2);
        let floor = low.bitrate(now).unwrap() as u32;
        assert!(floor > 300_000);
        let full = high.bitrate(now).unwrap() as u32;
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("q".into(), low.clone());
        layers.insert("h".into(), high.clone());
        let layers = crate::media::video::Supply(layers.snapshot());
        assert_eq!(layers.floor(now), Some(u64::from(floor)));
        let mut requests = [request(1, true, Some(0), Some((full, true)))];
        requests[0].video.as_mut().unwrap().floor_bps = Some(floor);
        let input = low.subscribe();
        let key = Uuid::from_u128(1);

        // Feedback below every layer keeps the cheapest one rather than pausing.
        let startup_number = allocate(Some(300_000), &requests);
        assert_eq!(
            startup_number.video[&key].forwarding,
            EncodingDemand::Limited(floor)
        );
        layers.select(&input, startup_number.video[&key].forwarding, now)?;
        assert!(low.needed() && !high.needed());

        let mut presentation = allocate(Some(100_000), &requests);
        presentation.present_original(key);
        assert_eq!(presentation.video[&key].forwarding, EncodingDemand::Original);
        assert!(!presentation.limited.contains_key(&key));
        let startup = allocate(None, &requests);
        layers.select(&input, startup.video[&key].forwarding, now)?;
        high.write(frame(64, 2100));
        let received = tokio::time::timeout(Duration::from_millis(100), input.recv()).await?;
        assert_eq!(
            received.unwrap().presentation_time,
            epoch + Duration::from_millis(2100)
        );

        // Real feedback constrains this same Output to its floor after bootstrap.
        let constrained = allocate(Some(100_000), &requests);
        layers.select(&input, constrained.video[&key].forwarding, now)?;
        assert!(low.needed() && !high.needed());
        let restored = allocate(Some(u64::from(full)), &requests);
        layers.select(&input, restored.video[&key].forwarding, now)?;
        high.write(frame(64, 2200));
        assert!(
            tokio::time::timeout(Duration::from_millis(100), input.recv())
                .await?
                .is_some()
        );

        Ok(())
    }

    #[cfg(all(feature = "capture", target_os = "windows"))]
    #[tokio::test]
    async fn capture_driver_submits_and_removes_a_receiver_format() -> Result<()> {
        use crate::capture::VideoCodec;
        use crate::media::encodings::EncodingRequest;
        use crate::peer::tests::support::{endpoint, Fixture, h264};
        let mut f = Fixture::new(h264()).await?;
        let receiver = transport::Runtime::ipv4_loopback().with_codecs(crate::media::h264_codecs().clone());
        let (remote, _events) = endpoint(&receiver, Uuid::new_v4()).await?;
        let result = async {
            let scope = CaptureScope { room_id: f.publication.room_id.clone(), publication_id: f.publication.id, binding_id: Uuid::new_v4() };
            let _retained = f.driver.selected_fixture(scope.clone(), CaptureLifetime::PageControl, crate::capture::VideoCodecMode::Auto)?;
            let capture = f.driver.local_producers.values().find(|p| p.scope.publication_id == scope.publication_id)
                .unwrap().producer.capture().unwrap();
            let source = capture.producer.source.borrow().clone().unwrap();
            let requests = capture.producer.observe_demands();
            assert_eq!(source.codec().mime_type, "video/VP8");
            assert_eq!(capture.producer.control.encoding.borrow().unwrap().1, crate::capture::VideoCodecMode::Auto);
            f.driver.publications.get_mut(&scope.publication_id).unwrap().session_id = f.driver.session;
            f.driver.source_ready(SourceReady { source: source.clone(), media: InitialMedia::AttachedVideo }).await;
            assert!(f.driver.sources.contains_key(&source.id));
            let pair = f.driver.pairs.get_mut(&f.sink).unwrap();
            pair.plan.outgoing.retain(|flow| flow.selected);
            let flow = &mut pair.plan.outgoing[0];
            flow.input_flow_id = None;
            let key = (flow.id, MediaKind::Video);
            pair.bandwidth = watch::channel(transport::Estimate::Feedback(500_000.0)).1;
            let out = Output::new(&pair.pc, &source, "receiver-format".into(), f.sink, key,
                f.driver.events.clone(), pair.reports.clone(), false, false, false).await?;
            let id = out.id;
            let offer = pair.pc.offer().await?.context("missing output offer")?;
            let answer = remote.accept(offer.kind, offer.sdp.unwrap()).await?.context("missing H264 answer")?;
            pair.pc.accept(answer.kind, answer.sdp.unwrap()).await?;
            pair.outputs.insert(key, out);
            pair.confirm_outputs(Some(HashSet::from([id])), |_| Some(source.clone())).await?;
            assert!(pair.stable_outputs.as_ref().unwrap().contains(&id));
            let codecs = pair.outputs[&key].codecs();
            assert!(!codecs.is_empty() && codecs.iter().all(|p| p.rtp_codec.mime_type == "video/H264"));
            let plan = f.driver.bandwidth_plans(Instant::now());
            let granted = plan[&f.sink].video[&key.0].encoder_bps;
            let granted = std::num::NonZeroU32::new(granted).expect("positive receiver grant");
            f.driver.reconcile_producers(&plan).await;
            assert_eq!(requests.borrow().len(), 1);
            assert_eq!(requests.borrow()[0].encoding, EncodingRequest::Encode(VideoCodec::H264, granted));
            let pair = f.driver.pairs.get_mut(&f.sink).unwrap();
            let removed = pair.outputs.remove(&key).unwrap();
            removed.close(&pair.pc).await;
            let plan = f.driver.bandwidth_plans(Instant::now());
            f.driver.reconcile_producers(&plan).await;
            assert!(requests.borrow().is_empty());
            Ok::<(),anyhow::Error>(())
        }.await;
        remote.close().await?;
        receiver.close().await;
        f.close().await;
        result
    }

    #[tokio::test]
    async fn a_later_simulcast_layer_can_use_its_own_negotiated_h264_profile() -> Result<()> {
        use crate::media::{RtpCodec, RtpCodecParameters};
        let parameters = |payload_type, profile| RtpCodecParameters {
            payload_type, rtp_codec: RtpCodec::h264(profile),
        };
        let constrained = parameters(108, [0x42, 0xe0, 0x1f]);
        let baseline = parameters(127, [0x42, 0x00, 0x1f]);
        let low = RtpCodec::h264([0x42, 0xc0, 0x0d]);
        let high = RtpCodec::h264([0x42, 0x00, 0x1e]);
        let f = crate::peer::tests::support::Fixture::new(low.clone()).await?;
        let now = Instant::now();
        let time = SourceTime::local(now, SystemInstant::now(now));
        let q = Video::new(time.clone(), Default::default());
        q.set_codec(low)?;
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("q".into(), q.clone());
        let source = Source {
            id: Uuid::new_v4(), publication_id: f.publication.id, kind: MediaKind::Video,
            feed: SourceFeed::Video(q.clone()), layers: Some(layers.clone()),
            origin: SourceOrigin::Incoming {
                pair: Uuid::new_v4(), flow_id: Uuid::new_v4(), stream: "fixture".into(), reader: Uuid::new_v4(),
            },
        };
        let pair = &f.driver.pairs[&f.sink];
        let output = Output::new(
            &pair.pc, &source, "layers".into(), f.sink, (Uuid::new_v4(), MediaKind::Video),
            f.driver.events.clone(), pair.reports.clone(), false, false, false,
        ).await?;
        assert!(output.confirm(Some(vec![baseline, constrained.clone()]), None));
        let h = Video::new(time, Default::default());
        h.set_codec(high)?;
        layers.insert("h".into(), h.clone());
        assert!(output.can_forward_video(&q));
        assert!(output.can_forward_video(&h));
        assert!(!output.can_forward(&RtpCodec::h264([0x64, 0x00, 0x1f])));

        assert!(output.confirm(Some(vec![constrained]), None));
        assert!(output.can_forward_video(&q));
        assert!(!output.can_forward_video(&h));
        output.close(&pair.pc).await;
        f.close().await;
        Ok(())
    }

    fn fixture_snapshot(f: &crate::peer::tests::support::Fixture) -> Snapshot {
        use piik_core::wire::{ChannelInfo, HostingMode, RoomCreationPolicy};
        Snapshot {
            recipient_owners: Default::default(),
            linked_outputs: Default::default(),
            linked_forwarding: None,
            watch_activities: vec![], watch_subscriptions: vec![], watch_bytes: vec![], files: vec![],
            users: vec![], sessions: vec![], voice: vec![], subscriptions: vec![], ice_servers: vec![],
            publications: vec![f.publication.clone()],
            pairs: f.plans.clone(),
            invitation_origin: None, invitation_status: None,
            channel: ChannelInfo {
                room_invite_codes: true,
                conversation_fanout: false,
                hosting_mode_change: None,
                hosting_mode: HostingMode::Lightweight, room_creation_policy: RoomCreationPolicy::Ordinary,
                ask_unnamed_member_name: false, managed_room_ids: vec![], can: vec![], removable_rooms: vec![],
                removable_room_count: None,
                user_count: 0, directory_version: 0, history_window: 0, id: Uuid::new_v4(), name: "fixture".into(),
                icon: String::new(), owner_id: None, rooms: vec![],
            },
        }
    }

    #[tokio::test]
    async fn local_delivery_retires_only_its_own_limit_before_resync() -> Result<()> {
        use crate::peer::tests::support::{Fixture, vp8};
        let mut f = Fixture::new(vp8()).await?;
        let pair = f.sink;
        let mut state = fixture_snapshot(&f);
        let mut sibling = f.publication.clone();
        sibling.id = Uuid::new_v4();
        sibling.session_id = f.driver.session;
        let outputs = &mut state.pairs.iter_mut().find(|p| p.id == pair).unwrap().outgoing;
        let a = outputs.iter().find(|flow| flow.selected).unwrap().id;
        let b = Uuid::new_v4();
        outputs.push(FlowBinding { id: b, publication_id: sibling.id, input_flow_id: None, selected: true, presentation: false });
        state.publications.push(sibling);
        let (authority, snapshot) = watch::channel(Some(state.clone()));
        f.driver.snapshot = snapshot;
        let apply = async |driver: &mut Driver, state: &Snapshot| {
            authority.send_replace(Some(state.clone()));
            driver.update(state.pairs.clone(), state.publications.clone(), vec![], vec![]).await;
        };
        apply(&mut f.driver, &state).await;
        let mut plans = f.driver.bandwidth_plans(Instant::now());
        plans.get_mut(&pair).unwrap().limited = [(a, true), (b, true)].into();
        let both = f.driver.screen_copy_limits(&plans);
        assert_eq!(both, BTreeMap::from([((pair, a), Some(true)), ((pair, b), Some(true))]));
        for presentation in [false, true] {
            // The same pair carries two publications. Only A becomes local between reports.
            let windows = [a, b].map(|flow| ((pair, flow), Some(Window { from: 0, to: 6_000, limited: true }))).into();
            let _ = f.driver.limited_copies.observe(&windows);
            assert!(f.driver.limited_copies.reported(pair, a));
            #[cfg(feature = "capture")]
            let encoder = {
                use crate::capture::{LimitationDurations, LimitationObservation, LimitationReading};
                let epoch = Instant::now();
                let video = Video::new(SourceTime::local(epoch, SystemInstant::now(epoch)), Default::default());
                move |previous, bandwidth| EncoderReading::following(previous, video.clone(), LimitationReading {
                    encoder: 1, observation: LimitationObservation {
                        durations: LimitationDurations { bandwidth, ..Default::default() }, processing_since: None,
                    },
                }, Some(true))
            };
            #[cfg(feature = "capture")]
            for flow in [a, b] {
                f.driver.limited_readings.1.insert((pair, flow), encoder(None, 0));
            }
            let mut local = state.clone();
            if presentation {
                local.pairs.iter_mut().find(|p| p.id == pair).unwrap().outgoing.iter_mut()
                    .find(|flow| flow.id == a).unwrap().presentation = true;
            } else {
                local.linked_outputs.local_media.insert(a);
            }
            apply(&mut f.driver, &local).await;
            assert_eq!(f.driver.screen_copy_limits(&plans), BTreeMap::from([((pair, b), Some(true))]));
            assert!(!f.driver.limited_readings.0.contains_key(&(pair, a)));
            assert!(f.driver.limited_readings.0.contains_key(&(pair, b)));
            authority.send_replace(None);
            assert_eq!(f.driver.screen_copy_limits(&plans), BTreeMap::from([((pair, b), Some(true))]));
            apply(&mut f.driver, &state).await;
            f.driver.resync().await;
            let mut reports = BTreeMap::new();
            while let Ok(event) = f.commands.try_recv() {
                if let NativeEvent::Command(Command::FlowState { pair_id, flow_id, state }) = event {
                    if matches!(state, FlowState::Limited | FlowState::Clear) {
                        reports.insert((pair_id, flow_id), state);
                    }
                }
            }
            assert_eq!(reports, BTreeMap::from([((pair, a), FlowState::Clear), ((pair, b), FlowState::Limited)]));
            let readings = &mut f.driver.limited_readings;
            let first = readings.window(8_000, both.clone());
            assert_eq!(first[&(pair, a)], None);
            assert_eq!(readings.window(9_000, both.clone())[&(pair, a)], Some(Window { from: 8_000, to: 9_000, limited: true }));
            #[cfg(feature = "capture")]
            {
                assert_eq!(encoder(readings.1.remove(&(pair, a)), 8_000).window, None);
                assert_eq!(encoder(readings.1.remove(&(pair, b)), 8_000).window, Some(Window { from: 0, to: 8_000, limited: true }));
            }
        }
        f.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn linked_candidate_waits_for_its_assigned_input_to_supply_the_copy_cost() -> Result<()> {
        let mut f = crate::peer::tests::support::Fixture::new(crate::peer::tests::support::vp8()).await?;
        let snapshot = fixture_snapshot(&f);
        let (owner, snapshot) = watch::channel(Some(snapshot));
        f.driver.snapshot = snapshot;
        // The downstream copy can depend on the pending parent before the branch switches.
        let outputs = &f.plans.iter().find(|p| p.id == f.sink).unwrap().outgoing;
        let epoch = f.epoch;
        let publication = f.publication.id;
        let video_source = |upstream, input| -> Result<Source> {
            let source_id = Uuid::new_v4();
            let video = Video::new(SourceTime::local(epoch, SystemInstant::now(epoch)), Arc::new(Notify::new()));
            video.set_codec(crate::peer::tests::support::vp8())?;
            Ok(Source {
                id: source_id, publication_id: publication,
                origin: SourceOrigin::Incoming { pair: upstream, flow_id: input, stream: "fixture".into(), reader: Uuid::new_v4() },
                kind: MediaKind::Video, feed: SourceFeed::Video(video), layers: None,
            })
        };
        let selected = outputs.iter().find(|flow| flow.selected).unwrap();
        let trial = outputs.iter().find(|flow| !flow.selected).unwrap();
        let parent = |input| f.plans.iter().find(|p| p.incoming.iter().any(|flow| flow.id == input)).unwrap().id;
        for (flow, check_id) in [selected, trial].into_iter().flat_map(|flow| [(flow, None), (flow, Some(Uuid::new_v4()))]) {
            let input = flow.input_flow_id.unwrap();
            let upstream = parent(input);
            // Another input for the same publication must not supply this copy's cost.
            let other = if flow.selected { trial } else { selected }.input_flow_id.unwrap();
            let sibling = video_source(parent(other), other)?;
            let sibling_id = sibling.id;
            f.driver.sources.insert(sibling_id, sibling);
            let (result, _reply) = oneshot::channel();
            f.driver.screen_copy = Some(ScreenCopyCheck {
                pending: ScreenCheck::Candidate(PendingScreenCopy {
                    pair_id: f.sink, flow_id: flow.id, publication_id: flow.publication_id,
                    previous_flow_id: None, check_id,
                }),
                result, reference: None, sample_by: None,
            });
            assert_eq!(f.driver.check_screen_copy().await, None);
            let source = video_source(upstream, input)?;
            let source_id = source.id;
            let feed = source.video().unwrap().clone();
            f.driver.sources.insert(source_id, source);
            let configured = u64::from(f.publication.video_settings.unwrap().ceiling.max_bitrate);
            if !flow.selected && check_id.is_some() {
                // A receiver with no decoded picture should not wait for the trial window.
                let peer = f.driver.pairs[&f.sink].plan.peer_id;
                owner.send_modify(|state| state.as_mut().unwrap().publications[0].audience.push(
                    piik_core::wire::PublicationAudience {
                        session_id: peer, helper_session_id: None, controlling: false,
                        state: piik_core::wire::AudienceState::Preparing, waiting_reason: None,
                    }));
                assert_eq!(f.driver.check_screen_copy().await, Some(ScreenAnswer::NeedsReference(configured)));
                assert!(f.driver.screen_copy.as_ref().unwrap().sample_by.is_none());
                owner.send_modify(|state| state.as_mut().unwrap().publications[0].audience.clear());
                tokio::time::pause();
                assert_eq!(f.driver.check_screen_copy().await, None);
                let deadline = f.driver.screen_copy.as_ref().unwrap().sample_by.unwrap();
                let last_ms = Duration::from_millis(1);
                tokio::time::advance(crate::media::RATE_WINDOW - last_ms).await;
                assert_eq!(f.driver.check_screen_copy().await, None);
                assert_eq!(f.driver.screen_copy.as_ref().unwrap().sample_by, Some(deadline));
                feed.set_test_rate_window(Instant::now(), 75_000);
                assert_eq!(f.driver.check_screen_copy().await, Some(ScreenAnswer::NeedsReference(600_000)));
                f.driver.sources.insert(source_id, Source {
                    id: source_id,
                    ..video_source(upstream, input)?
                });
                // A replacement or incomplete layer cannot extend the same check forever.
                tokio::time::advance(last_ms).await;
                assert_eq!(f.driver.check_screen_copy().await, Some(ScreenAnswer::NeedsReference(configured)));
                tokio::time::resume();
            }
            assert_eq!(f.driver.check_screen_copy().await, Some(if check_id.is_some() { ScreenAnswer::NeedsReference(configured) } else { ScreenAnswer::Unavailable }));
            f.driver.sources.remove(&source_id);
            let inputs = std::mem::take(&mut f.driver.pairs.get_mut(&upstream).unwrap().plan.incoming);
            assert_eq!(f.driver.check_screen_copy().await, Some(ScreenAnswer::Unavailable));
            f.driver.pairs.get_mut(&upstream).unwrap().plan.incoming = inputs;
            f.driver.sources.remove(&sibling_id);
        }
        f.close().await;
        Ok(())
    }

    #[cfg(feature = "capture")]
    #[test]
    fn a_pause_between_reports_discards_only_the_paused_copy_encoder_window() {
        use crate::capture::{LimitationDurations, LimitationObservation, LimitationReading};
        let epoch = Instant::now();
        let video = Video::new(SourceTime::local(epoch, SystemInstant::now(epoch)), Arc::new(Notify::new()));
        let record = |bandwidth| LimitationReading {
            encoder: 1,
            observation: LimitationObservation {
                durations: LimitationDurations { bandwidth, ..Default::default() },
                processing_since: None,
            },
        };
        let paused = (Uuid::from_u128(1), Uuid::from_u128(2));
        let live = (Uuid::from_u128(3), Uuid::from_u128(4));
        let mut readings = LimitedReadings::default();
        let both = BTreeMap::from([(paused, None), (live, None)]);
        readings.read(0, &both);
        for key in [paused, live] {
            let first = EncoderReading::following(None, video.clone(), record(0), Some(true));
            readings.1.insert(key, EncoderReading::following(Some(first), video.clone(), record(6_000), Some(true)));
        }
        // The publication resumed before the next report. Its encoder has not ticked again.
        readings.read(6_100, &BTreeMap::from([(live, None)]));
        readings.read(6_200, &both);
        let mut resume = |key| EncoderReading::following(readings.1.remove(&key), video.clone(), record(6_000), Some(true));
        assert_eq!(resume(live).window, Some(Window { from: 0, to: 6_000, limited: true }));
        let fresh = resume(paused);
        assert_eq!(fresh.window, None);
        assert_eq!(EncoderReading::following(Some(fresh), video, record(7_000), Some(true)).window,
            Some(Window { from: 6_000, to: 7_000, limited: true }));
    }

    #[cfg(feature = "capture")]
    #[test]
    fn encoder_window_is_the_time_one_encoder_counted_under_one_reason_and_one_grant() {
        use crate::capture::{LimitationDurations, LimitationObservation, LimitationReading};
        let epoch = Instant::now();
        let video = Video::new(SourceTime::local(epoch, SystemInstant::now(epoch)), Arc::new(Notify::new()));
        let other = Video::new(SourceTime::local(epoch, SystemInstant::now(epoch)), Arc::new(Notify::new()));
        let record = |encoder, none, bandwidth, cpu| LimitationReading {
            encoder,
            observation: LimitationObservation {
                durations: LimitationDurations { none, bandwidth, cpu },
                processing_since: None,
            },
        };
        let read = |video: &Video, encoder, none, bandwidth, cpu, held| EncoderReading {
            video: video.clone(), record: record(encoder, none, bandwidth, cpu), held, window: None,
        };
        // The record has counted 1.5 s.
        let first = read(&video, 1, 1_000, 500, 0, Some(true));
        let window = |next: EncoderReading| next.window_from(&first).map(|window| (window.from, window.to, window.limited));
        // Bandwidth through the whole window under the ceiling is limited; at the ceiling it is the sharer's setting.
        assert_eq!(window(read(&video, 1, 1_000, 2_500, 0, Some(true))), Some((1_500, 3_500, true)));
        let at_ceiling = read(&video, 1, 1_000, 500, 0, Some(false));
        assert!(!read(&video, 1, 1_000, 2_500, 0, Some(false)).window_from(&at_ceiling).unwrap().limited);
        // The window is what the record counted, whenever it is read: a millisecond of it, or eight seconds.
        assert_eq!(window(read(&video, 1, 1_000, 501, 0, Some(true))), Some((1_500, 1_501, true)));
        assert_eq!(window(read(&video, 1, 1_000, 8_500, 0, Some(true))), Some((1_500, 9_500, true)));
        // No bandwidth in the window is clear, whatever the grant, also where the encoder's own load held it.
        assert_eq!(window(read(&video, 1, 3_000, 500, 0, None)), Some((1_500, 3_500, false)));
        assert_eq!(window(read(&video, 1, 1_000, 500, 2_000, Some(true))), Some((1_500, 3_500, false)));
        // Mixed reasons, a grant that crossed the ceiling or is not measured, and no counted time tell nothing.
        assert_eq!(window(read(&video, 1, 1_100, 2_400, 0, Some(true))), None);
        assert_eq!(window(read(&video, 1, 2_000, 500, 1_000, Some(true))), None);
        assert_eq!(window(read(&video, 1, 1_000, 2_500, 0, Some(false))), None);
        assert_eq!(window(read(&video, 1, 1_000, 2_500, 0, None)), None);
        assert_eq!(window(read(&video, 1, 1_000, 500, 0, Some(true))), None);
        // Another encoding's record, a later child's that has caught up, and one that went back are not
        // subtracted from this one.
        assert_eq!(window(read(&other, 1, 1_000, 2_500, 0, Some(true))), None);
        assert_eq!(window(read(&video, 2, 1_000, 2_500, 0, Some(true))), None);
        assert_eq!(window(read(&video, 1, 0, 600, 0, Some(true))), None);
        // The same record read again is the same reading: it closes no other window, whatever the grant is
        // by then, and the next window is from it.
        let limited = Some(Window { from: 1_500, to: 3_500, limited: true });
        let second = EncoderReading::following(Some(first), video.clone(), record(1, 1_000, 2_500, 0), Some(true));
        assert_eq!(second.window, limited);
        let again = EncoderReading::following(Some(second), video.clone(), record(1, 1_000, 2_500, 0), Some(false));
        assert_eq!((again.window, again.held), (limited, Some(true)));
        let third = EncoderReading::following(Some(again), video.clone(), record(1, 1_000, 4_500, 0), Some(true));
        assert_eq!(third.window, Some(Window { from: 3_500, to: 5_500, limited: true }));
    }

    #[tokio::test]
    async fn sdk_minimum_tracks_selected_original_supply_and_its_lifecycle() -> Result<()> {
        // The actual Driver advertises original supply, independently of the
        // grant it gives this selected output. Unknown desired capacity must
        // not become a fabricated minimum.
        let mut f =
            crate::peer::tests::support::Fixture::new(crate::peer::tests::support::vp8()).await?;
        f.driver
            .publications
            .get_mut(&f.publication.id)
            .unwrap()
            .video_settings = None;
        let pair = f.driver.pairs.get_mut(&f.sink).unwrap();
        pair.plan.outgoing.retain(|flow| flow.selected);
        let flow = &mut pair.plan.outgoing[0];
        flow.input_flow_id = None;
        let flow_id = flow.id;
        pair.bandwidth = watch::channel(transport::Estimate::Feedback(100_000.0)).1;
        let epoch = Instant::now();
        let original = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Arc::new(Notify::new()),
        );
        original.set_codec(crate::peer::tests::support::vp8())?;
        let source_id = Uuid::new_v4();
        f.driver.sources.insert(
            source_id,
            Source {
                id: source_id,
                publication_id: f.publication.id,
                origin: crate::media::SourceOrigin::Local,
                kind: MediaKind::Video,
                feed: SourceFeed::Video(original.clone()),
                layers: None,
            },
        );
        let pair = f.driver.pairs.get_mut(&f.sink).unwrap();
        let output = crate::media::Output::new(
            &pair.pc,
            &f.driver.sources[&source_id],
            "selected-demand".into(),
            f.sink,
            (flow_id, MediaKind::Video),
            f.driver.events.clone(),
            pair.reports.clone(),
            false,
            false,
            false,
        )
        .await?;
        // This boundary starts with an already installed, stable output.
        pair.stable_outputs = Some(HashSet::from([output.id]));
        pair.outputs.insert((flow_id, MediaKind::Video), output);
        f.driver.bandwidth_plans(epoch);
        assert_eq!(
            *f.driver.pairs[&f.sink].demand.borrow(),
            BandwidthDemand {
                presentation: false,
                minimum_bps: 0,
                desired: Bitrate::ZERO,
            }
        );
        // Supply without a measured rate tells the route owner nothing.
        let copy = (f.sink, flow_id);
        let limits = |driver: &Driver, at| driver.screen_copy_limits(&driver.bandwidth_plans(at));
        assert_eq!(limits(&f.driver, epoch), BTreeMap::from([(copy, None)]));
        original.write(crate::EncodedFrame {
            bytes: vec![1; 512_000],
            presentation_time: epoch,
            keyframe: true,
            vp8: None,
        });
        let measured = epoch + Duration::from_secs(2);
        let original_bps = original.bitrate(measured).unwrap();
        assert!(original_bps > 100_000);
        let plan = f.driver.bandwidth_plans(measured);
        // Its only representation exceeds the estimate, so the grant keeps it.
        assert_eq!(
            plan[&f.sink].video[&flow_id].forwarding,
            EncodingDemand::Original
        );
        assert_eq!(
            *f.driver.pairs[&f.sink].demand.borrow(),
            BandwidthDemand {
                presentation: false,
                minimum_bps: original_bps,
                desired: Bitrate::bps(original_bps),
            }
        );
        // The route owner still learns that the estimate alone does not carry the copy,
        // and that it does once the estimate covers the measured supply.
        assert_eq!(limits(&f.driver, measured), BTreeMap::from([(copy, Some(true))]));
        let pair = f.driver.pairs.get_mut(&f.sink).unwrap();
        let limited = std::mem::replace(
            &mut pair.bandwidth,
            watch::channel(transport::Estimate::Feedback(original_bps as f64)).1,
        );
        assert_eq!(limits(&f.driver, measured), BTreeMap::from([(copy, Some(false))]));
        f.driver.pairs.get_mut(&f.sink).unwrap().bandwidth = limited;
        // A different publication has a real copy cost but no output yet.
        use piik_core::wire::{ChannelInfo, HostingMode, RoomCreationPolicy};
        let mut pending_publication = f.publication.clone();
        pending_publication.id = Uuid::new_v4();
        let pair = &f.driver.pairs[&f.sink];
        let snapshot = Snapshot {
            recipient_owners: Default::default(),
            linked_outputs: Default::default(),
            linked_forwarding: None,
            watch_activities: vec![], watch_subscriptions: vec![], watch_bytes: vec![], files: vec![],
            users: vec![], sessions: vec![], voice: vec![], subscriptions: vec![], ice_servers: vec![],
            publications: vec![f.publication.clone(), pending_publication.clone()],
            pairs: vec![pair.plan.clone()],
            invitation_origin: None, invitation_status: None,
            channel: ChannelInfo {
                room_invite_codes: true,
                conversation_fanout: false,
                hosting_mode_change: None,
                hosting_mode: HostingMode::Lightweight, room_creation_policy: RoomCreationPolicy::Ordinary,
                ask_unnamed_member_name: false, managed_room_ids: vec![], can: vec![], removable_rooms: vec![],
                removable_room_count: None,
                user_count: 0, directory_version: 0, history_window: 0, id: Uuid::new_v4(), name: "fixture".into(),
                icon: String::new(), owner_id: None, rooms: vec![],
            },
        };
        let cost = original_bps / 2;
        let active_path = PathRate { available_bps: Some(original_bps * 2), sent_bps: Some(0) };
        let mut rates = SenderRates {
            paths: [(f.sink, active_path)].into(),
            sent_outputs: [flow_id].into(),
            ..Default::default()
        };
        let mut samples = [(f.sink, metrics::TransportSendRates {
            path: active_path, path_since: measured, window: None,
            outputs: HashMap::new(),
            observed_video: [pair.outputs[&(flow_id, MediaKind::Video)].id].into(),
        })].into();
        let pending = ScreenCheck::Candidate(PendingScreenCopy {
            pair_id: Uuid::new_v4(),
            flow_id: Uuid::new_v4(),
            publication_id: pending_publication.id,
            previous_flow_id: None,
            check_id: None,
        });
        assert!(f.driver.screen_copy_reference(&snapshot, pending, &rates, &samples).is_none());
        let delegated = ScreenCheck::Reference(PendingScreenReference {
            check_id: Uuid::new_v4(), cost_bps: cost,
        });
        let reference = f.driver.screen_copy_reference(&snapshot, delegated, &rates, &samples)
            .context("reference member must use its own observed output with the candidate's supplied cost")?;
        assert_eq!(reference.flow, flow_id);
        assert_eq!(reference.extra_bps, cost);
        assert!(f.driver.screen_copy_reference(&snapshot, delegated, &rates, &HashMap::new()).is_none());
        rates.copy_costs.insert(pending_publication.id, cost);
        let candidate = ScreenCheck::Candidate(PendingScreenCopy {
            pair_id: f.sink, flow_id: Uuid::new_v4(), publication_id: pending_publication.id,
            previous_flow_id: None, check_id: Some(Uuid::new_v4()),
        });
        let available = samples.get_mut(&f.sink).unwrap().path.available_bps.take();

        assert!(f.driver.screen_copy_reference(&snapshot, candidate, &rates, &samples).is_none());
        samples.get_mut(&f.sink).unwrap().path.available_bps = available;
        assert_eq!(candidate.without_reference(&snapshot, &rates), ScreenAnswer::NeedsReference(cost));
        assert_eq!(candidate.without_reference(&snapshot, &SenderRates::default()), ScreenAnswer::Unavailable);
        let reference = f.driver.screen_copy_reference(&snapshot, pending, &rates, &samples)
            .context("new publication should use active media on the same sender")?;
        assert_eq!(reference.flow, flow_id);
        assert_eq!(reference.extra_bps, cost);
        let (result, reply) = oneshot::channel();
        f.driver.screen_copy = Some(ScreenCopyCheck {
            pending,
            result,
            reference: Some(reference),
            sample_by: None,
        });
        let mut observed = f.driver.pairs[&f.sink].demand.subscribe();
        f.driver.bandwidth_plans(measured);
        assert_eq!(*observed.borrow_and_update(), BandwidthDemand {
            presentation: false,
            minimum_bps: original_bps,
            desired: Bitrate::bps(original_bps + cost),
        });
        f.driver.bandwidth_plans(measured);
        assert!(!observed.has_changed()?);
        drop(reply);
        f.driver.bandwidth_plans(measured);
        assert_eq!(*observed.borrow_and_update(), BandwidthDemand {
            presentation: false,
            minimum_bps: original_bps,
            desired: Bitrate::bps(original_bps),
        });
        f.driver
            .publications
            .get_mut(&f.publication.id)
            .unwrap()
            .paused = true;
        f.driver.bandwidth_plans(measured);
        assert_eq!(
            *f.driver.pairs[&f.sink].demand.borrow(),
            BandwidthDemand {
                presentation: false,
                minimum_bps: 0,
                desired: Bitrate::ZERO,
            }
        );
        f.driver
            .publications
            .get_mut(&f.publication.id)
            .unwrap()
            .paused = false;
        f.driver.bandwidth_plans(measured + Duration::from_secs(2));
        assert_eq!(f.driver.pairs[&f.sink].demand.borrow().minimum_bps, 0);
        f.driver.sources.remove(&source_id);
        f.driver.bandwidth_plans(measured + Duration::from_secs(2));
        assert_eq!(
            *f.driver.pairs[&f.sink].demand.borrow(),
            BandwidthDemand {
                presentation: false,
                minimum_bps: 0,
                desired: Bitrate::ZERO,
            }
        );
        f.driver
            .pairs
            .get_mut(&f.sink)
            .unwrap()
            .plan
            .outgoing
            .clear();
        f.driver.bandwidth_plans(measured + Duration::from_secs(2));
        assert_eq!(
            *f.driver.pairs[&f.sink].demand.borrow(),
            BandwidthDemand {
                presentation: false,
                minimum_bps: 0,
                desired: Bitrate::ZERO,
            }
        );
        f.close().await;
        Ok(())
    }

    #[cfg(all(
        feature = "capture",
        any(target_os = "windows", target_os = "linux", target_os = "macos")
    ))]
    #[tokio::test]
    async fn sdk_exploration_tracks_active_conversion_and_known_sibling() -> Result<()> {
        use crate::capture::VideoCodec;
        use crate::media::RtpCodecParameters;
        use crate::peer::tests::support::Fixture;

        let codec = VideoCodec::H264.matching_format();
        let mut f = Fixture::new(codec.clone()).await?;
        let epoch = Instant::now();
        let video = Video::new(
            SourceTime::local(epoch, SystemInstant::now(epoch)),
            Arc::new(Notify::new()),
        );
        video.set_codec(codec.clone())?;
        let mut bytes = vec![1; 2_500_000];
        bytes[..5].copy_from_slice(&[0, 0, 0, 1, 0x65]);
        let frame = crate::EncodedFrame {
            bytes,
            presentation_time: epoch,
            keyframe: true,
            vp8: None,
        };
        video.observe_initial_h264(&frame);
        assert!(!video.fits_receiver(false));
        video.write(frame);

        f.publication.video_settings = None;
        let mut sibling = f.publication.clone();
        sibling.id = Uuid::new_v4();
        f.driver
            .publications
            .insert(f.publication.id, f.publication.clone());
        f.driver.publications.insert(sibling.id, sibling.clone());
        let source = Source {
            id: Uuid::new_v4(),
            publication_id: f.publication.id,
            origin: SourceOrigin::Local,
            kind: MediaKind::Video,
            feed: SourceFeed::Video(video.clone()),
            layers: None,
        };
        f.driver.sources.insert(source.id, source.clone());
        f.driver.derived.insert(
            source.id,
            crate::media::derived::Producer::start(
                f.publication.id,
                source.id,
                video.clone(),
                source.layers.clone(),
                VideoCodec::H264,
                piik_core::wire::DegradationPreference::Balanced,
                f.driver.events.clone(),
            ),
        );
        let sibling_video = Video::new(video.time(), Arc::new(Notify::new()));
        sibling_video.set_codec(codec.clone())?;
        sibling_video.write(crate::EncodedFrame {
            bytes: vec![1; 100_000],
            presentation_time: epoch,
            keyframe: true,
            vp8: None,
        });
        let sibling_source = Source {
            id: Uuid::new_v4(),
            publication_id: sibling.id,
            feed: SourceFeed::Video(sibling_video.clone()),
            ..source.clone()
        };
        f.driver.sources.insert(sibling_source.id, sibling_source.clone());

        let pair = f.driver.pairs.get_mut(&f.sink).unwrap();
        pair.plan.can_receive_large_h264 = false;
        pair.plan.outgoing.retain(|flow| flow.selected);
        pair.plan.outgoing[0].input_flow_id = None;
        let mut sibling_flow = pair.plan.outgoing[0].clone();
        sibling_flow.id = Uuid::new_v4();
        sibling_flow.publication_id = sibling.id;
        let sibling_flow_id = sibling_flow.id;
        pair.plan.outgoing.push(sibling_flow);
        let flow_id = pair.plan.outgoing[0].id;
        pair.bandwidth = watch::channel(transport::Estimate::Feedback(4_000_000.0)).1;
        let mut stable = HashSet::new();
        for (flow, source) in [(flow_id, &source), (sibling_flow_id, &sibling_source)] {
            let key = (flow, MediaKind::Video);
            let output = Output::new(
                &pair.pc,
                source,
                flow.to_string(),
                f.sink,
                key,
                f.driver.events.clone(),
                pair.reports.clone(),
                false,
                false,
                false,
            )
            .await?;
            assert!(output.confirm(
                Some(vec![RtpCodecParameters {
                    payload_type: 102,
                    rtp_codec: codec.clone(),
                }]),
                None,
            ));
            stable.insert(output.id);
            pair.outputs.insert(key, output);
        }
        pair.stable_outputs = Some(stable);

        let measured = epoch + Duration::from_secs(2);
        let sibling_bps = sibling_video.bitrate(measured).unwrap();
        assert!(sibling_bps > 0);
        let plan = f.driver.bandwidth_plans(measured);
        let grant = plan[&f.sink].video[&flow_id].encoder_bps;
        assert!(grant > 0 && grant < 4_000_000);
        let sink = f.sink;
        let key = (flow_id, MediaKind::Video);
        let demand = |driver: &Driver, at| {
            driver.bandwidth_plans(at);
            *driver.pairs[&sink].demand.borrow()
        };
        let mixed = demand(&f.driver, measured);
        assert_eq!(mixed.minimum_bps, sibling_bps);
        assert_eq!(mixed.desired, Bitrate::MAX);

        let pair = f.driver.pairs.get_mut(&sink).unwrap();
        let stable = pair.stable_outputs.take();
        assert_eq!(demand(&f.driver, measured), mixed);
        f.driver.pairs.get_mut(&sink).unwrap().stable_outputs = stable;

        let publication = f.publication.id;
        f.driver.publications.get_mut(&publication).unwrap().paused = true;
        let sibling_only = demand(&f.driver, measured);
        assert_eq!(sibling_only.minimum_bps, sibling_bps);
        assert_eq!(sibling_only.desired, Bitrate::bps(sibling_bps));
        f.driver.publications.get_mut(&publication).unwrap().paused = false;
        f.driver.pairs.get_mut(&sink).unwrap().outputs.get_mut(&key).unwrap()
            .network_muted = true;
        assert_eq!(demand(&f.driver, measured), sibling_only);
        let pair = f.driver.pairs.get_mut(&sink).unwrap();
        pair.outputs.get_mut(&key).unwrap().network_muted = false;
        pair.rejected_outputs.insert(key, RejectedOutput { source: source.id, report: None });
        assert_eq!(demand(&f.driver, measured), sibling_only);
        f.driver.pairs.get_mut(&sink).unwrap().rejected_outputs.remove(&key);
        assert_eq!(demand(&f.driver, measured), mixed);

        let pair = f.driver.pairs.get_mut(&sink).unwrap();
        pair.plan.outgoing[0].selected = false;
        let feedback = std::mem::replace(
            &mut pair.bandwidth,
            watch::channel(transport::Estimate::Startup(300_000.0)).1,
        );
        assert_eq!(demand(&f.driver, measured), sibling_only);
        let pair = f.driver.pairs.get_mut(&sink).unwrap();
        pair.plan.outgoing[0].selected = true;
        pair.bandwidth = feedback;

        let quiet = measured + Duration::from_secs(2);
        assert_eq!(video.bitrate(quiet), Some(0));
        let quiet_demand = demand(&f.driver, quiet);
        assert_eq!(quiet_demand.minimum_bps, 0);
        assert_eq!(quiet_demand.desired, Bitrate::MAX);
        f.driver.sources.remove(&source.id);
        let unresolved = demand(&f.driver, quiet);
        assert_eq!(unresolved.minimum_bps, 0);
        assert_eq!(unresolved.desired, Bitrate::ZERO);
        f.close().await;
        Ok(())
    }

    #[tokio::test]
    async fn sdk_desired_retains_intent_and_preferred_supply_across_sibling_lifecycles(
    ) -> Result<()> {
        let mut f =
            crate::peer::tests::support::Fixture::new(crate::peer::tests::support::vp8()).await?;
        let pair = f.driver.pairs.get_mut(&f.sink).unwrap();
        pair.plan.outgoing.retain(|flow| flow.selected);
        pair.plan.outgoing[0].input_flow_id = None;
        // This restricted allocation must not become the desired-capacity input.
        pair.bandwidth = watch::channel(transport::Estimate::Feedback(100_000.0)).1;
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let low = Video::new(time.clone(), Arc::new(Notify::new()));
        let high = Video::new(time, Arc::new(Notify::new()));
        high.set_codec(crate::peer::tests::support::vp8())?;
        let layers = Layers::new(vec!["q".into(), "h".into()]);
        layers.insert("q".into(), low.clone());
        layers.insert("h".into(), high.clone());
        let video = Source {
            id: Uuid::new_v4(),
            publication_id: f.publication.id,
            origin: crate::media::SourceOrigin::Local,
            kind: MediaKind::Video,
            feed: SourceFeed::Video(high.clone()),
            layers: Some(layers),
        };
        let audio = Source {
            id: Uuid::new_v4(),
            publication_id: f.publication.id,
            origin: crate::media::SourceOrigin::Local,
            kind: MediaKind::Audio,
            feed: SourceFeed::Rtp {
                codec: crate::media::RtpCodec {
                    mime_type: "audio/opus".into(),
                    clock_rate: 48_000,
                    channels: 2,
                    ..Default::default()
                },
                report: Default::default(),
            },
            layers: None,
        };
        let audio_id = audio.id;
        f.driver.sources.insert(video.id, video);
        f.driver.sources.insert(audio.id, audio);
        f.driver.bandwidth_plans(epoch);
        assert_eq!(f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::bps(5_000_000));
        assert_eq!(f.driver.pairs[&f.sink].demand.borrow().minimum_bps, 0);

        for (video, bytes) in [(&low, 128_000), (&high, 512_000)] {
            video.write(crate::EncodedFrame {
                bytes: vec![1; bytes],
                presentation_time: epoch,
                keyframe: true,
                vp8: None,
            });
        }
        let measured = epoch + Duration::from_secs(2);
        let high_bps = high.bitrate(measured).unwrap();
        let aggregate_bps = high_bps + low.bitrate(measured).unwrap();
        assert!(aggregate_bps < 5_000_000 && high_bps > 100_000);
        f.driver.bandwidth_plans(measured);
        // Unmeasured audio contributes no rate and leaves the known intent intact.
        assert_eq!(
            *f.driver.pairs[&f.sink].demand.borrow(),
            transport::BandwidthDemand {
                presentation: false,
                minimum_bps: high_bps,
                desired: Bitrate::bps(5_000_000),
            }
        );
        f.driver.relay.set(audio_id, vec![]);
        f.driver.relay.write(
            audio_id,
            rtp::Packet {
                payload: vec![0; 16_000].into(),
                ..Default::default()
            },
        );
        let audio_bps = f.driver.relay.bitrate(audio_id, measured).unwrap();
        assert!(audio_bps > 0);
        f.driver.bandwidth_plans(measured);
        assert_eq!(
            f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::bps(5_000_000 + audio_bps)
        );

        // OBS-style absent settings use preferred original supply, not the grant.
        f.driver
            .publications
            .get_mut(&f.publication.id)
            .unwrap()
            .video_settings = None;
        f.driver.bandwidth_plans(measured);
        assert_eq!(
            f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::bps(high_bps + audio_bps)
        );
        f.driver
            .pairs
            .get_mut(&f.sink)
            .unwrap()
            .plan
            .can_receive_video_layers = true;
        f.driver.bandwidth_plans(measured);
        assert_eq!(
            f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::bps(aggregate_bps + audio_bps)
        );

        // A second publication retains its announced intent before source arrival.
        let mut second = f.publication.clone();
        second.id = Uuid::new_v4();
        second.video_settings.as_mut().unwrap().ceiling.max_bitrate = 2_000_000;
        f.driver.publications.insert(second.id, second.clone());
        let pair = f.driver.pairs.get_mut(&f.sink).unwrap();
        let mut flow = pair.plan.outgoing[0].clone();
        flow.id = Uuid::new_v4();
        flow.publication_id = second.id;
        pair.plan.outgoing.push(flow);
        f.driver.bandwidth_plans(measured);
        assert_eq!(
            f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::bps(aggregate_bps + audio_bps + 2_000_000)
        );
        f.driver.publications.get_mut(&second.id).unwrap().paused = true;
        f.driver.bandwidth_plans(measured);
        assert_eq!(
            f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::bps(aggregate_bps + audio_bps)
        );

        let idle = measured + Duration::from_secs(2);
        f.driver.bandwidth_plans(idle);
        // Complete zero observations are idle, not unknown source ceilings.
        assert_eq!(f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::ZERO);
        f.driver
            .publications
            .get_mut(&f.publication.id)
            .unwrap()
            .video_settings = f.publication.video_settings;
        f.driver.bandwidth_plans(idle);
        assert_eq!(
            f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::bps(5_000_000)
        );
        f.driver
            .publications
            .get_mut(&f.publication.id)
            .unwrap()
            .paused = true;
        f.driver.bandwidth_plans(idle);
        assert_eq!(f.driver.pairs[&f.sink].demand.borrow().desired, Bitrate::ZERO);
        f.close().await;
        Ok(())
    }
    fn request(
        id: u128,
        selected: bool,
        opaque: Option<u64>,
        video: Option<(u32, bool)>,
    ) -> Request {
        Request {
            id: Uuid::from_u128(id),
            selected,
            present: true,
            started: false,
            opaque_bps: opaque.unwrap_or(0),
            measured: opaque.is_some(),
            video: video.map(|(cap_bps, stable)| VideoRequest {
                full_bps: Some(cap_bps),
                floor_bps: None,
                requires_conversion: false,
                supplied: true,
                ceiling_bps: None,
                stable,
            }),
        }
    }
    #[test]
    fn unknown_and_idle_video_respect_connection_grants_and_trial_admission() {
        let selected = Uuid::from_u128(1);
        let optional = Uuid::from_u128(2);
        for full_bps in [None, Some(0)] {
            let mut requests = vec![
                request(1, true, Some(0), Some((0, true))),
                request(2, false, Some(0), Some((0, true))),
            ];
            for request in &mut requests {
                request.video.as_mut().unwrap().full_bps = full_bps;
                request.measured = full_bps.is_some();
            }
            requests[1].started = true;
            let plan = allocate(Some(0), &requests);
            assert_eq!(plan.video[&selected].forwarding, EncodingDemand::Paused);
            assert_eq!(plan.video[&optional].forwarding, EncodingDemand::Paused);
            assert!(plan.rejected.is_empty());
            let unprotected = allocate(Some(0), &requests[1..]);
            assert_eq!(
                unprotected.video[&optional].forwarding,
                EncodingDemand::Paused
            );

            let plan = allocate(Some(300_000), &requests);
            assert_eq!(plan.video[&selected].forwarding, EncodingDemand::Original);
            assert_eq!(
                plan.video[&optional].forwarding,
                if full_bps.is_none() {
                    EncodingDemand::Paused
                } else {
                    EncodingDemand::Original
                }
            );
            let startup = allocate(None, &requests);
            assert_eq!(
                startup.video[&selected].forwarding,
                EncodingDemand::Original
            );
            assert_eq!(startup.video[&optional].forwarding, EncodingDemand::Paused);

            // A silent or unmeasured picture cannot spend the budget reserved
            // for source sound or voice. A positive remainder still wakes it.
            requests[0].opaque_bps = 100_000;
            let plan = allocate(Some(100_000), &requests[..1]);
            assert_eq!(plan.video[&selected].forwarding, EncodingDemand::Paused);
            let plan = allocate(Some(200_000), &requests[..1]);
            assert_eq!(plan.video[&selected].forwarding, EncodingDemand::Original);
        }

        let mut requests = vec![
            request(1, true, Some(0), Some((600_000, true))),
            request(2, false, Some(0), Some((300_000, true))),
        ];
        requests[1].started = true;
        let plan = allocate(Some(900_000), &requests);
        assert_eq!(plan.video[&selected].forwarding, EncodingDemand::Original);
        assert_eq!(plan.video[&optional].forwarding, EncodingDemand::Original);
        let plan = allocate(Some(300_000), &requests);
        assert_eq!(
            plan.video[&selected].forwarding,
            EncodingDemand::Limited(300_000)
        );
        assert!(plan.rejected.contains(&optional));
        let plan = allocate(Some(0), &requests[..1]);
        assert_eq!(plan.video[&selected].forwarding, EncodingDemand::Paused);

        requests[0].measured = false;
        let plan = allocate(Some(900_000), &requests);
        assert!(plan.waiting.contains(&optional));
        assert_eq!(plan.video[&optional].forwarding, EncodingDemand::Paused);
    }

    #[test]
    fn selected_media_precedes_whole_optional_flows_without_blocking_bootstrap() {
        let mut requests = vec![
            request(1, true, Some(100_000), Some((1_200_000, true))),
            request(2, true, Some(0), Some((600_000, false))),
            request(3, false, Some(200_000), Some((600_000, true))),
            request(4, false, Some(400_000), None),
        ];
        let plan = allocate(Some(1_700_000), &requests);
        assert_eq!(
            plan.video[&requests[0].id].forwarding,
            EncodingDemand::Original
        );
        assert_eq!(plan.waiting.len(), 2);
        requests[1].video.as_mut().unwrap().stable = true;
        let plan = allocate(Some(1_000_000), &requests);
        assert_eq!(
            plan.video[&requests[0].id].forwarding,
            EncodingDemand::Limited(600_000)
        );
        assert_eq!(
            plan.video[&requests[1].id].forwarding,
            EncodingDemand::Limited(300_000)
        );
        let plan = allocate(Some(2_500_000), &requests);
        assert_eq!(
            plan.video[&requests[2].id].forwarding,
            EncodingDemand::Limited(400_000)
        );
        assert!(plan.waiting.contains(&requests[3].id));
        requests[2].started = true;
        let plan = allocate(Some(2_000_000), &requests);
        assert!(plan.rejected.contains(&requests[2].id));
        requests[0].measured = false;
        let plan = allocate(Some(2_500_000), &requests);
        assert!(!plan.rejected.contains(&requests[2].id));
        assert!(plan.waiting.contains(&requests[3].id));
        let plan = allocate(Some(300_000), &requests[3..]);
        assert!(plan.waiting.is_empty() && plan.rejected.is_empty());

        let mut independent = vec![
            request(5, true, Some(100_000), None),
            request(6, false, None, None),
            request(7, false, Some(400_000), None),
        ];
        let plan = allocate(Some(2_000_000), &independent);
        assert!(plan.waiting.contains(&independent[1].id));
        assert!(!plan.waiting.contains(&independent[2].id));
        independent[1].started = true;
        let plan = allocate(Some(2_000_000), &independent);
        assert!(plan.waiting.contains(&independent[2].id));

        // A new audio kind must not erase the screen's already measured cost.
        independent[0].measured = false;
        independent.push(request(8, true, Some(0), Some((2_000_000, true))));
        let plan = allocate(Some(1_000_000), &independent);
        assert_eq!(
            plan.video[&independent[3].id].forwarding,
            EncodingDemand::Limited(900_000)
        );
    }
    fn allocate(target: Option<u64>, requests: &[Request]) -> BandwidthPlan {
        super::allocate(
            target.map_or(transport::Estimate::Startup(300_000.0), |bps| {
                transport::Estimate::Feedback(bps as f64)
            }),
            requests,
        )
    }

    #[test]
    fn conversion_uses_spare_capacity_without_changing_ordinary_weights() {
        let mut requests = vec![
            request(1, true, Some(0), Some((750_000, true))),
            request(2, true, Some(0), Some((1_500_000, true))),
            request(3, false, Some(0), Some((300_000, true))),
        ];
        requests[0].video.as_mut().unwrap().requires_conversion = true;
        let converted = requests[0].id;
        let ordinary = requests[1].id;
        let optional = requests[2].id;

        let full = allocate(Some(4_000_000), &requests);
        assert_eq!(full.video[&converted].encoder_bps, 2_500_000);
        assert_eq!(full.video[&converted].forwarding, EncodingDemand::Original);
        assert_eq!(full.video[&ordinary].encoder_bps, 1_500_000);
        assert_eq!(full.video[&ordinary].forwarding, EncodingDemand::Original);
        assert!(full.waiting.contains(&optional));

        // Existing 1:2 weights also apply under constrained feedback.
        let constrained = allocate(Some(900_000), &requests[..2]);
        assert_eq!(constrained.video[&converted].encoder_bps, 300_000);
        assert_eq!(constrained.video[&ordinary].encoder_bps, 600_000);
        assert_eq!(
            constrained.video[&ordinary].forwarding,
            EncodingDemand::Limited(600_000)
        );

        // A real configured ceiling can leave capacity for ordinary trials.
        requests[0].video.as_mut().unwrap().ceiling_bps = Some(1_000_000);
        let capped = allocate(Some(4_000_000), &requests);
        assert_eq!(capped.video[&converted].encoder_bps, 1_000_000);
        assert_eq!(capped.video[&ordinary].encoder_bps, 1_500_000);
        assert_eq!(capped.video[&optional].forwarding, EncodingDemand::Original);
        assert!(capped.waiting.is_empty());

        // Optional conversion must not reintroduce its ingress cost as a cap.
        requests[0].video.as_mut().unwrap().requires_conversion = false;
        requests[2].video.as_mut().unwrap().requires_conversion = true;
        let optional_conversion = allocate(Some(4_000_000), &requests);
        assert_eq!(optional_conversion.video[&optional].encoder_bps, 1_750_000);
    }

    #[test]
    fn conversion_bootstraps_unknown_and_static_sources_without_changing_forwarding() {
        // Input bitrate is not the cost of the required compatible encoding.
        // Neither a known original nor the startup allocation invents its target.
        for original in [None, Some(0), Some(8_000_000)] {
            assert_eq!(desired_bitrate(None, None, original, true), None);
            assert_eq!(
                desired_bitrate(None, Some(5_000_000), original, true),
                Some(5_000_000)
            );
            assert_eq!(
                desired_bitrate(Some(3_000_000), Some(5_000_000), original, true),
                Some(3_000_000)
            );
        }
        for full_bps in [None, Some(0)] {
            let mut source = request(1, true, Some(0), Some((0, true)));
            let video = source.video.as_mut().unwrap();
            video.full_bps = full_bps;
            video.requires_conversion = true;
            let id = source.id;
            let startup = allocate(None, std::slice::from_ref(&source));
            assert_eq!(startup.video[&id].encoder_bps, 300_000);
            assert_eq!(startup.video[&id].forwarding, EncodingDemand::Original);
            let feedback = allocate(Some(1_000_000), std::slice::from_ref(&source));
            assert_eq!(feedback.video[&id].encoder_bps, 1_000_000);
            let stopped = allocate(Some(0), std::slice::from_ref(&source));
            assert_eq!(stopped.video[&id], PAUSED);

            source.video.as_mut().unwrap().requires_conversion = false;
            let ordinary = allocate(None, std::slice::from_ref(&source));
            assert_eq!(ordinary.video[&id].forwarding, EncodingDemand::Original);
        }

        let mut requests = [
            request(1, true, Some(100_000), Some((0, true))),
            request(2, true, Some(0), Some((0, true))),
        ];
        for request in &mut requests {
            request.video.as_mut().unwrap().requires_conversion = true;
        }
        let startup = allocate(None, &requests);
        assert_eq!(startup.video[&requests[0].id].encoder_bps, 100_000);
        assert_eq!(startup.video[&requests[1].id].encoder_bps, 100_000);
    }

    #[test]
    fn optional_trials_start_only_when_their_floor_fits() {
        // Observed: a selected feed and a started trial of the same single
        // 121,722 bps representation, each with audio, on 187,043 bps feedback.
        let estimate = Some(187_043);
        let incumbent = Uuid::from_u128(1);
        let trial = Uuid::from_u128(2);
        let requests = |floor| {
            let mut requests = [
                request(1, true, Some(5_975), Some((121_722, true))),
                request(2, false, Some(5_976), Some((121_722, true))),
            ];
            requests[0].video.as_mut().unwrap().floor_bps = Some(121_722);
            requests[1].video.as_mut().unwrap().floor_bps = floor;
            requests[1].started = true;
            requests
        };
        // An unknown floor keeps today's grant: the remainder after the incumbent.
        let plan = allocate(estimate, &requests(None));
        assert_eq!(plan.video[&incumbent].forwarding, EncodingDemand::Original);
        assert_eq!(
            plan.video[&trial].forwarding,
            EncodingDemand::Limited(53_370)
        );

        let plan = allocate(estimate, &requests(Some(121_722)));
        assert_eq!(plan.video[&incumbent].forwarding, EncodingDemand::Original);
        assert!(plan.rejected.contains(&trial) && !plan.video.contains_key(&trial));

        // A cheaper representation fits exactly; an encoder serves any grant.
        for floor in [53_370, 0] {
            let plan = allocate(estimate, &requests(Some(floor)));
            assert!(plan.rejected.is_empty() && plan.waiting.is_empty());
            assert_eq!(
                plan.video[&trial].forwarding,
                EncodingDemand::Limited(53_370)
            );
        }
        let mut below = requests(Some(53_371));
        assert!(allocate(estimate, &below).rejected.contains(&trial));
        below[1].started = false;
        below[1].video.as_mut().unwrap().stable = false;
        let plan = allocate(estimate, &below);
        assert!(plan.waiting.contains(&trial) && plan.rejected.is_empty());

        // A static source costs nothing, so a positive remainder wakes it.
        let mut idle = requests(Some(0));
        idle[1].video.as_mut().unwrap().full_bps = Some(0);
        let plan = allocate(estimate, &idle);
        assert!(plan.rejected.is_empty() && plan.waiting.is_empty());
        assert_eq!(plan.video[&trial].forwarding, EncodingDemand::Original);

        // An unmeasured trial and the no-feedback startup wait as before.
        let mut unknown = requests(None);
        unknown[1].measured = false;
        unknown[1].video.as_mut().unwrap().full_bps = None;
        let plan = allocate(estimate, &unknown);
        assert!(plan.waiting.contains(&trial) && plan.video[&trial] == PAUSED);
        let plan = allocate(None, &requests(Some(121_722)));
        assert_eq!(plan.video[&incumbent].forwarding, EncodingDemand::Original);
        assert!(plan.waiting.contains(&trial) && plan.video[&trial] == PAUSED);
    }

    #[test]
    fn trials_without_an_incumbent_start_only_when_their_floor_fits() {
        let trial = Uuid::from_u128(2);
        let mut requests = [request(2, false, Some(5_976), Some((121_722, true)))];
        requests[0].started = true;
        requests[0].video.as_mut().unwrap().floor_bps = Some(121_722);
        let plan = allocate(Some(59_346), &requests);
        assert!(plan.rejected.contains(&trial) && !plan.video.contains_key(&trial));
        let plan = allocate(Some(121_722 + 5_976), &requests);
        assert!(plan.rejected.is_empty());
        assert_eq!(plan.video[&trial].forwarding, EncodingDemand::Original);
        // The startup estimate still bootstraps the trial.
        let plan = allocate(None, &requests);
        assert!(plan.rejected.is_empty());
        assert_eq!(plan.video[&trial].forwarding, EncodingDemand::Original);
        requests[0].started = false;
        requests[0].video.as_mut().unwrap().stable = false;
        let plan = allocate(Some(59_346), &requests);
        assert!(plan.waiting.contains(&trial) && plan.rejected.is_empty());
    }

    #[test]
    fn selected_video_keeps_its_floor_before_optional_work() {
        let selected = Uuid::from_u128(1);
        let optional = Uuid::from_u128(2);
        let mut requests = [
            request(1, true, Some(0), Some((600_000, true))),
            request(2, false, Some(0), Some((50_000, true))),
        ];
        requests[0].video.as_mut().unwrap().floor_bps = Some(200_000);
        requests[1].video.as_mut().unwrap().floor_bps = Some(10_000);
        requests[1].started = true;
        // Above its temporal base layer, the selected grant follows the estimate.
        let plan = allocate(Some(300_000), &requests);
        assert_eq!(
            plan.video[&selected].forwarding,
            EncodingDemand::Limited(300_000)
        );
        // Below it, the floor is kept and charged before any optional work.
        let plan = allocate(Some(150_000), &requests);
        assert_eq!(
            plan.video[&selected],
            VideoAllocation {
                forwarding: EncodingDemand::Limited(200_000),
                encoder_bps: 200_000,
            }
        );
        assert!(plan.rejected.contains(&optional) && !plan.video.contains_key(&optional));
        // A single representation stays whole rather than pausing.
        requests[0].video.as_mut().unwrap().floor_bps = Some(600_000);
        let plan = allocate(Some(150_000), &requests[..1]);
        assert_eq!(plan.video[&selected].forwarding, EncodingDemand::Original);
    }

    #[test]
    fn simultaneous_optional_floors_leave_a_usable_route() {
        let mut requests = [
            request(1, false, Some(0), Some((150_000, true))),
            request(2, false, Some(0), Some((100_000, true))),
            request(3, false, Some(50_000), None),
        ];
        for r in &mut requests[..2] {
            r.started = true;
            r.video.as_mut().unwrap().floor_bps = Some(100_000);
        }
        let plan = allocate(Some(150_000), &requests);
        assert_eq!(plan.rejected.len(), 1);
        assert_eq!(plan.video.len(), 1);
        assert_eq!(plan.video[&requests[0].id].encoder_bps, 100_000);
        assert!(!plan.waiting.contains(&requests[2].id));
        let plan = allocate(Some(255_000), &requests);
        assert!(plan.rejected.is_empty());
        assert_eq!(plan.video[&requests[0].id].encoder_bps, 105_000);
        assert_eq!(plan.video[&requests[1].id].encoder_bps, 100_000);
    }

    #[test]
    fn an_active_encodable_trial_requires_a_positive_grant() {
        let mut request = request(1, false, Some(6_000), Some((120_000, true)));
        request.video.as_mut().unwrap().floor_bps = Some(0);
        request.started = true;
        let plan = allocate(Some(6_000), &[request]);
        assert_eq!(plan.rejected.len(), 1);
    }
}
