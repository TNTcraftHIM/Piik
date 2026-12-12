/** IME and alternate-layout text entry own these events before any local shortcut. */
export function isComposingOrAltGraph(event: Pick<KeyboardEvent, "isComposing" | "keyCode" | "getModifierState">): boolean {
  return event.isComposing || event.keyCode === 229 || event.getModifierState("AltGraph");
}

export function isDismissKey(event: KeyboardEvent): boolean {
  return event.key === "Escape" && !event.defaultPrevented && !event.repeat && !event.isComposing && event.keyCode !== 229;
}

/** Keep IME candidate confirmation and dismissal inside the active text control instead of submitting or closing a parent dialog. */
export function protectFormComposition(event: { key: string; nativeEvent: Pick<KeyboardEvent, "isComposing" | "keyCode">; preventDefault(): void }): void {
  if ((event.key === "Enter" || event.key === "Escape")
      && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
    event.preventDefault();
  }
}
