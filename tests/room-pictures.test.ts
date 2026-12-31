import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { roomRequestTimeout } from "../src/client/channel/channel-requests";
import type { ChannelMessage } from "../src/client/channel/protocol";
import { HeldPictures, RoomPictures } from "../src/client/channel/room-pictures";

const info = { mediaType: "image/webp" as const, width: 640, height: 480 };
const image = (data = "AAAA") => ({ ...info, data });
const message = (seq: number, picture?: ReturnType<typeof image> | typeof info, id = `message-${seq}`): ChannelMessage => ({
  id, seq, time: seq, userId: "friend", text: "", attachments: [{ id: "pic", name: "a.png", size: 9, sha256: "1".repeat(64), mediaType: "image/png" }],
  ...(picture && { inlineImages: { pic: picture } }),
});

/** A room whose history names pictures and whose writer answers one read at a time. */
function room(rows: ChannelMessage[] = [], page = new HeldPictures()) {
  const window = new Map(rows.map(row => [row.seq, row]));
  const asked: { seq: number; answer(rows: ChannelMessage[]): Promise<void>; refuse(code: string): Promise<void>; signal: AbortSignal }[] = [];
  const pictures = new RoomPictures({
    message: seq => window.get(seq), changed: vi.fn(),
    read: (seq, signal) => new Promise((resolve, reject) => {
      asked.push({ seq, signal, answer: async rows => { resolve(rows); await settled(); },
        refuse: async code => { reject(new Error(code)); await settled(); } });
    }),
  }, page);
  return { pictures, window, asked, seqs: () => asked.map(read => read.seq) };
}

const settled = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test("two rooms trim large pictures only after the last observer releases them", async () => {
  const page = new HeldPictures();
  const rooms = [room([], page), room([], page)];
  const entries = rooms.flatMap(({ pictures }, index) => Array.from({ length: 17 }, (_, i) => ({
    pictures, seq: i + 1, data: String.fromCharCode(65 + index).repeat(512 * 1024),
  })));
  const held = () => entries.filter(({ pictures, seq }) => pictures.get(seq)?.pic);
  const releases = entries.map(({ pictures, seq }) => pictures.watch(seq));
  const closePreview = rooms[0].pictures.watch(1);
  for (const { pictures, seq, data } of entries) pictures.take(message(seq, image(data)));
  await settled();
  expect(held()).toHaveLength(34);
  releases[0]();
  expect(held()).toHaveLength(34);
  releases[17]();
  expect(rooms[1].pictures.get(1)).toBeUndefined();
  expect(rooms[0].pictures.get(1)?.pic?.data === entries[0].data).toBe(true);
  closePreview();
  expect(rooms[0].pictures.get(1)).toBeUndefined();
  expect(held()).toHaveLength(32);
  for (const [i, leave] of releases.entries()) if (i !== 0 && i !== 17) leave();
  await settled();
  for (const { pictures, seqs } of rooms) {
    expect(seqs()).toEqual([]);
    pictures.close();
  }
  expect(held()).toHaveLength(0);
});

test("closing a history before its resolved read runs cannot evict a replacement's pictures", async () => {
  const page = new HeldPictures();
  const old = room([message(1, info)], page), next = room([], page);
  const leave = old.pictures.watch(1);
  await settled();
  const late = old.asked[0].answer([message(1, image())]);
  old.pictures.close();
  leave();
  expect(old.asked[0].signal.aborted).toBe(true);
  expect(old.pictures.take(message(1, image())).inlineImages).toBeUndefined();
  expect(old.pictures.get(1)).toBeUndefined();
  const full = image("N".repeat(512 * 1024));
  for (let seq = 1; seq <= 32; seq++) next.pictures.take(message(seq, full));
  await late;
  expect(old.pictures.get(1)).toBeUndefined();
  expect(next.pictures.get(1)?.pic?.data === full.data).toBe(true);
  expect(old.seqs()).toEqual([1]);
  next.pictures.close();
});

test("a missing picture leaves no cache entry or repeated read after its tile leaves", async () => {
  const { pictures, window, asked, seqs } = room([message(1, info)]);
  const leave = pictures.watch(1);
  await settled();
  // The history stops naming missing images before the page is handed to the cache.
  window.set(1, message(1));
  await asked[0].answer([]);
  leave();
  expect(pictures.get(1)).toBeUndefined();
  const again = pictures.watch(1);
  await settled();
  expect(seqs()).toEqual([1]);
  again();
  window.clear();
  expect(pictures.get(1)).toBeUndefined();
  pictures.close();
});

test("a delayed answer cannot retain a picture outside the current reading window", async () => {
  const { pictures, window, asked, seqs } = room([message(1, info)]);
  const release = pictures.watch(1);
  await settled();
  release();
  window.clear();
  await asked[0].answer([message(1, image())]);
  expect(pictures.get(1)).toBeUndefined();
  expect(seqs()).toEqual([1]);
  pictures.close();
});

