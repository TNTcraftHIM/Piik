import { memberName } from "../member-name";
import { isDocumentActive } from "../../ui/document-active";
import { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { PawnSvg } from "../../components/living/Pawn";
import { participantColor } from "../../components/living/participant-color";
import { Glyph } from "../../ui/icons";
import { motionDuration, standardEasing } from "../../ui/animation";
import { useLongWait } from "../../ui/long-wait";
import { useKeyedSettingsAction } from "../../ui/use-settings-action";
import { actionFailureCode } from "../../lib/action-failure";
import { channelErrorPresentation, messageReadAction } from "../../ui/error-presentation";
import { joinItems, playful, useCopy } from "../../ui/copy";
import { useRotatingText } from "../../ui/use-text-rotation";
import { canPreviewImage, type ChannelMessage, type ChannelUser, type ChannelUserSummary } from "../protocol";
import { MAX_ATTACHMENT_NAME_CODE_POINTS, MAX_MESSAGE_CODE_POINTS, MESSAGE_MENTION_LIMIT } from "../../../shared/core-limits";
import { ChannelAction } from "./ChannelAction";
import { ChannelConfirmDialog, ChannelSettingsError } from "./ChannelSettingsDialog";
import { displayProfile, firstUnreadMessageId, messageAuthorName, messageDateFormats, messageUsers, profileAvatar, sameCalendarDay, type UnreadRange } from "../presentation";
import { ChannelMessageAttachments, SendingMessageAttachments } from "./ChannelMessageAttachments";
import { ChannelMessageContent } from "./ChannelMessageContent";
import { FileName } from "./FileName";
import { type DraftFile, type ChannelAttachments, attachmentNameTooLong, fileSize } from "../attachments";
import { ChannelContentReactions } from "./ChannelContentReactions";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { openDialog } from "../../ui/layer-history";
import { usesTouchInput } from "../../ui/pointer-focus";
import { useSurfaceDocument } from "../../ui/panel-window";
import { Tooltip } from "../../components/living/Tooltip";
import { useTouchHold } from "../../components/living/use-touch-hold";
import { messageRemoved, type ChannelController, type SendingMessage } from "../types";
import { useProfileAvatars, useProfileDirectory } from "../use-channel";
import { ChannelMentionSuggestions, editMentions, matchingMentionUsers, mentionQuery } from "./ChannelMentionSuggestions";
import { ChatSearchResults } from "./ChatSearchResults";
import { ListSearchTool, useListSearch } from "../../components/living/ListSearch";
import { useMessageKeys } from "./use-message-keys";
import { emptyDraft, useRoomComposers, type Draft, type MessageEdit, type RoomComposer, type RoomComposers } from "./use-room-composers";
import "./channel-conversation.css";

/** Within this of its end, the chat follows its newest message. */
const FOLLOWING_DISTANCE_PX = 60;

/** Whether a hold here is the message's: a picture's tap opens the viewer, and a control with its own hint keeps its hold. */
function heldAttachment(target: EventTarget) {
  return !!(target as Element).closest(".c3-attachment") && !(target as Element).closest(".lr-comic-tip-wrap");
}

function ChatGreeting() {
  const { lang, t } = useCopy();
  const line = useRotatingText(playful(lang).chat, lang, { rotate: false });
  return line ?? t("channel.roomStart.noMessagesYet");
}

const Composers = createContext<RoomComposers | null>(null);
/** What is written in each room, one draft for every view of its conversation. */
export function RoomComposersProvider({ children, ...sends }: Parameters<typeof useRoomComposers>[0] & { children: ReactNode }) {
  return <Composers value={useRoomComposers(sends)}>{children}</Composers>;
}

/** One view of the conversation of the room in view. What is written in a room waits there; the rest is this visit's and starts afresh with the next. */
export function ChannelConversation(pane: Omit<Parameters<typeof ConversationPane>[0], "composers" | "focused" | "view">) {
  const composers = useContext(Composers)!;
  const focused = useRef(false);
  const view = useId();
  // A state patch decodes a fresh user list. Keep only the summaries this panel displayed, never the decoder's mutable rows.
  const { users } = pane;
  const [shown, setShown] = useState(() => users.map(user => ({ ...user })));
  const unchanged = useMemo(() => shown.length === users.length && users.every((user, index) => {
    const old = shown[index];
    return user.id === old.id && user.name === old.name && user.version === old.version && user.unlisted === old.unlisted;
  }), [users, shown]);
  if (!unchanged) setShown(users.map(user => ({ ...user })));
  return <ConversationPane key={pane.roomId} {...pane} {...pane.history?.places?.get(view)} users={shown} composers={composers} focused={focused} view={view} />;
}

function ConversationPane({ composers, focused, view, directoryVersion, roomId, bindingId, messages, users, profiles, queryProfiles, loadProfiles, selfUserId, authorized, canSend, sendingMessages, onDiscardSend, hidden, covered = false, floating = false, pinned = false, attachments, available, history, loadingHistory, runtimeRetry, onHistory, onLatest, onLeave, onMessage, findUnreadMessage, unreadAfter, lastMessageSeq, onRead, interaction, onDeleteMessage, onEditMessage, canModerate, pending, historyChanges, onOpenMember, mentionRequest, onMentionRequestHandled, byPresence }: {
  composers: RoomComposers;
  /** Whether the text field of the room in view before had the focus. */
  focused: RefObject<boolean>;
  /** Names this view, which can go to an older place of the history by itself. */
  view: string;
  directoryVersion?: number; roomId: string; bindingId?: string; messages: ChannelMessage[]; users: ChannelUserSummary[];
  profiles: ReadonlyMap<string, ChannelUser>; queryProfiles: ChannelController["queryProfiles"]; loadProfiles: ChannelController["loadProfiles"];
  selfUserId?: string | null;
  authorized: boolean | undefined; canSend: boolean; hidden: boolean; available: boolean;
  sendingMessages?: readonly SendingMessage[];
  floating?: boolean;
  /** The conversation's window takes no input, so it shows the newest messages. */
  pinned?: boolean;
  /** The room drawer covers the log without moving it. */
  covered?: boolean;
  attachments: ChannelAttachments; history?: ChannelController["historyByRoom"][string]; loadingHistory: boolean;
  runtimeRetry?: ChannelController["runtimeRetry"];
  onHistory: ChannelController["loadHistory"];
  onLatest: ChannelController["loadLatestHistory"];
  onLeave?: ChannelController["leaveHistory"];
  onDiscardSend?: ChannelController["discardMessageRetry"];
  onMessage?: ChannelController["loadMessage"];
  findUnreadMessage?: ChannelController["findUnreadMessage"];
  onEditMessage?: (roomId: string, message: ChannelMessage, text: string, mentions: Draft["mentions"]) => Promise<void>;
  onDeleteMessage?: (roomId: string, seq: number, messageId: string) => Promise<void>;
  canModerate?: boolean;
  pending?: ReadonlySet<string>;
  historyChanges?: ChannelController["historyChangesByRoom"][string];
  unreadAfter?: number; lastMessageSeq?: number; onRead?: (roomId: string, seq: number) => void;
  interaction: RoomInteractionSession | null;
  /** Opens a person's card from a message: its author's name, placed at their picture when that was pressed, or a mention. */
  onOpenMember?(id: string, trigger: HTMLButtonElement, anchor?: HTMLButtonElement): void;
  /** A person to mention, asked for from outside the conversation, such as from their card. */
  mentionRequest?: Pick<ChannelUser, "id" | "name">;
  onMentionRequestHandled?(): void;
  /** Puts the people to mention in the member list's order. */
  byPresence?(users: readonly ChannelUser[]): ChannelUser[];
}) {
  const { lang, t } = useCopy();
  const surfaceDocument = useSurfaceDocument();
  const [{ today, timeZone }, setCalendar] = useState(() => ({
    today: new Date(), timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));
  useEffect(() => {
    const view = surfaceDocument?.defaultView;
    if (hidden || !surfaceDocument || !view) return;
    let timer: number | undefined;
    const refresh = () => {
      view.clearTimeout(timer);
      if (surfaceDocument.visibilityState === "hidden") return;
      const now = new Date();
      const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
      setCalendar(previous => previous.timeZone === timeZone && sameCalendarDay(previous.today, now)
        ? previous : { today: now, timeZone });
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = view.setTimeout(refresh, midnight.getTime() - now.getTime());
    };
    refresh();
    surfaceDocument.addEventListener("visibilitychange", refresh);
    view.addEventListener("focus", refresh);
    return () => {
      view.clearTimeout(timer);
      surfaceDocument.removeEventListener("visibilitychange", refresh);
      view.removeEventListener("focus", refresh);
    };
  }, [surfaceDocument, hidden]);
  const [deleteTarget, setDeleteTarget] = useState<{ message: ChannelMessage; trigger: HTMLElement } | null>(null);
  useLayoutEffect(() => { setDeleteTarget(null); }, [bindingId, hidden, !!onDeleteMessage]);
  const { update: updateRoom, composing } = composers;
  const composer = useSyncExternalStore(composers.subscribe, () => composers.of(roomId), () => composers.of(roomId));
  const { draft, fileError } = composer;
  const change = useCallback((next: (current: RoomComposer) => RoomComposer) => updateRoom(roomId, next), [updateRoom, roomId]);
  const input = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionId = useId();
  const [jump, setJump] = useState<{ bindingId?: string; seq: number; id?: string } | null>(null);
  const jumpRequest = useRef<object | null>(null);
  const { errors: readErrors, run: readHistory, clearError: clearReadError } = useKeyedSettingsAction(bindingId ?? "");
  useEffect(() => () => onLeave?.(roomId, view), [onLeave, roomId, view]);
  const jumpError = readErrors.get("reply")?.code;
  const unreadLookup = useRef<AbortController | null>(null);
  const [unreadLookupBusy, setUnreadLookupBusy] = useState(false);
  const [unreadLookupError, setUnreadLookupError] = useState<string | null>(null);
  const visit = JSON.stringify([bindingId, hidden]);
  const [unread, setUnread] = useState<UnreadRange & { visit: string; seen?: boolean }>({ visit, after: unreadAfter, through: lastMessageSeq });
  const [unreadLookupResult, setUnreadLookupResult] = useState<{ through: number; target?: string } | null>(null);
  // A new visit draws its line at once: one drawn a commit later would move the messages under someone at the newest one.
  const { after, through = 0, seen }: Omit<typeof unread, "visit"> = unread.visit === visit ? unread : { after: unreadAfter, through: lastMessageSeq };
  const verifiedTarget = unreadLookupResult?.target;
  const unreadMessage = useMemo(() => after !== undefined && verifiedTarget && messages.some(message => message.id === verifiedTarget)
    ? verifiedTarget : firstUnreadMessageId(messages, { after, through }, selfUserId, history?.hasMore ?? true),
    [after, through, verifiedTarget, messages, selfUserId, history?.hasMore]);
  const canSeekUnread = findUnreadMessage && after !== undefined && after < through && history?.hasMore
    && (messages[0]?.seq ?? 0) > after + 1
    && (!unreadLookupResult || !!verifiedTarget || through > unreadLookupResult.through);
  const preparationProgressId = useId();
  const percentFormat = useMemo(() => new Intl.NumberFormat(lang, { style: "percent" }), [lang]);
  // A room can change with the text field in use, as when the page changes rooms beside the conversation's own window.
  useLayoutEffect(() => {
    const field = input.current;
    if (focused.current) field?.focus({ preventScroll: true });
    return () => {
      focused.current = !!field && field.ownerDocument.activeElement === field;
      if (composing.current?.field === field) composing.current = null;
    };
  }, [composing, focused]);
  const chooser = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const latestAction = useRef<HTMLDivElement>(null);
  /** The side of the view on which the line of new messages lies out of sight. */
  const [unreadSide, setUnreadSide] = useState<"above" | "below">();
  useLayoutEffect(() => {
    setUnreadSide(undefined);
    const root = log.current, marker = root?.querySelector(".c3-unread-divider");
    if (hidden || !unreadMessage || !root || !marker) return;
    // Each watches one edge only, so a jump over the whole view still crosses it.
    const observers = (["above", "below"] as const).map(side => new IntersectionObserver(([entry]) => {
      setUnreadSide(current => !entry.isIntersecting ? side : current === side ? undefined : current);
    }, { root, rootMargin: side === "above" ? "0px 0px 1000000px" : "1000000px 0px 0px" }));
    for (const observer of observers) observer.observe(marker);
    return () => { for (const observer of observers) observer.disconnect(); };
  }, [unreadMessage, hidden, surfaceDocument]);
  const content = useRef<HTMLDivElement>(null);
  const reading = useRef({ position: 0, following: true, fitted: false });
  const messageKeys = useMessageKeys(log, reading);
  const [atEnd, setAtEnd] = useState(true);
  const setFollowing = useCallback((requested: boolean) => {
    // A click-through window has no reader scrolling up. Resizing and replacing
    // the history page can still deliver scroll events from the previous layout.
    const following = pinned || requested;
    if (reading.current.following === following && !reading.current.fitted) return;
    reading.current.fitted = false;
    reading.current.following = following;
    setAtEnd(following);
  }, [pinned]);
  // Anchor visible message bodies. The first row can leave a full window and give its successor an author heading.
  const readingAnchor = useRef<{ row: HTMLElement; top: number }[] | null>(null);
  const earlierError = readErrors.get("earlier");
  function rememberReadingAnchor(node: HTMLElement) {
    const view = node.getBoundingClientRect();
    const visible = [];
    for (const row of node.querySelectorAll<HTMLElement>(".c3-message-content-body")) {
      const box = row.getBoundingClientRect();
      if (box.top >= view.bottom) break;
      if (box.bottom > view.top) visible.push({ row, top: box.top - view.top });
    }
    readingAnchor.current = visible.length ? visible : null;
  }
  // The latest view can receive live messages and local sends before the first history read starts.
  const shownSending = authorized && selfUserId && history?.atLatest !== false ? sendingMessages : undefined;
  const lastArrival = useRef<{ seq: number; ready: boolean; sending?: readonly SendingMessage[] } | null>(null);
  useLayoutEffect(() => {
    const previous = lastArrival.current;
    const ready = !hidden && !loadingHistory && history?.atLatest === true;
    const latest = messages.at(-1)?.seq ?? 0;
    lastArrival.current = { seq: latest, ready, sending: shownSending };
    if (!ready || !previous?.ready || !reading.current.following || !log.current) return;
    const missing = (rows: typeof shownSending, from: typeof shownSending) =>
      rows?.filter(({ id }) => !from?.some(row => row.id === id)) ?? [];
    // An own message arrives once, as its sending row. As that row leaves, its confirmation takes its place.
    const confirmed = missing(previous.sending, shownSending).length > 0;
    const arrived = new Set([...missing(shownSending, previous.sending), ...messages.filter(message =>
      message.seq > previous.seq && !(confirmed && message.userId === selfUserId))].map(row => row.id));
    // Reading a computed style here forces a style pass right after React's writes, so only an arrival pays for it.
    if (!arrived.size) return;
    const duration = motionDuration(log.current, "surface");
    if (!duration) return;
    const easing = standardEasing(log.current);
    for (const row of log.current.querySelectorAll<HTMLElement>("[data-message-id]")) {
      if (arrived.has(row.dataset.messageId!)) {
        row.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "translateY(0)" }],
          { duration, easing });
      }
    }
  }, [messages, shownSending, selfUserId, hidden, loadingHistory, history?.atLatest]);
  // An unfinished edit stays with its room, as a draft does. It ends with the message or the right to change it.
  const setEdit = useCallback((update: (previous: MessageEdit | null) => MessageEdit | null) => change(current => {
    const edit = update(current.edit);
    return edit === current.edit ? current : { ...current, edit };
  }), [change]);
  const savedEdit = composer.edit;
  const edit = savedEdit && onEditMessage && !messageRemoved(historyChanges, savedEdit.message.seq) ? savedEdit : null;
  useEffect(() => {
    setDeleteTarget(current => current && messageRemoved(historyChanges, current.message.seq) ? null : current);
  }, [historyChanges]);
  // Whichever way the question leaves, focus returns to its message, or to the list once the message is gone.
  useEffect(() => {
    if (!deleteTarget) return;
    const { trigger } = deleteTarget;
    return () => {
      trigger.ownerDocument.defaultView?.requestAnimationFrame(() => {
        if (trigger.isConnected) {
          trigger.parentElement?.closest<HTMLElement>("article")?.focus({ preventScroll: true });
          trigger.focus({ preventScroll: true });
        } else log.current?.focus({ preventScroll: true });
      });
    };
  }, [deleteTarget]);
  const editingMessage = edit !== null;
  const composerDraft = edit?.draft ?? draft;
  const quote = draft.reply;
  const projectedTarget = quote && messages.find(message => message.seq === quote.seq);
  const quoteUnavailable = !!quote && (authorized === false || messageRemoved(historyChanges, quote.seq)
    || !!projectedTarget && projectedTarget.id !== quote.messageId);
  const draftReply = authorized && !quoteUnavailable ? quote : undefined;
  const excerpt = projectedTarget && (projectedTarget.text || t("conversation.attachment"));
  useLayoutEffect(() => {
    if (!quote || !quoteUnavailable && (excerpt === undefined || excerpt === quote.text)) return;
    change(current => current.draft.reply !== quote ? current
      : { ...current, draft: { ...current.draft, reply: quoteUnavailable ? undefined : { ...quote, text: excerpt! } } });
  }, [change, quote, quoteUnavailable, excerpt]);
  const text = composerDraft.text;
  const hasText = text.trim().length > 0;
  const canSubmit = canSend && !pending?.has("chat");
  const belowMentionLimit = composerDraft.mentions.length < MESSAGE_MENTION_LIMIT;
  const query = selection && !edit?.saving && composing.current === null && belowMentionLimit
    && !composerDraft.mentions.some(mention => selection.start > mention.start && selection.start <= mention.end)
    ? mentionQuery(composerDraft.text, selection.start, selection.end) : null;
  const queryText = query && !hidden ? query.query : null;
  const search = useMemo(() => ({ query: queryText ?? "" }), [queryText, queryProfiles, available, directoryVersion]);
  const mentionPage = useProfileDirectory(queryProfiles, queryText !== null && available ? search : null);
  const displayUsers = useMemo(() => messageUsers(users, profiles), [users, profiles]);
  const authors = useMemo(() => [...new Set(messages.flatMap(message =>
    message.archivedAuthorName === undefined ? [message.userId] : []))], [messages]);
  useProfileAvatars(!hidden && !covered && authorized ? authors : undefined, profiles, loadProfiles);
  useEffect(() => {
    setMentionIndex(0);
    void mentionPage.load();
  }, [search]);
  const matching = useMemo(() => {
    if (queryText === null) return [];
    const localCandidates = matchingMentionUsers(users, queryText);
    const matchingIds = new Set([...localCandidates.map(user => user.id), ...mentionPage.ids]);
    // A member a manager hid is not offered again until they return; mentions already made still resolve.
    return matchingMentionUsers([...matchingIds].flatMap(id => {
      const user = displayProfile(displayUsers.get(id), profiles.get(id));
      return user && !user.unlisted && id !== selfUserId ? [user] : [];
    }), queryText);
  }, [users, displayUsers, profiles, queryText, mentionPage.ids, selfUserId, lang]);
  const candidates = matching.length && byPresence ? byPresence(matching) : matching;
  useProfileAvatars(queryText !== null && available && mentionPage.settled
    ? candidates.map(user => user.id) : undefined, profiles, loadProfiles);
  const activeMention = Math.min(mentionIndex, candidates.length - 1);
  const textLength = Array.from(text).length;
  const textTooLong = textLength > MAX_MESSAGE_CODE_POINTS;
  const textErrorId = useId();
  const files = draft.files;
  const setFileError = (error?: RoomComposer["fileError"]) => change(current => ({ ...current, fileError: error }));
  const removeFailedSend = (id: string) => change(current => ({ ...current, failed: current.failed.filter(entry => entry.id !== id) }));
  const updateDraft = useCallback((update: (previous: Draft) => Draft) =>
    change(current => ({ ...current, draft: update(current.draft) })), [change]);
  const updateComposer = useCallback((update: (previous: Draft) => Draft) => {
    if (!editingMessage) updateDraft(update);
    else setEdit(current => current && !current.saving ? { ...current, draft: update(current.draft) } : current);
  }, [editingMessage, updateDraft, setEdit]);
  const selectMention = useCallback((user: Pick<ChannelUser, "id" | "name">, replacement?: { start: number; end: number }) => {
    const field = input.current;
    if (!field) return;
    const range = replacement ?? { start: field.selectionStart, end: field.selectionEnd };
    const prefix = range.start > 0 && !/\s/.test(field.value[range.start - 1]) ? " " : "";
    const inserted = `${prefix}@${memberName(user.id, user.name)} `;
    const next = field.value.slice(0, range.start) + inserted + field.value.slice(range.end);
    updateComposer(previous => ({ ...previous, text: next,
      mentions: [...editMentions(previous.text, next, previous.mentions, range), { userId: user.id, start: range.start + prefix.length, end: range.start + inserted.length - 1 }].sort((a, b) => a.start - b.start) }));
    const caret = range.start + inserted.length;
    setSelection(null);
    field.focus();
    surfaceDocument?.defaultView?.requestAnimationFrame(() => input.current?.setSelectionRange(caret, caret));
  }, [surfaceDocument, updateComposer]);
  // A mention asked for from outside lands where the caret was once the composer shows.
  useEffect(() => {
    if (!mentionRequest || hidden) return;
    onMentionRequestHandled?.();
    selectMention(mentionRequest);
  }, [mentionRequest, hidden, selectMention]);
  const chatSearch = useListSearch(JSON.stringify([selfUserId, authorized]), "conversation.search");
  // A writer can change without retiring this reading. Loading its first page also keeps the query.
  const hadHistory = useRef(!!history);
  useLayoutEffect(() => {
    if (hadHistory.current && !history && chatSearch.open) chatSearch.set(false);
    hadHistory.current = !!history;
  }, [!!history]);
  // A chosen result, and a message sent, show among the messages; returning to the field brings the results back.
  const [resultsAside, setResultsAside] = useState(false);
  const searchOpen = !!authorized && chatSearch.open;
  const showResults = searchOpen && !!chatSearch.query && !resultsAside;
  /** The message log while the person has it in front of them. */
  function facedLog() {
    const node = log.current, doc = node?.ownerDocument;
    return !hidden && !covered && roomId && node?.getClientRects().length && doc && isDocumentActive(doc) && !doc.querySelector(openDialog)
      && doc.defaultView?.getComputedStyle(node).visibility === "visible" && (!doc.fullscreenElement || doc.fullscreenElement.contains(node)) ? node : null;
  }
  /** Ends the offer to go to the line of new messages: it was in view, or the person has answered. */
  const markSeen = () => setUnread(previous => previous.seen ? previous : { ...previous, seen: true });
  const atLatest = () => available && history?.atLatest === true && !history.refreshFailed && !unreadLookup.current && !unreadLookupBusy && !jump?.id;
  function readVisible() {
    const node = facedLog();
    if (!node) return;
    const below = node.scrollHeight - node.scrollTop - node.clientHeight;
    // A chat that opens is taken to its newest message a moment later. What shows until then has not been read.
    if (reading.current.following && below >= FOLLOWING_DISTANCE_PX) return;
    const view = node.getBoundingClientRect(), line = node.querySelector(".c3-unread-divider")?.getBoundingClientRect();
    if (line && line.bottom > view.top && line.top < view.bottom) markSeen();
    if (loadingHistory || !atLatest() || below >= 4) return;
    const seq = messages.at(-1)?.seq ?? history?.emptyThrough;
    if (seq !== undefined) onRead?.(roomId, seq);
  }
  // New is what a visit starts with and what arrives while nobody reads here, taken before reading advances the cursor.
  const attended = useRef(false);
  useLayoutEffect(() => {
    const following = reading.current.following;
    // What a lost connection held back was not read as it came, though the person is here when it shows.
    const read = (unreadAfter ?? 0) >= (lastMessageSeq ?? 0) || attended.current && following && atLatest() && !!facedLog();
    attended.current = !hidden && available;
    setUnread(previous => {
      const same = previous.visit === visit;
      if (same && read) return previous;
      // Someone further up is still reading on from the line, so later arrivals leave it in place until all of it is read.
      const start = same && !following && (unreadAfter ?? 0) < (previous.through ?? 0) ? previous.after : unreadAfter;
      return { visit, after: start, through: lastMessageSeq, seen: same && previous.seen && previous.after === start };
    });
  }, [visit, lastMessageSeq, available]);
  const reveal = useCallback((target: HTMLElement) => {
    target.scrollIntoView({ block: "center" });
    reading.current.position = log.current!.scrollTop;
    messageKeys.inUse.current = target;
    target.focus({ preventScroll: true });
    target.animate([{ backgroundColor: "color-mix(in srgb, var(--action) 18%, transparent)" }, { backgroundColor: getComputedStyle(target).backgroundColor }], { duration: motionDuration(target, "emphasis"), easing: "ease-out" });
    setFollowing(false);
  }, [setFollowing]);
  useLayoutEffect(() => {
    if (!jump || jump.bindingId !== bindingId || hidden || loadingHistory) return;
    const target = log.current?.querySelector<HTMLElement>(`[data-message-seq="${jump.seq}"]`);
    if (target && (!jump.id || target.dataset.messageId === jump.id)) {
      reveal(target);
      setJump(null);
    }
  }, [jump, bindingId, hidden, loadingHistory, messages, reveal]);
  useLayoutEffect(() => { setJump(null); jumpRequest.current = null; }, [bindingId]);
  const earlierRow = useRef<HTMLDivElement>(null);
  // The page reads by itself only once from each place, so a failed read waits for the person.
  const earlierTried = useRef(false);
  useLayoutEffect(() => { earlierTried.current = false; }, [bindingId, available, history?.before]);
  function readEarlier(asked: "row" | "view" | "search") {
    earlierTried.current = true;
    const node = log.current;
    if (asked !== "view") cancelUnreadLookup();
    // Someone at the newest message stays there while the log fills or a search reads on. Someone who moved up for the row keeps their place.
    if (asked === "row" || node && node.scrollHeight - node.scrollTop - node.clientHeight >= 4) setFollowing(false);
    // Keep a failed page's notice in place until the retry settles. Removing it can clamp the log at the top.
    const read = messageReadAction(() => onHistory(roomId, view, asked === "view" ? { keepLatest: reading.current.following } : undefined));
    void readHistory("earlier", read, undefined, "earlier");
  }
  const canReadEarlier = !hidden && !pinned && !showResults && available && !!history?.hasMore && !loadingHistory && !jump && !unreadLookupBusy;
  // Earlier messages come as their row comes into view, page after page until the log is full. An observer reports a row that stays in view once.
  useLayoutEffect(() => {
    const row = earlierRow.current, view = row?.ownerDocument.defaultView;
    if (!canReadEarlier || !row || !view || earlierTried.current) return;
    // Disconnecting stops observation, but an intersection can already be queued.
    let active = true;
    const retire = () => { active = false; observer.disconnect(); };
    const observer = new view.IntersectionObserver(entries => {
      if (!active || !entries.at(-1)?.isIntersecting || log.current?.hasAttribute("data-covered")) return;
      retire();
      readEarlier("view");
    }, { root: log.current });
    observer.observe(row);
    return retire;
  }, [canReadEarlier, history?.before, surfaceDocument, bindingId]);
  const cancelUnreadLookup = useCallback(() => {
    unreadLookup.current?.abort();
    unreadLookup.current = null;
    setUnreadLookupBusy(false);
    setUnreadLookupError(null);
    setJump(previous => previous?.id ? null : previous);
  }, []);
  // Reply jumps need the displayed window without replacing every row callback.
  const committedMessages = useRef(messages);
  useLayoutEffect(() => { committedMessages.current = messages; }, [messages]);
  const showMessage = useCallback(async (seq: number) => {
    cancelUnreadLookup();
    readingAnchor.current = null; setFollowing(false);
    const request = { bindingId, seq };
    jumpRequest.current = request; setJump(request);
    await readHistory("reply", messageReadAction(async () => {
      try {
        if (onMessage) await onMessage(roomId, view, seq);
        else if (!committedMessages.current.some(message => message.seq === seq)) throw new Error("message_unavailable");
      } catch (error) {
        if (jumpRequest.current !== request) return;
        setJump(null);
        throw error;
      }
    }));
  }, [cancelUnreadLookup, bindingId, onMessage, roomId, view, setFollowing, readHistory]);
  const openResult = useCallback(({ seq, id }: ChannelMessage) => {
    cancelUnreadLookup();
    setJump(null); jumpRequest.current = null;
    flushSync(() => setResultsAside(true));
    const target = log.current?.querySelector<HTMLElement>(`[data-message-seq="${seq}"]`);
    if (target?.dataset.messageId !== id) return;
    reveal(target);
    // An earlier page still on its way keeps this message where it shows now.
    if (loadingHistory) rememberReadingAnchor(log.current!);
  }, [cancelUnreadLookup, reveal, loadingHistory]);
  async function jumpToUnread() {
    const target = messages.find(message => message.id === unreadMessage);
    if (target) { await showMessage(target.seq); return; }
    if (!findUnreadMessage || after === undefined || hidden || !available) return;
    cancelUnreadLookup();
    setJump(null); jumpRequest.current = null; clearReadError("reply");
    const controller = unreadLookup.current = new AbortController();
    setUnreadLookupBusy(true);
    try {
      const message = await messageReadAction(() => findUnreadMessage(roomId, view, after, controller.signal))();
      if (controller.signal.aborted) return;
      const first = message && message.seq <= through ? message : undefined;
      setUnreadLookupResult({ through, target: first?.id });
      if (first) {
        readingAnchor.current = null; setFollowing(false);
        setJump({ bindingId, seq: first.seq, id: first.id });
      }
    } catch (error) {
      if (!controller.signal.aborted) setUnreadLookupError(error instanceof Error ? error.message : "operation_failed");
    }
    finally { if (unreadLookup.current === controller) { unreadLookup.current = null; setUnreadLookupBusy(false); } }
  }
  useLayoutEffect(() => {
    cancelUnreadLookup();
    const onVisibilityChange = () => {
      if (surfaceDocument?.visibilityState === "hidden") cancelUnreadLookup();
    };
    surfaceDocument?.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      surfaceDocument?.removeEventListener("visibilitychange", onVisibilityChange);
      unreadLookup.current?.abort();
    };
  }, [visit, available, after, findUnreadMessage, surfaceDocument]);
  useLayoutEffect(() => setUnreadLookupResult(null), [visit, after]);
  useLayoutEffect(() => { if (history?.atLatest) setFollowing(true); }, [history?.atLatest, setFollowing]);
  // Anchor only history reads and their notices. Live messages can move the tail without requiring any row measurement.
  useLayoutEffect(() => { readingAnchor.current = null; }, [visit]);
  useLayoutEffect(() => {
    const node = log.current;
    if (!node || hidden || reading.current.following || jump || unreadLookup.current) {
      readingAnchor.current = null;
      return;
    }
    if (loadingHistory && !readingAnchor.current) rememberReadingAnchor(node);
    const anchor = readingAnchor.current?.find(({ row }) => node.contains(row));
    if (!anchor) { readingAnchor.current = null; return; }
    // The browser may have compensated already. Keep the original offset even if the log briefly clamps at zero.
    const shift = anchor.row.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.top;
    if (shift) node.scrollTop += shift;
    reading.current.position = node.scrollTop;
    if (loadingHistory || earlierError) return;
    // A failed request can clear loading before its notice commits.
    const view = node.ownerDocument.defaultView;
    const frame = view?.requestAnimationFrame(() => { readingAnchor.current = null; });
    return () => { if (frame !== undefined) view?.cancelAnimationFrame(frame); };
  }, [loadingHistory, earlierError, hidden, atEnd, jump, visit]);
  // A full window can lose a row and gain one without resizing. Leave the browser's anchor alone for readers above the end.
  const tail = history?.atLatest ? messages.at(-1)?.id : undefined;
  const previousWindow = useRef({ tail, count: messages.length });
  useLayoutEffect(() => {
    const node = log.current;
    const previous = previousWindow.current;
    const shifted = tail !== undefined && previous.tail !== undefined && previous.tail !== tail && previous.count === messages.length;
    previousWindow.current = { tail, count: messages.length };
    if (hidden || !node || readingAnchor.current) return;
    const view = node.ownerDocument.defaultView;
    const restore = () => {
      const saved = reading.current;
      if (saved.following) node.scrollTop = node.scrollHeight;
      else if (!shifted) node.scrollTop = saved.position;
    };
    const frame = view?.requestAnimationFrame(restore);
    return () => { if (frame !== undefined) view?.cancelAnimationFrame(frame); };
  }, [messages.length, tail, hidden, loadingHistory, history?.atLatest, floating, surfaceDocument]);
  // Check visibility after restoring the scroll position. A full window can settle without another scroll event.
  useLayoutEffect(() => {
    const doc = surfaceDocument, view = doc?.defaultView;
    const capture = { capture: true };
    const frame = view?.requestAnimationFrame(readVisible);
    doc?.addEventListener("fullscreenchange", readVisible);
    doc?.addEventListener("visibilitychange", readVisible);
    doc?.addEventListener("close", readVisible, capture);
    view?.addEventListener("piik-window-activity", readVisible);
    view?.addEventListener("focus", readVisible, capture);
    return () => {
      if (frame !== undefined) view?.cancelAnimationFrame(frame);
      doc?.removeEventListener("fullscreenchange", readVisible);
      doc?.removeEventListener("visibilitychange", readVisible);
      doc?.removeEventListener("close", readVisible, capture);
      view?.removeEventListener("piik-window-activity", readVisible);
      view?.removeEventListener("focus", readVisible, capture);
    };
  }, [messages, hidden, covered, available, loadingHistory, history?.atLatest, history?.refreshFailed, history?.emptyThrough, lastMessageSeq, unreadLookupBusy, jump?.id, surfaceDocument, onRead, showResults]);
  useLayoutEffect(() => {
    const node = log.current;
    if (hidden || !node) return;
    const view = node.ownerDocument.defaultView;
    if (!view) return;
    const observer = new view.ResizeObserver(() => {
      const saved = reading.current;
      if (!saved.following && node.scrollHeight <= node.clientHeight) {
        saved.fitted = true;
        setAtEnd(true);
        return;
      }
      if (!saved.following && !saved.fitted) return;
      if (saved.fitted) setAtEnd(saved.following);
      saved.fitted = false;
      node.scrollTop = saved.following ? node.scrollHeight : saved.position;
      // The scroll event of a size that is already gone arrives after this; it is not the reader moving up.
      reading.current.position = node.scrollTop;
    });
    observer.observe(node);
    if (content.current) observer.observe(content.current);
    return () => { observer.disconnect(); };
  }, [hidden, floating, surfaceDocument]);
  function addFiles(incoming: File[]) {
    if (!incoming.length) return;
    if (edit || !canSend) { setFileError("conversation.filesNotAdded"); return; }
    const longNames = incoming.filter(attachmentNameTooLong).map(file => file.name);
    const selected = incoming.filter(file => !attachmentNameTooLong(file)).map(file => ({ id: crypto.randomUUID(), file }));
    setFileError(longNames.length ? { longNames } : undefined);
    if (!selected.length) return;
    updateDraft(value => ({ ...value, files: [...value.files, ...selected] }));
    // What usually follows is a word about them, then Enter.
    typeNext();
  }
  /** Gives the text field the focus. A touch keyboard waits for its own press. */
  function typeNext() {
    if (input.current && !usesTouchInput(input.current)) input.current.focus({ preventScroll: true });
  }
  const beginEdit = useCallback((message: ChannelMessage) => {
    if (composing.current !== null) return;
    setEdit(current => current?.saving ? current : { message, draft: { ...emptyDraft, text: message.text, mentions: message.mentions ?? [] } });
    setSelection(null);
    input.current?.focus({ preventScroll: true });
  }, [setEdit]);
  function cancelReply() {
    updateDraft(value => ({ ...value, reply: undefined }));
    input.current?.focus({ preventScroll: true });
  }
  function cancelEdit() {
    if (!edit || edit.saving) return;
    setEdit(() => null);
    setSelection(null);
    input.current?.focus({ preventScroll: true });
  }
  async function saveEdit() {
    if (!edit || edit.saving || !onEditMessage || !available || textTooLong || (!hasText && !edit.message.attachments.length) || composing.current !== null) return;
    input.current?.focus({ preventScroll: true });
    const saving = { ...edit, saving: true, error: undefined };
    setEdit(() => saving);
    setSelection(null);
    try {
      await onEditMessage(roomId, edit.message, edit.draft.text, edit.draft.mentions);
      setEdit(current => current === saving ? null : current);
    } catch (error) {
      const code = actionFailureCode(error) ?? "operation_failed";
      setEdit(current => current === saving ? { ...saving, saving: false, error: code } : current);
    }
  }
  function send(event: FormEvent) {
    event.preventDefault();
    if (edit) { void saveEdit(); return; }
    if ((!hasText && !files.length) || textTooLong || !canSubmit || composing.current !== null) return;
    input.current?.focus({ preventScroll: true });
    updateDraft(() => emptyDraft);
    setSelection(null);
    setFileError();
    submit(draftReply ? draft : { ...draft, reply: undefined });
  }
  function submit(message: Draft, id?: string) {
    cancelUnreadLookup();
    markSeen();
    setResultsAside(true);
    setFollowing(true);
    void composers.submit(roomId, view, message, id);
  }
  function removeFile(entry: DraftFile) {
    setFileError();
    updateDraft(value => ({ ...value, files: value.files.filter(file => file.id !== entry.id) }));
    input.current?.focus({ preventScroll: true });
  }
  const canMention = available && belowMentionLimit;
  const pendingDeletes = useMemo(() => {
    if (!pending?.size) return;
    const prefix = `delete-message:${roomId}:`;
    for (const key of pending) if (key.startsWith(prefix)) return pending;
  }, [pending, roomId]);
  const replyToMessage = useCallback((reply: NonNullable<Draft["reply"]>) => {
    cancelUnreadLookup();
    updateDraft(value => ({ ...value, reply }));
    input.current?.focus();
  }, [cancelUnreadLookup, updateDraft]);
  const newMessagesAction = (icon: "arrowUp" | "arrowDown") => <ChannelAction icon={icon} quiet label={t("conversation.newMessages")}
    busy={unreadLookupBusy || loadingHistory} disabled={!available} onClick={() => { void jumpToUnread(); }} />;
  const confirmed = history && !history.refreshFailed;
  const loadLatest = !confirmed || !history.atLatest;
  function showNewest() {
    cancelUnreadLookup();
    setJump(null);
    jumpRequest.current = null;
    readingAnchor.current = null;
    const node = log.current;
    if (loadLatest) {
      void readHistory("latest", messageReadAction(() => onLatest(roomId, view)));
    } else if (node) {
      clearReadError("latest");
      node.scrollTop = node.scrollHeight;
      reading.current.position = node.scrollTop;
      setFollowing(true);
    }
  }
  // Nothing in a pinned window can be turned back by hand, so it ends the search and stays with the newest messages.
  useLayoutEffect(() => {
    if (!pinned || hidden) return;
    setFollowing(true);
    chatSearch.set(false);
    if (available || !loadLatest) showNewest();
  }, [pinned, hidden, available]);
  // The reader keeps an empty page across a writer change only for the same history.
  const empty = authorized && !loadLatest && !history.hasMore && !messages.length && !shownSending?.length
    && (history.emptyThrough === undefined ? available && !loadingHistory : history.emptyThrough >= (lastMessageSeq ?? 0));
  const browsing = !history && available && pending?.has(`browse:${roomId}`);
  const waitingForHistory = authorized && (browsing || loadingHistory && !empty && (!history || !messages.length));
  const unreadBelow = !history?.refreshFailed && !seen && unreadSide === "below";
  return <section id={floating ? undefined : "c3-chat"} className="c3-conversation" hidden={hidden} aria-label={t("conversation.roomChat")}
    onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDrop={event => {
      if (event.defaultPrevented || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      if (event.currentTarget.contains(event.target as Node)) addFiles([...event.dataTransfer.files]);
    }}
    onPaste={event => {
      // React also bubbles pastes from dialogs rendered outside the chat.
      if (event.defaultPrevented || !event.clipboardData.files.length) return;
      const target = event.target as HTMLElement;
      if (!event.currentTarget.contains(target) || target !== input.current && (target.isContentEditable || target.closest("input, textarea, select"))) return;
      addFiles([...event.clipboardData.files]);
      if (!event.clipboardData.types.includes("text/plain")) event.preventDefault();
    }}>
    <div className="c3-chat-history-layout">
    <div className="c3-message-frame">
    {authorized && <ListSearchTool search={chatSearch} className="c3-chat-search" onFocus={() => setResultsAside(false)} />}
    {showResults && <ChatSearchResults query={chatSearch.query} messages={messages} users={displayUsers} today={today} timeZone={timeZone}
      hasEarlier={!!history?.hasMore} loading={loadingHistory} available={available} error={earlierError?.code ?? null}
      onEarlier={() => readEarlier("search")} onOpen={openResult} onKeyDown={chatSearch.onKeyDown} />}
    <div className="c3-history-jump is-top">
      {!searchOpen && (unreadLookupBusy || !seen && (unreadMessage ? unreadSide === "above" : canSeekUnread)) &&
        <div className="lr-floating-surface">{newMessagesAction("arrowUp")}</div>}
      <ChannelSettingsError error={unreadLookupError} />
    </div>
    <div className="c3-message-log" ref={log} tabIndex={-1} role="log" data-covered={showResults || undefined} aria-label={t("conversation.messages")}
      onFocus={messageKeys.onFocus} onKeyDown={messageKeys.onKeyDown}
      onScroll={event => {
        const node = event.currentTarget;
        // When a taller panel briefly fits every message, its scroll to zero is not a request to follow.
        if (!reading.current.following && !node.scrollTop && (reading.current.fitted || node.scrollHeight <= node.clientHeight)) return;
        // Content growth can emit scroll without the reader moving upward.
        setFollowing((reading.current.following && node.scrollTop >= reading.current.position)
          || node.scrollHeight - node.scrollTop - node.clientHeight < FOLLOWING_DISTANCE_PX);
        if (node.scrollTop !== reading.current.position) {
          if (loadingHistory && !reading.current.following) rememberReadingAnchor(node);
          else readingAnchor.current = null;
        }
        reading.current.position = node.scrollTop;
        readVisible();
      }}>
      <div className="c3-message-content" ref={content} data-empty={!roomId || empty || undefined}>
        {!roomId ? <p className="c3-chat-empty">{t("conversation.noRoomOpen")}</p>
          : empty &&
          <p className="c3-chat-empty">{canSend || !available ? <ChatGreeting /> : t("channel.roomStart.noMessagesYet")}</p>}
        {history?.hasMore && <div ref={earlierRow} className="c3-history-more">
          <ChannelSettingsError error={earlierError?.code ?? null} />
          <ChannelAction icon={earlierError ? "refresh" : "arrowUp"} quiet label={earlierError ? t("common.retry") : t("conversation.earlier")}
            accessibleLabel={earlierError && joinItems(lang, [t("common.retry"), t("conversation.earlier")])}
            busy={loadingHistory} disabled={!available} onClick={() => readEarlier("row")} />
        </div>}
        <MessageHistory roomId={roomId} messages={messages} sending={shownSending} displayUsers={displayUsers} profiles={profiles} selfUserId={selfUserId}
          today={today} timeZone={timeZone} unreadMessage={unreadMessage} attachments={attachments} available={available}
          interaction={interaction} effectsEnabled={!hidden && !loadingHistory} canMention={canMention}
          canModerate={canModerate} pending={pendingDeletes} onReply={edit ? undefined : replyToMessage} onMention={selectMention}
          onMessage={loadingHistory ? undefined : showMessage} onEdit={onEditMessage && !edit ? beginEdit : undefined} onDelete={onDeleteMessage ? setDeleteTarget : undefined}
          onOpenMember={onOpenMember} />
        {waitingForHistory && <HistoryWait runtimeRetry={loadingHistory ? runtimeRetry : undefined} />}
      </div>
      <div ref={messageKeys.end} tabIndex={-1} />
    </div>
    <div className="c3-history-jump">
    <ChannelSettingsError error={jumpError === "message_unavailable"
      ? { code: jumpError, message: "conversation.originalUnavailable", diagnosis: null, connectionHelp: false }
      : jumpError ?? readErrors.get("latest")?.code ?? null} />
    {authorized && !showResults && (unreadBelow || (history ? loadLatest || !atEnd : !waitingForHistory)) &&
      <div className="lr-floating-surface" ref={latestAction}>{unreadBelow ? newMessagesAction("arrowDown")
      : <ChannelAction icon={confirmed ? "arrowDown" : "refresh"} quiet
      label={confirmed ? t("conversation.latest") : t("conversation.load")} busy={loadingHistory} disabled={loadLatest && !available} onClick={() => {
        const node = log.current;
        if (node && latestAction.current?.contains(node.ownerDocument.activeElement)) node.focus({ preventScroll: true });
        showNewest();
      }} />}</div>}
    </div>
    </div>
    {!hidden && deleteTarget && onDeleteMessage && <ChannelConfirmDialog
      title={t("conversation.deleteMessage")} question={t("conversation.confirmDeleteMessage")}
      icon="trash" label={t("conversation.deleteMessage")} danger
      disabled={!available || !canModerate && deleteTarget.message.userId !== selfUserId}
      onClose={() => setDeleteTarget(null)} onConfirm={() => onDeleteMessage(roomId, deleteTarget.message.seq, deleteTarget.message.id)} />}
    </div>
    <div className="c3-chat-compose-layout">
    {/* Pictures stand first, as the sent message shows them. */}
    {!edit && files.length > 0 && <div className="c3-draft-files">
      {[...files].sort((a, b) => Number(canPreviewImage(b.file.type)) - Number(canPreviewImage(a.file.type)))
        .map(entry => <DraftFileTile key={entry.id} file={entry.file} onRemove={() => removeFile(entry)} />)}</div>}
    {composer.preparations.length + composer.failed.length > 0 && <div className="c3-unsent">
    {composer.preparations.map(({ id, names, percent, cancel }) => {
      const summary = joinItems(lang, names);
      return <div key={id} className="c3-file-preparation">
        <div className="c3-attachment-progress">
          <Tooltip overflow={{ text: summary, selector: ".c3-draft-file-name" }}><span className="c3-draft-file-name">{summary}</span></Tooltip>
          <label htmlFor={preparationProgressId + id}>{t("conversation.preparingAttachments")}{" "}
            <span aria-hidden="true">{percentFormat.format(percent / 100)}</span>
          </label>
          <progress id={preparationProgressId + id} value={percent} max={100} />
        </div>
        <ChannelAction icon="x" quiet label={t("conversation.cancelAttachmentPreparation")}
          accessibleLabel={joinItems(lang, [t("conversation.cancelAttachmentPreparation"), summary])}
          onClick={() => { cancel(); typeNext(); }} />
      </div>;
    })}
    {composer.failed.map(({ id, draft: failed, message, unreadableName, code }) => {
      const summary = unreadableName
        ? joinItems(lang, [unreadableName, failed.text.trim()].filter(Boolean))
        : failed.text.trim() || failed.files[0]?.file.name;
      return <div key={id} className="c3-file-retry">
        <div className="c3-failed-message">
          <span>{summary}</span>
          <p className="c3-settings-error" role="alert">{code ? channelErrorPresentation(code, t, message).message : t(message)}</p>
        </div>
        <div className="lr-notice-actions">
          <ChannelAction icon="refresh" quiet label={t("common.retry")} accessibleLabel={joinItems(lang, [t("common.retry"), summary])} disabled={!canSubmit}
            onClick={() => {
              if (composing.current !== null) return;
              typeNext();
              removeFailedSend(id);
              submit(failed, id);
            }} />
          <ChannelAction icon="x" quiet label={t("conversation.discardRetry")} accessibleLabel={joinItems(lang, [t("conversation.discardRetry"), summary])}
            onClick={() => {
              typeNext();
              onDiscardSend?.(id);
              removeFailedSend(id);
            }} />
        </div>
      </div>;
    })}
    </div>}
    {typeof fileError === "string" && <p className="c3-settings-error" role="alert">{t(fileError)}</p>}
    {fileError && typeof fileError !== "string" && <>
      {!edit && !!fileError.unreadable?.length && <AttachmentLimitFeedback names={joinItems(lang, fileError.unreadable)}
        reason={t("conversation.fileUnreadable")} />}
      {!!fileError.longNames?.length && <AttachmentLimitFeedback names={joinItems(lang, fileError.longNames)}
        reason={t("conversation.attachmentNameLimit", { limit: String(MAX_ATTACHMENT_NAME_CODE_POINTS) })} />}
    </>}
    {textTooLong && <p id={textErrorId} className="c3-settings-error" role="alert">{t("conversation.textTooLong", { max: String(MAX_MESSAGE_CODE_POINTS), count: String(textLength) })}</p>}
    {roomId && <form ref={form} className="c3-composer" onSubmit={event => { void send(event); }}>
      {edit && <div className="c3-compose-reply">
        <span><strong>{t("conversation.editingMessage")}</strong></span>
        <ChannelAction icon="x" quiet iconOnly textTooltip label={t("common.cancel")} disabled={edit.saving} onClick={cancelEdit} />
      </div>}
      {edit?.error && !(available && edit.error === "room_host_offline") && <p className="c3-settings-error" role="alert">{channelErrorPresentation(edit.error, t, "conversation.editFailed").message}</p>}
      {!edit && draftReply && <div className="c3-compose-reply"><span><strong>{t("conversation.replyingTo", { name: messageAuthorName(draftReply, displayUsers) })}</strong><small>{draftReply.text}</small></span>
        {draftReply.userId !== selfUserId && <Tooltip text={draftReply.notify ? t("conversation.replyNotifyOn")
          : t("conversation.replyNotifyOff")}>
          <button type="button" className={`lr-btn is-compact is-quiet c3-reply-notify${draftReply.notify ? " is-on" : ""}`} aria-pressed={draftReply.notify}
            aria-label={t("conversation.replyNotify")} onClick={() => updateDraft(value => ({ ...value, reply: value.reply && { ...value.reply, notify: !value.reply.notify } }))}>
            <span aria-hidden="true" className="c3-reply-notify-mark">@</span><span className="lr-cap">{t("conversation.replyNotify.short")}</span></button>
        </Tooltip>}
        <ChannelAction icon="x" quiet iconOnly textTooltip label={t("conversation.cancelReply")} onClick={cancelReply} />
      </div>}
      {query && <ChannelMentionSuggestions id={mentionId} anchor={form} users={candidates} activeIndex={activeMention} onActiveIndex={setMentionIndex} onSelect={user => selectMention(user, query)}
        loading={mentionPage.loading || !mentionPage.settled} error={mentionPage.failed} hasMore={!!mentionPage.next} onMore={() => {
          if (mentionPage.failed && mentionPage.next === undefined) setMentionIndex(0);
          void mentionPage.load();
        }} />}
      <div className="c3-compose-input">
      <input ref={chooser} type="file" multiple hidden onChange={event => { addFiles([...event.currentTarget.files ?? []]); event.currentTarget.value = ""; }} />
      <ChannelAction icon="plus" label={t("conversation.addFiles")} iconOnly quiet textTooltip
        disabled={!canSend || !!edit} onClick={() => chooser.current?.click()} />
      <textarea ref={input} rows={1} enterKeyHint="enter" aria-label={t(edit ? "conversation.editingMessage" : "conversation.message")} value={composerDraft.text} readOnly={edit?.saving}
        aria-autocomplete="list" aria-controls={query ? mentionId : undefined}
        aria-activedescendant={query && candidates[activeMention] ? `${mentionId}-${candidates[activeMention].id}` : undefined}
        aria-invalid={textTooLong || undefined} aria-describedby={textTooLong ? textErrorId : undefined}
        placeholder={t("conversation.placeholder")} disabled={!roomId}
        onChange={event => { const next = event.target.value; updateComposer(previous => ({ ...previous, text: next, mentions: editMentions(previous.text, next, previous.mentions) })); setMentionIndex(0); setSelection({ start: event.target.selectionStart, end: event.target.selectionEnd }); }}
        onSelect={event => { if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) setSelection({ start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }); }}
        onBlur={event => {
          if (composing.current?.field === event.currentTarget) composing.current = null;
          setSelection(null);
        }}
        onCompositionStart={event => { composing.current = { roomId, field: event.currentTarget }; setSelection(null); }}
        onCompositionEnd={event => {
          // Closing the detached window can finish composition after blur.
          if (composing.current?.field !== event.currentTarget) return;
          composing.current = null;
          setSelection({ start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd });
        }}
        onKeyDown={event => {
          if (event.defaultPrevented || composing.current !== null || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (query && event.key === "Escape") { event.preventDefault(); if (!event.repeat) setSelection(null); return; }
          if (edit && event.key === "Escape") { event.preventDefault(); if (!event.repeat) cancelEdit(); return; }
          if (draftReply && event.key === "Escape") { event.preventDefault(); if (!event.repeat) cancelReply(); return; }
          if (query && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            if (event.key === "ArrowDown" && activeMention === candidates.length - 1 && (mentionPage.next || mentionPage.failed) && !mentionPage.loading) {
              void mentionPage.load(); setMentionIndex(candidates.length);
            } else if (candidates.length) setMentionIndex((activeMention + (event.key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length);
            return;
          }
          if (query && candidates[activeMention] && (event.key === "Enter" || event.key === "Tab") && !event.shiftKey && !event.ctrlKey && !event.metaKey) { event.preventDefault(); selectMention(candidates[activeMention], query); return; }
          if (event.key !== "Enter") return;
          const touchKeyboard = usesTouchInput(event.currentTarget);
          if (event.ctrlKey || event.metaKey || (!event.shiftKey && !touchKeyboard)) {
            event.preventDefault(); event.currentTarget.form?.requestSubmit();
          }
        }} />
      {edit ? <ChannelAction icon="check" label={t("conversation.saveEdit")} type="submit" primary iconOnly textTooltip
        disabled={!available || textTooLong || (!hasText && !edit.message.attachments.length)} busy={edit.saving} />
      : <ChannelAction icon="send" label={t("conversation.send")} type="submit" primary iconOnly
        disabled={!canSubmit || textTooLong || (!hasText && !files.length)} textTooltip />}
      </div>
    </form>}
    </div>
  </section>;
}

/** A chosen file before it is sent: a picture as itself, any other file by its name and size. */
function DraftFileTile({ file, onRemove }: { file: File; onRemove(): void }) {
  const { lang, t } = useCopy();
  const [picture, setPicture] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!canPreviewImage(file.type)) return;
    const address = URL.createObjectURL(file);
    setPicture(address);
    return () => URL.revokeObjectURL(address);
  }, [file]);
  const summary = joinItems(lang, [file.name, fileSize(file.size)]);
  const remove = <ChannelAction icon="x" iconOnly quiet={!picture} label={t("conversation.removeFile")} textTooltip
    accessibleLabel={joinItems(lang, [t("conversation.removeFile"), file.name])} onClick={onRemove} />;
  if (picture) return <div className="c3-draft-file is-picture">
    <Tooltip text={summary}><img src={picture} alt={summary} decoding="async" draggable={false} onError={() => setPicture(null)} /></Tooltip>
    {remove}
  </div>;
  return <div className="c3-draft-file">
    <Glyph name="fileUp" size={21} />
    <div><FileName name={file.name} />
      <small>{fileSize(file.size)}</small></div>
    {remove}
  </div>;
}

