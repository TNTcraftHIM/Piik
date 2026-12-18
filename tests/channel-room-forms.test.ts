import { act, createElement, type KeyboardEvent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelSiteSettings } from "../src/client/channel/components/ChannelSiteSettings";
import * as identityImages from "../src/client/channel/identity-image";
import { BackupControls } from "../src/client/channel/components/BackupControls";
import * as downloads from "../src/client/lib/download";
import { ChannelRoomCreateDialog, ChannelRoomSettingsDialog } from "../src/client/channel/components/ChannelRoomControls";
import { LanguageControl } from "../src/client/components/living/LanguageControl";
import { ChannelRoomEntry, ChannelUnlistedRoomEntry, RoomLinkForm } from "../src/client/channel/components/ChannelRoomEntry";
import { protectRoomComposition } from "../src/client/channel/components/room-form-interaction";
import { RoomCreationInterrupted } from "../src/client/channel/room-creation";
import { memberName } from "../src/client/channel/member-name";
import { say, setCopy } from "../src/client/ui/copy";
import type { ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";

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

test("room creation keeps its optional forwarding default and validates the create action", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const dialog = (pending = new Set<string>(), self = { id: "alice", name: "Alice" }) => createElement(ChannelRoomCreateDialog, {
    channel: { connection: "connected", pending, self } as unknown as ChannelController, creationPolicy: "ordinary",
    onClose() {}, onCreated() {},
  });
  const markup = renderToStaticMarkup(dialog());
  expect(markup).toMatch(/<details[^>]*><summary\b[^>]*>[^]*?<\/summary>(?:(?!<\/details>).)*name="relay-capacity"/);
  const forwarding = markup.match(/<details\b[^>]*>.*?<\/details>/g)?.find(section => section.includes('name="relay-capacity"'));
  expect(forwarding?.match(/<summary\b[^>]*>(.*?)<\/summary>/)?.[1]).toContain(say("channel.forwarding.auto"));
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
    await enterName(" ");
    expect(submit[0].hasAttribute("disabled")).toBe(true);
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

test("room settings group identity and network fields into their respective edit forms", () => {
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
  expect(forms).toHaveLength(2);
  const [identity, network] = forms;
  expect(identity).toContain('name="access"');
  expect(identity).not.toContain('name="relay-capacity"');
  expect(network).toContain('name="relay-capacity"');
  expect(network).toContain('name="audioBitrate"');
  expect(network).toContain('type="checkbox"');
  expect(network).not.toContain('name="access"');
  const submit = submitButton(markup);
  expect(submit).toHaveLength(1);
  expect(submit?.[0]).not.toContain("disabled");
  expect(submit?.[0]).toContain(`form="${identity?.match(/\bid="([^"]+)"/)?.[1]}"`);
  const pending = submitButton(render(new Set(["room:garden"])));
  expect(pending).toHaveLength(1);
  expect(pending?.every(button => button.includes("disabled"))).toBe(true);
});

test.each(["invited", "recovering"])("unlisted admission keeps its form hidden while the room opens (%s)", phase => {
  const roomId = "room";
  const render = (busy: boolean) => renderToStaticMarkup(createElement(ChannelUnlistedRoomEntry, {
    channel: { connection: "connected", pending: new Set(busy && phase === "invited" ? [`enter:${roomId}`] : []),
      recoveringRooms: busy && phase === "recovering" ? new Map([[roomId, "Lounge"]]) : undefined } as unknown as ChannelController, roomId, onBack() {},
  }));
  const opening = render(true);
  expect(opening).toContain('<form hidden=""');
  expect(opening).toContain('role="status"');
  expect(submitButton(opening)).toHaveLength(1);
  expect(submitButton(opening)?.[0]).toContain("disabled");
  expect(render(false)).not.toContain('<form hidden=""');
});

test.each(["listed", "unlisted"])("a %s room offers invitation retry alongside password admission", async kind => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const room = { id: "first", hasPassword: true, available: true } as ChannelRoom;
  const retry = vi.fn();
  const channel = { connection: "connected", pending: new Set(),
    retryInvitation: { current: (id: string) => id === room.id, retry } } as unknown as ChannelController;
  try {
    await act(() => root.render(kind === "listed" ? createElement(ChannelRoomEntry, { channel, room })
      : createElement(ChannelUnlistedRoomEntry, { channel, roomId: room.id, onBack() {} })));
    const button = Array.from(container.getElementsByTagName("button")).find(node => node.textContent === "Try the invitation again");
    expect(container.getElementsByTagName("input")).toHaveLength(1);
    expect(retry).not.toHaveBeenCalled();
    await act(() => { dispatch("click", button!); });
    expect(retry).toHaveBeenCalledOnce();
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
    await change(0, "001 234");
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

test("a submitted room backup keeps its result through creator admission", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const onCreated = vi.fn(), onClose = vi.fn();
  let finish!: (result: { roomId: string; cached: boolean }) => void;
  const restoreRoomBackup = vi.fn(() => new Promise<{ roomId: string; cached: boolean }>(resolve => { finish = resolve; }));
  const render = (self: string | null, creationPolicy: "ordinary" | "owner_only", pending = new Set<string>()) => act(() => {
    const channel = { connection: self ? "connected" : "connecting", self: self && { id: self },
      state: self && { channel: { hostingMode: "lightweight" } }, pending, restoreRoomBackup } as unknown as ChannelController;
    root.render(createElement(ChannelRoomCreateDialog, { channel, creationPolicy, onClose, onCreated }));
  });
  const backupControls = () => Array.from(container.getElementsByTagName("section")).find(node => node.getAttribute("class") === "c3-backup-controls");
  try {
    await render("visitor", "ordinary");
    const section = backupControls()!;
    const input = section.getElementsByTagName("input")[0]!;
    const archive = new File(["fixture"], "portable.zip");
    Object.assign(input, { type: "file", files: [archive] });
    await act(() => dispatch("change", input));
    const confirm = Array.from(section.getElementsByTagName("button")).find(button => button.textContent === say("channel.backupControls.restoreFullBackup"));
    expect(confirm).toBeDefined();
    expect(confirm?.getAttribute("class")).toContain("is-danger");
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

test("restoring into a dismissed form reports its archive result without selecting the room", async () => {
  const { root, container, dispatch } = mountReactDOM();
  let finish!: (value: { roomId: string; cached: boolean }) => void;
  const restoreRoomBackup = vi.fn(() => new Promise<{ roomId: string; cached: boolean }>(done => { finish = done; }));
  const onCreated = vi.fn(), onClosedOutcome = vi.fn();
  const channel = { connection: "connected", pending: new Set(), restoreRoomBackup } as unknown as ChannelController;
  try {
    await act(() => root.render(createElement(ChannelRoomCreateDialog, {
      channel, creationPolicy: "ordinary", onCreated, onClosedOutcome, onClose: () => root.render(null),
    })));
    const section = Array.from(container.getElementsByTagName("section")).find(x => x.getAttribute("class") === "c3-backup-controls")!;
    const file = new File(["fixture"], "Garden.zip");
    const input = section.getElementsByTagName("input")[0]!;
    Object.assign(input, { type: "file", files: [file] });
    await act(() => dispatch("change", input));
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
  ["domain", "channel.backupControls.exportBackup", "piik-channel-backup.zip"],
  ["room", "channel.backupControls.exportFullBackup", "piik-room-backup.zip"],
] as const)("backup export downloads unified %s archive filename", async (kind, labelKey, expectedFilename) => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const download = vi.spyOn(downloads, "downloadBlob").mockImplementation(() => {});
  const archive = new Blob(["PK"]);
  try {
    await act(() => root.render(createElement(BackupControls, {
      kind, busy: false, onExport: async () => archive, onRestore: async () => {},
    })));
    const exportButton = Array.from(container.getElementsByTagName("button"))
      .find(button => button.textContent === say(labelKey));
    await act(() => dispatch("click", exportButton));
    expect(download).toHaveBeenCalledExactlyOnceWith(archive, expectedFilename);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["open", "dismissed", "room removed"] as const)("local cache completion goes to its current settings surface (%s)", async result => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const onClosedOutcome = vi.fn();
  let complete!: () => void;
  const clearLocalRoomCache = vi.fn(() => new Promise<void>(done => { complete = done; }));
  const room = { id: "garden", name: "Garden", icon: "couch", creatorId: "elsewhere", can: ["read"], available: true } as ChannelRoom;
  const channel = { connection: "connected", pending: new Set(), roomOpenFailures: new Map(), messagesByRoom: {}, profiles: new Map(),
    state: null, clearLocalRoomCache } as unknown as ChannelController;
  Object.assign(document, { dispatchEvent() {} });
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.spyOn(document, "createElement").mockImplementation(name => Object.assign(create(name), { scrollIntoView() {}, focus() {} }));
  const click = (name: string) => act(() => dispatch("click", Array.from(container.getElementsByTagName("button")).find(button => button.textContent === name)));
  try {
    await act(() => root.render(createElement(ChannelRoomSettingsDialog, { channel, room,
      onClose: () => root.render(null), onDelete: async () => {}, onClosedOutcome,
    })));
    await click(say("room.settings.clearLocalCache"));
    await click(say("room.settings.clearLocalCache"));
    expect(clearLocalRoomCache).toHaveBeenCalledExactlyOnceWith("garden");
    expect(container.textContent).not.toContain(say("room.cache.cleared"));
    if (result === "dismissed") await click("Dismiss settings fixture");
    if (result === "room removed") await act(() => root.render(null));
    await act(async () => complete());
    if (result !== "open") {
      expect(onClosedOutcome).toHaveBeenCalledExactlyOnceWith("Garden", undefined, "room.cache.cleared");
      expect(container.textContent).not.toContain(say("room.cache.cleared"));
    } else {
      expect(onClosedOutcome).not.toHaveBeenCalled();
      expect(container.textContent).toContain(say("room.cache.cleared"));
    }
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["person", "site"])("the room creation draft and unsubmitted archives retire on %s change", async replacement => {
  const { root, container, dispatch } = mountReactDOM();
  type CopyInspection = { settings: { name: string }; retainedFileCount: number };
  let finishInspection!: (result: CopyInspection) => void;
  const inspectRoomCopy = vi.fn(() => new Promise<CopyInspection>(resolve => { finishInspection = resolve; }));
  const restoreRoomBackup = vi.fn(), onClose = vi.fn(), onCreated = vi.fn();
  const render = (person: string, site: string, sessionId: string) => act(() => {
    const channel = { self: { id: person }, state: { channel: { id: site, hostingMode: "lightweight" } },
      sessionId, connection: "connected", pending: new Set(), inspectRoomCopy, restoreRoomBackup } as unknown as ChannelController;
    root.render(createElement(ChannelRoomCreateDialog, { channel, creationPolicy: "ordinary", onClose, onCreated }));
  });
  const select = (homeClass: string, name: string) => {
    const home = Array.from(container.getElementsByTagName("*")).find(node => node.getAttribute("class") === homeClass)!;
    const input = home.getElementsByTagName("input")[0]!;
    Object.assign(input, { type: "file", files: [new File(["fixture"], name)] });
    return act(() => dispatch("change", input));
  };
  const hasInput = (value: string) => Array.from(container.getElementsByTagName("input"))
    .some(node => (node as unknown as HTMLInputElement).value === value);
  try {
    await render("visitor", "home", "old");
    await select("c3-backup-controls", "unsubmitted-backup.zip");
    await select("c3-room-copy-source", "room-copy.zip");
    await act(() => finishInspection({ settings: { name: "Personal draft" }, retainedFileCount: 2 }));
    await render("visitor", "home", "readmitted");
    expect(hasInput("Personal draft")).toBe(true);
    expect(container.textContent).toContain("room-copy.zip");
    expect(container.textContent).toContain("unsubmitted-backup.zip");

    await select("c3-room-copy-source", "still-inspecting.zip");
    await render(replacement === "person" ? "new-visitor" : "visitor", replacement === "site" ? "studio" : "home", "new");
    expect(hasInput("Personal draft")).toBe(false);
    expect(container.textContent).not.toContain("room-copy.zip");
    expect(container.textContent).not.toContain("unsubmitted-backup.zip");
    await act(() => finishInspection({ settings: { name: "Late inspection" }, retainedFileCount: 1 }));
    expect(hasInput("Late inspection")).toBe(false);
    expect(container.textContent).not.toContain("still-inspecting.zip");
    expect(restoreRoomBackup).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("room creation retires draft and stale inspections across return-to-owner and permission loss", async () => {
  const { root, container, dispatch } = mountReactDOM();
  type CopyInspection = { settings: { name: string }; retainedFileCount: number };
  const pendingInspections: Array<(result: CopyInspection) => void> = [];
  const inspectRoomCopy = vi.fn(() => new Promise<CopyInspection>(resolve => { pendingInspections.push(resolve); }));
  const render = (person: string, creationPolicy: "ordinary" | "owner_only" = "ordinary") => act(() => {
    const channel = { self: { id: person, name: "" }, state: { channel: { id: "home", hostingMode: "lightweight" } },
      connection: "connected", pending: new Set(), inspectRoomCopy } as unknown as ChannelController;
    root.render(createElement(ChannelRoomCreateDialog, { channel, creationPolicy, onClose() {}, onCreated() {} }));
  });
  const selectCopy = (name: string) => {
    const home = Array.from(container.getElementsByTagName("*")).find(node => node.getAttribute("class") === "c3-room-copy-source")!;
    const input = home.getElementsByTagName("input")[0]!;
    Object.assign(input, { type: "file", files: [new File(["fixture"], name)] });
    return act(() => dispatch("change", input));
  };
  const copyButton = () => Array.from(container.getElementsByTagName("button"))
    .find(button => button.textContent === say("room.copy.load"));
  const hasInput = (value: string) => Array.from(container.getElementsByTagName("input"))
    .some(node => (node as unknown as HTMLInputElement).value === value);
  try {
    await render("alice", "ordinary");
    await selectCopy("alice-1.zip");
    expect(copyButton()?.getAttribute("aria-disabled")).toBe("true");

    // Owner switch A -> B -> A while A's inspection is still pending.
    await render("bob", "ordinary");
    expect(hasInput(say("room.create.defaultName", { name: memberName("bob", "") }))).toBe(true);
    await render("alice", "ordinary");
    expect(copyButton()?.hasAttribute("disabled")).toBe(false);

    // A starts a newer inspection before the superseded one finishes.
    await selectCopy("alice-2.zip");
    expect(copyButton()?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => pendingInspections[0]({ settings: { name: "Stale Alice" }, retainedFileCount: 1 }));
    expect(hasInput("Stale Alice")).toBe(false);
    expect(container.textContent).not.toContain("alice-1.zip");
    expect(copyButton()?.getAttribute("aria-disabled")).toBe("true");

    await act(async () => pendingInspections[1]({ settings: { name: "Fresh Alice" }, retainedFileCount: 2 }));
    expect(hasInput("Fresh Alice")).toBe(true);
    expect(container.textContent).toContain("alice-2.zip");
    expect(copyButton()?.hasAttribute("disabled")).toBe(false);

    // Permission loss ordinary -> owner_only -> ordinary retires draft, copy and pending inspection.
    await selectCopy("before-lock.zip");
    await render("alice", "owner_only");
    expect(container.getElementsByTagName("form")).toHaveLength(0);
    await render("alice", "ordinary");
    expect(hasInput("Fresh Alice")).toBe(false);
    expect(container.textContent).not.toContain("alice-2.zip");
    await act(async () => pendingInspections[2]({ settings: { name: "Locked Draft" }, retainedFileCount: 3 }));
    expect(hasInput("Locked Draft")).toBe(false);
    expect(container.textContent).not.toContain("before-lock.zip");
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

test.each([undefined, "room_busy", "a_later_reason"])("site settings keeps rooms with their host while the site says %s", async change => {
  const { root, container, dispatch } = mountReactDOM();
  const channel = { connection: "connected", pending: new Set(), updateDomain: vi.fn(), setRoomCreationPolicy: vi.fn(), setHostingMode: vi.fn(),
    state: { channel: { name: "Garden", icon: "couch", can: ["manage_site"], roomCreationPolicy: "ordinary",
      hostingMode: "hosted", hostingModeChange: change } } } as unknown as ChannelController;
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
    expect(option("hosted")?.hasAttribute("disabled")).toBe(false);
    expect(option("lightweight")?.hasAttribute("disabled")).toBe(true);
    expect(container.textContent).toContain(say(change === "room_busy" ? "channel.siteSettings.hostingReason.room_busy" : "channel.siteSettings.hostingReason.other"));
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("room settings keeps Save in reach of every section and saves through form submission", async () => {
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
    // The room, its network and its records are titled sections of one page, not tabs.
    const titles = Array.from(container.getElementsByTagName("h3")).map(node => node.textContent);
    expect(titles).toEqual([say("room.settings.roomTab"), say("room.settings.connectionTab"), say("room.settings.recordsTab")]);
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

test.each(["", "   "])("room settings brings a cleared or blank room name back to validation (%j)", async invalidName => {
  const { root, container, dispatch } = mountReactDOM();
  const updateRoom = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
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
    const focus = vi.fn();
    const reportValidity = vi.fn(() => false);
    Object.assign(name, { focus, reportValidity });

    await act(() => dispatch("change", Object.assign(name, { type: "text", value: invalidName })));
    const save = buttons().find(node => node.textContent === say("room.action.save"));
    expect(save).toBeDefined();
    expect(save?.hasAttribute("disabled")).toBe(false);
    const form = container.getElementsByTagName("form")[0];
    expect(save?.getAttribute("form")).toBe(form.getAttribute("id"));

    await act(() => dispatch("submit", form));
    expect(updateRoom).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // The field is emptied before it reports, so a blank name shows as missing rather than passing `required`.
    expect(name).toHaveProperty("value", "");
    expect(focus).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);
    frames[0](0);
    expect(focus).toHaveBeenCalledOnce();
    expect(reportValidity).toHaveBeenCalledOnce();

    // Entering a valid trimmed name recovers and saves.
    await act(() => dispatch("change", Object.assign(name, { type: "text", value: "  Patio  " })));
    await act(() => dispatch("submit", form));
    expect(updateRoom).toHaveBeenCalledExactlyOnceWith("garden", expect.objectContaining({ name: "Patio" }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("language control restores focus to the newly pinned marker when choosing an extra language replaces its trigger", async () => {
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
    const marker = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("class")?.includes("lr-lang-marker"))!;
    expect(marker).toBeDefined();
    expect(marker.getAttribute("lang")).toBe("ja");
    expect(focusedTarget).toBe(marker);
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

    // 1. Offline failure on ja keeps zh active, clears focus intent, and shows a retryable alert.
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
    const koMarker = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("class")?.includes("lr-lang-marker"))!;
    expect(koMarker.getAttribute("lang")).toBe("ko");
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
      expect(focusedTarget === koMarker).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(copy.say("mode.language")).toBe("表示言語");
    expect((focusedTarget as HTMLElement).getAttribute("lang")).toBe("ja");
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
