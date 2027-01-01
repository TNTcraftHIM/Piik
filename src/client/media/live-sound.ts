import { debugEvent } from "../lib/debug";
import { observeScreenAudio, setPictureAudio } from "./screen-audio";
import { liveAudioTrack } from "./viewer-playback";

/** Sound that breaks again within this time is not coming back by itself. */
const RESTART_MS = 10_000;
/** An output that cannot play says so well within this time. A page asks at most once in it, as every key asks. */
const CHECK_MS = 1_000;
/** Sample the playing tracks while a channel supplies receiver statistics. */
const LISTEN_MS = 3_000;
/** Half a second of sound in 20 ms packets: enough to have reached the output. */
const HEARD_PACKETS = 25;
/** An element plays no sound before its first picture. */
const HAVE_CURRENT_DATA = 2;

/** Inbound counters for one receiver report. A track can change sources. */
export type SoundCount = Pick<RTCInboundRtpStreamStats, "id" | "ssrc"> & { pc: RTCPeerConnection; arrived: number; taken: number };
export type SoundCounts = ReadonlyMap<string, SoundCount | undefined>;
type ReadCounts = (tracks: ReadonlySet<string>) => Promise<SoundCounts | undefined>;
type Sound = readonly [element: HTMLMediaElement, track: MediaStreamTrack];

// Chromium plays all received streams of a page through one sound output. When it breaks, one element reports an
// error and the others fall silent without one. An element that starts while another still holds the broken output
// joins it, so the sound returns only after all of them give it up in one step.
const players = new Map<HTMLMediaElement, () => void>();
/** Elements that started again with their sound since the person last asked. */
const restarted = new Set<HTMLMediaElement>();
const changes = new EventTarget();
let lost = false, broke = -Infinity, failed = false;
/** The manual retry interval expires independently of track or player changes. */
let openedAt = -Infinity;
const opening = () => performance.now() - openedAt < CHECK_MS;
/** Whether the page has already opened the output again by itself since it last heard a sound. */
let reopened = false;
let listener: { read: ReadCounts } | undefined;
let sampling: number | undefined;
let last: { sounds: Sound[]; counts?: SoundCounts } | undefined;
let look: ReturnType<typeof setTimeout> | undefined, pace = LISTEN_MS, generation = 0;

const holdsOutput = (element: HTMLMediaElement) => !!liveAudioTrack(element.srcObject as MediaStream);
const playing = (): Sound[] => [...players.keys()].flatMap(element =>
  element.paused || element.error || element.readyState < HAVE_CURRENT_DATA ? []
    : (element.srcObject as MediaStream | null)?.getAudioTracks().filter(track => track.readyState === "live").map(track => [element, track] as const) ?? []);
const same = (sounds: Sound[], others: Sound[]) =>
  sounds.length === others.length && sounds.every(([element, track], i) => element === others[i][0] && track === others[i][1]);

function setLost(value: boolean): void {
  if (lost === value) return;
  lost = value;
  changes.dispatchEvent(new Event("change"));
}

/** Discard the baseline whenever the output or its owner changes. */
function measure(every: number): void {
  generation++; last = undefined; pace = every;
  clearTimeout(look);
  if (!players.size || sampling !== undefined) return;
  if (listener) look = setTimeout(follow, 0);
  else if (openedAt !== -Infinity) {
    // An isolated player has only element errors to check after a manual retry.
    look = setTimeout(() => {
      openedAt = -Infinity;
      if (!failed) setLost(false);
    }, CHECK_MS);
  }
}

/** A stopped jitter buffer can accompany a shared output failure even without a player error. */
async function follow(): Promise<void> {
  const own = generation, from = last, sounds = playing();
  sampling = own;
  const counts = sounds.length ? await listener?.read(new Set(sounds.map(([, track]) => track.id))).catch(() => undefined) : undefined;
  if (sampling !== own) return;
  sampling = undefined;
  // A burst of errors invalidates this reading, but needs just one new baseline.
  if (own !== generation) { look = setTimeout(follow, 0); return; }
  last = { sounds, counts };
  // A sound that came, went or changed its track meanwhile leaves nothing to compare.
  const steady = from && same(from.sounds, sounds) && same(sounds, playing());
  if (steady) pace = LISTEN_MS;
  look = setTimeout(follow, pace);
  if (!steady) return;
  const first = openedAt !== -Infinity;
  openedAt = -Infinity;
  const known = sounds.map(([, { id }]) => {
    const before = from.counts?.get(id), now = counts?.get(id);
    if (!before || !now || before.pc !== now.pc || before.id !== now.id || before.ssrc !== now.ssrc
      || now.arrived < before.arrived || now.taken < before.taken) return;
    return { arrived: now.arrived - before.arrived, taken: now.taken - before.taken };
  });
  // One advancing buffer rules out a page-wide stall. Detecting a stall requires every track.
  if (known.some(count => count && count.taken > 0)) {
    reopened = false;
    // An element that broke twice goes on without its sound, which only the person brings back.
    if ([...players.keys()].every(element => holdsOutput(element) && !element.error)) setLost(false);
  } else if (known.every(count => count) && known.some(count => count && count.arrived >= HEARD_PACKETS)) {
    if (!reopened) {
      debugEvent("channel", "live-sound-silent");
      reopen();
    }
    // A sound service that has to start first takes longer than an output that fails.
    else if (!first) setLost(true);
  } else if (first && !failed) setLost(false);
}

