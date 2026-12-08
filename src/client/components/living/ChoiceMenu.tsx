import type { ComponentPropsWithRef, KeyboardEvent, ReactNode } from "react";
import { Glyph } from "../../ui/icons";

type Choice<T> = { value: T; label: string; description?: string; lang?: string; leading?: ReactNode };

export function ChoiceMenu<T extends string>({ ref, id, className, label, value, options, onChoose, onTab, onBlur, onToggle }: {
  label: string;
  value: T;
  options: readonly Choice<T>[];
  onChoose(value: T): void;
  onTab(): void;
} & Pick<ComponentPropsWithRef<"div">, "ref" | "id" | "className" | "onBlur" | "onToggle">) {
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Tab") { onTab(); return; }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const menu = event.currentTarget;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
    const current = items.findIndex(item => item === menu.ownerDocument.activeElement);
    let next: HTMLButtonElement | undefined;
    if (event.key === "ArrowDown") next = items[current + 1] ?? items[0];
    else if (event.key === "ArrowUp") next = items[current - 1] ?? items.at(-1);
    else if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items.at(-1);
    else if (event.key.length === 1 && event.key !== " ") {
      next = [...items.slice(current + 1), ...items.slice(0, current + 1)].find(item =>
        item.querySelector(".lr-choice-menu-label")?.textContent?.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
    }
    if (next) {
      event.preventDefault();
      next.focus();
    }
  }

  return <div ref={ref} id={id} className={`lr-menu ${className ?? ""}`} popover="auto" role="menu" aria-label={label}
    onBlur={onBlur} onKeyDown={navigate} onToggle={event => {
      const menu = event.currentTarget;
      if (event.target !== menu) return;
      onToggle?.(event);
      if (event.newState === "open") {
        (menu.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')
          ?? menu.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus();
      }
    }}>
    {options.map(option => <button key={option.value} type="button" className="lr-choice-menu-item"
      role="menuitemradio" tabIndex={-1} lang={option.lang} aria-checked={value === option.value}
      aria-label={option.description ? option.label : undefined}
      aria-describedby={option.description ? `${id}-${option.value}-description` : undefined}
      onClick={() => onChoose(option.value)}>
      {option.leading}
      <span><span className="lr-choice-menu-label">{option.label}</span>
        {option.description && <small className="lr-menu-description" id={`${id}-${option.value}-description`}>{option.description}</small>}
      </span>
      <Glyph name="check" size={16} className="lr-choice-menu-check" />
    </button>)}
  </div>;
}
