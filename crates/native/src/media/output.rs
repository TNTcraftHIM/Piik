//! One admitted output owns its sender and each negotiated encoding's RTP clock.
use super::{
    packetizer::Packetizer, video, OutputStream, OutputStreams, Source, SourceFeed, SourceOrigin,
    TrackKey, RTP_PACKETS,
};
use crate::media::{RtpCodec, RtpCodecParameters};
use crate::peer::transport::Transport;
use anyhow::{Context, Result};
use futures_util::{stream::FuturesUnordered, StreamExt};
use piik_core::wire::CarrierFamily;
use rtc_rtp as rtp;
use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Weak};
use tokio::{
    sync::{mpsc, watch},
    task::JoinHandle,
};
use uuid::Uuid;

#[derive(Clone)]
enum Input {
    Rtp(mpsc::Sender<rtp::Packet>),
    Video(Arc<video::Input>),
}

#[derive(Clone)]
struct Encoding {
    rid: String,
    ssrc: u32,
    input: Input,
}

struct VideoPackets {
    packets: Option<Packetizer>,
    return_to: Option<tokio::sync::oneshot::Sender<Packetizer>>,
}
impl Drop for VideoPackets {
    fn drop(&mut self) {
        if let (Some(tx), Some(packets)) = (self.return_to.take(), self.packets.take()) {
            let _ = tx.send(packets);
        }
    }
}

struct RetainedVideo {
    output: Uuid,
    packets: Packetizer,
    report: super::SourceReport,
    can_receive_large_h264: Arc<AtomicBool>,
    formats: Vec<RtpCodecParameters>,
    active: bool,
}

enum Reader {
    Rtp(RtpCodec, mpsc::Receiver<rtp::Packet>),
    Video(Arc<video::Input>, VideoPackets),
}
impl Reader {
    async fn recv(&mut self) -> Option<Result<(Option<(video::Video, bool)>, RtpCodec, Vec<rtp::Packet>, Option<(u32, u32)>)>> {
        match self {
            Self::Rtp(codec, rx) => rx
                .recv()
                .await
                .map(|packet| Ok((None, codec.clone(), vec![packet], None))),
            Self::Video(input, packetizer) => loop {
                let Some((video, frame)) = input.recv_with_source().await else {
                    return input.closed_error().map(Err);
                };
                let result = (|| {
                    let codec = video
                        .codec()
                        .ok_or_else(|| {
                            anyhow::anyhow!("video representation has no encoded format")
                        })?
                        .clone();
                    let packetizer = packetizer.packets.as_mut().unwrap();
                    let packets = packetizer.packetize_source(&video, &frame)?;
                    Ok((codec, packets, packetizer.dimensions))
                })();
                if result.is_ok() && packetizer.packets.as_ref().unwrap().h264_rejected() {
                    input.discarded_picture(&video);
                    continue;
                }
                return Some(result.map(|(codec, packets, dimensions)| (Some((video, frame.keyframe)), codec, packets, dimensions)));
            },
        }
    }
}

struct Writer {
    delivered: Arc<std::sync::atomic::AtomicBool>,
    transport: Transport,
    reports: OutputStreams,
    clock_rate: u32,
    output: Uuid,
    writable: Arc<tokio::sync::Notify>,
    paused: watch::Receiver<bool>,
}
async fn write(
    mut reader: (u32, String, Reader),
    writer: Arc<Writer>,
) -> ((u32, String, Reader), Option<Result<()>>) {
    let Some(packets) = reader.2.recv().await else {
        return (reader, None);
    };
    let packets = match packets {
        Ok(batch) => batch,
        Err(error) => return (reader, Some(Err(error))),
    };
    let mut paused = writer.paused.clone();
    if *paused.borrow_and_update() {
        return (reader, Some(Ok(())));
    }
    let (ssrc, rid) = (reader.0, reader.1.clone());
    let (id, clock_rate) = (writer.output, writer.clock_rate);
    let (transport, output_reports, writable) =
        (&writer.transport, &writer.reports, &writer.writable);
    let writing = async {
        let (feed, codec, packets, dimensions) = packets;
        let timestamp = packets.first().map(|p| p.header.timestamp).unwrap_or(0);
        let (clock, report) = {
            let streams = output_reports.0.lock().unwrap();
            let stream = &streams[&ssrc];
            let report = stream.report.lock().unwrap().clone();
            (stream.clock.clone(), report)
        };
        let wallclock = report.and_then(|(sr, at)| {
            if let Some(clock) = clock {
                return clock.projected(at).map(|(at, _)| at);
            }
            let ticks = timestamp.wrapping_sub(sr.rtp_time) as i32;
            super::clock::advance(at, i64::from(ticks), u64::from(clock_rate))
        }).unwrap_or_else(std::time::Instant::now);
        let first_media = packets.iter().find(|packet| !packet.payload.is_empty());
        if let (Reader::Video(input, _), Some((_, keyframe)), Some(first)) =
            (&reader.2, &feed, first_media)
        {
            input.note_ready(wallclock, first.header.timestamp, *keyframe);
        }
        let has_media = first_media.is_some();
        let queued = std::time::Instant::now();
        if wallclock > queued {
            tokio::time::sleep_until(wallclock.into()).await;
        }
        let mut pending = packets;
        loop {
            let changed = writable.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            match transport
                .write_feed_au(
                    feed.clone(),
                    id,
                    rid.clone(),
                    codec.clone(),
                    pending,
                    wallclock,
                    dimensions,
                )
                .await?
            {
                (sent, None) => {
                    if sent && has_media {
                        let trial = matches!(&reader.2, Reader::Video(input, _) if input.wants_picture());
                        writer.delivered.store(!trial, Ordering::Relaxed);
                    }
                    break;
                }
                (_, Some(au)) => pending = au,
            }
            changed.await;
            // The unread chain can replace a blocked delta. Keep an IDR until
            // admitted: the packetizer may reject its oversized successor.
            if let (Some((_, false)), Reader::Video(input, _)) = (&feed, &reader.2) {
                if input.queued_ordinary_keyframe() { break; }
            }
        }
        Ok(())
    };
    let result = tokio::select! {
        biased;
        _ = paused.changed() => Ok(()),
        result = writing => result,
    };
    (reader, Some(result))
}

