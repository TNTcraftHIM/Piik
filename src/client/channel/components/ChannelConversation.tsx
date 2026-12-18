import { memberName } from "../member-name";
import { isDocumentActive } from "../../ui/document-active";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { PawnSvg } from "../../components/living/Pawn";
import { participantColor } from "../../components/living/participant-color";
import { Glyph } from "../../ui/icons";
import { motionDuration, standardEasing } from "../../ui/animation";
import { settingsActionFailure, useKeyedSettingsAction } from "../../ui/use-settings-action";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { joinItems, useCopy } from "../../ui/copy";
import { BrowserUpdateRequired } from "../../lib/abort-signal";
import type { CopyKey } from "../../locales";
import type { ChannelMessage, ChannelUser, ChannelUserSummary } from "../protocol";
import { MAX_ATTACHMENT_NAME_CODE_POINTS, MAX_MESSAGE_CODE_POINTS, MESSAGE_MENTION_LIMIT } from "../../../shared/core-limits";
import { ChannelAction } from "./ChannelAction";
import { ChannelConfirmDialog, ChannelSettingsError } from "./ChannelSettingsDialog";
import { displayProfile, firstUnreadMessageId, messageAuthorName, messageDateFormats, messageUsers, profileAvatar, sameCalendarDay } from "../presentation";
import { ChannelAttachment } from "./ChannelAttachment";
import { ChannelMessageContent } from "./ChannelMessageContent";
import { type AttachmentLimits, type DraftFile, type ChannelAttachments, draftAttachmentIssue, fileSize } from "../attachments";
import { ChannelRoomStart, ChatGreeting, type ChannelEntry } from "./ChannelRoomStart";
import { ChannelContentReactions } from "./ChannelContentReactions";
import { BackButton } from "../../components/living/primitives";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { useSurfaceDocument } from "../../ui/panel-window";
import { Tooltip } from "../../components/living/Tooltip";
import { messageRemoved, type ChatOptions, type ChannelController, type SendingMessage } from "../types";
import { useProfileAvatars, useProfileDirectory } from "../use-channel";
import { ChannelMentionSuggestions, editMentions, matchingMentionUsers, mentionQuery } from "./ChannelMentionSuggestions";
import "./channel-conversation.css";

