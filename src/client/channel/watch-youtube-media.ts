import { abortable, anySignal } from "../lib/abort-signal";
import { EmbedMedia } from "./watch-embed-media";
import { waitForWatchMedia, type WatchMediaEvent, type WatchMediaPatch, type WatchMediaState } from "./watch-media";
import { youtubeEmbedURL, youtubeVideoId } from "./watch-youtube-source";

interface YouTubePlayer {
  getVideoUrl(): string;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  getPlaybackRate(): number;
  getAvailablePlaybackRates(): number[];
  playVideo(): void;
  pauseVideo(): void;
  seekTo(position: number, allowSeekAhead: boolean): void;
  setPlaybackRate(rate: number): void;
  destroy(): void;
}
type PlayerEvent = { target: YouTubePlayer; data: number };
type YouTubeWindow = Window & {
  YT?: { Player: new (frame: HTMLIFrameElement, options: { events: Record<string, (event: PlayerEvent) => void> }) => YouTubePlayer };
  onYouTubeIframeAPIReady?: () => void;
};
const scope = () => window as YouTubeWindow;
let sdk: Promise<void> | undefined;

/** One document loads the platform SDK; individual watches never own this script. */
function loadYouTube(): Promise<void> {
  if (scope().YT?.Player) return Promise.resolve();
  if (sdk) return sdk;
  const loading = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script"), previous = scope().onYouTubeIframeAPIReady;
    const finish = (error?: Error) => {
      if (scope().onYouTubeIframeAPIReady === ready) scope().onYouTubeIframeAPIReady = previous;
      script.onerror = null;
      if (error) { script.remove(); reject(error); } else resolve();
    };
    const ready = () => { previous?.(); finish(); };
    scope().onYouTubeIframeAPIReady = ready;
    script.src = "https://www.youtube.com/iframe_api";
    script.onerror = () => finish(new Error("watch_media_unavailable"));
    document.head.append(script);
  });
  sdk = loading;
  void loading.catch(() => { if (sdk === loading) sdk = undefined; });
  return loading;
}

/** The official iframe owns decoding, access checks, controls and personal volume. */
export class YouTubeMedia extends EmbedMedia {
  private readonly sdk: Promise<void>;
  private player?: YouTubePlayer;
  private failure?: Error;
  private apiReady = false;
  private paused = true;
  private played = false;

  constructor(private readonly id: string, private readonly startSeconds?: number, suspendWhenHidden = false) {
    super(suspendWhenHidden);
    this.sdk = loadYouTube();
    void this.sdk.catch(() => {});
  }
  get sourceURL(): string { return youtubeEmbedURL(this.id); }
  ready(signal: AbortSignal): Promise<void> {
    return waitForWatchMedia(this, anySignal([signal, this.lifetime.signal]), this.sdk);
  }
  playbackRates(): readonly number[] { return this.apiReady ? this.player!.getAvailablePlaybackRates() : [1]; }

  protected playing(): boolean { return this.apiReady && this.played && !this.paused; }
  protected pause(): void { this.player!.pauseVideo(); }

  protected fail(error: Error): void {
    if (this.lifetime.signal.aborted || this.failure) return;
    this.failure = error;
    this.emit("error");
  }

  protected async mount(): Promise<void> {
    await abortable(this.sdk, this.lifetime.signal);
    this.lifetime.signal.throwIfAborted();
    const frame = document.createElement("iframe");
    const url = new URL(youtubeEmbedURL(this.id));
    url.search = new URLSearchParams({ enablejsapi: "1", origin: location.origin, playsinline: "1", autoplay: "0", controls: "1" }).toString();
    if (this.startSeconds !== undefined) url.searchParams.set("start", String(this.startSeconds));
    frame.src = url.href; frame.title = "YouTube";
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    frame.allowFullscreen = true;
    this.element.append(frame);
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        this.lifetime.signal.removeEventListener("abort", cancel);
        error ? reject(error) : resolve();
      };
      const cancel = () => finish(this.lifetime.signal.reason);
      this.lifetime.signal.addEventListener("abort", cancel, { once: true });
      this.player = new (scope().YT!.Player)(frame, { events: {
        onReady: () => {
          if (this.lifetime.signal.aborted) return;
          if (youtubeVideoId(this.player!.getVideoUrl()) !== this.id) { finish(new Error("watch_source_changed")); return; }
          this.apiReady = true; finish(); this.emit("loadedmetadata");
        },
        onStateChange: ({ data }) => {
          if (this.lifetime.signal.aborted) return;
          if (data === 1) {
            this.paused = false; this.played = true; this.emit("playing");
            this.pauseIfHidden();
          }
          else if (data === 2) { this.paused = true; this.emit("pause"); }
          else if (data === 3) this.emit("waiting");
          else if (data === 0) { this.paused = true; this.emit("ended"); }
        },
        onPlaybackRateChange: () => this.emit("ratechange"),
        onAutoplayBlocked: () => { this.emit("blocked"); },
        onError: ({ data }) => {
          const code = data === 101 || data === 150 || data === 100 ? "watch_media_unavailable"
            : data === 2 ? "invalid_watch_url" : data === 5 ? "watch_media_unsupported" : "watch_media_failed";
          const error = new Error(code);
          finish(error);
          this.fail(error);
        },
      } });
    });
  }

  async read(): Promise<WatchMediaState> {
    this.lifetime.signal.throwIfAborted();
    if (this.failure) throw this.failure;
    if (!this.apiReady) return { position: 0, paused: true, rate: 1, duration: null, readyState: 0, buffered: null, ended: false };
    const p = this.player!, state = p.getPlayerState(), duration = p.getDuration();
    if (youtubeVideoId(p.getVideoUrl()) !== this.id) throw new Error("watch_source_changed");
    const readyState = !this.played || state === 3 ? 1 : state === 1 ? 3 : 2;
    return { position: p.getCurrentTime(), paused: state === 3 ? this.paused : state !== 1,
      rate: p.getPlaybackRate(), duration: duration > 0 ? duration : null,
      readyState, buffered: null, ended: state === 0 };
  }

  async patch(value: WatchMediaPatch): Promise<void> {
    if (!Object.keys(value).length) return;
    this.lifetime.signal.throwIfAborted();
    if (this.failure) throw this.failure;
    if (!this.visible || !this.mounted) return;
    await abortable(this.mounted, this.lifetime.signal);
    const p = this.player!;
    if (value.rate !== undefined && !this.playbackRates().includes(value.rate)) throw new Error("watch_media_unsupported");
    // Issue the final pause after seekTo, which can itself start a non-paused player.
    if (value.rate !== undefined) p.setPlaybackRate(value.rate);
    if (value.position !== undefined) p.seekTo(value.position, true);
    if (value.paused === true) p.pauseVideo();
    else if (value.paused === false && this.playbackAvailable()) p.playVideo();
    // The API returns void: dispatch is not confirmation. WatchPlayer reads real state
    // and SDK events report playback, rate changes, autoplay denial and failure.
    this.lifetime.signal.throwIfAborted();
    if (this.failure) throw this.failure;
  }

  /** The SDK can still report while its player is destroyed. */
  protected override emit(event: WatchMediaEvent): void { if (!this.lifetime.signal.aborted) super.emit(event); }
  close(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort(); this.player?.destroy(); this.element.remove();
    super.emit("closed"); this.listeners.clear();
  }
}
