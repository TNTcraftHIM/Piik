import { elementVisible } from "../../ui/element-visible";
import { hasPeerTransport } from "../../webrtc/availability";
import { channelErrorPresentation, watchTimeoutError } from "../../ui/error-presentation";
import { udpPreparationCopy } from "../presentation";
import { memberName, duplicateMemberNames } from "../member-name";
import { createPortal } from "react-dom";
import { useStagePicture } from "./use-stage-picture";
import { PawnSvg } from "../../components/living/Pawn";
import { Tooltip } from "../../components/living/Tooltip";
import { participantColor } from "../../components/living/participant-color";
import { Glyph } from "../../ui/icons";
import { useCopy, type Copy, type CopyKey } from "../../ui/copy";
import { ChannelVideo, PictureComic, PictureFailure, ScreenStageCaption, screenStageComic, useScreenStageLongWait, type ScreenStageStatus } from "./ChannelMedia";
import { ChannelWatchVideo, WatchPeerAction, type WatchReceiving } from "./ChannelWatchVideo";
import { ChannelAction } from "./ChannelAction";
import type { ChannelActions, ChannelScreenInput } from "../types";
import type { ScreenPlaybackError } from "../../media/viewer-playback";
import "./channel-stage.css";
import type { InputTransport } from "../../remote-control/input-route";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import type { RemoteControlMode } from "../../remote-control/protocol";
import type { ChannelRemoteControlState, ChannelStopShortcut, NativeExternalInput } from "../app-link";
import { ObsWaiting } from "./ChannelExternalInput";
import { HostRemoteControl } from "../../components/living/HostRemoteControl";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { stageFocusSidebar, fittedStage, type StageTile } from "../stage-layout";
import type { useTheaterMode } from "../../components/living/use-theater-mode";
import { VoiceMicrophoneButton } from "../../room-voice/VoiceAudioButtons";
import { Btn, Cap } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { ChannelUser, ViewingGlyph } from "./ChannelUser";
import { screenTitle, viewingAppearance, type AudiencePerson, type ShareDisplayTitle } from "../presentation";
import type { MessageReactions, ScreenSource } from "../protocol";
import { ChannelContentReactions } from "./ChannelContentReactions";
import { BrandLoader } from "../../components/living/BrandMark";
import { ShareTitleText, type PublicationActions } from "./ChannelShareControl";
import { AudioVolumeMenu } from "../../components/living/AudioVolumeMenu";
import { ChannelSettingsDialog, ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { observeTitleFit } from "../../ui/title-fit";
import { ChannelDiagnosisHelp } from "../../components/ChannelDiagnosisHelp";
import { diagnoseChannelFact, type ChannelDiagnosis } from "../../ui/diagnosis";
import { Comic, type ComicKind } from "../../components/living/Comic";

function PictureDeliveryHelp({ diagnosis, admitted, playbackFailed, routeFailed, needsAttention, stage, onRetry, onOpenRoomRelay, onOpenConnections, onConnectApp }: {
  diagnosis: ChannelDiagnosis; admitted: boolean | undefined; playbackFailed: boolean; routeFailed: boolean; needsAttention: boolean;
  stage?: ScreenStageStatus;
  onRetry?: () => void; onOpenRoomRelay?: () => void; onOpenConnections?: () => void; onConnectApp?: () => void;
}) {
  const { t } = useCopy();
  const [open, setOpen] = useState(false);
  const udpPreparation = stage?.udpPreparation;
  const udpUnsuccessful = routeFailed && udpPreparation === "unsuccessful";
  const effectiveDiagnosis: ChannelDiagnosis = udpUnsuccessful
    ? { ...diagnosis, message: "diagnosis.udpBlocked", topic: "strictNat" }
    : diagnosis;
  const details: CopyKey[] = [];
  if (admitted && !playbackFailed) details.push("diagnosis.roomAdmitted");
  if (!playbackFailed && udpPreparation && !udpUnsuccessful) details.push(udpPreparationCopy[udpPreparation]);
  if (stage?.peer === "site") details.push("connection.siteForwarding");
  if (!playbackFailed && stage?.waitingForCapacity) details.push("screen.waitingForCapacity");
  return <>
    <ChannelAction icon="help" label={t(needsAttention ? "screen.troubleConnecting" : "screen.pictureHelp")} hasPopup="dialog" quiet onClick={() => setOpen(true)} />
    {open && <ChannelSettingsDialog compact dismissOnBackdrop title={t("screen.pictureHelp")} onClose={() => setOpen(false)}>
      <div className="c3-settings-panels c3-diagnosis-result">
        {routeFailed && <Comic kind="route-failed" theme="paper" />}
        <p className="c3-diagnosis-verdict">{t(effectiveDiagnosis.message)}</p>
        {routeFailed && onConnectApp && !udpPreparation && stage?.peer !== "site" && !stage?.waitingForCapacity &&
          <p className="c3-diagnosis-app">{t("diagnosis.tryApp")}{" "}
            <button type="button" onClick={event => {
              event.currentTarget.closest("dialog")?.close();
              onConnectApp();
            }}>{t("client.connect.action")}</button>
          </p>}
        {(onRetry && effectiveDiagnosis.next || onOpenRoomRelay) && <div className="c3-diagnosis-actions">
          {onRetry && effectiveDiagnosis.next && <Btn icon="refresh" size="compact" tone="primary"
            title={effectiveDiagnosis.next} cap={effectiveDiagnosis.next}
            onClick={() => { setOpen(false); onRetry(); }} />}
          {onOpenRoomRelay && <Btn icon="sliders" size="compact" quiet
            title="diagnosis.enableForwarding" cap="diagnosis.enableForwarding"
            onClick={() => { setOpen(false); onOpenRoomRelay(); }} />}
        </div>}
        {onOpenConnections && <div className="c3-diagnosis-secondary-actions">
          <Btn icon="gauge" size="dense" quiet
            title="host.details" cap="host.details"
            onClick={() => { setOpen(false); onOpenConnections(); }} />
        </div>}
        <ChannelDiagnosisHelp diagnosis={effectiveDiagnosis} details={details.length ? details : undefined} report />
      </div>
    </ChannelSettingsDialog>}
  </>;
}

function ScreenWaitActions({ source, canSubscribe, waitingForInput, playbackFailed, failed, retryable, selectedRoomId, onRetryPicture, onOpenConnections }: {
  source: ScreenStageSource; canSubscribe: boolean; waitingForInput: boolean; playbackFailed: boolean; failed: boolean; retryable: boolean;
  selectedRoomId?: string; onRetryPicture?: (id: string) => void; onOpenConnections?: () => void;
}) {
  const stage = source.stage;
  const waiting = stage?.step === "routing" || stage?.step === "connecting" || stage?.step === "connected";
  const slowWait = useScreenStageLongWait(waiting && !failed && canSubscribe ? stage : undefined);
  const retryDisabled = !canSubscribe || source.available === false || source.pending;
  const diagnose = (slow: boolean) => diagnoseChannelFact({
    area: "screen", paused: source.paused,
    deliveryFailed: source.deliveryFailed, waitingForInput, slowWait: slow, playbackError: source.playbackError,
  });
  const current = diagnose(slowWait);
  // Help that only a slow wait would bring keeps its place from the start, as the status keeps room for the slow
  // line, so its arrival moves nothing.
  const slowLater = !current && waiting && !failed && canSubscribe && !stage?.waitingForCapacity;
  const diagnosis = current ?? (slowLater ? diagnose(true) : undefined);
  const help = diagnosis && canSubscribe && !source.pending && !source.hidden;
  if (!(onRetryPicture && retryable) && !help) return null;
  return <div className="c3-monitor-wait-actions">
    {onRetryPicture && retryable && <Btn icon="refresh" size="compact" quiet
      title="screen.retryPicture" cap="screen.retryPicture" disabled={retryDisabled}
      onClick={() => onRetryPicture(source.id)} />}
    {help && <span className="c3-wait-help" data-later={slowLater || undefined} inert={slowLater || undefined}><PictureDeliveryHelp
      key={source.deliveryScope} diagnosis={diagnosis} admitted={source.roomAdmitted} playbackFailed={playbackFailed}
      routeFailed={!playbackFailed && !!source.deliveryFailed} needsAttention={failed || slowWait || slowLater} stage={stage}
      onRetry={onRetryPicture && retryable && !retryDisabled ? () => onRetryPicture(source.id) : undefined}
      onOpenRoomRelay={!playbackFailed && source.deliveryFailed ? source.onOpenRoomRelaySettings : undefined}
      onConnectApp={source.onConnectApp}
      onOpenConnections={source.roomId === selectedRoomId ? onOpenConnections : undefined} /></span>}
  </div>;
}

interface SourceAudioControl {
  level: number; muted: boolean; hasAudio: boolean; available: boolean; busy: boolean;
  canMute?: boolean;
  onChange(settings: { level?: number; muted?: boolean }): Promise<void>;
}

function usePublicationControl(resultHost?: HTMLElement | null) {
  const { run, error } = useSettingsAction(resultHost !== null, resultHost);
  const feedback = error && <ChannelSettingsError error={error} />;
  return { run, feedback: resultHost && feedback ? createPortal(feedback, resultHost) : feedback };
}

// Pause stands beside Stop on the row. Like the microphone, it keeps its name and shows a held picture as pressed
// (a WAI-ARIA toggle button); a failure shows below the row with the share's other results.
function ScreenPauseControl({ source, onPause }: { source: ScreenStageSource; onPause: ChannelStageProps["onPause"] }) {
  const { t } = useCopy();
  const own = useRef<HTMLSpanElement>(null);
  const [footer, setFooter] = useState<HTMLElement>();
  useLayoutEffect(() => setFooter(own.current?.closest("footer") ?? undefined), []);
  const action = usePublicationControl(footer);
  return <span ref={own} className="c3-monitor-pause"><Btn icon="pause" quiet size="dense"
    title={{ text: source.pauseAvailable === false ? t("screen.actionAfterReconnect", { action: t("host.pause") }) : t("host.pause") }}
    pressed={source.paused} disabled={source.pauseAvailable === false || source.pausePending} textTooltip busy={source.pausePending}
    onClick={() => { void action.run(() => onPause(source.id, !source.paused)); }} />
    {action.feedback}
  </span>;
}

function SourceSound({ sound, title, resultHost }: { sound: SourceAudioControl; title: string; resultHost?: HTMLElement | null }) {
  const { t } = useCopy();
  const action = usePublicationControl(resultHost);
  const silent = sound.muted || sound.level === 0;
  const available = sound.hasAudio && sound.available;
  return <><span className="c3-source-audio">
    <AudioVolumeMenu volume={sound.level} onVolume={level => void action.run(() => sound.onChange({ level, muted: false }))}
      label="host.shareVolume" heading={t("screen.sharedSound", { title })}
      disabled={!available || sound.busy}>
      <Btn icon={!sound.hasAudio || silent ? "speakerOff" : "speaker"} quiet size="dense" cap="host.settings.sound"
        title={!sound.hasAudio ? "playback.noAudio" : !sound.available ? "host.shareVolume.unavailable"
          : silent ? "host.shareVolume.unmute" : "host.shareVolume.mute"}
        textTooltip={!available}
        disabled={!available || sound.busy && !(sound.canMute && !silent)}
        onClick={() => void action.run(() => sound.onChange({ level: sound.level || 1, muted: !silent }))} />
    </AudioVolumeMenu>
  </span>{action.feedback}</>;
}

interface StagePictureSource {
  roomId?: string;
  predecessor?: { kind: "screen" | "watch"; id: string };
  pictureAdmitted?: boolean;
}

export interface ScreenStageSource extends StagePictureSource {
  kind: "screen";
  id: string;
  userId: string;
  name: string;
  source: ScreenSource;
  title: string | null;
  displayTitle?: ShareDisplayTitle;
  avatar?: string;
  roomName: string;
  /** This page controls the share; its actual endpoint can be the App. */
  owned: boolean;
  /** This source runs on this machine; preview audio must not feed back. */
  localSource: boolean;
  subscribed: boolean;
  /** A different room is being browsed; the same player retains its watch. */
  hidden?: boolean;
  paused: boolean;
  audience: readonly AudiencePerson[];
  reactions?: MessageReactions;
  deliveryFailed?: boolean;
  playbackError?: ScreenPlaybackError;
  /** The last Watch or Retry picture failure, shown wherever this picture currently is. */
  pictureFailure?: string;
  /** Your share's OBS input while OBS sends it no picture, before the first or after OBS stops. OBS streaming starts the
   *  share for the room or resumes it there. */
  obs?: NativeExternalInput;
  /** Your OBS share before its first picture: only this page has it, so nobody watches it yet. */
  unpublished?: boolean;
  clearPictureFailure?(): void;
  roomAdmitted?: boolean;
  deliveryScope?: string;
  stage?: ScreenStageStatus;
  onOpenRoomRelaySettings?(): void;
  onConnectApp?(): void;
  stream?: MediaStream;
  sourceAudio?: SourceAudioControl;
  shareControls?: (actions: PublicationActions, compact: boolean) => ReactNode;
  interaction?: RoomInteractionSession | null;
  sourceMicrophone?: { enabled: boolean; busy?: boolean; disabled?: boolean; canDisable?: boolean; error?: string; onEnabled: (enabled: boolean) => void };
  inputs?: readonly ChannelScreenInput[];
  input?: InputTransport;
  remoteControl?: Omit<ChannelRemoteControlState, "requests"> & { requests: (ChannelRemoteControlState["requests"][number] & { name: string })[] };
  pending?: boolean;
  unwatchPending?: boolean;
  pausePending?: boolean;
  pauseAvailable?: boolean;
  available?: boolean;
}

export interface WatchStageSource extends StagePictureSource {
  actionFailure?: string;
  displayTitle?: ShareDisplayTitle;
  clearActionFailure?(): void;
  awaitingSource?: boolean;
  retryPending?: boolean;
  stopPending?: boolean;
  leaving?: boolean;
  kind: "watch";
  id: string; userId: string; name: string; title: string; roomName: string; avatar?: string;
  owned: boolean; subscribed: boolean; hidden?: boolean; paused: boolean; pending?: boolean; available?: boolean;
  shareControls?: ReactNode;
  player?: import("../watch-playback").WatchPlayer;
  website: boolean; browserSource: boolean; originalPageAvailable: boolean; onAppWatch?: () => void; onFocusWindow(): Promise<void>;
  originalPageUnavailable?: string;
  receiving?: WatchReceiving;
  interaction?: RoomInteractionSession | null;
  reactions?: MessageReactions;
  audience: readonly AudiencePerson[];
  onJoin(): void; onLeave(): void; onStop(): void; onResume(): Promise<void>;
  onPlayback(patch: Partial<Pick<import("../protocol").WatchPlayback, "paused" | "position" | "rate">>): Promise<void>;
}
export interface WaitingStageSource {
  recovering?: boolean;
  roomId?: string;
  displayTitle?: ShareDisplayTitle;
  kind: "waiting"; id: string; userId: string; name: string; title: string; roomName: string; avatar?: string;
  hidden?: boolean; onClose(): void;
}
export type ChannelStageSource = ScreenStageSource | WatchStageSource | WaitingStageSource;
/** A picture's surface lives while it has any live input, so a moment without a selection keeps its candidate. */
const hasPicture = (source: ScreenStageSource) => source.stage?.step !== "requesting" && (!!source.stream || !!source.inputs?.length);
const stageTitle = (source: ChannelStageSource, t: Copy["t"]) => source.kind === "screen" ? screenTitle(source, t) : source.title;

/** A watched screen's player lasts from its wait through its picture. A withdrawn picture ends it, so the next wait starts without the old frame, and a stream is the player's only while the source has a picture. */
function ScreenVideo({ pictured, ...props }: ComponentProps<typeof ChannelVideo> & { pictured: boolean }) {
  const [life, setLife] = useState({ pictured, epoch: 0 });
  if (life.pictured !== pictured) setLife({ pictured, epoch: life.epoch + (pictured ? 0 : 1) });
  return <ChannelVideo key={life.epoch} {...props} stream={pictured ? props.stream : undefined} inputs={pictured ? props.inputs : undefined} />;
}

function stagePictureRatio(tile: Element) {
  const video = tile.querySelector<HTMLVideoElement>('video[data-selected="true"]');
  return video?.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
}

function SourceOfferAction({ source, primary, disabled, onWatch }: {
  source: ScreenStageSource | WatchStageSource; primary: boolean; disabled: boolean; onWatch(id: string): void;
}) {
  const { t } = useCopy();
  let join = () => onWatch(source.id);
  if (source.kind === "watch") {
    const { receiving } = source;
    if (receiving?.pending || source.leaving) return <ChannelAction icon="x" label={t("common.cancel")}
      disabled={source.leaving} busy={source.leaving} onClick={source.onLeave} />;
    if (source.browserSource || receiving?.peerAvailable && !receiving.peerUnavailable) join = source.onJoin;
    else if (source.onAppWatch) return <ChannelAction icon="window" label={t("watch.openPage")}
      disabled={disabled} busy={source.pending} onClick={source.onAppWatch} />;
    else {
      const hint = receiving?.peerAvailable && receiving.peerUnavailable ? channelErrorPresentation(receiving.peerUnavailable, t).message
        : source.originalPageUnavailable ?? (source.originalPageAvailable ? t("watch.connectApp") : undefined);
      return hint ? <small>{hint}</small> : null;
    }
  }
  return <ChannelAction icon="eye" label={t("screen.watch")} primary={primary}
    disabled={disabled || (source.kind === "screen" && !hasPeerTransport())} busy={source.pending} onClick={join} />;
}

const audienceHeadings = [
  ["active", "screen.pictureReceived"],
  ["preparing", "screen.audienceWaiting"],
  ["failed", "screen.audienceUnavailable"],
  ["joined", "watch.joined"],
  ["notWatching", "screen.audienceNotWatching"],
] as const;

const audienceCounts = [
  ["active", "screen.pictureReceivedCount"],
  ["preparing", "screen.audienceWaitingCount"],
  ["failed", "screen.audienceUnavailableCount"],
] as const;

export function SourceAudience({ people, joined = false }: { people: readonly AudiencePerson[]; joined?: boolean }) {
  const { t, lang } = useCopy();
  const id = useId(), trigger = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const panelRef = useAnchoredPopover(trigger, panel, { side: "above", align: "end", maxHeight: 360 });
  const duplicates = duplicateMemberNames(people);
  const groups: Record<AudiencePerson["state"], AudiencePerson[]> = { active: [], preparing: [], failed: [], joined: [], notWatching: [] };
  for (const person of people) groups[person.state].push(person);
  // A watch counts joined viewers even without a confirmed picture. Waiting and failed viewers have separate counts.
  const count = groups.active.length + groups.joined.length;
  const title = new Intl.ListFormat(lang, { style: "narrow" }).format(audienceCounts
    .filter(([state]) => state === "active" || groups[state].length)
    .map(([state, key]) => state === "active" && joined ? t("watch.viewersCount", { count: String(count) })
      : t(key, { count: String(state === "active" ? count : groups[state].length) })));
  const label = t(joined ? "watch.joined" : "screen.viewers");
  return <span ref={trigger} className="c3-screen-audience">
    <Btn icon={joined ? viewingAppearance.joined.icon : "eye"} quiet size="dense" expanded={open} controls={id} popoverTarget={id}
      title={{ text: title }} textTooltip iconOverlay={<>
        <span aria-hidden="true">{count}</span>
        {(["preparing", "failed"] as const).map(state => groups[state].length > 0 &&
          <span key={state} className="c3-audience-count" data-viewing={state} aria-hidden="true">
            <ViewingGlyph state={state} size={14} />{groups[state].length}
          </span>)}
      </>} />
    <div id={id} ref={panelRef} popover="auto" role="dialog" aria-label={label}
      className="lr-anchored-card c3-screen-audience-panel" onToggle={event => {
        if (event.target === event.currentTarget) setOpen(event.newState === "open");
      }}>
      {people.length ? audienceHeadings.map(([state, heading]) => {
        const members = groups[state];
        if (!members.length) return null;
        const headingId = `${id}-${state}`;
        // The heading says the state once, with its glyph; a row is the person.
        return <section key={state} aria-labelledby={headingId}>
          <h3 id={headingId} className="c3-section-label"><span data-viewing={state}><ViewingGlyph state={state} size={14} />{t(heading)}</span> <span>{members.length}</span></h3>
          {members.map(person => <ChannelUser key={person.userId} id={person.userId} name={memberName(person.userId, person.name, duplicates.has(person.name))}
            avatar={person.avatar} self={false} owner={false} online
            description={person.waitingForCapacity ? t("screen.audienceWaitingForCapacity")
              : person.udpPreparation && t(udpPreparationCopy[person.udpPreparation])} />)}
        </section>;
      }) : <><h3>{label}</h3><p>{t(joined ? "watch.noViewers" : "screen.noViewers")}</p></>}
    </div>
  </span>;
}

function PausedCaption() {
  const { t } = useCopy();
  return <small className="c3-watch-paused"><Glyph name="pause" size={14} />{t("host.paused")}</small>;
}

function PictureCaption({ source, title }: { source: ChannelStageSource; title: string }) {
  return <div className="c3-picture-caption">
    <ShareTitleText title={title} displayTitle={source.displayTitle} />
    <small><bdi>{source.name}</bdi></small>
  </div>;
}

function SourceSocial({ source }: { source: ScreenStageSource | WatchStageSource }) {
  const social = useRef<HTMLDivElement>(null);
  const watch = source.kind === "watch";
  return <div className="c3-monitor-social" ref={social}>
    <ChannelContentReactions reactions={source.reactions} session={source.interaction ?? null}
      target={{ source: { kind: source.kind, id: source.id } }}
      disabled={source.available === false} effectsEnabled={!source.hidden}
      effectAnchor={() => social.current?.parentElement?.querySelector(":scope > .lr-person") ?? null} />
    <SourceAudience people={source.audience} joined={watch} />
  </div>;
}

export interface ChannelStageProps {
  /** Measure the settled living-room area before painting a companion change. */
  companion: "chat" | "people" | "connections" | "none";
  theaterMode: ReturnType<typeof useTheaterMode>;
  onPlaybackSettings(trigger: HTMLButtonElement): void;
  sources: ChannelStageSource[];
  preparations?: { key: string; phase: "picker" | "preparing"; onCancel(button?: HTMLButtonElement): void }[];
  hasPublishedShare?: boolean;
  focusedId: string | null;
  canSubscribe: boolean;
  selectedRoomId?: string;
  onOpenConnections?(): void;
  onFocus: (id: string | null) => void;
  onWatch: (id: string) => void;
  onUnwatch: (id: string) => void;
  onRetryPicture?: (id: string) => void;
  onPause: (id: string, paused: boolean) => Promise<void>;
  onStop: (id: string) => void;
  onPresentation?: ChannelActions["screenPresentation"];
  onInputPolicy: (publicationId: string, mode: RemoteControlMode, password?: string) => Promise<void>;
  onInputDecide: (publicationId: string, requestId: string, allow: boolean) => Promise<void>;
  onInputSimultaneous: (publicationId: string, enabled: boolean) => Promise<void>;
  onInputShortcut: (publicationId: string, key?: number) => Promise<ChannelStopShortcut>;
}

function SourceControl({ source, onInputPolicy, onInputDecide, onInputSimultaneous, onInputShortcut }: {
  source: ScreenStageSource & { remoteControl: NonNullable<ScreenStageSource["remoteControl"]> };
} & Pick<ChannelStageProps, "onInputPolicy" | "onInputDecide" | "onInputSimultaneous" | "onInputShortcut">) {
  const shortcut = useCallback((key?: number) => onInputShortcut(source.id, key), [onInputShortcut, source.id]);
  return <HostRemoteControl {...source.remoteControl} iconOnly size="dense"
    onPolicy={(mode, password) => onInputPolicy(source.id, mode, password)}
    onDecide={(id, allow) => onInputDecide(source.id, id, allow)}
    onShortcut={source.remoteControl.canSetStopShortcut ? shortcut : undefined}
    onSimultaneous={enabled => onInputSimultaneous(source.id, enabled)} />;
}

function isTileClick({ currentTarget, target }: MouseEvent<HTMLElement>) {
  return target instanceof Element && currentTarget.contains(target)
    && !target.closest("button, input, select, a, [popover], .lr-media-controls");
}

/** Subscription belongs to the caller. Focus only changes the layout of existing players. */
export function ChannelStage({ companion, theaterMode: [theater, setTheater], onPlaybackSettings, sources, preparations, hasPublishedShare, focusedId, canSubscribe, selectedRoomId, onOpenConnections, onFocus: onChangeFocus, onWatch, onUnwatch, onRetryPicture, onPause, onStop, onPresentation,
  onInputPolicy, onInputDecide, onInputSimultaneous, onInputShortcut }: ChannelStageProps) {
  const { lang, t } = useCopy();
  const retained = sources.filter(source => source.kind === "waiting" || source.owned || source.subscribed || source.kind === "screen" && source.stage?.step === "requesting");
  const active = retained.filter(source => !source.hidden);
  const watching = active.some(source => source.kind !== "waiting" && !source.owned && source.subscribed);
  const available = sources.filter((source): source is ScreenStageSource | WatchStageSource => source.kind !== "waiting" && !source.hidden && !retained.includes(source));
  const focused = active.find(source => source.id === focusedId);
  const automaticEmbed = (focused?.kind === "watch" && focused.player?.presentation.kind === "embed" ? focused
    : active.find(source => source.kind === "watch" && source.player?.presentation.kind === "embed"))?.id;
  const layoutSources = JSON.stringify([active.map(source => source.id), available.map(source => source.id)]);
  const stage = useRef<HTMLElement>(null), grid = useRef<HTMLDivElement>(null);
  useStagePicture(stage, sources);
  const pendingFocus = useRef<{ id: string; trigger: Element | null } | null>(null);
  const onFocus = (id: string | null) => {
    pendingFocus.current = id && id !== focused?.id
      ? { id, trigger: document.activeElement?.closest(".c3-monitor-layout-action button") ?? null }
      : null;
    onChangeFocus(id);
  };
  const [columns, setColumns] = useState<number>();
  const fitGrid = !theater && (!focused || active.length === 1);
  const [tileSizes, setTileSizes] = useState<StageTile[]>();
  const [focusedWidth, setFocusedWidth] = useState<number>();
  const [sideStrip, setSideStrip] = useState(false);
  useLayoutEffect(() => {
    const parent = stage.current, tiles = grid.current;
    if (!parent || !tiles || theater || !active.length) { setColumns(undefined); setSideStrip(false); setTileSizes(undefined); return; }
    const measure = () => {
      const style = getComputedStyle(parent), children = [...parent.children].filter(child => getComputedStyle(child).display !== "none") as HTMLElement[];
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const gap = parseFloat(style.rowGap) || 0;
      const layout = getComputedStyle(tiles);
      const width = tiles.clientWidth;
      const tileGap = parseFloat(layout.columnGap) || 0;
      const minimumWidth = parseFloat(layout.getPropertyValue("--stage-tile-min"));
      if (focused && !fitGrid) {
        const main = tiles.querySelector<HTMLElement>("article.is-focused")!;
        const thumbs = [...tiles.querySelectorAll<HTMLElement>("article.is-thumbnail")];
        setFocusedWidth(width);
        setSideStrip(stageFocusSidebar(width, tiles.clientHeight, stagePictureRatio(main),
          main.querySelector("footer")!.offsetHeight + 2, tileGap, thumbs.map(tile => ({ width: tile.offsetWidth, height: tile.offsetHeight })), minimumWidth));
        return;
      }
      const capped = style.maxHeight.endsWith("px") && style.flexGrow === "0";
      const availableHeight = capped ? parseFloat(style.maxHeight) : parent.clientHeight;
      const height = availableHeight - padding - children.filter(child => child !== tiles).reduce((sum, child) => sum + child.offsetHeight, 0)
        - gap * (children.length - 1);
      const footer = Math.max(...[...tiles.querySelectorAll<HTMLElement>("article:not([hidden]) > footer")].map(node => node.offsetHeight));
      const ratios = [...tiles.children].filter(tile => !(tile as HTMLElement).hidden).map(stagePictureRatio);
      const minimumHeight = parseFloat(layout.getPropertyValue("--c3-stage-picture-min"));
      const updateTileSizes = (next: StageTile[]) => setTileSizes(previous =>
        previous && previous.length === next.length && previous.every((tile, index) =>
          tile.width === next[index].width && tile.height === next[index].height)
          ? previous : next);
      // A single phone picture fits with its footer. Multiple pictures scroll in one column.
      if (ratios.length > 1 && parent.closest('[data-sidebars="phone"]')) {
        setColumns(1);
        updateTileSizes(ratios.map(ratio => ({ width, height: width / ratio })));
        return;
      }
      const fitted = fittedStage(width, height, ratios, tileGap, footer, minimumWidth, minimumHeight);
      setColumns(fitted.columns);
      updateTileSizes(fitted.tiles);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    if (fitGrid && parent.parentElement) observer.observe(parent.parentElement);
    if (focused && !fitGrid) {
      observer.observe(tiles);
      for (const thumb of tiles.querySelectorAll("article.is-thumbnail")) observer.observe(thumb);
    }
    const selection = new MutationObserver(measure);
    selection.observe(tiles, { subtree: true, attributes: true, attributeFilter: ["data-selected"] });
    for (const child of parent.children) if (child !== tiles) observer.observe(child);
    for (const footer of tiles.querySelectorAll("article > footer")) observer.observe(footer);
    tiles.addEventListener("loadedmetadata", measure, true);
    tiles.addEventListener("resize", measure, true);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      selection.disconnect();
      tiles.removeEventListener("loadedmetadata", measure, true);
      tiles.removeEventListener("resize", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, [layoutSources, focused?.id, theater, lang, companion, fitGrid, preparations?.length, hasPublishedShare]);
  useLayoutEffect(() => {
    for (const tile of grid.current?.querySelectorAll<HTMLElement>('article[hidden], article.is-thumbnail') ?? []) {
      for (const panel of tile.querySelectorAll<HTMLElement>('[popover]:popover-open')) panel.hidePopover();
    }
  }, [layoutSources, focused?.id]);
  // Stop and Stop watching give up their words before a picture's name keeps fewer than its first characters, and a compact
  // caption then moves the share's tools into its settings card: captions condense before the settings surface takes
  // adjustments (visual language, Space Priority).
  const titles = active.map(source => stageTitle(source, t)).join("\n");
  useLayoutEffect(() => {
    const view = grid.current?.ownerDocument.defaultView;
    if (!grid.current || !view) return;
    const rows = [...grid.current.querySelectorAll<HTMLElement>(".c3-monitor-source-row")].flatMap(row => {
      // A numbered title truncates its name before its number.
      const title = row.querySelector<HTMLElement>(".c3-monitor-source .c3-share-title-base") ?? row.querySelector<HTMLElement>(".c3-monitor-source strong");
      const actions = row.querySelector<HTMLElement>(".c3-monitor-tile-actions");
      return title && actions ? [[row, [title], actions] as const] : [];
    });
    return observeTitleFit(view, rows, [["closeIcon", false]]);
  }, [layoutSources, focused?.id, theater, titles]);
  useLayoutEffect(() => {
    const request = pendingFocus.current;
    pendingFocus.current = null;
    const tiles = grid.current;
    if (!tiles || !request || request.id !== focused?.id) return;
    // The focus button can scroll the strip down and disappears when its tile moves to the main row.
    tiles.scrollTop = 0;
    if (request.trigger && !request.trigger.isConnected && document.activeElement === document.body) {
      const main = tiles.querySelector<HTMLElement>(".c3-monitor-tile.is-focused");
      if (!main) return;
      const player = main.querySelector<HTMLVideoElement>('video[data-selected="true"]');
      const target = elementVisible(player, { visibilityProperty: true }) ? player
        : [...main.querySelectorAll<HTMLButtonElement>("button:enabled")].find(button =>
          elementVisible(button, { opacityProperty: true, visibilityProperty: true }) && !button.closest("[inert]"));
      target?.focus({ preventScroll: true });
      if (document.activeElement === target) return;
      main.tabIndex = -1;
      main.addEventListener("blur", () => main.removeAttribute("tabindex"), { once: true });
      main.focus({ preventScroll: true });
    }
  }, [focused?.id]);
  const hasFocusedMedia = focused?.kind === "watch" ? !!focused.player?.video : focused?.kind === "screen" && hasPicture(focused);
  useEffect(() => { if (!hasFocusedMedia) setTheater(false); }, [focused?.id, hasFocusedMedia, setTheater]);
  if (!sources.length && !preparations?.length) return null;
  const layoutControls = active.length > 1 && <div className="c3-monitor-layout">
    {focused && <label className="c3-theater-source">
      <select className="lr-select" aria-label={t("screen.switchScreen")} value={focused.id} onChange={event => onFocus(event.target.value)}>
        {active.map(source => <option key={source.id} value={source.id}>{stageTitle(source, t)} / {source.name} / {source.roomName}</option>)}
      </select></label>}
    <div className="lr-toggle" role="group" aria-label={t("screen.layout")}>
      <Tooltip text={t("screen.gridView")}>
        <button type="button" className={!focused ? "is-selected" : undefined} aria-pressed={!focused}
          aria-label={t("screen.gridView")} onClick={() => onFocus(null)}>
          <Glyph name="screenGrid" size={16} />
        </button>
      </Tooltip>
      <Tooltip text={t("screen.focusView")}>
        <button type="button" className={focused ? "is-selected" : undefined} aria-pressed={!!focused}
          aria-label={t("screen.focusView")} onClick={() => onFocus(focused?.id ?? active[0].id)}>
          <Glyph name="screenFocus" size={16} />
        </button>
      </Tooltip>
    </div>
  </div>;

  return <section ref={stage} hidden={!active.length && !available.length && !preparations?.length} className={`c3-monitor${theater && focused ? " is-theater" : ""}`} aria-label={t("screen.sharedScreens")}>

    {preparations?.map(({ key, phase, onCancel }) => <article key={key} className="c3-monitor-tile c3-preparation">
      <div className="c3-monitor-wait">
        <BrandLoader />
        <span role="status">{t(phase === "picker" ? "host.capture.chooseInSystem" : "host.capture.preparingPicture")}</span>
        {hasPublishedShare && <small>{t("host.capture.cancelPreparationHint")}</small>}
        <Btn icon="x" size="compact" quiet title="host.capture.cancelPreparation" cap="common.cancel" onClick={event => onCancel(event?.currentTarget)} />
      </div>
    </article>)}
    {retained.length > 0 && <>
      <header className="c3-monitor-heading" hidden={!active.length}>
        <div><Glyph name="tv" size={18} /><Cap k={{ text: t("screen.screens") }} /><small>{active.length}</small></div>
        {layoutControls}
      </header>
      <div ref={grid} data-fitted={fitGrid && !!tileSizes || undefined} data-side-strip={!fitGrid && !!focused && !theater && sideStrip || undefined} hidden={!active.length} className={`c3-monitor-grid${focused ? " is-focused" : active.length > 1 ? " is-grid" : ""}`}
        style={{
          "--stage-columns": columns ?? 1,
          "--stage-thumbnails": Math.max(1, active.length - 1),
          "--stage-focused-width": focusedWidth === undefined ? undefined : `${focusedWidth}px`,
        } as CSSProperties}>
        {retained.map(source => {
          const index = active.indexOf(source);
          const isFocused = source.id === focused?.id;
          const thumbnail = !source.hidden && !!focused && !isFocused;
          const focusable = active.length > 1 && !isFocused;
          // Each picture carries its place in the layout: the others offer Focus, the focused one returns to the grid.
          const layoutAction = !theater && active.length > 1 && <span className="c3-monitor-layout-action">{isFocused
            ? <Btn icon="screenGrid" quiet size="dense" title="screen.gridView" textTooltip onClick={() => onFocus(null)} />
            : <Btn icon="screenFocus" quiet size="dense" title={{ text: t("screen.focusNamed", { title: stageTitle(source, t) }) }} textTooltip
              onClick={() => onFocus(source.id)} />}</span>;
          const remainder = active.length % (columns ?? 1);
          const centeredStart = !source.hidden && !focused && remainder && index === active.length - remainder ? (columns ?? 1) - remainder + 1 : undefined;
          const size = fitGrid ? tileSizes?.[index] : undefined;
          // A caption narrower than 480 px keeps glyphs; Focus measures only its grid, which the focused picture spans.
          const captionWidth = fitGrid ? size?.width : isFocused ? focusedWidth : undefined;
          const compactCaption = thumbnail || captionWidth !== undefined && captionWidth <= 480;
          const tileStyle = {
            gridColumn: centeredStart ? `${centeredStart} / span 2` : undefined,
            "--stage-picture-width": size && `${size.width}px`,
            "--stage-picture-height": size && `${size.height}px`,
          } as CSSProperties;
          if (source.kind === "watch") return <WatchStageTile key={`watch:${source.owned ? source.player?.presentationKey ?? source.id : source.id}`} source={source} thumbnail={thumbnail} focused={isFocused} automaticPlayback={source.id === automaticEmbed}
            compactCaption={compactCaption} focusable={focusable} layoutAction={layoutAction} style={tileStyle} onFocus={onFocus} theaterMode={theater && isFocused}
            onToggleTheater={() => { onFocus(source.id); setTheater(!theater); }} />;
          const waiting = source.kind === "waiting";
          const unwatchBusy = !waiting && source.unwatchPending;
          const microphone = !waiting && source.sourceMicrophone;
          const title = stageTitle(source, t);
          const sourceLabel = `${title} / ${source.name} / ${source.roomName}${!waiting && source.localSource ? ` / ${t("screen.localPreview")}` : ""}`;
          const playbackFailed = !waiting && source.playbackError !== undefined;
          const failed = !waiting && !source.paused && Boolean(playbackFailed || source.deliveryFailed);
          // After a failed delivery the room keeps looking for a route. Only while a new one is connecting is the picture on its
          // way back; between attempts the tile shows the failure, in a large box and a small one alike.
          const redelivering = failed && !playbackFailed && (source.stage?.step === "connecting" || source.stage?.step === "connected");
          const waitingForInput = !waiting && !source.localSource && canSubscribe && source.stage?.step === "routing";
          const diagnosis = !waiting && diagnoseChannelFact({ area: "screen", paused: source.paused,
            deliveryFailed: source.deliveryFailed, waitingForInput, playbackError: source.playbackError });
          const retryable = failed || !waiting && !waitingForInput;
          const comic: ComicKind | undefined = thumbnail || source.hidden ? undefined : waiting ? (source.recovering ? "recovering" : "share-ended")
            : source.pictureFailure ? undefined : source.paused ? "host-paused" : playbackFailed && diagnosis ? "playback-failed"
            : source.deliveryFailed ? (redelivering ? "recovering" : "route-failed") : !failed && source.stage ? screenStageComic(source.stage) : undefined;
          const canWaitForPicture = !waiting && source.subscribed && !source.owned && !source.localSource && !source.hidden && !thumbnail
            && canSubscribe && source.available !== false && !source.paused && !failed && !source.pictureFailure
            && !!source.stage;
          // What the person can do about a picture that is not there: one rule, for the tile's wait and the player's.
          const waitActions = !waiting && !source.paused && !source.owned && !source.localSource && (
            <ScreenWaitActions source={source} canSubscribe={canSubscribe} waitingForInput={waitingForInput}
              playbackFailed={playbackFailed} failed={failed} retryable={retryable}
              selectedRoomId={selectedRoomId}
              onRetryPicture={onRetryPicture} onOpenConnections={onOpenConnections} />
          );
          // The share's sound and commentary microphone; a compact tile keeps them in its settings card.
          const publishingActions: PublicationActions = resultHost => !waiting && source.owned && <>
            {source.sourceAudio && <SourceSound sound={source.sourceAudio} title={title} resultHost={resultHost} />}
            {microphone && <VoiceMicrophoneButton title="host.commentary.device" cap="host.commentary.device" capOverflowTooltip
              active={microphone.enabled} quiet busy={microphone.busy && !(microphone.enabled && microphone.canDisable)}
              disabled={(microphone.disabled || microphone.busy) && !(microphone.enabled && microphone.canDisable)}
              onClick={() => microphone.onEnabled(!microphone.enabled)} />}
          </>;
          return <article key={`${source.kind}:${source.id}`} data-compact-caption={compactCaption || undefined} hidden={source.hidden} inert={source.hidden} className={`c3-monitor-tile${isFocused ? " is-focused" : ""}${thumbnail ? " is-thumbnail" : ""}`}
            style={tileStyle}
            data-publication-id={source.id} data-focusable={focusable || undefined} data-playback-controls-scope
            aria-label={sourceLabel}
            onClick={event => {
              if (focusable && isTileClick(event)) onFocus(source.id);
            }}>
            {waiting ? <div className="c3-monitor-wait">{comic && <PictureComic kind={comic} />}<Glyph name="tv" size={24} /><span role="status">{t(source.recovering ? "screen.waitingForShare" : "screen.namedShareEnded", { name: source.name, title })}</span></div>
              : source.obs ? <ObsWaiting input={source.obs} thumbnail={thumbnail} />
              : (canWaitForPicture || hasPicture(source)) ? <ScreenVideo pictured={hasPicture(source)} waitingGame={canWaitForPicture} waitActions={waitActions}
              onOpenConnections={!source.owned && !source.localSource && !source.hidden && !thumbnail && source.roomId === selectedRoomId ? onOpenConnections : undefined} onPlaybackSettings={onPlaybackSettings} stream={source.stream} owned={source.owned} localSource={source.localSource} sourcePaused={source.paused} stage={source.stage}
              onRetryPicture={onRetryPicture ? () => onRetryPicture(source.id) : undefined} retryAvailable={canSubscribe && source.available !== false && !source.pending}
              failure={!source.subscribed && !source.owned ? watchTimeoutError(source.pictureFailure) : source.pictureFailure} clearFailure={source.clearPictureFailure}
              presentation={source.hidden ? "background" : thumbnail ? "thumbnail" : "full"} inputs={source.inputs} onPresentation={onPresentation} input={source.input}
              interaction={source.interaction}
              theaterMode={theater && isFocused} onToggleTheater={() => {
                onFocus(source.id); setTheater(!theater);
              }}
              label={sourceLabel} />
              : <div className="c3-monitor-wait" data-failed={failed && !redelivering || undefined}>
                {comic && <PictureComic kind={comic} />}
                {source.paused || failed && !redelivering || waitingForInput
                  ? <Glyph name={source.paused ? "pause" : failed ? "x" : "tv"} size={24} /> : <BrandLoader />}
                <span role="status">{source.paused ? t("host.pauseNotice") : playbackFailed && diagnosis ? t(diagnosis.message)
                  : source.deliveryFailed ? t("screen.deliveryRetry") : source.stage ? <ScreenStageCaption stage={source.stage} /> : t("screen.connectingPicture")}</span>
                {waitActions}
                {source.pictureFailure && <PictureFailure error={!source.subscribed && !source.owned ? watchTimeoutError(source.pictureFailure) : source.pictureFailure} onDismiss={source.clearPictureFailure} />}</div>}
            <footer>
              <div className="c3-monitor-source-row" data-tooltip-controls>
                <div className="c3-monitor-source-info">
                  <PawnSvg centered color={participantColor(source.userId)} identity={source.userId} avatar={source.avatar} />
                  <div className="c3-monitor-source">
                    <PictureCaption source={source} title={title} />
                  </div>
                  {!waiting && !source.unpublished && <SourceSocial source={source} />}
                </div>
                <div className="c3-monitor-tile-actions">
                  {layoutAction}
                  {!waiting && source.owned && <div className="c3-monitor-publishing" role="group"
                    aria-label={t("screen.sharingControls", { title })}>
                    {source.shareControls ? !source.hidden && source.shareControls(publishingActions, compactCaption) : publishingActions()}
                    {source.remoteControl && <SourceControl source={{ ...source, remoteControl: source.remoteControl }}
                      onInputPolicy={onInputPolicy} onInputDecide={onInputDecide} onInputSimultaneous={onInputSimultaneous} onInputShortcut={onInputShortcut} />}
                    {/* Pause holds the picture a share sends, so a share whose OBS sends none has nothing to pause. */}
                    {!source.obs && <ScreenPauseControl source={source} onPause={onPause} />}
                    <span className="c3-monitor-close"><Btn icon="stop" tone="danger" size="dense"
                      title={{ text: t("screen.stopSharing", { title }) }} cap={compactCaption ? undefined : "host.stop"} capOverflowTooltip
                      textTooltip={compactCaption} busy={source.pending} disabled={source.pending} onClick={() => onStop(source.id)} /></span>
                  </div>}
                  {(waiting || !source.owned) && <span className="c3-monitor-close">{(waiting ? source.recovering : source.subscribed)
                    ? <Btn icon="eyeOff" quiet size="dense" title={{ text: t("screen.stopWatching", { title }) }} textTooltip={compactCaption}
                      cap={compactCaption ? undefined : "screen.stopWatching.short"} capOverflowTooltip
                      busy={unwatchBusy} disabled={unwatchBusy} onClick={waiting ? source.onClose : () => onUnwatch(source.id)} />
                    : <Btn icon="x" quiet size="dense" title={waiting ? "notice.dismiss" : "common.cancel"} textTooltip={waiting || compactCaption}
                      cap={waiting || compactCaption ? undefined : "common.cancel"} capOverflowTooltip
                      busy={unwatchBusy} disabled={unwatchBusy} onClick={waiting ? source.onClose : () => onUnwatch(source.id)} />}</span>}
                </div>
              </div>
              {microphone && <ChannelSettingsError error={microphone.error ?? null} />}
            </footer>
          </article>;
        })}
      </div>
    </>}
    {available.length > 0 && <section className="c3-monitor-directory" aria-label={t("screen.availableScreens")}>
      <div className="c3-monitor-directory-heading"><Glyph name="tv" size={17} />
        <Cap k={{ text: t("screen.availableToWatch") }} /><small>{available.length}</small>
      </div>
      <div className="c3-monitor-offers">
        {available.map(source => <div key={source.id} className="c3-monitor-offer" data-source-id={source.id}
          role="group" aria-label={`${stageTitle(source, t)}, ${source.name}`}>
          <div className="c3-monitor-offer-identity">
            <PawnSvg centered color={participantColor(source.userId)} identity={source.userId} avatar={source.avatar} />
            <div><ShareTitleText title={stageTitle(source, t)} displayTitle={source.displayTitle} /><small>{source.name}</small></div>
          </div>
          <div className="c3-monitor-offer-actions" data-tooltip-controls>
            {source.kind === "watch" ? <SourceAudience people={source.audience} joined /> : <SourceAudience people={source.audience} />}
            {source.paused && <PausedCaption />}
            <SourceOfferAction source={source} primary={!watching} disabled={!canSubscribe || source.available === false} onWatch={onWatch} />
          </div>
          {source.kind === "watch" && source.actionFailure && <PictureFailure error={watchTimeoutError(source.actionFailure)} onDismiss={source.clearActionFailure} />}
          {source.kind === "screen" && source.pictureFailure && <PictureFailure error={watchTimeoutError(source.pictureFailure)} onDismiss={source.clearPictureFailure} />}
        </div>)}
      </div>
    </section>}
  </section>;
}

function WatchStageTile({ source, thumbnail, compactCaption, focused, focusable, layoutAction, style, onFocus, theaterMode, onToggleTheater, automaticPlayback }: {
  source: WatchStageSource; thumbnail: boolean; compactCaption: boolean; focused: boolean; focusable: boolean; layoutAction: ReactNode; style: CSSProperties;
  onFocus(id: string | null): void; theaterMode: boolean; onToggleTheater(): void;
  automaticPlayback: boolean;
}) {
  const { t } = useCopy();
  const embedded = source.player?.presentation.kind === "embed";
  const playbackAction = useSettingsAction(!source.hidden, source.player);
  const windowAction = useSettingsAction(!source.hidden, source.player);
  return <article data-compact-caption={compactCaption || undefined} hidden={source.hidden} inert={source.hidden} data-embed={source.player?.presentation.kind === "embed" || undefined} data-publication-id={source.id} data-source-kind="watch" data-watch-mode={source.receiving?.mode} data-focusable={focusable || undefined} data-playback-controls-scope
    className={`c3-monitor-tile${focused ? " is-focused" : ""}${thumbnail ? " is-thumbnail" : ""}`}
    style={style}
    aria-label={`${source.title} / ${source.name} / ${source.roomName}`} onClick={event => {
      if (focusable && isTileClick(event)) onFocus(source.id);
    }}>
    {source.player ? <ChannelWatchVideo player={source.player} activityId={source.id} owned={source.owned} paused={source.paused} label={source.title}
      actionFeedback={source.actionFailure || playbackAction.error || windowAction.error ? <>
        {source.actionFailure && <PictureFailure error={source.actionFailure} onDismiss={source.clearActionFailure} />}
        {playbackAction.error && <PictureFailure error={playbackAction.error} onDismiss={playbackAction.clearError} />}
        {windowAction.error && <PictureFailure error={windowAction.error} onDismiss={windowAction.clearError} />}
      </> : undefined}
      website={source.website} originalPageAvailable={source.originalPageAvailable} originalPageUnavailable={source.originalPageUnavailable} onAppWatch={source.onAppWatch} onFocusWindow={() => { void windowAction.run(source.onFocusWindow); }}
      receiving={source.receiving} interaction={source.interaction} retryPending={source.retryPending} automaticPlayback={automaticPlayback} nativeStage={focused || !focusable && !thumbnail}
      disabled={source.available === false} presentation={source.hidden ? "background" : thumbnail ? "thumbnail" : "full"}
      theaterMode={theaterMode} onToggleTheater={onToggleTheater}
      onPlayback={patch => { if (embedded && patch.paused === false) onFocus(source.id); void playbackAction.run(() => source.onPlayback(patch)); }}
      onResume={() => {
        if (embedded) {
          onFocus(source.id);
          if (source.player?.presentation.kind === "embed") source.player.presentation.element.scrollIntoView({ block: "nearest" });
        }
        // The player owns recovery failures, including a failed replacement.
        void source.onResume().catch(() => {});
      }} />
      : <div className="c3-monitor-wait" role="status">{source.actionFailure ? <PictureFailure error={watchTimeoutError(source.actionFailure)} onDismiss={source.clearActionFailure} /> : source.website && !source.pending ? <><Glyph name="globe" size={25} /><span>{t(source.awaitingSource ? "watch.waiting" : "watch.browserFailed")}</span>
        {!source.owned && (source.onAppWatch
          ? <Btn icon="window" title="watch.openPage" cap="watch.openPage" disabled={source.available === false} onClick={source.onAppWatch} />
          : !(source.receiving?.peerAvailable && !source.receiving.peerUnavailable) && (source.originalPageUnavailable
            ? <small>{source.originalPageUnavailable}</small> : source.originalPageAvailable && <small>{t("watch.connectApp")}</small>))}
        {source.receiving && <WatchPeerAction receiving={source.receiving} />}</>
        : <><BrandLoader /><span>{t("watch.waiting")}</span></>}</div>}
    <footer><div className="c3-monitor-source-row" data-tooltip-controls>
      <div className="c3-monitor-source-info">
        <PawnSvg centered color={participantColor(source.userId)} identity={source.userId} avatar={source.avatar} />
        <div className="c3-monitor-source"><PictureCaption source={source} title={source.title} />
          {source.paused && <PausedCaption />}
        </div>
        <SourceSocial source={source} />
      </div>
      <div className="c3-monitor-tile-actions">
        {layoutAction}
        {source.owned ? <div className="c3-monitor-publishing" role="group" aria-label={t("screen.sharingControls", { title: source.title })}>
          {!source.hidden && source.shareControls}
          <span className="c3-monitor-close"><Btn icon="stop" tone="danger" size="dense"
            title={{ text: t("screen.stopSharing", { title: source.title }) }} cap={compactCaption ? undefined : "host.stop"} capOverflowTooltip
            textTooltip={compactCaption} busy={source.stopPending} disabled={source.stopPending} onClick={source.onStop} /></span>
        </div> :
        <span className="c3-monitor-close"><Btn icon={source.subscribed ? "eyeOff" : "x"} quiet size="dense"
          title={source.subscribed ? { text: t("screen.stopWatching", { title: source.title }) } : "common.cancel"}
          cap={compactCaption ? undefined : source.subscribed ? "screen.stopWatching.short" : "common.cancel"} capOverflowTooltip
          textTooltip={compactCaption} busy={source.leaving} disabled={source.leaving}
          onClick={source.onLeave} /></span>}
      </div>
    </div></footer>
  </article>;
}
