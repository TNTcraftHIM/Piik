import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DisclosureSummary, Btn } from "../../components/living/primitives";
import { LauncherTunnelAddress, LauncherTemporaryAddress, readTunnelAddress, readUnavailableAddress } from "../../components/living/LauncherForm";
import { joinCompleteSentences, useCopy, type CopyKey } from "../../ui/copy";
import { absoluteURL, isLoopbackHost } from "../../lib/absolute-url";
import { isLoopbackPage } from "../../native/discovery";
import type { ChannelRoom, RoomInvitationState } from "../protocol";
import { roomAddress, roomHash } from "../navigation";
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
import { TitledCard } from "../../components/living/TitledCard";

export function ChannelRoomInvitation({ channel, room, incomingURL, onManageAccess, openRequested, onOpened }: {
  channel: ChannelController; room: ChannelRoom | null; onManageAccess?(): void;
  incomingURL?: string;
  openRequested?: boolean; onOpened?(): void;
}) {
  const { t } = useCopy();
  const id = useId(), trigger = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const label = room ? t("invite.room.title", { name: room.name }) : t("invite.channel.title");
  useLayoutEffect(() => {
    if (!openRequested) return;
    const source = trigger.current?.querySelector("button");
    if (source && panel.current) {
      source.focus();
      panel.current.showPopover({ source });
    }
  }, [openRequested]);
  const close = () => panel.current?.hidePopover();
  // The person who keeps the address sees on the trigger what the card's status says: friends cannot come in by it now.
  const failure = addressFailure(channel);
  return <span className="c3-room-invitation-entry" ref={trigger} data-tone={failure && "warn"}>
    <Btn icon={failure ? "alert" : "link"} title={{ text: label }} cap="invite.room.short" capOverflowTooltip textTooltip className="is-tonal" size="dense"
      hintText={failure?.key} hintVars={failure?.vars} hintTone={failure && "warn"}
      expanded={open} controls={id} popoverTarget={id} />
    <TitledCard id={id} panel={panel} anchor={trigger} placement={{ phoneSheet: true, align: "start" }}
      title={t(room ? "invite.room.heading" : "invite.channel.heading")} label={label} className="c3-room-invitation" onOpenChange={opened => {
        setOpen(opened);
        if (opened && openRequested) onOpened?.();
      }}>
      <div className="c3-room-invitation-content">
        {open && (room
          ? <RoomInvitation channel={channel} room={room} incomingURL={incomingURL} onClose={close} onManageAccess={onManageAccess} />
          : <ChannelInvitation channel={channel} />)}
      </div>
    </TitledCard>
  </span>;
}

function ChannelInvitation({ channel }: { channel: ChannelController }) {
  const { t } = useCopy();
  // Keep the channel's published path. A visitor's current address and room invitation never enter this link.
  const site = channel.siteURL && absoluteURL(channel.siteURL);
  if (!site || !["http:", "https:"].includes(site.protocol)) return <InvitationAddressStatus channel={channel} />;
  const host = site.hostname.replace(/\.$/, "");
  if (isLoopbackHost(host) || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host)
      || host === "0.0.0.0" || host === "[::]") return <InvitationAddressStatus channel={channel} />;
  const link = site.origin + site.pathname;
  return <>
    <InvitationValue primary className="c3-invitation-link" glyph="link" value={link}
      label={t("invite.room.link")} copyLabel={t("invite.room.copyInvitation")} />
    <InvitationMore link={link} />
  </>;
}

function InvitationMore({ link, children }: { link?: string; children?: ReactNode }) {
  const { t } = useCopy();
  const [open, setOpen] = useState(false);
  return <details className="c3-settings-details c3-invitation-more"
    onToggle={event => setOpen(event.currentTarget.open)}>
    <DisclosureSummary>{t("invite.room.more")}</DisclosureSummary>
    {open && link && <ChannelInviteQrCode url={link} label={t("channel.invitationLink.qrCode")} />}
    {children}
  </details>;
}

/** Only show the card's failure to the person managing the address. */
function addressFailure(channel: ChannelController): { key: CopyKey; vars?: Record<string, string> } | undefined {
  if (channel.siteURL || !channel.canManageSiteAddress) return undefined;
  const temporary = channel.temporaryAddress, tunnel = channel.tunnelAddress;
  // The card shows a temporary address that is not published before the tunnel's.
  if (temporary && temporary.state !== "published") return temporary.state === "unavailable" ? readUnavailableAddress(temporary).line : undefined;
  // The channel can report a failed request before the App supplies the details.
  if (!tunnel) return channel.state?.invitationStatus === "unavailable" ? { key: "client.launch.address.unavailable" } : undefined;
  const { line } = readTunnelAddress(tunnel);
  return line && { key: line.key, vars: { node: new URL(tunnel.server).host } };
}

