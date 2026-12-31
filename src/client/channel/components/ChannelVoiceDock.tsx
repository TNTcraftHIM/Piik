import { Btn } from "../../components/living/primitives";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import type { ChannelController } from "../types";
import type { VoiceRendering } from "../use-voice-playback";
import { resolveVoiceDockControls } from "../voice-dock-controls";
import type { useVoiceShortcuts } from "../use-voice-shortcuts";
import { ChannelVoiceRooms, type VoiceRoomDensity } from "./ChannelVoiceRooms";
import { usePlaybackDeviceFailed } from "./PlaybackDeviceSelect";
import { VoiceNotice } from "./VoiceNotice";

type VoiceDockProps = {
  channel: ChannelController;
  shortcuts: ReturnType<typeof useVoiceShortcuts>;
  onSettings: (trigger: HTMLButtonElement) => void;
  onOpenConnections?: (roomId: string) => void;
  renderingBySpeaker: ReadonlyMap<string, VoiceRendering>;
  onBrowse: (id: string) => void;
  browsingRoomId: string;
  density?: VoiceRoomDensity;
  directRoomId?: string;
};

/** The controls of this endpoint's independently joined rooms: in the personal dock, and in the room's own window. */
export function ChannelVoiceDock(props: VoiceDockProps) {
  const { channel, renderingBySpeaker, onBrowse, shortcuts } = props;
  const density = props.density ?? "rows";
  const { t } = useCopy();
  const deviceFailed = usePlaybackDeviceFailed();
  const state = channel.state;
  const { joined, activity } = resolveVoiceDockControls(channel, props.directRoomId ?? "");
  const pending = channel.pendingVoiceReadmission?.() ?? [];
  if (!state || !joined.length && !pending.length) return null;
  // Holding the talk key while every joined room is muted sends nothing; one unmuted room carries the press. Voices the
  // browser holds back play on the next press; those a missing device holds back need another device.
  const notice = shortcuts.talking && joined.every(value => value.muted) ? "voice.microphoneInactive"
    : [...renderingBySpeaker.values()].some(value => value !== "playing") ? deviceFailed ? "voice.output.failed" : "voice.pressToHear" : undefined;
  return <div className="c3-voice-dock-rooms">
    <ChannelVoiceRooms key={density} channel={channel} state={state} joined={joined} pending={pending} browsingRoomId={props.browsingRoomId}
      onBrowse={onBrowse} onOpenConnections={props.onOpenConnections} onSettings={props.onSettings} renderingBySpeaker={renderingBySpeaker} shortcuts={shortcuts}
      shortcutRoomId={!shortcuts.hideShortcuts && joined.length === 1 ? activity?.roomId : undefined} density={density}
      directRoomId={props.directRoomId} />
    <VoiceNotice>{notice && <><Glyph name={notice === "voice.microphoneInactive" ? "microphoneOff" : "headphonesOff"} size={16} /><span>{t(notice)}</span>
      {notice === "voice.output.failed" && <Btn icon="settings" size="dense" quiet title="voice.settings" textTooltip hasPopup="dialog"
        onClick={event => props.onSettings(event!.currentTarget)} />}</>}</VoiceNotice>
  </div>;
}
