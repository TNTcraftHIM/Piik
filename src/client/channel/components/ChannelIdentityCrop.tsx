import { useId, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { encodeIdentityImage, type IdentityCrop } from "../identity-image";
import { ChannelAction } from "./ChannelAction";

const directions = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
} as const;
const ZOOM_STEPS = 1000;

export function ChannelIdentityCrop({ image, disabled, message, actions, onApply }: {
  image?: HTMLImageElement; disabled: boolean; message: ReactNode; actions: ReactNode; onApply(picture: string): void;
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
  const pointer = useRef<{ id: number; startX: number; startY: number; crop: IdentityCrop; moved: boolean } | null>(null);
  // Equal slider steps scale by equal ratios, from the full short edge to one source pixel.
  const zoom = edge ** (zoomStep / ZOOM_STEPS);
  const side = edge / zoom;
  const zoomLabel = `${Math.round(zoom * 100)}%`;
  const keepInside = (x: number, y: number) => ({
    x: Math.max(side / 2, Math.min(width - side / 2, x)),
    y: Math.max(side / 2, Math.min(height - side / 2, y)),
  });
  const view = keepInside(x, y);
  const crop = { x: view.x - side / 2, y: view.y - side / 2, side };
  const setCenter = (center: { x: number; y: number }) => setSelection({ source, zoomStep, ...center });
  function pan(event: PointerEvent<HTMLDivElement>) {
    const drag = pointer.current;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.startX, dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    const pixels = drag.crop.side / event.currentTarget.getBoundingClientRect().width;
    setCenter(keepInside(drag.crop.x + drag.crop.side / 2 - dx * pixels, drag.crop.y + drag.crop.side / 2 - dy * pixels));
  }
  return <>
    {image ? <>
      <div className="c3-identity-crop-stage" tabIndex={0} role="group"
        aria-label={t("channel.identity.cropTitle")} aria-describedby={instructions}
        onPointerDown={event => {
          if (event.button !== 0 || pointer.current) return;
          pointer.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY, crop, moved: false };
          event.currentTarget.setPointerCapture(event.pointerId);
        }} onPointerMove={pan}
        onPointerUp={event => {
          const drag = pointer.current;
          if (!drag || drag.id !== event.pointerId) return;
          pan(event);
          if (!drag.moved) {
            const bounds = event.currentTarget.getBoundingClientRect();
            setCenter(keepInside(crop.x + (event.clientX - bounds.left) / bounds.width * side,
              crop.y + (event.clientY - bounds.top) / bounds.height * side));
          }
          pointer.current = null;
        }} onLostPointerCapture={() => { pointer.current = null; }}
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
    <div className="c3-form-actions">
      {actions}
      {image && <ChannelAction icon="check" primary disabled={disabled} label={t("channel.identity.cropApply")} onClick={() => {
        let picture: string;
        try { picture = encodeIdentityImage(image, crop); }
        catch { setFailedSource(source); return; }
        onApply(picture);
      }} />}
    </div>
  </>;
}
