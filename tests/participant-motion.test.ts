import { describe, expect, it, vi } from "vitest";
import { bindParticipantMotion, participantMotion, participantMotionPhase, poseStretch } from "../src/client/components/living/participant-motion";

describe("participant gestures", () => {
  const identity = "779594c8-a92c-48d9-918f-a7d0befa46d1";
  it("joins the same UUID's current gesture after a later mount or full cycle", () => {
    const now = 1_800_000_000_000;
    const { duration } = participantMotion(identity);
    const firstView = participantMotionPhase(identity, now);
    const laterView = participantMotionPhase(identity, now + 1357);
    expect(laterView).toBe((firstView + 1357) % duration);
    expect(participantMotionPhase(identity, now + duration * 100)).toBe(firstView);
  });

  it("tells a resting, a held and a moving pose apart, up to where that changes", () => {
    const frames = [[0, "none"], [.36, "none"], [.38, "rotate(3deg)"], [.41, "rotate(3deg)"], [.43, "none"], [1, "none"]]
      .map(([computedOffset, transform]) => ({ computedOffset, transform }) as unknown as ComputedKeyframe);
    const at = (phase: number) => poseStretch(frames, 1_000, phase);
    expect(at(0)).toEqual({ pose: "rests", until: 360 });
    expect(at(360)).toEqual({ pose: "moves", until: 380 });
    expect(at(400)).toEqual({ pose: "holds", until: 410 });
    expect(at(425)).toEqual({ pose: "moves", until: 430 });
    expect(at(999)).toEqual({ pose: "rests", until: 1_000 });
  });

  it("moves the next person drawn by a figure that was resting", () => {
    vi.useFakeTimers({ now: 0 });
    // As in a browser, a figure does not list the animations that were cancelled.
    const frames = [[0, "none"], [.5, "none"], [.75, "rotate(3deg)"], [1, "none"]].map(([computedOffset, transform]) => ({ computedOffset, transform }));
    const animation = { animationName: "lr-person-lean", state: "running", startTime: 0,
      effect: { target: {}, getKeyframes: () => frames },
      play() { this.state = "running"; }, pause() { this.state = "paused"; }, cancel() { this.state = "idle"; } };
    const view = { performance, innerHeight: 800, setTimeout, clearTimeout, getComputedStyle: () => ({ animationName: "lr-person-lean" }) };
    const owner = Object.assign(new EventTarget(), { hidden: false, defaultView: view });
    const figure = Object.assign(new EventTarget(), { ownerDocument: owner, checkVisibility: () => true,
      getBoundingClientRect: () => ({ top: 0, bottom: 48 }), getAnimations: () => animation.state === "idle" ? [] : [animation] }) as unknown as SVGSVGElement;
    const people = Array.from({ length: 99 }, (_, index) => `person-${index}`);
    const resting = people.find(person => participantMotionPhase(person, 0) < participantMotion(person).duration * .4)!;
    const moving = people.find(person => participantMotionPhase(person, 0) > participantMotion(person).duration * .6)!;
    try {
      const release = bindParticipantMotion(figure, resting);
      expect(animation.state).toBe("idle");
      release();
      // A figure that leaves the page must not play on: the page would keep it, and keep drawing for it.
      expect(animation.state).toBe("idle");
      const releaseNext = bindParticipantMotion(figure, moving);
      expect(animation.state).toBe("running");
      releaseNext();
    } finally { vi.useRealTimers(); }
  });

  it("spreads a full roster across independent, quiet cadences", () => {
    const roster = Array.from({ length: 21 }, (_, index) => participantMotion(`b59ad8e2-30d1-4a67-a01c-${String(index).padStart(12, "0")}`));
    expect(new Set(roster.map(({ duration, offset }) => `${duration}:${offset}`)).size).toBe(21);
    expect(roster.every(({ duration, lean, gaze }) => duration >= 42_000 && duration <= 59_002
      && Math.abs(lean) <= 3 && Math.abs(gaze) <= 1.5)).toBe(true);
    const phases = roster.map(({ duration, offset }) => ((1_800_000_000_000 + offset) % duration) / duration);
    expect(new Set(phases.map((phase) => Math.floor(phase * 10))).size).toBeGreaterThanOrEqual(7);
  });
});
