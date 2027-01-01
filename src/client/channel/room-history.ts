import { HISTORY_INLINE_IMAGE_INFO, HISTORY_INLINE_IMAGES, type ChannelMessage, type ConversationReply, type MessageReactionSnapshot, type MessageEdit } from "./protocol";
import { messageRemoved, type HistoryPaging, type HistoryPlace, type RoomHistoryChanges } from "./types";
import { applyMessageEdit, mergeMessage, mergeMessages, readingWindow, redactReply } from "./message-history";
import type { RoomPictures } from "./room-pictures";

/** A reread of the cached window, shared by the requests that page through it. */
export interface HistoryRefresh {
  from: number;
  through: number;
  latest: boolean;
  /** A prefix already supplied by an earlier-page request needs no second read. */
  start?: number;
  confirmedFrom?: number;
  before?: number;
  window: ChannelMessage[];
}

export type HistoryPage = Extract<ConversationReply["record"], { type: "history_page" }>;

export interface PageRead {
  before?: number;
  replace: boolean;
  /** Where the window is full, an earlier page gives way to the newest messages. */
  keepLatest?: boolean;
  /** The view that asks, whose older place the page can begin or continue. A refresh of the newest messages names none. */
  view?: string;
  refresh?: HistoryRefresh;
}

export function beginHistoryPage(read: PageRead, bindingId: string, controller: AbortController,
  window: ChannelMessage[] | undefined, latestThrough?: number): PendingPage {
  return { ...read, bindingId, controller, ...(read.before === undefined && { latestThrough }), edits: new Map(), reactions: new Map(),
    window: read.refresh?.window ?? (read.before !== undefined && !read.replace ? window ?? [] : []) };
}

export interface PendingPage extends PageRead {
  bindingId: string;
  controller: AbortController;
  latestThrough?: number;
  reactions: Map<number, MessageReactionSnapshot>;
  edits: Map<number, MessageEdit>;
  // Rows adjoining the requested page, bounded in its direction of travel.
  window: ChannelMessage[];
  clipped?: boolean;
  /** The earlier page cannot settle until its retained tail is confirmed. */
  tail?: HistoryRefresh;
}

/** A complete writer page; the session removes `missing` before merging it. */
export interface CompletedPage { readonly missing: number[]; readonly page: PendingPage; readonly rows: ChannelMessage[]; readonly current: ChannelMessage[]; readonly end: HistoryPage }

function withReactionSnapshot(message: ChannelMessage, snapshot: MessageReactionSnapshot): ChannelMessage {
  return { ...message, reactions: { revision: snapshot.revision, counts: snapshot.counts } };
}

function withPageEdits(row: ChannelMessage, page: PendingPage): ChannelMessage {
  const edit = page.edits.get(row.seq);
  const quoteEdit = row.reply && page.edits.get(row.reply.seq);
  const updated = edit ? applyMessageEdit(row, edit) : row;
  return quoteEdit ? applyMessageEdit(updated, quoteEdit) : updated;
}

/** A stored message can lose pictures. A later read can supply bytes only for pictures it still names. */
function keepPicturesOf(row: ChannelMessage, keep: (id: string) => boolean): ChannelMessage {
  if (!row.inlineImages) return row;
  const entries = Object.entries(row.inlineImages);
  const kept = entries.filter(([id]) => keep(id));
  if (kept.length === entries.length) return row;
  const { inlineImages: _pictures, ...rest } = row;
  return kept.length ? { ...rest, inlineImages: Object.fromEntries(kept) } : rest;
}

function mergeLoaded(previous: ChannelMessage | undefined, row: ChannelMessage): ChannelMessage {
  if (row.inlineImages && previous?.seq === row.seq)
    row = keepPicturesOf(row, id => previous.inlineImages?.[id] !== undefined);
  return mergeMessage(previous, row);
}

/** An edit can push a loaded range over the byte limit. Keep its own end and let the reader page back. */
function boundedPlace(rows: ChannelMessage[], history: HistoryPaging): HistoryPlace {
  const messages = readingWindow(rows, rows.length, true);
  return { messages, history: messages.length === rows.length ? history : { ...history, hasMore: true, before: messages[0].seq } };
}

