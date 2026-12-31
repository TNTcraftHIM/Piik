import { RoomConversation, type RoomConversationPort } from "../src/client/channel/room-conversation";
import { RoomReading, type RoomReadingPort } from "../src/client/channel/room-reading";
import { expect, test } from "vitest";
import { beginHistoryPage, RoomHistory, type CompletedPage, type PageRead, type PendingPage } from "../src/client/channel/room-history";
import { HeldPictures, RoomPictures } from "../src/client/channel/room-pictures";
import { MAX_REPLY_TEXT_UNITS } from "../src/shared/core-limits";
import { messageSchema, type ChannelMessage, type ChannelRoom } from "../src/client/channel/protocol";

const binding = "binding-1", historyWindow = 1000;
function message(seq: number, text = ""): ChannelMessage & { reactions: { revision: number; counts: Record<string, number> } } {
  return { id: `message-${seq}`, seq, time: seq, userId: "reader", attachments: [], text, reactions: { revision: 0, counts: {} } };
}
const reactionSnapshot = (seq: number, revision: number, counts: Record<string, number> = {}) =>
  ({ messageId: `message-${seq}`, messageSeq: seq, revision, counts });
const end = (messages: ReturnType<typeof message>[], before: number | null, oldestSeq: number | null = null, hasMore = false) =>
  ({ type: "history_page" as const, parts: ["inlineImages"], messages, hasMore, oldestSeq, before });
const roomPictures = () =>
  new RoomPictures({ message: () => undefined, read: async () => [], changed() {} }, new HeldPictures());
function historyFixture() {
  let page: PendingPage | undefined;
  const pictures = roomPictures();
  const history = new RoomHistory(() => page, () => pictures);
  return Object.assign(history, { held: pictures,
    begin(read: PageRead & { latestThrough?: number }) {
      page = beginHistoryPage(read, binding, new AbortController(), history.messagesIn(read.view), read.latestThrough);
    },
    retire() { page = undefined; },
  });
}
function merge(history: RoomHistory, record: ReturnType<typeof end>): boolean {
  const page = history.completePage(record);
  expect(page).toBeDefined();
  return history.mergePage(page!, historyWindow);
}

test("a removal reaches a pending history read and redacts a reply to the removed message", () => {
  const history = historyFixture();
  history.begin({ replace: false, latestThrough: 0 });
  const reply = { ...message(2), reply: { seq: 1, userId: "reader", text: "quoted", notify: false } };
  history.receiveMessage(message(1), true, historyWindow);
  history.receiveMessage(reply, true, historyWindow);
  const removed = history.remove(0, [1], historyWindow);
  expect([removed(1), removed(2)]).toEqual([true, false]);
  expect(merge(history, end([message(1), reply], null))).toBe(true);
  expect(history.messages).toEqual([{ ...message(2), reply: { seq: 1, notify: false } }]);
  expect(history.visible(message(1))).toBeUndefined();
});

test("a live reaction preceding the page keeps its newer revision and current binding", () => {
  const history = historyFixture();
  history.begin({ replace: false });
  history.applyReactions(binding, reactionSnapshot(1, 2, { heart: 2 }));
  history.applyReactions(binding, reactionSnapshot(1, 1, { heart: 1 }));
  history.applyReactions("other-binding", reactionSnapshot(1, 9, { heart: 9 }));
  expect(merge(history, end([message(1)], null, 1))).toBe(true);
  expect(history.messages).toEqual([{ ...message(1), reactions: { revision: 2, counts: { heart: 2 } } }]);
  expect(history.paging).toEqual({ hasMore: false, before: 1, atLatest: true });
  const window = history.messages;
  history.applyReactions(binding, reactionSnapshot(1, 1, { heart: 1 }));
  expect(history.messages).toBe(window);
  history.applyReactions(binding, reactionSnapshot(1, 3, { heart: 3 }));
  expect(history.messages?.[0].reactions).toEqual({ revision: 3, counts: { heart: 3 } });
});

