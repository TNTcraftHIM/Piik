use super::*;


#[tokio::test]
async fn native_carrier_respects_each_receivers_operating_envelope() -> Result<()> {
    use crate::media::{clock::SourceTime, incoming::Incoming, packetizer::Packetizer};
    use crate::peer::tests::support::endpoint;
    use rtc_shared::time::SystemInstant;

    assert!(transport_codecs(true, true).find(|p| matches!(p.spec().codec, Codec::Av1 | Codec::H265)).is_none());
    let mut low = transport_codecs(false, true);
    let native_hevc = codec(low.find(|p| p.spec().codec == Codec::H265).unwrap()).rtp_codec;
    assert!(native_hevc.sdp_fmtp_line.contains("level-id=186"));
    low.enable_av1(true); // An opposite peer advertising the ordinary 0/5/0 defaults.
    low.enable_h265(true); // The opposite peer only accepts the old Main-tier 180 ceiling.
    let native_runtime = Runtime::ipv4_loopback();
    let low_runtime = Runtime::ipv4_loopback().with_codecs(low);
    let (native, _native_events) = endpoint(&native_runtime, Uuid::new_v4()).await?;
    let (constrained, _constrained_events) = endpoint(&low_runtime, Uuid::new_v4()).await?;
    let result = async {
        let actual = RtpCodec { mime_type: "video/AV1".into(), clock_rate: 90_000,
            sdp_fmtp_line: "profile=0;level-idx=9;tier=1".into(), ..Default::default() };
        // Synthetic Main/9/1 independent AU from the AV1 admission tests.
        let key = [0x0a, 0x0f, 0, 0, 0, 0x4e, 0xab, 0xbf, 0xc3, 0x7e, 0, 0x10, 0xcc, 0x81,
            0, 0x83, 2, 0x32, 1, 0x10];
        let now = Instant::now();
        let mut packetizer = Packetizer::new(
            &actual, 45, 17, SourceTime::local(now, SystemInstant::now(now)), Default::default(),
        )?;
        let packets = packetizer.packetize(key.to_vec(), now, None)?;
        assert!(!packets.is_empty());
        for (sender, receiver, supported, stream) in [
            (&constrained, &native, true, "toward-native"),
            (&native, &constrained, false, "toward-constrained"),
        ] {
            let output = Uuid::new_v4();
            let _supply = sender.add_carrier_output(output, actual.clone(), stream.into()).await?;
            let bindings = HashMap::from([(stream.to_string(), (Uuid::new_v4(), DeclaredFamily::Carrier(CarrierFamily::Av1)))]);
            let offer = sender.offer().await?.context("missing declaration")?;
            let accepted = receiver.accept_flows(offer.kind, offer.sdp.unwrap(), bindings.clone()).await?;
            let answer = accepted.answer.context("missing declaration answer")?;
            sender.accept(answer.kind, answer.sdp.unwrap()).await?;
            let supply = accepted.supplies.into_iter().find(|s| s.stream_id == stream)
                .context("missing received supply")?;
            assert!(receiver.set_carrier_receiving(supply.clone(), true).await?);
            let offer = receiver.offer().await?.context("missing receive demand")?;
            let sdp = offer.sdp.unwrap();
            if supported {
                assert!(sdp.lines().any(|line| line.starts_with("a=fmtp:45 ")
                    && ["profile=0", "level-idx=31", "tier=1"].iter().all(|value| line.contains(value))));
                assert!(sdp.lines().any(|line| line.starts_with("a=fmtp:46 ") && line.contains("apt=45")));
            }
            let answer = sender.accept(offer.kind, sdp).await?.context("missing supply answer")?;
            receiver.accept_flows(answer.kind, answer.sdp.unwrap(), bindings).await?;
            let send_formats = sender.confirm(output).await?.flatten().context("missing negotiated media")?;
            let send = send_formats.iter().find(|p| p.rtp_codec.mime_type == "video/AV1")
                .context("missing AV1 send envelope")?;
            let hevc = send_formats.iter().find(|p| p.rtp_codec.mime_type == "video/H265")
                .context("missing HEVC send envelope")?;
            assert!(hevc.rtp_codec.sdp_fmtp_line.contains("level-id=180"));
            assert!(!crate::media::compatible(&native_hevc, &hevc.rtp_codec));
            let mid = supply.mid;
            let receive = receiver.call(move |e| {
                e.rtc.media(mid).context("missing admitted media")?.receive_payload_params()
                    .map(codec).find(|p| p.rtp_codec.mime_type == "video/AV1")
                    .context("missing receive envelope")
            }).await?;
            assert_eq!(crate::media::compatible(&actual, &send.rtp_codec), supported);
            assert_eq!(crate::media::compatible(&actual, &receive.rtp_codec), supported);
            let mut input = Incoming::for_codec(&receive.rtp_codec,
                SourceTime::incoming(now, 0, Default::default()), Default::default())?;
            for (position, packet) in packets.iter().cloned().enumerate() {
                input.push(position as u64 + 1, packet.header.timestamp.into(), packet);
            }
            if supported {
                assert!(input.pop()?.is_some_and(|frame| frame.keyframe));
                assert_eq!(input.video().codec(), Some(&actual));
            } else {
                assert!(input.pop().is_err());
                assert!(input.video().codec().is_none());
            }
        }
        Ok(())
    }.await;
    native.close().await?;
    constrained.close().await?;
    native_runtime.close().await;
    low_runtime.close().await;
    result
}

#[cfg(all(windows, feature = "capture"))]
#[tokio::test]
async fn strict_av1_primary_can_negotiate_but_fail_the_derived_frame_limit() -> Result<()> {
    use crate::capture::{Encoding, EncodingExecution, VideoCodec, VideoCodecMode};
    use crate::media::{
        clock::SourceTime, encodings::{self, EncodingRequest, Encodings},
        video::{EncodingDemand, Layers, Video, VideoAllocation}, Output as MediaOutput,
        Source, SourceFeed, SourceOrigin,
    };
    use crate::peer::tests::support::endpoint;
    use rtc_shared::time::SystemInstant;

    // Synthetic Main/9/1 key prefix from media::av1, not a captured picture.
    let now = Instant::now();
    let frame = crate::EncodedFrame {
        bytes: vec![0x0a, 0x0f, 0, 0, 0, 0x4e, 0xab, 0xbf, 0xc3, 0x7e, 0, 0x10, 0xcc, 0x81,
            0, 0x83, 2, 0x32, 1, 0x10],
        presentation_time: now, keyframe: true, vp8: None,
    };
    let mode = VideoCodecMode::StrictAv1;
    let family = mode.initial();
    let candidates = mode.candidates(family, EncodingExecution::Auto);
    assert_eq!(candidates, [VideoCodec::Av1]);
    let time = SourceTime::local(now, SystemInstant::now(now));
    let changed = Arc::new(Notify::new());
    let primary = Video::new(time.clone(), changed.clone());
    primary.set_codec(encodings::first_codec(family, &frame)?)?;
    let layers = Layers::new(vec!["q".into(), "h".into()]);
    layers.insert("h".into(), primary.clone());
    let source = Source {
        id: Uuid::new_v4(), publication_id: Uuid::new_v4(), kind: MediaKind::Video,
        origin: SourceOrigin::Capture(candidates.into()), layers: Some(layers), feed: SourceFeed::Video(primary),
    };
    let mut config = str0m::format::CodecConfig::empty();
    config.add_config(47.into(), Some(48.into()), Codec::Av1, Frequency::NINETY_KHZ, None,
        FormatParams { profile: Some(0), level_idx: Some(5), tier: Some(0), ..Default::default() });
    let tx = Runtime::ipv4_loopback();
    let rx = Runtime::ipv4_loopback().with_codecs(config);
    let pair = Uuid::new_v4();
    let (sender, _tx_events) = endpoint(&tx, pair).await?;
    let (receiver, _rx_events) = endpoint(&rx, Uuid::new_v4()).await?;
    let (events, mut failed) = mpsc::channel(8);
    let key = (Uuid::new_v4(), MediaKind::Video);
    let output = MediaOutput::new(&sender, &source, "primary".into(), pair, key, events,
        Default::default(), false, false, false).await?;
    let mut pool = Encodings::new(time, changed);
    let result = async {
        let offer = sender.offer().await?.context("no offer")?;
        let answer = receiver.accept(offer.kind, offer.sdp.unwrap()).await?.context("no answer")?;
        sender.accept(answer.kind, answer.sdp.unwrap()).await?;
        let formats = sender.confirm(output.id).await?.flatten().context("video MID refused")?;
        let [answer] = formats.as_slice() else { anyhow::bail!("expected only standard AV1") };
        ensure!(crate::media::compatible(&family.encoder_format(), &answer.rtp_codec));
        ensure!(!crate::media::compatible(source.codec(), &answer.rtp_codec));
        ensure!(output.confirm(Some(formats), Some(&source)));
        ensure!(!output.wants_picture() && !output.can_forward(source.codec()));
        let demand = |formats: &[RtpCodecParameters]| encodings::demands(
            &source, output.id, output.video_inputs(),
            VideoAllocation { forwarding: EncodingDemand::Original, encoder_bps: 1_000_000 },
            formats, false, now,
        );
        let wide = RtpCodecParameters { rtp_codec: source.codec().clone(), payload_type: 45 };
        assert_eq!(demand(&[wide])[0].encoding, EncodingRequest::Forward);
        let requests = demand(&output.encoding_codecs());
        assert!(matches!(requests[0].encoding, EncodingRequest::Encode(VideoCodec::Av1, _)));
        let mut worker = Some(Encoding::with_test_frame(frame));
        ensure!(pool.reconcile(&requests, None, |_, _| Ok(worker.take().unwrap())).await.is_empty());
        let event = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::select! {
                event = failed.recv() => event.context("writer disappeared"),
                _ = pool.pumps.next() => Err(anyhow!("worker exited before the output report")),
            }
        }).await??;
        ensure!(matches!(event, Event::OutputFailed { pair: p, key: k, source: s, output: id }
            if p == pair && k == key && s == source.id && id == output.id));
        ensure!(output.video_input().and_then(|i| i.upgrade()).is_some_and(|i| i.is_closed()));
        Ok(())
    }.await;
    output.close(&sender).await;
    pool.stop().await;
    sender.close().await?;
    receiver.close().await?;
    tx.close().await;
    rx.close().await;
    result
}


#[tokio::test]
async fn native_picture_candidate_accepts_the_standard_av1_answer() -> Result<()> {
    use crate::peer::tests::support::endpoint;

    let mut config = str0m::format::CodecConfig::empty();
    config.add_config(
        47.into(),
        Some(48.into()),
        Codec::Av1,
        Frequency::NINETY_KHZ,
        None,
        FormatParams {
            profile: Some(0),
            level_idx: Some(5),
            tier: Some(0),
            ..Default::default()
        },
    );
    let native_runtime = Runtime::ipv4_loopback();
    let standard_runtime = Runtime::ipv4_loopback().with_codecs(config);
    let (native, _native_events) = endpoint(&native_runtime, Uuid::new_v4()).await?;
    let (standard, _standard_events) = endpoint(&standard_runtime, Uuid::new_v4()).await?;
    let result = async {
        let candidate = Uuid::new_v4();
        let _output = native.add_output(
            candidate, RtpCodec::h264([0x42, 0xe0, 0x1f]), MediaKind::Video,
            "candidate".into(), vec![],
        ).await?;
        let offer = native.offer().await?.context("missing candidate offer")?;
        let sdp = offer.sdp.context("missing candidate SDP")?;
        let parsed = SdpOffer::from_sdp_string(&sdp)?;
        let line = parsed.media_lines.iter().find(|line| line.direction() == Direction::SendOnly)
            .context("missing candidate media section")?;
        let offered = line.rtp_params();
        for (pt, level, tier) in [(45, 31, 1), (47, 5, 0)] {
            assert!(offered.iter().any(|p| {
                let spec = p.spec();
                spec.codec == Codec::Av1 && *p.pt() == pt && p.resend() == Some((pt + 1).into())
                    && spec.format.profile == Some(0) && spec.format.level_idx == Some(level)
                    && spec.format.tier == Some(tier)
            }));
        }
        let answer = standard.accept(offer.kind, sdp).await?.context("missing candidate answer")?;
        let answer_sdp = answer.sdp.context("missing answer SDP")?;
        let parsed_answer = SdpAnswer::from_sdp_string(&answer_sdp)?;
        let answered = parsed_answer.media_lines.iter().find(|media| media.mid() == line.mid())
            .context("missing candidate answer media section")?;
        assert_eq!(answered.direction(), Direction::RecvOnly);
        let params = answered.rtp_params();
        let [standard_format] = params.as_slice() else { anyhow::bail!("expected a standard-only AV1 answer") };
        assert_eq!(codec(standard_format), codec(offered.iter().find(|p| *p.pt() == 47).unwrap()));
        assert_eq!(standard_format.resend(), Some(48.into()));
        native.accept(answer.kind, answer_sdp).await?;
        assert_eq!(native.confirm(candidate).await?.flatten().as_deref(), Some([codec(standard_format)].as_slice()));
        Ok(())
    }.await;
    native.close().await?;
    standard.close().await?;
    native_runtime.close().await;
    standard_runtime.close().await;
    result
}

