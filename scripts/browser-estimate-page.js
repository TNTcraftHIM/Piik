// The page of browser-estimate-probe.ts. Each of `copies` sender connections carries one copy of one canvas
// picture to its own receiver connection in this page, as a source page does for its direct receivers. There
// are no ICE servers. Once a second every pair reports its controller's available outgoing bitrate beside what
// the pair sent and what its receiver got. At `askAt` seconds one sender's maximum rises by `askKbps`, which is
// a page's way to make its controller look further, and at `askEnd` it is put back.
window.estimateProbe = async options => {
    const { copies, copyKbps, seconds, askAt = null, askEnd = null, askPair = 0, askKbps = 0,
        mime = 'video/vp8', hint = '', rects = 40 } = options;
    const canvas = document.createElement('canvas');
    canvas.width = 1280; canvas.height = 720;
    const context = canvas.getContext('2d');
    let frame = 0;
    const timer = setInterval(() => {
        frame += 1;
        for (let i = 0; i < rects; i += 1) {
            context.fillStyle = `hsl(${(frame * 7 + i * 37) % 360} 70% ${30 + (i * 13 + frame) % 40}%)`;
            context.fillRect((i * 97 + frame * 11) % 1280, (i * 53 + frame * 5) % 720, 220, 140);
        }
        context.fillStyle = '#fff'; context.font = '64px sans-serif';
        context.fillText(`frame ${frame}`, 60, 120);
    }, 1000 / 30);
    const origin = canvas.captureStream(30).getVideoTracks()[0];
    const capabilities = RTCRtpSender.getCapabilities('video').codecs;
    const wanted = [
        ...capabilities.filter(codec => codec.mimeType.toLowerCase() === mime
            && (mime !== 'video/h264' || /packetization-mode=1/.test(codec.sdpFmtpLine ?? ''))),
        ...capabilities.filter(codec => /rtx/i.test(codec.mimeType)),
    ];
    const pairs = [], report = { options, pairs: [] };
    try {
        for (let index = 0; index < copies; index += 1) {
            const a = new RTCPeerConnection({ iceServers: [] }), b = new RTCPeerConnection({ iceServers: [] });
            a.onicecandidate = event => { if (event.candidate) void b.addIceCandidate(event.candidate); };
            b.onicecandidate = event => { if (event.candidate) void a.addIceCandidate(event.candidate); };
            b.ontrack = event => {
                const sink = document.createElement('video');
                sink.muted = true; sink.autoplay = true; sink.width = 320;
                document.body.append(sink);
                sink.srcObject = new MediaStream([event.track]);
                void sink.play().catch(() => {});
            };
            a.createDataChannel('room');
            const track = origin.clone();
            track.contentHint = hint;
            const transceiver = a.addTransceiver(track,
                { direction: 'sendonly', sendEncodings: [{ maxBitrate: copyKbps * 1000 }] });
            transceiver.setCodecPreferences(wanted);
            const offer = await a.createOffer();
            await a.setLocalDescription(offer); await b.setRemoteDescription(offer);
            const answer = await b.createAnswer();
            await b.setLocalDescription(answer); await a.setRemoteDescription(answer);
            pairs.push({ a, b, track, sender: transceiver.sender, last: null, route: null, freezes: 0, lost: 0,
                rows: { available: [], media: [], payload: [], transport: [], target: [], received: [], fps: [], limited: [] } });
        }
        for (let second = 1; second <= seconds; second += 1) {
            await new Promise(done => setTimeout(done, 1000));
            if (second === askAt || second === askEnd) {
                const sender = pairs[askPair].sender, parameters = sender.getParameters();
                parameters.encodings[0].maxBitrate = (copyKbps + (second === askAt ? askKbps : 0)) * 1000;
                await sender.setParameters(parameters);
            }
            for (const pair of pairs) {
                const sent = await pair.a.getStats(), got = await pair.b.getStats();
                let selected = null, media = 0, payload = 0, target = 0, fps = null, limited = null, received = 0;
                for (const value of sent.values()) {
                    if (value.type === 'transport' && value.selectedCandidatePairId) selected = value.selectedCandidatePairId;
                    if (value.type === 'outbound-rtp' && value.kind === 'video') {
                        media += value.bytesSent + (value.headerBytesSent ?? 0); payload += value.bytesSent;
                        target += value.targetBitrate ?? 0; fps = value.framesPerSecond ?? null;
                        limited = value.qualityLimitationReason ?? null;
                    }
                }
                for (const value of got.values()) if (value.type === 'inbound-rtp' && value.kind === 'video') {
                    received += value.bytesReceived; pair.freezes = value.freezeCount ?? 0; pair.lost = value.packetsLost ?? 0;
                }
                const link = selected ? sent.get(selected) ?? null : null;
                if (link && !pair.route) {
                    const local = sent.get(link.localCandidateId), remote = sent.get(link.remoteCandidateId);
                    pair.route = `${local?.candidateType}/${local?.protocol} to ${remote?.candidateType}/${remote?.protocol}`;
                }
                const now = performance.now(), last = pair.last;
                const kbps = (value, old) => Math.round((value - old) * 8 / (now - last.now));
                const rows = pair.rows;
                rows.available.push(link?.availableOutgoingBitrate === undefined ? null : Math.round(link.availableOutgoingBitrate / 1000));
                rows.media.push(last ? kbps(media, last.media) : null);
                rows.payload.push(last ? kbps(payload, last.payload) : null);
                rows.transport.push(last && link ? kbps(link.bytesSent, last.transport) : null);
                rows.received.push(last ? kbps(received, last.received) : null);
                rows.target.push(Math.round(target / 1000));
                rows.fps.push(fps === null ? null : Math.round(fps));
                rows.limited.push(limited === 'none' ? '-' : limited === 'bandwidth' ? 'b' : limited === 'cpu' ? 'c' : '?');
                pair.last = { now, media, payload, transport: link?.bytesSent ?? 0, received };
            }
        }
        for (const pair of pairs) report.pairs.push(
            { route: pair.route, freezes: pair.freezes, lost: pair.lost, ...pair.rows, limited: pair.rows.limited.join('') });
    } catch (error) { report.error = String(error); }
    clearInterval(timer); origin.stop();
    for (const pair of pairs) { pair.track.stop(); pair.a.close(); pair.b.close(); }
    for (const sink of document.querySelectorAll('video')) sink.remove();
    return report;
};
