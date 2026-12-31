import { useEffect, useLayoutEffect, useRef, type CSSProperties, type RefObject } from "react";
import { REACTION_DURATION_MS, REACTION_GLYPHS, isThrow, type ReactionId } from "../../../shared/room-interactions";
import type { LiveReaction } from "../../lib/room-interactions";
import { identityHash } from "../../lib/identity-hash";
import { Glyph } from "../../ui/icons";
import { motionDuration, reducedMotion } from "../../ui/animation";
import { useSurfaceDocument } from "../../ui/panel-window";

/** Active throws coexist; a person's newest self-expression replaces their older one. */
export function RoomReactionEffects({ reactions, participants, area, now }: {
  reactions: readonly LiveReaction[];
  participants: readonly { peerId: string }[];
  area: RefObject<HTMLDivElement | null>;
  now: () => number;
}) {
  return reactions.map((reaction, index) => {
    const payload = reaction.payload;
    if (payload.kind !== "reaction" || reaction.contentTarget) return null;
    // A gift never speaks for its recipient or replaces their own expression.
    const covered = !payload.targetPeerId && !isThrow(payload.reaction) && reactions.slice(index + 1).some(next =>
      next.payload.kind === "reaction" && !next.contentTarget && !next.payload.targetPeerId && !isThrow(next.payload.reaction) &&
      next.sender.peerId === reaction.sender.peerId);
    if (covered) return null;
    return participants.some(person => person.peerId === reaction.sender.peerId) &&
      (!payload.targetPeerId || participants.some(person => person.peerId === payload.targetPeerId)) &&
      <RoomReaction key={reaction.id} reaction={reaction} area={area} now={now} />;
  });
}

/** Props use the same small silhouette in the picker and on the couch. */
export function ReactionIcon({ reaction }: { reaction: ReactionId }) {
  if (!isThrow(reaction)) return <span aria-hidden="true">{REACTION_GLYPHS[reaction]}</span>;
  return <svg viewBox="0 0 40 40" width="32" height="32" aria-hidden="true">
    {reaction === "tomato" ? <>
      <path d="M20 11C5 3 0 31 16 34c20 5 26-30 4-23Z" fill="#e96c55" />
      <path d="m20 14-9-6 8 2 3-6 2 6 8-1-7 6Z" fill="#448e6b" />
      <path d="M10 20q-2 5 1 7" fill="none" stroke="#ffb399" strokeWidth="3" strokeLinecap="round" />
    </> : <>
      <path d="M24 5c2 7 10 7 5 13 8 1 9 7 5 10 8 8-22 9-28 3-5-5 1-9 5-10-4-5 2-8 6-9 4-1 5-4 7-7Z" fill="#997554" />
      <path d="M13 21q9 3 17-1M9 29q12 3 22-1" fill="none" stroke="#795b43" strokeWidth="2" strokeLinecap="round" />
      <circle cx="18" cy="23" r="1.5" fill="#fff4dd" /><circle cx="25" cy="23" r="1.5" fill="#fff4dd" />
    </>}
  </svg>;
}

function seekReactionAnimations(target: Element, expiresAt: number, now: () => number) {
  for (const animation of target.getAnimations()) {
    if ("animationName" in animation && (animation as CSSAnimation).animationName.startsWith("lr-reaction-"))
      animation.currentTime = Math.min(REACTION_DURATION_MS, Math.max(0, REACTION_DURATION_MS - (expiresAt - now())));
  }
}

function ReactionArtwork({ reaction, seed }: { reaction: ReactionId; seed: string }) {
  return <><ReactionAccents reaction={reaction} seed={identityHash(seed)} />
    <span className="lr-reaction-glyph"><ReactionIcon reaction={reaction} /></span></>;
}

const THROW_FLIGHT_MS = REACTION_DURATION_MS * .32;

/** Follow moving endpoints on the same frame that delivers contact and recoil. */
function placeThrow(element: HTMLElement, root: DOMRect, from: DOMRect, to: DOMRect,
  remaining: number, onImpact?: () => void, body?: SVGGElement | null): Animation | undefined {
  const view = element.ownerDocument.defaultView!;
  const x = from.x + from.width / 2, y = from.y + from.height / 2;
  const targetX = to.x + to.width / 2, targetY = to.y + to.height / 2;
  const dx = targetX - x, dy = targetY - y;
  const elapsed = Math.max(0, REACTION_DURATION_MS - remaining);
  const reduced = reducedMotion(element.ownerDocument);
  const t = reduced ? 1 : Math.min(1, elapsed / THROW_FLIGHT_MS);
  const lift = Math.max(0, Math.min(110, 40 + Math.abs(dx) * .15, Math.min(y, targetY) - 18));
  const direction = dx < 0 ? -1 : 1;
  element.style.setProperty("--to-x", `${x + dx * t - root.x}px`);
  element.style.setProperty("--to-y", `${y + dy * t - 4 * lift * t * (1 - t) - root.y}px`);
  element.style.setProperty("--throw-direction", String(direction));
  const previous = element.dataset.throwPhase;
  const phase = t < 1 ? "flying" : "landed";
  if (previous !== phase) element.dataset.throwPhase = phase;
  if (t < 1 || previous === "landed" || (!previous && elapsed >= THROW_FLIGHT_MS) ||
    targetX < 0 || targetX > view.innerWidth || targetY < 0 || targetY > view.innerHeight) return;
  onImpact?.();
  if (!body || reduced) return;
  return body.animate([
    { transform: "none" },
    { transform: element.querySelector(".is-tomato") ? `rotate(${direction * 6}deg) scale(1.05,.95)` : `translateX(${direction * 4}px) rotate(${direction * 8}deg)` },
    { transform: `rotate(${-direction * 3}deg)` },
    { transform: "none" },
  ], { duration: motionDuration(body, "emphasis"), easing: "ease-out" });
}