test("an in-flight page keeps newer text, quotes and reactions", () => {
  const history = historyFixture();
  history.begin({ replace: false });
  const excerpt = "x".repeat(MAX_REPLY_TEXT_UNITS - 1);
  const edit = { messageSeq: 1, messageId: "message-1", text: excerpt + String.fromCodePoint(0x1f600), mentions: [], editedAt: 10 };
  history.applyEdit(binding, edit);
  history.applyReactions(binding, reactionSnapshot(1, 2, { heart: 1 }));
  history.applyEdit(binding, { ...edit, text: "older", editedAt: 9 });
  const reply = { ...message(2), reply: { seq: 1, userId: "reader", text: "old", notify: true } };
  merge(history, end([message(1, "old"), reply], null));
  expect(history.messages).toEqual([
    { ...message(1, edit.text), mentions: [], editedAt: 10, reactions: { revision: 2, counts: { heart: 1 } } },
    { ...reply, reply: { ...reply.reply, text: excerpt, editedAt: 10 } },
  ]);
});

test("a live message arriving while an older page loads stays in the latest window", () => {
  const history = historyFixture();
  history.begin({ replace: false });
  merge(history, end([message(3), message(4)], null, 1, true));
  history.retire();
  history.begin({ before: 3, replace: false });
  expect(history.receiveMessage(message(5), true, historyWindow)).toBe(true);
  expect(history.messages?.map(row => row.seq)).toEqual([3, 4, 5]);
  merge(history, end([message(1), message(2)], 3, 1));
  expect(history.messages?.map(row => row.seq)).toEqual([1, 2, 3, 4, 5]);
});

test("an earlier page that fills a full window keeps the newest messages", () => {
  const history = historyFixture(), full = 3;
  history.begin({ replace: false });
  merge(history, end([message(4), message(5)], null, 1, true));
  history.retire();
  history.begin({ before: 4, replace: false, keepLatest: true });
  history.receiveMessage(message(6), true, full);
  history.mergePage(history.completePage(end([message(2), message(3)], 4, 1, true))!, full);
  expect(history.messages?.map(row => row.seq)).toEqual([4, 5, 6]);
  expect(history.paging?.atLatest).toBe(true);
});


test("each view reads at its own place while everything loaded stays up to date", () => {
  const history = historyFixture();
  const seqs = (view: string) => history.messagesIn(view)?.map(row => row.seq);
  history.begin({ replace: false });
  merge(history, end([message(5), message(6)], null, 1, true));
  history.retire();
  history.begin({ before: 3, replace: true, view: "page" });
  merge(history, end([message(1), message(2)], 3, 1));
  history.retire();
  history.begin({ before: 4, replace: true, view: "window" });
  merge(history, end([message(2), message(3)], 4, 1, true));
  history.retire();
  expect([seqs("page"), seqs("window"), seqs("other")]).toEqual([[1, 2], [2, 3], [5, 6]]);
  // A new message joins the newest messages and moves neither reader.
  expect(history.receiveMessage(message(7), true, historyWindow)).toBe(true);
  expect(history.applyReactions(binding, reactionSnapshot(2, 1, { heart: 1 }))).toBe(true);
  history.applyEdit(binding, { messageSeq: 2, messageId: "message-2", text: "edited", mentions: [], editedAt: 8 });
  for (const view of ["page", "window"])
    expect(history.messagesIn(view)?.find(row => row.seq === 2)).toMatchObject({ text: "edited", reactions: { counts: { heart: 1 } } });
  history.remove(0, [2, 5], historyWindow);
  expect([seqs("page"), seqs("window"), seqs("other")]).toEqual([[1], [3], [6, 7]]);
  // A later reader of the same history goes on from every place, and each view leaves only its own.
  const next = historyFixture();
  next.adopt(history);
  expect(next.leave("page")).toBe(true);
  expect(next.leave("page")).toBe(false);
  expect(next.away).toEqual(["window"]);
  expect([next.before("page"), next.before("window")]).toEqual([6, 3]);
  expect(next.messagesIn("page")).toBe(next.messages);
});

