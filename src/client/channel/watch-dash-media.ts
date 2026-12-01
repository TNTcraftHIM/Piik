import type shaka from "shaka-player";
import { attachWatchDashReader } from "./watch-dash-loader";
import { watchReaderFailures, type WatchByteReader, type WatchReadDeadline } from "./watch-resource";

function dashFailure(error: unknown, fromReader: boolean): Error {
  // Never expose Shaka's data array, which can contain resource URLs or platform diagnostics.
  if (error instanceof Error && (fromReader ? watchReaderFailures.has(error.message)
    : /^watch_(?:media_(?:unsupported|encryption_unsupported|failed)|invalid_manifest|live_timeline_unsupported)$/.test(error.message))) return error;
  // The reader bridge's passing outcomes once retryParameters are spent: Shaka's NETWORK (1) TIMEOUT (1003),
  // or BAD_HTTP_STATUS (1001) 503 whose response text is the reader code. Shaka's data array stays here.
  const { category, code, data } = (error ?? {}) as { category?: number; code?: number; data?: unknown[] };
  if (fromReader && category === 1 && code === 1003) return new Error("watch_media_timeout");
  if (fromReader && category === 1 && code === 1001 && typeof data?.[2] === "string" && watchReaderFailures.has(data[2])) return new Error(data[2]);
  switch (category) {
    case 4: return new Error("watch_invalid_manifest");
    case 6: return new Error("watch_media_encryption_unsupported");
    case 3: return new Error("watch_media_decode_failed");
    case 1: return new Error("watch_media_unavailable");
    default: return new Error("watch_media_failed");
  }
}

/** Inspect the parsed presentation before Shaka resolves linked periods or initializes DRM. */
export function requireClearStaticManifest(mpd: shaka.extern.xml.Node): void {
  if (mpd.tagName !== "MPD") throw new Error("watch_invalid_manifest");
  if ((mpd.attributes.type ?? "static") !== "static")
    throw new Error("watch_live_timeline_unsupported");
  const visit = (node: shaka.extern.xml.Node) => {
    const localName = node.tagName.slice(node.tagName.indexOf(":") + 1);
    if (localName === "ContentProtection")
      throw new Error("watch_media_encryption_unsupported");
    for (const child of node.children) if (typeof child !== "string") visit(child);
  };
  visit(mpd);
}

/** Shaka owns DASH/MSE. HTMLVideoMedia retains the element, controls and retirement. */
export class WatchDashMedia {
  private player?: shaka.Player;
  private bridge?: ReturnType<typeof attachWatchDashReader>;
  private closed = false;
  constructor(
    private video: HTMLVideoElement,
    private source: string | { resourceId: string; read: WatchByteReader; deadline: WatchReadDeadline },
    private signal: AbortSignal,
    private failed: (error: Error) => void,
  ) {}
  async open(): Promise<void> {
    try {
      const library = (await import("shaka-player")).default;
      this.signal.throwIfAborted();
      if (this.closed) throw new DOMException("Cancelled", "AbortError");
      if (!library.Player.isBrowserSupported())
        throw new Error("watch_media_unsupported");
      const player = (this.player = new library.Player());
      let url: string;
      if (typeof this.source === "string") {
        player.configure({ manifest: {
          dash: { manifestPreprocessorTXml: requireClearStaticManifest },
          raiseFatalErrorOnManifestUpdateRequestFailure: true,
        } });
        // Shaka imports these XML fragments after preprocessing the MPD.
        const { LINKED_MPD, XLINK } = library.net.NetworkingEngine.AdvancedRequestType;
        player.getNetworkingEngine()!.registerRequestFilter((_type, _request, context) => {
          if (context?.type === LINKED_MPD || context?.type === XLINK)
            throw new Error("watch_invalid_manifest");
        });
        url = this.source;
      } else {
        this.bridge = attachWatchDashReader(library, player, this.source.read, this.source.deadline, this.signal);
        url = this.bridge.url(this.source.resourceId);
      }
      player.addEventListener("error", (event) => {
        if (!this.signal.aborted && !this.closed)
          this.failed(dashFailure((event as unknown as { detail: unknown }).detail, !!this.bridge));
      });
      await player.attach(this.video);
      this.signal.throwIfAborted();
      await player.load(
        url,
        undefined,
        "application/dash+xml",
      );
    } catch (error) {
      if (this.signal.aborted || this.closed)
        throw new DOMException("Cancelled", "AbortError");
      throw dashFailure(error, !!this.bridge);
    }
  }
  audioAvailable(): boolean | undefined {
    const track = this.player?.getVariantTracks().find(track => track.active);
    return track ? track.audioId !== null || !!track.audioCodec : undefined;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.bridge?.close();
    void this.player?.destroy().catch(() => {});
  }
}
