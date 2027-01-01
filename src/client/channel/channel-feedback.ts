import { isDocumentActive } from "../ui/document-active";
import { readRoomPreferences, saveRoomPreferences, subscribeRoomPreferences, type RoomPreferences } from "../lib/room-preferences";
import type { ContentReactionTarget, RoomInteraction } from "../lib/room-interactions";
import { isThrow } from "../../shared/room-interactions";
import type { ChannelRemoteControlState } from "./app-link";
import { FeedbackAudio, type FeedbackCue, type FeedbackSound } from "./feedback-audio";
import { validateCustomFeedbackClip } from "./feedback-clip";
import { can, type ChannelSnapshot, type ViewSource } from "./protocol";
import type { ChannelView } from "./types";

/** What feedback sounds use from the session, which keeps the view, the shown room and the room histories. */
export interface ChannelFeedbackPort {
  view(): ChannelView;
  closed(): boolean;
  /** The room the main page shows. */
  roomId(): string;
  voiceJoined(roomId: string): boolean;
  /** The author of a message in the room's loaded history. */
  messageAuthor(roomId: string, target: Extract<ContentReactionTarget, { messageSeq: number }>): string | undefined;
  /** The person sharing a source in the room. */
  reactionUser(source: ViewSource, roomId: string): string | undefined;
  patch(patch: Pick<ChannelView, "feedbackSound">): void;
}

/**
 * The page's feedback sounds. It owns the audio device, the custom clips being imported, the
 * listener for preference changes from other windows and the popout whose focus decides a
 * message's sound. The session opens it on its first connection and closes it with the page.
 */
export class ChannelFeedback {
  private feedbackAudio = new FeedbackAudio();
  private feedbackImports = new Map<FeedbackCue, symbol>();
  private releasePreferenceListener?: () => void;
  private conversationPopout: { roomId: string; document: Document } | null = null;

  constructor(private readonly session: ChannelFeedbackPort) {}

  setSound = (patch: Partial<RoomPreferences["feedbackSound"]>): void => {
    const update = (current: RoomPreferences["feedbackSound"]) => ({
      ...current, ...patch,
      ...(patch.muted && { muted: { ...current.muted, ...patch.muted } }),
      volume: Math.min(1, Math.max(0, patch.volume ?? current.volume)),
    });
    const saved = saveRoomPreferences(current => ({ feedbackSound: update(current.feedbackSound) }));
    this.applyFeedbackSound(saved ? readRoomPreferences("feedbackSound") : update(this.session.view().feedbackSound));
  };
  private applyFeedbackSound(feedbackSound: RoomPreferences["feedbackSound"]): void {
    this.session.patch({ feedbackSound });
    this.feedbackAudio.configure(feedbackSound);
    if (feedbackSound.enabled) this.feedbackAudio.activate();
  }
  preview = this.feedbackAudio.preview;
  setClip = async (cue: FeedbackCue, file: File | null): Promise<void> => {
    const operation = Symbol();
    this.feedbackImports.set(cue, operation);
    try {
      const clip = file ? await validateCustomFeedbackClip(file) : undefined;
      if (this.feedbackImports.get(cue) !== operation) throw new DOMException("Cancelled", "AbortError");
      const saved = saveRoomPreferences(({ feedbackSound }) => {
        const clips = { ...feedbackSound.clips };
        if (clip) clips[cue] = clip; else delete clips[cue];
        return { feedbackSound: { ...feedbackSound, clips } };
      });
      if (!saved) throw new Error("feedback_clip_storage_failed");
      this.applyFeedbackSound(readRoomPreferences("feedbackSound"));
    } finally { if (this.feedbackImports.get(cue) === operation) this.feedbackImports.delete(cue); }
  };

  setPopout = (roomId: string, document: Document | null): void => {
    this.conversationPopout = document ? { roomId, document } : null;
  };

  open(): void {
    this.releasePreferenceListener = subscribeRoomPreferences(() => this.applyFeedbackSound(readRoomPreferences("feedbackSound")));
    if (typeof window !== "undefined") this.session.patch({ feedbackSound: readRoomPreferences("feedbackSound") });
    this.feedbackAudio.configure(this.session.view().feedbackSound);
  }

  close(): void {
    this.feedbackImports.clear();
    this.controlNotice(null);
    this.releasePreferenceListener?.();
    this.releasePreferenceListener = undefined;
    this.feedbackAudio.close();
  }

