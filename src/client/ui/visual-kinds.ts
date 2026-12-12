import type { ReactNode } from "react";

export type ComicKind =
  | "connecting-p2p"
  | "connecting-sfu"
  | "signal-connecting"
  | "signal-recovering"
  | "signal-offline"
  | "signal-connected"
  | "signal-failed"
  | "media-ready"
  | "share-ended"
  | "page-refresh"
  | "update-available"
  | "debug-export-failed"
  | "copy-failed"
  | "source-failed"
  | "settings-failed"
  | "host-paused"
  | "recovering"
  | "route-failed"
  | "playback-failed"
  | "no-audio"
  | "bandwidth-limited"
  | "encoder-limited"
  | "warning";

export type GeneralHintKind =
  | "hint-codec"
  | "hint-debug-export"
  | "hint-no-sources"
  | "hint-route-p2p"
  | "hint-route-sfu"
  | "hint-app-ready"
  | "hint-client-site";

export type HintKind = GeneralHintKind;

export type ComicTheme = "stage" | "paper";
export type HintScene = (props: { theme: ComicTheme }) => ReactNode;
