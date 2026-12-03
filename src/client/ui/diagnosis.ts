import type { AppCompatibilityIssue } from "../native/discovery";
import type { CopyKey } from "../locales";
import type { ScreenPlaybackError } from "../media/viewer-playback";
import type { NativeRoomOpenReason } from "../channel/hosting-api";
import type { RoomOpenFailure } from "../channel/types";
import { channelErrorCopy } from "./error-presentation";

const guideSections = {
  troubleshooting: ["troubleshooting", "", ""],
  localAccess: ["troubleshooting", "local-invitation-will-not-open", "本地邀请打不开"],
  site: ["troubleshooting", "the-page-opens-but-the-site-will-not-connect", "网页能打开但站点连接不上"],
  app: ["troubleshooting", "opening-app-and-joining-a-room", "打开-app-与加入房间"],
  appConnection: ["troubleshooting", "the-page-cannot-connect-to-app", "网页连接不上-app"],
  appVersion: ["troubleshooting", "app-and-page-versions-are-incompatible", "app-与页面版本不兼容"],
  room: ["troubleshooting", "an-invitation-or-password-is-rejected", "邀请或密码被拒绝"],
  manageRoom: ["room-tools", "manage-a-room", "管理房间"],
  offline: ["troubleshooting", "chat-or-history-will-not-load", "聊天或历史记录加载不出来"],
  picture: ["troubleshooting", "when-video-will-not-connect", "画面连接不上"],
  capture: ["troubleshooting", "app-windows-or-screens-are-missing", "app-找不到窗口或屏幕"],
  obs: ["sharing", "share-video-and-audio-from-obs", "用-obs-分享画面和声音"],
  webpage: ["sharing", "watch-a-webpage-video-together", "一起看网页视频"],
  gamepad: ["remote-control", "gamepads", "手柄"],
  attachment: ["troubleshooting", "an-attachment-will-not-open-or-download", "附件打不开或下载不了"],
  storage: ["troubleshooting", "the-beta-app-reports-unsupportedstorageversion", "内测-app-提示-unsupportedstorageversion"],
} as const;

export type ChannelHelpTopic = keyof typeof guideSections;
export function diagnosisGuide(topic: ChannelHelpTopic, lang: string) {
  const zh = lang === "zh" || lang === "zh-Hant";
  const [page, enAnchor, zhAnchor] = guideSections[topic];
  const anchor = zh ? zhAnchor : enAnchor;
  const githubAnchor = topic === "storage" ? anchor.replace("unsupportedstorageversion", "unsupported_storage_version") : anchor;
  return {
    path: `/docs/${zh ? "zh/" : ""}${page}.html${enAnchor && `#${enAnchor}`}`,
    fallback: `https://github.com/TNTcraftHIM/Piik/blob/feat/channel-prototype/docs/guide/${page}${zh ? ".zh-CN" : ""}.md${githubAnchor && `#${githubAnchor}`}`,
  };
}

export interface ChannelDiagnosis {
  message: CopyKey;
  next?: CopyKey;
  topic: ChannelHelpTopic;
}

export type AppConnectionIssue = "unavailable" | AppCompatibilityIssue;
export type AppConnectionState = "idle" | "waking" | "discovering" | "busy" | "approval" | "approving" | "ready" | AppConnectionIssue;

export function isAppConnectionIssue(state: string | null): state is AppConnectionIssue {
  return state === "unavailable" || state === "domain_update_required" || state === "app-update" || state === "site-update";
}
type ChannelFact =
  | { area: "app"; state: AppConnectionState }
  | { area: "screen"; paused: boolean; deliveryFailed?: boolean; waitingForInput?: boolean; playbackError?: ScreenPlaybackError }
  | { area: "error"; code: string | null | undefined }
  | { area: "roomOpen"; failure: RoomOpenFailure | NativeRoomOpenReason };

/** Read the current operation or selected subscription. A peer transport event alone never diagnoses it. */
export function diagnoseChannelFact(fact: ChannelFact): ChannelDiagnosis | null {
  if (fact.area === "app") {
    switch (fact.state) {
      case "approval": return { message: "client.connect.found", next: "client.connect.open", topic: "app" };
      case "unavailable": return { message: "client.connect.unavailable", topic: "appConnection" };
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
      case "unsupported_version": return diagnoseChannelFact({ area: "error", code: "unsupported_storage_version" });
      case "unreadable": return { message: "room.unopened.unreadable", topic: "storage" };
    }
  }
  if (fact.area === "screen") {
    if (fact.paused) return null;
    const message = fact.playbackError === 3 ? "screen.decodeFailed" : fact.playbackError === 4 ? "screen.unplayable"
      : fact.deliveryFailed ? "diagnosis.noPicture" : null;
    if (message) return { message, next: "screen.retryPicture", topic: "picture" };
    // Missing input only proves that delivery has not assigned this viewer a picture.
    return fact.waitingForInput ? { message: "diagnosis.waitingForPicture", topic: "picture" } : null;
  }

  return channelErrorCopy(fact.code)?.diagnosis ?? null;
}