  /** Only transitions into the pending set notify. No IDs survive an expired request. */
  remoteControlsDelta(
    previous: ReadonlyMap<string, ChannelRemoteControlState>,
    current: ReadonlyMap<string, ChannelRemoteControlState>,
  ): void {
    if (this.session.closed()) return;
    let pending = false;
    for (const [publication, state] of current) {
      const old = previous.get(publication);
      for (const request of state.requests) {
        if (request.state !== "pending") continue;
        pending = true;
        if (old === state || old?.requests.some(prior => prior.id === request.id && prior.state === "pending")) continue;
        this.controlNotice({ publication, peer: request.peerId, intent: request.intent });
        if (this.session.view().feedbackSound.enabled) this.feedbackAudio.play("remote-request");
        return;
      }
    }
    if (!pending && [...previous.values()].some(state => state.requests.some(request => request.state === "pending"))) {
      this.controlNotice(null);
    }
  }

  private controlNotice(request: { publication: string; peer: string; intent: string } | null): void {
    if (typeof window !== "undefined" && window.piikNativeWindow === "integrated" && window.top === window) {
      window.ipc?.postMessage(JSON.stringify({ kind: "controlnotice", request }));
    }
  }

  voice(sound: Extract<FeedbackSound, `voice-${string}`>): void {
    if (this.session.closed() || !this.session.view().feedbackSound.enabled) return;
    this.feedbackAudio.play(sound);
  }

  voiceDelta(previous: ChannelSnapshot, state: ChannelSnapshot, sessionId: string): void {
    if (this.session.closed() || !this.session.view().feedbackSound.enabled) return;
    let joined = false, left = false;
    for (const room of state.channel.rooms) {
      if (!room.available || !can(room, "read") || !this.session.voiceJoined(room.id)) continue;
      if (!previous.channel.rooms.some(prior => prior.id === room.id && prior.available)) continue;
      const selfBefore = previous.voice.some(member => member.roomId === room.id && member.sessionId === sessionId);
      const selfNow = state.voice.some(member => member.roomId === room.id && member.sessionId === sessionId);
      if (!selfBefore || !selfNow) continue;
      const before = new Set(previous.voice.filter(member => member.roomId === room.id && member.sessionId !== sessionId).map(member => member.sessionId));
      const now = new Set(state.voice.filter(member => member.roomId === room.id && member.sessionId !== sessionId).map(member => member.sessionId));
      for (const id of now) if (!before.has(id)) joined = true;
      for (const id of before) if (!now.has(id)) left = true;
    }
    if (joined) this.feedbackAudio.play("voice-join");
    else if (left) this.feedbackAudio.play("voice-leave");
  }

  interaction(roomId: string, event: RoomInteraction): void {
    const self = this.session.view().self?.id;
    if (this.session.closed() || !self || !this.session.view().feedbackSound.enabled || typeof document === "undefined" || typeof document.hasFocus !== "function") return;
    const popout = this.conversationPopout;
    const popoutFocused = popout?.roomId === roomId && isDocumentActive(popout.document);
    const mainActive = isDocumentActive(document);
    const viewingSameRoom = popoutFocused || (mainActive && this.session.roomId() === roomId);
    if (event.payload.kind === "chat") {
      if (event.sender.peerId === self) return;
      if (event.messageSeq !== undefined && event.messageSeq <= (this.session.view().readByRoom[roomId] ?? 0)) return;
      if (viewingSameRoom) return;
      if (event.mentionedUserIds?.includes(self)) this.feedbackAudio.play("message-mention");
      else if (!mainActive) this.feedbackAudio.play("message");
      else this.feedbackAudio.play("message-soft");
      return;
    }
    const roomVisible = popoutFocused || (!document.hidden && this.session.roomId() === roomId);
    if (!roomVisible) return;
    const reaction = event.payload.reaction;
    if (!isThrow(reaction)) {
      this.feedbackAudio.play(`reaction-${reaction}`);
      return;
    }
    const target = event.contentTarget;
    const recipient = target ? "messageSeq" in target
      ? this.session.messageAuthor(roomId, target)
      : this.session.reactionUser(target.source, roomId)
      : event.payload.targetPeerId ?? event.sender.peerId;
    if (event.sender.peerId === self || recipient === self) this.feedbackAudio.play(`throw-${reaction}`);
  }
}
