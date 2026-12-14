import { participantViewingLabel, roomSessionViewing, shareTitleKey, shareTitles, udpPreparationCopy } from "../presentation";
import { memo, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChannelController, ChannelConnectionSample } from "../types";
import type { ChannelSnapshot, ChannelTopology, ChannelUser, WatchActivity } from "../protocol";
import { Btn, Notice } from "../../components/living/primitives";
import { FloatingPanel } from "../../components/living/FloatingPanel";
import { ConnectionDetails } from "../../components/living/ConnectionDetails";
import { RouteGraph } from "../../components/living/RouteGraph";
import { LoadingStatus } from "../../components/living/WaitingStatus";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { GuideLink } from "../../components/GuideLink";
import { channelConnectionGraph, channelConnectionRows, connectionMemberNames, hasSelectedLocalDisplay, screenRouteLabel } from "./channel-connection-data";
import { collectNativeConnectionMetrics, type NativeMetricSamples } from "../native-connection-metrics";
import { useSurfaceDocument } from "../../ui/panel-window";
import { RTC_STATS_SAMPLE_MS } from "../../webrtc/stats";
import "./channel-connections.css";
import "./channel-room-controls.css";
import { can } from "../protocol";
import { useProfileAvatars } from "../use-channel";

export function WatchConnectionStatus({ channel, watch }: { channel: Pick<ChannelController, "state" | "sessionId" | "watchPlayers">; watch: WatchActivity }) {
  const { t } = useCopy();
  const mode = channel.watchPlayers.get(watch.id)?.mode
    ?? channel.state?.watchSubscriptions.find(subscription => subscription.id === watch.id)?.mode;
  const bytes = channel.state?.watchBytes.find(plan => plan.roomId === watch.roomId && plan.activityId === watch.id);
  const viewing = roomSessionViewing([], [watch], [], channel);
  const route = bytes?.downstream.length ? [...(bytes.upstream ? [bytes.upstream] : []), ...bytes.downstream] : [];
  const users = new Map(channel.state?.sessions.map(session => [session.id, session.userId]));
  const names = connectionMemberNames(channel.state?.users ?? [], route.flatMap(id => users.get(id) ?? []));
  return <div className="c3-connection-report">
    <p className="c3-connection-note">{t(mode === "peer"
      ? bytes?.upstream ? "connection.watchRoomPath" : "watch.forward.connecting"
      : mode === "direct" || !watch.byteSource ? "connection.watchDirect" : "connection.watchRoomAvailable")}</p>
    {route.length > 0 && <div>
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

interface Observations {
  scope: string;
  topology: ChannelTopology | null;
  metrics: ChannelConnectionSample[];
  unavailable: Array<"connection.topologyUnavailable" | "connection.browserMetricsUnavailable" | "connection.appMetricsUnavailable">;
}

/** Both kinds of media retain the shared four-group metric presentation. */
export function ChannelConnectionReport({ state, roomId, sessionId, topology, metrics, profiles, loadProfiles, showEmpty = true, showGraph = true }: {
  state: ChannelSnapshot; roomId: string; sessionId: string; topology: ChannelTopology | null;
  metrics: readonly ChannelConnectionSample[]; profiles?: ReadonlyMap<string, ChannelUser>; loadProfiles?: ChannelController["loadProfiles"]; showEmpty?: boolean; showGraph?: boolean;
}) {
  const { t } = useCopy();
  const graph = showGraph && topology ? channelConnectionGraph(state, roomId, sessionId, topology, t, profiles) : null;
  useProfileAvatars(graph?.nodes.flatMap(node => node.kind === "person" && node.identity ? [node.identity] : []), profiles, loadProfiles);
  const rows = channelConnectionRows(state, sessionId, topology, metrics, t);
  const limitation = rows.find(row => !row.detailOnly && row.direction === "send" && row.media === "video"
    && (row.metrics?.qualityLimitationReason === "cpu" || row.metrics?.qualityLimitationReason === "bandwidth"))
    ?.metrics?.qualityLimitationReason as "cpu" | "bandwidth" | undefined;
  return <div className="c3-connection-report">
    {graph && <RouteGraph {...graph} label={topology?.screen ? undefined : t("connection.room")}
      emptyLabel={t(topology?.screen ? "connection.noScreenPath" : "connection.noRoomLinks")} />}
    {!!graph?.edges.length && <p className="c3-connection-note">{t(topology?.screen ? "connection.pathLegend" : "connection.roomLinkLegend")}</p>}
    {metrics.some(sample => sample.ownerSessionId !== sessionId && sample.media === "video")
      && <p className="c3-connection-note">{t("connection.appMetricScope")}</p>}
    {rows.some(row => row.presentation)
      && <p className="c3-connection-note">{t("connection.displayMetricScope")}</p>}
    {limitation && <Notice bar tone="warn" icon="alert">
      <span className="lr-notice-message">{t(limitation === "cpu" ? "connection.qualityLimitedCpu" : "connection.qualityLimitedBandwidth")}{" "}
        <GuideLink topic="pictureQuality" /></span>
    </Notice>}
    <ConnectionDetails rows={rows} />
    {showEmpty && !rows.length && <p className="c3-connection-note">{t("connection.noMedia")}</p>}
  </div>;
}

const ConnectionBody = memo(function ConnectionBody({ channel, roomId, active }: { channel: ChannelController; roomId: string; active: boolean }) {
  const { t } = useCopy();
  const ownerDocument = useSurfaceDocument();
  const [selection, setSelection] = useState<string>();
  const [result, setResult] = useState<Observations>();
  const current = useRef(channel);
  current.current = channel;
  const state = channel.state, sessionId = channel.sessionId;
  const titles = shareTitles(state, t);
  const room = state?.channel.rooms.find(room => room.id === roomId);
  const available = !!(room && can(room, "read") && room.available && room.delivery);
  const screens = available ? state?.publications.filter(publication => publication.roomId === roomId && publication.kind === "screen") ?? [] : [];
  const watches = available ? state?.watchActivities.filter(watch => watch.roomId === roomId) ?? [] : [];
  const voices = available ? state?.voice.filter(voice => voice.roomId === roomId) ?? [] : [];
  const files = available ? room?.fileActivity.filter(file => file.sending || file.receiving) ?? [] : [];
  const names = connectionMemberNames(state?.users ?? [], [...screens, ...watches].map(activity => activity.userId));
  const initial = screens.find(screen => channel.screenInputs.has(screen.id)) ?? screens.find(screen => channel.ownedScreens.has(screen.id)) ?? screens[0];
  const screen = selection === undefined ? initial : screens.find(screen => screen.id === selection);
  const watch = watches.find(watch => `watch:${watch.id}` === selection);
  const voice = selection === "voice" && voices.length > 0;
  const file = selection === "files" && files.length > 0;
  const selected = screen?.id ?? (watch ? `watch:${watch.id}` : voice ? "voice" : file ? "files" : "");
  const publicationId = screen?.id;
  const receiving = screen && !screen.paused && !channel.ownedScreens.has(screen.id) && state?.subscriptions.includes(screen.id)
    ? channel.receiveStage(screen.id) : undefined;
  const scope = JSON.stringify([state?.channel.id, channel.self?.id, sessionId, roomId, room?.delivery?.bindingId,
    selected, screen?.sessionId, receiving?.flowId]);
  useEffect(() => {
    if (!active || !ownerDocument || !available || watch || file) return;
    let stop = () => {};
    // Retain this scope's observations while a read fails.
    let graph: ChannelTopology | null = null, browser: ChannelConnectionSample[] = [], app: ChannelConnectionSample[] = [];
    const refresh = () => {
      stop();
      if (ownerDocument.visibilityState !== "visible") return;
      const lifetime = new AbortController();
      const nativePrevious: NativeMetricSamples = new Map();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        const owner = current.current;
        const [topology, metrics, native] = await Promise.allSettled([
          owner.roomTopology(roomId, publicationId, lifetime.signal),
          owner.connectionMetrics(roomId, publicationId),
          owner.appConnected ? owner.appConnectionMetrics(roomId, publicationId, lifetime.signal) : Promise.resolve(null),
        ]);
        if (lifetime.signal.aborted) return;
        if (topology.status === "fulfilled") graph = topology.value;
        const denied = topology.status === "rejected" && topology.reason?.message === "room_access_required";
        if (denied) graph = null;
        if (metrics.status === "fulfilled") browser = metrics.value.samples.map(sample => ({ ...sample,
          ownerSessionId: sessionId!, connectionId: sample.pairId, selected: true }));
        if (native.status === "fulfilled") app = native.value ? collectNativeConnectionMetrics(native.value, nativePrevious) : [];
        if (denied || !current.current.appConnected) {
          app = [];
          nativePrevious.clear();
        }
        if (denied) browser = [];
        const samples = [...browser, ...app].filter(sample => publicationId || owner.state?.publications.some(publication =>
          publication.id === sample.publicationId && publication.kind === "voice"));
        const appExpected = hasSelectedLocalDisplay(graph, sessionId!);
        const unavailable: Observations["unavailable"] = [];
        if (topology.status === "rejected") unavailable.push("connection.topologyUnavailable");
        if (metrics.status === "rejected" || metrics.value.unavailable) unavailable.push("connection.browserMetricsUnavailable");
        if (native.status === "rejected" || appExpected && !owner.appConnected) unavailable.push("connection.appMetricsUnavailable");
        setResult({ scope, topology: voice ? null : graph, metrics: samples, unavailable });
        timer = setTimeout(read, RTC_STATS_SAMPLE_MS);
      };
      void read();
      stop = () => { lifetime.abort(); clearTimeout(timer); };
    };
    ownerDocument.addEventListener("visibilitychange", refresh);
    refresh();
    return () => { stop(); ownerDocument.removeEventListener("visibilitychange", refresh); };
  }, [active, scope, available, publicationId, !!watch, file, voice, ownerDocument]);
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
  const observation = result?.scope === scope ? result : null;
  const route = active && available && channel.connection === "connected" && state && sessionId && screen
    && receiving?.step === "ready" && receiving.peerId && observation?.topology && !observation.unavailable.includes("connection.topologyUnavailable")
    ? screenRouteLabel(state, observation.topology, sessionId, screen, receiving.peerId, t) : undefined;
  return <>
    <label className="c3-connection-scope"><span>{t("connection.scope")}</span>
      <select className="lr-select" aria-label={t("connection.scope")} value={selected} onChange={event => setSelection(event.target.value)}>
        <option value="">{t("connection.room")}</option>
        {screens.map(screen => <option key={screen.id} value={screen.id}>
          {names.get(screen.userId) ?? t("voice.participant")} · {titles.get(shareTitleKey("screen", screen.id))?.text}
        </option>)}
        {watches.map(watch => <option key={watch.id} value={`watch:${watch.id}`}>
          {names.get(watch.userId) ?? t("voice.participant")} · {titles.get(shareTitleKey("watch", watch.id))?.text}
        </option>)}
        {voices.length > 0 && <option value="voice">{t("connection.voice")}</option>}
        {files.length > 0 && <option value="files">{t("connection.files")}</option>}
      </select>
    </label>
    {route && <strong>{route}</strong>}
    {!available
      ? <p className="c3-connection-note" role="status"><Glyph name="alert" size={16} />
        <span>{t("connection.unavailable")}</span></p>
      : !watch && !file && !observation && <LoadingStatus label="connection.loading" />}
    {watch && <WatchConnectionStatus channel={channel} watch={watch} />}
    {voice && <p className="c3-connection-note">{t("connection.voicePresent", { count: String(new Set(voices.map(voice =>
      peerUsers.get(voice.sessionId) ?? voice.sessionId)).size) })}</p>}
    {file && <ul className="c3-connection-note c3-route-legend">{files.map(entry => {
      const userId = peerUsers.get(entry.sessionId);
      return <li key={entry.sessionId}>{userId && fileNames.get(userId) || t("voice.participant")} · {
        t(entry.sending && entry.receiving ? "channel.roomParticipants.sendingAndReceivingFiles"
          : entry.sending ? "channel.roomParticipants.sendingFiles" : "channel.roomParticipants.receivingFiles")}</li>;
    })}</ul>}
    {available && preparation.map(attempt => {
      const userId = peerUsers.get(attempt.peerId);
      return <p className="c3-connection-note" key={attempt.connectionId}>
        {userId && peerNames.get(userId) || t("voice.participant")} · {t(udpPreparationCopy[attempt.state])}
      </p>;
    })}
    {available && preparation.some(attempt => attempt.state === "unsuccessful") && <p className="c3-connection-note">
      <GuideLink topic="strictNat" />
    </p>}
    {available && observation?.unavailable.map(reason => <p className="c3-connection-note" role="status" key={reason}>
      <Glyph name="alert" size={16} /><span>{t(reason)}</span></p>)}
    {available && state && sessionId && observation && <ChannelConnectionReport state={state} roomId={roomId} sessionId={sessionId}
      showGraph={active} topology={observation.topology} metrics={observation.metrics} profiles={channel.profiles} loadProfiles={channel.loadProfiles} showEmpty={!observation.unavailable.length} />}
  </>;
}, (prev, next) => !prev.active && !next.active && prev.roomId === next.roomId);

export function ChannelConnections({ channel, roomId, triggerHome, triggerId, sidebar }: {
  sidebar?: { active: boolean; close(): void };
  channel: ChannelController; roomId: string; triggerHome?: HTMLElement | null; triggerId?: string;
}) {
  const { t } = useCopy();
  const id = useId(), trigger = triggerId ?? `${id}-trigger`;
  const [open, setOpen] = useState(false);
  const roomName = channel.state?.channel.rooms.find(room => room.id === roomId)?.name;
  const title = roomName ? t("connection.roomDetails", { room: roomName }) : t("host.details");
  if (sidebar) return <aside id="c3-connections-panel" className="c3-connections-panel" aria-label={title} inert={!sidebar.active}
    onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); sidebar.close(); }
    }}>
    <header><h2>{t("host.details")}</h2><Btn icon="x" size="compact" quiet title="common.close" onClick={sidebar.close} /></header>
    <div className="c3-connections-content">
      {sidebar.active && <ConnectionBody channel={channel} roomId={roomId} active />}
    </div>
  </aside>;
  const gauge = <Btn id={trigger} icon="gauge" quiet size="compact" title={{ text: title }}
    textTooltip expanded={open} controls={id} popoverTarget={id} />;
  return <>
    {triggerHome === undefined ? gauge : triggerHome && createPortal(gauge, triggerHome)}
    <FloatingPanel id={id} trigger={trigger} title={title} anchorOnOpen className="c3-connections"
      onOpenChange={setOpen}>
      <ConnectionBody channel={channel} roomId={roomId} active={open} />
    </FloatingPanel>
  </>;
}
