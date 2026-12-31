import { DRAG_ACTIVATION_DISTANCE_PX, SWIPE_DISTANCE_PX } from "../../ui/control-timing";
import { ChannelSettingsDialog } from "./ChannelSettingsDialog";
import { ChannelAction } from "./ChannelAction";
import { useCopy } from "../../ui/copy";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "./channel-image-dialog.css";

/** A picture's place among the pictures it is viewed with, and the step to a neighbour. */
export interface ImageNavigation { position: number; total: number; onStep(step: -1 | 1): void }

/** The caller keeps the image URL alive; this surface only owns its presentation. */
export function ChannelImageDialog({ src, name, description, progress, actions, navigation, onClose }: {
  src: string; name: string; description?: string;
  /** A transfer going on, over the picture's lower edge: its end leaves the picture where it is. */
  progress?: ReactNode;
  /** The picture's own file actions, such as its download, and their results. */
  actions?: ReactNode;
  /**
   * The buttons on the picture's sides, the arrow keys and a sideways swipe step to a neighbour, as in Signal's viewer:
   * each button leaves at the last picture its way, and a zoomed picture hides them and keeps the keys and the swipe for
   * panning.
   */
  navigation?: ImageNavigation;
  onClose(): void;
}) {
  const { t } = useCopy();
  const [zoomed, setZoomed] = useState(false);
  const [failedSource, setFailedSource] = useState<string>();
  const failed = failedSource === src;
  const viewportRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const moved = useRef(false);
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null);
  const stepButtons = useRef<{ [-1]: HTMLElement | null; 1: HTMLElement | null }>({ [-1]: null, 1: null });
  const refocus = useRef<-1 | 1 | null>(null);
  // Stepping is only possible unzoomed, so a picture always arrives fitted; its original arriving keeps the zoom.
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!zoomed || !viewport) return;
    const left = Math.max(0, (viewport.scrollWidth - viewport.clientWidth) / 2);
    const top = Math.max(0, (viewport.scrollHeight - viewport.clientHeight) / 2);
    viewport.scrollTo(left, top);
  }, [zoomed, src]);
  const position = navigation?.position;
  useLayoutEffect(() => {
    const way = refocus.current;
    refocus.current = null;
    if (way) stepButtons.current[way]?.querySelector("button")?.focus();
  }, [position]);
  const canStep = (step: -1 | 1) => !!navigation && !zoomed && navigation.position + step >= 1 && navigation.position + step <= navigation.total;
  function stepTo(step: -1 | 1) {
    if (!navigation || !canStep(step)) return;
    // The button that reaches the last picture its way leaves; the focus it held moves to the way back.
    const leaving = stepButtons.current[step], arriving = navigation.position + step;
    if ((arriving === 1 || arriving === navigation.total) && leaving?.contains(leaving.ownerDocument.activeElement)) refocus.current = step === 1 ? -1 : 1;
    navigation.onStep(step);
  }
  const zoomLabel = t(zoomed ? "channel.imageDialog.fit" : "channel.imageDialog.actualSize");
  const stepButton = (step: -1 | 1) => canStep(step) && <span ref={element => { stepButtons.current[step] = element; }}
    className={`c3-image-step ${step === 1 ? "is-next" : "is-previous"}`}>
    <ChannelAction icon={step === 1 ? "arrowRight" : "arrowLeft"} iconOnly textTooltip
      label={t(step === 1 ? "channel.imageDialog.next" : "channel.imageDialog.previous")} onClick={event => {
        // A press leaves the focus where the dialog opened with it, so the arrow keys go on from there in every browser.
        if (event?.detail) event.currentTarget.closest("dialog")?.querySelector("h2")?.focus({ preventScroll: true });
        stepTo(step);
      }} />
  </span>;
  return <ChannelSettingsDialog title={name} className="c3-image-dialog" material="image" dismissOnBackdrop onClose={onClose}
    caption={navigation && t("channel.imageDialog.position", { position: String(navigation.position), total: String(navigation.total) })}
    onKeyDown={navigation && (event => {
      const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      if (!step || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !canStep(step)) return;
      event.preventDefault();
      stepTo(step);
    })}>
    <div ref={viewportRef} className="c3-image-viewport" data-zoomed={zoomed || undefined} data-steps={navigation ? "" : undefined}
      onTouchStart={event => {
        const touch = event.touches[0];
        swipe.current = navigation && event.touches.length === 1 ? { id: touch.identifier, x: touch.clientX, y: touch.clientY } : null;
      }}
      onTouchEnd={event => {
        const start = swipe.current, touch = start && Array.from(event.changedTouches).find(touch => touch.identifier === start.id);
        swipe.current = null;
        if (!start || !touch) return;
        const dx = touch.clientX - start.x, dy = touch.clientY - start.y;
        if (Math.abs(dx) > SWIPE_DISTANCE_PX && Math.abs(dx) > Math.abs(dy)) stepTo(dx < 0 ? 1 : -1);
      }}
      onTouchCancel={() => { swipe.current = null; }}>
      {failed ? <p className="c3-image-unavailable" role="alert">{t("channel.imageDialog.loadFailed")}</p>
        : <button type="button" className="c3-image-view" aria-label={`${zoomLabel}: ${name}`} onPointerDown={event => {
          moved.current = false;
          if (!zoomed || event.pointerType !== "mouse" || event.button !== 0) return;
          const viewport = event.currentTarget.parentElement!;
          drag.current = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (!start || event.pointerType !== "mouse") return;
          const dx = event.clientX - start.x, dy = event.clientY - start.y;
          if (!moved.current && Math.hypot(dx, dy) < DRAG_ACTIVATION_DISTANCE_PX) return;
          moved.current = true;
          event.currentTarget.parentElement!.scrollTo(start.left - dx, start.top - dy);
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onClick={event => {
          if (!event.detail || !moved.current) setZoomed(value => !value);
        }}>
        <img key={src} src={src} alt={name} draggable={false} onError={() => { setZoomed(false); setFailedSource(src); }} />
      </button>}
    </div>
    {stepButton(-1)}
    {stepButton(1)}
    {progress && <div className="c3-image-progress">{progress}</div>}
    <div className="c3-image-detail">
      {!failed && <ChannelAction icon={zoomed ? "contract" : "expand"} quiet label={zoomLabel}
        labels={[t("channel.imageDialog.fit"), t("channel.imageDialog.actualSize")]} onClick={() => setZoomed(value => !value)} />}
      {description && <p role="status">{description}</p>}
      {actions}
    </div>
  </ChannelSettingsDialog>;
}