pub(crate) struct Output {
    pub id: Uuid,
    pub source: Uuid,
    #[cfg(feature = "capture")]
    pub trial_attempt: Option<video::Video>,
    #[cfg(feature = "capture")]
    pub failed_picture_encoders: Vec<CarrierFamily>,
    /// Whether the latest video batch actually sent was a compatible floor for another AV1 trial.
    pub delivered: Arc<std::sync::atomic::AtomicBool>,
    pub stream: String,
    external_packetizer: Option<tokio::sync::oneshot::Receiver<Packetizer>>,

    source_codec: RtpCodec,
    can_receive_large_h264: Arc<AtomicBool>,
    carrier_supply: Option<RtpCodec>,
    pub(crate) carrier_picture: Option<video::Video>,
    rejected_carrier: Option<(video::Video, Vec<CarrierFamily>)>,
    encoder_formats: Arc<[crate::capture::VideoCodec]>,
    negotiated: watch::Sender<Option<Vec<RtpCodecParameters>>>,
    paused: watch::Sender<bool>,
    pub(crate) network_muted: bool,
    encodings: Vec<Encoding>,
    task: JoinHandle<()>,
    feedback: JoinHandle<()>,
    reports: OutputStreams,
}
impl Output {
    pub async fn new(
        pc: &Transport,
        source: &Source,
        stream: String,
        pair: Uuid,
        key: TrackKey,
        events: mpsc::Sender<crate::peer::Event>,
        reports: OutputStreams,
        preserve_layers: bool,
        can_receive_large_h264: bool,
        paused: bool,
    ) -> Result<Self> {
        Self::attach(pc, source, stream, pair, key, events, reports, preserve_layers, can_receive_large_h264, paused, None, None).await
    }

    #[cfg(feature = "capture")]
    pub(crate) async fn new_carrier_supply(
        pc: &Transport,
        source: &Source,
        codec: RtpCodec,
        pair: Uuid,
        key: TrackKey,
        events: mpsc::Sender<crate::peer::Event>,
        reports: OutputStreams,
        can_receive_large_h264: bool,
    ) -> Result<Self> {
        Self::attach(pc, source, Uuid::new_v4().to_string(), pair, key, events, reports,
            false, can_receive_large_h264, true, None, Some(codec)).await
    }