#[tokio::test]
async fn carrier_supply_mid_resumes_without_replacing_floor_or_audio() -> Result<()> {
    use crate::peer::tests::support::endpoint;

    let runtime = Runtime::ipv4_loopback();
    let (publisher, _publisher_events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (carrier, _carrier_events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let result = async {
        let floor = Uuid::new_v4();
        let audio = Uuid::new_v4();
        let output = Uuid::new_v4();
        let flow = Uuid::new_v4();
        let _floor = publisher.add_output(
            floor, RtpCodec::h264([0x42, 0xe0, 0x1f]), MediaKind::Video, "floor".into(), vec![],
        ).await?;
        let _audio = publisher.add_output(
            audio, crate::peer::codec(), MediaKind::Audio, "floor".into(), vec![],
        ).await?;
        let _supply = publisher.add_carrier_output(
            output,
            RtpCodec {
                mime_type: "video/AV1".into(),
                clock_rate: 90_000,
                ..Default::default()
            },
            "supply".into(),
        ).await?;
        let bindings = HashMap::from([
            ("floor".into(), (flow, DeclaredFamily::Floor)),
            ("supply".into(), (flow, DeclaredFamily::Carrier(CarrierFamily::Av1))),
        ]);
        let offer = publisher.offer().await?.context("missing supply offer")?;
        let accepted = carrier.accept_flows(
            offer.kind, offer.sdp.unwrap(), bindings.clone(),
        ).await?;
        let answer = accepted.answer.context("missing supply answer")?;
        publisher.accept(answer.kind, answer.sdp.unwrap()).await?;
        let supplies = accepted.supplies;
        let [supply] = supplies.as_slice() else { anyhow::bail!("expected one declared supply") };
        ensure!(supply.stream_id == "supply" && supply.flow_id == flow && supply.family == CarrierFamily::Av1);
        ensure!(matches!(publisher.confirm(output).await?, Some(None)));

        for receiving in [true, false, true] {
            ensure!(carrier.set_carrier_receiving(supply.clone(), receiving).await?);
            let offer = carrier.offer().await?.context("missing direction offer")?;
            let sdp = offer.sdp.unwrap();
            let parsed = SdpOffer::from_sdp_string(&sdp)?;
            let direction = if receiving { Direction::RecvOnly } else { Direction::Inactive };
            ensure!(parsed.media_lines.iter().any(|line| line.mid() == supply.mid && line.direction() == direction));
            let answer = publisher.accept(offer.kind, sdp).await?.context("missing direction answer")?;
            let mut sdp = answer.sdp.unwrap();
            if !receiving {
                sdp = sdp.lines().filter(|line| !line.starts_with("a=msid:supply "))
                    .collect::<Vec<_>>().join("\r\n") + "\r\n";
            }
            ensure!(carrier.accept_flows(answer.kind, sdp, bindings.clone()).await?.supplies == supplies);
            let confirmed = publisher.confirm(output).await?;
            if receiving {
                ensure!(confirmed.flatten().is_some_and(|codecs|
                    codecs.iter().any(|codec| codec.rtp_codec.mime_type.eq_ignore_ascii_case("video/AV1"))));
            } else {
                ensure!(matches!(confirmed, Some(None)));
            }
            ensure!(publisher.confirm(floor).await?.flatten().is_some());
            ensure!(publisher.confirm(audio).await?.flatten().is_some());
        }

        async fn install_reader(carrier: &Transport, mid: Mid) -> Result<mpsc::Receiver<TrackEvent>> {
            carrier.call(move |e| {
                let remote = &e.remote_media[&mid];
                let (tx, rx) = mpsc::channel(2);
                e.tracks.insert(mid, TrackState {
                    since: Instant::now(),
                    track: Track {
                        transport: e.handle.clone(),
                        flow_id: remote.flow_id,
                        carrier_family: remote.family,
                        mid,
                        stream: remote.stream.clone(),
                        id: remote.id.clone(),
                        kind: MediaKind::Video,
                        rids: vec![],
                        first_ssrc: 1,
                        first_codec: RtpCodecParameters { rtp_codec: RtpCodec::default(), payload_type: 96 },
                        packets: Arc::new(tokio::sync::Mutex::new(mpsc::channel(1).1)),
                        encodings: Default::default(),
                        reports: Default::default(),
                    },
                    tx,
                });
                Ok(rx)
            }).await
        }
        let (floor_mid, floor_track) = carrier.call(|e| {
            e.remote_media.iter().find(|(mid, remote)| remote.stream == "floor"
                && e.rtc.media(**mid).is_some_and(|media| media.kind() == MediaKind::Video))
                .map(|(mid, media)| (*mid, media.id.clone())).context("missing floor MID")
        }).await?;
        let mut floor_reader = install_reader(&carrier, floor_mid).await?;
        carrier.set_floor_receiving(HashSet::from([(floor_mid, floor_track.clone())])).await?;
        let pause = carrier.offer().await?.context("missing floor pause offer")?;
        // Scope returns while the pause answer is still in flight.
        carrier.set_floor_receiving(HashSet::new()).await?;
        let pause_answer = publisher.accept(pause.kind, pause.sdp.unwrap()).await?.context("missing floor pause answer")?;
        ensure!(publisher.output_muted(floor).await?);
        ensure!(publisher.confirm(audio).await?.flatten().is_some());
        let pause_sdp = pause_answer.sdp.unwrap().lines()
            .filter(|line| *line != format!("a=msid:floor {floor_track}"))
            .collect::<Vec<_>>().join("\r\n") + "\r\n";
        carrier.accept_flows(pause_answer.kind, pause_sdp, bindings.clone()).await?;
        ensure!(carrier.ended_receivers().await?.is_empty());
        ensure!(matches!(floor_reader.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
        // An intervening publisher offer still declares its live sender.
        let crossing = publisher.offer().await?.context("missing publisher reoffer")?;
        let crossing_sdp = crossing.sdp.unwrap();
        let parsed = SdpOffer::from_sdp_string(&crossing_sdp)?;
        ensure!(parsed.media_lines.iter().any(|line| line.mid() == floor_mid && line.direction().is_sending()));
        let accepted = carrier.accept_flows(crossing.kind, crossing_sdp, bindings.clone()).await?;
        ensure!(accepted.supplies == supplies);
        let resumed = accepted.answer.context("missing floor resume answer")?;
        publisher.accept(resumed.kind, resumed.sdp.unwrap()).await?;
        ensure!(!publisher.output_muted(floor).await?);
        ensure!(publisher.confirm(floor).await?.flatten().is_some());
        ensure!(publisher.confirm(audio).await?.flatten().is_some());
        ensure!(matches!(floor_reader.try_recv(), Err(mpsc::error::TryRecvError::Empty)));

        // Replace the supply reader while pause and resume coalesce before another offer.
        let mid = supply.mid;
        let mut old_reader = install_reader(&carrier, mid).await?;
        ensure!(carrier.set_carrier_receiving(supply.clone(), false).await?);
        ensure!(carrier.set_carrier_receiving(supply.clone(), true).await?);
        ensure!(matches!(old_reader.try_recv(), Ok(TrackEvent::End)));
        let current = carrier.call(move |e| {
            ensure!(!e.tracks.contains_key(&mid));
            Ok(e.remote_media.iter().filter_map(|(&mid, remote)| {
                remote.supply(mid).map(|s| (s, remote.receive_requested))
            }).collect::<Vec<_>>())
        }).await?;
        ensure!(current == [(supply.clone(), true)]);

        publisher.retire_output(output).await?;
        publisher.retire_output(floor).await?;
        let offer = publisher.offer().await?.context("missing supply retirement offer")?;
        let mut remaining = bindings;
        remaining.remove("supply");
        ensure!(carrier.accept_flows(offer.kind, offer.sdp.unwrap(), remaining).await?.supplies.is_empty());
        ensure!(!carrier.set_carrier_receiving(supply.clone(), true).await?);
        ensure!(matches!(floor_reader.try_recv(), Ok(TrackEvent::End)));
        Ok(())
    }.await;
    publisher.close().await?;
    carrier.close().await?;
    runtime.close().await;
    result
}

#[tokio::test]
async fn invalid_hevc_offer_keeps_baseline_video_and_opus() -> Result<()> {
    let runtime = Runtime::ipv4_loopback();
    let (left, _left_events) = crate::peer::tests::support::endpoint(&runtime, Uuid::new_v4()).await?;
    let (right, _right_events) = crate::peer::tests::support::endpoint(&runtime, Uuid::new_v4()).await?;
    let result = async {
        let _video = left.add_output(
            Uuid::new_v4(), RtpCodec::h264([0x42, 0xe0, 0x1f]), MediaKind::Video,
            "hevc-fallback".into(), vec![],
        ).await?;
        let _audio = left.add_output(
            Uuid::new_v4(), crate::peer::codec(), MediaKind::Audio, "hevc-fallback".into(), vec![],
        ).await?;
        let Description { kind, sdp } = left.offer().await?.context("missing offer")?;
        let sdp = sdp.context("missing SDP")?;
        ensure!(sdp.contains("H265/90000") && sdp.contains("level-id=186"));
        let invalid = sdp.replace("level-id=186", "level-id=invalid");
        let answer = right.accept(kind, invalid).await?.and_then(|answer| answer.sdp).context("missing answer")?;
        ensure!(!answer.contains("H265/90000"), "invalid HEVC was accepted");
        ensure!(answer.contains("H264/90000") && answer.contains("opus/48000/2"), "missing fallback media");
        left.accept("answer".into(), answer).await?;
        Ok(())
    }.await;
    left.close().await?;
    right.close().await?;
    runtime.close().await;
    result
}

#[tokio::test]
async fn fresh_resume_candidates_stop_at_nomination_without_closing_the_channel() -> Result<()> {
    use crate::peer::{NativeEvent, tests::{driver, support::{endpoint, exchange, open}}};
    use piik_core::wire::{Command as WireCommand, PairInfo};

    let (mut driver, mut events, mut commands, _stop) = driver();
    let (runtime, bound) = Runtime::fixed_loopback()?;
    std::mem::replace(&mut driver.transport, runtime).close().await;
    let remote = Runtime::ipv4_loopback();
    let id = Uuid::new_v4();
    driver.create_pair(&PairInfo { id, peer_id: Uuid::new_v4(), udp_preparation: None,
        can_receive_large_h264: false, can_receive_video_layers: false,
        rooms: vec![], incoming: vec![], outgoing: vec![] }).await?;
    let pc = driver.pairs[&id].pc.clone();
    let (other, mut incoming) = endpoint(&remote, id).await?;
    let mut opened = None;
    let mut sent = Vec::new();
    let initial = pc.call(|e| Ok(e.rtc.direct_api().local_ice_credentials().ufrag)).await?;
    let mut generation = initial.clone();
    let mut delayed = None;
    for port in [42000, 42001, 42002, 42003] {
        // Keep the answer here until the new generation's first trickle has been checked.
        let answer = if port == 42002 {
            let offer = other.call(|e| {
                let mut change = e.rtc.sdp_api();
                change.ice_restart(true);
                let (offer, pending) = change.apply().context("missing restart offer")?;
                e.pending = Some(pending);
                Ok(offer.to_sdp_string())
            }).await?;
            let answer = pc.accept("offer".into(), offer).await?.context("missing restart answer")?;
            generation = pc.call(|e| {
                ensure!(e.rtc.has_send_consent() && e.rtc.consented_send_path().is_none());
                ensure!(e.connection_metrics().relayed.is_none());
                Ok(e.rtc.direct_api().local_ice_credentials().ufrag)
            }).await?;
            ensure!(generation != initial);
            ensure!(!pc.current_candidate(initial.clone(), false).await);
            driver.event(delayed.take().unwrap()).await?;
            Some(answer)
        } else {
            None
        };
        let mapped = SocketAddr::new("127.0.0.2".parse()?, port);
        pc.call(move |e| {
            e.admit_resumed_candidate(Candidate::server_reflexive(mapped, bound, "udp")?);
            Ok(())
        }).await?;
        let event = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let event = events.recv().await.expect("transport retired");
                if matches!(event, Event::ResumeCandidate(..)) {
                    break event;
                }
            }
        }).await?;
        if let Event::ResumeCandidate(pair, instance, candidate) = &event {
            ensure!(*pair == id && *instance == pc.instance);
            ensure!(candidate.ufrag() == Some(generation.as_str()));
            if port == 42001 {
                delayed = Some(Event::ResumeCandidate(*pair, *instance, candidate.clone()));
            }
            if port == 42002 {
                driver.event(Event::ResumeCandidate(id, Uuid::new_v4(), candidate.clone())).await?;
            }
        }
        let Event::ResumeCandidate(_, _, ref observed) = event else { unreachable!() };
        let queued = observed.clone();
        // A normal candidate need not wait for another turn on the transport.
        let held = pc.tx.reserve_many(pc.tx.max_capacity()).await?;
        tokio::time::timeout(Duration::from_secs(2), driver.event(event)).await??;
        drop(held);
        while let Ok(event) = commands.try_recv() {
            let NativeEvent::Command(WireCommand::Signal { pair_id, payload }) = event else { continue };
            if let Some(candidate) = payload.candidate {
                ensure!(pair_id == id && candidate.username_fragment.as_ref() == Some(&generation));
                sent.push(Candidate::from_sdp_string(&candidate.candidate.unwrap())?.addr().port());
            }
        }
        if opened.is_none() {
            let tx = driver.commands.clone();
            let slots = tx.reserve_many(tx.max_capacity()).await?;
            let pending = driver.send_candidate(id, queued, None);
            tokio::pin!(pending);
            ensure!(futures_util::poll!(&mut pending).is_pending());
            opened = Some(open(&pc, &other, &mut incoming).await?);
            ensure!(pc.selected_direct().await?);
            drop(slots);
            pending.await?;
            ensure!(commands.try_recv().is_err());
        }
        if let Some(answer) = answer {
            other.accept(answer.kind, answer.sdp.unwrap()).await?;
            tokio::time::timeout(Duration::from_secs(5), async {
                while !pc.selected_direct().await? {
                    tokio::task::yield_now().await;
                }
                Ok::<_, anyhow::Error>(())
            }).await??;
        }
        // Ordinary replay checks currency, independently of the fresh trickle cutoff.
        ensure!(pc.current_candidate(generation.clone(), false).await);
    }
    let (left, right) = opened.unwrap();
    exchange(&left, &right, "still open").await?;
    driver.close().await?;
    remote.close().await;
    assert_eq!(sent, [42000, 42002]);
    Ok(())
}

#[tokio::test]
async fn ordinary_trickle_reaches_the_ice_agent_before_or_after_the_first_sdp() -> Result<()> {
    use crate::peer::tests::driver;
    use piik_core::wire::{PairInfo, Signal};
    let mut remote = Rtc::new(Instant::now());
    let mut sdp = remote.sdp_api();
    sdp.add_channel("piik-room".into());
    let offer = sdp.apply().context("missing initial offer")?.0.to_sdp_string();
    let description: Signal = serde_json::from_value(serde_json::json!({
        "exchangeId": Uuid::new_v4(), "description": { "type": "offer", "sdp": offer },
    }))?;
    // Build the offer first so its SDP cannot supply any of the trickled candidates.
    let mut sockets = Vec::new();
    let mut batch = Vec::new();
    for _ in 0..129 {
        let socket = UdpSocket::bind("127.0.0.1:0").await?;
        let host = Candidate::host(socket.local_addr()?, "udp")?;
        let local = remote.add_local_candidate(host).context("duplicate local address")?.clone();
        batch.push(crate::peer::signal_candidate(local, None));
        sockets.push(socket);
    }
    for early in [false, true] {
        let (mut driver, _events, _replies, _stop) = driver();
        std::mem::replace(&mut driver.transport, Runtime::fixed_loopback()?.0).close().await;
        let id = Uuid::new_v4();
        driver.create_pair(&PairInfo { id, peer_id: Uuid::new_v4(), udp_preparation: None,
            can_receive_large_h264: false,
            can_receive_video_layers: false, rooms: vec![], incoming: vec![], outgoing: vec![] }).await?;
        if !early { driver.signal(id, description.clone()).await?; }
        for candidate in &batch {
            let signal = Signal { candidate: Some(candidate.clone()), description: None, exchange_id: None,
                tracks: None, resync: None, picture: None, udp: None };
            ensure!(signal.valid());
            driver.signal(id, signal).await?;
        }
        // A browser finishes a generation with an empty candidate, not a malformed address.
        let end = Signal { candidate: Some(piik_core::wire::Candidate {
            candidate: Some(String::new()), ..batch[0].clone()
        }), description: None, exchange_id: None, tracks: None, resync: None, picture: None, udp: None };
        ensure!(end.valid());
        driver.signal(id, end).await?;
        assert_eq!(driver.pairs[&id].candidates.len(), if early { batch.len() } else { 0 });
        if early { driver.signal(id, description.clone()).await?; }
        let offered = batch.iter().map(|c| Candidate::from_sdp_string(c.candidate.as_deref().unwrap()))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let admitted = driver.pairs[&id].pc.call(move |engine| Ok(offered.iter()
            .filter(|candidate| engine.rtc.direct_api().invalidate_candidate(candidate)).count())).await?;
        driver.close().await?;
        ensure!(admitted == batch.len(), "early={early}: ICE agent received {admitted}/{} ordinary candidates", batch.len());
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn established_input_lane_reopens_after_peer_close_while_video_is_playing() -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let id = f.sink;
        let flow = f.plans.last().unwrap().outgoing[0].id;
        let ready = |f: &Fixture| {
            let pair = &f.driver.pairs[&id];
            pair.input.as_ref().is_some_and(|(token, _, _)| {
                pair.data
                    .senders()
                    .current(crate::data::Lane::Input, *token, true)
            })
        };
        f.until(|f| {
            ready(f)
                && f.driver.pairs[&id]
                    .outputs
                    .contains_key(&(flow, MediaKind::Video))
        })
        .await?;
        let (_, stream) = f.output(flow, MediaKind::Video);
        f.until(|f| f.observed(&stream, MediaKind::Video).is_some())
            .await?;
        let (track, ssrc, before) = f.observed(&stream, MediaKind::Video).unwrap();
        let original = f.driver.pairs[&id].input.as_ref().unwrap().0;
        ensure!(!f.driver.pairs[&id].polite);
        f.remote[&id]
            .call(|engine| {
                let channel = engine
                    .channels
                    .values()
                    .find(|c| c.config.label == "piik-input")
                    .and_then(|c| c.id)
                    .context("peer input channel did not open")?;
                engine.rtc.direct_api().close_data_channel(channel);
                Ok(())
            })
            .await?;
        f.until(|f| ready(f) && f.driver.pairs[&id].input.as_ref().unwrap().0 != original)
            .await
            .context("input must recover without another room snapshot")?;
        f.until(|f| {
            f.observed(&stream, MediaKind::Video)
                .is_some_and(|(id, current_ssrc, ts)| {
                    id == track && current_ssrc == ssrc && ts != before
                })
        })
        .await?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    f.close().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn established_bulk_lane_reopens_after_peer_close_while_video_is_playing() -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        let id = f.sink;
        let flow = f.plans.last().unwrap().outgoing[0].id;
        let ready = |f: &Fixture| {
            let pair = &f.driver.pairs[&id];
            pair.bulk.as_ref().is_some_and(|(token, _, _)| {
                pair.data
                    .senders()
                    .current(crate::data::Lane::Bulk, *token, true)
            })
        };
        f.until(|f| {
            ready(f)
                && f.driver.pairs[&id]
                    .outputs
                    .contains_key(&(flow, MediaKind::Video))
        })
        .await?;
        let (_, stream) = f.output(flow, MediaKind::Video);
        f.until(|f| f.observed(&stream, MediaKind::Video).is_some())
            .await?;
        let (track, ssrc, before) = f.observed(&stream, MediaKind::Video).unwrap();
        let control = f.driver.pairs[&id].dc.as_ref().context("original control missing")?.0;
        let original = f.driver.pairs[&id].bulk.as_ref().unwrap().0;
        ensure!(!f.driver.pairs[&id].polite);
        f.remote[&id]
            .call(|engine| {
                let channel = engine
                    .channels
                    .values()
                    .find(|c| c.config.label == "piik-file")
                    .and_then(|c| c.id)
                    .context("peer bulk channel did not open")?;
                engine.rtc.direct_api().close_data_channel(channel);
                Ok(())
            })
            .await?;
        f.until(|f| ready(f) && f.driver.pairs[&id].bulk.as_ref().unwrap().0 != original)
            .await
            .context("bulk must recover without another room snapshot")?;
        f.until(|f| {
            f.observed(&stream, MediaKind::Video)
                .is_some_and(|(id, current_ssrc, ts)| {
                    id == track && current_ssrc == ssrc && ts != before
                })
        })
        .await?;
        let pair = &f.driver.pairs[&id];
        ensure!(pair.dc.as_ref().is_some_and(|(token, _, _)| *token == control));
        ensure!(pair.data.senders().current(crate::data::Lane::Control, control, true));
        Ok::<_, anyhow::Error>(())
    }
    .await;
    f.close().await;
    result
}

#[tokio::test]
async fn refused_input_receive_resets_only_its_sctp_stream() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};
    let runtime = Runtime::ipv4_loopback();
    let result = tokio::time::timeout(Duration::from_secs(8), async {
        let (left, _events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (right, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (control, remote_control) = open(&left, &right, &mut events).await?;
        let mut lanes = Vec::new();
        for label in ["piik-file", "piik-input"] {
            let local = left.create_channel(label).await?;
            ensure!(left.offer().await?.is_none());
            let remote = loop {
                match events.recv().await.context("peer ended")? {
                    Event::Channel(_, channel, _) if channel.label == label => break channel,
                    _ => {}
                }
            };
            for channel in [&local, &remote] {
                ensure!(matches!(channel.poll().await, Some(ChannelEvent::Open)));
            }
            lanes.push((local, remote));
        }
        let (input, remote_input) = lanes.pop().unwrap();
        let (bulk, remote_bulk) = lanes.pop().unwrap();
        ensure!(input.write(true, vec![1], crate::data::MessageScope::Bytes(None), true).await?);
        // Keep the first input in the slow reader's FIFO. Reserve the remaining
        // allowance to exercise refusal without flooding the actual connection.
        let memory = right.call(|e| Ok(e.receive_memory.clone())).await?;
        while memory.available_permits() == RECEIVE_MEMORY { tokio::task::yield_now().await; }
        let held = memory.clone().try_acquire_many_owned(memory.available_permits() as u32)?;
        ensure!(input.write(true, vec![2], crate::data::MessageScope::Bytes(None), true).await?);
        ensure!(matches!(input.poll().await, Some(ChannelEvent::Close)));
        ensure!(matches!(remote_input.poll().await, Some(ChannelEvent::Message(bytes)) if bytes == [1]));
        ensure!(matches!(remote_input.poll().await, Some(ChannelEvent::Close)));
        drop(held);
        right.call(|e| {
            ensure!(!e.overflow.load(Ordering::Acquire));
            ensure!(e.receive_memory.available_permits() == RECEIVE_MEMORY);
            Ok(())
        }).await?;
        exchange(&control, &remote_control, "control after input closed").await?;
        exchange(&remote_bulk, &bulk, "bulk after input closed").await?;
        Ok::<_, anyhow::Error>(())
    }).await;
    runtime.close().await;
    result?
}

#[tokio::test]
async fn saturated_channel_announcement_closes_only_the_unclaimed_input() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};

    let runtime = Runtime::ipv4_loopback();
    let result = async {
        let (left, _left_events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (right, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (room, remote_room) = open(&left, &right, &mut events).await?;
        right.call(|engine| {
            let EventTarget::Peer(events) = &engine.events else { unreachable!() };
            while events.try_send(Event::State(engine.handle.pair, PeerState::Connected)).is_ok() {}
            Ok(())
        }).await?;

        let input = left.create_channel("piik-input").await?;
        ensure!(left.offer().await?.is_none());
        tokio::time::timeout(Duration::from_secs(5), async {
            ensure!(matches!(input.poll().await, Some(ChannelEvent::Open)));
            ensure!(matches!(input.poll().await, Some(ChannelEvent::Close)));
            Ok::<_, anyhow::Error>(())
        }).await.context("creator did not observe the rejected channel close")??;
        right.call(|engine| {
            ensure!(engine.channels.len() == 1);
            ensure!(!engine.overflow.load(Ordering::Acquire));
            Ok(())
        }).await?;
        exchange(&room, &remote_room, "room survived input rejection").await?;
        Ok(())
    }.await;
    runtime.close().await;
    result
}

#[tokio::test]
async fn source_ended_before_ready_fails_only_its_current_flow() -> Result<()> {
    reader_end_case(None).await
}

#[derive(Clone, Copy, Debug)]
enum ResumeReader {
    Withdrawn,
    Replaced,
    Remapped,
    ChangedPublisher,
    ChangedCodec,
    Retained,
    TrialAudio,
}

#[cfg(not(target_os = "android"))]
#[tokio::test]
async fn offline_reader_failure_survives_only_its_current_lease() -> Result<()> {
    use ResumeReader::*;
    for case in [Withdrawn, Replaced, Remapped, ChangedPublisher, ChangedCodec, Retained, TrialAudio] {
        reader_end_case(Some(case)).await?;
    }
    Ok(())
}

async fn reader_end_case(resume: Option<ResumeReader>) -> Result<()> {
    use crate::{
        media::MediaKind,
        peer::{
            tests::{
                driver,
                support::{video_payloads, vp8},
            },
            NativeEvent, Pair,
        },
    };
    use piik_core::wire::{
        Command as WireCommand, FlowBinding, FlowState, Kind, PublicationInfo,
    };

    let (mut driver, mut events, mut reports, _stop) = driver();
    let (ready, mut sources) = mpsc::channel(8);
    driver.ready_sources = ready;
    let pair = Uuid::new_v4();
    let (commands, receiver) = mpsc::channel(1);
    drop(receiver); // Exercise Driver/Track queues without constructing a network engine.
    let pc = Transport {
        negotiation_needed: Default::default(),
        initial_candidates: Weak::new(),
        trickle: Weak::new(),
        turn_possible: false,
        shared_v4: None,
        pair,
        instance: Uuid::new_v4(),
        tx: commands,
    };
    let state = Arc::new(AtomicU8::new(PeerState::Connected as u8));
    let data = crate::data::DataLink::new(pair, driver.events.clone());
    let (demand, _) = watch::channel(BandwidthDemand {
        presentation: false,
        minimum_bps: 0,
        desired: Bitrate::ZERO,
    });
    let (_, bandwidth) = watch::channel(Estimate::Startup(0.0));
    let screen = Uuid::new_v4();
    let voice = Uuid::new_v4();
    let flows = [(screen, Kind::Screen), (voice, Kind::Voice)].map(|(publication, kind)| {
        driver.publications.insert(
            publication,
            PublicationInfo {
                screen: (kind == Kind::Screen).then(|| piik_core::wire::ScreenInfo {
                    predecessor: None,
                    direct_limit: None,
                    source: Default::default(),
                    title: None,
                }),
                id: publication,
                room_id: "room".into(),
                session_id: Uuid::new_v4(),
                user_id: Uuid::new_v4(),
                kind,
                paused: false,
                audience: vec![],
                video_settings: None,
            },
        );
        FlowBinding {
            id: Uuid::new_v4(),
            publication_id: publication,
            input_flow_id: None,
            presentation: false,
            selected: true,
        }
    });
    driver.pairs.insert(
        pair,
        Pair {
            preparation_result: None,
            plan: piik_core::wire::PairInfo {
                id: pair,
                peer_id: Uuid::new_v4(),
                rooms: vec![],
                incoming: flows.to_vec(),
                outgoing: vec![],
                udp_preparation: None,
                can_receive_large_h264: false,
                can_receive_video_layers: false,
            },
            pc: pc.clone(),
            mapping: None,
            polite: true,
            pending_offer: None,
            stable_outputs: None,
            answer: None,
            ignore_offer: false,
            candidates: vec![],
            remote: HashMap::from([
                ("screen".into(), flows[0].id),
                ("voice".into(), flows[1].id),
            ]),
            floors: Default::default(),
            latest: HashMap::new(),
            ended_inputs: HashMap::new(),
            outputs: HashMap::new(),
            picture: None,
            carriers: Default::default(),
            rejected_outputs: HashMap::new(),
            reports: Default::default(),
            bandwidth,
            demand,
            tasks: HashMap::new(),
            dc: None,
            bulk: None,
            bulk_reopen_pending: false,
            input: None,
            data,
            state,
            room_data_failed: false,
            reported: HashSet::new(),
            overflow: Arc::new(AtomicBool::new(false)),
        },
    );
    let track = |stream: &str, kind, codec: RtpCodec| {
        let (send, receive) = mpsc::channel(8);
        (
            Track {
                transport: pc.clone(),
                flow_id: Some(if stream == "voice" {
                    flows[1].id
                } else {
                    flows[0].id
                }),
                carrier_family: None,
                mid: "0".into(),
                stream: stream.into(),
                id: format!("{stream}-track"),
                kind,
                rids: vec![],
                first_ssrc: 1,
                first_codec: RtpCodecParameters {
                    rtp_codec: codec,
                    payload_type: 96,
                },
                packets: Arc::new(tokio::sync::Mutex::new(receive)),
                encodings: Default::default(),
                reports: Arc::new(Mutex::new(HashMap::from([(
                    1,
                    (
                        SourceClockReport {
                            ssrc: 1,
                            ntp_time: 0,
                            rtp_time: 0,
                        },
                        Instant::now(),
                    ),
                )]))),
            },
            send,
        )
    };
    let packet = |payload, sequence, marker| rtp::Packet {
        header: rtp::header::Header {
            version: 2,
            ssrc: 1,
            timestamp: 3000,
            sequence_number: sequence,
            marker,
            ..Default::default()
        },
        payload,
    };
    let result = tokio::time::timeout(Duration::from_secs(2), async {
        let reported = |event, flow, expected| matches!(event, Ok(NativeEvent::Command(WireCommand::FlowState {
            pair_id, flow_id, state,
        })) if pair_id == pair && flow_id == flow && state == expected);
        let settings: piik_core::wire::VideoSettings = crate::capture::Settings {
            width: 640, height: 360, fps: 30, bitrate: 500_000,
            degradation_preference: piik_core::wire::DegradationPreference::Balanced,
        }.into();
        if resume.is_none() {
            // A format rejection is local to an admitted, selected video flow.
            // The inactive name, voice companion and a retired stream cannot claim it.
            use piik_core::wire::StrictCodec;
            for (required, mime, expected) in [
                (StrictCodec::Av1, "video/AV1", FlowState::CodecUnsupportedAv1),
                (StrictCodec::H265, "video/H265", FlowState::CodecUnsupportedHevc),
                (StrictCodec::H264, "video/H264", FlowState::CodecUnsupportedH264),
                (StrictCodec::Vp8, "video/VP8", FlowState::CodecUnsupportedVp8),
                (StrictCodec::Av1, "video/unknown", FlowState::VideoUnavailable),
            ] {
                driver.publications.get_mut(&screen).unwrap().video_settings =
                    Some(piik_core::wire::VideoSettings { strict_codec: Some(required), ..settings });
                let rejected = RtpCodec { mime_type: mime.into(), clock_rate: 1, ..Default::default() };
                let (retired, _) = track("old", MediaKind::Video, rejected.clone());
                driver.event(Event::Track(pair, retired)).await?;
                ensure!(reports.try_recv().is_err());
                let (bad, _) = track("screen", MediaKind::Video, rejected);
                driver.event(Event::Track(pair, bad)).await?;
                ensure!(reported(reports.try_recv(), flows[0].id, expected));
                ensure!(reports.try_recv().is_err());
            }
            driver.publications.get_mut(&screen).unwrap().video_settings = None;
            // The transport gets the track kind from its media line and the codec from its payload.
            let (unusable, _) = track("voice", MediaKind::Audio, vp8());
            driver.event(Event::Track(pair, unusable)).await?;
            ensure!(reported(reports.try_recv(), flows[1].id, FlowState::Failed), "selected voice audio rejection must report Failed");
            for (stream, kind) in [("voice", MediaKind::Video), ("screen", MediaKind::Audio)] {
                let (extra, _) = track(stream, kind, vp8());
                driver.event(Event::Track(pair, extra)).await?;
            }
            ensure!(reports.try_recv().is_err(), "extra media failed a selected flow");
            driver.pairs.get_mut(&pair).unwrap().plan.incoming[0].selected = false;
            let (trial_audio, _) = track("screen", MediaKind::Audio, vp8());
            driver.event(Event::Track(pair, trial_audio)).await?;
            ensure!(reported(reports.try_recv(), flows[0].id, FlowState::Failed));
            driver.pairs.get_mut(&pair).unwrap().plan.incoming[0].selected = true;
        }

        let (audio, audio_packets) = track("voice", MediaKind::Audio, crate::peer::codec());
        driver.track(pair, audio).await?;
        audio_packets.send(TrackEvent::Rtp(packet(vec![0xf8, 0xff, 0xfe].into(), 1, true), 1, 3000, crate::peer::codec())).await?;
        let audio = sources.recv().await.context("voice source")?;
        let audio_id = audio.source.id;
        driver.source_ready(audio).await;
        let audio_reader = driver.pairs[&pair].latest[&(flows[1].id, MediaKind::Audio)];
        ensure!(reported(reports.try_recv(), flows[1].id, FlowState::Forwardable));
        driver.resync().await;
        ensure!(reported(reports.try_recv(), flows[1].id, FlowState::Forwardable));

        let (video, video_packets) = track("screen", MediaKind::Video, vp8());
        driver.track(pair, video).await?;
        let key = (flows[0].id, MediaKind::Video);
        let reader = driver.pairs[&pair].latest[&key];
        let payloads = video_payloads(&vp8(), 1, true)?;
        let count = payloads.len();
        for (index, payload) in payloads.into_iter().enumerate() {
            video_packets.send(TrackEvent::Rtp(packet(payload, index as u16 + 1, index + 1 == count), index as u64 + 1, 3000, vp8())).await?;
        }
        if let Some(case) = resume {
            // Unlike the queued-Ready test, first establish a live video source.
            let ready = sources.recv().await.context("screen source")?;
            let source = ready.source.id;
            driver.source_ready(ready).await;
            ensure!(driver.sources.contains_key(&source));
            ensure!(reported(reports.try_recv(), key.0, FlowState::Forwardable));
            driver.admitted.insert(pair);
            #[cfg(not(target_os = "android"))]
            {
                driver.transport.test_interfaces = Some(n0_watcher::Watchable::new(netwatch::interfaces::State::fake()));
            }
            let trial = matches!(case, ResumeReader::TrialAudio);
            let (ended_key, ended_reader) = if trial {
                // A trial requires both tracks. Its picture survives this audio failure.
                driver.pairs.get_mut(&pair).unwrap().plan.incoming[0].selected = false;
                let (audio, sender) = track("screen", MediaKind::Audio, crate::peer::codec());
                driver.track(pair, audio).await?;
                let companion = (key.0, MediaKind::Audio);
                sender.send(TrackEvent::End).await?;
                (companion, driver.pairs[&pair].latest[&companion])
            } else {
                video_packets.send(TrackEvent::End).await?;
                (key, reader)
            };
            let ended = events.recv().await.context("screen reader end")?;
            ensure!(matches!(&ended, Event::SourceEnded { pair: id, key: k, reader: r, failure: None }
                if *id == pair && *k == ended_key && *r == ended_reader));
            driver.event(ended).await?;
            ensure!(driver.sources.contains_key(&source) == trial);
            ensure!(!driver.pairs[&pair].latest.contains_key(&ended_key));
            let terminal = reports.try_recv()?;
            ensure!(matches!(&terminal, NativeEvent::Command(WireCommand::FlowState {
                pair_id, flow_id, state: FlowState::Failed,
            }) if *pair_id == pair && *flow_id == key.0));
            crate::session::consume_offline_report(pair, terminal).await?;
            ensure!(reports.try_recv().is_err());

            let mut plan = driver.pairs[&pair].plan.clone();
            let mut replacement = None;
            match case {
                ResumeReader::Withdrawn => plan.incoming.retain(|flow| flow.id != key.0),
                ResumeReader::Replaced => {
                    let (next, packets) = track("screen", MediaKind::Video, vp8());
                    driver.track(pair, next).await?;
                    let new_reader = driver.pairs[&pair].latest[&key];
                    ensure!(new_reader != reader);
                    replacement = Some((new_reader, packets)); // Still waiting for its first packet.
                }
                ResumeReader::Remapped => {
                    let remote = &mut driver.pairs.get_mut(&pair).unwrap().remote;
                    remote.remove("screen");
                    remote.insert("successor".into(), key.0);
                }
                ResumeReader::ChangedPublisher => {
                    driver.publications.get_mut(&screen).unwrap().session_id = Uuid::new_v4();
                }
                ResumeReader::ChangedCodec => {
                    driver.publications.get_mut(&screen).unwrap().video_settings = Some(piik_core::wire::VideoSettings {
                        strict_codec: Some(piik_core::wire::StrictCodec::Vp8), ..settings
                    });
                }
                ResumeReader::Retained => plan.incoming[0].presentation = true,
                ResumeReader::TrialAudio => {}
            }
            driver.resumed().await;
            let publications = driver.publications.values().cloned().collect();
            driver.update(vec![plan], publications, vec![], vec![]).await;
            driver.resync().await;
            let current = &driver.pairs[&pair];
            ensure!(current.connected() && current.pc.instance == pc.instance);
            ensure!(driver.sources.contains_key(&audio_id));
            if let Some((id, _)) = &replacement {
                ensure!(current.latest.get(&key) == Some(id) && current.tasks.contains_key(id));
            }
            let states: Vec<_> = std::iter::from_fn(|| reports.try_recv().ok()).filter_map(|e| match e {
                NativeEvent::Command(WireCommand::FlowState { pair_id, flow_id, state }) =>
                    Some((pair_id, flow_id, state)),
                _ => None,
            }).collect();
            ensure!(states.contains(&(pair, flows[1].id, FlowState::Forwardable)), "missing sibling voice proof");
            let failures: Vec<_> = states.iter().copied().filter(|(_, flow, state)| {
                *flow == key.0 || *state == FlowState::Failed
            }).collect();
            if trial {
                ensure!(failures == [(pair, key.0, FlowState::Failed)], "contradictory trial reports: {states:?}");
            } else if matches!(case, ResumeReader::Retained) {
                ensure!(failures == [(pair, key.0, FlowState::Failed)], "lost current screen failure: {states:?}");
                let (next, _packets) = track("screen", MediaKind::Video, vp8());
                driver.track(pair, next).await?;
                driver.resumed().await;
                driver.resync().await;
                ensure!(!std::iter::from_fn(|| reports.try_recv().ok()).any(|event| {
                    reported(Ok(event), key.0, FlowState::Failed)
                }), "repeated resume replayed a replaced reader");
            } else {
                ensure!(failures.is_empty(), "stale failure after {case:?}: {states:?}");
            }
            return Ok(());
        }
        video_packets.send(TrackEvent::End).await?;
        let ended = events.recv().await.context("reader terminal event")?;
        ensure!(matches!(ended, Event::SourceEnded { pair: ended_pair, key: ended_key, reader: ended_reader, failure: None }
            if ended_pair == pair && ended_key == key && ended_reader == reader));
        ensure!(sources.len() == 1 && driver.sources.len() == 1, "Ready must remain queued when End is consumed");
        while !driver.pairs[&pair].tasks[&reader].task.is_finished() {
            tokio::task::yield_now().await;
        }
        // Unrelated Track/plan work must not forget a queued terminal event's owner.
        let (companion, companion_packets) = track("screen", MediaKind::Audio, crate::peer::codec());
        driver.track(pair, companion).await?;
        let plan = driver.pairs[&pair].plan.clone();
        driver.apply_pair(plan).await?;
        driver.event(ended).await?;
        let ready = sources.recv().await.context("queued video Ready")?;
        let ended_source = ready.source.id;
        driver.source_ready(ready).await;
        driver.event(Event::SourceEnded { pair, key, reader, failure: Some(crate::peer::VideoReadFailure::Invalid) }).await?;

        ensure!(!driver.sources.contains_key(&ended_source), "late Ready revived its ended reader");
        ensure!(driver.pairs[&pair].connected() && driver.pairs[&pair].pc.instance == pc.instance);
        ensure!(!driver.pairs[&pair].latest.contains_key(&key) && !driver.pairs[&pair].tasks.contains_key(&reader));
        ensure!(driver.sources.contains_key(&audio_id) && driver.pairs[&pair].latest[&(flows[1].id, MediaKind::Audio)] == audio_reader);
        // An unready selected screen-audio reader is optional to its picture.
        companion_packets.send(TrackEvent::End).await?;
        driver.event(events.recv().await.context("companion audio end")?).await?;
        // A source declaration can change before a successor has produced a Track.
        let (old, old_packets) = track("screen", MediaKind::Video, vp8());
        driver.track(pair, old).await?;
        old_packets.send(TrackEvent::End).await?;
        let old_end = events.recv().await.context("withdrawn stream end")?;
        let current = driver.pairs.get_mut(&pair).unwrap();
        current.remote.remove("screen");
        current.remote.insert("replacement".into(), flows[0].id);
        driver.event(old_end).await?;
        // An older reader's queued End cannot retire a newer reader on the same flow.
        let (old, old_packets) = track("replacement", MediaKind::Video, vp8());
        driver.track(pair, old).await?;
        old_packets.send(TrackEvent::End).await?;
        let old_end = events.recv().await.context("superseded reader end")?;
        let (next, _next_packets) = track("replacement", MediaKind::Video, vp8());
        driver.track(pair, next).await?;
        let next_reader = driver.pairs[&pair].latest[&key];
        driver.event(old_end).await?;
        ensure!(driver.pairs[&pair].latest[&key] == next_reader && driver.pairs[&pair].tasks.contains_key(&next_reader));
        let previous_reports: Vec<_> = std::iter::from_fn(|| reports.try_recv().ok()).collect();
        let current = driver.pairs.get_mut(&pair).unwrap().tasks.get_mut(&next_reader).unwrap();
        current.task.abort();
        let _ = (&mut current.task).await;
        current.task = crate::peer::spawn_reader(driver.events.clone(), pair, key, next_reader, async {
            panic!("synthetic current video reader panic");
        });
        driver.event(events.recv().await.context("panicked reader end")?).await?;
        ensure!(!driver.pairs[&pair].tasks.contains_key(&next_reader));
        ensure!(matches!(reports.try_recv(), Ok(NativeEvent::Command(WireCommand::FlowState {
            pair_id, flow_id, state: FlowState::Failed,
        })) if pair_id == pair && flow_id == key.0));
        ensure!(reports.try_recv().is_err());
        let (received, mut packets) = mpsc::channel(1);
        driver.relay.set(audio_id, vec![received]);
        audio_packets.send(TrackEvent::Rtp(packet(vec![0xf8, 0xff, 0xfe].into(), 2, true), 2, 3960, crate::peer::codec())).await?;
        ensure!(packets.recv().await.is_some(), "sibling voice reader stopped");
        ensure!(matches!(previous_reports.as_slice(), [NativeEvent::Command(WireCommand::FlowState {
            pair_id, flow_id, state: FlowState::Failed,
        })] if *pair_id == pair && *flow_id == key.0), "ended current video must report one scoped failure before Ready");
        audio_packets.send(TrackEvent::End).await?;
        driver.event(events.recv().await.context("voice audio end")?).await?;
        ensure!(matches!(reports.try_recv(), Ok(NativeEvent::Command(WireCommand::FlowState {
            pair_id, flow_id, state: FlowState::Failed,
        })) if pair_id == pair && flow_id == flows[1].id));
        ensure!(reports.try_recv().is_err());
        Ok(())
    }).await.unwrap_or_else(|error| Err(error.into()));
    for (_, pair) in std::mem::take(&mut driver.pairs) {
        crate::peer::close_pair(
            pair,
            crate::diagnostics::RetirementReason::ProjectionRemoved,
        )
        .await;
    }
    driver.bytes.close().await;
    driver.transport.close().await;
    result
}

async fn install_retirement_pair(
    driver: &mut crate::peer::Driver,
) -> (
    Uuid,
    impl std::future::Future<Output = oneshot::Sender<()>>,
    tokio::task::AbortHandle,
    oneshot::Receiver<()>,
) {
    use crate::peer::{Pair, Reader};
    // Use the real Transport command boundary without binding any UDP socket.
    let (commands, mut requests) = mpsc::channel(8);
    let id = Uuid::new_v4();
    let instance = Uuid::new_v4();
    let pc = Transport {
        negotiation_needed: Default::default(),
        initial_candidates: Weak::new(),
        trickle: Weak::new(),
        turn_possible: false,
        shared_v4: None,
        pair: id,
        instance,
        tx: commands,
    };
    let state = Arc::new(AtomicU8::new(PeerState::Connected as u8));
    let data = crate::data::DataLink::new(id, driver.events.clone());
    let (demand, _) = watch::channel(BandwidthDemand {
        presentation: false,
        minimum_bps: 0,
        desired: Bitrate::ZERO,
    });
    let (_, bandwidth) = watch::channel(Estimate::Startup(0.0));
    let (started, running) = oneshot::channel();
    let (ended, dropped) = oneshot::channel();
    struct Ended(Option<oneshot::Sender<()>>);
    impl Drop for Ended {
        fn drop(&mut self) {
            if let Some(done) = self.0.take() {
                let _ = done.send(());
            }
        }
    }
    let reader = tokio::spawn(async move {
        let _ended = Ended(Some(ended));
        let _ = started.send(());
        std::future::pending::<()>().await;
    });
    let observer = reader.abort_handle();
    running.await.unwrap();
    driver.pairs.insert(
        id,
        Pair {
            preparation_result: None,
            plan: piik_core::wire::PairInfo {
                id,
                peer_id: Uuid::new_v4(),
                rooms: vec![],
                incoming: vec![],
                outgoing: vec![],
                udp_preparation: None,
                can_receive_large_h264: false,
                can_receive_video_layers: false,
            },
            pc,
            mapping: None,
            polite: false,
            pending_offer: None,
            stable_outputs: None,
            answer: None,
            ignore_offer: false,
            candidates: vec![],
            remote: HashMap::new(),
            floors: Default::default(),
            latest: HashMap::new(),
            ended_inputs: HashMap::new(),
            outputs: HashMap::new(),
            picture: None,
            carriers: Default::default(),
            rejected_outputs: HashMap::new(),
            reports: crate::media::OutputStreams::default(),
            bandwidth,
            demand,
            tasks: HashMap::from([(
                Uuid::new_v4(),
                Reader {
                    key: (Uuid::new_v4(), MediaKind::Video),
                    mid: str0m::media::Mid::from("retiring"),
                    track: "retiring".into(),
                    stream: "retiring".into(),
                    task: reader,
                },
            )]),
            dc: None,
            bulk: None,
            bulk_reopen_pending: false,
            input: None,
            data,
            state,
            room_data_failed: false,
            reported: HashSet::new(),
            overflow: Arc::new(AtomicBool::new(false)),
        },
    );
    let removal = async move {
        let Some(Command::Run(pair, generation, metrics)) = requests.recv().await else {
            panic!("expected transport metrics request before removal");
        };
        assert_eq!((pair, generation), (id, instance));
        // A retired engine cannot answer the metrics request. Dropping the action
        // releases its reply sender, letting close_pair continue to removal.
        drop(metrics);

        let Some(Command::Remove(pair, generation, done)) = requests.recv().await else {
            panic!("expected transport removal request");
        };
        assert_eq!((pair, generation), (id, instance));
        done
    };
    (id, removal, observer, dropped)
}

#[tokio::test]
async fn cancelled_room_lane_retirement_keeps_the_bulk_reader_for_shutdown() -> Result<()> {
    let (mut driver, _events, _commands, _stop) = crate::peer::tests::driver();
    let (id, removal, _, _) = install_retirement_pair(&mut driver).await;
    let next = driver.pairs[&id].plan.clone();
    driver.pairs.get_mut(&id).unwrap().plan.rooms.push("room".into());
    let mut producers = Vec::new();
    for label in ["piik-room", "piik-file"] {
        let (tx, rx) = mpsc::unbounded_channel();
        producers.push(tx);
        let channel = Arc::new(Channel {
            transport: driver.pairs[&id].pc.clone(),
            token: Uuid::new_v4(),
            label: label.into(),
            rx: Arc::new(tokio::sync::Mutex::new(rx)),
            low: Arc::new(Notify::new()),
            closed: Arc::new(AtomicBool::new(false)),
        });
        driver.install_dc(id, channel).await?;
    }
    let pair = &driver.pairs[&id];
    let closing = pair.dc.as_ref().unwrap().1.closed.clone();
    let bulk = pair.bulk.as_ref().unwrap().2.abort_handle();
    // The mock transport holds the first Channel::close call at its command reply.
    let mut update = Box::pin(driver.apply_pair(next));
    tokio::time::timeout(Duration::from_secs(2), async {
        tokio::select! {
            _ = &mut update => panic!("unexpected channel close acknowledgement"),
            _ = async { while !closing.load(Ordering::Acquire) { tokio::task::yield_now().await; } } => {}
        }
    }).await?;
    drop(update);
    drop(removal);
    driver.close().await?;
    assert!(bulk.is_finished(), "shutdown detached the second lane reader");
    drop(producers);
    Ok(())
}

#[tokio::test]
async fn cancelled_driver_pair_retirement_keeps_real_child_joins() -> Result<()> {
    use crate::peer::tests::driver;
    use std::future::Future;

    crate::diagnostics::install()?;
    let (mut driver, _events, _commands, _stop) = driver();
    let (id, removal, observer, dropped) = install_retirement_pair(&mut driver).await;
    let mut retirement =
        Box::pin(driver.retire_pair(id, crate::diagnostics::RetirementReason::ProjectionRemoved));
    let done = tokio::select! {
        _ = &mut retirement => panic!("retirement completed before transport removal"),
        done = removal => done,
    };
    drop(retirement); // Driver's stop select cancels this exact work future.
    assert!(driver.pairs.is_empty());
    driver.retire_pair(id, crate::diagnostics::RetirementReason::PeerFailed).await;
    log::warn!(target: "piik.rtc", "synthetic unrelated UDP warning");
    crate::diagnostics::video_output_retired(id, Uuid::new_v4(), "h", 1, Duration::from_secs(1));
    let mut bytes = Vec::new();
    crate::diagnostics::snapshot().write_archive(&mut bytes, "test", "test", "test", crate::diagnostics::ExportOptions::default())?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
    let mut lines = String::new();
    std::io::Read::read_to_string(&mut archive.by_name("events.ndjson")?, &mut lines)?;
    let mut retirements = Vec::new();
    for line in lines.lines() {
        let record: serde_json::Value = serde_json::from_str(line)?;
        if record["target"] != "piik.rtc" || record["level"] != "INFO" {
            continue;
        }
        let Ok(detail) = serde_json::from_str::<serde_json::Value>(record["message"].as_str().unwrap()) else {
            continue;
        };
        if detail["pairId"] == id.to_string() && detail["event"]["stage"] == "retirement_started" {
            retirements.push(detail);
        }
    }
    assert_eq!(retirements, [serde_json::json!({
        "pairId": id, "event": {"stage": "retirement_started", "reason": "projection_removed"}
    })]);
    dropped.await?;
    assert!(observer.is_finished());
    let mut shutdown = Box::pin(driver.finish_pair_retirement());
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(shutdown.as_mut().poll(cx).is_pending()))
            .await
    );
    done.send(()).unwrap();
    shutdown.await?;
    assert!(
        observer.is_finished(),
        "Driver shutdown must join the removed Pair reader"
    );
    assert!(driver.retiring_pair.is_none());
    driver.bytes.close().await;
    driver.transport.close().await;
    Ok(())
}

