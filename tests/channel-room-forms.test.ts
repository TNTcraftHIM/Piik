import { act, createElement, type KeyboardEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelSiteSettings } from "../src/client/channel/components/ChannelSiteSettings";
import * as identityImages from "../src/client/channel/identity-image";
import { ChannelIdentityImageInput } from "../src/client/channel/components/ChannelIdentity";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { BackupControls } from "../src/client/channel/components/BackupControls";
import * as downloads from "../src/client/lib/download";
import { ChannelRoomCreateDialog, ChannelRoomSettingsDialog } from "../src/client/channel/components/ChannelRoomControls";
import { LanguageControl } from "../src/client/components/living/LanguageControl";
import { ChannelRoomEntry, ChannelUnlistedRoomEntry, RoomLinkForm } from "../src/client/channel/components/ChannelRoomEntry";
import { protectRoomComposition } from "../src/client/channel/components/room-form-interaction";
import { RoomCreationInterrupted } from "../src/client/channel/room-creation";
import { useRoomManagement } from "../src/client/pages/room-workspace/use-room-management";
import { memberName } from "../src/client/channel/member-name";
import { say, setCopy } from "../src/client/ui/copy";
import type { ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import type { RoomArchiveInspection } from "../src/client/channel/backup-archive";

// React detects text-input support when the DOM client first loads.
const inputDocument = { oninput: null, createElement: () => ({ style: {} }) };
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
Object.defineProperty(globalThis, "document", { configurable: true, value: inputDocument });
Object.defineProperty(globalThis, "window", { configurable: true, value: { document: inputDocument } });
const { mountReactDOM } = await import("./fixtures/react-dom").finally(() => {
  if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
  else Reflect.deleteProperty(globalThis, "document");
  if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

vi.mock("../src/client/channel/components/ChannelSettingsDialog", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/client/channel/components/ChannelSettingsDialog")>();
  return { ...actual, ChannelSettingsDialog: ({ children, onClose }: { children: ReactNode; onClose(): void }) =>
    createElement("div", null, children, createElement("button", { type: "button", onClick: onClose }, "Dismiss settings fixture")) };
});

const submitButton = (markup: string) => markup.match(/<button\b[^>]*\btype="submit"[^>]*>/g);

test.each(["Enter", "Escape"])("%s leaves the active composition in charge", key => {
  const preventDefault = vi.fn();
  const dispatch = (isComposing: boolean, keyCode: number) =>
    protectRoomComposition({ key, preventDefault, nativeEvent: { isComposing, keyCode } } as unknown as KeyboardEvent<HTMLFormElement>);
  dispatch(false, key === "Enter" ? 13 : 27);
  expect(preventDefault).not.toHaveBeenCalled();
  dispatch(true, key === "Enter" ? 13 : 27);
  dispatch(false, 229);
  expect(preventDefault).toHaveBeenCalledTimes(2);
});

test("room creation asks only what the room is and who may enter, and validates the create action", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const dialog = (pending = new Set<string>(), self = { id: "alice", name: "Alice" }) => createElement(ChannelRoomCreateDialog, {
    channel: { connection: "connected", pending, self } as unknown as ChannelController, creationPolicy: "ordinary",
    onClose() {}, onCreated() {},
  });
  const markup = renderToStaticMarkup(dialog());
  expect(markup).not.toContain('name="relay-capacity"');
  expect(markup).not.toContain('name="audioBitrate"');
  const markupSubmit = submitButton(markup);
  expect(markupSubmit).toHaveLength(1);
  expect(markupSubmit?.[0]).not.toContain("disabled");
  expect(markupSubmit?.[0]).toContain(`form="${markup.match(/<form\b[^>]*\bid="([^"]+)"/)?.[1]}"`);
  try {
    await act(() => root.render(dialog()));
    const submit = Array.from(container.getElementsByTagName("button")).filter(button => button.getAttribute("type") === "submit");
    expect(submit).toHaveLength(1);
    expect(submit[0].hasAttribute("disabled")).toBe(false);
    expect(submit[0].getAttribute("form")).toBe(container.getElementsByTagName("form")[0].getAttribute("id"));

    const name = Array.from(container.getElementsByTagName("input")).find(input => input.hasAttribute("required"))!;
    expect(name).toHaveProperty("value", say("room.create.defaultName", { name: "Alice" }));
    const select = vi.fn();
    Object.assign(name, { select });
    await act(() => dispatch("focusin", name));
    await act(() => dispatch("focusin", name));
    expect(select).toHaveBeenCalledOnce();
    const enterName = (value: string) => act(() => dispatch("change", Object.assign(name, { type: "text", value })));
    await enterName("Garden");
    expect(submit[0].hasAttribute("disabled")).toBe(false);
    await act(() => root.render(dialog(new Set(), { id: "alice", name: "Alicia" })));
    expect(name).toHaveProperty("value", "Garden");
    // A blank name keeps Create pressable: the empty field itself refuses it.
    await enterName(" ");
    expect(name).toHaveProperty("value", "");
    expect(submit[0].hasAttribute("disabled")).toBe(false);
    await enterName("Garden");
    await act(() => root.render(dialog(new Set(["create-room"]))));
    expect(submit[0].hasAttribute("disabled")).toBe(true);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each([
  [false, false, "room.create.unconfirmed"], [true, false, "room.create.committedReconnect"], [true, true, "room.create.recovered"],
] as const)("shows the creation result for committed=%s, recovered=%s", (committed, recovered, key) => {
  const rooms = recovered ? [{ id: "garden", can: ["read"], available: true }] : [];
  const html = renderToStaticMarkup(createElement(ChannelRoomCreateDialog, {
    channel: { connection: "connected", pending: new Set(), state: { channel: { rooms } } } as unknown as ChannelController,
    initialInterruption: new RoomCreationInterrupted("garden", committed), creationPolicy: "ordinary", onClose() {}, onCreated() {},
  }));
  expect(html).toContain(`role="status">${say(key)}</p>`);
  expect(html.includes(say("room.create.openRecovered"))).toBe(recovered);
});

test("one Save submits every value of the room settings", () => {
  const room: ChannelRoom = { id: "garden", name: "Garden", icon: "couch", access: "public",
    creatorId: "owner", hidden: false, hasPassword: false, relayOverride: null, participantSessionIds: [],
    fileActivity: [], reading: true, lastMessageSeq: 0, capabilities: { attachments: true },
    can: ["read", "manage", "moderate", "remove"], available: true, voiceBitrate: 64000, relayCapacity: 2,
    serviceRelay: { enabled: true, available: false, required: [] } };
  const render = (pending = new Set<string>()) => renderToStaticMarkup(createElement(ChannelRoomSettingsDialog, {
    channel: { connection: "connected", pending, roomOpenFailures: new Map(), messagesByRoom: {}, profiles: new Map() } as unknown as ChannelController,
    room, onClose() {}, async onDelete() {},
  }));
  const markup = render();
  const forms = markup.match(/<form\b.*?<\/form>/g) ?? [];
  expect(forms).toHaveLength(1);
  for (const name of ["access", "relay-capacity", "audioBitrate"]) expect(forms[0]).toContain(`name="${name}"`);
  const submit = submitButton(markup);
  expect(submit).toHaveLength(1);
  // As in the channel's settings, Save waits for a change.
  expect(submit?.[0]).toContain("disabled");
  expect(submit?.[0]).toContain(`form="${forms[0]!.match(/\bid="([^"]+)"/)?.[1]}"`);
});

test("unlisted admission keeps its form hidden while an invitation opens", () => {
  const roomId = "room";
  const render = (busy: boolean) => renderToStaticMarkup(createElement(ChannelUnlistedRoomEntry, {
    channel: { connection: "connected", pending: new Set(busy ? [`enter:${roomId}`] : []) } as unknown as ChannelController, roomId, onBack() {},
  }));
  const opening = render(true);
  expect(opening).toContain('<form hidden=""');
  expect(opening).toContain('role="status"');
  // The invitation still opens the room, so the page does not say yet that it cannot.
  expect(opening).not.toContain(say("room.entry.unlistedTitle"));
  expect(submitButton(opening)).toHaveLength(1);
  expect(submitButton(opening)?.[0]).toContain("disabled");
  expect(render(false)).not.toContain('<form hidden=""');
});

test("a listed room refuses with its password form and an unlisted one says it cannot be told apart", () => {
  setCopy({ lang: "en" });
  const channel = { connection: "connected", pending: new Set<string>() } as unknown as ChannelController;
  const denied = renderToStaticMarkup(createElement(ChannelRoomEntry, {
    channel, room: { id: "room", available: true, hasPassword: true, can: [] } as unknown as ChannelRoom,
  }));
  expect(denied).toContain(say("room.entry.passwordNote"));
  expect(denied).toContain('type="password"');
  const unlisted = renderToStaticMarkup(createElement(ChannelUnlistedRoomEntry, { channel, roomId: "room", onBack() {} }));
  expect(unlisted).toContain(say("room.entry.unlistedNote"));
  expect(unlisted).toContain('type="password"');
});

test.each(["listed", "unlisted"])("a %s room offers invitation retry without revealing an unlisted host", async kind => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const room = { id: "first", hasPassword: true, available: true } as ChannelRoom;
  const retry = vi.fn();
  const channel = { connection: "connected", pending: new Set(),
    retryInvitation: { current: (id: string) => id === room.id, reason: "room_host_offline", retry } } as unknown as ChannelController;
  try {
    await act(() => root.render(kind === "listed" ? createElement(ChannelRoomEntry, { channel, room })
      : createElement(ChannelUnlistedRoomEntry, { channel, roomId: room.id, onBack() {} })));
    const button = Array.from(container.getElementsByTagName("button")).find(node => node.textContent === "Try the invitation again");
    expect(container.textContent.includes(say("channel.error.roomHostOffline"))).toBe(kind === "listed");
    if (kind === "unlisted") expect(container.textContent).toContain(say("room.entry.unlistedTitle"));
    expect(container.getElementsByTagName("input")).toHaveLength(0);
    expect(retry).not.toHaveBeenCalled();
    await act(() => { dispatch("click", button!); });
    expect(retry).toHaveBeenCalledOnce();
    const other = { ...room, id: "second" };
    await act(() => root.render(kind === "listed" ? createElement(ChannelRoomEntry, { channel, room: other })
      : createElement(ChannelUnlistedRoomEntry, { channel, roomId: other.id, onBack() {} })));
    expect(container.textContent).not.toContain(say("channel.error.roomHostOffline"));
    expect(container.textContent).not.toContain(say("room.entry.retryInvitation"));
    expect(container.textContent).toContain(say(kind === "listed" ? "room.entry.passwordNote" : "room.entry.unlistedNote"));
    expect(container.getElementsByTagName("input")).toHaveLength(1);
    const refused = { ...channel, retryInvitation: undefined, refusedInvitation: room.id };
    await act(() => root.render(kind === "listed" ? createElement(ChannelRoomEntry, { channel: refused, room })
      : createElement(ChannelUnlistedRoomEntry, { channel: refused, roomId: room.id, onBack() {} })));
    expect(container.textContent).toContain(say("room.entry.invitationRejected"));
    expect(container.getElementsByTagName("input")).toHaveLength(1);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("a password challenge belongs only to the submitted room code", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onJoinedRoom = vi.fn();
  const enterRoomCode = vi.fn(async (_code: string, password?: string) => {
    if (!password) throw new Error("room_password_required");
    if (password !== "correct") throw new Error("room_access_required");
    return "accepted";
  });
  const channel = { connection: "connected" as const, sessionId: "one", pending: new Set<string>(), enterRoomCode };
  const fields = () => container.getElementsByTagName("input");
  const change = (index: number, value: string) => act(() =>
    dispatch("change", Object.assign(fields()[index], { type: index ? "password" : "text", value })));
  const submit = () => act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
  try {
    await act(() => root.render(createElement(RoomLinkForm, { channel, onJoinedRoom })));
    await change(0, "   ");
    await submit();
    expect(enterRoomCode).not.toHaveBeenCalled();
    expect(fields()[0].getAttribute("aria-invalid")).not.toBe("true");
    await change(0, "００１　２３４");
    await submit();
    expect(fields()).toHaveLength(2);
    // The password step stands in the code's place until it ends.
    expect(fields()[0].getAttribute("hidden")).not.toBeNull();
    expect(enterRoomCode).toHaveBeenLastCalledWith("001234", undefined);
    await change(1, "wrong");
    await submit();
    expect(container.textContent).toContain(say("room.entry.passwordRejected"));
    expect(fields()[1].getAttribute("aria-invalid")).toBe("true");
    await change(0, "002345");
    expect(fields()).toHaveLength(1);
    await submit();
    expect(enterRoomCode).toHaveBeenLastCalledWith("002345", undefined);
    await change(1, "discard");
    const cancel = Array.from(container.getElementsByTagName("button")).find(button => button.textContent === say("common.cancel"));
    // Cancel brings the code back, then focuses it.
    const code = fields()[0], order: string[] = [];
    const remove = code.removeAttribute.bind(code);
    vi.spyOn(code, "removeAttribute").mockImplementation(name => { if (name === "hidden") order.push("shown"); remove(name); });
    vi.spyOn(code, "focus").mockImplementation(() => { order.push("focused"); });
    await act(() => dispatch("click", cancel));
    expect(fields()).toHaveLength(1);
    expect(order).toEqual(["shown", "focused"]);
    await submit();
    expect(enterRoomCode).toHaveBeenLastCalledWith("002345", undefined);
    expect(onJoinedRoom).not.toHaveBeenCalled();
    // A short loss of the connection keeps the step and what is typed.
    await change(1, "kept");
    for (const connection of ["reconnecting", "connected"] as const)
      await act(() => root.render(createElement(RoomLinkForm, { channel: { ...channel, connection }, onJoinedRoom: () => onJoinedRoom() })));
    expect((fields()[1] as unknown as HTMLInputElement).value).toBe("kept");
    await act(() => root.render(createElement(RoomLinkForm, { channel, onJoinedRoom })));
    await change(1, "discard on session change");
    await act(() => root.render(createElement(RoomLinkForm, { channel: { ...channel, sessionId: "two" }, onJoinedRoom })));
    expect(fields()).toHaveLength(1);
    await submit();
    expect(enterRoomCode).toHaveBeenLastCalledWith("002345", undefined);
    await change(1, "correct");
    await submit();
    expect(enterRoomCode).toHaveBeenLastCalledWith("002345", "correct");
    expect(onJoinedRoom).toHaveBeenCalledExactlyOnceWith("accepted");
    const location = new URL("https://friends.example/");
    vi.stubGlobal("location", location);
    await act(() => root.render(createElement(RoomLinkForm, { channel })));
    await change(0, "friends.example/#room=study");
    await submit();
    expect(location.hash).toBe("#room=study");
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("an integrated channel retries a blocked popup and passes the invitation only in the launcher fragment", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const channel = { connection: "connected" as const, appPort: 8791, sessionId: "one", pending: new Set<string>(), enterRoomCode: vi.fn() };
  const page = new URL("https://friends.example/#room=study");
  vi.stubGlobal("location", page);
  const link = { rel: "", href: "", click: vi.fn() };
  const popup = { opener: window, document: { createElement: () => link }, close: vi.fn() };
  const open = vi.fn().mockReturnValueOnce(null).mockReturnValue(popup);
  Object.assign(window, { piikNativeWindow: "integrated", open });
  const invitation = "https://other.example/#room=garden&invite=fixture";
  const submit = () => act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
  try {
    await act(() => root.render(createElement(RoomLinkForm, { channel })));
    const input = container.getElementsByTagName("input")[0]!;
    await act(() => dispatch("change", Object.assign(input, { type: "text", value: invitation })));
    await submit();
    expect(container.textContent).toContain(say("client.bookmarks.openFailed"));
    expect(container.textContent).not.toContain("fixture");
    expect(input).toHaveProperty("value", invitation);
    expect(input.getAttribute("aria-invalid")).not.toBe("true");
    expect(link.click).not.toHaveBeenCalled();
    await submit();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith("about:blank", "_blank");
    expect(popup.opener).toBeNull();
    expect(link.rel).toBe("noreferrer");
    expect(link.click).toHaveBeenCalledOnce();
    const target = new URL(link.href);
    expect(target.origin + target.pathname + target.search).toBe("http://127.0.0.1:8791/app");
    expect(new URLSearchParams(target.hash.slice(1)).get("open")).toBe(invitation);
    expect(page.hash).toBe("#room=study");
    expect(container.textContent).not.toContain(say("client.bookmarks.openFailed"));
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("a channel document clears the local invitation and confirms a different site before opening it", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const channel = { connection: "connected" as const, sessionId: "one", pending: new Set<string>(), enterRoomCode: vi.fn() };
  const page = Object.assign(new URL("https://friends.example/#room=study&invite=previous"), { assign: vi.fn() });
  vi.stubGlobal("location", page);
  vi.stubGlobal("history", { state: null });
  Object.assign(document, { body: container });
  const paste = async (value: string) => {
    const field = container.getElementsByTagName("input")[0];
    await act(() => dispatch("change", Object.assign(field, { type: "text", value })));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
  };
  try {
    await act(() => root.render(createElement(RoomLinkForm, { channel })));
    await paste("https://friends.example/index.html");
    expect(page.hash).toBe("");
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    const other = "https://other.example:8443/index.html";
    await paste(other);
    const dialog = () => container.getElementsByTagName("dialog")[0];
    const click = (label: string) => act(async () => dispatch("click",
      Array.from(dialog().getElementsByTagName("button")).find(button => button.textContent === label)));
    expect(dialog().textContent).toContain(other);
    expect(page.assign).not.toHaveBeenCalled();
    await click(say("common.cancel"));
    expect(container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(page.assign).not.toHaveBeenCalled();
    expect(container.getElementsByTagName("input")[0]).toHaveProperty("value", other);
    await paste(other);
    await click(say("client.bookmarks.switchConfirm"));
    expect(page.assign).toHaveBeenCalledExactlyOnceWith(other);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("a submitted room backup keeps its result through creator admission", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onCreated = vi.fn(), onClose = vi.fn();
  let finish!: (result: { roomId: string; cached: boolean }) => void;
  const restoreRoomBackup = vi.fn(() => new Promise<{ roomId: string; cached: boolean }>(resolve => { finish = resolve; }));
  const render = (self: string | null, creationPolicy: "ordinary" | "owner_only", pending = new Set<string>()) => act(() => {
    const channel = { connection: self ? "connected" : "connecting", self: self && { id: self },
      state: self && { channel: { hostingMode: "lightweight" } }, pending, restoreRoomBackup, inspectRoomArchive: async () => ({ kind: "room" }) } as unknown as ChannelController;
    root.render(createElement(ChannelRoomCreateDialog, { channel, creationPolicy, onClose, onCreated }));
  });
  const backupControls = () => Array.from(container.getElementsByTagName("section")).find(node => node.getAttribute("class") === "c3-backup-controls");
  try {
    await render("visitor", "ordinary");
    const section = backupControls()!;
    const input = section.getElementsByTagName("input")[0]!;
    const archive = new File(["fixture"], "portable.zip");
    Object.assign(input, { type: "file", files: [archive] });
    await act(async () => dispatch("change", input));
    const confirm = Array.from(section.getElementsByTagName("button")).find(button => button.textContent === say("channel.backupControls.restoreFullBackup"));
    expect(confirm).toBeDefined();
    expect(confirm?.getAttribute("class")).toContain("is-danger");
    expect(section.textContent).toContain(say("channel.backupControls.confirmRoomReplace"));
    expect(section.textContent).toContain(say("channel.backupControls.confirmRoomRestore"));
    await act(() => dispatch("click", confirm));
    expect(restoreRoomBackup).toHaveBeenCalledExactlyOnceWith(archive);

    for (const self of [null, "creator"]) {
      await render(self, "owner_only", new Set(["room-backup"]));
      expect(backupControls() === section, "restore controls remain mounted during creator admission").toBe(true);
      expect(container.getElementsByTagName("form")).toHaveLength(0);
      expect(confirm!.getAttribute("aria-disabled")).toBe("true");
    }
    await act(async () => finish({ roomId: "restored", cached: true }));
    expect(onCreated).toHaveBeenCalledExactlyOnceWith("restored");
    expect(onClose).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["failed", "created", "interrupted"])("dismissed create hands off only its own result: %s", async outcome => {
  const { root, container, dispatch } = mountReactDOM();
  const onCreated = vi.fn(), onClose = vi.fn(), onClosedOutcome = vi.fn();
  let resolve!: (id: string) => void, reject!: (error: Error) => void;
  const createRoom = vi.fn((_settings: unknown, _stillOpening: () => boolean) => new Promise<string>((done, fail) => { resolve = done; reject = fail; }));
  const channel = { connection: "connected", pending: new Set(), createRoom } as unknown as ChannelController;
  const render = (name: string) => act(() => root.render(createElement(ChannelRoomCreateDialog, {
    key: name, channel, creationPolicy: "ordinary", onClose, onCreated, onClosedOutcome,
  })));
  try {
    await render("Garden");
    const name = Array.from(container.getElementsByTagName("input")).find(input => input.hasAttribute("required"))!;
    await act(() => dispatch("change", Object.assign(name, { type: "text", value: "Garden" })));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(createRoom).toHaveBeenCalledWith(expect.objectContaining({ name: "Garden" }), expect.any(Function));
    const close = Array.from(container.getElementsByTagName("button")).find(button => button.textContent === say("common.close"));
    expect(close).toBeDefined();
    await act(() => dispatch("click", close));
    expect(onClose).toHaveBeenCalledOnce();
    await render("Terrace");
    expect(createRoom.mock.calls[0][1]()).toBe(false);
    const problem = outcome === "interrupted" ? new RoomCreationInterrupted("garden", true) : new Error("room_unavailable");
    await act(async () => { if (outcome === "created") resolve("garden"); else reject(problem); });
    if (outcome === "created") expect(onClosedOutcome).not.toHaveBeenCalled();
    else expect(onClosedOutcome).toHaveBeenCalledExactlyOnceWith("Garden", problem);
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
    expect(createRoom).toHaveBeenCalledTimes(1);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a creation that outlives the permission to create tells the page how it failed", async () => {
  const { root, container, dispatch } = mountReactDOM();
  let reject!: (error: Error) => void;
  const createRoom = vi.fn(() => new Promise<string>((_, fail) => { reject = fail; }));
  const channel = { connection: "connected", pending: new Set(), createRoom } as unknown as ChannelController;
  const onClosedOutcome = vi.fn();
  const render = (creationPolicy: "ordinary" | "owner_only") => act(() => root.render(createElement(ChannelRoomCreateDialog, {
    channel, creationPolicy, onClose() {}, onCreated() {}, onClosedOutcome,
  })));
  try {
    await render("ordinary");
    const name = Array.from(container.getElementsByTagName("input")).find(input => input.hasAttribute("required"))!;
    await act(() => dispatch("change", Object.assign(name, { type: "text", value: "Garden" })));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    await render("owner_only");
    const problem = new Error("forbidden");
    await act(async () => reject(problem));
    expect(onClosedOutcome).toHaveBeenCalledExactlyOnceWith("Garden", problem);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("restoring into a dismissed form reports its archive result without selecting the room", async () => {
  const { root, container, dispatch } = mountReactDOM();
  let finish!: (value: { roomId: string; cached: boolean }) => void;
  const restoreRoomBackup = vi.fn(() => new Promise<{ roomId: string; cached: boolean }>(done => { finish = done; }));
  const onCreated = vi.fn(), onClosedOutcome = vi.fn();
  const channel = { connection: "connected", pending: new Set(), restoreRoomBackup, inspectRoomArchive: async () => ({ kind: "room" }) } as unknown as ChannelController;
  try {
    await act(() => root.render(createElement(ChannelRoomCreateDialog, {
      channel, creationPolicy: "ordinary", onCreated, onClosedOutcome, onClose: () => root.render(null),
    })));
    const section = Array.from(container.getElementsByTagName("section")).find(x => x.getAttribute("class") === "c3-backup-controls")!;
    const file = new File(["fixture"], "Garden.zip");
    const input = section.getElementsByTagName("input")[0]!;
    Object.assign(input, { type: "file", files: [file] });
    await act(async () => dispatch("change", input));
    await act(() => dispatch("click", Array.from(section.getElementsByTagName("button")).find(x => x.textContent === say("channel.backupControls.restoreFullBackup"))));
    await act(() => dispatch("click", Array.from(container.getElementsByTagName("button")).find(x => x.textContent === say("common.close"))));
    await act(async () => finish({ roomId: "garden", cached: false }));
    expect(onClosedOutcome).toHaveBeenCalledExactlyOnceWith("Garden.zip", undefined, "channel.backupControls.roomRestoredWithoutFiles");
    expect(onCreated).not.toHaveBeenCalled();
    expect(restoreRoomBackup).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("the backup result's Close dismisses an unconfirmed restore without submitting again", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onClose = vi.fn(), onRestore = vi.fn(async () => { throw new Error("room_restore_unconfirmed"); });
  try {
    await act(() => root.render(createElement(BackupControls, { busy: false, onClose, onRestore })));
    const input = container.getElementsByTagName("input")[0]!;
    Object.assign(input, { type: "file", files: [new File(["fixture"], "Garden.zip")] });
    await act(() => dispatch("change", input));
    const button = (label: string) => Array.from(container.getElementsByTagName("button")).find(x => x.textContent === label);
    expect(container.textContent).toContain(say("channel.backupControls.confirmRoomReplace"));
    expect(container.textContent).not.toContain(say("channel.backupControls.confirmRoomRestore"));
    await act(() => dispatch("click", button(say("channel.backupControls.restoreFullBackup"))));
    expect(onClose).not.toHaveBeenCalled();
    await act(() => dispatch("click", button(say("common.close"))));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onRestore).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a displayed restore result follows the selected language", async () => {
  const { root, container, dispatch } = mountReactDOM();
  try {
    setCopy({ lang: "en" });
    await act(() => root.render(createElement(BackupControls, {
      busy: false, onRestore: async () => ({ roomId: "garden", cached: true }),
    })));
    const input = container.getElementsByTagName("input")[0]!;
    Object.assign(input, { type: "file", files: [new File(["fixture"], "Garden.zip")] });
    await act(() => dispatch("change", input));
    const confirm = Array.from(container.getElementsByTagName("button")).find(button => button.textContent === say("channel.backupControls.restoreFullBackup"));
    await act(() => dispatch("click", confirm));
    const status = () => Array.from(container.getElementsByTagName("p")).find(p => p.getAttribute("role") === "status")?.textContent;
    expect(status()).toBe(say("channel.backupControls.roomRestored"));
    await act(() => setCopy({ lang: "zh" }));
    expect(status()).toBe(say("channel.backupControls.roomRestored"));
  } finally { await act(() => root.unmount()); setCopy({ lang: "en" }); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each([
  ["domain", "channel.backupControls.exportBackup", "Garden", "piik-channel-backup-Garden.zip"],
  ["room", "channel.backupControls.exportFullBackup", "Garden", "piik-room-backup-Garden.zip"],
  ["room", "channel.backupControls.exportFullBackup", " 南/北:客厅\\a\u202E", "piik-room-backup-南_北_客厅_a_.zip"],
  ["room", "channel.backupControls.exportFullBackup", undefined, "piik-room-backup.zip"],
] as const)("backup export suggests one %s archive file for %s (%s)", async (kind, labelKey, target, expectedFilename) => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const download = vi.spyOn(downloads, "saveBlob").mockResolvedValueOnce().mockRejectedValueOnce(new Error("download_failed"));
  const archive = new Blob(["PK"]);
  try {
    await act(() => root.render(createElement(BackupControls, {
      kind, target, busy: false, onExport: async () => archive, onRestore: async () => {},
    })));
    const exportButton = Array.from(container.getElementsByTagName("button"))
      .find(button => button.textContent === say(labelKey));
    await act(() => dispatch("click", exportButton));
    expect(download).toHaveBeenCalledExactlyOnceWith(archive, expectedFilename);
    expect(container.textContent).not.toContain(say("channel.attachment.saveFailed"));
    await act(() => dispatch("click", exportButton));
    expect(container.textContent).toContain(say("channel.attachment.saveFailed"));
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["recheck", "dismiss", "revoke", "unavailable", "rebind"] as const)("a room copy in progress follows its room settings owner (%s)", async change => {
  const { root, container, dispatch } = mountReactDOM();
  const download = vi.spyOn(downloads, "saveBlob").mockResolvedValue();
  const room = { id: "garden", name: "Garden", icon: "couch", creatorId: "self", access: "public",
    can: ["read", "manage"], available: true, delivery: { bindingId: "binding", hostSessionId: "server" } } as ChannelRoom;
  let finish!: (blob: Blob) => void;
  const exportRoomCopy = vi.fn<ChannelController["exportRoomCopy"]>(() => new Promise(resolve => { finish = resolve; }));
  let checked!: (available: boolean) => void;
  const roomBackupAvailable = vi.fn().mockResolvedValueOnce(true).mockImplementation(() => new Promise(resolve => { checked = resolve; }));
  const channel = {
    connection: "connected", sessionId: "browser", self: { id: "self" },
    state: { channel: { id: "site", hostingMode: "hosted", ownerId: "self", can: ["manage_site"], rooms: [room] } },
    roomOpenFailures: new Map(), messagesByRoom: {}, profiles: new Map(),
    attachments: { limits: async () => null }, exportRoomCopy, roomBackupAvailable,
  };
  const render = (appConnected: boolean, current = room) => act(async () => root.render(createElement(ChannelRoomSettingsDialog, {
    channel: { ...channel, appConnected, pending: new Set(appConnected ? ["room-backup", "room:garden"] : []) } as unknown as ChannelController,
    room: current, onClose: () => root.render(null), async onDelete() {},
  })));
  const click = (label: string) => act(() => dispatch("click", Array.from(container.getElementsByTagName("button")).find(button => button.textContent === label)));
  try {
    await render(false);
    await click(say("room.copy.export"));
    const signal = exportRoomCopy.mock.calls[0]![3]!;
    expect(signal.aborted).toBe(false);
    if (change === "dismiss") await click("Dismiss settings fixture");
    else if (change === "revoke") await render(true, { ...room, can: ["read"] });
    else if (change === "rebind") await render(true, { ...room, delivery: { ...room.delivery!, bindingId: "other" } });
    else {
      await render(true);
      expect(signal.aborted).toBe(false);
      await act(async () => checked(change === "recheck"));
    }
    expect(signal.aborted).toBe(change !== "recheck");
    const archive = new Blob(["PK"]);
    await act(async () => finish(archive));
    if (change === "recheck") expect(download).toHaveBeenCalledExactlyOnceWith(archive, "piik-room-copy.zip");
    else expect(download).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("private room access lists request only the displayed members' names and no pictures", async () => {
  const { root, container } = mountReactDOM();
  const room = { id: "garden", name: "Garden", icon: "couch", access: "private", creatorId: "owner", members: ["owner", "visitor"],
    can: ["read", "manage"], available: true, voiceBitrate: 64000, relayCapacity: 2 } as ChannelRoom;
  const profileNames = vi.fn(async () => []), loadProfiles = vi.fn(async () => []);
  const channel = { connection: "connected", pending: new Set(), roomOpenFailures: new Map(), messagesByRoom: {},
    profiles: new Map([["visitor", { id: "visitor", name: "Morgan" }]]), profileNames, loadProfiles,
    roomBackupAvailable: async () => false } as unknown as ChannelController;
  try {
    await act(() => root.render(createElement(ChannelRoomSettingsDialog, { channel, room, onClose() {}, async onDelete() {} })));
    expect(container.textContent).toContain("Morgan");
    expect(loadProfiles).not.toHaveBeenCalled();
    expect(profileNames).toHaveBeenCalledExactlyOnceWith(["visitor"]);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["revoke", "purge"] as const)("%s reports a late failure only to the original room and identity", async action => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const room = { id: "garden", name: "Garden", icon: "couch", access: "private", creatorId: "owner", members: ["visitor"],
    can: ["read", "manage", "moderate"], available: true, voiceBitrate: 64000, relayCapacity: 2 } as ChannelRoom;
  const other = { ...room, id: "patio", name: "Patio" };
  let fail!: (error: Error) => void;
  const request = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  const channel = { connection: "connected", pending: new Set(), roomOpenFailures: new Map(), messagesByRoom: {},
    profiles: new Map([["visitor", { id: "visitor", name: "Morgan" }]]), state: null, profileNames: async () => [],
    roomBackupAvailable: async () => false, revokeRoomAccess: request, purgeRoomHistory: request } as unknown as ChannelController;
  const label = say(action === "revoke" ? "room.settings.revokeAccess" : "room.chat.purgeHistory");
  const target = action === "revoke" ? "Garden · " + memberName("visitor", "Morgan", true) : "Garden";
  const click = (name: string) => act(() => dispatch("click", Array.from(container.getElementsByTagName("button")).find(button => button.textContent === name || button.getAttribute("aria-label") === name)));
  const render = (current: ChannelRoom | null, session = "owner") => act(() => root.render(createElement(Host, { current, session })));
  function Host({ current, session }: { current: ChannelRoom | null; session: string }) {
    const management = useRoomManagement(channel, { session, rooms: [room, other], removableRooms: [],
      room: current ?? other, selected: (current ?? other).id, selectRoom: vi.fn() });
    return createElement("div", null, management.closedOutcome?.target, management.closedOutcome?.code,
      current && createElement(ChannelRoomSettingsDialog, { channel, room: current, onDelete: async () => {},
        onClose: () => root.render(createElement(Host, { current: null, session })), onClosedOutcome: management.reportClosedOutcome }));
  }
  Object.assign(document, { dispatchEvent() {} });
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.spyOn(document, "createElement").mockImplementation(name => Object.assign(create(name), { scrollIntoView() {}, focus() {} }));
  try {
    for (const outcome of ["open", "dismissed", "switched", "other identity"]) {
      request.mockClear();
      await render(room);
      await click(label);
      await click(label);
      if (outcome === "dismissed") await click("Dismiss settings fixture");
      if (outcome === "switched") await render(other);
      if (outcome === "other identity") await render(null, "other");
      await act(async () => fail(new Error("room_unavailable")));
      expect(request).toHaveBeenCalledExactlyOnceWith(...(action === "revoke" ? ["garden", "visitor"] : ["garden"]));
      if (outcome === "open") expect(container.textContent).toContain(say("channel.error.roomUnavailable"));
      if (outcome === "dismissed" || outcome === "switched") expect(container.textContent).toContain(target + "room_unavailable");
      else expect(container.textContent).not.toContain("room_unavailable");
      await render(null, "other");
      expect(container.textContent).not.toContain("room_unavailable");
    }
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["open", "dismissed", "room removed"] as const)("a purge completion goes to its current settings surface (%s)", async result => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const onClosedOutcome = vi.fn();
  let complete!: () => void;
  const purgeRoomHistory = vi.fn(() => new Promise<void>(done => { complete = done; }));
  const room = { id: "garden", name: "Garden", icon: "couch", creatorId: "elsewhere", can: ["read", "moderate"], available: true } as ChannelRoom;
  const channel = { connection: "connected", pending: new Set(), roomOpenFailures: new Map(), messagesByRoom: {}, profiles: new Map(),
    state: null, purgeRoomHistory } as unknown as ChannelController;
  Object.assign(document, { dispatchEvent() {} });
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.spyOn(document, "createElement").mockImplementation(name => Object.assign(create(name), { scrollIntoView() {}, focus() {} }));
  const click = (name: string) => act(() => dispatch("click", Array.from(container.getElementsByTagName("button")).find(button => button.textContent === name || button.getAttribute("aria-label") === name)));
  try {
    await act(() => root.render(createElement(ChannelRoomSettingsDialog, { channel, room,
      onClose: () => root.render(null), onDelete: async () => {}, onClosedOutcome,
    })));
    await click(say("room.chat.purgeHistory"));
    await click(say("room.chat.purgeHistory"));
    expect(purgeRoomHistory).toHaveBeenCalledExactlyOnceWith("garden");
    expect(container.textContent).not.toContain(say("room.chat.historyPurged"));
    if (result === "dismissed") await click("Dismiss settings fixture");
    if (result === "room removed") await act(() => root.render(null));
    await act(async () => complete());
    if (result !== "open") {
      expect(onClosedOutcome).toHaveBeenCalledExactlyOnceWith("Garden", undefined, "room.chat.historyPurged");
      expect(container.textContent).not.toContain(say("room.chat.historyPurged"));
    } else {
      expect(onClosedOutcome).not.toHaveBeenCalled();
      expect(container.textContent).toContain(say("room.chat.historyPurged"));
    }
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["person", "site"])("the room creation draft and unsubmitted archives retire on %s change", async replacement => {
  const { root, container, dispatch } = mountReactDOM();
  let finishInspection!: (result: RoomArchiveInspection) => void;
  const inspectRoomArchive = vi.fn(() => new Promise<RoomArchiveInspection>(resolve => { finishInspection = resolve; }));
  const restoreRoomBackup = vi.fn(), onClose = vi.fn(), onCreated = vi.fn();
  const render = (person: string, site: string, sessionId: string) => act(() => {
    const channel = { self: { id: person }, state: { channel: { id: site, hostingMode: "lightweight" } },
      sessionId, connection: "connected", pending: new Set(), inspectRoomArchive, restoreRoomBackup } as unknown as ChannelController;
    root.render(createElement(ChannelRoomCreateDialog, { channel, creationPolicy: "ordinary", onClose, onCreated }));
  });
  const select = (name: string) => {
    const home = Array.from(container.getElementsByTagName("*")).find(node => node.getAttribute("class") === "c3-backup-controls")!;
    const input = home.getElementsByTagName("input")[0]!;
    Object.assign(input, { type: "file", files: [new File(["fixture"], name)] });
    return act(() => dispatch("change", input));
  };
  const hasInput = (value: string) => Array.from(container.getElementsByTagName("input"))
    .some(node => (node as unknown as HTMLInputElement).value === value);
  try {
    await render("visitor", "home", "old");
    await select("room-copy.zip");
    await act(() => finishInspection({ kind: "room_copy", settings: { name: "Personal draft" }, retainedFileCount: 2 }));
    expect(container.textContent).not.toContain(say("channel.backupControls.restoreFullBackup"));
    await select("unsubmitted-backup.zip");
    await act(() => finishInspection({ kind: "room" }));
    expect(container.textContent).toContain(say("channel.backupControls.restoreFullBackup"));
    await render("visitor", "home", "readmitted");
    expect(hasInput("Personal draft")).toBe(true);
    expect(container.textContent).toContain("room-copy.zip");
    expect(container.textContent).toContain("unsubmitted-backup.zip");

    await select("still-inspecting.zip");
    await render(replacement === "person" ? "new-visitor" : "visitor", replacement === "site" ? "studio" : "home", "new");
    expect(hasInput("Personal draft")).toBe(false);
    expect(container.textContent).not.toContain("room-copy.zip");
    expect(container.textContent).not.toContain("unsubmitted-backup.zip");
    await act(() => finishInspection({ kind: "room_copy", settings: { name: "Late inspection" }, retainedFileCount: 1 }));
    expect(hasInput("Late inspection")).toBe(false);
    expect(container.textContent).not.toContain("still-inspecting.zip");
    expect(restoreRoomBackup).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("room creation retires draft and stale inspections across return-to-owner and permission loss", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const pendingInspections: Array<(result: RoomArchiveInspection) => void> = [];
  const inspectRoomArchive = vi.fn(() => new Promise<RoomArchiveInspection>(resolve => { pendingInspections.push(resolve); }));
  const render = (person: string, creationPolicy: "ordinary" | "owner_only" = "ordinary") => act(() => {
    const channel = { self: { id: person, name: "" }, state: { channel: { id: "home", hostingMode: "lightweight" } },
      connection: "connected", pending: new Set(), inspectRoomArchive } as unknown as ChannelController;
    root.render(createElement(ChannelRoomCreateDialog, { channel, creationPolicy, onClose() {}, onCreated() {} }));
  });
  const selectCopy = (name: string) => {
    const home = Array.from(container.getElementsByTagName("*")).find(node => node.getAttribute("class") === "c3-backup-controls")!;
    const input = home.getElementsByTagName("input")[0]!;
    Object.assign(input, { type: "file", files: [new File(["fixture"], name)] });
    return act(() => dispatch("change", input));
  };
  const chooseButton = () => Array.from(container.getElementsByTagName("button"))
    .find(button => button.textContent === say("common.chooseFile"));
  const hasInput = (value: string) => Array.from(container.getElementsByTagName("input"))
    .some(node => (node as unknown as HTMLInputElement).value === value);
  try {
    await render("alice", "ordinary");
    await selectCopy("alice-1.zip");
    expect(chooseButton()?.getAttribute("aria-disabled")).toBe("true");

    // Owner switch A -> B -> A while A's inspection is still pending.
    await render("bob", "ordinary");
    expect(hasInput(say("room.create.defaultName", { name: memberName("bob", "") }))).toBe(true);
    await render("alice", "ordinary");
    expect(chooseButton()?.hasAttribute("disabled")).toBe(false);

    // A starts a newer inspection before the superseded one finishes.
    await selectCopy("alice-2.zip");
    expect(chooseButton()?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => pendingInspections[0]({ kind: "room_copy", settings: { name: "Stale Alice" }, retainedFileCount: 1 }));
    expect(hasInput("Stale Alice")).toBe(false);
    expect(container.textContent).not.toContain("alice-1.zip");
    expect(chooseButton()?.getAttribute("aria-disabled")).toBe("true");

    await act(async () => pendingInspections[1]({ kind: "room_copy", settings: { name: "Fresh Alice" }, retainedFileCount: 2 }));
    expect(hasInput("Fresh Alice")).toBe(true);
    expect(container.textContent).toContain("alice-2.zip");
    expect(chooseButton()?.hasAttribute("disabled")).toBe(false);

    // Permission loss ordinary -> owner_only -> ordinary retires draft, copy and pending inspection.
    await selectCopy("before-lock.zip");
    await render("alice", "owner_only");
    expect(container.getElementsByTagName("form")).toHaveLength(0);
    await render("alice", "ordinary");
    expect(hasInput("Fresh Alice")).toBe(false);
    expect(container.textContent).not.toContain("alice-2.zip");
    await act(async () => pendingInspections[2]({ kind: "room_copy", settings: { name: "Locked Draft" }, retainedFileCount: 3 }));
    expect(hasInput("Locked Draft")).toBe(false);
    expect(container.textContent).not.toContain("before-lock.zip");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("image picker diagnostics distinguish no response, cancellation and selection without file details", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const open = vi.spyOn(identityImages, "openIdentityImage").mockImplementation(() => new Promise(() => {}));
  const onChange = vi.fn(), onBusyChange = vi.fn();
  const events = async (includeNetworkAddresses = false) => {
    const report = JSON.parse(await exportBrowserDebug({ includeNetworkAddresses }));
    return report.events.filter((row: { event: string }) => row.event.startsWith("identity-image-picker-"));
  };
  try {
    await act(() => root.render(createElement(ChannelIdentityImageInput, { value: null, round: true, busy: false, onChange, onBusyChange })));
    const input = Object.assign(container.getElementsByTagName("input")[0], { type: "file", click: vi.fn() });
    const button = container.getElementsByTagName("button")[0];
    const choose = () => act(() => dispatch("click", button));
    const count = (await events()).length;
    await choose();
    expect(input.click).toHaveBeenCalledOnce();
    expect((await events()).slice(count)).toMatchObject([{ event: "identity-image-picker-started" }]);
    await choose();
    const chooser = input as unknown as HTMLInputElement;
    await act(() => { chooser.oncancel?.call(chooser, new Event("cancel")); });
    expect(onChange).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    await choose();
    const file = new File(["synthetic-private-content"], "synthetic-private-avatar.png", { type: "image/png" });
    await act(() => dispatch("change", Object.assign(input, { files: [file] })));
    expect(open).toHaveBeenCalledOnce();
    for (const raw of [false, true]) {
      const rows = (await events(raw)).slice(count);
      expect(rows).toHaveLength(6);
      for (const [index, outcome] of ["superseded", "cancelled", "selected"].entries()) {
        const start = rows[2 * index], end = rows[2 * index + 1];
        expect(start.event).toBe("identity-image-picker-started");
        expect(end.event).toBe("identity-image-picker-completed");
        expect(end.details).toMatchObject({ operationId: start.details.operationId, outcome });
      }
      expect(JSON.stringify(rows)).not.toMatch(/synthetic-private|image\/png|filename/i);
    }
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("room creation decodes, crops and submits a room picture without aborting", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const createRoom = vi.fn(async () => "garden"), onCreated = vi.fn(), onClose = vi.fn();
  let finishImage!: (image: HTMLImageElement) => void;
  let decodeSignal: AbortSignal | undefined;
  vi.spyOn(identityImages, "openIdentityImage").mockImplementation((_file, signal) => {
    decodeSignal = signal;
    return new Promise(resolve => { finishImage = resolve; });
  });
  vi.spyOn(identityImages, "encodeIdentityImage").mockReturnValue("data:image/png;base64,aWNvbg==");
  const channel = { connection: "connected", pending: new Set(), createRoom,
    self: { id: "visitor" }, state: { channel: { id: "home", hostingMode: "lightweight" } } } as unknown as ChannelController;
  const buttons = () => Array.from(container.getElementsByTagName("button"));
  const submit = () => buttons().find(button => button.getAttribute("type") === "submit")!;
  try {
    await act(() => root.render(createElement(ChannelRoomCreateDialog, {
      channel, creationPolicy: "ordinary", onCreated, onClose,
    })));
    const name = Array.from(container.getElementsByTagName("input")).find(input => input.hasAttribute("required"))!;
    await act(() => dispatch("change", Object.assign(name, { type: "text", value: "Garden" })));
    expect(submit().hasAttribute("disabled")).toBe(false);

    const imageInput = Array.from(container.getElementsByTagName("input")).find(input => input.getAttribute("accept") === "image/*")!;
    await act(() => dispatch("change", Object.assign(imageInput, { type: "file", files: [new File(["image"], "room.png", { type: "image/png" })] })));
    expect(decodeSignal?.aborted).toBe(false);
    expect(submit().hasAttribute("disabled")).toBe(true);

    await act(async () => finishImage({ src: "blob:room", naturalWidth: 128, naturalHeight: 128 } as HTMLImageElement));
    expect(decodeSignal?.aborted).toBe(false);
    const apply = buttons().find(button => button.textContent === say("channel.identity.cropApply"));
    expect(apply).toBeDefined();
    await act(() => dispatch("click", apply!));
    expect(createRoom).not.toHaveBeenCalled();
    expect(submit().hasAttribute("disabled")).toBe(false);

    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(createRoom).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: "Garden", picture: "data:image/png;base64,aWNvbg==",
    }), expect.any(Function));
    expect(onCreated).toHaveBeenCalledExactlyOnceWith("garden");
    expect(onClose).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("site settings shows its sections on one page and saves its drafts together", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const updateDomain = vi.fn(), setRoomCreationPolicy = vi.fn(), setHostingMode = vi.fn();
  let finishImage!: (image: HTMLImageElement) => void;
  vi.spyOn(identityImages, "openIdentityImage").mockReturnValue(new Promise(resolve => { finishImage = resolve; }));
  vi.spyOn(identityImages, "encodeIdentityImage").mockReturnValue("data:image/png;base64,aWNvbg==");
  const channel = { connection: "connected", pending: new Set(), updateDomain, setRoomCreationPolicy, setHostingMode,
    state: { channel: { name: "Garden", icon: "couch", can: ["manage_site"], roomCreationPolicy: "ordinary",
      hostingMode: "lightweight", hostingModeChange: "available" } } } as unknown as ChannelController;
  const buttons = () => Array.from(container.getElementsByTagName("button"));
  try {
    await act(() => root.render(createElement(ChannelSiteSettings, { channel, layout: "full", onLayoutChange: vi.fn(), onOverview: vi.fn() })));
    const menu = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "menu")!;
    Object.assign(menu, { hidePopover() {} });
    await act(() => dispatch("click", buttons().find(node => node.textContent === say("channel.siteSettings.siteSettings"))!));
    const imageInput = Array.from(container.getElementsByTagName("input")).find(node => node.getAttribute("accept") === "image/*")!;
    await act(() => dispatch("change", Object.assign(imageInput, { type: "file", files: [new File(["image"], "site.png", { type: "image/png" })] })));
    await act(() => finishImage({ src: "blob:site", naturalWidth: 128, naturalHeight: 128 } as HTMLImageElement));
    expect(updateDomain).not.toHaveBeenCalled();
    await act(() => dispatch("click", buttons().find(node => node.textContent === say("channel.identity.cropApply"))!));
    expect(updateDomain).not.toHaveBeenCalled();
    const name = Array.from(container.getElementsByTagName("input")).find(node => node.hasAttribute("required"))!;
    await act(() => dispatch("change", Object.assign(name, { type: "text", value: "Terrace" })));
    // The channel, its rooms and its backup are titled sections of one page: nothing switches between them.
    const backup = Array.from(container.getElementsByTagName("h3")).find(node => node.textContent === say("channel.siteSettings.siteBackup"))!;
    expect(backup.parentNode?.textContent).toContain(say("channel.siteSettings.siteCredentialNote"));
    expect(backup.parentNode?.textContent).not.toContain(say("channel.backupControls.roomCredentialNote"));
    expect(buttons().some(node => node.getAttribute("role") === "tab")).toBe(false);
    for (const section of Array.from(container.getElementsByTagName("section"))) expect(section.hasAttribute("hidden")).toBe(false);
    Object.assign(document, { querySelectorAll: () => [] });
    const policy = Array.from(container.getElementsByTagName("input")).find(node => node.parentNode?.textContent === say("channel.siteSettings.creation.invite_only"))!;
    await act(() => dispatch("click", Object.assign(policy, { type: "radio", checked: true })));
    const hosted = Array.from(container.getElementsByTagName("input")).find(node => node.parentNode?.textContent === say("channel.siteSettings.hostingMode.hosted"))!;
    await act(() => dispatch("click", Object.assign(hosted, { type: "radio", checked: true })));
    const save = buttons().find(node => node.textContent === say("channel.siteSettings.save"));
    expect(save).toBeDefined();
    expect(save?.getAttribute("form")).toBe(container.getElementsByTagName("form")[0].getAttribute("id"));
    for (let parent = save?.parentNode; parent && "hasAttribute" in parent; parent = parent.parentNode) {
      expect((parent as typeof save)?.hasAttribute("hidden")).toBe(false);
    }
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(updateDomain).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Terrace", icon: "data:image/png;base64,aWNvbg==" }));
    expect(setRoomCreationPolicy).toHaveBeenCalledExactlyOnceWith("invite_only");
    expect(setHostingMode).toHaveBeenCalledExactlyOnceWith("hosted");
    expect(buttons().find(node => node.textContent === say("channel.siteSettings.save"))).toBeUndefined();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each([
  ["hosted", undefined], ["hosted", "room_busy"], ["hosted", "a_later_reason"],
  ["hosted", "room_storage"], ["lightweight", "room_storage"],
] as const)("site settings keeps %s rooms with their host while the site says %s", async (mode, change) => {
  const { root, container, dispatch } = mountReactDOM();
  const channel = { connection: "connected", pending: new Set(), updateDomain: vi.fn(), setRoomCreationPolicy: vi.fn(), setHostingMode: vi.fn(),
    state: { channel: { name: "Garden", icon: "couch", can: ["manage_site"], roomCreationPolicy: "ordinary",
      hostingMode: mode, hostingModeChange: change } } } as unknown as ChannelController;
  try {
    await act(() => root.render(createElement(ChannelSiteSettings, { channel, layout: "full", onLayoutChange: vi.fn(), onOverview: vi.fn() })));
    const menu = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "menu")!;
    Object.assign(menu, { hidePopover() {} });
    await act(() => dispatch("click", Array.from(container.getElementsByTagName("button")).find(node => node.textContent === say("channel.siteSettings.siteSettings"))!));
    const option = (mode: "lightweight" | "hosted") => Array.from(container.getElementsByTagName("input"))
      .find(node => node.parentNode?.textContent === say(`channel.siteSettings.hostingMode.${mode}`));
    if (!change) {
      // A site without a room service to take the switch does not offer it.
      expect(container.textContent).not.toContain(say("channel.siteSettings.hosting"));
      return;
    }
    expect(option(mode)?.hasAttribute("disabled")).toBe(false);
    expect(option(mode === "hosted" ? "lightweight" : "hosted")?.hasAttribute("disabled")).toBe(true);
    const reason = change === "a_later_reason" ? "other" : change;
    const message = say(`channel.siteSettings.hostingReason.${reason}`);
    const hint = Array.from(container.getElementsByTagName("p")).find(node => node.textContent?.includes(message));
    const group = Array.from(container.getElementsByTagName("fieldset")).find(node => node === hint?.parentNode);
    expect(group?.getAttribute("aria-describedby")?.split(" ")).toContain(hint?.getAttribute("id"));
    expect(hint?.textContent?.includes(say("channel.siteSettings.restoreHold"))).toBe(mode === "lightweight" && change === "room_storage");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("room settings keeps Save in reach of every section and saves through form submission", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const updateRoom = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const room = {
    id: "garden", name: "Garden", icon: "couch", access: "public",
    can: ["read", "manage", "moderate"], available: true, voiceBitrate: 64000, relayCapacity: 2,
  } as ChannelRoom;
  const channel = {
    connection: "connected", pending: new Set(), roomOpenFailures: new Map(),
    messagesByRoom: {}, profiles: new Map(), updateRoom,
    roomBackupAvailable: vi.fn().mockResolvedValue(false),
  } as unknown as ChannelController;
  const buttons = () => Array.from(container.getElementsByTagName("button"));
  try {
    await act(() => root.render(createElement(ChannelRoomSettingsDialog, {
      channel, room, onClose, async onDelete() {},
    })));
    // The room, its records and what can be removed are titled sections of one page, not tabs; the connection settings wait in the room's part.
    const titles = Array.from(container.getElementsByTagName("h3")).map(node => node.textContent);
    expect(titles).toEqual([say("room.settings.roomTab"), say("room.settings.recordsTab"), say("room.settings.removalTab")]);
    expect(buttons().some(node => node.getAttribute("role") === "tab")).toBe(false);

    // The footer's Save belongs to the room form wherever the person has scrolled.
    const name = Array.from(container.getElementsByTagName("input")).find(node => node.hasAttribute("required"))!;
    await act(() => dispatch("change", Object.assign(name, { type: "text", value: "Patio" })));
    const save = buttons().find(node => node.textContent === say("room.action.save"));
    expect(save).toBeDefined();
    expect(save?.getAttribute("type")).toBe("submit");
    const form = container.getElementsByTagName("form")[0];
    expect(save?.getAttribute("form")).toBe(form.getAttribute("id"));
    await act(() => dispatch("submit", form));
    expect(updateRoom).toHaveBeenCalledExactlyOnceWith("garden", expect.objectContaining({ name: "Patio" }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["", "   "])("room settings leaves a cleared or blank room name to the field's own validation (%j)", async invalidName => {
  const { root, container, dispatch } = mountReactDOM();
  const updateRoom = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const room = {
    id: "garden", name: "Garden", icon: "couch", access: "public",
    can: ["read", "manage"], available: true, voiceBitrate: 64000, relayCapacity: 2,
  } as ChannelRoom;
  const channel = {
    connection: "connected", pending: new Set(), roomOpenFailures: new Map(),
    messagesByRoom: {}, profiles: new Map(), updateRoom,
    roomBackupAvailable: vi.fn().mockResolvedValue(false),
  } as unknown as ChannelController;
  const buttons = () => Array.from(container.getElementsByTagName("button"));
  try {
    await act(() => root.render(createElement(ChannelRoomSettingsDialog, {
      channel, room, onClose, async onDelete() {},
    })));
    const name = Array.from(container.getElementsByTagName("input")).find(node => node.hasAttribute("required"))!;
    await act(() => dispatch("change", Object.assign(name, { type: "text", value: invalidName })));
    // Spaces alone empty the field, so `required` refuses them too.
    expect(name).toHaveProperty("value", "");
    const save = buttons().find(node => node.textContent === say("room.action.save"));
    expect(save).toBeDefined();
    expect(save?.hasAttribute("disabled")).toBe(false);
    const form = container.getElementsByTagName("form")[0];
    expect(save?.getAttribute("form")).toBe(form.getAttribute("id"));
    // The browser answers Save on an empty required field with this event and no submit.
    await act(() => dispatch("invalid", name));
    expect(name.getAttribute("aria-invalid")).toBe("true");

    // Entering a valid trimmed name recovers and saves.
    await act(() => dispatch("change", Object.assign(name, { type: "text", value: "  Patio  " })));
    await act(() => dispatch("submit", form));
    expect(updateRoom).toHaveBeenCalledExactlyOnceWith("garden", expect.objectContaining({ name: "Patio" }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("language control keeps one menu trigger and returns focus to it immediately across changes", async () => {
  setCopy({ lang: "zh" });
  const { root, container, dispatch } = mountReactDOM();
  let focusedTarget: unknown = null;
  const createSpy = document.createElement as unknown as ReturnType<typeof vi.fn>;
  const prevCreate = createSpy.getMockImplementation() as (name: string) => HTMLElement & { hidePopover?: () => void };
  createSpy.mockImplementation((name: string) => {
    const node = prevCreate(name);
    node.focus = () => { focusedTarget = node; };
    node.hidePopover = vi.fn();
    return node;
  });
  try {
    await act(() => root.render(createElement(LanguageControl)));
    const combined = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("class")?.includes("is-combined"))!;
    expect(combined).toBeDefined();
    await act(() => dispatch("click", combined));
    const jaOption = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("lang") === "ja")!;
    expect(jaOption).toBeDefined();
    await act(() => dispatch("click", jaOption));
    const triggers = () => Array.from(container.getElementsByTagName("button")).filter(node => node.getAttribute("aria-haspopup") === "menu");
    expect(triggers()).toEqual([combined]);
    expect(combined.getAttribute("lang")).toBe("ja");
    expect(focusedTarget).toBe(combined);
    const english = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("lang") === "en")!;
    await act(() => dispatch("click", english));
    const shortcut = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("class")?.includes("lr-lang-marker"))!;
    expect(triggers()).toEqual([combined]);
    await act(() => dispatch("click", shortcut));
    expect(combined.getAttribute("lang")).toBe("ja");
    expect(focusedTarget).toBe(combined);
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setCopy({ lang: "zh" });
  }
});

test("language control does not steal moved focus after async load and shows a retryable failure notice", async () => {
  vi.resetModules();
  vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
  const actualZh = await vi.importActual<typeof import("../src/client/locales/zh")>("../src/client/locales/zh");
  const actualEn = await vi.importActual<typeof import("../src/client/locales/en")>("../src/client/locales/en");
  const actualJa = await vi.importActual<typeof import("../src/client/locales/ja")>("../src/client/locales/ja");
  const actualKo = await vi.importActual<typeof import("../src/client/locales/ko")>("../src/client/locales/ko");

  let failJa = true;
  let resolveKo!: () => void;
  vi.doMock("../src/client/locales/zh", () => actualZh);
  vi.doMock("../src/client/locales/en", () => actualEn);
  vi.doMock("../src/client/locales/ja", async () => {
    if (failJa) throw new Error("offline ja");
    return actualJa;
  });
  vi.doMock("../src/client/locales/ko", async () => {
    await new Promise<void>(resolve => { resolveKo = resolve; });
    return actualKo;
  });

  vi.stubGlobal("navigator", { language: "zh-CN" });
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(window, {
    addEventListener: vi.fn(),
    localStorage: { getItem: () => null, setItem: vi.fn() },
  });
  let focusedTarget: unknown = null;
  const createSpy = document.createElement as unknown as ReturnType<typeof vi.fn>;
  const prevCreate = createSpy.getMockImplementation() as (name: string) => HTMLElement & { hidePopover?: () => void };
  createSpy.mockImplementation((name: string) => {
    const node = prevCreate(name);
    node.focus = () => {
      focusedTarget = node;
      (document as unknown as { activeElement?: unknown }).activeElement = node;
    };
    node.hidePopover = vi.fn();
    return node;
  });

  const [copy, { LanguageControl: FreshLanguageControl }] = await Promise.all([
    import("../src/client/ui/copy"),
    import("../src/client/components/living/LanguageControl"),
  ]);
  await copy.ensureCurrentLocale();

  try {
    await act(() => root.render(createElement(FreshLanguageControl)));

    // 1. Offline failure on ja keeps zh active and shows a retryable alert.
    const jaOption = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("lang") === "ja")!;
    await act(async () => {
      dispatch("click", jaOption);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(copy.say("mode.language")).toBe("界面语言");
    expect(Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("class")?.includes("lr-lang-marker"))).toBeUndefined();
    const alert = Array.from(container.getElementsByTagName("p")).find(node => node.getAttribute("role") === "alert");
    expect(alert?.textContent).toContain("日本語");

    // 2. Choose ko asynchronously, then move focus elsewhere before ko finishes: focus must NOT be stolen.
    const koOption = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("lang") === "ko")!;
    const outsideButton = document.createElement("button");
    await act(() => dispatch("click", koOption));
    focusedTarget = outsideButton;
    (document as unknown as { activeElement?: unknown }).activeElement = outsideButton;
    await act(async () => {
      resolveKo();
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    const trigger = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-haspopup") === "menu")!;
    expect(trigger.getAttribute("lang")).toBe("ko");
    expect(focusedTarget).toBe(outsideButton);

    // 3. Trigger ja failure again, then click Retry once ja is back online: switches to ja and clears the alert.
    const jaOptionAgain = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("lang") === "ja")!;
    await act(async () => {
      dispatch("click", jaOptionAgain);
      await Promise.resolve();
      await Promise.resolve();
    });
    const retryAlert = Array.from(container.getElementsByTagName("p")).find(node => node.getAttribute("role") === "alert");
    expect(retryAlert?.textContent).toContain("日本語");
    const retryButton = Array.from(container.getElementsByTagName("button")).find(node => node.textContent?.includes("다시 시도"))!;
    expect(retryButton).toBeDefined();
    failJa = false;
    await act(async () => {
      (retryButton as unknown as HTMLButtonElement).focus();
      dispatch("click", retryButton);
      // A native button loses keyboard focus when disabled during the request.
      expect(focusedTarget).toBe(trigger);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(copy.say("mode.language")).toBe("表示言語");
    expect(focusedTarget).toBe(trigger);
    expect(trigger.getAttribute("lang")).toBe("ja");
    expect(Array.from(container.getElementsByTagName("p")).find(node => node.getAttribute("role") === "alert")).toBeUndefined();
  } finally {
    await act(() => root.unmount());
    vi.doUnmock("../src/client/locales/preload-all");
    vi.doUnmock("../src/client/locales/zh");
    vi.doUnmock("../src/client/locales/en");
    vi.doUnmock("../src/client/locales/ja");
    vi.doUnmock("../src/client/locales/ko");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

test.each(["room", "permission", "binding", "session", "escape"] as const)("a purge confirmation belongs to the open room and its writer (%s)", async change => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const purgeRoomHistory = vi.fn(async () => {});
  const room = { id: "garden", name: "Garden", icon: "couch", creatorId: "owner", can: ["read", "moderate", "leave", "remove"],
    available: true, delivery: { bindingId: "binding", hostSessionId: "host" } } as ChannelRoom;
  const channel = { connection: "connected", pending: new Set(), roomOpenFailures: new Map(), messagesByRoom: {},
    profiles: new Map(), state: null, purgeRoomHistory } as unknown as ChannelController;
  const render = (current = room, sessionId = "first") => act(() => root.render(createElement(ChannelRoomSettingsDialog, {
    channel: { ...channel, sessionId }, room: current, onClose() {}, onDelete: async () => {}, onLeave: async () => {},
  })));
  const button = () => Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === say("room.chat.purgeHistory"))!;
  const click = () => act(() => dispatch("click", button()));
  let focused: unknown;
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.spyOn(document, "createElement").mockImplementation(name => {
    const node = create(name);
    return Object.assign(node, { focus() { focused = node; }, querySelector: (selector: string) => node.getElementsByTagName(selector)[0] });
  });
  try {
    await render();
    await click();
    expect(button()).toBeDefined();
    if (change === "room") await render({ ...room, id: "patio" });
    if (change === "permission") { await render({ ...room, can: ["read"] }); await render(); }
    if (change === "binding") await render({ ...room, delivery: { ...room.delivery!, bindingId: "next" } });
    if (change === "session") await render(room, "second");
    if (change === "escape") {
      await act(() => dispatch("keydown", button(), "Escape"));
      expect(focused).toBe(button());
    }
    await click();
    expect(purgeRoomHistory).not.toHaveBeenCalled();
    await click();
    expect(purgeRoomHistory).toHaveBeenCalledExactlyOnceWith(change === "room" ? "patio" : "garden");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["room_host_offline", "room_unavailable", "room_not_found"])("password entry keeps an unlisted room's status private and allows retry (%s)", async code => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const enterRoom = vi.fn().mockRejectedValueOnce(new Error(code)).mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error(code));
  const channel = { connection: "connected", sessionId: "one", pending: new Set(), enterRoom } as unknown as ChannelController;
  const room = { id: "room", hasPassword: true, available: true, can: [] } as unknown as ChannelRoom;
  const fill = () => act(() => dispatch("change", Object.assign(container.getElementsByTagName("input")[0],
    { type: "password", value: "example" })));
  const submit = () => act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
  const detail = say(code === "room_host_offline" ? "channel.error.roomHostOffline" : "channel.error.roomUnavailable");
  try {
    await act(() => root.render(createElement(ChannelUnlistedRoomEntry, { channel, roomId: room.id, onBack() {} })));
    await fill(); await submit();
    expect(container.textContent).toContain(say("room.entry.joinFailed"));
    expect(container.textContent).not.toContain(detail);
    expect(container.textContent).toContain(say("diagnosis.guide.room"));
    expect(container.textContent).not.toContain(say("diagnosis.guide.offline"));
    expect(container.textContent).not.toContain(say("room.entry.passwordRejected"));
    expect(enterRoom).toHaveBeenCalledTimes(1);
    await submit();
    expect(enterRoom).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain(say("room.entry.joinFailed"));

    await act(() => root.render(createElement(ChannelRoomEntry, { channel, room })));
    await fill(); await submit();
    expect(container.textContent).toContain(detail);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test.each(["listed", "unlisted", "code"] as const)("room password retry stays editable and never replays (%s)", async mode => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  vi.useFakeTimers();
  const join = vi.fn(async (_id: string, value?: string) => {
    if (value === undefined) throw new Error("room_password_required");
    if (value === "bad") throw new Error("room_access_required");
    return "accepted";
  });
  const channel = { connection: "connected", sessionId: "one", pending: new Set(), enterRoom: join, enterRoomCode: join } as unknown as ChannelController;
  const props = { channel, room: { id: "room", hasPassword: true, available: true } as ChannelRoom };
  const fields = () => container.getElementsByTagName("input");
  const change = (i: number, value: string) => act(() => dispatch("change", Object.assign(fields()[i],
    { type: mode === "code" && !i ? "text" : "password", value })));
  const submit = () => act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
  const wait = (seconds: number) => say("common.retryWait", { seconds: String(seconds) });
  try {
    await act(() => root.render(mode === "listed" ? createElement(ChannelRoomEntry, props) : mode === "unlisted"
      ? createElement(ChannelUnlistedRoomEntry, { channel, roomId: "room", onBack() {} })
      : createElement(RoomLinkForm, { channel, onJoinedRoom() {} })));
    if (mode === "code") { await change(0, "001234"); await submit(); }
    const index = mode === "code" ? 1 : 0;
    await change(index, "bad"); await submit();
    expect(container.textContent).toContain(wait(2));
    expect(fields()[index].hasAttribute("disabled")).toBe(false);
    const button = container.getElementsByTagName("button")[0];
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(container.textContent.includes(say("room.entry.passwordRejected"))).toBe(mode !== "unlisted");
    if (mode === "unlisted") {
      expect(container.textContent).toContain(say("room.entry.joinFailed"));
      expect(container.textContent).toContain(say("diagnosis.guide.room"));
      expect(container.textContent).not.toContain(say("common.retryLater"));
    }
    await change(index, "corrected"); await submit();
    expect(container.textContent).not.toContain(say("room.entry.passwordRejected"));
    expect(join).toHaveBeenCalledTimes(index + 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
    expect(container.textContent).toContain(wait(1));
    await submit();
    expect(join).toHaveBeenCalledTimes(index + 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(container.textContent).not.toContain(wait(1));
    expect(join).toHaveBeenCalledTimes(index + 1);
    expect(button.hasAttribute("disabled")).toBe(false);
    await submit();
    expect(join).toHaveBeenCalledTimes(index + 2);
  } finally { await act(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); }
});

test.each(["slow", "rate_limited", "other room", "other session"] as const)("password retry scope (%s)", async mode => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  vi.useFakeTimers();
  const enterRoom = vi.fn(async () => {
    if (mode === "slow") await vi.advanceTimersByTimeAsync(2_100);
    throw new Error(mode === "rate_limited" ? mode : "room_access_required");
  });
  const render = (id = "one", sessionId = "endpoint") => act(() => root.render(createElement(ChannelRoomEntry, {
    channel: { connection: "connected", sessionId, pending: new Set(), enterRoom } as unknown as ChannelController,
    room: { id, hasPassword: true, available: true } as ChannelRoom,
  })));
  const field = () => container.getElementsByTagName("input")[0];
  try {
    await render();
    await act(() => dispatch("change", Object.assign(field(), {type: "password", value: "synthetic"})));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    if (mode === "other room") await render("two");
    if (mode === "other session") await render("one", "new");
    expect(container.textContent).not.toContain(say("common.retryWait", { seconds: "2" }));
    if (mode.startsWith("other")) {
      expect(container.textContent).not.toContain(say("room.entry.passwordRejected"));
      expect((field() as unknown as HTMLInputElement).value || "").toBe("");
    }
    if (mode === "rate_limited") {
      expect(container.textContent).not.toContain(say("room.entry.passwordRejected"));
      expect(container.textContent).toContain(say("common.retryLater"));
    }
  } finally { await act(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
