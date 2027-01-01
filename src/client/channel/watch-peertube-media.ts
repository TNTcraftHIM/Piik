import { EmbedMedia } from "./watch-embed-media";
import { waitForWatchMedia, type WatchMediaState, type WatchMediaPatch } from "./watch-media";
import { peerTubeOrigin, publicPeerTubeURL } from "./watch-peertube-source";
import { WATCH_MEDIA_RESPONSE_MS } from "./watch-resource";

// One window for the public metadata lookup, then one for the remote iframe's API handshake from the moment the
// frame is attached. First user play has no deadline.
const PEERTUBE_STARTUP_MS = 20_000;

export class PeerTubeMedia extends EmbedMedia {
  private readonly frame = document.createElement("iframe");
  private readonly scope = crypto.randomUUID();
  private readonly pending = new Map<number, (value: unknown, error?: Error) => void>();
  private nextId = 0;
  private readonly readyQueryId = ++this.nextId;
  private apiReady = false;
  private closed = false;
  private duration: number | null = null;
  private position = 0;
  private state = "unstarted";
  private played = false;
  private rates = [1];
  private rate = 1;
  private setupTimer?: number;
  sourceURL = "";

  constructor(private id: string, suspendWhenHidden = false) { super(suspendWhenHidden); }

  protected async mount() {
    this.setupTimer = window.setTimeout(() => this.fail(), PEERTUBE_STARTUP_MS);
    const url = await publicPeerTubeURL(this.id, this.lifetime.signal);
    this.lifetime.signal.throwIfAborted();
    this.sourceURL = url;
    this.frame.title = "PeerTube";
    this.frame.allow = "autoplay; fullscreen; picture-in-picture";
    this.frame.setAttribute("credentialless", "");
    this.frame.referrerPolicy = "no-referrer";
    this.frame.src = this.sourceURL + "?api=1&p2p=0&scope=" + this.scope;
    window.addEventListener("message", this.receive, { signal: this.lifetime.signal });
    clearTimeout(this.setupTimer);
    this.setupTimer = window.setTimeout(() => this.fail(), PEERTUBE_STARTUP_MS);
    this.element.append(this.frame);
  }
  private send(method: string, params?: unknown, id?: number) {
    this.frame.contentWindow?.postMessage(JSON.stringify({ method: this.scope + "::" + method, params, id }), peerTubeOrigin);
  }
  private call(method: string, params?: unknown): Promise<unknown> {
    this.lifetime.signal.throwIfAborted();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const finish = (value: unknown, error?: Error) => {
        clearTimeout(timer); this.pending.delete(id);
        if (error) reject(error); else resolve(value);
      };
      const timer = window.setTimeout(() => finish(undefined, new Error("watch_media_failed")), WATCH_MEDIA_RESPONSE_MS);
      this.pending.set(id, finish); this.send(method, params, id);
    });
  }
  private receive = (event: MessageEvent) => {
    if (event.origin !== peerTubeOrigin || event.source !== this.frame.contentWindow || typeof event.data !== "string") return;
    let packet;
    try { packet = JSON.parse(event.data); } catch { return; }
    if (!packet || typeof packet !== "object") return;
    if (!packet.method && packet.id === this.readyQueryId) {
      if (!packet.error && packet.result === true) this.onReady();
      return;
    }
    if (!packet.method) { this.pending.get(packet.id)?.(packet.result, packet.error ? new Error("watch_media_failed") : undefined); return; }
    if (typeof packet.method !== "string" || !packet.method.startsWith(this.scope + "::")) return;
    const method = packet.method.slice(this.scope.length + 2), value = packet.params;
    if (method === "__ready" && value?.type === "publish-request") {
      this.send("__ready", { type: "publish-reply", publish: [] });
      // The startup timer covers both the ready event and its query fallback.
      if (!this.apiReady) this.send("isReady", undefined, this.readyQueryId);
    } else if (method === "ready" && value === true) this.onReady();
    else if (method === "playbackStatusUpdate" && Number.isFinite(value?.position)) {
      const duration = typeof value.duration === "string" && value.duration.trim() ? Number(value.duration) : value.duration;
      if (Number.isFinite(duration) && duration >= 0) this.duration = duration;
      const previous = this.position; this.position = value.position;
      this.setState(value.playbackState);
      if (!this.played && this.state === "playing" && this.position > previous) { this.played = true; this.emit("loadeddata"); }
    } else if (method === "playbackStatusChange" && ["playing","paused","ended"].includes(value)) {
      this.setState(value); this.emit(value === "paused" ? "pause" : value);
    }
  };
  private setState(state: string) {
    if (state === this.state) return;
    this.state = state;
    this.pauseIfHidden();
  }
  protected playing() { return this.apiReady && this.state === "playing"; }
  protected pause() { void this.call("pause").catch(() => this.fail()); }
  private onReady() {
    if (this.lifetime.signal.aborted || this.apiReady) return;
    this.apiReady = true; clearTimeout(this.setupTimer);
    void this.call("getPlaybackRates").then(rates => {
      if (this.lifetime.signal.aborted) return;
      if (Array.isArray(rates)) this.rates = rates.filter(rate => Number.isFinite(rate) && rate > 0);
      this.emit("loadedmetadata");
    }).catch(() => this.fail());
  }
  protected fail() {
    if (this.lifetime.signal.aborted) return;
    this.retireTransport(new Error("watch_media_unavailable"));
    this.emit("error");
  }
  playbackRates() { return this.rates; }
  ready(signal: AbortSignal) { return waitForWatchMedia(this, signal); }
  async read(): Promise<WatchMediaState> {
    this.lifetime.signal.throwIfAborted();
    const [position, playing, rate] = this.apiReady
      ? await Promise.all([this.call("getCurrentTime"), this.call("isPlaying"), this.call("getPlaybackRate")]) : [0, false, 1];
    if (typeof position !== "number" || !Number.isFinite(position) || typeof playing !== "boolean" || typeof rate !== "number" || !Number.isFinite(rate))
      throw new Error("watch_media_failed");
    if (rate !== this.rate) { this.rate = rate; this.emit("ratechange"); }
    return { position, paused: !playing, rate, duration: this.duration, buffered: null,
      readyState: this.played ? playing ? 3 : 2 : this.apiReady ? 1 : 0, ended: this.state === "ended" };
  }
  async patch(value: WatchMediaPatch) {
    this.lifetime.signal.throwIfAborted();
    if (!this.visible || !this.apiReady) return;
    if (value.rate !== undefined) {
      if (!this.rates.includes(value.rate)) throw new Error("watch_media_unsupported");
      await this.call("setPlaybackRate", value.rate);
    }
    if (value.position !== undefined) await this.call("seek", value.position);
    if (value.paused === true) await this.call("pause");
    else if (value.paused === false && this.playbackAvailable()) await this.call("play");
  }
  private retireTransport(reason?: Error) {
    this.lifetime.abort(reason);
    clearTimeout(this.setupTimer);
    for (const finish of this.pending.values()) finish(undefined, this.lifetime.signal.reason);
    this.frame.remove();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.retireTransport();
    this.element.remove(); this.emit("closed"); this.listeners.clear();
  }
}
