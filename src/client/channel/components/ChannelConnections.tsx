import { forwardingWarning, participantViewingLabel, pictureState, receiveRouteLabel, receiveStageRoute, roomSessionViewing, screenDeliveryStatus, screenStageStatus, shareTitleKey, shareTitles, udpPreparationCopy, type PictureState, type ScreenStageStatus, type ShareDisplayTitle } from "../presentation";
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { ChannelController, ChannelConnectionSample } from "../types";
import type { ChannelPublication, ChannelRoom, ChannelSnapshot, ChannelTopology, ChannelUser, WatchActivity } from "../protocol";
import { Btn, Notice } from "../../components/living/primitives";
import { ConnectionDetails, connectionMetricSamples, type ConnectionDetail } from "../../components/living/ConnectionDetails";
import { frameRateReading, MetricCell, MetricDetailsToggle, MetricGroups, reading, resolutionReading, secondaryMetrics } from "../../components/living/Metrics";
import { summarizeConnectionMetrics } from "../../components/connection-details";
import { WrappingSegmentedControl } from "../../components/living/WrappingSegmentedControl";
import { navigateTabs } from "../../ui/tab-navigation";
import { RouteGraph } from "../../components/living/RouteGraph";
import { LoadingStatus } from "../../components/living/WaitingStatus";
import { Glyph } from "../../ui/icons";
import { useCopy, type CopyKey } from "../../ui/copy";
import { diagnoseChannelFact } from "../../ui/diagnosis";
import { GuideLink } from "../../components/GuideLink";
import { roomVoiceCandidates, roomVoiceStatus, voicesInterrupted, VOICE_STATUS_LABEL, waitingVoicePublications, type VoiceRendering } from "../use-voice-playback";
import { channelConnectionGraph, channelConnectionRows, connectionMemberNames, freshAge, isFreshRemoteReceiveRow, screenRoute, personalVoiceRows, voiceRouteLabel } from "./channel-connection-data";
import { useConnectionReadings, type ConnectionReadings } from "./use-connection-readings";
import { debugEvent } from "../../lib/debug";
import "./channel-connections.css";
import { can } from "../protocol";
import { useProfileAvatars } from "../use-channel";
import { ChannelSettingsError } from "./ChannelSettingsDialog";

export function WatchConnectionStatus({ channel, watch, compact = false }: {
  channel: Pick<ChannelController, "state" | "sessionId" | "watchPlayers">;
  watch: WatchActivity;
  compact?: boolean;
}) {
  const { t } = useCopy();
  const mode = channel.watchPlayers.get(watch.id)?.mode
    ?? channel.state?.watchSubscriptions.find(subscription => subscription.id === watch.id)?.mode;
  const bytes = channel.state?.watchBytes.find(plan => plan.roomId === watch.roomId && plan.activityId === watch.id);
  function connectionNote() {
    // The sharer's own device sends a file it chose; there is no site.
    if (channel.watchPlayers.get(watch.id)?.media.localFile) return t("watch.file.sending");
    if (mode === "peer" && bytes?.upstream) return t("connection.watchRoomPath");
    if (mode !== "peer" && (mode === "direct" || !watch.byteSource)) return t("connection.watchDirect");
    if (mode !== "peer" || bytes?.receiving) {
      const relay = channel.state?.channel.rooms.find(room => room.id === watch.roomId)?.serviceRelay;
      const warning = relay?.required.includes("files") && forwardingWarning(relay, t("room.transit.files"), t);
      if (warning) return warning;
    }
    return t(mode === "peer" ? "watch.forward.connecting" : "connection.watchRoomAvailable");
  }
  const viewing = roomSessionViewing([], [watch], [], channel);
  const route = bytes?.downstream.length ? [...(bytes.upstream ? [bytes.upstream] : []), ...bytes.downstream] : [];
  const users = new Map(channel.state?.sessions.map(session => [session.id, session.userId]));
  const names = connectionMemberNames(channel.state?.users ?? [], route.flatMap(id => users.get(id) ?? []));
  return <div className="c3-connection-report">
    <p className="c3-connection-note">{connectionNote()}</p>
    {!compact && route.length > 0 && <div>
      <p className="c3-connection-note">{t("connection.watchAssignedRoute")}</p>
      <ul className="c3-connection-note c3-route-legend">{route.map((id, index) => <li key={id}>
        {t(id === bytes?.upstream ? "voice.details.receiveFrom" : "voice.details.sendTo", {
          name: names.get(users.get(id) ?? "") ?? t("connection.endpoint", { number: String(index + 1) }),
        })}
      </li>)}</ul>
    </div>}
    {viewing && <p className="c3-connection-note">{participantViewingLabel(viewing, t)}</p>}
  </div>;
}

