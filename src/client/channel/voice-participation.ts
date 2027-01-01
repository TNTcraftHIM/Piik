import { waitForConnectionOperation } from "../webrtc/connection-operation";
import { anySignal, BrowserUpdateRequired } from "../lib/abort-signal";
import { debugOperation } from "../lib/debug";
import { readRoomPreferences, saveRoomPreferences, type RoomPreferences } from "../lib/room-preferences";
import { audioInputConstraints } from "../media/audio-capture";
import { acquireUserMedia } from "../media/capture-stream";
import { createVoiceAudioContext, MicrophoneInput } from "../media/microphone-input";
import type { MicrophoneMode } from "../media/voice-gate";
import type { ChannelMedia } from "./media";
import type { ChannelCommand, ChannelRequest, ChannelSnapshot } from "./protocol";
import { voiceInputKey, type ChannelView } from "./types";
import type { VoiceToggleAction } from "./voice-shortcut-binding";
import { can, readableRoom } from "./protocol";

type VoiceInput = RoomPreferences["voiceInput"];
type VoiceTransmission = RoomPreferences["voiceTransmission"];
export type VoicePreferences = Pick<RoomPreferences, "voiceInput" | "voiceTransmission">;

/** This endpoint's voice in one room: what it asked for, and the publication carrying it. */
interface VoiceIntent {
  lifetime: AbortController;
  cancelInputWait?: () => void;
  readmission?: { capture?: VoiceCapture };
  publicationId: string | null;
  muted: boolean;
  deafened: boolean;
  joined?: boolean;
}

interface MicrophoneRequest {
  controller: AbortController;
  context: AudioContext | null;
  input: MicrophoneInput | null;
  promise?: Promise<MicrophoneInput>;
}

interface VoiceCapture { admitted: boolean; roomId: string; stream: MediaStream; microphone: MicrophoneInput }

/** What voice uses from the session, which keeps the connection, the media engine and the view. */
export interface VoiceSession {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  /** Aborts when the session releases its media. */
  lifetime(): AbortSignal;
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Hands the page a failure nobody waits for. The next start of the same work takes the notice away. */
  background(key: string, work: Promise<unknown>, stillWanted?: () => boolean): void;
  request: ChannelRequest;
  send(command: ChannelCommand): void;
  write(command: ChannelCommand): void;
  media(): Pick<ChannelMedia, "setLocal" | "takeLocal" | "removeLocal">;
  /** Whether the authority still lists this endpoint's voice publication in the room. */
  retained(roomId: string, id: string): boolean;
  /** Rethrows a publish failure, first withdrawing a publication its lost reply may have left behind. */
  withdrawLost(error: unknown, roomId: string, id: string, keepOnFailure?: () => boolean): never;
  /** Republishes the local projection of the current snapshot. */
  refresh(): void;
  levels(roomId: string): Promise<ReadonlyMap<string, number>>;
  /** The input preference changed, so the view must show it. */
  changed(): void;
  feedback?(sound: "voice-join" | "voice-leave" | "voice-mute" | "voice-unmute"): void;
  microphoneFailure(error: string | null): void;
}

// Keys in the session's pending set. Only this owner starts or reads them.
const roomKey = (roomId: string) => `voice:${roomId}`;

function microphoneConstraints(settings: VoiceInput): MediaStreamConstraints {
  return { audio: { ...audioInputConstraints(settings.processing !== "off"),
    ...(settings.processing === "enhanced" ? { noiseSuppression: false, channelCount: 1 } : {}),
    ...(settings.deviceId ? { deviceId: { exact: settings.deviceId } } : {}) }, video: false };
}

function captureVoiceMicrophone(settings: VoiceInput, signal: AbortSignal): Promise<MediaStream> {
  const requested = microphoneConstraints(settings);
  const complete = debugOperation("capture", "microphone", { requested });
  return acquireUserMedia(requested, signal).then(stream => {
    complete("applied", { trackId: stream.getAudioTracks()[0]?.id });
    return stream;
  }).catch(error => {
    complete(signal.aborted ? "cancelled" : "failed", {}, error);
    if (error instanceof DOMException && error.name === "NotAllowedError") throw new Error("voice_microphone_permission_denied");
    throw error;
  });
}

