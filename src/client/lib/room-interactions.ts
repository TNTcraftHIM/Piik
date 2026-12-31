import { interactionPayloadSchema, type InteractionPayload } from "../../shared/protocol";
import { REACTION_DURATION_MS, REACTION_IDS, isThrow, type ReactionId } from "../../shared/room-interactions";
import { INTERACTION_INTERVAL_MS } from "../../shared/core-limits";
import { identityHash } from "./identity-hash";
import { chatOverlay } from "./chat-overlay";
import { CHAT_OVERLAY_LIMITS } from "./room-preferences";
import { z } from "zod";
import { viewSourceKey, type ViewSource } from "../channel/protocol";

const contentReactionSchema = z.object({ kind: z.literal("reaction"), reaction: z.enum(REACTION_IDS) }).strict();
export type ContentReactionTarget = { messageSeq: number; messageId: string } | { source: ViewSource };
export const contentReactionKey = (target: ContentReactionTarget) => "messageSeq" in target
  ? `message:${target.messageSeq}:${target.messageId}` : viewSourceKey(target.source);

export interface RoomInteraction {
  type: "room-interaction";
  id: string;
  requestId?: string;
  occurredAt: number;
  messageSeq?: number;
  sender: { peerId: string; displayName: string };
  payload: InteractionPayload;
  contentTarget?: ContentReactionTarget;
  mentionedUserIds?: readonly string[];
}
type ReactionPayload = Extract<InteractionPayload, { kind: "reaction" }>;
type InteractionCommand =
  | { type: "subscribe-room-interactions" }
  | { type: "send-room-interaction"; requestId: string; payload: ReactionPayload; contentTarget?: ContentReactionTarget; nonce?: number };
type InteractionEvent =
  | { type: "room-interactions-ready"; serverTime: number }
  | { type: "room-interaction-rejected"; requestId: string }
  | (Omit<RoomInteraction, "payload"> & { payload: unknown });
export const CHAT_OVERLAY_DURATION_MS = 6000;
const CHAT_OVERLAY_LANES = 3;
/** How long a sent reaction waits for the room before it can be sent again. */
const REACTION_REPLY_MS = 5000;
export type LiveReaction = RoomInteraction & { expiresAt: number; onImpact?: () => void };
const NO_REACTIONS: readonly LiveReaction[] = [];
interface InteractionState {
  reactionIds: readonly ReactionId[];
  ready: boolean;
  peerId: string | null;
  reactions: LiveReaction[];
  overlayMessages: (RoomInteraction & { expiresAt: number; durationMs: number; lane: number })[];
  pending: { requestId: string; payload: ReactionPayload; contentTarget?: ContentReactionTarget; nonce?: number } | null;
  coolingDown: boolean;
}
const initialState = (): InteractionState => ({ reactionIds: REACTION_IDS, ready: false, peerId: null, reactions: [],
  overlayMessages: [], pending: null, coolingDown: false });

// Unchanged lists keep their identity for subscribers to individual fields.
function retainEvents<T extends RoomInteraction>(events: T[], keep: (event: T) => boolean): T[] {
  const remaining = events.filter(keep);
  return remaining.length === events.length ? events : remaining;
}

// One state per joined room. Media generations and route changes do not reset it.
export class RoomInteractionSession {
  // Component state follows this room session, not reconnecting wire peer IDs.
  readonly key = crypto.randomUUID();
  private state = initialState();
  private listeners = new Set<() => void>();
  private pendingTimer: ReturnType<typeof setTimeout> | undefined;
  private cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  private effectsTimer: ReturnType<typeof setTimeout> | undefined;
  private visibleOverlays = new Set<object>();
  /** The sent reaction still without a result. Once it is no longer pending it is unconfirmed, and repeating it repeats its identity. */
  private request: NonNullable<InteractionState["pending"]> | null = null;
  /** When each chat message's effects are over at any speed: one delivered twice flies and sounds once. */
  private chats = new Map<string, number>();
  private closed = false;
  private subscriptionStartedAt: number | null = null;
  private serverOffset = 0;

  constructor(private readonly sendMessage: (message: InteractionCommand) => boolean | { nonce: number }, readonly now = Date.now,
    private readonly onFeedback?: (event: RoomInteraction) => void) {}

