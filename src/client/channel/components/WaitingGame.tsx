import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BrandLoader } from "../../components/living/BrandMark";
import { useCopy } from "../../ui/copy";
import { CushionCatch } from "./CushionCatch";
import "./cushion-catch.css";

/** The host decides when play can start. Removing the wait ends the round with it. */
export function WaitingGame({ canStart = true, children }: { canStart?: boolean; children?: ReactNode }) {
  const { t } = useCopy();
  const piika = useRef<HTMLButtonElement>(null);
  const [playing, setPlaying] = useState(false);
  const returnFocus = useRef(false);
  const close = useCallback((reason: "exit" | "hidden") => {
    returnFocus.current = reason === "exit";
    setPlaying(false);
  }, []);
  useLayoutEffect(() => {
    if (!playing && returnFocus.current) {
      returnFocus.current = false;
      piika.current?.focus({ preventScroll: true });
    }
  }, [playing]);
  const start = useCallback(() => {
    const doc = piika.current?.ownerDocument;
    if (!doc || doc.hidden || doc.querySelector(".c3-waiting-game[data-playing]")) return;
    setPlaying(true);
  }, []);
  useEffect(() => {
    if (!canStart || playing) return;
    const doc = piika.current!.ownerDocument, view = doc.defaultView!;
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.code !== "Space" || event.target !== doc.body
        || event.altKey || event.ctrlKey || event.metaKey || !piika.current?.getClientRects().length) return;
      event.preventDefault();
      start();
    };
    view.addEventListener("keydown", key);
    return () => view.removeEventListener("keydown", key);
  }, [canStart, playing, start]);
  return <span className="c3-waiting-game" data-playing={playing || undefined}>
    <button ref={piika} type="button" className="c3-waiting-piika" disabled={!canStart || playing}
      aria-label={t("waitingGame.play")} aria-keyshortcuts="Space" onClick={start}>
      {children}<BrandLoader still={playing} />
    </button>
    {playing && <CushionCatch onClose={close} />}
  </span>;
}
