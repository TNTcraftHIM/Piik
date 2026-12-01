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

const STATES: Record<ComicKind, ComicPresentation> = {
  "connecting-p2p": CONNECTING,
  "connecting-sfu": CONNECTING,
  "signal-connecting": CONNECTING,
  "signal-recovering": RECOVERING,
  "signal-offline": { tone: "off", motion: "still" },
  "signal-connected": { tone: "live", motion: "still" },
  "signal-failed": FAILED,
  "media-ready": { tone: "live", motion: "still" },
  "share-ended": { tone: "off", motion: "still" },
  "page-refresh": NEUTRAL,
  "update-available": { tone: "off", motion: "still" },
  "debug-export-failed": FAILED,
  "copy-failed": FAILED,
  "source-failed": FAILED,
  "settings-failed": FAILED,
  "host-paused": LIMITED,
  recovering: RECOVERING,
  "route-failed": FAILED,
  "playback-failed": FAILED,
  "no-audio": LIMITED,
  "bandwidth-limited": LIMITED,
  "encoder-limited": LIMITED,
  warning: LIMITED,
};

export const COMIC_KINDS = Object.keys(STATES) as ComicKind[];

const PRESENTATIONS: Partial<Record<ComicKind | HintKind, ComicPresentation>> = {
  ...STATES,
  "hint-app-ready": { tone: "live", motion: "still" },
  "hint-admission-code": { tone: "off", motion: "still" },
  "hint-route-p2p-required": LIMITED,
  "hint-no-audio": LIMITED,
  "hint-pip-unavailable": LIMITED,
  "hint-fullscreen-unavailable": LIMITED,
};

export function getComicPresentation(kind?: ComicKind | HintKind): ComicPresentation {
  return (kind && PRESENTATIONS[kind]) || NEUTRAL;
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
