import { useElementLayout } from "../../lib/use-element-size";
import { hasPeerTransport } from "../../webrtc/availability";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { pictureState, receivePreparationLabel, udpPreparationCopy, type PictureState, type ScreenStageStatus } from "../presentation";
import { memberName, duplicateMemberNames } from "../member-name";
import { createPortal } from "react-dom";
import { useStagePicture } from "./use-stage-picture";
import type { SourceSound } from "../source-following";
import { PawnSvg } from "../../components/living/Pawn";
import { Tooltip } from "../../components/living/Tooltip";
import { participantColor } from "../../components/living/participant-color";
import { Glyph } from "../../ui/icons";
import { useCopy, type Copy } from "../../ui/copy";
import { ChannelVideo, PictureComic, PictureFailure, ScreenStageCaption, screenStageComic, screenWaitStep, useScreenStageLongWait } from "./ChannelMedia";
import { ChannelWatchVideo, WatchPeerAction, type WatchReceiving } from "./ChannelWatchVideo";
import { ChannelAction } from "./ChannelAction";
import type { ChannelActions, ChannelScreenInput } from "../types";
import type { ScreenPlaybackError } from "../../media/viewer-playback";
import "./channel-stage.css";
import type { InputTransport } from "../../remote-control/input-route";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import type { RemoteControlMode } from "../../remote-control/protocol";
import type { ChannelRemoteControlState, NativeExternalInput } from "../app-link";
import { ObsWaiting } from "./ChannelExternalInput";
import { HostRemoteControl, remoteControlId, type HostRemoteRequestDecisions } from "../../components/living/HostRemoteControl";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { fittedStage, focusedStage, offersColumn, type FocusedStage, type StageTile } from "../stage-layout";
import { Btn, Cap } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { ChannelUser, ViewingGlyph } from "./ChannelUser";
import { goneShareText, screenTitle, viewingAppearance, type AudiencePerson, type ShareDisplayTitle } from "../presentation";
import type { MessageReactions, ScreenSource } from "../protocol";
import { ChannelContentReactions } from "./ChannelContentReactions";
import { BrandLoader, BrandMark } from "../../components/living/BrandMark";
import { WaitingCaption } from "../../components/living/WaitingStatus";
import { ShareTitleText } from "./ShareTitle";
import { ChannelSettingsDialog } from "./ChannelSettingsDialog";
import { ConnectionStatusButton, type ConnectionIndicatorState } from "./ConnectionStatusButton";
import { useSettingsAction } from "../../ui/use-settings-action";
import { FIRST_CHARACTERS, observeTitleFit } from "../../ui/title-fit";
import { ChannelDiagnosisHelp } from "../../components/ChannelDiagnosisHelp";
import { diagnoseChannelFact, type ChannelDiagnosis } from "../../ui/diagnosis";
import { Comic, type ComicKind } from "../../components/living/Comic";

const PICTURE_BARS: Record<PictureState, ConnectionIndicatorState> = {
  paused: "normal", playbackFailed: "failed", noRoute: "failed", redelivering: "recovering", waiting: "connecting", interrupted: "recovering", playing: "normal",
};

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
  const details: string[] = [];
  if (admitted && !playbackFailed) details.push(t("diagnosis.roomAdmitted"));
  const udp = receivePreparationLabel(t, stage?.peer, udpPreparation);
  if (!playbackFailed && udp && !udpUnsuccessful) details.push(udp);
  if (stage?.peer === "site") details.push(t("connection.siteForwarding"));
  if (!playbackFailed && stage?.waitingForCapacity) details.push(t("screen.waitingForCapacity"));
  return <>
    <ChannelAction icon="help" label={t(needsAttention ? "screen.troubleConnecting" : "screen.pictureHelp")} hasPopup="dialog" quiet onClick={() => setOpen(true)} />
    {open && <ChannelSettingsDialog compact dismissOnBackdrop title={t("screen.pictureHelp")} onClose={() => setOpen(false)}>
      <div className="c3-settings-panels c3-diagnosis-result">
        {routeFailed && <Comic kind="route-failed" theme="paper" />}
        <p className="c3-diagnosis-verdict">{t(effectiveDiagnosis.message, effectiveDiagnosis.params)}</p>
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
          {onOpenRoomRelay && <Btn icon="settings" size="compact" quiet
            title="diagnosis.enableForwarding" cap="diagnosis.enableForwarding"
            onClick={() => { setOpen(false); onOpenRoomRelay(); }} />}
        </div>}
        {onOpenConnections && <div className="c3-diagnosis-secondary-actions">
          <Btn icon="bars" size="dense" quiet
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
  const waiting = !!stage && stage.step !== "ready";
  const routeFailed = failed && !playbackFailed;
  const slowWait = useScreenStageLongWait(waiting && !failed && canSubscribe ? stage : undefined);
  const retryDisabled = !canSubscribe || source.available === false || source.pending;
  const diagnose = (slow: boolean) => diagnoseChannelFact({
    area: "screen", paused: source.paused,
    deliveryFailed: failed && source.deliveryFailed, unsupportedCodec: source.unsupportedCodec, waitingForInput, slowWait: slow, playbackError: source.playbackError,
  });
  const current = diagnose(slowWait);
  // A wait that goes well asks nothing of the person, so its actions come with the slow line. They keep their place from
  // the start, as the status keeps room for that line, so their arrival moves nothing.
  const later = !current && waiting && !failed && canSubscribe && !stage?.waitingForCapacity;
  const diagnosis = current ?? (later ? diagnose(true) : undefined);
  const help = diagnosis && canSubscribe && !source.pending && !source.hidden;
  if (!(onRetryPicture && retryable) && !help) return null;
  return <div className="c3-monitor-wait-actions" data-later={later || undefined} inert={later || undefined}>
    {onRetryPicture && retryable && <Btn icon="refresh" size="compact" quiet
      title="screen.retryPicture" cap="screen.retryPicture" disabled={retryDisabled}
      onClick={() => onRetryPicture(source.id)} />}
    {help && <PictureDeliveryHelp
      key={source.deliveryScope} diagnosis={diagnosis} admitted={source.pictureAdmitted} playbackFailed={playbackFailed}
      routeFailed={routeFailed} needsAttention={failed || slowWait || later} stage={stage}
      onRetry={onRetryPicture && retryable && !retryDisabled ? () => onRetryPicture(source.id) : undefined}
      onOpenRoomRelay={routeFailed ? source.onOpenRoomRelaySettings : undefined}
      onConnectApp={source.onConnectApp}
      onOpenConnections={source.roomId === selectedRoomId ? onOpenConnections : undefined} />}
  </div>;
}