test("a retired request cannot expose its late page", () => {
  const history = historyFixture();
  history.begin({ replace: false });
  history.retire();
  expect(history.completePage(end([message(1)], null))).toBeUndefined();
  expect(history.messages).toBeUndefined();
});

test("resetting the window keeps removal markers", () => {
  const history = historyFixture();
  history.begin({ replace: false });
  merge(history, end([message(1), message(2)], null, 1));
  history.remove(1, [], historyWindow);
  history.resetWindow();
  expect(history.messages).toBeUndefined();
  expect(history.paging).toBeUndefined();
  expect(history.changes).toEqual({ clearedThrough: 1, deleted: new Set() });
  expect(history.visible(message(1))).toBeUndefined();
  expect(history.visible(message(2))).toEqual(message(2));
});

const image = { data: "AAAA", mediaType: "image/png" as const, width: 1, height: 1 };
const photo = (seq: number) => ({
  ...message(seq, "@reader"), mentions: [{ userId: "reader", start: 0, end: 7 }],
  attachments: [{ id: "pic", name: "photo.png", size: 3, sha256: "1".repeat(64), mediaType: image.mediaType }],
  inlineImages: { pic: image },
});
/** The row a photo leaves: it names the picture, whose bytes are held apart. */
const named = (row: ChannelMessage): ChannelMessage => {
  const { data: _data, ...info } = image;
  return { ...row, inlineImages: { pic: info } };
};

test.each(["rebind", "readmitted", "same reader", "clear", "current"])("a settled picture read keeps its own history (%s)", async mode => {
  const pictures = roomPictures();
  const reading = new RoomReading({
    requests: () => ({ binding: () => binding }),
    request: async (_command: unknown, options: { receive(page: ReturnType<typeof end>): void }) => {
      options.receive(end([mode === "current" ? message(1) : photo(1)], 2, 1));
    },
    pictures: () => pictures, patch() {}, historyView: () => ({}),
  } as unknown as RoomReadingPort);
  const old = reading.reader("room", binding).history;
  old.receiveMessage(named(photo(1)), true, historyWindow);
  const pending = reading.readPictures("room", 1, new AbortController().signal);
  // A reply was accepted, but the continuation has not run yet.
  if (mode === "readmitted") reading.dropReaders(() => true);
  const current = reading.reader("room", mode === "rebind" ? "next" : binding).history;
  if (mode === "clear") current.clearMedia(1);
  else if (mode !== "current") {
    current.resetWindow();
    current.receiveMessage({ ...photo(1), id: "replacement" }, true, historyWindow);
  }
  const rows = await pending;
  if (mode === "clear" || mode === "current") {
    expect(current.messages?.[0].inlineImages).toBeUndefined();
  } else {
    expect(current.messages?.[0].inlineImages).toEqual(named(photo(1)).inlineImages);
    expect(pictures.get(1)).toEqual({ pic: image });
    expect(rows).toEqual([]);
  }
});

test.each(["both named", "one removed", "all removed"])("an overlapping refresh respects the pictures still named (%s)", mode => {
  const history = historyFixture();
  const row = photo(5);
  const second = { ...row.attachments[0], id: "other", name: "other.png" };
  const pair = { ...row, attachments: [...row.attachments, second], inlineImages: { pic: image, other: image } };
  const { data: _bytes, ...info } = image;
  history.receiveMessage({ ...pair, inlineImages: { pic: info, other: info } }, true, historyWindow);
  history.begin({ view: "window", before: 5, replace: true });
  merge(history, end([message(4)], 5, 1, true));
  history.retire();
  history.begin({ replace: false, refresh: { from: 5, through: 5, latest: true, window: [] } });
  // A picture request can settle while a history page is in flight.
  if (mode !== "both named") history.keepPictures(5, [{ ...pair, inlineImages: mode === "one removed" ? { other: image } : undefined }]);
  merge(history, end([pair], null, 1, true));
  const expected = mode === "both named" ? ["other", "pic"] : mode === "one removed" ? ["other"] : [];
  expect(Object.keys(history.messages![0].inlineImages ?? {}).sort()).toEqual(expected);
  expect(Object.keys(history.held.get(5) ?? {}).sort()).toEqual(expected);
});

