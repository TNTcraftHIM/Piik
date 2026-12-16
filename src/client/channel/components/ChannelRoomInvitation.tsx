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
import { ChannelInlineConfirm } from "./ChannelInlineConfirm";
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
  const panelRef = useAnchoredPopover(trigger, panel, { phoneSheet: true, align: "start", scrollContent });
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
    <Btn icon="link" title={{ text: label }} cap="invite.room.short" textTooltip className="is-tonal" size="dense"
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
  const detailsGroup = useId();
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
  const invite = room.access === "public" || passwordLink || received ? roomURL?.href ?? ""
    : manage && available && !busy && invitation.state === "available" ? invitation.url : "";
  const reconnectApp = !channel.appConnected && isLoopbackPage();
  const managedAddress = channel.canManageSiteAddress ? channel.temporaryAddress : undefined;
  const applying = managedAddress?.state === "acquiring"
    || channel.state?.invitationStatus === "preparing"
    || channel.state?.invitationStatus === "retrying";
  const generate = () => {
    setWriting(owner);
    void run(async signal => {
      try { return await channel.createRoomInvite(room.id); }
      catch (error) {
        if (!signal.aborted) setRetry(value => value + 1);
        throw error;
      }
    }, url => setInvitation({ state: "available", url })).finally(() => setWriting(undefined));
  };
  const addressStatus = () => {
    if (managedAddress && managedAddress.state !== "published") {
      return <LauncherTemporaryAddress address={managedAddress}
          onRetry={channel.retryTemporaryAddress}
          onReplace={channel.replaceTemporaryAddress}
          onCancel={channel.cancelTemporaryAddress} />;
    }
    const status = channel.state?.invitationStatus;
    const note = <p role="status">{t(status === "preparing" ? "invite.room.addressPreparing"
      : status === "retrying" ? "invite.room.addressRetrying"
      : channel.canManageSiteAddress || reconnectApp ? "client.launch.address.unavailable" : "invite.room.noAddress")}</p>;
    // Stop shares the state's line, as it does when the App reports the request itself.
    return <>{applying && channel.cancelTemporaryAddress ? <div className="lr-launcher-address-request">{note}
      <ChannelAction icon="x" quiet label={t("client.launch.address.cancel")}
        onClick={() => { void run(() => channel.cancelTemporaryAddress!()); }} /></div> : note}
      {reconnectApp && <p>{t("invite.room.connectAppForAddress")}</p>}</>;
  };
  if (!roomURL && !supportsCode) return <>{addressStatus()}<ChannelSettingsError error={error} /></>;

  const link = invite ? withRoomLayout(invite, layout) : undefined;
  const chooseAccess = room.access === "private" && room.hasPassword && manage;
  const showCode = supportsCode && !busy && (!codeFromInvitation || invitation.state === "available");
  // A reset stands after everything it replaces: beside the one value it replaces, or after the link and the code
  // together when the code is made from the invitation.
  const resetsBoth = !!link && supportsCode && codeFromInvitation;
  const reset = room.access === "private" && !passwordLink && manage && available && !busy && invitation.state === "available" &&
    <ChannelInlineConfirm key={owner} icon="refresh" size={resetsBoth ? "compact" : "dense"} quiet
      label={t(resetsBoth ? "invite.room.resetBoth" : "invite.room.reset")} confirmLabel={t("invite.room.confirmReset")}
      question={t(supportsCode && codeFromInvitation ? "invite.room.resetNoteCode" : "invite.room.resetNote")} onConfirm={generate} />;
  return <>
    {link && <InvitationValue primary className="c3-invitation-link" action={!resetsBoth && reset} glyph="link" value={link} label={passwordLink ? t("invite.room.passwordLink")
      : room.access === "public" ? t("invite.room.publicLink")
        : t(room.hasPassword ? "invite.room.invitationLink" : "invite.room.privateLink")}
      copyLabel={t(received ? "invite.room.forward" : "invite.room.copyInvitation")} />}
    {room.access === "private" && !passwordLink && (!manage ? <p>{t(received ? "invite.room.received" : "invite.room.askOwner")}</p>
      : !available ? <p role="status">{t("invite.room.unavailable")}</p>
        : <>
          {(invitation.state === "loading" || (busy && invitation.state === "available")) && <p role="status">{t("invite.room.loading")}</p>}
          {invitation.state === "failed" && <><p className="c3-settings-error" role="alert">{t("invite.room.failed")}</p>
            <ChannelAction icon="refresh" quiet label={t("common.retry")} onClick={() => setRetry(value => value + 1)} /></>}
          {invitation.state === "missing" && <ChannelAction icon="link" label={t("invite.room.generate")} busy={busy} onClick={generate} />}
        </>)}
    {/* A room code only joins rooms inside this channel, so keep it collapsed when the universal invite link is available. */}
    {showCode && <details name={detailsGroup} className="c3-settings-details c3-room-code-details" open={!link || undefined}>
      <DisclosureSummary>{t(codeRequiresPassword ? "invite.room.passwordCode" : "invite.room.code")}</DisclosureSummary>
      <RoomInviteCode key={JSON.stringify([codeOwner, codeFromInvitation && invite])} channel={channel} roomId={room.id}
        requirePassword={codeRequiresPassword} action={!link && codeFromInvitation && reset} />
      <p className="c3-room-code-note">{t("invite.room.codeScopeNote")}</p>
    </details>}
    {resetsBoth && reset}
    {link && <ChannelInviteQrCode url={link} group={detailsGroup} label={t("channel.invitationLink.qrCode")} />}
    {!roomURL && !link && addressStatus()}
    {passwordLink && !manage && <p>{t("invite.room.passwordLinkNote")}</p>}
    {manage && (chooseAccess || onManageAccess) &&
      <details name={detailsGroup} className="c3-settings-details c3-invitation-options">
        <DisclosureSummary>{t("invite.room.options")}</DisclosureSummary>
        {chooseAccess && <div className="lr-toggle c3-room-invitation-mode" role="group" aria-label={t("invite.room.linkType")}>
          <button type="button" className={includeInvite ? "is-selected" : undefined} aria-pressed={includeInvite}
            onClick={() => setIncludeInvite(true)}>{t("invite.room.passwordFree")}</button>
          <button type="button" className={!includeInvite ? "is-selected" : undefined} aria-pressed={!includeInvite}
            onClick={() => setIncludeInvite(false)}>{t("invite.room.passwordRequired")}</button>
        </div>}
        <p>{joinCompleteSentences(lang, [passwordLink ? t("invite.room.passwordLinkNote") : room.access === "public" ? t("invite.room.publicNote")
          : room.hasPassword ? t("invite.room.passwordNote") : t("invite.room.privateNote"), room.hidden && t("invite.room.hiddenNote")])}</p>
        {onManageAccess && <ChannelAction icon="lock" quiet label={t("invite.room.accessSettings")} disabled={!available || busy}
          onClick={() => { onClose(); onManageAccess(); }} />}
      </details>}
    <ChannelSettingsError error={error} />
  </>;
}
