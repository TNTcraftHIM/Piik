//! One admitted output owns its sender and each negotiated encoding's RTP clock.
use super::{
    packetizer::Packetizer, video, OutputStream, OutputStreams, Source, SourceFeed, SourceOrigin,
    TrackKey, RTP_PACKETS,
};
use crate::media::{RtpCodec, RtpCodecParameters};
use crate::peer::transport::Transport;
use anyhow::Result;
use futures_util::{stream::FuturesUnordered, StreamExt};
use rtc_rtp as rtp;
use std::sync::Arc;
use std::sync::Weak;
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

enum Reader {
    Rtp(RtpCodec, mpsc::Receiver<rtp::Packet>),
    Video(Arc<video::Input>, Packetizer),
}
impl Reader {
    async fn recv(&mut self) -> Option<Result<(RtpCodec, Vec<rtp::Packet>, Option<(u32, u32)>)>> {
        match self {
            Self::Rtp(codec, rx) => rx
                .recv()
                .await
                .map(|packet| Ok((codec.clone(), vec![packet], None))),
            Self::Video(input, packetizer) => {
                input.recv_with_source().await.map(|(video, frame)| {
                    let codec = video
                        .codec()
                        .ok_or_else(|| {
                            anyhow::anyhow!("video representation has no encoded format")
                        })?
                        .clone();
                    let packets = packetizer.packetize_source(&video, &frame)?;
                    Ok((codec, packets, packetizer.dimensions))
                })
            }
        }
    }
}

