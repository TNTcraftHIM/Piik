import { useCallback, useId, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Btn } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { VoiceListeningButton, VoiceMicrophoneButton } from "../../room-voice/VoiceAudioButtons";
import { useVoiceLevels } from "../../room-voice/use-voice-levels";
import { useSettingsAction, type SettingsAction } from "../../ui/use-settings-action";
import { usePlaybackDeviceFailed } from "./PlaybackDeviceSelect";
import { VoiceFailure } from "./VoiceNotice";
import { ConnectionStatusButton, type ConnectionIndicatorState } from "./ConnectionStatusButton";
import { useCopy, type Copy } from "../../ui/copy";
import { can, type ChannelSnapshot } from "../protocol";
import type { ChannelController } from "../types";
import { resolveRoomVoiceControls } from "../voice-dock-controls";
import { voiceShortcutAria, voiceShortcutLabel } from "../voice-shortcut-binding";
import type { useVoiceShortcuts } from "../use-voice-shortcuts";
import { VOICE_STATUS_LABEL, roomVoiceCandidates, roomVoiceStatus, voicesInterrupted, waitingVoicePublications, type VoiceRendering } from "../use-voice-playback";
import { roomName, receiveStageRoute, receivePreparationLabel, receiveRouteLabel } from "../presentation";
import "./channel-voice-rooms.css";

type VoiceActivity = ChannelSnapshot["voice"][number];
type Shortcuts = Pick<ReturnType<typeof useVoiceShortcuts>, "bindings" | "mac">;
export type VoiceRoomDensity = "rows" | "rail" | "bar";

/** Counts open microphones across rooms, including push-to-talk. */
export function openMicrophones(joined: readonly VoiceActivity[], t: Copy["t"]) {
  if (joined.length < 2) return undefined;
  const open = joined.filter(activity => !activity.muted).length;
  return t(open === joined.length ? "channel.voiceDock.microphonesAllOn"
    : open ? "channel.voiceDock.microphonesSomeOn" : "channel.voiceDock.microphonesAllOff",
    { rooms: String(joined.length), open: String(open) });
}

export function ChannelVoiceRooms({ channel, state, joined, pending = [], browsingRoomId, onBrowse, onOpenConnections, onSettings, renderingBySpeaker, shortcuts,
  shortcutRoomId, density = "rows", directRoomId }: {
  channel: ChannelController; state: ChannelSnapshot; joined: readonly VoiceActivity[]; pending?: readonly string[];
  browsingRoomId: string; onBrowse: (roomId: string) => void;
  onOpenConnections?: (roomId: string) => void;
  /** Opens this endpoint's voice options, which every microphone's popover ends with. */
  onSettings?: (trigger: HTMLButtonElement) => void;
  renderingBySpeaker: ReadonlyMap<string, VoiceRendering>;
  shortcuts: Shortcuts; shortcutRoomId?: string; density?: VoiceRoomDensity; directRoomId?: string;
}) {
  const { t } = useCopy();
  const deviceFailed = usePlaybackDeviceFailed();
  const label = t("channel.voiceDock.voiceControls");
  const layout = useRef<HTMLDivElement>(null);
  const roomIds = [...new Set([...joined.map(activity => activity.roomId), ...pending])];
  const direct = density === "rows" ? undefined : roomIds.find(id => id === directRoomId) ?? roomIds[0];
  // The room joined last stands where its Join stood, so the rooms already joined keep their places.
  const listed = roomIds.filter(id => id !== direct).reverse();
  const summary = openMicrophones(joined, t);
  const row = (roomId: string, visible: boolean, direct = false, dismiss?: () => void, others?: ReactNode) => {
    const activity = joined.find(value => value.roomId === roomId);
    const name = roomName(roomId, state);
    const current = roomId === browsingRoomId;
    const status = !activity ? "joining" : roomVoiceStatus(state, channel.sessionId, roomId, renderingBySpeaker);
    // The room on screen names itself; its voice is named only beside others.
    const showName = !direct || !current || roomIds.length > 1;
    // While a voice is on its way the line names the step it is at, as a watched picture does.
    const waiting = activity && status === "joining" ? waitingVoicePublications(state, channel.sessionId, roomId, renderingBySpeaker)[0] : undefined;
    const interrupted = status === "connected" && voicesInterrupted(channel, state, roomId, renderingBySpeaker);
    const stage = waiting && channel.receiveStage(waiting.id);
    const { peer, udpPreparation } = waiting ? receiveStageRoute(state, waiting, stage, channel.nativePreparation) : {};
    const heldBack = !deviceFailed && voicesHeldBack(state, channel.sessionId, roomId, renderingBySpeaker);
    const voiceRoom = state.channel.rooms.find(value => value.id === roomId);
    // A voice that waits to be admitted again first waits for its room.
    const statusLabel = !activity && !voiceRoom?.available ? t("screen.waitingForRoom")
      : stage?.step === "connecting" && receiveRouteLabel(t, stage.step, peer) || t(interrupted ? "connection.status.reconnecting" : VOICE_STATUS_LABEL[status]);
    const canInspectConnections = Boolean(onOpenConnections && voiceRoom && can(voiceRoom, "read"));
    const connectionState: ConnectionIndicatorState =
      channel.roomOpenFailures?.has(roomId) ? "failed"
        : interrupted || channel.pendingVoiceReadmission?.().includes(roomId) ? "recovering"
        : status === "joining" ? "connecting"
        : "normal";
    return <ChannelVoiceRoomRow key={roomId} channel={channel} roomId={roomId} activity={activity} name={name}
      heldBack={heldBack} onSettings={onSettings}
      current={current} visible={visible} direct={direct} rail={direct && density === "rail"} labelled={direct && density === "bar"} status={status} statusLabel={statusLabel} preparationLabel={direct && density !== "rows" ? undefined : receivePreparationLabel(t, peer, udpPreparation)} showName={showName}
      connectionState={connectionState}
      onOpenConnections={canInspectConnections ? () => { dismiss?.(); onOpenConnections!(roomId); } : undefined}
      shortcuts={roomId === shortcutRoomId ? shortcuts : undefined} others={others}
      onBrowse={() => { dismiss?.(); onBrowse(roomId); }} />;
  };
  const rows = (visible: boolean, dismiss?: () => void) => <div className="c3-voice-rooms">
    {listed.map(roomId => row(roomId, visible, false, dismiss))}
  </div>;
  const summaryLine = summary && <p className="c3-voice-rooms-summary" role="status">{summary}</p>;

  const others = density !== "rows" && listed.length > 0 && <ChannelVoiceRoomDisclosure
    count={listed.length} microphone={joined.some(activity => activity.roomId !== direct && !activity.muted)} worded={density === "bar"} layoutAnchor={density === "rail" ? layout : undefined}>
    {(open, close) => <>{summaryLine}{rows(open, close)}</>}</ChannelVoiceRoomDisclosure>;
  return <div ref={layout} data-density={density} className="c3-voice-room-layout" data-tooltip-controls role="region" aria-label={label}>
    {density === "rows" && summaryLine}
    {/* In a bar the other rooms follow the room's controls. The rail stands on its foot, so there they come above them. */}
    {density === "rail" && others}
    {direct && row(direct, true, true, undefined, density === "bar" ? others : undefined)}
    {density === "rows" && rows(true)}
  </div>;
}