/** Reconcile a row and its quote against the whole confirmed range, before each view clips it to its own limits. */
function refreshProjection(rows: ChannelMessage[], through: number): (row: ChannelMessage) => ChannelMessage {
  const confirmed = new Map<number, ChannelMessage>();
  for (const row of rows) if (row.seq <= through) confirmed.set(row.seq, row);
  return previous => {
    const same = confirmed.get(previous.seq);
    const row = same && same !== previous && same.id === previous.id ? mergeMessage(previous, same) : previous;
    const target = row.reply && confirmed.get(row.reply.seq);
    return target?.editedAt === undefined ? row : applyMessageEdit(row, {
      messageSeq: target.seq, messageId: target.id, text: target.text, mentions: target.mentions ?? [], editedAt: target.editedAt,
    });
  };
}

/** The cached tail belongs to one place and retires with it. */
type StoredPlace = HistoryPlace & { unconfirmedFrom?: number };

/** Confirmed room history: the newest messages, the older places its views went to, and the reader's page on its way. */
export class RoomHistory {
  private window?: ChannelMessage[];
  private info?: HistoryPaging;
  private markers?: RoomHistoryChanges;
  /** Where each view that left the newest messages reads now. */
  private places: ReadonlyMap<string, StoredPlace> = new Map();
  constructor(private readonly pending: () => PendingPage | undefined,
    private readonly pictures: () => Pick<RoomPictures, "take" | "clear" | "remove">) {}

  /** The newest messages. */
  get messages(): ChannelMessage[] | undefined { return this.window; }
  get paging(): (HistoryPaging & { places?: ReadonlyMap<string, HistoryPlace> }) | undefined {
    // A view can be at an older place before the newest messages were read at all.
    return this.places.size ? { ...this.info ?? { hasMore: false, atLatest: true, refreshFailed: true }, places: this.places } : this.info;
  }
  get changes(): RoomHistoryChanges | undefined { return this.markers; }
  /** The views at an older place. */
  get away(): string[] { return [...this.places.keys()]; }

  /** The messages this view shows. */
  messagesIn(view: string | undefined): ChannelMessage[] | undefined {
    return (view === undefined ? undefined : this.places.get(view)?.messages) ?? this.window;
  }

  /** Where the next page earlier than what this view shows ends. */
  before(view: string): number | undefined { return (this.places.get(view)?.history ?? this.info)?.before; }

  private get windows(): ChannelMessage[][] { return [this.window ?? [], ...Array.from(this.places.values(), ({ messages }) => messages)]; }

  /** Everything loaded: the newest messages, then each older place. */
  get loaded(): ChannelMessage[] { return this.windows.flat(); }

  /** A loaded message, whichever view shows it. */
  find(seq: number): ChannelMessage | undefined {
    for (const rows of this.windows) {
      const message = rows.find(row => row.seq === seq);
      if (message) return message;
    }
  }

  /** Takes over what an earlier reader of the same history held. The next pages confirm it. */
  adopt({ window, info, markers, places }: RoomHistory): void { this.window = window; this.info = info; this.markers = markers; this.places = places; }

  /** A failed refresh leaves the newest rows readable, but their views must offer a fresh read. */
  unconfirmed(): void { if (this.info) this.info = { ...this.info, refreshFailed: true }; }

  /** Keep a failed confirmation with the older place until the writer replaces its rows. */
  unconfirmedPlace(view: string, start: number): void {
    const place = this.places.get(view);
    if (place) this.settle(view, { ...place, unconfirmedFrom: start || place.history.before });
  }

  /** Forgets what is loaded and its paging facts; removal markers outlive the reading. */
  resetWindow(): void { this.window = undefined; this.info = undefined; this.places = new Map(); }

  /** The view is with the newest messages again, or is gone. A page still on its way to it has nowhere to go. */
  leave(view: string): boolean {
    const page = this.pending();
    if (page?.view === view) page.controller.abort();
    return this.forget(view);
  }

  /** An earlier read failed. Keep the rows it started from while admission replaces the room's newest page. */
  keepEarlier(limit: number): string | undefined {
    const page = this.pending();
    if (!page || page.view === undefined || page.before === undefined || page.replace || page.keepLatest || page.refresh
      || this.places.has(page.view) || !this.info?.hasMore || page.window[0]?.seq !== page.before) return;
    this.settle(page.view, { messages: readingWindow(page.window, limit, false),
      history: { ...this.info, atLatest: false, before: page.before } });
    return page.view;
  }

  private forget(view: string): boolean {
    if (!this.places.has(view)) return false;
    this.places = new Map([...this.places].filter(([id]) => id !== view));
    return true;
  }

  private settle(view: string, place: StoredPlace): void { this.places = new Map(this.places).set(view, place); }

