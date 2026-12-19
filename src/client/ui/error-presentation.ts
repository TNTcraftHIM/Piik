import type { CopyKey } from "../locales";
import type { UnsupportedVideoFormat } from "../native/wire";
import type { ChannelDiagnosis } from "../ui/diagnosis";

export interface ChannelErrorPresentation {
  message: string | null;
  connectionHelp: boolean;
}

type Translate = (key: CopyKey, vars?: Record<string, string>) => string;
type ErrorMessage = CopyKey | ((t: Translate, format?: UnsupportedVideoFormat) => string);

function unsupportedVideoMessage(t: Translate, format?: UnsupportedVideoFormat): string {
  if (!format) return t("channel.error.externalVideoFormatUnsupported");
  const { profileIdc, constraintFlags, levelIdc } = format;
  const profiles: Record<number, string> = { 66: "Baseline", 77: "Main", 88: "Extended", 100: "High", 110: "High 10", 122: "High 4:2:2", 244: "High 4:4:4" };
  const profile = profiles[profileIdc] ?? `profile_idc=${profileIdc}`;
  const level = levelIdc === 11 && [66, 77, 88].includes(profileIdc) && (constraintFlags & 0x10) !== 0 ? "1b"
    : [10, 11, 12, 13, 20, 21, 22, 30, 31, 32, 40, 41, 42, 50, 51, 52, 60, 61, 62].includes(levelIdc)
      ? `${Math.floor(levelIdc / 10)}.${levelIdc % 10}` : `level_idc=${levelIdc}`;
  const sps = [profileIdc, constraintFlags, levelIdc].map(value => value.toString(16).padStart(2, "0")).join("");
  const recovery = [60, 61, 62].includes(levelIdc) && [66, 77, 88, 100].includes(profileIdc)
    ? t("channel.error.externalVideoLevelUnsupported") : t("channel.error.externalVideoFormatUnsupported");
  return `${t("channel.error.externalVideoFormatReceived", { profile, level, sps })} ${recovery}`;
}

