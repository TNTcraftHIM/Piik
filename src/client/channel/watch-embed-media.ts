import { abortable, anySignal } from "../lib/abort-signal";
import type { WatchMedia, WatchMediaEvent, WatchMediaPatch, WatchMediaState } from "./watch-media";

/**
 * A site's own player on a stage: the element the stage takes, and when that player may play.
 * Each site keeps its frame, commands, state and failures, because their contracts differ.
 */
export abstract class EmbedMedia implements WatchMedia {
  protected readonly element = document.createElement("div");
  protected readonly lifetime = new AbortController();
  protected readonly listeners = new Set<(event: WatchMediaEvent) => void>();
  protected mounted?: Promise<void>;
  protected visible = false;
  private automatic = true;
  private presented!: () => void;
  private readonly presentationReady = new Promise<void>(resolve => { this.presented = resolve; });
  readonly seekTolerance = 2;
  readonly seekEvents = false;
  readonly presentation = { kind: "embed" as const, element: this.element, mounted: () => this.presented(),
    setVisible: (visible: boolean, automatic = true) => {
      if (this.lifetime.signal.aborted) return;
      const wasAvailable = this.playbackAvailable();
      this.visible = visible; this.automatic = automatic;
      if (visible && !this.mounted && this.element.isConnected) {
        this.mounted = this.mount();
        void this.mounted.catch(error => this.fail(error instanceof Error ? error : new Error("watch_media_failed")));
      }
      if (!visible) this.pauseIfHidden();
      if (!wasAvailable && this.playbackAvailable()) this.emit("visibility-resumed");
    },
  };

  /** A viewer's player stops with its stage. The sharer's plays on, because the room follows it. */
  constructor(private readonly suspendWhenHidden: boolean) { this.element.className = "c3-watch-embed"; }

  waitForPresentation(signal: AbortSignal): Promise<void> {
    return abortable(this.presentationReady, anySignal([signal, this.lifetime.signal]));
  }
  playbackAvailable(): boolean { return this.visible && this.automatic; }
  protected pauseIfHidden(): void { if (this.suspendWhenHidden && !this.visible && this.playing()) this.pause(); }
  listen(changed: (event: WatchMediaEvent) => void): () => void { this.listeners.add(changed); return () => this.listeners.delete(changed); }
  protected emit(event: WatchMediaEvent): void { for (const changed of this.listeners) changed(event); }

  protected abstract mount(): Promise<void>;
  protected abstract playing(): boolean;
  protected abstract pause(): void;
  protected abstract fail(error: Error): void;
  abstract ready(signal: AbortSignal): Promise<void>;
  abstract read(): Promise<WatchMediaState>;
  abstract patch(value: WatchMediaPatch): Promise<void>;
  abstract close(): void;
}