/** Under a single reading: that its numbers no longer describe the present. */
function StaleReadingNote({ row }: { row: ConnectionDetail }) {
  const { t } = useCopy();
  return row.sampleAgeMs === undefined || freshAge(row.sampleAgeMs) ? null : <p className="c3-connection-note">{t("connection.sampleStale")}</p>;
}

/** A sender reports the next hop, which may itself forward or receive several layers. */
function QualityLimitNotice({ rows }: { rows: readonly ConnectionDetail[] }) {
  const { t } = useCopy();
  const sent = rows.filter(row => !row.detailOnly && row.direction === "send" && row.media === "video"
    && (row.sampleAgeMs === undefined || freshAge(row.sampleAgeMs)));
  const cpu = sent.some(row => row.metrics.qualityLimitationReason === "cpu");
  const narrow = sent.filter(row => row.metrics.qualityLimitationReason === "bandwidth");
  const peer = narrow.length === 1 && sent.length > 1 && sent.every(row => row.peer)
    && new Set(sent.map(row => row.peer)).size === sent.length ? narrow[0].peer : undefined;
  return (cpu || narrow.length > 0) && <Notice bar tone="warn" icon="alert">
    <span className="lr-notice-message">
      {cpu && <>{t("connection.qualityLimitedCpu")}{" "}</>}
      {narrow.length > 0 && <>{peer ? t("connection.qualityLimitedBandwidthTo", { name: peer })
        : t("connection.qualityLimitedBandwidth")}{" "}</>}
      <GuideLink topic="pictureQuality" /></span>
  </Notice>;
}

/** Both kinds of media retain the shared four-group metric presentation. */
export function ChannelConnectionReport({ state, roomId, sessionId, topology, transitSession, metrics, profiles, loadProfiles, showEmpty = true }: {
  state: ChannelSnapshot; roomId: string; sessionId: string; topology: ChannelTopology | null;
  transitSession?: string | null;
  metrics: readonly ChannelConnectionSample[]; profiles?: ReadonlyMap<string, ChannelUser>; loadProfiles?: ChannelController["loadProfiles"]; showEmpty?: boolean;
}) {
  const { t } = useCopy();
  const graph = topology ? channelConnectionGraph(state, roomId, sessionId, topology, t, profiles) : null;
  useProfileAvatars(graph?.nodes.flatMap(node => node.kind === "person" && node.identity ? [node.identity] : []), profiles, loadProfiles);
  const rows = channelConnectionRows(state, sessionId, topology, metrics, t, transitSession);
  return <div className="c3-connection-report">
    {graph && <RouteGraph {...graph} label={topology?.screen ? undefined : t("connection.room")}
      emptyLabel={t(topology?.screen ? "connection.noScreenPath" : "connection.noRoomLinks")} />}
    <QualityLimitNotice rows={rows} />
    <ConnectionDetails rows={rows} />
    {showEmpty && !rows.length && <p className="c3-connection-note">{t("connection.noMedia")}</p>}
  </div>;
}

export type ConnectionIndicatorState = "normal" | "connecting" | "recovering" | "failed";