  /** One change for everything loaded and for the page on its way, which can bring the same messages back. False when no view shows a change. */
  private change(update: (rows: ChannelMessage[]) => ChannelMessage[]): boolean {
    const previous = this.window;
    if (previous) {
      const rows = update(previous);
      if (this.info && rows !== previous) {
        const next = boundedPlace(rows, this.info);
        this.window = next.messages;
        this.info = next.history;
      } else this.window = rows;
    }
    let changed = previous !== this.window;
    for (const [view, place] of this.places) {
      const messages = update(place.messages);
      if (messages === place.messages) continue;
      this.settle(view, { ...place, ...boundedPlace(messages, place.history) });
      changed = true;
    }
    const page = this.pending();
    if (page) {
      page.window = update(page.window);
      if (page.refresh) page.refresh.window = update(page.refresh.window);
    }
    return changed;
  }

  private updateRows(update: (message: ChannelMessage) => ChannelMessage): boolean {
    return this.change(rows => {
      let changed: ChannelMessage[] | undefined;
      for (const [index, row] of rows.entries()) {
        const next = update(row);
        if (next !== row) (changed ??= rows.slice())[index] = next;
      }
      return changed ?? rows;
    });
  }

  clearMedia(throughSeq: number): void {
    this.pictures().clear(throughSeq);
    this.updateRows(message => this.pictures().take(message));
  }

  /** The writer sent these messages with the pictures it still has, up to the one it was asked for. A picture it did not
      send is no longer named. False when the window is unchanged. */
  keepPictures(asked: number, rows: readonly ChannelMessage[]): boolean {
    const sent = new Map(rows.map(row => [row.seq, row]));
    const changed = new Set<number>();
    const visibleChanged = this.updateRows(message => {
      const row = sent.get(message.seq);
      if (!message.inlineImages || (row ? row.id !== message.id : message.seq !== asked)) return message;
      const kept = keepPicturesOf(message, id => row?.inlineImages?.[id]?.data !== undefined);
      if (kept !== message) changed.add(message.seq);
      return kept;
    });
    if (changed.size) this.pictures().remove(seq => changed.has(seq));
    return visibleChanged;
  }

  /** The message as this room shows it, or undefined when a removal marker covers it. */
  visible(message: ChannelMessage): ChannelMessage | undefined {
    return messageRemoved(this.markers, message.seq) ? undefined : this.pictures().take(redactReply(message, this.markers));
  }

  /** Records removals in the markers and everything loaded; returns which sequences were removed. */
  remove(throughSeq: number, messageSeqs: number[], limit: number): (seq: number) => boolean {
    const previous = this.markers;
    const clearedThrough = Math.max(previous?.clearedThrough ?? 0, throughSeq);
    const deleted = new Set([...(previous?.deleted ?? []), ...messageSeqs].filter(seq => seq > clearedThrough));
    // These markers cover live events and overlapping pages. History storage owns older deletions.
    while (deleted.size > limit) deleted.delete(deleted.values().next().value!);
    const changes = this.markers = { clearedThrough, deleted };
    const removedSeqs = new Set(messageSeqs);
    const removed = (seq: number) => seq <= throughSeq || removedSeqs.has(seq);
    this.pictures().remove(removed);
    this.window ??= [];
    this.change(rows => rows.filter(message => !removed(message.seq)).map(message => redactReply(message, changes)));
    const remaining = (history: HistoryPaging, messages: ChannelMessage[]): HistoryPaging => ({ ...history,
      hasMore: history.hasMore && (history.before ?? 0) > clearedThrough + 1, before: messages[0]?.seq ?? history.before });
    if (this.info) this.info = remaining(this.info, this.window);
    for (const [view, place] of this.places) this.settle(view, { ...place, history: remaining(place.history, place.messages) });
    return removed;
  }

  /** False when no message a view shows has changed. */
  applyReactions(bindingId: string, snapshot: MessageReactionSnapshot): boolean {
    const page = this.pending();
    if (page?.bindingId === bindingId && (page.before === undefined || snapshot.messageSeq < page.before)) {
      const previous = page.reactions.get(snapshot.messageSeq);
      if (!previous || previous.revision < snapshot.revision) page.reactions.set(snapshot.messageSeq, snapshot);
    }
    return this.change(rows => {
      const index = rows.findIndex(message => message.id === snapshot.messageId && message.seq === snapshot.messageSeq);
      if (index < 0 || (rows[index].reactions?.revision ?? -1) >= snapshot.revision) return rows;
      return rows.with(index, withReactionSnapshot(rows[index], snapshot));
    });
  }