interface StagePictureSource {
  /** Your own share's tools on its row. Marks that come and go stand in the row's place for them. */
  shareControls?(marks: HTMLElement | null): ReactNode;
  /** What your own share waits for, or what came of its last change. */
  shareStatus?: ReactNode;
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
  videoUnavailable?: boolean;
  unsupportedCodec?: string;
  playbackError?: ScreenPlaybackError;
  /** The sound this page's person set for the picture, which its next player starts at. */
  sound?: SourceSound;
  onSound?(sound: SourceSound): void;
  /** The last Watch or Retry picture failure, shown wherever this picture currently is. */
  pictureFailure?: string;
  /** Your share's OBS input while OBS sends it no picture, before the first or after OBS stops. OBS streaming starts the
   *  share for the room or resumes it there. */
  obs?: NativeExternalInput;
  /** Your OBS share before its first picture: only this page has it, so nobody watches it yet. */
  unpublished?: boolean;
  clearPictureFailure?(): void;
  deliveryScope?: string;
  stage?: ScreenStageStatus;
  onOpenRoomRelaySettings?(): void;
  onConnectApp?(): void;
  stream?: MediaStream;
  interaction?: RoomInteractionSession | null;
  inputs?: readonly ChannelScreenInput[];
  input?: InputTransport;
  remoteControl?: Omit<ChannelRemoteControlState, "requests"> & {
    requests: (ChannelRemoteControlState["requests"][number] & { name: string })[];
    decisions: HostRemoteRequestDecisions;
  };
  pending?: boolean;
  unwatchPending?: boolean;
  pausePending?: boolean;
  pauseAvailable?: boolean;
  available?: boolean;
}

export interface WatchStageSource extends StagePictureSource {
  buffering?: boolean;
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
  player?: import("../watch-playback").WatchPlayer;
  website: boolean; addressed: boolean; browserSource: boolean; originalPageAvailable: boolean; onAppWatch?: () => void; onFocusWindow(): Promise<void>;
  originalPageUnavailable?: string;
  receiving?: WatchReceiving;
  interaction?: RoomInteractionSession | null;
  reactions?: MessageReactions;
  audience: readonly AudiencePerson[];
  onJoin(): void; onLeave(): void; onStop(): void; onResume(): Promise<void>;
  onPlayback(patch: Partial<Pick<import("../protocol").WatchPlayback, "paused" | "position" | "rate">>): Promise<void>;
}
/** A tile that holds a picture's place: a share that ended or is coming back, or one of your own being prepared. */
export interface WaitingStageSource {
  /** What came before the wait. */
  sourceKind?: "screen" | "watch";
  recovering?: boolean;
  /** The share can come back only after its room, which is offline. */
  roomAway?: boolean;
  /** Your new share, from the system's picker until its first picture; closing the tile cancels it. */
  preparing?: "picker" | "preparing";
  roomId?: string;
  displayTitle?: ShareDisplayTitle;
  kind: "waiting"; id: string; userId: string; name: string; title: string; roomName: string; avatar?: string;
  hidden?: boolean; onClose(): void;
}
export type ChannelStageSource = ScreenStageSource | WatchStageSource | WaitingStageSource;
/** A screen on its way back keeps its player. */
const screenReturns = (source: WaitingStageSource) => !!source.recovering && source.sourceKind === "screen";
/** A picture's surface lives while it has any live input, so a moment without a selection keeps its candidate. */
const hasPicture = (source: ScreenStageSource) => source.stage?.step !== "requesting" && (!!source.stream || !!source.inputs?.length);
const stageTitle = (source: ChannelStageSource, t: Copy["t"]) => source.kind === "screen" ? screenTitle(source, source.name, t) : source.title;
/** A picture in words: its title, its person unless the title names them, then what else tells it apart. */
const describePicture = (source: ChannelStageSource, t: Copy["t"], ...rest: (string | false)[]) =>
  [stageTitle(source, t), !source.displayTitle?.ofPerson && source.name, ...rest].filter(Boolean).join(" / ");

const captionLayout = (width: number) => ({ compact: width <= 480 });

/** The stage's tiles in their order, each with its key. A picture keeps its tile and its place while it is waited for and
 *  gives both to its successor, so full screen, the player and its last frame outlast the change. */
function useStageTiles(sources: readonly ChannelStageSource[]): { tiles: ChannelStageSource[]; keys: ReadonlyMap<string, string> } {
  const previous = useRef<ReadonlyMap<string, string>>(new Map());
  const before = previous.current, places = [...before.values()], taken = new Set(sources.flatMap(source => before.get(source.id) ?? []));
  const keys = new Map<string, string>();
  const key = (source: ChannelStageSource) => {
    const inherited = source.kind !== "waiting" && source.predecessor && before.get(source.predecessor.id);
    return before.get(source.id) ?? (inherited && !taken.has(inherited) ? inherited : `${source.kind}:${source.id}`);
  };
  for (const source of sources) keys.set(source.id, key(source));
  const place = (source: ChannelStageSource) => places.indexOf(keys.get(source.id)!);
  const standing = sources.filter(source => place(source) >= 0).sort((a, b) => place(a) - place(b));
  const tiles = sources.map(source => place(source) >= 0 ? standing.shift()! : source);
  useLayoutEffect(() => { previous.current = new Map(tiles.map(({ id }) => [id, keys.get(id)!])); });
  return { tiles, keys };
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
          {members.map(person => {
            const name = memberName(person.userId, person.name, duplicates.has(person.name));
            const codec = person.unsupportedCodec;
            const reason = codec && t("channel.error.senderCodecUnsupported", { codec, name });
            return <ChannelUser key={person.userId} id={person.userId} name={name}
              avatar={person.avatar} self={false} owner={false} online
              actions={reason && <Tooltip text={reason}><span role="note" aria-label={reason}>{codec}</span></Tooltip>}
              description={person.waitingForCapacity ? t("screen.audienceWaitingForCapacity")
                : person.udpPreparation && t(udpPreparationCopy[person.udpPreparation])} />;
          })}
        </section>;
      }) : <><h3>{label}</h3><p>{t(joined ? "watch.noViewers" : "screen.noViewers")}</p></>}
    </div>
  </span>;
}

