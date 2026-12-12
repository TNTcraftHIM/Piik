type Sink = { sinkId?: unknown; setSinkId?: (device: string) => Promise<void> };
type Output = { setDevice(id: string): Promise<void>; applied(): void; failed: boolean };
const targets = new Map<Sink, Output>();
const events = new EventTarget();
let selected = "";
let requested: { id: string } | undefined;
let changeFailed = false;
let deviceMissing = false;
let pending = Promise.resolve();

// Output choice and device observation live for the page; players register only their sinks.
const devices = globalThis.navigator?.mediaDevices;
devices?.addEventListener("devicechange", () => {
  pending = pending.then(async () => {
    if (!selected) return;
    const available = await devices.enumerateDevices();
    deviceMissing = !available.some(device => device.kind === "audiooutput" && device.deviceId === selected);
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
  get failed() { return changeFailed || deviceMissing || [...targets.values()].some(output => output.failed); },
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
    let waiting = !!sink.setSinkId && !!(selected || requested?.id || sink.sinkId);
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
        if (selected || sink.sinkId) await output.setDevice(selected);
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
          const available = await devices.enumerateDevices();
          deviceMissing = !available.some(device => device.kind === "audiooutput" && device.deviceId === id);
        } else if (selected !== id) deviceMissing = false;
        selected = id;
        changeFailed = false;
      } catch (error) {
        await Promise.all(changed.map(async output => {
          try { await output.setDevice(selected); output.applied(); }
          catch { output.failed = true; }
        }));
        changeFailed = true;
        throw error;
      } finally {
        if (requested === request) requested = undefined;
        events.dispatchEvent(new Event("change"));
      }
    });
    pending = change.catch(() => {});
    return change;
  }
};
