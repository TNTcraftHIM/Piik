//! Shared real endpoint and Driver fixture. Encoded samples exercise transport, not playback.
use super::*;
use piik_core::wire::{FlowBinding, Kind};

pub(in crate::peer) struct Parent {
    pub(in crate::peer) feedback: Arc<tokio::sync::Mutex<mpsc::Receiver<String>>>,
    pub(in crate::peer) pair: Uuid,
    pub(in crate::peer) stream: String,
    pub(in crate::peer) audio: Uuid,
    pub(in crate::peer) video: Uuid,
    pub(in crate::peer) base: u32,
    pub(in crate::peer) keyframe_after_pli: usize,
    pub(in crate::peer) video_enabled: bool,
    pub(in crate::peer) video_codec: RtpCodec,
}
pub(in crate::peer) struct Fixture {
    pub(in crate::peer) withheld: HashSet<Uuid>,
    pub(in crate::peer) video_codec: RtpCodec,
    video_rids: Vec<String>,
    pub(in crate::peer) writable: HashMap<Uuid, Arc<Notify>>,
    pub(in crate::peer) plis: HashMap<Uuid, usize>,
    pub(in crate::peer) driver: Driver,
    pub(in crate::peer) events: mpsc::Receiver<Event>,
    pub(in crate::peer) commands: mpsc::Receiver<NativeEvent>,
    pub(in crate::peer) reported: Vec<Command>,
    pub(in crate::peer) sources: mpsc::Receiver<SourceReady>,
    pub(in crate::peer) remote_events: mpsc::Receiver<Event>,
    pub(in crate::peer) remote_sender: mpsc::Sender<Event>,
    pub(in crate::peer) remote: HashMap<Uuid, Transport>,
    pub(in crate::peer) remote_input: HashMap<Uuid, Arc<Channel>>,
    pub(in crate::peer) runtimes: Vec<transport::Runtime>,
    pub(in crate::peer) tracks: HashMap<String, Track>,
    pub(in crate::peer) packets: HashMap<String, Vec<rtp::Packet>>,
    pub(in crate::peer) reports: HashMap<u32, Vec<crate::media::SourceClockReport>>,
    pub(in crate::peer) parents: Vec<Parent>,
    pub(in crate::peer) tick: tokio::time::Interval,
    pub(in crate::peer) epoch: Instant,
    pub(in crate::peer) frame: u32,
    pub(in crate::peer) plans: Vec<PairInfo>,
    pub(in crate::peer) publication: PublicationInfo,
    pub(in crate::peer) sink: Uuid,
    pub(in crate::peer) _stop: watch::Sender<bool>,
}

