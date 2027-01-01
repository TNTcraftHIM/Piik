import { useEffect } from "react";

const BRAND_TITLE = "Piik";

/** A main window names the one thing it shows, then the product, as in "Document - App".
 * Tabs and taskbars cut a title from its end, so the part that tells windows apart leads, after the mark that something
 * unread waits there. */
export function composeDocumentTitle(name?: string | null, unread = false): string {
  return (unread ? "• " : "") + (name && name !== BRAND_TITLE ? `${name} - ${BRAND_TITLE}` : BRAND_TITLE);
}

export function usePageTitle(title: string): void {
  useEffect(() => {
    document.title = title;
    return () => {
      document.title = BRAND_TITLE;
    };
  }, [title]);
}
