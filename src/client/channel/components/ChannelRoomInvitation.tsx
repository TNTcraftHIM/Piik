import { useId, useLayoutEffect, useRef, useState } from "react";
import { DisclosureSummary, Btn } from "../../components/living/primitives";
import { LauncherTemporaryAddress } from "../../components/living/LauncherForm";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { joinCompleteSentences, useCopy } from "../../ui/copy";
import { isLoopbackPage } from "../../native/discovery";
import type { ChannelRoom, RoomInvitationState } from "../protocol";
import { roomAddress, roomHash, withRoomLayout } from "../navigation";
import type { RoomLayout } from "../../lib/room-preferences";
import type { ChannelController } from "../types";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { RoomInviteCode } from "./RoomInviteCode";
import { InvitationValue } from "./InvitationValue";
import { ChannelInviteQrCode } from "./ChannelInviteQrCode";
import { useSettingsAction } from "../../ui/use-settings-action";
import "./channel-room-invitation.css";
import { can } from "../protocol";

export function ChannelRoomInvitation({ channel, room, layout, incomingURL, onManageAccess, openRequested, onOpened }: {
  channel: ChannelController; room: ChannelRoom; onManageAccess?(): void;
  incomingURL?: string; layout?: RoomLayout;
  openRequested?: boolean; onOpened?(): void;
}) {
  const { t } = useCopy();
  const id = useId(), trigger = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const scrollContent = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const heading = "invite.room.heading";
  const label = t("invite.room.title", { name: room.name });
  const panelRef = useAnchoredPopover(trigger, panel, { phoneSheet: true, align: "start", maxHeight: 680, scrollContent });
  useLayoutEffect(() => {
    if (!openRequested) return;
    const source = trigger.current?.querySelector("button");
    if (source && panel.current) {
      source.focus();
      panel.current.showPopover({ source });
    }
  }, [openRequested]);
  const close = () => panel.current?.hidePopover();
  return <span className="c3-room-invitation-entry" ref={trigger}>
    <Btn icon="link" title={{ text: label }} cap={heading} capShort="invite.room.short" textTooltip className="is-tonal" size="dense"
      expanded={open} controls={id} popoverTarget={id} />
    <div id={id} ref={panelRef} popover="auto" role="dialog" aria-label={label}
      className="lr-anchored-card lr-anchored-dialog c3-room-invitation" onToggle={event => {
        if (event.target !== event.currentTarget) return;
        setOpen(event.newState === "open");
        if (event.newState === "open" && openRequested) onOpened?.();
      }}>
      <header className="lr-anchored-dialog-heading"><h3>{t(heading)}</h3>
        <ChannelAction icon="x" iconOnly quiet textTooltip label={t("common.close")} onClick={close} />
      </header>
      <div className="lr-anchored-dialog-body">
        <div ref={scrollContent} className="c3-room-invitation-content">
          {open && <RoomInvitation channel={channel} room={room} layout={layout} incomingURL={incomingURL} onClose={close} onManageAccess={onManageAccess} />}
        </div>
      </div>
    </div>
  </span>;
}

