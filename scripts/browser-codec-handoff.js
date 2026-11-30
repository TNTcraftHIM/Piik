const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(read, description) {
    const deadline = performance.now() + 12000;
    do {
        const value = await read();
        if (value) return value;
        await delay(50);
    } while (performance.now() < deadline);
    throw Error('Timed out waiting for ' + description);
}

export function createHandoff(mode) {
    const frames = new Map(), trace = [];
    const listeners = new AbortController();
    const url = URL.createObjectURL(new Blob([`
        self.onrtctransform = ({transformer}) => transformer.readable.pipeThrough(new TransformStream({
            transform(frame, controller) {
                const meta = frame.getMetadata();
                self.postMessage({role: transformer.options.role, ts: meta.rtpTimestamp,
                    pt: meta.payloadType, ssrc: meta.synchronizationSource, type: frame.type});
                controller.enqueue(frame);
            }
        })).pipeTo(transformer.writable);
    `], {type: 'text/javascript'}));
    const worker = new Worker(url);
    worker.onmessage = ({data}) => frames.set(data.role + '/' + data.ts, data);
    for (const name of ['polled', 'fallback', 'copy', 'written']) {
        window.addEventListener('pool-fixture-' + name, event => {
            trace.push({event: name, at: performance.now(), ...event.detail});
        }, {signal: listeners.signal});
    }
    return {
        attach(role, receiver) {
            receiver.transform = new RTCRtpScriptTransform(worker, {role});
        },
        async run(pool, edges, monitors) {
            const edge = edges.find(e => e.role === 'A');
            const member = () => [...pool.members].find(m => m.sender === edge.sender);
            const memberBefore = member(), producerBefore = memberBefore.current.producer;
            const producerStats = await producerBefore.report();
            const producerCodecs = [...producerStats.values()].filter(s => s.type === 'codec')
                .map(s => ({pt: s.payloadType, mime: s.mimeType}));
            const snapshot = async () => Promise.all(edges.map(async e => {
                const stats = await e.receive.getStats();
                const streams = [...stats.values()].filter(s => s.type === 'inbound-rtp' && s.kind === 'video')
                    .map(s => ({ssrc: s.ssrc, pt: stats.get(s.codecId)?.payloadType,
                        mime: stats.get(s.codecId)?.mimeType, decoded: s.framesDecoded, freezes: s.freezeCount}));
                const observed = monitors.find(m => m.role === e.role).samples.filter(f => f.width > 16 && f.age != null);
                const negotiated = e.sender.getParameters().codecs;
                const matches = observed.flatMap(f => {
                    const encoded = frames.get(e.role + '/' + f.ts);
                    const mime = encoded && negotiated.find(c => c.payloadType === encoded.pt)?.mimeType;
                    return mime && streams.some(s => s.ssrc === encoded.ssrc)
                        ? [{at: f.at, id: f.id, width: f.width, height: f.height, mime, ...encoded}] : [];
                });
                const m = [...pool.members].find(m => m.sender === e.sender);
                return {role: e.role, streams, matches, group: m?.current?.producer.id,
                    raw: m?.encoded.raw, disabled: m?.disabled, receiverTrack: e.received.getVideoTracks()[0].id,
                    senderTrack: e.sender.track?.id, groups: pool.groups.size};
            }));
            const before = await waitFor(async () => {
                const rows = await snapshot();
                return rows.every(r => r.group && r.matches.length && r.streams.some(s =>
                    s.mime?.toLowerCase() === (r.role === 'A' ? 'video/h264' : 'video/av1'))) && rows;
            }, 'initial pooled presentation');
            if (mode === 'order') await new Promise(resolve =>
                window.addEventListener('pool-fixture-polled', resolve, {once:true}));
            const params = edge.sender.getParameters();
            const codecs = params.codecs.map(c=>({pt:c.payloadType,mime:c.mimeType}));
            const av1 = params.codecs.find(c => c.mimeType.toLowerCase() === 'video/av1');
            if (!av1) throw Error('Missing negotiated AV1 codec');
            const requested = performance.now();
            params.encodings[0].codec = av1;
            await edge.sender.setParameters(params);
            const accepted = performance.now();
            const ordinary = await waitFor(async () => {
                const rows = await snapshot(), a = rows.find(r => r.role === 'A');
                return a.disabled && a.raw === true && a.matches.some(f => f.pt === av1.payloadType && f.at >= accepted)
                    && producerBefore.disposed && rows;
            }, 'ordinary AV1 presentation and prior producer retirement');
            let shared;
            if (mode === 'reentry') {
                const original = ordinary.find(r=>r.role === 'B').group;
                const owner = edge.peer.sending.get(edge.role);
                const binding = owner.senders.find(b=>b.sender === edge.sender);
                const prior = binding.pooled;
                binding.pooled = undefined;
                prior.dispose();
                edge.peer.attachPool(edge.role, owner, binding);
                shared = await waitFor(async () => {
                    const rows = await snapshot();
                    return rows.every(r=>r.group === original && !r.disabled) && pool.groups.size === 1 && rows;
                }, 'original sibling group shared by both members');
            }
            const start = performance.now();
            const final = await waitFor(async () => {
                const rows = await snapshot();
                return rows.every(r => r.matches.filter(f=>f.at > start && f.mime.toLowerCase() === 'video/av1').length >= 10) && rows;
            }, 'ten fresh presentations on each receiver');
            return {mode, before, requested, accepted, ordinary, shared, final, codecs, producerCodecs,
                oldProducer: producerBefore.id, oldProducerRetired: producerBefore.disposed,
                trace, browser:navigator.userAgent};
        },
        dispose() { listeners.abort(); worker.terminate(); URL.revokeObjectURL(url); }
    };
}
