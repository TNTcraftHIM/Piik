import { useEffect, useReducer, useRef, useState } from "react";
import type { ChannelTopology } from "../protocol";
import type { ChannelConnectionSample, ChannelController } from "../types";
import { browserSampleAgeMs, collectNativeConnectionMetrics, type NativeMetricSamples } from "../native-connection-metrics";
import { useSurfaceDocument } from "../../ui/panel-window";
import { RTC_STATS_SAMPLE_MS } from "../../webrtc/stats";
import { hasSelectedLocalDisplay, MAX_FRESH_SAMPLE_AGE_MS } from "./channel-connection-data";

/** What one source last answered and when, on this page's clock. A failed read keeps the answer before it. */
interface Reading<T> { key: string; value?: T; at: number; error?: Error }

/** Reads one source at once and then every second while the panel is on screen. Another key is another subject.
 *  `begin` starts a run, so what a source compares between its reads lasts as long as the run. */
function useReading<T>(key: string | null, begin: () => (signal: AbortSignal) => Promise<T>): Reading<T> | undefined {
  const ownerDocument = useSurfaceDocument();
  const [reading, setReading] = useState<Reading<T>>();
  const latest = useRef(begin);
  latest.current = begin;
  useEffect(() => {
    if (!ownerDocument) return;
    if (key === null) { setReading(undefined); return; }
    let stop = () => {};
    const refresh = () => {
      stop();
      if (ownerDocument.visibilityState !== "visible") return;
      const lifetime = new AbortController(), read = latest.current();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const sample = async () => {
        const next = await read(lifetime.signal).then(value => ({ value, at: performance.now(), error: undefined }), (error: Error) => ({ error }));
        if (lifetime.signal.aborted) return;
        setReading(previous => ({ at: 0, ...(previous?.key === key && previous), key, ...next }));
        timer = setTimeout(sample, RTC_STATS_SAMPLE_MS);
      };
      void sample();
      stop = () => { lifetime.abort(); clearTimeout(timer); };
    };
    ownerDocument.addEventListener("visibilitychange", refresh);
    refresh();
    return () => { stop(); ownerDocument.removeEventListener("visibilitychange", refresh); };
  }, [ownerDocument, key]);
  return reading?.key === key ? reading : undefined;
}

type UnavailableReading = "connection.topologyUnavailable" | "connection.browserMetricsUnavailable" | "connection.appMetricsUnavailable";

export interface ConnectionReadings {
  /** The links the site last reported. */
  topology: ChannelTopology | null;
  /** That report while it describes the present: neither old nor followed by a failed read. */
  currentTopology: ChannelTopology | null;
  /** This device's measurements, aged to this render. */
  samples: ChannelConnectionSample[];
  unavailable: UnavailableReading[];
  /** What has not answered yet. */
  pending: { topology: boolean; samples: boolean };
}

/** The room's links from the site, this page's statistics and its App's, each at its own pace: a slow site does not
 *  hold back what this device already knows. A null scope reads nothing. */
export function useConnectionReadings(channel: ChannelController, scope: string | null, roomId: string, publicationId: string | undefined): ConnectionReadings {
  const current = useRef(channel);
  current.current = channel;
  const topology = useReading(scope, () => signal => current.current.roomTopology(roomId, publicationId, signal));
  // Only the site knows whether this person may still read the room. While it refuses, nothing measured is read or shown.
  const denied = topology?.error?.message === "room_access_required";
  const measured = denied ? null : scope;
  const browser = useReading(measured, () => async signal => {
    const { samples, unavailable } = await current.current.connectionMetrics(roomId, publicationId, signal);
    return { unavailable, samples: samples.map((sample): ChannelConnectionSample => ({ ...sample, ownerSessionId: current.current.sessionId!,
      connectionId: sample.pairId, selected: true, sampleAgeMs: browserSampleAgeMs(sample) })) };
  });
  const app = useReading(channel.appConnected ? measured : null, () => {
    const previous: NativeMetricSamples = new Map();
    return async signal => collectNativeConnectionMetrics(await current.current.appConnectionMetrics(roomId, publicationId, signal), previous);
  });

  const now = performance.now();
  const aged = (samples: readonly ChannelConnectionSample[] | undefined, at = 0) => (samples ?? []).map(sample =>
    sample.sampleAgeMs === undefined ? sample : { ...sample, sampleAgeMs: sample.sampleAgeMs + now - at });
  const samples = [...aged(browser?.value?.samples, browser?.at), ...aged(app?.value, app?.at)].filter(sample => publicationId
    || channel.state?.publications.some(publication => publication.id === sample.publicationId && publication.kind === "voice"));
  const known = denied ? null : topology?.value ?? null;
  const topologyAge = topology ? now - topology.at : Infinity;
  // The next reading to turn old changes what may be said about it, also when no new one arrives.
  const [, expire] = useReducer((count: number) => count + 1, 0);
  const expiresIn = MAX_FRESH_SAMPLE_AGE_MS - Math.max(...[topologyAge, ...samples.map(sample => sample.sampleAgeMs ?? Infinity)]
    .filter(age => age <= MAX_FRESH_SAMPLE_AGE_MS));
  useEffect(() => {
    if (!Number.isFinite(expiresIn)) return;
    const timer = setTimeout(expire, Math.ceil(expiresIn) + 1);
    return () => clearTimeout(timer);
  }, [expiresIn]);

  const unavailable: UnavailableReading[] = [];
  // A lost channel has its own notice.
  if (topology?.error && topology.error.message !== "disconnected") unavailable.push("connection.topologyUnavailable");
  if (browser?.error || browser?.value?.unavailable) unavailable.push("connection.browserMetricsUnavailable");
  if (app?.error || !channel.appConnected && channel.sessionId && hasSelectedLocalDisplay(known, channel.sessionId)) unavailable.push("connection.appMetricsUnavailable");
  return { topology: known, currentTopology: topology?.error || topologyAge > MAX_FRESH_SAMPLE_AGE_MS ? null : known, samples, unavailable,
    pending: { topology: !topology, samples: !denied && (!browser || channel.appConnected && !app) } };
}
