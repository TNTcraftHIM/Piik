import { MAX_REPLY_TEXT_UNITS } from "../../shared/core-limits";
import type { ChannelMessage, MessageEdit } from "./protocol";
import { messageRemoved, type RoomHistoryChanges } from "./types";

export function mergeMessages(messages: ChannelMessage[]): ChannelMessage[] {
  const merged = new Map<string, ChannelMessage>();
  for (const message of messages) merged.set(message.id, mergeMessage(merged.get(message.id), message));
  return [...merged.values()].sort((a, b) => a.seq - b.seq);
}

export function mergeMessage(previous: ChannelMessage | undefined, message: ChannelMessage): ChannelMessage {
  const reactions = previous?.reactions && (!message.reactions || previous.reactions.revision > message.reactions.revision)
    ? previous.reactions : message.reactions;
  const previousReply = previous?.reply;
  const nextReply = message.reply;
  if (previousReply && nextReply && previousReply.seq === nextReply.seq && "userId" in nextReply &&
    (!("userId" in previousReply) || (previousReply.editedAt ?? -1) > (nextReply.editedAt ?? -1))) {
    message = { ...message, reply: previousReply };
  }
  if (previous?.editedAt !== undefined && previous.editedAt > (message.editedAt ?? -1)) {
    return { ...message, reactions, text: previous.text, mentions: previous.mentions, editedAt: previous.editedAt };
  }
  return reactions === message.reactions ? message : { ...message, reactions };
}

export function applyMessageEdit(message: ChannelMessage, edit: MessageEdit): ChannelMessage {
  const reply = message.reply;
  if (reply?.seq === edit.messageSeq && "userId" in reply && (reply.editedAt ?? -1) < edit.editedAt) {
    const excerpt = edit.text.slice(0, MAX_REPLY_TEXT_UNITS).replace(/[\uD800-\uDBFF]$/u, "");
    message = { ...message, reply: { ...reply, text: excerpt, editedAt: edit.editedAt } };
  }
  if (message.seq !== edit.messageSeq || message.id !== edit.messageId || (message.editedAt ?? -1) >= edit.editedAt) return message;
  return { ...message, text: edit.text, mentions: edit.mentions, editedAt: edit.editedAt };
}

export function redactReply(message: ChannelMessage, changes: RoomHistoryChanges | undefined): ChannelMessage {
  if (!message.reply || !messageRemoved(changes, message.reply.seq)) return message;
  if (!("userId" in message.reply)) return message;
  return { ...message, reply: { seq: message.reply.seq, notify: false } };
}

const textEncoder = new TextEncoder();
const maxHistoryBytes = 4 * 1024 * 1024;
const messageBytes = new WeakMap<ChannelMessage, number>();

function encodedSize(message: ChannelMessage): number {
  let size = messageBytes.get(message);
  if (size === undefined) {
    let measured = message;
    let imageBytes = 0;
    if (message.inlineImages) {
      const inlineImages = { ...message.inlineImages };
      for (const [id, image] of Object.entries(inlineImages)) {
        // Base64 contributes one UTF-8 byte per character and needs no JSON escaping.
        if (/[^A-Za-z0-9+/=]/u.test(image.data)) continue;
        imageBytes += image.data.length;
        inlineImages[id] = { ...image, data: "" };
      }
      measured = { ...message, inlineImages };
    }
    size = textEncoder.encode(JSON.stringify(measured)).length + imageBytes;
    messageBytes.set(message, size);
  }
  return size;
}

/** Keep a contiguous end of history within the message and byte limits. */
export function readingWindow(messages: ChannelMessage[], count: number, latest: boolean): ChannelMessage[] {
  let bytes = 0, kept = 0;
  for (let index = latest ? messages.length - 1 : 0; index >= 0 && index < messages.length && kept < count; index += latest ? -1 : 1) {
    const size = encodedSize(messages[index]);
    if (kept > 0 && bytes + size > maxHistoryBytes) break;
    bytes += size; kept++;
  }
  return latest ? messages.slice(messages.length - kept) : messages.slice(0, kept);
}

// Pages are replaced when history changes. Keep only IDs, so a profile refresh
// or a reconnect still reads the current display names and avatars.
const pageProfiles = new WeakMap<readonly ChannelMessage[], readonly string[]>();

export function historyProfileIds(messages: readonly ChannelMessage[]): readonly string[] {
  const cached = pageProfiles.get(messages);
  if (cached) return cached;
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.archivedAuthorName === undefined) ids.add(message.userId);
    if (message.reply && "userId" in message.reply && message.reply.archivedAuthorName === undefined) ids.add(message.reply.userId);
    if (message.archivedAuthorName !== undefined) continue;
    for (const mention of message.mentions ?? []) ids.add(mention.userId);
  }
  const result = [...ids];
  pageProfiles.set(messages, result);
  return result;
}