impl Fixture {
    pub(in crate::peer) async fn new(video_codec: RtpCodec) -> Result<Self> {
        Self::with_video_rids(video_codec, vec![String::new()]).await
    }
    pub(in crate::peer) async fn with_video_rids(
        video_codec: RtpCodec,
        video_rids: Vec<String>,
    ) -> Result<Self> {
        let (commands, output) = mpsc::channel(256);
        let (events, input) = mpsc::channel(1024);
        let (ready, sources) = mpsc::channel(64);
        let (stop, cancel) = watch::channel(false);
        let (remote_sender, remote_events) = mpsc::channel(256);
        let fixed = server_udp::ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
        let driver = Driver {
            screen_copy: None,
            local_media: Default::default(),
            limited_copies: Default::default(),
            limited_readings: Default::default(),
            started: Instant::now(),
            transport: transport::Runtime::new(Some(fixed.clone())),
            session: Uuid::nil(),
            ice: vec![],
            server_udp: Some(fixed),
            commands,
            cancel,
            events,
            ready_sources: ready,
            bandwidth_changed: Arc::new(Notify::new()),
            admitted: HashSet::new(),
            pairs: HashMap::new(),
            resuming_pairs: Vec::new(),
            retiring_pair: None,
            retirement_failed: mpsc::channel(1).0,
            preparings: HashMap::new(),
            in_turn: Default::default(),
            publications: HashMap::new(),
            sources: HashMap::new(),
            #[cfg(feature = "capture")]
            local_producers: HashMap::new(),
            #[cfg(feature = "capture")]
            capture_audio: HashMap::new(),
            #[cfg(all(
                feature = "capture",
                any(target_os = "windows", target_os = "linux", target_os = "macos")
            ))]
            derived: HashMap::new(),
            preparation_updates: None,
            snapshot: watch::channel(None).1,
            relay: Relay::default(),
            bytes: Delivery::new(Uuid::nil()),
            inputs: input::Inputs::new(Uuid::nil(), watch::channel(None).1, None),
        };
        let publication = PublicationInfo {
            screen: Some(piik_core::wire::ScreenInfo {
                predecessor: None,
                direct_limit: None,
                source: Default::default(),
                title: None,
            }),
            id: Uuid::new_v4(),
            room_id: "room".into(),
            session_id: Uuid::new_v4(),
            user_id: Uuid::new_v4(),
            kind: Kind::Screen,
            paused: false,
            audience: Vec::new(),
            video_settings: Some(
                crate::capture::Settings {
                    degradation_preference:
                        piik_core::wire::DegradationPreference::Balanced,
                    width: 640,
                    height: 360,
                    fps: 30,
                    bitrate: 5_000_000,
                }
                .into(),
            ),
        };
        let mut f = Self {
            withheld: HashSet::new(),
            video_codec,
            video_rids,
            writable: HashMap::new(),
            plis: HashMap::new(),
            driver,
            events: input,
            commands: output,
            reported: vec![],
            sources,
            remote_events,
            remote_sender,
            remote: HashMap::new(),
            runtimes: vec![],
            remote_input: HashMap::new(),
            tracks: HashMap::new(),
            packets: HashMap::new(),
            reports: HashMap::new(),
            parents: vec![],
            tick: tokio::time::interval(Duration::from_millis(20)),
            epoch: Instant::now(),
            frame: 0,
            plans: vec![],
            publication,
            sink: Uuid::new_v4(),
            _stop: stop,
        };
        let first = f.add_remote(Uuid::new_v4()).await?;
        let second = f.add_remote(Uuid::new_v4()).await?;
        f.add_remote(f.sink).await?;
        let first_input = Uuid::new_v4();
        let second_input = Uuid::new_v4();
        let old_output = Uuid::new_v4();
        let warm_output = Uuid::new_v4();
        for (pair, flow, selected) in [(first, first_input, true), (second, second_input, false)] {
            f.plans.push(PairInfo {
                id: pair,
                peer_id: Uuid::new_v4(),
                udp_preparation: None,
                can_receive_large_h264: false,
                can_receive_video_layers: false,
                rooms: vec!["room".into()],
                incoming: vec![FlowBinding {
                    id: flow,
                    publication_id: f.publication.id,
                    input_flow_id: None,
                    presentation: false,
                    selected,
                }],
                outgoing: vec![],
            });
        }
        f.plans.push(PairInfo {
            id: f.sink,
            peer_id: Uuid::new_v4(),
            udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false,
            rooms: vec!["room".into()],
            incoming: vec![],
            outgoing: vec![
                FlowBinding {
                    id: old_output,
                    publication_id: f.publication.id,
                    input_flow_id: Some(first_input),
                    presentation: false,
                    selected: true,
                },
                FlowBinding {
                    id: warm_output,
                    publication_id: f.publication.id,
                    input_flow_id: Some(second_input),
                    presentation: false,
                    selected: false,
                },
            ],
        });
        f.driver
            .update(f.plans.clone(), vec![f.publication.clone()], vec![], vec![])
            .await;
        for (index, pair) in [first, second].into_iter().enumerate() {
            f.start_parent(pair, 500_000 + index as u32 * 900_000)
                .await?;
        }
        f.epoch = Instant::now();
        f.tick = tokio::time::interval(Duration::from_millis(20));
        Ok(f)
    }
    pub(in crate::peer) async fn add_remote(&mut self, pair: Uuid) -> Result<Uuid> {
        let fixed = server_udp::ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
        let runtime = transport::Runtime::new(Some(fixed));
        let (_, demand) = watch::channel(BandwidthDemand {
            presentation: false,
            minimum_bps: 0,
            desired: Bitrate::bps(1_000_000),
        });
        let (handle, _) = runtime
            .add(
                pair,
                None,
                self.remote_sender.clone(),
                Arc::new(AtomicBool::new(false)),
                Arc::new(AtomicU8::new(0)),
                demand,
                Arc::new(Notify::new()),
                &[],
            )
            .await?;
        self.remote.insert(pair, handle);
        self.runtimes.push(runtime);
        Ok(pair)
    }
    pub(in crate::peer) async fn start_parent(&mut self, pair: Uuid, base: u32) -> Result<()> {
        let stream = Uuid::new_v4().to_string();
        let audio = Uuid::new_v4();
        let video = Uuid::new_v4();
        let remote = &self.remote[&pair];
        let (_, audio_writable, stream) = remote
            .add_output(
                audio,
                codec(),
                MediaKind::Audio,
                stream.clone(),
                vec![String::new()],
            )
            .await?;
        let (feedback, video_writable, video_stream) = remote
            .add_output(
                video,
                self.video_codec.clone(),
                MediaKind::Video,
                stream.clone(),
                self.video_rids.clone(),
            )
            .await?;
        ensure!(
            stream == video_stream,
            "companion media split across streams"
        );
        self.writable.insert(audio, audio_writable);
        self.writable.insert(video, video_writable);
        self.parents.retain(|p| p.pair != pair);
        self.parents.push(Parent {
            feedback: Arc::new(tokio::sync::Mutex::new(feedback)),
            pair,
            stream: stream.clone(),
            audio,
            video,
            base,
            keyframe_after_pli: 0,
            video_enabled: true,
            video_codec: self.video_codec.clone(),
        });
        let offer = remote.offer().await?.context("missing media offer")?;
        let flow = self.plans.iter().find(|p| p.id == pair).unwrap().incoming[0].id;
        self.driver
            .signal(
                pair,
                Signal {
                    picture: None,
                    udp: None,
                    description: Some(offer),
                    exchange_id: Some(Uuid::new_v4()),
                    tracks: Some(vec![WireTrack {
                        flow_id: flow,
                        stream_id: stream,
                        family: None,
                    }]),
                    candidate: None,
                    resync: None,
                },
            )
            .await?;
        Ok(())
    }
    pub(in crate::peer) async fn step(&mut self) -> Result<()> {
        let mut readers = futures_util::stream::FuturesUnordered::new();
        for (id, track) in &self.tracks {
            let id = id.clone();
            let track = track.clone();
            readers.push(async move { (id, track.poll().await) });
        }
        let mut feedbacks = futures_util::stream::FuturesUnordered::new();
        for parent in &self.parents {
            let pair = parent.pair;
            let feedback = parent.feedback.clone();
            feedbacks.push(async move { (pair, feedback.lock().await.recv().await) });
        }
        let changed = self.driver.bandwidth_changed.clone();
        tokio::select! {
            Some((pair,Some(_)))=feedbacks.next(),if !feedbacks.is_empty()=>{*self.plis.entry(pair).or_default()+=1;},
            _=changed.notified()=>{self.driver.reconcile_pair_events().await;self.driver.refresh_outputs().await;},
            Some(event)=self.events.recv()=>self.driver.event(event).await?,
            Some(source)=self.sources.recv()=>self.driver.source_ready(source).await,
            Some(command)=self.commands.recv()=>match command {
                NativeEvent::Command(Command::Signal{pair_id,payload}) => {
                let remote=&self.remote[&pair_id];
                if let Some(description)=payload.description.as_ref() {
                    if description.kind=="offer" && self.withheld.contains(&pair_id){return Ok(());}
                    let answer = remote.accept(description.kind.clone(), description.sdp.clone().unwrap()).await?;
                    let exchange_id = payload.exchange_id;
                    self.reported.push(Command::Signal { pair_id, payload });
                    if let Some(answer) = answer {
                        let tracks=self.parents.iter().find(|p|p.pair==pair_id).map(|p|vec![WireTrack{flow_id:self.plans.iter().find(|plan|plan.id==pair_id).unwrap().incoming[0].id,stream_id:p.stream.clone(),family:None}]).unwrap_or_default();
                        self.driver.signal(pair_id,Signal{picture:None,udp:None,description:Some(answer),exchange_id,tracks:Some(tracks),candidate:None,resync:None}).await?;
                    }
                }else if let Some(candidate)=payload.candidate {let _=remote.add_candidate(candidate.candidate.unwrap_or_default()).await;}
                },
                NativeEvent::Command(command) => self.reported.push(command),
                _ => {},
            },
            Some(event)=self.remote_events.recv()=>match event {
                Event::Track(_pair, track) => { self.tracks.insert(track.id.clone(), track); }
                Event::Channel(pair, channel, _) if channel.label == "piik-input" => { self.remote_input.insert(pair, channel); }
                _ => {}
            },
            Some((id,event))=readers.next(),if !readers.is_empty()=>match event {
                Some(TrackEvent::Rtp(packet, ..))=>{let packets=self.packets.entry(id).or_default();if packets.len()<2048{packets.push(packet);}},
                Some(TrackEvent::Report(reports))=>for(sr,_)in reports {let records=self.reports.entry(sr.ssrc).or_default();if records.len()<32{records.push(sr);}},
                Some(TrackEvent::End)|None=>{self.tracks.remove(&id);},
            },
            _=self.tick.tick()=>{
                self.frame+=1;if self.frame%50==0{self.driver.refresh_outputs().await;self.driver.request_pending_keyframes();}let wallclock=self.epoch+Duration::from_millis(u64::from(self.frame.saturating_sub(1))*20);
                for parent in &self.parents {
                    // A reused MID changes direction in the offer. Its RTP writer exists only
                    // after the answer, when the real Driver confirms the new output.
                    let remote = &self.remote[&parent.pair];
                    if !remote.stable().await || remote.confirm(parent.audio).await?.flatten().is_none() {
                        continue;
                    }
                    let audio=rtp::Packet{header:rtp::header::Header{version:2,marker:true,sequence_number:self.frame as u16,timestamp:parent.base.wrapping_add(self.frame*960),..Default::default()},payload:vec![0xf8,0xff,0xfe].into()};
                    send(remote,parent.audio,vec![audio],wallclock,&self.writable[&parent.audio]).await?;
                    if self.frame%5==0 && parent.video_enabled {
                        let keyframe=self.plis.get(&parent.pair).copied().unwrap_or_default()>=parent.keyframe_after_pli;
                        for rid in &self.video_rids {
                            let payloads=video_payloads(&parent.video_codec,self.frame,keyframe)?;
                            let last=payloads.len()-1;
                            let packets=payloads.into_iter().enumerate().map(|(part,payload)|rtp::Packet{header:rtp::header::Header{version:2,marker:part==last,sequence_number:(self.frame as usize+part)as u16,timestamp:parent.base.wrapping_add(self.frame*1800),..Default::default()},payload}).collect();
                            send_rid(
                                remote, parent.video, rid.clone(),
                                &parent.video_codec, packets, wallclock, &self.writable[&parent.video],
                            ).await?;
                        }
                    }
                }
            }
        }
        // Match the Native actor's completed turn, including adaptive video demand.
        self.driver.reconcile_encodings().await;
        Ok(())
    }
    // Both upstreams start asynchronously. Snapshot the sink only after both media kinds arrive.
    pub(in crate::peer) fn sink_media_ready(&self) -> bool {
        let pair = &self.driver.pairs[&self.sink];
        pair.pending_offer.is_none() && pair.plan.outgoing.iter().all(|flow|
            [MediaKind::Video, MediaKind::Audio].iter().all(|kind| pair.outputs.contains_key(&(flow.id, *kind))))
    }

    pub(in crate::peer) async fn until(&mut self, ready: impl Fn(&Self) -> bool) -> Result<()> {
        let result = tokio::time::timeout(Duration::from_secs(12), async {
            while !ready(self) {
                self.step().await?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await;
        if result.is_err() {
            for (id, p) in &self.driver.pairs {
                eprintln!("WARM_STATE pair={id} connected={} pending={:?} negotiate={} stable={:?} outputs={:?}",p.connected(),p.pending_offer.as_ref().map(|o|&o.outputs),p.pc.negotiation_needed.load(Ordering::Acquire),p.stable_outputs,p.outputs.values().map(|o|(o.id,o.source,o.stream.clone())).collect::<Vec<_>>());
            }
            eprintln!(
                "WARM_STATE frames={} sources={} tracks={:?}",
                self.frame,
                self.driver.sources.len(),
                self.tracks
                    .values()
                    .map(|t| (&t.stream, t.kind, t.first_ssrc))
                    .collect::<Vec<_>>()
            );
        }
        result??;
        Ok(())
    }
    pub(in crate::peer) fn output(&self, flow: Uuid, kind: MediaKind) -> (Uuid, String) {
        let output = &self.driver.pairs[&self.sink].outputs[&(flow, kind)];
        (output.id, output.stream.clone())
    }
    pub(in crate::peer) fn observed(
        &self,
        stream: &str,
        kind: MediaKind,
    ) -> Option<(String, u32, u32)> {
        self.tracks
            .values()
            .find(|t| t.stream == stream && t.kind == kind)
            .and_then(|t| {
                self.packets
                    .get(&t.id)
                    .and_then(|p| p.last())
                    .map(|p| (t.id.clone(), p.header.ssrc, p.header.timestamp))
            })
    }
    pub(in crate::peer) async fn release_offer(&mut self, pair: Uuid) -> Result<()> {
        self.withheld.remove(&pair);
        let signal = self.driver.pairs[&pair]
            .pending_offer
            .as_ref()
            .context("no withheld offer")?
            .signal
            .clone();
        let description = signal.description.unwrap();
        let remote = &self.remote[&pair];
        let answer = remote
            .accept(description.kind, description.sdp.unwrap())
            .await?
            .context("missing local answer")?;
        self.driver
            .signal(
                pair,
                Signal {
                    picture: None,
                    udp: None,
                    description: Some(answer),
                    exchange_id: signal.exchange_id,
                    tracks: Some(vec![]),
                    candidate: None,
                    resync: None,
                },
            )
            .await
    }
    pub(in crate::peer) fn local_sdp(&self, pair: Uuid) -> Option<&str> {
        self.reported.iter().rev().find_map(|command| match command {
            Command::Signal { pair_id, payload } if *pair_id == pair => {
                payload.description.as_ref()?.sdp.as_deref()
            }
            _ => None,
        })
    }
    pub(in crate::peer) async fn close(self) {
        self.driver.close().await.unwrap();
        for runtime in self.runtimes {
            runtime.close().await;
        }
    }
}

pub(in crate::peer) fn vp8() -> RtpCodec {
    RtpCodec {
        mime_type: "video/VP8".into(),
        clock_rate: 90_000,
        ..Default::default()
    }
}
pub(in crate::peer) fn h264() -> RtpCodec {
    RtpCodec {
        mime_type: "video/H264".into(),
        clock_rate: 90_000,
        sdp_fmtp_line: "packetization-mode=1;profile-level-id=42c028".into(),
        ..Default::default()
    }
}
pub(in crate::peer) fn video_payloads(
    codec: &RtpCodec,
    frame: u32,
    keyframe: bool,
) -> Result<Vec<bytes::Bytes>> {
    if codec.mime_type.eq_ignore_ascii_case("video/H264") {
        use rtc_rtp::codec::h264::H264Payloader;
        use rtc_rtp::packetizer::Payloader;
        let prefix = if keyframe {
            [
                vec![0, 0, 0, 1],
                sps(),
                vec![0, 0, 0, 1, 0x68, 0xce, 0x33, 0, 0, 0, 1, 0x65, 0xb8],
            ]
            .concat()
        } else {
            vec![0, 0, 0, 1, 0x41, 0xe0]
        };
        let access_unit = [prefix, vec![0x55; 700], frame.to_be_bytes().to_vec()].concat();
        return Ok(H264Payloader::default().payload(1200, &access_unit.into())?);
    }
    use rtc_rtp::codec::vp8::Vp8Payloader;
    use rtc_rtp::packetizer::Payloader;
    let bytes = [
        vec![
            if keyframe { 0x30 } else { 1 },
            0,
            0,
            0x9d,
            0x01,
            0x2a,
            0x80,
            0x02,
            0x68,
            0x01,
            0,
        ],
        // Keep this packet-routing fixture below the two-flow startup budget;
        // it still spans RTP packets, but is not a decodable transcoding input.
        vec![0x55; 1500],
        frame.to_be_bytes().to_vec(),
    ]
    .concat();
    Ok(Vp8Payloader::default().payload(1200, &bytes.into())?)
}
pub(in crate::peer) fn sps() -> Vec<u8> {
    vec![
        103, 66, 192, 40, 149, 160, 30, 0, 137, 249, 112, 22, 160, 32, 32, 40, 0, 0, 31, 64, 0, 7,
        83, 0, 120, 225, 85,
    ]
}
pub(in crate::peer) async fn send(
    transport: &Transport,
    id: Uuid,
    packets: Vec<rtp::Packet>,
    at: Instant,
    writable: &Notify,
) -> Result<()> {
    let codec = transport.output_codec(id, String::new()).await?;
    send_rid(transport, id, String::new(), &codec, packets, at, writable).await
}
pub(in crate::peer) async fn send_rid(
    transport: &Transport,
    id: Uuid,
    rid: String,
    actual_codec: &RtpCodec,
    mut packets: Vec<rtp::Packet>,
    at: Instant,
    writable: &Notify,
) -> Result<()> {
    loop {
        let ready = writable.notified();
        tokio::pin!(ready);
        ready.as_mut().enable();
        match transport
            .write_au(id, rid.clone(), actual_codec.clone(), packets, at, None)
            .await?
        {
            None => return Ok(()),
            Some(pending) => packets = pending,
        }
        ready.await;
    }
}

use crate::data::MessageScope;
use crate::peer::transport::{Channel, ChannelEvent};
pub(in crate::peer) async fn open(
    left: &Transport,
    right: &Transport,
    events: &mut mpsc::Receiver<Event>,
) -> Result<(Arc<Channel>, Arc<Channel>)> {
    let (local, remote, _) = open_with_answer(left, right, events).await?;
    Ok((local, remote))
}

pub(in crate::peer) async fn open_with_answer(
    left: &Transport,
    right: &Transport,
    events: &mut mpsc::Receiver<Event>,
) -> Result<(Arc<Channel>, Arc<Channel>, String)> {
    let local = left.create_channel("piik-room").await?;
    let offer = left.offer().await?.context("missing first SDP offer")?;
    let answer = right
        .accept(offer.kind, offer.sdp.unwrap())
        .await?
        .context("missing local answer")?;
    let sdp = answer.sdp.unwrap();
    left.accept(answer.kind, sdp.clone()).await?;
    let remote = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if let Event::Channel(_, channel, _) = event {
                return Ok::<_, anyhow::Error>(channel);
            }
        }
        anyhow::bail!("remote transport retired before channel opened")
    })
    .await??;
    for channel in [&local, &remote] {
        ensure!(
            matches!(
                tokio::time::timeout(Duration::from_secs(5), channel.poll()).await?,
                Some(ChannelEvent::Open)
            ),
            "missing channel-open event"
        );
    }
    Ok((local, remote, sdp))
}

