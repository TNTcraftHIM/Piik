import { afterEach, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChannelForwardingSettingsForm } from "../src/client/channel/components/ChannelForwardingSettings";
import type { ChannelController } from "../src/client/channel/types";
import { setCopy, t } from "../src/client/ui/copy";

afterEach(() => setCopy({ lang: "en" }));

function render(limit: number, linked = false, connected = false, appLimit?: number | null) {
  const channel = {
    self: { id: "self" }, sessionId: "page", forwardingLimit: limit, pending: new Set<string>(),
    state: { channel: { id: "site" }, linkedForwarding: linked ? { appSessionId: "app", limit: appLimit, limitSeq: 1 } : undefined },
    appConnected: connected,
    appForwarding: appLimit === undefined ? undefined : { sessionId: "app", relayOverride: appLimit, seq: 1 },
  } as unknown as ChannelController;
  return renderToStaticMarkup(createElement(ChannelForwardingSettingsForm, { channel }));
}

it.each(["zh", "zh-Hant", "en", "ja", "ko"] as const)("uses one recipient limit and shows its current value in %s", lang => {
  setCopy({ lang });
  const label = t(lang, "channel.forwarding.limit");
  const off = t(lang, "channel.forwarding.off");
  const automatic = t(lang, "channel.forwarding.auto");
  const reset = t(lang, "channel.forwarding.restoreAuto");
  const personal = render(-1, false, true, 3);
  expect(personal).toContain(`aria-label="${label}"`);
  expect(personal).toContain(`placeholder="${automatic}"`);
  expect(personal).toContain('name="browser-forwarding-limit"');
  expect(personal).not.toContain(reset);
  const linked = render(3, true, true, 0);
  expect(linked).toContain('name="app-forwarding-limit"');
  expect(linked).toContain(`aria-label="${label}"`);
  expect(linked).toContain(`>${off}</span>`);
  expect(linked).toContain(reset);
  expect(linked).not.toContain('name="browser-forwarding-limit"');
  expect(render(0)).toContain(`>${off}</span>`);
  expect(render(0, true, true, null)).toContain(`>${automatic}</span>`);
  expect(render(2)).toContain(t(lang, "channel.forwarding.maximum", { count: "2" }));
});

it("only explains how to set a limit when the shared value can be edited", () => {
  setCopy({ lang: "zh" });
  const disconnected = render(3, true, false, 2);
  const loading = render(3, true, true);
  expect(disconnected).toContain(t("zh", "room.relay.unavailable"));
  expect(disconnected).toContain(t("zh", "room.relay.connectApp"));
  expect(loading.split(t("zh", "common.loading"))).toHaveLength(2);
  for (const html of [disconnected, loading]) {
    expect(html).not.toContain(t("zh", "channel.forwarding.note"));
    expect(html).not.toContain("<input");
  }
});
