import { memberName, duplicateMemberNames } from "../member-name";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { PawnSvg } from "../../components/living/Pawn";
import { participantColor } from "../../components/living/participant-color";
import { useCopy } from "../../ui/copy";
import type { ChannelUser, ChannelUserSummary } from "../protocol";
import { MAX_USER_NAME_UNITS } from "../../../shared/core-limits";
import { useSurfaceDocument } from "../../ui/panel-window";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { Btn } from "../../components/living/primitives";
import "./channel-mention-suggestions.css";

export function editMentions<T extends { start: number; end: number }>(before: string, after: string, mentions: readonly T[], replacement?: { start: number; end: number }): T[] {
  let start = replacement?.start ?? 0, end = replacement?.end ?? before.length;
  if (!replacement) {
    let suffix = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    while (suffix < before.length - start && suffix < after.length - start
      && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
    end -= suffix;
  }
  const delta = after.length - before.length;
  return mentions.flatMap(mention => start === end && mention.end === start && /^[\p{L}\p{N}_]/u.test(after.slice(start)) ? []
    : mention.end <= start ? [mention]
    : mention.start >= end ? [{ ...mention, start: mention.start + delta, end: mention.end + delta }] : []);
}

/** Textarea selection offsets are UTF-16; an email address is ordinary text. */
export function mentionQuery(text: string, start: number, end = start) {
  if (start !== end) return null;
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(text.slice(0, start));
  const query = match?.[1].normalize("NFC");
  return match && query !== undefined && query.length <= MAX_USER_NAME_UNITS
    ? { start: start - match[1].length - 1, end: start, query } : null;
}

export function matchingMentionUsers<T extends ChannelUserSummary>(users: readonly T[], query: string): T[] {
  const search = query.normalize("NFC").toLowerCase();
  return users.filter(user => memberName(user.id, user.name).normalize("NFC").toLowerCase().includes(search));
}

/** The textarea retains focus and owns IME, Arrow/Enter/Escape and active-descendant. */
export function ChannelMentionSuggestions({ id, users, activeIndex, onActiveIndex, onSelect, anchor, loading = false, error = false, hasMore = false, onMore }: {
  id: string; users: readonly ChannelUser[]; activeIndex: number;
  anchor: RefObject<HTMLElement | null>;
  onActiveIndex(index: number): void; onSelect(user: ChannelUser): void;
  loading?: boolean; error?: boolean; hasMore?: boolean; onMore?(): void;
}) {
  const { t } = useCopy();
  const duplicates = duplicateMemberNames(users);
  const list = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const ownerDocument = useSurfaceDocument();
  useAnchoredPopover(anchor, panel, { side: "above", align: "start", minVisibleHeight: 80 });
  useLayoutEffect(() => {
    const node = panel.current;
    node?.showPopover();
    return () => { if (node?.matches(":popover-open")) node.hidePopover(); };
  }, [ownerDocument]);
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, users]);
  return ownerDocument && createPortal(<div ref={panel} popover="manual" className="c3-mention-suggestions">
    <div className="c3-mention-heading">{t("channel.mentionSuggestions.mentionSomeone")}</div>
    <div ref={list} id={id} role="listbox" aria-busy={loading || undefined} aria-label={t("channel.mentionSuggestions.users")}>
      {users.map((user, index) => <button type="button" key={user.id} id={`${id}-${user.id}`}
        role="option" aria-selected={index === activeIndex} tabIndex={-1}
        onPointerDown={event => event.preventDefault()} onPointerMove={() => onActiveIndex(index)}
        onClick={() => onSelect(user)}>
        <PawnSvg centered color={participantColor(user.id)} avatar={user.avatar ?? undefined} />
        <span>{memberName(user.id, user.name, duplicates.has(user.name))}</span>
      </button>)}
    </div>
    {!users.length && !loading && !error && <p role="status">{t("channel.mentionSuggestions.noMatchingUsers")}</p>}
    {(loading || error || hasMore) && <div className="c3-mention-more" onPointerDown={event => event.preventDefault()}>
      {loading && <p role="status">{t("channel.mentionSuggestions.findingPeople")}</p>}
      {error && <p role="status">{t("channel.mentionSuggestions.loadFailed")}</p>}
      {onMore && !loading && <Btn icon={error ? "refresh" : "arrowDown"} quiet size="compact"
        title={{ text: error ? t("channel.mentionSuggestions.retry") : t("channel.mentionSuggestions.morePeople") }}
        cap={{ text: error ? t("channel.mentionSuggestions.retry") : t("channel.mentionSuggestions.morePeople") }} onClick={onMore} />}
    </div>}
  </div>, ownerDocument.body);
}
