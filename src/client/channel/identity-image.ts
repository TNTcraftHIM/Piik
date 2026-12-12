import { identityImageSchema } from "./protocol";
import { IDENTITY_IMAGE_URL_BYTES } from "../../shared/core-limits";

export const isIdentityImage = (icon: string): boolean => icon.startsWith("data:");

/** The edit's signal owns the local image, including after decoding succeeds. */
export async function openIdentityImage(file: Blob, signal: AbortSignal): Promise<HTMLImageElement> {
  signal.throwIfAborted();
  const image = new Image();
  const url = URL.createObjectURL(file);
  const release = () => {
    signal.removeEventListener("abort", release);
    image.removeAttribute("src");
    URL.revokeObjectURL(url);
  };
  signal.addEventListener("abort", release, { once: true });
  try {
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("invalid_identity_image");
    return image;
  } catch (error) {
    if (!signal.aborted) release();
    signal.throwIfAborted();
    throw error;
  }
}

export type IdentityCrop = { x: number; y: number; side: number };

/** Encode only the selected square, preserving the existing wire image budget. */
export function encodeIdentityImage(image: HTMLImageElement, { x, y, side }: IdentityCrop): string {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) throw new Error("invalid_identity_image");
  for (const edge of [128, 96, 64]) {
    canvas.width = canvas.height = Math.min(edge, Math.floor(side));
    context.drawImage(image, x, y, side, side, 0, 0, canvas.width, canvas.height);
    // Canvas supplies PNG when this platform cannot encode WebP.
    const picture = canvas.toDataURL("image/webp", .85);
    if (picture.length <= IDENTITY_IMAGE_URL_BYTES && identityImageSchema.safeParse(picture).success) return picture;
  }
  throw new Error("identity_image_too_large");
}
