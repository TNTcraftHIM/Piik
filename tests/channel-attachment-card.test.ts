import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelMessageAttachments, SendingMessageAttachments } from "../src/client/channel/components/ChannelMessageAttachments";
import { ChannelAttachments } from "../src/client/channel/attachments";
import * as hosting from "../src/client/channel/hosting";
import { FileStore } from "../src/client/channel/file-store";
import { stubTransferStorage } from "./fixtures/transfer-storage";
import type { ChannelCommand, ChannelRoom, ImageRendition } from "../src/client/channel/protocol";
import * as download from "../src/client/lib/download";
import { setCopy, t } from "../src/client/ui/copy";
import { SurfaceDocument } from "../src/client/ui/panel-window";
import { mountReactDOM } from "./fixtures/react-dom";

beforeEach(() => setCopy({ lang: "zh" }));

function renderCard(availability: boolean | undefined, busy = false, error: string | null = null, mediaType = "image/png", savedCopy = false,
  inlineImage?: ImageRendition) {
  const client = {
    subscribe: () => () => {},
    status: () => ({ busy, error }),
    progress: () => undefined,
    hasSavedCopy: () => savedCopy,
    originalAvailability: () => availability,
    pictures: () => ({ get: () => undefined }),
  };
  const card = createElement(ChannelMessageAttachments, {
    client: client as unknown as ChannelAttachments,
    roomId: "room",
    messageSeq: 10,
    files: [{ id: "image", name: "room.png", mediaType, size: 1024, sha256: "0".repeat(64) }],
    renditions: inlineImage && { image: inlineImage },
  });
  const value = savedCopy ? { defaultView: { piikRevealDownload: async () => "revealed" } } as unknown as Document : null;
  return renderToStaticMarkup(createElement(SurfaceDocument.Provider, { value }, card));
}

