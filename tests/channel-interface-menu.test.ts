import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelInterfaceMenu } from "../src/client/channel/components/ChannelInterfaceControl";
import { say } from "../src/client/ui/copy";

test("both interface choices show their description and retain their short accessible name", () => {
  const html = renderToStaticMarkup(createElement(ChannelInterfaceMenu, {
    value: "minimal", narrow: false, fallbackFocus: () => null, onChange: vi.fn(),
  }));
  for (const layout of ["full", "minimal"] as const) {
    expect(html).toContain(`aria-label="${say(`channel.interfaceControl.${layout}`)}"`);
    expect(html).toContain(`>${say(`channel.interfaceControl.${layout}Description`)}<`);
  }
});
