import { useLayoutEffect, useState } from "react";
export { protectFormComposition as protectRoomComposition } from "../../ui/shortcut-key";

/** Resume editing when disabling the submitted form moved focus to the document. */
export function useRoomFormFocus(blocked: boolean) {
  const [field, setField] = useState<HTMLInputElement | null>(null);
  useLayoutEffect(() => {
    if (blocked || !field) return;
    setField(null);
    const owner = field.ownerDocument;
    const active = owner.activeElement;
    if ((active === owner.body || active?.matches("button[type=submit]:disabled") && field.form?.contains(active)) && field.getClientRects().length) {
      field.focus();
    }
  }, [blocked, field]);
  return (form: HTMLFormElement) => {
    const field = form.querySelector<HTMLInputElement>("input.c3-input:focus")
      ?? form.querySelector<HTMLInputElement>("input.c3-input:not([hidden])");
    return () => setField(field);
  };
}
