import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { inspectRoomArchive } from "./backup-archive";
import type { InvitationRefusal } from "./room-admission";
import { recordArchive, type RestoreAsCreator } from "./room-archives";
import { liveSound } from "../media/live-sound";
import { ChannelSession } from "./session";
import { channelReplyTimeout } from "./channel-requests";
import type { ChannelAccount, ChannelController } from "./types";

declare global {
  interface Window { __channelGate?: { session: ChannelSession; snapshot: () => ReturnType<ChannelSession["getSnapshot"]> } }
}

/** Reads the names and pictures that the rows in view still lack. */
export function useProfileAvatars(ids: readonly string[] | undefined, profiles: ChannelController["profiles"] | undefined,
  loadProfiles: ChannelController["loadProfiles"] | undefined) {
  const shown = useRef<Set<string> | undefined>(undefined);
  const pending = useRef<{ next?: () => void } | null>(null);
  useEffect(() => {
    if (!ids || !profiles || !loadProfiles) { shown.current = undefined; return; }
    const inView = new AbortController();
    // Keep only the latest visible set while a batch is in flight.
    const readVisible = () => {
      // A fresh array or a directory update does not mean the row came back into view.
      const missing = ids.filter(id => {
        const user = profiles.get(id);
        return !user || user.avatarUnread === "waiting" || user.avatarUnread === "failed" && !shown.current?.has(id);
      });
      shown.current = new Set(ids);
      if (!missing.length) return;
      const read: { next?: () => void } = {};
      pending.current = read;
      void loadProfiles(missing, inView.signal).catch(() => {}).finally(() => {
        pending.current = null;
        read.next?.();
      });
    };
    if (pending.current) {
      pending.current.next = readVisible;
    } else {
      readVisible();
    }
    return () => { inView.abort(); if (pending.current) pending.current.next = undefined; };
  }, [ids, profiles, loadProfiles]);
}

const emptyDirectory: { ids: string[]; next?: string | null; status?: "loading" | "failed" } = { ids: [] };

/** Replace the query object when its scope changes. The cursor is undefined until the first page succeeds. */
export function useProfileDirectory(queryProfiles: ChannelController["queryProfiles"], query: { query?: string } | null, known?: readonly { id: string }[]) {
  const [directory, setDirectory] = useState({ query, ...emptyDirectory });
  if (directory.query !== query) setDirectory({ query, ...emptyDirectory });
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [query]);
  function merge(users: readonly { id: string }[], next?: string | null) {
    setDirectory(previous => {
      const ids = new Set(previous.ids);
      for (const user of users) ids.add(user.id);
      if (next === undefined && ids.size === previous.ids.length) return previous;
      return { ...previous, ids: [...ids], ...(next !== undefined && { next, status: undefined }) };
    });
  }
  useEffect(() => { if (known?.length) merge(known); }, [query, known]);
  async function load() {
    if (!query || request.current) return;
    const current = request.current = new AbortController();
    setDirectory(previous => ({ ...previous, status: "loading" }));
    try {
      const page = await queryProfiles(directory.next ? { ...query, after: directory.next } : query, current.signal);
      if (!current.signal.aborted) merge(page.profiles, page.nextCursor);
    } catch { if (!current.signal.aborted) setDirectory(previous => ({ ...previous, status: "failed" })); }
    finally { if (request.current === current) request.current = null; }
  }
  // A query is settled once its first page arrives or fails: before that, an empty list is not an answer.
  return { ids: directory.ids, next: directory.next, loading: directory.status === "loading", failed: directory.status === "failed",
    settled: !query || directory.next !== undefined || directory.status === "failed", load };
}

interface RestoreOperation {
  key: "room-backup" | "domain-backup";
}

