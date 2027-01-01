import { readFile } from 'node:fs/promises';
import { intervalMeanQp } from '../src/client/webrtc/video-qp.ts';

// A role can be reused after renegotiation. Compare one stream on its own clock.
function videoWindow(previous, current, type) {
    const select = rows => {
        const videos = rows?.filter(r => r.type === type && r.kind === 'video' && r.active !== false);
        return videos?.length === 1 ? videos[0] : undefined;
    };
    const a = select(previous), b = select(current);
    const continuous = a?.id && b?.id === a.id && Number.isFinite(a.ssrc) && b.ssrc === a.ssrc &&
        a.codecId && b.codecId === a.codecId && Number.isFinite(a.timestamp) && Number.isFinite(b.timestamp) &&
        b.mediaSourceId === a.mediaSourceId && b.trackIdentifier === a.trackIdentifier && b.timestamp > a.timestamp;
    const delta = (key, scale = 1) => continuous && Number.isFinite(a[key]) && Number.isFinite(b[key]) && b[key] >= a[key]
        ? (b[key] - a[key]) * scale : null;
    const meanQp = continuous && type === 'outbound-rtp' && a.rid === b.rid &&
        a.encoderImplementation === b.encoderImplementation ? intervalMeanQp(a, b) : null;
    return { row: b ?? {}, delta, meanQp, ms: continuous ? b.timestamp - a.timestamp : null };
}

// Callback delivery and submission to the compositor can fall in different
// windows. Walk forward on each timeline and use a lower bound for late samples.
function windowCursor(snapshots) {
    let end = 1;
    return time => {
        if (!Number.isFinite(time) || time <= snapshots[0].at || time > snapshots.at(-1).at) return;
        while (snapshots[end].at < time) end++;
        if (snapshots[end - 1].at < time) return end;
        let lo = 1, hi = end - 1;
        while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (snapshots[mid].at < time) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    };
}

function viewerWindows(samples, snapshots) {
    const windows = snapshots.map(() => ({ samples: [], maxPresentationGap: null, crossingPresentationGap: null }));
    if (snapshots.length < 2) return windows;
    const callback = windowCursor(snapshots), presentation = windowCursor(snapshots);
    for (let i = 0; i < samples.length; i++) {
        const b = samples[i], delivered = callback(b.at);
        if (delivered !== undefined) windows[delivered].samples.push(b);
        if (!i) continue;
        // Never bridge a hidden sample, a changed track or a missed callback.
        const a = samples[i - 1], startMs = a.presentationTime, endMs = b.presentationTime;
        if (!Number.isFinite(startMs) || startMs < snapshots[0].at || endMs <= startMs ||
            !Number.isSafeInteger(a.segment) || a.segment < 1 || a.segment !== b.segment ||
            !Number.isSafeInteger(a.presentedFrames) || a.presentedFrames < 1 || !Number.isSafeInteger(b.presentedFrames) ||
            b.presentedFrames !== a.presentedFrames + 1) continue;
        const end = presentation(endMs);
        if (end === undefined) continue;
        const row = windows[end], durationMs = endMs - startMs;
        if (startMs >= snapshots[end - 1].at && durationMs <= (row.maxPresentationGap?.durationMs ?? 0)) continue;
        const crossedAtMs = [];
        for (let j = end - 1; j > 0 && snapshots[j].at > startMs; j--) crossedAtMs.push(snapshots[j].at);
        crossedAtMs.reverse();
        const gap = { startMs, endMs, durationMs, crossedAtMs };
        if (crossedAtMs.length && durationMs > (row.crossingPresentationGap?.durationMs ?? 0)) row.crossingPresentationGap = gap;
        if (!row.maxPresentationGap || durationMs > row.maxPresentationGap.durationMs) row.maxPresentationGap = gap;
    }
    return windows;
}

function senderReports(previous, current) {
    const reports = rows => rows?.filter(r => r.type === 'remote-outbound-rtp') ?? [];
    const before = reports(previous), after = reports(current);
    if (!before.length || before.length !== after.length) return null;
    let total = 0;
    for (const row of after) {
        const prior = before.find(r => r.id === row.id);
        if (!prior || !row.id || prior.ssrc !== row.ssrc || prior.codecId !== row.codecId ||
            !Number.isFinite(prior.reportsSent) || !Number.isFinite(row.reportsSent) ||
            row.reportsSent < prior.reportsSent) return null;
        total += row.reportsSent - prior.reportsSent;
    }
    return total;
}

