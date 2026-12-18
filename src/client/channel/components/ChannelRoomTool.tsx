import { createRef, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { VoiceOverlay, isRoomToolPinned, isSpeakerOverlay, type OverlayMode } from "./voice-overlay";
import { FloatingPanel, type PanelWindowControl } from "../../components/living/FloatingPanel";
import { Btn, RangeSlider, SegmentedChoice } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { Tooltip } from "../../components/living/Tooltip";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { panelWindowAPI, SurfaceDocument } from "../../ui/panel-window";
import "./channel-room-tool.css";

export interface RoomToolSurface { open: boolean; document: Document | null; mode?: OverlayMode }
type Slots = { couch: RefObject<HTMLDivElement | null>; conversation: RefObject<HTMLDivElement | null>; voice: RefObject<HTMLDivElement | null> };
const parts = ["couch", "conversation", "voice"] as const;
function target() { const node = document.createElement("div"); node.style.display = "contents"; return node; }
function move(node: HTMLElement, parent: HTMLElement | null) {
  if (!parent || node.parentElement === parent) return;
  if (node.isConnected && parent.isConnected && node.ownerDocument === parent.ownerDocument && "moveBefore" in parent) {
    parent.moveBefore(node, null);
  } else parent.append(node);
}

function WindowSettings({ opacity, perPixel, onOpacity, onPin }: { opacity: number; perPixel(): boolean; onOpacity(value: number): void; onPin(): void }) {
  const { t } = useCopy();
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const panelRef = useAnchoredPopover(anchor, panel, { side: "above" });
  return <span ref={anchor} className="c3-room-tool-settings">
    <Btn icon="pin" size="compact" quiet textTooltip title="channel.roomTool.settings"
      hasPopup="dialog" popoverTarget={id} controls={id} expanded={open} />
    <div ref={panelRef} id={id} popover="auto" role="dialog" aria-label={t("channel.roomTool.settings")} className="lr-anchored-card"
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }}>
      <p>{t("channel.roomTool.pinHelp")}</p>
      <label className="c3-room-tool-opacity">
        <span>{t(open && perPixel() ? "channel.roomTool.backingOpacity" : "channel.roomTool.opacity")}</span><span aria-hidden="true">{opacity}%</span>
        <RangeSlider min={0} max={100} value={opacity} aria-valuetext={`${opacity}%`} onChange={event => onOpacity(event.currentTarget.valueAsNumber)} />
      </label>
      <Btn icon="pin" className="c3-room-tool-pin" size="compact" tone="primary" title="channel.roomTool.pin" cap="channel.roomTool.pin"
        onClick={() => { panel.current?.hidePopover(); onPin(); }} />
    </div>
  </span>;
}

