// addTrack/removeTrack made by the page do not fire the receiver's native
// track events. Notify playback once, after the borrowed tracks are in place.
const changed = "piik-screen-audio";

export function observeScreenAudio(stream: MediaStream, update: (tracks: MediaStreamTrack[]) => void): () => void {
  let tracks: MediaStreamTrack[] = [];
  const unwatch = () => tracks.forEach(track => track.removeEventListener("ended", sync));
  const sync = () => {
    unwatch();
    tracks = stream.getAudioTracks().filter(track => track.readyState === "live");
    tracks.forEach(track => track.addEventListener("ended", sync));
    update(tracks);
  };
  const events = ["addtrack", "removetrack", changed];
  events.forEach(event => stream.addEventListener(event, sync));
  sync();
  return () => {
    events.forEach(event => stream.removeEventListener(event, sync));
    unwatch();
  };
}

export function setPictureAudio(stream: MediaStream, tracks: MediaStreamTrack[]): void {
  const current = stream.getAudioTracks();
  const removed = current.filter(track => !tracks.includes(track));
  const added = tracks.filter(track => !current.includes(track));
  if (!removed.length && !added.length) return;
  for (const track of removed) stream.removeTrack(track);
  for (const track of added) stream.addTrack(track);
  stream.dispatchEvent(new Event(changed));
}

// Only mounted foreground players can keep a withdrawn picture's sound.
const players = new WeakMap<MediaStream, { count: number; finish?: () => void }>();

export function observeScreenPlayback(stream: MediaStream, update: (tracks: MediaStreamTrack[]) => void): () => void {
  const player = players.get(stream) ?? { count: 0 };
  players.set(stream, player);
  player.count++;
  const stop = observeScreenAudio(stream, update);
  return () => {
    stop();
    if (--player.count === 0) {
      players.delete(stream);
      player.finish?.();
    }
  };
}

export function holdPictureAudio(source: MediaStream, picture: MediaStream, released: () => void): (() => void) | undefined {
  const player = players.get(picture);
  const borrowed = picture.getAudioTracks();
  if (!player || !borrowed.length || player.finish) return;
  const finish = () => {
    if (player.finish !== finish) return;
    stop();
    delete player.finish;
    released();
    setPictureAudio(picture, []);
  };
  // Keep only these tracks. A new source belongs to the returning player.
  let current = true;
  const stop = observeScreenAudio(source, tracks => {
    current = tracks.length === borrowed.length && borrowed.every(track => tracks.includes(track));
    if (!current) finish();
  });
  if (!current) { stop(); return; }
  player.finish = finish;
  return finish;
}
