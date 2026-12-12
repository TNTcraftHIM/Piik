import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CouchBench } from "../../components/living/CouchBench";
import { Btn } from "../../components/living/primitives";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";

/**
 * Lengths are CSS pixels, times are seconds and speeds are pixels a second.
 * The course follows Chromium's offline game: the field opens in 0.4 s, the pace climbs to a ceiling, a row grows
 * only once one jump can clear it, the next row comes after a gap of up to half as much again, and the jump key
 * starts a new round only 1.2 s after one ends.
 */
const rules = {
  // The waiting figure is `BrandLoader`: a 64-pixel Piika whose feet stand 26 pixels under its centre.
  restSize: 64, footDrop: 26,
  size: 34, left: 48, hitInset: 7,
  // Cushions stand 24 pixels apart, and the drawing of the last one reaches 3 pixels further.
  cushion: 24, cushionEdge: 3, clearance: 18,
  jumpSpeed: 334, gravity: 1216,
  startSpeed: 155, acceleration: 2.2, maxSpeed: 320, rowSpeeds: [0, 200, 260],
  gap: 0.9, gapSpread: 0.5,
  intro: 0.4, restartGuard: 1.2, maxStep: 0.035,
} as const;
const rows = [0, 1, 2] as const;
const jumpKeys = new Set(["Space", "ArrowUp"]);

/** One round after another over the waiting Piika, which this moves and gives back at its resting place. */
export function CouchJump({ piika, onClose }: { piika: RefObject<HTMLElement | null>; onClose(): void }) {
  const { t } = useCopy();
  const court = useRef<HTMLDivElement>(null);
  const pads = useRef<(SVGSVGElement | null)[]>([]);
  const press = useRef(() => {});
  const [round, setRound] = useState(0), [score, setScore] = useState(0), [over, setOver] = useState(false);
  const [best, setBest] = useState(() => readRoomPreferences("couchJumpBest"));
  const again = () => { setScore(0); setOver(false); setRound(value => value + 1); };
  useLayoutEffect(() => {
    const figure = piika.current!;
    return () => { figure.style.transform = ""; };
  }, [piika]);
  useLayoutEffect(() => {
    const field = court.current!, figure = piika.current!;
    const doc = field.ownerDocument, view = doc.defaultView!;
    if (doc.hidden) { onClose(); return; }
    const scale = rules.size / rules.restSize;
    const opened = round > 0 || view.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const course = rows.map(() => ({ x: -1, width: 0, count: 0, passed: true }));
    let time = opened ? rules.intro : 0, speed: number = rules.startSpeed, height = 0, points = 0;
    // The press that starts the first round is its first jump.
    let rise = round ? 0 : rules.jumpSpeed, ahead = rules.startSpeed * rules.gap;
    let last: number | undefined, frame = 0, ended: number | undefined;
    function draw() {
      const eased = 1 - (1 - Math.min(time / rules.intro, 1)) ** 2;
      // Piika leaves the middle of the field for its mark and shrinks towards its feet, which keep their line.
      const x = (rules.left + rules.size / 2 - field.clientWidth / 2) * eased;
      const y = rules.footDrop * (1 - scale) * eased - height;
      figure.style.transform = `translate(${x}px, ${y}px) scale(${1 + (scale - 1) * eased})`;
      course.forEach((row, index) => {
        const pad = pads.current[index]!;
        pad.style.width = `${row.width + rules.cushionEdge}px`;
        pad.style.transform = `translateX(${row.x}px)`;
      });
    }
    function tick(now: number) {
      const dt = last === undefined ? 0 : Math.min((now - last) / 1000, rules.maxStep);
      last = now;
      time += dt;
      speed = Math.min(rules.maxSpeed, speed + rules.acceleration * dt);
      height = Math.max(0, height + rise * dt);
      rise = height > 0 ? rise - rules.gravity * dt : 0;
      ahead -= speed * dt;
      for (const row of course) {
        row.x -= speed * dt;
        if (!row.passed && row.x + row.width < rules.left) { row.passed = true; setScore(points += row.count); }
        if (row.x + rules.hitInset < rules.left + rules.size - rules.hitInset
          && row.x + row.width - rules.hitInset > rules.left + rules.hitInset && height < rules.clearance) ended = now;
      }
      const free = ahead <= 0 && course.find(row => row.x + row.width < 0);
      if (free) {
        free.count = 1 + Math.floor(Math.random() * rules.rowSpeeds.filter(needed => speed >= needed).length);
        free.width = free.count * rules.cushion;
        free.x = field.clientWidth;
        free.passed = false;
        ahead = free.width + speed * rules.gap * (1 + Math.random() * rules.gapSpread);
      }
      draw();
      if (ended === undefined) { frame = view.requestAnimationFrame(tick); return; }
      setOver(true);
      if (points > readRoomPreferences("couchJumpBest")) { saveRoomPreferences({ couchJumpBest: points }); setBest(points); }
    }
    press.current = () => {
      if (ended === undefined) { if (height === 0) rise = rules.jumpSpeed; }
      else if (view.performance.now() - ended >= rules.restartGuard * 1000) again();
    };
    // Keys reach the round from the figure, or from the page while nothing in it holds the keyboard.
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.target !== figure && event.target !== doc.body) return;
      if (event.repeat && (ended !== undefined || !jumpKeys.has(event.code))) return;
      if (jumpKeys.has(event.code)) press.current();
      else if (event.key === "Escape") onClose();
      else if (event.key === "Enter" && (event.target === figure || ended !== undefined)) press.current();
      else return;
      event.preventDefault();
    };
    const closeIfHidden = () => { if (doc.hidden) onClose(); };
    view.addEventListener("keydown", key);
    doc.addEventListener("visibilitychange", closeIfHidden);
    draw();
    frame = view.requestAnimationFrame(tick);
    return () => {
      view.cancelAnimationFrame(frame);
      view.removeEventListener("keydown", key);
      doc.removeEventListener("visibilitychange", closeIfHidden);
    };
  }, [round, onClose, piika]);
  // A press anywhere on the field is the round's, so the click that follows it stays here too.
  return <div className="c3-couch-jump" ref={court} onClick={event => event.stopPropagation()}
    onPointerDown={event => { if (event.isPrimary && event.button === 0 && !(event.target as Element).closest(".lr-btn")) press.current(); }}>
    <div className="c3-couch-jump-seat" aria-hidden="true">
      <CouchBench width={360} />
      {rows.map(index => <svg key={index} ref={pad => { pads.current[index] = pad; }} className="c3-couch-jump-row">
        {rows.map(place => <path key={place} transform={`translate(${place * rules.cushion})`} d="M1 25Q4 14 2 3L8 5Q15 3 22 4L26 2Q23 15 26 24L21 23Q12 26 6 23Z" />)}
      </svg>)}
    </div>
    <small className="c3-couch-jump-score">{t("waitingGame.score", { count: String(score) })}{best > 0 && <> · {t("waitingGame.best", { count: String(best) })}</>}</small>
    {over && <Btn className="c3-couch-jump-again" icon="refresh" size="dense" title="waitingGame.retry" cap="waitingGame.retry" onClick={again} />}
    <Btn className="c3-couch-jump-close" icon="x" quiet size="dense" textTooltip title="waitingGame.close" onClick={onClose} />
  </div>;
}