/**
 * Room voice for one Browser session. It owns each room's participation, the captures it
 * publishes, the input preference and the one microphone whose clones every room publishes,
 * and releases that microphone after its last consumer: a leave, a failed join, removal by
 * the authority or the end of a capture. Screen commentary captures its own microphone, and
 * the session keeps personal playback.
 */
export class VoiceParticipation {
  private readonly rooms = new Map<string, VoiceIntent>();
  private readonly local = new Map<string, VoiceCapture>();
  /** The rooms whose wait ended this person's voice there, until dismissed or retired. */
  readonly endedRooms = new Set<string>();
  /** Rooms that shared a failed microphone, until input returns or the last room leaves. */
  private readonly lostInput = new Set<string>();
  private readonly lastOn: Record<VoiceToggleAction, Set<string>> = { microphone: new Set(), listening: new Set() };
  private microphone: MicrophoneInput | null = null;
  private microphoneRequest: MicrophoneRequest | null = null;
  private talkPressed = false;
  private voicePreferences = {
    voiceInput: readRoomPreferences("voiceInput"),
    voiceTransmission: readRoomPreferences("voiceTransmission"),
  };

  constructor(private readonly session: VoiceSession) {}

  private get preference(): VoiceInput { return this.voicePreferences.voiceInput; }
  private get transmission(): VoiceTransmission { return this.voicePreferences.voiceTransmission; }

  preferences(): Readonly<VoicePreferences> { return this.voicePreferences; }

  /** Another page may have changed other fields. Persist only the edited ones, and keep showing what this page's microphone does. */
  private savePreferences(edited: { voiceInput?: Partial<VoiceInput>; voiceTransmission?: Partial<VoiceTransmission> }): void {
    const update = ({ voiceInput, voiceTransmission }: VoicePreferences): VoicePreferences => ({
      voiceInput: { ...voiceInput, ...edited.voiceInput }, voiceTransmission: { ...voiceTransmission, ...edited.voiceTransmission },
    });
    this.voicePreferences = update(this.voicePreferences);
    this.session.changed();
    saveRoomPreferences(update);
  }

  /** Whether this endpoint carries the publication as one of its captures. */
  hasCapture(id: string): boolean { return this.local.has(id); }

  /** Each capture and its tracks, for the debug report. */
  captures() {
    return [...this.local].map(([publicationId, capture]) => ({
      publicationId, roomId: capture.roomId, admitted: capture.admitted,
      tracks: capture.stream.getAudioTracks().map(track => ({ trackId: track.id, enabled: track.enabled, muted: track.muted, state: track.readyState })),
    }));
  }

  /** In this room, or in any room when none is given. */
  joined(roomId?: string): boolean { return roomId === undefined ? this.rooms.size > 0 : this.rooms.has(roomId); }

  /** A voice operation is pending in this room or, when none is given, anywhere, including an input change. */
  busy = (roomId?: string): boolean => {
    const { pending } = this.session.view();
    return roomId === undefined ? [...pending].some(key => key === voiceInputKey || key.startsWith("voice:")) : pending.has(roomKey(roomId));
  };

  join = (roomId: string, listenOnly = false): Promise<void> => this.session.action(roomKey(roomId), async () => {
    if (this.rooms.has(roomId)) return;
    const intent: VoiceIntent = { lifetime: new AbortController(), publicationId: null, muted: listenOnly, deafened: false };
    this.rooms.set(roomId, intent);
    try {
      const microphone = !listenOnly ? await this.waitForMicrophone(intent) : undefined;
      intent.lifetime.signal.throwIfAborted();
      await this.session.request({ type: "voice", roomId, joined: true, muted: intent.muted, deafened: intent.deafened }, { signal: intent.lifetime.signal });
      intent.lifetime.signal.throwIfAborted();
      if (!intent.muted && microphone) {
        const capture = microphone.stream.clone();
        const id = intent.publicationId = crypto.randomUUID();
        await this.publish(roomId, capture, microphone, id, intent.lifetime.signal);
        intent.lifetime.signal.throwIfAborted();
      }
      if (this.rooms.get(roomId) === intent) {
        intent.joined = true;
        this.refresh();
        this.session.feedback?.("voice-join");
      }
    } catch (error) {
      const left = this.rooms.get(roomId) !== intent;
      if (!left) this.forgetRoom(roomId);
      if (intent.publicationId) this.retire(intent.publicationId);
      this.refresh();
      if (left) throw new DOMException("Voice left", "AbortError");
      if (!(error instanceof BrowserUpdateRequired))
        void this.session.request({ type: "voice", roomId, joined: false, muted: true, deafened: false }).catch(() => {});
      throw error;
    }
  });