test("a page saved before media cleanup cannot restore old images", () => {
  const history = historyFixture();
  const prior = photo(2), later = photo(3);
  const { inlineImages: _images, ...clean } = prior;
  const reactions = { revision: 1, counts: { heart: 1 } };
  history.begin({ replace: false });
  merge(history, end([prior], null, 1, true));
  history.retire();
  history.begin({ before: 2, replace: false });
  history.applyReactions(binding, reactionSnapshot(2, reactions.revision, reactions.counts));
  history.clearMedia(2);
  expect(history.messages).toEqual([{ ...clean, reactions }]);
  history.clearMedia(1);
  merge(history, end([photo(1)], 2, 1));
  expect(history.messages?.[0].inlineImages).toBeUndefined();
  expect(history.messages?.[1]).toEqual({ ...clean, reactions });
  for (const live of [true, false]) {
    history.receiveMessage(prior, live, historyWindow);
    expect(history.messages?.[1]).toEqual({ ...clean, reactions });
  }
  history.receiveMessage(later, true, historyWindow);
  expect(history.messages?.[2]).toEqual(named(later));
  expect([1, 2, 3].map(seq => history.held.get(seq))).toEqual([undefined, undefined, { pic: image }]);
  history.resetWindow();
  expect(history.visible(prior)).toEqual(clean);
  expect(historyFixture().visible(prior)).toEqual(named(prior));
});

test.each(["earlier page", "split refresh"])("a missing picture is not requested again after a pending %s", async kind => {
  let page: PendingPage | undefined, reads = 0;
  const { inlineImages: _images, ...clean } = photo(2);
  const pictures = new RoomPictures({
    message: seq => history.messages?.find(row => row.seq === seq),
    read: async seq => { reads++; history.keepPictures(seq, [clean]); return [clean]; },
    changed() {},
  }, new HeldPictures());
  const history: RoomHistory = new RoomHistory(() => page, () => pictures);
  const row = named(photo(2)) as ReturnType<typeof message>;
  const refresh = kind === "split refresh" ? { from: 1, through: 2, latest: true, window: [] as ChannelMessage[] } : undefined;
  page = beginHistoryPage({ replace: false }, binding, new AbortController(), undefined);
  const first = { ...end(refresh ? [message(1), row] : [row], null, 1, !refresh), parts: ["inlineImageInfo"] };
  expect(merge(history, first)).toBe(true);
  if (refresh) {
    page = beginHistoryPage({ replace: false, refresh }, binding, new AbortController(), history.messages);
    expect(merge(history, { ...first, messages: [row], hasMore: true })).toBe(false);
  }
  page = beginHistoryPage({ before: 2, replace: !!refresh, refresh }, binding, new AbortController(), history.messages);
  const stop = pictures.watch(2);
  try {
    await Promise.resolve();
    await Promise.resolve();
    expect(history.messages?.at(-1)).toEqual(clean);
    expect(merge(history, end([message(1)], 2, 1))).toBe(true);
    pictures.load();
    expect(reads).toBe(1);
    if (refresh) expect(refresh.window).toEqual([clean]);
    expect(history.messages?.at(-1)).toEqual(clean);
  } finally { stop(); pictures.close(); }
});

test("refreshing a page matches previous messages without rescanning the window for every row", () => {
  const history = historyFixture();
  const rows = Array.from({ length: 50 }, (_, i) => message(i + 1));
  history.begin({ replace: false });
  merge(history, end(rows, null, 1));
  history.retire();
  history.applyEdit(binding, { messageSeq: 50, messageId: "message-50", text: "newer", mentions: [], editedAt: 10 });
  history.applyReactions(binding, reactionSnapshot(49, 2, { heart: 2 }));
  let reads = 0;
  for (const row of history.messages!) {
    const id = row.id;
    Object.defineProperty(row, "id", { get() { reads++; return id; } });
  }
  history.begin({ replace: false, refresh: { from: 1, through: 50, latest: true, window: [] } });
  expect(merge(history, end(Array.from(rows, row => message(row.seq)), null, 1))).toBe(true);
  expect(history.messages?.at(-1)?.text).toBe("newer");
  expect(history.messages?.at(-2)?.reactions?.revision).toBe(2);
  expect(reads).toBeLessThanOrEqual(rows.length * 2);
});

