import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChannelSession } from "./session";
import type { ChannelController } from "./types";

declare global {
  interface Window { __channelGate?: { session: ChannelSession; snapshot: () => ReturnType<ChannelSession["getSnapshot"]> } }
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
    setDirectory(previous => next === undefined && users.every(user => previous.ids.includes(user.id)) ? previous : {
      ...previous, ids: [...new Set([...previous.ids, ...users.map(user => user.id)])],
      ...(next !== undefined && { next, status: undefined }),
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
  return { ids: directory.ids, next: directory.next, loading: directory.status === "loading", failed: directory.status === "failed", load };
}

export function useChannel(): ChannelController {
  const [session] = useState(() => new ChannelSession());
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => {
    const accept = () => {
      void session.acceptInvitation().catch(() => {});
    };
    window.addEventListener("hashchange", accept);
    return () => window.removeEventListener("hashchange", accept);
  }, [session]);
  useEffect(() => {
    session.start();
    const close = () => session.close();
    const restored = (event: PageTransitionEvent) => { if (event.persisted) session.start(); };
    const returned = () => { if (document.visibilityState === "visible") { void session.resumeWatches(); } };
    window.addEventListener("pagehide", close);
    window.addEventListener("pageshow", restored);
    window.addEventListener("focus", returned);
    window.addEventListener("storage", session.refreshReadMarkers);
    document.addEventListener("visibilitychange", returned);
    if (import.meta.env.DEV) window.__channelGate = { session, snapshot: session.getSnapshot };
    return () => {
      window.removeEventListener("pagehide", close);
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("focus", returned);
      window.removeEventListener("storage", session.refreshReadMarkers);
      document.removeEventListener("visibilitychange", returned);
      if (window.__channelGate?.session === session) delete window.__channelGate;
      session.close();
    };
  }, [session]);
  return { ...view,
    prepareWatchPage: session.prepareWatchPage, watchPage: session.watchPage, selectWatchPage: session.selectWatchPage, selectWatchBrowserSource: session.selectWatchBrowserSource, focusWatch: session.focusWatch, focusWatchPage: session.focusWatchPage,
    inspectWatchMpdSource: session.inspectWatchMpdSource, selectWatchMpdSource: session.selectWatchMpdSource, selectWatchIndexedSource: session.selectWatchIndexedSource, selectWatchForwardSource: session.selectWatchForwardSource,
    watchMediaChoices: session.watchMediaChoices, setWatchByteSource: session.setWatchByteSource,
    prepareWatchEmbed: session.prepareWatchEmbed, watchPreview: session.watchPreview,
    watchEmbedPreparation: session.watchEmbedPreparation,
    startWatch: session.startWatch, watchTogether: session.watchTogether, startPageWatch: session.startPageWatch, confirmWatchPreview: session.confirmWatchPreview, discardWatchPreview: session.discardWatchPreview, joinWatch: session.joinWatch, leaveWatch: session.leaveWatch, cancelWatchPage: session.cancelWatchPage,
    stopWatch: session.stopWatch, setWatchPlayback: session.setWatchPlayback, resumeWatch: session.resumeWatch,
    setScreenBufferTarget: session.setScreenBufferTarget,
    queryProfiles: session.queryProfiles, loadProfiles: session.loadProfiles,
    setConversationPopout: session.setConversationPopout,
    setFeedbackSound: session.setFeedbackSound, previewFeedbackSound: session.previewFeedbackSound,
    setFeedbackClip: session.setFeedbackClip,
    setQuality: session.setQuality,
    setVideoCodecMode: session.setVideoCodecMode,
    setEncodingExecution: session.setEncodingExecution, screenEncodingExecution: session.screenEncodingExecution,
    screenQuality: session.screenQuality, setScreenQuality: session.setScreenQuality,
    screenCodec: session.screenCodec,
    setScreenPaused: session.setScreenPaused,
    setScreenTitle: session.setScreenTitle,
    setScreenDirectLimit: session.setScreenDirectLimit,
    sourceAudio: session.sourceAudio, setSourceAudio: session.setSourceAudio,
    sourceMicrophone: session.sourceMicrophone, setSourceMicrophone: session.setSourceMicrophone,
    sourceMicrophones: session.sourceMicrophones,
    activateApp: session.activateApp,
    browse: session.browse, sendMessage: session.sendMessage, discardMessageRetry: session.discardMessageRetry, updateProfile: session.updateProfile, updateDomain: session.updateDomain, setRoomCreationPolicy: session.setRoomCreationPolicy,
    markRead: session.markRead, loadMessage: session.loadMessage, findUnreadMessage: session.findUnreadMessage,
    editMessage: session.editMessage, deleteMessage: session.deleteMessage, purgeRoomHistory: session.purgeRoomHistory,
    clearLocalRoomCache: session.clearLocalRoomCache,
    roomTopology: session.roomTopology, connectionMetrics: session.connectionMetrics, appConnectionMetrics: session.appConnectionMetrics,
    hostMediaTargets: session.hostMediaTargets, clearHostMedia: session.clearHostMedia,
    exportDomainBackup: session.exportDomainBackup, restoreDomainBackup: session.restoreDomainBackup,
    createRoom: session.createRoom, updateRoom: session.updateRoom, deleteRoom: session.deleteRoom, enterRoom: session.enterRoom,
    setForwardingLimit: session.setForwardingLimit,
    appRelayCapacity: session.appRelayCapacity, setAppRelayOverride: session.setAppRelayOverride,
    nativeRoomOpenFailure: session.nativeRoomOpenFailure,
    roomBackupAvailable: session.roomBackupAvailable, exportRoomBackup: session.exportRoomBackup, restoreRoomBackup: session.restoreRoomBackup,
    exportRoomCopy: session.exportRoomCopy, inspectRoomCopy: session.inspectRoomCopy, importRoomCopy: session.importRoomCopy,
    invitationPending: session.invitationPending, createRoomInvite: session.createRoomInvite, getRoomInvite: session.getRoomInvite, revokeRoomAccess: session.revokeRoomAccess,
    attachments: session.attachments, loadHistory: session.loadHistory, loadLatestHistory: session.loadLatestHistory,
    startScreen: session.startScreen, cameraPreviews: session.cameraPreviews,
    nativeSources: session.nativeSources, nativePreview: session.nativePreview, startNativeScreen: session.startNativeScreen,
    externalInput: session.externalInput, startExternalScreen: session.startExternalScreen, cancelExternalScreen: session.cancelExternalScreen,
    nativeCaptureRequest: session.nativeCaptureRequest,
    nativeCaptureSelection: session.nativeCaptureSelection,
    sourceSelectionCommitting: session.sourceSelectionCommitting,
    browserCapturePreparation: session.browserCapturePreparation,
    cancelScreenSelection: session.cancelScreenSelection,
    stopScreen: session.stopScreen, watch: (publicationId, reportError) => session.watch(publicationId, undefined, undefined, reportError), unwatch: session.unwatch, retryPicture: session.retryPicture, screenPresentation: session.screenPresentation, screenPlaybackError: session.screenPlaybackError,
    inputPolicy: session.inputPolicy, inputDecide: session.inputDecide, inputSimultaneous: session.inputSimultaneous, inputShortcut: session.inputShortcut,
    joinVoice: session.joinVoice, leaveVoice: session.leaveVoice, setMuted: session.setMuted, canUnmute: session.canUnmute,
    toggleVoiceShortcut: session.toggleVoiceShortcut, voiceMicrophonePending: session.voiceMicrophonePending, voiceBusy: session.voiceBusy,
    voiceActivity: session.voiceActivity,
    setInputVolume: session.setInputVolume, setListeningVolume: session.setListeningVolume,
    microphones: session.microphones, configureVoiceInput: session.configureVoiceInput,
    setMicrophoneMode: session.setMicrophoneMode, setActivationThreshold: session.setActivationThreshold,
    talk: session.talk, microphoneLevel: session.microphoneLevel,
    setVoiceVolume: session.setVoiceVolume, setVoiceMuted: session.setVoiceMuted,
    setDeafened: session.setDeafened, clearError: session.clearError, reconnect: session.reconnect, joinAsNewIdentity: session.joinAsNewIdentity,
  };
}
