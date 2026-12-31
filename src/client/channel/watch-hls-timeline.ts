import type Hls from "hls.js";
import type { MediaFragment } from "hls.js";
import type { WatchTimeline } from "./protocol";

export interface WatchLiveWindow { active: boolean; seekable: [number, number][]; syncPosition: number | null }

// Adding a duration to a Unix timestamp may round differently from projecting the next start.
function sameTime(a: number, b: number): boolean {
  return Math.abs(a - b) <= Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
}

function programRanges(fragments: MediaFragment[]) {
  const explicit = (fragment: MediaFragment) => Boolean(fragment.rawProgramDateTime);
  const first = fragments.find(explicit);
  if (!first) throw new Error("watch_live_timeline_unsupported");
  let anchor = first;
  let previousAnchor = -Infinity;
  const ranges = fragments.map(fragment => {
    const raw = fragment.rawProgramDateTime;
    if (raw) {
      const date = fragment.programDateTime;
      if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) || date === null || !Number.isFinite(date) || date <= previousAnchor)
        throw new Error("watch_live_timeline_unsupported");
      previousAnchor = date;
      anchor = fragment;
    } else if (fragment.tagList.some(([tag]) => tag === "DIS")) {
      throw new Error("watch_live_timeline_unsupported");
    }
    const start = fragment.start;
    const end = fragment.end;
    const program = anchor.programDateTime! / 1000 + (start - anchor.start);
    if (!Number.isFinite(program) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start)
      throw new Error("watch_live_timeline_unsupported");
    return { fragment, anchor, start, end, program, programEnd: program + (end - start), mappedEnd: end, programLimit: Infinity };
  });

  let nextAnchor: typeof ranges[number] | undefined;
  for (let i = ranges.length - 1; i >= 0; i--) {
    const range = ranges[i];
    const next = ranges[i + 1];
    if (next && sameTime(range.end, next.start) && sameTime(range.programEnd, next.program))
      range.programEnd = next.program;
    if (nextAnchor && range.programEnd > nextAnchor.program) {
      if (Number.isFinite(range.anchor.startPTS) && Number.isFinite(range.fragment.endPTS) && Number.isFinite(nextAnchor.fragment.startPTS)
        && range.programEnd > nextAnchor.program + 0.001)
        throw new Error("watch_live_timeline_unsupported");
      range.programEnd = range.programLimit = nextAnchor.program;
      range.mappedEnd = Math.max(range.start, range.start + (nextAnchor.program - range.program));
    }
    if (explicit(range.fragment)) nextAnchor = range;
  }
  return ranges;
}

/** HLS owns segment time and sliding. These public facts map into one activity coordinate. */
export class WatchHlsTimeline {
  private coordinate: WatchTimeline | undefined;
  constructor(private hls: Hls, expected?: WatchTimeline) { this.coordinate = expected; }

  read(video: HTMLVideoElement): { position: number; buffered: [number, number][]; live: WatchLiveWindow } | null {
    const details = this.hls.latestLevelDetails;
    if (!details) return null;
    this.coordinate ??= details.live ? "program" : "media";
    if (this.coordinate === "media") {
      if (details.live) throw new Error("watch_live_timeline_unsupported");
      return null;
    }
    const ranges = programRanges(details.fragments);
    const project = (time: number, playable = false) => {
      const range = ranges.findLast(range => range.start <= time && time <= range.end);
      if (!range || playable && (range.fragment.gap || range.mappedEnd <= range.start || time > range.mappedEnd)) return null;
      // While media timing is still being corrected, report the last mapped position
      // of an overlapping tail. Playback can advance without seeking into that tail.
      return Math.min(range.programLimit, range.program + (time - range.start));
    };
    const position = project(video.currentTime);
    const date = this.hls.playingDate?.getTime();
    if (position === null && (date === undefined || !Number.isFinite(date)))
      throw new Error("watch_live_timeline_unavailable");
    const buffered: [number, number][] = [];
    for (let i = 0; i < video.buffered.length; i++) {
      // One buffered run can span several fragments. Join only where both clocks meet.
      const startTime = video.buffered.start(i), endTime = video.buffered.end(i);
      let previousEnd: number | undefined;
      for (const range of ranges) {
        if (range.fragment.gap) { previousEnd = undefined; continue; }
        const start = Math.max(startTime, range.start), end = Math.min(endTime, range.mappedEnd);
        if (end <= start) continue;
        const from = range.program + (start - range.start), to = end === range.mappedEnd ? range.programEnd : range.program + (end - range.start);
        const previous = buffered.at(-1);
        if (previous && previousEnd !== undefined && sameTime(previousEnd, start) && previous[1] === from
          && !range.fragment.tagList.some(([tag]) => tag === "DIS")) previous[1] = to;
        else buffered.push([from, to]);
        previousEnd = end;
      }
    }
    return { position: position ?? date! / 1000, buffered, live: { active: details.live,
      seekable: ranges.flatMap((range, index): [number, number][] => {
        if (range.fragment.gap || range.mappedEnd <= range.start) return [];
        const end = range.programEnd;
        const next = ranges[index + 1];
        // Step inside the old fragment so the browser can seek without rounding to a shared endpoint.
        return [[range.program, range.mappedEnd < range.end || next && next.start <= range.end && (next.fragment.gap || next.program > end)
          ? Math.max(range.program, end - 0.001) : end]];
      }),
      syncPosition: details.live && this.hls.liveSyncPosition !== null ? project(this.hls.liveSyncPosition, true) : null } };
  }

  localPosition(position: number): number {
    if (this.coordinate !== "program") return position;
    const details = this.hls.latestLevelDetails;
    if (!details) throw new Error("watch_live_position_unavailable");
    const ranges = programRanges(details.fragments);
    const range = ranges.findLast((range, index) => {
      if (range.fragment.gap || range.mappedEnd <= range.start) return false;
      const end = range.programEnd;
      const next = ranges[index + 1];
      return range.program <= position && (position < end ||
        position === end && range.mappedEnd === range.end && (!next || next.start > range.end));
    });
    if (!range) throw new Error("watch_live_position_unavailable");
    return range.start + (position - range.program);
  }
}
