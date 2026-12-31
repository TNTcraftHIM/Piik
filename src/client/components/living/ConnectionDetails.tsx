import { useId, useState } from "react";
import type { ConnectionMetrics } from "../../types";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { ConnectionSummaryCells, MetricCells, MetricDetailsToggle, MetricGroups, secondaryMetrics } from "./Metrics";
import { Tooltip } from "./Tooltip";

export interface ConnectionDetail {
  key: string;
  connectionId: string;
  media: "video" | "audio";
  label: string;
  /** Who is at the other end. */
  peer?: string;
  route?: "p2p" | "sfu" | null;
  direction: "send" | "receive";
  metrics: ConnectionMetrics;
  /** A layered flow reports playback once. Its other network rows carry null. */
  summaryPresentation?: ConnectionMetrics | null;
  presentation?: { metrics: ConnectionMetrics; flowId: string; connectionId: string; sampleAgeMs?: number; note?: string };
  note?: string;
  sampleAgeMs?: number;
  localDisplay?: boolean;
  source?: "browser" | "app";
  /** Remote receive reports remain available without counting the same local traffic twice. */
  detailOnly?: boolean;
}

export function connectionMetricSamples(rows: readonly ConnectionDetail[]) {
  return rows.map(row => ({
    connectionId: row.connectionId,
    metrics: row.metrics,
    presentation: row.presentation?.metrics ?? row.summaryPresentation,
  }));
}

export function RouteGlyph({ route }: { route: "p2p" | "sfu" }) {
  const { t } = useCopy();
  const label = t(route === "sfu" ? "state.route.sfu" : "state.route.p2p");
  return <Tooltip toggleOnClick kind={route === "sfu" ? "hint-route-sfu" : "hint-route-p2p"} text={label}>
    <button type="button" className="lr-meter-cell" aria-label={label}
      style={{ border: 0, color: "inherit", font: "inherit", textAlign: "start" }}>
      <svg width="36" height="16" viewBox="0 0 36 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <circle cx="4" cy="8" r="3" fill="currentColor" stroke="none" />
        <circle cx="32" cy="8" r="3" fill="currentColor" stroke="none" />
        {route === "sfu" ? <><rect x="14" y="3" width="8" height="10" rx="2" /><path d="M7 8h7M22 8h7" /></> : <path d="M7 8h22" />}
      </svg>
      <b>{route === "sfu" ? "SFU" : "P2P"}</b>
    </button>
  </Tooltip>;
}

function ConnectionDetailHeading({ media, label, direction, note, routes = [] }: Pick<ConnectionDetail,
  "media" | "label" | "direction" | "note"> & { routes?: readonly ("p2p" | "sfu")[] }) {
  return <div className="lr-media-detail-head">
    <span className="lr-meter-tag">
      <Glyph name={media === "audio" ? "headphones" : "tv"} size={17} />
      <span className="lr-media-direction"><Glyph name={direction === "send" ? "arrowUp" : "arrowDown"} size={12} /></span>
      <span className="lr-cap">{label}</span>
    </span>
    {routes.map(route => <RouteGlyph key={route} route={route} />)}
    {note && <small>{note}</small>}
  </div>;
}

// Four presentation categories; physical connections and their observations
// remain independent and retain their full detail beneath the summaries.
export function ConnectionDetails({ rows, nested = false }: {
  rows: readonly ConnectionDetail[];
  /** The outer activity owns the disclosure and any picture summary. */
  nested?: boolean;
}) {
  const { t } = useCopy();
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();
  const groups = (["video", "audio"] as const).flatMap(media => (["receive", "send"] as const).flatMap(direction => {
    const members = rows.filter(row => !row.detailOnly && row.media === media && row.direction === direction);
    if (!members.length) return [];
    const details = media === "video" && members.length === 1 ? secondaryMetrics(members[0]!.metrics, direction, t, media, members[0]!.presentation) : [];
    return [{ key: `${media}/${direction}`, media, direction, members, details }];
  }));
  const groupLabel = ({ media, direction }: typeof groups[number]) => t(media === "video"
    ? direction === "send" ? "stats.pictureSend" : "stats.pictureReceive"
    : direction === "send" ? "stats.voiceSend" : "stats.voiceReceive");
  const extraDetails = rows.filter(row => row.detailOnly);
  const expandable = extraDetails.length > 0 || groups.some(group =>
    group.media === "audio" || group.members.length > 1 || group.details.length > 0);
  const rawDetail = (row: ConnectionDetail, primary = true) => <section className="lr-media-detail" key={row.key} role="group" aria-label={row.label}>
    <ConnectionDetailHeading media={row.media} label={row.label} direction={row.direction} note={row.note} routes={row.route ? [row.route] : []} />
    <MetricCells metrics={row.metrics} presentation={row.presentation} direction={row.direction} media={row.media} primary={primary} />
  </section>;
  const groupDetails = (group: typeof groups[number]) => group.members.length > 1 || group.media === "audio"
    ? <div className="lr-connection-paths">{group.members.map(row => rawDetail(row, group.members.length > 1))}</div>
    : group.details.length > 0 && <MetricGroups groups={group.details} />;
  if (!rows.length) return null;
  return <div className="lr-connection-details" role="group" aria-label={t("host.details")}>
    <div className="lr-connection-details-body">
      {groups.map(group => {
        const note = group.members.length === 1 ? group.members[0]!.note : undefined;
        const label = groupLabel(group);
        const routes = [...new Set(group.members.flatMap(row => row.route ? [row.route] : []))];
        return <section className="lr-media-detail lr-connection-summary" key={group.key} role="group" aria-label={label}
          data-media={group.media} data-direction={group.direction}>
          <ConnectionDetailHeading media={group.media} direction={group.direction} label={label}
            routes={routes} note={note} />
          <ConnectionSummaryCells samples={connectionMetricSamples(group.members)} media={group.media} direction={group.direction}
            excludePictureSummary={nested && group.media === "video"} />
          {nested && groupDetails(group)}
        </section>;
      })}
      {nested && extraDetails.map(row => rawDetail(row))}
    </div>
    {expandable && !nested && <MetricDetailsToggle expanded={showDetails} onToggle={setShowDetails} controls={detailsId} />}
    {expandable && !nested && showDetails && <div className="lr-connection-details-body" id={detailsId}>
      {groups.map(group => {
        const details = groupDetails(group);
        return details && <section className="lr-media-detail" key={group.key} role="group" aria-label={groupLabel(group)}>
          <ConnectionDetailHeading media={group.media} direction={group.direction} label={groupLabel(group)} />
          {details}
        </section>;
      })}
      {extraDetails.map(row => rawDetail(row))}
    </div>}
  </div>;
}