export function useChannel(initialSession?: ChannelSession, onInvitationRefused?: InvitationRefusal): ChannelController {
  const [session, setSession] = useState(() => initialSession ?? new ChannelSession(undefined, onInvitationRefused));
  const active = useRef<ChannelSession | null>(session);
  const present = useRef(true);
  const resume = useRef<{ account: ChannelAccount; manual?: boolean } | null>(null);
  const [manualError, setManualError] = useState<string | null>(null);
  const restore = useRef<RestoreOperation | null>(null);
  const [pendingRestore, setPendingRestore] = useState<RestoreOperation | null>(null);
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);

  function retire() {
    const child = active.current;
    if (!child) return;
    resume.current ??= { account: child.account() };
    active.current = null;
    if (child.getSnapshot().connection !== "closed") child.close();
  }

  function install(account: ChannelAccount) {
    const child = new ChannelSession(account, onInvitationRefused);
    active.current = child;
    setSession(child);
    return child;
  }

  function resumePage(explicit = false) {
    const wanted = resume.current;
    if (!present.current || restore.current || active.current || !wanted || (wanted.manual && !explicit)) return;
    resume.current = null;
    if (explicit) setManualError(null);
    install(wanted.account).start();
  }

  const reconnect = () => {
    if (!present.current) return;
    // During a restore only its new session, which has no state before its Welcome, may connect again: it keeps the
    // restored identity's admission, and the restore itself is not sent again.
    if (restore.current && active.current?.getSnapshot().state !== null) return;
    if (active.current) active.current.reconnect();
    else resumePage(true);
  };

  useEffect(() => {
    present.current = true;
    if (active.current) active.current.start();
    else resumePage();
    const close = () => {
      present.current = false;
      if (restore.current) retire();
      else active.current?.close();
    };
    const accept = () => { void active.current?.acceptInvitation().catch(() => {}); };
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      present.current = true;
      if (active.current && !restore.current) active.current.start();
      else resumePage();
    };
    // A page shown again, or a network that came back, may follow a loss the socket never reported.
    // Visibility and focus can announce the same return. Losing either starts a new one.
    let foreground = Symbol();
    const left = () => { foreground = Symbol(); };
    const returned = () => {
      if (document.visibilityState !== "visible") return left();
      active.current?.wake();
      void active.current?.resumeWatches("refresh", foreground);
    };
    const online = () => active.current?.wake();
    // A connection can also be lost while the page stays in view. Phoenix's client checks its own every 30 seconds,
    // which is also the liveness read's deadline, so one check at most is waiting.
    const beat = setInterval(() => active.current?.checkLiveness(), channelReplyTimeout);
    const stopListening = liveSound.listen(async tracks => active.current?.soundCounts(tracks));
    const refresh = (event: StorageEvent) => active.current?.refreshReadMarkers(event);
    window.addEventListener("hashchange", accept);
    window.addEventListener("pagehide", close);
    window.addEventListener("pageshow", restored);
    window.addEventListener("blur", left);
    window.addEventListener("focus", returned);
    window.addEventListener("online", online);
    window.addEventListener("storage", refresh);
    document.addEventListener("visibilitychange", returned);
    return () => {
      clearInterval(beat);
      stopListening();
      window.removeEventListener("hashchange", accept);
      window.removeEventListener("pagehide", close);
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("blur", left);
      window.removeEventListener("focus", returned);
      window.removeEventListener("online", online);
      window.removeEventListener("storage", refresh);
      document.removeEventListener("visibilitychange", returned);
      present.current = false;
      restore.current = null;
      active.current?.close();
    };
  }, []);
  useEffect(() => {
    if (import.meta.env.DEV) window.__channelGate = { session, snapshot: session.getSnapshot };
    return () => { if (window.__channelGate?.session === session) delete window.__channelGate; };
  }, [session]);

  async function restoring<T>(key: RestoreOperation["key"], work: (current: () => void) => Promise<T>): Promise<T> {
    if (!present.current || session !== active.current) throw new Error("disconnected");
    if (restore.current) throw new Error("operation_pending");
    const op = { key };
    restore.current = op;
    setPendingRestore(op);
    const current = () => { if (restore.current !== op) throw new Error("disconnected"); };
    try { return await recordArchive(key === "domain-backup" ? "channel-restore" : "room-restore", undefined, () => work(current)); }
    catch (error) {
      // The dialog that asked closes with the session a restore replaces. From then on the page itself says what failed.
      if (restore.current === op && active.current !== session && error instanceof Error) setManualError(error.message);
      throw error;
    }
    finally { if (restore.current === op) { restore.current = null; setPendingRestore(null); resumePage(); } }
  }

  const restoreDomainBackup: ChannelController["restoreDomainBackup"] = file => restoring("domain-backup", current =>
    session.withDomainBackup(async () => {
      const prepared = await session.prepareDomainRestore(file);
      current();
      retire();
      try { await prepared.submit(); }
      catch (error) {
        current();
        if (error instanceof Error && error.message === "domain_restore_unconfirmed") resume.current!.manual = true;
        throw error;
      }
      current();
      session.retireReplacedAdmission(prepared.identity);
      resume.current = { account: prepared.account };
      if (!present.current) throw new Error("domain_restored_connection_failed");
      const next = install(prepared.account);
      resume.current = null;
      setManualError(null);
      try {
        await next.withDomainBackup(() => next.admitArchive(prepared.identity));
        current();
        if (active.current !== next) throw new Error("disconnected");
      } catch (cause) {
        current();
        if (active.current === next) {
          retire();
          resume.current!.manual = true;
        }
        throw new Error("domain_restored_connection_failed", { cause });
      }
      const { name, icon, askUnnamedMemberName } = next.getSnapshot().state!.channel;
      return { name, icon, askUnnamedMemberName };
    }));

  const restoreRoomBackup: ChannelController["restoreRoomBackup"] = (file, roomId) => restoring("room-backup", current => {
    const asCreator: RestoreAsCreator = async (identity, installRoom) => {
      current();
      retire();
      const next = install({ roomId: "" });
      const retainCreator = () => {
        current();
        next.commitCreator();
        session.retireReplacedAdmission(identity);
        resume.current = active.current === next ? null : { account: next.account() };
      };
      try {
        return await next.roomArchiveAction(roomId, async () => {
          await next.admitArchive(identity);
          current();
          if (active.current !== next) throw new Error("disconnected");
          return installRoom(next, retainCreator);
        });
      } catch (error) {
        current();
        if (resume.current && active.current === next) retire();
        throw error;
      }
    };
    return session.installRoomBackup(file, roomId, asCreator);
  });
  const clearError = useCallback(() => {
    setManualError(null);
    session.clearError();
  }, [session]);
  const pending = pendingRestore ? new Set([...view.pending, pendingRestore.key]) : view.pending;
  // A request about the tunnel node's address names the one shown.
  const tunnel = view.tunnelAddress;
  // Keep the confirming panel's lifetime through pending notifications and batch continuations.
  const cacheLifetime = session.attachments.cacheLifetime;
  return { ...view, pending, error: manualError ?? view.error,
    shareTargets: session.shareTargets, soundCarrier: session.soundCarrier,
    prepareWatchPage: session.prepareWatchPage, chooseCurrentWatchPage: session.chooseCurrentWatchPage, watchPage: session.watchPage, selectWatchPage: session.selectWatchPage, selectWatchSource: session.selectWatchSource, focusWatch: session.focusWatch, focusWatchPage: session.focusWatchPage,
    openOriginalPage: session.openOriginalPage, originalPage: session.originalPage, chooseOriginalPageVideo: session.chooseOriginalPageVideo, focusOriginalPage: session.focusOriginalPage,
    inspectWatchMpdSource: session.inspectWatchMpdSource,
    watchMediaChoices: session.watchMediaChoices, setWatchByteSource: session.setWatchByteSource,
    watchPreview: session.watchPreview,
    watchEmbedPreparation: session.watchEmbedPreparation, watchSwitching: session.watchSwitching,
    watchTogether: session.watchTogether, watchFile: session.watchFile, startPageWatch: session.startPageWatch, confirmWatchPreview: session.confirmWatchPreview, discardWatchPreview: session.discardWatchPreview, joinWatch: session.joinWatch, leaveWatch: session.leaveWatch, cancelWatchPage: session.cancelWatchPage,
    stopWatch: session.stopWatch, setWatchPlayback: session.setWatchPlayback, resumeWatch: session.resumeWatch,
    setScreenBufferTarget: session.setScreenBufferTarget,
    loadRemovableRooms: session.loadRemovableRooms,
    revokeRoomRestore: session.revokeRoomRestore,
    queryProfiles: session.queryProfiles, profileNames: session.profileNames, loadProfiles: session.loadProfiles,
    setConversationPopout: session.setConversationPopout,
    setFeedbackSound: session.setFeedbackSound, previewFeedbackSound: session.previewFeedbackSound,
    setFeedbackClip: session.setFeedbackClip,
    setQuality: session.setQuality,
    setVideoCodecMode: session.setVideoCodecMode,
    setCaptureOptions: session.setCaptureOptions,
    setEncodingExecution: session.setEncodingExecution, screenEncodingExecution: session.screenEncodingExecution,
    screenEncodingExecutionEditable: session.screenEncodingExecutionEditable, setScreenEncodingExecution: session.setScreenEncodingExecution,
    screenQuality: session.screenQuality, setScreenQuality: session.setScreenQuality,
    screenCodec: session.screenCodec, setScreenCodec: session.setScreenCodec,
    setScreenPaused: session.setScreenPaused,
    setScreenTitle: session.setScreenTitle,
    setScreenDirectLimit: session.setScreenDirectLimit,
    sourceAudio: session.sourceAudio, setSourceAudio: session.setSourceAudio,
    sourceMicrophone: session.sourceMicrophone, setSourceMicrophone: session.setSourceMicrophone,
    sourceMicrophones: session.sourceMicrophones,
    activateApp: session.activateApp,
    retryTemporaryAddress: view.temporaryAddress ? () => session.temporaryAddressAction("retry") : undefined,
    replaceTemporaryAddress: view.temporaryAddress ? () => session.temporaryAddressAction("replace") : undefined,
    cancelTemporaryAddress: view.temporaryAddress ? () => session.temporaryAddressAction("cancel") : undefined,
    retryTunnelAddress: tunnel ? (joinKey?: string) => session.tunnelAddressAction(tunnel, "retry", joinKey) : undefined,
    renewTunnelAddress: tunnel ? () => session.tunnelAddressAction(tunnel, "renew") : undefined,
    browse: session.browse, dismissEnded: session.dismissEnded, reopenRoom: session.reopenRoom, restoreHostedRooms: session.restoreHostedRooms, sendMessage: session.sendMessage, discardMessageRetry: session.discardMessageRetry, updateProfile: session.updateProfile, hideOfflineMember: session.hideOfflineMember, updateDomain: session.updateDomain, setRoomCreationPolicy: session.setRoomCreationPolicy, setHostingMode: session.setHostingMode,
    markRead: session.markRead, loadMessage: session.loadMessage, findUnreadMessage: session.findUnreadMessage,
    editMessage: session.editMessage, deleteMessage: session.deleteMessage, purgeRoomHistory: session.purgeRoomHistory,
    clearLocalRoomCache: roomId => session.clearLocalRoomCache(roomId, cacheLifetime),
    roomTopology: session.roomTopology, connectionMetrics: session.connectionMetrics, appConnectionMetrics: session.appConnectionMetrics,
    hostMediaTargets: session.hostMediaTargets, clearHostMedia: session.clearHostMedia,
    exportDomainBackup: session.exportDomainBackup, restoreDomainBackup,
    createRoom: session.createRoom, updateRoom: session.updateRoom, deleteRoom: session.deleteRoom, enterRoom: session.enterRoom, enterRoomCode: session.enterRoomCode, issueRoomCode: session.issueRoomCode,
    setForwardingLimit: session.setForwardingLimit,
    appRelayCapacity: session.appRelayCapacity, setAppRelayOverride: session.setAppRelayOverride,
    nativeRoomOpenFailure: session.nativeRoomOpenFailure,
    roomBackupAvailable: session.roomBackupAvailable, exportRoomBackup: session.exportRoomBackup, restoreRoomBackup,
    exportRoomCopy: session.exportRoomCopy, inspectRoomArchive, importRoomCopy: session.importRoomCopy,
    createRoomInvite: session.createRoomInvite, getRoomInvite: session.getRoomInvite, revokeRoomAccess: session.revokeRoomAccess,
    attachments: session.attachments, loadHistory: session.loadHistory, loadLatestHistory: session.loadLatestHistory, leaveHistory: session.leaveHistory,
    startScreen: session.startScreen, cameraPreviews: session.cameraPreviews,
    nativeSources: session.nativeSources, nativePreview: session.nativePreview, startNativeScreen: session.startNativeScreen,
    externalInput: session.externalInput, prepareExternalScreen: session.prepareExternalScreen, releaseExternalScreen: session.releaseExternalScreen,
    startExternalScreen: session.startExternalScreen, cancelExternalScreen: session.cancelExternalScreen,
    nativeCaptureRequest: session.nativeCaptureRequest,
    nativeCaptureSelection: session.nativeCaptureSelection,
    sourceSelectionCommitting: session.sourceSelectionCommitting,
    browserCapturePreparation: session.browserCapturePreparation,
    cancelScreenSelection: session.cancelScreenSelection,
    stopScreen: session.stopScreen, watch: session.watch, unwatch: session.unwatch, retryPicture: session.retryPicture, screenPresentation: session.screenPresentation, screenPlaybackError: session.screenPlaybackError, sourceSound: session.sourceSound, setSourceSound: session.setSourceSound,
    screenPreviewFailure: session.screenPreviewFailure, clearScreenPreviewFailure: session.clearScreenPreviewFailure,
    inputPolicy: session.inputPolicy, inputDecide: session.inputDecide, inputSimultaneous: session.inputSimultaneous, inputShortcut: session.inputShortcut,
    joinVoice: session.joinVoice, leaveVoice: session.leaveVoice, setMuted: session.setMuted, canUnmute: session.canUnmute,
    toggleVoiceShortcut: session.toggleVoiceShortcut, voiceMicrophonePending: session.voiceMicrophonePending, voiceBusy: session.voiceBusy, pendingVoiceReadmission: session.pendingVoiceReadmission,
    voiceActivity: session.voiceActivity, voicePlaybackObservation: session.voicePlaybackObservation,
    setInputVolume: session.setInputVolume, setListeningVolume: session.setListeningVolume,
    microphones: session.microphones, configureVoiceInput: session.configureVoiceInput,
    setMicrophoneMode: session.setMicrophoneMode, setActivationThreshold: session.setActivationThreshold,
    talk: session.talk, microphoneLevel: session.microphoneLevel,
    setVoiceVolume: session.setVoiceVolume, setVoiceMuted: session.setVoiceMuted,
    setDeafened: session.setDeafened, clearError, reconnect, canReplaceAttempt: session.canReplaceAttempt, runtimeRetry: session.runtimeRetry,
  };
}
