import { afterEach, expect, test, vi } from "vitest";
import { MicrophoneInput } from "../src/client/media/microphone-input";

const input = (deviceId: string, label: string) => ({ kind: "audioinput", deviceId, label });
const desk = input("desk", "Desk Microphone"), headset = input("headset", "Headset Microphone");
const systemDefault = ({ label }: typeof desk) => input("default", `Default - ${label}`);

class Track {
  kind = "audio";
  readyState = "live";
  contentHint = "";
  onended: (() => void) | null = null;
  constructor(readonly label: string, private readonly deviceId = "default") {}
  getSettings() { return { deviceId: this.deviceId }; }
  stop = vi.fn(() => { this.readyState = "ended"; });
}
const media = (track: Track) => ({ getAudioTracks: () => [track], getTracks: () => [track] }) as unknown as MediaStream;

/** A microphone of the system default, in a browser that lists `devices` and opens the first of them. */
function microphone(...devices: Array<typeof desk>) {
  const permission = { state: "granted" }, asked = { default: true };
  const mediaDevices = Object.assign(new EventTarget(), { enumerateDevices: async () => devices });
  vi.stubGlobal("navigator", { mediaDevices, permissions: { query: async () => permission } });
  const opened: Track[] = [];
  const open = vi.fn(async (_signal: AbortSignal) => {
    const track = new Track(devices[0]!.label);
    opened.push(track);
    return media(track);
  });
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  const output = new Track("output"), raw = new Track(devices[0]!.label);
  const context = { audioWorklet: { addModule: async () => {} }, currentTime: 0, state: "running", close: async () => {}, createGain: () => ({ ...node(), gain: { value: 1 } }),
    createAnalyser: node, createMediaStreamSource: vi.fn(node), createMediaStreamDestination: () => ({ ...node(), stream: media(output) }) };
  // Its owner closes a microphone that ended.
  const ended = vi.fn((_reason: string) => microphone.close());
  const captured = media(raw);
  const microphone: MicrophoneInput = new MicrophoneInput(captured, context as unknown as AudioContext, 1, () => asked.default ? open : undefined, ended);
  const list = (...next: Array<typeof desk>) => { devices = next; mediaDevices.dispatchEvent(new Event("devicechange")); };
  const unplug = (track: Track, ...next: Array<typeof desk>) => { track.readyState = "ended"; devices = next; track.onended?.(); };
  return { microphone, captured, raw, output, opened, open, ended, list, unplug, permission, asked };
}
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => vi.unstubAllGlobals());

test("the default microphone follows the system to a new default and ignores other devices", async () => {
  const { microphone: mic, raw, output, opened, ended, list } = microphone(systemDefault(desk), desk);
  list(systemDefault(desk), desk, headset);
  await settled();
  expect(opened).toEqual([]);
  list(systemDefault(headset), desk, headset);
  await vi.waitFor(() => expect(raw.stop).toHaveBeenCalledOnce());
  expect(opened.map(track => track.label)).toEqual(["Default - Headset Microphone"]);
  expect([output.readyState, ended.mock.calls]).toEqual(["live", []]);
  mic.close();
  expect(opened[0]!.stop).toHaveBeenCalledOnce();
});

test("the default microphone goes on with the next default after its device was unplugged", async () => {
  const { microphone: mic, raw, output, opened, ended, list, unplug } = microphone(systemDefault(headset), headset, desk);
  unplug(raw, systemDefault(desk), desk);
  list(systemDefault(desk), desk);
  await vi.waitFor(() => expect(raw.stop).toHaveBeenCalledOnce());
  await settled();
  expect(opened.at(-1)).toMatchObject({ label: "Default - Desk Microphone", readyState: "live" });
  expect(opened.filter(track => track.readyState === "live")).toHaveLength(1);
  expect([output.readyState, ended.mock.calls]).toEqual(["live", []]);
  mic.close();
});

// The microphone was chosen, or is muted in every room.
test("a microphone that is not asked for as the default opens nothing, and ends with its device", async () => {
  const { microphone: mic, raw, opened, open, ended, list, unplug, asked } = microphone(systemDefault(desk), desk);
  asked.default = false;
  list(systemDefault(headset), desk, headset);
  await settled();
  expect(open).not.toHaveBeenCalled();
  asked.default = true;
  await mic.follow();
  expect(opened.map(track => track.label)).toEqual(["Default - Headset Microphone"]);
  expect(raw.stop).toHaveBeenCalledOnce();
  asked.default = false;
  unplug(opened[0]!, systemDefault(desk), desk);
  expect(ended).toHaveBeenCalledExactlyOnceWith("microphone_unavailable");
  await settled();
  expect(open).toHaveBeenCalledOnce();
});