// A hidden surface can skip every animation frame through contact.
function watchThrowVisibility(element: HTMLElement) {
  const clear = () => { delete element.dataset.throwPhase; };
  element.ownerDocument.addEventListener("visibilitychange", clear);
  return () => element.ownerDocument.removeEventListener("visibilitychange", clear);
}

/** Content targets reuse the same prop, accents and event-aged animation as people. */
export function ReactionBurst({ reaction, id, expiresAt, now, anchor, origin, onImpact }: {
  reaction: ReactionId; id: string; expiresAt: number; now: () => number;
  anchor?: () => Element | null; origin: () => Element | null; onImpact?: () => void;
}) {
  const flight = useRef<HTMLSpanElement>(null);
  const ownerDocument = useSurfaceDocument();
  useLayoutEffect(() => {
    const element = flight.current;
    const view = element?.ownerDocument.defaultView;
    if (!element || !origin() || !view) return;
    element.showPopover();
    const unwatch = isThrow(reaction) ? watchThrowVisibility(element) : undefined;
    let frame = 0;
    const place = () => {
      const remaining = expiresAt - now(), source = origin();
      if (remaining <= 0 || !source?.isConnected) { element.style.visibility = "hidden"; return; }
      frame = view.requestAnimationFrame(place);
      const box = source.getBoundingClientRect(), width = Math.min(box.width, 144), height = Math.min(box.height, 40);
      // A button's own place, or the end of a message's first line, over which its buttons float.
      const from = new DOMRect(box.right - width, box.top, width, height);
      if (!from.width || !from.height || from.bottom < 0 || from.top > view.innerHeight || from.right < 0 || from.left > view.innerWidth || element.ownerDocument.hidden) { element.style.visibility = "hidden"; delete element.dataset.throwPhase; return; }
      const root = element.getBoundingClientRect();
      const target = anchor?.(), head = target?.querySelector(".lr-person-head") ?? target;
      const to = head?.getBoundingClientRect();
      // Hidden thumbnail portraits have no geometry; their visible action remains the target.
      const targetRect = to?.width && to.height ? to : from;
      element.style.visibility = "visible";
      if (isThrow(reaction)) {
        placeThrow(element, root, from, targetRect, remaining, onImpact);
      } else {
        element.style.setProperty("--to-x", `${from.x - root.x + from.width / 2}px`);
        element.style.setProperty("--to-y", `${from.y - root.y + from.height / 2 + 12}px`);
      }
    };
    place();
    return () => { unwatch?.(); view.cancelAnimationFrame(frame); if (element.matches(":popover-open")) element.hidePopover(); };
  }, [origin, anchor, reaction, expiresAt, now, ownerDocument, onImpact]);
  return <span ref={flight} popover="manual"
    className={`lr-reaction-flight lr-reaction-content ${isThrow(reaction) ? "is-throw" : "is-expression"}`}
    style={{ visibility: "hidden", "--reaction-duration": `${REACTION_DURATION_MS}ms` } as CSSProperties} aria-hidden="true">
    <span className={`lr-reaction-projectile is-${reaction}`} onAnimationStart={event => seekReactionAnimations(event.target as Element, expiresAt, now)}>
      <ReactionArtwork reaction={reaction} seed={id} />
    </span>
  </span>;
}