  leave = (roomId: string): Promise<void> => {
    const intent = this.rooms.get(roomId);
    const id = intent?.publicationId;
    const wasJoined = !!intent?.joined;
    this.forgetRoom(roomId);
    if (id) this.retire(id);
    this.refresh();
    if (wasJoined) this.session.feedback?.("voice-leave");
    // The row that asked is retired by the leave itself, so its failure is the page's.
    return this.unattended(roomId, this.sync(roomId));
  };

  diagnosticState() {
    return [...this.rooms].map(([roomId, intent]) => ({
      roomId, publicationId: intent.publicationId, muted: intent.muted, deafened: intent.deafened,
      microphonePending: this.microphonePending(roomId), readmissionPending: !!intent.readmission,
      retainingCapture: !!intent.readmission?.capture,
    }));
  }

  microphonePending = (roomId?: string): boolean => {
    if (roomId === undefined) return [...this.rooms.keys()].some(id => this.microphonePending(id));
    const intent = this.rooms.get(roomId);
    return !!intent && !intent.muted && (this.busy(roomId) || !!intent.readmission);
  };

  private forgetRoom(roomId: string): void {
    const intent = this.rooms.get(roomId);
    intent?.lifetime.abort();
    intent?.cancelInputWait?.();
    if (intent?.readmission?.capture && !(intent.publicationId && this.local.has(intent.publicationId))) {
      intent.readmission.capture.stream.getAudioTracks().forEach(track => track.stop());
    }
    this.rooms.delete(roomId);
    if (this.lostInput.delete(roomId) && !this.lostInput.size) this.session.microphoneFailure(null);
    this.lastOn.microphone.delete(roomId);
    this.lastOn.listening.delete(roomId);
  }

  toggleShortcut = (action: VoiceToggleAction): boolean => {
    const { state, sessionId } = this.session.view();
    const members = state?.voice.filter(member => member.sessionId === sessionId) ?? [];
    const on = new Set(members.filter(member => action === "microphone" ? !member.muted : !member.deafened)
      .map(member => member.roomId));
    // A joining room can already be waiting for permission before it appears in the snapshot.
    const closing = [...this.rooms.keys()].filter(roomId => on.has(roomId) || action === "microphone" && this.microphonePending(roomId));
    const set = action === "microphone" ? this.setMuted : this.setDeafened;
    if (closing.length) {
      // Apply the entire press before projecting which rooms are still on.
      let changed = false;
      for (const roomId of closing) {
        const intent = this.rooms.get(roomId)!;
        changed ||= !(action === "microphone" ? intent.muted : intent.deafened);
        this.setLocalControl(intent, action, true);
      }
      this.refresh();
      if (changed) this.session.feedback?.("voice-mute");
      for (const roomId of closing) void this.unattended(roomId, this.sync(roomId)).catch(() => {});
      return true;
    }
    const joined = [...this.rooms.keys()].filter(roomId => members.some(member => member.roomId === roomId));
    const remembered = joined.filter(roomId => this.lastOn[action].has(roomId));
    const targets = (remembered.length ? remembered : joined.slice(-1))
      .filter(roomId => action === "listening" || this.canUnmute(roomId));
    let played = false;
    const playOnce = () => {
      if (played) return;
      played = true;
      this.session.feedback?.("voice-unmute");
    };
    for (const roomId of targets) void this.unattended(roomId, set(roomId, false, playOnce)).catch(() => {});
    return targets.length > 0;
  };

  canUnmute = (roomId: string): boolean => {
    const intent = this.rooms.get(roomId);
    const view = this.session.view();
    const room = view.state?.channel.rooms.find(room => room.id === roomId);
    if (!intent || intent.readmission || !room || !can(room, "read")) return false;
    const stream = intent.publicationId ? this.local.get(intent.publicationId)?.stream : undefined;
    return !!stream?.getAudioTracks().some(track => track.readyState === "live")
      || view.connection === "connected" && room.available && !this.busy(roomId);
  };

