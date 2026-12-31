let last = 0;

/** UUIDv7 makes IDs allocated by this page sort in creation order, even if two pickers finish in reverse. */
export function newShareId(): string {
  last = Math.max(Date.now(), last + 1);
  const time = last.toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`;
}
