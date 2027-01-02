import "./fixtures/wasm-runtime";
import { afterEach, describe, expect, test, vi } from "vitest";
import { act, createElement } from "react";
import * as appLink from "../src/client/channel/app-link";
import * as appLaunch from "../src/client/lib/app-launch";
import { ChannelSession } from "../src/client/channel/session";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { DEFAULT_RELAY_CAPACITY, DEFAULT_ROOM_VOICE_BITRATE } from "../src/shared/core-limits";
import { LauncherWorkspace } from "../src/client/components/living/LauncherWorkspace";
import { setCopy, t } from "../src/client/ui/copy";
vi.stubGlobal("document", { oninput: null, createElement: () => ({ style: {} }) });
vi.stubGlobal("window", { document });
const { mountReactDOM } = await import("./fixtures/react-dom");
vi.unstubAllGlobals();

const samplePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
const profileVersion = "0".repeat(64);

class FakeSocket {
  static OPEN = 1;
  static current: FakeSocket;
  readyState = FakeSocket.OPEN;
  onopen: (() => void | Promise<void>) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  constructor(_url: URL) { FakeSocket.current = this; }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.onclose?.(new CloseEvent("close")); }
  receive(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

function stubStorage(initial: Record<string, string> = {}, href = "https://friends.example/") {
  const store = new Map(Object.entries(initial));
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  vi.stubGlobal("location", new URL(href));
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  vi.stubGlobal("history", { state: null, replaceState: vi.fn(), pushState: vi.fn() });
  vi.stubGlobal("WebSocket", FakeSocket);
  return store;
}

describe("App-default visible profile", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("readAppDefaultProfile sends Bearer auth and fails safely on 403 or invalid JSON", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: "Ada", avatar: samplePng }), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 42 }), { status: 200 }));
    vi.stubGlobal("fetch", fetcher);

    const ok = await appLink.readAppDefaultProfile({ port: 8793, token: "secret-token" });
    expect(ok).toEqual({ name: "Ada", avatar: samplePng });
    expect(fetcher).toHaveBeenNthCalledWith(1, "http://127.0.0.1:8793/profile", expect.objectContaining({
      cache: "no-store",
      headers: { Authorization: "Bearer secret-token" },
    }));
    expect(await appLink.readAppDefaultProfile({ port: 8793, token: "secret-token" })).toBeNull();
    expect(await appLink.readAppDefaultProfile({ port: 8793, token: "secret-token" })).toBeNull();
  });

  test("App-opened first entry supplies default nickname and avatar atomically on Command::Join", async () => {
    stubStorage();
    vi.spyOn(appLaunch, "clientRuntimePort").mockReturnValue(8793);
    const discover = vi.spyOn(appLink, "discoverChannelAppHealth").mockResolvedValue({
      service: "piik-app", ...PRODUCT_VERSION, port: 8793, token: "approved-token",
    });
    const readDefault = vi.spyOn(appLink, "readAppDefaultProfile").mockResolvedValue({
      name: "Ada", avatar: samplePng,
    });
    const session = new ChannelSession();
    try {
      await session.start();
      await FakeSocket.current.onopen?.();
      expect(discover).toHaveBeenCalledWith(expect.objectContaining({ port: 8793, waitForPermission: false }));
      expect(readDefault).toHaveBeenCalledTimes(1);
      expect(FakeSocket.current.sent[0]).toMatchObject({
        type: "join",
        name: "Ada",
        avatar: samplePng,
      });
    } finally { session.close(); }
  });

  test("saved channel credential or origin-local name is preserved without querying App default", async () => {
    const cases: Array<Record<string, string>> = [
      { "piik.channel.credential": "existing-cred" },
      { "piik.channel.name": "BrowserLocal" },
    ];
    for (const initial of cases) {
      stubStorage(initial);
      vi.spyOn(appLaunch, "clientRuntimePort").mockReturnValue(8793);
      const discover = vi.spyOn(appLink, "discoverChannelAppHealth");
      const session = new ChannelSession();
      try {
        await session.start();
        await FakeSocket.current.onopen?.();
        expect(discover).not.toHaveBeenCalled();
        expect(FakeSocket.current.sent[0]).toMatchObject({
          type: "join",
          name: initial["piik.channel.name"] ?? "",
        });
        expect(FakeSocket.current.sent[0]).not.toHaveProperty("avatar");
      } finally { session.close(); }
      vi.restoreAllMocks();
    }
  });

  test("external browser adopts App default once on first App activation for an untouched guest, never overwriting manual edits", async () => {
    stubStorage();
    vi.spyOn(appLaunch, "clientRuntimePort").mockReturnValue(null);
    const readDefault = vi.spyOn(appLink, "readAppDefaultProfile").mockResolvedValue({
      name: "Ada", avatar: samplePng,
    });
    const session = new ChannelSession();
    const channelId = crypto.randomUUID(), userId = crypto.randomUUID(), sessionId = crypto.randomUUID();
    const makeState = (name: string) => ({
      channel: {
        id: channelId, ownerId: userId, name: "Friends", icon: "couch",
        roomCreationPolicy: "ordinary" as const, askUnnamedMemberName: false, hostingMode: "lightweight" as const,
        historyWindow: 1000, userCount: 1, can: ["create_room"], managedRoomIds: [], removableRooms: [],
        rooms: [{
          id: "room-1", name: "Room 1", icon: "couch", creatorId: userId, access: "public" as const,
          hasPassword: false, hidden: false, can: ["read"], voiceBitrate: DEFAULT_ROOM_VOICE_BITRATE,
          relayCapacity: DEFAULT_RELAY_CAPACITY, relayOverride: null, participantSessionIds: [sessionId],
          historyLineage: crypto.randomUUID(), lastMessageSeq: 0, fileActivity: [], available: true,
          reading: true, capabilities: { attachments: true },
        }],
      },
      users: [{ id: userId, name, version: profileVersion }],
      sessions: [{ id: sessionId, userId, online: true, ...PRODUCT_VERSION }],
      publications: [], voice: [], subscriptions: [], pairs: [], files: [],
      watchActivities: [], watchSubscriptions: [], watchBytes: [], iceServers: [],
      invitationOrigin: "https://friends.example",
    });

    try {
      await session.start();
      const siteSocket = FakeSocket.current;
      await siteSocket.onopen?.();
      expect(readDefault).not.toHaveBeenCalled();
      expect(siteSocket.sent[0]).toMatchObject({ type: "join", name: "" });
      siteSocket.receive({
        type: "welcome", ...PRODUCT_VERSION, credential: "fresh-cred", sessionId,
        selfProfile: { id: userId, name: "", avatar: null, version: profileVersion },
        state: makeState(""),
      });
      const activate = session.activateApp({
        service: "piik-app", ...PRODUCT_VERSION, port: 8793, token: "approved-token",
      });
      await vi.waitFor(() => expect(FakeSocket.current).not.toBe(siteSocket));
      const appSocket = FakeSocket.current;
      appSocket.onopen?.();
      appSocket.receive({ id: appSocket.sent.at(-1)!.id, result: { sessionId: crypto.randomUUID() } });
      await activate;
      await vi.waitFor(() => expect(siteSocket.sent.some(cmd => cmd.type === "set_profile")).toBe(true));
      expect(siteSocket.sent.find(cmd => cmd.type === "set_profile")).toMatchObject({
        type: "set_profile",
        name: "Ada",
        avatar: samplePng,
      });
    } finally { session.close(); }
  });

  test("delayed App-opened profile read waits past 400 ms on socket lifetime and aborts on close", async () => {
    vi.useFakeTimers();
    try {
      stubStorage();
      vi.spyOn(appLaunch, "clientRuntimePort").mockReturnValue(8793);
      vi.spyOn(appLink, "discoverChannelAppHealth").mockResolvedValue({
        service: "piik-app", ...PRODUCT_VERSION, port: 8793, token: "approved-token",
      });
      let resolveProfile!: (value: appLink.AppDefaultProfile | null) => void;
      let capturedSignal: AbortSignal | undefined;
      vi.spyOn(appLink, "readAppDefaultProfile").mockImplementation((_health, signal) => {
        capturedSignal = signal;
        return new Promise(resolve => { resolveProfile = resolve; });
      });

      const session = new ChannelSession();
      try {
        await session.start();
        const opening = FakeSocket.current.onopen?.();
        await vi.advanceTimersByTimeAsync(600);
        expect(capturedSignal?.aborted).toBe(false);
        expect(FakeSocket.current.sent).toHaveLength(0);
        resolveProfile({ name: "Ada", avatar: samplePng });
        await opening;
        expect(FakeSocket.current.sent[0]).toMatchObject({ type: "join", name: "Ada", avatar: samplePng });
      } finally { session.close(); }

      // Closing the session while a first-entry lookup is pending aborts its signal without joining.
      stubStorage();
      let secondSignal: AbortSignal | undefined;
      vi.spyOn(appLink, "readAppDefaultProfile").mockImplementation((_health, signal) => {
        secondSignal = signal;
        return new Promise(() => {});
      });
      const cancelled = new ChannelSession();
      await cancelled.start();
      const pendingOpen = FakeSocket.current.onopen?.();
      await vi.waitFor(() => expect(secondSignal).toBeDefined());
      cancelled.close();
      expect(secondSignal?.aborted).toBe(true);
      expect(FakeSocket.current.sent.some(cmd => cmd.type === "join")).toBe(false);
      void pendingOpen;
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(["manual", "summary", "omitted", "reconnect"])("a %s during the App default read prevents adoption", async change => {
    stubStorage();
    vi.spyOn(appLaunch, "clientRuntimePort").mockReturnValue(null);
    let resolveProfile!: (value: appLink.AppDefaultProfile | null) => void;
    let adoptionSignal: AbortSignal | undefined;
    vi.spyOn(appLink, "readAppDefaultProfile").mockImplementation((_health, signal) => {
      adoptionSignal = signal;
      return new Promise(resolve => { resolveProfile = resolve; });
    });
    const session = new ChannelSession();
    const channelId = crypto.randomUUID(), userId = crypto.randomUUID(), sessionId = crypto.randomUUID();
    const state = {
      channel: {
        id: channelId, ownerId: userId, name: "Friends", icon: "couch",
        roomCreationPolicy: "ordinary" as const, askUnnamedMemberName: false, hostingMode: "lightweight" as const,
        historyWindow: 1000, userCount: 1, can: ["create_room"], managedRoomIds: [], removableRooms: [],
        rooms: [{
          id: "room-1", name: "Room 1", icon: "couch", creatorId: userId, access: "public" as const,
          hasPassword: false, hidden: false, can: ["read"], voiceBitrate: DEFAULT_ROOM_VOICE_BITRATE,
          relayCapacity: DEFAULT_RELAY_CAPACITY, relayOverride: null, participantSessionIds: [sessionId],
          historyLineage: crypto.randomUUID(), lastMessageSeq: 0, fileActivity: [], available: true,
          reading: true, capabilities: { attachments: true },
        }],
      },
      users: [{ id: userId, name: "", version: profileVersion }],
      sessions: [{ id: sessionId, userId, online: true, ...PRODUCT_VERSION }],
      publications: [], voice: [], subscriptions: [], pairs: [], files: [],
      watchActivities: [], watchSubscriptions: [], watchBytes: [], iceServers: [],
      invitationOrigin: "https://friends.example",
    };

    try {
      await session.start();
      const siteSocket = FakeSocket.current;
      await siteSocket.onopen?.();
      siteSocket.receive({
        type: "welcome", ...PRODUCT_VERSION, credential: "fresh-cred", sessionId,
        selfProfile: { id: userId, name: "", avatar: null, version: profileVersion },
        state,
      });
      const activate = session.activateApp({
        service: "piik-app", ...PRODUCT_VERSION, port: 8793, token: "approved-token",
      });
      await vi.waitFor(() => expect(FakeSocket.current).not.toBe(siteSocket));
      const appSocket = FakeSocket.current;
      appSocket.onopen?.();
      appSocket.receive({ id: appSocket.sent.at(-1)!.id, result: { sessionId: crypto.randomUUID() } });
      await activate;
      await vi.waitFor(() => expect(adoptionSignal).toBeDefined());

      if (change === "reconnect") {
        session.reconnect();
        const replacement = FakeSocket.current;
        await replacement.onopen?.();
        expect(replacement.sent[0]).toMatchObject({ type: "join", credential: "fresh-cred", sessionId });
        replacement.receive({
          type: "welcome", ...PRODUCT_VERSION, credential: "fresh-cred", sessionId,
          selfProfile: { id: userId, name: "", avatar: null, version: profileVersion },
          state,
        });
        expect(session.getSnapshot().connection).toBe("connected");
        resolveProfile({ name: "Ada", avatar: samplePng });
        await Promise.resolve();
        await Promise.resolve();
        expect(replacement.sent.some(cmd => cmd.type === "set_profile")).toBe(false);
        expect(adoptionSignal?.aborted).toBe(true);
        return;
      }

      if (change !== "manual") {
        // Another session changed only the picture while the default read was in flight.
        const version = "1".repeat(64);
        siteSocket.receive({ type: "state", state: { ...state, users: [{ id: userId, name: "", version }] } });
        expect(session.getSnapshot().profiles.has(userId)).toBe(false);
        if (change === "omitted") {
          const query = siteSocket.sent.find(cmd => cmd.type === "profiles" && cmd.omitAvatars === true);
          expect(query).toMatchObject({ ids: [userId] });
          siteSocket.receive({ type: "reply", requestId: query!.requestId, result: {
            type: "profiles", profiles: [{ id: userId, name: "", avatar: null, version }],
            omittedAvatars: [userId], total: 1, nextCursor: null,
          } });
          await vi.waitFor(() => expect(session.getSnapshot().profiles.get(userId)?.avatarUnread).toBe("waiting"));
        }
        expect(session.getSnapshot().self).toMatchObject({ id: userId, name: "", avatar: null, version });
        resolveProfile({ name: "Ada", avatar: samplePng });
        await Promise.resolve();
        await Promise.resolve();
        expect(siteSocket.sent.some(cmd => cmd.type === "set_profile")).toBe(false);
        return;
      }

      // Submit a manual edit while GET /profile is still pending and withhold the channel ack.
      const manualEdit = session.updateProfile({ name: "Manual" });
      expect(adoptionSignal?.aborted).toBe(true);
      resolveProfile({ name: "Ada", avatar: samplePng });
      await Promise.resolve();
      await Promise.resolve();

      const setProfileCalls = siteSocket.sent.filter(cmd => cmd.type === "set_profile");
      expect(setProfileCalls).toHaveLength(1);
      expect(setProfileCalls[0]).toMatchObject({ type: "set_profile", name: "Manual" });
      siteSocket.receive({ type: "reply", requestId: setProfileCalls[0].requestId, result: { type: "done" } });
      await manualEdit;
    } finally { session.close(); }
  });

  test("existing unnamed owner entering via owner bootstrap without credential skips late guest adoption", async () => {
    stubStorage({}, "https://friends.example/#owner=owner-bootstrap-key");
    vi.spyOn(appLaunch, "clientRuntimePort").mockReturnValue(null);
    const readDefault = vi.spyOn(appLink, "readAppDefaultProfile").mockResolvedValue({
      name: "Ada", avatar: samplePng,
    });
    const session = new ChannelSession();
    const channelId = crypto.randomUUID(), ownerId = crypto.randomUUID(), sessionId = crypto.randomUUID();
    const state = {
      channel: {
        id: channelId, ownerId, name: "Friends", icon: "couch",
        roomCreationPolicy: "ordinary" as const, askUnnamedMemberName: false, hostingMode: "lightweight" as const,
        historyWindow: 1000, userCount: 1, can: ["create_room", "manage_site"], managedRoomIds: [], removableRooms: [],
        rooms: [],
      },
      users: [{ id: ownerId, name: "", version: profileVersion }],
      sessions: [{ id: sessionId, userId: ownerId, online: true, ...PRODUCT_VERSION }],
      publications: [], voice: [], subscriptions: [], pairs: [], files: [],
      watchActivities: [], watchSubscriptions: [], watchBytes: [], iceServers: [],
      invitationOrigin: "https://friends.example",
    };
    try {
      await session.start();
      const siteSocket = FakeSocket.current;
      await siteSocket.onopen?.();
      expect(siteSocket.sent[0]).toMatchObject({ type: "join", ownerKey: "owner-bootstrap-key" });
      siteSocket.receive({
        type: "welcome", ...PRODUCT_VERSION, credential: "owner-cred", sessionId,
        selfProfile: { id: ownerId, name: "", avatar: null, version: profileVersion },
        state,
      });
      const activate = session.activateApp({
        service: "piik-app", ...PRODUCT_VERSION, port: 8793, token: "approved-token",
      });
      await vi.waitFor(() => expect(FakeSocket.current).not.toBe(siteSocket));
      const appSocket = FakeSocket.current;
      appSocket.onopen?.();
      appSocket.receive({ id: appSocket.sent.at(-1)!.id, result: { sessionId: crypto.randomUUID() } });
      await activate;
      await Promise.resolve();
      expect(readDefault).not.toHaveBeenCalled();
      expect(siteSocket.sent.some(cmd => cmd.type === "set_profile")).toBe(false);
    } finally { session.close(); }
  });

  test("LauncherWorkspace renders bottom-left default profile strip and reuses the shared profile editor dialog", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    Object.assign(document, { body: container });
    const baseCreate = vi.mocked(document.createElement).getMockImplementation()!;
    vi.mocked(document.createElement).mockImplementation(((name: string) => {
      const el = baseCreate(name) as HTMLElement & { showModal?: () => void; close?: () => void };
      if (name === "dialog") { el.showModal = () => {}; el.close = () => {}; }
      return el;
    }) as typeof document.createElement);
    Object.assign(window, {
      innerWidth: 1280,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    });
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const saved = vi.fn(async () => {});
    try {
      await act(() => root.render(createElement(LauncherWorkspace, {
        header: { appVersion: "3.0", appControl: null, diagnostics: false },
        directory: () => null,
        onAddBookmark: () => {}, onSettings: () => {},
        stage: "off",
        invitationForm: createElement("div"),
        startAction: createElement("button", { type: "button" }, "Start"), siteActions: null,
        profile: { name: "", avatar: null, ready: true, busy: false, onSave: saved },
      })));
      const buttons = Array.from(container.getElementsByTagName("button"));
      const trigger = buttons.find(button => button.getAttribute("aria-label") === "Guest Default profile");
      expect(trigger).toBeDefined();
      expect(trigger?.textContent).toContain("Guest");
      await act(() => dispatch("click", trigger!));
      const dialog = container.getElementsByTagName("dialog")[0];
      expect(dialog).toBeDefined();
      expect(dialog.textContent).toContain(t("en", "client.launcher.defaultProfileHint"));
      const input = dialog.getElementsByTagName("input")[0];
      expect(input).toBeDefined();
      expect(input.value).toBe("");
      const form = dialog.getElementsByTagName("form")[0];
      await act(() => {
        dispatch("change", Object.assign(input, { type: "text", value: "Ada" }));
      });
      await act(async () => {
        dispatch("submit", form);
        await Promise.resolve();
      });
      expect(saved).toHaveBeenCalledWith({ name: "Ada", avatar: undefined });
    } finally {
      await act(() => root.unmount());
    }
  });
});