/** Fixed, event-seeded accents: no independent timer or mutable random stream. */
function ReactionAccents({ reaction, seed }: { reaction: ReactionId; seed: number }) {
  return <svg className={`lr-reaction-accents is-${reaction}`} viewBox="-48 -48 96 96" width="96" height="96">
    {reaction === "tomato" && <ellipse className="lr-reaction-impact" rx="18" ry="12" />}
    {Array.from({ length: reaction === "sleep" ? 3 : 5 }, (_, index) => {
      const angle = (-160 + index * 35 + (seed % 13)) * Math.PI / 180;
      const radius = 27 + ((seed >>> (index * 4)) % 12);
      return <g key={index} className="lr-reaction-spark" style={{
        "--spark-x": `${Math.cos(angle) * radius}px`, "--spark-y": `${Math.sin(angle) * radius}px`,
        "--spark-turn": `${index * 23 - 46}deg`,
      } as CSSProperties}>
        {reaction === "heart" ? <path d="M0 3C-8-1-5-7 0-4 5-7 8-1 0 3Z" />
          : reaction === "sleep" ? <text x="0" y="0" textAnchor="middle">z</text>
          : reaction === "poop" ? <circle r={4 + index % 2} />
          : reaction === "tomato" ? <ellipse rx="2.5" ry="4.5" />
          : reaction === "party" ? <rect x="-2" y="-3" width="4" height="6" rx="1" />
          : <path d="M0-4 1-1 4 0 1 1 0 4-1 1-4 0-1-1Z" />}
      </g>;
    })}
  </svg>;
}

/** Event expiry owns lifetime. This component owns only placement and its own impact. */
function RoomReaction({ reaction, area, now }: {
  reaction: LiveReaction; area: RefObject<HTMLDivElement | null>; now: () => number;
}) {
  const flight = useRef<HTMLDivElement>(null);
  const surfaceDocument = useSurfaceDocument();
  const payload = reaction.payload;
  // A newly mounted surface must attach its parent ref before placement starts.
  useEffect(() => {
    const root = area.current;
    const element = flight.current;
    if (!root || !element || payload.kind !== "reaction") return;
    const owner = root.ownerDocument;
    const view = owner.defaultView;
    if (!view) return;
    const pawn = (peer: string) => root.querySelector<SVGSVGElement>(`[data-room-peer="${CSS.escape(peer)}"] .lr-person`);
    const sender = pawn(reaction.sender.peerId);
    const recipient = pawn(payload.targetPeerId ?? reaction.sender.peerId);
    if (!sender || !recipient) return;
    element.showPopover();
    const unwatch = isThrow(payload.reaction) ? watchThrowVisibility(element) : undefined;
    let frame = 0;
    // Their card, open over their head on this screen, would hide a gift among its own reactions: it stays below the card.
    if (recipient.closest('[aria-expanded="true"]')) element.style.setProperty("--gift-lift", "33px");
    const body = recipient.querySelector<SVGGElement>(".lr-reaction-body");
    let impact: Animation | undefined;
    const place = () => {
      const remaining = reaction.expiresAt - now();
      if (remaining <= 0 || !sender.isConnected || !recipient.isConnected) {
        element.hidePopover();
        return;
      }
      frame = view.requestAnimationFrame(place);
      if (owner.hidden || !sender.getClientRects().length || !recipient.getClientRects().length) {
        element.style.visibility = "hidden";
        delete element.dataset.throwPhase;
        impact?.cancel();
        return;
      }
      const rect = element.getBoundingClientRect();
      // Transforms do not trigger ResizeObserver. Follow the actual head for
      // this event's remaining lifetime, including hover, lean and impact.
      const from = sender.querySelector(".lr-person-head")?.getBoundingClientRect();
      const to = recipient.querySelector(".lr-person-head")?.getBoundingClientRect();
      if (!from?.width || !to?.width) { element.style.visibility = "hidden"; delete element.dataset.throwPhase; return; }
      element.style.visibility = "visible";
      if (isThrow(payload.reaction)) {
        impact = placeThrow(element, rect, from, to, remaining, reaction.onImpact, body) ?? impact;
      } else {
        element.style.setProperty("--from-x", `${from.x - rect.x + from.width / 2}px`);
        element.style.setProperty("--from-y", `${from.y - rect.y + from.height / 2}px`);
        element.style.setProperty("--to-x", `${to.x - rect.x + to.width / 2}px`);
        element.style.setProperty("--to-y", `${to.y - rect.y + to.height / 2}px`);
      }
    };
    place();
    return () => {
      unwatch?.(); view.cancelAnimationFrame(frame); impact?.cancel();
      if (element.matches(":popover-open")) element.hidePopover();
    };
  }, [area, reaction, payload, now, surfaceDocument]);
  if (payload.kind !== "reaction") return null;
  const gift = Boolean(payload.targetPeerId && !isThrow(payload.reaction));
  return <div ref={flight} popover="manual" className={`lr-reaction-flight ${payload.targetPeerId ? gift ? "is-gift" : "is-throw" : "is-expression"}`}
    style={{ visibility: "hidden", "--reaction-duration": `${REACTION_DURATION_MS}ms` } as CSSProperties} aria-hidden="true">
    <span className={`lr-reaction-projectile is-${payload.reaction}`} onAnimationStart={event => seekReactionAnimations(event.target as Element, reaction.expiresAt, now)}>
      {gift && <span className="lr-reaction-from"><span>{reaction.sender.displayName}</span><Glyph name="arrowDown" size={12} /></span>}
      <ReactionArtwork reaction={payload.reaction} seed={`${reaction.sender.peerId}:${reaction.id}`} /></span>
  </div>;
}
