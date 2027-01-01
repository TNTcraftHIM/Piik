import "./fixtures/wasm-runtime";
import { afterEach, describe, expect, test, vi } from "vitest";
import { act, createElement } from "react";
import { ChannelSession } from "../src/client/channel/session";
import { ChannelPeople } from "../src/client/channel/components/ChannelPeople";
import { MemberCardActions, type PersonActions } from "../src/client/channel/components/MemberCard";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { DEFAULT_RELAY_CAPACITY, DEFAULT_ROOM_VOICE_BITRATE } from "../src/shared/core-limits";
import { setCopy } from "../src/client/ui/copy";
import type { ChannelController } from "../src/client/channel/types";
import type { ChannelSnapshot, ChannelUser } from "../src/client/channel/protocol";
import { mountReactDOM } from "./fixtures/react-dom";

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

function makeSnapshot({
  channelId, ownerId, onlineId, unlistedCreatorId, sessionId, canManage, userCount, directoryVersion,
}: {
  channelId: string; ownerId: string; onlineId: string; unlistedCreatorId?: string;
  sessionId: string; canManage: boolean; userCount: number; directoryVersion: number;
}): ChannelSnapshot {
  const users: ChannelSnapshot["users"] = [
    { id: ownerId, name: "Owner", version: profileVersion },
    { id: onlineId, name: "OnlineFriend", version: profileVersion },
    ...(unlistedCreatorId ? [{ id: unlistedCreatorId, name: "HiddenCreator", version: profileVersion, unlisted: true }] : []),
  ];
  return {
    channel: {
      id: channelId, ownerId, name: "Friends", icon: "couch",
      roomCreationPolicy: "ordinary", askUnnamedMemberName: false, hostingMode: "lightweight",
      historyWindow: 1000, userCount, directoryVersion,
      can: canManage ? ["create_room", "manage_site"] : ["create_room"],
      managedRoomIds: [], removableRooms: [],
      rooms: [{
        id: "room-1", name: "Room 1", icon: "couch", creatorId: unlistedCreatorId ?? ownerId,
        access: "public", hasPassword: false, hidden: false, can: ["read"],
        voiceBitrate: DEFAULT_ROOM_VOICE_BITRATE, relayCapacity: DEFAULT_RELAY_CAPACITY,
        relayOverride: null, participantSessionIds: [sessionId],
        historyLineage: crypto.randomUUID(), lastMessageSeq: 0, fileActivity: [], available: true,
        reading: true, capabilities: { attachments: true },
      }],
    },
    users,
    sessions: [
      { id: sessionId, userId: ownerId, online: true, ...PRODUCT_VERSION },
      { id: crypto.randomUUID(), userId: onlineId, online: true, ...PRODUCT_VERSION },
    ],
    publications: [], voice: [], subscriptions: [], pairs: [], files: [],
    watchActivities: [], watchSubscriptions: [], watchBytes: [], iceServers: [],
    invitationOrigin: "https://friends.example",
  };
}

function stubBrowserEnv() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
  vi.stubGlobal("location", new URL("https://friends.example/"));
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  vi.stubGlobal("history", { state: null, replaceState: vi.fn(), pushState: vi.fn() });
  vi.stubGlobal("WebSocket", FakeSocket);
}

