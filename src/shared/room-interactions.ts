// Room data is transient and bounded. It never describes a media route.
export const MAX_CHAT_CODE_POINTS = 280;
export const REACTION_DURATION_MS = 2400;
export const REACTION_IDS = ["thumbsup", "thumbsdown", "laugh", "clown", "eyeroll", "eyes", "wow", "wave", "heart", "clap", "party", "fire", "star", "sleep", "tomato", "poop"] as const;
export type ReactionId = typeof REACTION_IDS[number];
export const isThrow = (reaction: string): reaction is "tomato" | "poop" => reaction === "tomato" || reaction === "poop";
export const REACTION_GLYPHS: Record<ReactionId, string> = {
  wave: "👋", heart: "❤️", clap: "👏", laugh: "😂", wow: "🤯", party: "🎉",
  fire: "🔥", eyes: "👀", star: "⭐", sleep: "😴", tomato: "🍅", poop: "💩",
  clown: "🤡", eyeroll: "🙄",
  thumbsup: "👍", thumbsdown: "👎",
};