for (const filename of process.argv.slice(2)) {
    const result = JSON.parse(await readFile(filename, 'utf8'));
    const completed = Array.isArray(result.snapshots) && !result.error && !result.errors?.length &&
        result.cleanup && Object.values(result.cleanup).every(Boolean);
    const configuration = { file: filename, probeSha256: result.probeSha256, mode: result.mode, codec: result.codec,
        product: result.product, high: result.high, single: result.single, late: result.late, network: result.network,
        automatic: result.automatic, shortPulse: result.shortPulse, repeatedPulses: result.repeatedPulses, textured: result.textured,
        av: result.av, background: result.background, nativeSource: result.nativeSource,
        displaySource: result.displaySource, quietStart: result.quietStart,
        lifecycle: result.lifecycle, relay: result.relay, shapedRate: result.shapedRate, profile: result.profile,
        completed: !!completed, error: result.error, errors: result.errors, cleanup: result.cleanup };
    if (!completed) process.exitCode = 1;
    if (!result.snapshots) {
        console.log(JSON.stringify({ ...configuration, progress: result.progress, partial: result.partial }));
        continue;
    }
    const phases = [];
    const viewers = (result.monitors ?? []).map(m => ({ role: m.role, windows: viewerWindows(m.samples, result.snapshots) }));
    for (let i = 1; i < result.snapshots.length; i++) {
        const prev = result.snapshots[i - 1], next = result.snapshots[i], seconds = (next.at - prev.at) / 1000;
        const row = { phase: next.phase, seconds, browserCpuSeconds: next.process && prev.process ? next.process.cpuSeconds - prev.process.cpuSeconds : null, edges: {}, viewers: {} };
        for (const role of Object.keys(next.stats)) {
            const before = prev.stats[role], after = next.stats[role];
            const send = videoWindow(before?.send, after.send, 'outbound-rtp');
            const receive = videoWindow(before?.receive, after.receive, 'inbound-rtp');
            const b = send.row, d = receive.row;
            const encoded = send.delta('framesEncoded'), bytes = send.delta('bytesSent');
            row.edges[role] = {
                encoded, encodeMs: send.delta('totalEncodeTime', 1000),
                decoded: receive.delta('framesDecoded'), decodeMs: receive.delta('totalDecodeTime', 1000),
                sentFrames: send.delta('framesSent'), kbps: bytes === null ? null : 8 * bytes / send.ms,
                rawEncoderSize: [b.frameWidth, b.frameHeight], receive: [d.frameWidth, d.frameHeight],
                reason: b.qualityLimitationReason, target: b.targetBitrate,
                carrier: after.carrier, retired: after.retired ?? false, details: after.details,
                meanQp: send.meanQp,
                senderReports: receive.ms === null ? null : senderReports(before.receive, after.receive),
                pli: receive.delta('pliCount'),
            };
        }
        for (const monitor of viewers) {
            const { samples, maxPresentationGap, crossingPresentationGap } = monitor.windows[i];
            const ages = samples.filter(s => s.age !== null).map(s => s.age).sort((a, b) => a - b);
            let backwards = 0, duplicates = 0, maxGapMs = samples[0] ? samples[0].at - prev.at : seconds * 1000;
            for (let j = 1; j < samples.length; j++) {
                maxGapMs = Math.max(maxGapMs, samples[j].at - samples[j - 1].at);
                if (samples[j].id < samples[j - 1].id)
                    backwards++;
                if (samples[j].id === samples[j - 1].id)
                    duplicates++;
            }
            if (samples.length) maxGapMs = Math.max(maxGapMs, next.at - samples.at(-1).at);
            const sourceIds = !result.nativeSource && !result.displaySource;
            row.viewers[monitor.role] = { rendered: samples.length, fresh: sourceIds ? samples.filter(s => s.age !== null && s.age < 1000).length : null, backwards, duplicates, maxGapMs,
                maxPresentationGap, crossingPresentationGap,
                ageP50: ages[Math.floor(ages.length * .5)] ?? null, ageP95: ages[Math.floor(ages.length * .95)] ?? null };
            if (result.av) {
                const sound = result.audioMonitors.find(m => m.role === monitor.role);
                const offsets = [];
                let missed = 0;
                // Native/display samples count presented frames; they do not decode
                // source IDs and therefore cannot be paired with audio pulses.
                for (const pulse of sourceIds ? result.sourcePulses.filter(p => p.at >= prev.at && p.at < next.at - 500) : []) {
                    const video = samples.find(s => s.id >= pulse.id && s.id < pulse.id + 6);
                    const audio = sound?.pulses.find(p => p.at >= pulse.at && p.at < pulse.at + 1500);
                    if (video && audio) offsets.push(video.at - audio.at);
                    else missed++;
                }
                row.viewers[monitor.role].av = { attached: sound?.attached ?? false,
                    videoMinusAudioMs: sourceIds ? offsets : null, missed: sourceIds ? missed : null };
            }
        }
        phases.push(row);
    }
    console.log(JSON.stringify({ ...configuration, phases, controls: result.controls, visibility: result.visibility,
        shaper: result.shaper ?? null }));
}