struct Writer {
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
    let mut paused = writer.paused.clone();
    if *paused.borrow_and_update() {
        return (reader, Some(Ok(())));
    }
    let (ssrc, rid) = (reader.0, reader.1.clone());
    let (id, clock_rate) = (writer.output, writer.clock_rate);
    let (transport, output_reports, writable) =
        (&writer.transport, &writer.reports, &writer.writable);
    let writing = async {
        let (codec, packets, dimensions) = packets?;
        let timestamp = packets.first().map(|p| p.header.timestamp).unwrap_or(0);
        let wallclock = {
            let streams = output_reports.0.lock().unwrap();
            let stream = &streams[&ssrc];
            let report = stream.report.lock().unwrap();
            report
                .as_ref()
                .and_then(|(sr, at)| {
                    if let Some(clock) = &stream.clock {
                        return clock.projected(*at).map(|(at, _)| at);
                    }
                    let ticks = timestamp.wrapping_sub(sr.rtp_time) as i32;
                    let duration = std::time::Duration::from_nanos(
                        u64::from(ticks.unsigned_abs()) * 1_000_000_000 / u64::from(clock_rate),
                    );
                    let projected = if ticks >= 0 {
                        *at + duration
                    } else {
                        *at - duration
                    };
                    Some(projected)
                })
                .unwrap_or_else(std::time::Instant::now)
        };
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
                .write_au(
                    id,
                    rid.clone(),
                    codec.clone(),
                    pending,
                    wallclock,
                    dimensions,
                )
                .await?
            {
                None => break,
                Some(au) => pending = au,
            }
            changed.await;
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
    pub stream: String,

    source_codec: RtpCodec,
    encoder_codec: Option<RtpCodec>,
    negotiated: watch::Sender<Option<Vec<RtpCodecParameters>>>,
    paused: watch::Sender<bool>,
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
        paused: bool,
    ) -> Result<Self> {
        let adaptive = source.video().is_some()
            && match &source.origin {
                #[cfg(any(feature = "capture", test))]
                SourceOrigin::Local => true,
                SourceOrigin::Incoming { .. } => super::derived_codec(source.codec()).is_some(),
            };
        let id = Uuid::new_v4();
        let ssrc = u32::from_be_bytes(id.as_bytes()[..4].try_into().unwrap());
        let supplied = source.layers.as_ref().filter(|_| preserve_layers);
        #[cfg(any(feature = "capture", test))]
        if matches!(source.origin, SourceOrigin::Local) {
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
        let (mut feedback_rx, writable, stream) = pc
            .add_output(
                id,
                source.codec().clone(),
                source.kind,
                stream.clone(),
                rids.clone(),
            )
            .await?;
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
                SourceFeed::Video(video) => {
                    let report: super::SourceReport = Default::default();
                    let packetizer = Packetizer::new(
                        source.codec(),
                        0, // The writer applies this sender's negotiated payload type.
                        ssrc,
                        video.time(),
                        report.clone(),
                    )?;
                    let input = match &supply {
                        Some(layers) => layers
                            .iter()
                            .find(|(id, _)| *id == rid)
                            .and_then(|(_, video)| video.as_ref())
                            .map_or_else(
                                || video::Input::new(video.time(), video.changed()),
                                video::Video::subscribe,
                            ),
                        None => video.subscribe(),
                    };
                    // Adaptive sources wait for confirmed transport demand. A relay
                    // without a decoder can directly consume its original AU feed.
                    input.set_active(!adaptive && !paused);
                    (
                        Input::Video(input.clone()),
                        Reader::Video(input, packetizer),
                        report,
                    )
                }
            };
            reports.0.lock().unwrap().insert(
                ssrc,
                OutputStream {
                    report,
                    clock: match &source.feed {
                        SourceFeed::Video(video) => Some(video.time()),
                        SourceFeed::Rtp { .. } => None,
                    },
                },
            );
            encodings.push(Encoding {
                rid: rid.clone(),
                ssrc,
                input,
            });
            readers.push((ssrc, rid, reader));
        }
        let (negotiated, mut format) = watch::channel(None::<Vec<RtpCodecParameters>>);
        let source_id = source.id;
        let upstream = source.clone();
        let feedback_inputs = encodings.clone();
        let feedback = tokio::spawn(async move {
            while let Some(rid) = feedback_rx.recv().await {
                if let Some(encoding) = feedback_inputs.iter().find(|encoding| encoding.rid == rid)
                {
                    match &encoding.input {
                        Input::Rtp(_) => upstream.request_keyframe(),
                        Input::Video(input) => input.request_keyframe(),
                    }
                }
            }
        });
        let (paused, pause) = watch::channel(paused);
        let writer = Arc::new(Writer {
            transport: pc.clone(),
            reports: reports.clone(),
            clock_rate: source.codec().clock_rate,
            output: id,
            writable,
            paused: pause,
        });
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
                            anyhow::ensure!(format.borrow().is_some(), "encoded codec no longer negotiated");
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
                eprintln!("Native encoded output failed: {error}");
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
            source: source.id,
            stream,
            source_codec: source.codec().clone(),
            encoder_codec: adaptive
                .then(|| super::encoding_codec(source.codec()))
                .flatten(),
            negotiated,
            paused,
            encodings,
            task,
            feedback,
            reports,
        })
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
        layers: &video::Layers,
        demand: video::EncodingDemand,
        now: std::time::Instant,
    ) -> Result<()> {
        let layers = video::Supply::new(layers.snapshot(), |video| {
            self.can_forward(video.codec().unwrap_or(&self.source_codec))
        });
        if let Some(input) = self.video_input().and_then(|input| input.upgrade()) {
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
    pub fn can_forward(&self, codec: &RtpCodec) -> bool {
        self.negotiated.borrow().as_ref().map_or_else(
            || super::compatible(codec, &self.source_codec),
            |formats| {
                formats
                    .iter()
                    .any(|format| super::compatible(codec, &format.rtp_codec))
            },
        )
    }
    pub fn confirm(
        &self,
        codecs: Option<Vec<RtpCodecParameters>>,
        capture: Option<&RtpCodec>,
    ) -> bool {
        let incumbent = |format: &RtpCodecParameters| {
            if let Some(current) = capture {
                return super::compatible(current, &format.rtp_codec)
                    || super::encoding_codec(current)
                        .is_some_and(|encoder| super::compatible(&encoder, &format.rtp_codec));
            }
            super::compatible(&self.source_codec, &format.rtp_codec)
                || self
                    .encoder_codec
                    .as_ref()
                    .is_some_and(|encoder| super::compatible(encoder, &format.rtp_codec))
        };
        let codecs = codecs
            .filter(|formats| formats.iter().any(incumbent))
            .map(|mut formats| {
                formats.retain(|format| {
                    incumbent(format)
                        || (capture.is_some() && super::encoding_codec(&format.rtp_codec).is_some())
                });
                formats
            });
        let available = codecs.is_some();
        self.negotiated.send_replace(codecs);
        available
    }
    pub fn set_paused(&self, paused: bool) {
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
    pub async fn close(self, pc: &Transport) {
        for encoding in &self.encodings {
            if let Input::Video(input) = &encoding.input {
                input.close();
            }
        }
        self.task.abort();
        self.feedback.abort();
        let _ = self.task.await;
        let _ = self.feedback.await;
        let _ = pc.retire_output(self.id).await;
        let mut reports = self.reports.0.lock().unwrap();
        for encoding in &self.encodings {
            reports.remove(&encoding.ssrc);
        }
    }
}