    async fn attach(
        pc: &Transport, source: &Source, stream: String, pair: Uuid, key: TrackKey,
        events: mpsc::Sender<crate::peer::Event>, reports: OutputStreams,
        preserve_layers: bool, can_receive_large_h264: bool, paused: bool, retained: Option<RetainedVideo>, carrier_supply: Option<RtpCodec>,
    ) -> Result<Self> {
        let can_receive_large_h264 = retained.as_ref()
            .map(|old| old.can_receive_large_h264.clone())
            .unwrap_or_else(|| Arc::new(AtomicBool::new(can_receive_large_h264)));
        let adaptive = source.video().is_some()
            && match &source.origin {
                #[cfg(any(feature = "capture", test))]
                SourceOrigin::Local | SourceOrigin::Capture(_) => true,
                SourceOrigin::Incoming { .. } => super::derived_codec(source.codec()).is_some(),
            };
        let id = retained.as_ref().map_or_else(Uuid::new_v4, |old| old.output);
        let ssrc = u32::from_be_bytes(id.as_bytes()[..4].try_into().unwrap());
        let supplied = source.layers.as_ref().filter(|_| preserve_layers);
        #[cfg(any(feature = "capture", test))]
        if matches!(
            source.origin,
            SourceOrigin::Local | SourceOrigin::Capture(_)
        ) {
            anyhow::ensure!(
                supplied.is_none_or(video::Layers::has_feed),
                "local source has no surviving supplied encoding"
            );
        }
        let supply = supplied.map(video::Layers::snapshot);
        let rids = supply
            .as_ref()
            .map(|layers| layers.iter().map(|(rid, _)| rid.clone()).collect())
            .unwrap_or_else(|| vec![String::new()]);
        let (mut feedback_rx, writable, stream) = if retained.is_some() {
            pc.replace_output_feedback(id, source.codec().clone()).await?
        } else if let Some(codec) = &carrier_supply {
            pc.add_carrier_output(id, codec.clone(), stream).await?
        } else {
            pc.add_output(id, source.codec().clone(), source.kind, stream, rids.clone()).await?
        };
        let (mut saved_packets, formats, active) = match retained {
            Some(old) => (Some((old.report, old.packets)), Some(old.formats), old.active),
            None => (None, None, !adaptive),
        };
        let mut external_packetizer = None;
        let mut encodings = Vec::new();
        let mut readers = Vec::new();
        for (index, rid) in rids.into_iter().enumerate() {
            let ssrc = ssrc.wrapping_add(index as u32 * 2);
            let (input, reader, report) = match &source.feed {
                SourceFeed::Rtp { report, .. } => {
                    let (packets, rx) = mpsc::channel(RTP_PACKETS);
                    (
                        Input::Rtp(packets),
                        Reader::Rtp(source.codec().clone(), rx),
                        report.clone(),
                    )
                }
                SourceFeed::Video(video) | SourceFeed::Carrier { floor: video, .. } => {
                    let (report, packets) = if let Some(saved) = saved_packets.take() {
                        saved
                    } else {
                        let report: super::SourceReport = Default::default();
                        let packets = Packetizer::for_output(
                            source.codec(), 0, ssrc, video.time(), report.clone(), Some(can_receive_large_h264.clone()),
                        )?;
                        (report, packets)
                    };
                    let return_to = source.is_external_video().then(|| {
                        let (send, receive) = tokio::sync::oneshot::channel();
                        external_packetizer = Some(receive);
                        send
                    });
                    let packets = VideoPackets { packets: Some(packets), return_to };
                    let input = match &supply {
                        Some(layers) => layers
                            .iter()
                            .find(|(id, _)| *id == rid)
                            .and_then(|(_, video)| video.as_ref())
                            .map_or_else(
                                || video::Input::new(video.time(), video.changed()),
                                video::Video::subscribe,
                            ),
                        None if carrier_supply.is_some() => {
                            video.subscribe_as(video::Subscription::Carrier)
                        }
                        None if source.layers.is_some()
                            && matches!(source.origin, SourceOrigin::Incoming { .. }) =>
                        {
                            video.subscribe_as(video::Subscription::Switchable)
                        }
                        None => video.subscribe(),
                    };
                    // Adaptive sources wait for confirmed transport demand. A relay
                    // without a decoder can directly consume its original AU feed.
                    input.set_active(active && !paused);
                    (
                        Input::Video(input.clone()),
                        Reader::Video(input, packets),
                        report,
                    )
                }
            };
            reports.0.lock().unwrap().insert(
                ssrc,
                OutputStream {
                    report,
                    clock: source.video().map(video::Video::time),
                },
            );
            encodings.push(Encoding {
                rid: rid.clone(),
                ssrc,
                input,
            });
            readers.push((ssrc, rid, reader));
        }
        let video_readers = encodings
            .iter()
            .filter_map(|encoding| match &encoding.input {
                Input::Video(input) => Some((encoding.rid.clone(), Arc::downgrade(input))),
                Input::Rtp(_) => None,
            })
            .collect::<Vec<_>>();
        if !video_readers.is_empty() {
            pc.observe_video_readers(id, video_readers).await;
        }
        let (negotiated, mut format) = watch::channel(formats);
        let source_id = source.id;
        let feedback_inputs = encodings.clone();
        let feedback = tokio::spawn(async move {
            while let Some(rid) = feedback_rx.recv().await {
                if let Some(Encoding { input: Input::Video(input), .. }) =
                    feedback_inputs.iter().find(|encoding| encoding.rid == rid)
                {
                    input.request_keyframe();
                }
            }
        });
        let (paused, pause) = watch::channel(paused);
        let delivered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer = Arc::new(Writer {
            delivered: delivered.clone(),
            transport: pc.clone(),
            reports: reports.clone(),
            clock_rate: source.codec().clock_rate,
            output: id,
            writable,
            paused: pause,
        });
        let reversible = carrier_supply.is_some();
        let mut writes = readers
            .into_iter()
            .map(|reader| write(reader, writer.clone()))
            .collect::<FuturesUnordered<_>>();
        let task = tokio::spawn(async move {
            let result = async {
                loop {
                    tokio::select! {
                        changed = format.changed() => {
                            if changed.is_err() { break; }
                            anyhow::ensure!(reversible || format.borrow().is_some(), "encoded codec no longer negotiated");
                        }
                        next = writes.next(), if format.borrow().is_some() => {
                            let Some((reader,result))=next else {break};
                            if let Some(result)=result {result?;writes.push(write(reader,writer.clone()));}
                        }
                    }

                }
                Ok::<_, anyhow::Error>(())
            }
            .await;
            if let Err(error) = result {
                let failure = crate::diagnostics::encoded_output_failure(pair, id, &error);
                log::warn!(target: "piik.rtc", "{failure}");
                let _ = events
                    .send(crate::peer::Event::OutputFailed {
                        pair,
                        key,
                        source: source_id,
                        output: id,
                    })
                    .await;
            }
        });
        Ok(Self {
            id,
            #[cfg(feature = "capture")]
            trial_attempt: None,
            #[cfg(feature = "capture")]
            failed_picture_encoders: Vec::new(),
            delivered,
            source: source.id,
            stream,
            external_packetizer,
            source_codec: source.codec().clone(),
            can_receive_large_h264,
            carrier_supply,
            carrier_picture: None,
            rejected_carrier: None,
            encoder_formats: source.encoder_snapshot(),
            negotiated,
            paused,
            network_muted: false,
            encodings,
            task,
            feedback,
            reports,
        })
    }
    pub fn accepts_external_replacement(&self, source: &Source) -> bool {
        self.external_packetizer.is_some()
            && source.is_external_video()
            && self.source_codec == *source.codec()
            && self.video_input().is_some()
            && self.codecs().iter().any(|p| super::compatible(source.codec(), &p.rtp_codec))
    }

