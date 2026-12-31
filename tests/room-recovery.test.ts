import { afterEach, expect, test, vi } from "vitest";
import { RECOVERY_MS } from "../src/shared/core-limits";
import { RoomRecovery } from "../src/client/channel/room-recovery";
import { roomOffline, type ChannelRoom, type ChannelSnapshot } from "../src/client/channel/protocol";
import type { ChannelView } from "../src/client/channel/types";
import { BRIEF_LOSS_MS } from "../src/client/ui/long-wait";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function recoveryClock() {
  vi.useFakeTimers();
  const view = { connection: "connected" } as ChannelView;
  const lineage = crypto.randomUUID();
  const pending = new Map<string, number | undefined>(), files: string[] = [], expired: string[] = [];
  const recovery = new RoomRecovery({
    view: () => view, snapshot: () => undefined, socket: () => null, subscribe: () => () => {},
    patch: patch => Object.assign(view, patch),
    expired: ids => { expired.push(...ids); return null; },
    downloads: () => ({
      advanceRecovery(now, answered) {
        let earliest = Infinity;
        for (const [id, original] of pending) {
          const due = original ?? answered?.get(id);
          if (due === undefined) continue;
          if (due <= now) { pending.delete(id); files.push(id); }
          else { pending.set(id, due); earliest = Math.min(earliest, due); }
        }
        return earliest;
      },
    }),
  });
  let previous: Map<string, ChannelRoom> | undefined;
  const show = (a: string, b = "original", suspend?: string) => {
    const rooms = new Map<string, ChannelRoom>();
    for (const [id, binding] of [["a", a], ["b", b]]) {
      if (binding === "removed") continue;
      const unanswered = binding === "summary";
      rooms.set(id, { id, name: id, creatorId: "owner", available: !!binding, can: ["read"], unanswered,
        historyLineage: binding && !unanswered ? lineage : undefined,
        delivery: binding ? { hostSessionId: "host", bindingId: unanswered ? "next" : binding } : undefined } as ChannelRoom);
    }
    const result = recovery.update(rooms, previous, "viewer");
    previous = rooms;
    view.recoveringRooms = result.recoveringRooms;
    // The attachment owner processes the plan between update and trackDownloads.
    if (suspend && !pending.has(suspend)) pending.set(suspend, undefined);
    recovery.trackDownloads(result.answered);
    return result;
  };
  show("original");
  return { recovery, show, pending, files, expired };
}

