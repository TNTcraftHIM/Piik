import { useCallback, useEffect, useEffectEvent, useState } from "react";
import type { ChannelController } from "../../channel/types";
import { roomName } from "../../channel/presentation";
import { canHearVoice, useVoicePlayback, type VoiceRendering } from "../../channel/use-voice-playback";
import { resolveVoiceDockControls } from "../../channel/voice-dock-controls";
import { VoicePlaybackContext } from "../../media/viewer-audio";
import { useKeyedSettingsAction } from "../../ui/use-settings-action";

/** This viewer's voice in the workspace: the rooms they talk in, the one the voice dock follows, joining the selected
    room, and the voices they hear with how each one renders. */
export function useRoomVoice(channel: ChannelController, roomId: string, owner: string, roomDocument?: Document) {
  const { state, sessionId, streams } = channel;
  const mine = state?.voice.filter(value => value.sessionId === sessionId) ?? [];
  const waiting = channel.pendingVoiceReadmission?.() ?? [];
  const intent = mine.length > 0 || waiting.length > 0;
  const joined = mine.some(value => value.roomId === roomId);
  const elsewhere = [...mine.map(value => value.roomId), ...waiting].some(id => id !== roomId);
  // The controls at hand are those of the room on screen: people mute in a hurry, for whom they are looking at.
  // A room without this person's voice leaves them with the last one that had it.
  const [focus, setFocus] = useState("");
  if (focus !== roomId && (joined || waiting.includes(roomId))) setFocus(roomId);
  const activity = resolveVoiceDockControls(channel, focus).activity;
  const voiceRoom = activity && roomName(activity.roomId, state);
  // A join reports here, not in a slot: membership arrives before the join settles and the slot moves with the room tool.
  // Each room keeps its own result, so a join that fails while another room is shown still says so in its room.
  const { errors: joinErrors, run: runJoin, clearError: clearJoinError } = useKeyedSettingsAction(owner, state?.channel.rooms);
  const joinRoom = (listenOnly: boolean) => {
    void runJoin(roomId, () => channel.joinVoice(roomId, listenOnly));
  };
  const playing = useVoicePlayback(state, sessionId, streams);
  const [rendering, setRendering] = useState(new Map<string, { stream: MediaStream; state: VoiceRendering }>());
  const reportRendering = useCallback((id: string, stream: MediaStream, state: VoiceRendering | undefined) => {
    setRendering(previous => {
      const current = previous.get(id);
      if ((state === undefined && current?.stream !== stream) || (current?.stream === stream && current.state === state)) return previous;
      const next = new Map(previous);
      if (state === undefined) next.delete(id);
      else next.set(id, { stream, state });
      return next;
    });
  }, []);
  const renderingBySpeaker = new Map<string, VoiceRendering>();
  const held: Exclude<VoiceRendering, "playing">[] = [];
  for (const publication of playing) {
    const current = rendering.get(publication.id);
    if (!current || current.stream !== streams.get(publication.id)) continue;
    // A press can restore listening and unlock the retained player in the same gesture.
    if (current.state !== "playing") held.push(current.state);
    if (state && canHearVoice(state, sessionId, publication)) renderingBySpeaker.set(publication.sessionId, current.state);
  }
  // A browser plays no sound before the page is pressed, and a call or a disconnected headset can pause it. The next press
  // or key anywhere on the page, or in the room's own window, starts the voices again.
  const resume = useEffectEvent(() => held.forEach(voice => voice.retry()));
  const holding = held.length > 0;
  useEffect(() => {
    if (!holding) return;
    const pressed = new AbortController(), options = { capture: true, signal: pressed.signal };
    for (const view of new Set([window, roomDocument?.defaultView ?? window])) {
      view.addEventListener("click", resume, options);
      view.addEventListener("keydown", resume, options);
    }
    return () => pressed.abort();
  }, [holding, roomDocument]);
  const [context] = useState(() => new VoicePlaybackContext());
  return { focus, roomId: activity?.roomId, roomName: voiceRoom, mine, intent, joined, elsewhere, joinError: joinErrors.get(roomId)?.code ?? null, dismissJoinError: () => clearJoinError(roomId), joinRoom, playing, reportRendering, renderingBySpeaker, context };
}

/** What the workspace's regions read of this viewer's voice and use to change it. */
export type RoomVoice = ReturnType<typeof useRoomVoice>;
