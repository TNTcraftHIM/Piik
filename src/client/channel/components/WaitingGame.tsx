import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { BrandLoader } from "../../components/living/BrandMark";
import { useCopy } from "../../ui/copy";
import { CouchJump } from "./CouchJump";
import "./couch-jump.css";

/**
 * The figure of a wait, which is a game at rest: Space while nothing holds the keyboard, or a press on Piika, starts
 * a round where the figure stands. The host owns admission, and unmounting this ends the round. The game ships with
 * the page, so a first round asks nothing of a site that may not be answering.
 */
export function WaitingGame({ canStart = true, children }: {
  canStart?: boolean;
  /** The host's own drawing of the wait, shown in place of Piika where its stylesheet has room for it. */
  children?: ReactNode;
}) {
  const { t } = useCopy();
  const piika = useRef<HTMLButtonElement>(null);
  const [playing, setPlaying] = useState(false);
  const close = useCallback(() => setPlaying(false), []);
  const startable = canStart && !playing;
  useEffect(() => {
    if (!startable) return;
    const figure = piika.current!, doc = figure.ownerDocument, view = doc.defaultView!;
    // One wait takes the page's key: a running round keeps it, and the first figure to answer marks it as taken.
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.code !== "Space" || event.target !== doc.body
        || doc.querySelector(".c3-waiting-game[data-playing]")) return;
      event.preventDefault();
      setPlaying(true);
    };
    view.addEventListener("keydown", key);
    return () => view.removeEventListener("keydown", key);
  }, [startable]);
  return <span className="c3-waiting-game" data-playing={playing || undefined}>
    {playing && <CouchJump piika={piika} onClose={close} />}
    <button ref={piika} type="button" className="c3-waiting-piika" disabled={!canStart && !playing}
      aria-label={t(playing ? "waitingGame.jump" : "waitingGame.play")} aria-keyshortcuts="Space"
      onClick={() => { if (startable) setPlaying(true); }}>
      {children}<BrandLoader />
    </button>
  </span>;
}
