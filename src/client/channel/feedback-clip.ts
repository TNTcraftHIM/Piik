import { z } from "zod";

export const feedbackClipSchema = z.object({
  name: z.string().min(1),
  data: z.string().min(4).regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(data => data.length % 4 === 0),
}).strict();
export type FeedbackClip = z.infer<typeof feedbackClipSchema>;

export function feedbackClipBytes(clip: FeedbackClip): ArrayBuffer {
  return Uint8Array.from(atob(clip.data), character => character.charCodeAt(0)).buffer;
}

/** Validate local bytes before the preference owner replaces either sound slot. */
export async function validateCustomFeedbackClip(file: File): Promise<FeedbackClip> {
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
    await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(bytes.slice(0));
  } catch { throw new Error("feedback_clip_invalid"); }
  return { name: file.name || "Audio", data: btoa(Array.from(new Uint8Array(bytes), byte => String.fromCharCode(byte)).join("")) };
}
