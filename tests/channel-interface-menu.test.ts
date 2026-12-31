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

test.each([true, false])("the menu always names the channel when the trigger is brief=%s", brief => {
  const html = placeMenu(brief);
  expect(html.includes('class="c3-site-name"')).toBe(!brief);
  expect(html).toContain('aria-label="Garden"');
  const menu = html.slice(html.indexOf('role="menu"'));
  expect(menu.match(/class="c3-channel-menu-heading"/g)).toHaveLength(1);
  expect(menu.slice(0, menu.indexOf('role="menuitem"'))).toContain("<strong>Garden</strong>");
});
