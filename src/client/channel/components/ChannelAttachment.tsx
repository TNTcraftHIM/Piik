import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { Glyph } from "../../ui/icons";
import { joinItems, useCopy } from "../../ui/copy";
import { canPreviewImage, fileKeyString, type ChannelAttachment as Attachment, type ChannelFileKey } from "../protocol";
import { attachmentDownloadDocument, type ChannelAttachments, fileSize, isNativeSavePending } from "../attachments";
import { loadRoomHosting } from "../hosting";
import { renditionUrl, type PictureInfo } from "../image-preview";
import type { RoomPictures } from "../room-pictures";
import { ChannelAction } from "./ChannelAction";
import { FileName } from "./FileName";
import { Btn } from "../../components/living/primitives";
import { ChannelImageDialog, type ImageNavigation } from "./ChannelImageDialog";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { useSurfaceDocument } from "../../ui/panel-window";

const visibilityObservers = new WeakMap<Document | Element, {
  observer: IntersectionObserver;
  callbacks: Map<Element, (visible: boolean) => void>;
}>();

/** Reports whether the element is on screen, or with a scroller, whether it is within a screen of being so. */
function observeCard(element: Element, onVisibility: (visible: boolean) => void, scroller?: Element | null) {
  const root = scroller ?? element.ownerDocument;
  const Observer = element.ownerDocument.defaultView?.IntersectionObserver;
  if (!Observer) return;
  let visibility = visibilityObservers.get(root);
  if (!visibility) {
    const callbacks = new Map<Element, (visible: boolean) => void>();
    const observer = new Observer(entries => {
      for (const entry of entries) callbacks.get(entry.target)?.(entry.isIntersecting);
    }, scroller ? { root: scroller, rootMargin: "100% 0px" } : undefined);
    visibility = { observer, callbacks };
    visibilityObservers.set(root, visibility);
  }
  const { observer, callbacks } = visibility;
  callbacks.set(element, onVisibility);
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    callbacks.delete(element);
    if (!callbacks.size) { observer.disconnect(); visibilityObservers.delete(root); }
  };
}

/** Observes whether the originals of a message's files can be fetched while the element drawing them is on screen or
    one of them is viewed. */
export function useObservedOriginals(client: ChannelAttachments, element: Element | null, roomId: string, messageSeq: number,
  attachmentIds: readonly string[], viewing: boolean) {
  const surfaceDocument = useSurfaceDocument();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(false);
    if (element) return observeCard(element, setVisible);
  }, [element, surfaceDocument]);
  const observing = visible || viewing;
  const files = JSON.stringify(attachmentIds);
  useEffect(() => {
    if (!observing) return;
    const releases = (JSON.parse(files) as string[]).map(attachmentId => client.observe({ roomId, messageSeq, attachmentId }));
    return () => { for (const release of releases) release(); };
  }, [observing, client, roomId, messageSeq, files]);
}

/** Asks for the message's pictures while they are on screen or a screen away from it, as far as the page lacks them. */
export function useNearbyPictures(pictures: RoomPictures, element: Element | null, messageSeq: number) {
  const surfaceDocument = useSurfaceDocument();
  useEffect(() => {
    if (!element) return;
    let release: (() => void) | undefined;
    const end = observeCard(element, near => {
      release?.();
      release = near ? pictures.watch(messageSeq) : undefined;
    }, element.closest('[role="log"]'));
    return () => { end?.(); release?.(); };
  }, [element, surfaceDocument, pictures, messageSeq]);
}

function TransferProgress({ label, accessibleLabel, bytes }: { label: string; accessibleLabel: string; bytes?: { received: number; total: number | null } | null }) {
  const total = bytes?.total || undefined;
  return <div className="c3-attachment-progress">
    <div>
      <small role="status">{label}</small>
      {total && bytes ? <small>{Math.floor(bytes.received / total * 100)}%</small> : null}
    </div>
    <progress aria-label={accessibleLabel} max={total} value={total ? bytes?.received : undefined} />
    {bytes && <small>{fileSize(bytes.received)}{bytes.total !== null && ` / ${fileSize(bytes.total)}`}</small>}
  </div>;
}

/** An image message's picture at its rendition's size, drawn alike by its sending row and its card: its original once
    loaded, before that the rendition, and before that its place. */
