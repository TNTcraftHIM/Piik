import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ChannelController } from "../src/client/channel/types";
import { OtherActivities } from "../src/client/pages/room-workspace/OtherActivities";
import type { RoomSources } from "../src/client/pages/room-workspace/use-room-sources";
import type { SourceActions } from "../src/client/pages/room-workspace/use-source-actions";
import { setCopy, t } from "../src/client/ui/copy";

it.each([true, false])("names the room and share once after losing a source (recovering: %s)", recovering => {
  setCopy({ lang: "en" });
  const roomId = "8f6f2d4e-55aa-4a7e-9c1b-0d3e2f6a9b10";
  // A new session recovers the room, so the current list has no row for it yet.
  const waiting = { kind: "waiting", recovering, id: "film", userId: "host", roomId, roomName: "Lounge", name: "Mika", title: "Evening film" };
  const html = renderToStaticMarkup(createElement(OtherActivities, {
    channel: { state: null, pending: new Set<string>(), ownedScreens: new Set<string>(), nativeShares: [] } as unknown as ChannelController,
    sources: { mine: [], otherScreens: [waiting], ownsWatch: () => false, confirmedWatches: [] } as unknown as RoomSources,
    actions: { sourceAction: { errors: new Map() }, pictureFailure: () => undefined } as unknown as SourceActions,
    roomId: "", titles: new Map(), nameOfRoom: id => id, onShowSource: () => {},
  }));
  expect(html).toContain(t("en", recovering ? "screen.waitingForShare" : "screen.namedShareEnded", { name: waiting.name, title: waiting.title }));
  expect(html.replace(/<[^>]*>/g, "").match(/Evening film/g)).toHaveLength(1);
  expect(html).toContain(`<span class="c3-activity-room">Lounge</span>`);
  expect(html).toContain(t("en", "channel.previewPage.returnToRoom", { value: "Lounge" }));
  expect(html).not.toContain(roomId);
});
