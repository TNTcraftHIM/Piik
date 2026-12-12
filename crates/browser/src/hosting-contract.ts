// Platform-neutral room hosting and backup transactions over the shared wire.
import type { ChannelMessage, ChatOptions, ConversationNotice, ConversationReply, MessageReactions, RoomSummary, ConversationPacket } from "../../../src/client/channel/protocol";

export type DeletedHistoryRow = { seq: number; retryKey: string };
export type RetainedMessage = Omit<ChannelMessage, "reply"> & { reply?: Pick<NonNullable<ChatOptions["reply"]>, "seq" | "notify">; reactions: MessageReactions };
export type BackupHistoryRow = DeletedHistoryRow | RetainedMessage & { nonce: string };

// Zero is the staging marker, and every stored sequence needs a safe exclusive cursor.
export function validBackupSequence(seq: number): boolean {
  return Number.isInteger(seq) && seq > 0 && Number.isSafeInteger(seq + 1);
}

export interface BrowserRoomSnapshot {
  readonly policy: string;
  readonly rows: AsyncIterable<BackupHistoryRow>;
  close(): Promise<void>;
}
export interface BrowserRoomStage extends BrowserRoomSnapshot {
  append(row: BackupHistoryRow): Promise<void>;
  replace(signal?: AbortSignal): Promise<void>;
  createRoom(policy: string, signal?: AbortSignal): Promise<void>;
}

export interface PeerDelivery {
  replies: [ConversationReply, ...ConversationNotice[]];
  broadcast: ConversationNotice | null;
}

export interface HostDispatchOptions { current?: () => boolean; signal?: AbortSignal }

export interface HostedRoom {
  readonly installation: string;
  readonly roomId: string;
  /** The store has withdrawn this writer, even if the room is idle. */
  onInvalidated?: () => void;
  summary(): RoomSummary | Promise<RoomSummary>;
  invitationKey(bindingId: string, userId: string): Promise<string | undefined>;
  bind(bindingId: string): Promise<void>;
  dispatch(input: unknown, options?: HostDispatchOptions): Promise<unknown>;
  dispatchPeer(packet: ConversationPacket, now: number, signal?: AbortSignal, publish?: (output: unknown) => void): Promise<PeerDelivery>;
  clearMedia(bindingId: string): Promise<{ historyLineage: string; throughSeq: number; replies: ConversationNotice[] }>;
  broadcastRecipients(requester: string): Promise<string[]>;
  snapshot(signal?: AbortSignal): Promise<BrowserRoomSnapshot>;
  close(): Promise<void>;
}
