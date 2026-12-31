import { readRoomPreferences } from "../lib/room-preferences";

type Sink = { sinkId?: unknown; setSinkId?: (device: string) => Promise<void> };
type Output = { setDevice(id: string): Promise<void>; applied(): void; failed: boolean };
const targets = new Map<Sink, Output>();
const events = new EventTarget();
let selected = "";
// The device chosen on an earlier page. Until an output here accepts it, a missing or refused device
// means the system default without a failure.
let saved = readRoomPreferences("playbackDeviceId");
let requested: { id: string } | undefined;
let deviceMissing = false;
let pending = Promise.resolve();

// Output choice and device observation live for the page; players register only their sinks.
const devices = globalThis.navigator?.mediaDevices;
async function listed(id: string): Promise<boolean> {
  return (await devices!.enumerateDevices()).some(device => device.kind === "audiooutput" && device.deviceId === id);
}
async function restoreSaved(): Promise<void> {
  const id = saved, outputs = [...targets.values()];
  if (!await listed(id)) selected = "";
  else if (selected !== id) {
    try { for (const output of outputs) await output.setDevice(id); }
    catch { await Promise.all(outputs.map(output => output.setDevice("").catch(() => {}))); return; }
    selected = id;
    if (outputs.length) saved = "";
  }
  events.dispatchEvent(new Event("change"));
}
devices?.addEventListener("devicechange", () => {
  pending = pending.then(async () => {
    if (saved) return restoreSaved();
    if (!selected) return;
    deviceMissing = !await listed(selected);
    if (!deviceMissing) for (const output of [...targets.values()]) {
      if (!output.failed) continue;
      try { await output.setDevice(selected); output.applied(); }
      catch { continue; }
    }
    events.dispatchEvent(new Event("change"));
  }).catch(() => {});
});

export const playbackOutput = {
  get selected() { return selected; },
  get failed() { return deviceMissing || [...targets.values()].some(output => output.failed); },
  failedFor(target: HTMLMediaElement | AudioContext | null | undefined) {
    const output = target && targets.get(target as Sink);
    return !!output && (output.failed || deviceMissing);
  },
  subscribe(listener: () => void) {
    events.addEventListener("change", listener);
    return () => events.removeEventListener("change", listener);
  },
  attach(target: HTMLMediaElement | AudioContext) {
    const sink = target as Sink;
    let resolve!: () => void;
    const ready = new Promise<void>(done => { resolve = done; });
    let waiting = !!sink.setSinkId && !!(selected || requested?.id || sink.sinkId || (saved && devices));
    const output: Output = {
      failed: false,
      // Voice stream replacement can register the same element again during a switch.
      async setDevice(id) {
        if (targets.get(sink) !== output) return;
        try { await sink.setSinkId!(id); }
        catch (error) { if (targets.get(sink) === output) throw error; }
      },
      applied() { waiting = false; output.failed = false; resolve(); },
    };
    const detach = Object.assign(() => {
      const wasFailed = output.failed;
      if (targets.get(sink) === output) targets.delete(sink);
      output.applied();
      if (wasFailed) events.dispatchEvent(new Event("change"));
    }, { ready, getWaiting: () => waiting });
    if (!waiting) resolve();
    if (!sink.setSinkId) return detach;
    targets.set(sink, output);
    pending = pending.then(async () => {
      try {
        if (selected || sink.sinkId) await output.setDevice(selected).catch(async error => {
          if (!saved) throw error;
          selected = "";
          events.dispatchEvent(new Event("change"));
          await output.setDevice("");
        });
        if (selected && targets.get(sink) === output) saved = "";
        output.applied();
      } catch { output.failed = true; events.dispatchEvent(new Event("change")); }
    });
    return detach;
  },
  choose(id: string) {
    const request = requested = { id };
    const change = pending.then(async () => {
      const changed: Output[] = [];
      try {
        for (const output of [...targets.values()]) {
          await output.setDevice(id);
          changed.push(output);
        }
        for (const output of changed) output.applied();
        if (deviceMissing && selected === id && devices) {
          // Reapplying the same sink ID may resolve without checking the device.
          deviceMissing = !await listed(id);
        } else if (selected !== id) deviceMissing = false;
        selected = id;
        saved = "";
      } catch (error) {
        await Promise.all(changed.map(async output => {
          try { await output.setDevice(selected); output.applied(); }
          catch { output.failed = true; }
        }));
        throw error;
      } finally {
        if (requested === request) requested = undefined;
        events.dispatchEvent(new Event("change"));
      }
    });
    pending = change.catch(() => {});
    return change;
  },
  /** Plays on the device chosen on an earlier page once the browser lists it. */
  restore() {
    pending = pending.then(() => saved && devices ? restoreSaved() : undefined).catch(() => {});
  },
};
playbackOutput.restore();
