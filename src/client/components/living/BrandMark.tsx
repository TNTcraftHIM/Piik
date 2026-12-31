import { useEffect, useRef, useState, type AnimationEvent } from "react";
import { bindSvgReplayOnPointerEnter } from "../../ui/animation";

/** Both eyes stay open until this page has the App; then one winks. */
export function AppIcon({ connected = false }: { connected?: boolean }) {
  return <BrandMark size={20} className={`lr-app-icon${connected ? "" : " is-waiting"}`} />;
}

/** The mascot's outline on its 32-unit square, shared with the explanatory cast. */
export const MASCOT = {
  frame: { x: 3.6, y: 7.8, width: 24.8, height: 18.2, rx: 5.4 },
  antenna: "M10.4 3.6 16 7.8 21.6 3.6",
  feet: "M9.8 29.2 12 26m10.2 3.2L20 26",
  leftEye: { cx: 11.4, cy: 17.5, r: 1.85 },
  rightEye: { cx: 20.6, cy: 17.5, r: 1.85 },
  wink: "M18.4 17.9c1.3-1.85 3.5-1.85 4.8 0",
} as const;

export type BrandMotion = "static" | "once" | "loop";

export function BrandMark({
  size = 32,
  motion = "static",
  className,
}: {
  size?: number;
  motion?: BrandMotion;
  className?: string;
}) {
  const animated = motion !== "static";
  const [phase, setPhase] = useState<"drawing" | "intro" | "active">("drawing");
  const motionClass =
    motion === "loop"
      ? ` is-animated is-loop-${phase === "active" ? "active" : "intro"}`
      : motion === "once"
        ? " is-once"
        : "";
  const markRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    setPhase("drawing");
  }, [motion]);

  useEffect(() => {
    if (motion !== "once" || !markRef.current) return;
    return bindSvgReplayOnPointerEnter(markRef.current, () => setPhase("drawing"));
  }, [motion]);

  const finishLoopIntro = (event: AnimationEvent<SVGPathElement>): void => {
    if (motion === "loop" && event.animationName === "lr-brand-sparkle-alt") {
      setPhase("active");
    }
  };

  return (
    <svg
      ref={markRef}
      className={`lr-brand-mark${className ? " " + className : ""}${motionClass}${animated && phase === "drawing" ? " is-drawing" : ""}`}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.45}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <g className="lr-brand-shell">
        <rect className="lr-brand-frame" pathLength={1} {...MASCOT.frame} />
        <g className="lr-brand-antenna-motion"><path className="lr-brand-antenna" pathLength={1} d={MASCOT.antenna} /></g>
        <path className="lr-brand-feet" pathLength={1} d={MASCOT.feet}
          onAnimationEnd={event => { if (event.animationName === "lr-brand-draw") setPhase("intro"); }} />
      </g>
      <g className="lr-brand-face">
        <circle
          {...MASCOT.leftEye}
          fill="currentColor"
          stroke="none"
        />
        <circle
          className="lr-brand-eye-open"
          {...MASCOT.rightEye}
          fill="currentColor"
          stroke="none"
        />
        <path
          className="lr-brand-eye-wink"
          pathLength={1}
          d={MASCOT.wink}
        />
      </g>
      <g className="lr-brand-sparkles" strokeWidth={1.2} fill="#f4c14d">
        <path pathLength={1} d="m26.5 6.5 .75 1.75 1.75.75-1.75.75-.75 1.75-.75-1.75-1.75-.75 1.75-.75.75-1.75Z" />
        <path
          pathLength={1}
          d="m27.2 12.2 .45 1.05 1.05.45-1.05.45-.45 1.05-.45-1.05-1.05-.45 1.05-.45.45-1.05Z"
          onAnimationEnd={finishLoopIntro}
        />
      </g>
    </svg>
  );
}

export function BrandLoader({ still = false }: { still?: boolean }) {
  return (
    <span className="lr-brand-loader" aria-hidden="true">
      <BrandMark size={64} motion={still ? "static" : "loop"} />
    </span>
  );
}
