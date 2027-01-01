import { useEffect, useRef, useState } from "react";
import type { ReactionId } from "../../shared/room-interactions";
import { RoomInteractionSession, type ContentReactionTarget } from "../lib/room-interactions";

export function usePreviewInteractions({ peerId, displayName }: { peerId: string; displayName: string },
  onReaction: (reaction: ReactionId, target: ContentReactionTarget) => void) {
  const confirmed = useRef(onReaction);
  confirmed.current = onReaction;
  const [session, setSession] = useState<RoomInteractionSession | null>(null);
  useEffect(() => {
    const sender = { peerId, displayName };
    const model = new RoomInteractionSession(message => {
      queueMicrotask(() => {
        if (message.type === "subscribe-room-interactions") model.receive({ type: "room-interactions-ready", serverTime: Date.now() });
        if (message.type === "send-room-interaction") {
          if (message.contentTarget && message.payload.kind === "reaction") confirmed.current(message.payload.reaction, message.contentTarget);
          model.receive({ type: "room-interaction", id: crypto.randomUUID(),
            requestId: message.requestId, occurredAt: Date.now(), sender, payload: message.payload,
            ...(message.contentTarget ? { contentTarget: message.contentTarget } : {}) });
        }
      });
      return true;
    });
    model.authenticated(sender.peerId);
    setSession(model);
    return () => model.close();
  }, [peerId, displayName]);
  return session;
}
