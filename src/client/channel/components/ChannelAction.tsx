import type { MouseEvent } from "react";
import { Btn } from "../../components/living/primitives";
import type { GlyphName } from "../../ui/icons";

/** Shared channel action button with production geometry and guidance. */
export function ChannelAction({ icon, label, labels, accessibleLabel, onClick, disabled, busy, pressed, danger, primary, textTooltip, hasPopup, iconOnly = false, quiet = false, type = "button", form }: {
  icon: GlyphName; label: string; labels?: readonly string[]; accessibleLabel?: string; onClick?: (event?: MouseEvent<HTMLButtonElement>) => void; hasPopup?: "dialog"; disabled?: boolean;
  busy?: boolean; pressed?: boolean; danger?: boolean; primary?: boolean;
  iconOnly?: boolean; quiet?: boolean;
  textTooltip?: boolean; type?: "button" | "submit"; form?: string;
}) {
  return <Btn icon={icon} title={{ text: accessibleLabel ?? label }} cap={iconOnly ? undefined : { text: label, captions: labels }}
    size="compact" quiet={quiet} tone={danger ? "danger" : primary ? "primary" : undefined}
    type={type} form={form} hasPopup={hasPopup} onClick={onClick} disabled={disabled || busy} busy={busy} pressed={pressed} textTooltip={textTooltip} />;
}
