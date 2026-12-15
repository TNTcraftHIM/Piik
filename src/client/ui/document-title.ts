import { useEffect } from "react";

const BRAND_TITLE = "Piik";

/** Every page and window title: the product name first, then what the page or window shows. */
export function composeDocumentTitle(
  ...parts: Array<string | null | undefined>
): string {
  return [BRAND_TITLE, ...parts.filter(Boolean)].join(" · ");
}

export function usePageTitle(title: string): void {
  useEffect(() => {
    document.title = title;
    return () => {
      document.title = BRAND_TITLE;
    };
  }, [title]);
}
