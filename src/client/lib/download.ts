export type DownloadOutcome = "requested" | "dispatched" | "unconfirmed" | "started" | "saved" | "cancelled" | "failed";
export interface DownloadProgress { received: number; total: number | null }
declare global {
  interface Window {
    piikNativeDownloads?: boolean;
    piikRevealDownload?: (receipt: string) => Promise<"revealed" | "cancelled" | "unavailable" | "failed">;
  }
}
interface DownloadOptions {
  document?: Document;
  signal?: AbortSignal;
  outcome(state: DownloadOutcome): void;
  rememberSaved?(receipt: string): void;
  progress?(progress: DownloadProgress): void;
}

/** Saving belongs to the platform. Only the requesting document observes its result. */
export function downloadBlob(blob: Blob, filename: string, options: DownloadOptions): void {
  const owner = options.document ?? document;
  const view = owner.defaultView as (Window & Pick<typeof globalThis, "URL">) | null;
  if (!view || view.closed) throw new Error("download_unavailable");
  options.signal?.throwIfAborted();
  const native = view.piikNativeDownloads === true;
  // Android's HTTP download manager cannot handle a Blob while the page's save port connects.
  if (!native && view.piikAndroidLauncher) {
    options.outcome("failed");
    return;
  }
  const url = view.URL.createObjectURL(blob);
  const link = owner.createElement("a");
  link.href = url; link.download = filename;
  const close = () => {
    link.removeEventListener("piik-native-download", result);
    view.removeEventListener("pagehide", retire);
    options.signal?.removeEventListener("abort", close);
    link.remove();
  };
  const retire = () => {
    close();
    options.outcome("unconfirmed");
  };
  const result = (event: Event) => {
    const detail: unknown = (event as CustomEvent).detail;
    if (!detail || typeof detail !== "object" || !("status" in detail)) return;
    const state = detail.status;
    if (state === "progress") {
      if (!("received" in detail) || typeof detail.received !== "number" || !Number.isSafeInteger(detail.received) || detail.received < 0
        || !("total" in detail) || (detail.total !== null && (typeof detail.total !== "number" || !Number.isSafeInteger(detail.total) || detail.total < 0))) return;
      options.progress?.({ received: detail.received, total: detail.total });
      return;
    }
    if (state !== "started" && state !== "saved" && state !== "cancelled" && state !== "failed" && state !== "unconfirmed") return;
    if (state !== "started") close();
    if ("piikRemember" in link.dataset && state === "saved" && "receipt" in detail && typeof detail.receipt === "string"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(detail.receipt)) {
      options.rememberSaved?.(detail.receipt);
    }
    options.outcome(state);
  };
  try {
    if (native) {
      link.dataset.piikDownload = "";
      if (options.rememberSaved && typeof view.piikRevealDownload === "function") link.dataset.piikRemember = "";
      link.addEventListener("piik-native-download", result);
      view.addEventListener("pagehide", retire, { once: true });
      options.signal?.addEventListener("abort", close, { once: true });
      link.hidden = true;
      owner.body.append(link);
      options.outcome("requested");
    }
    options.signal?.throwIfAborted();
    link.click();
    if (!native) options.outcome("dispatched");
  } catch (error) { close(); throw error; }
  finally { view.setTimeout(() => view.URL.revokeObjectURL(url), 0); }
}

/** A save whose owner shows only its failure. */
export function saveBlob(blob: Blob, filename: string): Promise<void> {
  return new Promise((resolve, reject) => downloadBlob(blob, filename, { outcome: state => {
    if (state === "failed") reject(new Error("download_failed"));
    else if (state !== "requested" && state !== "started") resolve();
  } }));
}