  activity = async (roomId: string, localOnly = false): Promise<ReadonlyMap<string, number>> => {
    let view = this.session.view();
    const sessionId = view.sessionId;
    const intent = this.rooms.get(roomId);
    if (!sessionId || !intent || !readableRoom(view.state?.channel.rooms, roomId)) return new Map();
    const levels = new Map(localOnly ? [] : await this.session.levels(roomId));
    view = this.session.view();
    if (view.sessionId !== sessionId || this.rooms.get(roomId) !== intent
      || !view.state || !readableRoom(view.state.channel.rooms, roomId)) return new Map();
    for (const id of levels.keys()) if (id === sessionId || intent.deafened
      || !view.state.voice.some(voice => voice.roomId === roomId && voice.sessionId === id && !voice.muted)) levels.delete(id);
    const capture = intent.publicationId ? this.local.get(intent.publicationId) : undefined;
    if (!intent.muted && capture?.roomId === roomId && capture.microphone.transmitting
      && capture.stream.getAudioTracks().some(track => track.readyState === "live" && track.enabled)) {
      levels.set(sessionId, capture.microphone.level());
    }
    return levels;
  };

  /** The one writer of a room track's `enabled`: a track is cloned open, and every later change of `muted` comes through here. */
  private setLocalControl(intent: VoiceIntent, action: VoiceToggleAction, off: boolean): MediaStream | undefined {
    if (action === "listening") {
      intent.deafened = off;
      return;
    }
    intent.muted = off;
    if (off) intent.cancelInputWait?.();
    // A muted microphone opens no device, so the default may have moved meanwhile.
    void this.microphone?.follow();
    const stream = intent.readmission?.capture?.stream ?? (intent.publicationId ? this.local.get(intent.publicationId)?.stream : undefined);
    stream?.getAudioTracks().forEach(track => { track.enabled = !off; });
    return stream;
  }

  setMuted = (roomId: string, muted: boolean, feedback = this.session.feedback): Promise<void> => {
    const intent = this.rooms.get(roomId);
    if (!intent) return Promise.resolve();
    if (!muted && !this.canUnmute(roomId)) return Promise.reject(new Error("capture_unavailable"));
    const changed = intent.muted !== muted;
    const stream = this.setLocalControl(intent, "microphone", muted);
    this.refresh();
    if (!muted && !stream) return this.session.action(roomKey(roomId), async () => {
      try {
        const microphone = await this.waitForMicrophone(intent);
        if (!microphone) throw new DOMException("Microphone cancelled", "AbortError");
        if (this.rooms.get(roomId) !== intent || intent.muted) return;
        const capture = microphone.stream.clone();
        const id = intent.publicationId = crypto.randomUUID();
        await this.publish(roomId, capture, microphone, id, intent.lifetime.signal);
        intent.lifetime.signal.throwIfAborted();
        this.refresh();
        await this.session.request({ type: "voice", roomId, joined: true, muted: intent.muted, deafened: intent.deafened }, { signal: intent.lifetime.signal });
        if (changed && this.rooms.get(roomId) === intent && !intent.muted) feedback?.("voice-unmute");
      } catch (error) {
        const left = this.rooms.get(roomId) !== intent;
        // Publication succeeded but opening the microphone in the room did not.
        if (!left && intent.publicationId) this.retireEndedCapture(intent.publicationId, roomId);
        if (!left) { intent.publicationId = null; intent.muted = true; }
        this.refresh();
        if (left) throw new DOMException("Voice left", "AbortError");
        throw error;
      }
    });
    if (changed) feedback?.(muted ? "voice-mute" : "voice-unmute");
    return this.sync(roomId);
  };

  setDeafened = (roomId: string, deafened: boolean, feedback = this.session.feedback): Promise<void> => {
    const intent = this.rooms.get(roomId);
    if (!intent) return Promise.resolve();
    const changed = intent.deafened !== deafened;
    this.setLocalControl(intent, "listening", deafened);
    this.refresh();
    if (changed) feedback?.(deafened ? "voice-mute" : "voice-unmute");
    return this.sync(roomId);
  };

  setInputVolume = (volume: number): void => {
    this.microphone?.volume(volume);
    this.microphoneRequest?.input?.volume(volume);
    this.savePreferences({ voiceInput: { volume } });
  };

