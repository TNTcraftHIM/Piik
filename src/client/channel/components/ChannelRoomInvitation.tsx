import { useId, useLayoutEffect, useRef, useState } from "react";
import { DisclosureSummary, Btn } from "../../components/living/primitives";
import { LauncherTemporaryAddress } from "../../components/living/LauncherForm";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { currentThemePreference } from "../../ui/theme";
import { clientLaunchURL, clientRuntimePort } from "../../lib/app-launch";
import { isLoopbackPage } from "../../native/discovery";
import type { ChannelRoom, RoomInvitationState } from "../protocol";
import { roomAddress, roomHash, withRoomLayout } from "../navigation";
import type { RoomLayout } from "../../lib/room-preferences";
import type { ChannelController } from "../types";
import { ChannelAction } from "./ChannelAction";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { InvitationLink } from "./InvitationLink";
import { useSettingsAction } from "../../ui/use-settings-action";
import "./channel-room-invitation.css";
import { can } from "../protocol";
import { RoomLinkForm } from "./ChannelRoomEntry";

/** The same header entry accepts a link in Rooms and offers one inside a room. */
export function ChannelRoomInvitation({ channel, room, layout, incomingURL, onManageAccess, openRequested, onOpened }: {
  channel: ChannelController; room?: ChannelRoom; onManageAccess?(): void;
  incomingURL?: string; layout?: RoomLayout;
  openRequested?: boolean; onOpened?(): void;
}) {
  const { t } = useCopy();
  const id = useId(), trigger = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const scrollContent = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const heading = room ? "invite.room.heading" : "room.entry.joinByLink";
  const label = room ? t("invite.room.title", { name: room.name }) : t(heading);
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
    <Btn icon="link" title={{ text: label }} cap={heading} capShort={room ? "invite.room.short" : "room.entry.joinShort"} textTooltip className="is-tonal" size="dense"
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
          {open && (room
            ? <RoomInvitation channel={channel} room={room} layout={layout} incomingURL={incomingURL} onClose={close} onManageAccess={onManageAccess} />
            : <RoomLinkForm connected={channel.connection === "connected"} />)}
        </div>
      </div>
    </div>
  </span>;
}

