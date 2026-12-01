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

export type Set1Kind =
  | "hint-share-start"
  | "hint-share-stop"
  | "hint-pause"
  | "hint-resume"
  | "hint-switch-source"
  | "hint-reconnect"
  | "hint-capture-browser"
  | "hint-capture-camera"
  | "hint-microphone-on"
  | "hint-microphone-off"
  | "hint-microphone-volume"
  | "hint-microphone-processing"
  | "hint-capture-window"
  | "hint-capture-display";

export type Set2Kind =
  | "hint-copy-code"
  | "hint-create-room"
  | "hint-copy-invite"
  | "hint-invite-link"
  | "hint-client-link"
  | "hint-rotate-invite"
  | "hint-revoke-invite";

export type Set3Kind =
  | "hint-quality"
  | "hint-audio-quality"
  | "hint-exclude-audio"
  | "hint-degrade-pref"
  | "hint-prefer-resolution"
  | "hint-prefer-framerate"
  | "hint-codec"
  | "hint-advanced"
  | "hint-details"
  | "hint-debug-export"
  | "hint-more-metrics";

export type AdmissionHintKind =
  | "hint-policy-private"
  | "hint-admission-code";

export type Set4Kind =
  | "hint-help"
  | "hint-topology"
  | "hint-close"
  | "hint-rename"
  | "hint-theme-light"
  | "hint-theme-dark"
  | "hint-theater"
  | "hint-theater-exit"
  | "hint-route-p2p"
  | "hint-route-p2p-required"
  | "hint-route-sfu"
  | "hint-client-local"
  | "hint-app-ready"
  | "hint-client-site";

export type PlaybackHintKind =
  | "hint-watch"
  | "hint-screen-grid"
  | "hint-screen-focus"
  | "hint-fit-contain"
  | "hint-fit-cover"
  | "hint-fit-fill"
  | "hint-picture-rotation"
  | "hint-local-play"
  | "hint-local-pause"
  | "hint-volume"
  | "hint-mute"
  | "hint-unmute"
  | "hint-no-audio"
  | "hint-fullscreen"
  | "hint-fullscreen-exit"
  | "hint-fullscreen-unavailable"
  | "hint-pip"
  | "hint-pip-exit"
  | "hint-pip-unavailable";

export type ControlHintKind =
  | "hint-room-list"
  | "hint-collapse"
  | "hint-refresh-sources"
  | "hint-source-picker"
  | "hint-no-sources"
  | "hint-show-capture-border"
  | "hint-hide-capture-border"
  | "hint-password-show"
  | "hint-password-hide"
  | "hint-source-audio"
  | "hint-share-audio"
  | "hint-stop-audio";

export type MetricHintKind = `hint-metric-${
  | "resolution" | "fps" | "bitrate" | "loss" | "rtt" | "outgoing"
  | "quality" | "capture" | "input-fps" | "encoder" | "encode-time"
  | "jitter" | "dropped" | "decode-time" | "freezes" | "freeze-time"
  | "audio-bitrate" | "audio-loss" | "audio-jitter" | "playout"
  | "video-buffer" | "audio-buffer" | "concealment-rate" | "concealments"
}`;

export type InteractionHintKind =
  | "hint-reaction-picker"
  | "hint-chat-open"
  | "hint-chat-send"
  | "hint-chat-settings"
  | "hint-file-add"
  | "hint-window-detach"
  | "hint-chat-overlay-show"
  | "hint-chat-overlay-hide";

export type RemoteHintKind =
  | "hint-remote-keyboard"
  | "hint-key-combination"
  | "hint-remote-control"
  | "hint-remote-stop"
  | "hint-remote-mouse-lock"
  | "hint-remote-mouse-release";

export type VoiceHintKind =
  | "hint-voice-join"
  | "hint-voice-leave"
  | "hint-voice-microphone-volume"
  | "hint-voice-microphone-processing";

export type HintKind =
  | Set1Kind
  | Set2Kind
  | Set3Kind
  | Set4Kind
  | AdmissionHintKind
  | PlaybackHintKind
  | MetricHintKind
  | InteractionHintKind
  | RemoteHintKind
  | VoiceHintKind
  | ControlHintKind;

export type ComicTheme = "stage" | "paper";
export type HintScene = (props: { theme: ComicTheme }) => ReactNode;