function PausedCaption({ ended = false, buffering = false }: { ended?: boolean; buffering?: boolean }) {
  const { t } = useCopy();
  return <small className="c3-watch-paused" data-ended={ended || undefined}>
    {buffering && !ended ? <BrandMark size={14} motion="loop" /> : <Glyph name={ended ? "stop" : "pause"} size={14} />}
    <span>{t(ended ? "watch.ended" : buffering ? "watch.sharerBuffering" : "host.paused")}</span>
  </small>;
}

function PictureCaption({ source, title }: { source: ChannelStageSource; title: string }) {
  return <div className="c3-picture-caption">
    <ShareTitleText title={title} displayTitle={source.displayTitle} />
    {!source.displayTitle?.ofPerson && <small><bdi>{source.name}</bdi></small>}
  </div>;
}

function SourceSocial({ source }: { source: ScreenStageSource | WatchStageSource }) {
  const social = useRef<HTMLDivElement>(null);
  const watch = source.kind === "watch";
  return <div className="c3-monitor-social" ref={social} data-tooltip-controls>
    <SourceAudience people={source.audience} joined={watch} />
    <ChannelContentReactions reactions={source.reactions} session={source.interaction ?? null}
      target={{ source: { kind: source.kind, id: source.id } }}
      disabled={source.available === false} effectsEnabled={!source.hidden}
      effectAnchor={() => social.current?.parentElement?.querySelector(":scope > .lr-person") ?? null} />
  </div>;
}

/** A picture's caption. What grows, comes or goes stands before the buttons that are always there, so only the name gives way. */
function SourceRow({ source, caption, social, connection, actions }: {
  source: ChannelStageSource; caption: ReactNode; social: ReactNode; connection: ReactNode;
  actions(marks: HTMLElement | null): ReactNode;
}) {
  const [marks, setMarks] = useState<HTMLElement | null>(null);
  return <div className="c3-monitor-source-row" data-tooltip-controls>
    <div className="c3-monitor-source-info">
      <PawnSvg centered color={participantColor(source.userId)} identity={source.userId} avatar={source.avatar} />
      {caption}
      <span ref={setMarks} className="c3-monitor-marks" />
      {social}
      {connection}
    </div>
    <div className="c3-monitor-tile-actions">{actions(marks)}</div>
  </div>;
}

/** Both captions of the last button, which keeps the width of the wider one while a request becomes a picture. */
const LEAVE_CAPTIONS = ["common.cancel", "screen.stopWatching.short"] as const;

export interface ChannelStageProps {
  /** Measure the settled living-room area before painting a companion change. */
  companion: "chat" | "people" | "none";
  /** The picture shown in theater. It leaves the stage's own layout alone. */
  theaterId: string | null;
  onTheater(id: string | null): void;
  /** What stays at hand while theater covers the rest of the room: it stands in that picture's caption. */
  theaterControls?: ReactNode;
  /** Where what friends share is listed away from the stage: on Minimal's television, or on a panel that covers the room.
      Null until it stands. */
  offersHome?: HTMLElement | null;
  onPlaybackSettings(trigger: HTMLButtonElement): void;
  sources: ChannelStageSource[];
  focusedId: string | null;
  canSubscribe: boolean;
  selectedRoomId?: string;
  onOpenConnections?(selection: string): void;
  onFocus: (id: string | null) => void;
  onWatch: (id: string) => void;
  onUnwatch: (id: string) => void;
  onRetryPicture?: (id: string) => void;
  onPause: (id: string, paused: boolean) => void;
  onStop: (id: string) => void;
  onPresentation?: ChannelActions["screenPresentation"];
  onInputPolicy: (publicationId: string, mode: RemoteControlMode, password?: string) => Promise<void>;
  onInputSimultaneous: (publicationId: string, enabled: boolean) => Promise<void>;
  onInputShortcut: ChannelActions["inputShortcut"];
}

function SourceControl({ source, marks, onInputPolicy, onInputSimultaneous, onInputShortcut }: {
  source: ScreenStageSource & { remoteControl: NonNullable<ScreenStageSource["remoteControl"]> }; marks: HTMLElement | null;
} & Pick<ChannelStageProps, "onInputPolicy" | "onInputSimultaneous" | "onInputShortcut">) {
  return <HostRemoteControl {...source.remoteControl} id={remoteControlId(source.id)} triggerHome={marks}
    onPolicy={(mode, password) => onInputPolicy(source.id, mode, password)}
    onShortcut={source.remoteControl.canSetStopShortcut ? key => onInputShortcut(source.id, key) : undefined}
    onSimultaneous={enabled => onInputSimultaneous(source.id, enabled)} />;
}

function isTileClick({ currentTarget, target }: MouseEvent<HTMLElement>) {
  return target instanceof Element && currentTarget.contains(target)
    && !target.closest("button, input, select, a, [popover], .lr-media-controls");
}