test("a split refresh requires image coverage for each page before inferring removals", () => {
  const history = historyFixture();
  history.begin({ replace: false });
  merge(history, end([photo(1), photo(2)], null, 1));
  history.retire();
  const refresh = { from: 1, through: 2, latest: true, window: [] as ChannelMessage[] };
  const clean = [photo(1), photo(2)].map(({ inlineImages: _images, ...row }) => row);
  history.begin({ replace: false, refresh });
  expect(merge(history, end([clean[1]], null, 1, true))).toBe(false);
  history.retire();
  history.begin({ before: 2, replace: true, refresh });
  const base = { ...end([], 2, 1), parts: ["unknownPart"] };
  expect(history.completePage(base)).toBeUndefined();
  expect(history.completePage(end([], 1, 1))).toBeUndefined();
  expect(history.messages).toEqual([named(photo(1)), named(photo(2))]);
  expect(history.changes).toBeUndefined();
  history.retire();
  history.begin({ before: 2, replace: true, refresh });
  expect(merge(history, end([clean[0]], 2, 1))).toBe(true);
  expect(history.messages).toEqual(clean);
});

test("a refresh that names pictures keeps the ones held and drops the ones cleared meanwhile", () => {
  const history = historyFixture();
  history.begin({ replace: false });
  merge(history, end([photo(1), photo(2)], null, 1));
  history.retire();
  history.begin({ replace: false, refresh: { from: 1, through: 2, latest: true, window: [] } });
  const { inlineImages: _images, ...cleared } = photo(1);
  expect(merge(history, { ...end([cleared, named(photo(2)) as ReturnType<typeof message>], null, 1), parts: ["inlineImageInfo"] })).toBe(true);
  expect(history.messages).toEqual([cleared, named(photo(2))]);
  expect(history.held.get(1)).toBeUndefined();
  expect(history.held.get(2)).toEqual({ pic: image });
});

test("a deleted reply admits additions but rejects malformed live fields", () => {
  const reply = { seq: 1, notify: false };
  expect(messageSchema.parse({ ...message(2), reply: { ...reply, extension: true } }).reply).toEqual(reply);
  for (const fields of [{ userId: 1 }, { archivedAuthorName: "author" }, { text: "x".repeat(MAX_REPLY_TEXT_UNITS + 1) }, { editedAt: 0 }]) {
    expect(messageSchema.safeParse({ ...message(2), reply: { ...reply, ...fields } }).success).toBe(false);
  }
});

test("a delayed live row carries edits buffered by an in-flight page", () => {
  const history = historyFixture();
  history.begin({ replace: false });
  history.applyEdit(binding, { messageSeq: 2, messageId: "message-2", text: "edited", mentions: [], editedAt: 10 });
  history.receiveMessage(message(2, "original"), true, historyWindow);
  merge(history, end([message(1)], null, 1));
  expect(history.messages?.at(-1)?.text).toBe("edited");
});

test("one pending history page merges more than one hundred ordinary live changes", () => {
  const controller = new AbortController(), page = beginHistoryPage({replace: true}, binding, controller, []);
  const history = new RoomHistory(() => page, () => roomPictures());
  for (let seq = 1; seq <= 55; seq++) {
    history.applyEdit(binding, {messageSeq: seq, messageId: message(seq).id, text: "edited", mentions: [], editedAt: 1});
    history.applyReactions(binding, reactionSnapshot(seq, 1, {heart: 1}));
  }
  expect(controller.signal.aborted).toBe(false);
  expect(merge(history, end([message(55)], null))).toBe(true);
  expect(history.messages?.[0]).toMatchObject({seq: 55, text: "edited", reactions: {counts: {heart: 1}}});
});

