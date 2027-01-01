import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { canPreviewImage, type ChannelAttachment as Attachment, type ChannelMessage } from "../protocol";
import { fileSize, type ChannelAttachments } from "../attachments";
import type { PictureInfo } from "../image-preview";
import type { SendingMessage } from "../types";
import { AttachmentViewer, ChannelAttachment, RenditionImage, useAttachmentTransfer, useNearbyPictures, useObservedOriginals, useOriginalImages } from "./ChannelAttachment";

/** Signal's album draws five tiles; the fifth carries the count of the pictures after it. */
const ALBUM_TILES = 5;
const noFailures = new WeakSet<PictureInfo>();

/** A picture of a message: its file, the rendition it is drawn from, and the address of its original once loaded. */
interface Picture<File> { file: File; rendition: PictureInfo; original?: string | null }

/** The files of a message drawn as its pictures, in their order: each with a rendition this page can show. */
function messagePictures<File extends { id: string }>(files: readonly File[], renditions: ChannelMessage["inlineImages"],
  failed = noFailures): Picture<File>[] {
  return files.flatMap(file => {
    const rendition = renditions?.[file.id];
    return rendition && canPreviewImage(rendition.mediaType) && !failed.has(rendition) ? [{ file, rendition }] : [];
  });
}

/** One picture: the single picture's button or an album's tile, or for a sending row the same picture, which does not act. */
function PictureTile({ picture: { file, rendition, original }, album, more, onOpen, onFailed }: {
  picture: Picture<{ id: string; name: string }>; album: boolean; more: number; onOpen?(id: string, tile: HTMLElement): void; onFailed?(id: string): void;
}) {
  const { t } = useCopy();
  // Once the original is shown it replaces the rendition, so a GIF moves and a picture is sharp in the message too.
  const image = <RenditionImage rendition={rendition} original={original} name={file.name}
    onError={onFailed && !original ? () => onFailed(file.id) : undefined} />;
  const content = <>{image}{more > 0 && <span className="c3-album-more" aria-hidden="true">+{more}</span>}</>;
  const className = album ? "c3-album-tile" : "c3-attachment-preview";
  if (onOpen) return <button type="button" className={className} onClick={event => onOpen(file.id, event.currentTarget)} aria-label={more > 0
    ? t("channel.attachment.openImageAndMore", { name: file.name, count: String(more) }) : t("channel.attachment.openImage", { name: file.name })}>
    {content}
  </button>;
  return album ? <span className={className}>{content}</span> : image;
}

/** A message's pictures: one at its own proportions, two to five in Signal's album layouts, and a sixth or later behind
    the fifth tile's count. */
function MessagePictures({ pictures, surface, onOpen, onFailed, children }: {
  pictures: Picture<{ id: string; name: string }>[]; surface?(element: HTMLDivElement | null): void;
  onOpen?(id: string, tile: HTMLElement): void; onFailed?(id: string): void; children?: ReactNode;
}) {
  const album = pictures.length > 1, tiles = pictures.slice(0, ALBUM_TILES);
  const drawn = tiles.map((picture, index) => <PictureTile key={picture.file.id} picture={picture} album={album}
    more={index === ALBUM_TILES - 1 ? pictures.length - ALBUM_TILES : 0} onOpen={onOpen} onFailed={onFailed} />);
  return <div ref={surface} className={`c3-attachment ${album ? "is-album" : "is-image"}`}>
    {album ? <div className="c3-album" data-layout={tiles.length}>{drawn}</div> : drawn}
    {children}
  </div>;
}

/** A picture's download while the viewer is closed: its transfer, save and result under the picture, named in an album. */
function PictureTransfer({ client, roomId, messageSeq, file, named }: {
  client: ChannelAttachments; roomId: string; messageSeq: number; file: Attachment; named: boolean;
}) {
  const transfer = useAttachmentTransfer(client, { roomId, messageSeq, attachmentId: file.id }, file);
  if (!transfer.reporting) return null;
  const rows = <>
    {transfer.busy && <>{transfer.transferRow}{transfer.downloadControl}</>}
    {transfer.downloadRows}
    {transfer.downloadMessage && <small role="status">{transfer.downloadMessage}</small>}
  </>;
  return named ? <div className="c3-attachment-transfer"><strong>{file.name}</strong>{rows}</div> : rows;
}

/**
 * A message's files: its pictures first, alone or as one album, then its other files as cards. One viewer shows the
 * pictures one at a time and follows the picture it shows, not its place: a picture whose rendition fails or is cleared
 * leaves the album for the cards, and the viewer keeps it only while its original is shown. The message keeps each
 * file's original, so a loaded one stays with its picture or card.
 */
