import { act, createElement } from "react";
import { expect, test, vi } from "vitest";
import { RoomInviteCode } from "../src/client/channel/components/RoomInviteCode";
import { normalizeRoomInviteCode } from "../src/client/channel/room-invite-code";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/ui/copy", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/ui/copy")>(),
  useCopy: () => ({ t: (key: string) => key }),
}));

test("six digits keep leading zeros with either group separator", () => {
  for (const value of ["001234", " 001 234 ", "001-234"]) expect(normalizeRoomInviteCode(value)).toBe("001234");
  for (const value of ["00123", "0012345", "00123A", "001--234", "0001-23"]) expect(normalizeRoomInviteCode(value)).toBeUndefined();
});

test("the card reads the room's code when it opens and copy omits the spacing", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, { navigator: { clipboard: { writeText } } });
  Object.assign(document, { defaultView: window });
  const issueRoomCode = vi.fn().mockResolvedValue("001234");
  const render = (requirePassword: boolean) => act(async () =>
    root.render(createElement(RoomInviteCode, { channel: { issueRoomCode }, roomId: "room", requirePassword })));
  try {
    await render(true);
    expect(issueRoomCode).toHaveBeenCalledWith("room", true);
    expect(container.getElementsByTagName("input")[0]).toMatchObject({ value: "001 234" });
    expect(container.getElementsByTagName("label")[0].textContent).toBe("invite.room.passwordCode");
    await act(async () => dispatch("click", container.getElementsByTagName("button")[0]));
    expect(writeText).toHaveBeenCalledWith("001234");
    await render(false);
    expect(issueRoomCode).toHaveBeenLastCalledWith("room", false);
    expect(container.getElementsByTagName("label")[0].textContent).toBe("invite.room.code");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
