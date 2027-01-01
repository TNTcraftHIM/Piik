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
  for (const value of ["001234", " 001 234 ", "001-234", "００１２３４", "００１　２３４", "００１－２３４", "0０1-２34"]) {
    expect(normalizeRoomInviteCode(value)).toBe("001234");
  }
  for (const value of ["00123", "0012345", "00123A", "001--234", "0001-23"]) expect(normalizeRoomInviteCode(value)).toBeUndefined();
});

test("the code is shown on request, then the same button copies it without the spacing", async () => {
  const { root, container, dispatch } = mountReactDOM();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, { navigator: { clipboard: { writeText } } });
  Object.assign(document, { defaultView: window });
  const issueRoomCode = vi.fn().mockResolvedValue("001234");
  const render = (requirePassword: boolean) => act(async () => root.render(createElement(RoomInviteCode, {
    key: String(requirePassword), channel: { issueRoomCode, pending: new Set<string>() }, roomId: "room", requirePassword,
  })));
  const input = () => container.getElementsByTagName("input")[0];
  const button = () => container.getElementsByTagName("button")[0];
  try {
    await render(true);
    // Opening the card asks for nothing: the code waits behind the button that shows it.
    expect(issueRoomCode).not.toHaveBeenCalled();
    expect(input()).toMatchObject({ value: "" });
    expect(input().getAttribute("placeholder")).toBe("--- ---");
    expect(button().getAttribute("aria-label")).toBe("invite.room.showCode");
    await act(async () => dispatch("click", button()));
    expect(issueRoomCode).toHaveBeenCalledWith("room", true);
    expect(input()).toMatchObject({ value: "001 234" });
    expect(container.getElementsByTagName("label")[0].textContent).toBe("invite.room.passwordCode");
    expect(button().getAttribute("aria-label")).toBe("invite.room.copyCode");
    await act(async () => dispatch("click", button()));
    expect(writeText).toHaveBeenCalledWith("001234");
    // A room that stops asking for a password has another code, shown again on request.
    await render(false);
    expect(input()).toMatchObject({ value: "" });
    expect(container.getElementsByTagName("label")[0].textContent).toBe("invite.room.code");
    await act(async () => dispatch("click", button()));
    expect(issueRoomCode).toHaveBeenLastCalledWith("room", false);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
