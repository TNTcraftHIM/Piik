import { roomAddress } from "./navigation";

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function normalizeRoomInviteCode(text: string): string | undefined {
  const code = text.replace(/[\s-]/g, "");
  if (!/^[a-z0-9]{12}$/i.test(code)) return;
  const upper = code.toUpperCase();
  return [...upper].every(char => alphabet.includes(char)) ? upper : undefined;
}

export async function roomInviteCode(roomId: string, url: string): Promise<string | undefined> {
  if (!roomId || !globalThis.crypto?.subtle) return;
  try {
    const { room, invite } = roomAddress(new URL(url).hash);
    if (room !== roomId || !invite) return;
    const bytes = new TextEncoder().encode(`piik-room-invite-code-v1\0${roomId}\0${invite}`);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const first = new DataView(digest).getBigUint64(0);
    let code = "";
    for (let shift = 59n; shift >= 4n; shift -= 5n) code += alphabet[Number((first >> shift) & 31n)];
    return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
  } catch {
    return undefined;
  }
}