test.each([
  ["no microphone is left", "granted", [], "microphone_not_found"],
  ["permission is denied", "denied", [systemDefault(desk), desk], "microphone_unavailable"],
  ["the permission was taken back", "prompt", [systemDefault(desk), desk], "microphone_unavailable"],
] as const)("a lost default microphone ends without a question when %s", async (_case, state, left, reason) => {
  const { raw, open, ended, unplug, permission } = microphone(systemDefault(headset), headset);
  permission.state = state;
  unplug(raw, ...left);
  await vi.waitFor(() => expect(ended).toHaveBeenCalledExactlyOnceWith(reason));
  expect(open).not.toHaveBeenCalled();
});

test.each(["closed", "muted", "permission withdrawn", "another device picked"])("a default still being opened is dropped once the microphone is %s", async change => {
  const { microphone: mic, raw, open, ended, unplug, list, asked, permission } = microphone(systemDefault(headset), headset, desk);
  let grant!: (stream: MediaStream) => void;
  open.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  unplug(raw, systemDefault(desk), desk);
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  const late = new Track("Default - Desk Microphone"), picked = new Track("Desk Microphone", "desk");
  if (change === "permission withdrawn") permission.state = "prompt";
  if (change === "closed") mic.close();
  if (change === "muted") { asked.default = false; void mic.follow(); }
  if (change === "another device picked") { asked.default = false; await mic.configure(media(picked), false); }
  grant(media(late));
  await vi.waitFor(() => expect(late.stop).toHaveBeenCalledOnce());
  list(systemDefault(headset), headset);
  await settled();
  expect(open).toHaveBeenCalledOnce();
  expect(ended.mock.calls).toEqual(change === "muted" || change === "permission withdrawn" ? [["microphone_unavailable"]] : []);
  expect(picked.stop).not.toHaveBeenCalled();
});

test("a microphone closed as its replacement arrives opens no other one", async () => {
  const { microphone: mic, raw, opened, open, unplug } = microphone(systemDefault(headset), headset, desk);
  open.mockImplementationOnce(async () => { queueMicrotask(() => mic.close()); const track = new Track("late"); opened.push(track); return media(track); });
  unplug(raw, systemDefault(desk), desk);
  await vi.waitFor(() => expect(opened[0]?.stop).toHaveBeenCalledOnce());
  await mic.follow();
  await settled();
  expect(open).toHaveBeenCalledOnce();
});

vi.mock("../src/client/lib/verified-asset", () => ({ sameOriginAssetUrl: (path: string) => path, compileVerifiedWasm: async () => ({}) }));

test.each(["initial", "opening", "picked", "closed"])("default changes while RNNoise starts (%s)", async action => {
  let ready!: () => void;
  vi.stubGlobal("AudioWorkletNode", class {
    connect() {}
    disconnect() {}
    port = { postMessage() {}, close() {}, onmessage: null as null | ((event: { data: string }) => void) };
    constructor() { ready = () => this.port.onmessage?.({ data: "ready" }); }
  });
  const { microphone: mic, captured, raw, ended, opened, list, open, asked } = microphone(systemDefault(headset), headset);
  const picked = new Track("Desk Microphone", "desk");
  try {
    const configuring = mic.configure(action === "picked" ? media(picked) : captured, true);
    await vi.waitFor(() => expect(ready).toBeDefined());
    if (action === "opening") {
      let grant!: (stream: MediaStream) => void;
      open.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
      list(systemDefault(desk), desk);
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      ready();
      await configuring;
      const next = new Track("Default - Desk Microphone");
      grant(media(next));
      await settled();
      expect(next.stop).not.toHaveBeenCalled();
      expect(raw.stop).toHaveBeenCalledOnce();
      return;
    }
    list(systemDefault(desk), desk);
    await settled();
    list(systemDefault(headset), headset);
    await settled();
    if (action === "closed") {
      mic.close();
      ready();
      await expect(configuring).rejects.toThrow();
      expect(opened.every(track => track.readyState === "ended")).toBe(true);
    } else {
      ready();
      await configuring;
      if (action === "picked") asked.default = false;
      expect(raw.stop).toHaveBeenCalledOnce();
      expect(picked.stop).not.toHaveBeenCalled();
      expect(opened.filter(track => track.readyState === "live")).toHaveLength(action === "picked" ? 0 : 1);
    }
    expect(open).toHaveBeenCalledTimes(2);
    expect(ended).not.toHaveBeenCalled();
  } finally { mic.close(); }
});

test("a second change supersedes a pending grant without reopening on close", async () => {
  const { microphone: mic, raw, open, unplug, list, ended } = microphone(systemDefault(headset), headset);
  let grant!: (stream: MediaStream) => void;
  open.mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }));
  unplug(raw, systemDefault(desk), desk);
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  list(systemDefault(headset), headset);
  await settled();
  const late = new Track("Default - Desk Microphone");
  grant(media(late));
  await settled();
  expect(late.stop).toHaveBeenCalledOnce();
  mic.close();
  await settled();
  expect(open).toHaveBeenCalledTimes(2);
  expect(ended).not.toHaveBeenCalled();
});