/** Three page slots share one room tool without remounting their content. */
export function ChannelRoomTool({ sessionId, title, voiceRoomName, home, returnHome, triggerHome, allowInlineTrigger = true, surface, onSurfaceChange, couch, conversation, voice }: {
  sessionId: string | null; title: string; voiceRoomName?: string; home: Slots; surface: RoomToolSurface; onSurfaceChange: (surface: RoomToolSurface) => void;
  returnHome?: HTMLElement | null;
  triggerHome?: HTMLElement | null;
  allowInlineTrigger?: boolean;
  couch: ReactNode; conversation: ReactNode; voice: ReactNode;
}) {
  const { t } = useCopy();
  const id = useId();
  const couchSlot = useRef<HTMLDivElement>(null), conversationSlot = useRef<HTMLDivElement>(null), voiceSlot = useRef<HTMLDivElement>(null);
  const [targets] = useState(() => ({ couch: target(), conversation: target(), voice: target() }));
  const panel = useRef<PanelWindowControl>(null);
  const [opacity, setOpacity] = useState(80);
  const mode = surface.mode ?? "panel";
  const [overlayTarget, setOverlayTarget] = useState<HTMLDivElement | null>(null);
  const [readyDocument, setReadyDocument] = useState<Document | null>(null);
  useLayoutEffect(() => { setReadyDocument(null); }, [sessionId]);
  const detached = Boolean(surface.document && surface.document !== document);
  const windowAvailable = panelWindowAPI(typeof window === "undefined" ? null : window);
  const inline = (surface.open && !detached) || !windowAvailable;
  const showTrigger = surface.open || allowInlineTrigger || Boolean(windowAvailable);
  // Moving to a different portal home or mounting the trigger creates a new invoker for the panel's click listener.
  const trigger = useMemo(() => createRef<HTMLButtonElement>(), [triggerHome, showTrigger]);
  const [available, setAvailable] = useState(!!window.piikVoiceOverlay);
  useLayoutEffect(() => {
    const refresh = () => setAvailable(!!window.piikVoiceOverlay);
    refresh(); window.addEventListener("piik-overlay-available", refresh);
    return () => window.removeEventListener("piik-overlay-available", refresh);
  }, []);
  const bridge = detached && available && readyDocument === surface.document ? readyDocument?.defaultView?.piikSetVoiceOverlay : undefined;
  // A window the App composes per pixel shows the desktop where the page paints nothing. The App can add its flag after
  // the window is ready, so it is read when the settings open and when pinning.
  const perPixel = () => !!bridge && readyDocument?.defaultView?.piikVoiceOverlayTransparency === "per-pixel";
  const [seeThrough, setSeeThrough] = useState(false);
  const overlay = isSpeakerOverlay(mode);
  const pinned = isRoomToolPinned(mode);
  const canPin = bridge && (overlay || bridge.supportedModes?.includes("panel-pinned"));
  const panelOpen = surface.open && !overlay;
  const voiceInTool = surface.open && !pinned;
  const presentation = (next: OverlayMode) => {
    // Per pixel, the window stays whole and the slider sets the content's backing instead.
    const clear = perPixel();
    if (bridge && !bridge(next, clear ? 100 : opacity)) return;
    setSeeThrough(clear);
    onSurfaceChange({ ...surface, mode: next });
  };
  useLayoutEffect(() => {
    if (overlay && !voiceRoomName) presentation("panel");
  }, [overlay, voiceRoomName, bridge]);
  const label = pinned ? t("channel.roomTool.unlock") : surface.open ? t("channel.roomTool.returnRoomToPage")
    : inline ? t("channel.roomTool.roomPanel")
    : t("channel.roomTool.popOutRoom");
  // A stable home ref can point to a new layout slot; an open tool keeps its content.
  const place = (open: boolean) => {
    move(targets.couch, (open && !overlay ? couchSlot : home.couch).current);
    move(targets.conversation, (open && !overlay ? conversationSlot : home.conversation).current);
    move(targets.voice, (open && !pinned ? voiceSlot : home.voice).current);
  };
  useLayoutEffect(() => {
    place(surface.open);
  });
  useEffect(() => () => { for (const part of parts) targets[part].remove(); }, [targets]);
  const entry = <div className="c3-room-tool-entry">
    <Tooltip text={label}>
      <button ref={trigger} type="button" className={`lr-btn is-compact is-quiet${surface.open ? " is-on" : ""}`} aria-label={label}
        aria-haspopup="dialog" aria-expanded={surface.open} popoverTarget={detached ? undefined : id}>
        <Glyph name={pinned ? "pin" : surface.open ? "pipExit" : "pip"} size={18} />
      </button>
    </Tooltip>
  </div>;
  return <>
    {panelOpen && returnHome && createPortal(<>
      <strong>{title}</strong><p>{t("channel.roomTool.inWindow")}</p>
      <Btn icon="pipExit" size="compact" cap="channel.roomTool.returnRoomToPage" title="channel.roomTool.returnRoomToPage"
        onClick={() => detached ? panel.current?.close() : trigger.current?.click()} />
    </>, returnHome)}
    {showTrigger && (triggerHome ? createPortal(entry, triggerHome) : entry)}
    <FloatingPanel key={sessionId} onDetachedTrigger={pinned ? () => presentation(overlay ? "editing" : "panel") : undefined} onNativeReady={setReadyDocument}
      windowControl={panel} id={id} trigger={trigger} title={overlay ? voiceRoomName ?? title : title}
      directWindow className={`c3-room-tool${pinned ? " is-room-pinned" : ""}${pinned && seeThrough ? " is-see-through" : ""}`}
      style={seeThrough ? { "--room-backing": opacity / 100 } as CSSProperties : undefined}
      onOpenChange={(open, owner) => {
        // Placement-dependent children must render against their new ancestry.
        if (owner === document) setReadyDocument(null);
        place(open);
        onSurfaceChange({ open, document: owner, mode: open ? mode : "panel" });
      }}>
      {voiceInTool && voiceRoomName && <div className="c3-room-tool-modes">
        <SegmentedChoice<"panel" | "editing"> label={t("channel.roomTool.roomPanel")}
          options={[{ value: "panel", label: t("conversation.chat") },
            { value: "editing", label: t("channel.roomTool.voice") }]}
          value={overlay ? "editing" : "panel"} onChange={presentation} />
      </div>}
      <div ref={couchSlot} className="c3-room-slot" />
      <div ref={conversationSlot} className="c3-room-slot" />
      <div ref={setOverlayTarget} className="c3-room-slot" />
      <div className="c3-room-tool-footer" hidden={!voiceInTool}>
        <div ref={voiceSlot} className="c3-room-slot" />
        {canPin && voiceInTool && <WindowSettings opacity={opacity} perPixel={perPixel} onOpacity={setOpacity}
          onPin={() => presentation(overlay ? "pinned" : "panel-pinned")} />}
      </div>
    </FloatingPanel>
    <SurfaceDocument.Provider value={panelOpen ? surface.document : null}>
      {createPortal(couch, targets.couch, sessionId)}
      {createPortal(conversation, targets.conversation)}
    </SurfaceDocument.Provider>
    <SurfaceDocument.Provider value={voiceInTool ? surface.document : null}>
      <VoiceOverlay.Provider value={overlay && overlayTarget ? { mode, target: overlayTarget } : null}>
        {createPortal(voice, targets.voice, sessionId)}
      </VoiceOverlay.Provider>
    </SurfaceDocument.Provider>
  </>;
}
