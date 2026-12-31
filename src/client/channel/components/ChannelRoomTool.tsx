import { createRef, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChatTabLabel } from "./ChatTabLabel";
import { isRoomToolPinned, isSpeakerOverlay, type OverlayMode } from "./voice-overlay";
import { FloatingPanel } from "../../components/living/FloatingPanel";
import { Btn, SegmentedChoice, SwitchItem } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { Tooltip } from "../../components/living/Tooltip";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { panelWindowAPI } from "../../ui/panel-window";
import "./channel-room-tool.css";

export interface RoomToolSurface { open: boolean; document: Document | null; mode?: OverlayMode }

function WindowSettings({ transparent, perPixel, onTransparent, onPin, onOpenChange }: {
  transparent: boolean; perPixel(): boolean; onTransparent(value: boolean): void; onPin(): void; onOpenChange(open: boolean): void;
}) {
  const { t } = useCopy();
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const panelRef = useAnchoredPopover(anchor, panel, { side: "above" });
  return <span ref={anchor} className="c3-room-tool-settings">
    <Btn icon="pin" size="compact" quiet title="channel.roomTool.settings" cap="channel.roomTool.pin"
      hasPopup="dialog" popoverTarget={id} controls={id} expanded={open} />
    <div ref={panelRef} id={id} popover="auto" role="dialog" aria-label={t("channel.roomTool.settings")} className="lr-anchored-card"
      onToggle={event => {
        if (event.target === event.currentTarget) {
          const next = event.newState === "open";
          setOpen(next);
          onOpenChange(next);
        }
      }}>
      <p>{t("channel.roomTool.pinHelp")}</p>
      {open && perPixel() && <SwitchItem label={t("channel.roomTool.transparent")} checked={transparent} onChange={onTransparent} />}
      <Btn icon="pin" className="c3-room-tool-pin" size="compact" tone="primary" title="channel.roomTool.pin" cap="channel.roomTool.pin"
        onClick={() => { panel.current?.hidePopover(); onPin(); }} />
    </div>
  </span>;
}

/** The room beside other windows: its couch, its chat and its call once more, while the page keeps its own. */
export function ChannelRoomTool({ sessionId, title, voiceRoomName, unread = false, triggerHome, allowInlineTrigger = true, surface, onSurfaceChange, children, voicePeople, voiceControls }: {
  sessionId: string | null; title: string; voiceRoomName?: string; unread?: boolean; surface: RoomToolSurface; onSurfaceChange: (surface: RoomToolSurface) => void;
  triggerHome?: HTMLElement | null;
  allowInlineTrigger?: boolean;
  /** The tool's Chat page, given whether it shows. It stays while the Voice page does. */
  children(shown: boolean): ReactNode;
  /** The tool's Voice page. */
  voicePeople: ReactNode;
  /** The call's controls at the foot of the window. */
  voiceControls: ReactNode;
}) {
  const { t } = useCopy();
  const id = useId();
  const [transparent, setTransparent] = useState(() => readRoomPreferences("roomWindowTransparent"));
  const mode = surface.mode ?? "panel";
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
  const [settingsOpen, setSettingsOpen] = useState(false);
  const overlay = isSpeakerOverlay(mode);
  const pinned = isRoomToolPinned(mode);
  const canPin = bridge && (overlay || bridge.supportedModes?.includes("panel-pinned"));
  const interactive = surface.open && !pinned;
  if (settingsOpen && (!canPin || !interactive)) setSettingsOpen(false);
  // The settings show what pinning leaves while they are open.
  const clearSurface = transparent && (pinned || settingsOpen) && perPixel();
  const presentation = (next: OverlayMode) => {
    // An App that cannot leave the background out fades the whole window a little instead.
    if (bridge && !bridge(next, perPixel() ? 100 : 80)) return;
    onSurfaceChange({ ...surface, mode: next });
  };
  useLayoutEffect(() => {
    if (overlay && !voiceRoomName) presentation("panel");
  }, [overlay, voiceRoomName, bridge]);
  const label = pinned ? t("channel.roomTool.unlock") : surface.open ? t(detached ? "channel.roomTool.closeWindow" : "channel.roomTool.closePanel")
    : inline ? t("channel.roomTool.openPanel")
    : t("channel.roomTool.popOutRoom");
  const entry = <div className="c3-room-tool-entry">
    <Tooltip text={label}>
      <button ref={trigger} type="button" className={`lr-btn is-compact is-quiet${surface.open ? " is-on" : ""}`} aria-label={label}
        aria-haspopup="dialog" aria-expanded={surface.open} popoverTarget={detached ? undefined : id}>
        <Glyph name={pinned ? "pin" : surface.open ? "pipExit" : "pip"} size={18} />
      </button>
    </Tooltip>
  </div>;
  return <>
    {showTrigger && (triggerHome ? createPortal(entry, triggerHome) : entry)}
    <FloatingPanel key={sessionId} onDetachedTrigger={pinned ? () => presentation(overlay ? "editing" : "panel") : undefined} onNativeReady={setReadyDocument}
      id={id} trigger={trigger} title={overlay ? voiceRoomName ?? title : title}
      directWindow className={`c3-room-tool${pinned ? " is-room-pinned" : ""}${clearSurface ? " is-see-through" : ""}`}
      onOpenChange={(open, owner) => {
        if (owner === document) setReadyDocument(null);
        onSurfaceChange({ open, document: owner, mode: open ? mode : "panel" });
      }}>
      {interactive && voiceRoomName && <div className="c3-room-tool-modes">
        <SegmentedChoice<"panel" | "editing"> label={t("channel.roomTool.roomPanel")}
          options={[{ value: "panel", label: <ChatTabLabel unread={unread && overlay} /> },
            { value: "editing", label: t("channel.roomTool.voice") }]}
          value={overlay ? "editing" : "panel"} onChange={presentation} />
      </div>}
      {surface.open && children(!overlay)}
      {overlay && voicePeople}
      {interactive && detached && <div className="c3-room-tool-footer">
        {voiceControls}
        {canPin && <WindowSettings transparent={transparent} perPixel={perPixel}
          onTransparent={value => { setTransparent(value); saveRoomPreferences({ roomWindowTransparent: value }); }}
          onPin={() => presentation(overlay ? "pinned" : "panel-pinned")} onOpenChange={setSettingsOpen} />}
      </div>}
    </FloatingPanel>
  </>;
}