  setSupportedReactions(reactionIds: readonly string[]): void {
    if (this.closed) return;
    const next = REACTION_IDS.filter(id => reactionIds.includes(id));
    if (next.length === this.state.reactionIds.length && next.every((id, i) => id === this.state.reactionIds[i])) return;
    this.update({ reactionIds: next });
  }
  getSnapshot = () => this.state;
  getReactionIds = () => this.state.reactionIds;
  canSendReaction = () => this.state.ready && !this.state.pending && !this.state.coolingDown;
  private reactionSnapshot?: Pick<InteractionState, "reactions" | "reactionIds"> & { canSend: boolean };
  getReactionSnapshot = () => {
    const { reactions, reactionIds } = this.state;
    const canSend = this.canSendReaction();
    const cached = this.reactionSnapshot;
    if (cached && cached.reactions === reactions && cached.reactionIds === reactionIds && cached.canSend === canSend) return cached;
    this.reactionSnapshot = { reactions, reactionIds, canSend };
    return this.reactionSnapshot;
  };
  private byTarget = new Map<string, LiveReaction[]>();
  /** The live reactions to one message or picture, so a reaction renders the row it is for and no other. */
  getReactionsTo = (targetKey: string): readonly LiveReaction[] => this.byTarget.get(targetKey) ?? NO_REACTIONS;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(patch: Partial<InteractionState>) {
    if (patch.reactions && patch.reactions !== this.state.reactions) {
      const lists = new Map<string, LiveReaction[]>();
      for (const event of patch.reactions) {
        if (!event.contentTarget) continue;
        const key = contentReactionKey(event.contentTarget), list = lists.get(key);
        if (list) list.push(event); else lists.set(key, [event]);
      }
      for (const [key, list] of lists) {
        const previous = this.byTarget.get(key);
        if (previous?.length === list.length && list.every((event, i) => event === previous[i])) lists.set(key, previous);
      }
      this.byTarget = lists;
      this.reactionSnapshot = undefined;
    }
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(listener => listener());
  }
  private startCooldown() {
    clearTimeout(this.cooldownTimer);
    this.update({ coolingDown: true });
    this.cooldownTimer = setTimeout(() => this.update({ coolingDown: false }), INTERACTION_INTERVAL_MS);
  }

  authenticated(peerId: string) {
    if (this.closed) return;
    this.disconnected();
    this.update({ peerId });
    this.subscriptionStartedAt = this.now();
    this.sendMessage({ type: "subscribe-room-interactions" });
  }

  /** The subscription left for the room. It may have waited for the room runtime, which is no part of the trip the
   *  clock estimate halves. */
  subscribed(): void {
    if (this.subscriptionStartedAt !== null) this.subscriptionStartedAt = this.now();
  }

  receive(event: InteractionEvent): void {
    if (this.closed) return;
    if (event.type === "room-interactions-ready") {
      if (this.subscriptionStartedAt === null) return;
      // One connection-scoped midpoint estimate; arrivals never move the clock.
      this.serverOffset = event.serverTime - (this.subscriptionStartedAt + this.now()) / 2;
      this.subscriptionStartedAt = null;
      this.update({ ready: true });
      return;
    }
    if (event.type === "room-interaction-rejected") {
      if (event.requestId === this.request?.requestId) {
        this.request = null;
        clearTimeout(this.pendingTimer);
        this.update({ pending: null });
      }
      return;
    }
    if (event.type !== "room-interaction") return;
    if (!this.state.ready) return;
    const payload = (event.contentTarget ? contentReactionSchema : interactionPayloadSchema).safeParse(event.payload);
    // Unsupported decoration is not a signaling failure or a send confirmation.
    if (!payload.success) return;
    this.accept({ ...event, payload: payload.data });
  }

  /** The channel has already validated this message; empty text represents an attachment-only message. */
  receiveConfirmedChat(event: RoomInteraction & { payload: Extract<InteractionPayload, { kind: "chat" }> }): void {
    this.accept(event);
  }

  removeMessages(removed: (seq: number) => boolean): void {
    const keep = (event: RoomInteraction) => (event.messageSeq === undefined || !removed(event.messageSeq))
      && (!event.contentTarget || !("messageSeq" in event.contentTarget) || !removed(event.contentTarget.messageSeq));
    this.update({ overlayMessages: retainEvents(this.state.overlayMessages, keep), reactions: retainEvents(this.state.reactions, keep) });
  }

  private accept(message: RoomInteraction): void {
    if (this.closed || !this.state.ready) return;
    const now = this.now();
    // Clock uncertainty may put a fresh event slightly ahead. Never extend its
    // lifetime beyond one full effect, and never replay an expired effect.
    const beganAt = Math.min(now, message.occurredAt - this.serverOffset);
    if (message.payload.kind === "chat") this.acceptChat(message, message.payload.text, beganAt, now);
    else this.acceptReaction(message, message.payload.reaction, beganAt, now);
  }

  private acceptChat(message: RoomInteraction, text: string, beganAt: number, now: number): void {
    for (const [id, over] of this.chats) if (over <= now) this.chats.delete(id);
    if (this.chats.has(message.id)) return;
    this.chats.set(message.id, beganAt + CHAT_OVERLAY_DURATION_MS / CHAT_OVERLAY_LIMITS.speed[0]);
    const durationMs = CHAT_OVERLAY_DURATION_MS / chatOverlay().speed, expiresAt = beganAt + durationMs;
    if (text && this.visibleOverlays.size > 0 && expiresAt > now) {
      const lane = identityHash(`${message.sender.peerId}:${message.id}`) % CHAT_OVERLAY_LANES;
      // Newest on this fixed lane wins; missing messages cannot shift a later
      // event to another lane, and bursts cannot accumulate a playback queue.
      this.update({ overlayMessages: [...this.state.overlayMessages.filter(item => item.expiresAt > now && item.lane !== lane),
        { ...message, lane, expiresAt, durationMs }] });
      this.expireEffects();
    }
    if (beganAt + CHAT_OVERLAY_DURATION_MS > now) this.onFeedback?.(message);
  }

