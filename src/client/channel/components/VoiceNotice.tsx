import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Btn } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./channel-voice-rooms.css";

/** Stands over the voice controls that hold it, so what it says moves none of them. */
export function VoiceNotice({ failure, children }: { failure?: boolean; children?: ReactNode }) {
  const shown = Boolean(children);
  const holder = useRef<HTMLElement | null>(null), notice = useRef<HTMLDivElement>(null);
  useAnchoredPopover(holder, notice, { side: "above", align: "start" });
  useLayoutEffect(() => {
    const element = notice.current;
    if (!element) return;
    if (!shown) {
      if (element.matches(":popover-open")) element.hidePopover();
      return;
    }
    // The volume card of the control just pressed stands in the same place and gives it up.
    holder.current?.querySelector<HTMLElement>(".lr-audio-volume-popover:popover-open")?.hidePopover();
    element.showPopover();
  }, [shown]);
  return <div ref={element => { notice.current = element; holder.current = element?.parentElement ?? null; }} popover="manual"
    role={failure ? undefined : "status"} className={`lr-anchored-card c3-voice-notice${failure ? " is-failure" : ""}`}>{children}</div>;
}

/** Why a press on the voice controls did nothing, until the next press or its dismissal. */
export function VoiceFailure({ error, action, onDismiss }: { error: string | null; action?: ReactNode; onDismiss(): void }) {
  return <VoiceNotice failure>{error && <>
    <ChannelSettingsError error={error} />
    {action}
    <Btn icon="x" title="notice.dismiss" textTooltip size="dense" quiet onClick={onDismiss} />
  </>}</VoiceNotice>;
}
