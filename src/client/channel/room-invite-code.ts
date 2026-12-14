export function normalizeRoomInviteCode(text: string): string | undefined {
  const match = /^(\d{3})[ -]?(\d{3})$/.exec(text.trim());
  return match ? match[1] + match[2] : undefined;
}
