import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { actionFailureCode } from "../../lib/action-failure";
import { BrowserUpdateRequired } from "../../lib/abort-signal";
import type { CopyKey } from "../../locales";
import { messageSendAction } from "../../ui/error-presentation";
import { DraftFileUnreadable, type DraftFile } from "../attachments";
import { can, type ChannelMessage } from "../protocol";
import type { ChannelController, ChatOptions } from "../types";

export type Draft = { text: string; files: DraftFile[]; mentions: NonNullable<ChatOptions["mentions"]>; reply?: { seq: number; messageId: string; userId: string; notify: boolean; archivedAuthorName?: string; text: string } };
export const emptyDraft: Draft = { text: "", mentions: [], files: [] };
export type MessageEdit = { message: ChannelMessage; draft: Draft; saving?: boolean; error?: string };
export type FailedSend = { id: string; draft: Draft; message: CopyKey; unreadableName?: string; code?: string | null };
type Preparation = { id: string; names: string[]; percent: number; cancel(): void };
type AttachmentAddError = "conversation.filesNotAdded" | { longNames?: string[]; unreadable?: string[] };
/** What a person is writing in one room and what still waits there to be sent. */
export interface RoomComposer {
  draft: Draft;
  edit: MessageEdit | null;
  fileError?: AttachmentAddError;
  failed: readonly FailedSend[];
  preparations: readonly Preparation[];
}
const emptyComposer: RoomComposer = { draft: emptyDraft, edit: null, failed: [], preparations: [] };
type Composition = { roomId: string; field: HTMLTextAreaElement };
type Change = (current: RoomComposer) => RoomComposer;

/** The same value for the whole visit. A view subscribes to what is written in its room: a context with a new value at
    each letter has React go through every loaded message. */
export interface RoomComposers {
  of(roomId: string): RoomComposer;
  subscribe(listener: () => void): () => void;
  update(roomId: string, change: Change): void;
  /** Sends a message from a view. A retry keeps the id of the send it repeats, since only that names it: a new message can have the same text. */
  submit(roomId: string, view: string, draft: Draft, id?: string): Promise<void>;
  /** The room whose text field has an unfinished composition, which no returning message may replace. */
  composing: RefObject<Composition | null>;
}

function composerStore() {
  let all: Readonly<Record<string, RoomComposer>> = {};
  const listeners = new Set<() => void>();
  const replace = (next: typeof all) => { all = next; for (const listener of listeners) listener(); };
  return {
    of: (roomId: string) => all[roomId] ?? emptyComposer,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    update(roomId: string, change: Change) {
      const current = all[roomId] ?? emptyComposer, next = change(current);
      if (next !== current) replace({ ...all, [roomId]: next });
    },
    drop: (ids: readonly string[]) => replace(Object.fromEntries(Object.entries(all).filter(([id]) => !ids.includes(id)))),
  };
}

/** Every room's composer. Each waits for its room while the person looks at another,
    and ends with the right to read the room or the history it was written in. */
