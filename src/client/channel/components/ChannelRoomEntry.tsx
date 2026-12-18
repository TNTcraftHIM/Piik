import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { MAX_ROOM_PASSWORD_UNITS } from "../../../shared/core-limits";
import { channelErrorCopy } from "../../ui/error-presentation";
import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { clientNavigationURL, clientRuntimePort } from "../../lib/app-launch";
import { normalizeRoomInviteCode } from "../room-invite-code";
import { parseRoomLink } from "../navigation";
import { offlineRoomStatus } from "../presentation";
import type { ChannelRoom } from "../protocol";
import type { ChannelController } from "../types";
import { ChannelAction } from "./ChannelAction";
import { ChannelConfirmDialog, ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { protectRoomComposition, useRoomFormFocus } from "./room-form-interaction";
import "./channel-room-controls.css";

export function RoomLinkForm({ channel, onJoinedRoom, autoFocus = true }: {
  autoFocus?: boolean;
  channel: Pick<ChannelController, "connection" | "appPort" | "enterRoomCode" | "sessionId" | "pending">;
  onJoinedRoom?(roomId: string): void;
}) {
  const { t } = useCopy();
  const connected = channel.connection === "connected";
  const [link, setLink] = useState("");
  const [password, setPassword] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const [destination, setDestination] = useState<URL>();
  const input = useRef<HTMLInputElement>(null);
  const joining = channel.pending.has("enter-room-code");
  const restoreField = useRoomFormFocus(joining);
  const acceptsCodes = connected && !!onJoinedRoom;
  const code = onJoinedRoom && normalizeRoomInviteCode(link);
  const parsed = link.trim() && !code ? parseRoomLink(link, location) : "invalid";
  const { error, run, clearError } = useSettingsAction(acceptsCodes, channel.sessionId);
  useLayoutEffect(() => { setPassword(undefined); }, [acceptsCodes, channel.sessionId]);
  const rejected = password !== undefined && error === "room_access_required";
  const message = invalid ? t(onJoinedRoom ? "room.entry.invalidCodeOrLink" : "room.entry.invalidLink")
    : rejected ? t("room.entry.passwordRejected")
    : error === "room_access_required" ? t("room.entry.codeUnavailable")
    : error === "rate_limited" ? t("room.entry.codeRetry") : undefined;
  return <form className="c3-room-link-form" onKeyDownCapture={protectRoomComposition} onSubmit={event => {
    event.preventDefault();
    if (!connected || joining || !link.trim() || password === "") return;
    if (code && onJoinedRoom) {
      const restore = restoreField(event.currentTarget);
      void run(async () => {
        try { return await channel.enterRoomCode(code, password); }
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
    if (parsed === "invalid") { setInvalid(true); return; }
    if (!parsed.destination) {
      setLink("");
      location.hash = parsed.hash;
      return;
    }
    // The integrated App's launcher owns both the confirmation and the window switch.
    const port = channel.appPort ?? clientRuntimePort();
    if (window.piikNativeWindow === "integrated" && port) {
      window.open(clientNavigationURL(`http://127.0.0.1:${port}/app`, parsed.destination.href), "_blank", "noopener,noreferrer");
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
      onChange={event => { setPassword(undefined); setInvalid(false); clearError(); setLink(event.target.value); }} />
    {password !== undefined && <input autoFocus className="c3-input" type="password" autoComplete="off"
      maxLength={MAX_ROOM_PASSWORD_UNITS} aria-label={t("room.entry.password")} placeholder={t("room.entry.password")}
      aria-invalid={rejected} aria-describedby={message ? "c3-room-link-error" : undefined}
      disabled={joining} value={password} onChange={event => { clearError(); setPassword(event.target.value); }} />}
    <ChannelAction type="submit" label={t(parsed !== "invalid" && !parsed.hash ? "client.connect.openSite" : "room.entry.enter")}
      icon="door" busy={joining} disabled={!connected || !link.trim() || password === ""} />
    {password !== undefined && <ChannelAction icon="x" quiet label={t("common.cancel")} disabled={joining}
      onClick={() => { flushSync(() => { setPassword(undefined); clearError(); }); input.current?.focus(); }} />}
    {message ? <p id="c3-room-link-error" role="alert">{message}</p> : error && <ChannelSettingsError error={error} />}
    {destination && <ChannelConfirmDialog icon="door" title={t("room.entry.otherChannel")}
      question={`${destination.origin}${destination.pathname} — ${t("client.bookmarks.switchHint")}`}
      label={t("client.bookmarks.switchConfirm")} onClose={() => setDestination(undefined)}
      onConfirm={() => {
        setLink("");
        // Replace the dialog entry without letting its cleanup navigate Back during the handoff.
        if (history.state?.piikRoomLayer) {
          const { piikRoomLayer: _layer, ...page } = history.state;
          history.replaceState(page, "");
          location.replace(destination.href);
        } else location.assign(destination.href);
      }} />}
  </form>;
}

function RoomPasswordForm({ channel, roomId, available, hidden = false }: {
  channel: ChannelController; roomId: string; available: boolean; hidden?: boolean;
}) {
  const { t } = useCopy();
  const [password, setPassword] = useState("");
  const pending = channel.pending.has(`enter:${roomId}`);
  const { error, run } = useSettingsAction();
  const restoreField = useRoomFormFocus(!available || pending);
  const canEnter = available && !pending && !!password;
  return <form hidden={hidden} onKeyDownCapture={protectRoomComposition} onSubmit={event => {
    event.preventDefault();
    if (!canEnter) return;
    const restore = restoreField(event.currentTarget);
    void run(() => channel.enterRoom(roomId, password), () => setPassword("")).then(restore);
  }}><input className="c3-input" type="password" maxLength={MAX_ROOM_PASSWORD_UNITS} value={password} autoComplete="current-password"
    aria-label={t("room.entry.password")} placeholder={t("room.entry.password")} disabled={!available || pending} onChange={event => setPassword(event.target.value)} />
    <ChannelAction icon="door" type="submit" primary label={t("room.entry.enter")}
      busy={pending} disabled={!canEnter} />
    <ChannelSettingsError error={error === "room_access_required"
      ? { ...channelErrorCopy(error)!, message: "room.entry.passwordRejected" } : error} />
  </form>;
}

function RoomEntryHint({ channel, roomId, note }: { channel: ChannelController; roomId: string; note: string }) {
  const { t } = useCopy();
  if (channel.pending.has(`enter:${roomId}`) || channel.recoveringRooms?.has(roomId))
    return <p role="status">{t("room.entry.opening")}</p>;
  if (channel.retryInvitation?.current(roomId) && channel.connection === "connected") {
    return <ChannelAction icon="refresh" label={t("room.entry.retryInvitation")} onClick={channel.retryInvitation.retry} />;
  }
  return <p>{channel.refusedInvitation === roomId ? t("room.entry.invitationRejected") : note}</p>;
}

export function ChannelRoomEntry({ channel, room }: { channel: ChannelController; room: ChannelRoom }) {
  const { t } = useCopy();
  return <section className="c3-locked-room"><Glyph name="lock" size={46} />
    <h3>{t("room.entry.privateTitle")}</h3>
    {room.available ? <RoomEntryHint channel={channel} roomId={room.id}
      note={t(room.hasPassword ? "room.entry.passwordNote" : "room.entry.invitationNote")} /> : <p>{t(offlineRoomStatus(channel, room).message)}</p>}
    {room.hasPassword && <RoomPasswordForm channel={channel} roomId={room.id} available={channel.connection === "connected" && room.available}
      hidden={!room.available} />}
  </section>;
}

/** An unlisted target discloses no room metadata before Core grants access. */
export function ChannelUnlistedRoomEntry({ channel, roomId, onBack }: {
  channel: ChannelController; roomId: string; onBack(): void;
}) {
  const { t } = useCopy();
  const recovering = channel.recoveringRooms?.has(roomId);
  return <section className="c3-locked-room"><Glyph name="lock" size={46} />
    <h3>{t("room.entry.open")}</h3>
    <RoomEntryHint channel={channel} roomId={roomId} note={t("room.entry.unlistedNote")} />
    <RoomPasswordForm channel={channel} roomId={roomId} available={channel.connection === "connected" && !recovering}
      hidden={recovering || channel.pending.has(`enter:${roomId}`)} />
    <ChannelAction icon="arrowLeft" quiet label={t("room.entry.back")} onClick={onBack} />
  </section>;
}