function ChannelVoiceRoomDisclosure({ count, microphone, worded, layoutAnchor, children }: {
  /** Whether a microphone is open in one of these rooms. */
  microphone: boolean;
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
      <Btn icon={microphone ? "microphone" : "headphones"} size="compact" quiet={!worded} className={worded ? "is-tonal" : undefined}
        cap={{ text: worded ? t("channel.voiceDock.otherVoiceRooms", { count: String(count) }) : "+" + count }}
        title={{ text: label }} textTooltip hasPopup="dialog" popoverTarget={id} controls={id} expanded={open} />
    </span>
    <div ref={panelRef} id={id} popover="auto" role="dialog" aria-label={label} className="lr-anchored-card c3-voice-rooms-popover" data-tooltip-controls
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }}>
      {children(open, () => panel.current?.hidePopover())}
    </div>
  </div>;
}

function ChannelVoiceRoomRow({ channel, roomId, activity, name, current, visible, direct, rail, labelled, status, statusLabel, preparationLabel, showName, connectionState, onOpenConnections, onSettings, shortcuts, others, heldBack, onBrowse }: {
  channel: ChannelController; roomId: string; activity?: VoiceActivity; name: string; current: boolean; visible: boolean;
  direct: boolean; rail: boolean; labelled: boolean; showName: boolean; status: keyof typeof VOICE_STATUS_LABEL; statusLabel: string; preparationLabel?: string;
  connectionState: ConnectionIndicatorState; onOpenConnections?: () => void;
  shortcuts?: Shortcuts; heldBack: boolean; onSettings?: (trigger: HTMLButtonElement) => void; onBrowse: () => void;
  others?: ReactNode;
}) {
  const { t } = useCopy();
  const id = useId();
  const { error, run, clearError } = useSettingsAction(true, JSON.stringify([channel.state?.channel.id, channel.sessionId, roomId]));
  const connectionButton = onOpenConnections && <ConnectionStatusButton state={connectionState}
    labels={{ failed: t("connection.unavailable"), recovering: statusLabel, connecting: statusLabel }}
    size="dense" className="c3-voice-connection" onClick={onOpenConnections} />;
  const statusLine = (showName || status === "joining") && <div className="c3-voice-room-status">
    <small role="status" data-status={status}>{statusLabel}</small>
  </div>;
  return <div className="c3-voice-room-row" role="group" aria-labelledby={showName ? id : undefined} aria-label={showName ? undefined : name}
    data-current={current || undefined} data-direct={direct || undefined}>
    {(showName || direct && statusLine) && <div className="c3-voice-room-info">
      {showName && <Tooltip className="c3-voice-room c3-voice-room-name" overflow={{ text: name, selector: "button" }}>
        <button id={id} type="button" className="lr-btn" aria-current={current ? "true" : undefined} onClick={onBrowse}>{name}</button>
      </Tooltip>}
      {direct && statusLine}
    </div>}
    {/* A listed room's name has a line to itself, over its state and its controls. */}
    {!direct && statusLine}
    <div className="c3-voice-room-actions" data-tooltip-controls>
      {/* The rail shows the bars while a connection needs a look; its lit controls already say that a voice is joined. */}
      {(!rail || connectionState !== "normal") && connectionButton}
      <CallControls run={run} channel={channel} roomId={roomId} activity={activity} visible={visible} labelled={labelled} shortcuts={shortcuts}
        heldBack={heldBack} onSettings={onSettings} />
    </div>
    {preparationLabel && <small className="c3-voice-room-preparation">{preparationLabel}</small>}
    {others}
    <VoiceFailure error={visible ? error : null} onDismiss={clearError} />
  </div>;
}