test("a row names its picture while the bytes it arrived with are held apart, until the writer clears them", () => {
  const { pictures } = room();
  const arrived = message(2, image());
  expect(pictures.take(arrived)).toEqual(message(2, info));
  expect(pictures.get(2)).toEqual({ pic: image() });
  const named = message(3, info), plain = message(4);
  expect([pictures.take(named), pictures.take(plain)]).toEqual([named, plain]);
  expect(pictures.get(3)).toBeUndefined();
  pictures.clear(2);
  expect(pictures.get(2)).toBeUndefined();
  // A page or a live copy that left before the clearing brings nothing back.
  expect(pictures.take(arrived)).toEqual(message(2));
  expect(pictures.get(2)).toBeUndefined();
});

test("pictures near the screen are read newest first, and one page answers for those it brings", async () => {
  const { pictures, asked, seqs } = room([1, 2, 3, 4, 5].map(seq => message(seq, info)));
  const leave = new Map([1, 3, 4].map(seq => [seq, pictures.watch(seq)]));
  await settled();
  expect(seqs()).toEqual([4]);
  leave.get(3)!();
  await asked[0].answer([message(2, image("TWO2")), message(4, image("FOUR"))]);
  expect([1, 2, 3, 4, 5].map(seq => pictures.get(seq)?.pic?.data)).toEqual([undefined, "TWO2", undefined, "FOUR", undefined]);
  // The picture that left before its turn is not asked for, and the one the page brought along needs no read.
  expect(seqs()).toEqual([4, 1]);
  await asked[1].answer([message(1, image("ONE1"))]);
  pictures.watch(2);
  await settled();
  expect(seqs()).toEqual([4, 1]);
  pictures.watch(3);
  await settled();
  expect(seqs()).toEqual([4, 1, 3]);
});

test("an answer fills only the messages the room still names", async () => {
  const { pictures, window, asked, seqs } = room([1, 2, 3, 4].map(seq => message(seq, info)));
  pictures.watch(4);
  await settled();
  // While the page is on its way message 1 is deleted, 2 is cleared and 3 is another message by now.
  window.delete(1);
  pictures.clear(2);
  window.set(2, message(2));
  window.set(3, message(3, info, "another"));
  // The writer no longer has the picture asked for either, so the room's history stopped naming it.
  window.set(4, message(4));
  await asked[0].answer([message(1, image()), message(2, image()), message(3, image()), message(4)]);
  expect([1, 2, 3, 4].map(seq => pictures.get(seq))).toEqual([undefined, undefined, undefined, undefined]);
  expect(seqs()).toEqual([4]);
});

test("a read that got no answer is tried again while its picture is near, and a refused one waits for the next page", async () => {
  const { pictures, asked, seqs } = room([message(1, info), message(2, info)]);
  const leave = pictures.watch(1);
  await settled();
  await asked[0].refuse("request_timeout");
  await vi.advanceTimersByTimeAsync(2 * roomRequestTimeout);
  expect(seqs()).toEqual([1, 1]);
  await asked[1].refuse("request_timeout");
  leave();
  await vi.advanceTimersByTimeAsync(2 * roomRequestTimeout);
  expect(seqs()).toEqual([1, 1]);
  pictures.watch(2);
  await settled();
  await asked[2].refuse("disconnected");
  await vi.advanceTimersByTimeAsync(2 * roomRequestTimeout);
  expect(seqs()).toEqual([1, 1, 2]);
  pictures.load();
  expect(seqs()).toEqual([1, 1, 2, 2]);
  pictures.close();
  expect(asked[3].signal.aborted).toBe(true);
  await asked[3].answer([message(2, image())]);
  expect(pictures.get(2)).toBeUndefined();
});

test("a queued watch cannot start a read after its owner closes", async () => {
  const { pictures, seqs } = room([message(1, info)]);
  const leave = pictures.watch(1);
  pictures.close();
  await settled();
  expect(seqs()).toEqual([]);
  leave();
});

test("the page's rooms share one bound, and pictures on screen are kept", () => {
  const large = "A".repeat(512 * 1024), fits = 32, page = new HeldPictures(), first = room([], page).pictures, second = room([], page).pictures;
  const held = (pictures: RoomPictures) => Array.from({ length: fits + 2 }, (_, index) => index + 1).filter(seq => pictures.get(seq));
  for (let seq = 1; seq <= fits; seq++) first.take(message(seq, image(large)));
  expect(held(first)).toHaveLength(fits);
  first.watch(1);
  first.watch(2)();
  // Another room's pictures take the place of those least recently needed.
  for (let seq = 1; seq <= fits - 2; seq++) second.take(message(seq, image(large)));
  expect(held(first)).toEqual([1, 2]);
  second.take(message(fits - 1, image(large)));
  expect(held(first)).toEqual([1]);
  expect(held(second)).toHaveLength(fits - 1);
  // A room that ends gives its share back.
  second.close();
  const leave = Array.from({ length: fits + 2 }, (_, index) => first.watch(index + 1));
  for (let seq = 2; seq <= fits + 2; seq++) first.take(message(seq, image(large)));
  expect(held(first)).toHaveLength(fits + 2);
  // Those on screen may exceed the bound, and leaving it brings the page back within.
  leave.forEach(end => end());
  expect(held(first)).toHaveLength(fits);
});