    pub async fn replace_external(mut self, pc: &Transport, source: &Source, pair: Uuid,
        key: TrackKey, events: mpsc::Sender<crate::peer::Event>,
    ) -> Result<Self> {
        // Preserve the most recent demand before stop closes this generation's readers.
        let active = self.video_input().and_then(|old| old.upgrade()).is_some_and(|i| i.is_active());
        let paused = *self.paused.borrow();
        self.stop_tasks().await;
        let next = async {
            let packets = self.external_packetizer.take().context("missing external video reader")?
                .await.context("external reader did not return its RTP clock")?;
            let ssrc = self.encodings[0].ssrc;
            let report = self.reports.0.lock().unwrap().get(&ssrc).context("missing retained SSRC")?.report.clone();
            let retained = RetainedVideo {
                output: self.id, packets, report, can_receive_large_h264: self.can_receive_large_h264.clone(),
                formats: self.codecs(), active,
            };
            Self::attach(pc, source, self.stream.clone(), pair, key, events,
                self.reports.clone(), false, self.can_receive_large_h264(), paused, Some(retained), None).await
        }.await;
        if next.is_err() { self.retire(pc).await; }
        next
    }

    pub fn rtp_sink(&self) -> Option<mpsc::Sender<rtp::Packet>> {
        if self.negotiated.borrow().is_none() || *self.paused.borrow() {
            return None;
        }
        match &self.encodings.first()?.input {
            Input::Rtp(packets) => Some(packets.clone()),
            Input::Video(_) => None,
        }
    }
    pub fn video_input(&self) -> Option<Weak<video::Input>> {
        let encoding = self.encodings.first()?;
        if !encoding.rid.is_empty() {
            return None;
        }
        match &encoding.input {
            Input::Video(input) => Some(Arc::downgrade(input)),
            Input::Rtp(_) => None,
        }
    }
    pub fn diagnostic_encoder_limitations(&self) -> Vec<serde_json::Value> {
        #[cfg(feature = "capture")]
        {
            self.encodings.iter().filter_map(|encoding| {
                let Input::Video(input) = &encoding.input else { return None };
                let (video, reading) = input.current_limitation()?;
                Some(serde_json::json!({
                    "rid": encoding.rid,
                    "encoderId": reading.encoder,
                    "format": video.codec().map(diagnostic_format),
                    "implementation": video.implementation(),
                    "durationsMs": reading.observation.durations,
                    "processingSinceMs": reading.observation.processing_since,
                }))
            }).collect()
        }
        #[cfg(not(feature = "capture"))]
        Vec::new()
    }
    #[cfg(feature = "capture")]
    pub fn video_inputs(&self) -> Vec<(String, Weak<video::Input>)> {
        self.encodings
            .iter()
            .filter_map(|encoding| match &encoding.input {
                Input::Video(input) => Some((encoding.rid.clone(), Arc::downgrade(input))),
                Input::Rtp(_) => None,
            })
            .collect()
    }
    #[cfg(feature = "capture")]
    pub fn encoding_failed(&self, video: &video::Video, layers: Option<&video::Layers>) -> bool {
        let fail = |exhausted: Option<bool>| {
            for encoding in &self.encodings {
                if let Input::Video(input) = &encoding.input {
                    if exhausted.is_some() {
                        input.retire(video);
                    } else {
                        input.failed(video);
                    }
                }
            }
            // The inventory includes failures predating this output. Unbound
            // RID readers must not keep an exhausted local supply alive.
            exhausted.unwrap_or_else(|| {
                self.encodings.iter().all(
                    |encoding| matches!(&encoding.input, Input::Video(input) if input.is_closed()),
                )
            })
        };
        // The inventory check and selection change share its lock so a quality
        // rebuild cannot reinstall the feed between them.
        layers.map_or_else(
            || fail(None),
            |layers| layers.with_retired(video, |exhausted| fail(Some(exhausted))),
        )
    }
    pub fn select_layers(
        &self,
        source: &Source,
        demand: video::EncodingDemand,
        now: std::time::Instant,
    ) -> Result<()> {
        let input = self.video_input().and_then(|input| input.upgrade());
        let ordinary_return = input.as_ref().is_some_and(|input| input.returning_ordinary());
        let layers = source.filtered_video_supply(|video| {
            if ordinary_return {
                self.has_floor(video)
            } else {
                self.can_forward_video(video)
            }
        }, input.as_ref().map(|_| now));
        if let Some(input) = input {
            layers.select(&input, demand, now)
        } else {
            let inputs = self
                .encodings
                .iter()
                .filter_map(|encoding| match &encoding.input {
                    Input::Video(input) => Some((encoding.rid.clone(), input.clone())),
                    _ => None,
                })
                .collect::<Vec<_>>();
            layers.supply(&inputs, demand, now)
        }
    }
    pub fn codecs(&self) -> Vec<RtpCodecParameters> {
        self.negotiated.borrow().clone().unwrap_or_default()
    }
    #[cfg(feature = "capture")]
    pub fn encoding_codecs(&self) -> Vec<RtpCodecParameters> {
        let mut codecs = self.codecs();
        if self.wants_picture() {
            codecs.retain(|format| self.picture_encoder_available(&format.rtp_codec));
        }
        codecs
    }
    pub async fn prepare_picture(&mut self, pc: &Transport) -> Result<()> {
        for encoding in &self.encodings {
            if let Input::Video(input) = &encoding.input {
                input.mark_trial();
            }
        }
        pc.picture_output(
            self.id,
            self.video_input().context("missing trial video reader")?,
        )
        .await
    }
    #[cfg(feature = "capture")]
    pub fn restore_removed_format(&self) {
        let Some(input) = self.video_input().and_then(|i| i.upgrade()) else {
            return;
        };
        let Some(feed) = input.presented_feed() else {
            return;
        };
        if feed.codec().is_some_and(|actual| {
            self.codecs()
                .iter()
                .any(|p| input.accepts_trial_packet(&feed, actual, &p.rtp_codec))
        }) {
            return;
        }
        input.resume_ordinary(Some(&feed));
    }
    #[cfg(feature = "capture")]
    pub fn same_capture_encoding(&self, source: &Source) -> bool {
        matches!(&source.origin, SourceOrigin::Capture(formats) if Arc::ptr_eq(&self.encoder_formats, formats))
    }