  /** A capture in progress applies the mode before it publishes, so this waits for it. */
  setMicrophoneMode = (mode: MicrophoneMode): Promise<void> => this.session.action(voiceInputKey, async () => {
    const signal = this.session.lifetime();
    // The pending capture reports its own failure.
    await this.microphoneRequest?.promise?.catch(() => {});
    signal.throwIfAborted();
    await this.microphone?.gate(mode);
    this.savePreferences({ voiceTransmission: { mode } });
  });

  setActivationThreshold = (activationThreshold: number): void => {
    this.microphone?.threshold(activationThreshold);
    this.microphoneRequest?.input?.threshold(activationThreshold);
    this.savePreferences({ voiceTransmission: { activationThreshold } });
  };

  talk = (pressed: boolean): void => {
    this.talkPressed = pressed;
    this.microphone?.press(pressed);
  };

  inputLevel = (): number | undefined => this.microphone?.level();

  configureInput = (settings: Partial<Pick<VoiceInput, "deviceId" | "processing">>): Promise<void> => this.session.action(voiceInputKey, async () => {
    // The pending capture reports its own failure, which another device may be the answer to.
    await this.microphoneRequest?.promise?.catch(() => {});
    const previous = this.preference;
    const voiceInput = { ...previous, ...settings };
    const input = this.microphone;
    if (input && (voiceInput.deviceId !== previous.deviceId || voiceInput.processing !== previous.processing)) {
      let captured: MediaStream | undefined = await captureVoiceMicrophone(voiceInput, input.signal);
      try {
        if (this.microphone !== input) throw new DOMException("Microphone capture cancelled", "AbortError");
        await input.configure(captured, voiceInput.processing === "enhanced");
        captured = undefined;
      } finally { captured?.getTracks().forEach(track => track.stop()); }
    }
    this.savePreferences({ voiceInput: settings });
  });

  /**
   * Follows an authority snapshot: an admitted capture whose publication is gone ends, and a room that no longer
   * lists this endpoint ends its participation unless a request for it is pending.
   */
  update(state: ChannelSnapshot): void {
    for (const [id, capture] of this.local) {
      if (capture.admitted && !state.publications.some(publication => publication.id === id)) this.retire(id);
    }
    const { sessionId } = this.session.view();
    for (const [roomId, intent] of this.rooms) {
      const member = state.voice.find(member => member.sessionId === sessionId && member.roomId === roomId);
      const { publicationId } = intent;
      if (intent.readmission) continue;
      if (!readableRoom(state.channel.rooms, roomId) || !member && !this.busy(roomId)) {
        this.forgetRoom(roomId);
        if (publicationId) this.retire(publicationId);
      }
    }
    this.release();
  }

  /** Re-sends voice state, in every room or in one, wherever the authority's record of this endpoint differs from local intent. */
  reconcile(state: ChannelSnapshot, roomId?: string): void {
    if (roomId !== undefined && this.busy(roomId)) return;
    const { sessionId } = this.session.view();
    for (const member of state.voice) {
      if (member.sessionId !== sessionId || (roomId !== undefined && member.roomId !== roomId)) continue;
      const intent = this.rooms.get(member.roomId);
      if (!intent || member.muted !== intent.muted || member.deafened !== intent.deafened)
        this.session.write({ type: "voice", roomId: member.roomId, joined: !!intent, muted: intent?.muted ?? true, deafened: intent?.deafened ?? false });
    }
  }

  /** This endpoint's own voice as local intent and live capture show it, ahead of the authority. */
  project(members: ChannelSnapshot["voice"]): ChannelSnapshot["voice"] {
    const { sessionId } = this.session.view();
    const microphone = new Set<string>(), listening = new Set<string>();
    const projected = members.flatMap(member => {
      if (member.sessionId !== sessionId) return [member];
      const intent = this.rooms.get(member.roomId);
      if (!intent) return [];
      const capture = intent.readmission?.capture ?? (intent.publicationId ? this.local.get(intent.publicationId) : undefined);
      const active = !intent.muted && capture?.admitted
        && capture.stream.getAudioTracks().some(track => track.readyState === "live" && track.enabled);
      if (active) microphone.add(member.roomId);
      if (!intent.deafened) listening.add(member.roomId);
      return [{ ...member, muted: !active, deafened: intent.deafened }];
    });
    if (microphone.size) this.lastOn.microphone = microphone;
    if (listening.size) this.lastOn.listening = listening;
    return projected;
  }