#[tokio::test]
async fn failed_pair_retirement_reports_child_panic_after_sibling_closes() -> Result<()> {
    use crate::peer::{tests::driver, NativePeers};

    let (mut driver, _events, _commands, cancel) = driver();
    let (_, removal, reader, dropped) = install_retirement_pair(&mut driver).await;
    let child = tokio::spawn(async { panic!("synthetic retirement failure") });
    let child_id = child.id();
    driver.retiring_pair = Some(child);
    let mut retired = driver.bytes.retired.subscribe();
    let mut peers = NativePeers {
        readers_retired: driver.bytes.retired.clone(),
        #[cfg(feature = "capture")]
        capture_owner: None,
        bytes: driver.bytes.receiver(),
        cancel,
        input: mpsc::channel(1).0,
        task: tokio::spawn(async move {
            driver.cancel.changed().await?;
            Ok(driver.close().await?)
        }),
    };
    let close = peers.close();
    tokio::pin!(close);
    let done = tokio::select! {
        result = &mut close => panic!("closed before sibling transport: {result:?}"),
        done = removal => done,
    };
    assert!(*retired.borrow_and_update());
    dropped.await?;
    done.send(()).unwrap();
    let error = close
        .await
        .unwrap_err()
        .downcast::<tokio::task::JoinError>()?;
    assert!(!retired.has_changed()?);
    assert_eq!(error.id(), child_id);
    assert_eq!(
        error.into_panic().downcast_ref::<&str>(),
        Some(&"synthetic retirement failure")
    );
    assert!(reader.is_finished());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aborted_runtime_closes_in_progress_turn_tls_setup() -> Result<()> {
    use tokio::io::AsyncReadExt;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let server = IceServer {
        urls: vec![format!("turns:{}", listener.local_addr()?)],
        username: "test".into(),
        credential: "test".into(),
    };
    let mut runtime = Runtime::new(None);
    let (events, _events) = mpsc::channel(32);
    let (_, demand) = watch::channel(BandwidthDemand { presentation: false, minimum_bps: 0, desired: Bitrate::ZERO });
    let _pair = runtime.add(
        Uuid::new_v4(), None, events, Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicU8::new(0)), demand, Arc::new(Notify::new()), &[server],
    ).await?;
    let mut handshake = tokio::time::timeout(Duration::from_secs(5), async {
        let (mut socket, _) = listener.accept().await?;
        ensure!(socket.read_u8().await? == 22, "expected the TLS handshake");
        Ok::<_, anyhow::Error>(socket)
    }).await??;

    runtime.task.abort();
    ensure!((&mut runtime.task).await.is_err_and(|error| error.is_cancelled()));
    tokio::time::timeout(Duration::from_secs(1), tokio::io::copy(&mut handshake, &mut tokio::io::sink()))
        .await.context("pump retirement left the TURN TLS handshake open")??;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stopped_unused_preparation_reader_keeps_the_consented_ipv6_path() -> Result<()> {
    use crate::peer::{preparation::loopback_winners, tests::support::{endpoint, exchange, open}};
    let (mut left, mut right) = (Runtime::new(None), Runtime::new(None));
    left.test_binds = Some(&["[::1]:0"]);
    right.test_binds = Some(&["[::1]:0"]);
    let id = Uuid::new_v4();
    let (a, _events) = endpoint(&left, id).await?;
    let (b, mut remote) = endpoint(&right, id).await?;
    let [(prepared, unused), _held] = loopback_winners(id).await?;
    ensure!(a.adopt(prepared).await?);
    a.call(|engine| {
        let owner = Some((engine.handle.pair, engine.handle.instance));
        ensure!(!engine.retire_unused_preparation(engine.base_socket_count, owner),
            "without consent there is no proven alternative path");
        Ok(())
    }).await?;
    let [(next, newer), _next_peer] = loopback_winners(id).await?;
    ensure!(a.adopt(next).await?);
    let (send, receive) = open(&a, &b, &mut remote).await?;
    exchange(&send, &receive, "before reader loss").await?;
    let (socket, successor, path) = a.call(move |engine| {
        let path = engine.rtc.consented_send_path().context("missing consent")?;
        ensure!(path.source.is_ipv6());
        let successor = engine.sockets.iter().find(|s| s.local_addr().ok() == Some(newer))
            .context("missing newer candidate")?;
        let socket = engine.sockets.iter().find(|s| s.local_addr().ok() == Some(unused))
            .context("missing prepared reader")?;
        socket.read_fault.store(1, Ordering::Relaxed);
        Ok((socket.clone(), Arc::downgrade(successor), (path.source, path.destination)))
    }).await?;
    UdpSocket::bind("127.0.0.1:0").await?.send_to(b"wake unused reader", unused).await?;
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if a.call(move |engine| Ok(!engine.rtc.is_alive() ||
                !engine.sockets.iter().any(|s| s.local_addr().ok() == Some(unused)))).await? { break; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        Ok::<_, anyhow::Error>(())
    }).await??;
    ensure!(socket.read_fault.load(Ordering::Relaxed) == 0);
    let retired = Arc::downgrade(&socket);
    drop(socket);
    a.call(move |engine| {
        ensure!(retired.upgrade().is_none(), "failed reader still holds the older candidate");
        ensure!(engine.sockets.iter().any(|s| Arc::as_ptr(s) == successor.as_ptr()),
            "older reader failure retired the newer candidate");
        let current = engine.rtc.consented_send_path().context("lost consent")?;
        ensure!((current.source, current.destination) == path, "consented path changed");
        Ok(())
    }).await?;
    ensure!(a.selected_direct().await?, "unused preparation reader retired the working IPv6 path");
    exchange(&send, &receive, "after reader loss").await?;
    exchange(&receive, &send, "return after reader loss").await?;
    for endpoint in [&a, &b] {
        let sockets = endpoint.call(|e| Ok(e.sockets.iter().map(Arc::downgrade).collect::<Vec<_>>())).await?;
        endpoint.close().await?;
        ensure!(sockets.iter().all(|s| s.upgrade().is_none()), "closed endpoint retained a socket");
    }
    left.close().await;
    right.close().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopped_udp_reader_fails_its_pairs_and_a_successor_receives() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};
    for fault in [1, 2] {
        let fixed = ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
        let runtime = Runtime::new(Some(fixed.clone()));
        let remote = Runtime::ipv4_loopback();
        let (first, mut first_events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let (second, mut second_events) = endpoint(&runtime, Uuid::new_v4()).await?;
        let socket = &fixed.sockets[0];
        socket.read_fault.store(fault, Ordering::Relaxed);
        UdpSocket::bind("127.0.0.1:0").await?.send_to(b"wake reader", socket.local_addr()?).await?;
        for (id, events) in [(first.pair, &mut first_events), (second.pair, &mut second_events)] {
            tokio::time::timeout(Duration::from_secs(2), async {
                while let Some(event) = events.recv().await {
                    if matches!(event, Event::State(pair, PeerState::Failed) if pair == id) { return Ok(()); }
                }
                anyhow::bail!("reader termination did not reach the pair")
            }).await??;
        }
        let (successor, _events) = endpoint(&runtime, Uuid::new_v4()).await?;
        first.close().await?;
        second.close().await?;
        let (peer, mut peer_events) = endpoint(&remote, Uuid::new_v4()).await?;
        let (send, receive) = open(&successor, &peer, &mut peer_events).await?;
        exchange(&receive, &send, "successor receives through replacement reader").await?;
        // The replacement reads the service's socket for every pair, as the first reader did.
        let (later, _events) = endpoint(&runtime, Uuid::new_v4()).await?;
        successor.close().await?;
        peer.close().await?;
        let (peer, mut peer_events) = endpoint(&remote, Uuid::new_v4()).await?;
        let (send, receive) = open(&later, &peer, &mut peer_events).await?;
        exchange(&receive, &send, "a later pair receives after the successor closed").await?;
        later.close().await?;
        peer.close().await?;
        runtime.close().await;
        remote.close().await;
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn aborted_runtimes_release_their_sockets_and_server_udp_lease() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};
    let fixed = ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
    let leased = Runtime::new(Some(fixed.clone()));
    let ordinary = Runtime::new(None);
    let id = Uuid::new_v4();
    let [(winner, prepared_address), _unused] = crate::peer::preparation::loopback_winners(id).await?;
    let (_leased_pair, _) = endpoint(&leased, Uuid::new_v4()).await?;
    let (pair, _) = endpoint(&ordinary, id).await?;
    ensure!(pair.adopt(winner).await?);
    for mut aborted in [leased, ordinary] {
        aborted.task.abort();
        ensure!((&mut aborted.task).await.is_err_and(|error| error.is_cancelled()));
        tokio::time::timeout(Duration::from_secs(1), aborted.stopped()).await?;
    }
    // The pair's idle reader is aborted with its pump rather than holding the port.
    tokio::time::timeout(Duration::from_secs(1), async {
        while std::net::UdpSocket::bind(prepared_address).is_err() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("aborted pump left its reader holding the prepared socket")?;

    let successor = Runtime::new(Some(fixed));
    let remote = Runtime::ipv4_loopback();
    let (server, _server_events) = endpoint(&successor, Uuid::new_v4())
        .await
        .context("successor runtime did not acquire the released lease")?;
    let (client, mut events) = endpoint(&remote, Uuid::new_v4()).await?;
    let (sent, received) = open(&server, &client, &mut events).await?;
    exchange(&sent, &received, "successor-out").await?;
    exchange(&received, &sent, "successor-in").await?;
    server.close().await?;
    client.close().await?;
    successor.close().await;
    remote.close().await;
    Ok(())
}

#[tokio::test]
async fn only_a_current_direct_path_retires_a_pending_preparation_on_tick() -> Result<()> {
    use crate::peer::{preparation::Pending, tests::{driver, support::{endpoint, exchange, open}}};
    use piik_core::wire::{PairInfo, UdpPreparation};
    let (mut driver, _notices, _commands, _stop) = driver();
    driver.transport.test_binds = Some(&["127.0.0.1:0"]);
    assert!(driver.ice.is_empty());
    let id = Uuid::new_v4();
    let plan = PairInfo { id, peer_id:Uuid::new_v4(), udp_preparation:Some(UdpPreparation(Uuid::nil())),
        can_receive_large_h264:false,
        can_receive_video_layers:false, rooms:vec![], incoming:vec![], outgoing:vec![] };
    driver.create_pair(&plan).await?;
    let pc=driver.pairs[&id].pc.clone();
    let standby = driver.local_diagnostics().await?;
    ensure!(standby["connections"][0]["selectedPath"].is_null());
    ensure!(standby["connections"][0].get("relayed").is_none());
    let mut measured = pc.connection_metrics().await?;
    measured.relayed = Some(true);
    let row = serde_json::to_value(driver.pairs[&id].project_metrics(measured, |_| true))?;
    ensure!(row["relayed"] == true && row.get("selectedPath").is_none());
    ensure!(standby["connections"][0]["selectedPathUnavailableReason"] == "no_consented_nomination");
    let remote=Runtime::ipv4_loopback();
    let (peer,mut events)=endpoint(&remote,id).await?;
    let (left,right)=open(&pc,&peer,&mut events).await?;
    ensure!(driver.transport.direct_paths(vec![(id, Uuid::new_v4())]).await?.is_empty());
    ensure!(driver.transport.direct_paths(vec![(id, pc.instance)]).await? == [id]);
    let held = UdpSocket::bind("127.0.0.1:0").await?;
    let server = piik_core::udp::StunServer { host:"127.0.0.1".into(), port:held.local_addr()?.port() };
    let pending=Pending::start(driver.session,&plan,plan.udp_preparation.unwrap(),&pc,vec![server],driver.commands.clone(),driver.in_turn.clone());
    driver.preparings.insert(id,pending);
    driver.retire_obsolete_preparations().await;
    ensure!(!driver.preparings.contains_key(&id), "direct preparation survived tick");
    driver.pairs.get_mut(&id).unwrap().preparation_result = Some(crate::peer::PreparationState::Unsuccessful);
    driver.retire_obsolete_preparations().await;
    ensure!(driver.preparation_state(&driver.pairs[&id]).is_none());
    let (local,original)=pc.call(|e| e.rtc.consented_send_path().map(|p|(p.source,p.destination)).context("no direct path")).await?;
    let report = driver.local_diagnostics().await?;
    ensure!(report["connections"][0]["relayed"] == false);
    let path = &report["connections"][0]["selectedPath"];
    ensure!(path["local"]["port"] == local.port() && path["remote"]["port"] == original.port());
    let ordinary = crate::diagnostics::project_report(report.clone(), Default::default());
    let hidden = &ordinary["connections"][0]["selectedPath"];
    ensure!(hidden["local"].get("address").is_none() && hidden["remote"].get("port").is_none());
    ensure!(hidden["local"]["candidateType"] == path["local"]["candidateType"]);
    let detailed = crate::diagnostics::project_report(report.clone(), crate::diagnostics::ExportOptions {include_network_addresses:true});
    ensure!(detailed["connections"][0]["selectedPath"] == *path);
    let pending_server=UdpSocket::bind("127.0.0.1:0").await?;
    let server=piik_core::udp::StunServer { host:"127.0.0.1".into(), port:pending_server.local_addr()?.port() };
    let bridge=UdpSocket::bind("127.0.0.1:0").await?;
    let relay=bridge.local_addr()?;
    let forward=tokio::spawn(async move {
        let mut buf=[0;65536]; loop{
            let(n,src)=bridge.recv_from(&mut buf).await?;
            if src==local || src==original {bridge.send_to(&buf[..n],if src==local{original}else{local}).await?;}
        }
        #[allow(unreachable_code)] Ok::<(),std::io::Error>(())
    });
    let test=async {
        // Renegotiate ICE on the same two RTCs. The only advertised remote
        // candidate in each direction is the address of the owned UDP forwarder.
        let as_relay = |sdp: String, base| -> Result<String> {
            let relay_line = Candidate::relayed(relay, base, "udp")?.to_sdp_string();
            let mut changed = 0;
            let mut out = String::new();
            for line in sdp.lines() {
                if line.starts_with("a=candidate:") {
                    if changed == 0 { out.push_str("a="); out.push_str(&relay_line); out.push_str("\r\n"); }
                    changed += 1;
                } else { out.push_str(line); out.push_str("\r\n"); }
            }
            ensure!(changed > 0, "restart lacks local candidate");
            Ok(out)
        };
        let offer = pc.call(|engine| {
            let mut change = engine.rtc.sdp_api();
            change.ice_restart(true);
            let (offer,pending) = change.apply().context("restart offer")?;
            engine.pending = Some(pending);
            Ok(offer.to_sdp_string())
        }).await?;
        let answer = peer.accept("offer".into(),as_relay(offer, local)?).await?.context("restart answer")?;
        pc.accept("answer".into(),as_relay(answer.sdp.unwrap(), original)?).await?;
        tokio::time::timeout(Duration::from_secs(8),async{
            loop {
                if pc.call(move|e|Ok(e.rtc.consented_send_path().is_some_and(|p|p.destination==relay && p.remote_kind==str0m::CandidateKind::Relayed))).await?{break;}
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<_,anyhow::Error>(())
        }).await??;
        exchange(&left,&right,"relayed traffic").await?;
        ensure!(!pc.selected_direct().await?);
        driver.pairs.get_mut(&id).unwrap().preparation_result = Some(crate::peer::PreparationState::Unsuccessful);
        driver.retire_obsolete_preparations().await;
        ensure!(driver.preparation_state(&driver.pairs[&id]) == Some(crate::peer::PreparationState::Unsuccessful));
        let rows = driver.collect_connection_metrics(None, None).await?;
        ensure!(matches!(rows.as_slice(), [row] if row.pair_id == id
            && row.connection_id == pc.instance && row.relayed == Some(true)));
        let relay_report = driver.local_diagnostics().await?;
        ensure!(relay_report["connections"][0]["relayed"] == true);
        let selected = &relay_report["connections"][0]["selectedPath"]["remote"];
        ensure!(selected["candidateType"] == "relay" && selected["port"] == relay.port());
        let pending=Pending::start(driver.session,&plan,plan.udp_preparation.unwrap(),&pc,vec![server],driver.commands.clone(),driver.in_turn.clone());
        driver.preparings.insert(id,pending);
        driver.retire_obsolete_preparations().await;
        ensure!(driver.preparings.get(&id).is_some_and(|p|!p.task.is_finished()));
        let [(prepared,_),_]=crate::peer::preparation::loopback_winners(id).await?;
        ensure!(pc.adopt(prepared).await?);
        Ok::<_,anyhow::Error>(())
    }.await;
    forward.abort();let _=forward.await;
    driver.retire_pair(id,crate::diagnostics::RetirementReason::ProjectionRemoved).await;
    driver.bytes.close().await;driver.transport.close().await;
    peer.close().await?;remote.close().await;
    test
}

#[tokio::test]
async fn selected_direct_pair_supersedes_preparation_with_turn_configured() -> Result<()> {
    use crate::peer::tests::support::{endpoint, open};
    let runtime = Runtime::ipv4_loopback();
    let remote = Runtime::ipv4_loopback();
    let pair = Uuid::new_v4();
    let (events, _events) = mpsc::channel(32);
    let (_, demand) = watch::channel(BandwidthDemand { presentation: false, minimum_bps: 0, desired: Bitrate::ZERO });
    let (local, _) = runtime.add(pair, None, events, Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicU8::new(0)), demand, Arc::new(Notify::new()), &[IceServer {
            urls: vec!["turn:127.0.0.1".into()], username: String::new(), credential: String::new(),
        }]).await?;
    let (peer, mut events) = endpoint(&remote, pair).await?;
    let _channels = open(&local, &peer, &mut events).await?;
    ensure!(local.selected_direct().await?);
    let [(winner, _), _] = crate::peer::preparation::loopback_winners(pair).await?;
    assert!(!local.adopt(winner).await?);
    local.close().await?;
    peer.close().await?;
    Ok(())
}

#[tokio::test]
async fn missing_media_send_socket_fails_only_the_affected_pair() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};
    let (server, _) = Runtime::fixed_loopback()?;
    let remote = Runtime::ipv4_loopback();
    let id = Uuid::new_v4();
    let (tx, mut events) = endpoint(&server, id).await?;
    let (rx, mut incoming) = endpoint(&remote, Uuid::new_v4()).await?;
    let (other, _events) = endpoint(&server, Uuid::new_v4()).await?;
    let (peer, mut peer_events) = endpoint(&remote, Uuid::new_v4()).await?;
    let audio = Uuid::new_v4();
    let _output = tx.add_output(audio, crate::peer::codec(), MediaKind::Audio, "share".into(), vec![]).await?;
    let (left, right) = open(&tx, &rx, &mut incoming).await?;
    let (send, receive) = open(&other, &peer, &mut peer_events).await?;
    exchange(&left, &right, "before source loss").await?;
    exchange(&send, &receive, "before sibling loss").await?;

    // Leave the shared reader and ICE consent intact. Only this sender has lost
    // the socket for its nominated source when the SDK emits the next Opus packet.
    tx.call(move |engine| {
        let path = engine.rtc.consented_send_path().context("missing nomination")?;
        ensure!(engine.can_send_media() && engine.sockets.len() == 1 && engine.sockets[0].serves(path.source));
        let mid = engine.outputs[&audio].mid.context("missing audio MID")?;
        let pt = engine.rtc.media(mid).context("missing audio")?.send_payload_params()
            .find(|p| p.spec().codec == str0m::format::Codec::Opus).context("missing Opus")?.pt();
        engine.sockets.clear();
        engine.rtc.direct_api().stream_tx_by_mid(mid, None).context("missing audio sender")?
            // Its RTP timestamp coincides with the STUN cookie.
            .write_rtp(RtpWrite::new(pt, 1u64.into(), 0x2112_A442, Instant::now(), vec![0xf8, 0xff, 0xfe]).marker(true));
        Ok(())
    }).await?;
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Some(event) = events.recv().await {
            if matches!(event, Event::State(pair, PeerState::Failed) if pair == id) { return Ok(()); }
        }
        anyhow::bail!("sender retired without reporting failure")
    }).await.context("missing source silently dropped media")??;

    let mut bytes = Vec::new();
    crate::diagnostics::snapshot().write_archive(&mut bytes, "test", "revision", "fixture", Default::default())?;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
    let rows: serde_json::Value = serde_json::from_reader(archive.by_name("connections.json")?)?;
    let row = rows.as_array().unwrap().iter().find(|r| r["pairId"] == id.to_string()).context("missing pair")?;
    ensure!(row["facts"].as_array().unwrap().iter().any(|f|
        f["stage"] == "transport_failed" && f["reason"] == "send_source_unavailable"));
    tx.close().await?;
    exchange(&send, &receive, "sibling still sends").await?;
    exchange(&receive, &send, "sibling still receives").await?;
    rx.close().await?;
    other.close().await?;
    peer.close().await?;
    server.close().await;
    remote.close().await;
    Ok(())
}