    #[cfg(feature = "capture")]
    pub fn refresh_picture_candidates(&mut self, source: &Source) {
        if self.same_capture_encoding(source) { return; }
        self.encoder_formats = source.encoder_snapshot();
        self.trial_attempt = None;
        self.failed_picture_encoders.clear();
        self.rejected_carrier = None;
        if let Some(input) = self.video_input().and_then(|i| i.upgrade()) {
            if let Some(feed) = input.presented_feed() {
                if source.codec().is_picture_family() || feed.codec().is_some_and(|codec| !self.permits_picture_family(codec)) {
                    input.resume_ordinary(Some(&feed));
                }
            }
        }
    }

    fn permits_picture_family(&self, codec: &RtpCodec) -> bool {
        if let Some(picture) = &self.carrier_picture {
            return picture.codec().is_some_and(|actual| super::picture_compatible(actual, codec));
        }
        #[cfg(feature = "capture")]
        if !self.picture_encoder_available(codec) { return false; }
        self.encoder_formats.iter().any(|family| family.is_picture_candidate()
            && family.matching_format().mime_type.eq_ignore_ascii_case(&codec.mime_type))
    }

    #[cfg(feature = "capture")]
    pub fn picture_encoder_available(&self, codec: &RtpCodec) -> bool {
        codec.carrier_family().is_none_or(|family| !self.failed_picture_encoders.contains(&family))
    }

