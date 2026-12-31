import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useCopy } from "../../ui/copy";
import { Btn } from "./primitives";
import { useAnchoredPopover } from "./use-anchored-popover";
import type { usePictureInPicture } from "./use-picture-in-picture";

export function PlaybackWindowControls({ picture, canPlay, theaterMode, onToggleTheater, fullscreen, fullscreenFailed, toggleFullscreen, quiet, timelineControls }: {
  picture: Pick<ReturnType<typeof usePictureInPicture>, "active" | "supported" | "failed" | "toggle">;
  canPlay: boolean; quiet?: boolean; timelineControls?: RefObject<HTMLDivElement | null>;
  theaterMode: boolean; onToggleTheater(): void;
  fullscreen: { supported: boolean; ready: boolean; active: boolean };
  fullscreenFailed?: boolean; toggleFullscreen(): void;
}) {
  const { t } = useCopy();
  const group = useRef<HTMLSpanElement>(null);
  const [slots, setSlots] = useState(3);
  const focused = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const previous = focused.current;
    focused.current = null;
    if (previous && !previous.isConnected && previous.ownerDocument.activeElement === previous.ownerDocument.body) {
      group.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    }
  }, [slots]);
  const count = 1 + Number(!fullscreen.active) + Number(fullscreen.supported);
  // Measure against the player, not the shrinking bar. Reserve a readable clock and the visible volume control.
  useLayoutEffect(() => {
    const row = group.current;
    const bar = row?.closest<HTMLElement>(".c3-mini-controls");
    const player = bar?.parentElement;
    if (!row || !bar || !player) return;
    const measure = () => {
      const button = row.querySelector("button");
      if (!button?.offsetWidth) return;
      const style = getComputedStyle(bar);
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      const others = [...bar.querySelectorAll("button")].filter(item =>
        !row.contains(item) && !item.closest("[popover], .lr-notice") && item.offsetWidth);
      // A keyboard beside the picture leaves the bar the picture's column.
      const column = parseFloat(getComputedStyle(player).gridTemplateColumns) || player.clientWidth;
      const width = column - 2 * (parseFloat(style.paddingLeft) + parseFloat(style.getPropertyValue("--mini-controls-inset")));
      const reserved = others.reduce((sum, item) => sum + item.offsetWidth + gap, 0);
      const clock = bar.querySelector<HTMLElement>(".c3-watch-position");
      const volume = bar.querySelector<HTMLElement>(".c3-watch-inline-volume, .c3-mini-volume");
      const extra = (bar.querySelector<HTMLElement>(".c3-mini-space")?.offsetWidth ? 4 + gap : 0)
        + (clock ? Math.max(64, clock.querySelector<HTMLElement>(".c3-watch-status")?.offsetWidth ?? 0) + gap : 0)
        + (volume?.offsetWidth ? volume.offsetWidth + gap : 0);
      const active = row.ownerDocument.activeElement;
      focused.current = row.contains(active) ? active : null;
      setSlots(Math.max(1, Math.min(3, Math.floor((width - reserved - extra + gap) / (button.offsetWidth + gap)))));
    };
    const observer = new ResizeObserver(measure);
    // Remote controls and watch actions can arrive after the bar has reached its maximum width.
    const observe = () => {
      observer.disconnect();
      observer.observe(player);
      observer.observe(bar);
      for (const item of bar.querySelectorAll(".c3-watch-shared, .c3-watch-local, .c3-watch-resync, .lr-remote-controls, .lr-chat-overlay-toggle")) observer.observe(item);
      measure();
    };
    const changes = new MutationObserver(observe);
    changes.observe(bar.querySelector(".c3-watch-actions") ?? bar, { childList: true });
    observe();
    return () => { changes.disconnect(); observer.disconnect(); };
  }, [count, timelineControls]);
  const pipTitle = picture.failed ? "playback.pipFailed" : !picture.supported ? "playback.pipUnavailable"
    : picture.active ? "playback.exitPip" : !canPlay ? "playback.pipWaiting" : "playback.pip";
  const theaterTitle = theaterMode ? "viewer.theater.exit" : "viewer.theater";
  const fullscreenTitle = fullscreenFailed ? "playback.fullscreenFailed" : fullscreen.active ? "playback.exitFullscreen"
    : !fullscreen.ready ? "playback.fullscreenWaiting" : "playback.fullscreen";
  const compact = slots < count;
  const pictureButton = <Btn icon={picture.active ? "pipExit" : "pip"} title={pipTitle} quiet={quiet}
    hintTone={picture.failed ? "bad" : !picture.supported || (!picture.active && !canPlay) ? "warn" : undefined}
    textTooltip cap={compact ? picture.active ? "playback.exitPip" : "playback.pip" : undefined}
    pressed={picture.active} disabled={!picture.supported || (!picture.active && !canPlay)}
    onClick={() => { void picture.toggle(); }} />;
  const theaterButton = !fullscreen.active && <Btn icon={theaterMode ? "theaterExit" : "theater"} quiet={quiet}
    title={theaterTitle} cap={compact ? theaterTitle : undefined} textTooltip
    pressed={theaterMode} onClick={onToggleTheater} />;
  const fullscreenButton = fullscreen.supported && <Btn icon={fullscreen.active ? "contract" : "expand"} quiet={quiet}
    title={fullscreenTitle} cap={compact && slots === 1 ? fullscreen.active ? "playback.exitFullscreen" : "playback.fullscreen" : undefined}
    textTooltip hintTone={fullscreenFailed ? "bad" : !fullscreen.ready ? "warn" : undefined}
    disabled={!fullscreen.active && !fullscreen.ready} pressed={fullscreen.active} onClick={toggleFullscreen} />;
  return <span ref={group} className="lr-playback-window" role="group" aria-label={t("playback.windowControls")}>
    {compact ? <WindowActions timelineControls={timelineControls}>{theaterButton}{pictureButton}{slots === 1 && fullscreenButton}</WindowActions>
      : <>{pictureButton}{theaterButton}</>}
    {(!compact || slots > 1) && fullscreenButton}
  </span>;
}

function WindowActions({ children, timelineControls }: { children: ReactNode; timelineControls?: RefObject<HTMLDivElement | null> }) {
  const { t } = useCopy();
  const id = useId(), anchor = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const attach = useAnchoredPopover(timelineControls ?? anchor, panel, { side: "above", align: "end" });
  return <>
    <span ref={anchor} className="lr-playback-more"><Btn icon="more" quiet title="playback.windowControls" textTooltip
      popoverTarget={id} controls={id} hasPopup="dialog" expanded={open} /></span>
    <div ref={attach} id={id} popover="auto" role="dialog" aria-label={t("playback.windowControls")}
      className="lr-menu lr-window-actions" onToggle={event => {
        if (event.target !== event.currentTarget) return;
        setOpen(event.newState === "open");
        if (event.newState === "open") event.currentTarget.querySelector("button")?.focus();
      }} onClick={event => {
        if ((event.target as Element).closest("button:not([aria-disabled])")) event.currentTarget.hidePopover();
      }}>{children}</div>
  </>;
}
