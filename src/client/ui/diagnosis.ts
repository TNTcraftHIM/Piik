import type { DiagnosticExportOutcome } from "../lib/diagnostic-export";
import type { AppCompatibilityIssue } from "../native/discovery";
import type { CopyKey } from "../locales";
import type { ScreenPlaybackError } from "../media/viewer-playback";
import type { NativeRoomOpenReason } from "../channel/hosting-api";
import type { RoomOpenFailure } from "../channel/types";
import { channelErrorCopy } from "./error-presentation";

export const guideSections = {
  troubleshooting: ["troubleshooting", ""],
  localAccess: ["troubleshooting", "local-invitation-will-not-open"],
  site: ["troubleshooting", "the-page-opens-but-the-site-will-not-connect"],
  app: ["troubleshooting", "opening-app-and-joining-a-room"],
  appConnection: ["troubleshooting", "the-page-cannot-connect-to-app"],
  appVersion: ["troubleshooting", "app-and-page-versions-are-incompatible"],
  room: ["troubleshooting", "an-invitation-or-password-is-rejected"],
  manageRoom: ["room-tools", "manage-a-room"],
  offline: ["troubleshooting", "chat-or-history-will-not-load"],
  picture: ["troubleshooting", "when-video-will-not-connect"],
  capture: ["troubleshooting", "app-windows-or-screens-are-missing"],
  obs: ["sharing", "share-video-and-audio-from-obs"],
  webpage: ["sharing", "watch-a-webpage-video-together"],
  gamepad: ["remote-control", "gamepads"],
  attachment: ["troubleshooting", "an-attachment-will-not-open-or-download"],
  storage: ["troubleshooting", "unsupported-storage-version"],
  publicAddress: ["troubleshooting", "public-address-will-not-open-or-shows-1033"],
  existingAddress: ["network", "use-an-existing-public-address"],
  frp: ["frp", ""],
  appStartup: ["troubleshooting", "app-startup-fails-or-no-page-opens"],
  pictureQuality: ["troubleshooting", "picture-blurs-stutters-or-stops"],
  shareStart: ["troubleshooting", "sharing-does-not-start-after-source-selection"],
  noSound: ["troubleshooting", "picture-but-no-source-sound"],
  voiceAudio: ["troubleshooting", "cannot-hear-someone-speaking"],
  permissions: ["troubleshooting", "microphone-or-remote-controls-are-unavailable"],
  strictNat: ["network", "campus-networks-and-strict-nat"],
  webrtcBlocked: ["network", "browser-webrtc-restrictions"],
} as const;

export type ChannelHelpTopic = keyof typeof guideSections;

export function diagnosticExportResult(state: DiagnosticExportOutcome, surface: "page" | "popup"): CopyKey | undefined {
  switch (state) {
    case "saved": return "debug.saved";
    case "cancelled": return "debug.cancelled";
    case "dispatched": return "channel.attachment.downloadSent";
    case "unconfirmed": return "debug.unconfirmed";
    case "failed": return surface === "popup" ? "debug.retryFromPage" : "debug.exportFailed";
  }
}

export function diagnosisGuide(topic: ChannelHelpTopic, lang: string) {
  const zh = lang === "zh" || lang === "zh-Hant";
  const [page, anchor] = guideSections[topic];
  return `https://piik.tv/docs/${zh ? "zh/" : ""}${page}.html${anchor && `#${anchor}`}`;
}

export function diagnosisGuideLabel(topic: ChannelHelpTopic): CopyKey {
  return `diagnosis.guide.${topic}`;
}

export interface ChannelDiagnosis {
  message: CopyKey;
  params?: { codec: string };
  next?: CopyKey;
  topic: ChannelHelpTopic;
}

type AppHandshakeIssue = "app_channel_unreachable" | "owner_mismatch";
export type AppConnectionIssue = "unavailable" | AppHandshakeIssue | AppCompatibilityIssue;
export type AppConnectionState = "idle" | "waking" | "discovering" | "busy" | "approval" | "approving" | "ready" | AppConnectionIssue;

export function isAppHandshakeIssue(code: string | null): code is AppHandshakeIssue {
  return code === "app_channel_unreachable" || code === "owner_mismatch";
}

export function isAppConnectionIssue(state: string | null): state is AppConnectionIssue {
  return state === "unavailable" || isAppHandshakeIssue(state) || state === "domain_update_required" || state === "app-update" || state === "site-update";
}
type ChannelFact =
  | { area: "app"; state: AppConnectionState }
  | { area: "screen"; paused: boolean; deliveryFailed?: boolean; unsupportedCodec?: string; waitingForInput?: boolean; slowWait?: boolean; playbackError?: ScreenPlaybackError }
  | { area: "error"; code: string | null | undefined }
  | { area: "roomOpen"; failure: RoomOpenFailure | NativeRoomOpenReason };

/** Read the current operation or selected subscription. A peer transport event alone never diagnoses it. */
export function diagnoseChannelFact(fact: ChannelFact): ChannelDiagnosis | null {
  if (fact.area === "app") {
    switch (fact.state) {
      case "approval": return { message: "client.connect.found", next: "client.connect.open", topic: "app" };
      case "unavailable": return { message: "client.connect.unavailable", topic: "appConnection" };
      case "owner_mismatch": return { message: "channel.error.ownerMismatch", topic: "appConnection" };
      case "app_channel_unreachable":
      case "domain_update_required":
      case "app-update":
      case "site-update": return diagnoseChannelFact({ area: "error", code: fact.state });
      default: return null;
    }
  }
  if (fact.area === "roomOpen") {
    switch (fact.failure) {
      case "in_use": return { message: "room.unopened.inUse", next: "room.unopened.closeOtherApp", topic: "manageRoom" };
      case "ambiguous": return { message: "room.unopened.ambiguous", next: "room.unopened.moveCopies", topic: "manageRoom" };
      case "installation_mismatch": return { message: "room.unopened.installationMismatch", next: "room.unopened.openOrRestore", topic: "manageRoom" };
      case "unsupported_version": return diagnoseChannelFact({ area: "error", code: "unsupported_storage_version" });
      case "unreadable": return { message: "room.unopened.unreadable", topic: "storage" };
    }
  }
  if (fact.area === "screen") {
    if (fact.paused) return null;
    if (fact.deliveryFailed && fact.unsupportedCodec) {
      return { message: "channel.error.viewerCodecUnsupported", params: { codec: fact.unsupportedCodec }, topic: "picture" };
    }
    const message = fact.playbackError === 3 ? "screen.decodeFailed" : fact.playbackError === 4 ? "screen.unplayable"
      : fact.deliveryFailed ? "diagnosis.noPicture" : null;
    if (message) return { message, next: "screen.retryPicture", topic: "picture" };
    // Missing input only proves that delivery has not assigned this viewer a picture.
    if (fact.waitingForInput) return { message: "diagnosis.waitingForPicture", topic: "picture" };
    return fact.slowWait ? { message: "diagnosis.waitingForPicture", next: "screen.retryPicture", topic: "picture" } : null;
  }

  return channelErrorCopy(fact.code)?.diagnosis ?? null;
}