    pub(crate) fn reject_carrier(&mut self, floor: &video::Video, family: CarrierFamily) {
        let rejection = self.rejected_carrier.get_or_insert_with(|| (floor.clone(), Vec::new()));
        if !rejection.0.same(floor) {
            *rejection = (floor.clone(), Vec::new());
        }
        if !rejection.1.contains(&family) {
            rejection.1.push(family);
        }
    }

    pub(crate) fn rejected_carrier(&self, floor: &video::Video, family: CarrierFamily) -> bool {
        self.rejected_carrier.as_ref().is_some_and(|(generation, families)| {
            generation.same(floor) && families.contains(&family)
        })
    }

    pub fn has_trial_codec(&self) -> bool {
        self.codecs()
            .iter()
            .any(|p| self.permits_picture_family(&p.rtp_codec) && super::picture_compatible(&p.rtp_codec, &p.rtp_codec))
    }

    pub fn has_floor(&self, source: &video::Video) -> bool {
        source.fits_receiver(self.can_receive_large_h264()) && self.floor_format_negotiated(source)
    }

    pub(crate) fn floor_format_negotiated(&self, source: &video::Video) -> bool {
        source.codec().is_some_and(|codec| {
            self.codecs()
                .iter()
                .any(|p| super::compatible(codec, &p.rtp_codec))
        })
    }
    pub fn wants_picture(&self) -> bool {
        self.video_input()
            .and_then(|i| i.upgrade())
            .is_some_and(|i| i.wants_picture())
    }

    pub(crate) fn set_large_h264_capability(&self, can_receive: bool) {
        self.can_receive_large_h264.store(can_receive, Ordering::Relaxed);
    }

    pub(crate) fn can_receive_large_h264(&self) -> bool {
        self.can_receive_large_h264.load(Ordering::Relaxed)
    }

    pub(crate) fn can_forward_video(&self, video: &video::Video) -> bool {
        video.fits_receiver(self.can_receive_large_h264())
            && self.can_forward(video.codec().unwrap_or(&self.source_codec))
    }

    pub fn can_forward(&self, codec: &RtpCodec) -> bool {
        if self.wants_picture() && !self.permits_picture_family(codec) { return false; }
        self.negotiated.borrow().as_ref().map_or_else(
            || super::compatible(codec, &self.source_codec),
            |formats| {
                formats
                    .iter()
                    .any(|format| super::compatible(codec, &format.rtp_codec))
            },
        )
    }
    #[cfg(feature = "capture")]
    pub fn picture_receive_points(&self) -> Vec<(&'static str, u8, u8, u8)> {
        let mut points: Vec<_> = self.negotiated.borrow().as_deref().unwrap_or_default().iter()
            .filter_map(|p| {
                let codec = &p.rtp_codec;
                if codec.mime_type.eq_ignore_ascii_case("video/AV1") {
                    super::av1::OperatingPoint::receive(codec).map(|p| ("AV1", p.profile, p.level, p.tier))
                } else if codec.mime_type.eq_ignore_ascii_case("video/H265") {
                    super::hevc::main_tier_level(codec).map(|level| ("H265", 1, level, 0))
                } else { None }
            }).collect();
        points.sort_unstable();
        points.dedup();
        points
    }
    pub(crate) fn has_negotiated_format(&self) -> bool {
        self.negotiated.borrow().is_some()
    }