  applyEdit(bindingId: string, edit: MessageEdit): void {
    if (messageRemoved(this.markers, edit.messageSeq)) return;
    const page = this.pending();
    if (page?.bindingId === bindingId) {
      const previous = page.edits.get(edit.messageSeq);
      if (!previous || previous.editedAt < edit.editedAt) page.edits.set(edit.messageSeq, edit);
    }
    this.change(rows => rows.map(message => applyMessageEdit(message, edit)));
  }

  /** Combines one complete writer page with newer changes received while it was loading. */
  completePage(end: HistoryPage): CompletedPage | undefined {
    const page = this.pending();
    if (!page || end.before !== (page.before ?? null) || !end.parts?.some(part => part === HISTORY_INLINE_IMAGE_INFO || part === HISTORY_INLINE_IMAGES)
      || (end.hasMore && !end.messages.length)) return undefined;
    const rows = end.messages.map(row => {
      const message = withPageEdits(row, page);
      const snapshot = page.reactions.get(message.seq);
      return snapshot?.messageId === message.id && snapshot.revision > (message.reactions?.revision ?? -1)
        ? withReactionSnapshot(message, snapshot) : message;
    }).sort((a, b) => a.seq - b.seq);
    const current = this.messagesIn(page.view) ?? [];
    let missing: number[] = [];
    if (page.refresh) {
      // Only this page's covered range can establish which cached messages were removed.
      const lower = end.hasMore ? rows[0]?.seq ?? Infinity : 0;
      page.refresh.confirmedFrom = lower;
      const refreshThrough = page.before === undefined ? page.refresh.through : page.before - 1;
      const present = new Set(rows.map(message => message.seq));
      const absent = new Set<number>();
      for (const messages of this.windows) for (const { seq } of messages) {
        if (seq >= lower && seq <= refreshThrough && !present.has(seq)) absent.add(seq);
      }
      missing = [...absent];
    }
    return { missing, page, rows, current, end };
  }

