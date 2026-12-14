import { act, createElement } from "react";
import { expect, test, vi } from "vitest";
import { RoomInviteCode } from "../src/client/channel/components/RoomInviteCode";
import { normalizeRoomInviteCode } from "../src/client/channel/room-invite-code";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/ui/copy", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/ui/copy")>(),
  useCopy: () => ({ t: (key: string, vars?: { time?: string }) => vars?.time ?? key }),
}));

test("six digits keep leading zeros with either group separator", () => {
  for (const value of ["001234", " 001 234 ", "001-234"]) expect(normalizeRoomInviteCode(value)).toBe("001234");
  for (const value of ["00123", "0012345", "00123A", "001--234", "0001-23"]) expect(normalizeRoomInviteCode(value)).toBeUndefined();
});

test("only a click issues the code, copy omits spacing and expiry allows another request", async () => {
  vi.useFakeTimers();
  const { root, container, dispatch } = mountReactDOM();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, { navigator: { clipboard: { writeText } } });
  Object.assign(document, { defaultView: window });
  const issueRoomCode = vi.fn().mockResolvedValue({ code: "001234", validForMs: 61000 });
  const click = () => act(async () => dispatch("click", container.getElementsByTagName("button")[0]));
  try {
    await act(async () => root.render(createElement(RoomInviteCode, { channel: { issueRoomCode }, roomId: "room", requirePassword: true })));
    expect(issueRoomCode).not.toHaveBeenCalled();
    await click();
    expect(issueRoomCode).toHaveBeenCalledWith("room", true);
    expect(container.textContent).toContain("1:01");
    expect(container.getElementsByTagName("input")[0]).toMatchObject({ value: "001 234" });
    await click();
    expect(writeText).toHaveBeenCalledWith("001234");
    await act(async () => { await vi.advanceTimersByTimeAsync(61000); });
    expect(container.getElementsByTagName("input")).toHaveLength(0);
    expect(issueRoomCode).toHaveBeenCalledTimes(1);
    await click();
    expect(issueRoomCode).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