/** The wait for a room's first messages. They need the room runtime, so a long wait can start its download again. */
function HistoryWait({ runtimeRetry }: { runtimeRetry?: ChannelController["runtimeRetry"] }) {
  const { t } = useCopy();
  const [since, setSince] = useState(() => performance.now());
  const long = useLongWait(since), retry = long ? runtimeRetry?.() : undefined;
  return <div className="c3-conversation-loading">
    <Glyph name="loader" className="lr-spin" size={18} />
    <span role="status">{t(long ? "common.waitingLong" : "conversation.loading")}</span>
    {retry && <ChannelAction icon="refresh" quiet label={t("common.retry")} onClick={() => { retry(); setSince(performance.now()); }} />}
  </div>;
}

function AttachmentLimitFeedback({ reason, names }: { reason: string; names: string }) {
  return <div className="c3-settings-error c3-file-limit-error">
    <span role="alert">{reason}</span>
    <Tooltip overflow={{ text: names, selector: ".c3-draft-file-name" }}>
      <span className="c3-draft-file-name">{names}</span>
    </Tooltip>
  </div>;
}

const MessageHistory = memo(function MessageHistory({ roomId, messages, sending, displayUsers, profiles, selfUserId,
  today, timeZone, unreadMessage, attachments, available, interaction, effectsEnabled, canMention,
  canModerate, pending, onReply, onMention, onMessage, onEdit, onDelete, onOpenMember }: {
  roomId: string; messages: ChannelMessage[]; sending?: readonly SendingMessage[]; displayUsers: ReadonlyMap<string, ChannelUserSummary>; profiles: ReadonlyMap<string, ChannelUser>;
  selfUserId?: string | null; today: Date; timeZone: string; unreadMessage?: string;
  attachments: ChannelAttachments; available: boolean; interaction: RoomInteractionSession | null;
  effectsEnabled: boolean; canMention: boolean; canModerate?: boolean; pending?: ReadonlySet<string>;
  onReply?(reply: NonNullable<Draft["reply"]>): void;
  onMention(user: Pick<ChannelUser, "id" | "name">): void;
  onMessage?(seq: number): void;
  onEdit?(message: ChannelMessage): void;
  onDelete?(target: { message: ChannelMessage; trigger: HTMLElement }): void;
  onOpenMember?(id: string, trigger: HTMLButtonElement, anchor?: HTMLButtonElement): void;
}) {
  const { lang } = useCopy();
  const formats = useMemo(() => messageDateFormats(lang, timeZone), [lang, timeZone]);
  // A sending row is laid out as the confirmed message that will take its place: same grouping, same quoted original.
  const rows = useMemo(() => {
    if (!sending || !selfUserId) return messages;
    // Its confirmation is stamped after every message above it.
    let time = messages.at(-1)?.time ?? 0;
    return [...messages, ...sending.map(({ id, text, mentions, reply, submittedAt }): ChannelMessage => {
      const quoted = reply && messages.find(message => message.seq === reply.seq && message.id === reply.messageId);
      time = Math.max(time, submittedAt);
      return { id, seq: 0, userId: selfUserId, text, mentions, time, attachments: [],
        ...(quoted && { reply: { seq: quoted.seq, userId: quoted.userId, archivedAuthorName: quoted.archivedAuthorName, text: quoted.text, notify: reply.notify } }) };
    })];
  }, [messages, sending, selfUserId]);
  let authorMessageId = "";
  let previousDate: Date | undefined;
  return rows.map((message, index) => {
    const previous = rows[index - 1];
    const date = new Date(message.time);
    const newDay = !previousDate || !sameCalendarDay(date, previousDate);
    previousDate = date;
    const elapsed = previous ? message.time - previous.time : 0;
    const newMessages = message.id === unreadMessage;
    const grouped = !!previous && !newDay && !newMessages && !message.reply && previous.userId === message.userId && elapsed >= 0 && elapsed < 120_000;
    if (!grouped) authorMessageId = message.id;
    const live = message.archivedAuthorName === undefined;
    const author = live ? displayUsers.get(message.userId) : undefined;
    const name = messageAuthorName(message, displayUsers);
    const mentionName = canMention ? author?.name : undefined;
    const reply = message.reply;
    const replyName = reply && "userId" in reply ? messageAuthorName(reply, displayUsers) : undefined;
    const sent = sending?.[index - messages.length];
    // Only rendered mention marks need the live user directory.
    return <MessageRow key={message.id} roomId={roomId} message={message} sending={sent} grouped={grouped} name={name} authorMessageId={authorMessageId}
      avatar={author ? profileAvatar(author, profiles.get(author.id)) ?? undefined : undefined}
      mentionUsers={live && message.mentions?.length ? displayUsers : undefined} replyName={replyName} selfUserId={selfUserId} unread={newMessages} onMessage={onMessage}
      onReply={onReply}
      onEdit={message.userId === selfUserId ? onEdit : undefined}
      onDelete={canModerate || message.userId === selfUserId ? onDelete : undefined}
      deleting={!!pending?.has(`delete-message:${roomId}:${message.id}`)}
      mentionName={mentionName} onMention={message.userId === selfUserId ? undefined : onMention}
      authorKnown={!!author} onOpenMember={sent ? undefined : onOpenMember}
      newDay={newDay} formats={formats} today={today}
      attachments={attachments} available={available} interaction={interaction} effectsEnabled={effectsEnabled} />;
  });
});

