import { canRetryRoomRequest, roomRequestTimeout } from "./channel-requests";
import type { ChannelMessage, ImageRendition } from "./protocol";

/** What a room's pictures ask of the session. */
export interface RoomPicturesPort {
  /** The message as the room's history holds it now. */
  message(seq: number): ChannelMessage | undefined;
  /** The page of history that ends with this message, whose pictures come with their bytes. The room's history no longer
      names a picture the writer did not send. */
  read(seq: number, signal: AbortSignal): Promise<readonly ChannelMessage[]>;
  changed(): void;
}

/** One message's pictures by file id. */
type Held = Readonly<Record<string, ImageRendition>>;
interface Entry {
  readonly messageId: string;
  readonly images: Held;
  readonly bytes: number;
  /** Whether the message is on screen or about to be. */
  near(): boolean;
  drop(): void;
}

// Enough for the screens around the one being read. The writer can always be asked again for the rest.
const maxHeldBytes = 16 * 1024 * 1024;

/** The picture bytes this page holds, over all the rooms it has visited. */
export class HeldPictures {
  /** The one least recently needed first. */
  private readonly entries = new Set<Entry>();
  private bytes = 0;

  add(entry: Entry): void {
    this.entries.add(entry);
    this.bytes += entry.bytes;
    this.trim();
  }

  /** Lets go of what is not near the screen until the rest fits. */
  trim(): void {
    for (const entry of this.entries) {
      if (this.bytes <= maxHeldBytes) return;
      if (!entry.near()) entry.drop();
    }
  }

  needed(entry: Entry): void { if (this.entries.delete(entry)) this.entries.add(entry); }

  delete(entry: Entry): void { if (this.entries.delete(entry)) this.bytes -= entry.bytes; }
}

/**
 * The bytes of a room's pictures on this page. The room's history says which pictures its messages have; this holds
 * those that arrived with a message or were read because one came on screen. They outlive the room's writer binding,
 * so its return reads no picture again, and end with the person's access or the room's history lineage.
 */
export class RoomPictures {
  private held = new Map<number, Entry>();
  private near = new Map<number, number>();
  private clearedThrough = 0;
  private closed = false;
  private reading?: AbortController;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly port: RoomPicturesPort, private readonly page: HeldPictures) {}

  get(seq: number): Held | undefined { return this.held.get(seq)?.images; }

  /** Keeps the bytes a message arrived with and returns the message as a row holds it: naming its pictures, or without
      them once they were cleared. */
  take(message: ChannelMessage): ChannelMessage {
    const { inlineImages } = message;
    if (!inlineImages || !Object.keys(inlineImages).length) { this.drop(message.seq); return message; }
    const { inlineImages: _images, ...remaining } = message;
    if (this.closed || message.seq <= this.clearedThrough) return remaining;
    const entry = this.held.get(message.seq);
    if (entry && entry.messageId !== message.id) this.drop(message.seq);
    if (!this.hold(message.seq, message.id, inlineImages)) return message;
    return { ...remaining, inlineImages: Object.fromEntries(Object.entries(inlineImages).map(([id, { data: _data, ...info }]) => [id, info])) };
  }

  /** Holds the pictures that came with their bytes; false when none did. */
  private hold(seq: number, messageId: string, pictures: NonNullable<ChannelMessage["inlineImages"]>): boolean {
    const images: Held = Object.fromEntries(Object.entries(pictures).flatMap(([id, { data, ...info }]) => data === undefined ? [] : [[id, { ...info, data }]]));
    const bytes = Object.values(images).reduce((sum, image) => sum + image.data.length, 0);
    if (!bytes) return false;
    this.drop(seq);
    const entry: Entry = { messageId, images, bytes, near: () => this.near.has(seq), drop: () => this.drop(seq) };
    this.held.set(seq, entry);
    this.page.add(entry);
    return true;
  }

  private drop(seq: number): void {
    const entry = this.held.get(seq);
    if (!entry) return;
    this.held.delete(seq);
    this.page.delete(entry);
  }

  /** The writer removed the pictures up to this message. */
  clear(throughSeq: number): void {
    this.clearedThrough = Math.max(this.clearedThrough, throughSeq);
    this.remove(seq => seq <= throughSeq);
  }

  remove(removed: (seq: number) => boolean): void {
    for (const seq of [...this.held.keys()]) if (removed(seq)) this.drop(seq);
  }

  /** The message's pictures are on screen or about to be. Returns the end of that. */
  watch(seq: number): () => void {
    this.near.set(seq, (this.near.get(seq) ?? 0) + 1);
    const entry = this.held.get(seq);
    if (entry) this.page.needed(entry);
    // Pictures that come on screen together are told of one by one. The newest of them goes first.
    queueMicrotask(() => this.load());
    return () => {
      const others = this.near.get(seq)! - 1;
      if (others) return void this.near.set(seq, others);
      this.near.delete(seq);
      this.page.trim();
    };
  }

  /** Whether a row names a picture this page does not hold. */
  private lacks(seq: number): boolean {
    const message = this.port.message(seq), entry = this.held.get(seq);
    return !!message?.inlineImages && Object.keys(message.inlineImages).some(id => !entry?.images[id]);
  }

  /** Reads what the screen lacks, the newest message first and one page at a time. A page brings as many earlier
      messages as fit, and a picture that left the screen before its turn is not asked for. */
  load(): void {
    if (this.closed || this.reading) return;
    clearTimeout(this.retry);
    const seq = Math.max(...[...this.near.keys()].filter(seq => this.lacks(seq)));
    if (!Number.isFinite(seq)) return;
    const reading = this.reading = new AbortController();
    void this.port.read(seq, reading.signal).then(rows => {
      if (this.reading !== reading) return;
      this.reading = undefined;
      this.receive(rows);
      this.port.changed();
      this.load();
    }, error => {
      if (this.reading !== reading) return;
      this.reading = undefined;
      // The next page of the room, or the next picture on screen, asks again after any other failure.
      if (canRetryRoomRequest(error)) this.retry = setTimeout(() => this.load(), roomRequestTimeout * (1 + Math.random()));
    });
  }

  /** Only what the room's history still names is kept: a page read before a removal brings nothing back. */
  private receive(rows: readonly ChannelMessage[]): void {
    for (const { id, seq, inlineImages = {} } of rows) {
      const message = this.port.message(seq), named = message?.inlineImages;
      if (named && message.id === id && this.lacks(seq)) this.hold(seq, id, Object.fromEntries(Object.entries(inlineImages).filter(([file]) => named[file])));
    }
  }

  /** The person's access or the room's history lineage ended. */
  close(): void {
    this.closed = true;
    this.reading?.abort();
    this.reading = undefined;
    clearTimeout(this.retry);
    this.remove(() => true);
  }
}
