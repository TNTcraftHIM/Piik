/** Parse once, including in WebViews that predate URL.canParse. */
export function absoluteURL(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}

/** The names a URL's hostname takes for this device. */
export function isLoopbackHost(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
}