/** Takes the sound off every element and gives it back in one step, which opens another output. */
function reopen(): void {
  if (opening()) return;
  openedAt = performance.now();
  failed = false; reopened = true; restarted.clear();
  // The first element to return hears of a failure and stops. A voice has no picture to interrupt, and an element
  // that already has an error reports no other.
  const late = (element: HTMLMediaElement) => (element.error ? 2 : 0) + (element.tagName === "AUDIO" ? 0 : 1);
  const elements = [...players.keys()].sort((a, b) => late(a) - late(b));
  const sounds = elements.flatMap(({ srcObject }) => {
    const stream = srcObject as MediaStream | null;
    return stream?.getAudioTracks().map(track => ({ stream, track })) ?? [];
  });
  for (const { stream, track } of sounds) stream.removeTrack(track);
  for (const { stream, track } of sounds) stream.addTrack(track);
  for (const element of elements) players.get(element)?.();
  measure(CHECK_MS);
}

/** The sound of the received streams this page plays. */
export const liveSound = {
  /** Recovery needs attention from the listener. */
  get lost() { return lost; },
  subscribe(listener: () => void) {
    changes.addEventListener("change", listener);
    return () => changes.removeEventListener("change", listener);
  },
  /** Adds an element before it plays sound. `start` plays it with its sound when the person asks for the sound again. */
  join(element: HTMLMediaElement, start: () => void): () => void {
    liveSound.arrived();
    const first = !players.size;
    players.set(element, start);
    if (first) measure(LISTEN_MS);
    return () => {
      if (players.get(element) !== start) return;
      players.delete(element); restarted.delete(element);
      if (players.size) return;
      clearTimeout(look);
      sampling = undefined; last = undefined;
      generation++; broke = openedAt = -Infinity; reopened = failed = false;
      setLost(false);
    };
  },
  /** A sound that was not here before opens another output, unless an element still holds the broken one. */
  arrived(): void {
    if (lost && ![...players.keys()].some(holdsOutput)) liveSound.retry();
  },
  /** Takes the error of an element that plays sound. Returns whether the element starts again with its sound. */
  broken(element: HTMLMediaElement): boolean {
    const owner = players.get(element);
    if (!owner) return false;
    const again = opening() || performance.now() - broke < RESTART_MS;
    const shared = [...players.keys()].some(other => other !== element && holdsOutput(other));
    broke = performance.now(); failed = true;
    debugEvent("channel", "live-sound-broken", { mediaErrorCode: element.error?.code, shared, again });
    if (again) setLost(true);
    if (players.get(element) !== owner) return false;
    measure(CHECK_MS);
    // It joins the output the others hold. In a browser that shares none its error returns, and it goes on without its sound.
    const returns = shared ? !restarted.has(element) : !again;
    if (returns) restarted.add(element);
    return returns;
  },
  /** Opens the output again for a person who asked. */
  retry(): void { if (lost) reopen(); },
  /** Lets the page look whether its sound is heard. */
  listen(readCounts: ReadCounts): () => void {
    const owner = listener = { read: readCounts };
    sampling = undefined;
    if (players.size) measure(pace);
    return () => {
      if (listener !== owner) return;
      listener = undefined;
      sampling = undefined;
      last = undefined;
      clearTimeout(look);
    };
  },
};

/** Keeps a received stream playing when its sound breaks. `load` plays a stream in the element. */
export function keepPlaying(element: HTMLMediaElement, source: MediaStream, load: (stream: MediaStream) => void) {
  let failed: MediaStreamTrack[] = [], addSound = () => {}, leave: (() => void) | undefined;
  const start = () => {
    if (source.getVideoTracks().length) { failed = []; addSound(); }
    else if (element.error) load(source);
  };
  // The same picture can receive a sound track later, or a different one after a route change.
  const stop = observeScreenAudio(source, tracks => {
    failed = failed.filter(track => tracks.includes(track));
    if (!tracks.length) { leave?.(); leave = undefined; }
    else if (!leave) leave = liveSound.join(element, start);
    else if (tracks.some(track => !failed.includes(track))) liveSound.arrived();
    addSound();
  });
  return {
    /** A picture starts again first. Chromium says nothing of sound that cannot play before the first picture. */
    broken(): void {
      if (players.get(element) !== start) return;
      const returns = liveSound.broken(element);
      if (players.get(element) !== start) return;
      if (!source.getVideoTracks().length) { if (returns) load(source); return; }
      failed = returns ? [] : source.getAudioTracks();
      const picture = new MediaStream(source.getVideoTracks());
      addSound = () => {
        if (element.srcObject === picture && element.readyState) setPictureAudio(picture, source.getAudioTracks().filter(track => track.readyState === "live" && !failed.includes(track)));
      };
      load(picture);
      addSound();
    },
    /** The element knows its picture, so its sound can join. */
    ready(): void { addSound(); },
    leave(): void { stop(); leave?.(); },
  };
}