test("an older row at another sequence is not proof the current picture was cleared", async () => {
  const pictures = roomPictures();
  const reading = new RoomReading({
    requests: () => ({ binding: () => binding }),
    request: async (_command: unknown, options: { receive(page: ReturnType<typeof end>): void }) => {
      options.receive(end([{ ...message(1), id: message(2).id }, photo(3)], 4, 1));
    },
    pictures: () => pictures, patch() {}, historyView: () => ({}),
  } as unknown as RoomReadingPort);
  const history = reading.reader("room", binding).history;
  history.receiveMessage(photo(2), true, historyWindow);
  history.receiveMessage(named(photo(3)), true, historyWindow);
  await reading.readPictures("room", 3, new AbortController().signal);
  expect(history.messages?.[0].inlineImages).toEqual(named(photo(2)).inlineImages);
  expect(pictures.get(2)).toEqual({ pic: image });
});

/** A room of six messages of which a page holds two, read by the page's conversation and by its small window. */
async function twoReaders() {
  const room = { id: "room", available: true, historyLineage: "history", creatorId: "host", delivery: { bindingId: binding }, lastMessageSeq: 6, can: ["read"] } as ChannelRoom;
  const view = { connection: "connected", state: { channel: { rooms: [room], historyWindow: 2 } }, messagesByRoom: {}, historyByRoom: {}, historyChangesByRoom: {}, pending: new Set() };
  const pictures = roomPictures(), requested: (number | undefined)[] = [];
  const requests = () => ({ binding: () => binding });
  const patch = (change: object) => { Object.assign(view, change); };
  const action = (_key: string, work: () => Promise<void>) => work();
  let fail = false;
  const reading: RoomReading = new RoomReading({
    view: () => view, requests, patch, pictures: () => pictures, action, pending: () => false,
    request: async (command: { before?: number }, options: { begin?(): void; receive(record: ReturnType<typeof end>): void }) => {
      requested.push(command.before);
      options.begin?.();
      if (fail) throw new Error("request_timeout");
      const last = (command.before ?? 7) - 1;
      options.receive(end([message(last - 1), last === 6 ? photo(6) : message(last)], command.before ?? null, 1, last > 2));
    },
    applyPage: (_room: string, history: RoomHistory, page: CompletedPage) => {
      history.mergePage(page, 2);
      patch(chat.historyView(["room"]));
    },
  } as unknown as RoomReadingPort);
  const chat: RoomConversation = new RoomConversation({
    view: () => view, reading: () => reading, requests, patch, pending: () => false, loadProfiles: async () => {}, attachments: () => ({ pictures: () => ({ load() {} }) }),
    action,
  } as unknown as RoomConversationPort);
  const reader = reading.reader("room", binding);
  await reader.readPage({ replace: false });
  await chat.loadMessage("room", "page", 2);
  const seqs = (who: string) => reader.history.messagesIn(who)?.map(row => row.seq);
  expect([seqs("page"), seqs("window")]).toEqual([[1, 2], [5, 6]]);
  return { reading, chat, room, seqs, requested, reject() { fail = true; } };
}

test("a writer whose history ends before any loaded message replaces everything loaded", async () => {
  const { reading, room } = await twoReaders();
  const changed = { ...room, lastMessageSeq: 4, delivery: { ...room.delivery!, bindingId: "next" } };
  expect(reading.replaced(new Map([["room", changed]])).has("room")).toBe(true);
});

test("a picture only the newest messages show can still request its bytes", async () => {
  const { reading } = await twoReaders();
  const rows = await reading.readPictures("room", 6, new AbortController().signal);
  expect(rows.at(-1)?.inlineImages?.pic.data).toBe(image.data);
});

test("a failed read leaves both views where they are", async () => {
  const { chat, seqs, reject } = await twoReaders();
  reject();
  await expect(chat.loadHistory("room", "window")).rejects.toThrow("request_timeout");
  expect([seqs("page"), seqs("window")]).toEqual([[1, 2], [5, 6]]);
});

