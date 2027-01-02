import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ACCESS_RETRY_MS, MAX_ROOM_PASSWORD_UNITS } from "../../../shared/core-limits";
import { channelErrorCopy } from "../../ui/error-presentation";
import { LoadingStatus } from "../../components/living/WaitingStatus";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { recordedLayers, releaseLayerEntry } from "../../ui/layer-history";
import { clientNavigationURL, clientRuntimePort } from "../../lib/app-launch";
import { normalizeRoomInviteCode } from "../room-invite-code";
import { parseRoomLink } from "../navigation";
import type { ChannelRoom } from "../protocol";
import type { ChannelController } from "../types";
import { ChannelAction } from "./ChannelAction";
import { ChannelConfirmDialog, ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { useCountdown } from "../../ui/use-countdown";
import { protectRoomComposition, useRoomFormFocus } from "./room-form-interaction";
import "./channel-room-controls.css";

// Start at submission so a slow reply does not impose another wait.
// A generic rate_limited response gives no deadline and may concern the room code.
function usePasswordWait() {
  const { t } = useCopy();
  const [until, setUntil] = useState(0);
  const seconds = useCountdown(until);
  return {
    waiting: () => performance.now() < until,
    label: seconds ? t("common.retryWait", { seconds: String(seconds) }) : undefined,
    reset: () => setUntil(0),
    async check<T>(signal: AbortSignal, submit: () => Promise<T>) {
      const start = performance.now();
      try { return await submit(); }
      catch (error) {
        if (!signal.aborted && error instanceof Error && error.message === "room_access_required") setUntil(start + ACCESS_RETRY_MS);
        throw error;
      }
    },
  };
}

export function RoomLinkForm({ channel, onJoinedRoom, autoFocus = true }: {
  autoFocus?: boolean;
  channel: Pick<ChannelController, "connection" | "appPort" | "enterRoomCode" | "sessionId" | "pending">;
  onJoinedRoom?(roomId: string): void;
}) {
  const { t } = useCopy();
  const connected = channel.connection === "connected";
  const [link, setLink] = useState("");
  const [password, setPassword] = useState<string>();
  const [linkError, setLinkError] = useState<"invalid" | "openFailed">();
  const invalid = linkError === "invalid";
  const [destination, setDestination] = useState<URL>();
  const input = useRef<HTMLInputElement>(null);
  const joining = channel.pending.has("enter-room-code");
  const restoreField = useRoomFormFocus(joining);
  const retry = usePasswordWait();
  const acceptsCodes = connected && !!onJoinedRoom;
  const code = onJoinedRoom && normalizeRoomInviteCode(link);
  const parsed = link.trim() && !code ? parseRoomLink(link, location) : "invalid";
  const { error, run, clearError } = useSettingsAction(acceptsCodes, channel.sessionId);
  useLayoutEffect(() => { setPassword(undefined); retry.reset(); }, [!!onJoinedRoom, channel.sessionId]);
  const rejected = password !== undefined && error === "room_access_required";
  const message = invalid ? t(onJoinedRoom ? "room.entry.invalidCodeOrLink" : "room.entry.invalidLink")
    : linkError === "openFailed" ? t("client.bookmarks.openFailed")
    : rejected ? t("room.entry.passwordRejected")
    : error === "room_access_required" ? t("room.entry.codeUnavailable")
    : error === "rate_limited" ? t("room.entry.codeRetry") : undefined;
  const feedback = message ? <p id="c3-room-link-error" className="c3-settings-error" role="alert">{message}</p>
    : error && <ChannelSettingsError error={error} />;
  return <form className="c3-room-link-form" onKeyDownCapture={protectRoomComposition} onSubmit={event => {
    event.preventDefault();
    if (!connected || joining || !link.trim() || password === "") return;
    if (code && onJoinedRoom) {
      if (password !== undefined && retry.waiting()) return;
      const restore = restoreField(event.currentTarget);
      void run(async signal => {
        try { return password === undefined ? await channel.enterRoomCode(code, undefined)
          : await retry.check(signal, () => channel.enterRoomCode(code, password)); }
        catch (failure) {
          if (failure instanceof Error && failure.message === "room_password_required") return;
          throw failure;
        }
      }, id => {
        if (id === undefined) { setPassword(""); return; }
        setLink(""); setPassword(undefined); onJoinedRoom(id);
      }).then(restore);
      return;
    }
    if (parsed === "invalid") { setLinkError("invalid"); return; }
    if (!parsed.destination) {
      setLink("");
      // The room takes the history step of the form it was entered from.
      if (parsed.hash && recordedLayers().includes("join")) location.replace(`#${parsed.hash}`);
      else location.hash = parsed.hash;
      return;
    }
    // The integrated App's launcher owns both the confirmation and the window switch.
    const port = channel.appPort ?? clientRuntimePort();
    if (window.piikNativeWindow === "integrated" && port) {
      // noopener would return null even on success. Detach the blank window before handing it the invitation.
      let popup: Window | null = null;
      try {
        popup = window.open("about:blank", "_blank");
        if (!popup || popup.closed) { setLinkError("openFailed"); return; }
        popup.opener = null;
        const launcher = popup.document.createElement("a");
        launcher.rel = "noreferrer";
        launcher.href = clientNavigationURL(`http://127.0.0.1:${port}/app`, parsed.destination.href);
        launcher.click();
        setLinkError(undefined);
      } catch {
        popup?.close();
        setLinkError("openFailed");
      }
    } else {
      // The dialog returns focus to the editable invitation on cancellation.
      input.current?.focus();
      setDestination(parsed.destination);
    }
  }}>
    <label className="visually-hidden" htmlFor="c3-room-link-input">{t("room.entry.haveInvite")}</label>
    {/* The password step stands in the code's place, as a meeting's passcode step follows its ID, so the step keeps
        one row at every width; Cancel brings the code back. */}
    <input ref={input} autoFocus={autoFocus} className="c3-input" dir="ltr" id="c3-room-link-input" value={link} disabled={joining}
      hidden={password !== undefined}
      placeholder={t(onJoinedRoom ? "room.entry.codeOrLink" : "room.entry.pasteLink")} autoComplete="off" inputMode="url" autoCapitalize="none" spellCheck={false}
      aria-invalid={invalid || (!rejected && error === "room_access_required")} aria-describedby={message && !rejected ? "c3-room-link-error" : undefined}
      onChange={event => { setPassword(undefined); retry.reset(); setLinkError(undefined); clearError(); setLink(event.target.value); }} />
    {password !== undefined && <input autoFocus className="c3-input" type="password" autoComplete="off"
      maxLength={MAX_ROOM_PASSWORD_UNITS} aria-label={t("room.entry.password")} placeholder={t("room.entry.password")}
      aria-invalid={rejected} aria-describedby={message ? "c3-room-link-error" : undefined}
      disabled={joining} value={password} onChange={event => { clearError(); setPassword(event.target.value); }} />}
    <ChannelAction type="submit" label={t(parsed !== "invalid" && !parsed.hash ? "client.connect.openSite" : "room.entry.enter")}
      icon="door" busy={joining} disabled={!connected || !link.trim() || password === "" || retry.waiting()} />
    {password !== undefined && <ChannelAction icon="x" quiet label={t("common.cancel")} disabled={joining}
      onClick={() => { flushSync(() => { setPassword(undefined); retry.reset(); clearError(); }); input.current?.focus(); }} />}
    {password === undefined ? feedback : <div className="c3-password-feedback">
      {feedback}
      {retry.label && <p role="status">{retry.label}</p>}
    </div>}
    {destination && <ChannelConfirmDialog icon="door" title={t("room.entry.otherChannel")}
      question={`${destination.origin}${destination.pathname} — ${t("client.bookmarks.switchHint")}`}
      label={t("client.bookmarks.switchConfirm")} onClose={() => setDestination(undefined)}
      onConfirm={() => {
        setLink("");
        if (recordedLayers().includes("")) {
          releaseLayerEntry();
          location.replace(destination.href);
        } else location.assign(destination.href);
      }} />}
  </form>;
}

function RoomPasswordForm({ channel, roomId, available, hidden = false, unlisted = false }: {
  channel: ChannelController; roomId: string; available: boolean; hidden?: boolean; unlisted?: boolean;
}) {
  const { t } = useCopy();
  const [password, setPassword] = useState("");
  const pending = channel.pending.has(`enter:${roomId}`);
  const { error, run, clearError } = useSettingsAction();
  const retry = usePasswordWait();
  const restoreField = useRoomFormFocus(!available || pending);
  const canEnter = available && !pending && !!password;
  const feedback = channelErrorCopy(error);
  if (feedback && unlisted && ["room_host_offline", "room_unavailable", "room_not_found", "room_access_required"].includes(feedback.code)) {
    feedback.message = "room.entry.joinFailed";
    feedback.diagnosis = { message: feedback.message, topic: "room" };
  } else if (feedback && error === "room_access_required") {
    feedback.message = "room.entry.passwordRejected";
  }
  return <form hidden={hidden} onKeyDownCapture={protectRoomComposition} onSubmit={event => {
    event.preventDefault();
    if (!canEnter || retry.waiting()) return;
    const restore = restoreField(event.currentTarget);
    void run(signal => retry.check(signal, () => channel.enterRoom(roomId, password)), () => setPassword("")).then(restore);
  }}><input className="c3-input" type="password" maxLength={MAX_ROOM_PASSWORD_UNITS} value={password} autoComplete="current-password"
    aria-label={t("room.entry.password")} placeholder={t("room.entry.password")} disabled={!available || pending} onChange={event => { clearError(); setPassword(event.target.value); }} />
    <ChannelAction icon="door" type="submit" primary label={t("room.entry.enter")}
      busy={pending} disabled={!canEnter || retry.waiting()} />
    <div className="c3-password-feedback">
      <ChannelSettingsError error={feedback} />
      {retry.label && <p role="status">{retry.label}</p>}
    </div>
  </form>;
}

function RoomEntryHint({ channel, roomId, note, unlisted = false }: { channel: ChannelController; roomId: string; note: string; unlisted?: boolean }) {
  const { t } = useCopy();
  if (channel.pending.has(`enter:${roomId}`))
    return <p role="status">{t("room.entry.opening")}</p>;
  if (channel.retryInvitation?.current(roomId)) return <>
    {!unlisted && <ChannelSettingsError error={channel.retryInvitation.reason} />}
    <ChannelAction icon="refresh" label={t("room.entry.retryInvitation")} disabled={channel.connection !== "connected"} onClick={channel.retryInvitation.retry} />
  </>;
  return <p>{channel.refusedInvitation === roomId ? t("room.entry.invitationRejected") : note}</p>;
}

export function ChannelRoomEntry({ channel, room }: { channel: ChannelController; room: ChannelRoom }) {
  const { t } = useCopy();
  return <section className="c3-locked-room"><Glyph name="lock" size={46} />
    <h3>{t("room.entry.privateTitle")}</h3>
    <RoomEntryHint channel={channel} roomId={room.id}
      note={t(room.hasPassword ? "room.entry.passwordNote" : "room.entry.invitationNote")} />
    {room.hasPassword && !channel.retryInvitation?.current(room.id) && <RoomPasswordForm key={JSON.stringify([room.id, channel.sessionId])} channel={channel} roomId={room.id} available={channel.connection === "connected"} />}
  </section>;
}

/** The page cannot tell an offline, a deleted and a hidden room apart, so one text holds for all of them. */
export function ChannelUnlistedRoomEntry({ channel, roomId, onBack }: {
  channel: ChannelController; roomId: string; onBack(): void;
}) {
  const { t } = useCopy();
  const opening = channel.pending.has(`enter:${roomId}`);
  return <section className="c3-locked-room">
    {opening ? <LoadingStatus label="room.entry.opening" /> : <>
      <Glyph name="door" size={46} />
      <h3>{t("room.entry.unlistedTitle")}</h3>
      <RoomEntryHint channel={channel} roomId={roomId} unlisted note={t("room.entry.unlistedNote")} />
    </>}
    {!channel.retryInvitation?.current(roomId) && <RoomPasswordForm key={JSON.stringify([roomId, channel.sessionId])} unlisted channel={channel} roomId={roomId} available={channel.connection === "connected"} hidden={opening} />}
    <ChannelAction icon="arrowLeft" quiet label={t("room.entry.back")} onClick={onBack} />
  </section>;
}