/** Subscription belongs to the caller. Focus only changes the layout of existing players. */
export function ChannelStage({ companion, theaterId, onTheater, theaterControls, offersHome, onPlaybackSettings, sources, focusedId, canSubscribe, selectedRoomId, onOpenConnections, onFocus, onWatch, onUnwatch, onRetryPicture, onPause, onStop, onPresentation,
  onInputPolicy, onInputSimultaneous, onInputShortcut }: ChannelStageProps) {
  const { lang, t } = useCopy();
  const { tiles: retained, keys } = useStageTiles(sources.filter(source => source.kind === "waiting" || source.owned || source.subscribed || source.kind === "screen" && source.stage?.step === "requesting"));
  const active = retained.filter(source => !source.hidden);
  const watching = active.some(source => source.kind !== "waiting" && !source.owned && source.subscribed);
  const available = sources.filter((source): source is ScreenStageSource | WatchStageSource => source.kind !== "waiting" && !source.hidden && !retained.includes(source));
  // Reuse the lone ended tile so the chat and keyboard focus stay in place.
  const only = active.length === 1 ? active[0] : undefined;
  const vacant = offersHome === undefined && only?.kind === "waiting" && !only.recovering && !only.preparing ? only : undefined;
  const theater = active.find(source => source.id === theaterId);
  const focused = theater ?? active.find(source => source.id === focusedId);
  const automaticEmbed = (focused?.kind === "watch" && focused.player?.presentation.kind === "embed" ? focused
    : active.find(source => source.kind === "watch" && source.player?.presentation.kind === "embed"))?.id;
  // The room's messages cross one picture: the large one, else the first that plays, else the first there is.
  const pictures = active.filter(source => source.kind !== "waiting");
  const chatPicture = (focused ?? pictures.find(source => !source.paused) ?? pictures[0])?.id;
  const layoutSources = JSON.stringify([active.map(source => source.id), available.map(source => source.id)]);
  const stage = useRef<HTMLElement>(null), grid = useRef<HTMLDivElement>(null);
  useStagePicture(stage, sources);
  const [columns, setColumns] = useState<number>();
  const fitGrid = !theater && (!focused || active.length === 1);
  // The focused picture can share its row with a preview strip. Size its controls from the tile itself.
  const [measureFocus, focusCaption] = useElementLayout(() => [0, 0] as const, captionLayout);
  const [tileSizes, setTileSizes] = useState<StageTile[]>();
  const [focusLayout, setFocusLayout] = useState<FocusedStage>();
  /** The width of the list of other shares where it stands beside the pictures instead of below them. */
  const [offersWidth, setOffersWidth] = useState<number>();
  useLayoutEffect(() => {
    const parent = stage.current, tiles = grid.current;
    if (!parent || !tiles || theater || !active.length) { setColumns(undefined); setFocusLayout(undefined); setTileSizes(undefined); setOffersWidth(undefined); return; }
    const workspace = parent.parentElement;
    const roomPane = workspace?.parentElement?.hasAttribute("data-stage-pane") ? workspace.parentElement : null;
    // What shares the pane's height with the stage: the notices above the workspace and the room's note inside it.
    const besideStage = () => roomPane && workspace ? [...roomPane.children, ...workspace.children].filter(element => element !== workspace && element !== parent) as HTMLElement[] : [];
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
        // A scroll bar comes and goes with the previews' place, so the choice reads the grid's own box.
        const next = { ...focusedStage(tiles.offsetWidth, tiles.offsetHeight, stagePictureRatio(main), tileGap,
          main.querySelector("footer")!.offsetHeight + 2, active.length - 1, minimumWidth), width };
        setOffersWidth(undefined);
        setFocusLayout(previous => previous && (Object.keys(next) as (keyof FocusedStage)[]).every(key => previous[key] === next[key]) ? previous : next);
        return;
      }
      const capped = style.maxHeight.endsWith("px") && style.flexGrow === "0";
      let availableHeight: number;
      if (capped) {
        availableHeight = parseFloat(style.maxHeight);
      } else if (roomPane && workspace && style.overflowY === "visible") {
        let siblingHeight = 0;
        for (const sibling of besideStage()) {
          const siblingStyle = getComputedStyle(sibling);
          if (siblingStyle.display === "none") continue;
          siblingHeight += sibling.offsetHeight
            + (parseFloat(siblingStyle.marginTop) || 0)
            + (parseFloat(siblingStyle.marginBottom) || 0);
        }
        const minWorkspace = parseFloat(getComputedStyle(workspace).minHeight) || 0;
        availableHeight = Math.max(roomPane.clientHeight - siblingHeight, minWorkspace);
      } else {
        availableHeight = parent.clientHeight;
      }
      const directory = children.find(child => child.matches(".c3-monitor-directory"));
      const height = availableHeight - padding - children.filter(child => child !== tiles && child !== directory).reduce((sum, child) => sum + child.offsetHeight, 0)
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
        setOffersWidth(undefined);
        updateTileSizes(ratios.map(ratio => ({ width, height: width / ratio })));
        return;
      }
      const fit = (width: number, height: number) => fittedStage(width, height, ratios, tileGap, footer, minimumWidth, minimumHeight);
      // Pictures bound by the height leave room beside them. The list of other shares takes that room where it fits, and
      // only else some of the height.
      const inset = parseFloat(style.paddingLeft), inner = parent.clientWidth - 2 * inset;
      const whole = directory && fit(inner, height);
      const column = whole && offersColumn(inner, whole, tileGap, inset);
      setOffersWidth(column);
      const fitted = whole && column ? whole : fit(width, height - (directory?.offsetHeight ?? 0));
      setColumns(fitted.columns);
      updateTileSizes(fitted.tiles);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    if (fitGrid && workspace) observer.observe(workspace);
    if (roomPane) observer.observe(roomPane);
    for (const sibling of besideStage()) observer.observe(sibling);
    const roomSiblings = roomPane && workspace ? new MutationObserver(() => {
      for (const sibling of besideStage()) observer.observe(sibling);
      measure();
    }) : null;
    if (roomPane && workspace) for (const home of [roomPane, workspace]) roomSiblings?.observe(home, { childList: true });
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
      roomSiblings?.disconnect();
      selection.disconnect();
      tiles.removeEventListener("loadedmetadata", measure, true);
      tiles.removeEventListener("resize", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, [layoutSources, focused?.id, !!theater, lang, companion, fitGrid]);
  useLayoutEffect(() => {
    for (const tile of grid.current?.querySelectorAll<HTMLElement>('article[hidden], article.is-thumbnail') ?? []) {
      for (const panel of tile.querySelectorAll<HTMLElement>('[popover]:popover-open')) panel.hidePopover();
    }
  }, [layoutSources, focused?.id]);
  // Stop and Stop watching give up their words before a picture's name keeps fewer than its first characters. The switch of
  // source then moves into the settings card, and the sound mark follows where not even two characters fit. The request for
  // control, the settings, Pause and Stop stay (visual language, Space Priority).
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
    return observeTitleFit(view, rows, [["closeIcon", FIRST_CHARACTERS], ["sourceInCard", FIRST_CHARACTERS], ["soundInCard", 2]]);
  }, [layoutSources, focused?.id, !!theater, titles]);
  useLayoutEffect(() => {
    // The strip can be scrolled down when one of its pictures moves to the main row.
    if (focused && grid.current) grid.current.scrollTop = 0;
  }, [focused?.id]);
  const shown = useRef<string[]>([]);
  useEffect(() => {
    // A picture opened beside the tiles comes into view: a phone, or many pictures, can place it outside.
    const before = shown.current, opened = active.filter(source => !before.includes(keys.get(source.id)!));
    shown.current = active.map(source => keys.get(source.id)!);
    if (!focused && before.length && opened.length === 1)
      grid.current?.querySelector(`[data-source-id="${CSS.escape(opened[0]!.id)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [layoutSources]);
  const hasTheaterMedia = theater?.kind === "watch" ? theater.player ? !!theater.player.video : theater.awaitingSource
    : theater?.kind === "screen" ? !theater.obs : !!theater && screenReturns(theater);
  useEffect(() => { if (theaterId && !hasTheaterMedia) onTheater(null); }, [theaterId, hasTheaterMedia, onTheater]);
  if (!sources.length) return null;
  // Theater's header changes the picture and returns to the grid. The App's own window also keeps it as its title bar.
  const theaterHeading = theater && <header className="c3-monitor-heading">
    {active.length > 1 ? <>
      <select className="lr-select" aria-label={t("screen.switchScreen")} value={theater.id} onChange={event => onTheater(event.target.value)}>
        {active.map(source => <option key={source.id} value={source.id}>{describePicture(source, t, source.roomName)}</option>)}
      </select>
      <Btn icon="screenGrid" quiet size="dense" title="screen.gridView" textTooltip onClick={() => { onTheater(null); onFocus(null); }} />
    </> : <strong>{stageTitle(theater, t)}</strong>}
  </header>;

  const offers = available.length > 0 && <section className="c3-monitor-directory" aria-label={t("screen.availableScreens")}>
    <div className="c3-monitor-directory-heading"><Glyph name="tv" size={17} />
      <Cap k={{ text: t("screen.availableToWatch") }} /><small>{available.length}</small>
    </div>
    <div className="c3-monitor-offers">
      {available.map(source => <div key={source.id} className="c3-monitor-offer" data-source-id={source.id}
        role="group" aria-label={describePicture(source, t)}>
        <div className="c3-monitor-offer-identity">
          <PawnSvg centered color={participantColor(source.userId)} identity={source.userId} avatar={source.avatar} />
          <div><ShareTitleText title={stageTitle(source, t)} displayTitle={source.displayTitle} />
            {!source.displayTitle?.ofPerson && <small>{source.name}</small>}</div>
        </div>
        <div className="c3-monitor-offer-actions" data-tooltip-controls>
          {source.kind === "watch" ? <SourceAudience people={source.audience} joined /> : <SourceAudience people={source.audience} />}
          {source.paused && <PausedCaption buffering={source.kind === "watch" && source.buffering} />}
          <SourceOfferAction source={source} primary={!watching} disabled={!canSubscribe || source.available === false} onWatch={onWatch} />
        </div>
        {source.kind === "watch" && source.actionFailure && <PictureFailure reveal={!!offersHome} error={source.actionFailure} onDismiss={source.clearActionFailure} />}
        {source.kind === "screen" && source.pictureFailure && <PictureFailure reveal={!!offersHome} error={source.pictureFailure} onDismiss={source.clearPictureFailure} />}
      </div>)}
    </div>
  </section>;

  return <section ref={stage} hidden={!active.length && (!available.length || offersHome !== undefined)} className={`c3-monitor${theater ? " is-theater" : ""}`} data-offers-beside={!!offersWidth || undefined}
    style={{ "--stage-offers-width": offersWidth && `${offersWidth}px` } as CSSProperties} aria-label={t("screen.sharedScreens")}>
    {retained.length > 0 && <>
      {theaterHeading}
      <div ref={grid} data-fitted={fitGrid && !!tileSizes || undefined} data-side-strip={!fitGrid && !!focused && !theater && focusLayout?.beside || undefined} hidden={!active.length} className={`c3-monitor-grid${focused ? " is-focused" : active.length > 1 ? " is-grid" : ""}`}
        style={{
          "--stage-columns": columns ?? 1,
          "--stage-thumbnails": Math.max(1, active.length - 1),
          "--stage-focused-width": focusLayout && `${focusLayout.width}px`,
          "--stage-focused-height": focusLayout && `${focusLayout.height}px`,
          "--thumbnail-width": focusLayout && `${focusLayout.previewWidth}px`,
          "--thumbnail-height": focusLayout?.previewHeight && `${focusLayout.previewHeight}px`,
        } as CSSProperties}>
        {retained.map(source => {
          const index = active.indexOf(source);
          const isFocused = source.id === focused?.id;
          const thumbnail = !source.hidden && !!focused && !isFocused;
          const focusable = active.length > 1 && !isFocused;
          // Each picture carries its place in the layout: the others offer Focus, the focused one returns to the grid.
          const layoutAction = theater ? source === theater && theaterControls : active.length > 1 && <span className="c3-monitor-layout-action" data-tooltip-controls>{isFocused
            ? <Btn icon="screenGrid" quiet size="dense" title="screen.gridView" textTooltip onClick={() => onFocus(null)} />
            : <Btn icon="screenFocus" quiet size="dense" title={{ text: t("screen.focusNamed", { title: stageTitle(source, t) }) }} textTooltip
              onClick={() => onFocus(source.id)} />}</span>;
          const remainder = active.length % (columns ?? 1);
          const centeredStart = !source.hidden && !focused && remainder && index === active.length - remainder ? (columns ?? 1) - remainder + 1 : undefined;
          const size = fitGrid ? tileSizes?.[index] : undefined;
          const measureTile = !fitGrid && isFocused ? measureFocus : undefined;
          const compactCaption = thumbnail || (size ? captionLayout(size.width).compact : !!measureTile && focusCaption.compact);
          const tileStyle = {
            gridColumn: centeredStart ? `${centeredStart} / span 2` : undefined,
            "--stage-picture-width": size && `${size.width}px`,
            "--stage-picture-height": size && `${size.height}px`,
          } as CSSProperties;
          if (source.kind === "watch") return <WatchStageTile key={source.owned && source.player ? `watch:${source.player.presentationKey}` : keys.get(source.id)} source={source} thumbnail={thumbnail} focused={isFocused} automaticPlayback={source.id === automaticEmbed}
            chatOverlay={source.id === chatPicture} ref={measureTile} compactCaption={compactCaption} focusable={focusable} layoutAction={layoutAction} style={tileStyle} onFocus={onFocus} theaterMode={source === theater}
            onOpenConnections={onOpenConnections && source.roomId && source.roomId === selectedRoomId ? () => onOpenConnections(`watch:${source.id}`) : undefined}
            onToggleTheater={() => onTheater(source === theater ? null : source.id)} />;
          const waiting = source.kind === "waiting";
          const unwatchBusy = !waiting && source.unwatchPending;
          const preparing = waiting ? source.preparing : undefined;
          const offered = source === vacant && !!offers;
          const close = () => waiting ? source.onClose() : onUnwatch(source.id);
          const title = stageTitle(source, t);
          const sourceLabel = describePicture(source, t, source.roomName, !waiting && source.localSource && t("screen.localPreview"));
          const picture = waiting ? undefined : pictureState(source);
          const playbackFailed = picture === "playbackFailed", redelivering = picture === "redelivering";
          const routeFailed = redelivering || picture === "noRoute";
          const failed = playbackFailed || routeFailed;
          const waitingForInput = !waiting && !source.localSource && canSubscribe && screenWaitStep(source.stage) === "routing";
          const diagnosis = !waiting && diagnoseChannelFact({ area: "screen", paused: source.paused,
            deliveryFailed: source.deliveryFailed, unsupportedCodec: source.unsupportedCodec, waitingForInput, playbackError: source.playbackError });
          const playbackMessage = playbackFailed && diagnosis ? t(diagnosis.message, diagnosis.params) : undefined;
          const codecUnsupported = !waiting && !!source.unsupportedCodec;
          const retryable = !codecUnsupported && (failed || !waiting && !waitingForInput);
          const comic: ComicKind | undefined = thumbnail || source.hidden || preparing ? undefined : waiting ? (source.recovering ? "recovering" : offered ? undefined : "share-ended")
            : source.pictureFailure ? undefined : source.paused ? "host-paused" : playbackFailed && diagnosis ? "playback-failed"
            : routeFailed ? (redelivering ? "recovering" : "route-failed") : !failed && source.stage ? screenStageComic(source.stage) : undefined;
          const pictured = !waiting && hasPicture(source);
          const canWaitForPicture = !waiting && (source.subscribed || source.stage?.step === "requesting") && !source.owned && !source.localSource && !source.hidden && !thumbnail
            && canSubscribe && source.available !== false && !source.paused && !failed && !source.pictureFailure
            && !!source.stage;
          const openTileConnections = onOpenConnections ? () => onOpenConnections(source.id) : undefined;
          // A failed retry marks the bars too, on a picture that plays as well.
          const screenConnectionState = waiting ? "normal" : source.pictureFailure ? "failed"
            : source.owned ? "normal" : PICTURE_BARS[picture!];
          // What the person can do about a picture that is not there: one rule, for the tile's wait and the player's.
          const waitActions = !waiting && !source.paused && !source.owned && !source.localSource && (
            <ScreenWaitActions source={source} canSubscribe={canSubscribe} waitingForInput={waitingForInput}
              playbackFailed={playbackFailed} failed={failed} retryable={retryable}
              selectedRoomId={selectedRoomId}
              onRetryPicture={onRetryPicture} onOpenConnections={openTileConnections} />
          );
          // What stands in the picture's place. A screen on its way back keeps its player, so full screen and its last frame stay.
          const inPlace = waiting ? <div className="c3-monitor-wait">{comic && <PictureComic kind={comic} />}{preparing ? <BrandLoader /> : !offered && <Glyph name="tv" size={24} />}
            <span role="status">{preparing ? t(preparing === "picker" ? "host.capture.chooseInSystem" : "host.capture.preparingPicture")
              : goneShareText(source, t)}
              {/* The wait is the person's own while the system asks them to choose, so it stays literal. */}
              {!thumbnail && (preparing ? preparing !== "picker" : source.recovering) && <WaitingCaption />}</span>
            {offered && <div className="c3-tv-offers">{offers}</div>}</div>
            : !canWaitForPicture && !pictured && <div className="c3-monitor-wait" data-failed={failed && !redelivering || undefined}>
              {comic && <PictureComic kind={comic} />}
              {source.paused || failed && !redelivering || waitingForInput
                ? <Glyph name={source.paused ? "pause" : failed ? "x" : "tv"} size={24} /> : <BrandLoader />}
              <span role="status">{source.paused ? t("host.pauseNotice") : playbackMessage ? playbackMessage
                : routeFailed ? t(redelivering ? "connection.status.reconnecting" : "screen.deliveryRetry") : source.stage ? <ScreenStageCaption stage={source.stage} playful={!thumbnail} /> : t("screen.connectingPicture")}</span>
              {waitActions}
              {source.pictureFailure && <PictureFailure error={source.pictureFailure} onDismiss={source.clearPictureFailure} />}</div>;
          const screen = waiting ? undefined : source;
          return <article key={keys.get(source.id)} ref={measureTile} data-compact-caption={compactCaption || undefined} hidden={source.hidden} inert={source.hidden} className={`c3-monitor-tile${isFocused ? " is-focused" : ""}${thumbnail ? " is-thumbnail" : ""}`}
            style={tileStyle}
            data-source-id={source.id} data-source-from={source.kind === "screen" ? source.predecessor?.id : undefined} data-focusable={focusable || undefined} data-playback-controls-scope
            aria-label={sourceLabel}
            onClick={event => {
              if (focusable && isTileClick(event)) onFocus(source.id);
            }}>
            {screen?.obs ? <ObsWaiting input={screen.obs} thumbnail={thumbnail} />
              : waiting && !screenReturns(source) ? inPlace
              : <ChannelVideo waitingStatus={inPlace} returning={waiting || !source.paused && !failed && !source.pictureFailure}
              waitingGame={canWaitForPicture} waitActions={waitActions} unavailableMessage={codecUnsupported || screen?.videoUnavailable ? playbackMessage : undefined}
              onOpenConnections={screen && !screen.owned && !screen.localSource && !screen.hidden && !thumbnail && screen.roomId === selectedRoomId ? openTileConnections : undefined} onPlaybackSettings={onPlaybackSettings} stream={pictured ? screen?.stream : undefined} owned={!!screen?.owned} localSource={!!screen?.localSource} sourcePaused={screen?.paused} stage={screen?.stage}
              onRetryPicture={screen && onRetryPicture && !codecUnsupported ? () => onRetryPicture(source.id) : undefined} retryAvailable={canSubscribe && screen?.available !== false && !screen?.pending}
              failure={screen?.pictureFailure} clearFailure={screen?.clearPictureFailure}
              presentation={source.hidden ? "background" : thumbnail ? "thumbnail" : "full"} inputs={pictured ? screen?.inputs : undefined} onPresentation={onPresentation} input={screen?.input} sound={screen?.sound} onSound={screen?.onSound}
              interaction={screen?.interaction} chatOverlay={source.id === chatPicture}
              theaterMode={source === theater} onToggleTheater={() => onTheater(source === theater ? null : source.id)}
              label={sourceLabel} />}
            <footer>
              {!waiting && source.shareStatus && <div className="c3-share-status">{source.shareStatus}</div>}
              <SourceRow source={source} caption={<div className="c3-monitor-source"><PictureCaption source={source} title={title} /></div>}
                social={!waiting && !source.unpublished && <SourceSocial source={source} />}
                connection={!waiting && !source.unpublished && openTileConnections && source.roomId === selectedRoomId &&
                  <ConnectionStatusButton state={screenConnectionState} labels={{ failed: t("screen.troubleConnecting"),
                    recovering: t("connection.status.reconnecting"), connecting: t("screen.connectingPicture") }}
                    className="c3-source-connection" onClick={openTileConnections} />}
                actions={marks => <>
                  {layoutAction}
                  {!waiting && source.owned && <div className="c3-monitor-publishing" role="group"
                    aria-label={t("screen.sharingControls", { title })}>
                    {source.remoteControl && <SourceControl source={{ ...source, remoteControl: source.remoteControl }} marks={marks}
                      onInputPolicy={onInputPolicy} onInputSimultaneous={onInputSimultaneous} onInputShortcut={onInputShortcut} />}
                    {!source.hidden && source.shareControls?.(marks)}
                    {/* Pause holds the picture a share sends, so a share whose OBS sends none shows only its place. Like the
                        microphone, it keeps its name and shows a held picture as pressed (a WAI-ARIA toggle button). */}
                    <span className="c3-monitor-pause" data-awaited={!!source.obs || undefined}><Btn icon="pause" quiet size="dense"
                      title={{ text: source.pauseAvailable === false ? t("screen.actionAfterReconnect", { action: t("host.pause") }) : t("host.pause") }}
                      pressed={source.paused} disabled={!!source.obs || source.pauseAvailable === false || source.pausePending} textTooltip busy={source.pausePending}
                      onClick={() => onPause(source.id, !source.paused)} /></span>
                    <span className="c3-monitor-close"><Btn movesAway icon="stop" tone="danger" size="dense"
                      title={{ text: t("screen.stopSharing", { title }) }} cap={compactCaption ? undefined : "host.stop"} capOverflowTooltip
                      textTooltip={compactCaption} busy={source.pending} disabled={source.pending} onClick={() => onStop(source.id)} /></span>
                  </div>}
                  {(waiting || !source.owned) && <span className="c3-monitor-close">{(waiting ? source.recovering : source.subscribed)
                    ? <Btn movesAway icon="eyeOff" quiet size="dense" title={{ text: t("screen.stopWatching", { title }) }} textTooltip={compactCaption}
                      cap={compactCaption ? undefined : { text: t("screen.stopWatching.short"), captions: LEAVE_CAPTIONS.map(key => t(key)) }} capOverflowTooltip
                      busy={unwatchBusy} disabled={unwatchBusy} onClick={close} />
                    : <Btn movesAway icon="x" quiet size="dense" title={preparing ? "host.capture.cancelPreparation" : waiting ? "notice.dismiss" : "common.cancel"}
                      textTooltip={waiting && !preparing || compactCaption} cap={waiting && !preparing || compactCaption ? undefined : { text: t("common.cancel"), captions: LEAVE_CAPTIONS.map(key => t(key)) }} capOverflowTooltip
                      busy={unwatchBusy} disabled={unwatchBusy} onClick={close} />}</span>}
                </>} />
            </footer>
          </article>;
        })}
      </div>
    </>}
    {offersHome ? createPortal(offers, offersHome) : offersHome === undefined && !vacant && offers}
  </section>;
}

function WatchStageTile({ ref, source, thumbnail, compactCaption, focused, focusable, layoutAction, style, onFocus, theaterMode, onToggleTheater, automaticPlayback, chatOverlay, onOpenConnections }: {
  ref?: ComponentProps<"article">["ref"]; source: WatchStageSource; thumbnail: boolean; compactCaption: boolean; focused: boolean; focusable: boolean; layoutAction: ReactNode; style: CSSProperties;
  onFocus(id: string | null): void; theaterMode: boolean; onToggleTheater(): void;
  automaticPlayback: boolean; chatOverlay: boolean; onOpenConnections?: () => void;
}) {
  const { t } = useCopy();
  const embedded = source.player?.presentation.kind === "embed";
  // The room stands still while the sharer waits for data. Their own player still tells a wait from a pause.
  const paused = (source.owned ? source.player?.mediaState?.paused : undefined) ?? source.paused;
  const sharerBuffering = !source.owned && paused && source.buffering && !source.player?.ended;
  const playbackAction = useSettingsAction(!source.hidden, source.player);
  const windowAction = useSettingsAction(!source.hidden, source.player);
  const watchConnectionState: ConnectionIndicatorState =
    source.player?.error || source.actionFailure || source.receiving?.failed ? "failed"
      : source.retryPending ? "recovering"
      : source.receiving?.connecting || source.pending
        || (source.player?.waitingForPicture && !source.player.blocked) ? "connecting"
      : "normal";
  return <article ref={ref} data-compact-caption={compactCaption || undefined} hidden={source.hidden} inert={source.hidden} data-embed={source.player?.presentation.kind === "embed" || undefined} data-source-id={source.id} data-source-from={source.predecessor?.id} data-focusable={focusable || undefined} data-playback-controls-scope
    className={`c3-monitor-tile${focused ? " is-focused" : ""}${thumbnail ? " is-thumbnail" : ""}`}
    style={style}
    aria-label={describePicture(source, t, source.roomName)} onClick={event => {
      if (focusable && isTileClick(event)) onFocus(source.id);
    }}>
    {source.player ? <ChannelWatchVideo player={source.player} activityId={source.id} owned={source.owned} paused={source.paused} sharerBuffering={sharerBuffering} label={source.title}
      actionFeedback={source.actionFailure || playbackAction.error || windowAction.error ? <>
        {source.actionFailure && <PictureFailure error={source.actionFailure} onDismiss={source.clearActionFailure} />}
        {playbackAction.error && <PictureFailure error={playbackAction.error} onDismiss={playbackAction.clearError} />}
        {windowAction.error && <PictureFailure error={windowAction.error} onDismiss={windowAction.clearError} />}
      </> : undefined}
      website={source.website} addressed={source.addressed} originalPageAvailable={source.originalPageAvailable} originalPageUnavailable={source.originalPageUnavailable} onAppWatch={source.onAppWatch} onFocusWindow={() => { void windowAction.run(source.onFocusWindow); }}
      waitHelp={<PictureDeliveryHelp diagnosis={{ message: "diagnosis.waitingForPicture", topic: "picture" }} admitted={undefined}
        playbackFailed={false} routeFailed={false} needsAttention onOpenConnections={onOpenConnections} />}
      receiving={source.receiving} interaction={source.interaction} chatOverlay={chatOverlay} retryPending={source.retryPending} automaticPlayback={automaticPlayback} nativeStage={focused || !focusable && !thumbnail}
      disabled={source.available === false} presentation={source.hidden ? "background" : thumbnail ? "thumbnail" : "full"}
      theaterMode={theaterMode} onToggleTheater={onToggleTheater} onOpenConnections={onOpenConnections}
      onPlayback={patch => { if (embedded && patch.paused === false) onFocus(source.id); void playbackAction.run(() => source.onPlayback(patch)); }}
      onResume={() => {
        if (embedded) {
          onFocus(source.id);
          if (source.player?.presentation.kind === "embed") source.player.presentation.element.scrollIntoView({ block: "nearest" });
        }
        // The player owns recovery failures, including a failed replacement.
        void source.onResume().catch(() => {});
      }} />
      : <div className="c3-monitor-wait" role="status">{source.actionFailure ? <PictureFailure error={source.actionFailure} onDismiss={source.clearActionFailure} /> : source.website && !source.pending ? <><Glyph name="globe" size={25} /><span>{t(source.awaitingSource ? "watch.waiting" : "watch.browserFailed")}</span>
        {!source.owned && (source.onAppWatch
          ? <Btn icon="window" title="watch.openPage" cap="watch.openPage" disabled={source.available === false} onClick={source.onAppWatch} />
          : !(source.receiving?.peerAvailable && !source.receiving.peerUnavailable) && (source.originalPageUnavailable
            ? <small>{source.originalPageUnavailable}</small> : source.originalPageAvailable && <small>{t("watch.connectApp")}</small>))}
        {source.receiving && <WatchPeerAction receiving={source.receiving} />}</>
        : <><BrandLoader /><span>{t("watch.waiting")}</span></>}</div>}
    <footer>
      {source.shareStatus && <div className="c3-share-status">{source.shareStatus}</div>}
      <SourceRow source={source} caption={<>
        <div className="c3-monitor-source"><PictureCaption source={source} title={source.title} /></div>
        {(paused || source.player?.ended) && <PausedCaption ended={source.player?.ended} buffering={sharerBuffering} />}
      </>}
      social={<SourceSocial source={source} />}
      connection={onOpenConnections && <ConnectionStatusButton state={watchConnectionState}
        labels={{ failed: t("screen.troubleConnecting"), recovering: t("watch.waiting"), connecting: t("watch.waiting") }}
        className="c3-source-connection" onClick={onOpenConnections} />}
      actions={marks => <>
        {layoutAction}
        {source.owned ? <div className="c3-monitor-publishing" role="group" aria-label={t("screen.sharingControls", { title: source.title })}>
          {!source.hidden && source.shareControls?.(marks)}
          <span className="c3-monitor-close"><Btn movesAway icon="stop" tone="danger" size="dense"
            title={{ text: t("screen.stopSharing", { title: source.title }) }} cap={compactCaption ? undefined : "host.stop"} capOverflowTooltip
            textTooltip={compactCaption} busy={source.stopPending} disabled={source.stopPending} onClick={source.onStop} /></span>
        </div> :
        <span className="c3-monitor-close"><Btn movesAway icon={source.subscribed ? "eyeOff" : "x"} quiet size="dense"
          title={source.subscribed ? { text: t("screen.stopWatching", { title: source.title }) } : "common.cancel"}
          cap={compactCaption ? undefined : { text: t(LEAVE_CAPTIONS[source.subscribed ? 1 : 0]), captions: LEAVE_CAPTIONS.map(key => t(key)) }} capOverflowTooltip
          textTooltip={compactCaption} busy={source.leaving} disabled={source.leaving}
          onClick={source.onLeave} /></span>}
      </>} />
    </footer>
  </article>;
}