    pub fn confirm(
        &self,
        codecs: Option<Vec<RtpCodecParameters>>,
        capture: Option<&Source>,
    ) -> bool {
        if let Some(candidate) = &self.carrier_supply {
            let codecs: Vec<_> = codecs.unwrap_or_default().into_iter()
                .filter(|format| super::compatible(candidate, &format.rtp_codec))
                .collect();
            let available = !codecs.is_empty();
            self.set_paused(!available);
            self.negotiated.send_replace(available.then_some(codecs));
            return available;
        }
        let original = capture.map(Source::codec).unwrap_or(&self.source_codec);
        let candidates = capture
            .map(Source::encoder_candidates)
            .unwrap_or(&self.encoder_formats);
        let codecs = codecs.unwrap_or_default();
        let viable = codecs.iter().any(|p| {
            super::compatible(original, &p.rtp_codec)
                || candidates.iter().any(|c| {
                    let format = c.encoder_format();
                    // An optional upgrade cannot stand in for a missing primary.
                    (!c.is_picture_candidate() || format.mime_type.eq_ignore_ascii_case(&original.mime_type))
                        && super::compatible(&format, &p.rtp_codec)
                })
        });
        if !viable {
            log::warn!(target: "piik.rtc", "Native output negotiation rejected: output={} source={} negotiated={}",
                self.id, diagnostic_format(original),
                serde_json::Value::Array(codecs.iter().map(|format| diagnostic_format(&format.rtp_codec)).collect()));
        }
        // Another simulcast layer can use a different negotiated H.264 profile.
        // Each access unit still needs a compatible payload type at send time.
        let codecs = viable.then(|| {
            codecs
                .into_iter()
                .filter(|format| {
                    super::compatible(original, &format.rtp_codec)
                        || self.carrier_picture.as_ref().and_then(video::Video::codec)
                            .is_some_and(|actual| super::picture_compatible(actual, &format.rtp_codec))
                        || candidates
                            .iter()
                            .any(|c| super::compatible(&c.encoder_format(), &format.rtp_codec))
                        || ((capture.is_some() || original.mime_type.eq_ignore_ascii_case(&format.rtp_codec.mime_type))
                            && super::supported(&format.rtp_codec, super::MediaKind::Video))
                })
                .collect()
        });
        let available = codecs.is_some();
        self.negotiated.send_replace(codecs);
        available
    }
    pub fn set_paused(&self, paused: bool) {
        let paused = paused || self.network_muted;
        if self.paused.send_if_modified(|current| {
            if *current == paused {
                return false;
            }
            *current = paused;
            true
        }) && paused
        {
            for encoding in &self.encodings {
                if let Input::Video(input) = &encoding.input {
                    input.set_active(false);
                }
            }
        }
    }
    async fn stop_tasks(&mut self) {
        for encoding in &self.encodings {
            if let Input::Video(input) = &encoding.input {
                input.close();
            }
        }
        self.task.abort();
        self.feedback.abort();
        let _ = (&mut self.task).await;
        let _ = (&mut self.feedback).await;
    }
    pub async fn close(mut self, pc: &Transport) {
        self.stop_tasks().await;
        self.retire(pc).await;
    }
    async fn retire(self, pc: &Transport) {
        let _ = pc.retire_output(self.id).await;
        let mut reports = self.reports.0.lock().unwrap();
        for encoding in &self.encodings {
            reports.remove(&encoding.ssrc);
        }
    }
}

// These formats come from the local AU parser or normalized SDK payloads,
// not raw SDP. Retain only normalized codec fields relevant to matching.
pub(crate) fn diagnostic_format(codec: &RtpCodec) -> serde_json::Value {
    let profile = super::fmtp(codec, "profile-level-id")
        .and_then(|value| u32::from_str_radix(value, 16).ok()).map(|value| format!("{value:06x}"));
    let packetization = super::fmtp(codec, "packetization-mode").and_then(|value| value.parse::<u8>().ok());
    let mut format = serde_json::json!({"mime": codec.mime_type, "clock_rate": codec.clock_rate,
        "profile_level_id": profile, "packetization_mode": packetization});
    let keys = if codec.mime_type.eq_ignore_ascii_case("video/AV1") {
        ["profile", "level-idx", "tier"]
    } else if codec.mime_type.eq_ignore_ascii_case("video/H265") {
        ["profile-id", "level-id", "tier-flag"]
    } else {
        return format;
    };
    for key in keys {
        format[key] = serde_json::json!(super::fmtp(codec, key)
            .and_then(|value| value.parse::<u8>().ok()));
    }
    format
}

#[cfg(test)]
mod delivery_tests {
    use super::*;
    use crate::media::{clock::SourceTime, EncodedFrame};
    use rtc_shared::time::SystemInstant;
    use std::time::{Duration, Instant};

