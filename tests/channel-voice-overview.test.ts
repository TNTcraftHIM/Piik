import { act, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";
import { setCopy, say } from "../src/client/ui/copy";

const select = vi.fn(), enterRoomCode = vi.fn<(code: string) => Promise<string>>();
let phase: "recovering" | "joined" | "left" = "recovering";
vi.mock("../src/client/channel/bootstrap", () => ({}));
vi.mock("../src/client/components/living/Header", async importOriginal => ({
  ...await importOriginal<typeof import("../src/client/components/living/Header")>(), HeaderControls: () => null,
}));
// DOM adoption is separate from the page's decision to supply its persistent voice slot.
vi.mock("../src/client/channel/components/ChannelRoomTool", () => ({
  ChannelRoomTool: ({ voice }: { voice: React.ReactNode }) => voice,
}));
vi.mock("../src/client/pages/ChannelPage", async importOriginal => {
  const real = await importOriginal<typeof import("../src/client/pages/ChannelPage")>();
  return { ...real, ChannelRoomPage(props: Parameters<typeof real.ChannelRoomPage>[0]) {
    const { channel } = props;
    const [joining, setJoining] = useState(false);
    return createElement(real.ChannelRoomPage, { ...props, selected: "", onSelect: select, channel: {
      ...channel, pending: joining ? new Set(["enter-room-code"]) : channel.pending,
      enterRoomCode: code => {
        setJoining(true);
        return enterRoomCode(code).finally(() => setJoining(false));
      },
      state: { ...channel.state!, channel: { ...channel.state!.channel, roomInviteCodes: true }, voice: phase === "joined"
        ? [{ roomId: "friday", sessionId: channel.sessionId!, muted: false, deafened: false }] : [] },
      pendingVoiceReadmission: () => phase === "recovering" ? ["friday"] : [],
    } });
  } };
});

afterEach(() => vi.unstubAllGlobals());

test.each(["full", "minimal"])("the %s overview retains voice recovery until re-admission or leave", layout => {
  vi.stubGlobal("location", new URL(`https://room.test/?screens=0&layout=${layout}`));
  setCopy({ lang: "en" });
  const render = () => renderToStaticMarkup(createElement(ChannelRoomPreview));
  phase = "recovering";
  const recovering = render();
  expect(recovering).toContain(say("channel.voiceDock.voiceConnecting"));
  expect(recovering).toContain(`aria-label="${say("voice.leave")}"`);
  expect(recovering).not.toContain('data-identity-only="true"');
  phase = "joined";
  const joined = render();
  expect(joined).toContain(`aria-label="${say("voice.leave")}"`);
  expect(joined).not.toContain(say("channel.voiceDock.voiceConnecting"));
  phase = "left";
  const left = render();
  expect(left).not.toContain(`aria-label="${say("voice.leave")}"`);
  // The chosen layout frames rooms; the overview keeps the same frame in either.
  expect(left).not.toContain("data-minimal");
});

test("Full keeps an offline last room only while the member can still read it", () => {
  phase = "left";
  setCopy({ lang: "en" });
  const stored = JSON.stringify({ lastRoomByIdentity: { [JSON.stringify(["sample", "sample-ada"])]: "friday" } });
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => key === "piik:room-preferences:v1" ? stored : null } });
  const render = (extra: string) => {
    vi.stubGlobal("location", new URL(`https://room.test/?layout=full&host-offline${extra}`));
    return renderToStaticMarkup(createElement(ChannelRoomPreview));
  };
  expect(render("")).toContain(say("channel.previewPage.lastRoom"));
  expect(render("&offline-locked")).not.toContain(say("channel.previewPage.lastRoom"));
});

test.each(["full", "minimal"])("switching from %s while joining by code still opens the room", async layout => {
  vi.stubGlobal("location", new URL(`https://room.test/?screens=0&layout=${layout}`));
  phase = "left";
  select.mockClear();
  enterRoomCode.mockClear();
  let accept!: (id: string) => void;
  enterRoomCode.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  // React detects text-input support when the DOM client first loads.
  const page = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", { document: page });
  const { mountReactDOM } = await import("./fixtures/react-dom");
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(document, { hasFocus: () => false });
  Object.assign(window, { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("history", { state: null });
  try {
    await act(() => root.render(createElement(ChannelRoomPreview)));
    await act(() => dispatch("click", document.getElementById("c3-join-room")));
    const field = document.getElementById("c3-room-link-input")!;
    await act(() => dispatch("change", Object.assign(field, { type: "text", value: "001234" })));
    await act(() => dispatch("submit", field.parentNode));
    expect(enterRoomCode).toHaveBeenCalledWith("001234");
    expect(field.hasAttribute("disabled")).toBe(true);
    const other = Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-labelledby")?.endsWith(layout === "full" ? "-minimal" : "-full"))!;
    await act(() => dispatch("click", other));
    expect(other.getAttribute("aria-pressed")).toBe("true");
    expect(select).not.toHaveBeenCalled();
    await act(async () => { accept("friday"); });
    expect(select).toHaveBeenCalledWith("friday");
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); }
});