/** Compact real-state signal bars trigger rendered beside a picture or voice target. */
export function ConnectionStatusButton({ state, labels, size = "dense", className, onClick }: {
  state: ConnectionIndicatorState;
  /** What each state means for this kind of source. */
  labels: Record<Exclude<ConnectionIndicatorState, "normal">, string>;
  size?: "dense" | "compact";
  className?: string;
  onClick(): void;
}) {
  const { t } = useCopy();
  const details = t("host.details");
  return <span className={className ? `c3-connection-status ${className}` : "c3-connection-status"} data-connection-state={state}>
    <Btn icon="bars" size={size} quiet textTooltip className="c3-connection-status-btn"
      hintTone={state === "failed" ? "bad" : state === "recovering" ? "warn" : state === "connecting" ? "busy" : undefined}
      title={{ text: state === "normal" ? details : `${details} · ${labels[state]}` }} hasPopup="dialog" onClick={onClick} />
  </span>;
}

interface VoicePlayback {
  playing: readonly ChannelPublication[];
  renderingBySpeaker: ReadonlyMap<string, VoiceRendering>;
}

function resolvePersonalSelection(
  selection: string,
  channel: ChannelController,
  state: ChannelSnapshot | null,
  sessionId: string | null,
  screens: readonly Extract<ChannelPublication, { kind: "screen" }>[],
  watches: readonly WatchActivity[],
  voices: readonly ChannelSnapshot["voice"][number][],
): string {
  if (screens.some(item => item.id === selection)
    || watches.some(item => `watch:${item.id}` === selection)
    || (selection === "voice" && voices.length > 0)) {
    return selection;
  }
  const watchedScreen = screens.find(item => !channel.ownedScreens.has(item.id) && state?.subscriptions.includes(item.id));
  if (watchedScreen) return watchedScreen.id;
  const inputScreen = screens.find(item => channel.screenInputs.has(item.id));
  if (inputScreen) return inputScreen.id;
  const ownedScreen = screens.find(item => channel.ownedScreens.has(item.id));
  if (ownedScreen) return ownedScreen.id;
  const joinedWatch = watches.find(item => state?.watchSubscriptions.some(sub => sub.id === item.id));
  if (joinedWatch) return `watch:${joinedWatch.id}`;
  if (voices.some(item => item.sessionId === sessionId)) return "voice";
  if (screens[0]) return screens[0].id;
  if (watches[0]) return `watch:${watches[0].id}`;
  return voices.length > 0 ? "voice" : "";
}

/** The panel under the tabs. A room that only changes its writer looks as it did for a moment, and what the panel last said
 *  of it stays as long, unless the person asks for something else. */
function ReportPanel({ settling, asked, children, ...panel }: ComponentProps<"div"> & { settling: boolean; asked: string }) {
  const settled = useRef<{ asked: string; children: ReactNode }>(undefined);
  useEffect(() => {
    if (!settling) settled.current = { asked, children };
    else if (settled.current?.asked !== asked) settled.current = undefined;
  });
  return <div {...panel}>{settling && settled.current?.asked === asked ? settled.current.children : children}</div>;
}