test("an answered room keeps its original download deadline independently of the next room", () => {
  const { recovery, show, files, expired } = recoveryClock();
  show("", "original", "a");
  vi.advanceTimersByTime(100);
  show("summary", "");
  vi.advanceTimersByTime(100);
  show("summary", "");
  expect(recovery.waiting("a")).toBe(true);
  show("next", "");
  expect(recovery.waiting("a")).toBe(false);
  expect(recovery.waiting("b")).toBe(true);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(RECOVERY_MS - 201);
  expect(files).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(files).toEqual(["a"]);
  expect(expired).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(expired).toEqual(["b"]);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["plan", "cancel", "removed", "release"])("the old deadline leaves a settled download alone (%s)", outcome => {
  const { show, pending, recovery, files, expired } = recoveryClock();
  show("", "original", "a");
  if (outcome === "plan") pending.delete("a"); // The first reply already carries the plan.
  show("next");
  if (outcome === "release") recovery.release();
  if (outcome === "cancel" || outcome === "removed") {
    pending.delete("a");
    show(outcome === "removed" ? "removed" : "next");
  }
  vi.advanceTimersByTime(RECOVERY_MS);
  expect(vi.getTimerCount()).toBe(0);
  expect(files).toEqual([]);
  expect(expired).toEqual([]);
});

test("a late background timer cannot let a new plan revive an expired wait", () => {
  const { show, files, expired } = recoveryClock();
  show("", "original", "a");
  show("next");
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + RECOVERY_MS + 1);
  expect(show("next").retired.size).toBe(0);
  expect(files).toEqual(["a"]);
  expect(expired).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test.each([false, true])("a second rebind keeps only a continuous file wait (cancelled: %s)", cancelled => {
  const { show, pending, files, expired } = recoveryClock();
  show("", "original", "a");
  show("next");
  vi.advanceTimersByTime(100);
  if (cancelled) pending.delete("a"); // The last consumer cancels between authority snapshots.
  show("third", "original", "a"); // After cancellation a different transfer loses its plan.
  vi.advanceTimersByTime(RECOVERY_MS - 100);
  expect(files).toEqual(cancelled ? [] : ["a"]);
  vi.advanceTimersByTime(100);
  expect(files).toEqual(["a"]);
  expect(expired).toEqual([]);
});

test("simultaneous admissions use the current authority list and release their subscriptions", async () => {
  vi.useFakeTimers();
  const ready = Array.from({ length: 40 }, (_, i) => ({ id: String(i), name: "room", creatorId: "owner",
    can: ["read"], available: true, historyLineage: String(i), delivery: { hostSessionId: "host", bindingId: String(i) } } as ChannelRoom));
  let rows = ready;
  const listeners = new Set<() => void>();
  const recovery = new RoomRecovery({
    view: () => ({ connection: "connected" } as ChannelView),
    snapshot: () => ({ channel: { rooms: rows } } as NonNullable<ChannelView["state"]>),
    socket: () => null, subscribe: f => { listeners.add(f); return () => { listeners.delete(f); }; },
    patch: () => {}, expired: () => null, downloads: () => ({ advanceRecovery: () => Infinity }),
  });
  const index = () => new Map(rows.map(row => [row.id, row]));
  const prior = index();
  recovery.update(prior, undefined, "me");
  rows = ready.map(row => ({ ...row, available: false, can: [], delivery: undefined }));
  const away = index();
  recovery.update(away, prior, "me");
  const start = vi.fn(async () => {});
  const waits = ready.map(row => recovery.admit(row.id, new AbortController().signal, start));
  expect(listeners.size).toBe(ready.length);
  rows = ready.map(row => ({ ...row }));
  const scan = vi.spyOn(rows, "find");
  recovery.update(index(), away, "me");
  for (const notify of listeners) notify();
  await Promise.all(waits);
  expect(listeners.size).toBe(0);
  expect(start).toHaveBeenCalledTimes(ready.length);
  expect(scan).not.toHaveBeenCalled();
  // A later snapshot without read access cannot fall back to this index or a displayed row.
  rows = ready.map(row => ({ ...row, can: [] }));
  await expect(recovery.admit("0", new AbortController().signal, start)).rejects.toThrow("room_unavailable");
  expect(start).toHaveBeenCalledTimes(ready.length);
  recovery.release();
});

test.each([
  ["writer returns", "", undefined], ["writer hosts it anew", "summary", undefined], ["channel gives the writer up", "", "expired"],
])("a room keeps its people through a brief loss (%s)", (_, lost, reason) => {
  vi.useFakeTimers();
  const people = ["friend", "viewer"], lineage = crypto.randomUUID();
  const row = (binding: string, offlineReason?: string) => ({ id: "a", name: "a", creatorId: "owner", can: ["read"], fileActivity: [],
    available: !!binding, unanswered: binding === "summary" || undefined, offlineReason,
    historyLineage: binding === "original" ? lineage : undefined, participantSessionIds: binding === "original" ? people : [],
    delivery: { hostSessionId: "host", bindingId: binding === "summary" ? "next" : "original" } } as unknown as ChannelRoom);
  let rows = [row("original")], shown: ChannelRoom[] = rows, painted = 0;
  const recovery = new RoomRecovery({
    view: () => ({ connection: "connected" }) as ChannelView, snapshot: () => undefined, socket: () => null, subscribe: () => () => {},
    downloads: () => ({ advanceRecovery: () => Infinity }),
    expired: () => { shown = recovery.project(rows, shown); return null; },
    patch: () => { painted += 1; },
  });
  const show = (next: ChannelRoom) => {
    const previous = new Map(rows.map(room => [room.id, room]));
    rows = [next];
    recovery.update(new Map([["a", next]]), previous, "viewer");
    shown = recovery.project(rows, shown);
    return shown[0];
  };
  show(row("original"));
  const left = show(row(lost, lost ? undefined : "disconnected"));
  // Nothing can be sent there, though the room still looks as it did.
  expect([left.available, roomOffline(left), left.participantSessionIds]).toEqual([!!lost, false, people]);
  vi.advanceTimersByTime(BRIEF_LOSS_MS - 1);
  expect(show(row(lost, lost ? undefined : "disconnected")).participantSessionIds).toEqual(people);
  if (reason) {
    expect(roomOffline(show(row("", reason)))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    return;
  }
  expect(painted).toBe(0);
  vi.advanceTimersByTime(1);
  // The loss lasted, so the room looks as the channel describes it and stays that way.
  expect(painted).toBe(1);
  expect([roomOffline(shown[0]), shown[0].participantSessionIds]).toEqual([!lost, []]);
  expect(show(row(lost, lost ? undefined : "disconnected")).returning).toBeUndefined();
  const back = show(row("original"));
  expect([back.available, back.participantSessionIds]).toEqual([true, people]);
  // Each loss starts its own wait. A new writer first lists only the people whose pages reached it.
  expect(show(row("", "stopped")).returning).toBe(true);
  const listed = show({ ...row("original"), participantSessionIds: ["viewer", "late"] });
  expect([listed.available, listed.participantSessionIds]).toEqual([true, [...people, "late"]]);
  vi.advanceTimersByTime(BRIEF_LOSS_MS);
  expect(shown[0].participantSessionIds).toEqual(["viewer", "late"]);
  recovery.release();
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["missing", "unanswered", "offline"])("a retained %s row stops looking connected before recovery expires", state => {
  const { recovery } = recoveryClock();
  const room = { id: "room", can: ["read"], available: true, historyLineage: "copy", creatorId: "owner",
    participantSessionIds: ["friend"], delivery: { bindingId: "original", hostSessionId: "host" } } as ChannelRoom;
  const rows = state === "missing" ? [] : [{ ...room, can: [], participantSessionIds: [], historyLineage: undefined,
    available: state === "unanswered", unanswered: state === "unanswered", delivery: undefined }];
  recovery.update(new Map([[room.id, room]]), undefined, "viewer");
  recovery.update(new Map(rows.map(row => [row.id, row])), undefined, "next", [room]);
  const shown = recovery.project(rows, [room]);
  expect(shown[0].returning).toBe(true);
  vi.advanceTimersByTime(BRIEF_LOSS_MS);
  expect(recovery.waiting(room.id)).toBe(true);
  const [offline] = recovery.project(rows, shown);
  expect(roomOffline(offline)).toBe(true);
  expect(offline.participantSessionIds).toEqual([]);
  vi.advanceTimersByTime(RECOVERY_MS - BRIEF_LOSS_MS);
  expect(recovery.waiting(room.id)).toBe(false);
});

test("the shares of a lost room stay until it lists them, their sharer leaves or the loss lasts", () => {
  vi.useFakeTimers();
  type Share = { id: string; roomId: string; sessionId: string; kind?: "voice"; predecessor?: { kind: "screen"; id: string }; returning?: true };
  const { recovery, show } = recoveryClock();
  const share = (id: string, sessionId: string, predecessor?: string): Share => ({ id, roomId: "a", sessionId,
    predecessor: predecessor ? { kind: "screen", id: predecessor } : undefined });
  const state = (available: boolean, sessions: string[], read = true) => ({ sessions: sessions.map(id => ({ id })), channel: { rooms: [
    { id: "a", can: read ? ["read"] : [], available, historyLineage: available ? "copy" : undefined }] } }) as unknown as ChannelSnapshot;
  const ids = (shares: readonly Share[]) => shares.map(({ id, returning }) => returning ? `${id}*` : id);
  const shown = [share("one", "friend"), share("two", "leaver"), share("mine", "viewer")];
  const project = (now: ChannelSnapshot, listed: Share[], from: readonly Share[]) => recovery.projectShares(now, listed, from, id => id === "mine");

  // A share that ends while its room is there is gone at once.
  expect(project(state(true, ["friend", "leaver"]), [], shown)).toEqual([]);
  show("");
  const lost = project(state(false, ["friend", "leaver"]), [], shown);
  expect(ids(lost)).toEqual(["one*", "two*", "mine*"]);
  expect(ids(project(state(false, ["friend"]), [], lost))).toEqual(["one*", "mine*"]);

  // The room is back. Whoever may no longer read it sees nothing of it.
  expect(project(state(true, ["friend", "leaver"], false), [], lost)).toEqual([]);
  expect(ids(project(state(true, ["friend", "leaver"]), [share("next", "friend", "one"), share("two", "leaver")], lost)))
    .toEqual(["next", "two", "mine*"]);

  // A voice names nothing it followed: whoever speaks in the room has one.
  const voice = (id: string, sessionId: string): Share => ({ ...share(id, sessionId), kind: "voice" });
  const call = [voice("voice", "friend"), voice("other", "leaver")];
  expect(ids(project(state(true, ["friend", "leaver"]), [voice("again", "friend")], project(state(false, ["friend", "leaver"]), [], call))))
    .toEqual(["again", "other*"]);

  vi.advanceTimersByTime(BRIEF_LOSS_MS);
  expect(ids(project(state(false, ["friend", "leaver"]), [], lost))).toEqual(["mine*"]);
});