/** Voices the browser holds back play on the next press (use-room-voice): until then nobody in the room is heard. */
function voicesHeldBack(state: ChannelSnapshot, sessionId: string | null, roomId: string, renderingBySpeaker: ReadonlyMap<string, VoiceRendering>) {
  return roomVoiceCandidates(state, sessionId, roomId).some(publication => {
    const rendering = renderingBySpeaker.get(publication.sessionId);
    return rendering !== undefined && rendering !== "playing";
  });
}

/** The call's own controls, for a surface that covers the dock. */
export function ChannelCallControls({ channel, activity, joined, browsingRoomId, renderingBySpeaker, shortcuts, onSettings }: {
  joined: readonly VoiceActivity[]; browsingRoomId: string;
  channel: ChannelController; activity: VoiceActivity; renderingBySpeaker: ReadonlyMap<string, VoiceRendering>;
  shortcuts?: Shortcuts; onSettings?: (trigger: HTMLButtonElement) => void;
}) {
  const { roomId } = activity;
  const { t } = useCopy();
  const deviceFailed = usePlaybackDeviceFailed();
  const summaryId = useId();
  const name = roomName(roomId, channel.state);
  const summary = openMicrophones(joined, t);
  const { error, run, clearError } = useSettingsAction(true, JSON.stringify([channel.state?.channel.id, channel.sessionId, roomId]));
  return <div className="c3-voice-room-actions c3-theater-call" role="group"
    aria-label={t("channel.voiceDock.voiceJoinedIn", { name })} aria-describedby={summary ? summaryId : undefined}>
    {(summary || roomId !== browsingRoomId) && <div className="c3-theater-call-info">
      <bdi>{name}</bdi>
      {summary && <small id={summaryId} role="status">{summary}</small>}
    </div>}
    <CallControls run={run} channel={channel} roomId={roomId} activity={activity} visible labelled={false} shortcuts={shortcuts}
      heldBack={!deviceFailed && voicesHeldBack(channel.state!, channel.sessionId, roomId, renderingBySpeaker)} onSettings={onSettings} />
    <VoiceFailure error={error} onDismiss={clearError} />
  </div>;
}

/** A call is one shape in every form: the microphone, listening and, as its last part, the way out. */
function CallControls({ roomId, activity, ...controls }: Omit<ComponentProps<typeof VoiceRoomAudioControls>, "activity"> & {
  roomId: string; activity?: VoiceActivity;
}) {
  const { channel, labelled } = controls;
  return <div className="c3-voice-audio-controls lr-btn-split lr-embedded-actions">
    {activity && <VoiceRoomAudioControls {...controls} activity={activity} />}
    <Btn movesAway icon="door" cap={labelled ? "voice.leave.short" : undefined} title="voice.leave" textTooltip size="compact" tone="danger"
      className="is-tonal" onClick={() => { void channel.leaveVoice(roomId).catch(() => {}); }} />
  </div>;
}

function VoiceRoomAudioControls({ channel, activity, visible, labelled, shortcuts, run, heldBack, onSettings }: {
  run: SettingsAction; heldBack: boolean; onSettings?: (trigger: HTMLButtonElement) => void;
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
        input={{ volume: channel.voiceInput.volume, onVolume: channel.setInputVolume, onSettings }}
        keyShortcuts={voiceShortcutAria(microphone ?? null)} shortcutLabel={microphone && shortcuts ? voiceShortcutLabel(microphone, shortcuts.mac) : undefined}
        onClick={() => { void run(() => toggle("microphone")); }} />
      {/* The press that asks to hear held-back voices has already started them. */}
      <VoiceListeningButton cap={labelled ? "voice.listening.short" : undefined} deafened={deafened || heldBack} className="is-tonal c3-voice-listening" keyShortcuts={voiceShortcutAria(listening ?? null)}
        output={{ volume: channel.listeningVolume, onVolume: channel.setListeningVolume }}
        shortcutLabel={listening && shortcuts ? voiceShortcutLabel(listening, shortcuts.mac) : undefined} onClick={() => { if (!heldBack) void run(() => toggle("listening")); }} />
  </>;
}