export function ChannelConnections({ channel, roomId, playback, pictureFailure, initialSelection }: {
  channel: ChannelController; roomId: string; playback?: VoicePlayback;
  /** Why the last action on a picture failed, as its tile says it. */
  pictureFailure?(publicationId: string): string | undefined;
  /** What the panel opens on: a publication id, `watch:<id>`, `"voice"`, or `""` for the whole room. */
  initialSelection: string;
}) {
  const { t } = useCopy();
  const baseId = useId();
  const [tab, setTab] = useState<"mine" | "room">(initialSelection ? "mine" : "room");
  // What the person asked to see, and the id it has now.
  const [{ asked, id: selection }, setSelection] = useState({ asked: initialSelection, id: initialSelection });
  const state = channel.state, sessionId = channel.sessionId;
  const titles = shareTitles(state, t);
  const room: ChannelRoom | undefined = state?.channel.rooms.find(room => room.id === roomId);
  const available = !!(room && can(room, "read") && room.available && room.delivery);
  const screens = available ? state?.publications.filter((publication): publication is Extract<ChannelPublication, { kind: "screen" }> =>
    publication.roomId === roomId && publication.kind === "screen") ?? [] : [];
  const watches = available ? state?.watchActivities.filter(watch => watch.roomId === roomId) ?? [] : [];
  const voices = available ? state?.voice.filter(voice => voice.roomId === roomId) ?? [] : [];
  const files = available ? room?.fileActivity.filter(file => file.sending || file.receiving) ?? [] : [];
  const successor = screens.find(item => item.predecessor?.id === selection)?.id
    ?? watches.flatMap(item => `watch:${item.predecessor?.id}` === selection ? [`watch:${item.id}`] : [])[0];
  const names = connectionMemberNames(state?.users ?? [], [...screens, ...watches].map(activity => activity.userId));
  const shareOption = (userId: string, title?: ShareDisplayTitle) => title?.ofPerson ? title.text
    : t("connection.shareOption", { name: names.get(userId) ?? t("voice.participant"), title: title?.text ?? "" });
  const mineSelection = resolvePersonalSelection(selection, channel, state, sessionId, screens, watches, voices);
  const effectiveSelection = tab === "mine" ? mineSelection : selection;
  const screen = screens.find(screen => screen.id === effectiveSelection);
  const watch = watches.find(watch => `watch:${watch.id}` === effectiveSelection);
  const voice = effectiveSelection === "voice" && voices.length > 0;
  const file = tab === "room" && effectiveSelection === "files" && files.length > 0;
  const selected = screen?.id ?? (watch ? `watch:${watch.id}` : voice ? "voice" : file ? "files" : "");
  if (successor) setSelection({ asked, id: successor });
  // When the chosen picture ends, follow the one now shown through later writer changes.
  else if (tab === "mine" && !room?.returning && !room?.unanswered && screen && selection && selected !== selection &&
    selection !== "voice" && selection !== "files" && !selection.startsWith("watch:")) {
    setSelection({ asked: selected, id: selected });
  }
  const nothingPersonal = tab === "mine" && !screen && !watch && !voice;
  const publicationId = screen?.id;
  // Asking for a picture is already watching it, before the room confirms the subscription.
  const stage = state && screen && !screen.paused && !channel.ownedScreens.has(screen.id)
    ? screenStageStatus(state, screen, sessionId, channel.receiveStage?.(screen.id), channel.nativePreparation) : undefined;
  const receiving = stage && (stage.step === "requesting" || state!.subscriptions.includes(screen!.id)) ? stage : undefined;
  const scope = JSON.stringify([state?.channel.id, channel.self?.id, sessionId, roomId, room?.delivery?.bindingId,
    selected, screen?.sessionId, receiving?.flowId]);
  const measuring = available && !watch && !file && !nothingPersonal;
  const readings = useConnectionReadings(channel, measuring ? scope : null, roomId, publicationId);
  const preparation = [...new Map((channel.nativePreparation ?? [])
    .filter(attempt => attempt.roomId === roomId && (!selected || (voice
      ? state?.publications.some(publication => publication.id === attempt.publicationId && publication.kind === "voice")
      : attempt.publicationId === publicationId)))
    .map(attempt => [attempt.connectionId, attempt])).values()];
  const peerUsers = new Map(state?.sessions.map(session => [session.id, session.userId]));
  const peerNames = connectionMemberNames(state?.users ?? [], [...new Set(preparation.flatMap(attempt => {
    const userId = peerUsers.get(attempt.peerId);
    return userId ? [userId] : [];
  }))]);
  const fileNames = connectionMemberNames(state?.users ?? [], files.flatMap(({ sessionId }) => {
    const userId = peerUsers.get(sessionId);
    return userId ? [userId] : [];
  }));
  const path = available && channel.connection === "connected" && state && sessionId && screen
    && receiving?.step === "ready" && !receiving.interrupted && receiving.peerId && readings.currentTopology
    ? screenRoute(state, readings.currentTopology, sessionId, screen, receiving.peerId, t, readings.samples, channel.nativePreparation) : undefined;
  const route = path?.label;
  const flowId = receiving?.flowId;
  const routeKind = readings.pending.topology ? undefined : path?.kind ?? "unknown";
  useEffect(() => {
    // Keep just the observed class across panel closure, never the member label or graph.
    if (publicationId && flowId && routeKind) debugEvent("channel", "screen-route-observed", { publicationId, flowId, route: routeKind });
  }, [publicationId, flowId, routeKind]);
  const participants = voices.map(item => peerUsers.get(item.sessionId));
  const voiceUserCount = participants.includes(undefined) ? undefined : new Set(participants).size;
  const personalCount = screens.length + watches.length + (voices.length > 0 ? 1 : 0);
  const panelId = `${baseId}-panel`;
  const scopeSelect = (tab === "room" || personalCount >= 2) && <label className="c3-connection-scope"><span>{t("connection.scope")}</span>
    <select className="lr-select" aria-label={t("connection.scope")} value={selected} onChange={({ target: { value } }) => setSelection({ asked: value, id: value })}>
      {tab === "room" && <option value="">{t("connection.room")}</option>}
      {screens.map(item => <option key={item.id} value={item.id}>
        {shareOption(item.userId, titles.get(shareTitleKey("screen", item.id)))}
      </option>)}
      {watches.map(item => <option key={item.id} value={`watch:${item.id}`}>
        {shareOption(item.userId, titles.get(shareTitleKey("watch", item.id)))}
      </option>)}
      {voices.length > 0 && <option value="voice">{t("connection.voice")}</option>}
      {tab === "room" && files.length > 0 && <option value="files">{t("connection.files")}</option>}
    </select>
  </label>;
  const notes = <>
    {preparation.map(attempt => {
      const userId = peerUsers.get(attempt.peerId);
      return <p className="c3-connection-note" key={attempt.connectionId}>
        <strong>{userId && peerNames.get(userId) || t("voice.participant")}</strong> {t(udpPreparationCopy[attempt.state])}
      </p>;
    })}
    {preparation.some(attempt => attempt.state === "unsuccessful") && <p className="c3-connection-note">
      <GuideLink topic="strictNat" />
    </p>}
    {readings.unavailable.map(reason => <p className="c3-connection-note" role="status" key={reason}>
      <Glyph name="alert" size={16} /><span>{t(reason)}</span></p>)}
  </>;
  return <div className="c3-connections-content">
    <WrappingSegmentedControl className="c3-connection-tabs" role="tablist" aria-label={t("host.details")} onKeyDown={navigateTabs}>
      <button type="button" id={`${baseId}-mine-tab`} role="tab"
        aria-selected={tab === "mine"} tabIndex={tab === "mine" ? 0 : -1} aria-controls={panelId}
        className={tab === "mine" ? "is-selected" : undefined}
        onClick={() => setTab("mine")}>{t("connection.tab.mine")}</button>
      <button type="button" id={`${baseId}-room-tab`} role="tab"
        aria-selected={tab === "room"} tabIndex={tab === "room" ? 0 : -1} aria-controls={panelId}
        className={tab === "room" ? "is-selected" : undefined}
        onClick={() => setTab("room")}>{t("connection.tab.room")}</button>
    </WrappingSegmentedControl>
    <ReportPanel id={panelId} role="tabpanel" aria-labelledby={tab === "mine" ? `${baseId}-mine-tab` : `${baseId}-room-tab`} className="c3-connection-report"
      settling={!!room?.returning && can(room, "read")}
      asked={JSON.stringify([state?.channel.id, channel.self?.id, sessionId, roomId, tab, asked])}>
      {scopeSelect}
      {!available ? <p className="c3-connection-note" role="status"><Glyph name="alert" size={16} /><span>{t("connection.unavailable")}</span></p>
      : nothingPersonal ? <p className="c3-connection-note">{t("connection.myEmpty")}</p>
      : tab === "mine" ? <>
        {watch && <WatchConnectionStatus channel={channel} watch={watch} compact />}
        {notes}
        {state && sessionId && !watch && <MyConnectionView
          channel={channel} state={state} roomId={roomId} sessionId={sessionId}
          screen={screen} voice={voice} voiceUserCount={voiceUserCount} playback={playback}
          readings={readings} route={route} receiving={receiving} failure={screen && pictureFailure?.(screen.id)} />}
      </> : <>
        {route && <strong>{route}</strong>}
        {measuring && (readings.pending.samples || !voice && readings.pending.topology) && <LoadingStatus label="connection.loading" />}
        {watch && <WatchConnectionStatus channel={channel} watch={watch} />}
        {voice && voiceUserCount !== undefined && <p className="c3-connection-note">{t("connection.voicePresent", { count: String(voiceUserCount) })}</p>}
        {file && <ul className="c3-connection-note c3-route-legend">{files.map(entry => {
          const userId = peerUsers.get(entry.sessionId);
          return <li key={entry.sessionId}><strong>{userId && fileNames.get(userId) || t("voice.participant")}</strong>{
            t(entry.sending && entry.receiving ? "channel.roomParticipants.sendingAndReceivingFiles"
              : entry.sending ? "channel.roomParticipants.sendingFiles" : "channel.roomParticipants.receivingFiles")}</li>;
        })}</ul>}
        {notes}
        {measuring && state && sessionId && <ChannelConnectionReport state={state} roomId={roomId} sessionId={sessionId}
          topology={voice ? null : readings.topology} transitSession={voice ? readings.currentTopology?.transitSession : undefined}
          metrics={readings.samples} profiles={channel.profiles} loadProfiles={channel.loadProfiles}
          showEmpty={!readings.pending.samples && !readings.unavailable.length} />}
      </>}
    </ReportPanel>
  </div>;
}

