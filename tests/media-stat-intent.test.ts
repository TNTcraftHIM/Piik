import { expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { collectTrackConnectionMetrics, type StatsAccumulator } from "../src/client/webrtc/stats";
import { channelConnectionRows } from "../src/client/channel/components/channel-connection-data";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import { secondaryMetrics } from "../src/client/components/living/Metrics";
import { ConnectionDetails } from "../src/client/components/living/ConnectionDetails";
import { setCopy } from "../src/client/ui/copy";
import { collectNativeConnectionMetrics, type NativeMetricSamples } from "../src/client/channel/native-connection-metrics";
import { nativeConnectionMetricsSchema, type NativeConnectionMetrics } from "../src/client/channel/app-link";

// A screen has already negotiated video, but its first picture has not arrived.
// Its Opus source sound already produces an independent RTP/statistics row.
test.each(["send", "receive"] as const)("a screen keeps source-sound observations before picture RTP (%s)", direction => {
  const previous = new Map<string, StatsAccumulator>();
  const report = (timestamp: number, video = false) => {
    const type = direction === "send" ? "outbound-rtp" : "inbound-rtp";
    const bytes = direction === "send" ? { bytesSent: timestamp * 16 } : { bytesReceived: timestamp * 16 };
    const records: Record<string, unknown>[] = [
      { id: "transport", type: "transport", selectedCandidatePairId: "pair" },
      { id: "pair", type: "candidate-pair", transportId: "transport", localCandidateId: "local", remoteCandidateId: "remote",
        state: "succeeded", nominated: true, availableOutgoingBitrate: 16_000, currentRoundTripTime: .08 },
      { id: "local", type: "local-candidate" }, { id: "remote", type: "remote-candidate" },
      { id: "opus", type: "codec", transportId: "transport", mimeType: "audio/opus" },
      { id: "source-sound", type: "media-source", kind: "audio", trackIdentifier: "sound" },
      { id: "audio", type, kind: "audio", mediaSourceId: "source-sound", trackIdentifier: "sound", codecId: "opus",
        transportId: "transport", timestamp, ssrc: 3, packetsReceived: timestamp / 20, packetsLost: 0, jitter: .002, ...bytes },
      // An unrelated room-voice stream may coexist on this same connection.
      { id: "room-voice", type, kind: "audio", mediaSourceId: "voice-source", trackIdentifier: "voice", timestamp, ...bytes },
      { id: "voice-source", type: "media-source", kind: "audio", trackIdentifier: "voice" },
      ...(video ? [
        { id: "picture-source", type: "media-source", kind: "video", trackIdentifier: "picture" },
        ...["q", "h"].map(rid => ({ id: rid, type, kind: "video", mediaSourceId: "picture-source", trackIdentifier: "picture",
          rid, timestamp, transportId: "transport", framesEncoded: timestamp / 30, framesDecoded: timestamp / 30,
          frameWidth: 1280, frameHeight: 720, ...bytes })),
      ] : []),
    ];
    return new Map(records.map(row => [row.id, row])) as RTCStatsReport;
  };
  const read = (timestamp: number, video = false) => collectTrackConnectionMetrics(report(timestamp, video), direction, previous,
    { kind: "video", trackIdentifier: "picture", audioTrackIdentifier: "sound" });
  read(1000);
  const [soundOnly] = read(2000);
  expect(soundOnly).toMatchObject({ bitrateKbps: null, framesPerSecond: null, resolution: null, packetLossPercent: null,
    audioBitrateKbps: 128, audioCodec: "audio/opus", availableOutgoingKbps: 16, rttMs: 80 });

  const fixture = channelConnectionPreview("both");
  const example = fixture.metrics.find(s => s.media === "video" && s.direction === direction)!;
  const rows = channelConnectionRows(fixture.state, fixture.sessionId, fixture.topology,
    [{ ...example, metrics: soundOnly }], key => key);
  expect(rows).toHaveLength(1);
  expect(rows[0].media).toBe("video");
  expect(secondaryMetrics(rows[0].metrics!, direction, key => key, "video")
    .find(group => group.label === "stats.group.sourceAudio")?.values).toContainEqual(expect.objectContaining({ label: "stats.audio", value: "128 kbps" }));
  setCopy({ lang: "en" });
  expect(renderToStaticMarkup(createElement(ConnectionDetails, { rows }))).toContain("data-media=\"video\"");

  const withPicture = read(3000, true);
  expect(withPicture).toHaveLength(2);
  expect(withPicture.filter(value => value.audioBitrateKbps !== null)).toHaveLength(1);
  expect(withPicture[0].audioBitrateKbps).toBe(128);
  // Losing picture samples does not discard or double-count the audio window.
  expect(read(4000)[0].audioBitrateKbps).toBe(128);
});

// str0m emits None for a sample with no new RTCP reports. That does not
// retract the last report from the same output, just as Browser RTCStats does.
test("Native egress loss retains the receiver's last report until this output retires", () => {
  const previous: NativeMetricSamples = new Map();
  const stream: NativeConnectionMetrics["connections"][number]["streams"][number] = {
    flowId: "screen-flow", publicationId: "screen", selected: true, direction: "send", media: "video",
    outputId: "current-output", mid: "video", rid: "h", codec: "video/H264", sampleTimestampMs: 1000,
    ageMs: 1, bytes: 1000, packets: 10, rttMs: 20, lossFraction: .03, jitterMs: 1,
  };
  const report: NativeConnectionMetrics = { sessionId: "app", bindingId: "room-binding", connections: [{
    pairId: "pair", connectionId: "physical", peerId: "viewer", sampleTimestampMs: 1000, ageMs: 1,
    rttMs: 20, bweBps: 8_000_000, streams: [stream],
  }] };
  const read = () => collectNativeConnectionMetrics(report, previous)[0].metrics.packetLossPercent;
  expect(read()).toBe(3);
  stream.lossFraction = null; stream.sampleTimestampMs += 1000; stream.bytes += 1000;
  expect(read()).toBe(3);
  stream.lossFraction = 0; stream.sampleTimestampMs += 1000; stream.bytes += 1000;
  expect(read()).toBe(0);
  stream.lossFraction = null; stream.sampleTimestampMs += 1000; stream.bytes += 1000;
  expect(read()).toBe(0);
  stream.outputId = "new-output";
  expect(read()).toBeNull();
  stream.lossFraction = .04; stream.sampleTimestampMs += 1000; stream.bytes += 1000;
  expect(read()).toBe(4);
  stream.lossFraction = null; stream.sampleTimestampMs += 1000; stream.bytes = 0;
  expect(read()).toBeNull();
});

test("Native sender details follow the implementation reported by each output", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const stream = { flowId: id, publicationId: id, selected: true, direction: "send" as const, media: "video" as const,
    outputId: id, mid: "video", codec: "video/H264", sampleTimestampMs: 1000,
    ageMs: 1, bytes: 1000, packets: 10, rttMs: 20, lossFraction: 0, jitterMs: 1 };
  const videoOutput = { frames: 30, dimensions: [1280, 720] as [number, number] };
  const report: NativeConnectionMetrics = { sessionId: id, bindingId: id, connections: [{ pairId: id, connectionId: id, peerId: id,
    sampleTimestampMs: 1000, ageMs: 1, rttMs: 20, bweBps: 8_000_000, streams: [
      { ...stream, rid: "h", videoOutput: { ...videoOutput, encoder: { provider: "Hardware MFT", execution: "hardware" } } },
      { ...stream, rid: "q", videoOutput: { ...videoOutput, encoder: { provider: "Software MFT", execution: "software" } } },
      { ...stream, rid: "forwarded", videoOutput },
    ],
  }] };
  const previous: NativeMetricSamples = new Map();
  const read = () => collectNativeConnectionMetrics(nativeConnectionMetricsSchema.parse(report), previous)
    .map(({ metrics }) => {
      expect(metrics.powerEfficientEncoder).toBeNull();
      return secondaryMetrics(metrics, "send", key => key, "video")
        .flatMap(group => group.values).find(value => value.label === "stats.encoder")?.value;
    });
  expect(read()).toEqual(["Hardware MFT · stats.encoder.hardware", "Software MFT · stats.encoder.software", undefined]);
  report.connections[0].streams[0].videoOutput = {
    ...videoOutput, encoder: { provider: null, execution: "software" },
  };
  expect(read()).toEqual(["stats.encoder.software", "Software MFT · stats.encoder.software", undefined]);
});
