import { memberName, duplicateMemberNames } from "../member-name";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import type { ChannelController } from "../types";
import { useProfileAvatars, useProfileDirectory } from "../use-channel";
import type { ChannelUser as User, ChannelUserSummary } from "../protocol";
import { canHideFromPeople, displayProfile, onlineUserIds, roomPresentUserIds } from "../presentation";
import "./channel-people.css";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { ChannelUser } from "./ChannelUser";
import { MemberCardHost, type MemberCardTarget } from "./MemberCard";
import { matchingMentionUsers } from "./ChannelMentionSuggestions";
import { isDismissKey } from "../../ui/shortcut-key";
import { MAX_USER_NAME_UNITS } from "../../../shared/core-limits";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";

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

export const ChannelPeople = memo(function ChannelPeople({ channel, roomId, active, inert, tools }: {
  channel: ChannelController; roomId: string; active: boolean; inert?: boolean;
  /** The panel's head, where People keeps its search toggle while it is the open page. */
  tools?: HTMLElement | null;
}) {
  const { state, self } = channel;
  const connected = channel.connection === "connected";
  const [connectionState, setConnectionState] = useState({ connected, epoch: 0 });
  if (connectionState.connected !== connected) {
    setConnectionState({ connected, epoch: connected ? connectionState.epoch + 1 : connectionState.epoch });
  }
  const query = useMemo(() => ({}), [state?.channel.id, self?.id, channel.sessionId, state?.channel.directoryVersion, connectionState.epoch]);
  const { t } = useCopy();
  const scope = `${state?.channel.id}:${self?.id}:${channel.sessionId}`;
  // Search is seldom needed, so its field opens from the head on request and closing it returns to the whole list.
  const [search, setSearch] = useState({ scope, open: false, text: "" });
  if (search.scope !== scope) setSearch({ scope, open: false, text: "" });
  const searchText = search.scope === scope ? search.text.trim() : "";
  const searchField = useRef<HTMLInputElement>(null);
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
  // A directory that is all here is searched here; a larger one asks the server, page by page as the list does.
  // A search longer than any name matches no one, so it is not sent.
  const searchQuery = useMemo(() => searchText && lookup && searchText.normalize("NFC").length <= MAX_USER_NAME_UNITS
    ? { query: searchText } : null, [searchText, lookup]);
  const directoryQuery = searchText ? searchQuery : lookup;
  const directory = useProfileDirectory(channel.queryProfiles, directoryQuery, active && !searchText && lookup ? listedUsers : undefined);
  const loadAvatars = active && connected && directory.settled;
  useEffect(() => {
    if (active && connected && directoryQuery && directory.next === undefined) void directory.load();
  }, [active, directoryQuery, connected]);
  const listed = useMemo(() => searchText && listedUsers ? matchingMentionUsers(listedUsers, searchText) : listedUsers,
    [listedUsers, searchText]);
  return <aside ref={panel} id="c3-people" className="c3-people-panel" role="tabpanel" aria-labelledby="c3-people-tab" tabIndex={0} hidden={!active} inert={!active || inert || undefined}>
    {active && tools && createPortal(<Btn icon="search" quiet size="dense" textTooltip title="channel.people.search"
      expanded={search.open} controls="c3-people-search" onClick={() => {
        // The field takes focus within the press, so a touch keyboard opens with it.
        flushSync(() => setSearch({ scope, open: !search.open, text: "" }));
        if (!search.open) searchField.current?.focus();
      }} />, tools)}
    <div role="search" id="c3-people-search" className="c3-people-search" hidden={!search.open}>
      <label className="lr-input"><Glyph name="search" size={18} />
        <input ref={searchField} type="search" value={search.text} placeholder={t("channel.people.search")} aria-label={t("channel.people.search")}
          autoComplete="off" spellCheck={false} enterKeyHint="search"
          onChange={event => setSearch({ scope, open: true, text: event.currentTarget.value })}
          onKeyDown={event => {
            // Escape clears a search, then closes it, before it reaches the pane; while an input method composes, the key is its own.
            if (!isDismissKey(event.nativeEvent)) return;
            event.preventDefault(); event.stopPropagation();
            setSearch({ scope, open: !!search.text, text: "" });
            if (!search.text) tools?.querySelector("button")?.focus();
          }} />
      </label>
    </div>
    <div ref={body} className="c3-people-body" onScroll={event => {
      if (active) scrollTop.current = event.currentTarget.scrollTop;
    }}>
      {listed && <PeopleRows channel={channel} roomId={roomId} active={active && !inert}
        loadAvatars={loadAvatars} listed={listed} directory={directory} searching={!!searchText} />}
    </div>
  </aside>;
});

function PeopleRows({ channel, roomId, active, loadAvatars, listed, directory, searching }: {
  active: boolean; searching: boolean;
  channel: ChannelController; roomId: string; loadAvatars: boolean;
  listed: readonly ChannelUserSummary[]; directory: ReturnType<typeof useProfileDirectory>;
}) {
  const { t } = useCopy();
  const { state, self } = channel;
  const connected = channel.connection === "connected";
  const { loading, failed, settled } = directory;
  const online = onlineUserIds(state);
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
  const missingAfterLastPage = !searching && directory.next === null && ids.length < (state?.channel.userCount ?? 0);
  for (const id of ids) {
    const user = displayProfile(summaries.get(id), channel.profiles.get(id));
    if (user && !user.unlisted) groups[inRoom.has(id) ? 0 : online.has(id) ? 1 : 2].users.push(user);
  }
  const room = state?.channel.rooms.find(room => room.id === roomId);
  const [target, setTarget] = useState<MemberCardTarget | null>(null);
  if (target && !active) setTarget(null);
  const openMember = useCallback((id: string, trigger: HTMLElement) => setTarget({ id, trigger }), []);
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
    return <ChannelUser key={user.id} id={user.id} name={displayName} avatar={user.avatar ?? undefined}
      self={user.id === self?.id} owner={user.id === room?.creatorId} channelOwner={user.id === state?.channel.ownerId} online={isOnline}
      onOpenMember={openMember}
      actions={hideAction} />;
  };
  return <>
    {groups.filter(group => group.users.length).map(group => <section className="c3-people-group" key={group.label} aria-label={group.label}>
      <h3 className="c3-section-label">{group.label}<span>{group === groups[2] && !searching ? Math.max(0, (state?.channel.userCount ?? 0) - new Set([...inRoom, ...online]).size) : group.users.length}</span></h3>
      <div className="c3-users">{group.users.map(row)}</div>
    </section>)}
    {target && <MemberCardHost channel={channel} roomId={roomId} target={target} onClose={() => setTarget(null)} />}
    {searching && settled && !members.length && !loading && !failed && <p className="c3-people-empty" role="status">{t("channel.people.noMatches")}</p>}
    {loading && <p role="status">{t("channel.people.loadingPeople")}</p>}
    {failed && <p role="status">{t("channel.people.loadFailed")}</p>}
    {(failed || directory.next || missingAfterLastPage) && <Btn icon={failed ? "refresh" : "arrowDown"} quiet size="compact" busy={loading}
      disabled={!connected}
      title={{ text: failed ? t("common.retry") : t("channel.people.morePeople") }}
      cap={{ text: failed ? t("common.retry") : t("channel.people.morePeople") }}
      onClick={directory.load} />}
  </>;
}
