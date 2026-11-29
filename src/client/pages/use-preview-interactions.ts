import { useEffect, useRef, useState } from "react";
import { REACTION_IDS } from "../../shared/room-interactions";
import { createOpaqueId } from "../lib/opaque-id";
import { RoomInteractionSession, type ContentReactionTarget } from "../lib/room-interactions";

export function usePreviewInteractions({ peerId, displayName }: { peerId: string; displayName: string },
  onReaction: (reaction: typeof REACTION_IDS[number], target: ContentReactionTarget) => void) {
  const confirmed = useRef(onReaction);
  confirmed.current = onReaction;
  const [session, setSession] = useState<RoomInteractionSession | null>(null);
  useEffect(() => {
    const sender = { peerId, role: "host" as const, displayName };
    const model = new RoomInteractionSession(message => {
      queueMicrotask(() => {
        if (message.type === "subscribe-room-interactions") model.receive({ type: "room-interactions-ready", serverTime: Date.now() });
        if (message.type === "send-room-interaction") {
          if (message.contentTarget && message.payload.kind === "reaction") confirmed.current(message.payload.reaction, message.contentTarget);
          model.receive({ type: "room-interaction", id: createOpaqueId(),
            requestId: message.requestId, occurredAt: Date.now(), sender, payload: message.payload,
            ...(message.contentTarget ? { contentTarget: message.contentTarget } : {}) });
        }
      });
      return true;
    }, Date.now, REACTION_IDS);
    model.authenticated(sender.peerId);
    setSession(model);
    return () => model.close();
  }, [peerId, displayName]);
  return session;
}