#[tokio::test]
async fn source_checks_preserve_current_paths_and_shared_socket_siblings() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};
    let fixed = ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
    let server = Runtime::new(Some(fixed.clone()));
    let remote = Runtime::ipv4_loopback();
    let (first, mut first_events) = endpoint(&server, Uuid::new_v4()).await?;
    let (first_peer, mut first_peer_events) = endpoint(&remote, Uuid::new_v4())
    .await?;
    let (second, _second_events) = endpoint(&server, Uuid::new_v4()).await?;
    let (second_peer, mut second_peer_events) = endpoint(&remote, Uuid::new_v4())
    .await?;
    let (first_send, first_receive) = open(&first, &first_peer, &mut first_peer_events)
        .await
        .context("first shared listener peer")?;
    let (second_send, second_receive) = open(&second, &second_peer, &mut second_peer_events)
        .await
        .context("second shared listener peer")?;
    let (source, destination) = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(selected) = first
                .call(|engine| {
                    Ok(engine
                        .peer_stats
                        .as_ref()
                        .and_then(|stats| stats.selected_candidate_pair.as_ref())
                        .map(|pair| (pair.local.addr, pair.remote.addr)))
                })
                .await?
            {
                return Ok::<_, anyhow::Error>(selected);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("selected source observation")??;
    first
        .call(move |engine| {
            let original = engine.peer_stats.clone().unwrap();
            let mut stale = original.clone();
            stale.selected_candidate_pair.as_mut().unwrap().remote.addr = source;
            engine.event(RtcEvent::PeerStats(stale));
            engine.send_failed(source, source, &std::io::Error::from_raw_os_error(10051));
            ensure!(engine.source_error.is_none(), "stale path probe blamed the current nomination");
            engine.send_failed(source, destination, &std::io::Error::from_raw_os_error(10049));
            engine.event(RtcEvent::PeerStats(original));
            ensure!(engine.source_error == Some((source, destination)), "first current-path error lost");
            engine.source_error = Some((source, source));
            engine.check_source();
            ensure!(engine.source_error.is_none(), "reselected remote inherited the old path error");
            Ok(())
        })
        .await?;
    first
        .call(move |engine| {
            let error = std::io::Error::from(std::io::ErrorKind::NetworkUnreachable);
            let mut probe = source;
            probe.set_port(source.port().wrapping_add(1));
            engine.send_failed(probe, destination, &error);
            engine.send_failed(source, source, &error);
            engine.check_source();
            ensure!(
                engine.source_error.is_none(),
                "unrelated candidate probe became selected-path failure"
            );
            engine.send_failed(source, destination, &error);
            engine.check_source();
            ensure!(
                engine.source_error == Some((source, destination)) && engine.rtc.is_alive(),
                "assigned source was failed or its present result cached"
            );
            Ok(())
        })
        .await?;
    exchange(&first_send, &first_receive, "assigned-source-survives").await?;
    first
        .call(move |engine| {
            ensure!(
                engine.source_error.is_none(),
                "successful traffic retained the failure fact"
            );
            // Model removal with an address the OS cannot bind on this loopback fixture.
            let mut removed = source;
            removed.set_ip("192.0.2.253".parse()?);
            engine.check_source_address(removed);
            ensure!(
                !engine.rtc.is_alive()
                    && engine.state.load(Ordering::Acquire) == PeerState::Failed as u8,
                "removed selected source did not retire the SDK through pair failure"
            );
            Ok(())
        })
        .await?;
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = first_events.recv().await {
            if matches!(event, Event::State(_, PeerState::Failed)) {
                return Ok::<_, anyhow::Error>(());
            }
        }
        anyhow::bail!("source loss did not enter existing pair failure")
    })
    .await??;
    first.close().await?;
    exchange(&second_send, &second_receive, "shared-socket-sibling").await?;
    exchange(&second_receive, &second_send, "shared-socket-return").await?;
    first_peer.close().await?;
    second.close().await?;
    second_peer.close().await?;
    server.close().await;
    remote.close().await;
    ensure!(
        fixed.sockets[0].local_addr().is_ok(),
        "pair retirement closed service socket"
    );
    Ok(())
}

#[path = "admission.rs"]
mod admission;
#[path = "disconnect.rs"]
mod disconnect;
#[path = "bulk.rs"]
mod bulk;
#[path = "codec_change.rs"]
mod codec_change;
#[path = "feedback.rs"]
mod feedback;
#[path = "media_reuse.rs"]
mod media_reuse;

#[cfg(any(target_os = "windows", target_os = "linux"))]
#[tokio::test]
async fn fixed_udp_selects_each_bound_address_and_preserves_wildcard_sending() -> Result<()> {
    use crate::peer::tests::support::{endpoint, exchange, open};

    for wildcard in [false, true] {
        let bindings = if wildcard {
            vec![("0.0.0.0:0".parse()?, None)]
        } else {
            let reserved = std::net::UdpSocket::bind("127.0.0.1:0")?;
            let port = reserved.local_addr()?.port();
            vec![
                (SocketAddr::from(([127, 0, 0, 1], port)), None),
                (SocketAddr::from(([127, 0, 0, 2], port)), None),
            ]
        };
        let fixed = ServerUdp::bind(&bindings)?;
        // Wildcard sending uses the assigned loopback address. The explicit
        // binding case exercises selection of its second socket.
        let ip = if wildcard {
            [127, 0, 0, 1]
        } else {
            [127, 0, 0, 2]
        };
        let selected = SocketAddr::from((ip, fixed.sockets[0].local_addr()?.port()));
        let server = Runtime::new(Some(fixed));
        let remote = Runtime::new(Some(ServerUdp::bind(&[("127.0.0.3:0".parse()?, None)])?));
        let (sender, mut candidates) = endpoint(&server, Uuid::new_v4()).await?;
        #[cfg(not(target_os = "android"))]
        assert!(sender.call(|e| Ok(e.host_refresh.is_none())).await?);
        let (receiver, mut events) = endpoint(&remote, Uuid::new_v4()).await?;
        let candidates: Vec<_> = std::iter::from_fn(|| candidates.try_recv().ok())
            .filter_map(|event| match event {
                Event::Candidate(_, candidate, _) => Some(candidate),
                _ => None,
            })
            .collect();
        let result = async {
            sender
                .call(move |engine| {
                    // Keep both real sockets, while ICE uses the second local base.
                    // Wildcard interface enumeration excludes loopback; admit this
                    // owned loopback address through the same SDK candidate API.
                    for candidate in candidates {
                        if candidate.addr() != selected {
                            ensure!(engine.rtc.direct_api().invalidate_candidate(&candidate));
                        }
                    }
                    if wildcard {
                        ensure!(engine
                            .rtc
                            .add_local_candidate(Candidate::host(selected, "udp")?)
                            .is_some());
                    }
                    Ok(())
                })
                .await?;
            let (sent, received) = open(&sender, &receiver, &mut events).await?;
            exchange(&sent, &received, "selected-local-base").await?;
            exchange(&received, &sent, "return-to-local-base").await?;
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if sender
                        .call(move |engine| {
                            let Some(pair) = engine
                                .peer_stats
                                .as_ref()
                                .and_then(|stats| stats.selected_candidate_pair.as_ref())
                            else {
                                return Ok(false);
                            };
                            ensure!(
                                pair.local.addr == selected,
                                "ICE selected another local base"
                            );
                            engine.send_failed(
                                selected,
                                pair.remote.addr,
                                &std::io::Error::from_raw_os_error(10051),
                            );
                            engine.check_source();
                            ensure!(engine.rtc.is_alive(), "usable loopback alias was retired");
                            Ok(true)
                        })
                        .await?
                    {
                        return Ok::<_, anyhow::Error>(());
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await??;
            Ok::<_, anyhow::Error>(())
        }
        .await;
        sender.close().await?;
        receiver.close().await?;
        server.close().await;
        remote.close().await;
        result.with_context(|| format!("fixed UDP wildcard={wildcard}"))?;
    }
    Ok(())
}

fn h264_profiles(profiles: &[u32]) -> str0m::format::CodecConfig {
    str0m::format::CodecConfig::new_from_payload_params(
        crate::media::h264_codecs()
            .params()
            .iter()
            .filter(|p| {
                p.spec()
                    .format
                    .profile_level_id
                    .is_some_and(|id| profiles.contains(&id))
            })
            .copied()
            .collect(),
    )
}

#[test]
fn transit_without_derivation_advertises_cb_while_local_input_keeps_all_profiles() -> Result<()> {
    for (local_input, can_derive, expected_profiles) in [
        (false, false, vec![0x42e01f]),
        (
            true,
            false,
            vec![0x42001f, 0x42e01f, 0x4d001f, 0x64001f, 0x640c1f],
        ),
        (
            false,
            true,
            vec![0x42001f, 0x42e01f, 0x4d001f, 0x64001f, 0x640c1f],
        ),
    ] {
        let mut builder = Rtc::builder().clear_codecs();
        *builder.codec_config() = transport_codecs(local_input, can_derive);
        let mut rtc = builder.build(Instant::now());
        let mut changes = rtc.sdp_api();
        changes.add_media(MediaKind::Video, Direction::SendOnly, None, None, None);
        changes.add_media(MediaKind::Audio, Direction::SendOnly, None, None, None);
        let (offer, _) = changes.apply().context("missing codec offer")?;
        let mut profiles = Vec::new();
        let mut vp8 = false;
        let mut opus = false;
        let mut hevc = false;
        let mut av1 = false;
        let mut assigned = HashSet::new();
        for params in offer.media_lines.iter().flat_map(|line| line.rtp_params()) {
            for pt in [Some(params.pt()), params.resend()].into_iter().flatten() {
                ensure!(assigned.insert(pt), "duplicate bundled PT {pt}");
            }
            match params.spec().codec {
                Codec::H264 => {
                    ensure!(params.spec().format.packetization_mode == Some(1));
                    ensure!(params.resend().is_some() && params.fb_nack() && params.fb_transport_cc());
                    // The peer can add Firefox voice on PT 109 after receiving this video.
                    ensure!(local_input || params.resend() != Some(109.into()));
                    profiles.push(
                        params
                            .spec()
                            .format
                            .profile_level_id
                            .context("missing profile")?,
                    );
                }
                Codec::H265 => hevc = params.spec().format.h265_profile_tier_level.is_some_and(|p| p.profile_id() == 1 && p.tier_flag() == 0 && p.level_id() == 186),
                Codec::Vp8 => vp8 = true,
                Codec::Av1 => av1 = true,
                Codec::Opus => opus = true,
                _ => {}
            }
        }
        profiles.sort_unstable();
        ensure!(profiles == expected_profiles);
        ensure!(vp8 == !local_input && opus);
        ensure!(hevc == !local_input);
        ensure!(av1 == !local_input);
    }
    Ok(())
}

#[tokio::test]
async fn negotiated_profiles_map_actual_au_codec_on_one_sender() -> Result<()> {
    use crate::peer::tests::support::endpoint;
    let profiles = h264_profiles(&[0x42e01f, 0x64001f]);
    let baseline = codec(&profiles.params()[0]).rtp_codec;
    let high = codec(&profiles.params()[1]).rtp_codec;
    let left = Runtime::new(None).with_codecs(profiles.clone());
    let right = Runtime::new(None).with_codecs(profiles);
    let (tx, _tx_events) = endpoint(&left, Uuid::new_v4()).await?;
    let (rx, mut events) = endpoint(&right, Uuid::new_v4()).await?;
    let result = async {
        let id = Uuid::new_v4();
        let (_, writable, _) = tx
            .add_output(
                id,
                high.clone(),
                MediaKind::Video,
                "profiles".into(),
                vec![],
            )
            .await?;
        let Description { kind, sdp } = tx.offer().await?.context("missing local offer")?;
        let sdp = sdp.unwrap();
        let Description { kind, sdp } = rx
            .accept(kind, sdp)
            .await?
            .context("missing local answer")?;
        let sdp = sdp.unwrap();
        tx.accept(kind, sdp).await?;
        let alternatives = tx
            .confirm(id)
            .await?
            .flatten()
            .context("unconfirmed output")?;
        ensure!(
            alternatives.len() == 2,
            "negotiation lost a profile alternative"
        );
        let mut track = None::<Track>;
        let mut received = Vec::new();
        // Codec-independent IDR payload exercises RTP mapping; no decoder claim.
        for (index, actual) in [high, baseline].into_iter().enumerate() {
            let mut packets = vec![rtp::Packet {
                header: rtp::header::Header {
                    version: 2,
                    marker: true,
                    timestamp: 90000 + index as u32 * 3000,
                    ..Default::default()
                },
                payload: vec![0x65, 0x88, 0x84].into(),
            }];
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let ready = writable.notified();
                    tokio::pin!(ready);
                    ready.as_mut().enable();
                    match tx
                        .write_au(id, String::new(), actual.clone(), packets, Instant::now(), None)
                        .await?
                    {
                        None => break,
                        Some(pending) => packets = pending,
                    }
                    ready.await;
                }
                if track.is_none() {
                    while let Some(event) = events.recv().await {
                        if let Event::Track(_, incoming) = event {
                            track = Some(incoming);
                            break;
                        }
                    }
                }
                let incoming = track.as_ref().context("missing received track")?;
                while let Some(event) = incoming.poll().await {
                    if let TrackEvent::Rtp(packet, _, _, negotiated) = event {
                        let expected = alternatives
                            .iter()
                            .find(|c| crate::media::compatible(&actual, &c.rtp_codec))
                            .context("missing actual profile")?;
                        ensure!(packet.header.payload_type == expected.payload_type);
                        ensure!(crate::media::compatible(&actual, &negotiated));
                        received.push(packet);
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                anyhow::bail!("profile switch ended the receive track")
            })
            .await??;
        }
        ensure!(received[0].header.ssrc == received[1].header.ssrc);
        ensure!(
            received[1].header.sequence_number
                == received[0].header.sequence_number.wrapping_add(1)
        );
        ensure!(received[0].header.payload_type != received[1].header.payload_type);
        Ok::<_, anyhow::Error>(())
    }
    .await;
    tx.close().await?;
    rx.close().await?;
    left.close().await;
    right.close().await;
    result
}

