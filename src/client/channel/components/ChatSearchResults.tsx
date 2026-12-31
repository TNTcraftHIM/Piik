import { useCallback, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from "react";
import { graphemes } from "../../lib/graphemes";
import { textSearch } from "../../lib/text-search";
import { useCopy } from "../../ui/copy";
import { messageAuthorName, messageDateFormats } from "../presentation";
import type { ChannelMessage, ChannelUserSummary } from "../protocol";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./chat-search-results.css";

/** How much of a line stands before its match, so the match shows within the lines a result has. */
const LEAD = 24;

/** The line of a message that holds the match: of its text, or a file's name. */
function matchedLine(message: ChannelMessage, find: ReturnType<typeof textSearch>) {
  for (const part of [message.text, ...message.attachments.map(file => file.name)]) {
    const found = find(part);
    if (!found) continue;
    const { text, start, end } = found;
    const line = text.lastIndexOf("\n", start - 1) + 1, after = text.indexOf("\n", end);
    let from = Math.max(line, start - LEAD);
    if (from > line && (text.charCodeAt(from) > 127 || text.charCodeAt(from - 1) > 127)) {
      // Preview boundaries are grapheme breaks, even when a match starts inside a cluster.
      const head = graphemes.segment(text).containing(from)!;
      if (head.index < from) {
        const next = head.index + head.segment.length;
        from = next <= start ? next : head.index;
      }
    }
    return { cut: from > line, before: text.slice(from, start), match: text.slice(start, end), rest: text.slice(end, after < 0 ? undefined : after) };
  }
}

/** The loaded messages that hold the search's words, the newest first. They are found again from what is loaded now
    whenever it changes, and stand over the message log, which keeps its place behind them. */
export function ChatSearchResults({ query, messages, users, today, timeZone, hasEarlier, loading, available, error, onEarlier, onOpen, onKeyDown }: {
  query: string;
  messages: readonly ChannelMessage[];
  users: ReadonlyMap<string, ChannelUserSummary>;
  today: Date;
  timeZone: string;
  /** The room has messages before the first one loaded. */
  hasEarlier: boolean;
  loading: boolean;
  available: boolean;
  error: string | null;
  onEarlier(): void;
  onOpen(message: ChannelMessage): void;
  onKeyDown(event: KeyboardEvent<HTMLElement>): void;
}) {
  const { lang, t } = useCopy();
  const footer = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const earlier = useCallback((node: HTMLSpanElement | null) => {
    if (!node) return;
    // The last page removes the button. Keep Escape and Tab in the results.
    return () => {
      if (node.contains(node.ownerDocument.activeElement)) status.current?.focus();
    };
  }, []);
  useLayoutEffect(() => {
    const node = footer.current;
    if (node && !loading && node.contains(node.ownerDocument.activeElement))
      node.ownerDocument.activeElement?.scrollIntoView({ block: "nearest" });
  }, [messages, loading]);
  const formats = useMemo(() => messageDateFormats(lang, timeZone), [lang, timeZone]);
  const results = useMemo(() => {
    const find = textSearch(query);
    return messages.flatMap(message => {
      const line = matchedLine(message, find);
      return line ? [{ message, line }] : [];
    }).reverse();
  }, [messages, query]);
  const rows = useMemo(() => results.map(({ message, line }) => {
    const date = new Date(message.time);
    return <li key={message.id}><button type="button" onClick={() => onOpen(message)}>
      <span className="c3-chat-result-meta"><strong>{messageAuthorName(message, users)}</strong>
        <time dateTime={date.toISOString()}>{formats.clock(date, today)}</time></span>
      <span className="c3-chat-result-line">{line.cut && "…"}{line.before}<mark>{line.match}</mark>{line.rest}</span>
    </button></li>;
  }), [results, users, formats, today, onOpen]);
  return <div className="c3-chat-results" role="region" aria-label={t("conversation.searchResults")} onKeyDown={onKeyDown}>
    {rows.length > 0 && <ul>{rows}</ul>}
    <div ref={footer} className="c3-chat-results-end">
      <p ref={status} role="status" tabIndex={-1}>{!results.length && <>{t("conversation.searchNoMatches")}<br /></>}{t("conversation.searched", { count: String(messages.length) })}</p>
      {hasEarlier && <span ref={earlier}><ChannelAction icon="arrowDown" quiet label={t("conversation.searchEarlier")} busy={loading} disabled={!available} onClick={onEarlier} /></span>}
      <ChannelSettingsError error={error} />
    </div>
  </div>;
}
