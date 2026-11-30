import { describe, expect, it } from "vitest";
import { diagnoseChannelFact } from "../src/client/ui/diagnosis";
import { channelErrorPresentation } from "../src/client/ui/error-presentation";
import { roomOpenFailure } from "../src/client/channel/types";

describe("diagnosis using the current operation", () => {
  it.each([
    [["domain_update_required"], "channel.error.domainUpdateRequired", "appVersion"],
    [["app-update"], "client.connect.appUpdateRequired", "appVersion"],
    [["site-update"], "client.connect.siteUpdateRequired", "appVersion"],
    [["app_disconnected", "app_context_changed"], "channel.error.appDisconnected", "appConnection"],
    [["app_request_timeout"], "native.fail.requestTimeout", "appConnection"],
    [["site_not_approved"], "client.sites.notAllowed", "app", "client.sites.allow"],
    [["room_host_offline"], "channel.error.roomHostOffline", "offline"],
    [["room_access_required", "room_forbidden"], "channel.error.roomAccessDenied", "room"],
    [["capture_targets_timeout", "capture_targets_failed"], "host.sourcePicker.failed", "capture"],
    [["watch_media_access_denied"], "watch.mediaAccessDenied", "webpage"],
    [["watch_source_inspection_unavailable"], "watch.sourceAccessRequired", "webpage"],
    [["watch_media_unplayable"], "watch.sourceUnplayable", "webpage"],
    [["watch_media_timeout"], "watch.forward.readTimeout", "webpage"],
    [["watch_page_closed", "page_player_closed", "watch_mpd_invalid", "invalid_watch_range_response",
      "watch_invalid_manifest", "watch_page_unavailable", "watch_media_unavailable", "watch_media_credentials_unavailable",
      "watch_media_changed", "watch_media_truncated", "watch_resource_unavailable", "watch_source_unavailable",
      "watch_source_failed", "watch_source_changed", "watch_source_retired"], "watch.forward.sourceUnavailable", "webpage"],
    [["attachment_unavailable", "file_unavailable", "file_source_unavailable"], "channel.attachment.sourceUnavailable", "attachment"],
    [["unsupported_storage_version", "unsupported_domain_checkpoint"], "channel.error.unsupportedStorageVersion", "storage"],
    [["unknown_outcome"], "channel.error.unknownOutcome"],
    [["room_busy", "capture_pending", "storage_busy"], "channel.error.busy"],
    [["room_creation_restricted"], "channel.error.roomCreationRestricted"],
    [["room_limit"], "channel.error.roomLimit"],
    [["file_transfer_interrupted"], "channel.attachment.transferInterrupted"],
    [["file_storage_full"], "channel.attachment.storageFull"],
    [["file_storage_unavailable"], "channel.attachment.storageUnavailable"],
    [["saved_copy_missing"], "channel.attachment.savedCopyMissing"],
    [["reveal_saved_copy_failed"], "channel.attachment.revealSavedFailed"],
    [["download_failed"], "channel.attachment.saveFailed"],
    [["file_offer_failed"], "channel.attachment.fileOfferFailed"],
    [["preview_only"], "channel.error.previewOnly"],
    [["peer_transport_unavailable"], "channel.error.peerTransportUnavailable"],
    [["webassembly_unavailable"], "channel.error.webassemblyUnavailable"],
    [["room_runtime_unavailable"], "channel.error.roomRuntimeUnavailable"],
    [["page_update_required"], "channel.error.pageUpdateRequired"],
    [["channel_full"], "channel.error.channelFull"],
    [["directory_storage_failed"], "channel.error.directoryStorageFailed"],
    [["room_data_removal_unconfirmed"], "room.settings.roomDataRemovalUnconfirmed"],
    [["hosted_room_deletion_failed"], "room.settings.hostedRoomDeletionFailed"],
    [["domain_restore_unconfirmed"], "channel.error.domainRestoreUnconfirmed", true],
    [["domain_restored_connection_failed"], "channel.error.domainRestoredConnectionFailed", true],
    [["room_created_connection_failed"], "room.create.committedReconnect", true],
    [["room_creation_unconfirmed"], "room.create.unconfirmed", true],
    [["room_restore_unconfirmed"], "channel.error.roomRestoreUnconfirmed", true],
    [["room_restored_connection_failed"], "channel.error.roomRestoredConnectionFailed", true],
    [["room_host_unavailable", "stale_backup"], "channel.error.backupStateUnavailable"],
    [["backup_identity_not_saved"], "channel.error.backupIdentityNotSaved"],
    [["backup_identity_required"], "channel.error.backupIdentityRequired"],
    [["backup_room_mismatch"], "channel.error.backupRoomMismatch"],
    [["restore_scratch_limit"], "channel.error.restoreScratchLimit"],
    [["backup_room_not_admitted"], "channel.error.backupRoomNotAdmitted"],
    [["unsupported_backup_version"], "channel.error.unsupportedBackupVersion"],
    [["backup_content_limit"], "channel.error.backupContentLimit"],
    [["expected_room_copy"], "channel.error.expectedRoomCopy"],
    [["invalid_room_copy"], "channel.error.invalidRoomCopy"],
    [["invalid_backup_entries", "unsupported_backup_entry", "backup_record_too_large", "invalid_backup_identity",
      "invalid_backup_content", "invalid_backup_history", "invalid_backup_history_order", "backup_content_not_in_history",
      "backup_content_mismatch"], "channel.error.backupUnreadable"],
    [["external_input_unavailable"], "channel.error.externalInputUnavailable"],
    [["external_video_offer_unsupported"], "channel.error.externalVideoOfferUnsupported"],
    [["external_video_format_unsupported"], "channel.error.externalVideoFormatUnsupported"],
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
    [["invalid_title"], "channel.error.invalidTitle"],
    [["capture_failed"], "channel.error.captureFailed"],
    [["capture_audio_failed"], "channel.error.captureAudioFailed"],
    [["voice_noise_processing_failed"], "voice.noise.failed"],
    [["voice_noise_processing_unsupported"], "voice.noise.unsupported"],
    [["voice_gate_failed"], "voice.mode.failed"],
    [["voice_microphone_permission_denied", "microphone_authorization_cancelled"], "voice.error.microphoneDenied"],
    [["unsupported_encoding_execution"], "channel.error.captureEncodingUnsupported"],
    [["capture_codec_unsupported"], "channel.error.captureCodecUnsupported"],
    [["video_codec_unsupported"], "channel.error.videoCodecUnsupported"],
    [["owner_mismatch"], "channel.error.ownerMismatch"],
    [["room_host_conflict", "room_storage_in_use"], "channel.error.roomHostConflict"],
    [["room_unavailable", "room_not_found", "invalid_room_id"], "channel.error.roomUnavailable"],
    [["invalid_room_password"], "channel.error.invalidRoomPassword"],
    [["rate_limited"], "remote.reason.retry"],
    [["password_failed"], "channel.error.setRoomPasswordFailed"],
    [["room_access", "ROOM_FORBIDDEN", "room_access_invitation_denied"], "channel.error.roomAccessDenied"],
    [["invite", "invitation", "InvalidInvitationCredential"], "channel.error.invitationRequired"],
    [["invalid_owner_key"], "channel.error.invalidOwnerKey"],
    [["invalid_credential"], "channel.error.invalidCredential"],
    [["credential", "unauthorized", "join_required", "CredentialDenied"], "channel.error.identityUnverified"],
    [["session_expired"], "channel.error.sessionExpired", true],
    [["forbidden"], "channel.error.forbidden"],
    [["permission", "denied", "NotAllowedError", "permission_denied_request_timeout"], "channel.error.deviceAccessDenied"],
    [["watch_path_unavailable", "room_path_unavailable", "room_delivery_unavailable", "room_control_busy",
      "peer_data_unavailable", "data_channel_unavailable", "data_channel_busy", "request_timeout",
      "request_timeout_camera_unavailable"], "channel.error.roomCommunicationFailed", true],
    [["incomplete_history"], "channel.error.incompleteHistory"],
    [["message_unavailable"], "channel.error.messageUnavailable"],
    [["capture_unavailable", "camera_unavailable", "microphone_unavailable", "source_audio_unavailable",
      "NotFoundError", "NotReadableError", "CAMERA_UNAVAILABLE_OFFLINE"], "channel.error.deviceUnavailable"],
    [["disconnect", "disconnected", "closed", "offline", "TransportClosed"], "channel.error.disconnected", true],
    [["unknown_code", "watch_source_changed_extra", "bad_room_not_found", "REQUEST_TIMEOUT", "constructor"], "channel.error.actionFailed"],
    [[null, ""], null, true],
  ] as const)("presents %j with %s and its matching help", (...[codes, message, help, next]) => {
    for (const code of codes) {
      expect(channelErrorPresentation(code, key => key), String(code)).toEqual({ message, connectionHelp: help === true });
      expect(diagnoseChannelFact({ area: "error", code }), String(code)).toEqual(typeof help === "string"
        ? { message, topic: help, ...(next && { next }) } : null);
    }
  });

  it("uses the caller's fallback only for a nonempty, unrecognized error", () => {
    expect(channelErrorPresentation("unknown_code", key => key, "host.sourcePicker.failed"))
      .toEqual({ message: "host.sourcePicker.failed", connectionHelp: false });
    expect(channelErrorPresentation("", key => key, "host.sourcePicker.failed")).toEqual({ message: null, connectionHelp: true });
    expect(diagnoseChannelFact({ area: "error", code: undefined })).toBeNull();
  });

  it.each([
    ["approval", { message: "client.connect.found", next: "client.connect.open", topic: "app" }],
    ["unavailable", { message: "client.connect.unavailable", topic: "appConnection" }],
    ["domain_update_required", { message: "channel.error.domainUpdateRequired", topic: "appVersion" }],
    ["app-update", { message: "client.connect.appUpdateRequired", topic: "appVersion" }],
    ["site-update", { message: "client.connect.siteUpdateRequired", topic: "appVersion" }],
    ["idle", null], ["waking", null], ["busy", null], ["approving", null], ["ready", null],
  ] as const)("diagnoses the App state %s", (state, diagnosis) => {
    expect(diagnoseChannelFact({ area: "app", state })).toEqual(diagnosis);
  });

  it.each([
    ["in_use", { message: "room.unopened.inUse", next: "room.unopened.closeOtherApp", topic: "manageRoom" }],
    ["ambiguous", { message: "room.unopened.ambiguous", next: "room.unopened.moveCopies", topic: "manageRoom" }],
    ["unsupported_version", { message: "channel.error.unsupportedStorageVersion", topic: "storage" }],
    ["unreadable", { message: "room.unopened.unreadable", topic: "storage" }],
  ] as const)("diagnoses the room-open reason %s", (failure, diagnosis) => {
    expect(diagnoseChannelFact({ area: "roomOpen", failure })).toEqual(diagnosis);
  });

  it.each([[3, "screen.decodeFailed"], [4, "screen.unplayable"]] as const)("diagnoses screen playback error %s", (playbackError, message) => {
    expect(diagnoseChannelFact({ area: "screen", paused: false, playbackError }))
      .toEqual({ message, next: "screen.retryPicture", topic: "picture" });
  });

  it("distinguishes setting a password, requesting admission, and contention during a backup", () => {
    const message = (code: string) => channelErrorPresentation(code, key => key).message;
    expect(message("invalid_room_password")).toBe("channel.error.invalidRoomPassword");
    expect(message("password_failed")).toBe("channel.error.setRoomPasswordFailed");
    expect(message("room_access_required")).toBe("channel.error.roomAccessDenied");
    expect(message("rate_limited")).toBe("remote.reason.retry");
    expect(message("storage_busy")).toBe("channel.error.busy");
    expect(message("unknown_outcome")).toBe("channel.error.unknownOutcome");
    expect(message("room_storage_in_use")).toBe("channel.error.roomHostConflict");
  });

  it("explains when an operation requires peer transport", () => {
    expect(channelErrorPresentation("peer_transport_unavailable", key => key)).toEqual({
      message: "channel.error.peerTransportUnavailable", connectionHelp: false,
    });
  });
  it.each([
    ["app-update", "client.connect.appUpdateRequired"],
    ["site-update", "client.connect.siteUpdateRequired"],
    ["domain_update_required", "channel.error.domainUpdateRequired"],
  ] as const)("shows which side to update for the source picker's %s error", (code, key) => {
    expect(channelErrorPresentation(code, value => value, "host.sourcePicker.failed").message).toBe(key);
  });

  it("offers the local approval page when discovery succeeds, and asserts denied access only on an explicit refusal", () => {
    expect(diagnoseChannelFact({ area: "app", state: "approval" })).toMatchObject({ message: "client.connect.found", next: "client.connect.open" });
    expect(diagnoseChannelFact({ area: "app", state: "approving" })).toBeNull();
    expect(channelErrorPresentation("site_not_approved", key => key).message).toBe("client.sites.notAllowed");
    expect(diagnoseChannelFact({ area: "app", state: "unavailable" })).toMatchObject({ message: "client.connect.unavailable", topic: "appConnection" });
    expect(diagnoseChannelFact({ area: "app", state: "app-update" })).toMatchObject({ message: "client.connect.appUpdateRequired", topic: "appVersion" });
  });

  it("keeps admission and the selected picture's retry separate", () => {
    expect(diagnoseChannelFact({ area: "error", code: "room_access_required" })?.topic).toBe("room");
    expect(diagnoseChannelFact({ area: "error", code: "ice_failed" })).toBeNull();
    expect(diagnoseChannelFact({ area: "screen", paused: false, deliveryFailed: true })?.message).toBe("diagnosis.noPicture");
    expect(diagnoseChannelFact({ area: "screen", paused: true, deliveryFailed: true })).toBeNull();
    expect(diagnoseChannelFact({ area: "screen", paused: false, deliveryFailed: false })).toBeNull();
  });

  it("explains that watching continues while awaiting a picture without offering a retry, and lets failures and pause take precedence", () => {
    expect(diagnoseChannelFact({ area: "screen", paused: false, waitingForInput: true }))
      .toEqual({ message: "diagnosis.waitingForPicture", topic: "picture" });
    expect(diagnoseChannelFact({ area: "screen", paused: false, waitingForInput: true, deliveryFailed: true }))
      .toMatchObject({ message: "diagnosis.noPicture", next: "screen.retryPicture" });
    expect(diagnoseChannelFact({ area: "screen", paused: false, waitingForInput: true, playbackError: 3 })?.message).toBe("screen.decodeFailed");
    expect(diagnoseChannelFact({ area: "screen", paused: true, waitingForInput: true })).toBeNull();
    expect(diagnoseChannelFact({ area: "screen", paused: false, waitingForInput: false })).toBeNull();
  });

  it("keeps source permissions, failed reads and incompatible storage tied to their own operations", () => {
    expect(diagnoseChannelFact({ area: "error", code: "watch_media_access_denied" })?.message).toBe("watch.mediaAccessDenied");
    expect(diagnoseChannelFact({ area: "error", code: "watch_media_timeout" })).toMatchObject({ message: "watch.forward.readTimeout", topic: "webpage" });
    expect(diagnoseChannelFact({ area: "error", code: "capture_targets_failed" })?.topic).toBe("capture");
    expect(diagnoseChannelFact({ area: "error", code: "unsupported_storage_version" })?.topic).toBe("storage");
    expect(diagnoseChannelFact({ area: "error", code: "unsupported_backup_version" })).toBeNull();
  });

  it("names why a room this device holds could not open, from what the Browser store reports", () => {
    expect(roomOpenFailure(new Error("unsupported_storage_version"))).toBe("unsupported_version");
    for (const error of [new Error("invalid_room_policy"), new Error("owner_mismatch"), new Error("storage_failed"),
      new DOMException("Unreadable", "UnknownError"), "invalid_request"]) expect(roomOpenFailure(error)).toBe("unreadable");
    expect(diagnoseChannelFact({ area: "roomOpen", failure: "unsupported_version" }))
      .toEqual({ message: "channel.error.unsupportedStorageVersion", topic: "storage" });
    expect(diagnoseChannelFact({ area: "roomOpen", failure: "unreadable" })).toEqual({ message: "room.unopened.unreadable", topic: "storage" });
  });
});
