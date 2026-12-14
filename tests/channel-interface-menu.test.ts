import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelSiteSettings } from "../src/client/channel/components/ChannelSiteSettings";
import type { ChannelController } from "../src/client/channel/types";
import { say } from "../src/client/ui/copy";

const channel = { connection: "connected", pending: new Set(),
  state: { channel: { name: "Garden", icon: "couch", can: [] } } } as unknown as ChannelController;
const placeMenu = (brief: boolean) => renderToStaticMarkup(createElement(ChannelSiteSettings, {
  channel, brief, layout: "minimal", onLayoutChange: vi.fn(), onOverview: vi.fn(),
}));

test("the place menu offers both layouts with their description and short accessible name", () => {
  const html = placeMenu(false);
  for (const layout of ["full", "minimal"] as const) {
    expect(html).toContain(`aria-label="${say(`channel.interfaceControl.${layout}`)}"`);
    expect(html).toContain(`>${say(`channel.interfaceControl.${layout}Description`)}<`);
  }
  expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
});

test("a brief trigger leaves the channel's name to the menu", () => {
  expect(placeMenu(false)).not.toContain("c3-channel-menu-heading");
  const brief = placeMenu(true);
  expect(brief).toContain('class="c3-channel-menu-heading"');
  expect(brief).not.toContain('class="c3-site-name"');
  expect(brief).toContain('aria-label="Garden"');
});
