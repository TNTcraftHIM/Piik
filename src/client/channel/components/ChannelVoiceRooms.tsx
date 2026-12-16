import { useCallback, useId, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Btn } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { VoiceListeningButton, VoiceMicrophoneButton } from "../../room-voice/VoiceAudioButtons";
import { useVoiceLevels } from "../../room-voice/use-voice-levels";
import { useSettingsAction, type SettingsAction } from "../../ui/use-settings-action";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useCopy } from "../../ui/copy";
import type { ChannelSnapshot } from "../protocol";
import type { ChannelController } from "../types";
import { resolveRoomVoiceControls } from "../voice-dock-controls";
import { voiceShortcutAria, voiceShortcutLabel } from "../voice-shortcut-binding";
import type { useVoiceShortcuts } from "../use-voice-shortcuts";
import { roomVoiceCandidates, roomVoiceStatus, waitingVoicePublication, type VoiceRendering } from "../use-voice-playback";
import { stagePeer, receivingUdpPreparation, udpPreparationCopy } from "../presentation";
import "./channel-voice-rooms.css";

type VoiceActivity = ChannelSnapshot["voice"][number];
type Shortcuts = Pick<ReturnType<typeof useVoiceShortcuts>, "bindings" | "mac">;
export type VoiceRoomDensity = "rows" | "rail" | "bar";

export const VOICE_STATUS_LABEL = {
  joining: "channel.voiceDock.voiceConnecting",
  connected: "channel.voiceDock.voiceConnected",
  joined: "channel.voiceDock.voiceJoined",
} as const;

export function ChannelVoiceRooms({ channel, state, joined, pending = [], browsingRoomId, onBrowse, renderingBySpeaker, shortcuts,
  shortcutRoomId, density = "rows", directRoomId, toolsHome }: {
  channel: ChannelController; state: ChannelSnapshot; joined: readonly VoiceActivity[]; pending?: readonly string[];
  browsingRoomId: string; onBrowse: (roomId: string) => void;
  renderingBySpeaker: ReadonlyMap<string, VoiceRendering>;
  shortcuts: Shortcuts; shortcutRoomId?: string; density?: VoiceRoomDensity; directRoomId?: string;
  /** This endpoint's voice options follow the heading in rows, where they serve every joined room, and end the direct room's microphone and listening pair in the bar and rail. */
  toolsHome?: (element: HTMLElement | null) => void;
}) {
  const { t } = useCopy();
  const label = t("channel.voiceDock.voiceControls");
  const layout = useRef<HTMLDivElement>(null);
  const roomIds = [...new Set([...joined.map(activity => activity.roomId), ...pending])];
  const direct = density === "rows" ? undefined : roomIds.find(id => id === directRoomId) ?? roomIds[0];
  const listed = roomIds.filter(id => id !== direct);
  // One sentence for several joined rooms. It counts microphones, which stays true for push-to-talk as well.
  const open = joined.filter(activity => !activity.muted).length;
  const summary = joined.length < 2 ? undefined : t(open === joined.length ? "channel.voiceDock.microphonesAllOn"
    : open ? "channel.voiceDock.microphonesSomeOn" : "channel.voiceDock.microphonesAllOff",
    { rooms: String(joined.length), open: String(open) });
  const row = (roomId: string, visible: boolean, direct = false, dismiss?: () => void, others?: ReactNode) => {
    const activity = joined.find(value => value.roomId === roomId);
    const name = state.channel.rooms.find(room => room.id === roomId)?.name ?? roomId;
    const current = roomId === browsingRoomId;
    const status = !activity ? "joining" : roomVoiceStatus(state, channel.sessionId, roomId, renderingBySpeaker);
    const showRoomInfo = !direct || !current || roomIds.length > 1 || status === "joining";
    // While a voice is on its way the line names the step it is at, as a watched picture does.
    const waiting = activity && status === "joining" ? waitingVoicePublication(state, channel.sessionId, roomId, renderingBySpeaker) : undefined;
    const stage = waiting && channel.receiveStage(waiting.id);
    const peer = waiting && stage?.peerId ? stagePeer(state, waiting, stage.peerId) : undefined;
    const udpPreparation = waiting && receivingUdpPreparation(state, waiting, channel.nativePreparation);
    const routeLabel = stage?.step !== "connecting" || !peer ? t(VOICE_STATUS_LABEL[status])
      : peer === "site" ? t("screen.stage.connectingSite")
      : t(peer.sharer ? "screen.stage.connecting" : "screen.stage.connectingThrough", { name: peer.name });
    const blocked = roomVoiceCandidates(state, channel.sessionId, roomId).flatMap(publication => {
      const rendering = renderingBySpeaker.get(publication.sessionId);
      return rendering && rendering !== "playing" ? [rendering] : [];
    });
    return <ChannelVoiceRoomRow key={roomId} channel={channel} roomId={roomId} activity={activity} name={name}
      onPlay={blocked.length ? () => blocked.forEach(voice => voice.retry()) : undefined}
      current={current} visible={visible} direct={direct} labelled={direct && density === "bar"} status={status} statusLabel={routeLabel} preparationLabel={udpPreparation && !(direct && density !== "rows") ? t(udpPreparationCopy[udpPreparation]) : undefined} showRoomInfo={showRoomInfo}
      shortcuts={roomId === shortcutRoomId ? shortcuts : undefined} toolsHome={direct ? toolsHome : undefined} others={others}
      onBrowse={() => { dismiss?.(); onBrowse(roomId); }} />;
  };
  const rows = (visible: boolean, dismiss?: () => void) => <div className="c3-voice-rooms">
    {listed.map(roomId => row(roomId, visible, false, dismiss))}
  </div>;
  const summaryLine = summary && <p className="c3-voice-rooms-summary" role="status">{summary}</p>;

  const others = density !== "rows" && listed.length > 0 && <ChannelVoiceRoomDisclosure
    count={listed.length} worded={density === "bar"} layoutAnchor={density === "rail" ? layout : undefined}>
    {(open, close) => <>{summaryLine}{rows(open, close)}</>}</ChannelVoiceRoomDisclosure>;
  return <div ref={layout} data-density={density} className="c3-voice-room-layout" data-tooltip-controls role="region" aria-label={label}>
    {density === "rows" && <div className="c3-voice-rooms-head"><h3 className="c3-voice-rooms-heading">{label}</h3><span ref={toolsHome} className="c3-voice-tools-home" /></div>}
    {density === "rows" && summaryLine}
    {/* The other rooms follow the room's controls: in a bar they end its row, in the rail its column. */}
    {direct && row(direct, true, true, undefined, density === "bar" ? others : undefined)}
    {density === "rows" ? rows(true) : density === "rail" && others}
  </div>;
}

