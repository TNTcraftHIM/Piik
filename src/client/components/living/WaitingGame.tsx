import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useSizeObserver } from "../../lib/use-element-size";
import { useCopy } from "../../ui/copy";
import { useTouchOnly } from "../../ui/touch-only";
import type { WaitingGamePlace } from "../../waiting-game/waiting-game";
import { BrandLoader } from "./BrandMark";
import { Tooltip } from "./Tooltip";
import "./waiting-game.css";

const currentGame = () => globalThis.window?.__piikWaitingGame;
function onReady(notify: () => void) {
  if (currentGame()) return () => {};
  window.addEventListener("piik:waiting-game-ready", notify, { once: true });
  return () => window.removeEventListener("piik:waiting-game-ready", notify);
}
const useGame = () => useSyncExternalStore(onReady, currentGame, currentGame);

// Below this width the player already folds the drawing into the status (channel-media.css).
const PLAY_WIDTH = 400;

/** The figure of a wait that fills its page or its picture. Pressing it, or Space while no control has the keyboard,
 *  starts a round where it stands. The host decides when play can start; removing the wait ends the round with it. */
export function WaitingGame({ canStart: held = true, still = false, picture = false, children }: {
  canStart?: boolean;
  /** The figure shows no movement: nothing is under way. */
  still?: boolean;
  /** The wait stands in a picture box, which is then all the game draws over. */
  picture?: boolean;
  /** The drawing of the wait where there is room for one. */
  children?: ReactNode;
}) {
  const { t } = useCopy();
  const touchOnly = useTouchOnly();
  const game = useGame();
  const [playing, setPlaying] = useState(false);
  const wait = useRef<HTMLSpanElement>(null), figure = useRef<HTMLButtonElement>(null), place = useRef<WaitingGamePlace>(null);
  const [roomy, setRoomy] = useState(true);
  const measure = useSizeObserver(useCallback((width: number) => {
    setRoomy(width >= PLAY_WIDTH && (!game || game.fitsPicture(figure.current!, wait.current!.parentElement!)));
  }, [game]));
  useLayoutEffect(() => picture ? measure(wait.current!.parentElement) : undefined, [measure, picture]);
  const canStart = held && (!picture || roomy), ready = canStart && !!game;
  useEffect(() => {
    if (!canStart || game || !window.__piikLoadWaitingGame) return;
    // As on the independent HTML panel, skip the download on a brief wait.
    const timer = setTimeout(() => window.__piikLoadWaitingGame?.(), 1_000);
    return () => clearTimeout(timer);
  }, [canStart, game]);
  useLayoutEffect(() => game?.lend(place.current = { wait: wait.current!, trigger: figure.current!,
    room: picture ? wait.current!.parentElement! : "page", canStart, onPlay: setPlaying }), [game, picture]);
  useLayoutEffect(() => { if (place.current) place.current.canStart = canStart; }, [canStart]);
  return <span ref={wait} className="c3-waiting-game" data-playing={playing || undefined}>
    <Tooltip text={t("waitingGame.play")} shortcut={touchOnly ? undefined : "Space"} disabled={!ready || playing}>
      <button ref={figure} type="button" className="c3-waiting-piika" disabled={!ready}
        aria-hidden={!ready || undefined} aria-label={ready ? t("waitingGame.play") : undefined} aria-keyshortcuts={ready ? "Space" : undefined}>
        {children}<BrandLoader still={still || playing} />
      </button>
    </Tooltip>
  </span>;
}

/** Said beside such a wait's slow line, when there is time for a round; the figure's own name serves a screen reader. */
export function WaitingGameInvite() {
  const { t } = useCopy();
  if (!useGame()) return null;
  return <span className="c3-waiting-game-invite" aria-hidden="true">{t("waitingGame.invite")}</span>;
}
