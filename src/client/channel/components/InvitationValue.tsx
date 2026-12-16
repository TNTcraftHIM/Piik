import { useId, type ReactNode } from "react";
import { Btn } from "../../components/living/primitives";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import "./invitation-value.css";

/** One value to give a friend: its name, then the value and the button that copies it on one row, the row Join a
 *  room takes it in. The invitation's link is the card's main action; another value copies in the tonal style.
 *  Until the value exists its row waits in place, so nothing moves when it arrives. */
export function InvitationValue({ label, glyph, value, text = value, copyLabel, primary = false, className, action, children }: {
  label: string; glyph: GlyphName; value?: string; text?: string; copyLabel: string; primary?: boolean;
  className?: string; action?: ReactNode; children?: ReactNode;
}) {
  const { t } = useCopy();
  const id = useId();
  const clipboard = useClipboardResult(value);
  const copied = clipboard.status === "copied", failed = clipboard.status === "failed";
  return <div className={className ? `c3-invitation-value ${className}` : "c3-invitation-value"}>
    <label htmlFor={id}>{label}</label>
    {action}
    <div className="c3-invitation-value-row">
      <span className="lr-input"><Glyph name={glyph} size={18} />
        <input id={id} readOnly dir="ltr" disabled={value === undefined} value={text ?? ""}
          onFocus={event => event.currentTarget.select()} /></span>
      <Btn icon={copied ? "check" : failed ? "alert" : "copy"} tone={primary ? "primary" : undefined}
        className={primary ? undefined : "is-tonal"} size="compact" disabled={value === undefined}
        title={{ text: copied ? t("common.copied") : copyLabel }} cap={{ text: copied ? t("common.copied") : t("common.copy") }}
        onClick={clipboard.copy} />
    </div>
    {children}
    <p role="status" aria-atomic="true" className={failed ? undefined : "visually-hidden"}>
      {failed ? t("screen.copyManually") : copied ? t("common.copied") : null}
    </p>
  </div>;
}
