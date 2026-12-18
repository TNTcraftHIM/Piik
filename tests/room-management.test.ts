import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { type RoomManagement, useRoomManagement } from "../src/client/pages/room-workspace/use-room-management";
import { mountReactDOM } from "./fixtures/react-dom";

afterEach(() => { vi.unstubAllGlobals(); });

const lounge = { id: "lounge", name: "Lounge", can: ["read"] } as unknown as ChannelRoom;

function Host({ channel, session, rooms, selectRoom, report }: {
  channel: ChannelController; session: string; rooms: ChannelRoom[]; selectRoom(id: string): void; report(value: RoomManagement): void;
}) {
  report(useRoomManagement(channel, {
    session, rooms, removableRooms: [], room: rooms.find(room => room.id === lounge.id), selected: lounge.id, selectRoom,
  }));
  return null;
}

it.each([
  ["comes back", [lounge], false],
  ["stays missing", [], true],
] as const)("keeps the room on screen while a new session recovers it, then follows its row when it %s", async (_, rows, leaves) => {
  const { root } = mountReactDOM();
  const selectRoom = vi.fn();
  let management: RoomManagement | undefined;
  const render = (session: string, rooms: readonly ChannelRoom[], recoveringRooms?: ReadonlyMap<string, string>) => act(() => {
    root.render(createElement(Host, {
      channel: {
        state: { channel: { id: "site", ownerId: "owner", roomCreationPolicy: "owner_only", can: [] } },
        self: { id: "member" }, connection: "connected", pending: new Set<string>(), recoveringRooms,
      } as unknown as ChannelController,
      session, rooms: [...rooms], selectRoom, report: value => { management = value; },
    }));
  });
  try {
    await render("first", [lounge]);
    // The new session is welcomed before the host projects the private room again.
    await render("second", [], new Map([[lounge.id, lounge.name]]));
    expect(selectRoom).not.toHaveBeenCalled();
    expect(management?.closedOutcome).toBeUndefined();
    await render("second", rows);
    // A room still missing once recovery ends has stopped existing for this person.
    expect(selectRoom.mock.calls).toEqual(leaves ? [[""]] : []);
    expect(management?.closedOutcome).toEqual(leaves ? { target: lounge.name, code: "room_unavailable" } : undefined);
  } finally {
    await act(() => root.unmount());
  }
});
