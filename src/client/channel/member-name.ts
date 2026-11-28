import { identityHash } from "../lib/identity-hash";
import { say } from "../ui/copy";

const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function memberTag(id: string): string {
  const hash = identityHash(id);
  let tag = "";
  for (let offset = 15; offset >= 0; offset -= 5) tag += alphabet[(hash >>> offset) & 31];
  return `#${tag}`;
}

/** The short tag is a display cue. The member ID still owns identity. */
export function memberName(id: string, name: string | undefined, distinguish = false): string {
  if (name === undefined) return say("conversation.user");
  if (name && !distinguish) return name;
  return `${name || say("channel.people.guest")} ${memberTag(id)}`;
}

/**
 * The same person where a seat is all the room there is. A label fits the place it stands in:
 * a name stands alone and an unnamed member is their tag, and the whole name stays in the hint.
 */
export function memberSeatName(id: string, name: string | undefined): string {
  return name === "" ? memberTag(id) : memberName(id, name);
}

export function duplicateMemberNames(people: readonly { name: string }[]): Set<string> {
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const { name } of people) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}
