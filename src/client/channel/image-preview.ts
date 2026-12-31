import { canPreviewImage, type ImageRendition } from "./protocol";

/** A picture as its message names it, whose bytes this page may not hold yet. */
export type PictureInfo = Omit<ImageRendition, "data"> & Partial<Pick<ImageRendition, "data">>;

/** A rendition as an image address. A data URL has no lifetime to end, and pictures of the same bytes share the page's
    memory cache, so a confirmed message draws at once the picture its sending row decoded. Without its bytes the
    address is a blank of the same size, so the picture arrives in place. */
export function renditionUrl(image: PictureInfo): string {
  return image.data === undefined
    ? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${image.width}" height="${image.height}"/>`)}`
    : `data:${image.mediaType};base64,${image.data}`;
}

function encoded(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""));
}

export async function prepareInlineImage(file: File, mediaType: string, budget: number, maxEdge: number, signal?: AbortSignal): Promise<ImageRendition | undefined> {
  signal?.throwIfAborted();
  if (!canPreviewImage(mediaType) || budget < 1) return undefined;
  const image = new Image();
  const url = URL.createObjectURL(file.slice(0, file.size, mediaType));
  let preparedCanvas: HTMLCanvasElement | undefined;
  const prepare = async () => {
    image.src = url;
    await image.decode(); signal?.throwIfAborted();
    const canvas = preparedCanvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    for (const edge of [maxEdge, 640, 320, 160]) {
      const scale = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      signal?.throwIfAborted();
      const encode = (type: string) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, .85));
      let blob = await encode("image/webp");
      // Safari has no WebP encoder and answers with PNG, which holds a photo only at a smaller size. A JPEG has no
      // transparency to lose.
      if (mediaType === "image/jpeg" && blob?.type !== "image/webp") blob = await encode("image/jpeg");
      signal?.throwIfAborted();
      if (blob && blob.size <= budget) {
        const output = new Uint8Array(await blob.arrayBuffer()); signal?.throwIfAborted();
        if (blob.type === mediaType && file.size === output.length) {
          const original = new Uint8Array(await file.arrayBuffer());
          signal?.throwIfAborted();
          if (output.every((byte, index) => byte === original[index])) continue;
        }
        return { data: encoded(output), mediaType: blob.type as ImageRendition["mediaType"], width: canvas.width, height: canvas.height };
      }
    }
  };
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(signal?.reason); });
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([prepare(), cancelled]);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
  finally {
    signal?.removeEventListener("abort", cancel);
    if (signal?.aborted) image.removeAttribute("src");
    if (preparedCanvas) preparedCanvas.width = preparedCanvas.height = 0;
    URL.revokeObjectURL(url);
  }
}
