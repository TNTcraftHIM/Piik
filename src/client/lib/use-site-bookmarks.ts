import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { requestLauncherSite, type ConfirmRedirect } from "./site-address";

const bookmarksSchema = z.object({ bookmarks: z.array(z.object({ id: z.string(), origin: z.string().url(), name: z.string() })) });

/** The App's saved channels. The launcher holds the one list that its directory and App settings show. */
export function useSiteBookmarks(enabled: boolean) {
  const [bookmarks, setBookmarks] = useState<z.infer<typeof bookmarksSchema>["bookmarks"]>();
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const read = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    read.current?.abort();
    const abort = new AbortController();
    read.current = abort;
    void fetch("/api/app-launcher/bookmarks", { cache: "no-store", signal: abort.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        const result = bookmarksSchema.parse(await response.json());
        if (abort.signal.aborted) return;
        setBookmarks(result.bookmarks);
        setLoadError(false);
      })
      .catch(() => { if (!abort.signal.aborted) setLoadError(true); })
      .finally(() => { if (read.current === abort) read.current = null; });
  }, []);
  useEffect(() => {
    if (!enabled) return;
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      read.current?.abort();
    };
  }, [enabled, refresh]);
  async function change(method: "POST" | "DELETE", body?: { id?: string; origin: string; name: string }, id?: string, confirm?: ConfirmRedirect): Promise<void> {
    setBusy(true);
    try {
      const response = method === "POST"
        ? (await requestLauncherSite("bookmarks", body!.origin, origin => ({ ...body!, origin }), confirm)).response
        : await fetch(`/api/app-launcher/bookmarks${id ? `/${encodeURIComponent(id)}` : ""}`, {
          method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
        });
      if (method === "POST" && response.status === 409) throw new Error("bookmark_exists");
      if (!response.ok) throw new Error((await response.json()).detail);
      const result = bookmarksSchema.parse(await response.json());
      read.current?.abort();
      setBookmarks(result.bookmarks);
      setLoadError(false);
    } finally { setBusy(false); }
  }
  return { bookmarks, loadError, busy, refresh, change, reading: () => read.current !== null && !read.current.signal.aborted };
}
