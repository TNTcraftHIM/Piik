import { memberName, duplicateMemberNames } from "../member-name";
import { PawnSvg } from "../../components/living/Pawn";
import { participantColor } from "../../components/living/participant-color";
import { Btn, SwitchItem } from "../../components/living/primitives";
import { AudioVolumeMenu } from "../../components/living/AudioVolumeMenu";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import type { ChannelController } from "../types";
import type { VoiceRendering } from "../use-voice-playback";
import { profileAvatar, roomVoicePeople } from "../presentation";
import { useCallback, useContext, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { createPortal } from "react-dom";
import { RoomChatOverlay, RoomChatOverlaySettings } from "../../components/living/RoomChatOverlay";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { SurfaceDocument } from "../../ui/panel-window";
import { observePopover } from "../../ui/layer-history";
import { VoiceOverlay } from "./voice-overlay";
import { useVoiceLevels } from "../../room-voice/use-voice-levels";
import { resolveVoiceDockControls } from "../voice-dock-controls";
import type { useVoiceShortcuts } from "../use-voice-shortcuts";
import { SPEAKING_LEVEL } from "../../media/voice-gate";
import { ChannelVoiceRooms, type VoiceRoomDensity } from "./ChannelVoiceRooms";

type VoiceDockProps = {
  channel: ChannelController;
  shortcuts: ReturnType<typeof useVoiceShortcuts>;
  onSettings: (trigger: HTMLButtonElement) => void;
  renderingBySpeaker: ReadonlyMap<string, VoiceRendering>;
  onBrowse: (id: string) => void;
  browsingRoomId: string;
  joinRoom?: ReactNode;
  density?: VoiceRoomDensity;
  directRoomId?: string;
};

/** One persistent control surface for this endpoint's independently joined rooms. */
export function ChannelVoiceDock(props: VoiceDockProps) {
  const { channel, renderingBySpeaker, onBrowse, shortcuts } = props;
  const density = props.density ?? "rows";
  const { t } = useCopy();
  const state = channel.state;
  const { joined, activity } = resolveVoiceDockControls(channel, props.directRoomId ?? "");
  const pending = channel.pendingVoiceReadmission?.() ?? [];
  const hasRooms = joined.length > 0 || pending.length > 0;
  const overlay = useContext(VoiceOverlay);
  const controls = useRef<HTMLDivElement>(null);
  const settingsId = useId();
  // Joined rooms place the voice settings in their active layout.
  const [toolsHome, setToolsHome] = useState<HTMLElement | null>(null);
  const roomId = activity?.roomId ?? "";
  const readRemote = !!overlay?.target && !activity?.deafened;
  const readLevels = useCallback(() => channel.voiceActivity(roomId, !readRemote), [channel.voiceActivity, roomId, readRemote]);
  const levels = useVoiceLevels(readLevels, !!activity && !!overlay?.target && (!activity.muted || readRemote), overlay?.target?.ownerDocument);
  if (!state) return null;
  const interaction = channel.interactionsByRoom.get(roomId) ?? null;
  const roomName = state.channel.rooms.find(room => room.id === roomId)?.name ?? roomId;
  const appearances = overlay?.target ? roomVoicePeople(state, roomId, levels) : null;
  const participants = appearances ? state.users.filter(user => appearances.has(user.id)) : [];
  const duplicates = duplicateMemberNames(participants);
  const overlayView = overlay?.target && activity && createPortal(<SurfaceDocument.Provider value={overlay.target.ownerDocument}>
      <div className="c3-speaking-overlay">
        <div className="c3-speaking-overlay-people" aria-label={roomName}>
          {!participants.length && <p>{t("channel.roomTool.silent")}</p>}
          {participants.map(user => {
            const voice = appearances!.get(user.id)!;
            const name = memberName(user.id, user.name, duplicates.has(user.name));
            const listen = overlay.mode === "editing" && channel.self && user.id !== channel.self.id;
            const playback = listen ? channel.voicePlaybackByUser.get(user.id) : undefined;
            return <div key={user.id} data-speaking={(voice.level ?? 0) > SPEAKING_LEVEL || undefined}>
              <PawnSvg centered color={participantColor(user.id)} identity={user.id}
                avatar={profileAvatar(user, channel.profiles.get(user.id)) ?? undefined} voice={voice} />
              <span className="c3-speaking-overlay-name">{name}</span>
              <span className="c3-speaking-overlay-mic" data-muted={!voice.microphone || undefined} role="img"
                aria-label={t(voice.microphone ? "voice.microphoneActive" : "voice.microphoneInactive")}>
                <Glyph name={voice.microphone ? "microphone" : "microphoneOff"} size={18} />
              </span>
              {listen && <AudioVolumeMenu volume={playback?.volume ?? 1} heading={name} label="voice.personVolume"
                onVolume={value => channel.setVoiceVolume(user.id, value)}>
                <Btn icon={playback?.muted ? "speakerOff" : "speaker"} size="compact" quiet
                  title={{ text: `${name} · ${t("voice.listenPerson")}` }} pressed={!playback?.muted}
                  onClick={() => channel.setVoiceMuted(user.id, !playback?.muted)} />
              </AudioVolumeMenu>}
            </div>;
          })}
        </div>
        <div className="c3-speaking-overlay-chat">
          <RoomChatOverlay session={interaction} visible />
        </div>
      </div>
    </SurfaceDocument.Provider>, overlay.target);
  const mutedNotice = <MutedTalkNotice anchor={controls} shown={shortcuts.talking && joined.every(value => value.muted)} />;
  // The rows, the rail and the bar each give the tools a place, and can replace it while settings are open.
  const renderTools = (settings: ReactNode) => toolsHome && createPortal(
    <SurfaceDocument.Provider value={toolsHome.ownerDocument}><span className="c3-voice-shared-tools">{settings}</span></SurfaceDocument.Provider>, toolsHome);
  return <>
    {!pending.includes(props.browsingRoomId) && props.joinRoom && <section className="c3-voice-entry" aria-label={t("channel.previewPage.voiceInThisRoom")}>
      {props.joinRoom}
    </section>}
    {/* The voice options are a chevron: after the heading of the rows, and ending the microphone and listening pair of the bar and rail as a split button's does. The sliders glyph stays with personal settings. */}
    {joined.length > 0 && renderTools(<Btn id={settingsId} icon="chevron" title="voice.settings" textTooltip quiet={density === "rows"}
        size={density === "rows" ? "dense" : "compact"} className={density === "rows" ? undefined : "is-tonal is-split-more c3-voice-options"}
        hasPopup="dialog" onClick={event => { if (event) props.onSettings(event.currentTarget); }} />)}
    {hasRooms && <div ref={controls} className="c3-voice-dock-rooms">
      <ChannelVoiceRooms key={density} channel={channel} state={state} joined={joined} pending={pending} browsingRoomId={props.browsingRoomId}
        onBrowse={onBrowse} renderingBySpeaker={renderingBySpeaker} shortcuts={shortcuts}
        shortcutRoomId={joined.length === 1 ? activity?.roomId : undefined} density={density}
        directRoomId={props.directRoomId} toolsHome={setToolsHome} />
      {mutedNotice}
    </div>}
    {overlay?.mode === "editing" && interaction && <VoiceOverlayChatSettings key={interaction.key} session={interaction} />}
    {overlayView}
  </>;
}

/** Holding the talk key while every joined room is muted sends nothing; this says so above the microphone without moving the controls.
 * The gate is shared, so one unmuted room carries the press and the notice stays hidden. */
function MutedTalkNotice({ anchor, shown }: { anchor: RefObject<HTMLElement | null>; shown: boolean }) {
  const { t } = useCopy();
  const notice = useRef<HTMLParagraphElement>(null);
  useAnchoredPopover(anchor, notice, { side: "above", align: "start" });
  useLayoutEffect(() => {
    const element = notice.current;
    if (!element) return;
    if (shown) element.showPopover();
    else if (element.matches(":popover-open")) element.hidePopover();
  }, [shown]);
  return <p ref={notice} popover="manual" role="status" className="lr-anchored-card c3-voice-talk-muted">
    {shown && <><Glyph name="microphoneOff" size={16} /><span>{t("voice.microphoneInactive")}</span></>}
  </p>;
}

function VoiceOverlayChatSettings({ session }: { session: RoomInteractionSession }) {
  const enabled = useSyncExternalStore(session.subscribe, () => session.getSnapshot().overlayEnabled);
  const { t } = useCopy();
  const id = useId();
  const [open, setOpen] = useState(false);
  return <>
    <Btn id={id + "-trigger"} icon="danmaku" size="dense" quiet textTooltip title="playback.overlay"
      hasPopup="dialog" popoverTarget={id} controls={id} expanded={open} />
    <div ref={observePopover} id={id} className="lr-anchored-card lr-anchored-dialog c3-speaking-overlay-settings" popover="auto"
      role="dialog" aria-labelledby={id + "-title"}
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }}>
      <header className="lr-anchored-dialog-heading">
        <h3 id={id + "-title"}>{t("playback.overlay")}</h3>
        <Btn icon="x" quiet size="compact" title="common.close" textTooltip popoverTarget={id} />
      </header>
      <div className="lr-anchored-dialog-body">
        <SwitchItem checked={enabled} onChange={value => session.setOverlayEnabled(value)} label={t("interaction.overlay.show")} />
        <RoomChatOverlaySettings session={session} />
      </div>
    </div>
  </>;
}
