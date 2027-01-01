import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type {} from "../../../src/client/ui/native-window";
import { Tooltip } from "../../../src/client/components/living/Tooltip";
import { PlaybackWindowControls } from "../../../src/client/components/living/PlaybackWindowControls";

export async function checkPlaybackWindowControls() {
  await checkPlaybackNotice();
  for (const watching of [false, true]) await checkBar(watching);
}

async function checkBar(watching: boolean) {
  const player = document.createElement("div");
  player.style.width = "160px";
  player.innerHTML = `<style>
    #window-check { position: static; width: 160px; }
    #window-check, #window-check .lr-playback-window { display: flex; gap: 0; padding: 0; --mini-controls-inset: 0px; }
    #window-check button { box-sizing: border-box; width: 40px; min-width: 40px; padding: 0; }
  </style><div id="window-check" class="c3-mini-controls"></div>`;
  document.body.append(player);
  const bar = player.querySelector<HTMLElement>("#window-check")!;
  const actions = watching ? document.createElement("div") : bar;
  if (watching) {
    actions.className = "c3-watch-actions";
    actions.style.display = "flex";
    bar.append(actions);
  }
  const local = document.createElement("span");
  if (watching) local.className = "c3-watch-local";
  actions.append(local);
  const root = createRoot(local);
  try {
    flushSync(() => root.render(createElement(PlaybackWindowControls, {
      picture: { supported: true, active: false, failed: false, toggle: async () => {} },
      canPlay: true, theaterMode: false, onToggleTheater() {},
      fullscreen: { supported: true, ready: true, active: false }, toggleFullscreen() {},
    })));
    const buttons = () => [...bar.querySelectorAll<HTMLButtonElement>(".lr-playback-window button")].filter(button => button.offsetWidth);
    const expectSlots = async (count: number) => {
      for (let frame = 0; frame < 8; frame++) {
        await new Promise(requestAnimationFrame);
        if (buttons().length === count) return;
      }
      throw new Error(`Expected ${count} window controls, got ${buttons().length}`);
    };
    await expectSlots(3);
    await new Promise(requestAnimationFrame);
    const fullscreen = buttons()[2];
    fullscreen.focus();
    const tools = document.createElement("span");
    tools.className = watching ? "c3-watch-resync" : "lr-remote-controls";
    tools.style.display = "flex";
    tools.append(document.createElement("button"), document.createElement("button"));
    actions.prepend(tools);
    await expectSlots(2);
    if (document.activeElement !== fullscreen) throw new Error("Lost the visible fullscreen button");
    tools.append(document.createElement("button"));
    await expectSlots(1);
    if (document.activeElement !== buttons()[0]) throw new Error("Focus did not follow fullscreen into the window menu");
    tools.remove();
    await expectSlots(3);
    if (!buttons().some(button => button === document.activeElement)) throw new Error("Focus left the expanded controls");
  } finally { root.unmount(); player.remove(); }
}

async function checkPlaybackNotice() {
  const bar = document.createElement("div");
  bar.dataset.tooltipControls = "playback";
  bar.style.cssText = "position:fixed;inset:auto 0 0;text-align:center";
  const host = document.createElement("span");
  bar.append(host);
  document.body.append(bar);
  const root = createRoot(host);
  try {
    flushSync(() => root.render(createElement(Tooltip, {
      text: "Remote keyboard", autoOpen: true, children: createElement("button", null, "ABC"),
    })));
    const tip = host.querySelector<HTMLElement>('[role="tooltip"]')!;
    tip.style.margin = "0";
    const notice = document.createElement("span");
    notice.className = "lr-notice";
    notice.style.cssText = "position:absolute;inset:auto 0 100%;height:48px";
    const check = async (edge: HTMLElement) => {
      for (let frame = 0; frame < 8; frame++) {
        await new Promise(requestAnimationFrame);
        const bounds = tip.getBoundingClientRect();
        if (bounds.height && bounds.bottom <= edge.getBoundingClientRect().top) return;
      }
      throw new Error("The open hint must clear the playback bar and its notice");
    };
    await check(bar);
    bar.prepend(notice);
    await check(notice);
    notice.style.height = "80px";
    await check(notice);
  } finally { root.unmount(); bar.remove(); }
}
