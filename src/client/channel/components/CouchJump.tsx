import { useLayoutEffect, useRef, useState } from "react";
import { BrandMark } from "../../components/living/BrandMark";
import { CouchBench } from "../../components/living/CouchBench";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import "./couch-jump.css";

const rules = {
  width: 360, height: 114, floor: 64, playerX: 58, playerSize: 30,
  hitLeft: 64, hitRight: 84, cushionWidth: 23, clearance: 22,
  jumpSpeed: 310, gravity: 880, startSpeed: 155, speedPerPoint: 6, maxSpeedGain: 90,
  spawnX: 340, gapVariation: 65, maxStepSeconds: 0.035,
} as const;

export default function CouchJump({ onClose }: { onClose(): void }) {
  const { t } = useCopy();
  const court = useRef<HTMLButtonElement>(null);
  const mascot = useRef<SVGGElement>(null), cushion = useRef<SVGGElement>(null);
  const [round, setRound] = useState(0), [score, setScore] = useState(0), [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const field = court.current!;
    const doc = field.ownerDocument, view = doc.defaultView!;
    if (doc.hidden) { onClose(); return; }
    field.focus({ preventScroll: true });
    let x: number = rules.spawnX, height = 0, speedY = 0, points = 0, passed = false;
    let last: number | undefined, frame = 0, ended = false;
    const jump = () => { if (!ended && height === 0) speedY = rules.jumpSpeed; };
    const pointer = (event: PointerEvent) => { if (event.isPrimary && event.button === 0) jump(); };
    const closeIfHidden = () => { if (doc.hidden) onClose(); };
    function tick(now: number) {
      const dt = last === undefined ? 0 : Math.min((now - last) / 1000, rules.maxStepSeconds);
      last = now;
      if (dt) {
        height = Math.max(0, height + speedY * dt);
        speedY = height > 0 ? speedY - rules.gravity * dt : 0;
      }
      x -= (rules.startSpeed + Math.min(points * rules.speedPerPoint, rules.maxSpeedGain)) * dt;
      mascot.current!.setAttribute("transform", `translate(${rules.playerX} ${rules.floor - height})`);
      cushion.current!.setAttribute("transform", `translate(${x} ${rules.floor + 1})`);
      if (x < rules.hitRight && x + rules.cushionWidth > rules.hitLeft && height < rules.clearance) {
        ended = true; setOver(true); return;
      }
      if (!passed && x + rules.cushionWidth < rules.playerX) { passed = true; setScore(++points); }
      if (x < -rules.playerSize) { x = rules.spawnX + Math.random() * rules.gapVariation; passed = false; }
      frame = view.requestAnimationFrame(tick);
    }
    const key = (event: KeyboardEvent) => {
      if (event.code === "Space" || event.key === "Enter" || event.key === "ArrowUp") {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) jump();
      }
    };
    field.addEventListener("keydown", key);
    field.addEventListener("pointerdown", pointer);
    doc.addEventListener("visibilitychange", closeIfHidden);
    frame = view.requestAnimationFrame(tick);
    return () => {
      view.cancelAnimationFrame(frame);
      field.removeEventListener("keydown", key);
      field.removeEventListener("pointerdown", pointer);
      doc.removeEventListener("visibilitychange", closeIfHidden);
    };
  }, [round, onClose]);
  return <div className="c3-couch-jump">
    <button className="c3-couch-jump-field" type="button" ref={court} aria-label={t("waitingGame.jump")}>
      <svg viewBox={`0 0 ${rules.width} ${rules.height}`} aria-hidden="true">
        <svg x="-14" y="46" width="388" height="76" viewBox="0 0 360 108" preserveAspectRatio="none"><CouchBench width={rules.width} /></svg>
        <g ref={mascot} transform={`translate(${rules.playerX} ${rules.floor})`}><BrandMark size={rules.playerSize} /></g>
        <g ref={cushion} transform={`translate(${rules.spawnX} ${rules.floor + 1})`} fill="var(--action)" stroke="var(--frame)" strokeWidth="2" strokeLinejoin="round">
          <path d="M1 25Q4 14 2 3L8 5Q15 3 22 4L26 2Q23 15 26 24L21 23Q12 26 6 23Z" />
        </g>
      </svg>
    </button>
    <div className="c3-couch-jump-actions">
      <small>{t("waitingGame.score", { count: String(score) })}</small>
      {over ? <Btn icon="refresh" size="dense" title="waitingGame.retry" cap="waitingGame.retry"
        onClick={() => { setScore(0); setOver(false); setRound(value => value + 1); }} /> : <small>{t("waitingGame.jump")}</small>}
      <Btn icon="x" quiet size="dense" title="waitingGame.close" onClick={onClose} />
    </div>
  </div>;
}
