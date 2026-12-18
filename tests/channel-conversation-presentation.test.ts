import { expect, test, vi } from "vitest";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { mountReactDOM } from "./fixtures/react-dom";
import { ChannelAttachments, type DraftFile } from "../src/client/channel/attachments";
import { ChannelConversation as ConversationView } from "../src/client/channel/components/ChannelConversation";
import { BrowserUpdateRequired } from "../src/client/lib/abort-signal";
import * as hosting from "../src/client/channel/hosting";
import type { ChannelMessage, ProfilePage } from "../src/client/channel/protocol";
import { useProfileDirectory } from "../src/client/channel/use-channel";
import { setCopy } from "../src/client/ui/copy";
import { SurfaceDocument } from "../src/client/ui/panel-window";

function conversationProps(times: number[]) {
  setCopy({ lang: "en" });
  const messages: ChannelMessage[] = times.map((time, index) => ({ id: `message-${index}`, seq: index + 1,
    userId: "author", text: `Message ${index + 1}`, time, attachments: [] }));
  return {
    domainId: "site", roomId: "room", roomName: "Room", messages, users: [], profiles: new Map(),
    queryProfiles: async () => ({ profiles: [], total: 0, nextCursor: null }), loadProfiles: async () => [], selfUserId: "self", authorized: true, canSend: true,
    sending: false, hidden: false, available: true, attachments: {} as never, attachmentsAvailable: false,
    history: { hasMore: false, atLatest: true }, loadingHistory: false, onHistory: async () => {},
    onLatest: async () => {}, onSend: async () => {}, interaction: null,
  };
}

function historyMarkup(times: number[]) {
  return renderToStaticMarkup(createElement(ConversationView, conversationProps(times)));
}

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
  const sendingMessage = { text: "@Ada look", mentions: [{ userId: "author", start: 0, end: 4 }], attachments: [], submittedAt: first + 120_000 };
  const html = renderToStaticMarkup(createElement(ConversationView, { ...props, users, sendingMessage, onOpenMember() {} }));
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

function mountComposer() {
  const { container, root, dispatch } = mountReactDOM();
  const button = (label: string) => Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === label);
  return { container, root, button, retry: () => act(() => dispatch("click", button("Retry"))) };
}

