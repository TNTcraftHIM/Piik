// Control hint scenes (操作提示漫画): small explanatory scenes used
// when contextual guidance helps, with captions added by Tooltip.
// Same cast, palette, 320x96 canvas, and motion
// constitution as the state comics. Each scene group defines exactly its
// own HintKind subset — the merge below then proves
// completeness at compile time.

import { createElement, memo, type CSSProperties } from "react";
import type { HintKind, HintScene } from "../../../ui/visual-kinds";
import { SET1_SCENES } from "./set1";
import { SET2_SCENES } from "./set2";
import { SET3_SCENES } from "./set3";
import { SET4_SCENES } from "./set4";
import { PLAYBACK_SCENES } from "./playback";
import { CONTROL_SCENES } from "./controls";
import { METRIC_SCENES } from "./metrics";
import { ADMISSION_SCENES } from "./admission";
import { INTERACTION_SCENES } from "./interactions";
import { REMOTE_SCENES } from "./remote-control";
import { VOICE_SCENES } from "./voice";
import { comicStyle, getComicPresentation, type ComicTone, type ComicMotion } from "../comic-presentation";

export type { HintKind, HintScene };

export const HINT_SCENES: Record<HintKind, HintScene> = {
  ...SET1_SCENES,
  ...SET2_SCENES,
  ...SET3_SCENES,
  ...SET4_SCENES,
  ...PLAYBACK_SCENES,
  ...CONTROL_SCENES,
  ...METRIC_SCENES,
  ...ADMISSION_SCENES,
  ...INTERACTION_SCENES,
  ...REMOTE_SCENES,
  ...VOICE_SCENES,
};

export const HINT_KINDS = Object.keys(HINT_SCENES) as HintKind[];

export function isHintKind(kind: string): kind is HintKind {
  return Object.hasOwn(HINT_SCENES, kind);
}

/** All hint scenes are paper idioms: they float on a paper tooltip. */
export const HintComic = memo(function HintComic({
  kind,
  size,
  tone,
  motion,
}: {
  kind: HintKind;
  size?: number;
  tone?: ComicTone;
  motion?: ComicMotion;
}) {
  const defaults = getComicPresentation(kind);
  const resolvedTone = tone ?? defaults.tone;
  const resolvedMotion = motion ?? defaults.motion;
  const style: CSSProperties = {
    ...comicStyle(resolvedTone),
    width: size != null ? `${size}px` : "min(320px, 86%)",
    height: "auto",
    display: "block",
  };
  return createElement(
    "svg",
    {
      key: kind,
      viewBox: "0 0 320 96",
      "data-comic-tone": resolvedTone,
      "data-comic-motion": resolvedMotion,
      style,
      "aria-hidden": true,
      focusable: false,
      xmlns: "http://www.w3.org/2000/svg",
    },
    createElement("g", { className: "lr-comic-content" }, HINT_SCENES[kind]({ theme: "paper" })),
  );
});