  /** Merges a completed page into the newest messages or the older place of the view that asked; false when both stay as they were. */
  mergePage({ page: request, rows: page, current, end: result }: CompletedPage, historyWindow: number): boolean {
    const { replace: jumping, refresh } = request;
    const last = page.at(-1)?.seq ?? 0;
    const latest = refresh?.latest ?? (result.before === null);
    const existing = result.before === null ? request.window.filter(message => message.seq > last) : request.window;
    const changes = this.markers;
    // A refresh can revisit the entire window over several pages. Index only repeated lookups.
    const shared = !!refresh && this.places.size > 0;
    const byId = shared || (current.length && page.length > 1) ? new Map<string, ChannelMessage>() : undefined;
    if (byId) for (const rows of shared ? this.windows : [current]) for (const row of rows) {
      const id = row.id;
      byId.set(id, mergeLoaded(byId.get(id), row));
    }
    const projected = page.filter(message => !messageRemoved(changes, message.seq))
      .map(message => mergeLoaded(byId ? byId.get(message.id) : current.find(row => row.id === message.id),
        redactReply(message, changes)));
    // A jump requests the page ending at its target. A failed jump keeps the reader's current window.
    if (jumping && !refresh && result.before !== null && projected.at(-1)?.seq !== result.before - 1) return false;
    // If the whole selected window disappeared, keep the nearest surviving rows below its cursor.
    const earlier = refresh && !latest && !existing.length && (projected.at(-1)?.seq ?? 0) < refresh.from;
    const arrivals = refresh?.latest ? current.filter(message => message.seq > refresh.through) : [];
    const covered = mergeMessages([...existing, ...projected, ...arrivals].filter(message => !messageRemoved(changes, message.seq)
      && (result.oldestSeq === null || message.seq >= result.oldestSeq)).map(message => {
        const row = redactReply(message, changes);
        // Keep the old picture and its row together until every part of the refresh has arrived.
        return refresh && !row.inlineImages ? row : this.pictures().take(row);
      }));
    const reconcile = shared && refresh ? refreshProjection(covered, refresh.through) : undefined;
    const range = refresh && !latest && !earlier ? covered.filter(row => row.seq >= refresh.from) : covered;
    const merged = reconcile ? range.map(reconcile) : range;
    const messages = readingWindow(merged, historyWindow, latest || !!refresh || !!request.keepLatest);
    if (refresh) {
      const first = page[0]?.seq;
      // The writer may split the selected window over several record- or byte-limited pages.
      refresh.before = result.hasMore && first !== undefined && first > Math.max(refresh.from, refresh.start ?? 0)
        && (request.before === undefined || first < request.before) && messages.length === merged.length
        && messages.length < historyWindow ? first : undefined;
      if (refresh.before !== undefined) {
        refresh.window = messages;
        return false;
      }
      for (const row of covered) if (row.seq <= refresh.through && !row.inlineImages) this.pictures().take(row);
      if (reconcile) {
        this.updateRows(reconcile);
        // The same removal may have emptied a second place. Keep the nearest rows below its own cursor.
        for (const [id, place] of this.places) {
          const from = place.unconfirmedFrom;
          if (from !== undefined && place.messages.every(row => row.seq < from
            || row.seq >= refresh.confirmedFrom! && row.seq <= refresh.through)) {
            this.settle(id, { messages: place.messages, history: place.history });
          }
          const cursor = place.history.before;
          if (id === request.view || place.messages.length || cursor === undefined || cursor > refresh.through) continue;
          if (result.oldestSeq === null || result.oldestSeq >= cursor) { this.forget(id); continue; }
          const earlier = readingWindow(covered.filter(row => row.seq < cursor).map(reconcile), historyWindow, true);
          if (earlier.length) this.settle(id, { messages: earlier, history: {
            atLatest: false, before: earlier[0].seq, hasMore: earlier[0].seq > result.oldestSeq,
          } });
        }
      }
    }
    const { view } = request, place = view === undefined ? undefined : this.places.get(view);
    const atLatest = latest || !jumping && !place && messages.at(-1)?.id === current.at(-1)?.id;
    const oldestSeq = result.oldestSeq;
    const canReadEarlier = !changes?.clearedThrough || (messages[0]?.seq ?? result.before ?? 0) > changes.clearedThrough + 1;
    const hasMore = canReadEarlier && (result.hasMore || (latest && request.clipped === true)
      || oldestSeq !== null && messages.length > 0 && messages[0].seq > oldestSeq);
    const history = { hasMore, before: messages[0]?.seq, atLatest };
    if (!atLatest) {
      if (view === undefined) return false;
      if (refresh && !messages.length && (oldestSeq === null || oldestSeq >= refresh.from)) return this.forget(view);
      const start = place?.unconfirmedFrom;
      if (!refresh && !jumping && start !== undefined && messages.length && messages.at(-1)!.seq >= start) {
        // Keep the retry at its original cursor if this second read fails too.
        request.tail = { from: messages[0].seq, through: messages.at(-1)!.seq, latest: false, start,
          window: messages.filter(row => row.seq < start) };
        return false;
      }
      this.settle(view, { messages, history });
      return true;
    }
    if (view !== undefined) this.forget(view);
    this.window = messages;
    this.info = { ...history,
      ...(!latest && this.info?.refreshFailed && { refreshFailed: true }),
      ...(latest && request.latestThrough !== undefined && !result.hasMore && !page.length && !messages.length && { emptyThrough: request.latestThrough }) };
    return true;
  }

  /** Adds a confirmed message to the newest messages and to a page that extends them; false when they are unchanged. */
  receiveMessage(message: ChannelMessage, live: boolean, historyWindow: number): boolean {
    message = this.pictures().take(message);
    const history = this.info;
    const messages = this.window ?? [];
    // A replayed confirmation can finish a send for a message preceding this reading window.
    if (!live && history?.hasMore && messages.length && message.seq < messages[0].seq) return false;
    let projected = message.reactions ? message : { ...message, reactions: { revision: 0, counts: {} } };
    const page = this.pending();
    if (page) {
      projected = withPageEdits(projected, page);
      const snapshot = page.reactions.get(message.seq);
      if (snapshot?.messageId === message.id) projected = mergeMessage(projected,
        withReactionSnapshot(projected, snapshot));
      if (!page.replace && (page.before === undefined || page.view === undefined || !this.places.has(page.view))) {
        const merged = mergeMessages([...page.window, projected]);
        page.window = readingWindow(merged, historyWindow, page.before === undefined || !!page.keepLatest);
        if (page.window.length < merged.length) page.clipped = true;
      }
    }
    const merged = mergeMessages([...messages, projected]);
    const retained = this.window = readingWindow(merged, historyWindow, true);
    if (history && retained.length < merged.length) this.info = { ...history, before: retained[0]?.seq, hasMore: true };
    return true;
  }
}
