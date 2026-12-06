import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelRoomPreview } from "../src/client/pages/ChannelRoomPreview";
import { setCopy, say } from "../src/client/ui/copy";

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
    return real.ChannelRoomPage({ ...props, selected: "", channel: {
      ...channel, state: { ...channel.state!, voice: phase === "joined"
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
  if (layout === "minimal") expect(left).toContain('data-identity-only="true"');
});