test.each([true, false])("message tap and embedded controls with touch input %s", async touch => {
  const { container, root, dispatch } = mountReactDOM();
  const props = conversationProps([1]);
  props.messages[0].text = "[Piik](https://example.org)";
  props.messages[0].reactions = { revision: 1, counts: { heart: 1 } };
  const send = vi.fn();
  const snapshot = { reactions: [], canSend: true, reactionIds: ["heart"] };
  const interaction = { subscribe: () => () => {}, getReactionSnapshot: () => snapshot, send };
  try {
    await act(() => root.render(createElement(ConversationView, { ...props, interaction: interaction as never })));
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
    expect(show).not.toHaveBeenCalled();
    await act(() => dispatch("click", row));
    expect(show).toHaveBeenCalledTimes(touch ? 1 : 0);
    if (touch) expect(actions.getAttribute("popover")).toBe("auto");
    else {
      const picker = Array.from(actions.getElementsByTagName("button")).find(el => el.getAttribute("class")?.includes("c3-add-reaction"));
      expect(picker?.getAttribute("aria-haspopup")).toBe("dialog");
    }
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("choosing Delete closes message actions and Cancel returns focus to the row", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const props = { ...conversationProps([1]), selfUserId: "author", onDeleteMessage: vi.fn() };
  const page = container.ownerDocument!;
  Object.assign(page, { body: container, dispatchEvent: vi.fn() });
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
    Object.assign(page, { defaultView: { HTMLIFrameElement: class {}, requestAnimationFrame: (next: () => void) => next() } });
    focus.mockClear();
    await act(() => dispatch("click", button("Cancel")));
    expect(focus).toHaveBeenCalledOnce();
    expect(props.onDeleteMessage).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("returning a detached conversation to collapsed chat preserves its message edit until the room binding changes", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const popout = Object.assign(new EventTarget(), { defaultView: null }) as unknown as Document;
  const props = { ...conversationProps([1]), selfUserId: "author", onEditMessage: vi.fn() };
  const render = (owner: Document | null, hidden: boolean, bindingId = "binding") => act(() =>
    root.render(createElement(SurfaceDocument.Provider, { value: owner },
      createElement(ConversationView, { ...props, bindingId, hidden, floating: owner !== null }))));
  const composer = () => container.getElementsByTagName("textarea")[0] as unknown as HTMLTextAreaElement;
  try {
    await render(popout, false);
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

    await render(null, false, "replacement");
    expect(composer().getAttribute("aria-label")).toBe("Message");
    expect(composer().value).toBe("");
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
    expect(onMessage).toHaveBeenCalledExactlyOnceWith("room", 3);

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
const fileLimits = { maxFileBytes: 100, maxRetainedBytes: 200,
  maxRetainedFiles: 2, maxInlineImageBytes: 100, maxInlineImageEdge: 10 };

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
  const onSend = vi.fn(async (_roomId: string, _text: string, selected?: DraftFile[]) => {
    const prepared = await attachments.describe(selected ?? []);
    expect(prepared.map(entry => entry.attachment.name)).toEqual(files.map(file => file.name));
    expect(prepared.every(entry => entry.attachment.mediaType === "text/plain")).toBe(true);
  });
  const { container, root, dispatch } = mountReactDOM();
  try {
    await act(() => root.render(createElement(ConversationView, { ...conversationProps([]), attachments, attachmentsAvailable: true, onSend })));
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

test("a failed attachment draft keeps its file and shows how to update the browser", async () => {
  const file = new File(["synthetic note"], "note.txt");
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  vi.spyOn(attachments, "limits").mockResolvedValue(fileLimits);
  const onSend = vi.fn(async (_roomId: string, _text: string, _files?: DraftFile[]) => {})
    .mockRejectedValueOnce(new BrowserUpdateRequired());
  const props = { ...conversationProps([]), attachments, attachmentsAvailable: true, onSend };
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
      button.getAttribute("aria-label") === "Retry previous message");
    expect(retry).toBeDefined();
    await act(() => dispatch("click", retry));
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1][2]).toEqual(onSend.mock.calls[0][2]);
    expect(onSend.mock.calls[1][2]?.[0].file).toBe(file);
    expect(container.textContent).not.toContain(file.name);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each([
  { attachmentsAvailable: true, failedRead: "files" },
  { attachmentsAvailable: true, failedRead: "runtime" },
])("the composer retries a failed $failedRead read with uploads set to $attachmentsAvailable", async ({ attachmentsAvailable, failedRead }) => {
  const initialize = vi.fn(async () => {});
  const files = vi.fn(() => JSON.stringify(fileLimits));
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ initializeRuntime: initialize,
    attachment_limits: files } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const props = { ...conversationProps([1]), attachmentsAvailable, attachments: new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() }),
    users: [{ id: "author", name: "Ada", version: "a".repeat(64) }] };
  const { container, root, button, retry } = mountComposer();
  const filesUnavailable = attachmentsAvailable;
  try {
    const error = new Error("unavailable");
    if (failedRead === "runtime") initialize.mockRejectedValue(error);
    else files.mockReturnValueOnce("{}");
    await act(() => root.render(createElement(ConversationView, props)));
    expect(container.textContent?.includes("Files can’t be prepared right now.")).toBe(filesUnavailable);
    expect(button("Mention Ada")?.hasAttribute("disabled")).toBe(false);
    expect(button("Add files")?.hasAttribute("aria-disabled")).toBe(attachmentsAvailable ? filesUnavailable : undefined);
    expect(button("Retry")).toBeDefined();

    initialize.mockResolvedValue(undefined);
    await retry();
    expect(button("Retry")).toBeUndefined();
    expect(button("Mention Ada")?.hasAttribute("disabled")).toBe(false);
    expect(button("Add files")?.hasAttribute("aria-disabled")).toBe(attachmentsAvailable ? false : undefined);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("changing upload capability retires the old file limits read", async () => {
  const attachments = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
  let reject!: (error: Error) => void;
  const pending = new Promise<typeof fileLimits>((_, fail) => { reject = fail; });
  const read = vi.spyOn(attachments, "limits").mockReturnValueOnce(pending).mockResolvedValue(fileLimits);
  const props = { ...conversationProps([]), attachments };
  const { root, button } = mountComposer();
  const render = (roomId: string, attachmentsAvailable: boolean) => act(() =>
    root.render(createElement(ConversationView, { ...props, roomId, attachmentsAvailable })));
  try {
    await render("first", true);
    const signal = read.mock.lastCall![0];
    await render("second", false);
    expect(signal?.aborted).toBe(true);
    expect(button("Add files")).toBeUndefined();
    await render("third", true);
    await act(() => reject(new Error("late failure")));
    expect(button("Add files")?.hasAttribute("aria-disabled")).toBe(false);
    expect(button("Retry")).toBeUndefined();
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

test("the reply composer follows edits and retains its latest excerpt when the target leaves the window", async () => {
  const { container, root, dispatch } = mountReactDOM();
  const props = conversationProps([1]);
  const render = (messages: ChannelMessage[]) => act(() => root.render(createElement(ConversationView, { ...props, messages })));
  try {
    await render(props.messages);
    Object.assign(container.getElementsByTagName("textarea")[0], { focus: vi.fn() });
    const button = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label") === "Reply to this message");
    expect(button).toBeDefined();
    Object.assign(button!, { blur: vi.fn() });
    await act(() => dispatch("click", button));
    await render([{ ...props.messages[0], text: "changed", editedAt: 2 }]);
    expect(Array.from(container.getElementsByTagName("small")).some(node => node.textContent === "changed")).toBe(true);
    await render([]);
    expect(Array.from(container.getElementsByTagName("small")).some(node => node.textContent === "changed")).toBe(true);
    expect(container.textContent).toContain("Replying to");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