// First match wins. Exact codes precede the ordered substring fallbacks.
const errorRules: readonly [codes: string[] | RegExp, copy: ErrorMessage | ChannelDiagnosis, connectionHelp?: true][] = [
  [["domain_update_required"], { message: "channel.error.domainUpdateRequired", topic: "appVersion" }],
  [["secure_context_required"], { message: "startup.secureAddress", topic: "permissions" }],
  [["app-update"], { message: "client.connect.appUpdateRequired", topic: "appVersion" }],
  [["site-update"], { message: "client.connect.siteUpdateRequired", topic: "appVersion" }],
  [["app_disconnected", "app_context_changed"], { message: "channel.error.appDisconnected", topic: "appConnection" }],
  [["app_request_timeout"], { message: "native.fail.requestTimeout", topic: "appConnection" }],
  [["site_not_approved"], { message: "client.sites.notAllowed", next: "client.sites.allow", topic: "app" }],
  [["room_host_offline"], { message: "channel.error.roomHostOffline", topic: "offline" }],
  [["room_code_ambiguous"], "room.entry.codeUnavailable"],
  [["room_access_required", "room_forbidden"], { message: "channel.error.roomAccessDenied", topic: "room" }],
  [["capture_targets_failed"], { message: "host.sourcePicker.failed", topic: "capture" }],
  [["watch_media_access_denied"], { message: "watch.mediaAccessDenied", topic: "webpage" }],
  [["watch_source_inspection_unavailable"], { message: "watch.sourceAccessRequired", topic: "webpage" }],
  [["watch_media_unplayable"], { message: "watch.sourceUnplayable", topic: "webpage" }],
  [["watch_media_timeout"], { message: "watch.forward.readTimeout", topic: "webpage" }],
  [["watch_page_closed", "page_player_closed", "watch_mpd_invalid", "invalid_watch_range_response",
    "watch_invalid_manifest", "watch_page_unavailable", "watch_media_unavailable", "watch_media_credentials_unavailable",
    "watch_media_changed", "watch_media_truncated", "watch_resource_unavailable", "watch_source_unavailable",
    "watch_source_failed", "watch_source_changed", "watch_source_retired"], { message: "watch.forward.sourceUnavailable", topic: "webpage" }],
  [["attachment_unavailable", "file_unavailable", "file_source_unavailable"], { message: "channel.attachment.sourceUnavailable", topic: "attachment" }],
  [["unsupported_storage_version", "unsupported_domain_checkpoint"], { message: "channel.error.unsupportedStorageVersion", topic: "storage" }],
  [["unknown_outcome"], "channel.error.unknownOutcome"],
  [["room_busy", "capture_pending", "storage_busy"], "channel.error.busy"],
  [["room_creation_restricted"], "channel.error.roomCreationRestricted"],
  [["hosting_mode_unavailable"], "channel.error.hostingModeUnavailable"],
  [["user_online"], "channel.people.hideOfflineOnline"],
  [["unknown_user"], "channel.people.hideOfflineUnavailable"],
  [["file_transfer_interrupted"], { message: "channel.attachment.transferInterrupted", topic: "attachment" }],
  [["file_storage_full"], { message: "channel.attachment.storageFull", topic: "attachment" }],
  [["file_storage_unavailable"], "channel.attachment.storageUnavailable"],
  [["saved_receipt_not_stored"], "channel.attachment.savedReceiptNotStored"],
  [["saved_copy_missing"], "channel.attachment.savedCopyMissing"],
  [["reveal_saved_copy_failed"], "channel.attachment.revealSavedFailed"],
  [["download_failed"], "channel.attachment.saveFailed"],
  [["file_offer_failed"], "channel.attachment.fileOfferFailed"],
  [["preview_only"], "channel.error.previewOnly"],
  [["peer_transport_unavailable"], { message: "channel.error.peerTransportUnavailable", topic: "webrtcBlocked" }],
  [["webassembly_unavailable"], "channel.error.webassemblyUnavailable"],
  [["room_runtime_unavailable"], "channel.error.roomRuntimeUnavailable"],
  [["browser_update_required"], "channel.error.browserUpdateRequired"],
  [["page_update_required"], "channel.error.pageUpdateRequired"],
  [["directory_storage_failed"], "channel.error.directoryStorageFailed"],
  [["room_data_removal_unconfirmed"], "room.settings.roomDataRemovalUnconfirmed"],
  [["hosted_room_deletion_failed"], "room.settings.hostedRoomDeletionFailed"],
  [["domain_restore_local_required"], "channel.error.domainRestoreLocalRequired"],
  [["domain_restore_unconfirmed"], "channel.error.domainRestoreUnconfirmed", true],
  [["domain_restored_connection_failed"], "channel.error.domainRestoredConnectionFailed", true],
  [["room_created_connection_failed"], "room.create.committedReconnect", true],
  [["room_creation_unconfirmed"], "room.create.unconfirmed", true],
  [["room_restore_unconfirmed"], "channel.error.roomRestoreUnconfirmed", true],
  [["room_restore_acceptance_unconfirmed"], "channel.error.roomRestoreAcceptanceUnconfirmed", true],
  [["room_restored_connection_failed"], "channel.error.roomRestoredConnectionFailed", true],
  [["room_host_unavailable", "stale_backup"], "channel.error.backupStateUnavailable"],
  [["backup_identity_not_saved"], "channel.error.backupIdentityNotSaved"],
  [["backup_identity_required"], "channel.error.backupIdentityRequired"],
  [["backup_room_mismatch"], "channel.error.backupRoomMismatch"],
  [["restore_scratch_limit"], "channel.error.restoreScratchLimit"],
  [["backup_room_not_admitted"], "channel.error.backupRoomNotAdmitted"],
  [["unsupported_backup_version"], "channel.error.unsupportedBackupVersion"],
  [["backup_content_limit"], t => t("channel.error.backupContentLimit", { option: t("room.backup.includeFiles") })],
  [["expected_room_copy"], "channel.error.expectedRoomCopy"],
  [["invalid_room_copy"], "channel.error.invalidRoomCopy"],
  [["invalid_backup", "invalid_backup_entries", "unsupported_backup_entry", "backup_record_too_large",
    "invalid_backup_identity", "invalid_backup_content", "invalid_backup_history", "invalid_backup_history_order",
    "backup_content_not_in_history", "backup_content_mismatch"], "channel.error.backupInvalid"],
  [["external_input_unavailable"], "channel.error.externalInputUnavailable"],
  [["external_video_offer_unsupported"], "channel.error.externalVideoOfferUnsupported"],
  [["external_video_format_unsupported"], unsupportedVideoMessage],
  [["external_input_failed"], "channel.error.externalInputFailed"],
  [["watch_media_decode_failed"], "watch.decodeFailed"],
  [["watch_live_position_unavailable"], "watch.livePositionUnavailable"],
  [["watch_live_timeline_unsupported", "watch_live_timeline_unavailable", "watch_timeline_changed",
    "watch_live_hls_atomic_read_required", "watch_live_hls_timeline_unsupported"], "watch.liveUnsupported"],
  [["watch_media_unsupported", "watch_mp4_mse_unavailable"], "watch.playbackUnsupported"],
  [["watch_mpd_unsupported", "watch_indexed_unsupported", "invalid_watch_index", "watch_live_hls_unsupported",
    "watch_media_encryption_unsupported", "watch_media_encoding_unsupported", "watch_media_range_unsupported",
    "watch_media_size_unavailable", "watch_manifest_extension_unsupported", "watch_manifest_limit",
    "watch_resource_limit", "watch_mp4_parse_failed"], "watch.forward.unsupported"],
  [["watch_source_busy", "watch_read_busy"], "watch.forward.busy"],
  [["watch_source_already_active"], "watch.forward.active"],
  [["watch_peer_unavailable"], "watch.forward.failed"],
  [["watch_peer_requires_secure_context"], "watch.forward.secure"],
  [["watch_update_failed"], "watch.updateFailed"],
  [["invalid_watch_url"], "client.bookmarks.invalidAddress"],
  [["watch_path_unavailable"], "channel.error.roomCommunicationFailed", true],
  [["invalid_title"], "channel.error.invalidTitle"],
  [["default_profile_save_failed"], "client.launcher.defaultProfileSaveFailed"],
  [["capture_failed"], { message: "channel.error.captureFailed", topic: "shareStart" }],
  [["capture_audio_failed"], { message: "channel.error.captureAudioFailed", topic: "noSound" }],
  [["voice_noise_processing_failed"], "voice.noise.failed"],
  [["voice_noise_processing_unsupported"], "voice.noise.unsupported"],
  [["voice_gate_failed"], "voice.mode.failed"],
  [["voice_microphone_secure_context_required"], { message: "voice.error.microphoneUnavailable", topic: "permissions" }],
  [["voice_microphone_permission_denied", "microphone_authorization_cancelled"], { message: "voice.error.microphoneDenied", topic: "permissions" }],
  [["unsupported_encoding_execution", "capture_encoding_unsupported"], { message: "channel.error.captureEncodingUnsupported", topic: "shareStart" }],
  [["capture_codec_unsupported"], { message: "channel.error.captureCodecUnsupported", topic: "shareStart" }],
  [["capture_codec_not_negotiated"], "channel.error.captureCodecNotNegotiated"],
  [["video_codec_unsupported"], { message: "channel.error.videoCodecUnsupported", topic: "shareStart" }],
  [["owner_mismatch"], "channel.error.ownerMismatch"],
  [["room_host_conflict", "room_storage_in_use"], { message: "channel.error.roomHostConflict", topic: "manageRoom" }],
  [["room_unavailable", "room_not_found", "invalid_room_id"], "channel.error.roomUnavailable"],
  [["invalid_room_password"], "channel.error.invalidRoomPassword"],
  [["rate_limited"], "remote.reason.retry"],
  [["password_failed"], "channel.error.setRoomPasswordFailed"],
  [["invalid_owner_key"], "channel.error.invalidOwnerKey"],
  [["invalid_credential"], "channel.error.invalidCredential"],
  [["session_expired"], "channel.error.sessionExpired", true],
  [["forbidden"], "channel.error.forbidden"],
  [["incomplete_history"], "channel.error.incompleteHistory"],
  [["message_unavailable"], "channel.error.messageUnavailable"],
  [/credential|unauthorized|join_required/i, "channel.error.identityUnverified"],
  [/permission|denied|notallowed/i, { message: "channel.error.deviceAccessDenied", topic: "permissions" }],
  [/request_timeout/, "channel.error.requestTimeout", true],
  [/room_(path_unavailable|delivery_unavailable|control_busy)|peer_data_unavailable|data_channel_(unavailable|busy)/, "channel.error.roomCommunicationFailed", true],
  [/(capture|camera|microphone|source_audio)_unavailable|notfound|notreadable/i, "channel.error.deviceUnavailable"],
  [/disconnect|closed|offline/i, "channel.error.disconnected", true],
];