describe("Offline-list directory cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("ChannelSession.hideOfflineMember sends command and retains cached profile after directory update", async () => {
    stubBrowserEnv();
    const channelId = crypto.randomUUID(), ownerId = crypto.randomUUID(), onlineId = crypto.randomUUID(), offlineId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const session = new ChannelSession();
    try {
      await session.start();
      const socket = FakeSocket.current;
      await socket.onopen?.();
      socket.receive({
        type: "welcome", ...PRODUCT_VERSION, credential: "owner-cred", sessionId,
        selfProfile: { id: ownerId, name: "Owner", avatar: null, version: profileVersion },
        state: makeSnapshot({ channelId, ownerId, onlineId, sessionId, canManage: true, userCount: 3, directoryVersion: 0 }),
      });

      const queryPromise = session.queryProfiles({});
      const queryCmd = socket.sent.at(-1)!;
      expect(queryCmd).toMatchObject({ type: "profiles" });
      socket.receive({
        type: "reply", requestId: queryCmd.requestId,
        result: {
          type: "profiles",
          profiles: [
            { id: ownerId, name: "Owner", avatar: null, version: profileVersion },
            { id: onlineId, name: "OnlineFriend", avatar: null, version: profileVersion },
            { id: offlineId, name: "OfflineFriend", avatar: null, version: profileVersion },
          ],
          total: 3, nextCursor: null,
        },
      });
      await queryPromise;
      expect(session.getSnapshot().profiles.get(offlineId)?.name).toBe("OfflineFriend");

      const hidePromise = session.hideOfflineMember(offlineId);
      const hideCmd = socket.sent.at(-1)!;
      expect(hideCmd).toMatchObject({ type: "hide_offline_member", userId: offlineId });
      socket.receive({
        type: "state",
        state: makeSnapshot({ channelId, ownerId, onlineId, sessionId, canManage: true, userCount: 2, directoryVersion: 1 }),
      });
      socket.receive({ type: "reply", requestId: hideCmd.requestId, result: { type: "done" } });
      await hidePromise;

      const view = session.getSnapshot();
      expect(view.state?.channel.userCount).toBe(2);
      expect(view.state?.channel.directoryVersion).toBe(1);
      // Retained profile remains cached for history, replies, and mentions.
      expect(view.profiles.get(offlineId)?.name).toBe("OfflineFriend");
    } finally { session.close(); }
  });

  test("directory cards include self, offer avatar preview and link only readable rooms without interaction controls", async () => {
    const { root, container, dispatch } = mountReactDOM();
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    const showPopover = vi.fn();
    vi.mocked(document.createElement).mockImplementation(tag => Object.assign(create(tag), { showPopover, getClientRects: () => [{}] }));
    // The card opens in the page's body.
    const body = document.createElement("body");
    Object.assign(document, { body });
    const state = makeSnapshot({ channelId: "channel", ownerId: "me", onlineId: "friend", sessionId: "mine",
      userCount: 2, directoryVersion: 1, canManage: false });
    state.channel.rooms[0].participantSessionIds.push(state.sessions[1].id);
    state.voice.push({ sessionId: "mine", roomId: "room-1", muted: true, deafened: false });
    state.publications.push({ id: "voice", kind: "voice", userId: "friend", sessionId: state.sessions[1].id,
      roomId: "room-1", paused: false, audience: [] });
    state.subscriptions.push("voice");
    const setVoiceMuted = vi.fn(), setVoiceVolume = vi.fn();
    const onOpenRoom = vi.fn();
    state.channel.rooms.push({ ...state.channel.rooms[0], id: "blocked", name: "Forbidden", can: [] });
    const channel = { state, self: state.users[0], sessionId: "mine", connection: "connected",
      profiles: new Map([["friend", { ...state.users[1], avatar: "data:image/png;base64,AAAA" }]]),
      streams: new Map([["voice", {}]]), voicePlaybackByUser: new Map(), setVoiceMuted, setVoiceVolume,
    } as unknown as ChannelController;
    const render = (active: boolean) => act(() => root.render(createElement(MemberCardActions.Provider, { value: { openRoom: onOpenRoom } },
      createElement(ChannelPeople, { channel, roomId: "room-1", active }))));
    const buttons = () => Array.from(container.getElementsByTagName("button")).filter(button => button.getAttribute("aria-haspopup") === "dialog");
    try {
      for (const [index, name] of ["Owner", "OnlineFriend"].entries()) {
        await render(true);
        expect(buttons()).toHaveLength(2);
        await act(() => dispatch("click", buttons()[index]));
        expect(showPopover).toHaveBeenCalledTimes(index + 1);
        const dialog = Array.from(body.getElementsByTagName("div")).find(el => el.getAttribute("role") === "dialog");
        expect(dialog?.textContent).toContain(name);
        const preview = Array.from(dialog!.getElementsByTagName("button")).some(button => button.getAttribute("aria-haspopup") === "dialog");
        expect(preview).toBe(index === 1);
        expect(dialog?.textContent).not.toContain("Forbidden");
        const room = Array.from(dialog!.getElementsByTagName("button")).find(button => button.textContent === "Room 1");
        await act(() => dispatch("click", room!));
        expect(onOpenRoom).toHaveBeenCalledWith("room-1");
        expect(setVoiceMuted).not.toHaveBeenCalled();
        expect(setVoiceVolume).not.toHaveBeenCalled();
        await render(false);
        expect(container.textContent + body.textContent).not.toContain(name);
      }
    } finally { await act(() => root.unmount()); }
  });

  test("a member card edits one's own profile and mentions anyone else, each while it can be done", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    vi.mocked(document.createElement).mockImplementation(tag => Object.assign(create(tag), { showPopover: vi.fn(), getClientRects: () => [{}] }));
    const body = document.createElement("body");
    Object.assign(document, { body });
    const state = makeSnapshot({ channelId: "channel", ownerId: "me", onlineId: "friend", sessionId: "mine",
      userCount: 2, directoryVersion: 1, canManage: true });
    const channel = { state, self: state.users[0], sessionId: "mine", connection: "connected", pending: new Set<string>(),
      profiles: new Map(), streams: new Map(), voicePlaybackByUser: new Map(),
    } as unknown as ChannelController;
    const mention = vi.fn(), editProfile = vi.fn();
    const render = (actions: PersonActions) => act(() => root.render(createElement(MemberCardActions.Provider, { value: actions },
      createElement(ChannelPeople, { channel, roomId: "room-1", active: true }))));
    const card = () => Array.from(body.getElementsByTagName("div")).find(node => node.getAttribute("role") === "dialog");
    const open = async (name: string) => {
      const person = Array.from(container.getElementsByTagName("button"))
        .find(button => button.getAttribute("aria-haspopup") === "dialog" && button.textContent?.includes(name));
      await act(() => dispatch("click", person));
      return card()!;
    };
    const action = (label: string) => Array.from(card()!.getElementsByTagName("button")).find(button => button.textContent?.includes(label));
    try {
      await render({ mention, editProfile });
      // One's own card offers one's profile and nothing to mention.
      expect((await open("Owner")).textContent).not.toContain("Mention");
      await act(() => dispatch("click", action("Edit profile")));
      expect(editProfile).toHaveBeenCalledTimes(1);
      expect(card()).toBeUndefined();

      // Anyone else's card mentions them.
      expect((await open("OnlineFriend")).textContent).not.toContain("Edit profile");
      await act(() => dispatch("click", action("Mention OnlineFriend")));
      expect(mention).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "friend", name: "OnlineFriend" }));
      expect(card()).toBeUndefined();

      // Where the page offers neither, a card is the person and the rooms they are in.
      await render({});
      expect((await open("OnlineFriend")).textContent).not.toContain("Mention");
      await act(() => root.render(null));
      await render({ editProfile });
      expect((await open("Owner")).textContent).toContain("Edit profile");
      await render({});
      expect(card()?.textContent).not.toContain("Edit profile");
    } finally { await act(() => root.unmount()); }
  });

  test("ChannelPeople gates hide control to manage_site offline non-owners, refreshes on hide, and skips unlisted creators", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    Object.assign(window, {
      setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const channelId = crypto.randomUUID(), ownerId = crypto.randomUUID(), onlineId = crypto.randomUUID();
    const offlineId = crypto.randomUUID(), unlistedCreatorId = crypto.randomUUID(), sessionId = crypto.randomUUID();
    const allProfiles: ChannelUser[] = [
      { id: ownerId, name: "Owner", avatar: null, version: profileVersion },
      { id: onlineId, name: "OnlineFriend", avatar: null, version: profileVersion },
      { id: offlineId, name: "OfflineFriend", avatar: null, version: profileVersion },
      { id: unlistedCreatorId, name: "HiddenCreator", avatar: null, version: profileVersion },
    ];
    let hidden = false;
    const hideOfflineMember = vi.fn(async (id: string) => {
      if (id === offlineId) hidden = true;
    });
    const makeChannel = (canManage: boolean, directoryVersion: number): ChannelController => ({
      state: makeSnapshot({
        channelId, ownerId, onlineId, unlistedCreatorId, sessionId,
        canManage, userCount: hidden ? 2 : 3, directoryVersion,
      }),
      self: allProfiles[0],
      sessionId,
      connection: "connected",
      pending: new Set<string>(),
      profiles: new Map(allProfiles.map(user => [user.id, user])),
      streams: new Map(),
      voicePlaybackByUser: new Map(),
      setVoiceVolume: () => {},
      setVoiceMuted: () => {},
      loadProfiles: async (ids: readonly string[]) => allProfiles.filter(u => ids.includes(u.id)),
      queryProfiles: async () => {
        const listed = allProfiles.filter(u => u.id !== unlistedCreatorId && (!hidden || u.id !== offlineId));
        return { profiles: listed, total: listed.length, nextCursor: null };
      },
      hideOfflineMember,
    } as unknown as ChannelController);

    try {
      // The live row outside the first directory page needs an avatar only while the panel is open.
      const member = makeChannel(false, 0);
      const loadProfiles = vi.spyOn(member, "loadProfiles");
      member.profiles = new Map(allProfiles.filter(user => user.id !== onlineId && user.id !== unlistedCreatorId).map(user => [user.id, user]));
      member.queryProfiles = async () => ({ profiles: [allProfiles[0], allProfiles[2]], total: 3, nextCursor: offlineId });
      const directoryRequests = vi.spyOn(member, "queryProfiles");
      const show = (active: boolean) => act(() => root.render(createElement(ChannelPeople, {
        channel: member, roomId: "room-1", active,
      })));
      await show(false);
      expect(container.textContent).not.toContain("OnlineFriend");
      expect(loadProfiles).not.toHaveBeenCalled();
      await show(true);
      expect(loadProfiles).toHaveBeenCalledWith([onlineId], expect.any(AbortSignal));
      // Non-manager sees no hide button on offline rows, and unlisted room creator does not appear in Offline.
      expect(container.textContent).toContain("OfflineFriend");
      expect(container.textContent).not.toContain("HiddenCreator");
      expect(Array.from(container.getElementsByTagName("button")).filter(b => b.getAttribute("aria-label")?.includes("Hide"))).toHaveLength(0);
      await show(false);
      expect(container.textContent).not.toContain("OfflineFriend");
      await show(true);
      expect(container.textContent).toContain("OfflineFriend");
      expect(directoryRequests).toHaveBeenCalledTimes(1);

      // A complete list of visible summaries needs no directory page, even as it changes.
      const complete = makeChannel(false, 1);
      const requests = vi.spyOn(complete, "queryProfiles");
      complete.state!.channel.userCount = 2;
      await act(() => root.render(createElement(ChannelPeople, {
        channel: complete, roomId: "room-1", active: true,
      })));
      expect(requests).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("OfflineFriend");
      expect(container.textContent).toContain("OnlineFriend");

      // Manager sees hide button ONLY on OfflineFriend (never Owner or OnlineFriend).
      await act(async () => {
        root.render(createElement(ChannelPeople, {
          channel: makeChannel(true, 0), roomId: "room-1", active: true,
        }));
        await Promise.resolve();
      });
      const hideButtons = Array.from(container.getElementsByTagName("button"))
        .filter(b => b.getAttribute("aria-label")?.includes("Hide"));
      expect(hideButtons).toHaveLength(1);
      expect(hideButtons[0].getAttribute("aria-label")).toBe("Hide OfflineFriend from offline list");

      const panel = container.getElementsByTagName("aside")[0] as unknown as HTMLElement;
      const peopleTab = document.createElement("button");
      peopleTab.setAttribute("id", "c3-people-tab");
      container.appendChild(peopleTab);
      const trigger = hideButtons[0] as unknown as HTMLButtonElement;
      const control = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("class") === "c3-person-hide-control") as unknown as HTMLDivElement;
      const body = document.createElement("body");
      Object.assign(document, { body, activeElement: trigger });
      Object.assign(control, { closest: () => panel });
      Object.assign(panel, { isConnected: true, querySelectorAll: () => [trigger] });
      const tabFocus = vi.spyOn(peopleTab, "focus");
      const list = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("class") === "c3-people-body")!;
      Object.assign(list, { scrollTop: 160 });
      let acknowledgeHide!: () => void;
      const reply = new Promise<void>(resolve => { acknowledgeHide = resolve; });
      hideOfflineMember.mockImplementationOnce(() => { hidden = true; return reply; });

      // The authority broadcasts the updated directory before acknowledging the command.
      await act(async () => {
        dispatch("click", hideButtons[0]);
        await Promise.resolve();
      });
      expect(hideOfflineMember).toHaveBeenCalledExactlyOnceWith(offlineId);

      await act(async () => {
        root.render(createElement(ChannelPeople, {
          channel: makeChannel(true, 1), roomId: "room-1", active: true,
        }));
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain("OfflineFriend");
      expect(document.getElementById(panel.getAttribute("aria-labelledby")!)).toBe(peopleTab);
      expect(Reflect.get(list, "scrollTop")).toBe(160);
      expect(tabFocus).not.toHaveBeenCalled();
      Object.assign(document, { activeElement: body });
      await act(async () => { acknowledgeHide(); });
      expect(tabFocus).toHaveBeenCalledOnce();

      // Error handling when member comes online right before hide.
      hidden = false;
      hideOfflineMember.mockRejectedValueOnce(new Error("user_online"));
      await act(async () => {
        root.render(createElement(ChannelPeople, {
          channel: makeChannel(true, 2), roomId: "room-1", active: true,
        }));
        await Promise.resolve();
      });
      const retryTrigger = Array.from(container.getElementsByTagName("button"))
        .find(b => b.getAttribute("aria-label") === "Hide OfflineFriend from offline list")!;
      await act(async () => {
        dispatch("click", retryTrigger);
        await Promise.resolve();
      });
      expect(container.textContent).toContain("This member is online or reconnecting and can’t be hidden.");
    } finally {
      await act(() => root.unmount());
    }
  });

  test("ChannelPeople withholds Hide during recovering or linked Native sessions and invalidates stale IDs on reconnect", async () => {
    setCopy({ lang: "en" });
    const { root, container } = mountReactDOM();
    Object.assign(window, {
      setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const channelId = crypto.randomUUID(), ownerId = crypto.randomUUID(), onlineId = crypto.randomUUID();
    const targetId = crypto.randomUUID(), sessionId = crypto.randomUUID();
    const allProfiles: ChannelUser[] = [
      { id: ownerId, name: "Owner", avatar: null, version: profileVersion },
      { id: onlineId, name: "OnlineFriend", avatar: null, version: profileVersion },
      { id: targetId, name: "RecoveringFriend", avatar: null, version: profileVersion },
    ];
    let targetHidden = false;
    const loadProfiles = vi.fn(async (ids: readonly string[]) => allProfiles.filter(u => ids.includes(u.id)));
    const makeChannel = ({
      connection, extraSessions, directoryVersion,
    }: {
      connection: ChannelController["connection"];
      extraSessions: ChannelSnapshot["sessions"];
      directoryVersion: number;
    }): ChannelController => {
      const base = makeSnapshot({
        channelId, ownerId, onlineId, sessionId,
        canManage: true, userCount: targetHidden ? 2 : 3, directoryVersion,
      });
      base.sessions.push(...extraSessions);
      return {
        state: base,
        self: allProfiles[0],
        sessionId,
        connection,
        pending: new Set<string>(),
        profiles: new Map(allProfiles.map(user => [user.id, user])),
        streams: new Map(),
        voicePlaybackByUser: new Map(),
        setVoiceVolume: () => {},
        setVoiceMuted: () => {},
        loadProfiles,
        queryProfiles: async () => {
          const listed = allProfiles.filter(u => !targetHidden || u.id !== targetId);
          return { profiles: listed, total: listed.length, nextCursor: null };
        },
        hideOfflineMember: async () => {},
      } as unknown as ChannelController;
    };

    try {
      // 1. Disconnected recovering session (online: false) stays under Offline but must NOT offer Hide.
      await act(async () => {
        root.render(createElement(ChannelPeople, {
          channel: makeChannel({
            connection: "connected",
            extraSessions: [{ id: crypto.randomUUID(), userId: targetId, online: false, ...PRODUCT_VERSION }],
            directoryVersion: 1,
          }),
          roomId: "room-1", active: true,
        }));
        await Promise.resolve();
      });
      expect(container.textContent).toContain("RecoveringFriend");
      expect(Array.from(container.getElementsByTagName("button")).filter(b => b.getAttribute("aria-label")?.includes("Hide"))).toHaveLength(0);

      // 2. Surviving linked Native session for the same user also withholds Hide even when Browser is gone.
      const nativeSessionId = crypto.randomUUID();
      await act(async () => {
        root.render(createElement(ChannelPeople, {
          channel: makeChannel({
            connection: "connected",
            extraSessions: [{ id: nativeSessionId, userId: targetId, online: false, ...PRODUCT_VERSION }],
            directoryVersion: 1,
          }),
          roomId: "room-1", active: true,
        }));
        await Promise.resolve();
      });
      expect(Array.from(container.getElementsByTagName("button")).filter(b => b.getAttribute("aria-label")?.includes("Hide"))).toHaveLength(0);

      // 3. Once every session for targetId retires, Hide is offered.
      await act(async () => {
        root.render(createElement(ChannelPeople, {
          channel: makeChannel({ connection: "connected", extraSessions: [], directoryVersion: 1 }),
          roomId: "room-1", active: true,
        }));
        await Promise.resolve();
      });
      expect(Array.from(container.getElementsByTagName("button")).filter(b => b.getAttribute("aria-label")?.includes("Hide"))).toHaveLength(1);

      // 4. Disconnect, hide on another client + restart server reusing directoryVersion=1, then reconnect.
      loadProfiles.mockClear();
      await act(async () => {
        root.render(createElement(ChannelPeople, {
          channel: makeChannel({ connection: "reconnecting", extraSessions: [], directoryVersion: 1 }),
          roomId: "room-1", active: true,
        }));
        await Promise.resolve();
      });
      targetHidden = true;
      await act(async () => {
        root.render(createElement(ChannelPeople, {
          channel: makeChannel({ connection: "connected", extraSessions: [], directoryVersion: 1 }),
          roomId: "room-1", active: true,
        }));
        await Promise.resolve();
      });
      // Reconnect uses the current directory without refreshing stale cached IDs.
      expect(loadProfiles).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("RecoveringFriend");
      expect(Array.from(container.getElementsByTagName("div")).filter(node => node.hasAttribute("data-user-id"))).toHaveLength(2);
    } finally {
      await act(() => root.unmount());
    }
  });

  test("a queued visibility change for a removed row cannot request its namesake's old ID", async () => {
    setCopy({ lang: "en" });
    const { root } = mountReactDOM();
    const rows = new Map<string, Element>();
    let notify!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof notify) { notify = callback; }
      observe(node: Element) { rows.set(node.getAttribute("data-user-id")!, node); }
      unobserve(node: Element) { rows.delete(node.getAttribute("data-user-id")!); }
      disconnect() { rows.clear(); }
    });
    const ownerId = crypto.randomUUID(), sessionId = crypto.randomUUID(), channelId = crypto.randomUUID();
    const old = crypto.randomUUID(), next = crypto.randomUUID();
    const owner: ChannelUser = { id: ownerId, name: "Owner", avatar: null, version: profileVersion };
    const loadProfiles = vi.fn(async () => []);
    const show = (onlineId: string, inert = false) => {
      const channel = {
        state: makeSnapshot({ channelId, ownerId, sessionId, onlineId, canManage: false, userCount: 2, directoryVersion: 0 }),
        self: owner, sessionId, connection: "connected", pending: new Set(), profiles: new Map([[ownerId, owner]]),
        loadProfiles, queryProfiles: vi.fn(),
      } as unknown as ChannelController;
      return act(() => root.render(createElement(ChannelPeople, { channel, roomId: "room-1", active: true, inert })));
    };
    try {
      await show(old);
      const removed = rows.get(old)!;
      expect(removed).toBeDefined();
      await show(next);
      expect(rows.has(old)).toBe(false);
      await act(() => notify([{ target: removed, isIntersecting: true }]));
      expect(loadProfiles).not.toHaveBeenCalled();
      await show(next, true);
      await act(() => notify([{ target: rows.get(next)!, isIntersecting: true }]));
      expect(loadProfiles).not.toHaveBeenCalled();
      await show(next);
      expect(loadProfiles).toHaveBeenCalledExactlyOnceWith([next], expect.any(AbortSignal));
    } finally {
      await act(() => root.unmount());
    }
  });

  test("ChannelPeople keeps online members visible while paging through the directory", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const channelId = crypto.randomUUID(), ownerId = crypto.randomUUID(), onlineId = crypto.randomUUID();
    const farId = crypto.randomUUID(), sessionId = crypto.randomUUID();
    const owner: ChannelUser = { id: ownerId, name: "Owner", avatar: null, version: profileVersion };
    const far: ChannelUser = { id: farId, name: "FarAway", avatar: null, version: profileVersion };
    const queryProfiles = vi.fn(async ({ after }: { after?: string }) => after
      ? { profiles: [far], total: 3, nextCursor: null }
      : { profiles: [owner], total: 3, nextCursor: ownerId });
    const channel = {
      state: makeSnapshot({ channelId, ownerId, onlineId, sessionId, canManage: false, userCount: 3, directoryVersion: 0 }),
      self: owner, sessionId, connection: "connected", pending: new Set<string>(),
      profiles: new Map([[ownerId, owner], [farId, far]]), streams: new Map(), voicePlaybackByUser: new Map(),
      setVoiceVolume: () => {}, setVoiceMuted: () => {},
      loadProfiles: async () => [], queryProfiles, hideOfflineMember: async () => {},
    } as unknown as ChannelController;
    try {
      await act(async () => {
        root.render(createElement(ChannelPeople, { channel, roomId: "room-1", active: true }));
        await Promise.resolve();
      });
      expect(container.textContent).toContain("OnlineFriend");
      expect(container.textContent).not.toContain("FarAway");
      expect(container.getElementsByTagName("input")).toHaveLength(0);
      const more = () => Array.from(container.getElementsByTagName("button")).find(button => button.textContent === "More people");
      await act(() => dispatch("click", more()!));
      expect(queryProfiles).toHaveBeenLastCalledWith({ after: ownerId }, expect.anything());
      expect(container.textContent).toContain("FarAway");
      expect(container.textContent).toContain("OnlineFriend");
      expect(more()).toBeUndefined();
    } finally {
      await act(() => root.unmount());
    }
  });
});