function InvitationAddressStatus({ channel }: { channel: ChannelController }) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction(true, channel.sessionId ?? undefined);
  const reconnectApp = !channel.appConnected && !channel.appControlConnected && isLoopbackPage();
  const managedAddress = channel.canManageSiteAddress ? channel.temporaryAddress : undefined;
  const managedTunnel = channel.canManageSiteAddress ? channel.tunnelAddress : undefined;
  const applying = managedAddress?.state === "acquiring"
    || channel.state?.invitationStatus === "preparing"
    || channel.state?.invitationStatus === "retrying";
  if (managedAddress && managedAddress.state !== "published") {
    return <LauncherTemporaryAddress address={managedAddress}
      onRetry={channel.retryTemporaryAddress}
      onReplace={channel.replaceTemporaryAddress}
      onCancel={channel.cancelTemporaryAddress} />;
  }
  // A channel published through a tunnel node says what the node is doing, as the launcher does.
  if (managedTunnel) {
    return <LauncherTunnelAddress tunnel={managedTunnel} onRetry={channel.retryTunnelAddress} onRenew={channel.renewTunnelAddress} />;
  }
  const status = channel.state?.invitationStatus;
  const note = <p role="status">{t(status === "preparing" ? "invite.room.addressPreparing"
    : status === "retrying" ? "invite.room.addressRetrying"
    : channel.canManageSiteAddress || reconnectApp ? "client.launch.address.unavailable" : "invite.room.noAddress")}</p>;
  // Stop shares the state's line, as it does when the App reports the request itself.
  return <>{applying && channel.cancelTemporaryAddress ? <div className="lr-launcher-address-request">{note}
    <ChannelAction icon="x" quiet label={t("client.launch.address.cancel")}
      onClick={() => { void run(() => channel.cancelTemporaryAddress!()); }} /></div> : note}
    {reconnectApp && <p>{t("invite.room.connectAppForAddress")}</p>}
    <ChannelSettingsError error={error} /></>;
}