#[tokio::test]
async fn restricted_profile_confirmation_retains_alternatives_but_rejects_wrong_actual_codec(
) -> Result<()> {
    use crate::peer::tests::support::endpoint;
    let high = codec(&h264_profiles(&[0x64001f]).params()[0]).rtp_codec;
    let left = Runtime::new(None).with_codecs(transport_codecs(false, true));
    let right = Runtime::new(None).with_codecs(transport_codecs(false, false));
    let (tx, _tx_events) = endpoint(&left, Uuid::new_v4()).await?;
    let (rx, _rx_events) = endpoint(&right, Uuid::new_v4()).await?;
    let result = async {
        let id = Uuid::new_v4();
        tx.add_output(
            id,
            high.clone(),
            MediaKind::Video,
            "restricted".into(),
            vec![],
        )
        .await?;
        let Description { kind, sdp } = tx.offer().await?.context("missing local offer")?;
        let sdp = sdp.unwrap();
        let Description { kind, sdp } = rx
            .accept(kind, sdp)
            .await?
            .context("missing local answer")?;
        let sdp = sdp.unwrap();
        tx.accept(kind, sdp).await?;
        let alternatives = tx
            .confirm(id)
            .await?
            .flatten()
            .context("baseline alternative was rejected with preferred High")?;
        let baseline = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        ensure!(alternatives.iter().any(|p| crate::media::compatible(&baseline, &p.rtp_codec)));
        ensure!(alternatives.iter().any(|p| p.rtp_codec.mime_type.eq_ignore_ascii_case("video/VP8")));
        ensure!(alternatives.iter().all(|p| !crate::media::compatible(&high, &p.rtp_codec)));
        ensure!(
            tx.write_au(id, String::new(), high, vec![], Instant::now(), None)
                .await
                .is_err(),
            "High AU was labeled with the Baseline payload type"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    tx.close().await?;
    rx.close().await?;
    left.close().await;
    right.close().await;
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_input_receives_h264_opus_reports_and_pli_then_joins_its_socket() -> Result<()> {
    local_input_delivery(|offer| {
        // OBS can advertise its LAN interfaces as well as connect to our local answer.
        offer.replace(
            "a=sendonly",
            "a=candidate:lan 1 udp 1 192.0.2.1 49152 typ host\r\na=sendonly",
        )
    }, str::to_owned)
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_input_delivers_media_without_offered_candidates() -> Result<()> {
    local_input_delivery(|offer| {
        offer
            .split_inclusive('\n')
            .filter(|line| {
                !line.starts_with("a=candidate:") && !line.starts_with("a=end-of-candidates")
            })
            .collect()
    }, str::to_owned)
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_input_connects_with_reordered_inline_answer_candidates() -> Result<()> {
    local_input_delivery(str::to_owned, |answer| {
        let username = answer.lines().find_map(|line| line.strip_prefix("a=ice-ufrag:")).unwrap();
        answer
            .lines()
            .map(|line| {
                if line.starts_with("a=candidate:") {
                    format!("{line} ufrag {username} generation 0\r\n")
                } else {
                    format!("{line}\r\n")
                }
            })
            .collect()
    })
    .await
}

async fn local_input_delivery(
    publisher_offer: impl FnOnce(&str) -> String,
    answer_for_publisher: impl FnOnce(&str) -> String,
) -> Result<()> {

    use crate::peer::tests::support::{endpoint, h264, send, video_payloads};
    use futures_util::{stream::FuturesUnordered, StreamExt};
    let sender_runtime = Runtime::ipv4_loopback();
    // Local ingest must not consume or advertise the room server's shared UDP.
    let fixed = ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?;
    let shared_address = fixed.sockets[0].local_addr()?;
    let receiver_runtime = Runtime::new(Some(fixed));
    let (sender, _events) = endpoint(&sender_runtime, Uuid::new_v4()).await?;
    let video = Uuid::new_v4();
    let audio = Uuid::new_v4();
    let (mut feedback, video_writable, _) = sender
        .add_output(
            video,
            h264(),
            MediaKind::Video,
            "obs".into(),
            vec![String::new()],
        )
        .await?;
    let (_, audio_writable, _) = sender
        .add_output(
            audio,
            crate::peer::codec(),
            MediaKind::Audio,
            "obs".into(),
            vec![],
        )
        .await?;
    let offer = sender.offer()
        .await?
        .and_then(|offer| offer.sdp)
        .ok_or_else(|| anyhow!("missing local offer"))?;
    ensure!(!offer.contains("urn:3gpp:video-orientation"));
    ensure!(!offer.lines().any(|line| line == "a=ice-lite"));
    let local_offer = publisher_offer(&offer);
    let mut input = receiver_runtime
        .accept_local_input(&local_offer)
        .await
        .context("local SDP accept/answer")?;
    #[cfg(not(target_os = "android"))]
    assert!(input.transport.call(|e| Ok(e.host_refresh.is_none())).await?);
    ensure!(input.answer.lines().any(|line| line == "a=ice-lite"));
    let answer = SdpAnswer::from_sdp_string(&input.answer)?;
    let advertised: HashSet<_> = answer
        .media_lines
        .iter()
        .flat_map(|line| line.ice_candidates())
        .map(|candidate| candidate.addr())
        .collect();
    ensure!(advertised.iter().any(|a| a.ip() == std::net::Ipv4Addr::LOCALHOST));
    ensure!(!advertised.contains(&shared_address));
    ensure!(
        input.ended.borrow().is_none(),
        "answer must precede first media"
    );
    let owned = advertised.clone();
    input
        .transport
        .call(move |engine| {
            let bound: HashSet<_> = engine.sockets.iter()
                .map(|socket| socket.local_addr())
                .collect::<std::io::Result<_>>()?;
            ensure!(owned == bound);
            ensure!(engine.connectivity_tasks.is_empty() && engine.turn.is_empty());
            Ok(())
        })
        .await?;
    let publisher_answer = answer_for_publisher(&input.answer);
    let visible = SdpAnswer::from_sdp_string(&publisher_answer)?;
    ensure!(
        visible.media_lines.iter().flat_map(|line| line.ice_candidates()).count() == advertised.len(),
        "sender SDP answer lost inline candidates before ICE; no trickle fallback"
    );
    sender
        .accept("answer".into(), publisher_answer)
        .await
        .context("sender SDP answer")?;
    let mut tracks = HashMap::<MediaKind, Track>::new();
    let mut packets = HashMap::<MediaKind, Vec<rtp::Packet>>::new();
    let mut reports = HashSet::new();
    let mut frame = 0u32;
    let mut tick = tokio::time::interval(Duration::from_millis(20));
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let mut reading = FuturesUnordered::new();
            for (&kind, track) in &tracks {
                let track = track.clone();
                reading.push(async move { (kind, track.poll().await) });
            }
            tokio::select! {
                Some(track) = input.tracks.recv(), if tracks.len()<2 => { tracks.insert(track.kind, track); },
                Some((kind,event)) = reading.next(), if !reading.is_empty() => match event {
                    Some(TrackEvent::Rtp(packet,..)) => { packets.entry(kind).or_default().push(packet); },
                    Some(TrackEvent::Report(values)) => if !values.is_empty() { reports.insert(kind); },
                    _ => anyhow::bail!("local track ended before its media"),
                },
                _ = tick.tick() => {
                    frame += 1;
                    let audio_packet = rtp::Packet { header: rtp::header::Header { version:2,marker:true,timestamp:frame*960,..Default::default() }, payload:vec![0xf8,0xff,0xfe].into() };
                    send(&sender,audio,vec![audio_packet],Instant::now(),&audio_writable).await.context("audio ICE/DTLS/RTP admission")?;
                    let payloads=video_payloads(&h264(),frame,true)?;
                    let last=payloads.len()-1;
                    let video_packets=payloads.into_iter().enumerate().map(|(index,payload)|rtp::Packet{header:rtp::header::Header{version:2,marker:index==last,timestamp:frame*1800,..Default::default()},payload}).collect();
                    send(&sender,video,video_packets,Instant::now(),&video_writable).await.context("video RTP admission")?;
                }
            }
            if reports.len()==2 && packets.get(&MediaKind::Audio).is_some_and(|p|p.len()>1) && packets.get(&MediaKind::Video).is_some_and(|p|p.iter().filter(|p|p.header.marker).count()>1) { break; }
        }
        use rtc_rtp::packetizer::Depacketizer;
        let mut decoder=rtc_rtp::codec::h264::H264Packet::default();
        let mut access_unit=Vec::new();
        for packet in &packets[&MediaKind::Video] {
            access_unit.extend_from_slice(&decoder.depacketize(&packet.payload)?);
            if packet.header.marker {break;}
        }
        ensure!(crate::media::h264::nals(&access_unit)?.any(|nal|nal[0]&31==5), "complete H264 IDR was not delivered");
        ensure!(packets[&MediaKind::Audio].iter().all(|p| p.payload.as_ref()==[0xf8,0xff,0xfe]));
        let video_track=&tracks[&MediaKind::Video];
        ensure!(video_track.report(video_track.first_ssrc).lock().unwrap().is_some());
        video_track.request_keyframe(video_track.first_ssrc).await.context("send PLI after complete A/V and SR")?;
        tokio::time::timeout(Duration::from_secs(5),feedback.recv()).await.context("PLI feedback timed out after complete H264/Opus and both SRs")?.context("sender feedback channel closed")?;
        Ok::<_,anyhow::Error>(())
    }).await;
    input
        .transport
        .close()
        .await
        .context("close and join local transport")?;
    ensure!(matches!(&*input.ended.borrow(), Some(Ok(()))));
    ensure!(
        advertised.into_iter().all(|address| std::net::UdpSocket::bind(address).is_ok()),
        "local input socket was not joined/released"
    );
    for track in tracks.values() {
        tokio::time::timeout(Duration::from_secs(1), async {
            while track.poll().await.is_some() {}
        })
        .await
        .context("drain closed input track")?;
    }
    sender.close().await?;
    sender_runtime.close().await;
    receiver_runtime.close().await;
    result.context("local A/V RTP and Sender Report progression deadline")??;
    Ok(())
}

#[tokio::test]
async fn local_input_rejects_direction_codec_and_extra_media() -> Result<()> {
    use crate::peer::tests::support::{endpoint, h264};
    let runtime = Runtime::ipv4_loopback();
    let (sender, _) = endpoint(&runtime, Uuid::new_v4())
    .await?;
    sender
        .add_output(
            Uuid::new_v4(),
            h264(),
            MediaKind::Video,
            "obs".into(),
            vec![],
        )
        .await?;
    let sdp = sender.offer()
        .await?
        .and_then(|offer| offer.sdp)
        .ok_or_else(|| anyhow!("missing local offer"))?;
    let offer = sdp;
    ensure!(runtime.accept_local_input(&offer.replace("a=sendonly", "a=sendrecv")).await.is_err());
    // Keep the actual sender offer and replace all advertised profiles with High 10.
    let mut high10 = offer.clone();
    for (offset, prefix) in offer.match_indices("profile-level-id=") {
        let start = offset + prefix.len();
        high10.replace_range(start..start + 6, "6e0034");
    }
    ensure!(high10 != offer);
    for rejected in [high10, offer.replace("H264/90000", "VP8/90000")] {
        let error = runtime.accept_local_input(&rejected).await.err().context("expected rejection")?;
        ensure!(error.to_string() == "external_video_offer_unsupported", "{error}");
    }
    let orientation_offer = offer.replace(
        "a=sendonly",
        "a=extmap:13 urn:3gpp:video-orientation\r\na=sendonly",
    );
    let accepted = runtime.accept_local_input(&orientation_offer).await?;
    ensure!(!accepted.answer.contains("urn:3gpp:video-orientation"));
    ensure!(accepted.transport.stable().await);
    sender.accept("answer".into(), accepted.answer).await?;
    accepted.transport.close().await?;
    sender.create_channel("not-local-media").await?;
    let sdp = sender.offer()
        .await?
        .and_then(|offer| offer.sdp)
        .ok_or_else(|| anyhow!("missing local offer"))?;
    ensure!(runtime.accept_local_input(&sdp).await.is_err());
    sender.close().await?;
    runtime.close().await;
    Ok(())
}

#[test]
fn wildcard_candidates_ignore_unusable_interfaces_without_losing_valid_paths() -> Result<()> {
    let interfaces = [
        "169.254.83.107",
        "255.255.255.255",
        "224.0.0.1",
        "0.0.0.0",
        "127.0.0.1",
        "192.168.1.10",
        "192.0.2.10",
        "::1",
        "fe80::1",
        "ff02::1",
        "fec0::1",
        "::192.0.2.10",
        "::ffff:192.0.2.10",
        "fd00::1",
    ]
    .map(|ip| match ip.parse::<std::net::IpAddr>().unwrap() {
        std::net::IpAddr::V4(ip) => {
            netwatch::interfaces::IpNet::V4(format!("{ip}/32").parse().unwrap())
        }
        std::net::IpAddr::V6(ip) => netwatch::interfaces::IpNet::V6 {
            net: format!("{ip}/128").parse().unwrap(),
            scope_id: 0,
            flags: Default::default(),
        },
    });
    let v4 = host_candidates("0.0.0.0:42000".parse()?, [interfaces.clone()])?;
    let v6 = host_candidates("[::]:42000".parse()?, [interfaces.clone()])?;
    assert_eq!(
        v4.iter().map(Candidate::addr).collect::<Vec<_>>(),
        vec![
            "192.168.1.10:42000".parse::<SocketAddr>()?,
            "192.0.2.10:42000".parse()?,
        ]
    );
    assert_eq!(
        v6.iter().map(Candidate::addr).collect::<Vec<_>>(),
        vec!["[fd00::1]:42000".parse::<SocketAddr>()?]
    );
    let explicit = "127.0.0.1:42000".parse()?;
    assert_eq!(
        host_candidates(explicit, [interfaces.clone()])?[0].addr(),
        explicit
    );
    assert!(host_candidates("169.254.83.107:42000".parse()?, [interfaces]).is_err());
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tokio::test]
async fn nat64_lookup_waits_for_both_families_and_retires_at_nomination() -> Result<()> {
    use crate::peer::tests::support::endpoint;
    use netwatch::interfaces::{IpNet, Ipv6AddrFlags};
    let runtime = Runtime::new(Some(ServerUdp::bind(&[("127.0.0.1:0".parse()?, None)])?));
    for (has_ipv6, resumed) in [(false, false), (true, false), (false, true)] {
        let (peer, _) = endpoint(&runtime, Uuid::new_v4()).await?;
        let cancelled = peer
            .call(move |e| {
                e.nat64 = Some(nat64::Bootstrap::new(has_ipv6));
                e.host_refresh = Some(HostRefresh::spawn(std::future::pending()));
                let remote = Candidate::server_reflexive(
                    "192.0.2.10:42100".parse()?, "10.0.0.2:42100".parse()?, "udp",
                )?;
                e.nat64_candidate(remote.clone());
                let lookup = |e: &Engine| e.nat64.as_ref().unwrap().task.as_ref().map(|t| t.id());
                let initial = lookup(e);
                assert_eq!(initial.is_some(), has_ipv6);
                let address = |tentative| IpNet::V6 {
                    net: "2001:db8::10/64".parse().unwrap(),
                    scope_id: 0,
                    flags: Ipv6AddrFlags {
                        tentative,
                        ..Default::default()
                    },
                };
                for tentative in [true, false] {
                    let hosts = host_candidates("[::]:42000".parse()?, [[address(tentative)]])?;
                    if resumed && !tentative {
                        // The snapshot can reach the SDK before the interface watcher.
                        e.admit_resumed_candidate(hosts[0].clone());
                        assert!(lookup(e).is_some(), "resume missed the first usable IPv6 host");
                    }
                    e.add_refreshed_host_candidates(hosts);
                    if tentative {
                        assert_eq!(lookup(e), initial);
                    }
                }
                let started = lookup(e).context("ready IPv6 and IPv4 remote should start DNS64")?;
                if let Some(initial) = initial {
                    assert_eq!(initial, started);
                }
                e.add_refreshed_host_candidates(host_candidates(
                    "[::]:42000".parse()?,
                    [[address(false)]],
                )?);
                e.nat64_candidate(remote);
                assert_eq!(lookup(e), Some(started));
                let cancelled = e
                    .nat64
                    .as_ref()
                    .unwrap()
                    .task
                    .as_ref()
                    .unwrap()
                    .abort_handle();
                // Retire within this actor turn, before the DNS task can run.
                e.event(RtcEvent::IceConnectionStateChange(
                    str0m::IceConnectionState::Connected,
                ));
                assert!(e.nat64.is_none());
                Ok(cancelled)
            })
            .await?;
        peer.close().await?;
        assert!(cancelled.is_finished());
        let prefixes = nat64::discover(["64:ff9b::c000:aa".parse()?]);
        assert_eq!(prefixes.len(), 1);
        assert!(discovery::deliver_nat64(&peer, prefixes).await.is_err());
    }
    runtime.close().await;
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tokio::test]
async fn refresh_publishes_late_ipv4_on_owned_socket() -> Result<()> {
    use crate::peer::tests::support::endpoint;
    use netwatch::interfaces::State;
    let mut runtime = Runtime::new(None);
    runtime.test_binds = Some(&["0.0.0.0:0"]);
    let state = State::fake();
    let ip = state.interfaces.values().next().unwrap().addrs().next().unwrap().addr();
    let mut empty = state.clone();
    empty.interfaces.clear();
    runtime.test_interfaces = Some(n0_watcher::Watchable::new(empty.clone()));
    let (peer, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (bases, mut queued_bases) = mpsc::channel(1);
    let socket = peer.call(move |e| {
        e.refreshed_bases = Some(bases);
        Ok(e.sockets[0].clone())
    }).await?;
    // Hold the actual watcher command before passing it to its normal pump.
    let states = n0_watcher::Watchable::new(empty);
    let (tx, mut commands) = mpsc::channel(1);
    let watcher = Transport { tx, ..peer.clone() };
    let mut refresh = Box::pin(watcher.refresh_host_candidates(states.watch(), vec![socket.local_addr()?], HashSet::new()));
    assert!(futures_util::poll!(&mut refresh).is_pending());
    assert_eq!(peer.initial_candidates.strong_count(), 1, "idle interface observer counted as work");
    states.set(state).unwrap();
    assert!(futures_util::poll!(&mut refresh).is_pending());
    let command = commands.try_recv()?;
    assert_eq!(peer.initial_candidates.strong_count(), 2, "queued host update lost its reference");
    peer.tx.send(command).await.map_err(|_| anyhow!("runtime closed"))?;
    let expected = SocketAddr::new(ip, socket.local_addr()?.port());
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(event) = events.recv().await {
            if matches!(event, Event::Candidate(_, c, _) if c.addr() == expected) { return Ok(()); }
        }
        Err(anyhow!("candidate event stream closed"))
    }).await??;
    peer.call(|_| Ok(())).await?;
    let (base, source) = queued_bases.try_recv()?;
    assert_eq!(base.local, expected);
    assert_eq!(peer.initial_candidates.strong_count(), 2, "queued STUN base lost its reference");
    drop(source);
    assert_eq!(peer.initial_candidates.strong_count(), 1);
    let receiver = UdpSocket::bind("127.0.0.1:0").await?;
    socket.socket.send_to(b"refresh", receiver.local_addr()?).await?;
    let mut bytes = [0; 7];
    let (count, source) = receiver.recv_from(&mut bytes).await?;
    assert_eq!(&bytes[..count], b"refresh");
    assert_eq!(source.port(), expected.port());
    runtime.close().await;
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tokio::test]
async fn nominated_ice_path_retires_refresh_before_dtls() -> Result<()> {
    use crate::peer::tests::support::endpoint;
    let runtime = Runtime::new(None);
    let (pc, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let before: SocketAddr = "[2001:db8::1]:42000".parse()?;
    let late: SocketAddr = "[2001:db8::2]:42000".parse()?;
    pc.call(move |e| {
        // Supply a pending watcher even on test hosts without IPv6 sockets.
        e.host_refresh.get_or_insert_with(|| HostRefresh::spawn(std::future::pending()));
        e.add_refreshed_host_candidates(vec![Candidate::host(before, "udp")?]);
        e.event(RtcEvent::IceConnectionStateChange(str0m::IceConnectionState::Connected));
        assert_eq!(e.state.load(Ordering::Acquire), PeerState::New as u8);
        e.add_refreshed_host_candidates(vec![Candidate::host(late, "udp")?]);
        assert!(e.host_refresh.as_ref().unwrap().stop.is_none());
        Ok(())
    }).await?;
    let published: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .filter_map(|ev| match ev {
            Event::Candidate(_, c, _) => Some(c.addr()),
            _ => None,
        }).collect();
    assert!(published.contains(&before));
    assert!(!published.contains(&late));
    runtime.close().await;
    Ok(())
}

#[test]
fn interface_state_changes_only_admit_usable_ipv6_addresses() -> Result<()> {
    use netwatch::interfaces::{IpNet, Ipv6AddrFlags};
    let socket: SocketAddr = "[::]:42000".parse()?;
    let snapshot = |flags| {
        [
            IpNet::V6 {
                net: "2001:db8::10/64".parse().unwrap(),
                scope_id: 0,
                flags,
            },
            IpNet::V6 {
                net: "fd00::20/64".parse().unwrap(),
                scope_id: 0,
                flags: Ipv6AddrFlags {
                    deprecated: true,
                    temporary: true,
                    ..Default::default()
                },
            },
            IpNet::V4("192.0.2.30/24".parse().unwrap()),
        ]
    };
    let stable: SocketAddr = "[fd00::20]:42000".parse()?;
    let changing: SocketAddr = "[2001:db8::10]:42000".parse()?;
    for (flags, expected) in [
        (
            Ipv6AddrFlags {
                tentative: true,
                ..Default::default()
            },
            vec![stable],
        ),
        (Ipv6AddrFlags::default(), vec![changing, stable]),
        (
            Ipv6AddrFlags {
                duplicated: true,
                ..Default::default()
            },
            vec![stable],
        ),
    ] {
        let addresses = snapshot(flags);
        let candidates = host_candidates(socket, [addresses.clone()])?;
        assert_eq!(
            candidates.iter().map(Candidate::addr).collect::<Vec<_>>(),
            expected,
            "per-address flags were lost before SDK candidate admission"
        );
        assert_eq!(
            host_candidates("0.0.0.0:42000".parse()?, [addresses])?
                .iter()
                .map(Candidate::addr)
                .collect::<Vec<_>>(),
            vec!["192.0.2.30:42000".parse::<SocketAddr>()?]
        );
    }
    Ok(())
}

#[test]
fn wildcard_ipv6_privacy_selection_uses_interface_and_os_prefix() -> Result<()> {
    use netwatch::interfaces::{IpNet, Ipv6AddrFlags};

    let address = |net: &str, temporary, deprecated| IpNet::V6 {
        net: net.parse().unwrap(),
        scope_id: 0,
        flags: Ipv6AddrFlags {
            temporary,
            deprecated,
            ..Default::default()
        },
    };
    let first = vec![
        address("2001:db8:0:1::1/56", false, false),
        address("2001:db8:0:2::2/56", true, false),
        address("2001:db8:0:2::3/56", true, false),
        address("2001:db8::4/64", false, false),
        address("2001:db8:0:100::5/56", false, false),
        address("2001:db8:0:100::6/56", false, false),
        address("2001:db8:0:100::7/56", true, true),
        address("fd00::8/64", true, true),
    ];
    let second = vec![address("2001:db8:0:3::9/56", false, false)];
    let candidates = host_candidates("[::]:42000".parse()?, [first, second])?;
    let actual: Vec<_> = candidates.iter().map(Candidate::addr).collect();
    let expected = [
        "[2001:db8:0:2::2]:42000",
        "[2001:db8:0:2::3]:42000",
        "[2001:db8::4]:42000",
        "[2001:db8:0:100::5]:42000",
        "[2001:db8:0:100::6]:42000",
        "[fd00::8]:42000",
        "[2001:db8:0:3::9]:42000",
    ]
    .map(|addr| addr.parse::<SocketAddr>().unwrap());
    assert_eq!(actual, expected);
    Ok(())
}

#[test]
fn windows_temporary_host_prefix_uses_longest_match_on_its_interface() -> Result<()> {
    use netwatch::interfaces::{IpNet, Ipv6AddrFlags};

    let address = |(net, temporary): (&str, bool)| IpNet::V6 {
        net: net.parse().unwrap(),
        scope_id: 0,
        flags: Ipv6AddrFlags {
            temporary,
            ..Default::default()
        },
    };
    let first = [
        ("2001:db8:1::1/64", false),
        ("2001:db8:1:0:1::2/80", false),
        ("2001:db8:1:0:1::3/128", true),
        ("2001:db8:2::4/128", true),
    ]
    .map(address);
    let second = [("2001:db8:2::5/64", false)].map(address);
    let candidates = host_candidates(
        "[::]:42000".parse()?,
        [first.iter().cloned(), second.iter().cloned()],
    )?;
    let actual: Vec<_> = candidates.iter().map(Candidate::addr).collect();
    let mut expected = vec!["[2001:db8:1::1]:42000".parse::<SocketAddr>()?];
    if !cfg!(windows) {
        expected.push("[2001:db8:1:0:1::2]:42000".parse()?);
    }
    expected.extend([
        "[2001:db8:1:0:1::3]:42000".parse::<SocketAddr>()?,
        "[2001:db8:2::4]:42000".parse()?,
        "[2001:db8:2::5]:42000".parse()?,
    ]);
    assert_eq!(actual, expected);
    Ok(())
}

#[tokio::test]
async fn metrics_batch_driver_preserves_scoped_siblings() -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};

    let f = Fixture::new(vp8()).await?;
    let result = async {
        let retired = f.plans[0].id;
        f.driver.pairs[&retired].pc.close().await?;
        let measured = f.driver.connection_metrics("room", Some(f.publication.id)).await?;
        ensure!(measured.len() == f.plans.len() - 1);
        for plan in f.plans.iter().filter(|p| p.id != retired) {
            let sample = measured.iter().find(|m| m.pair_id == plan.id).context("missing sibling")?;
            ensure!(sample.peer_id == plan.peer_id);
            ensure!(sample.connection_id == f.driver.pairs[&plan.id].pc.instance);
        }
        ensure!(f.driver.connection_metrics("room", Some(Uuid::new_v4())).await?.is_empty());
        ensure!(f.driver.connection_metrics("other", Some(f.publication.id)).await?.is_empty());
        Ok(())
    }.await;
    f.close().await;
    result
}

#[tokio::test]
async fn metrics_batch_keeps_current_instances() -> Result<()> {
    let runtime = Runtime::ipv4_loopback();
    let pair = Uuid::new_v4();
    let sibling = Uuid::new_v4();
    let (retired, _) = crate::peer::tests::support::endpoint(&runtime, pair).await?;
    let (healthy, _) = crate::peer::tests::support::endpoint(&runtime, sibling).await?;
    let requested = vec![(pair, retired.instance), (sibling, healthy.instance)];
    retired.close().await?;
    let (replacement, _) = crate::peer::tests::support::endpoint(&runtime, pair).await?;
    let batch = runtime.connection_metrics(requested.clone()).await?;
    ensure!(batch.len() == 1 && batch[0].1.connection_id == healthy.instance);
    let diagnostics = runtime.diagnostic_metrics(requested.clone()).await?;
    ensure!(diagnostics.len() == 1 && diagnostics[0].1.connection_id == healthy.instance);
    let rates = runtime.sender_rates(requested.clone()).await?;
    ensure!(rates.len() == 1 && rates[0].0 == sibling);
    let batch = runtime.connection_metrics(vec![(pair, replacement.instance)]).await?;
    ensure!(batch.len() == 1 && batch[0].1.connection_id == replacement.instance);
    runtime.task.abort();
    runtime.stopped().await;
    ensure!(runtime.direct_paths(Vec::new()).await?.is_empty());
    ensure!(runtime.direct_paths(requested.clone()).await.is_err());
    ensure!(runtime.connection_metrics(requested).await.is_err());
    Ok(())
}

#[test]
fn sender_clock_preserves_the_stream_timeline_across_remote_clock_changes() {
    let local = Instant::now();
    let remote = UNIX_EPOCH + Duration::from_secs(1_750_000_000);
    let report = |epoch: SystemTime, ms: u64| ReportAnchor {
        remote: epoch + Duration::from_millis(ms),
        local: local + Duration::from_millis(ms),
    };
    let expected = |ms: u64| {
        let source = report(remote, ms);
        Some((source.remote, source.local))
    };
    let hour = Duration::from_secs(3600);
    for epoch in [remote + hour, remote - hour, UNIX_EPOCH] {
        let mut clock = SenderClock::new(report(remote, 0));
        let spike = report(epoch, 1000);
        assert_eq!(clock.observe(spike, true), None);
        assert_eq!(clock.observe(spike, true), None);
        assert_eq!(clock.observe(report(remote, 2000), true), expected(2000));

        assert_eq!(clock.observe(report(epoch, 3000), true), None);
        let mut earlier = report(epoch, 2980);
        earlier.local += Duration::from_millis(20);
        assert_eq!(clock.observe(earlier, true), None);
        let mut batched = report(epoch, 3030);
        batched.local -= Duration::from_millis(30);
        assert_eq!(clock.observe(batched, true), None);
        assert_eq!(clock.observe(report(epoch, 4000), true), expected(4000));
        // A slightly earlier audio report arrives after the video report.
        let mut audio = report(epoch, 3980);
        audio.local += Duration::from_millis(50);
        assert_eq!(clock.observe(audio, true), expected(3980));
        assert_eq!(clock.observe(report(epoch, 3_604_000), true), expected(3_604_000));
    }
}

