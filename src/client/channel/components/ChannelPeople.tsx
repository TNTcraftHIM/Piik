import { memberName, duplicateMemberNames } from "../member-name";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { whenStill } from "../../ui/animation";
import type { ChannelController } from "../types";
import { useProfileAvatars, useProfileDirectory } from "../use-channel";
import type { ChannelUser as User, ChannelUserSummary } from "../protocol";
import { canHideFromPeople, displayProfile, onlineUserIds, presenceGroups, roomPresentUserIds } from "../presentation";
import "./channel-people.css";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { ChannelUser } from "./ChannelUser";
import { MemberCardHost, type MemberCardTarget } from "./MemberCard";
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

export const ChannelPeople = memo(function ChannelPeople({ channel, roomId, active, inert }: {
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
    return whenStill(panel.current, () => setRendered(false));
  }, [active, rendered]);
  const users = rendered ? state?.users : undefined;
  const listedUsers = useMemo(() => users?.filter(user => !user.unlisted), [users]);
  // Scoped presence already includes every listed member, including offline grants.
  const lookup = listedUsers && listedUsers.length === state?.channel.userCount ? null : query;
  const directory = useProfileDirectory(channel.queryProfiles, lookup, active && lookup ? listedUsers : undefined);
  const loadAvatars = active && !inert && connected && directory.settled;
  useEffect(() => {
    if (active && connected && lookup && directory.next === undefined) void directory.load();
  }, [active, lookup, connected]);
  return <aside ref={panel} id="c3-people" className="c3-people-panel" role="tabpanel" aria-labelledby="c3-people-tab" tabIndex={0} hidden={!active} inert={!active || inert || undefined}>
    <div ref={body} className="c3-people-body" onScroll={event => {
      if (active) scrollTop.current = event.currentTarget.scrollTop;
    }}>
      {listedUsers && <PeopleRows channel={channel} roomId={roomId} active={active && !inert}
        loadAvatars={loadAvatars} listed={listedUsers} directory={directory} />}
    </div>
  </aside>;
});

/** The rows on screen, and the ref that each row takes to be counted among them. */
function useRowsInView() {
  const [shown, setShown] = useState<readonly string[]>([]);
  const [mounted] = useState(() => new WeakSet<Element>());
  const observer = useRef<IntersectionObserver | null>(null);
  const row = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") return;
    const rows = observer.current ??= new IntersectionObserver(batch => {
      const entries = batch.filter(entry => mounted.has(entry.target));
      if (!entries.length) return;
      setShown(previous => {
        const next = new Set(previous);
        for (const { target, isIntersecting } of entries) next[isIntersecting ? "add" : "delete"](target.getAttribute("data-user-id")!);
        return [...next];
      });
    });
    mounted.add(node);
    rows.observe(node);
    const id = node.getAttribute("data-user-id");
    return () => {
      mounted.delete(node);
      rows.unobserve(node);
      setShown(previous => previous.includes(id!) ? previous.filter(other => other !== id) : previous);
    };
  }, [mounted]);
  return [shown, row] as const;
}

function PeopleRows({ channel, roomId, active, loadAvatars, listed, directory }: {
  active: boolean;
  channel: ChannelController; roomId: string; loadAvatars: boolean;
  listed: readonly ChannelUserSummary[]; directory: ReturnType<typeof useProfileDirectory>;
}) {
  const { t } = useCopy();
  const { state, self } = channel;
  const connected = channel.connection === "connected";
  const { loading, failed } = directory;
  const online = onlineUserIds(state);
  const inRoom = state ? roomPresentUserIds(state, roomId) : new Set<string>();
  const summaries = useMemo(() => new Map(state?.users.map(user => [user.id, user])), [state?.users]);
  const ids = useMemo(() => [...new Set([...listed.map(user => user.id), ...directory.ids])], [listed, directory.ids]);
  const [shown, shownRow] = useRowsInView();
  // Ref cleanup runs after render. A new directory can already have different readers.
  const current = useMemo(() => new Set(ids.filter(id => !summaries.get(id)?.unlisted)), [ids, summaries]);
  const visible = useMemo(() => typeof IntersectionObserver === "undefined"
    ? [...current] : shown.filter(id => current.has(id)), [current, shown]);
  useProfileAvatars(loadAvatars ? visible : undefined, channel.profiles, channel.loadProfiles);
  // A new identity can sort before the last cursor while the panel is closed.
  const missingAfterLastPage = directory.next === null && ids.length < (state?.channel.userCount ?? 0);
  const [here, elsewhere, offline] = presenceGroups(state, roomId, ids.flatMap(id => {
    const user = displayProfile(summaries.get(id), channel.profiles.get(id));
    return user && !user.unlisted ? [user] : [];
  }));
  const groups = [
    { label: t("channel.people.thisRoom"), users: here },
    { label: t("channel.people.online"), users: elsewhere },
    { label: t("channel.people.offline"), users: offline },
  ];
  const room = state?.channel.rooms.find(room => room.id === roomId);
  const [target, setTarget] = useState<MemberCardTarget | null>(null);
  if (target && !active) setTarget(null);
  const openMember = useCallback((id: string, trigger: HTMLButtonElement) => setTarget({ id, trigger }), []);
  const members = groups.flatMap(group => group.users);
  const duplicates = duplicateMemberNames(members);
  const row = (user: User) => {
    const isOnline = online.has(user.id);
    const displayName = memberName(user.id, user.name, duplicates.has(user.name));
    const hideAction = canHideFromPeople(state, self?.id, user)
      ? <OfflineMemberHideControl name={displayName}
        busy={channel.pending.has(`hide-offline:${user.id}`)}
        disabled={!connected}
        onHide={() => channel.hideOfflineMember(user.id)} />
      : undefined;
    return <ChannelUser key={user.id} rowRef={shownRow} id={user.id} name={displayName} avatar={user.avatar ?? undefined}
      self={user.id === self?.id} owner={user.id === room?.creatorId} channelOwner={user.id === state?.channel.ownerId} online={isOnline}
      onOpenMember={openMember}
      actions={hideAction} />;
  };
  return <>
    {groups.filter(group => group.users.length).map(group => <section className="c3-people-group" key={group.label} aria-label={group.label}>
      <h3 className="c3-section-label">{group.label}<span>{group === groups[2] ? Math.max(0, (state?.channel.userCount ?? 0) - new Set([...inRoom, ...online]).size) : group.users.length}</span></h3>
      <div className="c3-users">{group.users.map(row)}</div>
    </section>)}
    {target && <MemberCardHost channel={channel} roomId={roomId} target={target} onClose={() => setTarget(null)} />}
    {loading && <p role="status">{t("channel.people.loadingPeople")}</p>}
    {failed && <p className="c3-settings-error" role="alert">{t("channel.people.loadFailed")}</p>}
    {(failed || directory.next || missingAfterLastPage) && <Btn icon={failed ? "refresh" : "arrowDown"} quiet size="compact" busy={loading}
      disabled={!connected}
      title={{ text: failed ? t("common.retry") : t("channel.people.morePeople") }}
      cap={{ text: failed ? t("common.retry") : t("channel.people.morePeople") }}
      onClick={directory.load} />}
  </>;
}
