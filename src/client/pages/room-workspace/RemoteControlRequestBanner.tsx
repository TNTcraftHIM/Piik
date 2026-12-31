import { useEffect, useRef } from "react";
import { Btn } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import type { ChannelRoom } from "../../channel/protocol";
import type { ChannelController } from "../../channel/types";
import { shareTitleKey, type shareTitles } from "../../channel/presentation";
import { Glyph } from "../../ui/icons";
import { tParts, useCopy, type CopyKey, type CopyPart } from "../../ui/copy";
import type { RemoteDecisions } from "./use-remote-decisions";

const OPENING_MARK = /[\p{Ps}\p{Pi}]$/u;
const CLOSING_MARK = /^[\p{Pe}\p{Pf}]/u;

/**
 * Moves the quote marks around each name into the name's part. A clipped name is an atomic inline, and CSS allows a
 * line break on either side of one even beside a quote mark, so 「 could end a line apart from its name.
 */
function quotedParts(parts: CopyPart[]) {
  return parts.map((part, index) => {
    const before = parts[index - 1], after = parts[index + 1];
    if (part.kind === "var") {
      const open = before?.kind === "text" && OPENING_MARK.test(before.text) ? before.text.slice(-1) : "";
      const close = after?.kind === "text" && CLOSING_MARK.test(after.text) ? after.text[0] : "";
      return { ...part, open, close };
    }
    const start = before?.kind === "var" && CLOSING_MARK.test(part.text) ? 1 : 0;
    const end = after?.kind === "var" && OPENING_MARK.test(part.text) ? -1 : undefined;
    return { ...part, text: part.text.slice(start, end) };
  });
}

/** Everyone waiting to control this computer, in one card. A new request goes to the end, so no answer changes under the pointer. */
export function RemoteControlRequestBanner({ channel, room, overview, connected, titles, nameOfRoom, nameOfUser, remoteDecisions }: {
  channel: ChannelController;
  room: ChannelRoom | undefined;
  overview: boolean;
  connected: boolean;
  titles: ReturnType<typeof shareTitles>;
  nameOfRoom(id: string): string;
  nameOfUser(id: string): string;
  remoteDecisions: RemoteDecisions;
}) {
  const { t, lang } = useCopy();
  const card = useRef<HTMLDivElement>(null);
  const arrivals = useRef<string[]>([]);

  const requests = Array.from(channel.remoteControls).flatMap(([publicationId, remote]) => {
    const publication = channel.state?.publications.find(item => item.kind === "screen" && item.id === publicationId);
    const sameRoom = !overview && Boolean(publication && room && publication.roomId === room.id);
    const share = titles.get(shareTitleKey("screen", publicationId))?.text ?? publication?.title ?? undefined;
    const roomName = publication ? nameOfRoom(publication.roomId) : undefined;
    return remote.requests.filter(request => request.state === "pending").map(({ id, peerId }) => {
      const name = nameOfUser(channel.state?.sessions.find(session => session.id === peerId)?.userId ?? peerId);
      const [title, vars]: [CopyKey, Record<string, string>] = !sameRoom && roomName && share
        ? ["remote.requestTitleRoomShare", { name, room: roomName, share }]
        : (channel.ownedScreens.size > 1 || !sameRoom) && share
          ? ["remote.requestTitleShare", { name, share }]
          : ["remote.requestTitle", { name }];
      return { key: `${publicationId}:${id}`, publicationId, id, title, vars };
    });
  });
  const waiting = new Set(requests.map(request => request.key));
  arrivals.current = [...new Set([...arrivals.current.filter(key => waiting.has(key)), ...waiting])];
  requests.sort((a, b) => arrivals.current.indexOf(a.key) - arrivals.current.indexOf(b.key));

  // The App's system notification names the request it was opened for.
  useEffect(() => {
    const show = (event: Event) => {
      const wanted = (event as CustomEvent<string>).detail;
      Array.from(card.current?.querySelectorAll<HTMLElement>("[data-control-request]") ?? [])
        .find(row => row.getAttribute("data-control-request") === wanted)?.focus();
    };
    window.addEventListener("piik-control-notice", show);
    return () => window.removeEventListener("piik-control-notice", show);
  }, []);

  const answer = async (request: typeof requests[number], allow: boolean) => {
    const pane = card.current?.closest<HTMLElement>("[data-stage-pane], #c3-companion");
    if (!await remoteDecisions.decide(request.publicationId, request.id, allow)) return;
    // The answered row leaves with its button: the keyboard stays in the card, or in the pane once the card is gone.
    const page = pane?.ownerDocument, active = page?.activeElement ?? null;
    if (active !== page?.body && !card.current?.contains(active)) return;
    (arrivals.current.some(key => key !== request.key) ? card.current : pane)?.focus({ preventScroll: true });
  };

  if (requests.length === 0) return null;
  return <div ref={card} className="lr-notice is-bar c3-remote-banner" role="group" tabIndex={-1} aria-label={t("remote.requests")}>
    {requests.map((request, index) => {
      const pending = remoteDecisions.isPending(request.publicationId, request.id);
      const answering = remoteDecisions.answering(request.publicationId, request.id);
      const error = remoteDecisions.errorFor(request.publicationId, request.id);
      return <div key={request.key} className="c3-remote-banner-row" data-control-request={request.key} tabIndex={-1}>
        <Glyph name="mouse" size={16} />
        <div className="lr-notice-message">
          <Tooltip overflow={{ text: t(request.title, request.vars), selector: "strong, .c3-remote-notice-part" }}>
            <strong className="c3-remote-notice-title">
              {quotedParts(tParts(lang, request.title, request.vars)).map((part, at) => (
                part.kind === "var"
                  ? <span key={`${part.name}:${at}`} className="c3-remote-notice-quoted">
                    {part.open}<span className="c3-remote-notice-part">{part.value}</span>{part.close}
                  </span>
                  : part.text && <span key={`text:${at}`}>{part.text}</span>
              ))}
            </strong>
          </Tooltip>
          {index === 0 && <p className="c3-remote-notice-consent">{t("remote.consent")}</p>}
        </div>
        <span className="lr-notice-actions">
          <Btn movesAway icon="x" title="remote.decline" cap="remote.decline" size="dense"
            disabled={pending || !connected} busy={answering === false} onClick={() => { void answer(request, false); }} />
          <Btn movesAway icon="check" title="remote.allow" cap="remote.allow" size="dense"
            disabled={pending || !connected} busy={answering === true} onClick={() => { void answer(request, true); }} />
        </span>
        {error && <p className="c3-settings-error" role="alert">{t(error)}</p>}
      </div>;
    })}
  </div>;
}
