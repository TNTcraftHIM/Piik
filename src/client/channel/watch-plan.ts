import type { NativePageMpdCatalog, NativePageMpdSelection } from "../native/wire";
import type { WatchActivity, WatchFormat, WatchMode } from "./protocol";
import { canWatchInBrowser } from "./watch-embed-source";
import type { WatchMediaSources } from "./watch-page-media";
import type { WatchPlayer } from "./watch-playback";

/**
 * The order in which a shared video reaches people is one fact with one owner. A person gives an
 * address and presses one button; which resource, which tracks and which route are the software's
 * to try in this order, and a way that fails gives its place to the next.
 */

/** One thing the sharer's webpage can offer for a chosen video. */
export type WatchOffer =
  /** Bytes read by the sharer's App, with the site's own address beside them when viewers can open it. */
  | { kind: "forward"; id: string }
  /** The site's address alone, played by each person's browser. */
  | { kind: "direct"; id: string }
  /** A picture track and a sound track the page loaded as separate files. */
  | { kind: "indexed"; videoId: string; audioId?: string }
  /** A manifest; its tracks are chosen once it has been read. */
  | { kind: "mpd"; choiceId: string }
  /** Nothing could be taken out of the page: each person plays it in their own App. */
  | { kind: "website" };

/**
 * Use Native's player URL first when it is readable. For a blob player the remaining frame resources
 * carry observation order only. Try each resource's playback methods together.
 */
export function watchOffers(sources: Pick<WatchMediaSources, "choices" | "indexed" | "mpd">, pageURL: string | null): WatchOffer[] {
  const ranked: { order: number; offer: WatchOffer }[] = [];
  for (const choice of sources.choices) {
    ranked.push({ order: choice.order, offer: { kind: "forward", id: choice.id } },
      { order: choice.order, offer: { kind: "direct", id: choice.id } });
  }
  for (const { candidate } of sources.mpd) {
    ranked.push({ order: candidate.order, offer: { kind: "mpd", choiceId: candidate.id } });
  }
  const tracks = defaultIndexedTracks(sources.indexed);
  if (tracks) {
    const video = sources.indexed.find(choice => choice.candidate.id === tracks.videoId)!;
    ranked.push({ order: video.candidate.order, offer: { kind: "indexed", ...tracks } });
  }
  const offers = ranked.sort((a, b) => a.order - b.order).map(value => value.offer);
  if (pageURL) offers.push({ kind: "website" });
  return offers;
}

/**
 * The part of the longer length by which two lengths must differ to be evidently two videos. It is
 * wide on purpose, so that it rests on no measurement of ours: readings of one video through a
 * container, a playlist and a site's player differ by rounding or by a stitched break, and an
 * advertisement is a small part of a film's length.
 */
const OTHER_VIDEO_PART = 0.1;

/**
 * Refuses a resource that is evidently not the chosen video: both lengths are known and they
 * differ. It establishes no identity. Two resources of one length both pass, and an unknown
 * length checks nothing. What ties a resource to a video stays the page's own player address
 * where Native can read it, and a choice made by hand.
 */
export function evidentlyAnotherVideo(chosen: number | null | undefined, taken: number | null | undefined): boolean {
  return chosen != null && taken != null && Math.abs(chosen - taken) > OTHER_VIDEO_PART * Math.max(chosen, taken);
}

const picture = (track: { width?: number | null; height?: number | null }) => (track.width ?? 0) * (track.height ?? 0);

/** The largest picture the page loaded, and the sound it loaded with it. */
export function defaultIndexedTracks(indexed: WatchMediaSources["indexed"]): { videoId: string; audioId?: string } | undefined {
  const read = indexed.flatMap(choice => choice.inspection ? [choice.inspection] : []);
  const video = read.filter(track => track.metadata.kind === "video")
    .reduce<typeof read[number] | undefined>((best, track) => !best || picture(track.metadata) > picture(best.metadata) ? track : best, undefined);
  if (!video) return;
  const audio = read.find(track => track.metadata.kind === "audio");
  return { videoId: video.candidate.id, ...(audio ? { audioId: audio.candidate.id } : {}) };
}

/** A room of mixed devices decodes these in this order of likelihood. */
const CODEC_REACH = ["avc1", "avc3", "vp09", "vp9", "av01", "hvc1", "hev1"];
const reach = (codec: string) => { const index = CODEC_REACH.indexOf(codec.split(".")[0]); return index < 0 ? CODEC_REACH.length : index; };
/** Above this height the upload of one sharer rarely serves a room. */
const DEFAULT_PICTURE_HEIGHT = 1080;

/**
 * The largest picture this browser plays that is not above 1080 lines; among equal pictures the
 * codec more devices decode, then the richer one. The sound marked as the main one, else the first.
 */
export function defaultMpdTracks(catalog: NativePageMpdCatalog,
  plays: (mimeType: string, codec: string) => boolean = () => true): NativePageMpdSelection | undefined {
  const usable = catalog.tracks.filter(track => plays(track.mimeType, track.codec));
  const videos = usable.filter(track => track.kind === "video");
  const fitting = videos.filter(track => (track.height ?? 0) <= DEFAULT_PICTURE_HEIGHT);
  const video = (fitting.length ? fitting : videos).reduce<typeof videos[number] | undefined>((best, track) => {
    if (!best) return track;
    const size = picture(track) - picture(best);
    // With nothing under the limit, the smallest picture above it is the nearest.
    if (size) return (size > 0) === fitting.length > 0 ? track : best;
    const codec = reach(best.codec) - reach(track.codec);
    return codec > 0 || !codec && (track.bandwidth ?? 0) > (best.bandwidth ?? 0) ? track : best;
  }, undefined);
  if (!video) return;
  const sounds = usable.filter(track => track.kind === "audio");
  const audio = sounds.find(track => track.role === "main") ?? sounds[0];
  return { sourceId: catalog.sourceId, videoId: video.id, ...(audio ? { audioId: audio.id } : {}) };
}

/**
 * The routes this endpoint can take to a shared video without asking its person anything, first to
 * last: from the site, then from the sharer. Opening the page in one's own App asks for a window
 * and a choice on that page, so it is offered and never taken alone.
 */
export function watchRoutes(activity: Pick<WatchActivity, "source" | "byteSource">,
  receives: (format: WatchFormat) => boolean, current?: Pick<WatchPlayer, "presentation" | "mode">): WatchMode[] {
  const routes: WatchMode[] = [];
  if (canWatchInBrowser(activity.source, current)) routes.push("direct");
  if (activity.byteSource && receives(activity.byteSource.format)) routes.push("peer");
  return routes;
}
