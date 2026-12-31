import type { GlyphName } from "../../ui/icons";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Btn } from "../../components/living/primitives";
import { useLayer } from "../../ui/layer-history";
import { isDismissKey } from "../../ui/shortcut-key";
import "./channel-inline-confirm.css";

// Confirms an action that cannot be undone, such as removing or replacing. `size` is the opening action's: a dense one
// stands beside the heading it serves, while Cancel and Confirm at the foot of the panel stay compact.
export function ChannelInlineConfirm({ label, accessibleLabel = label, confirmLabel, question, describedBy, size = "compact", icon = "trash",
  quiet = false, disabled, busy, onConfirm, form }: {
  label: string; icon?: GlyphName; accessibleLabel?: string; confirmLabel?: string; question: string; describedBy?: string; size?: "compact" | "dense";
  quiet?: boolean; disabled?: boolean; busy?: boolean; onConfirm(): void;
  /** A submit button lets the form validate a draft before revealing this confirmation. */
  form?: { id: string; confirming: boolean; cancel(): void };
}) {
  const [prompt, setPrompt] = useState(false);
  const open = form?.confirming ?? prompt;
  const panelId = useId();
  const container = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const cancel = () => {
    returnFocus.current = true;
    if (form) form.cancel(); else setPrompt(false);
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
        <Btn movesAway icon="x" size="compact" quiet title="common.cancel" cap="common.cancel" onClick={cancel} />
        <Btn movesAway icon={icon} size="compact" tone="danger" title={{ text: confirmLabel ?? accessibleLabel }} cap={{ text: confirmLabel ?? label }}
          disabled={disabled || busy} onClick={() => {
            container.current?.focus({ preventScroll: true });
            setPrompt(false);
            onConfirm();
          }} />
      </div>
    </div> : <Btn movesAway icon={icon} size={size} tone={form ? "primary" : quiet ? undefined : "danger"} quiet={quiet} title={{ text: accessibleLabel }}
      cap={{ text: label }} busy={busy} disabled={disabled || busy} type={form ? "submit" : "button"} form={form?.id} onClick={form ? undefined : () => setPrompt(true)} />}
  </div>;
}