function RoomInvitation({ channel, room, layout, incomingURL, onClose, onManageAccess }: {
  channel: ChannelController; room: ChannelRoom; onClose(): void; onManageAccess?(): void;
  incomingURL?: string; layout?: RoomLayout;
}) {
  const { t, lang } = useCopy();
  const [invitation, setInvitation] = useState<RoomInvitationState | { state: "loading" | "failed" }>({ state: "loading" });
  const [retry, setRetry] = useState(0);
  const manage = can(room, "manage");
  const [includeInvite, setIncludeInvite] = useState(manage);
  const available = channel.connection === "connected" && room.available;
  // A room has one code: a public room's, a private room's made from its invitation, or a password room's that also
  // asks for the password. The channel says whether this room has one.
  const supportsCode = manage && available && channel.state?.channel.roomInviteCodes && room.capabilities.inviteCode;
  const codeRequiresPassword = room.access === "private" && room.hasPassword;
  const codeFromInvitation = room.access === "private" && !room.hasPassword;
  const codeOwner = JSON.stringify([channel.sessionId, channel.self?.id, room.id, room.delivery?.bindingId]);
  const owner = JSON.stringify([codeOwner, room.access, manage, available, channel.siteURL]);
  const { error, run } = useSettingsAction(true, owner);
  const [writing, setWriting] = useState<string>();
  const busy = writing !== undefined || channel.pending.has(`invite:${room.id}`);
  // A reopened panel has no callback for a write submitted by the previous panel.
  const waiting = busy && writing !== owner;
  const { getRoomInvite } = channel;
  useLayoutEffect(() => {
    if (waiting) return;
    let current = true;
    setInvitation({ state: "loading" });
    if (room.access === "private" && manage && available && (channel.siteURL || supportsCode)) {
      void getRoomInvite(room.id).then(value => { if (current) setInvitation(value); },
        () => { if (current) setInvitation({ state: "failed" }); });
    }
    return () => { current = false; };
  }, [owner, waiting, getRoomInvite, retry, supportsCode]);
  const roomURL = channel.siteURL ? new URL(channel.siteURL) : null;
  if (roomURL) roomURL.hash = roomHash(room.id);
  // A guest may forward the link they actually received, never fetch the owner's current key.
  const entered = incomingURL ? new URL(incomingURL) : null;
  const incoming = entered && entered.origin === roomURL?.origin && entered.pathname === roomURL.pathname && roomAddress(entered.hash);
  const received = room.access === "private" && !room.hasPassword && !manage
    && can(room, "read") && available && !busy && !channel.pending.has(`enter:${room.id}`)
    && channel.refusedInvitation !== room.id && !channel.retryInvitation?.current(room.id)
    && incoming && incoming.room === room.id && incoming.invite;
  if (received && roomURL) roomURL.hash = roomHash(room.id, received);
  const passwordLink = room.access === "private" && room.hasPassword && !includeInvite;
  // A reset leaves the people already let in; with their count the note says where one of them is removed.
  const admitted = room.members?.filter(userId => userId !== room.creatorId).length ?? 0;
  const invite = room.access === "public" || passwordLink || received ? roomURL?.href ?? ""
    : manage && available && !busy && invitation.state === "available" ? invitation.url : "";
  const reconnectApp = !channel.appConnected && isLoopbackPage();
  const managedAddress = channel.canManageSiteAddress ? channel.temporaryAddress : undefined;
  const applying = managedAddress?.state === "acquiring"
    || channel.state?.invitationStatus === "preparing"
    || channel.state?.invitationStatus === "retrying";
  const generate = (reset = false) => <ChannelAction icon="link" label={reset ? t("invite.room.confirmReset")
    : t("invite.room.generate")} danger={reset}
    busy={busy} disabled={!available || busy || invitation.state === "loading"}
    onClick={() => {
      setWriting(owner);
      void run(async signal => {
        try { return await channel.createRoomInvite(room.id); }
        catch (error) {
          if (!signal.aborted) setRetry(value => value + 1);
          throw error;
        }
      }, url => setInvitation({ state: "available", url })).finally(() => setWriting(undefined));
    }} />;
  const addressStatus = () => {
    if (managedAddress && managedAddress.state !== "published") {
      return <LauncherTemporaryAddress address={managedAddress}
          onRetry={channel.retryTemporaryAddress}
          onReplace={channel.replaceTemporaryAddress}
          onCancel={channel.cancelTemporaryAddress} />;
    }
    const status = channel.state?.invitationStatus;
    return <><p role="status">{t(status === "preparing" ? "invite.room.addressPreparing"
      : status === "retrying" ? "invite.room.addressRetrying"
      : channel.canManageSiteAddress || reconnectApp ? "client.launch.address.unavailable" : "invite.room.noAddress")}</p>
      {applying && channel.cancelTemporaryAddress && <ChannelAction icon="x" quiet
        label={t("client.launch.address.cancel")}
        onClick={() => { void run(() => channel.cancelTemporaryAddress!()); }} />}
      {reconnectApp && <p>{t("invite.room.connectAppForAddress")}</p>}</>;
  };
  if (!roomURL && !supportsCode) return <>{addressStatus()}<ChannelSettingsError error={error} /></>;

  const link = invite ? withRoomLayout(invite, layout) : undefined;
  const chooseAccess = room.access === "private" && room.hasPassword && manage;
  const canReset = room.access === "private" && !passwordLink && manage && available && invitation.state === "available";
  const showCode = supportsCode && !busy && (!codeFromInvitation || invitation.state === "available");
  const accessSettings = onManageAccess && <ChannelAction icon="lock" quiet
    label={t("invite.room.accessSettings")} disabled={!available || busy}
    onClick={() => { onClose(); onManageAccess(); }} />;
  return <>
    {link && <InvitationValue primary glyph="link" value={link} label={passwordLink ? t("invite.room.passwordLink")
      : room.access === "public" ? t("invite.room.publicLink")
        : t(room.hasPassword ? "invite.room.invitationLink" : "invite.room.privateLink")}
      copyLabel={t(received ? "invite.room.forward" : "invite.room.copyInvitation")} />}
    {room.access === "private" && !passwordLink && (!manage ? <p>{t(received ? "invite.room.received" : "invite.room.askOwner")}</p>
      : !available ? <p role="status">{t("invite.room.unavailable")}</p>
        : <>
          {invitation.state === "loading" && <p role="status">{t("invite.room.loading")}</p>}
          {invitation.state === "failed" && <><p role="status">{t("invite.room.failed")}</p>
            <ChannelAction icon="refresh" quiet label={t("common.retry")} onClick={() => setRetry(value => value + 1)} /></>}
          {invitation.state === "missing" && generate()}
        </>)}
    {/* A code made from the invitation changes with it. */}
    {showCode && <RoomInviteCode key={JSON.stringify([codeOwner, codeFromInvitation && invite])} channel={channel} roomId={room.id}
      requirePassword={codeRequiresPassword} />}
    {link && <ChannelInviteQrCode url={link} label={t("channel.invitationLink.qrCode")} />}
    {/* A reset retires the link and the code made from it, so it follows both, one fold deep. */}
    {canReset && <details className="c3-settings-details c3-invitation-reset"><DisclosureSummary>{t("invite.room.reset")}</DisclosureSummary>
      <p>{joinCompleteSentences(lang, [
        t(supportsCode && !room.hasPassword ? "invite.room.resetNoteCode" : "invite.room.resetNote"),
        room.hasPassword && t("invite.room.resetPassword"),
        admitted > 0 && accessSettings ? t("invite.room.resetNoteAdmitted", { count: String(admitted), settings: t("invite.room.accessSettings") })
          : t("invite.room.resetKept"),
      ])}</p>{generate(true)}
      {/* A reset keeps the people already let in; the note points to where one of them is removed. */}
      {admitted > 0 && accessSettings}
    </details>}
    {!roomURL && addressStatus()}
    {passwordLink && !manage && <p>{t("invite.room.passwordLinkNote")}</p>}
    {manage && (chooseAccess || onManageAccess) &&
      <details className="c3-settings-details c3-invitation-options">
        <DisclosureSummary>{t("invite.room.options")}
          {chooseAccess && <small>{t(passwordLink ? "invite.room.passwordRequired" : "invite.room.passwordFree")}</small>}
        </DisclosureSummary>
        {chooseAccess && <div className="lr-toggle c3-room-invitation-mode" role="group" aria-label={t("invite.room.linkType")}>
          <button type="button" className={includeInvite ? "is-selected" : undefined} aria-pressed={includeInvite}
            onClick={() => setIncludeInvite(true)}>{t("invite.room.passwordFree")}</button>
          <button type="button" className={!includeInvite ? "is-selected" : undefined} aria-pressed={!includeInvite}
            onClick={() => setIncludeInvite(false)}>{t("invite.room.passwordRequired")}</button>
        </div>}
        <p>{joinCompleteSentences(lang, [passwordLink ? t("invite.room.passwordLinkNote") : room.access === "public" ? t("invite.room.publicNote")
          : room.hasPassword ? t("invite.room.passwordNote") : t("invite.room.privateNote"), room.hidden && t("invite.room.hiddenNote")])}</p>
        {accessSettings}
      </details>}
    <ChannelSettingsError error={error} />
  </>;
}