export function RenditionImage({ rendition, original, name, onError }: { rendition: PictureInfo; original?: string | null; name: string; onError?: () => void }) {
  const preview = useMemo(() => renditionUrl(rendition), [rendition]);
  return <img src={original ?? preview} className={original || rendition.data !== undefined ? undefined : "is-blank"} alt={name}
    loading="lazy" decoding="async" width={rendition.width} height={rendition.height}
    style={{ "--image-width": `${rendition.width}px`, "--image-height": `${rendition.height}px`,
      "--image-ratio": rendition.width / rendition.height } as CSSProperties} onError={onError} />;
}

/**
 * One file's download as the attachments client keeps it, and the control and rows that present it. The download is the
 * client's: it goes on while the card, picture or viewer presenting it changes or closes.
 */
export function useAttachmentTransfer(client: ChannelAttachments, key: ChannelFileKey, file: Attachment, loadingOriginal = false) {
  const { lang, t } = useCopy();
  const surfaceDocument = useSurfaceDocument();
  const labelForFile = (label: string) => joinItems(lang, [label, file.name]);
  const downloadStatus = () => client.status(key, file);
  const savedStatus = () => client.hasSavedCopy(key, file);
  const originalStatusSnapshot = () => client.originalAvailability(key, file);
  const transferProgress = () => client.progress(key);
  const download = useSyncExternalStore(client.subscribe, downloadStatus, downloadStatus);
  const savedCopy = useSyncExternalStore(client.subscribe, savedStatus, savedStatus);
  const availability = useSyncExternalStore(client.subscribe, originalStatusSnapshot, originalStatusSnapshot);
  const progress = useSyncExternalStore(client.subscribe, transferProgress, transferProgress);
  // A reveal belongs to the file it was asked for, not to the next picture a viewer steps to.
  const identity = fileKeyString(key);
  const [revealing, setRevealing] = useState<string | null>(null);
  const unavailable = availability === false;
  const isImage = canPreviewImage(file.mediaType);
  const originalStatus = unavailable ? t("channel.attachment.sourceUnavailable") : undefined;
  const downloadError = download.error;
  const downloadMessage = channelErrorPresentation(downloadError, t, "channel.attachment.downloadFailed").message;
  const progressLabel = progress ? t(progress.state === "waiting-source" ? "channel.attachment.waitingSource"
    : progress.state === "waiting" ? "channel.attachment.waitingData" : progress.state === "connecting" ? "channel.attachment.connecting" : progress.state === "finishing"
    ? "channel.attachment.finishing" : "channel.attachment.receiving")
    : t(loadingOriginal ? "channel.attachment.loadingOriginalImage" : "channel.attachment.waitingData");
  const progressBytes = progress && (progress.received > 0 || progress.state === "receiving" || progress.state === "finishing") ? progress : null;
  const saving = download.outcome === "started", savedBytes = download.saveProgress;
  const savePending = isNativeSavePending(download.outcome);
  const saved = savedCopy || download.outcome === "saved";
  const canReveal = savedCopy && typeof attachmentDownloadDocument(surfaceDocument)?.defaultView?.piikRevealDownload === "function";
  const canRetryDownload = !unavailable && downloadError &&
    !["file_offer_failed", "reveal_saved_copy_failed", "saved_copy_missing"].includes(downloadError);
  const downloadControlBusy = savePending || (revealing === identity && !download.busy);
  const downloadLabel = download.busy ? t("channel.attachment.cancelDownload")
    : savePending ? t(saving ? "channel.attachment.saving" : "channel.attachment.downloadRequested")
    : canReveal ? t("channel.attachment.revealSaved")
    : canRetryDownload ? t("common.retry")
    : t(isImage ? "channel.attachment.downloadOriginal" : "channel.attachment.download");
  const saveLabel = t("channel.attachment.saving");
  // A browser shows a download it was handed itself, so "dispatched" has nothing to add.
  const downloadNotice = download.outcome === "requested" ? t("channel.attachment.downloadRequested")
    : download.outcome === "unconfirmed" ? t("channel.attachment.downloadUnconfirmed")
    : download.outcome === "cancelled" ? t("channel.attachment.downloadCancelled") : undefined;
  const savedMark = !download.busy && !savePending && saved && <small className="c3-attachment-saved" role="status">
    <Glyph name="check" size={16} /><span>{t("channel.attachment.saved")}</span>
  </small>;
  const downloadControl = <Btn icon={download.busy ? "x" : canReveal ? "folder" : canRetryDownload ? "refresh" : "arrowDown"}
    title={{ text: labelForFile(downloadLabel) }} cap={savePending ? undefined : { text: downloadLabel }} capOverflowTooltip
    quiet size="compact" busy={downloadControlBusy}
    disabled={downloadControlBusy || (unavailable && !download.busy && !canReveal)}
    onClick={() => {
      if (download.busy) { client.cancelDownload(key); return; }
      // The download and its folder belong to the document this surface draws in.
      const surface = surfaceDocument?.documentElement;
      if (canReveal && surface) {
        setRevealing(identity);
        void client.revealSavedCopy(key, file, surface).catch(() => {}).finally(() => setRevealing(current => current === identity ? null : current));
        return;
      }
      void client.download(key, file, surface).catch(() => {});
    }} />;
  const transferRow = <TransferProgress label={progressLabel} accessibleLabel={labelForFile(progressLabel)} bytes={progressBytes} />;
  const downloadRows = <>
    {saving && <TransferProgress label={saveLabel} accessibleLabel={labelForFile(saveLabel)} bytes={savedBytes} />}
    {!download.busy && downloadNotice && <small role="status">{downloadNotice}</small>}
  </>;
  return {
    busy: download.busy, unavailable, isImage, originalStatus, downloadMessage, savePending, canReveal,
    /** Whether a transfer, a save or a result is there to show. */
    reporting: download.busy || saving || !!downloadNotice || !!downloadMessage,
    savedMark, downloadControl, transferRow, downloadRows,
  };
}

