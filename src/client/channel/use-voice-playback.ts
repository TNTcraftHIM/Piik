import { liveAudioTrack } from "../media/viewer-playback";
import { useEffect, useLayoutEffect, useReducer, useRef } from "react";
import { receivedVoicePublications } from "./presentation";
import type { ChannelController } from "./types";
import type { ChannelPublication, ChannelSnapshot } from "./protocol";

export function canHearVoice(state: ChannelSnapshot, sessionId: string | null, { roomId, sessionId: speaker }: ChannelPublication): boolean {
  return state.voice.some(voice => voice.roomId === roomId && voice.sessionId === speaker && !voice.muted)
    && state.voice.some(voice => voice.roomId === roomId && voice.sessionId === sessionId && !voice.deafened);
}

/** One player per microphone. Keep it running silently while muted so queued audio
 *  does not delay the next word when the listener turns sound back on. */
export function voicePlaybackPublications(state: ChannelSnapshot | null, sessionId: string | null,
  streams: ReadonlyMap<string, MediaStream>, previous: readonly string[] = []): ChannelPublication[] {
  if (!state) return [];
  const rank = (publication: ChannelPublication) => Number(canHearVoice(state, sessionId, publication)) * 2 + Number(previous.includes(publication.id));
  const selected = new Map<string, ChannelPublication>();
  for (const publication of receivedVoicePublications(state, sessionId, streams)) {
    const track = liveAudioTrack(streams.get(publication.id));
    if (publication.paused || !track || track.muted || !track.enabled) continue;
    if (!state.voice.some(member => member.roomId === publication.roomId && member.sessionId === publication.sessionId)) continue;
    const other = selected.get(publication.sessionId);
    if (!other || rank(publication) > rank(other)) selected.set(publication.sessionId, publication);
  }
  return [...selected.values()];
}

export function voiceOutput(channel: Pick<ChannelController, "state" | "sessionId" | "listeningVolume" | "voicePlaybackByUser">, publication: ChannelPublication) {
  const personal = channel.voicePlaybackByUser.get(publication.userId);
  return {
    volume: channel.listeningVolume * (personal?.volume ?? 1),
    muted: !channel.state || !canHearVoice(channel.state, channel.sessionId, publication) || !!personal?.muted,
  };
}

export const VOICE_STATUS_LABEL = {
  joining: "channel.voiceDock.voiceConnecting",
  connected: "channel.voiceDock.voiceConnected",
  joined: "channel.voiceDock.voiceJoined",
} as const;

export type RoomVoiceStatus = keyof typeof VOICE_STATUS_LABEL;
export type VoiceRendering = "playing" | { retry(): void };

/** The voices a listening member of the room should hear: live publications of its other unmuted members. */
export function roomVoiceCandidates(state: ChannelSnapshot, sessionId: string | null, roomId: string): ChannelPublication[] {
  const members = state.voice.filter(voice => voice.roomId === roomId);
  const self = members.find(voice => voice.sessionId === sessionId);
  if (!self || self.deafened) return [];
  const speakers = new Set(members.filter(voice => voice.sessionId !== sessionId && !voice.muted).map(voice => voice.sessionId));
  return state.publications.filter(publication => publication.kind === "voice" && publication.roomId === roomId
    && !publication.paused && speakers.has(publication.sessionId));
}

/** The voices this listener asked for and does not hear yet. A room's connecting line is about the first of them. */
export function waitingVoicePublications(state: ChannelSnapshot, sessionId: string | null, roomId: string,
  renderingBySpeaker: ReadonlyMap<string, VoiceRendering>): ChannelPublication[] {
  return roomVoiceCandidates(state, sessionId, roomId).filter(publication => state.subscriptions.includes(publication.id)
    && renderingBySpeaker.get(publication.sessionId) === undefined);
}

/** Every voice heard in the room comes over a connection that is down for the moment. */
export function voicesInterrupted(channel: Pick<ChannelController, "sessionId" | "receiveStage">, state: ChannelSnapshot, roomId: string,
  renderingBySpeaker: ReadonlyMap<string, VoiceRendering>): boolean {
  const heard = roomVoiceCandidates(state, channel.sessionId, roomId).filter(publication => renderingBySpeaker.get(publication.sessionId) === "playing");
  return heard.length > 0 && heard.every(publication => channel.receiveStage(publication.id)?.interrupted);
}

/** One microphone can render through its publication in a sibling room. */
export function roomVoiceStatus(state: ChannelSnapshot, sessionId: string | null, roomId: string,
  renderingBySpeaker: ReadonlyMap<string, VoiceRendering>): RoomVoiceStatus {
  if (roomVoiceCandidates(state, sessionId, roomId).some(publication => renderingBySpeaker.get(publication.sessionId) === "playing")) return "connected";
  return waitingVoicePublications(state, sessionId, roomId, renderingBySpeaker).length ? "joining" : "joined";
}

/** Retain the current audible publication without choosing or changing any route. */
export function useVoicePlayback(state: ChannelSnapshot | null, sessionId: string | null, streams: ReadonlyMap<string, MediaStream>) {
  const previous = useRef<readonly string[]>([]);
  const [trackRevision, changed] = useReducer(value => value + 1, 0);
  const publications = voicePlaybackPublications(state, sessionId, streams, previous.current);
  const selected = publications.map(publication => publication.id);
  useLayoutEffect(() => { previous.current = selected; });
  useEffect(() => {
    const candidates = new Set(receivedVoicePublications(state, sessionId, streams).map(publication => streams.get(publication.id)!));
    const tracks = new Set([...candidates].flatMap(stream => stream.getAudioTracks()));
    for (const stream of candidates) {
      stream.addEventListener("addtrack", changed); stream.addEventListener("removetrack", changed);
    }
    for (const track of tracks) for (const event of ["mute", "unmute", "ended"]) track.addEventListener(event, changed);
    return () => {
      for (const stream of candidates) {
        stream.removeEventListener("addtrack", changed); stream.removeEventListener("removetrack", changed);
      }
      for (const track of tracks) for (const event of ["mute", "unmute", "ended"]) track.removeEventListener(event, changed);
    };
  }, [state?.voice, state?.publications, state?.subscriptions, sessionId, streams, trackRevision]);
  return publications;
}