  private async publish(roomId: string, stream: MediaStream, microphone: MicrophoneInput, id: string, signal: AbortSignal, keepOnFailure?: () => boolean): Promise<string> {
    const capture: VoiceCapture = { roomId, stream, microphone, admitted: false };
    this.local.set(id, capture);
    this.session.media().setLocal(id, stream);
    try {
      if (!microphone.stream.active) throw new Error("microphone_unavailable");
      if (!keepOnFailure || !this.session.retained(roomId, id))
        await this.session.request({ type: "publish", publication: { id, roomId, kind: "voice" } }, { signal });
      signal?.throwIfAborted();
      if (this.local.get(id) !== capture) throw new DOMException("Capture cancelled", "AbortError");
      capture.admitted = true;
      return id;
    } catch (error) {
      if (this.local.get(id) === capture) {
        if (keepOnFailure?.()) {
          this.local.delete(id);
          this.session.media().takeLocal(id);
        } else this.retire(id);
      }
      return this.session.withdrawLost(error, roomId, id, keepOnFailure);
    }
  }

  private retire(id: string): void {
    this.local.delete(id);
    this.session.media().removeLocal(id);
    this.captureRetired(id);
  }

  /** A retired capture leaves the room that published it joined, muted. */
  private captureRetired(id: string): void {
    for (const intent of this.rooms.values()) {
      if (intent.publicationId === id) { intent.publicationId = null; intent.muted = true; }
    }
    this.release();
  }

  /** The microphone ended: retire what it published and stay in the room, muted. */
  private retireEndedCapture(id: string, roomId: string): void {
    const { state, sessionId } = this.session.view();
    const member = state?.voice.find(member => member.sessionId === sessionId && member.roomId === roomId);
    this.retire(id);
    this.session.send({ type: "unpublish", publicationId: id });
    if (member) this.session.send({ type: "voice", roomId, joined: true, muted: true, deafened: member.deafened });
  }

  /** Keep confirmed participation through a fresh session or, in these rooms, a new writer; listening owns no capture. */
  keepParticipation(previous: ChannelSnapshot | undefined, sessionId: string, take: (id: string) => void, rooms?: ReadonlySet<string>): void {
    for (const [roomId, intent] of this.rooms) {
      if (rooms && !rooms.has(roomId)) continue;
      const id = intent.publicationId;
      const source = intent.readmission?.capture ?? (id ? this.local.get(id) : undefined);
      const capture = source?.admitted && source.stream.getAudioTracks().some(track => track.readyState === "live") ? source : undefined;
      const joined = previous?.voice.some(member => member.roomId === roomId && member.sessionId === sessionId);
      if (!capture && !joined && !intent.readmission) {
        this.forgetRoom(roomId);
        continue;
      }
      intent.lifetime.abort();
      this.rooms.set(roomId, { lifetime: new AbortController(), publicationId: null, muted: capture ? intent.muted : true,
        deafened: intent.deafened, joined: true, readmission: { capture } });
      if (id && capture) {
        this.local.delete(id);
        take(id);
      }
    }
    this.release();
  }

  cancelReadmissions(rooms: ReadonlySet<string>): string[] {
    const stopped: string[] = [];
    for (const [id, intent] of this.rooms) if (intent.readmission && rooms.has(id)) {
      this.forgetRoom(id);
      if (intent.publicationId) this.retire(intent.publicationId);
      this.endedRooms.add(id);
      stopped.push(id);
    }
    if (stopped.length) this.release();
    return stopped;
  }

  pendingReadmission(): string[] {
    return [...this.rooms].filter(([, intent]) => intent.readmission).map(([roomId]) => roomId);
  }