pub(in crate::peer) fn message(_tag: &str) -> Result<(Vec<u8>, MessageScope)> {
    let key = piik_core::file_room::FileKey {
        room_id: "transport-check".into(),
        message_seq: 1,
        attachment_id: Uuid::from_u128(7),
    };
    let bytes = piik_core::byte_delivery::encode_control(
        &piik_core::byte_delivery::ControlFrame::File(
            piik_core::byte_delivery::ByteControl::Cancel {
                key,
                request_id: Uuid::new_v4(),
            },
        ),
    )
    .map_err(anyhow::Error::msg)?;
    Ok((bytes, MessageScope::Bytes(None)))
}

pub(in crate::peer) async fn exchange(send: &Channel, receive: &Channel, tag: &str) -> Result<()> {
    let (bytes, scope) = message(tag)?;
    ensure!(
        send.write(false, bytes.clone(), scope, false).await?,
        "small scoped message was not admitted"
    );
    let received = tokio::time::timeout(Duration::from_secs(5), receive.poll()).await?;
    ensure!(
        matches!(received,Some(ChannelEvent::Message(value)) if value==bytes),
        "channel data crossed the wrong engine or was lost"
    );
    Ok(())
}

pub(in crate::peer) async fn endpoint(
    runtime: &transport::Runtime,
    pair: Uuid,
) -> Result<(Transport, mpsc::Receiver<Event>)> {
    let (events, rx) = mpsc::channel(256);
    let (_, demand) = watch::channel(BandwidthDemand {
        presentation: false,
        minimum_bps: 0,
        desired: Bitrate::bps(4_000_000),
    });
    let (handle, _) = runtime
        .add(
            pair,
            None,
            events,
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicU8::new(0)),
            demand,
            Arc::new(Notify::new()),
            &[],
        )
        .await?;
    Ok((handle, rx))
}
