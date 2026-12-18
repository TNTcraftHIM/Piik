import { useCallback, useState } from "react";
import type { ChannelController } from "../../channel/types";
import { roomName } from "../../channel/presentation";
import { useVoicePlayback, type VoiceRendering } from "../../channel/use-voice-playback";
import { resolveVoiceDockControls } from "../../channel/voice-dock-controls";
import { VoicePlaybackContext } from "../../media/viewer-audio";
import { useSettingsAction } from "../../ui/use-settings-action";

/** This viewer's voice in the workspace: the rooms they talk in, the one the voice dock follows, joining the selected
    room, and the voices they hear with how each one renders. */
export function useRoomVoice(channel: ChannelController, roomId: string, roomKey: string) {
  const { state, sessionId, streams } = channel;
  const [focus, setFocus] = useState("");
  const activity = resolveVoiceDockControls(channel, focus).activity;
  const voiceRoom = activity && roomName(activity.roomId, state, channel.recoveringRooms);
  const mine = state?.voice.filter(value => value.sessionId === sessionId) ?? [];
  const intent = mine.length > 0 || (channel.pendingVoiceReadmission?.().length ?? 0) > 0;
  const joined = mine.some(value => value.roomId === roomId);
  // A join reports here, not in a slot: membership arrives before the join settles and the slot moves with the room tool.
  const join = useSettingsAction(true, roomKey);
  const joinRoom = (listenOnly: boolean) => {
    void join.run(() => channel.joinVoice(roomId, listenOnly, false), () => setFocus(roomId));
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
  for (const publication of playing) {
    const current = rendering.get(publication.id);
    if (current && current.stream === streams.get(publication.id)) renderingBySpeaker.set(publication.sessionId, current.state);
  }
  const [context] = useState(() => new VoicePlaybackContext());
  return { focus, setFocus, roomName: voiceRoom, mine, intent, joined, join, joinRoom, playing, reportRendering, renderingBySpeaker, context };
}

/** What the workspace's regions read of this viewer's voice and use to change it. */
export type RoomVoice = ReturnType<typeof useRoomVoice>;