interface OriginalState { url: string | null; busy: boolean; error: string | null }
const idleOriginal: OriginalState = { url: null, busy: false, error: null };
/** An image file's original as its message keeps it: the address once loaded, the loading and its failure. */
export interface OriginalImage extends OriginalState {
  /** Resolves whether the original is there to show, at once when it already is. */
  load(): Promise<boolean>;
  /** Abandons the loading and releases the address. */
  cancel(): void;
}

/**
 * The originals of a message's image files, each verified and decoded when asked for. A loaded original stays with its
 * file, so its picture draws it and a viewer opens on it again; each address lives until its loading is cancelled or the
 * message's files change or unmount.
 */
export function useOriginalImages(client: ChannelAttachments, roomId: string, messageSeq: number, files: readonly Attachment[]) {
  const scope = JSON.stringify([roomId, messageSeq, files.map(file => [file.id, file.sha256])]);
  const requests = useMemo(() => new Map<string, AbortController>(), [client, scope]);
  const [stored, setStored] = useState(() => ({ requests, originals: new Map<string, OriginalState>() }));
  const current = stored.requests === requests ? stored : { requests, originals: new Map<string, OriginalState>() };
  if (current !== stored) setStored(current);
  const active = useRef<typeof requests | null>(null);
  useLayoutEffect(() => {
    active.current = requests;
    return () => {
      active.current = null;
      for (const request of requests.values()) request.abort();
      requests.clear();
    };
  }, [requests]);
  return (file: Attachment): OriginalImage => {
    const state = current.originals.get(file.id) ?? idleOriginal;
    const update = (change: Partial<OriginalState>) => setStored(value => value.requests !== requests ? value
      : { ...value, originals: new Map(value.originals).set(file.id, { ...value.originals.get(file.id) ?? idleOriginal, ...change }) });
    async function load(): Promise<boolean> {
      if (active.current !== requests) return false;
      // A second click can precede the render that shows the first request as busy.
      if (requests.has(file.id)) return !!state.url;
      const request = new AbortController();
      requests.set(file.id, request);
      update({ busy: true, error: null });
      try {
        const verified = await client.content({ roomId, messageSeq, attachmentId: file.id }, file, request.signal);
        const runtime = await loadRoomHosting();
        await runtime.initializeRuntime();
        if (request.signal.aborted) return false;
        const sniffed = runtime.attachment_media_type(new Uint8Array(await verified.slice(0, 12).arrayBuffer()));
        if (request.signal.aborted) return false;
        if (sniffed !== file.mediaType.toLowerCase()) throw new Error("image_decode_failed");
        const image = new Image();
        const candidate = URL.createObjectURL(verified.slice(0, verified.size, sniffed));
        const discard = () => {
          image.removeAttribute("src");
          URL.revokeObjectURL(candidate);
        };
        request.signal.addEventListener("abort", discard, { once: true });
        try {
          image.src = candidate;
          await image.decode();
        } catch (error) {
          if (!request.signal.aborted) discard();
          throw error;
        } finally { request.signal.removeEventListener("abort", discard); }
        if (request.signal.aborted) return false;
        request.signal.addEventListener("abort", () => URL.revokeObjectURL(candidate), { once: true });
        update({ url: candidate });
        return true;
      } catch (error) {
        if (!request.signal.aborted) {
          requests.delete(file.id);
          update({ error: error instanceof Error ? error.message : "image_load_failed" });
        }
        return false;
      } finally { if (!request.signal.aborted) update({ busy: false }); }
    }
    function cancel() {
      const request = requests.get(file.id);
      if (!request) return;
      requests.delete(file.id);
      request.abort();
      update({ url: null, busy: false });
    }
    return { ...state, load, cancel };
  };
}

