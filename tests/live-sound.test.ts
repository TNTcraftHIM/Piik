import { setPictureAudio } from "../src/client/media/screen-audio";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ChannelMedia } from "../src/client/channel/media";
import { keepPlaying, liveSound, type SoundCount } from "../src/client/media/live-sound";

const steps: string[] = [];
const leaves: (() => void)[] = [];

function player(name: string, tagName = "VIDEO", sound = true) {
  const tracks = sound ? [{ id: name, readyState: "live" }] : [];
  const element = { tagName, paused: false, readyState: 4, error: null as object | null,
    srcObject: { getAudioTracks: () => [...tracks],
      removeTrack: (track: typeof tracks[number]) => { tracks.splice(tracks.indexOf(track), 1); steps.push(`${name} gives up`); },
      addTrack: (track: typeof tracks[number]) => { tracks.push(track); steps.push(`${name} returns`); } } } as unknown as HTMLMediaElement;
  const start = vi.fn(), leave = liveSound.join(element, start);
  leaves.push(leave);
  return { element, start, leave };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const leave of leaves.splice(0)) leave();
  vi.advanceTimersByTime(60_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  steps.length = 0;
});

test("sound that one element plays starts again by itself once, then waits for the person", () => {
  const picture = player("picture");
  expect(liveSound.broken(picture.element)).toBe(true);
  expect(liveSound.lost).toBe(false);
  vi.advanceTimersByTime(60_000);
  expect(liveSound.broken(picture.element)).toBe(true);
  vi.advanceTimersByTime(100);
  expect(liveSound.broken(picture.element)).toBe(false);
  expect(liveSound.lost).toBe(true);
});

