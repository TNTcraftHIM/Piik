import { useCopy } from "../../ui/copy";
import { useClipboardResult } from "../../ui/use-clipboard-result";
import { Btn } from "../../components/living/primitives";
import "./invitation-link.css";

export function InvitationLink({ url, label, copyLabel, disabled = false }: { url: string; label: string; copyLabel?: string; disabled?: boolean }) {
  const { t } = useCopy();
  const clipboard = useClipboardResult(url);
  const copied = clipboard.status === "copied", failed = clipboard.status === "failed";
  const action = copied ? t("common.copied") : copyLabel ?? t("channel.invitationLink.copyInvitation");
  return <div className="c3-invitation-link">
    <Btn icon={copied ? "check" : failed ? "alert" : "copy"} tone="primary" size="compact"
      title={{ text: action }} cap={{ text: action }}
      disabled={disabled} onClick={clipboard.copy} />
    <input className="c3-input" readOnly value={url} aria-label={label} onFocus={event => event.currentTarget.select()} />
    <p role="status" aria-atomic="true" className={failed ? undefined : "visually-hidden"}>
      {failed ? t("channel.invitationLink.copyFailed") : copied ? t("common.copied") : null}
    </p>
  </div>;
}
