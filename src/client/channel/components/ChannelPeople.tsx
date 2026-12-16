import { memberName, duplicateMemberNames } from "../member-name";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import type { ChannelController } from "../types";
import { useProfileAvatars, useProfileDirectory } from "../use-channel";
import { can, type ChannelUser as User, type ChannelUserSummary } from "../protocol";
import { displayProfile, onlineUserIds, roomPresentUserIds } from "../presentation";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import "./channel-people.css";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { ChannelUser } from "./ChannelUser";
import { ChannelImageDialog } from "./ChannelImageDialog";
import { ChannelIdentityMark } from "./ChannelIdentity";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

function OfflineMemberHideControl({ name, busy, disabled, onHide }: {
  name: string; busy: boolean; disabled: boolean; onHide(): Promise<void>;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const submitted = useRef<{ trigger: HTMLButtonElement; result: Promise<void> } | null>(null);
  const controlRef = useCallback((control: HTMLDivElement | null) => {
    if (!control) return;
    return () => {
      const action = submitted.current;
      submitted.current = null;
      const page = control.ownerDocument;
      if (!action || page.activeElement !== action.trigger) return;
      const panel = control.closest<HTMLElement>("#c3-people");
      if (!panel || panel.inert) return;
      const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>(".c3-person-hide-control button"));
      const following = buttons.slice(buttons.indexOf(action.trigger) + 1);
      // The directory update can remove the row before the server replies.
      const focus = new AbortController();
      page.addEventListener("focusin", () => focus.abort(), { once: true, signal: focus.signal });
      void action.result.then(() => {
        if (focus.signal.aborted || page.activeElement !== page.body || !panel.isConnected || panel.inert) return;
        const next = following.find(button => panel.contains(button) && !button.matches(':disabled, [aria-disabled="true"]'));
        (next ?? page.getElementById("c3-people-tab"))?.focus();
      }, () => {}).finally(() => focus.abort());
    };
  }, []);
  // Hiding keeps the member and ends when they return, so it acts at once.
  return <div ref={controlRef} className="c3-person-hide-control">
    <Btn icon="eyeOff" size="dense" quiet textTooltip title={{ text: t("channel.people.hideOfflineLabel", { name }) }}
      busy={busy} disabled={disabled || busy} onClick={event => {
        const trigger = event?.currentTarget;
        void run(() => {
          const result = onHide();
          if (trigger && trigger.ownerDocument.activeElement === trigger) {
            const action = { trigger, result };
            submitted.current = action;
            void result.catch(() => { if (submitted.current === action) submitted.current = null; });
          }
          return result;
        });
      }} />
    <ChannelSettingsError error={error} />
  </div>;
}

export const ChannelPeople = memo(function ChannelPeople({ channel, roomId, active, inert, onOpenRoom }: {
  onOpenRoom?(id: string): void;
  channel: ChannelController; roomId: string; active: boolean; inert?: boolean;
}) {
  const { state, self } = channel;
  const connected = channel.connection === "connected";
  const [connectionState, setConnectionState] = useState({ connected, epoch: 0 });
  if (connectionState.connected !== connected) {
    setConnectionState({ connected, epoch: connected ? connectionState.epoch + 1 : connectionState.epoch });
  }
  const query = useMemo(() => ({}), [state?.channel.id, self?.id, channel.sessionId, state?.channel.directoryVersion, connectionState.epoch]);
  const panel = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  const [rendered, setRendered] = useState(active);
  if (active && !rendered) setRendered(true);
  useLayoutEffect(() => {
    scrollTop.current = 0;
    if (body.current) body.current.scrollTop = 0;
  }, [state?.channel.id, self?.id, channel.sessionId]);
  useLayoutEffect(() => {
    if (active) {
      if (body.current) body.current.scrollTop = scrollTop.current;
      return;
    }
    if (!rendered) return;
    // Keep rows through the exit transition, then release them without losing the cursor.
    const animations = panel.current?.getAnimations?.() ?? [];
    if (!animations.length) { setRendered(false); return; }
    let closing = true;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (closing) setRendered(false);
    });
    return () => { closing = false; };
  }, [active, rendered]);
  const users = rendered ? state?.users : undefined;
  const listedUsers = useMemo(() => users?.filter(user => !user.unlisted), [users]);
  // Scoped presence already includes every listed member, including offline grants.
  const lookup = listedUsers && listedUsers.length === state?.channel.userCount ? null : query;
  const directory = useProfileDirectory(channel.queryProfiles, lookup, active && lookup ? listedUsers : undefined);
  const loadAvatars = active && connected && (!lookup || directory.next !== undefined || directory.failed);
  useEffect(() => {
    if (active && connected && lookup && directory.next === undefined) void directory.load();
  }, [active, lookup, connected]);
  return <aside ref={panel} id="c3-people" className="c3-people-panel" role="tabpanel" aria-labelledby="c3-people-tab" tabIndex={0} hidden={!active} inert={!active || inert || undefined}>
    <div ref={body} className="c3-people-body" onScroll={event => {
      if (active) scrollTop.current = event.currentTarget.scrollTop;
    }}>
      {listedUsers && <PeopleRows channel={channel} roomId={roomId} active={active && !inert} onOpenRoom={onOpenRoom}
        loadAvatars={loadAvatars} listed={listedUsers} directory={directory} />}
    </div>
  </aside>;
});

