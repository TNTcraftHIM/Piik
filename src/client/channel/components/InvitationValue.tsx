import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Btn } from "../../components/living/primitives";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { onPhone } from "../../lib/workspace-metrics";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { useSurfaceDocument } from "../../ui/panel-window";
import { useSettingsAction } from "../../ui/use-settings-action";
import "./invitation-value.css";

/** One value to give a friend: its name, then the value and the button that copies it on one row, the row Join a
 *  room takes it in. The invitation's link is the card's main action; another value copies in the tonal style.
 *  On a phone the link also goes straight to another app, through the system's own sheet.
 *  Until the value exists its row waits in place, so nothing moves when it arrives. A value made on request waits
 *  behind the same button, so the row needs no second control: a reveal with a label of its own shows the value first
 *  and copies it after, and one without is the copy itself, which goes on once the value is there. */
export function InvitationValue({ label, glyph, value, text = value, placeholder, copyLabel, reveal, primary = false, className, action, children }: {
  label: string; glyph: GlyphName; value?: string; text?: string; placeholder?: string; copyLabel: string;
  reveal?: { label?: string; busy: boolean; run(): void };
  primary?: boolean; className?: string; action?: ReactNode; children?: ReactNode;
}) {
  const { t } = useCopy();
  const id = useId();
  const clipboard = useClipboardResult(value);
  const view = useSurfaceDocument()?.defaultView;
  const share = useSettingsAction(primary, value);
  const systemShare = primary && view && typeof view.navigator?.share === "function" && onPhone(view);
  const [sharing, setSharing] = useState(false);
  const [feedback, setFeedback] = useState<"copy" | "share">("copy");
  function sendInvitation() {
    if (!systemShare || !value || sharing) return;
    setSharing(true);
    setFeedback("share");
    void share.run(() => view.navigator.share({ url: value })).finally(() => setSharing(false));
  }
  const copied = feedback === "copy" && clipboard.status === "copied", failed = feedback === "copy" && clipboard.status === "failed";
  const shareFailed = feedback === "share" && share.error;
  const revealing = value === undefined ? reveal : undefined;
  const copyAwaits = useRef(false);
  useEffect(() => {
    if (!value || !copyAwaits.current) return;
    copyAwaits.current = false;
    clipboard.copy();
  }, [value]);
  const button = revealing?.label ? { icon: "eye" as const, label: revealing.label, cap: t("common.show"), onClick: revealing.run }
    : { icon: copied ? "check" as const : failed ? "alert" as const : "copy" as const, label: copied ? t("common.copied") : copyLabel,
      cap: copied ? t("common.copied") : t("common.copy"),
      onClick: revealing ? () => { copyAwaits.current = true; revealing.run(); } : clipboard.copy };
  return <div className={className ? `c3-invitation-value ${className}` : "c3-invitation-value"}>
    <label htmlFor={id}>{label}</label>
    {action}
    <div className="c3-invitation-value-row">
      <span className="lr-input"><Glyph name={glyph} size={18} />
        <input id={id} readOnly dir="ltr" disabled={value === undefined} value={text ?? ""} placeholder={placeholder}
          onFocus={event => event.currentTarget.select()} /></span>
      {systemShare && <Btn icon="send" className="is-tonal" size="compact" title="invite.room.send" textTooltip
        busy={sharing} disabled={!value || sharing} onClick={sendInvitation} />}
      <Btn icon={button.icon} tone={primary ? "primary" : undefined} className={primary ? undefined : "is-tonal"} size="compact"
        busy={revealing?.busy} disabled={revealing ? revealing.busy : value === undefined}
        title={{ text: button.label }} cap={{ text: button.cap }} onClick={() => { setFeedback("copy"); button.onClick(); }} />
    </div>
    {children}
    <p role="status" aria-atomic="true" className={failed || shareFailed ? undefined : "visually-hidden"}>
      {shareFailed ? t("invite.room.sendFailed") : failed ? t("screen.copyManually") : copied ? t("common.copied") : null}
    </p>
  </div>;
}