test.each(["earlier", "jump", "keep latest"])("a view reads on from its own place and leaves the other's alone (%s)", async mode => {
  const { chat, seqs, requested } = await twoReaders();
  if (mode === "jump") await chat.loadMessage("room", "window", 4);
  else await chat.loadHistory("room", "window", mode === "earlier" ? undefined : { keepLatest: true });
  expect(requested.at(-1)).toBe(5);
  expect([seqs("page"), seqs("window")]).toEqual([[1, 2], mode === "keep latest" ? [5, 6] : [3, 4]]);
});

test("each view returns to the newest messages by itself, without a read", async () => {
  const { chat, seqs, requested } = await twoReaders();
  await chat.loadMessage("room", "window", 4);
  const reads = requested.length;
  await chat.loadLatestHistory("room", "page");
  expect([seqs("page"), seqs("window")]).toEqual([[5, 6], [3, 4]]);
  chat.leaveHistory("room", "window");
  expect([seqs("page"), seqs("window")]).toEqual([[5, 6], [5, 6]]);
  expect(requested).toHaveLength(reads);
});

test("a room that ends takes the newest messages and every older place with it", async () => {
  const { chat, reading } = await twoReaders();
  expect(chat.historyView(reading.dropReaders(id => id === "room"))).toEqual({ messagesByRoom: {}, historyByRoom: {}, historyChangesByRoom: {} });
});

test("refreshing an older place cannot undo a newer edit, reaction or picture removal in another", () => {
  const h = historyFixture();
  const reply = { ...message(6), reply: { seq: 5, userId: "reader", text: "old", notify: true } };
  h.begin({ replace: false });
  merge(h, end([reply, message(7)], null, 1, true));
  h.begin({ view: "page", replace: true, before: 6 });
  merge(h, end([message(4), photo(5)], 6, 1, true));
  h.retire();
  const { inlineImages: _pictures, ...without } = photo(5);
  const fresh = { ...without, text: "fresh", mentions: [], editedAt: 31, reactions: { revision: 4, counts: { heart: 2 } } };
  const refresh = () => ({ from: 4, through: 5, latest: false, window: [] });
  h.begin({ view: "page", before: 6, replace: true, refresh: refresh() });
  merge(h, end([message(4), fresh], 6, 1, true));
  h.retire();
  expect(h.messages?.[0].reply).toMatchObject({ text: "fresh", editedAt: 31 });
  h.begin({ replace: false, refresh: { from: 6, through: 7, latest: true, window: [] } });
  merge(h, end([photo(5), reply, message(7)], null, 1, true));
  expect(h.messages?.[0]).toEqual(fresh);
  expect(h.messages?.[1].reply).toMatchObject({ text: "fresh", editedAt: 31 });
  expect(h.messagesIn("page")?.[1]).toEqual(fresh);
  expect(h.held.get(5)).toBeUndefined();
});

test("an older page updates rows in another view even below its own start", () => {
  const h = historyFixture();
  const range = (start: number, count: number) => Array.from({ length: count }, (_, i) => message(start + i));
  const quote = { ...message(50), reply: { seq: 49, userId: "reader", text: "@reader", notify: true } };
  h.begin({ replace: false });
  merge(h, end(range(101, 50), null, 1, true));
  h.retire();
  h.begin({ view: "page", before: 51, replace: true });
  merge(h, end([...range(1, 48), photo(49), quote], 51, 1));
  h.retire();
  h.begin({ view: "window", before: 101, replace: true });
  merge(h, end(range(51, 50), 101, 1, true));
  h.retire();
  // The first place fails to refresh. The second now gets 49 and 50 as 51 and 52 are gone.
  h.begin({ view: "window", before: 101, replace: true, refresh: { from: 51, through: 100, latest: false, window: [] } });
  const { inlineImages: _gone, ...without } = photo(49);
  const updated = { ...without, text: "edited", mentions: [], editedAt: 159, reactions: { revision: 2, counts: { heart: 1 } } };
  const freshQuote = { ...quote, reply: { ...quote.reply, text: "edited", editedAt: 159 } };
  const page = h.completePage(end([updated, freshQuote, ...range(53, 48)], 101, 1, true))!;
  expect(page.missing).toEqual([51, 52]);
  h.remove(0, page.missing, historyWindow);
  expect(h.mergePage(page, historyWindow)).toBe(true);
  expect(h.messagesIn("window")).toEqual(range(53, 48));
  expect(h.messagesIn("page")!.slice(-2)).toEqual([updated, freshQuote]);
  expect(h.held.get(49)).toBeUndefined();
});

