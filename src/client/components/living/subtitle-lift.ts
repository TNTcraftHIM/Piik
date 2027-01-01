/** A browser's own subtitles: five percent of the picture's shorter side, with a fifth of that between the lines. */
const SUBTITLE_LINE_SHARE = 0.06;

/** Keeps subtitles above the controls until the returned call. A subtitle that names its own place stays there. */
export function liftSubtitles(video: HTMLVideoElement, controls: HTMLElement): () => void {
  const tracks = new Set<TextTrack>();
  const lifted = new Map<VTTCue, number>();
  const lift = () => {
    const active = new Set<VTTCue>();
    for (const track of tracks) {
      for (const cue of track.activeCues ?? []) {
        if (cue instanceof VTTCue) active.add(cue);
      }
    }
    for (const [cue, line] of lifted) {
      if (active.has(cue) && cue.line === line) continue;
      lifted.delete(cue);
      if (cue.line === line) cue.line = "auto";
    }
    if (!active.size) return;
    const picture = video.getBoundingClientRect();
    const height = SUBTITLE_LINE_SHARE * Math.min(picture.width, picture.height);
    if (!height) return;
    const covered = Math.ceil((picture.bottom - controls.getBoundingClientRect().top) / height);
    for (const cue of active) {
      if (cue.line !== "auto" && !lifted.has(cue)) continue;
      const line = -covered - cue.text.split("\n").length;
      if (cue.line !== line) cue.line = line;
      lifted.set(cue, line);
    }
  };
  const detach = () => {
    for (const track of tracks) track.removeEventListener("cuechange", lift);
    tracks.clear();
  };
  const follow = () => {
    detach();
    for (const track of video.textTracks) {
      if (track.mode !== "showing") continue;
      tracks.add(track);
      track.addEventListener("cuechange", lift);
    }
    lift();
  };
  const events = ["addtrack", "removetrack", "change"];
  for (const event of events) video.textTracks.addEventListener(event, follow);
  follow();
  return () => {
    for (const event of events) video.textTracks.removeEventListener(event, follow);
    detach();
    lift();
  };
}