  readmitParticipation(admit: (roomId: string, signal: AbortSignal, attempt: (current: () => boolean) => Promise<void>) => Promise<void>, failure: (error: unknown) => void, rooms?: ReadonlySet<string>): void {
    for (const [roomId, intent] of this.rooms) {
      if (!intent.readmission || rooms && !rooms.has(roomId)) continue;
      void (async () => {
        const signal = intent.lifetime.signal;
        try {
          await admit(roomId, signal, async current => {
            let joined = false;
            try {
              signal.throwIfAborted();
              const snapshot = this.session.snapshot();
              const sessionId = this.session.view().sessionId;
              const member = snapshot?.voice.find(value => value.roomId === roomId && value.sessionId === sessionId);
              const { muted, deafened } = intent;
              if (!member || member.muted !== muted || member.deafened !== deafened)
                await this.session.request({ type: "voice", roomId, joined: true, muted, deafened }, { signal });
              joined = true;
              signal.throwIfAborted();
              // Until a state lists this page, sync() sends nothing, so a press during the wait goes out here.
              if (current() && (muted !== intent.muted || deafened !== intent.deafened))
                this.session.send({ type: "voice", roomId, joined: true, muted: intent.muted, deafened: intent.deafened });
              const capture = intent.readmission?.capture;
              if (!current() || !capture) return;
              if (!capture.stream.getAudioTracks().some(track => track.readyState === "live")) throw new Error("microphone_unavailable");
              const id = intent.publicationId ??= crypto.randomUUID();
              try { await this.publish(roomId, capture.stream, capture.microphone, id, signal, () => !signal.aborted); }
              catch (error) {
                if (signal.aborted || intent.readmission?.capture === capture) throw error;
              }
            } catch (error) {
              // A lost reply may have left us joined at the writer. Only the
              // same intent on the same binding may withdraw that join.
              const uncertain = error instanceof Error && (error.message === "request_timeout" || error.message === "unknown_outcome");
              if ((joined || uncertain) && current() && !signal.aborted)
                this.session.send({ type: "voice", roomId, joined: false, muted: true, deafened: false });
              throw error;
            }
          });
          if (this.rooms.get(roomId) === intent) delete intent.readmission;
          this.session.refresh();
        } catch (error) {
          if (this.rooms.get(roomId) !== intent) return;
          this.forgetRoom(roomId);
          if (intent.publicationId) this.retire(intent.publicationId);
          this.release();
          failure(error);
          this.session.refresh();
        }
      })();
    }
  }

  /** The session released its media, the captures with it and a held talk key; a kept participation already holds its own. */
  forgetCaptures(): void {
    this.talkPressed = false;
    this.microphone?.press(false);
    this.local.clear();
  }

  close(): void {
    this.endedRooms.clear();
    this.talkPressed = false;
    for (const roomId of this.rooms.keys()) this.forgetRoom(roomId);
    this.release();
  }

  /** A change asked for by a key, or by a row that leaves with it, has no surface left to say that it failed. */
  private unattended(roomId: string, change: Promise<void>): Promise<void> {
    this.session.background(roomKey(roomId), change);
    return change;
  }

  private sync(roomId: string): Promise<void> {
    const intent = this.rooms.get(roomId);
    const { sessionId, connection } = this.session.view();
    // Listening can change while an unmute is still waiting for capture or publication.
    const member = this.session.snapshot()?.voice.find(value => value.roomId === roomId && value.sessionId === sessionId);
    if (intent?.cancelInputWait && !member) return Promise.resolve(); // The joining room will send its current controls.
    const muted = !intent || intent.muted || (!this.local.get(intent.publicationId ?? "")?.admitted && (member?.muted ?? true));
    const command = { type: "voice" as const, roomId, joined: !!intent, muted, deafened: intent?.deafened ?? false };
    if (connection !== "connected" || intent?.readmission && !member || !intent && !member && !this.session.snapshot()?.channel.rooms.some(room =>
      room.id === roomId && room.available)) return Promise.resolve();
    if (this.busy(roomId)) {
      // Local intent can stop a source while an earlier authority reply is pending.
      this.session.send(command);
      return Promise.resolve();
    }
    return this.session.action(roomKey(roomId), async () => {
      try { await this.session.request(command, { signal: intent?.lifetime.signal }); }
      catch (error) { if (!(error instanceof Error) || error.message !== "disconnected") throw error; }
    });
  }

  private refresh(): void {
    this.session.refresh();
    this.release();
  }

  /** Some room has its microphone on. */
  private get speaking(): boolean { return [...this.rooms.values()].some(intent => !intent.muted); }

