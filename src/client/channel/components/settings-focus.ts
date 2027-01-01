import { elementVisible } from "../../ui/element-visible";

/** The room's device controls can open personal settings from a detached window. */
export function restoreSettingsFocus(owner: Document | null, opener: HTMLButtonElement) {
  owner?.defaultView?.requestAnimationFrame(() => {
    const trigger = opener.isConnected ? opener : opener.ownerDocument.getElementById(opener.id);
    const returnToInvoker = owner.defaultView?.piikNativeWindow !== "integrated" || trigger?.ownerDocument === owner;
    const target = returnToInvoker && elementVisible(trigger, { checkVisibilityCSS: true }) && !trigger.closest("[inert]")
      ? trigger : owner.querySelector<HTMLButtonElement>(".lr-header-more button");
    target?.ownerDocument.defaultView?.focus();
    target?.focus({ preventScroll: true });
  });
}