function PeopleRows({ channel, roomId, active, loadAvatars, listed, directory, onOpenRoom }: {
  onOpenRoom?(id: string): void;
  active: boolean;
  channel: ChannelController; roomId: string; loadAvatars: boolean;
  listed: readonly ChannelUserSummary[]; directory: ReturnType<typeof useProfileDirectory>;
}) {
  const { t } = useCopy();
  const { state, self } = channel;
  const connected = channel.connection === "connected";
  const { loading, failed } = directory;
  const online = onlineUserIds(state);
  const sessionUsers = new Set(state?.sessions.map(session => session.userId) ?? []);
  const inRoom = state ? roomPresentUserIds(state, roomId) : new Set<string>();
  const groups: { label: string; users: User[] }[] = [
    { label: t("channel.people.thisRoom"), users: [] },
    { label: t("channel.people.online"), users: [] },
    { label: t("channel.people.offline"), users: [] },
  ];
  const summaries = useMemo(() => new Map(state?.users.map(user => [user.id, user])), [state?.users]);
  const ids = useMemo(() => [...new Set([...listed.map(user => user.id), ...directory.ids])], [listed, directory.ids]);
  useProfileAvatars(loadAvatars ? ids : undefined, channel.profiles, channel.loadProfiles);
  // A new identity can sort before the last cursor while the panel is closed.
  const missingAfterLastPage = directory.next === null && ids.length < (state?.channel.userCount ?? 0);
  for (const id of ids) {
    const user = displayProfile(summaries.get(id), channel.profiles.get(id));
    if (user && !user.unlisted) groups[inRoom.has(id) ? 0 : online.has(id) ? 1 : 2].users.push(user);
  }
  const room = state?.channel.rooms.find(room => room.id === roomId);
  const [target, setTarget] = useState<{ id: string; trigger: HTMLButtonElement; preview?: boolean } | null>(null);
  const openMember = useCallback((id: string, trigger: HTMLButtonElement) => setTarget({ id, trigger }), []);
  const members = groups.flatMap(group => group.users);
  const selected = active && target ? members.find(user => user.id === target.id) : undefined;
  useLayoutEffect(() => {
    if (target && (!selected || !target.trigger.isConnected || target.preview && !selected.avatar)) setTarget(null);
  }, [target, selected]);
  const canHideOffline = can(state?.channel, "manage_site");
  const duplicates = duplicateMemberNames(members);
  const row = (user: User) => {
    const isOnline = online.has(user.id);
    const displayName = memberName(user.id, user.name, duplicates.has(user.name));
    const hideAction = canHideOffline && !sessionUsers.has(user.id) && !inRoom.has(user.id)
      && user.id !== state?.channel.ownerId && user.id !== self?.id
      ? <OfflineMemberHideControl name={displayName}
        busy={channel.pending.has(`hide-offline:${user.id}`)}
        disabled={!connected}
        onHide={() => channel.hideOfflineMember(user.id)} />
      : undefined;
    return <ChannelUser key={user.id} id={user.id} name={displayName} avatar={user.avatar ?? undefined}
      self={user.id === self?.id} owner={user.id === room?.creatorId} online={isOnline}
      onOpenMember={openMember}
      actions={hideAction} />;
  };
  return <>
    {groups.filter(group => group.users.length).map(group => <section className="c3-people-group" key={group.label} aria-label={group.label}>
      <h3 className="c3-section-label">{group.label}<span>{group === groups[2] ? Math.max(0, (state?.channel.userCount ?? 0) - new Set([...inRoom, ...online]).size) : group.users.length}</span></h3>
      <div className="c3-users">{group.users.map(row)}</div>
    </section>)}
    {/* A modal closes the popover. Keep the image with the member row that opened it. */}
    {selected && target && state && (target.preview ? selected.avatar && <ChannelImageDialog
      src={selected.avatar} name={t("channel.user.avatar", { name: memberName(selected.id, selected.name, true) })}
      onClose={() => setTarget(null)} /> : <MemberCard key={selected.id} user={selected} trigger={target.trigger}
      state={state} self={self?.id === selected.id} online={online.has(selected.id)} owner={room?.creatorId === selected.id}
      onPreviewAvatar={() => { target.trigger.focus({ preventScroll: true }); setTarget({ ...target, preview: true }); }}
      onOpenRoom={onOpenRoom} onClose={() => setTarget(null)} />)}
    {loading && <p role="status">{t("channel.people.loadingPeople")}</p>}
    {failed && <p role="status">{t("channel.people.loadFailed")}</p>}
    {(failed || directory.next || missingAfterLastPage) && <Btn icon={failed ? "refresh" : "arrowDown"} quiet size="compact" busy={loading}
      disabled={!connected}
      title={{ text: failed ? t("common.retry") : t("channel.people.morePeople") }}
      cap={{ text: failed ? t("common.retry") : t("channel.people.morePeople") }}
      onClick={directory.load} />}
  </>;
}

