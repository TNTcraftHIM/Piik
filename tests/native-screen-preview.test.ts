import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";
import { RECOVERY_MS } from "../src/shared/core-limits";
import type { ChannelController } from "../src/client/channel/types";
import * as stage from "../src/client/channel/components/ChannelStage";
import * as rows from "../src/client/channel/components/ShareRow";
import * as actions from "../src/client/ui/use-settings-action";
import { followedPage } from "./fixtures/followed-page";

let sequence: (channel: ChannelController) => ChannelController[];
vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/channel/components/ChannelRoomTool", () => ({ ChannelRoomTool: () => null }));
vi.mock("../src/client/pages/room-workspace/MovingContent", () => ({ MovingContent: () => null }));
vi.mock("../src/client/components/living/Header", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/components/living/Header")>(), HeaderControls: () => null,
}));

// Feed ordered controller snapshots to the real room page. Render-phase updates
// keep its hooks alive across snapshots during this in-process React DOM render.
vi.mock("../src/client/pages/ChannelPage", async importOriginal => {
  const real = await importOriginal<typeof import("../src/client/pages/ChannelPage")>();
  return { ...real, ChannelRoomPage(props: Parameters<typeof real.ChannelRoomPage>[0]) {
    const [frames] = useState(() => sequence(props.channel));
    const [index, advance] = useState(0);
    if (index + 1 < frames.length) advance(index + 1);
    return real.ChannelRoomPage({ ...props, channel: frames[index] });
  } };
});

test("both OBS stop controls end the share before the room lists its first picture", async () => {
  vi.stubGlobal("location", new URL("https://room.test/?obs=waiting&layout=full"));
  const stopScreen = vi.fn(async () => {}), cancelExternalScreen = vi.fn(async () => {});
  sequence = channel => [{ ...channel, stopScreen, cancelExternalScreen }];
  // Static rendering has no mounted action lifetime. Exercise the callbacks given to both controls.
  vi.spyOn(actions, "useKeyedSettingsAction").mockReturnValue({
    errors: new Map(), clearError: vi.fn(), run: async (_key, work) => { await work(); },
  });
  const picture = vi.spyOn(stage, "ChannelStage");
  const row = vi.spyOn(rows, "ShareRow");
  try {
    renderToStaticMarkup(createElement(ChannelRoomPreview));
    const { sources, onStop } = picture.mock.calls.at(-1)![0];
    const input = sources.find(s => s.kind === "screen" && s.unpublished)!;
    const dock = row.mock.calls.find(([share]) => share.target.id === input.id)![0];
    onStop(input.id);
    await dock.stop!.run();
    expect(stopScreen.mock.calls).toEqual([[input.id], [input.id]]);
    expect(cancelExternalScreen).not.toHaveBeenCalled();
  } finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test.each(["capture first", "room first"] as const)("the Host keeps one rebound tile and retires only its preview (%s)", order => {
  vi.stubGlobal("location", new URL("https://room.test/?screens=1"));
  try {
    for (const end of [false, true]) {
      sequence = channel => {
        const { show } = followedPage();
        const base = channel.state!;
        const sample = base.publications.find(p => p.kind === "screen")!;
        const source = { ...sample, id: "before", sessionId: "app-before", userId: channel.self!.id };
        const other = { ...source, id: "separate-device", sessionId: "another-device" };
        const rebound = { ...source, id: "after", sessionId: "app-after" };
        const room = (publications: typeof source[]) => ({ ...base, publications,
          subscriptions: publications.map(p => p.id) });
        const frame = (state: typeof base, owned: string[]) => show({ ...channel, state,
          ownedScreens: new Set(owned), localScreens: new Set(["before", "after"]) });
        const first = room([source, other]), next = room([rebound]), stopped = room([]);
        const frames = [frame(first, ["before"])];
        if (order === "capture first") frames.push(frame(first, ["after"]));
        else frames.push(frame(next, ["before"]));
        frames.push(frame(next, ["after"]));
        if (end) {
          if (order === "capture first") frames.push(frame(next, []));
          else frames.push(frame(stopped, ["after"]));
          frames.push(frame(stopped, []));
        }
        return frames;
      };
      const html = renderToStaticMarkup(createElement(ChannelRoomPreview));
      const ids = Array.from(html.matchAll(/<article\b[^>]*\bdata-source-id="([^"]+)"/g), m => m[1]);
      expect(ids.sort()).toEqual(end ? ["separate-device"] : ["after", "separate-device"]);
      const separateTile = html.match(/<article\b[^>]*\bdata-source-id="separate-device"[^>]*>([\s\S]*?)<\/article>/);
      expect(separateTile?.[1]).toMatch(/\bclass="[^"]*\bc3-monitor-wait\b[^"]*"/);
    }
  } finally { vi.unstubAllGlobals(); }
});

test.each([["screen", "returns"], ["screen", "stays away"], ["watch", "returns"], ["watch", "stays away"], ["watch", "is refused"]] as const)(
  "the ended tile of a %s holds its place until its successor is watched (%s)", (kind, outcome) => {
    vi.stubGlobal("location", new URL("https://room.test/?screens=1"));
    try {
      sequence = channel => {
        const { show, following } = followedPage();
        const base = channel.state!, room = base.publications.find(p => p.kind === "screen")!;
        const source = { ...room, id: "before", sessionId: "first-session", userId: base.users.find(user => user.id !== channel.self!.id)!.id };
        const video = { id: source.id, roomId: source.roomId, userId: source.userId, sessionId: source.sessionId, viewers: [], source: { kind: "website" as const },
          playback: { timeline: "media" as const, position: 0, paused: true, rate: 1, anchorTime: 0 } };
        const share = kind === "screen" ? source : video;
        const next = { ...share, id: "after", sessionId: "next-session", predecessor: { kind, id: "before" } };
        const frame = (now: object[], watched: string[]) => show({ ...channel, ownedScreens: new Set<string>(), localScreens: new Set<string>(),
          state: { ...base, publications: kind === "screen" ? now : [], subscriptions: kind === "screen" ? watched : [],
            watchActivities: kind === "watch" ? now : [], watchSubscriptions: kind === "watch" ? watched.map(id => ({ id, mode: "peer" })) : [] } } as ChannelController);
        const frames = [frame([share], ["before"])];
        if (outcome === "stays away") {
          // Its room came back first: the page waited for the share, and then the wait ended.
          following.awaitRooms();
          frames.push(frame([], []));
          for (const now of [0, RECOVERY_MS]) following.sourceWait(frames[1].state!, now);
          return [...frames, frame([], [])];
        }
        frames.push(frame([], []), frame([next], []));
        if (outcome === "is refused") following.decline("after", source.roomId, true);
        return [...frames, frame([next], outcome === "returns" ? ["after"] : [])];
      };
      const tiles = [...renderToStaticMarkup(createElement(ChannelRoomPreview)).matchAll(/<article\b[^>]*\bdata-source-id="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)];
      expect(tiles.map(tile => tile[1])).toEqual([outcome === "returns" ? "after" : "before"]);
      expect(/(已结束|Ended|Share ended|has ended|no longer shared)/.test(tiles[0][2])).toBe(outcome !== "returns");
    } finally { vi.unstubAllGlobals(); }
  });
