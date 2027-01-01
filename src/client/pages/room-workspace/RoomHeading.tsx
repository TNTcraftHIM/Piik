import { useLayoutEffect, useState, type ReactNode, type Ref } from "react";
import { Tooltip } from "../../components/living/Tooltip";
import { ChannelRoomInvitation } from "../../channel/components/ChannelRoomInvitation";
import type { ChannelRoom } from "../../channel/protocol";
import type { ChannelController } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import { observeTitleFit } from "../../ui/title-fit";
import type { WorkspaceLayout } from "./use-workspace-layout";
import "./room-heading.css";

// A long title ends in an ellipsis before the bar's actions give up their words: what a room is called does not change
// them, only a bar that leaves the title less than this many em. App goes first, its icon carries its state; Invite
// keeps its word longest, since a link icon alone reads as copying (visual language, Space Priority).
const TITLE_EM = 6;
const headerSteps = [["condensed", TITLE_EM], ["nameOnly", TITLE_EM], ["appIcon", TITLE_EM], ["inviteIcon", TITLE_EM]] as const;

/** The room's heading: its name with what acts on the room beside it, the invitation and the room tool. The room list's
    toggle also sits in the room list, so the page builds it and the heading places it on a phone. */
export function RoomHeading({ channel, room, unlisted, incomingURL, form: { phone }, list: { open, scrim, triggerGlimpse }, listToggle, toolHome,
  companionShown = false, invitationRequested, onInvitationOpened, onManageAccess }: {
  channel: ChannelController;
  room: ChannelRoom | undefined;
  /** The address names a room this person has no row for. */
  unlisted: boolean;
  incomingURL?: string;
  form: WorkspaceLayout["form"];
  list: WorkspaceLayout["roomList"];
  listToggle: ReactNode;
  /** Where the room tool's trigger stands beside the name, while there is a room for it to open or a window it controls. */
  toolHome?: Ref<HTMLDivElement>;
  /** Whether the right companion column is open, so the title re-measures when the tracking divider shifts. */
  companionShown?: boolean;
  /** A room just created asks for its invitation once nothing covers it. */
  invitationRequested: boolean;
  onInvitationOpened(): void;
  onManageAccess(roomId: string): void;
}) {
  const { t, lang } = useCopy();
  const title = room?.name ?? (unlisted ? t("channel.previewPage.openRoom") : t("channel.previewPage.roomsOverview"));
  // The channel's address brings a friend to this overview, so it is offered only while a public room is there for
  // them. A private room, hidden or not, is reached by its own invitation.
  const welcoming = !room && !unlisted && channel.state?.channel.rooms.some(listed => listed.available && listed.access === "public");
  const [heading, setHeading] = useState<HTMLDivElement | null>(null);
  // The header keeps one row: from its full form it takes each step in turn until its title fits (visual language,
  // Space Priority). The title is the room's name, or the channel's where a phone's open room list hides the room's.
  // The steps are measured on the bar, which they change.
  useLayoutEffect(() => {
    const bar = heading?.parentElement, view = heading?.ownerDocument.defaultView;
    const name = heading?.querySelector<HTMLElement>(".c3-room-name h2");
    const channelName = bar?.querySelector<HTMLElement>(".c3-site-name > strong");
    const identity = bar?.querySelector<HTMLElement>(".c3-site-identity");
    const toolbar = bar?.querySelector<HTMLElement>(".c3-global-tools");
    const companionBar = bar?.querySelector<HTMLElement>(".c3-companion-bar");
    if (!heading || !bar || !view || !name || !toolbar) return;
    const siblings = [heading, ...(identity ? [identity] : []), toolbar, ...(companionBar ? [companionBar] : [])];
    return observeTitleFit(view, [[bar, channelName ? [name, channelName] : [name], ...siblings]], headerSteps);
  }, [heading, title, lang, phone, open, companionShown, channel.state?.channel?.name]);
  return <div ref={setHeading} className="c3-room-heading">
    {phone
      ? <span className="c3-pane-navigation lr-embedded-actions">{listToggle}</span>
      : <span className="c3-room-list-nav-entry lr-embedded-actions" {...triggerGlimpse}>{listToggle}</span>}
    <div className="c3-room-name" inert={scrim || undefined}>
      {room ? <ChannelRoomInvitation key={room.id} channel={channel} room={room} incomingURL={incomingURL}
        onManageAccess={() => onManageAccess(room.id)} openRequested={invitationRequested} onOpened={onInvitationOpened} />
        : welcoming && <ChannelRoomInvitation channel={channel} room={null} />}
      <Tooltip className="c3-room-title" overflow={{ text: title, selector: "h2" }}><h2>{title}</h2></Tooltip>
      {toolHome && <div ref={toolHome} className="c3-standing-room-tools" />}
    </div>
  </div>;
}