function usesTouchInput(element: HTMLElement) {
  return element.ownerDocument.defaultView?.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

type Draft = { text: string; files: DraftFile[]; mentions: NonNullable<ChatOptions["mentions"]>; reply?: { seq: number; messageId: string; notify: boolean; name: string; text: string } };
const emptyDraft: Draft = { text: "", mentions: [], files: [] };
type FailedSend = { bindingId?: string; draft: Draft; message: CopyKey; code?: string | null };
type AttachmentAddError = "conversation.filesUnavailable" | "conversation.filesNotAdded"
  | { oversized: string[]; longNames: string[]; maxFileBytes: number };

/** Browsing owns the conversation; drafts and reading position belong to this pane. */
export function ChannelConversation({ domainId, directoryVersion, roomId, bindingId, roomName, entry, messages, users, profiles, queryProfiles, loadProfiles, selfUserId, authorized, canSend, sending, sendingMessage, onSend, onDiscardSend, hidden, floating = false, attachments, attachmentsAvailable = true, available, history, loadingHistory, onHistory, onLatest, onMessage, findUnreadMessage, unreadAfter, lastMessageSeq, onRead, interaction, onBack, onDeleteMessage, onEditMessage, canModerate, pending, historyChanges, onOpenMember, mentionRequest, onMentionRequestHandled }: {
  domainId: string | undefined; directoryVersion?: number; roomId: string; bindingId?: string; roomName: string; messages: ChannelMessage[]; users: ChannelUserSummary[];
  profiles: ReadonlyMap<string, ChannelUser>; queryProfiles: ChannelController["queryProfiles"]; loadProfiles: ChannelController["loadProfiles"];
  entry?: ChannelEntry;
  selfUserId?: string | null;
  authorized: boolean | undefined; canSend: boolean; sending: boolean; hidden: boolean; available: boolean;
  sendingMessage?: SendingMessage;
  floating?: boolean;
  attachments: ChannelAttachments; attachmentsAvailable?: boolean; history?: ChannelController["historyByRoom"][string]; loadingHistory: boolean;
  onHistory: (roomId: string) => Promise<void>;
  onLatest: (roomId: string) => Promise<void>;
  onSend: ChannelController["sendMessage"];
  onDiscardSend?: ChannelController["discardMessageRetry"];
  onMessage?: (roomId: string, seq: number) => Promise<void>;
  findUnreadMessage?: (roomId: string, after: number, signal: AbortSignal) => Promise<ChannelMessage | null>;
  onEditMessage?: (roomId: string, message: ChannelMessage, text: string, mentions: Draft["mentions"]) => Promise<void>;
  onDeleteMessage?: (roomId: string, seq: number, messageId: string) => Promise<void>;
  canModerate?: boolean;
  pending?: ReadonlySet<string>;
  historyChanges?: ChannelController["historyChangesByRoom"][string];
  unreadAfter?: number; lastMessageSeq?: number; onRead?: (roomId: string, seq: number) => void;
  interaction: RoomInteractionSession | null;
  onBack?: () => void;
  /** Opens a person's card from a message: its author's name, placed at their picture when that was pressed, or a mention. */
  onOpenMember?(id: string, trigger: HTMLElement, anchor?: HTMLElement): void;
  /** A person to mention, asked for from outside the conversation, such as from their card. */
  mentionRequest?: Pick<ChannelUser, "id" | "name">;
  onMentionRequestHandled?(): void;
}) {
  const { lang, t } = useCopy();
  const hasRoom = !!roomId;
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
  const conversationScope = JSON.stringify([domainId, selfUserId, roomId]);
  useLayoutEffect(() => { setDeleteTarget(null); }, [conversationScope, bindingId, hidden, !!onDeleteMessage]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const input = useRef<HTMLTextAreaElement>(null);
  const composer = useRef<HTMLFormElement>(null);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionId = useId();
  const [jump, setJump] = useState<{ scope: string; bindingId?: string; seq: number; id?: string } | null>(null);
  const jumpRequest = useRef<object | null>(null);
  const { errors: readErrors, run: readHistory, clearError: clearReadError } = useKeyedSettingsAction(JSON.stringify([conversationScope, bindingId]));
  const jumpError = readErrors.get("reply")?.code;
  const unreadLookup = useRef<AbortController | null>(null);
  const [unreadLookupBusy, setUnreadLookupBusy] = useState(false);
  const [unreadLookupError, setUnreadLookupError] = useState<string | null>(null);
  const [unreadBoundary, setUnreadBoundary] = useState({ scope: conversationScope, bindingId, after: unreadAfter });
  const [unreadLookupResult, setUnreadLookupResult] = useState<{ through: number; target?: string } | null>(null);
  const after = unreadBoundary.scope === conversationScope && unreadBoundary.bindingId === bindingId ? unreadBoundary.after : undefined;
  const lastSeq = messages.at(-1)?.seq ?? 0;
  const verifiedTarget = unreadLookupResult?.target;
  const unreadMessage = after !== undefined && verifiedTarget && messages.some(message => message.id === verifiedTarget)
    ? verifiedTarget : firstUnreadMessageId(messages, after, selfUserId, history?.hasMore ?? true);
  const canSeekUnread = findUnreadMessage && after !== undefined && history?.hasMore
    && (messages[0]?.seq ?? 0) > after + 1
    && (!unreadLookupResult || !!verifiedTarget || lastSeq > unreadLookupResult.through);
  // Capture a visit's divider before markRead advances the durable personal cursor.
  useLayoutEffect(() => {
    setUnreadBoundary(previous => previous.scope !== conversationScope || previous.bindingId !== bindingId || !hidden
      ? { scope: conversationScope, bindingId, after: unreadAfter } : previous);
  }, [conversationScope, bindingId, hidden]);
  const [failedByRoom, setFailedByRoom] = useState<Partial<Record<string, FailedSend>>>({});
  const [limits, setLimits] = useState<AttachmentLimits | null>();
  const [limitsRetry, setLimitsRetry] = useState(0);
  const [draftErrors, setDraftErrors] = useState<Record<string, AttachmentAddError | undefined>>({});
  const [preparations, setPreparations] = useState<Record<string, { percent: number; cancel: () => void }>>({});
  const preparationProgressId = useId();
  const percentFormat = useMemo(() => new Intl.NumberFormat(lang, { style: "percent" }), [lang]);
  const identityLifetime = useRef<AbortController | null>(null);
  const composing = useRef(false);
  const chooser = useRef<HTMLInputElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const latestAction = useRef<HTMLDivElement>(null);
  const [offscreenUnread, setOffscreenUnread] = useState<string>();
  useLayoutEffect(() => {
    setOffscreenUnread(undefined);
    const root = log.current, marker = root?.querySelector(".c3-unread-divider");
    if (hidden || !unreadMessage || !root || !marker) return;
    const observer = new IntersectionObserver(([entry]) => {
      setOffscreenUnread(entry.isIntersecting ? undefined : unreadMessage);
    }, { root });
    observer.observe(marker);
    return () => observer.disconnect();
  }, [conversationScope, unreadMessage, hidden, surfaceDocument]);
  const content = useRef<HTMLDivElement>(null);
  const reading = useRef({ position: 0, following: true });
  const [followingLatest, setFollowingLatest] = useState(true);
  const setFollowing = useCallback((following: boolean) => {
    if (reading.current.following === following) return;
    reading.current.following = following;
    setFollowingLatest(following);
  }, []);
  const readingAnchor = useRef<{ scope: string; message: string; offset: number } | null>(null);
  function rememberReadingAnchor(node: HTMLElement) {
    const top = node.getBoundingClientRect().top;
    const message = [...node.querySelectorAll<HTMLElement>("[data-message-id]")]
      .find(element => element.getBoundingClientRect().bottom > top);
    readingAnchor.current = message ? { scope: conversationScope, message: message.dataset.messageId!, offset: message.getBoundingClientRect().top - top } : null;
  }
  // A send belongs after the latest message, so an older window leaves it to the confirmation's follow-up read.
  const shownSending = history?.atLatest && selfUserId ? sendingMessage : undefined;
  const lastArrival = useRef<{ scope: string; seq: number; ready: boolean; sending?: SendingMessage } | null>(null);
  useLayoutEffect(() => {
    const previous = lastArrival.current;
    const ready = !hidden && !loadingHistory && history?.atLatest === true;
    const latest = messages.at(-1)?.seq ?? 0;
    lastArrival.current = { scope: conversationScope, seq: latest, ready, sending: shownSending };
    const sent = !!shownSending && shownSending !== previous?.sending;
    // Reading a computed style here forces a style pass right after React's writes, so only an arrival pays for it.
    if (!ready || !previous?.ready || previous.scope !== conversationScope || (latest <= previous.seq && !sent)
      || !reading.current.following || !log.current) return;
    const duration = motionDuration(log.current, "surface");
    if (!duration) return;
    const easing = standardEasing(log.current);
    // An own message arrives once, as its sending row; its confirmation takes that row's place.
    const confirmed = previous.sending && !shownSending
      ? messages.find(message => message.seq > previous.seq && message.userId === selfUserId)?.seq : undefined;
    for (const row of log.current.querySelectorAll<HTMLElement>("[data-message-seq], .c3-message.is-sending")) {
      const seq = row.dataset.messageSeq === undefined ? undefined : Number(row.dataset.messageSeq);
      if (seq === undefined ? sent : seq > previous.seq && seq !== confirmed) {
        row.animate([{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "translateY(0)" }],
          { duration, easing });
      }
    }
  }, [messages, shownSending, selfUserId, conversationScope, hidden, loadingHistory, history?.atLatest]);
  const [edit, setEdit] = useState<{ message: ChannelMessage; draft: Draft; saving?: boolean; error?: string } | null>(null);
  useLayoutEffect(() => { setEdit(null); }, [conversationScope, bindingId, !!onEditMessage]);
  useEffect(() => {
    setEdit(current => current && messageRemoved(historyChanges, current.message.seq) ? null : current);
    setDeleteTarget(current => current && messageRemoved(historyChanges, current.message.seq) ? null : current);
  }, [historyChanges]);
  const draft = drafts[conversationScope] ?? emptyDraft;
  const editingMessage = edit !== null;
  const composerDraft = edit?.draft ?? draft;
  const editingDrafts = useRef(drafts);
  const editingScope = useRef(conversationScope);
  useLayoutEffect(() => { editingDrafts.current = drafts; editingScope.current = conversationScope; }, [drafts, conversationScope]);
  const quote = draft.reply;
  const projectedTarget = quote && messages.find(message => message.seq === quote.seq);
  const quoteUnavailable = !!quote && (authorized === false || messageRemoved(historyChanges, quote.seq)
    || !!projectedTarget && projectedTarget.id !== quote.messageId);
  const draftReply = authorized && !quoteUnavailable ? quote : undefined;
  const excerpt = projectedTarget && (projectedTarget.text || t("conversation.attachment"));
  useLayoutEffect(() => {
    if (!quote || !quoteUnavailable && (excerpt === undefined || excerpt === quote.text)) return;
    setDrafts(previous => {
      const value = previous[conversationScope];
      if (value?.reply !== quote) return previous;
      const reply = quoteUnavailable ? undefined : { ...quote, text: excerpt! };
      return { ...previous, [conversationScope]: { ...value, reply } };
    });
  }, [conversationScope, quote, quoteUnavailable, excerpt]);
  const text = composerDraft.text;
  const hasText = text.trim().length > 0;
  const belowMentionLimit = composerDraft.mentions.length < MESSAGE_MENTION_LIMIT;
  const query = selection && !edit?.saving && !composing.current && belowMentionLimit
    && !composerDraft.mentions.some(mention => selection.start > mention.start && selection.start <= mention.end)
    ? mentionQuery(composerDraft.text, selection.start, selection.end) : null;
  const queryText = query && !hidden ? query.query : null;
  const search = useMemo(() => ({ query: queryText ?? "" }), [queryText, queryProfiles, available, conversationScope, directoryVersion]);
  const mentionPage = useProfileDirectory(queryProfiles, queryText !== null && available ? search : null);
  const displayUsers = useMemo(() => messageUsers(users, profiles), [users, profiles]);
  useEffect(() => {
    setMentionIndex(0);
    void mentionPage.load();
  }, [search]);
  const candidates = useMemo(() => {
    if (queryText === null) return [];
    const localCandidates = matchingMentionUsers(users, queryText);
    const matchingIds = new Set([...localCandidates.map(user => user.id), ...mentionPage.ids]);
    // A member a manager hid is not offered again until they return; mentions already made still resolve.
    return matchingMentionUsers([...matchingIds].flatMap(id => {
      const user = displayProfile(displayUsers.get(id), profiles.get(id));
      return user && !user.unlisted ? [user] : [];
    }), queryText);
  }, [users, displayUsers, profiles, queryText, mentionPage.ids, lang]);
  useProfileAvatars(queryText !== null && available && mentionPage.settled
    ? candidates.map(user => user.id) : undefined, profiles, loadProfiles);
  const activeMention = Math.min(mentionIndex, candidates.length - 1);
  const textLength = Array.from(text).length;
  const textTooLong = textLength > MAX_MESSAGE_CODE_POINTS;
  const textErrorId = useId();
  const files = draft.files;
  const fileError = draftErrors[conversationScope];
  const setFileError = (error?: typeof fileError) => setDraftErrors(previous => ({ ...previous, [conversationScope]: error }));
  const preparation = preparations[conversationScope];
  const working = sending || !!preparation;
  const failedSend = failedByRoom[conversationScope];
  const sendBlocked = working || !!failedSend;
  function setFailedSend(result?: FailedSend) {
    setFailedByRoom(previous => {
      if (result) return { ...previous, [conversationScope]: result };
      if (!previous[conversationScope]) return previous;
      const next = { ...previous };
      delete next[conversationScope];
      return next;
    });
  }
  const updateDraft = useCallback((update: (previous: Draft) => Draft) => {
    setDrafts(previous => ({ ...previous, [conversationScope]: update(previous[conversationScope] ?? emptyDraft) }));
  }, [conversationScope]);
  const updateComposer = useCallback((update: (previous: Draft) => Draft) => {
    if (!editingMessage) updateDraft(update);
    else setEdit(current => current && !current.saving ? { ...current, draft: update(current.draft) } : current);
  }, [editingMessage, updateDraft]);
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
  function readVisible() {
    const node = log.current, doc = node?.ownerDocument;
    if (!hidden && !unreadLookup.current && !unreadLookupBusy && !jump?.id && roomId && available && !loadingHistory && history?.atLatest && node?.getClientRects().length
      && doc && isDocumentActive(doc) && !doc.querySelector("dialog:modal") && doc.defaultView?.getComputedStyle(node).visibility === "visible"
      && (!doc.fullscreenElement || doc.fullscreenElement.contains(node)) && node.scrollHeight - node.scrollTop - node.clientHeight < 4) {
      const seq = messages.at(-1)?.seq ?? history.emptyThrough;
      if (seq !== undefined) onRead?.(roomId, seq);
    }
  }
  useLayoutEffect(() => {
    const doc = surfaceDocument, view = doc?.defaultView;
    const frame = view?.requestAnimationFrame(readVisible);
    doc?.addEventListener("fullscreenchange", readVisible);
    doc?.addEventListener("visibilitychange", readVisible);
    doc?.addEventListener("close", readVisible, true);
    view?.addEventListener("piik-window-activity", readVisible);
    view?.addEventListener("focus", readVisible, true);
    return () => {
      if (frame !== undefined) view?.cancelAnimationFrame(frame);
      doc?.removeEventListener("fullscreenchange", readVisible);
      doc?.removeEventListener("visibilitychange", readVisible);
      doc?.removeEventListener("close", readVisible, true);
      view?.removeEventListener("piik-window-activity", readVisible);
      view?.removeEventListener("focus", readVisible, true);
    };
  }, [conversationScope, messages, hidden, available, loadingHistory, history?.atLatest, history?.emptyThrough, lastMessageSeq, unreadLookupBusy, jump?.id, surfaceDocument, onRead]);
  useLayoutEffect(() => {
    if (!jump || jump.scope !== conversationScope || jump.bindingId !== bindingId || hidden || loadingHistory) return;
    const target = log.current?.querySelector<HTMLElement>(`[data-message-seq="${jump.seq}"]`);
    if (target && (!jump.id || target.dataset.messageId === jump.id)) {
      target.scrollIntoView({ block: "center" }); target.focus({ preventScroll: true });
      target.animate([{ backgroundColor: "color-mix(in srgb, var(--action) 18%, transparent)" }, { backgroundColor: getComputedStyle(target).backgroundColor }], { duration: motionDuration(target, "emphasis"), easing: "ease-out" });
      reading.current.position = log.current!.scrollTop;
      setFollowing(false);
      setJump(null);
    }
  }, [jump, conversationScope, bindingId, hidden, loadingHistory, messages, setFollowing]);
  useLayoutEffect(() => { setSelection(null); composing.current = false; }, [conversationScope]);
  useLayoutEffect(() => { setJump(null); jumpRequest.current = null; }, [conversationScope, bindingId]);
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
    const request = { scope: conversationScope, bindingId, seq };
    jumpRequest.current = request; setJump(request);
    await readHistory("reply", async () => {
      try {
        if (onMessage) await onMessage(roomId, seq);
        else if (!committedMessages.current.some(message => message.seq === seq)) throw new Error("message_unavailable");
      } catch (error) {
        if (jumpRequest.current !== request) return;
        setJump(null);
        throw error;
      }
    });
  }, [cancelUnreadLookup, conversationScope, bindingId, onMessage, roomId, setFollowing, readHistory]);
  async function jumpToUnread() {
    const target = messages.find(message => message.id === unreadMessage);
    if (target) { await showMessage(target.seq); return; }
    if (!findUnreadMessage || after === undefined || hidden || !available) return;
    cancelUnreadLookup();
    setJump(null); jumpRequest.current = null; clearReadError("reply");
    const controller = unreadLookup.current = new AbortController();
    setUnreadLookupBusy(true);
    try {
      const message = await findUnreadMessage(roomId, after, controller.signal);
      if (controller.signal.aborted) return;
      setUnreadLookupResult({ through: lastSeq, target: message?.id });
      if (message) {
        readingAnchor.current = null; setFollowing(false);
        setJump({ scope: conversationScope, bindingId, seq: message.seq, id: message.id });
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
  }, [conversationScope, hidden, available, unreadBoundary, findUnreadMessage, surfaceDocument]);
  useLayoutEffect(() => setUnreadLookupResult(null), [unreadBoundary]);
  useEffect(() => {
    setLimits(undefined);
    if (!hasRoom) return;
    const request = new AbortController();
    if (attachmentsAvailable) {
      void attachments.limits(request.signal).catch(() => null)
        .then(value => { if (!request.signal.aborted) setLimits(value); });
    }
    return () => request.abort();
  }, [attachments, attachmentsAvailable, hasRoom, limitsRetry]);
  useLayoutEffect(() => {
    const request = identityLifetime.current = new AbortController();
    setFailedByRoom({});
    return () => request.abort();
  }, [domainId, selfUserId]);
  useLayoutEffect(() => {
    readingAnchor.current = null;
    reading.current.position = 0;
    setFollowing(true);
  }, [conversationScope, setFollowing]);
  useLayoutEffect(() => { if (history?.atLatest) setFollowing(true); }, [history?.atLatest, setFollowing]);
  useLayoutEffect(() => {
    if (loadingHistory && !hidden && !jump && !unreadLookup.current && !reading.current.following && !readingAnchor.current && log.current)
      rememberReadingAnchor(log.current);
    const anchor = readingAnchor.current;
    if (anchor && loadingHistory) return;
    if (anchor?.scope === conversationScope && log.current) {
      const node = log.current;
      const message = [...node.querySelectorAll<HTMLElement>("[data-message-id]")]
        .find(element => element.dataset.messageId === anchor.message);
      if (message) node.scrollTop += message.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset;
      reading.current.position = node.scrollTop;
      readingAnchor.current = null;
      return;
    }
    const node = log.current;
    if (hidden || !node) return;
    const restore = () => {
      const saved = reading.current;
      node.scrollTop = saved.following ? node.scrollHeight : saved.position;
    };
    const view = node.ownerDocument.defaultView;
    const frame = view?.requestAnimationFrame(restore);
    return () => { if (frame !== undefined) view?.cancelAnimationFrame(frame); };
  }, [conversationScope, messages.length, hidden, loadingHistory, history?.atLatest, floating, surfaceDocument]);
  useLayoutEffect(() => {
    const node = log.current;
    if (hidden || !node) return;
    const view = node.ownerDocument.defaultView;
    if (!view) return;
    const observer = new view.ResizeObserver(() => {
      if (reading.current.following) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    if (content.current) observer.observe(content.current);
    return () => { observer.disconnect(); };
  }, [conversationScope, hidden, floating, surfaceDocument]);
  function addFiles(incoming: File[]) {
    if (!incoming.length) return;
    if (edit || !attachmentsAvailable || !limits || !canSend) {
      setFileError(!attachmentsAvailable || limits === null ? "conversation.filesUnavailable" : "conversation.filesNotAdded");
      return;
    }
    const oversized: string[] = [], longNames: string[] = [], selected: DraftFile[] = [];
    for (const file of incoming) {
      const issue = draftAttachmentIssue(file, limits.maxFileBytes);
      if (issue === "size") oversized.push(file.name);
      else if (issue === "name") longNames.push(file.name);
      else selected.push({ id: crypto.randomUUID(), file });
    }
    setFileError(oversized.length || longNames.length ? { oversized, longNames, maxFileBytes: limits.maxFileBytes } : undefined);
    if (selected.length) updateDraft(value => ({ ...value, files: [...value.files, ...selected] }));
  }
  const beginEdit = useCallback((message: ChannelMessage) => {
    if (composing.current) return;
    setEdit(current => current?.saving ? current : { message, draft: { ...emptyDraft, text: message.text, mentions: message.mentions ?? [] } });
    setSelection(null);
    input.current?.focus({ preventScroll: true });
  }, []);
  function cancelReply() {
    updateDraft(value => ({ ...value, reply: undefined }));
    input.current?.focus({ preventScroll: true });
  }
  function cancelEdit() {
    if (!edit || edit.saving) return;
    setEdit(null);
    setSelection(null);
    input.current?.focus({ preventScroll: true });
  }
  async function saveEdit() {
    if (!edit || edit.saving || !onEditMessage || !available || textTooLong || (!hasText && !edit.message.attachments.length) || composing.current) return;
    input.current?.focus({ preventScroll: true });
    const saving = { ...edit, saving: true, error: undefined };
    setEdit(saving);
    setSelection(null);
    try {
      await onEditMessage(roomId, edit.message, edit.draft.text, edit.draft.mentions);
      setEdit(current => current === saving ? null : current);
    } catch (error) {
      const code = settingsActionFailure(error) ?? "operation_failed";
      setEdit(current => current === saving ? { ...saving, saving: false, error: code } : current);
    }
  }
  function send(event: FormEvent) {
    event.preventDefault();
    if (edit) { void saveEdit(); return; }
    if ((!hasText && !files.length) || textTooLong || !canSend || sendBlocked || composing.current) return;
    input.current?.focus({ preventScroll: true });
    updateDraft(() => emptyDraft);
    setSelection(null);
    setFileError();
    void submitDraft(draftReply ? draft : { ...draft, reply: undefined });
  }
  async function submitDraft(submitted: Draft) {
    cancelUnreadLookup();
    setFollowing(true);
    setFailedSend(undefined);
    const request = identityLifetime.current!;
    const controller = submitted.files.length ? new AbortController() : undefined;
    const cancel = () => controller?.abort();
    const progress = (percent: number | null) => setPreparations(previous => {
      if (percent !== null) return request.signal.aborted ? previous : { ...previous, [conversationScope]: { percent, cancel } };
      if (previous[conversationScope]?.cancel !== cancel) return previous;
      const next = { ...previous };
      delete next[conversationScope];
      return next;
    });
    if (controller) progress(0);
    try {
      const { text, mentions, files, reply } = submitted;
      await onSend(roomId, text, files, request.signal, { mentions, ...(reply && { reply: {
        seq: reply.seq, messageId: reply.messageId, notify: reply.notify,
      } }) }, controller && { signal: controller.signal, progress });
    } catch (error) {
      if (request.signal.aborted) return;
      if (controller?.signal.aborted && error instanceof DOMException && error.name === "AbortError") {
        const editing = editingDrafts.current[conversationScope] ?? emptyDraft;
        if (!(editingScope.current === conversationScope && composing.current) && !editing.text && !editing.reply && !editing.files.length) {
          updateDraft(() => submitted);
        } else {
          setFailedSend({ bindingId, draft: submitted, message: "conversation.preparationCancelled" });
        }
      } else if (submitted.reply && error instanceof Error && error.message === "message_unavailable") {
        onDiscardSend?.(roomId, bindingId);
        setFailedSend({ bindingId, draft: { ...submitted, reply: undefined }, message: "conversation.replyTargetGone" });
      } else {
        const code = settingsActionFailure(error);
        const message = error instanceof BrowserUpdateRequired ? "channel.error.browserUpdateRequired"
          : code === "control_frame_too_large" ? "conversation.messageTooLarge" : "conversation.sendFailed";
        setFailedSend({ bindingId, draft: submitted, message, code: message === "conversation.sendFailed" ? code : null });
      }
    } finally {
      if (controller) progress(null);
    }
  }
  function removeFile(entry: DraftFile) {
    setFileError();
    updateDraft(value => ({ ...value, files: value.files.filter(file => file.id !== entry.id) }));
  }
  const canMention = available && belowMentionLimit;
  const fileLimitsFailed = attachmentsAvailable && limits === null;
  const replyToMessage = useCallback((reply: NonNullable<Draft["reply"]>) => {
    cancelUnreadLookup();
    updateDraft(value => ({ ...value, reply }));
    input.current?.focus();
  }, [cancelUnreadLookup, updateDraft]);
  function closeDeleteDialog() {
    setDeleteTarget(null);
    const trigger = deleteTarget?.trigger;
    trigger?.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (trigger.isConnected) {
        trigger.parentElement?.closest<HTMLElement>("article")?.focus({ preventScroll: true });
        trigger.focus({ preventScroll: true });
      } else log.current?.focus({ preventScroll: true });
    });
  }
  return <section id="c3-chat" className="c3-conversation" hidden={hidden} aria-label={t("conversation.roomChat")}
    onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDrop={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      addFiles([...event.dataTransfer.files]);
    }}>
    <div className="c3-chat-history-layout">
    <div className="c3-chat-heading">{onBack ? <BackButton onClick={onBack} /> : <><Glyph name="chat" size={18} /><strong>{t("conversation.chat")}</strong></>}
      {onBack && <span>{roomName}</span>}</div>
    {(unreadLookupBusy || (unreadMessage ? offscreenUnread === unreadMessage : canSeekUnread)) &&
      <div className="c3-history-more"><ChannelAction icon="chat" quiet busy={unreadLookupBusy || loadingHistory} disabled={!available}
        label={t("conversation.jumpToNew")} onClick={() => { void jumpToUnread(); }} /></div>}
    <ChannelSettingsError error={unreadLookupError} />
    <div className="c3-message-log" ref={log} tabIndex={-1} role="log" aria-label={t("conversation.messages")}
      onScroll={event => {
        const node = event.currentTarget;
        // Content growth can emit scroll without the reader moving upward.
        setFollowing((reading.current.following && node.scrollTop >= reading.current.position)
          || node.scrollHeight - node.scrollTop - node.clientHeight < 60);
        reading.current.position = node.scrollTop;
        readVisible();
      }}>
      <div className="c3-message-content" ref={content}>
        {!roomId ? <ChannelRoomStart entry={entry ?? { kind: "entry" }} />
          : available && history && !loadingHistory && !history.hasMore && !shownSending && messages.length === 0 &&
          <p className="c3-chat-empty">{canSend ? <ChatGreeting key={conversationScope} /> : t("channel.roomStart.noMessagesYet")}</p>}
        {history?.hasMore && <div className="c3-history-more"><ChannelAction icon="arrowUp" quiet label={t("conversation.earlier")}
          busy={loadingHistory} disabled={!available} onClick={() => {
            cancelUnreadLookup();
            if (log.current) rememberReadingAnchor(log.current);
            const anchor = readingAnchor.current;
            setFollowing(false);
            void readHistory("earlier", () => onHistory(roomId).catch(error => {
              if (readingAnchor.current === anchor) readingAnchor.current = null;
              throw error;
            }));
          }} />
          <ChannelSettingsError error={readErrors.get("earlier")?.code ?? null} />
        </div>}
        {roomId && loadingHistory && !messages.length && <div className="c3-conversation-loading" role="status">
          <Glyph name="loader" className="lr-spin" size={18} /><span>{t("conversation.loading")}</span>
        </div>}
        <MessageHistory roomId={roomId} messages={messages} sending={shownSending} displayUsers={displayUsers} profiles={profiles} selfUserId={selfUserId}
          today={today} timeZone={timeZone} unreadMessage={unreadMessage} attachments={attachments} available={available}
          interaction={interaction} effectsEnabled={!hidden && !loadingHistory} canMention={canMention}
          canModerate={canModerate} pending={pending} onReply={edit ? undefined : replyToMessage} onMention={selectMention}
          onMessage={loadingHistory ? undefined : showMessage} onEdit={onEditMessage && !edit ? beginEdit : undefined} onDelete={onDeleteMessage ? setDeleteTarget : undefined}
          onOpenMember={onOpenMember} />
      </div>
    </div>
    {!hidden && deleteTarget && onDeleteMessage && <ChannelConfirmDialog key={conversationScope}
      title={t("conversation.deleteMessage")} question={t("conversation.confirmDeleteMessage")}
      icon="trash" label={t("conversation.deleteMessage")} danger
      disabled={!available || !canModerate && deleteTarget.message.userId !== selfUserId}
      onClose={closeDeleteDialog} onConfirm={() => onDeleteMessage(roomId, deleteTarget.message.seq, deleteTarget.message.id)} />}
    <ChannelSettingsError error={jumpError === "message_unavailable"
      ? { code: jumpError, message: "conversation.originalUnavailable", diagnosis: null, connectionHelp: false }
      : jumpError ?? null} />
    {roomId && (history ? !history.atLatest || !followingLatest : !loadingHistory || messages.length > 0) && <div className="c3-history-more" ref={latestAction}><ChannelAction icon={history ? "arrowDown" : "refresh"} quiet
      label={history ? t("conversation.latest") : t("conversation.load")} busy={loadingHistory} disabled={!history?.atLatest && !available} onClick={() => {
        cancelUnreadLookup();
        readingAnchor.current = null;
        const node = log.current;
        if (node && latestAction.current?.contains(node.ownerDocument.activeElement)) node.focus({ preventScroll: true });
        if (!history?.atLatest) {
          void readHistory("latest", () => onLatest(roomId));
        } else if (node) {
          clearReadError("latest");
          node.scrollTop = node.scrollHeight;
          reading.current.position = node.scrollTop;
          setFollowing(true);
        }
      }} /></div>}
    <ChannelSettingsError error={readErrors.get("latest")?.code ?? null} />
    </div>
    <div className="c3-chat-compose-layout">
    {!edit && files.length > 0 && <div className="c3-draft-files">{files.map(entry => <div key={entry.id}>
      <Glyph name="fileUp" size={16} />
      <Tooltip overflow={{ text: entry.file.name, selector: ".c3-draft-file-name" }}>
        <span className="c3-draft-file-name">{entry.file.name}</span>
      </Tooltip>
      <small>{fileSize(entry.file.size)}</small>
      <ChannelAction icon="x" iconOnly quiet label={t("conversation.removeFile")} textTooltip
        accessibleLabel={joinItems(lang, [t("conversation.removeFile"), entry.file.name])}
        onClick={() => removeFile(entry)} />
    </div>)}</div>}
    {preparation && <div className="c3-file-preparation">
      <div className="c3-attachment-progress">
        <label htmlFor={preparationProgressId}>{t("conversation.preparingAttachments")}{" "}
          <span aria-hidden="true">{percentFormat.format(preparation.percent / 100)}</span>
        </label>
        <progress id={preparationProgressId} value={preparation.percent} max={100} />
      </div>
      <ChannelAction icon="x" quiet label={t("conversation.cancelAttachmentPreparation")} onClick={preparation.cancel} />
    </div>}
    {failedSend && <div>
      <p className="c3-file-error" role="alert">{failedSend.code
        ? channelErrorPresentation(failedSend.code, t, failedSend.message).message : t(failedSend.message)}</p>
      <div className="c3-file-retry">
        <span className="c3-failed-summary">{failedSend.draft.text.trim() || failedSend.draft.files[0]?.file.name}</span>
        <ChannelAction icon="refresh" quiet label={t("conversation.retryPrevious")} disabled={!canSend || working}
          onClick={() => { if (!composing.current) void submitDraft(failedSend.draft); }} />
        <ChannelAction icon="x" quiet label={t("conversation.discardRetry")} disabled={working} onClick={() => {
          onDiscardSend?.(roomId, failedSend.bindingId);
          setFailedSend(undefined);
        }} />
      </div>
    </div>}
    {typeof fileError === "string" && !fileLimitsFailed && <p className="c3-file-error" role="alert">{t(fileError)}</p>}
    {fileError && typeof fileError !== "string" && <>
      {fileError.oversized.length > 0 && <AttachmentLimitFeedback names={joinItems(lang, fileError.oversized)}
        reason={t("conversation.attachmentSizeLimit", { limit: fileSize(fileError.maxFileBytes) })} />}
      {fileError.longNames.length > 0 && <AttachmentLimitFeedback names={joinItems(lang, fileError.longNames)}
        reason={t("conversation.attachmentNameLimit", { limit: String(MAX_ATTACHMENT_NAME_CODE_POINTS) })} />}
    </>}
    {textTooLong && <p id={textErrorId} className="c3-file-error" role="alert">{t("conversation.textTooLong", { max: String(MAX_MESSAGE_CODE_POINTS), count: String(textLength) })}</p>}
    {hasRoom && fileLimitsFailed && <div className="c3-file-retry">
      <div role="alert">
        <div>{t("conversation.filesUnavailable")}</div>
      </div>
      <ChannelAction icon="refresh" quiet label={t("common.retry")} onClick={() => setLimitsRetry(value => value + 1)} /></div>}
    {roomId && <form ref={composer} className="c3-composer" onSubmit={event => { void send(event); }}>
      {edit && <div className="c3-compose-reply">
        <span><strong>{t("conversation.editingMessage")}</strong></span>
        <ChannelAction icon="x" quiet iconOnly textTooltip label={t("common.cancel")} disabled={edit.saving} onClick={cancelEdit} />
      </div>}
      {edit?.error && <p className="c3-file-error" role="alert">{channelErrorPresentation(edit.error, t, "conversation.editFailed").message}</p>}
      {!edit && draftReply && <div className="c3-compose-reply"><span><strong>{t("conversation.replyingTo", { name: draftReply.name })}</strong><small>{draftReply.text}</small></span>
        <Tooltip text={draftReply.notify ? t("conversation.replyNotifyOn")
          : t("conversation.replyNotifyOff")}>
          <button type="button" className={`lr-btn is-compact is-quiet c3-reply-notify${draftReply.notify ? " is-on" : ""}`} aria-pressed={draftReply.notify}
            aria-label={t("conversation.replyNotify")} onClick={() => updateDraft(value => ({ ...value, reply: value.reply && { ...value.reply, notify: !value.reply.notify } }))}>
            <span aria-hidden="true" className="c3-reply-notify-mark">@</span><span className="lr-cap">{t("conversation.replyNotify.short")}</span></button>
        </Tooltip>
        <ChannelAction icon="x" quiet iconOnly textTooltip label={t("conversation.cancelReply")} onClick={cancelReply} />
      </div>}
      {query && <ChannelMentionSuggestions id={mentionId} anchor={composer} users={candidates} activeIndex={activeMention} onActiveIndex={setMentionIndex} onSelect={user => selectMention(user, query)}
        loading={mentionPage.loading || !mentionPage.settled} error={mentionPage.failed} hasMore={!!mentionPage.next} onMore={() => {
          if (mentionPage.failed && mentionPage.next === undefined) setMentionIndex(0);
          void mentionPage.load();
        }} />}
      <div className="c3-compose-input">
      {!edit && attachmentsAvailable && <><input key={conversationScope} ref={chooser} type="file" multiple hidden onChange={event => { addFiles([...event.currentTarget.files ?? []]); event.currentTarget.value = ""; }} />
        <ChannelAction icon="plus" label={t("conversation.addFiles")} iconOnly quiet textTooltip
          disabled={!canSend || !limits} onClick={() => chooser.current?.click()} /></>}
      <textarea ref={input} rows={1} enterKeyHint="enter" aria-label={t(edit ? "conversation.editingMessage" : "conversation.message")} value={composerDraft.text} readOnly={edit?.saving}
        aria-autocomplete="list" aria-controls={query ? mentionId : undefined}
        aria-activedescendant={query && candidates[activeMention] ? `${mentionId}-${candidates[activeMention].id}` : undefined}
        aria-invalid={textTooLong || undefined} aria-describedby={textTooLong ? textErrorId : undefined}
        placeholder={t("conversation.placeholder")} disabled={!roomId}
        onPaste={event => {
          if (!event.clipboardData.files.length) return;
          addFiles([...event.clipboardData.files]);
          if (!event.clipboardData.types.includes("text/plain")) event.preventDefault();
        }}
        onChange={event => { const next = event.target.value; updateComposer(previous => ({ ...previous, text: next, mentions: editMentions(previous.text, next, previous.mentions) })); setMentionIndex(0); setSelection({ start: event.target.selectionStart, end: event.target.selectionEnd }); }}
        onSelect={event => { if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) setSelection({ start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }); }}
        onBlur={() => {
          composing.current = false;
          setSelection(null);
        }}
        onCompositionStart={() => { composing.current = true; setSelection(null); }}
        onCompositionEnd={event => {
          // Closing the detached window can finish composition after blur.
          if (!composing.current) return;
          composing.current = false;
          setSelection({ start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd });
        }}
        onKeyDown={event => {
          if (event.defaultPrevented || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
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
      : <ChannelAction icon="send" label={failedSend ? t("conversation.retryPrevious") : t("conversation.send")} type="submit" primary iconOnly
        disabled={sendBlocked || !canSend || textTooLong || (!hasText && !files.length)} busy={working} textTooltip />}
      </div>
    </form>}
    </div>
  </section>;
}

function AttachmentLimitFeedback({ reason, names }: { reason: string; names: string }) {
  return <div className="c3-file-error c3-file-limit-error">
    <span role="alert">{reason}</span>
    <Tooltip overflow={{ text: names, selector: ".c3-draft-file-name" }}>
      <span className="c3-draft-file-name">{names}</span>
    </Tooltip>
  </div>;
}

const sendingRowId = "sending";

const MessageHistory = memo(function MessageHistory({ roomId, messages, sending, displayUsers, profiles, selfUserId,
  today, timeZone, unreadMessage, attachments, available, interaction, effectsEnabled, canMention,
  canModerate, pending, onReply, onMention, onMessage, onEdit, onDelete, onOpenMember }: {
  roomId: string; messages: ChannelMessage[]; sending?: SendingMessage; displayUsers: ReadonlyMap<string, ChannelUserSummary>; profiles: ReadonlyMap<string, ChannelUser>;
  selfUserId?: string | null; today: Date; timeZone: string; unreadMessage?: string;
  attachments: ChannelAttachments; available: boolean; interaction: RoomInteractionSession | null;
  effectsEnabled: boolean; canMention: boolean; canModerate?: boolean; pending?: ReadonlySet<string>;
  onReply?(reply: NonNullable<Draft["reply"]>): void;
  onMention(user: Pick<ChannelUser, "id" | "name">): void;
  onMessage?(seq: number): void;
  onEdit?(message: ChannelMessage): void;
  onDelete?(target: { message: ChannelMessage; trigger: HTMLElement }): void;
  onOpenMember?(id: string, trigger: HTMLElement, anchor?: HTMLElement): void;
}) {
  const { lang } = useCopy();
  const formats = useMemo(() => messageDateFormats(lang, timeZone), [lang, timeZone]);
  // The sending row is laid out as the confirmed message that will take its place: same grouping, same quoted original.
  const rows = useMemo(() => {
    if (!sending || !selfUserId) return messages;
    const reply = sending.reply, quoted = reply && messages.find(message => message.seq === reply.seq && message.id === reply.messageId);
    return [...messages, { id: sendingRowId, seq: 0, userId: selfUserId, text: sending.text, mentions: sending.mentions, time: sending.submittedAt, attachments: [],
      ...(reply && quoted && { reply: { seq: quoted.seq, userId: quoted.userId, archivedAuthorName: quoted.archivedAuthorName, text: quoted.text, notify: reply.notify } }) }];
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
    const sent = message.id === sendingRowId ? sending : undefined;
    // Only rendered mention marks need the live user directory.
    // A sending row keeps the confirmed row's actions, unavailable, so its confirmation does not reflow the last line.
    return <MessageRow key={message.id} roomId={roomId} message={message} sending={sent} grouped={grouped} name={name} authorMessageId={authorMessageId}
      avatar={author ? profileAvatar(author, profiles.get(author.id)) ?? undefined : undefined}
      mentionUsers={live && message.mentions?.length ? displayUsers : undefined} replyName={replyName} selfUserId={selfUserId} unread={newMessages} onMessage={onMessage}
      onReply={onReply}
      onEdit={message.userId === selfUserId ? onEdit : undefined}
      onDelete={canModerate || message.userId === selfUserId ? onDelete : undefined}
      deleting={pending?.has(`delete-message:${roomId}:${message.id}`)}
      mentionName={sent ? undefined : mentionName} onMention={onMention}
      authorKnown={!!author} onOpenMember={sent ? undefined : onOpenMember}
      newDay={newDay} formats={formats} today={today}
      attachments={attachments} available={available && !sent} interaction={interaction} effectsEnabled={effectsEnabled} />;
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
  onMention(user: Pick<ChannelUser, "id" | "name">): void;
  onEdit?(message: ChannelMessage): void;
  onDelete?(target: { message: ChannelMessage; trigger: HTMLElement }): void;
  deleting?: boolean;
  /** The author is a person the channel knows now: an archived name, or a profile still on its way, has no card to show. */
  authorKnown: boolean;
  /** Given for a confirmed row: opens the card of its author or of a person it mentions. */
  onOpenMember?(id: string, trigger: HTMLElement, anchor?: HTMLElement): void;
}) {
  const { t } = useCopy();
  const mentioned = message.mentions?.some(mention => mention.userId === selfUserId)
    || (message.reply?.notify && "userId" in message.reply && message.reply.userId === selfUserId);
  const row = useRef<HTMLElement>(null);
  // A press held for the platform's text selection, or a tap that clears a selection, is not a tap on the message.
  const held = useRef(false);
  function showActions(element: HTMLElement) {
    const panel = element.querySelector<HTMLElement>(".c3-content-actions");
    panel?.showPopover({ source: element });
    panel?.focus({ preventScroll: true });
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
  const openMember = !grouped && authorKnown && onOpenMember ? (anchor?: HTMLElement) => onOpenMember(message.userId, author.current!, anchor) : undefined;
  const pawn = <PawnSvg portrait color={participantColor(message.userId)} identity={message.userId} avatar={avatar} />;
  return <>
    {newDay && <div className="c3-message-date"><time dateTime={iso}>{formats.divider(date)}</time></div>}
    {unread && <div className="c3-message-date c3-unread-divider">{t("conversation.newMessages")}</div>}
    <article ref={row} tabIndex={sending ? undefined : 0}
      onPointerDown={event => { held.current = !(event.currentTarget.ownerDocument.getSelection()?.isCollapsed ?? true); }}
      onPointerCancel={() => { held.current = true; }}
      onContextMenu={() => { held.current = true; }}
      onClick={event => {
        const tap = "pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch";
        if (sending || !(tap || usesTouchInput(event.currentTarget)) || held.current || event.defaultPrevented) return;
        if (!event.currentTarget.contains(event.target as Node)) return;
        if ((event.target as Element).closest("button, a, img, video, audio, input, textarea, select, .c3-attachment, .c3-content-actions")) return;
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
    {sending ? sending.attachments.map(file => <div key={file.id} className="c3-attachment"><div className="c3-attachment-file">
      <Glyph name="fileDown" size={21} /><div><strong>{file.name}</strong><small>{fileSize(file.size)}</small></div></div></div>)
      : message.attachments.map(file => <ChannelAttachment key={file.id} roomId={roomId} messageSeq={message.seq} file={file} client={attachments}
        inlineImage={message.inlineImages?.[file.id]} />)}
    {message.editedAt !== undefined && <time className="c3-message-edited" dateTime={new Date(message.editedAt).toISOString()}
      title={formats.tooltip(new Date(message.editedAt))}>{t("conversation.edited")}</time>}
    <ChannelContentReactions reactions={message.reactions} session={sending ? null : interaction} target={{ messageSeq: message.seq, messageId: message.id }} disabled={!available}
      row={row} effectAnchor={effectAnchor} effectsEnabled={effectsEnabled} actions={(sheet, close) => <>
      <Tooltip disabled={sheet} text={mentionLabel}><button type="button" className="lr-btn is-compact is-quiet c3-mention-author" aria-label={mentionLabel}
        disabled={mentionName === undefined} onClick={() => {
          close();
          if (mentionName !== undefined) onMention({ id: message.userId, name: mentionName });
        }}>@{sheet && <span className="lr-cap">{mentionLabel}</span>}</button></Tooltip>
      <ChannelAction icon="reply" iconOnly={!sheet} quiet textTooltip={!sheet}
      label={!available ? t("conversation.replyUnavailable") : t("conversation.reply")}
      disabled={!available || !onReply} onClick={() => {
        close();
        onReply?.({ seq: message.seq, messageId: message.id, notify: true, name, text: message.text || t("conversation.attachment") });
      }} />
      {onEdit && <ChannelAction icon="pencil" iconOnly={!sheet} quiet textTooltip={!sheet} label={t(available ? "conversation.editMessage" : "conversation.editUnavailable")}
        disabled={!available} onClick={() => { close(); onEdit(message); }} />}
      {onDelete && <ChannelAction icon="trash" iconOnly={!sheet} quiet danger textTooltip={!sheet} label={t(available ? "conversation.deleteMessage" : "conversation.deleteUnavailable")}
        disabled={!available} busy={deleting} hasPopup="dialog" onClick={event => {
          if (!event) return;
          const trigger = close() && row.current ? row.current : event.currentTarget;
          trigger.focus({ preventScroll: true });
          onDelete({ message, trigger });
        }} />}</>} />
    </div></div>
    </article>
  </>;
});