#[tokio::test]
async fn relay_first_report_delay_and_transient_clock_lead() -> Result<()> {
    use crate::media::{clock::SourceTime, SourceReport};
    use str0m::{media::{MediaTime, SenderFeedback}, rtp::rtcp::SenderInfo};

    let (runtime, _) = Runtime::fixed_loopback()?;
    let (pc, _events) = crate::peer::tests::support::endpoint(&runtime, Uuid::new_v4()).await?;
    let result = pc.call(|engine| {
        let epoch = Instant::now();
        let remote = UNIX_EPOCH + Duration::from_secs(1_750_000_000);
        let ms = Duration::from_millis;
        let video = Mid::from("v");
        let audio = Mid::from("a");
        for (mid, id) in [(video, "video"), (audio, "audio")] {
            engine.remote_media.insert(mid, RemoteMedia {
                stream: "relay".into(), id: id.into(), flow_id: Some(Uuid::new_v4()),
                family: None, receive_requested: true,
            });
        }
        let feedback = |mid: Mid, ssrc: u32, ticks, source_ms, arrival_ms| {
            let rate = if mid == audio { Frequency::FORTY_EIGHT_KHZ } else { Frequency::NINETY_KHZ };
            RtcEvent::SenderFeedback(SenderFeedback {
                mid, rid: None, received_at: epoch + ms(arrival_ms),
                sender_info: SenderInfo {
                    ssrc: ssrc.into(), ntp_time: remote + ms(source_ms),
                    rtp_time: MediaTime::new(ticks, rate), sender_packet_count: 1, sender_octet_count: 1000,
                },
            })
        };
        // Same packets and capture times. Vary first arrival, later arrival, or a single inconsistent NTP field.
        for (first, later, lead) in [(0, 500, 0), (300, 500, 0), (0, 800, 0), (0, 500, 300)] {
            engine.clocks.clear();
            engine.event(feedback(video, 17, 0, 0, first));
            let report: SourceReport = Default::default();
            let source = SourceTime::incoming(epoch, 0, report.clone());
            let frame = source.presentation(90_000).unwrap();
            engine.event(feedback(video, 17, 45_000, 500 + lead, later));
            engine.event(feedback(audio, 18, 48_000, 1000, 1000));
            let (_, sr, at) = &engine.sender_reports[&17];
            *report.lock().unwrap() = Some((sr.clone(), *at));
            let (due, ntp_at_frame) = source.projected(frame).unwrap();
            let (_, sound, sound_due) = &engine.sender_reports[&18];
            assert_eq!(frame, epoch + ms(1000));
            assert_eq!(*sound_due, epoch + ms(1000 + first));
            assert_eq!(sound.ntp_time, ntp(remote + ms(1000)));
            assert_eq!(due, *sound_due + ms(lead));
            assert_eq!(ntp_at_frame, ntp(remote + ms(1000 + lead)));
            assert_eq!(due.saturating_duration_since(epoch + ms(1020)), ms((first + lead).saturating_sub(20)));

            // Re-project the same queued frame when a consistent report arrives.
            engine.event(feedback(video, 17, 90_000, 1000, 1040));
            let (_, sr, at) = &engine.sender_reports[&17];
            *report.lock().unwrap() = Some((sr.clone(), *at));
            assert_eq!(source.projected(frame), Some((*at, ntp(remote + ms(1000)))));
            assert_eq!(*at, epoch + ms(1000 + first));
            engine.end_receive_track(video);
            engine.end_receive_track(audio);
            assert!(!engine.sender_reports.contains_key(&17) && !engine.sender_reports.contains_key(&18));
        }
        Ok(())
    }).await;
    runtime.close().await;
    result
}

#[tokio::test]
async fn outliers_and_delayed_reports_cannot_move_the_relay_clock() -> Result<()> {
    use str0m::{media::{MediaTime, SenderFeedback}, rtp::rtcp::SenderInfo};

    let (runtime, _) = Runtime::fixed_loopback()?;
    let (pc, _events) = crate::peer::tests::support::endpoint(&runtime, Uuid::new_v4()).await?;
    let result = pc.call(|engine| {
        let mid = Mid::from("v");
        let ssrc = 17u32;
        engine.remote_media.insert(mid, RemoteMedia {
            stream: "relay".into(), id: "video".into(), flow_id: Some(Uuid::new_v4()),
            family: None, receive_requested: true,
        });
        let local = Instant::now();
        let remote = UNIX_EPOCH + Duration::from_secs(1_750_000_000);
        let report = |ms: u32, jump: u64, delay: u64| RtcEvent::SenderFeedback(SenderFeedback {
            mid, rid: None, received_at: local + Duration::from_millis(u64::from(ms) + delay),
            sender_info: SenderInfo {
                ssrc: ssrc.into(),
                ntp_time: remote + Duration::from_millis(u64::from(ms) + jump),
                rtp_time: MediaTime::from_90khz(u64::from(ms) * 90),
                sender_packet_count: ms + 1,
                sender_octet_count: (ms + 1) * 1000,
            },
        });
        let accepted = |engine: &Engine| {
            let (_, sr, at) = &engine.sender_reports[&ssrc];
            (sr.rtp_time, sr.ntp_time, *at)
        };
        engine.event(report(0, 0, 0));
        let first = accepted(engine);
        assert_eq!(first, (0, ntp(remote), local));
        engine.event(report(1000, 3_600_000, 0));
        let during = accepted(engine);
        engine.event(report(2000, 0, 0));
        let two = Duration::from_secs(2);
        assert_eq!(accepted(engine), (180_000, ntp(remote + two), local + two));
        assert_eq!(during, first, "the outlier replaced the last accepted sender report");

        // The RTCP path stalls but the media clock is still advancing normally.
        engine.event(report(10_000, 0, 2200));
        engine.event(report(10_200, 0, 2200));
        let (rtp, _, at) = accepted(engine);
        let due = crate::media::clock::advance(at, 12_500 * 90 - i64::from(rtp), 90_000).unwrap();
        assert_eq!(due, local + Duration::from_millis(12_500));
        engine.event(report(12_500, 0, 0));
        assert_eq!(accepted(engine).0, 12_500 * 90);

        // Before any packet on a new SSRC, the SDK has no negotiated
        // frequency for its sender reports. It cannot confirm a stream reset.
        for ms in [10_500, 10_700] {
            let RtcEvent::SenderFeedback(mut feedback) = report(ms, 0, 2200) else { unreachable!() };
            feedback.sender_info.ssrc = (ssrc + 1).into();
            feedback.sender_info.rtp_time = MediaTime::from_secs(u64::from(ms) * 90);
            engine.event(RtcEvent::SenderFeedback(feedback));
        }
        assert!(!engine.sender_reports.contains_key(&(ssrc + 1)));

        // A real wall-clock step with continuous RTP is admitted on confirmation.
        engine.event(report(13_000, 3_600_000, 0));
        engine.event(report(14_000, 3_600_000, 0));
        let end = Duration::from_secs(14);
        assert_eq!(accepted(engine), (14 * 90_000, ntp(remote + end), local + end));
        Ok(())
    }).await;
    runtime.close().await;
    result
}

