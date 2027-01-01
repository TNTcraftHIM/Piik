import { afterEach, expect, test, vi } from "vitest";
import { prepareInlineImage, renditionUrl } from "../src/client/channel/image-preview";
import { openIdentityImage } from "../src/client/channel/identity-image";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test("byte-identical and over-budget encodings stay out of history", async () => {
  const file = new File(["abc"], "small.webp", { type: "image/webp" });
  let rendition: Blob = file;
  const encode = vi.fn((callback: BlobCallback, ..._options: unknown[]) => callback(rendition));
  vi.stubGlobal("Image", class { naturalWidth = 1; naturalHeight = 1; async decode() {} });
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage() {} }),
    toBlob: encode }) });
  expect(await prepareInlineImage(file, file.type, 1024, 1280)).toBeUndefined();
  // Every source format gets the same compact picture; a PNG of a photo would only fit at a smaller size.
  expect(encode).toHaveBeenLastCalledWith(expect.any(Function), "image/webp", .85);
  rendition = new Blob(["xyz"], { type: "image/png" });
  expect(await prepareInlineImage(file, file.type, rendition.size, 1280)).toMatchObject({ data: btoa("xyz"), mediaType: "image/png" });
  expect(await prepareInlineImage(file, file.type, rendition.size - 1, 1280)).toBeUndefined();
});

test("a photo keeps its large preview where the browser cannot encode WebP", async () => {
  const encode = vi.fn((callback: BlobCallback, type: string) => callback(type === "image/jpeg"
    ? new Blob(["photo"], { type }) : new Blob(["a much larger picture"], { type: "image/png" })));
  vi.stubGlobal("Image", class { naturalWidth = 4000; naturalHeight = 3000; async decode() {} });
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage() {} }), toBlob: encode }) });
  expect(await prepareInlineImage(new File(["original"], "photo.jpg"), "image/jpeg", 8, 1280))
    .toMatchObject({ mediaType: "image/jpeg", width: 1280, height: 960 });
  encode.mockClear();
  expect(await prepareInlineImage(new File(["original"], "drawing.png"), "image/png", 8, 1280)).toBeUndefined();
  expect(encode.mock.calls.every(([, type]) => type === "image/webp")).toBe(true);
});

test("unsupported input and cancelled work cannot begin image decoding", async () => {
  const image = vi.fn(); vi.stubGlobal("Image", image);
  expect(await prepareInlineImage(new File(["<svg/>"], "unsafe.svg"), "image/svg+xml", 65536, 1280)).toBeUndefined();
  const request = new AbortController(); request.abort();
  await expect(prepareInlineImage(new File(["bytes"], "image.png"), "image/png", 65536, 1280, request.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(image).not.toHaveBeenCalled();
});

test("cancelling a pending decode retires its URL and ignores a late result", async () => {
  const file = new File(["synthetic image"], "image.png", { type: "image/png" });
  const request = new AbortController();
  const create = vi.spyOn(URL, "createObjectURL");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const removeAttribute = vi.fn();
  const createElement = vi.fn();
  let decoded!: () => void;
  const pendingDecode = new Promise<void>(resolve => { decoded = resolve; });
  vi.stubGlobal("Image", class { decode() { return pendingDecode; } removeAttribute = removeAttribute; });
  vi.stubGlobal("document", { createElement });

  const preview = prepareInlineImage(file, file.type, 1024, 1280, request.signal);
  const cancelled = expect(preview).rejects.toMatchObject({ name: "AbortError" });
  request.abort();
  await cancelled;
  expect(removeAttribute).toHaveBeenCalledExactlyOnceWith("src");
  expect(revoke).toHaveBeenCalledExactlyOnceWith(create.mock.results[0].value);

  decoded();
  await pendingDecode;
  expect(createElement).not.toHaveBeenCalled();
});

test("a preview address uses its rendition's format without claiming to be the original", () => {
  const image = { data: btoa("preview bytes"), mediaType: "image/webp" as const, width: 2048, height: 1024 };
  expect(renditionUrl(image)).toBe(`data:image/webp;base64,${btoa("preview bytes")}`);
});

test("retiring an identity edit revokes the decode URL before a late result", async () => {
  const request = new AbortController();
  const create = vi.spyOn(URL, "createObjectURL");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const detachImage = vi.fn();
  let finishDecode!: () => void;
  const decode = new Promise<void>(resolve => { finishDecode = resolve; });
  vi.stubGlobal("Image", class { decode() { return decode; } removeAttribute = detachImage; });
  const result = openIdentityImage(new Blob(["synthetic image"], { type: "image/png" }), request.signal);
  request.abort();
  expect(detachImage).toHaveBeenCalledExactlyOnceWith("src");
  expect(revoke).toHaveBeenCalledExactlyOnceWith(create.mock.results[0].value);

  finishDecode();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(revoke).toHaveBeenCalledOnce();
});