describe("attachment original availability", () => {
  it("draws an image with its rendition alone and leaves the original's state to the viewer", () => {
    const markup = renderCard(false, false, null, "image/png", false, { data: "", mediaType: "image/png", width: 1280, height: 720 });
    expect(markup).toContain('class="c3-attachment is-image"');
    expect(markup.match(/<button\b/g)).toHaveLength(1);
    expect(markup).not.toContain("1 KiB");
    expect(markup).not.toContain(t("zh", "channel.attachment.away"));
  });

  it("draws a message's pictures first as one album in Signal's layouts, the fifth tile counting the rest", () => {
    const pictures = Array.from({ length: 7 }, (_, index) => ({ id: `picture-${index}`, name: `picture-${index}.png`, mediaType: "image/png", size: 1024, sha256: "0".repeat(64) }));
    const notes = { id: "notes", name: "notes.txt", mediaType: "text/plain", size: 10, sha256: "1".repeat(64) };
    const renditions = Object.fromEntries(pictures.map(({ id }) => [id, { data: "", mediaType: "image/webp" as const, width: 640, height: 480 }]));
    const files = [pictures[0], notes, ...pictures.slice(1)];
    const client = { subscribe: () => () => {}, status: () => ({ busy: false, error: null }), progress: () => null,
      hasSavedCopy: () => false, originalAvailability: () => undefined, pictures: () => ({ get: () => undefined }) } as unknown as ChannelAttachments;
    const markup = renderToStaticMarkup(createElement(ChannelMessageAttachments, { client, roomId: "room", messageSeq: 10, files, renditions }));
    expect(markup).toContain('class="c3-attachment is-album"');
    expect(markup).toContain('data-layout="5"');
    expect([...markup.matchAll(/<button type="button" class="c3-album-tile"[^>]*aria-label="([^"]*)"/g)].map(([, label]) => label)).toEqual([
      ...pictures.slice(0, 4).map(({ name }) => t("zh", "channel.attachment.openImage", { name })),
      t("zh", "channel.attachment.openImageAndMore", { name: "picture-4.png", count: "2" }),
    ]);
    expect(markup).toContain('<span class="c3-album-more" aria-hidden="true">+2</span>');
    expect(markup.indexOf("c3-album")).toBeLessThan(markup.indexOf("notes.txt"));
    const sending = renderToStaticMarkup(createElement(SendingMessageAttachments, {
      files: files.map(({ id, name, size }) => ({ id, name, size })), renditions }));
    expect(sending).toContain('data-layout="5"');
    expect(sending).toContain("notes.txt");
    expect(sending).not.toContain("<button");
  });

  it("tries a new rendition for an attachment whose previous preview failed", async () => {
    const { root, container } = mountReactDOM();
    const client = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
    const files = [{ id: "image", name: "test.png", mediaType: "image/png", size: 5, sha256: "0".repeat(64) }];
    const render = (data: string) => act(() => root.render(createElement(ChannelMessageAttachments, {
      roomId: "room", messageSeq: 10, client, files, renditions: { image: { data, mediaType: "image/png", width: 4, height: 3 } },
    })));
    try {
      await render(btoa("broken"));
      const image = container.getElementsByTagName("img")[0];
      const fail = vi.mocked(image.addEventListener).mock.calls.find(([type]) => type === "error")![1] as (event: object) => void;
      await act(() => fail({ type: "error", target: image }));
      expect(container.getElementsByTagName("img")).toHaveLength(0);
      await render(btoa("replacement"));
      expect(container.getElementsByTagName("img")[0]?.getAttribute("src")).toBe(`data:image/png;base64,${btoa("replacement")}`);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it.each(["close", "replace", "retry", "unmount"] as const)("loads the original of an opened picture once, across %s", async action => {
    const { root, container, dispatch } = mountReactDOM();
    Object.assign(container.ownerDocument!, { body: container });
    const client = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
    vi.spyOn(client, "originalAvailability").mockReturnValue(true);
    const content = vi.spyOn(client, "content").mockImplementation(async (_key, file) => new File(["image"], file.name));
    vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ initializeRuntime: async () => {}, attachment_media_type: () => "image/png" } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const decode = vi.fn(async () => {});
    if (action === "retry") decode.mockRejectedValueOnce(new Error("image_decode_failed"));
    else decode.mockReturnValue(pending);
    vi.stubGlobal("Image", class { src = ""; removeAttribute() {} decode = decode; });
    let count = 0;
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:original-" + ++count);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const render = (sha = "0") => act(() => root.render(createElement(ChannelMessageAttachments, {
      client, roomId: "room", messageSeq: 10,
      files: [{ id: "same", name: "same.png", mediaType: "image/png", size: 5, sha256: sha.repeat(64) }],
      renditions: { same: { data: btoa("small"), mediaType: "image/png", width: 4, height: 3 } },
    })));
    const click = (label: string) => {
      const button = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label")?.startsWith(label));
      expect(button).toBeDefined();
      dispatch("click", button);
    };
    const open = () => act(async () => click(t("zh", "channel.attachment.openImage", { name: "same.png" })));
    const close = () => act(() => {
      const dialog = container.getElementsByTagName("dialog")[0];
      const listener = vi.mocked(dialog.addEventListener).mock.calls.find(([name]) => name === "close")![1] as (event: object) => void;
      listener({ type: "close", target: dialog });
    });
    try {
      await render();
      expect(content).not.toHaveBeenCalled();
      await open();
      if (action === "unmount") {
        await act(async () => { release(); await pending; });
        await act(() => root.unmount());
        expect(revoke.mock.calls.flat()).toEqual(create.mock.results.map(result => result.value));
        expect(create).toHaveBeenCalledOnce();
        return;
      }
      expect(content).toHaveBeenCalledTimes(1);
      const signal = content.mock.calls[0][2];
      expect(decode).toHaveBeenCalledOnce();
      decode.mockResolvedValue(undefined);
      if (action === "replace") await render("1");
      else {
        await close();
        expect(container.getElementsByTagName("dialog")).toHaveLength(0);
        await open();
      }
      if (action !== "retry") expect(signal.aborted).toBe(true);
      expect(revoke.mock.calls).toEqual([["blob:original-1"]]);
      await act(async () => { release(); await pending; });
      expect(content).toHaveBeenCalledTimes(2);
      expect(content.mock.calls[1][1]).toMatchObject({ id: "same", sha256: (action === "replace" ? "1" : "0").repeat(64) });
      expect(container.getElementsByTagName("img")[0].getAttribute("src")).toBe("blob:original-2");
      await act(() => root.unmount());
      expect(revoke.mock.calls).toEqual([["blob:original-1"], ["blob:original-2"]]);
    } finally { release(); await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("loads an opened picture's original once its sender is back", async () => {
    const { root, container, dispatch } = mountReactDOM();
    Object.assign(container.ownerDocument!, { body: container });
    const client = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
    const availability = vi.spyOn(client, "originalAvailability").mockReturnValue(false);
    const content = vi.spyOn(client, "content").mockReturnValue(new Promise(() => {}));
    const render = () => act(() => root.render(createElement(ChannelMessageAttachments, {
      client, roomId: "room", messageSeq: 10,
      files: [{ id: "image", name: "image.png", mediaType: "image/png", size: 5, sha256: "0".repeat(64) }],
      renditions: { image: { data: btoa("small"), mediaType: "image/png", width: 4, height: 3 } },
    })));
    const away = t("zh", "channel.attachment.sourceUnavailable");
    try {
      await render();
      await act(() => dispatch("click", container.getElementsByTagName("button")[0]));
      expect(container.textContent).toContain(away);
      expect(content).not.toHaveBeenCalled();
      availability.mockReturnValue(true);
      await render();
      expect(content).toHaveBeenCalledOnce();
      expect(container.textContent).not.toContain(away);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("keeps a viewed original with its picture while the viewer steps on, and a step cancels only a load in flight", async () => {
    const { root, container, dispatch } = mountReactDOM();
    const page = container.ownerDocument!;
    Object.assign(page, { body: container });
    const create = vi.mocked(page.createElement).getMockImplementation()!;
    vi.mocked(page.createElement).mockImplementation(tag => Object.assign(create(tag), { contains: () => false }));
    const client = new ChannelAttachments(vi.fn(), { setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn() });
    vi.spyOn(client, "originalAvailability").mockReturnValue(true);
    let loading: AbortSignal | undefined;
    const verified = { size: 5, slice: () => verified, arrayBuffer: async () => new ArrayBuffer(12) };
    const content = vi.spyOn(client, "content").mockResolvedValueOnce(verified as unknown as File)
      .mockImplementationOnce((_key, _file, signal) => new Promise((_resolve, reject) => {
        loading = signal;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
    vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ initializeRuntime: async () => {}, attachment_media_type: () => "image/png" } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
    const decode = vi.fn(async () => {});
    vi.stubGlobal("Image", class { src = ""; removeAttribute() {} decode = decode; });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:first-original");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const files = ["first", "second"].map(id => ({ id, name: `${id}.png`, mediaType: "image/png", size: 5, sha256: "0".repeat(64) }));
    const renditions = Object.fromEntries(files.map(({ id }) => [id, { data: btoa(id), mediaType: "image/webp" as const, width: 4, height: 3 }]));
    const click = async (label: string) => {
      const button = Array.from(container.getElementsByTagName("button")).find(node => node.getAttribute("aria-label")?.startsWith(label));
      expect(button).toBeDefined();
      await act(async () => { dispatch("click", button); await new Promise(resolve => setTimeout(resolve)); });
    };
    const viewer = () => Array.from(container.getElementsByTagName("dialog")[0].getElementsByTagName("img"), image => image.getAttribute("src"));
    const album = () => Array.from(container.getElementsByTagName("img"), image => image.getAttribute("src")).slice(0, 2);
    try {
      await act(() => root.render(createElement(ChannelMessageAttachments, { client, roomId: "room", messageSeq: 10, files, renditions })));
      await click(t("zh", "channel.attachment.openImage", { name: "first.png" }));
      expect(viewer()).toEqual(["blob:first-original"]);
      expect(album()).toEqual(["blob:first-original", `data:image/webp;base64,${btoa("second")}`]);

      await click(t("zh", "channel.imageDialog.next"));
      expect(loading?.aborted).toBe(false);
      await click(t("zh", "channel.imageDialog.previous"));
      expect(loading?.aborted).toBe(true);
      expect(viewer()).toEqual(["blob:first-original"]);
      expect(content).toHaveBeenCalledTimes(2);
      expect(revoke).not.toHaveBeenCalled();
      // Clearing the open preview during decode must retire the candidate, even if decode later succeeds.
      let finish!: () => void;
      decode.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      vi.mocked(URL.createObjectURL).mockReturnValueOnce("blob:pending");
      content.mockImplementationOnce(async (_key, _file, signal) => {
        loading = signal;
        return verified as unknown as File;
      });
      await click(t("zh", "channel.imageDialog.next"));
      expect(loading?.aborted).toBe(false);
      await act(() => root.render(createElement(ChannelMessageAttachments, { client, roomId: "room", messageSeq: 10, files,
        renditions: { first: renditions.first } })));
      expect(container.getElementsByTagName("dialog")).toHaveLength(0);
      expect(loading?.aborted).toBe(true);
      expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:pending");
      await act(async () => { finish(); });
      expect(container.getElementsByTagName("dialog")).toHaveLength(0);
      await click(t("zh", "channel.attachment.openImage", { name: "first.png" }));
      await act(() => root.render(createElement(ChannelMessageAttachments, { client, roomId: "room", messageSeq: 10, files })));
      expect(viewer()).toEqual(["blob:first-original"]);
      expect(revoke).toHaveBeenCalledTimes(1);
      await act(() => root.unmount());
      expect(revoke.mock.calls).toEqual([["blob:pending"], ["blob:first-original"]]);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("offers the ordinary download for an unfamiliar image subtype", () => {
    const markup = renderCard(true, false, null, "image/x-piik-test");
    expect(markup.match(/<button\b/g)).toHaveLength(1);
    expect(markup).toContain(t("zh", "channel.attachment.download"));
    expect(markup).not.toContain('disabled=""');
  });

  it("keeps the filename and size when the original is unavailable", () => {
    const markup = renderCard(false);
    expect(markup).toContain("room.png");
    expect(markup).toContain("1 KiB");
    expect(markup.match(/<button\b[^>]* disabled=""/g)).toHaveLength(2);
    expect(markup).toContain(t("zh", "channel.attachment.away"));
  });

  it.each([undefined, true])("leaves both actions available when availability is %s", availability => {
    const markup = renderCard(availability);
    expect(markup).not.toContain('disabled=""');
    expect(markup).not.toContain(t("zh", "channel.attachment.away"));
  });

  it.each(["file", "file resumed", "card original", "viewer original", "viewer download", "closed viewer"] as const)(
    "keeps a source-less receiving plan cancellable (%s)", async scenario => {
      const { root, container, dispatch } = mountReactDOM();
      Object.assign(container.ownerDocument!, { body: container });
      stubTransferStorage({ getFileHandle: async () => ({ createWritable: async () => ({ write: async () => {}, abort: async () => {} }) }),
        removeEntry: async () => {} });
      vi.spyOn(FileStore.prototype, "list").mockResolvedValue([]);
      const command = vi.fn(async (_event: ChannelCommand) => {});
      const cancelDownload = vi.fn();
      const client = new ChannelAttachments(command, {
        setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload, written: vi.fn(),
      });
      const key = { roomId: "room", messageSeq: 10, attachmentId: "file" };
      const image = !scenario.startsWith("file"), viewer = image && scenario !== "card original";
      const file = { id: key.attachmentId, name: image ? "room.png" : "room.bin", size: 1024, sha256: "0".repeat(64),
        mediaType: image ? "image/png" : "application/octet-stream" };
      const room = { id: key.roomId, available: true, reading: true, can: ["read"], historyLineage: crypto.randomUUID(),
        delivery: { hostSessionId: "writer", bindingId: "binding" } } as ChannelRoom;
      const scope = { domainId: "site", userId: "reader" };
      const plan = { ...key, attachment: file, authorId: crypto.randomUUID(), receiving: true, sourceId: null, upstream: null, downstream: [] };
      const button = (label: string) => Array.from(container.getElementsByTagName("button"))
        .find(node => node.getAttribute("aria-label")?.startsWith(label));
      const click = async (label: string) => {
        const target = button(label);
        expect(target, label).toBeDefined();
        expect(target?.hasAttribute("disabled")).toBe(false);
        expect(target?.getAttribute("aria-disabled")).not.toBe("true");
        await act(async () => { dispatch("click", target); });
      };
      client.update("reader", scope, [], [room]);
      const stop = client.observe(key);
      try {
        await act(() => root.render(createElement(ChannelMessageAttachments, {
          client, ...key, files: [file],
          renditions: viewer ? { file: { data: btoa("preview"), mediaType: "image/png", width: 4, height: 3 } } : undefined,
        })));
        if (viewer) await click(t("zh", "channel.attachment.openImage", { name: file.name }));
        if (scenario !== "viewer original") await click(t("zh", scenario === "card original" ? "channel.attachment.viewImage"
          : image ? "channel.attachment.downloadOriginal" : "channel.attachment.download"));
        const closeViewer = () => act(() => {
          const dialog = container.getElementsByTagName("dialog")[0];
          const close = vi.mocked(dialog.addEventListener).mock.calls.find(([name]) => name === "close")![1];
          if (typeof close !== "function") throw new Error("missing dialog close handler");
          close.call(dialog, Object.defineProperty(new Event("close"), "target", { value: dialog }));
        });
        const observation = command.mock.calls.map(([event]) => event).findLast(event => event.type === "observe_files");
        if (!observation || observation.type !== "observe_files") throw new Error("missing file observation");
        if (scenario === "file resumed") {
          await act(async () => {
            client.update("reader", scope, [{ ...plan, sourceId: "sender", upstream: "sender" }], [room]);
            client.write(key, 0, new Uint8Array(256));
          });
        }
        await act(async () => client.update("reader", scope, [plan], [{ ...room,
          fileAvailability: { observationId: observation.observationId, available: [false] },
        }]));
        if (scenario === "closed viewer") {
          await closeViewer();
          expect(container.getElementsByTagName("dialog")).toHaveLength(0);
        }
        expect(client.originalAvailability(key, file)).toBe(false);
        expect(container.textContent).toContain(t("zh", "channel.attachment.waitingSource"));
        if (scenario === "file resumed") expect(container.textContent).toContain("25%");
        expect.soft(container.textContent).not.toContain(t("zh", "channel.attachment.away"));
        if (scenario !== "viewer original") await click(t("zh", scenario === "card original" ? "channel.attachment.cancelImageLoading"
          : "channel.attachment.cancelDownload"));
        // The open viewer still asks for the original itself.
        if (scenario.startsWith("viewer")) await closeViewer();
        expect(cancelDownload).toHaveBeenCalledExactlyOnceWith(key);
        expect(client.progress(key)).toBeNull();
        expect(command.mock.calls.filter(([event]) => event.type === "file_receive").map(([event]) =>
          event.type === "file_receive" && event.enabled)).toEqual([true, false]);
      } finally {
        stop();
        await act(() => root.unmount());
        client.reset();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
  );

  it("keeps cancellation available after the sender leaves an active transfer", () => {
    const markup = renderCard(false, true);
    expect(markup.match(/<button\b[^>]* disabled=""/g)).toHaveLength(1);
    expect(markup).toContain(t("zh", "channel.attachment.cancelDownload"));
    expect(markup).not.toContain(t("zh", "channel.attachment.away"));
  });

  it.each([undefined, true])("labels the actionable retry with the filename when availability is %s", availability => {
    const markup = renderCard(availability, false, "file_transfer_interrupted");
    expect(markup).toContain(`aria-label="${t("zh", "common.retry")}、room.png"`);
    expect(markup).toContain(t("zh", "channel.attachment.transferInterrupted"));
    expect(markup).not.toContain('disabled=""');
  });

  it("keeps an interruption visible while the original is unavailable", () => {
    const markup = renderCard(false, false, "file_transfer_interrupted");
    expect(markup).toContain(t("zh", "channel.attachment.transferInterrupted"));
    expect(markup).toContain(t("zh", "channel.attachment.away"));
    expect(markup).not.toContain(t("zh", "common.retry"));
  });

  it("shows a failed read even while the source is available, and clears it on retry", async () => {
    const { root, container, dispatch } = mountReactDOM();
    const client = new ChannelAttachments(vi.fn(), {
      setFiles: vi.fn(), startDownload: vi.fn(), cancelDownload: vi.fn(), written: vi.fn(),
    });
    vi.spyOn(client, "originalAvailability").mockReturnValue(true);
    const failure = new Error("file_source_unavailable");
    vi.spyOn(client, "content")
      .mockRejectedValueOnce(failure)
      .mockImplementationOnce((_key, _file, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }))
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(new File(["test"], "room.png", { type: "image/png" }));
    const send = vi.spyOn(download, "downloadBlob").mockImplementation((_blob, _name, options) => options?.outcome?.("dispatched"));
    const click = async (label: string) => {
      const button = Array.from(container.getElementsByTagName("button"))
        .find(node => node.getAttribute("aria-label")?.startsWith(label));
      expect(button).toBeDefined();
      expect(button?.hasAttribute("disabled")).toBe(false);
      await act(async () => { dispatch("click", button); });
    };
    const message = t("zh", "channel.attachment.sourceUnavailable");
    try {
      await act(() => root.render(createElement(ChannelMessageAttachments, {
        client, roomId: "room", messageSeq: 10,
        files: [{ id: "image", name: "room.png", mediaType: "image/png", size: 4, sha256: "0".repeat(64) }],
      })));
      await click(t("zh", "channel.attachment.viewImage"));
      expect(container.textContent).toContain(message);
      await click(t("zh", "channel.attachment.viewImage"));
      expect(container.textContent).not.toContain(message);
      await click(t("zh", "channel.attachment.cancelImageLoading"));

      await click(t("zh", "channel.attachment.downloadOriginal"));
      expect(container.textContent).toContain(message);
      await click(t("zh", "common.retry"));
      expect(send).toHaveBeenCalledOnce();
      expect(container.textContent).toBe(`room.png4 B${t("zh", "channel.attachment.downloadOriginal")}${t("zh", "channel.attachment.viewImage")}`);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("keeps a failed native save visible when the sender leaves", () => {
    const markup = renderCard(false, false, "download_failed");
    expect(markup).toContain(t("zh", "channel.attachment.saveFailed"));
    expect(markup).toContain(t("zh", "channel.attachment.away"));
  });

  it("keeps a failed transfer visible when the sender leaves", () => {
    const markup = renderCard(false, false, "file_storage_full");
    expect(markup).toContain(t("zh", "channel.attachment.storageFull"));
    expect(markup).toContain(t("zh", "channel.attachment.away"));
  });

  it("offers to locate a saved file while its sender is unavailable and retires the action if the file is missing", () => {
    const savedMarkup = renderCard(false, false, null, "application/octet-stream", true);
    expect(savedMarkup).toContain(t("zh", "channel.attachment.revealSaved"));
    expect(savedMarkup).not.toContain('disabled=""');
    expect(savedMarkup).not.toContain(t("zh", "channel.attachment.away"));
    const markup = renderCard(false, false, "saved_copy_missing", "application/octet-stream");
    expect(markup).toContain(t("zh", "channel.attachment.savedCopyMissing"));
    expect(markup).toContain(t("zh", "channel.attachment.away"));
    expect(markup).not.toContain(t("zh", "channel.attachment.revealSaved"));
    expect(markup).toContain('disabled=""');
    const availableMarkup = renderCard(true, false, "saved_copy_missing");
    expect(availableMarkup).toContain(t("zh", "channel.attachment.savedCopyMissing"));
    expect(availableMarkup).not.toContain('disabled=""');
  });
});

it("a zoomed original that fails to render leaves the next album picture reachable", async () => {
  const { ChannelImageDialog } = await import("../src/client/channel/components/ChannelImageDialog");
  const { root, container, dispatch } = mountReactDOM();
  Object.assign(container.ownerDocument!, { body: container });
  const onStep = vi.fn();
  const draw = (src: string) => act(() => root.render(createElement(ChannelImageDialog, {
    src, name: "sample.png", navigation: { position: 1, total: 2, onStep }, onClose: vi.fn(),
  })));
  const next = () => Array.from(container.getElementsByTagName("button")).find(b => b.getAttribute("aria-label") === t("zh", "channel.imageDialog.next"));
  try {
    await draw("blob:thumbnail");
    expect(next()).toBeDefined();
    const zoom = container.getElementsByTagName("img")[0].parentNode!;
    const scrollTo = vi.fn();
    Object.assign(zoom.parentNode!, { scrollTo, scrollWidth: 800, scrollHeight: 600, clientWidth: 400, clientHeight: 300 });
    await act(() => dispatch("click", zoom));
    expect(scrollTo).toHaveBeenCalledWith(200, 150);
    await draw("blob:original");
    expect(next()).toBeUndefined();
    const image = container.getElementsByTagName("img")[0];
    const fail = vi.mocked(image.addEventListener).mock.calls.find(([name]) => name === "error")![1] as (event: object) => void;
    await act(() => fail({ type: "error", target: image }));
    expect(container.textContent).toContain(t("zh", "channel.imageDialog.loadFailed"));
    expect(next()).toBeDefined();
    await act(() => dispatch("click", next()));
    expect(onStep).toHaveBeenCalledWith(1);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
