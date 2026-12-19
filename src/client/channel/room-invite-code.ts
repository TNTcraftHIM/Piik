export function normalizeRoomInviteCode(text: string): string | undefined {
  const match = /^([\d０-９]{3})[ \u3000－-]?([\d０-９]{3})$/.exec(text.trim());
  return match ? (match[1] + match[2]).normalize("NFKC") : undefined;
}
