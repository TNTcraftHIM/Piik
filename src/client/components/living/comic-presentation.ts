import type { CSSProperties } from "react";
import type { ComicKind, HintKind } from "../../ui/visual-kinds";

// Visual grammar only. Current status/operation owners may supply a more
// specific tone; a reused illustration must never override their evidence.
export type ComicTone = "off" | "busy" | "live" | "warn" | "bad";
export type ComicMotion = "demo" | "progress" | "still";
export type ComicPresentation = { tone: ComicTone; motion: ComicMotion };

const NEUTRAL: ComicPresentation = { tone: "off", motion: "demo" };
const LIMITED: ComicPresentation = { tone: "warn", motion: "still" };
const FAILED: ComicPresentation = { tone: "bad", motion: "still" };
const CONNECTING: ComicPresentation = { tone: "busy", motion: "progress" };
const RECOVERING: ComicPresentation = { tone: "warn", motion: "progress" };

// A hint without an entry is a neutral explanation.
const STATES: Record<ComicKind, ComicPresentation> & Partial<Record<HintKind, ComicPresentation>> = {
  "connecting-p2p": CONNECTING,
  "connecting-friend": CONNECTING,
  "connecting-sfu": CONNECTING,
  "signal-connecting": CONNECTING,
  "signal-offline": { tone: "off", motion: "still" },
  "signal-failed": FAILED,
  "share-ended": { tone: "off", motion: "still" },
  "host-paused": LIMITED,
  recovering: RECOVERING,
  "route-failed": FAILED,
  "playback-failed": FAILED,
  "bandwidth-limited": LIMITED,
  "encoder-limited": LIMITED,
  "app-missing": LIMITED,
  "app-mismatch": LIMITED,
  warning: LIMITED,
};

export const COMIC_KINDS = Object.keys(STATES) as ComicKind[];

export function getComicPresentation(kind?: ComicKind | HintKind): ComicPresentation {
  return (kind && STATES[kind]) || NEUTRAL;
}

const COLOURS: Record<ComicTone, string> = {
  off: "var(--comic-neutral, var(--ink))",
  busy: "var(--busy)",
  live: "var(--live)",
  warn: "var(--warn)",
  bad: "var(--danger)",
};

export function comicStyle(tone: ComicTone): CSSProperties {
  return {
    "--comic-tone": COLOURS[tone],
    "--comic-duration": "3.2s",
    // Scene poses distinguish progress from a settled result, not repetition.
    "--comic-repeat": "infinite",
  } as CSSProperties;
}