const PICTURE_STATUS: Record<PictureState, CopyKey> = {
  paused: "host.pauseNotice", playbackFailed: "screen.pictureFailed", noRoute: "connection.status.failed",
  redelivering: "connection.status.reconnecting", waiting: "connection.status.connecting",
  interrupted: "connection.status.reconnecting", playing: "connection.status.connected",
};

function MyConnectionView({ channel, state, roomId, sessionId, screen, voice, voiceUserCount, readings, route, receiving, failure, playback }: {
  playback?: VoicePlayback;
  channel: ChannelController;
  state: ChannelSnapshot;
  roomId: string;
  sessionId: string;
  screen: Extract<ChannelPublication, { kind: "screen" }> | undefined;
  voice: boolean;
  voiceUserCount?: number;
  readings: ConnectionReadings;
  route: string | undefined;
  receiving: ScreenStageStatus | undefined;
  failure?: string;
}) {
  const { t } = useCopy();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const { samples, unavailable, currentTopology } = readings;
  const noRows = readings.pending.samples ? <LoadingStatus label="connection.loading" /> : <p className="c3-connection-note">{t("connection.noSample")}</p>;

  const renderRefPair = (row: ConnectionDetail, active = true) => {
    const network = row.metrics;
    const fresh = active && channel.connection === "connected" && isFreshRemoteReceiveRow(row, unavailable);
    return <>
      <MetricCell label="stats.roundTripTime" value={reading(t, network.rttMs, " ms")}
        reference={fresh && Number.isFinite(network.rttMs) ? t("connection.ref.rtt") : undefined} />
      <MetricCell label="stats.loss" value={reading(t, network.packetLossPercent, "%", 1)}
        reference={fresh && Number.isFinite(network.packetLossPercent) ? t("connection.ref.loss") : undefined} />
    </>;
  };
  const averagePair = (summary: ReturnType<typeof summarizeConnectionMetrics>) => <>
    <MetricCell label="stats.avgRtt" value={reading(t, summary.rttMs, " ms")} />
    <MetricCell label="stats.loss" value={reading(t, summary.packetLossPercent, "%", 1)} />
  </>;
  const voiceExtra = ({ metrics }: ConnectionDetail) => <>
    <MetricCell label="stats.audio" value={reading(t, metrics.bitrateKbps, " kbps")} />
    <MetricCell label="stats.audioJitter" value={reading(t, metrics.jitterMs, " ms", 1)} />
  </>;

  if (voice) {
    const joined = state.voice.some(member => member.sessionId === sessionId && member.roomId === roomId);
    const pending = channel.pendingVoiceReadmission?.().includes(roomId) ?? false;
    const rendering = playback?.renderingBySpeaker ?? new Map<string, VoiceRendering>();
    const status = pending ? "joining" : joined ? roomVoiceStatus(state, sessionId, roomId, rendering) : undefined;
    const interrupted = status === "connected" && voicesInterrupted(channel, state, roomId, rendering);
    const statusText = t(interrupted ? "connection.status.reconnecting" : status ? VOICE_STATUS_LABEL[status] : "channel.voiceDock.notJoined");
    // The state above is this person's own call. Whoever cannot be heard yet is named under it.
    const waiting = joined && !pending ? waitingVoicePublications(state, sessionId, roomId, rendering) : [];
    const waitingNames = connectionMemberNames(state.users, waiting.map(publication => publication.userId));
    // A speaker can be heard via a sibling room. Only show this room's actual playing publication.
    const active = status === "connected" ? roomVoiceCandidates(state, sessionId, roomId).filter(publication =>
      rendering.get(publication.sessionId) === "playing" && playback?.playing.some(item => item.id === publication.id)) : [];
    const { receiveRows, sendRows, single } = personalVoiceRows(state, sessionId, roomId, active,
      joined && !pending, samples, currentTopology?.transitSession, unavailable, t);
    const summary = receiveRows.length > 1 ? summarizeConnectionMetrics(connectionMetricSamples(receiveRows), "receive") : null;
    const singleReceive = receiveRows.length === 1 ? receiveRows[0]! : null;
    const voiceRoute = single && !interrupted && voiceRouteLabel(state, currentTopology?.transitSession, single, t, channel.nativePreparation);
    const hasDetails = receiveRows.length > 0 || sendRows.length > 0;
    return <>
      <div className="c3-my-connection-summary">
        <strong>{statusText}</strong>
        {voiceUserCount !== undefined && <small>{t("connection.voicePresent", { count: String(voiceUserCount) })}</small>}
        {voiceRoute && <small>{voiceRoute}</small>}
      </div>
      {waiting.map(publication => {
        const stage = channel.receiveStage(publication.id);
        const { peer } = receiveStageRoute(state, publication, stage, channel.nativePreparation);
        return <p className="c3-connection-note" key={publication.id}><strong>{waitingNames.get(publication.userId) ?? t("voice.participant")}</strong>{" "}
          {/* The name already says whose voice it is; only somebody in between is worth another. */}
          {stage?.step === "connecting" && (peer === "site" || peer?.sharer === false) && receiveRouteLabel(t, stage.step, peer)
            || t("channel.voiceDock.voiceConnecting")}</p>;
      })}
      {receiveRows.length === 0 ? noRows
        : singleReceive ? <>
          <div className="lr-meter" role="group" aria-label={t("stats.title")}>{renderRefPair(singleReceive)}</div>
          <StaleReadingNote row={singleReceive} />
        </>
        : summary && <div className="lr-meter" role="group" aria-label={t("stats.title")}>{averagePair(summary)}</div>}
      {hasDetails && <MetricDetailsToggle expanded={expanded} onToggle={setExpanded} controls={detailsId} />}
      {expanded && hasDetails && <div id={detailsId} className="c3-connection-details-extra">
        {singleReceive && <div className="lr-meter" role="group" aria-label={t("stats.more")}>{voiceExtra(singleReceive)}</div>}
        {singleReceive && <MetricGroups groups={secondaryMetrics(singleReceive.metrics, "receive", t, "audio")} />}
        {receiveRows.length > 1 && receiveRows.map(row => <section className="lr-media-detail" key={row.key} role="group" aria-label={row.label}>
          <div className="lr-media-detail-head"><span className="lr-meter-tag"><Glyph name="headphones" size={17} /><span className="lr-cap">{row.label}</span></span></div>
          <div className="lr-meter">
            {renderRefPair(row)}
            {voiceExtra(row)}
          </div>
          <MetricGroups groups={secondaryMetrics(row.metrics, "receive", t, "audio")} />
        </section>)}
        {sendRows.length > 0 && <ConnectionDetails rows={sendRows} nested />}
      </div>}
    </>;
  }

  if (!screen) return null;
  const rows = channelConnectionRows(state, sessionId, readings.topology, samples, t);
  const owned = channel.ownedScreens.has(screen.id);
  if (owned) {
    const sendRows = rows.filter(row => !row.detailOnly && row.media === "video" && row.direction === "send");
    const summary = sendRows.length > 0 ? summarizeConnectionMetrics(connectionMetricSamples(sendRows), "send") : null;
    return <>
      <div className="c3-my-connection-summary">
        <strong>{t(screen.paused ? "host.pauseNotice" : "connection.status.sharing")}</strong>
      </div>
      {failure && <ChannelSettingsError error={failure} />}
      <QualityLimitNotice rows={sendRows} />
      {!summary ? noRows
        : <div className="lr-meter" role="group" aria-label={t("stats.title")}>
          <MetricCell {...resolutionReading(t, summary.resolution)} />
          <MetricCell {...frameRateReading(t, summary.framesPerSecond, "send")} />
        </div>}
      {sendRows.length > 0 && <MetricDetailsToggle expanded={expanded} onToggle={setExpanded} controls={detailsId} />}
      {expanded && sendRows.length > 0 && <div id={detailsId} className="c3-connection-details-extra">
        <ConnectionDetails rows={sendRows} nested />
      </div>}
    </>;
  }

  const watched = !!receiving || state.subscriptions.includes(screen.id);
  const facts = { paused: screen.paused, playbackError: channel.screenPlaybackError?.(screen.id), ...screenDeliveryStatus(screen, sessionId) };
  const status = pictureState({ ...facts, stage: receiving });
  const unplayable = status === "playbackFailed" ? diagnoseChannelFact({ area: "screen", ...facts }) : null;
  const detail = unplayable ? t(unplayable.message, unplayable.params)
    : receiving?.waitingForCapacity ? t("screen.waitingForCapacity")
    : route ?? (receiving && receiveRouteLabel(t, receiving.step, receiving.peer));
  const receiveRows = rows.filter(row => !row.detailOnly && !row.localDisplay && row.media === "video" && row.direction === "receive");
  const extraRows = rows.filter(row => row.detailOnly && row.media === "video" && row.direction === "receive");
  const singleReceive = receiveRows.length === 1 ? receiveRows[0]! : null;
  const summary = receiveRows.length > 0 ? summarizeConnectionMetrics(connectionMetricSamples(receiveRows), "receive") : null;
  const hasDetails = receiveRows.length > 0 || extraRows.length > 0;
  const extraGroups = singleReceive
    ? secondaryMetrics(singleReceive.metrics, "receive", t, "video", singleReceive.presentation)
      .map(group => ({ ...group, values: group.values.filter(item => item.label !== "stats.rtt") }))
      .filter(group => group.values.length > 0)
    : [];
  return <>
    <div className="c3-my-connection-summary">
      <strong>{t(watched || screen.paused ? PICTURE_STATUS[status] : "connection.status.notWatching")}</strong>
      {watched && detail && <small>{detail}</small>}
    </div>
    {watched && failure && <ChannelSettingsError error={failure} />}
    {!summary ? noRows
      : <div className="lr-meter" role="group" aria-label={t("stats.title")}>
        <MetricCell {...resolutionReading(t, summary.resolution)} />
        <MetricCell {...frameRateReading(t, summary.framesPerSecond, "receive")} />
        {singleReceive ? renderRefPair(singleReceive, status === "playing") : averagePair(summary)}
      </div>}
    {singleReceive && <StaleReadingNote row={singleReceive} />}
    {hasDetails && <MetricDetailsToggle expanded={expanded} onToggle={setExpanded} controls={detailsId} />}
    {expanded && hasDetails && <div id={detailsId} className="c3-connection-details-extra">
      {singleReceive && <div className="lr-meter" role="group" aria-label={t("stats.more")}>
        <MetricCell label="stats.bitrate" value={reading(t, singleReceive.metrics.bitrateKbps, " kbps")} />
      </div>}
      {singleReceive && <MetricGroups groups={extraGroups} />}
      {receiveRows.length > 1 && <ConnectionDetails rows={receiveRows} nested />}
      {extraRows.length > 0 && <ConnectionDetails rows={extraRows} nested />}
    </div>}
  </>;
}
