import { expect, test } from "vitest";
import { beginHistoryPage, RoomHistory, type PageRead, type PendingPage } from "../src/client/channel/room-history";
import { MAX_REPLY_TEXT_UNITS } from "../src/shared/core-limits";
import { messageSchema, type ChannelMessage } from "../src/client/channel/protocol";

const binding = "binding-1", historyWindow = 1000;
function message(seq: number, text = ""): ChannelMessage & { reactions: { revision: number; counts: Record<string, number> } } {
  return { id: `message-${seq}`, seq, time: seq, userId: "reader", attachments: [], text, reactions: { revision: 0, counts: {} } };
}
const reactionSnapshot = (seq: number, revision: number, counts: Record<string, number> = {}) =>
  ({ messageId: `message-${seq}`, messageSeq: seq, revision, counts });
const end = (messages: ReturnType<typeof message>[], before: number | null, oldestSeq: number | null = null, hasMore = false) =>
  ({ type: "history_page" as const, parts: ["inlineImages"], messages, hasMore, oldestSeq, before });
function historyFixture() {
  let page: PendingPage | undefined;
  const history = new RoomHistory(() => page);
  return Object.assign(history, {
    begin(read: PageRead & { latestThrough?: number }) {
      page = beginHistoryPage(read, binding, new AbortController(), history.messages, read.latestThrough);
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

test("a historical jump does not follow new live messages", () => {
  const history = historyFixture();
  history.begin({ before: 3, replace: true });
  merge(history, end([message(1), message(2)], 3, 1));
  history.retire();
  expect(history.paging?.atLatest).toBe(false);
  expect(history.receiveMessage(message(6), true, historyWindow)).toBe(false);
  expect(history.messages?.map(row => row.seq)).toEqual([1, 2]);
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
  expect(history.messages?.[2]).toEqual(later);
  history.resetWindow();
  expect(history.visible(prior)).toEqual(clean);
  expect(historyFixture().visible(prior)).toEqual(prior);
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
  expect(history.messages).toEqual([photo(1), photo(2)]);
  expect(history.changes).toBeUndefined();
  history.retire();
  history.begin({ before: 2, replace: true, refresh });
  expect(merge(history, end([clean[0]], 2, 1))).toBe(true);
  expect(history.messages).toEqual(clean);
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
  const history = new RoomHistory(() => page);
  for (let seq = 1; seq <= 55; seq++) {
    history.applyEdit(binding, {messageSeq: seq, messageId: message(seq).id, text: "edited", mentions: [], editedAt: 1});
    history.applyReactions(binding, reactionSnapshot(seq, 1, {heart: 1}));
  }
  expect(controller.signal.aborted).toBe(false);
  expect(merge(history, end([message(55)], null))).toBe(true);
  expect(history.messages?.[0]).toMatchObject({seq: 55, text: "edited", reactions: {counts: {heart: 1}}});
});
