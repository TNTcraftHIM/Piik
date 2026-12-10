import type { GlyphName } from "../../ui/icons";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Btn } from "../../components/living/primitives";
import { useLayer } from "../../ui/layer-history";
import { isDismissKey } from "../../ui/shortcut-key";
import "./channel-inline-confirm.css";

// Confirms an action that cannot be undone, such as removing or replacing; the commit repeats the trigger after Cancel.
export function ChannelInlineConfirm({ label, accessibleLabel = label, question, describedBy, size = "compact", icon = "trash",
  triggerStyle = "danger", disabled, busy, onConfirm }: {
  label: string; icon?: GlyphName; accessibleLabel?: string; question: string; describedBy?: string; size?: "compact" | "dense";
  triggerStyle?: "danger" | "quiet-icon"; disabled?: boolean; busy?: boolean; onConfirm(): void;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const container = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const cancel = () => {
    returnFocus.current = true;
    setOpen(false);
  };
  useLayer(open, cancel, true);
  useLayoutEffect(() => {
    if (open) {
      container.current?.querySelector("button")?.focus();
    } else if (returnFocus.current) {
      returnFocus.current = false;
      container.current?.querySelector("button")?.focus();
    }
  }, [open]);
  return <div ref={container} tabIndex={-1} className="c3-inline-confirm" onKeyDown={event => {
    if (open && isDismissKey(event.nativeEvent)) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  }}>
    {open ? <div className="c3-inline-confirm-panel" role="group" aria-labelledby={panelId} aria-describedby={describedBy}>
      <p id={panelId}>{question}</p>
      <div className="c3-form-actions">
        <Btn icon="x" size={size} quiet title="common.cancel" cap="common.cancel" onClick={cancel} />
        <Btn icon={icon} size={size} tone="danger" title={{ text: accessibleLabel }} cap={{ text: label }}
          disabled={disabled || busy} onClick={() => {
            container.current?.focus({ preventScroll: true });
            setOpen(false);
            onConfirm();
          }} />
      </div>
    </div> : triggerStyle === "quiet-icon"
      ? <Btn icon={icon} size={size} quiet title={{ text: accessibleLabel }}
        busy={busy} disabled={disabled || busy} onClick={() => setOpen(true)} />
      : <Btn icon={icon} size={size} tone="danger" title={{ text: accessibleLabel }}
        cap={{ text: label }} busy={busy} disabled={disabled || busy} onClick={() => setOpen(true)} />}
  </div>;
}
