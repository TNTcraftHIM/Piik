/** Export received text only: no invite, peer IDs, reactions or pending sends. */
export function formatChatTranscript(messages: readonly { time: number; author: string; text: string }[]): string {
  const lines = messages.flatMap(({ time, author, text }) => [`[${new Date(time).toISOString()}] ${author}`, text, ""]);
  // Explicit UTF-8 signature and CRLF also work in older Windows text viewers.
  return "\uFEFFPiik chat\r\n\r\n" + lines.join("\r\n");
}