function MemberCard({ user, trigger, state, self, online, owner, onPreviewAvatar, onClose, onOpenRoom }: {
  user: User; trigger: HTMLButtonElement; state: NonNullable<ChannelController["state"]>;
  self: boolean; online: boolean; owner: boolean; onPreviewAvatar(): void; onClose(): void; onOpenRoom?(id: string): void;
}) {
  const { t } = useCopy();
  const anchor = useMemo(() => ({ current: trigger }), [trigger]);
  const panel = useRef<HTMLDivElement>(null);
  const panelRef = useAnchoredPopover(anchor, panel, { side: "below", align: "end", closeWhenAnchorClipped: true });
  useLayoutEffect(() => { panel.current!.showPopover({ source: trigger }); }, [trigger]);
  const name = memberName(user.id, user.name, true);
  const sessions = new Set(state.sessions.filter(session => session.userId === user.id && session.online).map(session => session.id));
  const rooms = state.channel.rooms.filter(room => can(room, "read") && room.available
    && room.participantSessionIds.some(id => sessions.has(id)));
  return <div ref={panelRef} popover="auto" role="dialog" aria-label={name} className="lr-floating-surface c3-member-card"
    onToggle={event => { if (event.target === event.currentTarget && !event.currentTarget.matches(":popover-open")) onClose(); }}>
    <ChannelUser id={user.id} name={name} avatar={user.avatar ?? undefined} online={online} self={self} owner={owner} onPreviewAvatar={onPreviewAvatar}
      description={[t(online ? "channel.people.online" : "channel.people.offline"), owner && t("channel.user.roomOwner")].filter(Boolean).join(" · ")} />
    {rooms.map(room => {
      const label = <><ChannelIdentityMark icon={room.icon} size={18} /><span>{room.name}</span></>;
      return onOpenRoom
        ? <button key={room.id} type="button" className="lr-btn is-compact is-quiet" onClick={() => { onClose(); onOpenRoom(room.id); }}>{label}</button>
        : <span key={room.id}>{label}</span>;
    })}
  </div>;
}
