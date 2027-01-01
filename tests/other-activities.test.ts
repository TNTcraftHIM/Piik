import { DOMParser } from "@xmldom/xmldom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { shareTitles } from "../src/client/channel/presentation";
import type { ChannelUserSummary } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { OtherActivities } from "../src/client/pages/room-workspace/OtherActivities";
import type { RoomSources } from "../src/client/pages/room-workspace/use-room-sources";
import type { SourceActions } from "../src/client/pages/room-workspace/use-source-actions";
import { say, setCopy, t } from "../src/client/ui/copy";

it.each(["room", "share", undefined])("names the room and share once after losing a source (awaiting: %s)", awaiting => {
  setCopy({ lang: "en" });
  const roomId = "8f6f2d4e-55aa-4a7e-9c1b-0d3e2f6a9b10";
  const waiting = { kind: "waiting", recovering: !!awaiting, roomAway: awaiting === "room", id: "film", userId: "host", roomId, name: "Mika", title: "Evening film" };
  const html = renderToStaticMarkup(createElement(OtherActivities, {
    channel: { state: null, pending: new Set<string>(), ownedScreens: new Set<string>(), nativeShares: [] } as unknown as ChannelController,
    sources: { mine: [], otherScreens: [waiting], ownsWatch: () => false, confirmedWatches: [] } as unknown as RoomSources,
    actions: { sourceAction: { errors: new Map() }, pictureFailure: () => undefined } as unknown as SourceActions,
    roomId: "", titles: new Map(), nameOfRoom: () => "Lounge", onShowSource: () => {},
  }));
  expect(html).toContain(t("en", awaiting === "room" ? "screen.waitingForRoom" : awaiting ? "screen.waitingForShare" : "screen.namedShareEnded",
    { name: waiting.name, title: waiting.title }));
  expect(html.replace(/<[^>]*>/g, "").match(/Evening film/g)).toHaveLength(1);
  expect(html).toContain(`<span class="c3-activity-room">Lounge</span>`);
  expect(html).toContain(t("en", "channel.previewPage.returnToRoom", { value: "Lounge" }));
  // The pair wraps together so neither action takes space from the room name.
  const page = new DOMParser().parseFromString(html, "text/html");
  const actions = page.getElementsByClassName("lr-notice-actions")[0];
  expect(Array.from(actions.getElementsByTagName("button"), button => button.hasAttribute("data-moves-away"))).toEqual([true, true]);
  expect(html).not.toContain(roomId);
});

it("says in another room that a share and a voice ended with their room, until the line is closed", () => {
  setCopy({ lang: "en" });
  const draw = (roomId: string) => renderToStaticMarkup(createElement(OtherActivities, {
    channel: { endedShareRooms: new Set(["first"]), endedVoiceRooms: new Set(["first"]) } as unknown as ChannelController,
    sources: { mine: [], otherScreens: [] } as unknown as RoomSources,
    actions: {} as SourceActions,
    roomId, titles: new Map(), nameOfRoom: () => "Lounge", onShowSource: () => {},
  }));
  const html = draw("second");
  expect(html).toContain(`${t("en", "room.offline.shareEnded")} ${t("en", "room.offline.voiceEnded")}`);
  expect(html).toContain(t("en", "channel.previewPage.returnToRoom", { value: "Lounge" }));
  expect(html).toContain(t("en", "notice.dismiss"));
  expect(draw("first")).toBe("");
});

it("offers a retained camera's stop only outside its sharing dock and published pictures", () => {
  setCopy({ lang: "en" });
  const camera = { kind: "screen", id: "new-camera", roomId: "first", userId: "self", source: { kind: "camera", name: null }, title: null } as const;
  const titles = shareTitles({ publications: [camera], watchActivities: [], users: [{ id: "self", name: "Ada" } as ChannelUserSummary] }, say);
  const draw = (dock: boolean, published: boolean) => renderToStaticMarkup(createElement(OtherActivities, {
    channel: { pending: new Set(), recoveringShares: [camera] } as unknown as ChannelController,
    sources: { mine: published ? [camera] : [], otherScreens: [] } as unknown as RoomSources,
    actions: {} as SourceActions,
    roomId: "first", titles, nameOfRoom: () => "Lounge", onShowSource: () => {},
    dockTargets: dock ? [{ kind: "screen", id: camera.id }] : undefined,
  }));
  const html = draw(false, false);
  expect(html).toContain(t("en", "channel.previewPage.stopSharingSource", { title: t("en", "screen.personCamera", { name: "Ada" }) }));
  expect(html.match(/<button /g)).toHaveLength(1);
  expect(draw(true, false)).toBe("");
  expect(draw(false, true)).toBe("");
});
