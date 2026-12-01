import type { OutgoingFrames } from "../../prototype/channel-browser/pkg/piik_channel_browser";

// A fixture acting as the writer consumes the real encoder cursor.
export function* framesOf(reply: OutgoingFrames) {
  while (!reply.finished()) yield reply.next_frame()!;
}
export function emittedFrames(effect: { type: string; frames?: OutgoingFrames }): Uint8Array[] {
  if (effect.type !== "send_reply" || !effect.frames) return [];
  try { return [...framesOf(effect.frames)]; }
  finally { effect.frames.free(); }
}
