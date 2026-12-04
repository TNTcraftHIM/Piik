import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";
import type { ChannelController } from "../src/client/channel/types";

let sequence: (channel: ChannelController) => ChannelController[];
vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/channel/components/ChannelRoomTool", () => ({ ChannelRoomTool: () => null }));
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

test.each(["capture first", "room first"] as const)("the Host keeps one rebound tile and retires only its preview (%s)", order => {
  vi.stubGlobal("location", new URL("https://room.test/?screens=1"));
  try {
    for (const end of [false, true]) {
      sequence = channel => {
        const base = channel.state!;
        const sample = base.publications.find(p => p.kind === "screen")!;
        const source = { ...sample, id: "before", sessionId: "app-before", userId: channel.self!.id };
        const other = { ...source, id: "separate-device", sessionId: "another-device" };
        const rebound = { ...source, id: "after", sessionId: "app-after" };
        const room = (publications: typeof source[]) => ({ ...base, publications,
          subscriptions: publications.map(p => p.id) });
        const frame = (state: typeof base, owned: string[]) => ({ ...channel, state,
          ownedScreens: new Set(owned), localScreens: new Set(owned), waitingWatchPages: new Set<string>() });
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
      const ids = Array.from(html.matchAll(/<article\b[^>]*\bdata-publication-id="([^"]+)"/g), m => m[1]);
      expect(ids.sort()).toEqual(end ? ["separate-device"] : ["after", "separate-device"]);
      const separateTile = html.match(/<article\b[^>]*\bdata-publication-id="separate-device"[^>]*>([\s\S]*?)<\/article>/);
      expect(separateTile?.[1]).toMatch(/\bclass="[^"]*\bc3-monitor-wait\b[^"]*"/);
    }
  } finally { vi.unstubAllGlobals(); }
});