function ChannelVoiceRoomDisclosure({ count, worded, layoutAnchor, children }: {
  count: number; layoutAnchor?: RefObject<HTMLDivElement | null>; children: (open: boolean, close: () => void) => ReactNode;
  /** A bar has room to say the count in words and to look like the control it is; the rail keeps the number. */
  worded: boolean;
}) {
  const { t } = useCopy();
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const panelRef = useAnchoredPopover(layoutAnchor ?? trigger, panel, { side: "above", align: "start", minVisibleHeight: 120 });
  const label = t("channel.voiceDock.otherVoiceRoomCount", { count: String(count) });
  return <div className="c3-voice-room-disclosure">
    <span ref={trigger} style={worded ? { "--c3-voice-others": `"+${count}"` } as CSSProperties : undefined}>
      <Btn icon="headphones" size="compact" quiet={!worded} className={worded ? "is-tonal" : undefined}
        cap={{ text: worded ? t("channel.voiceDock.otherVoiceRooms", { count: String(count) }) : "+" + count }}
        title={{ text: label }} textTooltip hasPopup="dialog" popoverTarget={id} controls={id} expanded={open} />
    </span>
    <div ref={panelRef} id={id} popover="auto" role="dialog" aria-label={label} className="lr-anchored-card c3-voice-rooms-popover" data-tooltip-controls
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }}>
      {children(open, () => panel.current?.hidePopover())}
    </div>
  </div>;
}

