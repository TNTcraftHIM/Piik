import { useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { isDismissKey } from "../../ui/shortcut-key";
import { Btn } from "./primitives";
import "./list-search.css";

export interface ListSearch {
  id: string;
  label: CopyKey;
  open: boolean;
  text: string;
  /** What to look for: the text without the spaces around it. */
  query: string;
  field: RefObject<HTMLInputElement | null>;
  set(open: boolean, text?: string): void;
  /** Escape clears a search, then closes it, before it reaches the pane. */
  onKeyDown(event: KeyboardEvent<HTMLElement>): void;
}

/** A search is seldom needed, so it waits as one button at the corner of what it searches. Closing it returns to the
    whole list. It ends with the scope it was opened in. */
export function useListSearch(scope: string, label: CopyKey): ListSearch {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [{ scope: owner, open, text }, setSearch] = useState({ scope, open: false, text: "" });
  const set = (open: boolean, text = "") => setSearch({ scope, open, text });
  if (owner !== scope) set(false);
  return { id, label, open, text, query: text.trim().normalize("NFC"), field, set, onKeyDown: event => {
    if (!isDismissKey(event.nativeEvent)) return;
    event.preventDefault(); event.stopPropagation();
    flushSync(() => set(!!text));
    (text ? field.current : event.currentTarget.ownerDocument.getElementById(`${id}-toggle`))?.focus();
  } };
}

/** The button and, once pressed, the field that grows from it over the content, which keeps its place. */
export function ListSearchTool({ search, className = "", onFocus }: { search: ListSearch; className?: string; onFocus?(): void }) {
  const { t } = useCopy();
  return <div role="search" id={search.id} className={`lr-list-search ${search.open ? "lr-input " : ""}${className}`}
    onBlur={event => {
      // Looking elsewhere before typing ends the search. A page that loses the focus as a whole keeps it.
      if (search.open && !search.text && !event.currentTarget.contains(event.relatedTarget)
        && event.currentTarget.ownerDocument.activeElement !== search.field.current) search.set(false);
    }}>
    {search.open && <><Glyph name="search" size={18} />
      <input ref={search.field} type="search" value={search.text} placeholder={t(search.label)} aria-label={t(search.label)}
        autoComplete="off" spellCheck={false} enterKeyHint="search" onFocus={onFocus}
        onChange={event => search.set(true, event.currentTarget.value)} onKeyDown={search.onKeyDown} /></>}
    <Btn id={`${search.id}-toggle`} icon={search.open ? "x" : "search"} quiet size="dense" textTooltip
      title={search.open ? "common.close" : search.label} expanded={search.open} controls={search.id} onClick={() => {
        // The field takes focus within the press, so a touch keyboard opens with it.
        flushSync(() => search.set(!search.open));
        if (!search.open) search.field.current?.focus();
      }} />
  </div>;
}