/** A failure as the interface presents it. */
export interface ChannelErrorCopy {
  code: string;
  message: ErrorMessage;
  diagnosis: ChannelDiagnosis | null;
  connectionHelp: boolean;
  /** The failing owner's own words, such as a system error, folded away for a technical reader. */
  detail?: string;
}

export function channelErrorCopy(code: string | null | undefined, fallback: CopyKey = "channel.error.actionFailed"): ChannelErrorCopy | null {
  if (!code) return null;
  const rule = errorRules.find(([codes]) => codes instanceof RegExp ? codes.test(code) : codes.includes(code));
  const copy = rule?.[1] ?? fallback;
  return { code, message: typeof copy === "object" ? copy.message : copy,
    diagnosis: typeof copy === "object" ? copy : null, connectionHelp: rule?.[2] === true };
}

export type ChannelErrorInput = string | ChannelErrorCopy | null;

/** Name a watch-start timeout with where to verify whether watching opened before retrying. */
export function watchTimeoutError(error: ChannelErrorInput): ChannelErrorInput;
export function watchTimeoutError(error: ChannelErrorInput | undefined): ChannelErrorInput | undefined;
export function watchTimeoutError(error: ChannelErrorInput | undefined): ChannelErrorInput | undefined {
  if (typeof error !== "string") return error;
  const copy = channelErrorCopy(error);
  if (copy?.message !== "channel.error.requestTimeout") return error;
  return { ...copy, message: "channel.error.watchRequestTimeout" };
}

/** Copy and recovery guidance describe the same current failure, without owning recovery. */
export function channelErrorPresentation(error: ChannelErrorInput, t: Translate,
  fallback?: CopyKey, unsupportedVideoFormat?: UnsupportedVideoFormat): ChannelErrorPresentation {
  const copy = typeof error === "string" ? channelErrorCopy(error, fallback) : error;
  if (!copy) return { message: null, connectionHelp: true };
  const message = typeof copy.message === "function" ? copy.message(t, unsupportedVideoFormat) : t(copy.message);
  return { message, connectionHelp: copy.connectionHelp };
}