/** The viewer of one file: its rendition until its original is shown, the original as its owner loads it, and the
    file's own download. */
export function AttachmentViewer({ client, attachmentKey, file, rendition, original, navigation, onClose }: {
  client: ChannelAttachments; attachmentKey: ChannelFileKey; file: Attachment; rendition?: PictureInfo;
  original: OriginalImage; navigation?: ImageNavigation; onClose(): void;
}) {
  const { t } = useCopy();
  const transfer = useAttachmentTransfer(client, attachmentKey, file, original.busy);
  // Opening a picture asks for its original, and so does the return of a sender who was away.
  const opened = fileKeyString(attachmentKey), { unavailable } = transfer;
  useEffect(() => { if (!unavailable) void original.load(); }, [opened, file.sha256, unavailable]);
  const preview = useMemo(() => rendition ? renditionUrl(rendition) : null, [rendition]);
  const src = original.url ?? preview;
  if (!src) return null;
  const previewMessage = channelErrorPresentation(original.error, t, preview ? "channel.attachment.originalUnavailable" : "channel.attachment.previewFailed").message;
  const status = [...new Set([previewMessage, transfer.downloadMessage, !original.url && !transfer.busy ? transfer.originalStatus : undefined].filter(Boolean))].join(" ");
  return <ChannelImageDialog src={src} name={file.name} description={original.busy ? undefined : status} navigation={navigation}
    progress={(original.busy || transfer.busy) && transfer.transferRow}
    actions={<>{transfer.savedMark}{transfer.downloadControl}{transfer.downloadRows}</>}
    onClose={onClose} />;
}

/** A file of a message that has no picture to draw: its name, size and download, and for an image its original, which
    opens the viewer once loaded and stays with the file. */
export function ChannelAttachment({ roomId, messageSeq, file, client, original }: {
  roomId: string; messageSeq: number; file: Attachment; client: ChannelAttachments;
  /** The file's original as its message keeps it. */
  original: OriginalImage;
}) {
  const { lang, t } = useCopy();
  const key = { roomId, messageSeq, attachmentId: file.id };
  const [card, setCard] = useState<HTMLDivElement | null>(null);
  const transfer = useAttachmentTransfer(client, key, file, original.busy);
  const [imageOpen, setImageOpen] = useState(false);
  const viewing = imageOpen && !!original.url;
  useObservedOriginals(client, card, roomId, messageSeq, [file.id], viewing);
  const imageLabel = t(original.busy ? "channel.attachment.cancelImageLoading" : "channel.attachment.viewImage");
  const previewMessage = channelErrorPresentation(original.error, t, "channel.attachment.previewFailed").message;
  // An original nobody can give now is said beside its size, so the messages hold still as cards scroll into view.
  const away = transfer.unavailable && !viewing && !transfer.busy && !original.busy && !transfer.savePending && (transfer.isImage || !transfer.canReveal);
  const cardStatus = [...new Set([transfer.downloadMessage, !viewing ? previewMessage : undefined].filter(Boolean))].join(" ");
  return <div className="c3-attachment" ref={setCard}>
    <div className="c3-attachment-file"><Glyph name="fileDown" size={21} />
      <div><FileName name={file.name} /><small role={away ? "status" : undefined}>{joinItems(lang, [fileSize(file.size), ...away ? [t("channel.attachment.away")] : []])}</small></div>
      {transfer.savedMark}
      {transfer.downloadControl}
    </div>
    {(transfer.busy || (original.busy && !viewing)) && transfer.transferRow}
    {transfer.downloadRows}
    {transfer.isImage && <ChannelAction icon={original.busy ? "x" : "eye"} quiet
      disabled={transfer.unavailable && !original.busy && !original.url}
      label={imageLabel} accessibleLabel={joinItems(lang, [imageLabel, file.name])}
      onClick={() => {
        if (original.busy) original.cancel();
        else void original.load().then(loaded => { if (loaded) setImageOpen(true); });
      }} />}
    {viewing && <AttachmentViewer client={client} attachmentKey={key} file={file} original={original}
      onClose={() => setImageOpen(false)} />}
    {cardStatus && <small role="status">{cardStatus}</small>}
  </div>;
}