  private release(): void {
    if (this.speaking) return;
    const request = this.microphoneRequest;
    this.microphoneRequest = null;
    request?.controller.abort();
    request?.input?.close();
    void request?.context?.close().catch(() => {});
    if (request) request.context = null;
    if ([...this.rooms.values()].some(intent => intent.publicationId || intent.readmission?.capture)) return;
    this.microphone?.close();
    this.microphone = null;
  }

  /** Each room can stop waiting for a shared permission prompt when its input intent ends. */
  private async waitForMicrophone(intent: VoiceIntent): Promise<MicrophoneInput | undefined> {
    const cancelled = new Promise<undefined>(resolve => { intent.cancelInputWait = () => resolve(undefined); });
    try { return await Promise.race([this.getMicrophone(), cancelled]); }
    finally { delete intent.cancelInputWait; }
  }

  private async getMicrophone(): Promise<MicrophoneInput> {
    if (this.microphone?.stream.active) return this.microphone;
    if (this.microphoneRequest) return this.microphoneRequest.promise!;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(globalThis.isSecureContext === false ? "voice_microphone_secure_context_required" : "microphone_unavailable");
    }
    const controller = new AbortController();
    const requestSignal = anySignal([this.session.lifetime(), controller.signal]);
    // Resume during the gesture, before device permission consumes activation.
    const context = createVoiceAudioContext(this.preference.processing === "enhanced");
    const resumed = context.resume().then(() => true, () => false);
    const request: MicrophoneRequest = { controller, context, input: null };
    request.promise = (async () => {
      let stream: MediaStream | undefined, input: MicrophoneInput | undefined;
      try {
        stream = await captureVoiceMicrophone(this.preference, requestSignal);
        requestSignal.throwIfAborted();
        if (stream.getAudioTracks()[0]?.readyState !== "live") throw new Error("microphone_unavailable");
        const ended = (error: string) => {
          if (captured.signal.aborted) return;
          if (request.input === captured) {
            controller.abort(new Error(error));
            captured.close();
            return;
          }
          for (const [roomId, intent] of this.rooms) {
            const capture = intent.readmission?.capture;
            if (!capture || capture.microphone !== captured) continue;
            this.lostInput.add(roomId);
            delete intent.readmission!.capture;
            intent.muted = true;
            if (!intent.publicationId || !this.local.has(intent.publicationId))
              capture.stream.getAudioTracks().forEach(track => track.stop());
          }
          for (const [id, capture] of this.local) {
            if (capture.microphone !== captured) continue;
            this.lostInput.add(capture.roomId);
            this.retireEndedCapture(id, capture.roomId);
          }
          captured.close();
          if (this.microphone === captured) this.microphone = null;
          this.refresh();
          if (this.lostInput.size) this.session.microphoneFailure(error);
        };
        // Its rooms stay joined and muted, as if the person had muted them, so the reason has to be said.
        const captured: MicrophoneInput = input = new MicrophoneInput(stream, context, this.preference.volume,
          () => this.preference.deviceId || !this.speaking ? undefined : signal => captureVoiceMicrophone(this.preference, signal), ended);
        request.input = captured;
        request.context = null;
        captured.onProcessingError = ended;
        await captured.configure(stream, this.preference.processing === "enhanced");
        // Push to talk and voice activation must hold before the first packet; a gate that fails stops the capture.
        captured.threshold(this.transmission.activationThreshold);
        await captured.gate(this.transmission.mode);
        const started = await waitForConnectionOperation(requestSignal, () => resumed);
        requestSignal.throwIfAborted();
        if (!started || !captured.stream.active) throw new Error("microphone_unavailable");
        captured.volume(this.preference.volume);
        if (this.transmission.mode === "push") captured.press(this.talkPressed);
        this.microphone = captured;
        request.input = null;
        if (this.lostInput.size) {
          this.lostInput.clear();
          this.session.microphoneFailure(null);
        }
        return captured;
      } catch (error) {
        if (input) input.close();
        else stream?.getTracks().forEach(track => track.stop());
        void request.context?.close().catch(() => {});
        request.context = null;
        requestSignal.throwIfAborted();
        throw error;
      }
    })().finally(() => {
      if (this.microphoneRequest === request) this.microphoneRequest = null;
      controller.abort();
    });
    this.microphoneRequest = request;
    return request.promise;
  }
}
