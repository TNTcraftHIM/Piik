// Shared owned-canvas/audio fixture for normal and kernel-NAT Browser acceptance.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

export function describeError(error, seen = new WeakSet()) {
  if (!(error instanceof Error)) return String(error);
  if (seen.has(error)) return "[Circular error cause]";
  seen.add(error);
  return {
    name: error.name, message: error.message, stack: error.stack,
    cause: error.cause === undefined ? undefined : describeError(error.cause, seen),
  };
}

export function fixture(browser) {
async function evaluate(index, expression) {
  const script = `(async () => JSON.stringify(await (${expression})))()`;
  const data = await browser(index, "eval", "-b", Buffer.from(script).toString("base64"));
  return data.result === undefined ? undefined : JSON.parse(data.result);
}
async function until(label, sample, predicate, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await sample();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}

// The init script runs before the page modules. Bundle the client's patch
// implementation once so the wire trace sees each pair before signaling.
let patchScript;
function captureProbe(name) {
  patchScript ??= buildSync({
    entryPoints: [fileURLToPath(new URL("../../src/client/channel/state-patch.ts", import.meta.url))],
    bundle: true, format: "iife", globalName: "statePatch", write: false,
  }).outputFiles[0].text;
  return `(() => {
    ${patchScript}
    localStorage.setItem('piik:ui-lang', 'en');
    const peers = [], sockets = [], captures = [], contexts = [], protocol = [], channels = [], warnings = [], flowStates = [], audioSources = [], qualitySamples = [], restoredVideo = [], trackEvents = [], flowFailures = [], playbackEvents = [];
    const objectIds = new WeakMap();
    const objectId = value => {
      if (!value) return null;
      if (!objectIds.has(value)) objectIds.set(value, crypto.randomUUID());
      return objectIds.get(value);
    };
    const trackState = track => ({ id: track.id, objectId: objectId(track), kind: track.kind,
      readyState: track.readyState, enabled: track.enabled, muted: track.muted });
    const videoState = video => ({ flowId: video.dataset.flowId, selected: video.dataset.selected,
      readyState: video.readyState, streamId: video.srcObject?.id,
      tracks: video.srcObject?.getTracks().map(trackState),
      error: video.error && { code: video.error.code, message: video.error.message } });
    const recordPlayback = (video, event, error) => {
      playbackEvents.push({ time: Date.now(), event, ...videoState(video),
        failure: error && { name: error.name, code: error.code, message: error.message } });
      if (playbackEvents.length > 16) playbackEvents.shift();
    };
    document.addEventListener('error', event => {
      if (event.target instanceof HTMLVideoElement) recordPlayback(event.target, 'error', event.target.error);
    }, true);
    const nativePlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function(...args) {
      return nativePlay.apply(this, args).catch(error => {
        if (this instanceof HTMLVideoElement) recordPlayback(this, 'play-rejected', error);
        throw error;
      });
    };
    const observedStreams = new WeakSet();
    const recordTrack = (pc, event, track, streams, mid) => {
      trackEvents.push({ time: Date.now(), pcIndex: peers.indexOf(pc), event, mid, track: trackState(track), streamIds: streams.map(stream => stream.id) });
      if (trackEvents.length > 128) trackEvents.shift();
    };
    let qualityInstalled = false;
    let captureAudio = false, captureFramerate = 10;
    const conversationWS = Object.create(null);
    const warn = console.warn.bind(console);
    console.warn = (...args) => { warnings.push(args.map(value => String(value))); if (warnings.length > 20) warnings.shift(); warn(...args); };
    const blockedPeers = new Set(), pairPeers = new Map(), flowBindings = new Map(), flowStreams = new Map(), senders = [], channelOwners = new Map();
    const unreachablePeers = new Set();
    let videoStall = null;
    let retainedSource = null;
    let blockedOffers = 0;
    const voicePlayers = new Map();
    const record = (direction, event) => {
      const trace = window.__leaveTrace ??= [];
      if (direction === 'sent' && event.type === 'voice' && event.joined === false && event.requestId) {
        trace.push({now: performance.timeOrigin + performance.now(), type: 'leave-sent',
          requestId: event.requestId, roomId: event.roomId});
      }
      if (direction === 'received' && event.type === 'reply' && trace.some(entry => entry.type === 'leave-sent' && entry.requestId === event.requestId)) {
        trace.push({now: performance.timeOrigin + performance.now(), type: 'leave-reply',
          requestId: event.requestId, result: event.result?.type, code: event.result?.code});
      }
      const conversation = event.type === 'conversation' ? event.packet : undefined;
      const command = conversation?.command ?? event.input?.action?.command;
      const conversationRecord = conversation?.record ?? conversation?.notice;
      const recordType = conversationRecord?.type;
      const type = command?.type ?? (['confirmed', 'live_message'].includes(recordType) ? 'chat'
        : recordType === 'history_page' ? 'history'
        : (event.output?.reply?.result?.type ?? event.result?.type) === 'history' ? 'history' : event.type);
      const room = conversation?.roomId ?? command?.roomId ?? event.roomId;
      if (room && (type === 'chat' || type === 'history')) {
        const counts = conversationWS[room] ??= { sent: { chat: 0, history: 0 }, received: { chat: 0, history: 0 } };
        counts[direction][type]++;
      }
      for (const pair of event.state?.pairs ?? []) {
        if (!pairPeers.has(pair.id) && unreachablePeers.has(pair.peerId)) {
          // Let the session apply this projection before reporting its transport failure.
          setTimeout(() => {
            if (unreachablePeers.has(pair.peerId)) window.__channelGate?.session.media.peers.get(pair.id)?.transport.fail();
          }, 0);
        }
        pairPeers.set(pair.id, pair.peerId);
        for (const flow of [...pair.incoming, ...pair.outgoing]) flowBindings.set(flow.id, flow);
      }
      if (event.type === 'signal') for (const track of event.payload.tracks ?? []) flowStreams.set(track.flowId, track.streamId);
      if (direction === 'sent' && event.type === 'flow_state') {
        flowStates.push({ flowId: event.flowId, state: event.state, time: Date.now() });
        if (flowStates.length > 128) flowStates.shift();
        if (event.state === 'failed') {
          const peer = window.__channelGate?.session.media.peers.get(event.pairId);
          const input = peer?.inputs.get(event.flowId);
          flowFailures.push({ time: Date.now(), flowId: event.flowId, pairId: event.pairId,
            publicationId: flowBindings.get(event.flowId)?.publicationId,
            connectionState: peer?.transport.pc.connectionState,
            input: input && { streamId: input.stream.id, tracks: input.stream.getTracks().map(trackState),
              video: input.video && trackState(input.video), receiverTrack: input.receiver && trackState(input.receiver.track),
              receiverPresent: peer.transport.pc.getReceivers().includes(input.receiver),
              ready: input.ready, failed: input.failed, presentationReady: input.presentationReady },
            videos: [...document.querySelectorAll('video')].filter(video => video.dataset.flowId === event.flowId).map(videoState) });
          if (flowFailures.length > 16) flowFailures.shift();
        }
      }
      const flowId = event.flowId ?? event.input?.action?.flowId;
      protocol.push({ time: Date.now(), direction, type:event.type, room, request:conversation?.requestId ?? event.requestId,
        flowId, publicationId: event.publicationId ?? command?.publicationId ?? flowBindings.get(flowId)?.publicationId,
        helperSessionId: event.helperSessionId ?? command?.helperSessionId,
        now: event.input?.now, nextRouteDeadline: event.output?.projection?.nextRouteDeadline,
        flows: event.output?.projection?.flows.map(({ id, publicationId, sender, receiver, inputFlowId, selected }) =>
          ({ id, publicationId, sender, receiver, inputFlowId, selected })),
        action:event.input?.action?.type, revision:event.input?.revision ?? event.output?.revision,
        binding:event.bindingId ?? event.input?.bindingId ?? event.output?.bindingId,
        result:recordType ?? event.result?.type ?? event.output?.reply?.result?.type,
        historyCount: recordType === 'history_page' ? conversationRecord.messages.length : undefined,
        historyReactionCount: recordType === 'history_page' ? conversationRecord.messages.filter(message => message.reactions).length : undefined,
        code:event.code ?? event.result?.code ?? event.output?.reply?.result?.code,
        pairs: event.state?.pairs?.map(({ id, rooms, incoming, outgoing }) => ({ id, rooms: [...rooms],
          incoming: incoming.map(flow => flow.publicationId), outgoing: outgoing.map(flow => flow.publicationId) })),
        negotiation: event.type === 'signal' && (event.payload.description || event.payload.resync) ? {
          description: event.payload.description?.type, exchangeId: event.payload.exchangeId, resync: event.payload.resync,
          flows: event.payload.tracks?.map(track => track.flowId),
          withheld: blockedPeers.has(pairPeers.get(event.pairId)),
        } : undefined,
        pair:event.pairId, ready:event.ready, state: typeof event.state === 'string' ? event.state : event.input?.action?.state });
      if (protocol.length > 256) protocol.shift();
      return event;
    };
    const NativePC = window.RTCPeerConnection, NativeWS = window.WebSocket;
    const recordChannel = (pc, channel) => {
      channels.push(channel);
      const owned = channelOwners.get(pc) ?? []; owned.push(channel); channelOwners.set(pc, owned);
      return channel;
    };
    window.RTCPeerConnection = class extends NativePC {
      constructor(...args) {
        super(...args); peers.push(this); this.addEventListener('datachannel', event => recordChannel(this, event.channel));
        this.addEventListener('track', ({ track, streams, transceiver }) => {
          recordTrack(this, 'track', track, streams, transceiver.mid);
          track.addEventListener('ended', () => recordTrack(this, 'ended', track, streams, transceiver.mid), { once: true });
          for (const stream of streams) if (!observedStreams.has(stream)) {
            observedStreams.add(stream);
            stream.addEventListener('removetrack', event => recordTrack(this, 'removetrack', event.track, [stream],
              this.getTransceivers().find(value => value.receiver.track === event.track)?.mid ?? null));
          }
        });
      }
      createDataChannel(...args) { return recordChannel(this, super.createDataChannel(...args)); }
      addTransceiver(track, options) {
        const transceiver = super.addTransceiver(track, options);
        senders.push({ pc: this, sender: transceiver.sender, id: crypto.randomUUID(),
          streams: (options?.streams ?? []).map(stream => stream.id) });
        return transceiver;
      }
      addTrack(track, ...streams) {
        const sender = super.addTrack(track, ...streams);
        senders.push({ pc: this, sender, id: crypto.randomUUID(), streams: streams.map(stream => stream.id) });
        return sender;
      }
    };
    window.WebSocket = class extends NativeWS {
      constructor(...args) {
        super(...args);
        sockets.push(this);
        let base;
        this.addEventListener('message', message => {
          const event = JSON.parse(message.data);
          if (event.type === 'welcome') base = event.state;
          else if (event.type === 'state') base = undefined;
          else if (event.type === 'state_patch') {
            if (!base) throw new Error('Channel state patch without a base');
            base = statePatch.applyStatePatch(base, event.patch);
            event.state = base;
          }
          record('received', event);
          if (event.type === 'signal' && blockedPeers.has(pairPeers.get(event.pairId))) {
            if (event.payload?.description?.type === 'offer') blockedOffers++;
            message.stopImmediatePropagation();
          }
        });
      }
      send(data) { const event = record('sent', JSON.parse(data));
        if (event.type === 'signal' && blockedPeers.has(pairPeers.get(event.pairId))) return;
        const fault = videoStall;
        const binding = fault && event.type === 'signal' && event.payload?.description && pairPeers.get(event.pairId) === fault.peerId
          && event.payload.tracks?.find(track => flowBindings.get(track.flowId)?.publicationId === fault.publicationId
            && (!fault.candidateOnly || flowBindings.get(track.flowId)?.selected === false));
        if (binding) {
          if (!fault.pending) {
            const output = senders.find(output => output.pc.localDescription?.sdp === event.payload.description.sdp
              && output.streams.includes(binding.streamId) && output.sender.track?.kind === 'video');
            fault.pending = (async () => {
              if (!output || event.payload.description.type !== 'offer') throw new Error('Video stall requires its initial sender offer');
              const parameters = output.sender.getParameters();
              if (!parameters.encodings?.length) throw new Error('Video sender has no controllable encoding');
              // The product reapplies the publication's pause state after every answer.
              // Keep this one injected fault through those writes, without changing what
              // the browser reports or pausing the publication's other outputs.
              const sender = output.sender, set = sender.setParameters;
              sender.setParameters = function(next, ...options) {
                if (videoStall === fault) next = { ...next, encodings: next.encodings.map(e => ({ ...e, active: false })) };
                return set.call(this, next, ...options);
              };
              fault.detach = () => { delete sender.setParameters; };
              try { await sender.setParameters(parameters); }
              catch (error) { fault.detach(); throw error; }
              Object.assign(fault, { output, pairId: event.pairId, flowId: binding.flowId, startedAt: Date.now() });
            })();
          }
          // Install the real sender fault before its original offer can reach the receiver.
          void fault.pending.then(() => super.send(data)).catch(error => { fault.error = String(error); });
          return;
        }
        return super.send(data);
      }
    };
    const createAudioSource = AudioContext.prototype.createMediaStreamSource;
    AudioContext.prototype.createMediaStreamSource = function(stream) {
      const source = createAudioSource.call(this, stream);
      const track = stream.getAudioTracks()[0];
      const owner = { trackId: track.id, trackObjectId: objectId(track), context: this, connected: false };
      audioSources.push(owner);
      const connect = source.connect.bind(source), disconnect = source.disconnect.bind(source);
      source.connect = (...args) => { owner.connected = true; return connect(...args); };
      source.disconnect = (...args) => { owner.connected = false; return disconnect(...args); };
      return source;
    };
    const microphone = (stereo = false) => {
      const context = new AudioContext();
      contexts.push(context);
      const frequencies = stereo ? [500, 1500] : [${330 + name.charCodeAt(0)}];
      const channels = context.createChannelMerger(frequencies.length);
      const oscillators = frequencies.map((frequency, channel) => {
        const oscillator = context.createOscillator();
        oscillator.frequency.value = frequency;
        oscillator.connect(channels, 0, channel); oscillator.start();
        return oscillator;
      });
      const gain = context.createGain(), destination = context.createMediaStreamDestination();
      gain.gain.value = .05; channels.connect(gain); gain.connect(destination);
      const track = destination.stream.getAudioTracks()[0], stop = track.stop.bind(track);
      track.stop = () => { stop(); oscillators.forEach(oscillator => oscillator.stop()); void context.close(); };
      void context.resume(); captures.push(destination.stream); return destination.stream;
    };
    navigator.mediaDevices.getUserMedia = async options => {
      if (options.video) throw new Error('This gate only substitutes microphone capture');
      return microphone();
    };
    navigator.mediaDevices.getDisplayMedia = async (options) => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
      const ctx = canvas.getContext('2d'); let frame = 0;
      const timer = setInterval(() => {
        ctx.fillStyle = 'hsl(' + (frame++ % 360) + ' 70% 40%)'; ctx.fillRect(0, 0, 640, 360);
        ctx.fillStyle = 'white'; ctx.font = '40px sans-serif'; ctx.fillText('${name} ' + frame, 40, 150);
      }, 1000 / captureFramerate);
      const stream = canvas.captureStream(captureFramerate); captures.push(stream);
      const track = stream.getVideoTracks()[0], stop = track.stop.bind(track);
      track.stop = () => { clearInterval(timer); stop(); };
      if (captureAudio && options?.audio) for (const audio of microphone(true).getAudioTracks()) stream.addTrack(audio);
      return stream;
    };
    window.__channelProbe = { peers, sockets, captures, contexts, objectId,
      clearProtocol() { protocol.length = 0; },
      captureAudio(enabled) { captureAudio = enabled; },
      captureFramerate(value) { captureFramerate = value; },
      voicePlayback(publicationId, retain = false) {
        const session = window.__channelGate.session, snapshot = window.__channelGate.snapshot();
        const tracks = [...(snapshot.streams.get(publicationId)?.getAudioTracks() ?? [])];
        for (const peer of session.media.peers.values()) for (const flow of peer.plan.incoming) {
          if (flow.publicationId === publicationId) tracks.push(...(peer.inputs.get(flow.id)?.stream.getAudioTracks() ?? []));
        }
        const players = [...document.querySelectorAll('audio')].filter(element => element.srcObject?.getAudioTracks()
          .some(track => tracks.includes(track)));
        if (retain) voicePlayers.set(publicationId, players.filter(element => !element.muted && !element.paused && element.volume > 0));
        const sample = element => ({ element: objectId(element), connected: element.isConnected, paused: element.paused,
          bound: !!element.srcObject, muted: element.muted, hidden: element.hidden, volume: element.volume, time: element.currentTime });
        return { current: players.map(sample), retained: (voicePlayers.get(publicationId) ?? []).map(sample) };
      },
      async screenAudioSeparation(publicationId) {
        const stream = window.__channelGate.snapshot().streams.get(publicationId);
        if (!stream?.getAudioTracks().length) throw new Error('No received screen sound');
        const context = new AudioContext();
        try {
          const input = context.createMediaStreamSource(stream);
          const splitter = context.createChannelSplitter(2), sink = context.createGain();
          sink.gain.value = 0; sink.connect(context.destination); input.connect(splitter);
          const analyzers = [0, 1].map(channel => {
            const analyzer = context.createAnalyser();
            analyzer.fftSize = 8192; analyzer.smoothingTimeConstant = 0;
            splitter.connect(analyzer, channel); analyzer.connect(sink); return analyzer;
          });
          await context.resume();
          await new Promise(resolve => setTimeout(resolve, 1000));
          return analyzers.map((analyzer, channel) => {
            const bins = new Float32Array(analyzer.frequencyBinCount);
            analyzer.getFloatFrequencyData(bins);
            const level = frequency => {
              const bin = Math.round(frequency * analyzer.fftSize / context.sampleRate);
              return Math.max(-120, ...bins.slice(bin - 1, bin + 2));
            };
            return level(channel === 0 ? 500 : 1500) - level(channel === 0 ? 1500 : 500);
          });
        } finally { await context.close(); }
      },
      async observeQuality() {
        if (qualityInstalled) return;
        const { P2pQualityProbe } = await import('/src/client/media/candidate-quality-probe.ts');
        const observe = P2pQualityProbe.prototype.observe;
        const metrics = value => value && Object.fromEntries([
          'trackIdentifier', 'rtpStatsId', 'rtpSsrc', 'sampleTimestampMs', 'sampleWindowMs',
          'frameWidth', 'frameHeight', 'framesPerSecond', 'intervalFramesDecoded', 'bitrateKbps',
          'intervalFreezeCount', 'intervalFreezeDurationMs', 'intervalPauseCount', 'intervalPauseDurationMs',
        ].map(key => [key, value[key]]));
        P2pQualityProbe.prototype.observe = function(current, candidate) {
          const result = observe.call(this, current, candidate);
          const input = [...(window.__channelGate?.snapshot().screenInputs ?? [])].flatMap(([publicationId, inputs]) =>
            inputs.filter(input => input.stream.getVideoTracks().some(track => track.id === candidate.trackIdentifier))
              .map(input => ({ publicationId, flowId: input.flowId })))[0];
          qualitySamples.push({ time: Date.now(), ...input, visibility: document.visibilityState,
            current: metrics(current), candidate: metrics(candidate), result });
          if (qualitySamples.length > 128) qualitySamples.shift();
          return result;
        };
        qualityInstalled = true;
      },
      screen(publicationId) {
        const snapshot = window.__channelGate.snapshot();
        const publication = snapshot.state.publications.find(value => value.id === publicationId);
        const streamIds = [...flowStreams].filter(([flowId]) => flowBindings.get(flowId)?.publicationId === publicationId).map(([, streamId]) => streamId);
        return { fullscreen: { enabled: document.fullscreenEnabled, hasFocus: document.hasFocus(),
            element: document.fullscreenElement && { tag: document.fullscreenElement.tagName,
              className: document.fullscreenElement.getAttribute('class') },
            userActivation: navigator.userActivation && { active: navigator.userActivation.isActive, hasBeenActive: navigator.userActivation.hasBeenActive } },
          publication: publication && { id: publication.id, roomId: publication.roomId,
          sessionId: publication.sessionId, kind: publication.kind, paused: publication.paused },
          streamId: snapshot.streams.get(publicationId)?.id,
          inputs: (snapshot.screenInputs.get(publicationId) ?? []).map(input => {
            const element = [...document.querySelectorAll('video')].find(video =>
              video.dataset.flowId === input.flowId && video.srcObject === input.stream);
            const rect = element?.getBoundingClientRect();
            const hit = rect && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            const buttons = element?.parentElement?.querySelectorAll('.c3-mini-controls button');
            const fullscreenControl = buttons?.item(buttons.length - 1);
            const pair = snapshot.state.pairs.find(pair => pair.incoming.some(flow => flow.id === input.flowId));
            const flow = pair?.incoming.find(flow => flow.id === input.flowId);
            return { flowId: input.flowId, selected: input.selected, switchReady: input.switchReady, streamId: input.stream.id,
              pairId: pair?.id, peerId: pair?.peerId, inputFlowId: flow?.inputFlowId, active: input.stream.active,
              tracks: input.stream.getTracks().map(track => ({ ...trackState(track),
                receivers: peers.flatMap((pc, pcIndex) => pc.getTransceivers().filter(value => value.receiver.track === track)
                  .map(value => ({ pcIndex, connectionState: pc.connectionState, mid: value.mid,
                    direction: value.direction, currentDirection: value.currentDirection }))) })),
              audio: input.stream.getAudioTracks().map(track => track.id), audioObjects: input.stream.getAudioTracks().map(objectId),
              video: input.stream.getVideoTracks().map(track => track.id), elementId: objectId(element),
              displayed: element?.dataset.selected, composited: element?.dataset.composited, muted: element?.muted,
              paused: element?.paused, fullscreen: !!element && document.fullscreenElement === element.parentElement,
              rect: rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
              centerHit: hit && { tag: hit.tagName, className: hit.getAttribute('class'), isVideo: hit === element,
                buttonLabel: hit.closest('button')?.getAttribute('aria-label') },
              fullscreenControl: fullscreenControl && { label: fullscreenControl.getAttribute('aria-label'),
                disabled: fullscreenControl.disabled || fullscreenControl.getAttribute('aria-disabled') === 'true' },
              volume: element?.volume, width: element?.videoWidth, height: element?.videoHeight,
              frames: element?.getVideoPlaybackQuality().totalVideoFrames, time: element?.currentTime };
          }), outputs: snapshot.state.pairs.flatMap(pair => pair.outgoing.filter(flow => flow.publicationId === publicationId).map(flow => {
            const streamId = flowStreams.get(flow.id);
            const owner = window.__channelGate.session.media.peers.get(pair.id)?.transport.sending.get(flow.id);
            return { flowId: flow.id, inputFlowId: flow.inputFlowId, selected: flow.selected, streamId, wrapperId: owner?.stream.id, pairId: pair.id, peerId: pair.peerId,
              senders: senders.filter(output => streamId && output.streams.includes(streamId) && output.sender.track)
                .map(output => { const transceiver = output.pc.getTransceivers().find(value => value.sender === output.sender);
                  const binding = owner?.senders.find(binding => binding.sender === output.sender);
                  return { id: output.id, trackId: output.sender.track.id, kind: output.sender.track.kind,
                    track: trackState(output.sender.track), source: binding && trackState(binding.source),
                    pcIndex: peers.indexOf(output.pc), connectionState: output.pc.connectionState,
                    mid: transceiver?.mid, direction: transceiver?.direction, currentDirection: transceiver?.currentDirection }; }) };
          })), flowStates, qualitySamples: qualitySamples.filter(sample => sample.publicationId === publicationId), restoredVideo,
          trackEvents: trackEvents.filter(event => event.streamIds.some(id => streamIds.includes(id))),
          audioOwners: audioSources.filter(owner => owner.connected && owner.context.state === 'running').map(owner => owner.trackObjectId) };
      },
      async decodedVideo(publicationId, flowId) {
        const track = window.__channelGate.snapshot().screenInputs.get(publicationId)
          ?.find(input => input.flowId === flowId)?.stream.getVideoTracks()[0];
        const receiver = track && peers.filter(pc => pc.connectionState === 'connected')
          .flatMap(pc => pc.getReceivers()).find(receiver => receiver.track === track);
        if (!receiver) return null;
        const report = [...(await receiver.getStats()).values()]
          .find(report => report.type === 'inbound-rtp' && report.kind === 'video' && Number.isFinite(report.framesDecoded));
        return report && { id: report.id, frames: report.framesDecoded, timestamp: report.timestamp,
          width: report.frameWidth, height: report.frameHeight };
      },
      async sourceStats(publicationId, retainPeerId) {
        const rows = [], incoming = [], statsErrors = [];
        let outputs = [];
        const snapshot = window.__channelGate.snapshot();
        for (const pair of snapshot.state.pairs) {
          for (const flow of pair.incoming.filter(flow => flow.publicationId === publicationId)) {
            const input = snapshot.screenInputs.get(publicationId)?.find(input => input.flowId === flow.id);
            for (const track of input?.stream.getTracks() ?? []) {
              const pc = peers.find(pc => pc.connectionState === 'connected' && pc.getReceivers().some(receiver => receiver.track === track));
              const receiver = pc?.getReceivers().find(receiver => receiver.track === track);
              if (!receiver) continue;
              const results = await Promise.allSettled([Promise.resolve().then(() => receiver.getStats()),
                Promise.resolve().then(() => pc.getStats())]);
              results.forEach((result, index) => { if (result.status === 'rejected') statsErrors.push({ flowId: flow.id,
                api: ['receiver.getStats', 'pc.getStats'][index], error: String(result.reason), connectionState: pc.connectionState }); });
              const scoped = results[0].status === 'fulfilled' ? results[0].value : new Map();
              const all = results[1].status === 'fulfilled' ? results[1].value : new Map();
              for (const report of scoped.values()) if (report.type === 'inbound-rtp') incoming.push({
                flowId: flow.id, pairId: pair.id, peerId: pair.peerId, inputFlowId: flow.inputFlowId, selected: flow.selected,
                streamId: input.stream.id, track: trackState(track), pcIndex: peers.indexOf(pc),
                statsId: report.id, timestamp: report.timestamp, mid: report.mid ?? null, ssrc: report.ssrc ?? null,
                kind: report.kind, codec: all.get(report.codecId)?.mimeType ?? null,
                packetsReceived: report.packetsReceived ?? null, bytesReceived: report.bytesReceived ?? null,
                packetsLost: report.packetsLost ?? null, framesReceived: report.framesReceived ?? null,
                framesDecoded: report.framesDecoded ?? null, keyFramesDecoded: report.keyFramesDecoded ?? null });
            }
          }
          for (const flow of pair.outgoing.filter(flow => flow.publicationId === publicationId)) {
            const streamId = flowStreams.get(flow.id);
            for (const output of senders.filter(output => output.pc.connectionState === 'connected'
              && output.streams.includes(streamId) && output.sender.track?.kind === 'video')) {
              outputs.push({ publicationId, pair, flow, streamId, output, track: output.sender.track, statsIds: [] });
            }
          }
        }
        if (retainPeerId !== undefined) {
          if (retainedSource?.publicationId !== publicationId || retainedSource?.pair.peerId !== retainPeerId)
            retainedSource = outputs.find(value => value.pair.peerId === retainPeerId && value.flow.selected) ?? null;
          outputs = retainedSource ? [retainedSource] : [];
        }
        for (const retained of outputs) {
          const { pair, flow, streamId, output, track, statsIds } = retained;
          const results = await Promise.allSettled([Promise.resolve().then(() => output.sender.getStats()),
            Promise.resolve().then(() => output.pc.getStats()), Promise.resolve().then(() => output.sender.getParameters())]);
          results.forEach((result, index) => { if (result.status === 'rejected') statsErrors.push({ flowId: flow.id, senderId: output.id,
            api: ['sender.getStats', 'pc.getStats', 'sender.getParameters'][index], error: String(result.reason), connectionState: output.pc.connectionState }); });
          const scoped = results[0].status === 'fulfilled' ? results[0].value : new Map();
          const all = results[1].status === 'fulfilled' ? results[1].value : new Map();
          const parameters = results[2].status === 'fulfilled' ? results[2].value : null;
          const encodings = parameters?.encodings.map(({ rid, active, scaleResolutionDownBy, maxBitrate, maxFramerate }) =>
            ({ rid: rid ?? null, active: active ?? null, scaleResolutionDownBy: scaleResolutionDownBy ?? null,
              maxBitrate: maxBitrate ?? null, maxFramerate: maxFramerate ?? null })) ?? null;
          const extensions = parameters?.headerExtensions.map(extension => extension.uri);
          const headerExtensions = extensions ? {
            transportWideCc: extensions.some(uri => uri.includes('transport-wide-cc')),
            mid: extensions.includes('urn:ietf:params:rtp-hdrext:sdes:mid'),
            rid: extensions.includes('urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id'),
            repairedRid: extensions.includes('urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id'),
          } : null;
          for (const report of scoped.values()) if (report.type === 'outbound-rtp' && report.kind === 'video'
            && output.sender.track === track && !statsIds.includes(report.id)) statsIds.push(report.id);
          for (const id of statsIds) {
            const report = all.get(id);
            if (!report) continue;
            const transport = all.get(report.transportId);
            const selectedPair = all.get(transport?.selectedCandidatePairId);
            const remote = all.get(report.remoteId), source = all.get(report.mediaSourceId);
            rows.push({ flowId: flow.id, pairId: pair.id, peerId: pair.peerId, selected: flow.selected, inputFlowId: flow.inputFlowId,
              streamId, track: trackState(track), senderTrack: output.sender.track ? trackState(output.sender.track) : null,
              pcIndex: peers.indexOf(output.pc), connectionState: output.pc.connectionState,
              iceConnectionState: output.pc.iceConnectionState, dtlsState: transport?.dtlsState ?? null,
              retired: !snapshot.state.pairs.some(pair => pair.outgoing.some(value => value.id === flow.id)),
              senderId: output.id, statsId: report.id, timestamp: report.timestamp,
              mid: report.mid ?? null, ssrc: report.ssrc ?? null,
              codec: all.get(report.codecId)?.mimeType ?? null, encodings, headerExtensions,
              rid: report.rid ?? null, framesEncoded: report.framesEncoded ?? null,
              framesSent: report.framesSent ?? null, targetBitrate: report.targetBitrate ?? null,
              frameWidth: report.frameWidth ?? null, frameHeight: report.frameHeight ?? null,
              bytesSent: report.bytesSent ?? null, packetsSent: report.packetsSent ?? null,
              retransmittedPacketsSent: report.retransmittedPacketsSent ?? null,
              retransmittedBytesSent: report.retransmittedBytesSent ?? null,
              qualityLimitationReason: report.qualityLimitationReason ?? null,
              encoderImplementation: report.encoderImplementation ?? null,
              keyFramesEncoded: report.keyFramesEncoded ?? null, pliCount: report.pliCount ?? null,
              nackCount: report.nackCount ?? null, availableOutgoingBitrate: selectedPair?.availableOutgoingBitrate ?? null,
              remoteInbound: remote ? { packetsLost: remote.packetsLost ?? null, fractionLost: remote.fractionLost ?? null,
                jitter: remote.jitter ?? null, roundTripTime: remote.roundTripTime ?? null,
                totalRoundTripTime: remote.totalRoundTripTime ?? null,
                roundTripTimeMeasurements: remote.roundTripTimeMeasurements ?? null,
                reportsReceived: remote.reportsReceived ?? null } : null,
              selectedPair: selectedPair ? { currentRoundTripTime: selectedPair.currentRoundTripTime ?? null,
                totalRoundTripTime: selectedPair.totalRoundTripTime ?? null,
                packetsSent: selectedPair.packetsSent ?? null, packetsReceived: selectedPair.packetsReceived ?? null,
                bytesSent: selectedPair.bytesSent ?? null, bytesReceived: selectedPair.bytesReceived ?? null } : null,
              mediaSource: source ? { trackIdentifier: source.trackIdentifier ?? null,
                frames: source.frames ?? null, framesPerSecond: source.framesPerSecond ?? null,
                width: source.width ?? null, height: source.height ?? null } : null });
          }
        }
        return { sourceCollectedTime: Date.now(), rows, incoming, statsErrors,
          retained: retainPeerId !== undefined && retainedSource ? { flowId: retainedSource.flow.id, senderId: retainedSource.output.id,
            statsIds: retainedSource.statsIds, track: trackState(retainedSource.track),
            connectionState: retainedSource.output.pc.connectionState,
            missingStatsIds: retainedSource.statsIds.filter(id => !rows.some(row => row.statsId === id)) } : null };
      },
      blockPeer(sessionId) { blockedPeers.add(sessionId); },
      rejectPeer(sessionId) { unreachablePeers.add(sessionId); blockedPeers.add(sessionId); },
      unblockPeer(sessionId) { unreachablePeers.delete(sessionId); blockedPeers.delete(sessionId); },
      async limitVideo(publicationId, peerId, maxFramerate, scaleResolutionDownBy) {
        const session = window.__channelGate.session;
        const pair = window.__channelGate.snapshot().state.pairs.find(pair => pair.peerId === peerId);
        const flow = pair?.outgoing.find(flow => flow.publicationId === publicationId && flow.selected);
        const transport = pair && session.media.peers.get(pair.id)?.transport;
        const owner = flow && transport?.sending.get(flow.id);
        const video = owner?.senders.find(binding => binding.source.kind === 'video');
        const streamId = flow && flowStreams.get(flow.id);
        const output = video && senders.find(output => output.sender === video.sender);
        if (!output || output.pc.connectionState !== 'connected' || !owner.profile) return null;
        const settings = () => { const value = video.source.getSettings();
          return { width: value.width, height: value.height, frameRate: value.frameRate }; };
        const others = () => [...session.media.peers.values()].flatMap(peer => [...peer.transport.sending]
          .filter(([id, value]) => id !== flow.id && value.kind === 'screen' && value.profile)
          .map(([flowId, value]) => ({ flowId, profile: structuredClone(value.profile) })));
        const before = { settings: settings(), profile: structuredClone(owner.profile), others: others() };
        if (!before.settings.width || !before.settings.height) throw new Error('Controlled source has no capture dimensions');
        const resolution = { width: Math.floor(before.settings.width / scaleResolutionDownBy), height: Math.floor(before.settings.height / scaleResolutionDownBy) };
        const profile = { ...owner.profile, resolution, maxFramerate };
        const setOutgoing = transport.setOutgoing;
        transport.setOutgoing = function(streams, resourcesReleased) {
          if (!streams.has(flow.id)) {
            this.setOutgoing = setOutgoing;
            return setOutgoing.call(this, streams, resourcesReleased);
          }
          const controlled = new Map(streams), value = controlled.get(flow.id);
          controlled.set(flow.id, { ...value, profile: { ...value.profile, resolution, maxFramerate } });
          return setOutgoing.call(this, controlled, resourcesReleased);
        };
        await transport.configureVideo(flow.id, profile);
        return { flowId: flow.id, pairId: pair.id, streamId, senderId: output.id,
          before, after: { settings: settings(), profile: structuredClone(owner.profile), others: others() } };
      },
      stallVideo(publicationId, peerId, candidateOnly = false) {
        videoStall?.detach?.();
        videoStall = { publicationId, peerId, candidateOnly };
      },
      async restoreVideo() {
        const fault = videoStall; videoStall = null;
        fault?.detach?.();
        await fault?.pending?.catch(() => {});
        if (!fault?.output?.sender.track || fault.output.pc.connectionState === 'closed') return;
        // The timed-out video transceiver can already be retired while voice keeps its PC alive.
        if (!fault.output.pc.getTransceivers().some(t => t.sender === fault.output.sender && t.currentDirection !== 'stopped')) return;
        const parameters = fault.output.sender.getParameters();
        parameters.encodings.forEach(encoding => { encoding.active = true; });
        await fault.output.sender.setParameters(parameters);
        restoredVideo.push({ publicationId: fault.publicationId, peerId: fault.peerId, flowId: fault.flowId,
          trackId: fault.output.sender.track.id, restoredAt: Date.now(), active: fault.output.sender.getParameters().encodings.map(encoding => encoding.active) });
      },
      closeDataChannels() { for (const channel of channels) channel.close(); },
      async sample() {
        const inbound = [], outbound = [];
        for (const pc of peers) if (pc.connectionState === 'connected') {
          const report = await pc.getStats();
          const identity = stat => ({ pc: peers.indexOf(pc), id: stat.id, mid: stat.mid, ssrc: stat.ssrc,
            codec: report.get(stat.codecId)?.mimeType });
          for (const stat of report.values()) {
            if (stat.type === 'inbound-rtp') inbound.push({ ...identity(stat), kind: stat.kind, bytes: stat.bytesReceived,
              frames: stat.framesDecoded, framesReceived: stat.framesReceived, packets: stat.packetsReceived,
              keys: stat.keyFramesDecoded, plis: stat.pliCount, nacks: stat.nackCount,
              samples: stat.totalSamplesReceived, energy: stat.totalAudioEnergy });
            if (stat.type === 'outbound-rtp') outbound.push({ ...identity(stat), kind: stat.kind, bytes: stat.bytesSent,
              frames: stat.framesEncoded, packets: stat.packetsSent, keys: stat.keyFramesEncoded });
          }
        }
        const fault = videoStall, stalled = fault?.output;
        let stalledBytes = 0;
        if (stalled?.sender.track) for (const report of (await stalled.sender.getStats()).values()) {
          if (report.type === 'outbound-rtp' && report.kind === 'video') stalledBytes += report.bytesSent ?? 0;
        }
        return { inbound, outbound, protocol, conversationWS, warnings, blockedOffers, qualitySamples, restoredVideo,
          trackEvents, flowFailures, playbackEvents,
          videoStall: fault && { publicationId: fault.publicationId, peerId: fault.peerId, pairId: fault.pairId,
            flowId: fault.flowId, startedAt: fault.startedAt, error: fault.error, bytes: stalledBytes,
            connected: stalled?.pc.connectionState === 'connected',
            roomOpen: stalled && channelOwners.get(stalled.pc)?.some(channel => channel.label === 'piik-room' && channel.readyState === 'open'),
            active: stalled?.sender.getParameters().encodings.map(encoding => encoding.active) },
          connections: peers.map(pc => pc.connectionState),
          transceivers: peers.map(pc => pc.getTransceivers().map(transceiver => ({ mid: transceiver.mid,
            direction: transceiver.direction, currentDirection: transceiver.currentDirection,
            sender: transceiver.sender.track && trackState(transceiver.sender.track),
            receiver: trackState(transceiver.receiver.track) }))),
          channels: channels.map(channel => ({ label: channel.label, state: channel.readyState })),
          videos: [...document.querySelectorAll('video')].map(video => ({ ...videoState(video), time: video.currentTime,
            frames: video.getVideoPlaybackQuality().totalVideoFrames, width: video.videoWidth, paused: video.paused })),
          captures: captures.flatMap(stream => stream.getTracks().map(track => ({ kind: track.kind, state: track.readyState }))),
          text: document.body.innerText.slice(-1800) };
      }
    };
  })()`;
}

const hook = "window.__channelGate";
const action = async (index, expression) => {
  try { return await evaluate(index, `${hook}.session.${expression}`); }
  catch (cause) { throw new Error(`Browser ${index} ${expression.split('(')[0]} failed`, { cause }); }
};
const view = index => evaluate(index, `(() => {
  const value = ${hook}?.snapshot();
  if (!value) return { connection: 'connecting', state: null };
  return { sessionId: value.sessionId, connection: value.connection, self: value.self,
    state: value.state && { channel: value.state.channel, publications: value.state.publications,
      subscriptions: value.state.subscriptions, pairs: value.state.pairs, voice: value.state.voice, files: value.state.files },
    streams: [...value.streams.keys()], error: value.error };
})()`);
const selectedPicture = publicationId => `(() => {
  const snapshot = ${hook}.snapshot();
  const id = ${JSON.stringify(publicationId)};
  const stream = snapshot.screenInputs.get(id)?.find(input => input.selected)?.stream ?? snapshot.streams.get(id);
  const video = stream && [...document.querySelectorAll('video')].find(element =>
    element.srcObject === stream && element.dataset.selected === 'true');
  return { snapshot, stream, video };
})()`;
const picture = async (index, publicationId, observe) => {
  const value = await evaluate(index, `(() => {
  const { stream, video } = ${selectedPicture(publicationId)};
  const track = stream?.getVideoTracks()[0];
  return { received: !!stream, elementId: window.__channelProbe.objectId(video),
    trackObjectId: window.__channelProbe.objectId(track),
    frames: video?.getVideoPlaybackQuality().totalVideoFrames ?? 0,
    time: video?.currentTime ?? 0, live: track?.readyState === 'live' };
})()`);
  await observe?.(value);
  return value;
};
async function playing(index, publicationId, observe) {
  return until(`browser ${index} decodes ${publicationId}`, () => picture(index, publicationId, observe),
    sample => sample.live && sample.frames > 0);
}
async function progressing(index, publicationId, observe, minimumFrames = 1) {
  let before = await playing(index, publicationId, observe);
  return until(`browser ${index} advances ${publicationId}`, () => picture(index, publicationId, observe),
    sample => {
      if (sample.elementId !== before.elementId || sample.trackObjectId !== before.trackObjectId
        || sample.frames < before.frames || sample.time < before.time) {
        before = sample;
        return false;
      }
      return sample.live && sample.frames >= before.frames + minimumFrames && sample.time > before.time;
    });
}
async function capturedScreen(index, roomId) {
  const id = randomUUID();
  await action(index, `startScreen(${JSON.stringify(roomId)}, ${JSON.stringify({ kind: "add", id })})`);
  await until("captured screen is admitted", () => view(index), value => value.state?.publications.some(publication =>
    publication.id === id && publication.sessionId === value.sessionId && publication.roomId === roomId && publication.kind === "screen"));
  return id;
}
const sample = index => evaluate(index, "window.__channelProbe.sample()");
const voicePublication = (index, roomId, sessionId, previous = null) => until(`browser ${index} sees the speaker's current voice`, async () =>
  (await view(index)).state?.publications.find(p =>
    p.roomId === roomId && p.kind === "voice" && p.sessionId === sessionId && p.id !== previous)?.id, Boolean);
const selectedAudio = publicationId => `(async () => {
  const current = () => {
    const stream = ${hook}.snapshot().streams.get(${JSON.stringify(publicationId)});
    const tracks = stream?.getAudioTracks().filter(track => track.readyState === 'live');
    return tracks?.length === 1 ? tracks[0] : null;
  };
  const track = current();
  if (!track) return null;
  const pc = window.__channelProbe.peers.find(pc => pc.connectionState === 'connected'
    && pc.getReceivers().some(receiver => receiver.track === track));
  const receiver = pc?.getReceivers().find(receiver => receiver.track === track);
  if (!receiver) return null;
  const stats = await receiver.getStats();
  if (pc.connectionState !== 'connected' || current() !== track) return null;
  return { trackId: window.__channelProbe.objectId(track), reports: [...stats.values()]
    .filter(report => report.type === 'inbound-rtp' && report.kind === 'audio' && report.isRemote !== true)
    .map(report => ({ id: report.id, bytes: report.bytesReceived, packets: report.packetsReceived,
      samples: report.totalSamplesReceived, concealed: report.concealedSamples, energy: report.totalAudioEnergy })) };
})()`;
function audioAdvanced(previous, current, stage = "decodes") {
  if (!previous || !current || previous.trackId !== current.trackId) return false;
  return current.reports.some(report => {
    const before = previous.reports.find(before => before.id === report.id);
    if (!before || !(report.bytes > before.bytes && report.packets > before.packets)) return false;
    if (stage === "receives") return true;
    // Loss concealment alone can increase both totalSamplesReceived and totalAudioEnergy.
    const concealed = report.concealed - before.concealed;
    return concealed >= 0 && report.samples - before.samples > concealed && report.energy > before.energy;
  });
}
const audioProgressing = (index, publicationId) => audioAdvancing(index, publicationId, "decodes");
const audioReceiving = (index, publicationId) => audioAdvancing(index, publicationId, "receives");
async function audioAdvancing(index, publicationId, stage) {
  let previous = null;
  return until(`browser ${index} ${stage} advancing audio ${publicationId}`, () => evaluate(index, selectedAudio(publicationId)), current => {
    const advancing = audioAdvanced(previous, current, stage);
    previous = current;
    return advancing;
  });
}
async function assertNoError(index, flow) {
  const current = await view(index);
  if (current.error === null) return;
  assert.fail(`${flow} left an unexpected error in browser ${index}: ${JSON.stringify({
    error: current.error, protocol: (await sample(index)).protocol,
  })}`);
}
return { evaluate, until, captureProbe, hook, action, view, selectedPicture, picture, playing, progressing, capturedScreen, sample,
  voicePublication, selectedAudio, audioAdvanced, audioProgressing, audioReceiving, assertNoError };
}