  private acceptReaction(message: RoomInteraction, reaction: ReactionId, beganAt: number, now: number): void {
    const own = message.sender.peerId === this.state.peerId;
    const confirmsPending = own && this.request !== null && message.requestId === this.request.requestId;
    if (confirmsPending) {
      this.request = null;
      // The Host's interval starts at acceptance, after outbound queueing.
      this.startCooldown();
    }
    const pending = confirmsPending ? null : this.state.pending;
    if (!pending) clearTimeout(this.pendingTimer);
    if (this.state.reactions.some(item => item.id === message.id)) return;
    const expiresAt = beganAt + REACTION_DURATION_MS;
    const reactions = retainEvents(this.state.reactions, item => item.expiresAt > now);
    const live: LiveReaction = { ...message, expiresAt };
    if (isThrow(reaction)) {
      // All surfaces share one impact. Removal or expiry cancels it without a timer.
      let played = false;
      live.onImpact = () => {
        if (played || this.now() >= expiresAt || !this.state.reactions.includes(live)) return;
        played = true;
        this.onFeedback?.(message);
      };
    }
    this.update({ reactions: expiresAt > now ? [...reactions.slice(-7), live] : reactions, pending });
    this.expireEffects();
    if (expiresAt > now && !isThrow(reaction)) this.onFeedback?.(message);
  }

  send(payload: ReactionPayload, contentTarget?: ContentReactionTarget): boolean {
    if (this.closed || !this.canSendReaction() || !this.state.reactionIds.includes(payload.reaction)) return false;
    const previous = this.request;
    const retry = previous?.nonce !== undefined && JSON.stringify([previous.payload, previous.contentTarget]) === JSON.stringify([payload, contentTarget]);
    const request = { requestId: retry ? previous.requestId : crypto.randomUUID(), payload, ...(contentTarget ? { contentTarget } : {}), ...(retry && previous.nonce !== undefined ? { nonce: previous.nonce } : {}) };
    try {
      const sent = this.sendMessage({ type: "send-room-interaction", ...request });
      if (!sent) return false;
      if (typeof sent === "object") request.nonce = sent.nonce;
    } catch { return false; }
    // The timeout releases the send control, not this request's identity.
    // A late result may settle it until another submission or connection replaces it.
    this.request = request;
    this.update({ pending: request });
    this.pendingTimer = setTimeout(() => this.unconfirmed(), REACTION_REPLY_MS);
    this.startCooldown();
    return true;
  }

  /** A committed nonce retry settles the send without replaying its live effect. */
  confirm(requestId: string, nonce: number): void {
    if (this.request?.requestId !== requestId || this.request.nonce !== nonce) return;
    this.request = null;
    clearTimeout(this.pendingTimer);
    this.startCooldown();
    this.update({ pending: null });
  }

  /** The Server did not deliver this request's reply. It may have committed, so a retry keeps its nonce. */
  undelivered(requestId: string): void {
    if (this.state.pending?.requestId === requestId) this.unconfirmed();
  }
  private unconfirmed() {
    clearTimeout(this.pendingTimer);
    this.update({ pending: null });
  }

  /** Each picture showing on-screen chat releases only its own interest in live flights. */
  showOverlay(): () => void {
    if (this.closed) return () => {};
    const owner = {};
    this.visibleOverlays.add(owner);
    return () => {
      if (!this.visibleOverlays.delete(owner) || this.visibleOverlays.size > 0) return;
      this.update({ overlayMessages: [] });
      this.expireEffects();
    };
  }

  private expireEffects() {
    clearTimeout(this.effectsTimer);
    const next = Math.min(...[...this.state.reactions, ...this.state.overlayMessages].map(item => item.expiresAt));
    if (!Number.isFinite(next)) return;
    this.effectsTimer = setTimeout(() => {
      const now = this.now();
      this.update({ reactions: retainEvents(this.state.reactions, item => item.expiresAt > now),
        overlayMessages: retainEvents(this.state.overlayMessages, item => item.expiresAt > now) });
      this.expireEffects();
    }, Math.max(1, next - this.now()));
  }

  disconnected() {
    this.request = null;
    this.subscriptionStartedAt = null;
    this.serverOffset = 0;
    clearTimeout(this.pendingTimer);
    clearTimeout(this.cooldownTimer);
    clearTimeout(this.effectsTimer);
    this.update({ ready: false, reactions: [], overlayMessages: [], coolingDown: false, pending: null });
  }
  close() {
    this.closed = true;
    this.visibleOverlays.clear();
    this.chats.clear();
    this.disconnected();
    this.update(initialState());
  }
}