#[tokio::test]
async fn metrics_keep_sdk_sample_clock_and_discard_retired_mid_events() -> Result<()> {
    let runtime = Runtime::new(None);
    let (pc, _) = crate::peer::tests::support::endpoint(&runtime, Uuid::new_v4()).await?;
    let output = Uuid::new_v4();
    pc.add_output(
        output,
        crate::peer::codec(),
        MediaKind::Audio,
        "sound".into(),
        vec![],
    )
    .await?;
    pc.offer().await?;
    pc.call(move |engine| {
        let mid = engine.outputs[&output].mid.context("missing offered MID")?;
        let stats = MediaEgressStats {
            mid,
            rid: None,
            bytes: 4096,
            packets: 16,
            firs: 0,
            plis: 0,
            nacks: 0,
            rtt: Some(Duration::from_millis(12)),
            loss: Some(0.25),
            timestamp: Instant::now(),
            remote: None,
        };
        engine.event(RtcEvent::MediaEgressStats(stats));
        Ok(())
    })
    .await?;
    let first = pc.connection_metrics().await?;
    ensure!(first.streams.len() == 1);
    ensure!(first.streams[0].counters.bytes == 4096);
    ensure!(first.streams[0].counters.rtt_ms == Some(12.0));
    ensure!(
        first.bwe_bps.is_none(),
        "startup budget is not measured BWE"
    );
    let second = pc.connection_metrics().await?;
    ensure!(first.connection_id == second.connection_id);
    ensure!(
        first.streams[0].counters.sample_timestamp_ms
            == second.streams[0].counters.sample_timestamp_ms
    );
    ensure!(second.streams[0].counters.age_ms >= first.streams[0].counters.age_ms);
    pc.call(move |engine| {
        // A newly admitted format must not relabel the previously sampled counters.
        engine.outputs.get_mut(&output).unwrap().codec.mime_type = "audio/new-format".into();
        Ok(())
    }).await?;
    let cached = pc.connection_metrics().await?;
    ensure!(cached.streams[0].counters.codec == first.streams[0].counters.codec);
    pc.retire_output(output).await?;
    pc.call(move |engine| {
        ensure!(engine.egress_stats.is_empty());
        let mid = engine.outputs[&output].mid.context("missing retired MID")?;
        engine.event(RtcEvent::MediaEgressStats(MediaEgressStats {
            mid,
            rid: None,
            bytes: 9999,
            packets: 99,
            firs: 0,
            plis: 0,
            nacks: 0,
            rtt: None,
            loss: None,
            timestamp: Instant::now(),
            remote: None,
        }));
        ensure!(
            engine.egress_stats.is_empty(),
            "late event revived retired MID"
        );
        Ok(())
    })
    .await?;
    ensure!(pc.connection_metrics().await?.streams.is_empty());
    pc.close().await?;
    runtime.close().await;
    Ok(())
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn whole_au_admission_and_immediate_retirement_preserve_other_senders() -> Result<()> {
    let receipt = admission::run().await?;
    ensure!(receipt["passed"] == true);
    Ok(())
}
#[tokio::test]
async fn udp_buffers_raise_small_and_retain_larger_supplied_values() -> Result<()> {
    for bind in ["127.0.0.1:0", "[::1]:0"] {
        let reference = std::net::UdpSocket::bind(bind)?;
        let reference_ref = socket2::SockRef::from(&reference);
        reference_ref.set_recv_buffer_size(2 * 1024 * 1024)?;
        let expected = reference_ref.recv_buffer_size()?;
        let small = std::net::UdpSocket::bind(bind)?;
        socket2::SockRef::from(&small).set_recv_buffer_size(4096)?;
        #[cfg(windows)]
        socket2::SockRef::from(&small).set_send_buffer_size(4096)?;
        small.set_nonblocking(true)?;
        let owner = UdpIo::new(UdpSocket::from_std(small)?)?;
        #[cfg(windows)]
        ensure!(owner.state.send_buffer_size((&owner.socket).into())? >= 256 * 1024);
        ensure!(
            owner.state.recv_buffer_size((&owner.socket).into())? >= expected,
            "small receive buffer was not raised to the OS-accepted request"
        );
        let large = std::net::UdpSocket::bind(bind)?;
        socket2::SockRef::from(&large).set_recv_buffer_size(4 * 1024 * 1024)?;
        #[cfg(windows)]
        socket2::SockRef::from(&large).set_send_buffer_size(512 * 1024)?;
        let supplied = socket2::SockRef::from(&large).recv_buffer_size()?;
        large.set_nonblocking(true)?;
        let owner = UdpIo::new(UdpSocket::from_std(large)?)?;
        #[cfg(windows)]
        ensure!(owner.state.send_buffer_size((&owner.socket).into())? >= 512 * 1024);
        ensure!(
            owner.state.recv_buffer_size((&owner.socket).into())? >= supplied,
            "larger caller receive buffer was reduced"
        );
    }
    Ok(())
}

#[tokio::test]
async fn room_transport_offer_distinguishes_no_change_pending_and_retired() -> Result<()> {
    use crate::peer::tests::support::endpoint;

    let runtime = Runtime::new(None);
    let id = Uuid::new_v4();
    let (left, _left_events) = endpoint(&runtime, id).await?;
    let (right, _right_events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let result = async {
        ensure!(left.offer().await?.is_none());
        let _channel = left.create_channel("first").await?;
        let offer = left.offer().await?.context("missing local offer")?;
        ensure!(offer.kind == "offer");
        ensure!(!left.stable().await);
        let error = left.offer().await.err().context("unexpected offer success")?;
        ensure!(error.to_string() == "pending transport offer", "{error}");
        ensure!(!left.stable().await);
        let answer = right
            .accept(offer.kind, offer.sdp.unwrap())
            .await?
            .context("missing local answer")?;
        ensure!(answer.kind == "answer");
        let answer_sdp = answer.sdp.unwrap();
        ensure!(left.accept(answer.kind.clone(), answer_sdp.clone()).await?.is_none());
        ensure!(left.stable().await);
        ensure!(left.offer().await?.is_none());
        ensure!(left.stable().await);

        left.close().await?;
        let (replacement, _replacement_events) = endpoint(&runtime, id).await?;
        let error = left.offer().await.err().context("unexpected offer success")?;
        ensure!(error.to_string() == "transport retired", "{error}");
        ensure!(!left.stable().await);
        ensure!(replacement.offer().await?.is_none());
        let error = left.accept(answer.kind, answer_sdp).await.err().context("accept succeeded on a retired transport")?;
        ensure!(error.to_string() == "transport retired", "{error}");
        Ok(())
    }
    .await;
    runtime.close().await;
    result
}

#[tokio::test]
async fn unchanged_opus_section_rebinds_to_the_new_flow_on_the_next_payload() -> Result<()> {
    use crate::peer::tests::support::{endpoint, open, send};

    let runtime = Runtime::ipv4_loopback();
    let (tx, _events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (rx, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let result = tokio::time::timeout(Duration::from_secs(12), async {
        let _channels = open(&tx, &rx, &mut events).await?;
        let output = Uuid::new_v4();
        let (_feedback, writable, stream) = tx.add_output(
            output, crate::peer::codec(), MediaKind::Audio, "voice".into(), vec![String::new()],
        ).await?;
        let sdp = tx.offer().await?.and_then(|offer| offer.sdp).context("audio offer")?;
        let mut previous: Option<Track> = None;
        for seq in [1u16, 2] {
            let flow = Uuid::new_v4();
            // A new exchange can carry a new WireTrack without changing the media description.
            let answer = rx.accept_flows("offer".into(), sdp.clone(),
                [(stream.clone(), (flow, DeclaredFamily::Floor))].into_iter().collect(),
            ).await?.answer.context("audio answer")?;
            if let Some(old) = &previous {
                while let Some(event) = old.poll().await {
                    if matches!(event, TrackEvent::End) { break; }
                }
            } else {
                tx.accept(answer.kind, answer.sdp.context("answer SDP")?).await?;
                ensure!(tx.confirm(output).await?.flatten().is_some());
            }
            let timestamp = u32::from(seq) * 960;
            let packet = rtp::Packet {
                header: rtp::header::Header { version: 2, marker: true, sequence_number: seq, timestamp, ..Default::default() },
                payload: vec![0xf8, 0xff, 0xfe].into(),
            };
            send(&tx, output, vec![packet], Instant::now(), &writable).await?;
            let track = loop {
                if let Event::Track(_, track) = events.recv().await.context("transport ended")? { break track; }
            };
            ensure!(track.flow_id == Some(flow) && track.kind == MediaKind::Audio && track.stream == stream);
            if let Some(old) = &previous {
                ensure!(old.mid == track.mid && old.id == track.id && old.first_ssrc == track.first_ssrc);
            }
            loop {
                match track.poll().await.context("voice ended")? {
                    TrackEvent::Rtp(packet, ..) => { ensure!(packet.header.timestamp == timestamp); break; }
                    TrackEvent::Report(_) => {}
                    TrackEvent::End => anyhow::bail!("voice ended before its first packet"),
                }
            }
            previous = Some(track);
        }
        Ok::<_, anyhow::Error>(())
    }).await;
    tx.close().await?;
    rx.close().await?;
    runtime.close().await;
    result?
}

#[tokio::test]
async fn native_opus_offer_and_answer_advertise_receive_preferences() -> Result<()> {
    let runtime = Runtime::new(None);
    let (left, _) = crate::peer::tests::support::endpoint(&runtime, Uuid::new_v4()).await?;
    let (right, _) = crate::peer::tests::support::endpoint(&runtime, Uuid::new_v4()).await?;
    let result = async {
        let (_feedback, _writable, _) = left
            .add_output(
                Uuid::new_v4(),
                crate::peer::codec(),
                MediaKind::Audio,
                "stereo".into(),
                vec![],
            )
            .await?;
        let Description { kind, sdp: offer } = left.offer().await?.context("missing local offer")?;
        let offer = offer.unwrap();
        let answer = right.accept(kind, offer.clone()).await?.and_then(|answer| answer.sdp).context("missing local answer")?;
        left.accept("answer".into(), answer.clone()).await?;
        right.create_channel("renegotiation").await?;
        let reoffer = right.offer().await?.and_then(|description| description.sdp)
            .context("missing renegotiation offer")?;
        let reanswer = left.accept("offer".into(), reoffer.clone()).await?
            .and_then(|description| description.sdp).context("missing renegotiation answer")?;
        right.accept("answer".into(), reanswer.clone()).await?;
        for (phase, sdp, receiving) in [
            ("send-only offer", offer, false), ("receive answer", answer, true),
            ("receive offer", reoffer, true), ("send-only answer", reanswer, false),
        ] {
            let pt = sdp
                .lines()
                .find_map(|line| {
                    line.strip_prefix("a=rtpmap:")
                        .and_then(|line| line.split_once(" opus/48000/2"))
                        .map(|(pt, _)| pt)
                })
                .context("Opus mapping missing")?;
            let prefix = format!("a=fmtp:{pt} ");
            let fmtp = sdp
                .lines()
                .find_map(|line| line.strip_prefix(&prefix))
                .context("Opus fmtp missing")?;
            ensure!(
                fmtp.split(';')
                    .any(|parameter| parameter.trim() == "stereo=1"),
                "{phase} did not request stereo: {fmtp}"
            );
            assert_eq!(
                fmtp.split(';').filter(|p| p.trim() == "maxaveragebitrate=510000").count(),
                usize::from(receiving), "{phase}: {fmtp}"
            );
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    left.close().await?;
    right.close().await?;
    runtime.close().await;
    result
}

#[tokio::test]
async fn rebinding_writer_preserves_messages_queued_for_current_channel() -> Result<()> {
    use crate::data::{DataLink, Lane, Message};
    use crate::peer::tests::support::{endpoint, message, open};

    let runtime = Runtime::new(None);
    let (left, _left_events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (right, mut events) = endpoint(&runtime, Uuid::new_v4()).await?;
    let (old, _) = open(&left, &right, &mut events).await?;
    let next = left.create_channel("piik-room").await?;
    if let Some(Description { kind, sdp }) = left.offer().await? {
        let sdp = sdp.unwrap();
        let Description { kind, sdp } = right
            .accept(kind, sdp)
            .await?
            .context("missing local answer")?;
        let sdp = sdp.unwrap();
        left.accept(kind, sdp).await?;
    }
    let remote = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if let Event::Channel(_, channel, _) = event {
                return Ok::<_, anyhow::Error>(channel);
            }
        }
        Err(anyhow!("replacement channel was not installed"))
    })
    .await??;
    for channel in [&next, &remote] {
        ensure!(matches!(
            tokio::time::timeout(Duration::from_secs(5), channel.poll()).await?,
            Some(ChannelEvent::Open)
        ));
    }

    let (failures, mut failed) = mpsc::channel(8);
    let link = DataLink::new(left.pair, failures);
    let result = async {
        let senders = link.senders();
        let old_ready = link.bind(Lane::Control, Uuid::new_v4(), old);
        ensure!(old_ready.set(true));
        let (_, scope) = message("scope owner")?;
        let record = |tag: &str| -> Result<Message> {
            let (bytes, _) = message(tag)?;
            use piik_core::byte_delivery::{decode_control, ByteControl, ControlFrame};
            let ControlFrame::File(ByteControl::Cancel { key, request_id }) =
                decode_control(&bytes).map_err(anyhow::Error::msg)? else {
                    anyhow::bail!("expected fixture control");
                };
            Ok(Message {
                bytes,
                scope: scope.clone(),
                report_failure: Some(crate::data::WriteFailure::Request { key: key.into(), request_id }),
            })
        };

        // Hold only admission to the real command loop, so the old Channel::write
        // remains pending while the pair writer observes its replacement.
        let held = left.tx.reserve_many(left.tx.max_capacity()).await?;
        senders
            .control
            .try_send(record("old in-flight")?)
            .map_err(|_| anyhow!("control queue full"))?;
        tokio::time::timeout(Duration::from_secs(5), async {
            while senders.control.capacity() != senders.control.max_capacity() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .context("old message never entered Channel::write")?;

        link.unbind(Lane::Control);
        let next_ready = link.bind(Lane::Control, Uuid::new_v4(), next);
        ensure!(next_ready.set(true));
        let expected = [record("current one")?, record("current two")?];
        let bytes: Vec<_> = expected
            .iter()
            .map(|message| message.bytes.clone())
            .collect();
        for message in expected {
            senders
                .control
                .try_send(message)
                .map_err(|_| anyhow!("control queue full"))?;
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while senders.control.capacity() == senders.control.max_capacity() - 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .context("writer never processed the binding change")?;
        drop(held);

        for expected in bytes {
            let received = tokio::time::timeout(Duration::from_secs(5), remote.poll())
                .await
                .context("current-binding message was discarded during old-send cancellation")?;
            ensure!(matches!(received, Some(ChannelEvent::Message(bytes)) if bytes == expected));
        }
        ensure!(
            failed.try_recv().is_err(),
            "replacement reported an old-send failure"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    link.close().await;
    left.close().await?;
    right.close().await?;
    runtime.close().await;
    result
}

#[tokio::test]
async fn full_driver_queue_retries_track_on_the_next_rtp_packet() -> Result<()> {
    use crate::peer::tests::support::{send, vp8, Fixture};

    let mut f = Fixture::new(vp8()).await?;
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        // Establish the pairs before sending any media.
        f.tick.reset_after(Duration::from_secs(30));
        f.until(|f| f.driver.pairs.values().all(|p| p.connected() && p.data.control_open()))
            .await?;
        let pair = f.parents[0].pair;
        let audio = f.parents[0].audio;
        let sender = &f.remote[&pair];
        let receiver = &f.driver.pairs[&pair].pc;
        let mid = sender
            .call(move |e| e.outputs[&audio].mid.context("audio MID"))
            .await?;
        let send_packet = async |timestamp: u32| -> Result<()> {
            let packet = rtp::Packet {
                header: rtp::header::Header {
                    version: 2,
                    marker: true,
                    timestamp,
                    ..Default::default()
                },
                payload: vec![0xf8, 0xff, 0xfe].into(),
            };
            send(sender, audio, vec![packet], Instant::now(), &f.writable[&audio]).await?;
            // Wait for this packet at the SDK even when its Track event was dropped.
            let received = move |engine: &mut Engine| {
                Ok(engine.rtc.direct_api().stream_rx_by_mid(mid, None)
                    .and_then(|stream| stream.last_time())
                    .is_some_and(|time| time.numer() == u64::from(timestamp)))
            };
            while !receiver.call(received).await? {
                tokio::task::yield_now().await;
            }
            Ok(())
        };
        let next_track = |events: &mut mpsc::Receiver<Event>| {
            std::iter::from_fn(|| events.try_recv().ok()).find_map(|event| match event {
                Event::Track(id, track) if id == pair => Some(track),
                _ => None,
            })
        };

        while f.driver.events.try_send(Event::State(pair, PeerState::Connected)).is_ok() {}
        send_packet(960).await?;
        assert!(next_track(&mut f.events).is_none());
        send_packet(1920).await?;
        let track = next_track(&mut f.events)
            .context("second RTP packet did not announce its track")?;
        assert!(matches!(track.poll().await,
            Some(TrackEvent::Rtp(packet, ..)) if packet.header.timestamp == 1920));
        send_packet(2880).await?;
        assert!(next_track(&mut f.events).is_none());
        assert!(!f.driver.pairs[&pair].overflow.load(Ordering::Acquire));

        f.driver.event(Event::Track(pair, track)).await?;
        let p = &f.driver.pairs[&pair];
        let reader = p.latest[&(p.plan.incoming[0].id, MediaKind::Audio)];
        assert!(p.tasks.contains_key(&reader));
        Ok(())
    })
    .await;
    f.close().await;
    result?
}

#[tokio::test]
async fn initial_candidate_overflow_retires_only_its_pair() -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};
    let mut f = Fixture::new(vp8()).await?;
    let mut plan = f.plans[0].clone();
    plan.id = Uuid::new_v4();
    plan.peer_id = Uuid::new_v4();
    let (events, mut received) = mpsc::channel(1);
    f.driver.events = events;
    f.driver.events.try_send(Event::State(plan.id, PeerState::Connected)).unwrap();
    f.driver.create_pair(&plan).await?;
    let missed = plan.id;
    received.try_recv()?;
    plan.id = Uuid::new_v4();
    plan.peer_id = Uuid::new_v4();
    f.driver.create_pair(&plan).await?;
    assert!(matches!(received.try_recv()?, Event::Candidate(id, _, None) if id == plan.id));
    f.driver.reconcile_pair_events().await;
    assert!(!f.driver.pairs.contains_key(&missed));
    assert!(f.driver.pairs.contains_key(&plan.id));
    f.close().await;
    Ok(())
}

#[tokio::test]
async fn a_full_driver_queue_preserves_room_data_and_new_channel_negotiation() -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        f.until(|f| f.driver.pairs.values().all(|p| {
            p.connected() && p.data.control_open() && p.pending_offer.is_none()
        })).await?;
        let busy = f.parents[0].pair;
        let healthy = f.sink;
        let pc = f.driver.pairs[&healthy].pc.clone();
        // Hold the driver's next turn while another pair fills the callback queue.
        while f.driver.events.try_send(Event::State(busy, PeerState::Connected)).is_ok() {}
        ensure!(f.driver.events.capacity() == 0);
        let first = pc.create_channel("test-first").await?.token;
        let second = pc.create_channel("test-second").await?.token;
        while f.events.try_recv().is_ok() {}
        f.driver.reconcile_pair_events().await;
        for id in [busy, healthy] {
            let p = &f.driver.pairs[&id];
            ensure!(p.connected() && p.data.control_open() && !p.room_data_failed);
        }
        // On an established SCTP association offer() assigns the channel IDs
        // even when there is no new SDP to send.
        pc.call(move |engine| {
            for token in [first, second] {
                ensure!(engine.channels[&token].id.is_some());
            }
            Ok(())
        }).await
    }.await;
    f.close().await;
    result
}

#[tokio::test]
async fn saturated_connection_transition_retires_only_its_pair() -> Result<()> {
    use crate::peer::tests::support::{vp8, Fixture};
    use crate::peer::NativeEvent;
    use piik_core::wire::{Command as WireCommand, LinkState};

    let mut f = Fixture::new(vp8()).await?;
    let result = async {
        f.until(|f| f.driver.pairs.values().all(|pair| pair.connected() && pair.data.control_open())).await?;
        let pair = f.parents[0].pair;
        let sibling = f.sink;
        f.driver.pairs[&pair].pc.call(|engine| {
            engine.event(RtcEvent::IceConnectionStateChange(str0m::IceConnectionState::Disconnected));
            Ok(())
        }).await?;
        f.until(|f| f.reported.iter().any(|command| matches!(command,
            WireCommand::LinkState { pair_id, state: LinkState::Disconnected } if *pair_id == pair))).await?;
        while f.driver.events.try_send(Event::State(pair, PeerState::Connected)).is_ok() {}
        ensure!(f.events.len() == 1024);
        f.driver.pairs[&pair].pc.call(|engine| {
            engine.event(RtcEvent::Connected);
            Ok(())
        }).await?;
        while f.events.try_recv().is_ok() {}
        f.driver.reconcile_pair_events().await;
        ensure!(!f.driver.pairs.contains_key(&pair));
        ensure!(f.driver.pairs[&sibling].connected() && f.driver.pairs[&sibling].data.control_open());
        ensure!(std::iter::from_fn(|| f.commands.try_recv().ok()).any(|event|
            matches!(event, NativeEvent::Command(WireCommand::LinkState { pair_id, state: LinkState::Failed }) if pair_id == pair)));
        Ok(())
    }.await;
    f.close().await;
    result
}

#[tokio::test]
async fn retained_transport_reports_each_new_prepared_path_without_an_intermediate_stats_tick() -> Result<()> {
    use crate::peer::{preparation::loopback_winners, tests::driver, PreparationState};
    use str0m::stats::{CandidatePairStats, CandidateStats};

    let id = Uuid::new_v4();
    let first = loopback_winners(id).await?;
    let second = loopback_winners(id).await?;
    let (mut driver, mut events, _commands, _stop) = driver();
    driver.transport = Runtime::ipv4_loopback();
    let plan = piik_core::wire::PairInfo {
        id, peer_id: Uuid::new_v4(), udp_preparation: Some(piik_core::wire::UdpPreparation(Uuid::new_v4())),
        can_receive_large_h264: false, can_receive_video_layers: false,
        rooms: vec![], incoming: vec![], outgoing: vec![],
    };
    driver.create_pair(&plan).await?;
    let pc = driver.pairs[&id].pc.clone();
    let mut notifications = Vec::new();
    for [(winner, local), (_peer, remote)] in [first, second] {
        ensure!(pc.adopt(winner).await?);
        // PeerStats can skip the interval without direct consent between two grants.
        pc.call(move |engine| {
            ensure!(engine.prepared_path.as_ref().map(|p| p.endpoints) == Some((local, remote)));
            let sample = PeerStats {
                timestamp: Instant::now(), peer_bytes_rx: 0, peer_bytes_tx: 0, bytes_rx: 0, bytes_tx: 0,
                bwe_tx: None, egress_loss_fraction: None, ingress_loss_fraction: None, rtt: None,
                selected_candidate_pair: Some(CandidatePairStats {
                    protocol: Protocol::Udp, local: CandidateStats { addr: local }, remote: CandidateStats { addr: remote },
                    current_round_trip_time: None, total_round_trip_time: Duration::ZERO, responses_received: 1,
                }),
            };
            engine.event(RtcEvent::PeerStats(sample.clone()));
            engine.event(RtcEvent::PeerStats(sample));
            Ok(())
        }).await?;
        let mut paths = std::iter::from_fn(|| events.try_recv().ok()).filter(|event|
            matches!(event, Event::PreparedPath(pair, instance, _, true) if *pair == id && *instance == pc.instance));
        notifications.push(paths.next().context("missing new path notification")?);
        ensure!(paths.next().is_none());
    }
    // The second adoption has completed, but both notifications were still queued.
    driver.pairs.get_mut(&id).unwrap().preparation_result = Some(PreparationState::Prepared);
    for (event, expected) in notifications.into_iter().zip([PreparationState::Prepared, PreparationState::Selected]) {
        driver.event(event).await?;
        assert_eq!(driver.pairs[&id].preparation_result, Some(expected));
    }
    driver.update(vec![], vec![], vec![], vec![]).await;
    driver.bytes.close().await;
    driver.transport.close().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_ice_adopts_prepared_path_on_original_pair() -> Result<()> {
    use crate::peer::{preparation::loopback_winners, tests::{driver, support::exchange}, ChannelEvent};
    use piik_core::wire::{PairInfo, UdpPreparation};

    fn plan(id: Uuid, peer_id: Uuid) -> PairInfo {
        PairInfo { id, peer_id, rooms: vec![], outgoing: vec![], incoming: vec![],
            can_receive_large_h264: false,
            can_receive_video_layers: false, udp_preparation: Some(UdpPreparation(Uuid::nil())) }
    }
    async fn identity(t: &Transport) -> Result<(Uuid, Uuid, usize, String, String, String)> {
        t.call(|e| {
            let rtc = &e.rtc as *const Rtc as usize;
            let api = e.rtc.direct_api();
            let cred = api.local_ice_credentials();
            Ok((e.handle.pair, e.handle.instance, rtc, cred.ufrag, cred.pass,
                api.local_dtls_fingerprint().to_string()))
        }).await
    }
    fn sink_sdp(sdp: String, sink: SocketAddr) -> Result<String> {
        let mut output = String::new();
        let mut changed = 0;
        for line in sdp.lines() {
            if let Some(c) = line.strip_prefix("a=candidate:") {
                let mut fields: Vec<_> = c.split_ascii_whitespace().map(String::from).collect();
                fields[4] = "::1".into();
                fields[5] = sink.port().to_string();
                output += &format!("a=candidate:{}\r\n",fields.join(" "));
                changed += 1;
            } else {
                output += line;
                output += "\r\n";
            }
        }
        ensure!(changed >= 1);
        Ok(output)
    }
    async fn selected(t: &Transport, l: SocketAddr, r: SocketAddr) -> Result<()> {
        tokio::time::timeout(Duration::from_secs(6), async {
            loop {
                if t.call(move |e| Ok(e.peer_stats.as_ref().and_then(|s| s.selected_candidate_pair.as_ref())
                    .is_some_and(|s| s.local.addr == l && s.remote.addr == r))).await? { return Ok(()) }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await?
    }

    for ordinary_first in [false, true] {
        let (mut l, mut local_events, _lc, _ls) = driver();
        let (mut r, mut events, _rc, _rs) = driver();
        l.transport.test_binds = Some(&["[::1]:0"]);
        r.transport.test_binds = Some(&["[::1]:0"]);
        let id = Uuid::new_v4();
        l.create_pair(&plan(id, Uuid::new_v4())).await?;
        r.create_pair(&plan(id, Uuid::new_v4())).await?;
        let a = l.pairs[&id].pc.clone();
        let b = r.pairs[&id].pc.clone();
        let silent = std::net::UdpSocket::bind("[::1]:0")?;
        let local = a.create_channel("piik-room").await?;
        let Description { kind: k, sdp: s } = a.offer().await?.context("missing local offer")?;
        let s = s.unwrap();
        let [(wa, la), (wb, lb)] = loopback_winners(id).await?;
        let mut local_winner = Some(wa);
        let mut remote_winner = Some(wb);
        if !ordinary_first {
            ensure!(a.adopt(local_winner.take().unwrap()).await?);
            ensure!(b.adopt(remote_winner.take().unwrap()).await?);
            // Both ICE agents advance without remote credentials until SDP arrives.
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let Description { kind: k, sdp: s } = b
            .accept(k, if ordinary_first { s } else { sink_sdp(s, silent.local_addr()?)? })
            .await?
            .context("missing local answer")?;
        let s = s.unwrap();
        a.accept(k, if ordinary_first { s } else { sink_sdp(s, silent.local_addr()?)? }).await?;
        let identities = (identity(&a).await?, identity(&b).await?);
        ensure!(std::net::UdpSocket::bind(la).is_err() && std::net::UdpSocket::bind(lb).is_err());
        let remote = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = events.recv().await {
                if let Event::Channel(_, channel, _) = event {return Ok(channel)}
            }
            Err(anyhow!("channel closed"))
        }).await??;
        for chan in [&local, &remote] {
            ensure!(matches!(tokio::time::timeout(Duration::from_secs(5), chan.poll()).await?, Some(ChannelEvent::Open)));
        }
        if let (Some(wa), Some(wb)) = (local_winner, remote_winner) {
            ensure!(a.call(|e| Ok(e.rtc.has_send_consent())).await?);
            ensure!(!a.adopt(wa).await? && !b.adopt(wb).await?);
            let _released = (std::net::UdpSocket::bind(la)?, std::net::UdpSocket::bind(lb)?);
        } else {
            selected(&a,la,lb).await?;
            tokio::time::timeout(Duration::from_secs(2), async {
                while let Some(event) = local_events.recv().await {
                    if let Event::PreparedPath(pair, instance, _, true) = event {
                        ensure!(pair == id && instance == a.instance);
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                anyhow::bail!("missing selected prepared path")
            }).await??;
            selected(&b,lb,la).await?;
            // Suppress one deselection notification, then repeat the same SDK observation.
            let alternate = a.call(move |engine| {
                let mut stats = engine.peer_stats.clone().context("selected pair stats")?;
                stats.selected_candidate_pair = None;
                let EventTarget::Peer(events) = &engine.events else { unreachable!() };
                while events.try_send(Event::State(id, PeerState::Connected)).is_ok() {}
                engine.event(RtcEvent::PeerStats(stats.clone()));
                ensure!(!engine.overflow.load(Ordering::Acquire));
                Ok(stats)
            }).await?;
            while local_events.try_recv().is_ok() {}
            a.call(move |engine| {
                engine.event(RtcEvent::PeerStats(alternate));
                Ok(())
            }).await?;
            ensure!(std::iter::from_fn(|| local_events.try_recv().ok()).any(|event|
                matches!(event, Event::PreparedPath(pair, instance, _, false) if pair == id && instance == a.instance)));
        }
        ensure!(identities == (identity(&a).await?, identity(&b).await?));
        for (handle, expected) in [(&a,identities.1.5.clone()),(&b,identities.0.5.clone())] {
            ensure!(handle.call(move |e| Ok(e.rtc.direct_api().remote_dtls_fingerprint()
                .is_some_and(|fp| fp.to_string()==expected))).await?, "peer certificate differs from original");
        }
        exchange(&local,&remote,"left").await?;
        exchange(&remote,&local,"right").await?;
        if !ordinary_first {
            // A stopped reader on the nominated preparation socket is still fatal.
            a.call(move |engine| {
                ensure!(engine.rtc.consented_send_path().is_some_and(|p| p.source == la));
                let active = engine.sockets.iter().find(|s| s.local_addr().ok() == Some(la))
                    .context("missing selected preparation socket")?;
                active.read_fault.store(1, Ordering::Relaxed);
                Ok(())
            }).await?;
            UdpSocket::bind("127.0.0.1:0").await?.send_to(b"wake selected reader", la).await?;
            tokio::time::timeout(Duration::from_secs(2), async {
                while let Some(event) = local_events.recv().await {
                    if matches!(event, Event::State(pair, PeerState::Failed) if pair == id) { return Ok(()); }
                }
                anyhow::bail!("missing selected reader failure")
            }).await??;
        }
        let [(stale, addr), (peer_unused,_)] = loopback_winners(id).await?;
        drop(peer_unused);
        a.close().await?;
        l.pairs.remove(&id);
        l.create_pair(&plan(id,Uuid::new_v4())).await?;
        let replacement = l.pairs[&id].pc.clone();
        ensure!(replacement.instance != a.instance);
        ensure!(!a.adopt(stale).await?);
        let _released = std::net::UdpSocket::bind(addr)?;
        ensure!(replacement.call(|e| Ok(e.sockets.len()==1 && e.rtc.is_alive())).await?);
        replacement.close().await?;
        b.close().await?;
        let _released = (std::net::UdpSocket::bind(la)?, std::net::UdpSocket::bind(lb)?);
        l.transport.close().await;
        r.transport.close().await;
    }
    Ok(())
}

#[tokio::test]
async fn direct_initiator_declines_a_new_grant_before_the_responder_sends() -> Result<()> {
    use crate::peer::{tests::{driver, support::{endpoint, open}}, IceServer, NativeEvent, PreparationState};
    use piik_core::wire::{Command, PairInfo, UdpPreparation, UdpSignal};

    let (mut lower, _lower_events, mut lower_commands, _lower_stop) = driver();
    let (mut higher, _higher_events, mut higher_commands, _higher_stop) = driver();
    lower.session = Uuid::from_u128(1);
    higher.session = Uuid::from_u128(2);
    lower.transport = Runtime::ipv4_loopback();
    higher.transport = Runtime::ipv4_loopback();
    let stun = [UdpSocket::bind("127.0.0.1:0").await?, UdpSocket::bind("127.0.0.1:0").await?];
    let ice = IceServer {
        urls: stun.iter().map(|socket| Ok(format!("stun:{}", socket.local_addr()?)))
            .collect::<std::io::Result<_>>()?,
        ..Default::default()
    };
    lower.ice = vec![ice.clone()];
    higher.ice = vec![ice];
    let pair = Uuid::new_v4();
    let original = PairInfo {
        id: pair, peer_id: higher.session, udp_preparation: Some(UdpPreparation(Uuid::new_v4())),
        can_receive_large_h264: false,
        can_receive_video_layers: false, rooms: vec![], incoming: vec![], outgoing: vec![],
    };
    lower.create_pair(&original).await?;
    let transport = lower.pairs[&pair].pc.clone();
    let remote = Runtime::ipv4_loopback();
    let (remote_peer, mut remote_events) = endpoint(&remote, pair).await?;
    let (_left, _right) = open(&transport, &remote_peer, &mut remote_events).await?;
    assert!(transport.selected_direct().await?);
    lower.pairs.get_mut(&pair).unwrap().preparation_result = Some(PreparationState::Selected);

    let grant = Uuid::new_v4();
    lower.update(vec![PairInfo { udp_preparation: None, ..original.clone() }], vec![], vec![], vec![]).await;
    let renewed = PairInfo { udp_preparation: Some(UdpPreparation(grant)), ..original };
    let responder = PairInfo { peer_id: lower.session, ..renewed.clone() };
    higher.update(vec![responder], vec![], vec![], vec![]).await;
    assert!(higher.preparings[&pair].candidate_source.is_some());
    assert!(!std::iter::from_fn(|| higher_commands.try_recv().ok()).any(|event| matches!(event,
        NativeEvent::Command(Command::Signal { payload, .. }) if payload.udp.is_some()
    )));

    lower.update(vec![renewed.clone()], vec![], vec![], vec![]).await;
    assert!(!lower.preparings.contains_key(&pair));
    assert_eq!(lower.pairs[&pair].pc.instance, transport.instance);
    assert_eq!(lower.preparation_state(&lower.pairs[&pair]), Some(PreparationState::Selected));
    let refusal = std::iter::from_fn(|| lower_commands.try_recv().ok()).find_map(|event| match event {
        NativeEvent::Command(Command::Signal { pair_id, payload })
            if pair_id == pair && payload.exchange_id == Some(grant)
                && matches!(payload.udp, Some(UdpSignal::Unavailable {})) => Some(payload),
        _ => None,
    }).context("direct initiator did not refuse the renewed grant")?;
    let stopped = crate::peer::preparation::tests::exported_stage(pair, "preparation_stopped")?;
    assert_eq!(stopped["reason"], "direct_selected");
    assert_eq!(stopped["grant_id"], grant.to_string());
    assert_eq!(stopped["connection_id"], transport.instance.to_string());
    higher.signal(pair, refusal).await?;
    assert!(higher.preparings[&pair].candidate_source.is_none());

    lower.update(vec![renewed], vec![], vec![], vec![]).await;
    assert!(!std::iter::from_fn(|| lower_commands.try_recv().ok()).any(|event| matches!(event,
        NativeEvent::Command(Command::Signal { payload, .. }) if payload.udp.is_some()
    )));
    lower.close().await?;
    higher.close().await?;
    remote_peer.close().await?;
    remote.close().await;
    Ok(())
}

#[tokio::test]
async fn ordinary_direct_connection_stops_preparation_with_or_without_turn() -> Result<()> {
    use crate::peer::{tests::{driver, support::{endpoint, exchange, open}}, IceServer, NativeEvent};
    use piik_core::wire::{Command, PairInfo, Signal, UdpPreparation, UdpSignal};

    for turn in [false, true] {
        let (mut driver, mut events, mut commands, _stop) = driver();
        driver.session = Uuid::from_u128(2);
        driver.transport.test_binds = Some(&["[::1]:0"]);
        let mut servers = JoinSet::new();
        let mut urls = vec![];
        for _ in 0..3 {
            let server = UdpSocket::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
            urls.push(format!("stun:{}", server.local_addr()?));
            servers.spawn(async move {
                use rtc_stun::{message::{Message, BINDING_SUCCESS}, xoraddr::XorMappedAddress};
                let mut buf = [0; 2048];
                loop {
                    let (n, peer) = server.recv_from(&mut buf).await?;
                    let mut request = Message::new();
                    request.raw = buf[..n].to_vec();
                    request.decode()?;
                    let mut reply = Message::new();
                    reply.build(&[Box::new(BINDING_SUCCESS), Box::new(request.transaction_id),
                        Box::new(XorMappedAddress { ip: std::net::Ipv4Addr::new(192, 0, 2, 1).into(), port: peer.port() })])?;
                    server.send_to(&reply.raw, peer).await?;
                }
                #[allow(unreachable_code)]
                Ok::<_, anyhow::Error>(())
            });
        }
        let turn_socket = UdpSocket::bind("127.0.0.1:0").await?;
        if turn {
            urls.push(format!("turn:{}", turn_socket.local_addr()?));
        }
        driver.ice = vec![IceServer { urls, username: "test".into(), credential: "test".into() }];
        let id = Uuid::new_v4();
        let screen = piik_core::wire::PublicationInfo {
            id: Uuid::new_v4(), room_id: "other-room".into(), session_id: Uuid::from_u128(1),
            user_id: Uuid::new_v4(), kind: piik_core::wire::Kind::Screen,
            screen: None, paused: false, audience: vec![], video_settings: None,
        };
        let plan = PairInfo {
            id, peer_id: Uuid::from_u128(1), udp_preparation: Some(UdpPreparation(Uuid::nil())),
            can_receive_large_h264: false,
            can_receive_video_layers: false, rooms: vec!["metrics-room".into(), "other-room".into()],
            incoming: vec![piik_core::wire::FlowBinding {
                id: Uuid::new_v4(), publication_id: screen.id, input_flow_id: None,
                presentation: false, selected: true,
            }], outgoing: vec![],
        };
        driver.update(vec![plan], vec![screen.clone()], vec![], vec![]).await;
        let rtc = driver.pairs[&id].pc.clone();
        let job = driver.preparings[&id].task.abort_handle();

        ensure!(driver.connection_metrics("metrics-room", Some(screen.id)).await?.is_empty());

        let remote = Runtime::new(Some(ServerUdp::bind(&[("[::1]:0".parse()?, None)])?));
        let (peer, mut peer_events) = endpoint(&remote, id).await?;
        let (left, right) = open(&rtc, &peer, &mut peer_events).await?;
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = events.recv().await {
                if matches!(event, Event::State(pair, PeerState::Connected) if pair == id) {
                    return driver.event(event).await;
                }
            }
            Err(anyhow!("RTC ended before reporting Connected"))
        }).await??;
        let refused = std::iter::from_fn(|| commands.try_recv().ok()).any(|event| matches!(event,
            NativeEvent::Command(Command::Signal { pair_id, payload: Signal {udp: Some(UdpSignal::Unavailable {}), ..} })
                if pair_id == id));
        ensure!(rtc.selected_direct().await?, "configured TURN={turn}: expected a direct path");
        ensure!(!driver.preparings.contains_key(&id) && refused && job.is_finished(),
            "configured TURN={turn}: direct connection must retire preparation and notify its peer");
        exchange(&left, &right, "ordinary").await?;
        driver.update(vec![], vec![], vec![], vec![]).await;
        ensure!(job.is_finished());
        peer.close().await?;
        remote.close().await;
        driver.bytes.close().await;
        driver.transport.close().await;
        servers.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn late_preparation_winner_releases_its_socket_after_pair_replacement() -> Result<()> {
    use crate::peer::{preparation::{loopback_winners, Pending}, tests::driver};
    use piik_core::{udp::StunServer, wire::{PairInfo, UdpPreparation}};

    let (mut driver, _events, _commands, _stop) = driver();
    let pair = Uuid::new_v4();
    let plan = PairInfo {
        id: pair, peer_id: Uuid::new_v4(), udp_preparation: Some(UdpPreparation(Uuid::nil())),
        can_receive_large_h264: false,
        can_receive_video_layers: false, rooms: vec![], incoming: vec![], outgoing: vec![],
    };
    driver.create_pair(&plan).await?;
    let old = driver.pairs[&pair].pc.clone();
    let server = UdpSocket::bind("127.0.0.1:0").await?;
    let address = server.local_addr()?;
    let mut completed = Pending::start(driver.session, &plan, plan.udp_preparation.unwrap(), &old,
        vec![StunServer { host: address.ip().to_string(), port: address.port() }], driver.commands.clone(), driver.in_turn.clone());
    completed.task.abort();
    let _ = (&mut completed.task).await;
    let [(winner, port), _other] = loopback_winners(pair).await?;
    driver.update(vec![], vec![], vec![], vec![]).await;
    driver.create_pair(&plan).await?;
    ensure!(driver.pairs[&pair].pc.instance != old.instance);
    driver.prepared(completed, Ok(Ok(winner))).await;
    let _released = std::net::UdpSocket::bind(port)?;
    driver.pairs[&pair].pc.connection_metrics().await?;
    driver.update(vec![], vec![], vec![], vec![]).await;
    driver.bytes.close().await;
    driver.transport.close().await;
    Ok(())
}

#[test]
fn prepared_mapping_requires_the_same_consented_udp_path() {
    use str0m::CandidateKind::{Host, PeerReflexive, Relayed, ServerReflexive};
    let path = str0m::ConsentedSendPath {
        protocol: Protocol::Udp,
        source: "192.0.2.1:42000".parse().unwrap(),
        destination: "192.0.2.2:42001".parse().unwrap(),
        local_kind: PeerReflexive,
        remote_kind: Host,
    };
    assert_eq!(relayed(path), None);
    assert_eq!(relayed(str0m::ConsentedSendPath { local_kind: Relayed, ..path }), Some(true));
    assert_eq!(relayed(str0m::ConsentedSendPath { remote_kind: Relayed, ..path }), Some(true));
    assert_eq!(relayed(str0m::ConsentedSendPath { local_kind: ServerReflexive, ..path }), Some(false));
    let prepared = Some((path.source, path.destination));
    assert!(direct_path(path, prepared));
    assert!(!direct_path(path, None));
    let other = "192.0.2.3:42003".parse().unwrap();
    assert!(!direct_path(path, Some((other, path.destination))));
    assert!(!direct_path(path, Some((path.source, other))));
    assert!(!direct_path(str0m::ConsentedSendPath { remote_kind: Relayed, ..path }, prepared));
    assert!(!direct_path(str0m::ConsentedSendPath { remote_kind: PeerReflexive, ..path }, None));
    assert!(direct_path(str0m::ConsentedSendPath { local_kind: ServerReflexive, ..path }, None));
}

#[test]
fn same_device_requires_a_direct_route_back_to_the_selected_host() {
    use str0m::CandidateKind::{Host, PeerReflexive, Relayed, ServerReflexive};
    let path = str0m::ConsentedSendPath {
        protocol: Protocol::Udp,
        source: "192.0.2.1:42000".parse().unwrap(),
        destination: "192.0.2.1:42001".parse().unwrap(),
        local_kind: Host,
        remote_kind: PeerReflexive,
    };
    assert!(same_device(path));
    assert!(same_device(str0m::ConsentedSendPath { remote_kind: Host, ..path }));
    assert!(!same_device(str0m::ConsentedSendPath { destination: "192.0.2.2:42001".parse().unwrap(), ..path }));
    assert!(!same_device(str0m::ConsentedSendPath { local_kind: ServerReflexive, ..path }));
    assert!(!same_device(str0m::ConsentedSendPath { remote_kind: Relayed, ..path }));
}

#[tokio::test]
async fn peer_stats_confirm_feedback_without_replacing_the_twcc_rate() -> Result<()> {
    let (runtime, _) = Runtime::fixed_loopback()?;
    let (events, _received) = mpsc::channel(16);
    let (_demand, demand) = watch::channel(BandwidthDemand { presentation: false, minimum_bps: 0, desired: Bitrate::ZERO });
    let (transport, bandwidth) = runtime.add(Uuid::new_v4(), None, events, Arc::default(),
        Arc::new(AtomicU8::new(PeerState::New as u8)), demand, Arc::default(), &[]).await?;
    transport.call(move |engine| {
        let twcc = |rate| RtcEvent::EgressBitrateEstimate(BweKind::Twcc {
            estimate: Bitrate::bps(rate), can_probe: true,
        });
        let stats = |rtt| RtcEvent::PeerStats(PeerStats {
            timestamp: Instant::now(), peer_bytes_rx: 0, peer_bytes_tx: 0, bytes_rx: 0, bytes_tx: 0,
            bwe_tx: Some(Bitrate::bps(1_650_000)), egress_loss_fraction: None,
            ingress_loss_fraction: None, rtt, selected_candidate_pair: None,
        });
        assert_eq!(*bandwidth.borrow(), Estimate::Startup(300_000.0));
        engine.event(twcc(300_000));
        engine.event(stats(None));
        assert_eq!(*bandwidth.borrow(), Estimate::Startup(300_000.0));
        engine.event(twcc(1_700_000));
        engine.event(stats(None));
        assert_eq!(*bandwidth.borrow(), Estimate::Startup(1_700_000.0));
        engine.event(stats(Some(Duration::from_secs(2))));
        assert_eq!(*bandwidth.borrow(), Estimate::Feedback(1_700_000.0));
        engine.event(twcc(500_000));
        engine.event(stats(None));
        assert_eq!(*bandwidth.borrow(), Estimate::Feedback(500_000.0));
        assert_eq!(engine.peer_stats.as_ref().unwrap().bwe_tx, Some(Bitrate::bps(1_650_000)));
        Ok(())
    }).await
}

#[tokio::test]
async fn sender_rates_require_the_current_path_and_every_output_layer() -> Result<()> {
    use str0m::stats::{CandidatePairStats, CandidateStats};

    let (runtime, _) = Runtime::fixed_loopback()?;
    let (events, _received) = mpsc::channel(16);
    let (_demand, demand) = watch::channel(BandwidthDemand { presentation: false, minimum_bps: 0, desired: Bitrate::ZERO });
    let (transport, bandwidth) = runtime.add(
        Uuid::new_v4(), None, events, Arc::default(),
        Arc::new(AtomicU8::new(PeerState::New as u8)), demand, Arc::default(), &[],
    ).await?;
    transport.call(move |engine| {
        engine.report_connection(PeerState::Connected);
        let now = Instant::now();
        let output_id = Uuid::new_v4();
        let mid = Mid::from("v");
        let (feedback, _) = mpsc::channel(1);
        engine.outputs.insert(output_id, Outgoing {
            carrier_supply: false,
            picture: None,
            since: now,
            codec: RtpCodec::h264([0x42, 0xe0, 0x1f]),
            kind: MediaKind::Video,
            stream: "fixture".into(),
            rids: vec!["lo".into(), "hi".into()],
            mid: Some(mid),
            retired: false,
            reusable: false,
            feedback,
            seq: HashMap::new(),
            video_outputs: HashMap::new(),
            writable: Arc::default(),
            waiting: HashSet::new(),
        });
        let sample = |time, bytes, port, feedback_rtt| RtcEvent::PeerStats(PeerStats {
            timestamp: now + Duration::from_millis(time),
            peer_bytes_rx: 0,
            peer_bytes_tx: bytes * 10,
            bytes_rx: 0,
            bytes_tx: bytes,
            bwe_tx: Some(Bitrate::bps(6_000_000)),
            egress_loss_fraction: None,
            ingress_loss_fraction: None,
            rtt: feedback_rtt,
            selected_candidate_pair: Some(CandidatePairStats {
                protocol: Protocol::Udp,
                local: CandidateStats { addr: ([127, 0, 0, 1], 30000).into() },
                remote: CandidateStats { addr: ([127, 0, 0, 1], port).into() },
                current_round_trip_time: Some(Duration::from_micros(12_500)),
                total_round_trip_time: Duration::from_micros(12_500),
                responses_received: 1,
            }),
        });
        let layer = |rid, time, bytes, packets| RtcEvent::MediaEgressStats(MediaEgressStats {
            mid,
            rid: Some(Rid::from(rid)),
            bytes,
            packets,
            firs: 0,
            plis: 0,
            nacks: 0,
            rtt: None,
            loss: None,
            timestamp: now + Duration::from_millis(time),
            remote: None,
        });
        let window = |engine: &Engine, rid: &'static str| {
            let metric = &engine.egress_stats[&(mid, Some(Rid::from(rid)))];
            engine.video_send_window(engine.outputs[&output_id].since, metric.rate)
        };
        engine.event(sample(0, 100, 30001, None));
        assert_eq!(engine.connection_metrics().rtt_ms, Some(12.5));
        engine.event(layer("lo", 0, 100, 1));
        engine.event(layer("hi", 0, 100, 1));
        assert!(window(engine, "hi").is_none());
        assert!(engine.sender_rates().path.available_bps.is_none());
        engine.event(sample(250, 600, 30001, None));
        assert_eq!(engine.sender_rates().path.sent_bps, Some(16_000));
        assert!(engine.sender_rates().path.available_bps.is_none());
        engine.event(layer("lo", 250, 150, 1));
        engine.event(layer("hi", 250, 150, 1));
        let startup = window(engine, "hi").unwrap();
        assert_eq!(startup.payload_bps, 1_600);
        assert!(!startup.connection_feedback_seen && startup.connection_available_bps.is_none());
        engine.event(RtcEvent::EgressBitrateEstimate(BweKind::Twcc {
            estimate: Bitrate::bps(2_000_000), can_probe: true,
        }));
        engine.event(sample(500, 1_100, 30001, Some(Duration::from_millis(50))));
        engine.event(layer("lo", 500, 200, 2));
        assert!(window(engine, "hi").is_none());
        let low = window(engine, "lo").unwrap();
        assert_eq!((low.from_elapsed_ms, low.through_elapsed_ms, low.payload_bps), (250, 500, 1_600));
        assert!(low.connection_feedback_seen);
        assert_eq!(low.connection_available_bps, Some(6_000_000));
        assert!(engine.sender_rates().outputs.is_empty());
        engine.event(layer("hi", 500, 300, 3));
        assert_eq!(window(engine, "hi").unwrap().payload_bps, 4_800);
        assert_eq!(*bandwidth.borrow(), Estimate::Feedback(2_000_000.0));
        let measured = engine.sender_rates();
        assert_eq!(measured.path.available_bps, Some(6_000_000));
        assert_eq!(measured.path_since, now);
        assert_eq!(measured.window.map(|window| window.from), Some(now + Duration::from_millis(250)));
        assert_eq!(measured.path.sent_bps, Some(16_000));
        assert_eq!(measured.outputs[&output_id], 6_400);
        // Identical current SDK estimate, a new physical window, no estimate-change event.
        engine.event(sample(750, 1_600, 30001, None));
        engine.event(layer("lo", 750, 250, 3));
        engine.event(layer("hi", 750, 350, 4));
        assert_eq!(engine.sender_rates().path.available_bps, Some(6_000_000));
        assert_eq!(engine.sender_rates().outputs[&output_id], 3_200);
        engine.event(sample(875, 1_600, 30001, None));
        engine.event(layer("lo", 875, 250, 3));
        engine.event(layer("hi", 875, 350, 4));
        let idle = engine.sender_rates();
        assert_eq!(idle.path.sent_bps, Some(0));
        assert_eq!(idle.outputs.get(&output_id), Some(&0));
        assert!(idle.observed_video.contains(&output_id));
        assert_eq!(window(engine, "hi").unwrap().payload_bps, 0);
        engine.outputs.get_mut(&output_id).unwrap().since = now + Duration::from_millis(875);
        assert!(window(engine, "hi").is_none());
        assert!(engine.sender_rates().outputs.is_empty());
        assert!(engine.sender_rates().observed_video.is_empty());
        engine.event(RtcEvent::EgressBitrateEstimate(BweKind::Twcc {
            estimate: Bitrate::bps(2_000_000), can_probe: false,
        }));
        assert_eq!(engine.sender_rates().path.available_bps, Some(6_000_000));
        engine.event(sample(1000, 2_100, 30002, None));
        engine.event(layer("hi", 1000, 400, 5));
        assert!(window(engine, "hi").is_none());
        assert_eq!(engine.sender_rates().path_since, now + Duration::from_secs(1));
        assert!(engine.sender_rates().path.available_bps.is_none());
        assert!(engine.sender_rates().path.sent_bps.is_none());
        engine.event(sample(1500, 2_900, 30002, None));
        assert_eq!(engine.sender_rates().path.sent_bps, Some(12_800));
        assert!(engine.sender_rates().outputs.is_empty());
        engine.peer_stats.as_mut().unwrap().rtt = Some(Duration::from_micros(7_500));
        assert_eq!(engine.connection_metrics().rtt_ms, Some(7.5));
        Ok(())
    }).await
}

#[tokio::test]
async fn stopped_receive_sections_retire_their_sdk_streams_and_late_packets() -> Result<()> {
    use crate::peer::tests::support::{endpoint, send_rid, video_payloads};
    use rtc_rtp::codec::h264::H264Packet;
    use rtc_rtp::packetizer::Depacketizer;
    use str0m::rtp::{rtcp::Rtcp, RawPacket};

    fn stop_sdp_sections(sdp: &str, stop_mids: &[String]) -> String {
        let mut sections: Vec<String> = sdp.split("\r\nm=").map(str::to_owned).collect();
        sections[0] = sections[0]
            .lines()
            .map(|line| {
                if let Some(rest) = line.strip_prefix("a=group:BUNDLE ") {
                    let kept: Vec<_> = rest
                        .split_whitespace()
                        .filter(|mid| !stop_mids.iter().any(|s| s == mid))
                        .collect();
                    format!("a=group:BUNDLE {}", kept.join(" "))
                } else {
                    line.to_owned()
                }
            })
            .collect::<Vec<_>>()
            .join("\r\n");
        for section in &mut sections[1..] {
            let mid = section
                .lines()
                .find_map(|line| line.strip_prefix("a=mid:"))
                .unwrap_or("");
            if stop_mids.iter().any(|s| s == mid) {
                let mut lines: Vec<String> = section.lines().map(str::to_owned).collect();
                let mut parts = lines[0].splitn(3, ' ');
                let kind = parts.next().unwrap_or("");
                let _port = parts.next();
                let tail = parts.next().unwrap_or("");
                lines[0] = format!("{kind} 0 {tail}");
                for line in &mut lines[1..] {
                    if matches!(line.as_str(), "a=sendonly" | "a=recvonly" | "a=sendrecv") {
                        *line = "a=inactive".to_owned();
                    }
                }
                *section = lines.join("\r\n");
            }
        }
        format!("{}\r\n", sections.join("\r\nm="))
    }

    let sender_runtime = Runtime::ipv4_loopback();
    let (observe_raw, mut raw_packets) = mpsc::channel(512);
    let (observe_rtp, mut received_rtp) = mpsc::channel(512);
    let mut receiver_runtime = Runtime::ipv4_loopback();
    receiver_runtime.test_raw_packets = Some(observe_raw);
    receiver_runtime.test_received_rtp = Some(observe_rtp);
    let (sender, mut sender_events) = endpoint(&sender_runtime, Uuid::new_v4()).await?;
    let (receiver, mut receiver_events) = endpoint(&receiver_runtime, Uuid::new_v4()).await?;
    let result = async {
        let codec = RtpCodec::h264([0x42, 0xe0, 0x1f]);
        let audio = Uuid::new_v4();
        let video = Uuid::new_v4();
        let held = Uuid::new_v4();
        let held_flow = Uuid::new_v4();
        let _audio = sender
            .add_output(audio, crate::peer::codec(), MediaKind::Audio, "share".into(), vec![])
            .await?;
        let (_, video_writable, _) = sender
            .add_output(
                video,
                codec.clone(),
                MediaKind::Video,
                "share".into(),
                vec!["q".into(), "h".into()],
            )
            .await?;
        let (_, held_writable, _) = sender
            .add_output(
                held,
                codec.clone(),
                MediaKind::Video,
                "held-floor".into(),
                vec![String::new()],
            )
            .await?;
        let bindings = HashMap::from([("held-floor".into(), (held_flow, DeclaredFamily::Floor))]);
        let offer = sender.offer().await?.context("missing initial offer")?;
        let offer_sdp = offer.sdp.unwrap();
        let answer = receiver
            .accept_flows(offer.kind, offer_sdp.clone(), bindings.clone())
            .await?.answer
            .context("missing initial answer")?;
        sender.accept(answer.kind, answer.sdp.unwrap()).await?;

        // Wait for ICE/DTLS establishment so real UDP RTP packets can cross loopback.
        for events in [&mut sender_events, &mut receiver_events] {
            tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(event) = events.recv().await {
                    if matches!(event, Event::State(_, PeerState::Connected)) {
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                anyhow::bail!("transport closed before connecting")
            })
            .await
            .context("timeout waiting for ICE/DTLS connect")??;
        }

        let make_frame = |frame: u32, keyframe: bool, seq_base: u16, ts: u32| -> Result<Vec<rtp::Packet>> {
            let payloads = video_payloads(&codec, frame, keyframe)?;
            let last = payloads.len().saturating_sub(1);
            Ok(payloads
                .into_iter()
                .enumerate()
                .map(|(idx, payload)| rtp::Packet {
                    header: rtp::header::Header {
                        version: 2,
                        marker: idx == last,
                        sequence_number: seq_base.wrapping_add(idx as u16),
                        timestamp: ts,
                        ..Default::default()
                    },
                    payload,
                })
                .collect())
        };

        // Send one real frame on both simulcast layers and the floor section so str0m
        // discovers their SSRCs dynamically.
        for rid in ["q", "h"] {
            send_rid(&sender, video, rid.into(), &codec, make_frame(1, true, 1, 9000)?, Instant::now(), &video_writable).await?;
        }
        send_rid(&sender, held, String::new(), &codec, make_frame(1, true, 1, 9000)?, Instant::now(), &held_writable).await?;

        let (audio_mid, video_mid, held_mid, held_track) = receiver
            .call(|e| {
                let audio_mid = e
                    .remote_media
                    .keys()
                    .copied()
                    .find(|mid| e.rtc.media(*mid).is_some_and(|m| m.kind() == MediaKind::Audio))
                    .context("missing audio mid")?;
                let video_mid = e
                    .remote_media
                    .iter()
                    .find(|(mid, remote)| {
                        remote.stream == "share"
                            && remote.flow_id.is_none()
                            && e.rtc.media(**mid).is_some_and(|m| m.kind() == MediaKind::Video)
                    })
                    .map(|(mid, _)| *mid)
                    .context("missing video mid")?;
                let (held_mid, held_track) = e
                    .remote_media
                    .iter()
                    .find(|(_, remote)| remote.stream == "held-floor")
                    .map(|(mid, remote)| (*mid, remote.id.clone()))
                    .context("missing held mid")?;
                Ok((audio_mid, video_mid, held_mid, held_track))
            })
            .await?;

        let old_video_track = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = receiver_events.recv().await {
                if let Event::Track(_, track) = event {
                    if track.stream == "share" && track.kind == MediaKind::Video {
                        return Ok::<_, anyhow::Error>(track);
                    }
                }
            }
            anyhow::bail!("missing initial video track")
        })
        .await
        .context("timeout waiting for initial video track")??;

        let (video_q_ssrc, video_h_ssrc, held_ssrc) = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let found = receiver
                    .call(move |e| {
                        let mut direct = e.rtc.direct_api();
                        let q = direct.stream_rx_by_mid(video_mid, Some(Rid::from("q"))).map(|s| s.ssrc());
                        let h = direct.stream_rx_by_mid(video_mid, Some(Rid::from("h"))).map(|s| s.ssrc());
                        let floor = direct.stream_rx_by_mid(held_mid, None).map(|s| s.ssrc());
                        Ok(q.zip(h).zip(floor).map(|((q, h), floor)| (q, h, floor)))
                    })
                    .await?;
                if let Some(ssrcs) = found {
                    return Ok::<_, anyhow::Error>(ssrcs);
                }
                let _ = raw_packets.recv().await;
            }
        })
        .await
        .context("timeout waiting for initial SSRCs")??;
        let audio_ssrc = receiver
            .call(move |e| {
                e.rtc
                    .direct_api()
                    .stream_rx_by_mid(audio_mid, None)
                    .map(|s| s.ssrc())
                    .context("missing audio StreamRx")
            })
            .await?;

        // Hold the floor section (Inactive, not stopped) so we verify it is preserved.
        receiver.set_floor_receiving(HashSet::from([(held_mid, held_track)])).await?;
        let hold_offer = receiver.offer().await?.context("missing hold offer")?;
        let hold_answer = sender
            .accept(hold_offer.kind, hold_offer.sdp.unwrap())
            .await?
            .context("missing hold answer")?;
        receiver.accept_flows(hold_answer.kind, hold_answer.sdp.unwrap(), bindings.clone()).await?;
        assert!(
            receiver.call(move |e| Ok(e.rtc.direct_api().stream_rx(&held_ssrc).is_some())).await?,
            "temporarily held floor SSRC must remain registered for resume"
        );

        // Emulate a browser stopping audio + simulcast video (port=0 and excluded from BUNDLE) on receiver
        // BEFORE sender retires them, so we can deliver a real late in-flight UDP packet on video_mid.
        let stop_mids = [audio_mid.to_string(), video_mid.to_string()];
        let stopped_sdp = stop_sdp_sections(&offer_sdp, &stop_mids);
        let _ = receiver.accept_flows("offer".into(), stopped_sdp, bindings.clone()).await?;
        let stopped_ssrcs = [audio_ssrc, video_q_ssrc, video_h_ssrc];

        receiver
            .call(move |e| {
                let mut direct = e.rtc.direct_api();
                assert!(direct.stream_rx(&audio_ssrc).is_none(), "stopped audio SSRC must be removed");
                assert!(direct.stream_rx(&video_q_ssrc).is_none(), "stopped q SSRC must be removed");
                assert!(direct.stream_rx(&video_h_ssrc).is_none(), "stopped h SSRC must be removed");
                assert!(direct.stream_rx(&held_ssrc).is_some(), "held floor SSRC must stay registered");
                Ok(())
            })
            .await?;
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = old_video_track.poll().await {
                if matches!(event, TrackEvent::End) {
                    return Ok::<_, anyhow::Error>(());
                }
            }
            anyhow::bail!("old video track did not end when stopped")
        })
        .await
        .context("timeout waiting for old video track end")??;

        // Drain pre-stop raw/UDP observations, then deliver a real late in-flight UDP packet carrying
        // mid/rid header extensions on stopped video_mid and wait for receiver's UDP input path to
        // actually feed that exact (ssrc, timestamp) datagram into str0m before asserting non-revival.
        while raw_packets.try_recv().is_ok() {}
        while received_rtp.try_recv().is_ok() {}
        let late_ts = 12_000;
        let late_payload = make_frame(2, false, 10, late_ts)?
            .into_iter()
            .next()
            .context("missing late frame packet")?
            .payload;
        sender
            .call(move |e| {
                let pt = e
                    .rtc
                    .media(video_mid)
                    .context("missing sender video media")?
                    .send_payload_params()
                    .find(|p| p.spec().codec == str0m::format::Codec::H264)
                    .context("missing sender H264 pt")?
                    .pt();
                let mut ext = str0m::rtp::ExtensionValues::default();
                ext.mid = Some(video_mid);
                ext.rid = Some(Rid::from("h"));
                let mut direct = e.rtc.direct_api();
                let stream = direct
                    .stream_tx_by_mid(video_mid, Some(Rid::from("h")))
                    .context("missing sender video h stream")?;
                stream.write_rtp(
                    RtpWrite::new(pt, 20u64.into(), late_ts, Instant::now(), late_payload.as_ref())
                        .marker(true)
                        .ext_vals(ext),
                );
                Ok(())
            })
            .await?;
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some((ssrc, ts)) = received_rtp.recv().await {
                if ssrc == *video_h_ssrc && ts == late_ts {
                    return Ok::<_, anyhow::Error>(());
                }
            }
            anyhow::bail!("late UDP packet never reached receiver")
        })
        .await
        .context("timeout waiting for late UDP packet")??;
        while let Ok(packet) = raw_packets.try_recv() {
            if let RawPacket::RtcpTx(Rtcp::Twcc(twcc)) = packet {
                assert!(
                    !stopped_ssrcs.contains(&twcc.ssrc),
                    "post-stop TWCC referenced stopped SSRC {:?}",
                    twcc.ssrc
                );
            }
        }
        // Command::Call runs after the engine pump finishes processing RtcEvent::RtpPacket for the late packet.
        receiver
            .call(move |e| {
                let mut direct = e.rtc.direct_api();
                assert!(
                    direct.stream_rx(&video_h_ssrc).is_none(),
                    "late UDP packet must not resurrect stopped StreamRx in str0m"
                );
                Ok(())
            })
            .await?;

        // Open a new live simulcast subscription while audio_mid and video_mid stay stopped.
        let next_video = Uuid::new_v4();
        let (_, next_writable, _) = sender
            .add_output(
                next_video,
                codec.clone(),
                MediaKind::Video,
                "share-next".into(),
                vec!["q".into(), "h".into()],
            )
            .await?;
        let next_offer = sender.offer().await?.context("missing next video offer")?;
        let next_offer_sdp = stop_sdp_sections(next_offer.sdp.as_deref().unwrap(), &stop_mids);
        let next_answer = receiver
            .accept_flows(next_offer.kind, next_offer_sdp, bindings)
            .await?.answer
            .context("missing next video answer")?;
        sender.accept(next_answer.kind, next_answer.sdp.unwrap()).await?;

        let next_mid = receiver
            .call(|e| {
                e.remote_media
                    .iter()
                    .find(|(_, remote)| remote.stream == "share-next")
                    .map(|(mid, _)| *mid)
                    .context("missing next video mid")
            })
            .await?;

        // Send a keyframe + delta frame on the new subscription and verify continuous H.264 AU reception.
        for rid in ["q", "h"] {
            send_rid(
                &sender,
                next_video,
                rid.into(),
                &codec,
                make_frame(10, true, 1, 21_000)?,
                Instant::now(),
                &next_writable,
            )
            .await?;
            send_rid(
                &sender,
                next_video,
                rid.into(),
                &codec,
                make_frame(11, false, 10, 24_000)?,
                Instant::now(),
                &next_writable,
            )
            .await?;
        }

        let next_track = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = receiver_events.recv().await {
                if let Event::Track(_, track) = event {
                    assert_ne!(
                        track.stream, "share",
                        "stopped section must not open a replacement track"
                    );
                    if track.stream == "share-next" {
                        return Ok::<_, anyhow::Error>(track);
                    }
                }
            }
            anyhow::bail!("missing next subscription track")
        })
        .await
        .context("timeout waiting for next subscription track")??;

        let (next_q_ssrc, next_h_ssrc) = tokio::time::timeout(Duration::from_secs(5), async {
            let mut depacketizers: HashMap<u32, H264Packet> = HashMap::new();
            let mut decoded_markers: HashSet<(u32, u32)> = HashSet::new();
            while let Some(event) = next_track.poll().await {
                match event {
                    TrackEvent::Rtp(pkt, ..) => {
                        let au = depacketizers
                            .entry(pkt.header.ssrc)
                            .or_default()
                            .depacketize(&pkt.payload)?;
                        if pkt.header.marker && au.len() >= 4 {
                            let marker = u32::from_be_bytes(au[au.len() - 4..].try_into().unwrap());
                            decoded_markers.insert((pkt.header.ssrc, marker));
                        }
                        if decoded_markers.iter().any(|(_, m)| *m == 10)
                            && decoded_markers.iter().any(|(_, m)| *m == 11)
                        {
                            let ssrcs = receiver
                                .call(move |e| {
                                    let mut direct = e.rtc.direct_api();
                                    let q = direct.stream_rx_by_mid(next_mid, Some(Rid::from("q"))).map(|s| s.ssrc());
                                    let h = direct.stream_rx_by_mid(next_mid, Some(Rid::from("h"))).map(|s| s.ssrc());
                                    Ok(q.zip(h))
                                })
                                .await?;
                            if let Some(pair) = ssrcs {
                                return Ok::<_, anyhow::Error>(pair);
                            }
                        }
                    }
                    TrackEvent::End => anyhow::bail!("new subscription ended unexpectedly"),
                    _ => {}
                }
            }
            anyhow::bail!("new subscription stopped before decoding follow-up frames")
        })
        .await
        .context("timeout waiting for next subscription frames")??;

        // Verify actual outgoing TWCC RTCP packets never reference any stopped SSRC and only
        // reference live registered SSRCs.
        let live_ssrcs = [next_q_ssrc, next_h_ssrc, held_ssrc];
        let mut frame = 12u32;
        let mut twcc_checked = 0usize;
        let mut tick = tokio::time::interval(Duration::from_millis(25));
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut seen_next_rtp = false;
            loop {
                tokio::select! {
                    packet = raw_packets.recv() => {
                        let Some(packet) = packet else {
                            anyhow::bail!("raw packet observer closed before TWCC arrived");
                        };
                        match packet {
                            RawPacket::RtpRx(header, _) if header.ssrc == next_q_ssrc || header.ssrc == next_h_ssrc => {
                                seen_next_rtp = true;
                            }
                            RawPacket::RtcpTx(Rtcp::Twcc(twcc)) => {
                                assert!(
                                    !stopped_ssrcs.contains(&twcc.ssrc),
                                    "TWCC referenced stopped SSRC {:?}",
                                    twcc.ssrc
                                );
                                assert!(
                                    live_ssrcs.contains(&twcc.ssrc),
                                    "TWCC referenced unexpected SSRC {:?}, expected one of {:?}",
                                    twcc.ssrc,
                                    live_ssrcs
                                );
                                if seen_next_rtp {
                                    twcc_checked += 1;
                                    if twcc_checked >= 2 {
                                        return Ok::<_, anyhow::Error>(());
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    _ = tick.tick() => {
                        let ts = 24_000 + (frame - 11) * 3_000;
                        send_rid(
                            &sender,
                            next_video,
                            "h".into(),
                            &codec,
                            make_frame(frame, false, (frame as u16) * 4, ts)?,
                            Instant::now(),
                            &next_writable,
                        ).await?;
                        frame += 1;
                    }
                }
            }
        })
        .await
        .context("timeout waiting for post-stop TWCC")??;

        receiver
            .call(move |e| {
                let mut direct = e.rtc.direct_api();
                for ssrc in stopped_ssrcs {
                    assert!(
                        direct.stream_rx(&ssrc).is_none(),
                        "stopped SSRC {:?} must stay absent after new subscription and TWCC",
                        ssrc
                    );
                }
                Ok(())
            })
            .await?;
        Ok(())
    }
    .await;
    sender.close().await?;
    receiver.close().await?;
    sender_runtime.close().await;
    receiver_runtime.close().await;
    result
}


impl Track {
    pub(in crate::peer) fn fixture_av1_carrier(
        transport: Transport,
        flow: Uuid,
        mid: Mid,
        stream: String,
        sender: SourceClockReport,
        at: Instant,
    ) -> (Self, mpsc::Sender<TrackEvent>) {
        let (tx, rx) = mpsc::channel(8);
        let codec = RtpCodecParameters {
            rtp_codec: RtpCodec {
                mime_type: "video/AV1".into(),
                clock_rate: 90_000,
                sdp_fmtp_line: "profile=0;level-idx=31;tier=1".into(),
                ..Default::default()
            },
            payload_type: 45,
        };
        (Self {
            transport, flow_id: Some(flow), carrier_family: Some(CarrierFamily::Av1),
            mid, id: stream.clone(), stream, kind: MediaKind::Video, rids: vec![],
            first_ssrc: sender.ssrc, first_codec: codec,
            packets: Arc::new(tokio::sync::Mutex::new(rx)),
            encodings: Default::default(),
            reports: Arc::new(Mutex::new(HashMap::from([(sender.ssrc, (sender, at))]))),
        }, tx)
    }
}
