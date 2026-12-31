import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { fixture } from "../crates/server/browser-fixture.mjs";

test("progressing requires new frames after replacing a prewarmed player", async () => {
  const sample = (id: string, frames: number, time: number) => ({
    received: true, live: true, elementId: id, trackObjectId: id, frames, time,
  });
  const samples = [sample("old", 10, 1), sample("new", 45, 4), sample("new", 45, 4), sample("new", 75, 7)];
  let index = 0;
  const { progressing } = fixture(async () => ({
    result: JSON.stringify(samples[Math.min(index++, samples.length - 1)]),
  }));

  expect(await progressing(0, "publication", undefined, 30)).toEqual(samples[3]);
  expect(index).toBe(4);
});

test("picture follows the selected screen input and ignores a prewarmed player", async () => {
  const stream = (id: string) => ({ getVideoTracks: () => [{ id, readyState: "live" }] });
  const original = stream("original"), foreground = stream("foreground");
  const inputs = new Map([["screen", [{ selected: false, stream: original }, { selected: true, stream: foreground }]]]);
  const snapshot = () => ({ streams: new Map([["screen", original]]), screenInputs: inputs });
  const video = (id: string, srcObject: typeof original, selected: string) => ({
    id, srcObject, dataset: { selected }, currentTime: 4, getVideoPlaybackQuality: () => ({ totalVideoFrames: 200 }),
  });
  const videos = [video("old", original, "true"), video("prewarm", foreground, "false")];
  const { picture } = fixture(async (_index: number, _command: string, _flag: string, script: string) => ({
    result: await runInNewContext(Buffer.from(script, "base64").toString(), {
      window: { __channelGate: { snapshot }, __channelProbe: { objectId: (value?: { id: string }) => value?.id ?? null } },
      document: { querySelectorAll: () => videos },
    }),
  }));

  expect(await picture(0, "screen")).toMatchObject({ live: true, elementId: null, frames: 0, time: 0 });
  videos.push(video("shown", foreground, "true"));
  expect(await picture(0, "screen")).toMatchObject({ elementId: "shown", trackObjectId: "foreground", frames: 200 });
  inputs.clear();
  expect(await picture(0, "screen")).toMatchObject({ elementId: "old", trackObjectId: "original" });
  expect(await picture(0, "missing")).toMatchObject({ received: false, live: false, frames: 0 });
});

test("voice progress waits for received audio beyond local loss concealment", async () => {
  const track = { id: "voice", readyState: "live" };
  const stream = { getAudioTracks: () => [track] };
  const snapshot = () => ({ streams: new Map([["speech", stream]]) });
  let reads = 0;
  const rows = [
    // During an outage the browser still produces samples and nonzero energy.
    [10, 9600, 0], [10, 19200, 9600], [20, 28800, 19200], [30, 38400, 19200],
  ];
  const receiver = { track, getStats: () => {
    const [packetsReceived, totalSamplesReceived, concealedSamples] = rows[reads++];
    return [{ id: "rtp", type: "inbound-rtp", kind: "audio", trackIdentifier: track.id,
      packetsReceived, bytesReceived: packetsReceived * 100, totalSamplesReceived, concealedSamples, totalAudioEnergy: reads / 10 }];
  } };
  const peers = [{ connectionState: "connected", getReceivers: () => [receiver] }];
  const { audioProgressing, audioReceiving } = fixture(async (_index: number, _command: string, _flag: string, script: string) => ({
    result: await runInNewContext(Buffer.from(script, "base64").toString(), {
      window: { __channelGate: { snapshot }, __channelProbe: { peers, objectId: () => "voice" } },
    }),
  }));

  await audioProgressing(0, "speech");
  expect(reads).toBe(4);
  reads = 0;
  await audioReceiving(0, "speech");
  expect(reads).toBe(3);
});
