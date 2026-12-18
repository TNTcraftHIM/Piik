import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { Glyph } from "../../ui/icons";
import { joinItems, useCopy } from "../../ui/copy";
import { canPreviewImage, type ChannelAttachment as Attachment, type ImageRendition } from "../protocol";
import { attachmentDownloadDocument, type ChannelAttachments, fileSize, isNativeSavePending } from "../attachments";
import { loadRoomHosting } from "../hosting";
import { inlineImageFile } from "../image-preview";
import { ChannelAction } from "./ChannelAction";
import { Btn } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import { ChannelImageDialog } from "./ChannelImageDialog";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { useSurfaceDocument } from "../../ui/panel-window";

const visibilityObservers = new WeakMap<Document, {
  observer: IntersectionObserver;
  callbacks: Map<Element, (visible: boolean) => void>;
}>();

function observeCard(element: Element, onVisibility: (visible: boolean) => void) {
  const doc = element.ownerDocument;
  const Observer = doc.defaultView?.IntersectionObserver;
  if (!Observer) return;
  let visibility = visibilityObservers.get(doc);
  if (!visibility) {
    const callbacks = new Map<Element, (visible: boolean) => void>();
    const observer = new Observer(entries => {
      for (const entry of entries) callbacks.get(entry.target)?.(entry.isIntersecting);
    });
    visibility = { observer, callbacks };
    visibilityObservers.set(doc, visibility);
  }
  const { observer, callbacks } = visibility;
  callbacks.set(element, onVisibility);
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    callbacks.delete(element);
    if (!callbacks.size) { observer.disconnect(); visibilityObservers.delete(doc); }
  };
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

