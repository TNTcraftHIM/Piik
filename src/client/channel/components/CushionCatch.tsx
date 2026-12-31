import { useLayoutEffect, useRef, useState } from "react";
import { BrandMark } from "../../components/living/BrandMark";
import { CouchBench } from "../../components/living/CouchBench";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { useTouchOnly } from "../use-voice-shortcuts";

type Side = "left" | "right";
const nextSide = (): Side => Math.random() < .5 ? "left" : "right";
/** The longest streak since the page opened: what the next round is played against. */
let best = 0;

export function CushionCatch({ onClose }: { onClose(reason: "exit" | "hidden"): void }) {
  const { t } = useCopy();
  const touchOnly = useTouchOnly();
  const field = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState(nextSide);
  const [choice, setChoice] = useState<Side>();
  const [streak, setStreak] = useState(0);
  const [turn, setTurn] = useState(0);
  const flight = Math.max(750, 1650 - streak * 90);
  const caught = choice === target;

  useLayoutEffect(() => {
    const doc = field.current!.ownerDocument;
    const hide = () => { if (doc.hidden) onClose("hidden"); };
    field.current!.focus({ preventScroll: true });
    doc.addEventListener("visibilitychange", hide);
    return () => doc.removeEventListener("visibilitychange", hide);
  }, [onClose]);

  // One choice per toss. The first cushion waits for a response while the player learns the controls.
  useLayoutEffect(() => {
    if (!turn && !choice) return;
    const view = field.current!.ownerDocument.defaultView!;
    const timer = view.setTimeout(() => {
      const next = caught ? streak + 1 : 0;
      best = Math.max(best, next);
      setStreak(next);
      setChoice(undefined);
      setTarget(nextSide());
      setTurn(turn + 1);
    }, choice ? 400 : flight);
    return () => view.clearTimeout(timer);
  }, [turn, choice, flight, caught, streak]);

  return <div ref={field} className="c3-catch" role="group" tabIndex={-1} aria-label={t("waitingGame.play")}
    data-choice={choice} data-caught={caught || undefined} onClick={event => event.stopPropagation()}
    onKeyDown={event => {
      if (event.key === "Escape") onClose("exit");
      else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        if (!choice && !event.repeat) setChoice(event.key === "ArrowLeft" ? "left" : "right");
      } else return;
      event.preventDefault();
      event.stopPropagation();
    }}>
    <CouchBench width={320} />
    <span className="c3-catch-player"><BrandMark size={40} /></span>
    <svg key={turn} className="c3-cushion" data-side={target} viewBox="0 0 32 32" aria-hidden="true"
      style={choice ? undefined : { animationDuration: flight + "ms" }}>
      <path d="M3 3Q16 7 29 3Q25 16 29 29Q16 25 3 29Q7 16 3 3Z" fill="var(--action)" stroke="var(--frame)" strokeWidth="2" strokeLinejoin="round"/>
      <path d="M16 9Q17 15 23 16Q17 17 16 23Q15 17 9 16Q15 15 16 9" fill="white"/>
    </svg>
    <small>{!turn && !choice ? t(touchOnly ? "waitingGame.touchHint" : "waitingGame.hint")
      : best && !caught && (choice || !streak) ? t("waitingGame.best", { count: String(best) })
      : t("waitingGame.score", { count: String(caught ? streak + 1 : streak) })}</small>
    {(["left", "right"] as const).map(side => <button key={side} type="button" className="c3-catch-side"
      aria-keyshortcuts={side === "left" ? "ArrowLeft" : "ArrowRight"}
      aria-label={t(side === "left" ? "waitingGame.left" : "waitingGame.right")}
      onClick={() => { if (!choice) setChoice(side); }}>{side === "left" ? "←" : "→"}</button>)}
    <Btn icon="x" quiet size="dense" textTooltip title="waitingGame.close" onClick={() => onClose("exit")} />
  </div>;
}