test("a split refresh keeps the last confirmed pictures until the final page arrives", () => {
  const h = historyFixture();
  const first = [message(1), photo(2), ...Array.from({ length: 48 }, (_, i) => message(i + 3))];
  h.begin({ replace: false });
  merge(h, end(first, null, 1));
  h.retire();
  h.receiveMessage(message(51), true, historyWindow);
  h.begin({ view: "window", before: 51, replace: true });
  merge(h, end(first, 51, 1));
  h.retire();
  expect(h.held.get(2)).toEqual({ pic: image });
  const { inlineImages: _gone, ...clean } = photo(2);
  const refresh = { from: 1, through: 51, latest: true, window: [] as ChannelMessage[] };
  h.begin({ replace: false, refresh });
  expect(merge(h, end([clean, ...first.slice(2), message(51)], null, 1, true))).toBe(false);
  h.retire();
  h.begin({ before: 2, replace: true, refresh });
  h.retire();
  h.unconfirmed();
  expect(h.messagesIn("window")![1]).toEqual(named(photo(2)));
  expect(h.held.get(2)).toEqual({ pic: image });
  h.begin({ before: 2, replace: true, refresh });
  expect(merge(h, end([message(1)], 2, 1))).toBe(true);
  expect(h.messagesIn("window")![1]).toEqual(clean);
  expect(h.held.get(2)).toBeUndefined();
});

test("a large edit keeps each view within its byte budget and preserves its own last row", () => {
  const h = historyFixture();
  const range = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => message(lo + i, "short"));
  h.begin({ replace: false });
  merge(h, end([message(550)], null, 1, true));
  h.retire();
  for (const view of ["window", undefined]) {
    for (let before = 550; before > 1; before -= 50) {
      const first = Math.max(1, before - 50);
      h.begin({ view, replace: !!view && before === 550, before, keepLatest: !view });
      expect(merge(h, end(range(first, before - 1), before, 1, first > 1))).toBe(true);
      h.retire();
    }
  }
  expect(h.messagesIn("window")).toHaveLength(549);
  expect(h.messages).toHaveLength(550);
  const refresh = { from: 1, through: 550, latest: true, window: [] as ChannelMessage[], before: undefined as number | undefined };
  const encoder = new TextEncoder();
  const bytes = (rows: ChannelMessage[]) => rows.reduce((n, row) => n + encoder.encode(JSON.stringify(row)).length, 0);
  const text = String.fromCodePoint(0x1f601).repeat(2000);
  do {
    const before = refresh.before;
    const last = (before ?? 551) - 1, first = Math.max(1, last - 30);
    const page = range(first, last).map(row => ({ ...row, text, editedAt: 900, mentions: [] }));
    expect(bytes(page)).toBeLessThan(256 * 1024);
    h.begin({ before, replace: before !== undefined, refresh });
    merge(h, end(page, before ?? null, 1, first > 1));
    h.retire();
    if (refresh.before !== undefined) expect(refresh.before).toBeLessThan(before ?? 551);
  } while (refresh.before !== undefined);
  const older = h.messagesIn("window")!;
  expect(bytes(h.messages!)).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(bytes(older)).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(h.messages!.at(-1)?.seq).toBe(550);
  expect(older.at(-1)?.seq).toBe(549);
  expect(older[0].seq).toBeGreaterThan(1);
  expect(h.paging?.places?.get("window")?.history).toEqual({ hasMore: true, before: older[0].seq, atLatest: false });
});