function ChannelVoiceRoomRow({ channel, roomId, activity, name, current, visible, direct, labelled, status, statusLabel, preparationLabel, showRoomInfo, shortcuts, toolsHome, others, onPlay, onBrowse }: {
  channel: ChannelController; roomId: string; activity?: VoiceActivity; name: string; current: boolean; visible: boolean;
  direct: boolean; labelled: boolean; showRoomInfo: boolean; status: keyof typeof VOICE_STATUS_LABEL; statusLabel: string; preparationLabel?: string; shortcuts?: Shortcuts; onPlay?: () => void; onBrowse: () => void;
  toolsHome?: (element: HTMLElement | null) => void; others?: ReactNode;
}) {
  const id = useId();
  const { error, run } = useSettingsAction(true, JSON.stringify([channel.state?.channel.id, channel.sessionId, roomId]));
  // Blocked playback waits for a press: keep an explicit visible caption in every density so autoplay blocks are never missed.
  const play = onPlay && <Btn icon="play" size="compact" tone="primary" className="c3-voice-play"
    cap="voice.play" title="voice.play" onClick={onPlay} />;
  return <div className="c3-voice-room-row" role="group" aria-labelledby={showRoomInfo ? id : undefined} aria-label={showRoomInfo ? undefined : name}
    data-current={current || undefined} data-direct={direct || undefined}>
    {showRoomInfo && <div className="c3-voice-room-info">
      <Tooltip className="c3-voice-room c3-voice-room-name" overflow={{ text: name, selector: "button" }}>
        <button id={id} type="button" className="lr-btn" aria-current={current ? "true" : undefined} onClick={onBrowse}>{name}</button>
      </Tooltip>
    </div>}
    {showRoomInfo && (direct || status !== "joined" || preparationLabel || play) && <div className="c3-voice-room-status">
      {(direct || status !== "joined") && <small role="status" data-status={status}>{statusLabel}</small>}
      {preparationLabel && <small>{preparationLabel}</small>}
      {!direct && play}
    </div>}
    <div className="c3-voice-room-actions" data-tooltip-controls>
      {/* The pair and its options are one split shape: it presses as one, and the options are its chevron. */}
      {(activity || toolsHome) && <div className="c3-voice-audio-controls lr-btn-split lr-embedded-actions">
        {activity && <VoiceRoomAudioControls run={run} channel={channel} activity={activity} visible={visible} labelled={labelled} shortcuts={shortcuts} />}
        {toolsHome && <span ref={toolsHome} className="c3-voice-tools-home" />}
      </div>}
      {direct && play}
      <Btn icon="door" cap={labelled ? "voice.leave.short" : undefined} title="voice.leave" textTooltip={!labelled} size="compact" quiet tone="danger"
        onClick={() => { void channel.leaveVoice(roomId).catch(() => {}); }} />
    </div>
    {others}
    <ChannelSettingsError error={error} />
  </div>;
}

function VoiceRoomAudioControls({ channel, activity, visible, labelled, shortcuts, run }: {
  run: SettingsAction;
  channel: ChannelController; activity: VoiceActivity; visible: boolean; labelled: boolean; shortcuts?: Shortcuts;
}) {
  const { roomId, sessionId, muted, deafened } = activity;
  const read = useCallback(() => channel.voiceActivity(roomId, true), [channel.voiceActivity, roomId]);
  const level = useVoiceLevels(read, visible && !muted).get(sessionId);
  const { microphoneDisabled, microphonePending, toggle } = resolveRoomVoiceControls(channel, activity);
  const microphone = microphoneDisabled ? undefined : shortcuts?.bindings.microphone;
  const listening = shortcuts?.bindings.listening;
  return <>
      <VoiceMicrophoneButton cap={labelled ? "host.device.microphone" : undefined} active={!muted} level={level} disabled={microphoneDisabled} cancelPending={microphonePending} className="is-tonal c3-voice-mic"
        input={{ volume: channel.voiceInput.volume, onVolume: channel.setInputVolume }}
        keyShortcuts={voiceShortcutAria(microphone ?? null)} shortcutLabel={microphone && shortcuts ? voiceShortcutLabel(microphone, shortcuts.mac) : undefined}
        onClick={() => { void run(() => toggle("microphone")); }} />
      <VoiceListeningButton cap={labelled ? "voice.listening.short" : undefined} deafened={deafened} className="is-tonal c3-voice-listening" keyShortcuts={voiceShortcutAria(listening ?? null)}
        output={{ volume: channel.listeningVolume, onVolume: channel.setListeningVolume }}
        shortcutLabel={listening && shortcuts ? voiceShortcutLabel(listening, shortcuts.mac) : undefined} onClick={() => { void run(() => toggle("listening")); }} />
  </>;
}