export function ChannelAttachment({ roomId, messageSeq, file, client, inlineImage }: {
  roomId: string; messageSeq: number; file: Attachment; client: ChannelAttachments; inlineImage?: ImageRendition;
}) {
  const { lang, t } = useCopy();
  const labelForFile = (label: string) => joinItems(lang, [label, file.name]);
  const key = { roomId, messageSeq, attachmentId: file.id };
  const downloadSurface = useRef<HTMLDivElement>(null);
  const surfaceDocument = useSurfaceDocument();
  const downloadStatus = () => client.status(key, file);
  const savedStatus = () => client.hasSavedCopy(key, file);
  const originalStatusSnapshot = () => client.originalAvailability(key, file);
  const transferProgress = () => client.progress(key);
  const download = useSyncExternalStore(client.subscribe, downloadStatus, downloadStatus);
  const savedCopy = useSyncExternalStore(client.subscribe, savedStatus, savedStatus);
  const availability = useSyncExternalStore(client.subscribe, originalStatusSnapshot, originalStatusSnapshot);
  const unavailable = availability === false;
  const [revealing, setRevealing] = useState(false);
  const progress = useSyncExternalStore(client.subscribe, transferProgress, transferProgress);
  const [preview, setPreview] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [imageOpen, setImageOpen] = useState(false);
  const [renditionFailed, setRenditionFailed] = useState(false);
  const [cardVisible, setCardVisible] = useState(false);
  useEffect(() => {
    setCardVisible(false);
    const element = downloadSurface.current;
    if (element) return observeCard(element, setCardVisible);
  }, [surfaceDocument]);
  const observing = cardVisible || imageOpen;
  useEffect(() => {
    if (observing) return client.observe({ roomId, messageSeq, attachmentId: file.id });
  }, [observing, client, roomId, messageSeq, file.id]);
  const [originalUrl, setOriginalUrl] = useState<string | null>(null);
  const dialogUrl = originalUrl ?? preview;
  const originalShown = !!originalUrl;
  const resource = useRef<{ request: AbortController; url: string | null } | null>(null);
  useEffect(() => {
    const current = { request: new AbortController(), url: null as string | null };
    resource.current = current;
    setPreview(null); setPreviewBusy(false); setPreviewError(null); setImageOpen(false); setOriginalUrl(null); setRenditionFailed(false);
    if (inlineImage !== undefined && canPreviewImage(inlineImage.mediaType)) {
      try { current.url = URL.createObjectURL(inlineImageFile(inlineImage, file.name)); setPreview(current.url); }
      catch { setRenditionFailed(true); setPreviewError("image_decode_failed"); }
    }
    return () => {
      current.request.abort();
      if (current.url) URL.revokeObjectURL(current.url);
    };
  }, [roomId, messageSeq, file.id, client, inlineImage?.data, inlineImage?.mediaType]);
  async function showImage() {
    const current = resource.current;
    if (!current || previewBusy) return;
    setPreviewBusy(true); setPreviewError(null);
    const request = current.request;
    try {
      const verified = await client.content(key, file, request.signal);
      const runtime = await loadRoomHosting();
      const sniffed = runtime.attachment_media_type(new Uint8Array(await verified.slice(0, 12).arrayBuffer()));
      if (request.signal.aborted) return;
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
      if (request.signal.aborted) return;
      request.signal.addEventListener("abort", () => URL.revokeObjectURL(candidate), { once: true });
      setOriginalUrl(candidate); setImageOpen(true);
    } catch (error) { if (!request.signal.aborted) setPreviewError(error instanceof Error ? error.message : "image_load_failed"); }
    finally { if (!request.signal.aborted) setPreviewBusy(false); }
  }
  function cancelPreview() {
    resource.current?.request.abort();
    if (resource.current) resource.current.request = new AbortController();
    setOriginalUrl(null);
    setPreviewBusy(false);
  }
  const isImage = canPreviewImage(file.mediaType);
  const imageDescription = !originalShown && inlineImage ? t("channel.attachment.thumbnail") : undefined;
  const originalStatus = unavailable ? t("channel.attachment.sourceUnavailable") : undefined;
  const previewMessage = channelErrorPresentation(previewError, t, preview ? "channel.attachment.originalUnavailable" : "channel.attachment.previewFailed").message;
  const downloadError = download.error;
  const downloadMessage = channelErrorPresentation(downloadError, t, "channel.attachment.downloadFailed").message;
  const progressLabel = progress ? t(progress.state === "waiting-source" ? "channel.attachment.waitingSource"
    : progress.state === "waiting" ? "channel.attachment.waitingData" : progress.state === "connecting" ? "channel.attachment.connecting" : progress.state === "finishing"
    ? "channel.attachment.finishing" : "channel.attachment.receiving")
    : t(previewBusy ? "channel.attachment.loadingOriginalImage" : "channel.attachment.waitingData");
  const progressBytes = progress && (progress.received > 0 || progress.state === "receiving" || progress.state === "finishing") ? progress : null;
  const imageStatus = [...new Set([previewMessage, downloadMessage, !originalShown ? originalStatus : undefined].filter(Boolean))].join(" ") || imageDescription;
  const saving = download.outcome === "started", savedBytes = download.saveProgress;
  const savePending = isNativeSavePending(download.outcome);
  const saved = savedCopy || download.outcome === "saved";
  const canReveal = savedCopy && typeof attachmentDownloadDocument(surfaceDocument)?.defaultView?.piikRevealDownload === "function";
  const canRetryDownload = !unavailable && downloadError &&
    !["file_offer_failed", "reveal_saved_copy_failed", "saved_copy_missing"].includes(downloadError);
  const downloadControlBusy = savePending || (revealing && !download.busy);
  const downloadLabel = download.busy ? t("channel.attachment.cancelDownload")
    : savePending ? t(saving ? "channel.attachment.saving" : "channel.attachment.downloadRequested")
    : canReveal ? t("channel.attachment.revealSaved")
    : canRetryDownload ? t("common.retry")
    : t(isImage ? "channel.attachment.downloadOriginal" : "channel.attachment.download");
  const imageLabel = t(previewBusy ? "channel.attachment.cancelImageLoading" : "channel.attachment.viewImage");
  const saveLabel = t("channel.attachment.saving");
  const downloadNotice = download.outcome === "requested" ? t("channel.attachment.downloadRequested")
    : download.outcome === "dispatched" ? t("channel.attachment.downloadSent")
    : download.outcome === "unconfirmed" ? t("channel.attachment.downloadUnconfirmed")
    : download.outcome === "cancelled" ? t("channel.attachment.downloadCancelled") : undefined;
  const originalNotice = !imageOpen && !download.busy && !previewBusy && !savePending && (isImage || !canReveal)
    ? originalStatus : undefined;
  const cardStatus = [...new Set([downloadMessage, !imageOpen ? previewMessage : undefined, originalNotice].filter(Boolean))].join(" ");
  const savedMark = !download.busy && !savePending && saved && <small className="c3-attachment-saved" role="status">
    <Glyph name="check" size={16} /><span>{t("channel.attachment.saved")}</span>
  </small>;
  const downloadControl = <Btn icon={download.busy ? "x" : canReveal ? "folder" : canRetryDownload ? "refresh" : "arrowDown"}
    title={{ text: labelForFile(downloadLabel) }} cap={savePending ? undefined : { text: downloadLabel }} capOverflowTooltip
    quiet size="compact" busy={downloadControlBusy}
    disabled={downloadControlBusy || (unavailable && !download.busy && !canReveal)}
    onClick={() => {
      if (download.busy) { client.cancelDownload(key); return; }
      const surface = downloadSurface.current;
      if (canReveal && surface) {
        setRevealing(true);
        void client.revealSavedCopy(key, file, surface).catch(() => {}).finally(() => setRevealing(false));
        return;
      }
      void client.download(key, file, surface ?? undefined).catch(() => {});
    }} />;
  const transferRow = <TransferProgress label={progressLabel} accessibleLabel={labelForFile(progressLabel)} bytes={progressBytes} />;
  const downloadRows = <>
    {saving && <TransferProgress label={saveLabel} accessibleLabel={labelForFile(saveLabel)} bytes={savedBytes} />}
    {!download.busy && downloadNotice && <small role="status">{downloadNotice}</small>}
  </>;
  const viewer = imageOpen && dialogUrl && <ChannelImageDialog src={dialogUrl} name={file.name} description={previewBusy ? undefined : imageStatus}
    progress={<>{(previewBusy || download.busy) && transferRow}{downloadRows}</>}
    original={isImage && !originalShown ? { busy: previewBusy, disabled: unavailable, onLoad: () => { void showImage(); }, onCancel: cancelPreview } : undefined}
    actions={<>{savedMark}{downloadControl}</>}
    onClose={() => { if (previewBusy) cancelPreview(); setImageOpen(false); }} />;
  const rendition = inlineImage !== undefined && canPreviewImage(inlineImage.mediaType) && !renditionFailed ? inlineImage : undefined;
  // With its rendition an image is the message itself; the original, its download and its availability live in the viewer.
  // Once the original is shown it replaces the rendition, so a GIF moves and a picture is sharp in the message too.
  if (rendition) return <div className="c3-attachment is-image" ref={downloadSurface}>
    <button type="button" className="c3-attachment-preview" aria-label={t("channel.attachment.openImage", { name: file.name })}
      onClick={() => setImageOpen(true)}><img src={originalUrl ?? preview ?? undefined} alt={file.name} loading="lazy" decoding="async"
      width={rendition.width} height={rendition.height}
      style={{ "--image-width": `${rendition.width}px`, "--image-height": `${rendition.height}px`,
        "--image-ratio": rendition.width / rendition.height } as CSSProperties} onError={() => {
      const current = resource.current;
      if (originalUrl || !current?.url || current.url !== preview) return;
      URL.revokeObjectURL(current.url); current.url = null;
      setPreview(null); setRenditionFailed(true); setPreviewError("image_decode_failed"); if (!originalUrl) setImageOpen(false);
    }} /></button>
    {/* The open viewer shows the transfer; closed, the picture keeps it in view. */}
    {!imageOpen && <>
      {download.busy && transferRow}
      {downloadRows}
      {downloadMessage && <small role="status">{downloadMessage}</small>}
    </>}
    {viewer}
  </div>;
  return <div className="c3-attachment" ref={downloadSurface}>
    <div className="c3-attachment-file"><Glyph name="fileDown" size={21} />
      <div><Tooltip overflow={{ text: file.name, selector: "strong" }}><strong>{file.name}</strong></Tooltip><small>{fileSize(file.size)}</small></div>
      {savedMark}
      {downloadControl}
    </div>
    {(download.busy || (previewBusy && !imageOpen)) && transferRow}
    {downloadRows}
    {isImage && <ChannelAction icon={previewBusy ? "x" : "eye"} quiet
      disabled={unavailable && !previewBusy}
      label={imageLabel} accessibleLabel={labelForFile(imageLabel)}
      onClick={() => { if (previewBusy) cancelPreview(); else void showImage(); }} />}
    {viewer}
    {cardStatus && <small role="status">{cardStatus}</small>}
  </div>;
}
