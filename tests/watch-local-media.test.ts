import { afterEach, expect, test, vi } from "vitest";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { prepareWatchFile } from "../src/client/channel/watch-media";

const mp4 = Uint8Array.of(0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0);
const mov = Uint8Array.from([...mp4.slice(0, 8), 113, 116, 32, 32, 0, 0, 0, 0]);
function ebml(type: string) {
  return Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x83 + type.length, 0x42, 0x82, 0x80 + type.length,
    ...new TextEncoder().encode(type));
}

function player() {
  vi.stubGlobal("FileReader", class {
    result?: ArrayBuffer;
    onload?: () => void;
    async readAsArrayBuffer(blob: Blob) {
      this.result = await blob.arrayBuffer();
      this.onload?.();
    }
  });
  const video = Object.assign(new EventTarget(), {
    readyState: 2, duration: 20, videoWidth: 480, videoHeight: 270, currentTime: 0, paused: true,
    seekable: { length: 1, start: () => 0, end: () => 20 }, buffered: { length: 0 },
    requestVideoFrameCallback() {}, cancelVideoFrameCallback() {},
    pause: vi.fn(), load: vi.fn(), remove: vi.fn(), removeAttribute: vi.fn(),
  });
  vi.stubGlobal("document", { createElement: () => video });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:local");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  return video;
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

test.each([["video/mp4", mp4], ["video/webm", ebml("webm")]] as const)(
  "a local %s reads only the header and releases the URL with its player", async (type, bytes) => {
    player();
    const file = new File([bytes, new Uint8Array(8192)], "private");
    const slice = vi.spyOn(file, "slice");
    const media = await prepareWatchFile(file, new AbortController().signal);
    expect(slice).toHaveBeenCalledWith(0, 4096);
    expect(media.localFile?.type).toBe(type);
    expect(media.localFile?.size).toBe(file.size);
    expect(URL.createObjectURL).toHaveBeenCalledWith(media.localFile);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    media.close(); media.close();
    expect(media.localFile).toBeUndefined();
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:local");
  });

test("an iPhone's MOV recording is served as the MP4 every viewer's player already reads", async () => {
  player();
  const media = await prepareWatchFile(new File([mov], "IMG_0001.MOV", { type: "video/quicktime" }), new AbortController().signal);
  expect(media.localFile?.type).toBe("video/mp4");
  media.close();
});

test("a renamed Matroska file, mismatched MIME, invalid header and empty file never acquire a URL", async () => {
  player();
  for (const file of [new File([ebml("matroska")], "clip.webm", { type: "video/webm" }),
    new File([mp4], "clip.webm", { type: "video/webm" }), new File([mp4], "audio", { type: "audio/mp4" }),
    new File([mp4.slice(0, 8)], "broken.mp4"), new File([], "empty.mp4")]) {
    await expect(prepareWatchFile(file, new AbortController().signal)).rejects.toThrow("watch_file_unsupported");
  }
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

test("first data without a video frame is unsupported", async () => {
  player().videoWidth = 0;
  await expect(prepareWatchFile(new File([mp4], "clip"), new AbortController().signal)).rejects.toThrow("watch_file_unsupported");
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
});

test("cancellation while the player is loading retires the file", async () => {
  player().readyState = 0;
  const controller = new AbortController();
  const pending = prepareWatchFile(new File([mp4], "clip"), controller.signal);
  await vi.waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledOnce());
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
});

test("a missing file fails without revealing its local error", async () => {
  player();
  const file = new File([mp4], "private");
  vi.spyOn(file, "slice").mockImplementation(() => { throw new Error("private"); });
  await expect(prepareWatchFile(file, new AbortController().signal)).rejects.toThrow("watch_file_unavailable");
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

test("an M4V label requires a real MP4 header and normalizes the shared MIME", async () => {
  player();
  const media = await prepareWatchFile(new File([mp4], "clip.m4v", { type: "video/x-m4v" }), new AbortController().signal);
  expect(media.localFile?.type).toBe("video/mp4");
  media.close();
  for (const bytes of [ebml("webm"), ebml("matroska"), mp4.slice(0, 8)]) {
    await expect(prepareWatchFile(new File([bytes], "clip.m4v", { type: "video/x-m4v" }),
      new AbortController().signal)).rejects.toThrow("watch_file_unsupported");
  }
  expect(URL.createObjectURL).toHaveBeenCalledOnce();
});

test.each(["timeout", "cancel"])("a stalled file header stops on %s without creating a URL", async reason => {
  player();
  vi.useFakeTimers();
  const abort = vi.fn();
  vi.stubGlobal("FileReader", class {
    abort = abort;
    readAsArrayBuffer() {}
  });
  const controller = new AbortController();
  const result = prepareWatchFile(new File([mp4], "clip"), controller.signal).catch(error => error);
  if (reason === "cancel") controller.abort();
  else await vi.advanceTimersByTimeAsync(5_000);
  expect(abort).toHaveBeenCalledOnce();
  expect(await result).toMatchObject(reason === "cancel" ? { name: "AbortError" } : { message: "watch_file_unavailable" });
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

async function fileFailures(includeNetworkAddresses = false) {
  const { events } = JSON.parse(await exportBrowserDebug({ includeNetworkAddresses }));
  return events.filter((entry: { scope: string; event: string }) =>
    entry.scope === "watch" && entry.event === "file-prepare-failed");
}

test("a failed file read never exports the name, source, contents or underlying exception", async () => {
  player();
  const previous = (await fileFailures()).length;
  vi.stubGlobal("FileReader", class {
    error = new DOMException("read-marker content://private.invalid/secret-id", "NotReadableError");
    onerror?: () => void;
    readAsArrayBuffer() { this.onerror?.(); }
  });
  const file = new File(["payload-marker"], "private-name.mp4");
  await expect(prepareWatchFile(file, new AbortController().signal)).rejects.toThrow("watch_file_unavailable");
  for (const detailed of [false, true]) {
    const entries = (await fileFailures(detailed)).slice(previous);
    expect(entries).toHaveLength(1);
    expect(entries[0].details).toEqual({ stage: "header", reason: "read", durationMs: expect.any(Number) });
    expect(JSON.stringify(entries)).not.toMatch(/read-marker|private-name|private[.]invalid|secret-id|payload-marker/);
  }
});

test("a local decode failure reports a category without the media error text", async () => {
  const video = player();
  Object.assign(video, { error: { code: 3, message: "decode-marker https://private.invalid/id" } });
  const previous = (await fileFailures()).length;
  await expect(prepareWatchFile(new File([mp4], "private-name.mp4"), new AbortController().signal))
    .rejects.toThrow("watch_file_unsupported");
  const entries = (await fileFailures(true)).slice(previous);
  expect(entries).toHaveLength(1);
  expect(entries[0].details).toEqual({ stage: "player", reason: "decode", durationMs: expect.any(Number) });
  expect(JSON.stringify(entries)).not.toMatch(/decode-marker|private-name|private[.]invalid/);
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
});

test("a file timeout reports readiness before disposal, while cancellation stays silent", async () => {
  const video = player();
  vi.useFakeTimers();
  video.readyState = 1;
  video.load.mockImplementation(() => { video.readyState = 0; });
  const previous = (await fileFailures()).length;
  const file = new File([mp4], "private-name.mp4");
  const cancelled = new AbortController();
  const first = prepareWatchFile(file, cancelled.signal);
  await vi.advanceTimersByTimeAsync(1);
  cancelled.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(await fileFailures()).toHaveLength(previous);
  video.readyState = 1;
  const failure = expect(prepareWatchFile(file, new AbortController().signal)).rejects.toThrow("watch_file_unavailable");
  await vi.advanceTimersByTimeAsync(5_000);
  await failure;
  const entries = (await fileFailures()).slice(previous);
  expect(entries).toHaveLength(1);
  expect(entries[0].details).toEqual({ stage: "player", reason: "timeout", readyState: 1, durationMs: 5_000 });
  expect(video.readyState).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["recover", "changed", "started", "missing", "sync", "cancel", "timeout"] as const)(
  "a file header retries only a transient failure before loadstart (%s)", async scenario => {
    player();
    vi.useFakeTimers();
    const controller = new AbortController();
    const file = new File([mp4, new Uint8Array(8192)], "clip.mp4", { type: "video/mp4" });
    const slice = vi.spyOn(file, "slice");
    const abort = vi.fn();
    let reads = 0;
    vi.stubGlobal("FileReader", class {
      error = new DOMException("", scenario === "missing" ? "NotFoundError" : "NotReadableError");
      onloadstart?: () => void;
      onload?: () => void;
      onerror?: () => void;
      result = mp4.buffer;
      abort = abort;
      readAsArrayBuffer() {
        if (++reads === 1) {
          if (scenario === "sync") throw new DOMException("", "NotReadableError");
          if (scenario === "started") this.onloadstart?.();
          if (scenario === "timeout") setTimeout(() => this.onerror?.(), 4_900);
          else this.onerror?.();
          if (scenario === "cancel") controller.abort();
        } else if (scenario === "recover") this.onload?.();
        else if (scenario !== "timeout") this.onerror?.();
      }
    });
    const previous = (await fileFailures()).length;
    const pending = prepareWatchFile(file, controller.signal);
    if (scenario === "recover") {
      const media = await pending;
      expect(media.localFile).toBe(file);
      media.close();
    } else {
      const failure = expect(pending).rejects.toMatchObject(scenario === "cancel"
        ? { name: "AbortError" } : { message: "watch_file_unavailable" });
      if (scenario === "timeout") {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(abort).toHaveBeenCalledOnce();
      }
      await failure;
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    }
    const attempts = ["recover", "changed", "timeout"].includes(scenario) ? 2 : 1;
    expect(reads).toBe(attempts);
    expect(slice.mock.calls).toEqual(Array(attempts).fill([0, 4096]));
    expect(await fileFailures()).toHaveLength(previous + (["recover", "cancel"].includes(scenario) ? 0 : 1));
    expect(vi.getTimerCount()).toBe(0);
  },
);
