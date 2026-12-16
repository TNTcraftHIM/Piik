import "./fixtures/wasm-runtime";
import { afterEach, describe, expect, test, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { protectFormComposition } from "../src/client/ui/shortcut-key";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { useChannel } from "../src/client/channel/use-channel";
import { ChannelSession } from "../src/client/channel/session";
import { ChannelConversation } from "../src/client/channel/conversation";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { DEFAULT_RELAY_CAPACITY, DEFAULT_ROOM_VOICE_BITRATE } from "../src/shared/core-limits";
import { messageSchema, type ChannelCommand, type ChannelSnapshot } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import type { WatchMedia } from "../src/client/channel/watch-media";

describe("Tier 1B frontend hygiene regressions", () => {
  afterEach(() => vi.unstubAllGlobals());
  const stubBrowserGlobals = () => {
    const location = { hash: "", pathname: "/", search: "", origin: "https://friends.example", href: "https://friends.example/" };
    const localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    const history = { state: null, replaceState: vi.fn(), pushState: vi.fn() };
    vi.stubGlobal("location", location);
    vi.stubGlobal("localStorage", localStorage);
    vi.stubGlobal("sessionStorage", localStorage);
    vi.stubGlobal("history", history);
    return { location, localStorage, history };
  };
  test("protectFormComposition handler suppresses Enter and Escape when event reports isComposing or keyCode 229", () => {
    const cases: Array<{ key: string; isComposing: boolean; keyCode: number; blocked: boolean }> = [
      { key: "Enter", isComposing: true, keyCode: 13, blocked: true },
      { key: "Enter", isComposing: false, keyCode: 229, blocked: true },
      { key: "Escape", isComposing: true, keyCode: 27, blocked: true },
      { key: "Escape", isComposing: false, keyCode: 229, blocked: true },
      { key: "Enter", isComposing: false, keyCode: 13, blocked: false },
      { key: "Escape", isComposing: false, keyCode: 27, blocked: false },
      { key: "a", isComposing: true, keyCode: 229, blocked: false },
    ];
    for (const item of cases) {
      const preventDefault = vi.fn();
      protectFormComposition({
        key: item.key,
        nativeEvent: { isComposing: item.isComposing, keyCode: item.keyCode },
        preventDefault,
      });
      expect(preventDefault).toHaveBeenCalledTimes(item.blocked ? 1 : 0);
    }
  });

  test("WatchPlayer.presentation returns a stable frozen external presentation when media has none", () => {
    const media = {
      presentation: undefined,
      listen: () => () => {},
      readState: () => ({ position: 0, paused: true, rate: 1, readyState: 0, ended: false, duration: null }),
      apply: async () => {},
      close: () => {},
    } as unknown as WatchMedia;
    const player = new WatchPlayer("room-1", false, media, () => {});
    try {
      const first = player.presentation;
      const second = player.presentation;
      expect(first).toBe(second);
      expect(first).toEqual({ kind: "external" });
      expect(Object.isFrozen(first)).toBe(true);
    } finally {
      player.close();
    }
  });

  test("persisted pagehide/pageshow preserves paged-away same-owner history while a different identity Welcome evicts it", async () => {
    const { location, localStorage } = stubBrowserGlobals();
    class FakeSocket {
      static OPEN = 1;
      static current: FakeSocket;
      readyState = FakeSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      sent: Array<Record<string, unknown>> = [];
      constructor(_url: URL) { FakeSocket.current = this; }
      send(data: string) { this.sent.push(JSON.parse(data)); }
      close() { this.readyState = 3; this.onclose?.(); }
      receive(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
    }
    const view = Object.assign(new EventTarget(), {
      HTMLIFrameElement: class {},
      location,
      localStorage,
    });
    const doc = Object.assign(new EventTarget(), {
      nodeType: 9, defaultView: view, activeElement: null, visibilityState: "visible",
    });
    vi.stubGlobal("window", Object.assign(view, { document: doc }));
    vi.stubGlobal("document", doc);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const historyLineage = crypto.randomUUID();
    const hostSessionId = crypto.randomUUID(), bindingId = crypto.randomUUID();
    const profileVersion = "0".repeat(64);
    const makeState = (channelId: string, userId: string, sessionId: string, name: string): ChannelSnapshot => ({
      channel: {
        id: channelId,
        ownerId: userId,
        name: "Friends",
        icon: "couch",
        roomCreationPolicy: "ordinary",
        askUnnamedMemberName: false,
        hostingMode: "lightweight",
        historyWindow: 1000,
        userCount: 1,
        can: ["create_room", "manage_site"],
        managedRoomIds: [],
        removableRooms: [],
        rooms: [{
          id: "room-1",
          name: "Room 1",
          icon: "couch",
          creatorId: userId,
          access: "public",
          hasPassword: false,
          hidden: false,
          can: ["read", "manage", "moderate", "remove"],
          voiceBitrate: DEFAULT_ROOM_VOICE_BITRATE,
          relayCapacity: DEFAULT_RELAY_CAPACITY,
          relayOverride: null,
          participantSessionIds: [sessionId],
          historyLineage,
          lastMessageSeq: 10,
          fileActivity: [],
          available: true,
          reading: true,
          capabilities: { attachments: true },
          delivery: { hostSessionId, bindingId },
        }],
      },
      users: [{ id: userId, name, version: profileVersion }],
      sessions: [{ id: sessionId, userId, online: true, ...PRODUCT_VERSION }],
      publications: [],
      voice: [],
      subscriptions: [],
      pairs: [],
      files: [],
      watchActivities: [],
      watchSubscriptions: [],
      watchBytes: [],
      iceServers: [],
      invitationOrigin: "https://friends.example",
    });

    const initial = new ChannelSession();
    const pendingConversation: Array<ChannelCommand & { requestId: string }> = [];
    const conversation = (initial as unknown as { conversation: ChannelConversation }).conversation;
    vi.spyOn(conversation, "send").mockImplementation(async (command, requestId) => {
      pendingConversation.push({ ...command, requestId });
    });
    const deliver = (value: unknown) => (initial as unknown as { receiveConversation(record: unknown): void }).receiveConversation(value);

    const root = createRoot(Object.assign(new EventTarget(), {
      nodeType: 1, tagName: "DIV", ownerDocument: doc,
    }) as unknown as HTMLElement);
    let controller!: ChannelController;
    function Harness() {
      controller = useChannel(initial);
      return null;
    }

    const channelId = crypto.randomUUID();
    const userA = crypto.randomUUID(), sessionA1 = crypto.randomUUID(), sessionA2 = crypto.randomUUID();
    const userB = crypto.randomUUID(), sessionB = crypto.randomUUID();
    const olderMessage = messageSchema.parse({
      id: crypto.randomUUID(), seq: 2, userId: userA, text: "older paged-away message", time: 1000,
      attachments: [], reactions: { revision: 0, counts: {} },
    });

    try {
      await act(async () => { root.render(createElement(Harness)); });
      await act(async () => { await vi.waitFor(() => expect(FakeSocket.current).toBeDefined()); });
      const firstSocket = FakeSocket.current;
      await act(async () => {
        await firstSocket.onopen?.();
        firstSocket.receive({
          type: "welcome", ...PRODUCT_VERSION, credential: "cred-a", sessionId: sessionA1,
          selfProfile: { id: userA, name: "Ada", avatar: null, version: profileVersion },
          state: makeState(channelId, userA, sessionA1, "Ada"),
        });
      });
      expect(controller.connection).toBe("connected");

      // Load a paged-away historical window through the real RoomReader via loadMessage.
      const browse = firstSocket.sent.findLast(command => command.type === "browse" && command.active);
      if (browse) {
        await act(async () => {
          firstSocket.receive({ type: "reply", requestId: browse.requestId, result: { type: "done" } });
        });
      }
      await act(async () => {
        const loading = initial.loadMessage("room-1", 2);
        await vi.waitFor(() => expect(pendingConversation.some(cmd => cmd.type === "history" && cmd.before === 3)).toBe(true));
        const histReq = pendingConversation.findLast(cmd => cmd.type === "history" && cmd.before === 3)!;
        deliver({
          roomId: "room-1", bindingId, sender: hostSessionId, recipient: sessionA1, requestId: histReq.requestId,
          role: "record",
          record: {
            type: "history_page", parts: ["inlineImages"], messages: [olderMessage],
            hasMore: true, oldestSeq: 2, before: 3,
          },
        });
        await loading;
      });
      expect(controller.messagesByRoom["room-1"]?.map(m => m.seq)).toEqual([2]);
      expect(controller.historyByRoom["room-1"]?.atLatest).toBe(false);

      // Persisted pagehide closes the transport; identity-owned paged-away history survives.
      await act(async () => {
        view.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
      });
      expect(controller.connection).toBe("closed");
      expect(controller.messagesByRoom["room-1"]?.map(m => m.seq)).toEqual([2]);
      expect(controller.historyByRoom["room-1"]?.atLatest).toBe(false);

      // Persisted pageshow restarts the same session; same-owner Welcome retains the paged-away history window.
      await act(async () => {
        view.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
        await vi.waitFor(() => expect(FakeSocket.current).not.toBe(firstSocket));
      });
      const resumedSocket = FakeSocket.current;
      await act(async () => {
        await resumedSocket.onopen?.();
        resumedSocket.receive({
          type: "welcome", ...PRODUCT_VERSION, credential: "cred-a", sessionId: sessionA2,
          selfProfile: { id: userA, name: "Ada", avatar: null, version: profileVersion },
          state: makeState(channelId, userA, sessionA2, "Ada"),
        });
      });
      expect(controller.connection).toBe("connected");
      expect(controller.messagesByRoom["room-1"]?.map(m => m.seq)).toEqual([2]);
      expect(controller.historyByRoom["room-1"]?.atLatest).toBe(false);

      // A Welcome for a different identity evicts the prior owner's history, readers, and playback overrides cleanly.
      await act(async () => {
        resumedSocket.receive({
          type: "welcome", ...PRODUCT_VERSION, credential: "cred-b", sessionId: sessionB,
          selfProfile: { id: userB, name: "Bea", avatar: null, version: profileVersion },
          state: makeState(channelId, userB, sessionB, "Bea"),
        });
      });
      expect(controller.messagesByRoom["room-1"]).toBeUndefined();
      expect(controller.historyByRoom["room-1"]).toBeUndefined();
      expect(controller.voicePlaybackByUser.size).toBe(0);
      expect(controller.readByRoom["room-1"]).toBe(10);
    } finally {
      await act(async () => { root.unmount(); });
      initial.close();
      vi.unstubAllGlobals();
    }
  });

  test("useChannel clearError dismisses manualError from domain_restore_unconfirmed without auto-reconnecting", async () => {
    const { location, localStorage } = stubBrowserGlobals();
    const view = Object.assign(new EventTarget(), {
      HTMLIFrameElement: class {},
      location,
      localStorage,
    });
    const doc = Object.assign(new EventTarget(), {
      nodeType: 9, defaultView: view, activeElement: null, visibilityState: "visible",
    });
    vi.stubGlobal("window", Object.assign(view, { document: doc }));
    vi.stubGlobal("document", doc);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    const initial = new ChannelSession();
    vi.spyOn(initial, "start").mockImplementation(() => {});
    vi.spyOn(initial, "close").mockImplementation(() => {});
    const clearSessionError = vi.spyOn(initial, "clearError");
    vi.spyOn(initial, "withDomainBackup").mockImplementation(async work => work());
    vi.spyOn(initial, "prepareDomainRestore").mockResolvedValue({
      account: { roomId: "" },
      identity: { channelId: "c", userId: "u", credential: "cred" },
      submit: async () => { throw new Error("domain_restore_unconfirmed"); },
    } as unknown as Awaited<ReturnType<ChannelSession["prepareDomainRestore"]>>);

    const root = createRoot(Object.assign(new EventTarget(), {
      nodeType: 1, tagName: "DIV", ownerDocument: doc,
    }) as unknown as HTMLElement);
    let controller!: ChannelController;
    function Harness() {
      controller = useChannel(initial);
      return null;
    }

    try {
      await act(async () => { root.render(createElement(Harness)); });
      const initialClear = controller.clearError;
      let caught: unknown;
      await act(async () => {
        try {
          await controller.restoreDomainBackup(new File([], "backup.json"));
        } catch (error) {
          caught = error;
        }
      });
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("domain_restore_unconfirmed");
      expect(controller.error).toBe("domain_restore_unconfirmed");
      expect(controller.clearError).toBe(initialClear);

      await act(async () => { controller.clearError(); });
      expect(controller.error).toBeNull();
      expect(clearSessionError).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { root.unmount(); });
      vi.unstubAllGlobals();
    }
  });
});