export function useRoomComposers({ rooms, onSend, onDiscardSend }: {
  rooms?: readonly { id: string; historyLineage?: string; can: readonly string[] }[];
  onSend: ChannelController["sendMessage"];
  onDiscardSend?: ChannelController["discardMessageRetry"];
}): RoomComposers {
  const [{ of, subscribe, update, drop }] = useState(composerStore);
  const composing = useRef<Composition | null>(null);
  /** Ends a room's running sends without a word when the room's composer ends. */
  const lifetimes = useRef(new Map<string, AbortController>());
  useLayoutEffect(() => () => {
    for (const lifetime of lifetimes.current.values()) lifetime.abort();
    lifetimes.current.clear();
  }, []);
  // While its writer is away a room does not name its history, so the last name known decides.
  const histories = useRef<ReadonlyMap<string, string | undefined>>(new Map());
  useLayoutEffect(() => {
    if (!rooms) return;
    const known = histories.current;
    const current = histories.current = new Map(rooms.filter(room => can(room, "read")).map(room => [room.id, room.historyLineage ?? known.get(room.id)]));
    const ended = [...known].filter(([id, lineage]) => !current.has(id) || lineage && lineage !== current.get(id)).map(([id]) => id);
    if (!ended.length) return;
    for (const id of ended) {
      lifetimes.current.get(id)?.abort();
      lifetimes.current.delete(id);
    }
    drop(ended);
  }, [rooms, drop]);

  const submit = useCallback(async (roomId: string, view: string, submitted: Draft, id: string = crypto.randomUUID()) => {
    const lifetime = lifetimes.current.get(roomId) ?? new AbortController();
    lifetimes.current.set(roomId, lifetime);
    const change = (next: Change) => { if (!lifetime.signal.aborted) update(roomId, next); };
    const fail = (failure: Omit<FailedSend, "id" | "draft">, draft = submitted) =>
      change(current => ({ ...current, failed: [...current.failed, { ...failure, id, draft }] }));
    const preparation = submitted.files.length ? new AbortController() : undefined;
    const progress = (percent: number) => change(current => ({ ...current,
      preparations: current.preparations.map(entry => entry.id === id ? { ...entry, percent } : entry) }));
    const endPreparation = () => change(current => ({ ...current, preparations: current.preparations.filter(entry => entry.id !== id) }));
    if (preparation) change(current => ({ ...current, preparations: [...current.preparations, { id, percent: 0,
      names: submitted.files.map(({ file }) => file.name), cancel: () => preparation.abort() }] }));
    const { mentions, reply } = submitted;
    let confirmed = false;
    try {
      await messageSendAction(() => onSend(roomId, { id, view, text: submitted.text, files: submitted.files, mentions,
        ...(reply && { reply: { seq: reply.seq, messageId: reply.messageId, notify: reply.notify } }),
        confirmedLate: () => {
          confirmed = true;
          change(current => ({ ...current, failed: current.failed.filter(entry => entry.id !== id) }));
        } }, lifetime.signal,
      preparation && { signal: preparation.signal, progress: percent => percent === null ? endPreparation() : progress(percent) }))();
    } catch (error) {
      // The receipt can arrive after the request retires but before this catch runs.
      if (lifetime.signal.aborted || confirmed) return;
      const unreadable = error instanceof DraftFileUnreadable ? error.file.name : undefined;
      if (unreadable !== undefined || preparation?.signal.aborted && error instanceof DOMException && error.name === "AbortError") {
        // Nothing was sent, so the message returns to the text field unless something is being written there.
        const composingHere = composing.current?.roomId === roomId;
        change(current => {
          const { text, reply, files } = current.draft;
          return !composingHere && !text && !reply && !files.length
            ? { ...current, draft: submitted, fileError: unreadable === undefined ? undefined : { unreadable: [unreadable] } }
            : { ...current, failed: [...current.failed, { id, draft: submitted, unreadableName: unreadable,
              message: unreadable === undefined ? "conversation.preparationCancelled" : "conversation.fileUnreadable" }] };
        });
      } else if (reply && error instanceof Error && error.message === "message_unavailable") {
        onDiscardSend?.(id);
        fail({ message: "conversation.replyTargetGone" }, { ...submitted, reply: undefined });
      } else {
        const code = actionFailureCode(error);
        const message = error instanceof BrowserUpdateRequired ? "channel.error.browserUpdateRequired"
          : code === "control_frame_too_large" ? "conversation.messageTooLarge" : "conversation.sendFailed";
        fail({ message, code: message === "conversation.sendFailed" ? code : null });
      }
    } finally {
      if (preparation) endPreparation();
    }
  }, [update, onSend, onDiscardSend]);
  return useMemo(() => ({ of, subscribe, update, submit, composing }), [of, subscribe, update, submit]);
}
