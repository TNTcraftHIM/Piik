import { useEffect, useId, useSyncExternalStore, type CSSProperties } from "react";
import { setChatOverlay, useChatOverlay } from "../../lib/chat-overlay";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { CHAT_OVERLAY_LIMITS } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";
import { Btn, DisclosureSummary, RangeSlider, SwitchItem } from "./primitives";
import { participantColor } from "./participant-color";
import "./room-chat-overlay.css";
import { useSurfaceDocument } from "../../ui/panel-window";

export function RoomChatToggle() {
  const { enabled } = useChatOverlay();
  return <span className="lr-chat-overlay-toggle"><Btn icon="danmaku" quiet
    title={enabled ? "interaction.overlay.hide" : "interaction.overlay.show"}
    textTooltip
    hintText={enabled ? undefined : "interaction.overlay.showHint"}
    pressed={enabled} tone={enabled ? "on" : undefined}
    onClick={() => setChatOverlay({ enabled: !enabled })} /></span>;
}

export function RoomChatOverlaySettings() {
  const overlay = useChatOverlay();
  const { t } = useCopy();
  const id = useId();
  return <div className="lr-chat-overlay-settings">
    {(["scale", "opacity", "speed"] as const).map(property => {
      const percent = Math.round(overlay[property] * 100);
      const label = t(`interaction.overlay.${property}`);
      return <div className="lr-chat-setting" key={property}>
        <label htmlFor={`${id}-${property}`}>
          {label}
          <output className="lr-volume-value" htmlFor={`${id}-${property}`}>{percent}%</output>
        </label>
        <RangeSlider id={`${id}-${property}`} min={CHAT_OVERLAY_LIMITS[property][0] * 100}
          max={CHAT_OVERLAY_LIMITS[property][1] * 100} step={10} value={percent}
          aria-label={label} aria-valuetext={`${percent}%`}
          onChange={event => setChatOverlay({ [property]: Number(event.target.value) / 100 })} />
      </div>;
    })}
    <div>
      <SwitchItem checked={overlay.colorBySender} onChange={colorBySender => setChatOverlay({ colorBySender })}
        label={t("interaction.overlay.colorBySender")} />
    </div>
    <p>{t("interaction.settingsHint")}</p>
  </div>;
}

/** In a player's settings the appearance stays folded: the player's bar already shows and hides the messages. */
export function RoomChatOverlayDetails() {
  const { t } = useCopy();
  return <details className="lr-chat-overlay-details">
    <DisclosureSummary>{t("playback.overlay")}</DisclosureSummary>
    <RoomChatOverlaySettings />
  </details>;
}

export function RoomChatOverlay({ session, visible }: { session: RoomInteractionSession | null; visible: boolean }) {
  return session ? <ConnectedOverlay key={session.key} session={session} visible={visible} /> : null;
}

function ConnectedOverlay({ session, visible }: { session: RoomInteractionSession; visible: boolean }) {
  const overlayMessages = useSyncExternalStore(session.subscribe, () => session.getSnapshot().overlayMessages);
  const overlay = useChatOverlay();
  const shown = visible && overlay.enabled;
  const ownerDocument = useSurfaceDocument();
  useEffect(() => {
    if (!ownerDocument) return;
    let release: (() => void) | undefined;
    const sync = () => {
      if (shown && !ownerDocument.hidden) release ??= session.showOverlay();
      else { release?.(); release = undefined; }
    };
    sync();
    ownerDocument.addEventListener("visibilitychange", sync);
    return () => {
      ownerDocument.removeEventListener("visibilitychange", sync);
      release?.();
    };
  }, [session, shown, ownerDocument]);
  return shown ? <div className="lr-chat-overlay" aria-hidden="true"
    style={{ "--chat-scale": overlay.scale, opacity: overlay.opacity } as CSSProperties}>
    {overlayMessages.map(message => <ChatFlight key={message.id} message={message} now={session.now} colorBySender={overlay.colorBySender} />)}
  </div> : null;
}

function ChatFlight({ message, now, colorBySender }: {
  message: ReturnType<RoomInteractionSession["getSnapshot"]>["overlayMessages"][number]; now: () => number; colorBySender: boolean;
}) {
  return <span className={`lr-chat-flight${colorBySender ? " is-colored" : ""}`} data-lane={message.lane} style={{ "--chat-lane": message.lane,
    "--chat-person-color": colorBySender ? participantColor(message.sender.peerId) : undefined,
    animationDuration: `${message.durationMs}ms` } as CSSProperties} onAnimationStart={event => {
      // Mounting or returning from reduced motion uses the remaining lifetime.
      const ownerWindow = event.currentTarget.ownerDocument.defaultView;
      for (const animation of event.currentTarget.getAnimations()) {
        if (ownerWindow && animation instanceof ownerWindow.CSSAnimation && animation.animationName === "lr-chat-flight") {
          animation.currentTime = Math.min(message.durationMs, Math.max(0, message.durationMs - (message.expiresAt - now())));
        }
      }
    }}>
    {message.payload.kind === "chat" && message.payload.text}
  </span>;
}
