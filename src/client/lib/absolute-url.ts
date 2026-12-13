/** Parse once, including in WebViews that predate URL.canParse. */
export function absoluteURL(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}
