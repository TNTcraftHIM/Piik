import { identityHash } from "../../lib/identity-hash";
import { elementVisible } from "../../ui/element-visible";

/** UUID selects a quiet cadence; wall time keeps independently mounted views in phase. */
export function participantMotion(identity: string) {
  const seed = identityHash(identity);
  return {
    duration: 42_000 + (seed % 17_003),
    offset: (seed >>> 8) % 59_003,
    lean: seed & 1 ? 3 : -3,
    gaze: seed & 2 ? 1.5 : -1.5,
  };
}

export function participantMotionPhase(identity: string, now: number): number {
  const { duration, offset } = participantMotion(identity);
  return ((now + offset) % duration + duration) % duration;
}

/** The stretch of a cycle around this phase, in which the pose moves, holds or rests in the drawing's own place. */
export function poseStretch(frames: readonly ComputedKeyframe[], duration: number, phase: number): { pose: "moves" | "holds" | "rests"; until: number } {
  const next = frames.findIndex(frame => frame.computedOffset * duration > phase);
  if (next < 1) return { pose: "rests", until: duration };
  const from = frames[next - 1].transform, to = frames[next].transform;
  return { pose: from !== to ? "moves" : to === "none" ? "rests" : "holds", until: frames[next].computedOffset * duration };
}

// A cancelled animation is no longer found on its figure, so the next person drawn by the figure finds it here.
const figures = new WeakMap<SVGSVGElement, Map<string, Animation>>();

/** Native animation timelines move the figure without a JS tick or room messages. A running animation keeps the page
 *  drawing even while its pose holds, and a paused one still keeps a layer for every part it could move. A figure rests
 *  for most of a cycle, so it has its animations only while the pose is away from rest and somebody can see it. */
export function bindParticipantMotion(root: SVGSVGElement, identity: string): () => void {
  const owner = root.ownerDocument;
  const view = owner.defaultView;
  const gestures = figures.get(root) ?? new Map<string, Animation>();
  figures.set(root, gestures);
  let stop = () => {};
  const sync = () => {
    stop();
    if (owner.hidden || !view) return;
    for (const animation of root.getAnimations({ subtree: true }))
      if ("animationName" in animation && (animation as CSSAnimation).animationName.startsWith("lr-person-"))
        gestures.set((animation as CSSAnimation).animationName, animation);
    // The style sheet still decides whether they may play.
    for (const [name, animation] of gestures)
      if (view.getComputedStyle((animation.effect as KeyframeEffect).target!).animationName !== name) {
        animation.cancel();
        gestures.delete(name);
      }
    if (!gestures.size) return;
    // The document timeline counts from the same origin, but stands still while the page draws nothing.
    const now = view.performance.now(), phase = participantMotionPhase(identity, Date.now());
    const { duration } = participantMotion(identity), { top, bottom } = root.getBoundingClientRect();
    const seen = bottom > 0 && top < view.innerHeight && elementVisible(root, { checkOpacity: true, checkVisibilityCSS: true });
    let change = duration;
    for (const animation of gestures.values()) {
      const { pose, until } = poseStretch((animation.effect as KeyframeEffect).getKeyframes(), duration, phase);
      if (!seen || pose === "rests") animation.cancel();
      else if (pose === "holds") {
        animation.pause();
        animation.currentTime = phase;
      } else {
        animation.play();
        animation.startTime = now - phase;
      }
      change = Math.min(change, until - phase);
    }
    const timer = view.setTimeout(sync, change);
    stop = () => view.clearTimeout(timer);
  };
  // animationstart also covers returning from reduced motion.
  root.addEventListener("animationstart", sync);
  owner.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    stop();
    root.removeEventListener("animationstart", sync);
    owner.removeEventListener("visibilitychange", sync);
  };
}
