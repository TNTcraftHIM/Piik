import { createContext, useEffect, useRef, useState, type RefObject } from "react";
import { PLAYER_CONTROLS_IDLE_MS } from "../../ui/control-timing";
import { keyboardFocus } from "../../ui/pointer-focus";

/** Something new to read beside the controls: they show again for it, and stay while `hold` asks the person to act. */
type ControlsAttention = { hold: boolean } | null;
export const PlaybackControlsAttention = createContext<((value: ControlsAttention) => void) | null>(null);

export function usePlaybackControlsVisibility(
  video: HTMLVideoElement | null,
  controlsRef: RefObject<HTMLDivElement | null>,
  keepVisible: boolean,
) {
  const [hidden, setHidden] = useState(false);
  const [attention, setAttention] = useState<ControlsAttention>(null);
  const pinned = keepVisible || attention?.hold === true;
  const pointerType = useRef("");

  useEffect(() => {
    const screen = video?.parentElement;
    const controls = controlsRef.current;
    if (!video || !screen || !controls) return;
    const surface = screen.closest<HTMLElement>("[data-playback-controls-scope]") ?? screen;
    const ownsControls = (target: EventTarget | null) => target instanceof Node && controls.contains(target);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let timer: number | undefined;
    let lastMove: { x: number; y: number } | undefined;
    let pressed = false;
    let hoveringControls = pointerType.current !== "touch" && controls.matches(":hover");

    const clearIdle = () => {
      window.clearTimeout(timer);
      timer = undefined;
    };
    // Other surfaces in the TV (such as remote input) own their keyboard focus; only playback's own keys show its controls.
    const owns = (target: EventTarget | null) => target === video ||
      ownsControls(target);
    const held = () => pinned || pressed || hoveringControls ||
      controls.querySelector(":popover-open:not([role='tooltip'])") !== null;
    const scheduleHide = () => {
      clearIdle();
      if (held()) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!held()) setHidden(true);
      }, PLAYER_CONTROLS_IDLE_MS);
    };
    const show = () => {
      setHidden(false);
      scheduleHide();
    };
    const release = () => {
      if (!pressed) return;
      pressed = false;
      show();
    };

    surface.addEventListener("pointermove", (event) => {
      // Remote input owns picture motion; its bezel pull reveals the controls.
      if (event.pointerType === "touch" || screen.contains(document.pointerLockElement) ||
        (event.target instanceof Element && event.target.closest(".lr-remote-input-surface"))) return;
      // Cursor/style changes can emit stationary moves (Video.js #1068).
      if (lastMove?.x === event.screenX && lastMove.y === event.screenY) return;
      lastMove = { x: event.screenX, y: event.screenY };
      show();
    }, options);
    surface.addEventListener("pointerleave", () => { lastMove = undefined; }, options);
    surface.addEventListener("pointerdown", (event) => {
      pointerType.current = event.pointerType;
      if (event.pointerType === "touch") hoveringControls = false;
      if (ownsControls(event.target)) {
        pressed = true;
        show();
      }
    }, options);
    // Popovers remain descendants in the top layer; moving between the bar and
    // its controls must not briefly start an idle timeout.
    controls.addEventListener("pointerover", (event) => {
      if (event.pointerType !== "touch" && !ownsControls(event.relatedTarget)) {
        hoveringControls = true;
        show();
      }
    }, options);
    controls.addEventListener("pointerout", (event) => {
      if (event.pointerType !== "touch" && !ownsControls(event.relatedTarget)) {
        hoveringControls = false;
        scheduleHide();
      }
    }, options);
    surface.addEventListener("click", (event) => {
      // Only the picture itself is a local reveal target. Remote input and
      // other tools retain their clicks; the play button owns playback.
      if (event.target === video && pointerType.current === "touch" && !held()) {
        setHidden((current) => !current);
        scheduleHide();
      }
    }, options);
    surface.addEventListener("focusin", event => {
      // Picture touch owns its click toggle; only keyboard focus reveals it here.
      if (owns(event.target) && (event.target !== video || video.matches(":focus-visible"))) show(); else scheduleHide();
    }, options);
    surface.addEventListener("focusout", scheduleHide, options);
    surface.addEventListener("keydown", event => {
      // Someone on the controls by keyboard sees them again at any key. Where a press left the focus, a key counts only
      // when that element takes it, so holding push-to-talk leaves an idle picture clear.
      if (owns(event.target) && (document.activeElement?.matches(keyboardFocus) || event.target instanceof HTMLInputElement
        || event.code === "Space" || event.code === "Enter")) show();
    }, options);
    // Popovers retain their DOM parent in the top layer. Their native toggle
    // event resumes idle hiding after a tooltip/long-press has finished.
    surface.addEventListener("toggle", show, { ...options, capture: true });
    document.addEventListener("pointerup", release, options);
    document.addEventListener("pointercancel", () => {
      pointerType.current = "";
      release();
    }, options);
    show();
    return () => {
      clearIdle();
      listeners.abort();
    };
  }, [video, controlsRef, pinned, attention]);

  return { hidden: pinned ? false : hidden, setAttention };
}
