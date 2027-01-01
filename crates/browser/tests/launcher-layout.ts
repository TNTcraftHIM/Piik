import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "../../../src/client/styles.css";
import { LauncherDesignPreview } from "../../../src/client/pages/LauncherDesignPreview";
import { applyWindowCopy, ensureCurrentLocale, say } from "../../../src/client/ui/copy";

export async function checkLauncherLayout() {
  applyWindowCopy("zh");
  await ensureCurrentLocale();
  const host = document.createElement("div");
  host.id = "root";
  document.body.append(host);
  const root = createRoot(host);
  const settle = async () => {
    await document.fonts.ready;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  };
  const fits = (box: Element, child: Element) => {
    const outer = box.getBoundingClientRect(), inner = child.getBoundingClientRect();
    if (!inner.width || !inner.height || inner.left < outer.left - .5 || inner.right > outer.right + .5 ||
      inner.top < outer.top - .5 || inner.bottom > outer.bottom + .5 || child.scrollWidth > child.clientWidth + 1) {
      throw new Error(`Launcher at ${innerWidth}×${innerHeight}: ${child.tagName} outside ${box.className}`);
    }
  };
  const original = location.href;
  try {
    flushSync(() => root.render(createElement(LauncherDesignPreview)));
    await settle();
    if (innerWidth !== 320 || document.documentElement.scrollWidth > innerWidth) throw new Error("Expected a 320px launcher without horizontal overflow");
    const start = host.querySelector(".lr-launcher-start > button")!;
    const caption = start.querySelector(".lr-cap")!;
    if (caption.textContent !== say("client.launcher.start")) throw new Error("Expected the launcher start action");
    fits(start, caption);
    const arrow = start.querySelector(":scope > .lr-glyph");
    if (arrow?.getClientRects().length) fits(start, arrow);

    // The preview renders a temporary address without starting a channel.
    history.replaceState(null, "", "?state=ready&address=published");
    flushSync(() => root.render(createElement(LauncherDesignPreview, { key: "running" })));
    await settle();
    const action = host.querySelector(".lr-launcher-start")!;
    const image = host.querySelector(".lr-launcher-figure")!;
    const positions = () => [action, image].map(item => item.getBoundingClientRect().top + scrollY);
    const before = positions();
    const stop = host.querySelector<HTMLButtonElement>(".lr-launcher-host-actions .c3-inline-confirm button")!;
    flushSync(() => stop.click());
    await settle();
    const panel = host.querySelector(".lr-launcher-host-actions .c3-inline-confirm-panel")!;
    fits(host.querySelector(".lr-launcher-hero")!, panel);
    if (panel.getBoundingClientRect().top < action.getBoundingClientRect().bottom ||
      positions().some((value, i) => Math.abs(value - before[i]) > .5)) throw new Error("Confirming a stop moved or covered the launcher");
    const buttons = panel.querySelectorAll("button");
    if (buttons.length !== 2) throw new Error("Expected both stop confirmation actions");
    fits(panel, panel.querySelector("p")!);
    for (const button of buttons) fits(panel, button);
    flushSync(() => buttons[0].click());
    await settle();
    if (document.activeElement !== host.querySelector(".lr-launcher-host-actions .c3-inline-confirm button")) {
      throw new Error("Cancelling did not restore focus to Stop");
    }
    // The address is immediately before Cancel in the tab order, with the invitation field after Confirm.
    const row = host.querySelector(".lr-launcher-address-request:has(.c3-inline-confirm)")!;
    const replace = row.querySelector<HTMLButtonElement>(".c3-inline-confirm button")!;
    flushSync(() => replace.click());
    await settle();
    const confirmation = row.querySelector(".c3-inline-confirm-panel")!;
    const link = row.querySelector<HTMLAnchorElement>("a")!;
    const field = host.querySelector<HTMLInputElement>(".lr-launcher-join input")!;
    const bounds = confirmation.getBoundingClientRect();
    if (link.getBoundingClientRect().bottom > bounds.top || field.getBoundingClientRect().top < bounds.bottom) {
      throw new Error("Replacing a public address covered another keyboard target");
    }
    for (const button of confirmation.querySelectorAll("button")) fits(confirmation, button);
    flushSync(() => confirmation.querySelector("button")!.click());
    await settle();
    if (document.activeElement !== row.querySelector(".c3-inline-confirm button")) {
      throw new Error("Cancelling did not restore focus to the address action");
    }

    return { width: innerWidth, height: innerHeight };
  } finally {
    root.unmount();
    host.remove();
    history.replaceState(null, "", original);
  }
}