const noMentionUsers = new Map<string, ChannelUserSummary>();

const MessageRow = memo(function MessageRow({ roomId, message, sending, grouped, name, avatar, newDay, formats, today, attachments, available, interaction, authorMessageId, effectsEnabled, mentionUsers = noMentionUsers, replyName, selfUserId, unread, onReply, onMessage, mentionName, onMention, onEdit, onDelete, deleting, authorKnown, onOpenMember }: {
  roomId: string; message: ChannelMessage; grouped: boolean; name: string; avatar?: string;
  /** This page's own send, drawn before its room writer confirms it; nothing in the row acts on it. */
  sending?: SendingMessage;
  newDay: boolean; formats: ReturnType<typeof messageDateFormats>; today: Date;
  attachments: ChannelAttachments; available: boolean; interaction: RoomInteractionSession | null;
  authorMessageId: string; effectsEnabled: boolean;
  mentionUsers?: ReadonlyMap<string, ChannelUserSummary>; replyName?: string; unread: boolean; onReply?(reply: NonNullable<Draft["reply"]>): void; onMessage?(seq: number): void;
  selfUserId?: string | null;
  mentionName?: string;
  onMention?(user: Pick<ChannelUser, "id" | "name">): void;
  onEdit?(message: ChannelMessage): void;
  onDelete?(target: { message: ChannelMessage; trigger: HTMLElement }): void;
  deleting?: boolean;
  /** The author is a person the channel knows now: an archived name, or a profile still on its way, has no card to show. */
  authorKnown: boolean;
  /** Given for a confirmed row: opens the card of its author or of a person it mentions. */
  onOpenMember?(id: string, trigger: HTMLButtonElement, anchor?: HTMLButtonElement): void;
}) {
  const { t } = useCopy();
  const mentioned = message.userId !== selfUserId && (message.mentions?.some(mention => mention.userId === selfUserId)
    || (message.reply?.notify && "userId" in message.reply && message.reply.userId === selfUserId));
  const row = useRef<HTMLElement>(null);
  // A press held for the platform's text selection, or a tap that clears a selection, is not a tap on the message.
  const held = useRef(false);
  const hold = useTouchHold(useSurfaceDocument()?.defaultView);
  function showActions(element: HTMLElement, pointerId?: number) {
    const panel = element.querySelector<HTMLElement>(".c3-content-actions");
    panel?.showPopover({ source: element });
    panel?.focus({ preventScroll: true });
    // A finger still down is released on the panel: a release outside it would dismiss it again.
    if (pointerId !== undefined) panel?.setPointerCapture(pointerId);
  }
  const effectAnchor = useCallback(() => row.current?.closest(".c3-message-content")
    ?.querySelector(`[data-message-id="${CSS.escape(authorMessageId)}"] > :is(.lr-person, .c3-message-avatar)`) ?? null, [authorMessageId]);
  const date = new Date(message.time);
  const mentionLabel = t("conversation.mention", { name });
  const iso = date.toISOString(), tooltip = formats.tooltip(date);
  // The writer's time replaces this mark; a continuation row shows it in the avatar column.
  const sendingStatus = sending && <span className="c3-message-sending">
    <Glyph name="clock" size={14} /><span className="visually-hidden">{t("conversation.sending")}</span></span>;
  const author = useRef<HTMLButtonElement>(null);
  const openMember = !grouped && authorKnown && onOpenMember ? (anchor?: HTMLButtonElement) => onOpenMember(message.userId, author.current!, anchor) : undefined;
  const pawn = <PawnSvg portrait color={participantColor(message.userId)} identity={message.userId} avatar={avatar} />;
  return <>
    {newDay && <div className="c3-message-date"><time dateTime={iso}>{formats.divider(date)}</time></div>}
    {unread && <div className="c3-message-date c3-unread-divider">{t("conversation.newMessages")}</div>}
    <article ref={row} tabIndex={sending ? undefined : 0}
      onPointerDown={event => {
        held.current = !(event.currentTarget.ownerDocument.getSelection()?.isCollapsed ?? true);
        const element = event.currentTarget, { pointerId } = event;
        if (!sending && event.pointerType === "touch" && heldAttachment(event.target)) hold.start(event, () => showActions(element, pointerId));
      }}
      onPointerMove={hold.move}
      onPointerUp={hold.cancel}
      onPointerCancel={() => { hold.cancel(); held.current = true; }}
      onContextMenu={event => {
        held.current = true;
        // The browser's own image menu would open over the actions.
        if ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch" && heldAttachment(event.target)) event.preventDefault();
      }}
      onClickCapture={event => {
        // The click that ends the hold is not the picture's tap.
        if (!heldAttachment(event.target) || !event.currentTarget.querySelector(".c3-content-actions:popover-open")) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={event => {
        const tap = "pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch";
        if (sending || !(tap || usesTouchInput(event.currentTarget)) || held.current || event.defaultPrevented) return;
        if (!event.currentTarget.contains(event.target as Node)) return;
        if ((event.target as Element).closest("button, a, img, video, audio, input, textarea, select, .c3-content-actions")) return;
        const selection = event.currentTarget.ownerDocument.getSelection();
        if (selection && !selection.isCollapsed) return;
        showActions(event.currentTarget);
      }}
      onKeyDown={event => {
        if (event.target !== event.currentTarget || !usesTouchInput(event.currentTarget)) return;
        if (event.key === "Enter" || event.key === " " || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          showActions(event.currentTarget);
        }
      }}
      className={`c3-message c3-reaction-message${grouped ? " is-continuation" : ""}${mentioned ? " is-mentioned" : ""}${sending ? " is-sending" : ""}`}
      data-message-id={message.id} data-message-seq={sending ? undefined : message.seq}>
    {/* The name is the author's control for keyboards and screen readers. The picture repeats it for a pointer: the card
        opens there, while focus, the card's source and the larger picture's return stay with the name. */}
    {grouped ? sendingStatus : openMember ? <button type="button" className="c3-message-avatar" tabIndex={-1} aria-hidden="true"
      onClick={event => { author.current!.focus({ preventScroll: true }); openMember(event.currentTarget); }}>{pawn}</button> : pawn}
    <div className="c3-message-body"><div className={grouped ? "visually-hidden" : "c3-message-meta"}>
      <strong>{openMember ? <button ref={author} type="button" className="c3-message-author" aria-haspopup="dialog" onClick={() => openMember()}>{name}</button> : name}</strong>
      {sending ? !grouped && sendingStatus : <time dateTime={iso} title={grouped ? undefined : tooltip} aria-label={tooltip}>{formats.clock(date, today)}</time>}
    </div><div className="c3-message-content-body">
    {message.reply && ("userId" in message.reply
      ? <button type="button" className="c3-message-reference" disabled={!onMessage} onClick={() => onMessage?.(message.reply!.seq)}>
        <Glyph name="reply" size={14} /><strong>{replyName ?? t("conversation.user")}</strong>
        <span>{message.reply.text || t("conversation.attachment")}</span></button>
      : <div className="c3-message-reference is-deleted"><Glyph name="reply" size={14} />{t("conversation.replyDeleted")}</div>)}
    {message.text && <ChannelMessageContent message={message} users={mentionUsers} selfUserId={selfUserId} onOpenMember={onOpenMember} />}
    {sending ? sending.attachments.length > 0 && <SendingMessageAttachments files={sending.attachments} renditions={sending.inlineImages} />
      : message.attachments.length > 0 && <ChannelMessageAttachments roomId={roomId} messageSeq={message.seq} files={message.attachments}
        renditions={message.inlineImages} client={attachments} />}
    {/* A space parts what follows from the words and falls away where it begins a line. */}
    {message.editedAt !== undefined && <>{" "}<time className="c3-message-edited" dateTime={new Date(message.editedAt).toISOString()}
      title={formats.tooltip(new Date(message.editedAt))}>{t("conversation.edited")}</time></>}
    {" "}{!sending && <ChannelContentReactions reactions={message.reactions} session={interaction} target={{ messageSeq: message.seq, messageId: message.id }} disabled={!available}
      row={row} effectAnchor={effectAnchor} effectsEnabled={effectsEnabled} actions={(sheet, close) => <>
      {onMention && <Tooltip disabled={sheet} text={mentionLabel}><button type="button" className="lr-btn is-compact is-quiet c3-mention-author" aria-label={mentionLabel}
        disabled={mentionName === undefined} onClick={() => {
          close();
          if (mentionName !== undefined) onMention({ id: message.userId, name: mentionName });
        }}>@{sheet && <span className="lr-cap">{mentionLabel}</span>}</button></Tooltip>}
      <ChannelAction icon="reply" iconOnly={!sheet} quiet textTooltip={!sheet}
      label={!available ? t("conversation.replyUnavailable") : t("conversation.reply")}
      disabled={!available || !onReply} onClick={() => {
        close();
        onReply?.({ seq: message.seq, messageId: message.id, userId: message.userId, notify: message.userId !== selfUserId,
          archivedAuthorName: message.archivedAuthorName,
          text: message.text || t("conversation.attachment") });
      }} />
      {onEdit && <ChannelAction icon="pencil" iconOnly={!sheet} quiet textTooltip={!sheet} label={t(available ? "conversation.editMessage" : "conversation.editUnavailable")}
        disabled={!available} onClick={() => { close(); onEdit(message); }} />}
      {onDelete && <ChannelAction icon="trash" iconOnly={!sheet} quiet danger textTooltip={!sheet} label={t(available ? "conversation.deleteMessage" : "conversation.deleteUnavailable")}
        disabled={!available} busy={deleting} hasPopup="dialog" onClick={event => {
          if (!event) return;
          const trigger = close() && row.current ? row.current : event.currentTarget;
          trigger.focus({ preventScroll: true });
          onDelete({ message, trigger });
        }} />}</>} />}
    </div></div>
    </article>
  </>;
});