    #[test]
    fn submitted_h264_idr_pairs_follow_the_output_across_feeds() -> Result<()> {
        // The 16x16 libx264 parameter sets and IDR slice from media/h264.rs.
        let idr: &[u8] = &[
            0, 0, 1, 0x67, 0x64, 0, 0x1f, 0xac, 0xd9, 0x5e, 0xc0, 0x44, 0, 0, 3, 0, 4, 0, 0, 3,
            0, 8, 0x3c, 0x60, 0xc6, 0x58, 0, 0, 1, 0x68, 0xeb, 0xe3, 0xcb, 0x22, 0xc0,
            0, 0, 1, 0x65, 0x88, 0x84, 0, 0x15, 0xff, 0xfe, 0xf7, 0xc9, 0xef, 0xc0, 0xa6, 0xeb, 0xdb, 0xdf, 0x81,
        ];
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let first = video::Video::new(time.clone(), Default::default());
        let next = video::Video::new(time.clone(), Default::default());
        let codec = RtpCodec::h264([0x64, 0, 0x1f]);
        first.set_codec(codec.clone())?;
        next.set_codec(codec.clone())?;
        let mut sender = Packetizer::new(&codec, 96, 7, time, Default::default())?;
        let mut totals = crate::diagnostics::SubmittedH264Idrs::default();
        let mut payload = 0;
        for (ms, feed, bytes, keyframe, confirmed, pairs) in [
            (490, &first, idr, true, 1, 0),
            (510, &next, idr, true, 2, 1),
            (530, &next, idr, true, 3, 2),
            (550, &next, &[0x41, 0xe0], false, 3, 2), // Retains the previous dimensions.
            (570, &next, idr, true, 4, 2),
            (590, &next, &[0x65, 0x88, 0x84], true, 4, 2), // No matching parameter sets.
            (610, &next, idr, true, 5, 2),
        ] {
            let frame = Arc::new(EncodedFrame {
                bytes: bytes.to_vec(), keyframe, presentation_time: epoch + Duration::from_millis(ms), vp8: None,
            });
            let packets = sender.packetize_source(feed, &frame)?;
            let len = packets.iter().map(|packet| packet.payload.len()).sum::<usize>();
            assert!(len > 0);
            if bytes == idr { payload += len as u64; }
            totals.record(&codec.mime_type, keyframe, sender.dimensions, len, ms);
            assert_eq!(totals.first_elapsed_ms, Some(490));
            assert_eq!((totals.confirmed, totals.adjacent_pairs, totals.payload_bytes), (confirmed, pairs, payload));
        }
        Ok(())
    }

    #[tokio::test]
    async fn large_h264_reader_waits_for_independent_recovery() -> Result<()> {
        let epoch = Instant::now();
        let time = SourceTime::local(epoch, SystemInstant::now(epoch));
        let video = video::Video::new(time.clone(), Default::default());
        let codec = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        video.set_codec(codec.clone())?;
        let input = video.subscribe();
        input.set_active(true);
        let mut reader = Reader::Video(input, VideoPackets {
            packets: Some(Packetizer::for_output(
                &codec, 96, 7, time, Default::default(), Some(Arc::new(AtomicBool::new(false))),
            )?),
            return_to: None,
        });
        let frame = |ms, keyframe, bytes| EncodedFrame {
            bytes, keyframe, presentation_time: epoch + Duration::from_millis(ms), vp8: None,
        };
        let mut oversized = vec![0x65];
        oversized.resize(3_000_000, 0xa5);
        video.write(frame(0, true, oversized));
        video.write(frame(20, false, vec![0x61, 0xa5, 0xa5]));
        let mut next = std::pin::pin!(reader.recv());
        assert!(futures_util::poll!(&mut next).is_pending());
        assert!(!video.fits_receiver(false));

        video.write(frame(40, false, vec![0x61, 0xa5, 0xa5]));
        assert!(futures_util::poll!(&mut next).is_pending());
        video.write(frame(60, true, vec![0x65, 0xa5, 0xa5]));
        let (_, _, packets, _) = next.await.context("missing compatible picture")??;
        assert_eq!(&packets[0].payload[..], &[0x65, 0xa5, 0xa5]);
        Ok(())
    }
}

#[cfg(test)]
mod diagnostics_tests {
    use super::*;

    #[test]
    fn diagnostic_hevc_format_retains_numeric_profile_tier_level() {
        let mut codec = RtpCodec {
            mime_type: "video/H265".into(),
            sdp_fmtp_line: "profile-id=1;level-id=120;tier-flag=0;sprop-vps=private-bits".into(),
            ..Default::default()
        };
        let format = diagnostic_format(&codec);
        assert_eq!(format["profile-id"], 1);
        assert_eq!(format["level-id"], 120);
        assert_eq!(format["tier-flag"], 0);
        assert!(!format.to_string().contains("private-bits"));
        codec.sdp_fmtp_line = "profile-id=private;level-id=256;tier-flag=-1".into();
        let format = diagnostic_format(&codec);
        for key in ["profile-id", "level-id", "tier-flag"] {
            assert!(format[key].is_null());
        }
    }

    #[test]
    fn rejected_output_format_keeps_profile_without_sdp_or_extension_fields() {
        let mut actual = RtpCodec::h264([0x4d, 0, 0x1f]);
        actual.sdp_fmtp_line.push_str(";sprop-parameter-sets=private-bits;url=https://private.invalid;cookie=private-cookie");
        assert_eq!(diagnostic_format(&actual), serde_json::json!({
            "mime": "video/H264", "clock_rate": 90000,
            "profile_level_id": "4d001f", "packetization_mode": 1,
        }));
        actual.sdp_fmtp_line = "profile-level-id=private-profile;packetization-mode=private-mode".into();
        let text = diagnostic_format(&actual).to_string();
        assert!(!text.contains("private"));
        assert_eq!(diagnostic_format(&actual)["profile_level_id"], serde_json::Value::Null);
    }
}
