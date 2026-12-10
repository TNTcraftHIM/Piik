import { useId, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { encodeIdentityImage, type IdentityCrop } from "../identity-image";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsActions } from "./ChannelSettingsDialog";

const directions = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
} as const;
const ZOOM_STEPS = 1000;

type Point = { x: number; y: number };
type Frame = { crop: IdentityCrop; zoomStep: number };
type Hold = {
  points: Map<number, Point>;
  from: Frame & { contact: Point & { span: number } };
  latest: Frame;
  moved: boolean;
};

function midpoint(points: Map<number, Point>) {
  const [a, b] = points.values();
  return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, span: Math.hypot(a.x - b.x, a.y - b.y) }
    : { ...a, span: 0 };
}

function holdFrame(points: Map<number, Point>, frame: Frame, moved: boolean): Hold {
  return { points, from: { ...frame, contact: midpoint(points) }, latest: frame, moved };
}

export function ChannelIdentityCrop({ image, round, disabled, message, actions, onApply }: {
  image?: HTMLImageElement; round: boolean; disabled: boolean; message: ReactNode; actions: ReactNode; onApply(picture: string): void;
}) {
  const { t } = useCopy();
  const instructions = useId();
  const zoomId = useId();
  const width = image?.naturalWidth ?? 1, height = image?.naturalHeight ?? 1;
  const source = image?.src;
  const edge = Math.min(width, height);
  const [selection, setSelection] = useState<{ source: string | undefined; zoomStep: number; x: number; y: number }>();
  const [failedSource, setFailedSource] = useState<string>();
  const { zoomStep, x, y } = selection?.source === source && selection
    ? selection : { zoomStep: 0, x: width / 2, y: height / 2 };
  const hold = useRef<Hold | null>(null);
  // Equal slider steps scale by equal ratios, from the full short edge to one source pixel.
  const zoom = edge ** (zoomStep / ZOOM_STEPS);
  const side = edge / zoom;
  const zoomLabel = `${Math.round(zoom * 100)}%`;
  const keepInside = (x: number, y: number, within = side) => ({
    x: Math.max(within / 2, Math.min(width - within / 2, x)),
    y: Math.max(within / 2, Math.min(height - within / 2, y)),
  });
  const view = keepInside(x, y);
  const crop = { x: view.x - side / 2, y: view.y - side / 2, side };
  const setCenter = (center: { x: number; y: number }) => setSelection({ source, zoomStep, ...center });
  function move(event: PointerEvent<HTMLDivElement>) {
    const held = hold.current;
    if (!held?.points.has(event.pointerId)) return;
    held.points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const now = midpoint(held.points);
    const from = held.from;
    if (!held.moved && Math.hypot(now.x - from.contact.x, now.y - from.contact.y) < 4) return;
    held.moved = true;
    const step = from.contact.span && edge > 1 ? Math.round(Math.max(0, Math.min(ZOOM_STEPS,
      from.zoomStep + ZOOM_STEPS * Math.log(now.span / from.contact.span) / Math.log(edge)))) : from.zoomStep;
    const next = edge / edge ** (step / ZOOM_STEPS);
    const bounds = event.currentTarget.getBoundingClientRect();
    // Keep the source point anchored under the moving midpoint.
    const center = keepInside(
      from.crop.x + (from.contact.x - bounds.left) / bounds.width * from.crop.side - ((now.x - bounds.left) / bounds.width - .5) * next,
      from.crop.y + (from.contact.y - bounds.top) / bounds.width * from.crop.side - ((now.y - bounds.top) / bounds.width - .5) * next,
      next,
    );
    setSelection({ source, zoomStep: step, ...center });
    held.latest = { zoomStep: step, crop: { x: center.x - next / 2, y: center.y - next / 2, side: next } };
  }
  function release(id: number) {
    const held = hold.current;
    if (!held?.points.delete(id)) return;
    // React may not have rendered the final move when the remaining finger takes over.
    hold.current = held.points.size ? holdFrame(held.points, held.latest, true) : null;
  }
  return <>
    {image ? <>
      <div className="c3-identity-crop-stage" data-round={round || undefined} tabIndex={0} role="group"
        aria-label={t("channel.identity.cropTitle")} aria-describedby={instructions}
        onPointerDown={event => {
          const held = hold.current;
          const points = held?.points ?? new Map<number, Point>();
          if (event.button !== 0 || points.size === 2) return;
          points.set(event.pointerId, { x: event.clientX, y: event.clientY });
          hold.current = holdFrame(points, held?.latest ?? { crop, zoomStep }, points.size === 2);
          event.currentTarget.setPointerCapture(event.pointerId);
        }} onPointerMove={move}
        onPointerUp={event => {
          const held = hold.current;
          if (!held?.points.has(event.pointerId)) return;
          move(event);
          if (!held.moved) {
            const bounds = event.currentTarget.getBoundingClientRect();
            setCenter(keepInside(crop.x + (event.clientX - bounds.left) / bounds.width * side,
              crop.y + (event.clientY - bounds.top) / bounds.height * side));
          }
          release(event.pointerId);
        }} onLostPointerCapture={event => release(event.pointerId)}
        onKeyDown={event => {
          const direction = directions[event.key as keyof typeof directions];
          if (!direction) return;
          event.preventDefault();
          const step = side / (event.shiftKey ? 5 : 20);
          setCenter(keepInside(view.x + direction[0] * step, view.y + direction[1] * step));
        }}>
        <img src={image.src} alt="" draggable={false}
          style={{ width: `${width / side * 100}%`, left: `${-crop.x / side * 100}%`, top: `${-crop.y / side * 100}%` }} />
      </div>
      <p id={instructions}>{t("channel.identity.cropHint")}</p>
      {edge > 1 && <div className="c3-identity-crop-zoom">
        <label htmlFor={zoomId}>{t("channel.identity.cropZoom")} <span aria-hidden="true">{zoomLabel}</span></label>
        <input id={zoomId} className="lr-range" type="range" min={0} max={ZOOM_STEPS} value={zoomStep} aria-valuetext={zoomLabel}
          style={{ "--range-fill": `${zoomStep * 100 / ZOOM_STEPS}%` } as CSSProperties}
          onChange={event => setSelection({ source, zoomStep: Number(event.currentTarget.value), ...view })} />
      </div>}
      {failedSource === source && <p className="c3-identity-error" role="alert">{t("channel.identity.imageOpenFailed")}</p>}
    </> : message}
    <ChannelSettingsActions>
      {actions}
      {image && <ChannelAction icon="check" primary disabled={disabled} label={t("channel.identity.cropApply")} onClick={() => {
        let picture: string;
        try { picture = encodeIdentityImage(image, crop); }
        catch { setFailedSource(source); return; }
        onApply(picture);
      }} />}
    </ChannelSettingsActions>
  </>;
}
