import type { ReactNode } from "react";

export type ComicKind =
  | "connecting-p2p"
  | "connecting-friend"
  | "connecting-sfu"
  | "signal-connecting"
  | "signal-offline"
  | "signal-failed"
  | "share-ended"
  | "host-paused"
  | "recovering"
  | "route-failed"
  | "playback-failed"
  | "bandwidth-limited"
  | "encoder-limited"
  | "app-missing"
  | "app-mismatch"
  | "warning";

export type HintKind =
  | "hint-codec"
  | "hint-debug-export"
  | "hint-no-sources"
  | "hint-route-p2p"
  | "hint-route-sfu"
  | "hint-app-connect"
  | "hint-client-site";

export type ComicTheme = "stage" | "paper";
export type HintScene = (props: { theme: ComicTheme }) => ReactNode;