function RoomInvitation({ channel, room, incomingURL, onClose, onManageAccess }: {
  channel: ChannelController; room: ChannelRoom; onClose(): void; onManageAccess?(): void;
  incomingURL?: string;
}) {
  const { t, lang } = useCopy();
  const [invitation, setInvitation] = useState<RoomInvitationState | { state: "loading" | "failed" }>({ state: "loading" });
  const [retry, setRetry] = useState(0);
  const manage = can(room, "manage");
  const [includeInvite, setIncludeInvite] = useState(manage);
  const available = channel.connection === "connected" && room.available;
  // A room has one code: a public room's, a private room's made from its invitation, or a password room's that also
  // asks for the password. The channel says whether this room has one. A code is typed on the channel's home, so it is
  // given only while the channel has an address friends can open.
  const supportsCode = !!channel.siteURL && manage && available && channel.state?.channel.roomInviteCodes && room.capabilities.inviteCode;
  const codeRequiresPassword = room.access === "private" && room.hasPassword;
  const codeFromInvitation = room.access === "private" && !room.hasPassword;
  const codeOwner = JSON.stringify([channel.sessionId, channel.self?.id, room.id, room.delivery?.bindingId]);
  const owner = JSON.stringify([codeOwner, room.access, manage, available, channel.siteURL]);
  const { error, run } = useSettingsAction(true, owner);
  const [writing, setWriting] = useState<string>();
  const busy = writing !== undefined || channel.pending.has(`invite:${room.id}`);
  const [replaced, setReplaced] = useState<string>();
  // A reopened panel has no callback for a write submitted by the previous panel.
  const waiting = busy && writing !== owner;
  const { getRoomInvite } = channel;
  useLayoutEffect(() => {
    if (waiting) return;
    let current = true;
    setInvitation({ state: "loading" });
    if (room.access === "private" && manage && available && channel.siteURL) {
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
  const received = room.access === "private" && !room.hasPassword && !manage
    && can(room, "read") && available && !busy && !channel.pending.has(`enter:${room.id}`)
    && channel.refusedInvitation !== room.id && !channel.retryInvitation?.current(room.id)
    && incoming && incoming.room === room.id && incoming.invite;
  if (received && roomURL) roomURL.hash = roomHash(room.id, received);
  const passwordLink = room.access === "private" && room.hasPassword && !includeInvite;
  const invite = room.access === "public" || passwordLink || received ? roomURL?.href ?? ""
    : manage && available && !busy && invitation.state === "available" ? invitation.url : "";
  // While a reset runs the link keeps its place, empty: the old one is ending.
  const replacing = writing === owner && invitation.state === "available";
  const generate = () => {
    setWriting(owner);
    void run(async signal => {
      try { return await channel.createRoomInvite(room.id); }
      catch (error) {
        if (!signal.aborted) setRetry(value => value + 1);
        throw error;
      }
    }, url => {
      setInvitation({ state: "available", url });
      if (url && invitation.state === "available") setReplaced(url);
    }).finally(() => setWriting(undefined));
  };
  if (!roomURL) return <InvitationAddressStatus channel={channel} />;

  const link = invite || undefined;
  const chooseAccess = room.access === "private" && room.hasPassword && manage;
  const showCode = supportsCode && (!busy || writing === owner) && (!codeFromInvitation || invitation.state === "available");
  // A reset stands beside the link it replaces, and names the code too when the code is made from the invitation.
  const resetsBoth = !!supportsCode && codeFromInvitation;
  const reset = room.access === "private" && !passwordLink && manage && available && (!busy || replacing) && invitation.state === "available" &&
    <ChannelInlineConfirm key={owner} icon="refresh" size="dense" quiet busy={replacing}
      label={t(resetsBoth ? "invite.room.resetBoth" : "invite.room.reset")} confirmLabel={t("invite.room.confirmReset")}
      question={t(resetsBoth ? "invite.room.resetNoteCode" : "invite.room.resetNote")} onConfirm={generate} />;
  // The owner's invitation keeps its row from the start. The first copy makes it, and a failed look-up offers a retry instead.
  const owned = room.access === "private" && !passwordLink && manage && available && invitation.state !== "failed";
  return <>
    {(link || owned) && <InvitationValue key={passwordLink ? "password" : "invitation"} primary className="c3-invitation-link" action={reset} glyph="link" value={link}
      placeholder={t(invitation.state === "missing" ? "invite.room.madeOnCopy" : "invite.room.loading")}
      reveal={invitation.state === "missing" ? { busy, run: generate } : undefined} label={t(passwordLink ? "invite.room.passwordLink"
      : room.access === "private" && room.hasPassword ? "invite.room.invitationLink" : "invite.room.link")}
      copyLabel={t(received ? "invite.room.forward" : "invite.room.copyInvitation")}>
      {link && replaced === link && <p role="status">{t("invite.room.resetDone")}</p>}
    </InvitationValue>}
    {room.access === "private" && !passwordLink && (!manage ? <p>{t(received ? "invite.room.received" : "invite.room.askOwner")}</p>
      : !available ? <p role="status">{t("invite.room.unavailable")}</p>
        : invitation.state === "failed" && <><p className="c3-settings-error" role="alert">{t("invite.room.failed")}</p>
          <ChannelAction icon="refresh" quiet label={t("common.retry")} onClick={() => setRetry(value => value + 1)} /></>)}
    {chooseAccess && <div className="lr-toggle c3-room-invitation-mode" role="group" aria-label={t("invite.room.linkType")}>
      <button type="button" className={includeInvite ? "is-selected" : undefined} aria-pressed={includeInvite}
        onClick={() => setIncludeInvite(true)}>{t("invite.room.passwordFree")}</button>
      <button type="button" className={!includeInvite ? "is-selected" : undefined} aria-pressed={!includeInvite}
        onClick={() => setIncludeInvite(false)}>{t("invite.room.passwordRequired")}</button>
    </div>}
    {/* Who the link lets in, and the way to change that. */}
    {manage && <div className="c3-invitation-access">
      <p>{joinCompleteSentences(lang, [passwordLink ? t("invite.room.passwordLinkNote") : room.access === "public" ? t("invite.room.publicNote")
        : room.hasPassword ? t("invite.room.passwordNote") : t("invite.room.privateNote"), room.hidden && t("invite.room.hiddenNote")])}</p>
      {onManageAccess && <Btn icon="lock" size="dense" quiet title="invite.room.accessSettings" cap="invite.room.accessSettings" disabled={!available || busy}
        onClick={() => { onClose(); onManageAccess(); }} />}
    </div>}
    {/* The other ways in fold behind the link, by how far they reach: first the link as a picture, drawn once the fold
        opens, and last the room code, which works only on this channel's home that friends reach by the link. */}
    {(showCode || link || replacing) && <InvitationMore link={link}>
      {showCode && <RoomInviteCode key={JSON.stringify([codeOwner, codeRequiresPassword, codeFromInvitation && invite])} channel={channel} roomId={room.id}
        requirePassword={codeRequiresPassword} />}
      {showCode && <p>{t("invite.room.codeScopeNote", { join: t("channel.previewPage.joinRoom") })}</p>}
    </InvitationMore>}
    {passwordLink && !manage && <p>{t("invite.room.passwordLinkNote")}</p>}
    <ChannelSettingsError error={error} />
  </>;
}