function RoomInvitation({ channel, room, layout, incomingURL, onClose, onManageAccess }: {
  channel: ChannelController; room: ChannelRoom; onClose(): void; onManageAccess?(): void;
  incomingURL?: string; layout?: RoomLayout;
}) {
  const { lang, t } = useCopy();
  const [invitation, setInvitation] = useState<RoomInvitationState | { state: "loading" | "failed" }>({ state: "loading" });
  const [retry, setRetry] = useState(0);
  const [includeInvite, setIncludeInvite] = useState(can(room, "manage"));
  const available = channel.connection === "connected" && room.available;
  const owner = JSON.stringify([channel.sessionId, room.id, room.access, can(room, "manage"), available, room.delivery?.bindingId, channel.siteURL]);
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
    if (room.access === "private" && can(room, "manage") && available && channel.siteURL) {
      void getRoomInvite(room.id).then(value => { if (current) setInvitation(value); },
        () => { if (current) setInvitation({ state: "failed" }); });
    }
    return () => { current = false; };
  }, [owner, waiting, getRoomInvite, retry]);
  const roomURL = channel.siteURL ? new URL(channel.siteURL) : null;
  if (roomURL) roomURL.hash = roomHash(room.id);
  // A guest may forward the link they actually received, never fetch the owner's current key.
  const entered = incomingURL ? new URL(incomingURL) : null;
  const incoming = entered && entered.origin === roomURL?.origin && entered.pathname === roomURL.pathname && roomAddress(entered.hash);
  const received = room.access === "private" && !room.hasPassword && !can(room, "manage")
    && can(room, "read") && available && !busy && !channel.pending.has(`enter:${room.id}`)
    && channel.refusedInvitation !== room.id && !channel.retryInvitation?.current(room.id)
    && incoming && incoming.room === room.id && incoming.invite;
  if (received && roomURL) roomURL.hash = roomHash(room.id, received);
  const passwordLink = room.access === "private" && room.hasPassword && !includeInvite;
  // A reset leaves the people already let in; with their count the note says where one of them is removed.
  const admitted = room.members?.filter(userId => userId !== room.creatorId).length ?? 0;
  const invite = room.access === "public" || passwordLink || received ? roomURL?.href ?? ""
    : can(room, "manage") && available && !busy && invitation.state === "available" ? invitation.url : "";
  let manageAddress;
  const reconnectApp = !channel.appConnected && isLoopbackPage();
  const addressPort = channel.canManageSiteAddress ? channel.appPort
    : reconnectApp ? clientRuntimePort() : null;
  const managedAddress = channel.canManageSiteAddress ? channel.temporaryAddress : undefined;
  const applying = managedAddress?.state === "acquiring"
    || channel.state?.invitationStatus === "preparing"
    || channel.state?.invitationStatus === "retrying";
  if (addressPort) {
    const url = new URL(`http://127.0.0.1:${addressPort}/app`);
    url.searchParams.set("bookmarks", "1");
    url.hash = new URLSearchParams({ address: window.location.origin }).toString();
    const addressLabel = !channel.canManageSiteAddress ? "client.connect.open"
      : roomURL || managedAddress ? "invite.room.manageSiteAddress"
      : applying ? "invite.room.viewAddressRequest" : "invite.room.openAddressRecovery";
    manageAddress = <a className={`lr-btn is-compact ${channel.canManageSiteAddress && !roomURL && !managedAddress && applying ? "is-tonal" : "is-quiet"}`} target="_blank" rel="noopener noreferrer"
      href={clientLaunchURL(url.href, { lang, theme: currentThemePreference() })}>
      <Glyph name="globe" size={16} /><span className="lr-cap">{t(addressLabel)}</span>
    </a>;
  }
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
  // A site whose public address is gone has nothing to hand out until it has one again.
  if (!roomURL) {
    if (managedAddress && managedAddress.state !== "published") {
      return <>
        <LauncherTemporaryAddress address={managedAddress}
          onReplace={channel.replaceTemporaryAddress}
          onCancel={channel.cancelTemporaryAddress} />
        {manageAddress}
      </>;
    }
    const status = channel.state?.invitationStatus;
    return <><p role="status">{t(status === "preparing" ? "invite.room.addressPreparing"
      : status === "retrying" ? "invite.room.addressRetrying"
      : manageAddress || reconnectApp ? "client.launch.address.unavailable" : "invite.room.noAddress")}</p>
      {applying && channel.cancelTemporaryAddress && <ChannelAction icon="x" quiet
        label={t("client.launch.address.cancel")}
        onClick={() => { void run(() => channel.cancelTemporaryAddress!()); }} />}
      {manageAddress}
      {!manageAddress && reconnectApp && <p>{t("invite.room.connectAppForAddress")}</p>}
      <ChannelSettingsError error={error} /></>;
  }

  return <>
    <p>{room.access === "public" ? t("invite.room.publicNote")
      : room.hasPassword ? t("invite.room.passwordNote")
        : t("invite.room.privateNote")}
      {room.hidden && t("invite.room.hiddenNote")}</p>
    {room.access === "private" && room.hasPassword && can(room, "manage") && <div className="lr-toggle c3-room-invitation-mode" role="group" aria-label={t("invite.room.linkType")}>
      <button type="button" className={includeInvite ? "is-selected" : undefined} aria-pressed={includeInvite}
        onClick={() => setIncludeInvite(true)}>{t("invite.room.passwordFree")}</button>
      <button type="button" className={!includeInvite ? "is-selected" : undefined} aria-pressed={!includeInvite}
        onClick={() => setIncludeInvite(false)}>{t("invite.room.passwordRequired")}</button>
    </div>}
    {passwordLink && <p>{t("invite.room.passwordLinkNote")}</p>}
    {room.access === "private" && !passwordLink && (!can(room, "manage") ? <p>{t(received ? "invite.room.received" : "invite.room.askOwner")}</p>
      : !available ? <p role="status">{t("invite.room.unavailable")}</p>
        : <>
          {invitation.state === "loading" && <p role="status">{t("invite.room.loading")}</p>}
          {invitation.state === "failed" && <><p role="status">{t("invite.room.failed")}</p>
            <ChannelAction icon="refresh" quiet label={t("common.retry")} onClick={() => setRetry(value => value + 1)} /></>}
          {invitation.state === "missing" && generate()}
        </>)}
    {invite && <InvitationLink url={withRoomLayout(invite, layout)} label={passwordLink ? t("invite.room.passwordLink")
      : room.access === "private" ? t("invite.room.invitationLink") : t("invite.room.publicLink")}
      copyLabel={received ? t("invite.room.forward") : passwordLink || room.access === "public" ? t("invite.room.copyLink") : t("invite.room.copyInvitation")} />}
    {manageAddress && <div className="c3-room-invitation-address">{manageAddress}</div>}
    {room.access === "private" && !passwordLink && can(room, "manage") && available && invitation.state === "available" &&
      <details className="c3-settings-details"><DisclosureSummary>{t("invite.room.reset")}</DisclosureSummary>
        <p>{admitted && onManageAccess ? t("invite.room.resetNoteAdmitted", { count: String(admitted), settings: t("invite.room.accessSettings") })
          : t("invite.room.resetNote")}</p>{generate(true)}
      </details>}
    {can(room, "manage") && onManageAccess && <ChannelAction icon="lock" quiet
      label={t("invite.room.accessSettings")} disabled={!available || busy}
      onClick={() => { onClose(); onManageAccess(); }} />}
    <ChannelSettingsError error={error} />
  </>;
}
