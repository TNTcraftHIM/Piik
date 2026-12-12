import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { NumberControl } from "../../../src/client/components/living/NumberControl";


export function checkQualityKeyboardDraft() {
  const panel = document.createElement("div");
  document.body.append(panel);
  const root = createRoot(panel);
  const submitted: number[] = [];
  try {
    flushSync(() => root.render(createElement(NumberControl, {
      value: 30, min: 15, max: 120, step: 1, buttonSteps: 1, unit: "fps", name: "maxFramerate",
      label: "Frame rate", disabled: false, className: "lr-quality-rate",
      onChange: value => submitted.push(value), children: field => field,
    })));
    const input = panel.querySelector<HTMLInputElement>('input[name="maxFramerate"]')!;
    const stepper = input.closest(".lr-quality-number")!.querySelector("button")!;
    const key = (key: string, options: KeyboardEventInit = {}) =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
    input.focus();
    input.value = "45";
    stepper.focus();
    input.focus();
    key("Escape", { isComposing: true });
    key("Escape", { repeat: true });
    if (input.value !== "45" || document.activeElement !== input || submitted.length) {
      throw new Error("Group navigation and IME/repeated Escape must preserve the draft");
    }
    key("Escape");
    if (Number(input.value) !== 30 || document.activeElement === input || submitted.length) {
      throw new Error("Escape must discard the draft without changing the accepted rate");
    }
    input.focus();
    input.value = "48";
    key("Enter");
    if (submitted.join(",") !== "48" || Number(input.value) !== 30 || document.activeElement === input) {
      throw new Error("Enter must submit once and show the owner's accepted rate");
    }
  } finally { root.unmount(); panel.remove(); }
}
