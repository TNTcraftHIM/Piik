import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";

export function NumberControl({ value, min, max, step, buttonSteps, unit, showUnit = true, name, label, placeholder, describedBy, invalidMessage, failed, disabled, onChange, className, children }: {
  value: number | null;
  min: number;
  max: number;
  step: number;
  buttonSteps?: number;
  unit: string;
  showUnit?: boolean;
  name: string;
  label: string;
  placeholder?: string;
  describedBy?: string;
  /** The default sentence gives the range and unit of a whole number: a field with another step or no unit gives its own. */
  invalidMessage?: string;
  /** The owner could not use the value, such as a port the App could not open; it says why through `describedBy`. */
  failed?: boolean;
  disabled: boolean;
  onChange: (value: number) => void;
  className: string;
  children: (input: ReactNode, select: (value: number) => void, reset: (focus?: boolean) => void) => ReactNode;
}) {
  const { t } = useCopy();
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null), error = useRef<HTMLElement>(null);
  const savedValue = value === null ? "" : String(value);
  useEffect(() => { input.current!.value = savedValue; }, [savedValue]);
  useEffect(() => setInvalid(false), [value, min, max, step]);
  useEffect(() => {
    const message = invalid ? error.current : null;
    if (!message) return;
    // Reveal the error inside its panel without scrolling the page behind it.
    const { body, defaultView } = message.ownerDocument;
    if (!defaultView) return;
    const { top, bottom } = message.getBoundingClientRect();
    for (let panel = message.parentElement; panel && panel !== body; panel = panel.parentElement) {
      const overflow = defaultView.getComputedStyle(panel).overflowY;
      if (panel.scrollHeight <= panel.clientHeight || (overflow !== "auto" && overflow !== "scroll")) continue;
      const visibleTop = panel.getBoundingClientRect().top + panel.clientTop;
      const visibleBottom = visibleTop + panel.clientHeight;
      const { scrollMarginTop, scrollMarginBottom } = defaultView.getComputedStyle(message);
      if (bottom > visibleBottom) panel.scrollTop += Math.ceil(bottom - visibleBottom + parseFloat(scrollMarginBottom));
      else if (top < visibleTop) panel.scrollTop -= Math.ceil(visibleTop - top + parseFloat(scrollMarginTop));
      break;
    }
  }, [invalid]);
  const reset = (focus = false) => {
    const field = input.current!;
    field.value = savedValue;
    setInvalid(false);
    if (focus) field.focus({ preventScroll: true });
  };
  const select = (next: number) => {
    // A preset or slider replaces the draft, including a choice of the current value.
    reset();
    if (next !== value) onChange(next);
  };
  const stepCount = buttonSteps ?? 1;
  const adjust = (direction: number) => {
    const field = input.current!;
    // The browser moves a step that passes the minimum onto the minimum itself. For a button coarser than
    // the field's own step that is a value no button chose, so the step is not taken.
    if (direction < 0 && stepCount > 1 && field.valueAsNumber - step * stepCount < min) return;
    if (direction > 0) field.stepUp(stepCount); else field.stepDown(stepCount);
    const valid = field.validity.valid && Number.isFinite(field.valueAsNumber);
    if (valid) select(field.valueAsNumber); else setInvalid(true);
  };
  const number = <span className="lr-input lr-quality-number">
    <input ref={input} type="number" inputMode={step < 1 ? "decimal" : "numeric"} name={name}
      defaultValue={savedValue} placeholder={placeholder} min={min} max={max} step={step} disabled={disabled}
      required={value !== null} aria-label={label}
      aria-invalid={invalid || failed || undefined}
      aria-describedby={[describedBy, invalid ? errorId : undefined].filter(Boolean).join(" ") || undefined}
      onInput={() => setInvalid(false)}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (stepCount !== 1 && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
          event.preventDefault();
          adjust(event.key === "ArrowUp" ? 1 : -1);
          return;
        }
        if (event.key !== "Enter" && event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Escape" && event.repeat) return;
        if (event.key === "Escape") reset();
        event.currentTarget.blur();
      }} />
    {showUnit && <span>{unit}</span>}
    {buttonSteps !== undefined && <span className="lr-number-steppers" onPointerDown={event => event.preventDefault()}>
      <button type="button" className="lr-btn is-dense is-quiet" disabled={disabled}
        aria-label={t("common.increase", { name: label })} onClick={() => adjust(1)}><Glyph name="arrowUp" size={14} /></button>
      <button type="button" className="lr-btn is-dense is-quiet" disabled={disabled}
        aria-label={t("common.decrease", { name: label })} onClick={() => adjust(-1)}><Glyph name="arrowDown" size={14} /></button>
    </span>}
  </span>;
  return <div className={className} onBlur={event => {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    const field = input.current!;
    if (value === null && field.value === "" && field.validity.valid) return;
    const valid = field.validity.valid && Number.isFinite(field.valueAsNumber);
    if (valid) select(field.valueAsNumber); else setInvalid(true);
  }}>{children(number, select, reset)}
    {invalid && <small ref={error} id={errorId} className="lr-quality-validation c3-settings-error" role="alert">{invalidMessage ?? t("host.quality.invalidNumber", {
      min: String(min), max: String(max), unit,
    })}</small>}
  </div>;
}
