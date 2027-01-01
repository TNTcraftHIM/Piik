import { expect, it, vi } from "vitest";
import { androidFullscreenOrientation } from "../src/client/native/fullscreen";

const port = () => ({ close: vi.fn(), postMessage: vi.fn() });

function fixture() {
  const document = Object.assign(new EventTarget(), { fullscreenElement: null as object | null });
  const view = Object.assign(new EventTarget(), { document });
  const orient = androidFullscreenOrientation(view as unknown as Window);
  function offer(ports: ReturnType<typeof port>[], overrides: { data?: string; source?: object; isTrusted?: boolean } = {}) {
    const event = Object.assign(new Event("message"), {
      data: overrides.data ?? "piik-fullscreen-orientation", source: overrides.source ?? null, ports,
    });
    // Only the fixture supplies the browser-owned trust flag.
    Object.defineProperty(event, "isTrusted", { value: overrides.isTrusted ?? true });
    view.dispatchEvent(event);
  }
  return { view, document, orient, offer };
}

it("keeps an early Android port through fullscreen entry and clears withdrawn requests", () => {
  const { document, orient, offer } = fixture();
  const first = port(), next = port();
  offer([first]);
  document.fullscreenElement = {};
  document.dispatchEvent(new Event("fullscreenchange"));
  expect(first.postMessage).not.toHaveBeenCalled();
  orient("portrait");
  orient(undefined);
  expect(first.postMessage.mock.calls).toEqual([["portrait"]]);
  offer([next]);
  expect(first.close).toHaveBeenCalledOnce();
  expect(next.postMessage).not.toHaveBeenCalled();
});

it("replays only the latest orientation to each replacement port", () => {
  const { orient, offer } = fixture();
  const first = port(), next = port();
  orient("portrait");
  orient("landscape");
  offer([first]);
  offer([next]);
  orient("portrait");
  expect(first.close).toHaveBeenCalledOnce();
  expect(first.postMessage.mock.calls).toEqual([["landscape"]]);
  expect(next.postMessage.mock.calls).toEqual([["landscape"], ["portrait"]]);
});

it.each(["fullscreenchange", "pagehide"])("releases both the port and pending orientation on %s", type => {
  const { view, document, orient, offer } = fixture();
  const first = port(), next = port();
  const release = () => (type === "pagehide" ? view : document).dispatchEvent(new Event(type));
  offer([first]);
  orient("landscape");
  release();
  orient("portrait");
  release();
  expect(first.close).toHaveBeenCalledOnce();
  expect(first.postMessage.mock.calls).toEqual([["landscape"]]);
  offer([next]);
  expect(next.postMessage).not.toHaveBeenCalled();
  orient("landscape");
  expect(next.postMessage.mock.calls).toEqual([["landscape"]]);
});

it("ignores iframe messages, synthetic events and malformed offers without replacing the Android port", () => {
  const { orient, offer } = fixture();
  const active = port(), other = port();
  offer([active]);
  orient("landscape");
  offer([other], { source: new EventTarget() }); // A browser-delivered iframe message is trusted too.
  offer([other], { isTrusted: false });
  offer([other], { data: "unrelated" });
  offer([]);
  offer([other, port()]);
  orient("portrait");
  expect(active.close).not.toHaveBeenCalled();
  expect(active.postMessage.mock.calls).toEqual([["landscape"], ["portrait"]]);
  expect(other.postMessage).not.toHaveBeenCalled();
  expect(other.close).not.toHaveBeenCalled();
});