test("a player without receiver statistics checks a manual retry once and then sleeps", async () => {
  const voice = player("voice", "AUDIO");
  expect(vi.getTimerCount()).toBe(0);
  liveSound.broken(voice.element);
  liveSound.broken(voice.element);
  expect(vi.getTimerCount()).toBe(0);
  liveSound.retry();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(liveSound.lost).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

test("a broken shared output changes nothing for the others until the person asks, then all return in one step", async () => {
  const changed = vi.fn(), unsubscribe = liveSound.subscribe(changed);
  const picture = player("picture"), voice = player("voice", "AUDIO"), silent = player("silent", "VIDEO", false);
  liveSound.retry();
  expect(steps).toEqual([]);
  expect(liveSound.broken(picture.element)).toBe(true);
  expect(liveSound.lost).toBe(false);
  expect(liveSound.broken(picture.element)).toBe(false);
  expect(liveSound.lost).toBe(true);
  expect(steps).toEqual([]);
  expect(voice.start).not.toHaveBeenCalled();

  liveSound.retry();
  expect(steps).toEqual(["voice gives up", "picture gives up", "voice returns", "picture returns"]);
  expect(silent.start).toHaveBeenCalledOnce();
  // Every key asks again.
  liveSound.retry();
  expect(steps).toHaveLength(4);
  expect(liveSound.lost).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(liveSound.lost).toBe(false);
  expect(changed).toHaveBeenCalledTimes(2);
  unsubscribe();
});

test("an output that is still broken keeps the sound lost and can be asked for again", async () => {
  player("picture");
  const voice = player("voice", "AUDIO");
  liveSound.broken(voice.element); liveSound.broken(voice.element);
  liveSound.retry();
  vi.advanceTimersByTime(40);
  expect(liveSound.broken(voice.element)).toBe(true);
  steps.length = 0;
  liveSound.retry();
  expect(steps).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(liveSound.lost).toBe(true);
  // An element that still has its error reports no other, so it returns last.
  Object.assign(voice.element, { error: {} });
  steps.length = 0;
  liveSound.retry();
  expect(steps.slice(-2)).toEqual(["picture returns", "voice returns"]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(liveSound.lost).toBe(false);
});

test("the sound is no longer lost once nobody holds the broken output", async () => {
  const picture = player("picture"), voice = player("voice", "AUDIO");
  liveSound.broken(voice.element);
  voice.leave(); picture.leave();
  expect(liveSound.lost).toBe(false);

  const alone = player("alone", "VIDEO", false);
  liveSound.broken(alone.element); liveSound.broken(alone.element);
  expect(liveSound.lost).toBe(true);
  player("friend", "AUDIO");
  expect(alone.start).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(liveSound.lost).toBe(false);
});

test("an element whose error returns goes on without its sound until the person asks", () => {
  player("picture");
  const voice = player("voice", "AUDIO");
  expect(liveSound.broken(voice.element)).toBe(true);
  expect(liveSound.broken(voice.element)).toBe(false);
  vi.advanceTimersByTime(60_000);
  expect(liveSound.broken(voice.element)).toBe(false);
  liveSound.retry();
  expect(liveSound.broken(voice.element)).toBe(true);
});

function received(tracks: string[]) {
  const element = { tagName: tracks.includes("video") ? "VIDEO" : "AUDIO", error: null, srcObject: null, readyState: 1 } as unknown as HTMLMediaElement;
  const all = tracks.map(kind => Object.assign(new EventTarget(), { kind, readyState: "live" }));
  const source = Object.assign(new EventTarget(), {
    getVideoTracks: () => all.filter(track => track.kind === "video"), getAudioTracks: () => all.filter(track => track.kind === "audio"),
  }) as unknown as MediaStream;
  const load = vi.fn(), sound = keepPlaying(element, source, load);
  leaves.push(sound.leave);
  return { element, source, load, sound, change: (kind: string | null) => {
    all.splice(0, all.length, ...all.filter(track => track.kind === "video"), ...kind ? [Object.assign(new EventTarget(), { kind, readyState: "live" })] : []);
    source.dispatchEvent(new Event(kind ? "addtrack" : "removetrack"));
  } };
}

test("a picture without sound neither asks for the sound again nor keeps it lost", () => {
  const alone = player("alone", "VIDEO", false);
  liveSound.broken(alone.element); liveSound.broken(alone.element);
  const silent = received(["video"]);
  expect(alone.start).not.toHaveBeenCalled();
  silent.change("audio");
  expect(alone.start).toHaveBeenCalledOnce();
  liveSound.broken(silent.element);
  silent.change(null);
  alone.leave();
  expect(liveSound.lost).toBe(false);
});

test("a forwarded voice loads again by itself once", () => {
  player("picture", "VIDEO", false);
  const { element, source, load, sound } = received(["audio"]);
  sound.broken();
  expect(load).toHaveBeenCalledExactlyOnceWith(source);
  sound.broken();
  expect(load).toHaveBeenCalledOnce();
  expect(liveSound.lost).toBe(true);
  Object.assign(element, { error: {} });
  liveSound.retry();
  expect(load).toHaveBeenCalledTimes(2);
});

/** Packets keep arriving at 50 a second; the output takes them while `works`. */
function output(works = true) {
  const state = { works, arriving: true };
  const pc = {} as RTCPeerConnection;
  const counts = new Map<string, SoundCount>();
  const beat = setInterval(() => {
    for (const count of counts.values()) { if (state.arriving) count.arrived += 5; if (state.works) count.taken += 4_800; }
  }, 100);
  const read = vi.fn(async (tracks: ReadonlySet<string>) => new Map([...tracks].map(id => {
    if (!counts.has(id)) counts.set(id, { pc, id, ssrc: 1, arrived: 0, taken: 0 });
    return [id, { ...counts.get(id)! }] as const;
  })));
  const stop = liveSound.listen(read);
  leaves.push(() => { stop(); clearInterval(beat); });
  return Object.assign(state, { read, pc });
}

test("an output that falls silent without an error opens again by itself", async () => {
  const sound = output(), picture = player("picture"), voice = player("voice", "AUDIO");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(steps).toEqual([]);
  sound.works = false;
  picture.start.mockImplementation(() => { sound.works = true; });
  await vi.advanceTimersByTimeAsync(9_000);
  expect(steps).toEqual(["voice gives up", "picture gives up", "voice returns", "picture returns"]);
  expect(voice.start).toHaveBeenCalledOnce();
  expect(liveSound.lost).toBe(false);
});

test("an error that silences the others opens the output again a second later, without telling the person", async () => {
  const changed = vi.fn(), unsubscribe = liveSound.subscribe(changed);
  const sound = output(), picture = player("picture");
  player("voice", "AUDIO");
  await vi.advanceTimersByTimeAsync(5_000);
  sound.works = false;
  picture.start.mockImplementation(() => { sound.works = true; });
  expect(liveSound.broken(picture.element)).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(steps).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(steps).toHaveLength(4);
  expect(changed).not.toHaveBeenCalled();
  unsubscribe();
});

test("the person is told once an output opened again stays silent, and until it is heard", async () => {
  const sound = output();
  player("picture"); player("voice", "AUDIO");
  await vi.advanceTimersByTimeAsync(6_000);
  sound.works = false;
  await vi.advanceTimersByTimeAsync(9_000);
  expect(liveSound.lost).toBe(true);
  expect(steps).toHaveLength(4);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(steps).toHaveLength(4);
  liveSound.retry();
  expect(steps).toHaveLength(8);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(liveSound.lost).toBe(true);
  expect(steps).toHaveLength(8);
  sound.works = true;
  await vi.advanceTimersByTimeAsync(3_000);
  expect(liveSound.lost).toBe(false);
});

test("an output that takes over two seconds to open again never tells the person", async () => {
  const changed = vi.fn(), unsubscribe = liveSound.subscribe(changed);
  const sound = output(), picture = player("picture");
  await vi.advanceTimersByTimeAsync(6_000);
  sound.works = false;
  picture.start.mockImplementation(() => { setTimeout(() => { sound.works = true; }, 2_500); });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(picture.start).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
  unsubscribe();
});

test("a reading that returns after the person asked again says nothing of the new output", async () => {
  const sound = output();
  player("picture");
  await vi.advanceTimersByTimeAsync(6_000);
  sound.works = false;
  await vi.advanceTimersByTimeAsync(9_000);
  expect(liveSound.lost).toBe(true);
  const changed = vi.fn(), unsubscribe = liveSound.subscribe(changed);
  let late = (_counts: Map<string, SoundCount>) => {};
  sound.read.mockImplementationOnce(() => new Promise(done => { late = done; }));
  await vi.advanceTimersByTimeAsync(3_000);
  liveSound.retry();
  late(new Map([["picture", { pc: sound.pc, id: "picture", ssrc: 1, arrived: 1e6, taken: 1e9 }]]));
  await vi.advanceTimersByTimeAsync(9_000);
  expect(changed).not.toHaveBeenCalled();
  unsubscribe();
});

test("what one call had to do does not keep the next one from opening its output again", async () => {
  const sound = output(false), first = player("first", "AUDIO");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(liveSound.lost).toBe(true);
  first.leave();
  const second = player("second", "AUDIO");
  second.start.mockImplementation(() => { sound.works = true; });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(second.start).toHaveBeenCalledOnce();
  expect(liveSound.lost).toBe(false);
});

test.each(["a missing count", "a new player", "a new track", "a player replaced during the reading", "a track played anew during the reading"] as const)(
  "one silent sound does not speak for the page beside %s", async beside => {
    const sound = output(), read = sound.read.getMockImplementation()!;
    player("silent");
    let other = player("other", "AUDIO");
    await vi.advanceTimersByTimeAsync(6_100);
    const before = await sound.read.mock.results.at(-1)!.value;
    if (beside === "a new player") player("late", "AUDIO");
    if (beside === "a new track") {
      const stream = other.element.srcObject as MediaStream, [track] = stream.getAudioTracks();
      stream.removeTrack(track); stream.addTrack({ id: "changed", readyState: "live" } as MediaStreamTrack);
    }
    sound.read.mockImplementationOnce(async tracks => {
      const counts = new Map([...await read(tracks)].map(([id, count]) => [id, { ...count, taken: before.get(id)?.taken ?? 0 }] as const));
      if (beside === "a missing count") counts.delete("other");
      if (beside.endsWith("during the reading")) {
        const stream = other.element.srcObject;
        other.leave();
        other = player("other", "AUDIO");
        if (beside === "a track played anew during the reading") Object.assign(other.element, { srcObject: stream });
      }
      return counts;
    });
    steps.length = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(steps).toEqual([]);
    expect(liveSound.lost).toBe(false);
  });

test("a sound that left takes its reading and its next look with it", async () => {
  const sound = output(false), read = sound.read.getMockImplementation()!, first = player("voice", "AUDIO");
  await vi.advanceTimersByTimeAsync(2_000);
  let finish = () => {};
  sound.read.mockImplementationOnce(tracks => new Promise(done => { finish = async () => done(await read(tracks)); }));
  await vi.advanceTimersByTimeAsync(2_000);
  first.leave();
  const next = player("voice", "AUDIO");
  finish();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(next.start).not.toHaveBeenCalled();
  next.leave();
  const reads = sound.read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sound.read).toHaveBeenCalledTimes(reads);
});

test.each(["resolve", "reject"])("errors across turns need only one fresh reading after a slow sample (%s)", async end => {
  const sound = output(), voice = player("voice", "AUDIO");
  let settle!: () => void;
  const promise = new Promise<Map<string, SoundCount>>((resolve, reject) => {
    settle = () => end === "resolve" ? resolve(new Map()) : reject(new Error("stats unavailable"));
  });
  sound.read.mockImplementationOnce(() => promise);
  await vi.advanceTimersByTimeAsync(1);
  for (let i = 0; i < 4; i++) {
    liveSound.broken(voice.element);
    await vi.advanceTimersByTimeAsync(80);
  }
  player("latest", "AUDIO");
  expect.soft(sound.read).toHaveBeenCalledOnce();
  settle();
  await vi.advanceTimersByTimeAsync(1);
  expect(sound.read).toHaveBeenCalledTimes(2);
  expect(sound.read).toHaveBeenLastCalledWith(new Set(["voice", "latest"]));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(sound.read).toHaveBeenCalledTimes(3);
  expect(steps).toEqual([]);
});

test.each(["listener", "last player"])("a stalled reading cannot own the next output after the %s leaves", async end => {
  let finish!: () => void;
  const promise = new Promise<Map<string, SoundCount>>(resolve => { finish = () => resolve(new Map()); });
  const read = vi.fn(async () => new Map<string, SoundCount>()).mockImplementationOnce(() => promise);
  const stop = liveSound.listen(read);
  leaves.push(stop);
  const voice = player("voice", "AUDIO");
  await vi.advanceTimersByTimeAsync(1);
  liveSound.broken(voice.element);
  if (end === "listener") {
    stop();
    leaves.push(liveSound.listen(read));
    stop(); // A late cleanup from the old listener does not own the replacement.
  } else {
    voice.leave();
    player("next", "AUDIO");
  }
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(2);
  finish();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(steps).toEqual([]);
});

test("errors that come together are followed by one reading", async () => {
  const sound = output(), all = Array.from({ length: 80 }, (_, index) => player(`voice ${index}`, "AUDIO"));
  await vi.advanceTimersByTimeAsync(4_000);
  sound.read.mockClear();
  for (const { element } of all) liveSound.broken(element);
  await vi.advanceTimersByTimeAsync(900);
  expect(sound.read).toHaveBeenCalledOnce();
});

test.each(["paused", "before its picture", "no packets", "uncounted"] as const)("sound that is not played yet is not taken for a silent output: %s", async state => {
  const sound = output(false), picture = player("picture");
  if (state === "paused") Object.assign(picture.element, { paused: true });
  if (state === "before its picture") Object.assign(picture.element, { readyState: 0 });
  if (state === "no packets") sound.arriving = false;
  if (state === "uncounted") sound.read.mockImplementation(async () => new Map());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(steps).toEqual([]);
  expect(liveSound.lost).toBe(false);
});

test("sound heard from others does not hide one that goes on without its own", async () => {
  const sound = output(), picture = player("picture"), voice = player("voice", "AUDIO");
  liveSound.broken(picture.element); liveSound.broken(picture.element);
  Object.assign(picture.element, { error: {} });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(sound.works).toBe(true);
  expect(liveSound.lost).toBe(true);
  expect(voice.start).not.toHaveBeenCalled();
});

test.each(["steady", "healthy", "connection", "report", "ssrc", "packets reset", "samples reset", "overlap"] as const)(
  "one stalled receiver needs comparable audio counters on both connections (%s)", async scenario => {
    const media = new ChannelMedia(vi.fn(), vi.fn());
    leaves.push(liveSound.listen(tracks => media.soundCounts(tracks)));
    const picture = player("picture"), voice = player("voice", "AUDIO");
    const peer = (element: HTMLMediaElement) => {
      const [track] = (element.srcObject as MediaStream).getAudioTracks();
      const row = { type: "inbound-rtp", kind: "audio", trackIdentifier: track.id, id: "inbound", ssrc: 1,
        packetsReceived: 100, jitterBufferEmittedCount: 96_000 };
      const rows = [row];
      return { row, rows, transport: { pc: {
        getReceivers: () => [{ track }], getStats: async () => new Map(rows.map(row => [row.id, row])),
      } } };
    };
    const stalled = peer(picture.element), other = peer(voice.element);
    const peers = new Map([["picture", stalled], ["voice", other]]);
    Object.assign(media, { peers });
    await vi.advanceTimersByTimeAsync(10);
    stalled.row.packetsReceived += 150;
    if (scenario === "connection") peers.set("voice", peer(voice.element));
    if (scenario === "report") other.row.id = "replacement";
    if (scenario === "ssrc") other.row.ssrc++;
    if (scenario === "packets reset") other.row.packetsReceived = 50;
    if (scenario === "samples reset") other.row.jitterBufferEmittedCount = 48_000;
    if (scenario === "healthy") other.row.jitterBufferEmittedCount += 960;
    if (scenario === "overlap") other.rows.push({ ...other.row, ssrc: 2, id: "replacement" });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(voice.start).toHaveBeenCalledTimes(scenario === "steady" ? 1 : 0);
    if (scenario === "steady") return;
    if (scenario === "overlap") {
      other.rows.pop();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(voice.start).not.toHaveBeenCalled();
    }
    // The next comparable interval can still prove a real stall.
    stalled.row.packetsReceived += 150;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(voice.start).toHaveBeenCalledOnce();
  });

test("a pending read cannot restart the output after its listener is replaced", async () => {
  const voice = player("voice", "AUDIO");
  const pc = {} as RTCPeerConnection;
  const counts = (arrived: number) => new Map([["voice", { pc, id: "voice", ssrc: 1, arrived, taken: 0 }]]);
  let finish!: (value: ReturnType<typeof counts>) => void;
  const old = vi.fn(async () => counts(0));
  const stop = liveSound.listen(old);
  leaves.push(stop);
  await vi.advanceTimersByTimeAsync(0);
  old.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(3_000);
  stop();
  const current = vi.fn(async () => counts(0));
  leaves.push(liveSound.listen(current));
  finish(counts(150));
  await vi.advanceTimersByTimeAsync(0);
  expect(voice.start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(current).toHaveBeenCalled();
});

test("cleanup of an old listener cannot stop a newer listener", async () => {
  player("voice", "AUDIO");
  const old = liveSound.listen(async () => undefined);
  const current = vi.fn(async () => new Map());
  leaves.push(liveSound.listen(current));
  old();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(current).toHaveBeenCalled();
});

test("a late error after the last sound leaves cannot schedule more checks", async () => {
  const old = player("voice", "AUDIO");
  old.leave();
  liveSound.broken(old.element);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(vi.getTimerCount()).toBe(0);
  expect(liveSound.lost).toBe(false);
});

test("an old removal cannot unregister the same element's new binding", async () => {
  const first = player("voice", "AUDIO");
  const next = vi.fn();
  leaves.push(liveSound.join(first.element, next));
  first.leave();
  liveSound.broken(first.element);
  liveSound.broken(first.element);
  liveSound.retry();
  expect(first.start).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledOnce();
});

test("the person can retry again while another player keeps changing", async () => {
  output(false);
  const voice = player("voice", "AUDIO");
  let other = player("first");
  liveSound.broken(voice.element);
  liveSound.broken(voice.element);
  liveSound.retry();
  expect(voice.start).toHaveBeenCalledOnce();
  for (let i = 0; i < 6; i++) {
    await vi.advanceTimersByTimeAsync(900);
    other.leave();
    other = player("replacement-" + i);
  }
  expect(liveSound.lost).toBe(true);
  liveSound.retry();
  expect(voice.start).toHaveBeenCalledTimes(2);
  expect(other.start).toHaveBeenCalledOnce();
});

function remotePicture() {
  class Stream extends EventTarget {
    constructor(private tracks: MediaStreamTrack[]) { super(); }
    getVideoTracks() { return this.tracks.filter(track => track.kind === "video"); }
    getAudioTracks() { return this.tracks.filter(track => track.kind === "audio"); }
    addTrack(track: MediaStreamTrack) { this.tracks.push(track); }
    removeTrack(track: MediaStreamTrack) { this.tracks = this.tracks.filter(other => other !== track); }
  }
  vi.stubGlobal("MediaStream", Stream);
  const track = (kind: string) => Object.assign(new EventTarget(), { kind, readyState: "live" }) as unknown as MediaStreamTrack;
  const source = new Stream([track("video")]) as unknown as MediaStream;
  const element = { tagName: "VIDEO", readyState: 1, srcObject: source } as unknown as HTMLVideoElement;
  const load = vi.fn((stream: MediaStream) => { element.srcObject = stream; });
  const sound = keepPlaying(element, source, load);
  leaves.push(sound.leave);
  const audio = track("audio");
  const playing = () => (element.srcObject as MediaStream).getAudioTracks();
  return { element, source, audio, other: track("audio"), sound, load, playing, replace: (next?: MediaStreamTrack) => setPictureAudio(source, next ? [next] : []) };
}

test.each(["remove", "end", "replace", "retry", "voice", "leave"] as const)(
  "an initially silent picture follows only its current sound after fallback (%s)", async action => {
    const { source, audio, other, sound, load, playing, replace } = remotePicture();
    replace(audio);
    sound.broken(); sound.broken();
    expect(playing()).toHaveLength(0);
    expect(liveSound.lost).toBe(true);
    if (action === "remove") {
      replace();
      expect(liveSound.lost).toBe(false);
      replace(audio);
    } else if (action === "end") {
      Object.assign(audio, { readyState: "ended" });
      audio.dispatchEvent(new Event("ended"));
      expect(liveSound.lost).toBe(false);
      replace(other);
    } else if (action === "replace") {
      replace(other);
    } else if (action === "voice") player("voice", "AUDIO");
    else if (action === "retry") liveSound.retry();
    else {
      liveSound.retry();
      sound.leave();
      replace();
      replace(audio);
      expect(liveSound.lost).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      return;
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(liveSound.lost).toBe(false);
    expect(playing()).toEqual(source.getAudioTracks());
    expect(load).toHaveBeenCalledTimes(2);
  });

test("a failed track can rejoin while another track stays on the source", async () => {
  const { source, audio, other, sound, playing } = remotePicture();
  setPictureAudio(source, [audio, other]);
  sound.broken(); sound.broken();
  setPictureAudio(source, [other]);
  expect(playing()).toHaveLength(0);
  setPictureAudio(source, [other, audio]);
  expect(playing()).toContain(audio);
});

test("a sound change that unmounts the picture cannot reload it", async () => {
  const { sound, load, audio, replace } = remotePicture();
  replace(audio);
  sound.broken();
  const unsubscribe = liveSound.subscribe(sound.leave);
  try {
    sound.broken();
    expect(load).toHaveBeenCalledOnce();
    expect(liveSound.lost).toBe(false);
  } finally { unsubscribe(); }
});

test("an error cannot restart a relay retired by the sound change", async () => {
  const other = player("other");
  liveSound.broken(other.element);
  const { sound, load } = received(["audio"]);
  const unsubscribe = liveSound.subscribe(sound.leave);
  try {
    sound.broken();
    expect(load).not.toHaveBeenCalled();
    sound.broken();
    expect(load).not.toHaveBeenCalled();
  } finally { unsubscribe(); sound.leave(); }
});

test("two live outputs cannot restart one another on every error", async () => {
  const a = player("a", "AUDIO"), b = player("b", "AUDIO");
  const starts = [a, b].map(() => 0);
  for (let i = 0; i < 10; i++) {
    const { element } = i % 2 ? b : a;
    Object.assign(element, { error: { code: 3 } });
    if (liveSound.broken(element)) starts[i % 2]++;
    await vi.advanceTimersByTimeAsync(40);
  }
  expect(liveSound.lost).toBe(true);
  expect(starts).toEqual([1, 1]);
});

test("a failed manual check cannot keep reloading a shared element", async () => {
  const a = player("a", "AUDIO");
  player("b");
  liveSound.broken(a.element); liveSound.broken(a.element);
  liveSound.retry();
  let starts = 0;
  for (let i = 0; i < 10; i++) {
    await vi.advanceTimersByTimeAsync(40);
    if (liveSound.broken(a.element)) starts++;
    liveSound.retry();
  }
  expect(a.start).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(600);
  expect(liveSound.lost).toBe(true);
  liveSound.retry();
  expect(a.start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(liveSound.lost).toBe(false);
  expect(starts).toBeLessThanOrEqual(1);
});

test("a retired element cannot poison a new room's manual sound check", async () => {
  const old = player("old", "AUDIO");
  old.leave();
  const current = player("new");
  player("voice", "AUDIO");
  liveSound.broken(current.element); liveSound.broken(current.element);
  liveSound.retry();
  await vi.advanceTimersByTimeAsync(400);
  liveSound.broken(old.element);
  await vi.advanceTimersByTimeAsync(600);
  expect(liveSound.lost).toBe(false);
});

test("leaving the last owner cancels its manual check before another room joins", async () => {
  const old = player("old"), voice = player("voice", "AUDIO");
  liveSound.broken(old.element);
  liveSound.retry();
  await vi.advanceTimersByTimeAsync(400);
  old.leave(); voice.leave();
  const next = player("next");
  expect(liveSound.lost).toBe(false);
  expect(liveSound.broken(next.element)).toBe(true);
  await vi.advanceTimersByTimeAsync(600);
  expect(liveSound.lost).toBe(false);
});
