import type { ComponentPropsWithRef, ReactNode } from "react";
import { navigateMenu } from "../../ui/menu-navigation";
import { Glyph } from "../../ui/icons";

type Choice<T> = { value: T; label: string; description?: string; lang?: string; leading?: ReactNode };

/** One radio choice per option, for a menu that owns its popover, focus and dismissal. */
export function ChoiceMenuItems<T extends string>({ id, value, options, onChoose }: {
  id?: string; value: T; options: readonly Choice<T>[]; onChoose(value: T): void;
}) {
  return options.map(option => <button key={option.value} type="button" className="lr-choice-menu-item"
    role="menuitemradio" tabIndex={-1} lang={option.lang} aria-checked={value === option.value}
    aria-label={option.description ? option.label : undefined}
    aria-describedby={option.description ? `${id}-${option.value}-description` : undefined}
    onClick={() => onChoose(option.value)}>
    {option.leading}
    <span><span className="lr-choice-menu-label">{option.label}</span>
      {option.description && <small className="lr-menu-description" id={`${id}-${option.value}-description`}>{option.description}</small>}
    </span>
    <Glyph name="check" size={16} className="lr-choice-menu-check" />
  </button>);
}

export function ChoiceMenu<T extends string>({ ref, id, className, label, value, options, onChoose, onTab, onBlur, onToggle }: {
  label: string;
  value: T;
  options: readonly Choice<T>[];
  onChoose(value: T): void;
  onTab(): void;
} & Pick<ComponentPropsWithRef<"div">, "ref" | "id" | "className" | "onBlur" | "onToggle">) {

  return <div ref={ref} id={id} className={`lr-menu ${className ?? ""}`} popover="auto" role="menu" aria-label={label}
    onBlur={onBlur} onKeyDown={event => {
      if (event.key === "Tab") onTab();
      else navigateMenu(event);
    }} onToggle={event => {
      const menu = event.currentTarget;
      if (event.target !== menu) return;
      onToggle?.(event);
      if (event.newState === "open") {
        (menu.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')
          ?? menu.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus();
      }
    }}>
    <ChoiceMenuItems id={id} value={value} options={options} onChoose={onChoose} />
  </div>;
}
