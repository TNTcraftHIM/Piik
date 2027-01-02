import { getEventListeners } from "node:events";
import { RoomConversation, type RoomConversationPort } from "../src/client/channel/room-conversation";
import { expect, test, vi } from "vitest";
import { act, createElement, useLayoutEffect, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { mountReactDOM } from "./fixtures/react-dom";
import { ChannelAttachments, DraftFileUnreadable } from "../src/client/channel/attachments";
import { ChannelConversation, RoomComposersProvider } from "../src/client/channel/components/ChannelConversation";
import { BrowserUpdateRequired } from "../src/client/lib/abort-signal";
import { RoomInteractionSession } from "../src/client/lib/room-interactions";
import * as hosting from "../src/client/channel/hosting";
import type { ChannelMessage, ProfilePage } from "../src/client/channel/protocol";
import { useProfileDirectory } from "../src/client/channel/use-channel";
import type { ChatSubmission } from "../src/client/channel/types";
import { say, setCopy } from "../src/client/ui/copy";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { SurfaceDocument } from "../src/client/ui/panel-window";

/** One view with the composers it writes in. */
function ConversationView({ rooms, onSend, ...pane }: ComponentProps<typeof ChannelConversation>
  & Pick<ComponentProps<typeof RoomComposersProvider>, "rooms" | "onSend">) {
  return createElement(RoomComposersProvider, { rooms, onSend, onDiscardSend: pane.onDiscardSend, children: createElement(ChannelConversation, pane) });
}

function conversationProps(times: number[]) {
  setCopy({ lang: "en" });
  const messages: ChannelMessage[] = times.map((time, index) => ({ id: `message-${index}`, seq: index + 1,
    userId: "author", text: `Message ${index + 1}`, time, attachments: [] }));
  return {
    roomId: "room", messages, users: [], profiles: new Map(),
    queryProfiles: async () => ({ profiles: [], total: 0, nextCursor: null }), loadProfiles: async () => [], selfUserId: "self", authorized: true, canSend: true,
    hidden: false, available: true, attachments: {} as never,
    history: { hasMore: false, atLatest: true }, loadingHistory: false, onHistory: async () => {},
    onLatest: async () => {}, onSend: async () => {}, interaction: null,
  };
}

/** Gives the mounted page a window that shows it. */
function showPage(hasFocus = () => true) {
  class Observer { observe() {} disconnect() {} }
  vi.stubGlobal("IntersectionObserver", Observer);
  Object.assign(window, { ResizeObserver: Observer, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout: () => 0, clearTimeout() {},
    getComputedStyle: () => ({ visibility: "visible", getPropertyValue: () => "" }) });
  Object.assign(document, { defaultView: window, hidden: false, querySelector: () => null, hasFocus });
}

function historyMarkup(times: number[]) {
  return renderToStaticMarkup(createElement(ConversationView, conversationProps(times)));
}

test("only visible conversation authors need pictures, including an author who was also mentioned", async () => {
  const { root } = mountReactDOM();
  const props = conversationProps([1, 2, 3, 4]);
  props.messages[0].reply = { seq: 0, text: "Quote", userId: "quoted", notify: true };
  props.messages[0].text = "@Sam";
  props.messages[0].mentions = [{ userId: "other", start: 0, end: 4 }];
  props.messages[2].userId = "other";
  props.messages[3].userId = "archived";
  props.messages[3].archivedAuthorName = "A";
  const loadProfiles = vi.fn(async (_ids: readonly string[], _signal?: AbortSignal) => []);
  const render = (hidden: boolean) => act(() => root.render(createElement(ConversationView, { ...props, loadProfiles, hidden })));
  try {
    await render(true);
    expect(loadProfiles).not.toHaveBeenCalled();
    await render(false);
    expect(loadProfiles).toHaveBeenCalledExactlyOnceWith(["author", "other"], expect.any(AbortSignal));
    await render(true);
    expect(loadProfiles.mock.calls[0][1]?.aborted).toBe(true);
  } finally { await act(() => root.unmount()); vi.unstubAllGlobals(); }
});

test("history reuses only identical ordered user summaries, independent of a caller's mutable list", async () => {
  const { root, container } = mountReactDOM();
  const props = conversationProps([1]);
  const users = [
    { id: "author", name: "Sam", version: "a".repeat(64), unlisted: false },
    { id: "friend", name: "Sam", version: "a".repeat(64), unlisted: false },
  ];
  const render = (next: typeof users) => act(() => root.render(createElement(ConversationView, { ...props, users: next })));
  const projected = vi.spyOn(props.messages, "map");
  try {
    const decoded = structuredClone(users);
    await render(decoded);
    expect(container.textContent).toContain("Sam");
    projected.mockClear();
    decoded[0].name = "changed by consumer";
    decoded.push({ ...decoded[0], id: "extra" });
    await render(structuredClone(users));
    expect(projected).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("changed by consumer");
    for (const next of [
      [...users].reverse(),
      [users[1], { ...users[0], version: "b".repeat(64) }],
      [users[1], { ...users[0], version: "b".repeat(64), unlisted: true }],
      [users[1], { ...users[0], version: "b".repeat(64), unlisted: true, name: "Rae" }],
    ]) {
      projected.mockClear();
      await render(next);
      expect(projected).toHaveBeenCalled();
    }
    expect(container.textContent).toContain("Rae");
    await render([users[1]]);
    expect(container.textContent).not.toContain("Rae");
    await render(users);
    expect(container.textContent).toContain("Sam");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});


test("a confirmed empty greeting survives a reconnect only while this history is still current", async () => {
  const { root, container } = mountReactDOM();
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.mocked(document.createElement).mockImplementation(tag => Object.assign(create(tag), { getClientRects: () => [], getBoundingClientRect: () => ({ top: 0, bottom: 0 }) as DOMRect }));
  showPage();
  const props = conversationProps([]);
  const empty = { hasMore: false, atLatest: true, emptyThrough: 0 };
  const render = (changes: Partial<Parameters<typeof ConversationView>[0]>) => act(() =>
    root.render(createElement(ConversationView, { ...props, history: empty, lastMessageSeq: 0, ...changes })));
  const greeting = () => Array.from(container.getElementsByTagName("p")).find(node => node.getAttribute("class") === "c3-chat-empty");
  try {
    await render({ loadingHistory: true, history: undefined });
    expect(greeting()).toBeUndefined();
    await render({ bindingId: "first" });
    const line = greeting();
    const text = line?.textContent;
    expect(text).toBeTruthy();
    const checkGreeting = () => {
      expect(greeting() === line).toBe(true);
      expect(greeting()?.textContent).toBe(text);
    };
    await render({ available: false, canSend: false });
    checkGreeting();
    await render({ bindingId: "next", loadingHistory: true });
    checkGreeting();
    expect(Array.from(container.getElementsByTagName("div")).some(node => node.getAttribute("class") === "c3-conversation-loading")).toBe(false);
    await render({ bindingId: "next", history: { ...empty } });
    checkGreeting();
    await render({ history: { ...empty, refreshFailed: true } });
    expect(greeting()).toBeUndefined();
    await render({ authorized: false });
    expect(greeting()).toBeUndefined();
    await render({ messages: conversationProps([1]).messages, hidden: true });
    expect(greeting()).toBeUndefined();
    await render({ loadingHistory: true, lastMessageSeq: 1 });
    expect(greeting()).toBeUndefined();
    await render({ roomId: "other", history: undefined, loadingHistory: true });
    expect(greeting()).toBeUndefined();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a pending send stays in the latest view from submission through the first history read", () => {
  const sendingMessages = [{ id: "outgoing", text: "First send", attachments: [], preparing: false, submittedAt: 1 }];
  const props = { ...conversationProps([]), history: undefined, sendingMessages };
  const render = (changes: Partial<Parameters<typeof ConversationView>[0]>) =>
    renderToStaticMarkup(createElement(ConversationView, { ...props, ...changes }));
  expect(render({})).toContain("First send");
  const browsing = render({ pending: new Set(["browse:room"]) });
  expect(browsing).toContain("First send");
  expect(browsing).toContain("Loading messages…");
  expect(browsing).not.toContain("Load messages");
  expect(render({ pending: new Set(["browse:other"]) })).toContain("Load messages");
  const denied = render({ authorized: false, pending: new Set(["browse:room"]) });
  expect(denied).not.toContain("Loading messages…");
  expect(denied).not.toContain("Load messages");
  const initial = render({ loadingHistory: true });
  expect(initial).toContain("c3-conversation-loading");
  expect(initial).toContain("c3-message-sending");
  expect(initial).toContain("First send");
  expect(initial.indexOf("First send")).toBeLessThan(initial.indexOf("c3-conversation-loading"));
  // A live message may arrive before the first page, even if that read fails.
  const { messages, history } = conversationProps([1]);
  const live = render({ messages, loadingHistory: true });
  expect(live).toContain("First send");
  expect(live).toContain("Loading messages…");
  expect(live).not.toContain("Load messages");
  const interrupted = render({ messages });
  expect(interrupted).toContain("First send");
  expect(interrupted).toContain("Load messages");
  expect(render({ messages, history })).toContain("First send");
  for (const page of [[], messages]) {
    expect(render({ messages: page, history: { hasMore: true, atLatest: false } })).not.toContain("First send");
  }
  const revoked = render({ authorized: false, loadingHistory: true });
  expect(revoked).not.toContain("First send");
  expect(revoked).not.toContain("Loading messages…");
  expect(render({ authorized: false })).not.toContain("Load messages");
  expect(render({ selfUserId: undefined })).not.toContain("First send");
});

test("a send stays in the latest window through confirmation, never in an older window or after revocation", async () => {
  const { root, container, dispatch } = mountReactDOM();
  showPage();
  Object.assign(window, { IntersectionObserver });
  const { onSend, ...pane } = conversationProps([1, 2]);
  const [first, latest] = pane.messages;
  const onHistory = vi.fn<ComponentProps<typeof ChannelConversation>["onHistory"]>(async () => {});
  const render = (changes: Partial<ComponentProps<typeof ChannelConversation>>) => act(async () => {
    const props = { ...pane, messages: [latest], onHistory, ...changes };
    root.render(createElement(RoomComposersProvider, { onSend, children: [
      createElement(ChannelConversation, { ...props, key: "page" }),
      createElement(ChannelConversation, { ...props, key: "window", floating: true }),
    ] }));
  });
  const rows = () => Array.from(container.getElementsByTagName("div"))
    .filter(node => node.getAttribute("role") === "log")
    .map(log => Array.from(log.getElementsByTagName("article"), row => row.getAttribute("data-message-seq") || row.getAttribute("data-message-id")));
  try {
    await render({ history: { hasMore: true, before: 2, atLatest: true } });
    const earlier = Array.from(container.getElementsByTagName("button")).find(button => button.textContent === "Earlier messages")!;
    await act(() => dispatch("click", earlier));
    const view = onHistory.mock.calls[0][1];
    const older = { messages: [first], history: { hasMore: false, atLatest: false } };
    const history = { ...pane.history, places: new Map([[view, older]]) };
    const sendingMessages = [{ id: "out", text: "From the window", attachments: [], preparing: false, submittedAt: 3 }];
    await render({ history, sendingMessages });
    expect(rows()).toEqual([["1"], ["2", "out"]]);
    const confirmed = { ...latest, id: "out", text: "From the window", userId: "self", seq: 3 };
    await render({ history, messages: [latest, confirmed] });
    expect(rows()).toEqual([["1"], ["2", "3"]]);
    const next = [{ ...sendingMessages[0], id: "next", text: "Next send" }];
    await render({ history, messages: [latest, confirmed], sendingMessages: next });
    expect(rows()).toEqual([["1"], ["2", "3", "next"]]);
    await render({ authorized: false, canSend: false, messages: [], history: undefined, sendingMessages: next });
    expect(rows()).toEqual([[], []]);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a long wait for the first messages restarts the runtime download only while one runs", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.mocked(document.createElement).mockImplementation(tag => Object.assign(create(tag), { getBoundingClientRect: () => ({ top: 0, bottom: 0 }) as DOMRect }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const restart = vi.fn();
  let download: (() => void) | undefined = restart;
  const props = { ...conversationProps([]), loadingHistory: true, runtimeRetry: () => download };
  const status = () => Array.from(container.getElementsByTagName("span")).find(node => node.getAttribute("role") === "status")?.textContent;
  const retry = () => Array.from(container.getElementsByTagName("button")).find(node => node.textContent?.includes("Retry"));
  const pass = () => act(() => vi.advanceTimersByTimeAsync(LONG_WAIT_MS));
  try {
    await act(() => root.render(createElement(ConversationView, props)));
    expect([status(), retry()]).toEqual(["Loading messages…", undefined]);
    await pass();
    expect(status()).toBe("This is taking a while.");
    await act(() => dispatch("click", retry()));
    expect(restart).toHaveBeenCalledOnce();
    expect([status(), retry()]).toEqual(["Loading messages…", undefined]);
    // The runtime has arrived, so only the room's answer is still on its way.
    download = undefined;
    await pass();
    expect([status(), retry()]).toEqual(["This is taking a while.", undefined]);
  } finally {
    await act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test("the first loaded day has an absolute date and message metadata exposes the full timestamp", () => {
  const date = new Date(2020, 0, 1, 20, 0, 12);
  const html = historyMarkup([date.getTime(), date.getTime() + 30_000]);
  expect(html.match(/class="c3-message-date"/g)).toHaveLength(1);
  expect(html).toContain(date.toLocaleDateString("en", { dateStyle: "long" }));
  const timestamp = date.toLocaleString("en", { dateStyle: "long", timeStyle: "long" });
  expect(html).toContain(`title="${timestamp}" aria-label="${timestamp}"`);
  expect(html).toContain('c3-message c3-reaction-message is-continuation');
  const continuation = html.split('is-continuation')[1];
  expect(continuation).toContain('<div class="visually-hidden"><strong>');
  expect(continuation).toContain(new Date(date.getTime() + 30_000).toISOString());
});

test("same-author messages break at local midnight, while a UTC date boundary alone does not", () => {
  const previousZone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const midnight = [new Date(2020, 0, 1, 23, 59, 30).getTime(), new Date(2020, 0, 2, 0, 0, 30).getTime()];
    expect(historyMarkup(midnight).match(/class="c3-message-date"/g)).toHaveLength(2);
    expect(historyMarkup(midnight)).not.toContain('is-continuation');
    const utcMidnight = [Date.parse("2020-01-02T23:59:30Z"), Date.parse("2020-01-03T00:00:30Z")];
    expect(historyMarkup(utcMidnight).match(/class="c3-message-date"/g)).toHaveLength(1);
    expect(historyMarkup(utcMidnight)).toContain('is-continuation');
  } finally {
    if (previousZone === undefined) delete process.env.TZ; else process.env.TZ = previousZone;
  }
});

test("prepending history keeps one divider per local day", () => {
  const first = new Date(2020, 0, 1, 20).getTime(), earlier = new Date(2019, 11, 31, 20).getTime();
  expect(historyMarkup([first, first + 30_000]).match(/class="c3-message-date"/g)).toHaveLength(1);
  expect(historyMarkup([first - 30_000, first, first + 30_000]).match(/class="c3-message-date"/g)).toHaveLength(1);
  expect(historyMarkup([earlier, first, first + 30_000]).match(/class="c3-message-date"/g)).toHaveLength(2);
});

test("a known author's name and picture open their card, and on any confirmed row a known person's mention does", () => {
  const first = new Date(2020, 0, 1, 20).getTime();
  const props = conversationProps([first, first + 30_000, first + 60_000, first + 90_000]);
  for (const message of props.messages) Object.assign(message, { text: "@Ada look", mentions: [{ userId: "author", start: 0, end: 4 }] });
  props.messages[2] = { ...props.messages[2], userId: "copied", archivedAuthorName: "Old name" };
  props.messages[3] = { ...props.messages[3], userId: "loading" };
  const users = [{ id: "author", name: "Ada", version: "0".repeat(64) }, { id: "self", name: "Me", version: "0".repeat(64) }];
  const sendingMessages = [{ id: "sending", text: "@Ada look", mentions: [{ userId: "author", start: 0, end: 4 }], attachments: [], preparing: false, submittedAt: first + 120_000 }];
  const html = renderToStaticMarkup(createElement(ConversationView, { ...props, users, sendingMessages, onOpenMember() {} }));
  const [author, continuation, archived, loading, sending] = html.split('data-message-id="').slice(1);
  const mention = '<button type="button" aria-haspopup="dialog" class="c3-message-mention" title="Ada">@Ada</button>';
  for (const row of [author, continuation, loading]) expect(row).toContain(mention);
  expect(archived).toContain('<mark class="c3-message-mention">@Ada</mark>');
  expect(sending).toContain('<mark class="c3-message-mention" title="Ada">@Ada</mark>');
  expect(author).toContain('class="c3-message-avatar" tabindex="-1" aria-hidden="true"');
  expect(author).toContain('<strong><button type="button" class="c3-message-author" aria-haspopup="dialog">Ada</button></strong>');
  expect(continuation).not.toMatch(/c3-message-(author|avatar)/);
  expect(archived).not.toMatch(/c3-message-(author|avatar)/);
  expect(archived).toContain("<strong>Old name</strong>");
  expect(loading).not.toMatch(/c3-message-(author|avatar)/);
  expect(sending).toMatch(/^sending"/);
  expect(sending).toContain("<strong>Me</strong>");
  expect(sending).not.toMatch(/c3-message-(author|avatar)/);
});

test.each([true, false])("message tap and embedded controls with touch input %s", async touch => {
  const { container, root, dispatch } = mountReactDOM();
  const props = conversationProps([1]);
  props.messages[0].text = "[Piik](https://example.org)";
  props.messages[0].reactions = { revision: 1, counts: { heart: 1 } };
  const send = vi.fn(() => true);
  const interaction = new RoomInteractionSession(send);
  interaction.authenticated("self");
  interaction.receive({ type: "room-interactions-ready", serverTime: Date.now() });
  send.mockClear();
  try {
    await act(() => root.render(createElement(ConversationView, { ...props, interaction })));
    const row = container.getElementsByTagName("article")[0];
    const actions = Array.from(row.getElementsByTagName("*")).find(el => el.getAttribute("class")?.includes("c3-content-actions"))!;
    const show = vi.fn();
    Object.assign(actions, { showPopover: show, focus: vi.fn() });
    Object.assign(row, {
      querySelector: () => actions,
      contains: (node: unknown) => node === row || Array.from(row.getElementsByTagName("*")).some(child => child === node),
    });
    Object.assign(row.ownerDocument!, { getSelection: () => null, defaultView: { HTMLIFrameElement: class {}, matchMedia: () => ({ matches: touch }) } });
    const link = row.getElementsByTagName("a")[0];
    const chip = Array.from(row.getElementsByTagName("button")).find(el => el.getAttribute("class")?.includes("c3-message-reaction"))!;
    for (const control of [link, chip]) {
      Object.assign(control, { closest: (selector: string) => selector.split(",").some(s => s.trim() === control.tagName) ? control : null });
      await act(() => dispatch("click", control));
    }
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "send-room-interaction", payload: { kind: "reaction", reaction: "heart" },
      contentTarget: { messageSeq: props.messages[0].seq, messageId: props.messages[0].id },
    }));
    expect(show).not.toHaveBeenCalled();
    await act(() => dispatch("click", row));
    expect(show).toHaveBeenCalledTimes(touch ? 1 : 0);
    if (touch) expect(actions.getAttribute("popover")).toBe("auto");
    else {
      const picker = Array.from(actions.getElementsByTagName("button")).find(el => el.getAttribute("class")?.includes("c3-add-reaction"));
      expect(picker?.getAttribute("aria-haspopup")).toBe("dialog");
    }
  } finally { await act(() => root.unmount()); interaction.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("chat skips unrelated pending actions but follows a deletion here and an author's new name", async () => {
  const { root, container } = mountReactDOM();
  const props = { ...conversationProps([1, 2]), canModerate: true, onDeleteMessage: vi.fn(), unreadAfter: 2, lastMessageSeq: 2 };
  const users = [{ id: "author", name: "Ana", version: "a".repeat(64) }];
  const render = (key: string, summaries = users) => act(() => root.render(createElement(ConversationView,
    { ...props, users: summaries, pending: new Set([key]) })));
  const rows = vi.spyOn(props.messages, "map"), unread = vi.spyOn(props.messages, "find");
  try {
    await render("voice:room");
    expect(container.textContent).toContain("Ana");
    rows.mockClear(); unread.mockClear();
    await render("voice:other");
    await render("delete-message:other:message-0");
    expect(rows).not.toHaveBeenCalled();
    expect(unread).not.toHaveBeenCalled();
    await render("delete-message:room:message-0");
    expect(rows).toHaveBeenCalled();
    await render("voice:room", [{ ...users[0], name: "Bea", version: "b".repeat(64) }]);
    expect(container.textContent).toContain("Bea");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});


function clipboardFile(target: EventTarget, name: string, types = ["Files"]) {
  const preventDefault = vi.fn();
  for (let node: Node | null = target as Node; node; node = node.parentNode) {
    const paste = vi.mocked(node.addEventListener)?.mock?.calls.find(([type, , capture]) => type === "paste" && !capture)?.[1];
    if (typeof paste !== "function") continue;
    paste({ type: "paste", target, preventDefault, clipboardData: { types, files: [new File(["x"], name)] } } as unknown as ClipboardEvent);
    return preventDefault;
  }
  throw new Error("Missing paste listener");
}

test("pasting files stays in the current room and leaves native text paste to the composer", async () => {
  const { container, root } = mountReactDOM();
  const props = conversationProps([]);
  const render = (roomId: string) => act(() => root.render(createElement(ConversationView, { ...props, roomId })));
  try {
    await render("first");
    const field = container.getElementsByTagName("textarea")[0], log = container.getElementsByTagName("section")[0];
    const focus = vi.fn();
    Object.assign(field, { focus });
    Object.assign(log, { contains: () => true });
    const editor = container.ownerDocument!.createElement("input");
    Object.assign(editor, { closest: () => editor });
    log.appendChild(editor);
    await act(() => { expect(clipboardFile(editor, "elsewhere.txt", ["Files", "text/plain"])).not.toHaveBeenCalled(); });
    expect(focus).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("elsewhere.txt");
    log.removeChild(editor);
    await act(() => { expect(clipboardFile(field, "note.txt", ["Files", "text/plain"])).not.toHaveBeenCalled(); });
    expect(container.textContent).toContain("note.txt");
    await act(() => { expect(clipboardFile(log, "second.txt")).toHaveBeenCalledOnce(); });
    expect(container.textContent).toContain("second.txt");
    expect(focus).toHaveBeenCalled();
    await render("other");
    expect(container.textContent).not.toContain("note.txt");
    await render("first");
    expect(container.textContent).toContain("note.txt");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("choosing Delete closes message actions and Cancel returns focus to the row", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const props = { ...conversationProps([1]), selfUserId: "author", onDeleteMessage: vi.fn() };
  const page = container.ownerDocument!;
  const portal = page.createElement("div");
  Object.assign(page, { body: portal, dispatchEvent: vi.fn() });
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  const toggles = new Map<Element, EventListener>();
  vi.mocked(document.createElement).mockImplementation(tag => {
    const node = create(tag);
    vi.mocked(node.addEventListener).mockImplementation((type, listener) => {
      if (type === "toggle" && typeof listener === "function" && !toggles.has(node)) toggles.set(node, listener);
    });
    return node;
  });
  try {
    await act(() => root.render(createElement(ConversationView, props)));
    container.appendChild(portal);
    const row = container.getElementsByTagName("article")[0];
    const panel = Array.from(row.getElementsByTagName("*")).find(el => el.getAttribute("class")?.includes("c3-content-actions"))!;
    const button = (label: string) => Array.from(container.getElementsByTagName("button")).find(el => el.getAttribute("aria-label") === label)!;

    const hide = vi.fn(), focus = vi.fn();
    Object.assign(panel, { matches: (selector: string) => selector === ":popover-open", hidePopover: hide });
    Object.assign(row, { focus, isConnected: true });
    const toggle = toggles.get(panel as unknown as Element);
    expect(toggle).toBeDefined();
    await act(() => toggle!({ type: "toggle", target: panel, newState: "open" } as unknown as Event));
    expect(panel.getAttribute("aria-label")).toBe("Message actions");
    const remove = button("Delete this message");
    expect(remove.textContent).toContain("Delete this message");
    await act(() => dispatch("click", remove));
    expect(hide).toHaveBeenCalledOnce();
    expect(container.getElementsByTagName("dialog").length).toBe(1);
    const focusField = vi.fn();
    Object.assign(container.getElementsByTagName("textarea")[0], { focus: focusField });
    // The dialog and its actions are portals. A paste here must not reach the draft behind them.
    await act(() => {
      const paste = clipboardFile(button("Cancel"), "in-dialog.txt");
      expect(paste).not.toHaveBeenCalled();
    });
    expect(focusField).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("in-dialog.txt");
    Object.assign(page, { defaultView: { HTMLIFrameElement: class {}, requestAnimationFrame: (next: () => void) => next() } });
    focus.mockClear();
    await act(() => dispatch("click", button("Cancel")));
    expect(focus).toHaveBeenCalledOnce();
    expect(props.onDeleteMessage).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("returning a detached conversation to collapsed chat preserves its message edit through a new writer until the history is replaced", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const popout = Object.assign(new EventTarget(), { defaultView: null }) as unknown as Document;
  const props = { ...conversationProps([1]), selfUserId: "author", onEditMessage: vi.fn() };
  const render = (owner: Document | null, hidden: boolean, bindingId?: string, historyLineage = "original", available = true) => act(() =>
    root.render(createElement(SurfaceDocument.Provider, { value: owner },
      createElement(ConversationView, { ...props, bindingId, rooms: [{ id: props.roomId, historyLineage, can: ["read"] }],
        hidden, available, floating: owner !== null }))));
  const composer = () => container.getElementsByTagName("textarea")[0] as unknown as HTMLTextAreaElement;
  try {
    await render(popout, false, "binding");
    const edit = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === "Edit message");
    expect(edit).toBeDefined();
    (edit as unknown as HTMLButtonElement).blur = vi.fn();
    composer().focus = vi.fn();
    await act(() => dispatch("click", edit));
    expect(composer().getAttribute("aria-label")).toBe("Editing message");

    await render(null, true);
    await render(null, false);
    expect(composer().getAttribute("aria-label")).toBe("Editing message");
    expect(composer().value).toBe("Message 1");
    expect(props.onEditMessage).not.toHaveBeenCalled();

    // A save that lost the room says so for as long as the room is offline.
    props.onEditMessage.mockRejectedValueOnce(new Error("room_host_offline"));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    await render(null, false, undefined, "original", false);
    expect(container.textContent).toContain(say("channel.error.roomHostOffline"));

    await render(null, false, "next");
    expect(composer().getAttribute("aria-label")).toBe("Editing message");
    expect(container.textContent).not.toContain(say("channel.error.roomHostOffline"));

    await render(null, false, "next", "replacement");
    expect(composer().getAttribute("aria-label")).toBe("Message");
    expect(composer().value).toBe("");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("an edited mention keeps its card trigger only while it names the same person", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const props = conversationProps([1]);
  const onOpenMember = vi.fn();
  const render = (userId: string, name: string) => act(() => root.render(createElement(ConversationView, {
    ...props, onOpenMember,
    users: [{ id: "author", name, version: "0".repeat(64) }, { id: "friend", name: "Ada", version: "1".repeat(64) }],
    messages: [{ ...props.messages[0], text: "@Ada", mentions: [{ userId, start: 0, end: 4 }] }],
  })));
  const trigger = () => Array.from(container.getElementsByTagName("button")).find(button => button.textContent === "@Ada")!;
  try {
    await render("author", "Ada");
    const original = trigger();
    await act(() => dispatch("click", original));
    expect(onOpenMember).toHaveBeenCalledWith("author", original);
    await render("author", "Alice");
    expect(trigger().getAttribute("title")).toBe("Alice");
    expect(trigger()).toBe(original);
    await render("friend", "Alice");
    expect(trigger() === original).toBe(false);
    await act(() => dispatch("click", trigger()));
    expect(onOpenMember).toHaveBeenLastCalledWith("friend", trigger());
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a mention asked for from a person's card lands in the composer once it shows, and once", async () => {
  const { container, root } = mountReactDOM();
  const handled = vi.fn();
  const props = conversationProps([1]);
  const render = (hidden: boolean, mentionRequest?: { id: string; name: string }) => act(() =>
    root.render(createElement(ConversationView, { ...props, hidden, mentionRequest, onMentionRequestHandled: handled })));
  const composer = () => container.getElementsByTagName("textarea")[0] as unknown as HTMLTextAreaElement;
  try {
    const ada = { id: "ada", name: "Ada" };
    await render(true, ada);
    expect(handled).not.toHaveBeenCalled();
    await render(false, ada);
    expect(handled).toHaveBeenCalledTimes(1);
    expect(composer().value).toBe("@Ada ");
    await render(false);
    expect(composer().value).toBe("@Ada ");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["reused sequence", "missing sequence"])("same-room rebinding retires an off-page reply jump with %s", async scenario => {
  let reject!: (error: Error) => void;
  const onMessage = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const props = conversationProps([1]);
  props.messages[0].seq = 8;
  props.messages[0].reply = { seq: 3, userId: "author", text: "Original", notify: false };
  const { container, root, dispatch } = mountReactDOM();
  const render = (bindingId: string, messages = props.messages) => act(() =>
    root.render(createElement(ConversationView, { ...props, onMessage, bindingId, messages })));
  const focus = vi.fn(), scroll = vi.fn(), animate = vi.fn();
  const status = "The original message is unavailable.";
  try {
    await render("old");
    const reference = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("class") === "c3-message-reference");
    expect(reference).toBeDefined();
    await act(() => dispatch("click", reference));
    expect(onMessage).toHaveBeenCalledExactlyOnceWith("room", expect.any(String), 3);

    const log = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "log")!;
    const getStyle = () => ({ backgroundColor: "transparent", getPropertyValue: () => "0ms" });
    const replacement = { ownerDocument: { defaultView: { getComputedStyle: getStyle } },
      dataset: { messageId: "replacement" }, focus, scrollIntoView: scroll, animate };
    Object.assign(log, { querySelector: (selector: string) => scenario === "reused sequence" && selector === '[data-message-seq="3"]' ? replacement : null });
    vi.stubGlobal("getComputedStyle", getStyle);
    await render("new", [{ ...props.messages[0], id: "replacement", seq: scenario === "reused sequence" ? 3 : 4 }]);
    await act(async () => { reject(new Error("old binding interrupted")); });
    expect(focus).not.toHaveBeenCalled();
    expect(scroll).not.toHaveBeenCalled();
    expect(animate).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(status);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
const searchButton = (container: Element) => Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("id")?.endsWith("-toggle"))!;
const fileLimits = { maxRetainedBytes: 200, maxRetainedFiles: 2, maxInlineImageBytes: 100, maxInlineImageEdge: 10 };

test.each(["replaced", "revoked", "new user", "pinned"] as const)("a chat search survives a new writer with the same history until %s", async reason => {
  const { container, root, dispatch } = mountReactDOM();
  const props = conversationProps([1]), onLatest = vi.fn(props.onLatest);
  const field = () => Array.from(container.getElementsByTagName("input")).find(node => Reflect.get(node, "type") === "search");
  const render = (bindingId?: string, end = false) => act(() => root.render(createElement(ConversationView, {
    ...props, onLatest, bindingId, available: !!bindingId, floating: reason === "pinned", pinned: end && reason === "pinned",
    messages: end && reason === "replaced" ? [] : props.messages,
    history: end && reason === "replaced" ? undefined : { ...props.history, atLatest: !(end && reason === "pinned") },
    authorized: !(end && reason === "revoked"),
    selfUserId: end && reason === "new user" ? "other" : props.selfUserId,
  })));
  try {
    await render("original");
    const toggle = searchButton(container);
    await act(() => dispatch("click", toggle));
    const input = field()!;
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)?.getAttribute("role")).toBe("search");
    Object.assign(input, { attachEvent() {}, detachEvent() {} });
    await act(() => { dispatch("focusin", input); Object.assign(input, { value: "Message" }); dispatch("keydown", input, "e"); });
    expect(container.getElementsByTagName("mark")).toHaveLength(1);
    await act(() => dispatch("focusout", input));
    await render();
    expect(field()).toBe(input);
    await render("next");
    expect(field()).toBe(input);
    expect(Reflect.get(input, "value")).toBe("Message");
    expect(container.getElementsByTagName("mark")).toHaveLength(1);
    await render("replacement", true);
    expect(field()).toBeUndefined();
    if (reason !== "revoked") expect(searchButton(container).getAttribute("aria-expanded")).toBe("false");
    // A pinned window takes no input: older messages opened from the search give way to the newest too.
    if (reason === "pinned") expect(onLatest).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each([false, true])("an earlier read keeps a visible row through failure, eviction and retry (browser adjusted: %s)", async adjusted => {
  const { container, root, dispatch } = mountReactDOM();
  showPage();
  Object.assign(window, { IntersectionObserver: class { observe() {} disconnect() {} } });
  const props = conversationProps([1, 2, 3, 4, 5, 6]);
  let reject!: (error: Error) => void;
  let finish!: () => void;
  const onHistory = vi.fn(() => new Promise<void>((resolve, fail) => { finish = resolve; reject = fail; }));
  const render = (first: number, loadingHistory: boolean) => act(async () => root.render(createElement(ConversationView, {
    ...props, onHistory, loadingHistory, messages: props.messages.slice(first, first + 4),
    history: { ...props.history, hasMore: true, before: first + 1 },
  })));
  try {
    await render(1, false);
    const divs = () => Array.from(container.getElementsByTagName("div"));
    const log = divs().find(el => el.getAttribute("role") === "log")!;
    const content = divs().find(el => el.getAttribute("class") === "c3-message-content")!;
    const rows = () => Array.from(container.getElementsByTagName("article"), row =>
      Object.assign(row, { dataset: { messageId: row.getAttribute("data-message-id") } }));
    const bodies = () => divs().filter(el => el.getAttribute("class") === "c3-message-content-body");
    const earlier = () => Array.from(container.getElementsByTagName("button")).find(el => el.getAttribute("aria-label")?.includes("Earlier messages"))!;
    let scroll = 0, offset = 0, reads = 0;
    const rect = (top: number) => ({ top, bottom: top + 100 });
    Object.assign(content, { getBoundingClientRect: () => rect(-scroll) });
    Object.assign(log, { getClientRects: () => [], getBoundingClientRect: () => rect(0), contains: (el: unknown) => [...rows(), ...bodies()].some(row => row === el),
      querySelectorAll: (selector: string) => selector === ".c3-message-content-body" ? bodies() : rows() });
    Object.defineProperties(log, { scrollHeight: { value: 400 }, clientHeight: { value: 100 },
      scrollTop: { get: () => scroll, set: (value: number) => { scroll = Math.max(0, value); } } });
    const visible = bodies()[1];
    const position = () => 56 + offset - scroll;
    const start = position();
    for (const [index, body] of bodies().entries()) Object.assign(body, {
      getBoundingClientRect: () => { ++reads; return rect(position() + (index - 1) * 35); },
    });
    for (const [index, row] of rows().entries()) Object.assign(row, {
      getBoundingClientRect: () => rect(position() + (index - 1) * 35 - (rows()[0] === row ? 19 : 0)),
    });
    await act(() => dispatch("scroll", log));
    await act(() => dispatch("click", earlier()));
    await render(1, true);
    offset = 41;
    if (adjusted) scroll = offset;
    await act(async () => reject(new Error("timeout")));
    expect(position()).toBe(start);
    reads = 0;
    offset -= 35;
    if (adjusted) scroll = offset;
    // While the request is pending, a live tail shift leaves layout to the browser.
    await render(2, true);
    expect(reads).toBe(0);
    await render(2, false);
    expect(bodies()[0]).toBe(visible);
    expect(position()).toBe(start);
    const notice = () => divs().find(el => el.getAttribute("class") === "c3-history-more")?.getElementsByTagName("p").length;
    expect(notice()).toBe(1);
    expect(earlier().textContent).toBe("Retry");
    await act(() => dispatch("click", earlier()));
    await render(2, true);
    expect(notice()).toBe(1);
    await act(async () => reject(new Error("timeout")));
    await render(2, false);
    expect(notice()).toBe(1);
    expect(position()).toBe(start);
    await act(() => dispatch("click", earlier()));
    await render(2, true);
    offset = 73;
    if (adjusted) scroll = offset;
    await act(async () => finish());
    await render(0, false);
    expect(notice()).toBe(0);
    expect(earlier().textContent).toBe("Earlier messages");
    expect(position()).toBe(start);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("earlier messages load while their row is in view, and a failed read waits for the person", async () => {
  const { container, root, dispatch } = mountReactDOM();
  // The row is always in view here: an observer reports it once, as a browser does.
  class RowInView {
    ended = false;
    constructor(private readonly report: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { queueMicrotask(() => { if (!this.ended) this.report([{ isIntersecting: true }]); }); }
    disconnect() { this.ended = true; }
  }
  showPage();
  Object.assign(window, { IntersectionObserver: RowInView });
  const props = conversationProps([1]);
  let before = 30, fails = false;
  const onHistory = vi.fn<Parameters<typeof ConversationView>[0]["onHistory"]>(async () => {
    if (fails) throw new Error("timeout");
    before -= 10;
  });
  const render = (hidden = false, hasMore = before > 0) => act(async () => root.render(createElement(ConversationView,
    { ...props, onHistory, hidden,
      history: { hasMore, before, atLatest: true } })));
  try {
    await render(true);
    expect(onHistory).not.toHaveBeenCalled();

    // Earlier history becomes available behind search results. Its covered row still intersects the log.
    await render(false, false);
    const toggle = searchButton(container);
    await act(() => dispatch("click", toggle));
    const input = Array.from(container.getElementsByTagName("input")).find(node => Reflect.get(node, "type") === "search")!;
    Object.assign(input, { attachEvent() {}, detachEvent() {} });
    await act(() => { dispatch("focusin", input); Object.assign(input, { value: "Message" }); dispatch("keydown", input, "e"); });
    expect(container.getElementsByTagName("mark")).toHaveLength(1);
    await render();
    expect(onHistory).not.toHaveBeenCalled();
    await act(() => dispatch("focusout", input));
    await act(() => dispatch("click", toggle));
    await render();
    const read = ["room", expect.any(String), { keepLatest: true }];
    expect(onHistory.mock.calls).toEqual([read, read]);

    fails = true;
    await render();
    await render();
    expect(onHistory).toHaveBeenCalledTimes(3);
    const button = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label")?.includes("Earlier messages"));
    fails = false;
    await act(async () => dispatch("click", button));
    expect(onHistory.mock.calls.slice(3)).toEqual([["room", expect.any(String), undefined]]);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("pinning retires the earlier-page observer, including any queued intersection", async () => {
  const { root } = mountReactDOM();
  showPage();
  const visible: Array<() => void> = [];
  Object.assign(window, { IntersectionObserver: class {
    constructor(report: (entries: { isIntersecting: boolean }[]) => void) {
      visible.push(() => report([{ isIntersecting: true }]));
    }
    observe() {}
    disconnect() {}
  } });
  const props = conversationProps([1]), onHistory = vi.fn(async () => {});
  const render = (pinned: boolean) => act(() => root.render(createElement(ConversationView, {
    ...props, floating: true, pinned, onHistory, history: { hasMore: true, before: 30, atLatest: true },
  })));
  try {
    await render(false);
    await render(true);
    await act(() => visible[0]());
    expect(onHistory).not.toHaveBeenCalled();
    await render(false);
    await act(() => visible[1]());
    expect(onHistory).toHaveBeenCalledExactlyOnceWith("room", expect.any(String), { keepLatest: true });
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a scroll from the old layout cannot leave a pinned chat on the previous page", async () => {
  const { container, root, dispatch } = mountReactDOM();
  showPage();
  let resized = () => {};
  Object.assign(window, { ResizeObserver: class { constructor(report: () => void) { resized = report; } observe() {} disconnect() {} } });
  const props = conversationProps([1, 2, 3]), onLatest = vi.fn(props.onLatest);
  const render = (pinned: boolean, atLatest: boolean) => act(() => root.render(createElement(ConversationView, {
    ...props, floating: true, pinned, onLatest, history: { ...props.history, atLatest },
  })));
  try {
    await render(false, false);
    const log = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "log")!;
    let top = 0, height = 400;
    Object.defineProperties(log, { getClientRects: { value: () => [] }, scrollHeight: { get: () => height }, clientHeight: { value: 100 },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, height - 100); } } });
    resized();
    await render(true, false);
    expect(onLatest).toHaveBeenCalledOnce();
    await render(true, true);
    // The new page commits before the scroll from the old window size reaches React.
    top = 120;
    await act(() => dispatch("scroll", log));
    height = 500;
    resized();
    expect(top).toBe(400);
    await render(false, true);
    top = 80;
    await act(() => dispatch("scroll", log));
    resized();
    expect(top).toBe(80);
    expect(onLatest).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a chat at its newest message stays there while its panel changes size", async () => {
  const { container, root, dispatch } = mountReactDOM();
  showPage();
  let resized = () => {};
  Object.assign(window, { ResizeObserver: class { constructor(report: () => void) { resized = report; } observe() {} disconnect() {} } });
  try {
    await act(() => root.render(createElement(ConversationView, conversationProps([1, 2, 3]))));
    const log = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "log")!;
    let height = 100, top = 0;
    Object.defineProperties(log, { getClientRects: { value: () => [] }, scrollHeight: { value: 300 }, clientHeight: { get: () => height },
      scrollTop: { get: () => Math.min(top, 300 - height), set: (value: number) => { top = Math.min(value, 300 - height); } } });
    resized();
    await act(() => dispatch("scroll", log));
    // The whole chat fits for a moment, and the browser reports that only once the panel is small again.
    height = 300; top = 0;
    resized();
    height = 100;
    await act(() => dispatch("scroll", log));
    resized();
    expect((log as unknown as HTMLElement).scrollTop).toBe(200);
    expect(container.textContent).not.toContain("Latest messages");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("the composer submits nine tiny attachment descriptors after serial preparation", async () => {
  const files = Array.from({ length: 9 }, (_, i) => new File([String(i)], `note-${i}.txt`, { type: "text/plain" }));
  const reads: string[] = [];
  let active = 0;
  for (const file of files) {
    const slice = file.slice.bind(file);
    vi.spyOn(file, "slice").mockImplementation((...args) => {
      const part = slice(...args);
      vi.spyOn(part, "arrayBuffer").mockImplementation(async () => {
        expect(active++).toBe(0);
        reads.push(file.name);
        try { return await Blob.prototype.arrayBuffer.call(part); }
        finally { active--; }
      });
      return part;
    });
  }
  const update = vi.fn();
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({
    initializeRuntime: async () => {},
    attachment_limits: () => JSON.stringify(fileLimits),
    attachment_media_type: () => "application/octet-stream",
    AttachmentHash: class { update = update; finish() { return "a".repeat(64); } },
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  const onSend = vi.fn(async (_roomId: string, { files: selected = [] }: ChatSubmission) => {
    const prepared = await attachments.describe(selected);
    expect(prepared.map(entry => entry.attachment.name)).toEqual(files.map(file => file.name));
    expect(prepared.every(entry => entry.attachment.mediaType === "text/plain")).toBe(true);
  });
  const { container, root, dispatch } = mountReactDOM();
  try {
    await act(() => root.render(createElement(ConversationView, { ...conversationProps([]), attachments, onSend })));
    const picker = container.getElementsByTagName("input")[0];
    Object.assign(picker, { type: "file", files });
    Object.assign(container.getElementsByTagName("textarea")[0], { focus: vi.fn() });
    await act(() => dispatch("change", picker));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(onSend).toHaveBeenCalledOnce();
    await onSend.mock.results[0].value;
    const names = files.map(file => file.name);
    expect(reads).toEqual([...names, ...names]);
    expect(update).toHaveBeenCalledTimes(9);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a chosen picture shows itself, by name once it cannot be decoded, and releases its address with its tile", async () => {
  const { container, root, dispatch } = mountReactDOM();
  let count = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:chosen-" + ++count);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const pictures = () => Array.from(container.getElementsByTagName("img"), image => image.getAttribute("src"));
  try {
    await act(() => root.render(createElement(ConversationView, conversationProps([]))));
    Object.assign(container.getElementsByTagName("textarea")[0], { focus: vi.fn() });
    const picker = container.getElementsByTagName("input")[0];
    Object.assign(picker, { type: "file", files: [new File(["text"], "note.txt", { type: "text/plain" }),
      new File(["one"], "one.png", { type: "image/png" }), new File(["two"], "two.png", { type: "image/png" })] });
    await act(() => dispatch("change", picker));
    expect(pictures()).toEqual(["blob:chosen-1", "blob:chosen-2"]);
    expect(container.textContent).toContain("note.txt");
    expect(container.textContent).not.toContain("one.png");

    const broken = container.getElementsByTagName("img")[0];
    const fail = vi.mocked(broken.addEventListener).mock.calls.find(([type]) => type === "error")![1] as (event: object) => void;
    await act(() => fail({ type: "error", target: broken }));
    expect(pictures()).toEqual(["blob:chosen-2"]);
    expect(container.textContent).toContain("one.png");

    await act(() => dispatch("click", Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === "Remove file, two.png")));
    expect(pictures()).toEqual([]);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:chosen-2");
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(revoke.mock.calls.flat().sort()).toEqual(["blob:chosen-1", "blob:chosen-2"]);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["one", "two"])("identical submissions keep separate retries after another send on binding %s", async second => {
  const { container, root, dispatch } = mountReactDOM();
  const attempts: { nonce: string; bindingId?: string }[] = [];
  let binding = "one";
  const chat = new RoomConversation({
    action: (_key: string, run: () => Promise<void>) => run(),
    reading: () => ({ get: () => undefined }),
    view: () => ({ sessionId: "self", connection: "connected", pending: new Set(), state: {
      channel: { rooms: [{ id: "room", historyLineage: "same-history" }] },
    } }),
    requests: () => ({ binding: () => binding }),
    changed: () => {}, closed: () => false,
    request: async ({ nonce }: { nonce: string }, { bindingId }: { bindingId: string }) => {
      attempts.push({ nonce, bindingId });
      if (attempts.length <= 2) throw new Error("unknown_outcome");
    },
  } as unknown as RoomConversationPort);
  const props = { ...conversationProps([]), onSend: chat.send, onDiscardSend: chat.discardRetry };
  const render = (roomId: string, mentionRequest?: { id: string; name: string }) => act(() =>
    root.render(createElement(ConversationView, { ...props, roomId, bindingId: binding, mentionRequest })));
  const button = (label: string) => Array.from(container.getElementsByTagName("button"))
    .find(node => node.getAttribute("aria-label")?.startsWith(label));
  try {
    await render("room");
    for (const id of ["one", second]) {
      binding = id;
      Object.assign(container.getElementsByTagName("textarea")[0], { selectionStart: 0, selectionEnd: 0 });
      await render("room", { id: "ada", name: "Ada" });
      await render("room");
      await act(async () => dispatch("submit", container.getElementsByTagName("form")[0]));
    }
    expect(attempts[1].nonce).not.toBe(attempts[0].nonce);
    await render("other");
    binding = "three";
    await render("room");
    await act(async () => dispatch("click", button("Discard")));
    await act(async () => dispatch("click", button("Retry")));
    expect(attempts[2]).toEqual({ nonce: attempts[1].nonce, bindingId: "three" });
    expect(button("Retry")).toBeUndefined();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["history", "permission"])("a %s change retires failed rows while reading another room", async change => {
  const { container, root, dispatch } = mountReactDOM();
  const props = { ...conversationProps([]), onSend: async () => { throw new Error("unknown_outcome"); } };
  const render = (roomId: string, historyLineage: string, can: string[], mentionRequest?: { id: string; name: string }) =>
    act(() => root.render(createElement(ConversationView, { ...props, roomId, mentionRequest,
      rooms: [{ id: "room", historyLineage, can }, { id: "other", historyLineage: "other", can: ["read"] }] })));
  try {
    await render("room", "original", ["read"]);
    Object.assign(container.getElementsByTagName("textarea")[0], { selectionStart: 0, selectionEnd: 0 });
    await render("room", "original", ["read"], { id: "ada", name: "Ada" });
    await render("room", "original", ["read"]);
    await act(async () => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(container.textContent).toContain("@Ada");
    expect(container.textContent).toContain("No confirmation yet. Retrying won’t send it twice.");
    await render("other", change === "history" ? "replacement" : "original", change === "permission" ? [] : ["read"]);
    await render("room", change === "history" ? "replacement" : "original", ["read"]);
    expect(container.textContent).not.toContain("@Ada");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("messages go out while earlier files are prepared, and each preparation is cancelled on its own", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  const onSend = vi.fn<Parameters<typeof ConversationView>[0]["onSend"]>((_room, _submission, _signal, preparation) =>
    preparation ? new Promise((_, reject) => preparation.signal.addEventListener("abort", () => reject(preparation.signal.reason))) : Promise.resolve());
  // An older page shows no sending row, so the preparations stay above the composer.
  const props = { ...conversationProps([1]), history: { hasMore: true, atLatest: false }, attachments, onSend };
  const render = (mentionRequest?: { id: string; name: string }) => act(() => root.render(createElement(ConversationView, { ...props, mentionRequest })));
  const submit = () => act(async () => dispatch("submit", container.getElementsByTagName("form")[0]));
  const cancels = () => Array.from(container.getElementsByTagName("button")).filter(node => node.getAttribute("aria-label")?.startsWith("Cancel file preparation"));
  try {
    await render();
    for (const name of ["a.mp4", "b.mp4"]) {
      await act(() => dispatch("change", Object.assign(container.getElementsByTagName("input")[0], { type: "file", files: [new File(["note"], name)] })));
      await submit();
    }
    Object.assign(container.getElementsByTagName("textarea")[0], { selectionStart: 0, selectionEnd: 0 });
    await render({ id: "ada", name: "Ada" });
    await render();
    await submit();
    await submit();
    expect(onSend.mock.calls.map(([, { text, files }]) => [text, files?.map(({ file }) => file.name)])).toEqual([["", ["a.mp4"]], ["", ["b.mp4"]], ["@Ada ", []]]);
    expect(new Set(onSend.mock.calls.map(([, { id }]) => id)).size).toBe(3);
    expect(cancels().map(node => node.getAttribute("aria-label"))).toEqual(["Cancel file preparation, a.mp4", "Cancel file preparation, b.mp4"]);
    await act(async () => { for (const cancel of cancels()) dispatch("click", cancel); });
    expect(onSend.mock.calls.slice(0, 2).map(([, , , preparation]) => preparation?.signal.aborted)).toEqual([true, true]);
    expect(cancels()).toHaveLength(0);
    // The first returns to the empty composer, the second keeps its own row.
    expect(container.getElementsByTagName("form")[0].parentNode?.textContent).toContain("a.mp4");
    expect(Array.from(container.getElementsByTagName("button")).some(node => node.getAttribute("aria-label") === "Retry, b.mp4")).toBe(true);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a failed attachment draft keeps its file, shows how to update the browser and ends with a late confirmation", async () => {
  const file = new File(["synthetic note"], "note.txt");
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  const onSend = vi.fn(async (_roomId: string, _submission: ChatSubmission) => {})
    .mockRejectedValueOnce(new BrowserUpdateRequired()).mockRejectedValueOnce(new Error("request_timeout"));
  const props = { ...conversationProps([]), attachments, onSend };
  const { container, root, dispatch } = mountReactDOM();
  try {
    await act(() => root.render(createElement(ConversationView, props)));
    const picker = container.getElementsByTagName("input")[0];
    Object.assign(picker, { type: "file", files: [file] });
    Object.assign(container.getElementsByTagName("textarea")[0], { focus: vi.fn() });
    await act(() => dispatch("change", picker));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(container.textContent).toContain("Update your browser to use this feature.");
    expect(container.textContent).toContain(file.name);
    const retry = Array.from(container.getElementsByTagName("button")).find(button =>
      /^Retry.*note\.txt/.test(button.getAttribute("aria-label") ?? ""));
    expect(retry).toBeDefined();
    await act(() => dispatch("click", retry));
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1][1]).toEqual({ ...onSend.mock.calls[0][1], confirmedLate: expect.any(Function) });
    expect(onSend.mock.calls[1][1].files?.[0].file).toBe(file);
    expect(container.textContent).toContain(file.name);
    await act(() => onSend.mock.calls[1][1].confirmedLate!());
    expect(container.textContent).not.toContain(file.name);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("only messages that arrive while nobody reads the room are new", async () => {
  const { container, root, dispatch } = mountReactDOM();
  let focused = true;
  showPage(() => focused);
  const props = conversationProps([1, 2, 3, 4, 5, 6, 7, 8]);
  const divider = () => {
    const line = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("class")?.includes("c3-unread-divider"));
    return (line?.nextSibling as Element | undefined)?.getAttribute("data-message-seq");
  };
  let firstCommit: ReturnType<typeof divider>;
  const FirstCommit = () => { useLayoutEffect(() => { firstCommit = divider(); }); return null; };
  const render = (last: number, read: number, room: Partial<Parameters<typeof ConversationView>[0]> = {}) => act(() => {
    root.render(createElement("div", null, createElement(ConversationView, { ...props, messages: props.messages.slice(0, last),
      unreadAfter: read, lastMessageSeq: last, ...room }), createElement(FirstCommit)));
  });
  try {
    await render(1, 1);
    const log = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "log")!;
    Object.assign(log, { getClientRects: () => [{}], getBoundingClientRect: () => ({}), animate() {} });
    await render(2, 1);
    expect(divider()).toBeUndefined();

    focused = false;
    await render(3, 2);
    expect(divider()).toBe("3");
    focused = true;
    await render(4, 3);
    expect(divider()).toBe("3");

    await render(4, 4, { available: false });
    await render(5, 4);
    expect(divider()).toBe("5");

    await render(5, 5, { hidden: true });
    await render(6, 5, { hidden: true });
    await render(6, 5);
    expect(firstCommit).toBe("6");

    // Further up, the line stays for what is still unread, and moves on once that has been read.
    await act(() => dispatch("scroll", log));
    await render(7, 5);
    expect(divider()).toBe("6");
    await render(8, 7);
    expect(divider()).toBe("8");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a chat that opens at its newest message keeps the way back to the first new one", async () => {
  const { container, root } = mountReactDOM();
  showPage();
  const frames: (() => void)[] = [];
  // The line of new messages is in view where the chat was left, and above the view at its end.
  class Edge {
    constructor(private readonly report: (entries: { isIntersecting: boolean }[]) => void, private readonly view: { rootMargin: string }) {}
    observe() { this.report([{ isIntersecting: !this.view.rootMargin.startsWith("0px") }]); }
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", Edge);
  Object.assign(window, { requestAnimationFrame: (run: () => void) => frames.push(run), cancelAnimationFrame: (id: number) => { frames[id - 1] = () => {}; } });
  const props = conversationProps([1, 2, 3, 4]);
  const render = (last: number, hidden: boolean) => act(() => root.render(createElement(ConversationView,
    { ...props, messages: props.messages.slice(0, last), hidden, unreadAfter: 2, lastMessageSeq: last })));
  try {
    await render(2, true);
    const log = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "log")!;
    let top = 0;
    const line = { getBoundingClientRect: () => ({ top: 90 - top, bottom: 110 - top }) };
    Object.defineProperties(log, { scrollHeight: { value: 300 }, clientHeight: { value: 100 }, scrollTop: { get: () => top, set: (value: number) => { top = value; } } });
    Object.assign(log, { getClientRects: () => [{}], getBoundingClientRect: () => ({ top: 0, bottom: 100 }), animate() {},
      querySelector: (selector: string) => selector === ".c3-unread-divider" ? line : null });
    await render(4, false);
    // Opening the panel moves the focus into it before the chat is taken to its end.
    await act(() => { window.dispatchEvent(new Event("focus")); });
    await act(() => { for (const run of frames.splice(0)) run(); });
    expect(top).toBe(300);
    expect(Array.from(container.getElementsByTagName("button"), button => button.textContent)).toContain("New messages");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("profile pages retry the failed cursor and retire a pending read when the query changes", async () => {
  const view = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} });
  const ownerDocument = Object.assign(new EventTarget(), { nodeType: 9, defaultView: view });
  vi.stubGlobal("window", Object.assign(view, { document: ownerDocument }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument }) as unknown as HTMLElement);
  let reply!: (page: ProfilePage) => void, reject!: (reason: Error) => void;
  const read = vi.fn<Parameters<typeof useProfileDirectory>[0]>(() => new Promise((resolve, fail) => { reply = resolve; reject = fail; }));
  let directory!: ReturnType<typeof useProfileDirectory>;
  const committed = vi.fn();
  function Reader({ query, known }: { query: { query?: string } | null; known?: { id: string }[] }) {
    directory = useProfileDirectory(read, query, known);
    useLayoutEffect(() => { committed(directory); });
    return null;
  }
  const render = (query: { query?: string } | null, known?: { id: string }[]) => act(() => root.render(createElement(Reader, { query, known })));
  const load = () => act(() => { void directory.load(); });
  const page = (nextCursor: string | null, ...ids: string[]): ProfilePage => ({
    profiles: ids.map(id => ({ id, name: id, avatar: null, version: "a".repeat(64) })), total: ids.length, nextCursor,
  });
  try {
    await render({}, [{ id: "live" }]);
    await load();
    await act(() => reject(new Error("request_timeout")));
    expect(directory).toMatchObject({ failed: true, settled: true, loading: false, next: undefined, ids: ["live"] });
    await load();
    await act(() => reply(page("b", "live", "b")));
    await load();
    await act(() => reject(new Error("disconnected")));
    expect(directory).toMatchObject({ failed: true, loading: false, next: "b", ids: ["live", "b"] });
    await load();
    await load();
    expect(read.mock.calls.map(([query]) => query)).toStrictEqual([{}, {}, { after: "b" }, { after: "b" }]);
    expect(read.mock.lastCall![1]?.aborted).toBe(false);
    expect(directory).toMatchObject({ loading: true, failed: false });
    await act(() => reply(page(null, "b", "c")));
    expect(directory).toMatchObject({ loading: false, failed: false, next: null, ids: ["live", "b", "c"] });

    await render({ query: "a" });
    // Before its first read starts, a new query has no answer yet.
    expect(directory).toMatchObject({ ids: [], loading: false, settled: false });
    await load();
    const late = reply, signal = read.mock.lastCall![1]!;
    await render({ query: "ab" });
    expect(signal.aborted).toBe(true);
    await load();
    const replacement = read.mock.lastCall!;
    await act(() => late(page("old", "a")));
    expect(directory).toMatchObject({ ids: [], next: undefined, loading: true, failed: false, settled: false });
    await load();
    expect(read.mock.lastCall).toBe(replacement);
    expect(replacement[0]).toStrictEqual({ query: "ab" });
    await act(() => reply(page("ab", "ab")));
    expect(directory).toMatchObject({ ids: ["ab"], next: "ab", loading: false, settled: true });
    await load();
    const closing = read.mock.lastCall!;
    expect(closing[0]).toStrictEqual({ query: "ab", after: "ab" });
    committed.mockClear();
    await render(null);
    expect(committed.mock.calls[0]?.[0]).toMatchObject({ ids: [], next: undefined, loading: false, failed: false, settled: true });
    expect(closing[1]?.aborted).toBe(true);
    await act(() => reject(new Error("aborted")));
    await load();
    expect(read.mock.lastCall).toBe(closing);
    expect(directory).toMatchObject({ ids: [], next: undefined, loading: false, failed: false });
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

test.each([undefined, "Archived"])("a reply follows the live author and keeps an archived credit outside the window (%s)", async archivedAuthorName => {
  const { container, root, dispatch } = mountReactDOM();
  const props = conversationProps([1]);
  const render = (messages: ChannelMessage[], name = "Ana", roomId = props.roomId) =>
    act(() => root.render(createElement(ConversationView, { ...props, roomId, messages,
      users: [{ id: "author", name, version: (name === "Ana" ? "a" : "b").repeat(64) }] })));
  try {
    const message = { ...props.messages[0], archivedAuthorName };
    await render([message]);
    Object.assign(container.getElementsByTagName("textarea")[0], { focus: vi.fn() });
    const button = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === "Reply to this message");
    expect(button).toBeDefined();
    Object.assign(button!, { blur: vi.fn() });
    await act(() => dispatch("click", button));
    expect(container.textContent).toContain(`Replying to ${archivedAuthorName ?? "Ana"}`);
    await render([{ ...message, text: "changed", editedAt: 2 }]);
    expect(Array.from(container.getElementsByTagName("small")).some(node => node.textContent === "changed")).toBe(true);
    await render([], "Bea", "other");
    expect(container.textContent).not.toContain("Replying to");
    await render([], "Bea");
    expect(Array.from(container.getElementsByTagName("small")).some(node => node.textContent === "changed")).toBe(true);
    expect(container.textContent).toContain(`Replying to ${archivedAuthorName ?? "Bea"}`);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["header", "chunk"] as const)("unreadable %s identifies the original file and frees any active hash", async stage => {
  const file = new File([new Uint8Array(65537)], "missing.txt");
  const cause = new DOMException("Synthetic read failure", "NotReadableError");
  const slice = file.slice.bind(file);
  const free = vi.fn(), update = vi.fn();
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({
    initializeRuntime: async () => {},
    attachment_limits: () => JSON.stringify(fileLimits),
    attachment_media_type: () => "text/plain",
    AttachmentHash: class { update = update; free = free; },
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  vi.spyOn(file, "slice").mockImplementation((start, end) => {
    if (stage === "header") throw cause;
    const blob = slice(start, end);
    if (start === 65536) vi.spyOn(blob, "arrayBuffer").mockRejectedValue(cause);
    return blob;
  });
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  try {
    const result = attachments.describe([{ id: crypto.randomUUID(), file }]);
    await expect(result).rejects.toBeInstanceOf(DraftFileUnreadable);
    await expect(result).rejects.toMatchObject({ file, cause });
    expect(free).toHaveBeenCalledTimes(stage === "chunk" ? 1 : 0);
    expect(update).toHaveBeenCalledTimes(stage === "chunk" ? 1 : 0);
  } finally { vi.restoreAllMocks(); }
});

test.each(["empty", "new draft", "other room", "new identity", "editing"] as const)("unreadable second file preserves the current composer (%s)", async scenario => {
  const first = new File(["one"], "first.txt"), missing = new File(["two"], "missing.txt"), next = new File(["three"], "new.txt");
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  let reject!: (error: Error) => void;
  const onSend = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const props = { ...conversationProps([1, 2]), attachments, onSend, onEditMessage: async () => {} };
  props.messages[1].userId = "self";
  const users = [{ id: "author", name: "Ada", version: "a".repeat(64) }];
  const { container, root, dispatch } = mountReactDOM();
  // The room tool holds the conversation for one person and starts another for the next.
  const render = (roomId = "room", selfUserId = "self", removed = false) => act(() => root.render(createElement(ConversationView, {
    key: selfUserId, ...props, users, roomId, selfUserId, historyChanges: { clearedThrough: removed ? 1 : 0, deleted: new Set<number>() },
  })));
  const pick = (files: File[]) => act(() => dispatch("change", Object.assign(container.getElementsByTagName("input")[0], { type: "file", files })));
  const button = (prefix: string) => Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label")?.startsWith(prefix));
  try {
    await render();
    await act(() => dispatch("click", button("Reply to this message")));
    expect(container.textContent).toContain("Replying to");
    await pick([first, missing]);
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    expect(onSend).toHaveBeenCalledOnce();
    await render(scenario === "other room" ? "second" : "room", scenario === "new identity" ? "other" : "self", true);
    if (scenario === "editing") await act(() => dispatch("click", button("Edit message")));
    else if (scenario !== "empty") await pick([next]);
    if (scenario === "new draft") {
      Object.assign(container.getElementsByTagName("textarea")[0], { selectionStart: 0, selectionEnd: 0 });
      await act(() => dispatch("click", button("Mention Ada")));
    }
    await act(async () => { reject(new DraftFileUnreadable(missing, new Error("moved"))); });
    if (scenario === "editing") {
      expect(container.getElementsByTagName("textarea")[0]).toHaveProperty("value", "Message 2");
      expect(container.textContent).not.toContain("These files can’t be read");
      await act(() => dispatch("click", button("Cancel")));
    } else if (scenario !== "empty") expect(container.textContent).toContain(next.name);
    if (scenario === "other room" || scenario === "new identity") {
      expect(container.textContent).not.toContain(missing.name);
      if (scenario === "new identity") return;
      await render("room", "self", true);
      expect(container.textContent).not.toContain(next.name);
    }
    expect(container.textContent).not.toContain("Replying to");
    expect(container.textContent).toContain("These files can’t be read");
    expect(container.textContent).toContain(missing.name);
    if (scenario === "new draft") {
      expect(container.getElementsByTagName("textarea")[0]).toHaveProperty("value", "@Ada ");
      expect(button("Retry")?.getAttribute("aria-label")).toContain(missing.name);
      await act(() => dispatch("click", button("Discard")));
      expect(container.textContent).toContain(next.name);
      expect(container.textContent).not.toContain(missing.name);
    } else expect(container.textContent).toContain(first.name);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("leaving the channel ends the messages still being sent", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const onSend = vi.fn<Parameters<typeof ConversationView>[0]["onSend"]>(() => new Promise(() => {}));
  const props = { ...conversationProps([]), onSend };
  try {
    await act(() => root.render(createElement(ConversationView, props)));
    await act(() => dispatch("change", Object.assign(container.getElementsByTagName("input")[0], { type: "file", files: [new File(["note"], "note.txt")] })));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[0]));
    const signal = onSend.mock.calls[0][2];
    await act(() => root.render(createElement(ConversationView, { ...props, roomId: "other" })));
    expect(signal?.aborted).toBe(false);
    await act(() => root.render(null));
    expect(signal?.aborted).toBe(true);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["history", "permission", "late file", "edit"])("composer ownership survives a reconnect but retires on %s", async scenario => {
  const { container, root, dispatch } = mountReactDOM();
  const file = new File(["note"], "old.txt");
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  let reject!: (error: Error) => void;
  const onSend = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const props = { ...conversationProps([1, 2]), attachments, onSend, onEditMessage: vi.fn() };
  props.messages[1].userId = "self";
  const render = (roomId: string, bindingId: string, historyLineage: string | undefined, read = true) =>
    act(() => root.render(createElement(ConversationView, { ...props, roomId, bindingId,
      rooms: [{ id: "room", historyLineage, can: read ? ["read"] : [] }, { id: "other", can: ["read"] }] })));
  const button = (label: string) => Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === label);
  const submit = () => act(async () => dispatch("submit", container.getElementsByTagName("form")[0]));
  try {
    await render("room", "a", "old");
    await act(() => dispatch("click", button("Reply to this message")));
    await act(() => dispatch("change", Object.assign(container.getElementsByTagName("input")[0], { type: "file", files: [file] })));
    // While its writer is away, a room tells nothing of its history.
    await render("room", "a", undefined);
    await render("room", "b", "old");
    expect(container.textContent).toContain(file.name);
    expect(container.textContent).toContain("Replying to");
    if (scenario === "late file") await submit();
    if (scenario === "edit") await act(() => dispatch("click", button("Edit message")));
    const lineage = scenario === "permission" ? "old" : "new";
    await render("other", "c", lineage, scenario !== "permission");
    await render("room", "b", lineage);
    if (scenario === "late file") await act(async () => reject(new DraftFileUnreadable(file, new Error("moved"))));
    await submit();
    expect(props.onEditMessage).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledTimes(scenario === "late file" ? 1 : 0);
    expect(container.textContent).not.toContain(file.name);
    expect(container.textContent).not.toContain("Replying to");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a conversation keeps one set of focus listeners across updates and room changes", async () => {
  const { root } = mountReactDOM();
  showPage();
  const props = conversationProps([1, 2]);
  const view = window, count = () => getEventListeners(view, "focus").length;
  const before = count();
  const render = (roomId: string, size: number) => act(() => root.render(createElement(ConversationView,
    { ...props, roomId, messages: props.messages.slice(0, size) })));
  try {
    await render("room", 1);
    const active = count();
    expect(active).toBeGreaterThan(before);
    await render("room", 2);
    expect(count()).toBe(active);
    await render("other", 1);
    expect(count()).toBe(active);
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
  expect(count()).toBe(before);
});

test.each(["before", "after", "before observer"])("reading above the end survives a clamped scroll during resize (%s)", async order => {
  const { container, root, dispatch } = mountReactDOM();
  showPage();
  let resized = () => {};
  Object.assign(window, { ResizeObserver: class { constructor(report: () => void) { resized = report; } observe() {} disconnect() {} } });
  const props = conversationProps([1, 2, 3, 4, 5]);
  const render = (last: number, available = true) => act(() => root.render(createElement(ConversationView, {
    ...props, messages: props.messages.slice(0, last), available, bindingId: "one", unreadAfter: 4, lastMessageSeq: last,
  })));
  try {
    await render(4);
    const log = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "log")!;
    let height = 100, top = 0;
    Object.defineProperties(log, { getClientRects: { value: () => [] }, scrollHeight: { value: 400 }, clientHeight: { get: () => height },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, 400 - height); } } });
    resized();
    await act(() => dispatch("scroll", log));
    top = 80;
    await act(() => dispatch("scroll", log));
    expect(container.textContent).toContain("Latest messages");
    height = 65; resized();
    expect(top).toBe(80);
    await render(4, false);
    await render(5);
    resized();
    expect(top).toBe(80);
    // Releasing the keyboard briefly stretches the panel enough to clamp scrollTop to zero.
    height = 400; top = 0;
    if (order === "before observer") await act(() => dispatch("scroll", log));
    await act(() => resized());
    expect(container.textContent).not.toContain("Latest messages");
    if (order === "before") await act(() => dispatch("scroll", log));
    height = 100;
    if (order === "after") await act(() => dispatch("scroll", log));
    await act(() => resized());
    expect(top).toBe(80);
    const latest = Array.from(container.getElementsByTagName("button")).find(button => button.textContent === "Latest messages")!;
    await act(() => dispatch("click", latest));
    expect(top).toBe(300);
    expect(container.textContent).not.toContain("Latest messages");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a room change and a new binding reset the visit's unread line", async () => {
  const { container, root } = mountReactDOM();
  showPage();
  const props = conversationProps([1, 2, 3, 4]);
  const line = () => {
    const marker = Array.from(container.getElementsByTagName("div")).find(row => row.getAttribute("class")?.includes("c3-unread-divider"));
    return (marker?.nextSibling as Element | null)?.getAttribute("data-message-seq");
  };
  const render = (roomId: string, bindingId: string, unreadAfter: number, available = true) => act(() =>
    root.render(createElement(ConversationView, { ...props, roomId, bindingId, available, unreadAfter, lastMessageSeq: 4 })));
  try {
    await render("a", "old", 1);
    expect(line()).toBe("2");
    await render("b", "other", 4);
    expect(line()).toBeUndefined();
    await render("a", "old", 2);
    expect(line()).toBe("3");
    await render("a", "old", 2, false);
    await render("a", "new", 3);
    expect(line()).toBe("4");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("a removed, reselected and room-switched draft keeps only the visible picture URL", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const made = new Set<string>(), disposed: string[] = [];
  const file = new File(["synthetic"], "test.png", { type: "image/png" });
  const create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = "blob:chosen-" + (made.size + disposed.length);
    made.add(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(url => { disposed.push(url); made.delete(url); });
  const props = conversationProps([]);
  const render = async (roomId: string) => {
    await act(() => root.render(createElement(ConversationView, { ...props, roomId })));
    Object.assign(container.getElementsByTagName("textarea")[0], { focus: vi.fn() });
  };
  const choose = async () => {
    const picker = container.getElementsByTagName("input")[0];
    Object.assign(picker, { type: "file", files: [file] });
    await act(() => dispatch("change", picker));
    expect(made.size).toBe(1);
  };
  try {
    await render("room");
    for (let i = 0; i < 16; i++) {
      await choose();
      await act(() => dispatch("click", Array.from(container.getElementsByTagName("button")).find(b => b.getAttribute("aria-label") === "Remove file, test.png")));
      expect(made.size).toBe(0);
    }
    await choose();
    await render("other");
    expect(made.size).toBe(0);
    await render("room");
    expect(made.size).toBe(1);
    await act(() => root.unmount());
    expect(made.size).toBe(0);
    expect(disposed).toEqual(create.mock.results.map(r => r.value));
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["main", "floating"])("closing the floating chat ends only its own composition (typing in %s)", async typing => {
  const { container, root, dispatch } = mountReactDOM();
  const file = new File(["one"], "note.txt");
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  let reject!: (error: Error) => void;
  const onSend = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const props = { ...conversationProps([]), attachments };
  const render = (open: boolean) => act(() => root.render(createElement(RoomComposersProvider, {
    onSend, children: [createElement(ChannelConversation, { ...props, key: "main" }),
      open && createElement(ChannelConversation, { ...props, key: "floating", floating: true })],
  })));
  try {
    await render(true);
    await act(() => dispatch("change", Object.assign(container.getElementsByTagName("input")[0], { type: "file", files: [file] })));
    await act(() => dispatch("submit", container.getElementsByTagName("form")[1]));
    expect(onSend).toHaveBeenCalledOnce();
    // React recognises composition by key code in this DOM without CompositionEvent.
    const field = container.getElementsByTagName("textarea")[typing === "main" ? 0 : 1];
    Object.assign(field, { attachEvent() {}, detachEvent() {} });
    await act(() => dispatch("focusin", field));
    await act(() => dispatch("keydown", field, "Process", { keyCode: 229 }));
    await render(false);
    await act(async () => reject(new DraftFileUnreadable(file, new Error("moved"))));
    expect(container.textContent).toContain(file.name);
    const retry = Array.from(container.getElementsByTagName("button")).some(node => node.getAttribute("aria-label")?.startsWith("Retry"));
    expect(retry).toBe(typing === "main");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["visible", "hidden pane", "background", "blur", "inactive App", "scrolled up", "reopened"] as const)(
  "a room drawer checks the same chat again only when it can be read (%s)", async mode => {
    const { root, container } = mountReactDOM();
    let focused = true;
    showPage(() => focused);
    const events = new EventTarget();
    Object.assign(document, { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
    const props = conversationProps([1, 2, 3]);
    const onRead = vi.fn();
    const frames = new Map<number, () => void>();
    let next = 0;
    Object.assign(window, { requestAnimationFrame: (run: () => void) => { frames.set(++next, run); return next; },
      cancelAnimationFrame: (id: number) => frames.delete(id) });
    const render = (covered: boolean, hidden = false) => act(() =>
      root.render(createElement(ConversationView, { ...props, covered, hidden, onRead })));
    const flush = () => act(() => { for (const [id, run] of [...frames]) if (frames.delete(id)) run(); });
    try {
      await render(true);
      const log = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "log")!;
      let top = 400;
      Object.assign(log, { getClientRects: () => [{}], getBoundingClientRect: () => ({ top: 0, bottom: 100 }),
        scrollHeight: 500, clientHeight: 100 });
      Object.defineProperty(log, "scrollTop", { get: () => top, set: (value: number) => { top = Math.min(400, value); } });
      await flush();
      await act(() => { window.dispatchEvent(new Event("focus")); });
      expect(onRead).not.toHaveBeenCalled();

      if (mode === "background") Object.assign(document, { hidden: true });
      if (mode === "blur") focused = false;
      if (mode === "inactive App") Object.assign(window, { piikNativeActive: false });
      if (mode === "scrolled up") top = 120;
      await render(false);
      if (mode === "hidden pane") await render(false, true);
      if (mode === "reopened") await render(true);
      await flush();
      // A plain dismissal has no focus, scroll or message event to wake the reader.
      if (mode !== "visible") {
        expect(onRead).not.toHaveBeenCalled();
        if (mode === "background") {
          Object.assign(document, { hidden: false });
          await act(() => { events.dispatchEvent(new Event("visibilitychange")); });
        } else if (mode === "inactive App") {
          Object.assign(window, { piikNativeActive: true });
          await act(() => { window.dispatchEvent(new Event("piik-window-activity")); });
        } else if (mode === "blur" || mode === "scrolled up") {
          focused = true;
          top = 400;
          await act(() => { window.dispatchEvent(new Event("focus")); });
        } else {
          await render(false);
          await flush();
        }
      }
      expect(onRead.mock.calls).toEqual([["room", 3]]);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  },
);

test.each(["near", "peer", "self", "reading", "pinned", "edit", "search", "switch", "before frame", "covered", "popout"])("a full chat window follows its tail only while reading there (%s)", async mode => {
  const { container, root, dispatch } = mountReactDOM();
  showPage();
  let id = 0;
  const frames = new Map<number, () => void>();
  Object.assign(window, {
    requestAnimationFrame(run: () => void) { frames.set(++id, run); return id; },
    cancelAnimationFrame(key: number) { frames.delete(key); },
  });
  const frame = () => act(() => { const pending = [...frames.values()]; frames.clear(); for (const run of pending) run(); });
  const props = conversationProps([1, 2, 3, 4]);
  const onRead = vi.fn();
  if (mode === "self") props.messages[3].userId = "self";
  const render = (next = false) => act(() => root.render(createElement(ConversationView, {
    ...props, onRead, covered: mode === "covered", pinned: mode === "pinned", floating: mode === "pinned" || mode === "popout",
    roomId: next && mode === "switch" ? "second" : "room",
    messages: next && mode === "edit" ? [...props.messages.slice(0, 2), { ...props.messages[2], text: "Edited" }]
      : props.messages.slice(next ? 1 : 0, next ? 4 : 3),
  })));
  try {
    await render();
    let top = 0, writes = 0;
    const setup = () => {
      const log = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "log")!;
      Object.defineProperties(log, { getClientRects: { value: () => [{}] }, getBoundingClientRect: { value: () => ({ top: 0, bottom: 100 }) },
        scrollHeight: { value: 400 }, clientHeight: { value: 100 },
        scrollTop: { get: () => top, set: (value: number) => { ++writes; top = Math.min(value, 300); } } });
      return log;
    };
    const log = setup();
    await frame();
    expect(top).toBe(300);
    await act(() => dispatch("scroll", log));
    if (mode === "near") {
      top = 160;
      await act(() => dispatch("scroll", log));
      await frame();
      top = 268;
      await act(() => dispatch("scroll", log));
      await frame();
      expect(top).toBe(268);
      return;
    }
    if (mode === "reading" || mode === "switch") {
      top = 160;
      await act(() => dispatch("scroll", log));
      await frame();
    }
    if (mode === "search") {
      await act(() => dispatch("click", searchButton(container)));
      const input = Array.from(container.getElementsByTagName("input")).find(node => Reflect.get(node, "type") === "search")!;
      Object.assign(input, { attachEvent() {}, detachEvent() {} });
      await act(() => { dispatch("focusin", input); Object.assign(input, { value: "Message" }); dispatch("keydown", input, "e"); });
      await act(() => dispatch("focusout", input));
      await frame();
    }
    writes = 0;
    onRead.mockClear();
    await render(true);
    // Evicting the first row shifts the browser's scroll anchor up one line without any resize.
    if (mode !== "edit") top -= 32;
    if (mode === "switch") setup();
    if (mode === "before frame") { top = 100; await act(() => dispatch("scroll", log)); }
    await frame();
    if (mode === "search") expect(container.getElementsByTagName("mark")).toHaveLength(3);
    if (mode === "edit" || mode === "reading") expect(writes).toBe(0);
    expect(top).toBe(mode === "reading" ? 128 : mode === "before frame" ? 100 : 300);
    // Restoring the same scroll offset within a frame need not produce another scroll event.
    if (mode === "peer" || mode === "popout") expect(onRead.mock.calls).toEqual([["room", 4]]);
    if (mode === "covered" || mode === "reading" || mode === "before frame") expect(onRead).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