export function ChannelMessageAttachments({ roomId, messageSeq, files, renditions: named, client }: {
  roomId: string; messageSeq: number; files: readonly Attachment[]; renditions?: ChannelMessage["inlineImages"]; client: ChannelAttachments;
}) {
  const [failed, setFailed] = useState(noFailures);
  const [viewing, setViewing] = useState<string | null>(null);
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const originals = useOriginalImages(client, roomId, messageSeq, files);
  const roomPictures = client.pictures(roomId);
  const heldPictures = () => roomPictures.get(messageSeq);
  const held = useSyncExternalStore(client.subscribe, heldPictures, heldPictures);
  // The message names its pictures. One whose bytes are still to come is drawn blank at its size.
  const renditions = useMemo(() => named && held
    ? Object.fromEntries(Object.entries(named).map(([id, info]) => [id, held[id] ?? info])) : named, [named, held]);
  const pictures = messagePictures(files, renditions, failed).map(picture => ({ ...picture, original: originals(picture.file).url }));
  const viewed = viewing === null ? undefined : files.find(file => file.id === viewing);
  const viewedKey = viewed && { roomId, messageSeq, attachmentId: viewed.id };
  const original = viewed && originals(viewed);
  const index = pictures.findIndex(picture => picture.file.id === viewing);
  useNearbyPictures(roomPictures, surface, messageSeq);
  useObservedOriginals(client, surface, roomId, messageSeq, pictures.map(picture => picture.file.id), viewing !== null);
  // Closing returns focus to the tile that opened the viewer; with that tile gone, to its message.
  useEffect(() => {
    const message = opener.current;
    if (viewing !== null || !message) return;
    opener.current = null;
    const active = message.ownerDocument.activeElement;
    if ((!active || active === message.ownerDocument.body) && message.isConnected) message.focus({ preventScroll: true });
  }, [viewing]);
  const fail = (id: string) => {
    // A replacement may reuse the file id. Remember only failed preview objects, without retaining their bytes.
    if (renditions) setFailed(current => new WeakSet(Object.values(renditions).filter(image => image === renditions[id] || current.has(image))));
  };
  // A step or closing leaves the picture with its original and cancels only a load still in flight.
  const leave = (next: string | null) => {
    if (original && !original.url) original.cancel();
    setViewing(next);
  };
  useLayoutEffect(() => {
    if (viewing !== null && index < 0 && !original?.url) leave(null);
  });
  return <>
    {pictures.length > 0 && <MessagePictures pictures={pictures} surface={setSurface} onFailed={fail}
      onOpen={(id, tile) => { opener.current = tile.closest<HTMLElement>(".c3-message"); setViewing(id); }}>
      {/* The open viewer shows the transfer; closed, the pictures keep it in view. */}
      {viewing === null && pictures.map(({ file }) => <PictureTransfer key={file.id} client={client} roomId={roomId}
        messageSeq={messageSeq} file={file} named={pictures.length > 1} />)}
    </MessagePictures>}
    {files.filter(file => !pictures.some(picture => picture.file === file)).map(file =>
      <ChannelAttachment key={file.id} roomId={roomId} messageSeq={messageSeq} file={file} client={client} original={originals(file)} />)}
    {viewed && viewedKey && original && <AttachmentViewer client={client} attachmentKey={viewedKey} file={viewed} rendition={pictures[index]?.rendition}
      original={original} onClose={() => leave(null)} navigation={index >= 0 && pictures.length > 1
        ? { position: index + 1, total: pictures.length, onStep: step => leave(pictures[index + step].file.id) } : undefined} />}
  </>;
}

/** A sending message's files as its confirmed message will draw them: its pictures once their renditions are made, and
    every other file by name and size. */
export function SendingMessageAttachments({ files, renditions }: {
  files: SendingMessage["attachments"]; renditions?: SendingMessage["inlineImages"];
}) {
  const pictures = messagePictures(files, renditions);
  return <>
    {pictures.length > 0 && <MessagePictures pictures={pictures} />}
    {files.filter(file => !pictures.some(picture => picture.file === file)).map(file => <div key={file.id} className="c3-attachment">
      <div className="c3-attachment-file"><Glyph name="fileDown" size={21} />
        <div><strong>{file.name}</strong><small>{fileSize(file.size)}</small></div></div>
    </div>)}
  </>;
}
