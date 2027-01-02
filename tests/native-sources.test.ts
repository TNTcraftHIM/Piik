import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useNativeSources, type NativeSources } from "../src/client/channel/components/use-native-sources";
import type { ChannelController } from "../src/client/channel/types";
import { mountReactDOM } from "./fixtures/react-dom";

afterEach(() => { vi.unstubAllGlobals(); });

function Host({ channel, picker, settings = false, report }: {
  channel: Pick<ChannelController, "appConnected" | "nativeSources">; picker: boolean; settings?: boolean;
  report(sources: NativeSources, refresh: () => void): void;
}) {
  const { sources, refresh } = useNativeSources(channel, picker, settings);
  report(sources, refresh);
  return null;
}

it("stops loading the App's sources once the picker that asked for them closes", async () => {
  const { root } = mountReactDOM();
  const signals: AbortSignal[] = [];
  // The App answers only after the picker has closed, if at all.
  const channel = {
    appConnected: true,
    nativeSources: (signal?: AbortSignal) => { signals.push(signal!); return new Promise<never>(() => {}); },
  } as unknown as Pick<ChannelController, "appConnected" | "nativeSources">;
  let sources: NativeSources | undefined;
  const render = (picker: boolean) => act(() => {
    root.render(createElement(Host, { channel, picker, report: value => { sources = value; } }));
  });
  try {
    await render(true);
    expect(sources?.kind).toBe("loading");
    await render(false);
    expect(signals.map(signal => signal.aborted)).toEqual([true]);
    expect(sources?.kind).not.toBe("loading");
    await render(true);
    expect(sources?.kind).toBe("loading");
    expect(signals).toHaveLength(2);
  } finally {
    await act(() => root.unmount());
  }
});

it("keeps no answer across an App disconnect, so the App that comes back is asked again", async () => {
  const { root } = mountReactDOM();
  const signals: AbortSignal[] = [];
  // The App answers its first request at once, and nothing after it comes back.
  const channel = {
    nativeSources: (signal?: AbortSignal) => {
      signals.push(signal!);
      return signals.length === 1 ? Promise.resolve({ sources: [] }) : new Promise<never>(() => {});
    },
  };
  let shown: NativeSources["kind"][] = [];
  const render = (appConnected: boolean) => act(async () => {
    root.render(createElement(Host, { channel: { ...channel, appConnected } as unknown as Pick<ChannelController, "appConnected" | "nativeSources">,
      picker: true, report: value => { shown.push(value.kind); } }));
  });
  try {
    await render(true);
    expect(shown.at(-1)).toBe("ready");
    await render(false);
    expect(shown.at(-1)).toBe("unavailable");
    shown = [];
    await render(true);
    expect(shown).not.toContain("ready");
    expect(shown.at(-1)).toBe("loading");
    expect(signals).toHaveLength(2);
  } finally {
    await act(() => root.unmount());
  }
});

it("keeps the list a share's settings stand on while the App is asked again, and says when it did not answer", async () => {
  const { root } = mountReactDOM();
  const answers: { resolve(value: unknown): void; reject(error: Error): void }[] = [];
  const channel = { appConnected: true, nativeSources: () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }) };
  const list = (id: string) => ({ sources: [], renderEndpoints: [{ id, label: id }] });
  let shown: NativeSources | undefined, refresh = () => {};
  try {
    await act(async () => { root.render(createElement(Host, { channel: channel as unknown as Pick<ChannelController, "appConnected" | "nativeSources">,
      picker: false, settings: true, report: (value, ask) => { shown = value; refresh = ask; } })); });
    expect(shown?.kind).toBe("loading");
    await act(async () => { answers[0].resolve(list("speakers")); });
    expect(shown).toEqual({ kind: "ready", ...list("speakers") });
    await act(async () => { refresh(); });
    expect(shown).toEqual({ kind: "ready", refresh: "running", ...list("speakers") });
    await act(async () => { answers[1].reject(new Error("portal_failed")); });
    expect(shown).toEqual({ kind: "ready", refresh: "failed", ...list("speakers") });
    await act(async () => { refresh(); });
    await act(async () => { answers[2].reject(new Error("capture_worker_executable_missing")); });
    expect(shown).toEqual({ kind: "ready", refresh: "workerMissing", ...list("speakers") });
    await act(async () => { refresh(); });
    await act(async () => { answers[3].resolve(list("headset")); });
    expect(shown).toEqual({ kind: "ready", ...list("headset") });
  } finally { await act(() => root.unmount()); }
});

it("offers the browser's own sources to a picker opened without the App, and reports only a connection it lost", async () => {
  const { root } = mountReactDOM();
  // The App answers at once whenever it is connected.
  const channel = { nativeSources: () => Promise.resolve({ sources: [] }) };
  let shown: NativeSources["kind"] | undefined;
  const render = (appConnected: boolean, picker: boolean) => act(async () => {
    root.render(createElement(Host, { channel: { ...channel, appConnected } as unknown as Pick<ChannelController, "appConnected" | "nativeSources">,
      picker, report: value => { shown = value.kind; } }));
  });
  try {
    await render(false, true);
    expect(shown).toBe("browser");
    await render(true, true);
    expect(shown).toBe("ready");
    await render(false, true);
    expect(shown).toBe("unavailable");
    await render(false, false);
    expect(shown).toBe("browser");
    await render(false, true);
    expect(shown).toBe("browser");
  } finally {
    await act(() => root.unmount());
  }
});

it("shows loading from a retry after the App disconnects until the App it links lists its sources", async () => {
  const { root } = mountReactDOM();
  const signals: AbortSignal[] = [];
  let list!: (sources: unknown) => void;
  // The first connection never answers; the retry's own listing waits on the link; the App, once connected, is asked
  // again and lists when told to.
  const channel = {
    nativeSources: (signal?: AbortSignal) => {
      signals.push(signal!);
      return signals.length === 1 ? new Promise<never>(() => {}) : new Promise(resolve => { list = resolve; });
    },
  };
  let shown: NativeSources["kind"][] = [];
  let retry = () => {};
  const render = (appConnected: boolean) => act(async () => {
    root.render(createElement(Host, { channel: { ...channel, appConnected } as unknown as Pick<ChannelController, "appConnected" | "nativeSources">,
      picker: true, report: (value, refresh) => { shown.push(value.kind); retry = refresh; } }));
  });
  try {
    await render(true);
    await render(false);
    expect(shown.at(-1)).toBe("unavailable");
    shown = [];
    await act(async () => { retry(); });
    expect(new Set(shown)).toEqual(new Set(["loading"]));
    shown = [];
    await render(false);
    await render(true);
    expect(new Set(shown)).toEqual(new Set(["loading"]));
    expect(signals.map(signal => signal.aborted)).toEqual([true, true, false]);
    await act(async () => { list({ sources: [] }); });
    expect(shown.at(-1)).toBe("ready");
  } finally {
    await act(() => root.unmount());
  }
});
