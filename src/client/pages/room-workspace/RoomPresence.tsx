import { useCallback, useMemo, useState, type ComponentProps } from "react";
import { ChannelConversation } from "../../channel/components/ChannelConversation";
import { ChannelCouch } from "../../channel/components/ChannelCouch";
import { ChannelJoinVoice } from "../../channel/components/ChannelJoinVoice";
import { ChannelRoomEntry } from "../../channel/components/ChannelRoomEntry";
import { ChannelVoiceDock } from "../../channel/components/ChannelVoiceDock";
import { MemberCardHost, type MemberCardTarget } from "../../channel/components/MemberCard";
import { listeningUserIds, presenceGroups, roomPeople } from "../../channel/presentation";
import { can, type ChannelRoom, type ChannelUser } from "../../channel/protocol";
import { actionPending, type ChannelController } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import { hasPeerTransport } from "../../webrtc/availability";
import type { RoomVoice } from "./use-room-voice";

// What the room tool carries between the page and its own window: the couch, the conversation and the voice dock.

/** The people on the selected room's couch, with the voices this viewer hears. */
export function RoomCouch({ channel, roomId, compact }: {
  channel: ChannelController;
  roomId: string;
  compact: boolean;
}) {
  const { state, self, sessionId, streams } = channel;
  return <ChannelCouch compact={compact} className="c3-room-company" people={state ? roomPeople(state, roomId, channel.profiles, channel) : []}
    selfUserId={self?.id ?? null} session={channel.interactionsByRoom.get(roomId) ?? null}
    listening={{ users: listeningUserIds(state, sessionId, streams, roomId), controls: channel }} />;
}

/** A room's conversation can send while this viewer reads the room and it is available on a live connection. */
export function canSendIn(room: ChannelRoom | undefined, connected: boolean): boolean {
  return connected && !!room && can(room, "read") && room.available;
}

/** The selected room's conversation, with the room's entry above it while this viewer may enter but not yet read. */
export function RoomConversation({ channel, room, roomKey, connected, floating, pinned, hidden, covered, mentionRequest, onMentionRequestHandled }: {
  channel: ChannelController;
  room: ChannelRoom | undefined;
  /** The lifetime key of the room within this viewer's session. */
  roomKey: string;
  connected: boolean;
  floating: boolean;
  pinned: boolean;
  covered: boolean;
  hidden: boolean;
  /** A person to mention, asked for from their card. */
  mentionRequest?: Pick<ChannelUser, "id" | "name">;
  onMentionRequestHandled?(): void;
}) {
  const { state, self } = channel;
  const roomId = room?.id ?? "";
  const canSend = canSendIn(room, connected);
  const busy = (action: string) => actionPending(channel.pending, action, roomId);
  const canEditChat = can(room, "read") ? channel.editMessage : undefined;
  const editChatMessage = useMemo(() => canEditChat
    ? (id: string, message: { seq: number; id: string }, text: string, mentions: Parameters<NonNullable<typeof channel.editMessage>>[4]) =>
      canEditChat(id, message.seq, message.id, text, mentions)
    : undefined, [canEditChat]);
  const [member, setMember] = useState<MemberCardTarget | null>(null);
  if (member && hidden) setMember(null);
  const openMember = useCallback((id: string, trigger: HTMLButtonElement, anchor?: HTMLButtonElement) => setMember({ id, trigger, anchor }), []);
  return <>{room?.available && !can(room, "read") && <ChannelRoomEntry key={roomKey} channel={channel} room={room} />}
    <ChannelConversation directoryVersion={state?.channel.directoryVersion} roomId={roomId} bindingId={room?.delivery?.bindingId} messages={channel.messagesByRoom[roomId] ?? []}
    users={state?.users ?? []} profiles={channel.profiles} queryProfiles={channel.queryProfiles} loadProfiles={channel.loadProfiles}
    authorized={room ? can(room, "read") : undefined} canSend={canSend} sendingMessages={channel.sendingByRoom[roomId]}
    attachments={channel.attachments} available={canSend}
    history={channel.historyByRoom[roomId]} loadingHistory={busy("history")} runtimeRetry={channel.runtimeRetry}
    onHistory={channel.loadHistory} onLatest={channel.loadLatestHistory} onLeave={channel.leaveHistory}
    findUnreadMessage={room?.historyLineage ? channel.findUnreadMessage : undefined}
    onMessage={channel.loadMessage} onRead={channel.markRead} unreadAfter={channel.readByRoom[roomId]} lastMessageSeq={room?.lastMessageSeq} selfUserId={self?.id}
    onEditMessage={editChatMessage} byPresence={users => presenceGroups(state, roomId, users).flat()}
    onDeleteMessage={can(room, "read") ? channel.deleteMessage : undefined}
    canModerate={can(room, "moderate")} pending={channel.pending}
    historyChanges={channel.historyChangesByRoom[roomId]}
    interaction={channel.interactionsByRoom.get(roomId) ?? null}
    onDiscardSend={channel.discardMessageRetry} floating={floating} pinned={pinned} hidden={hidden} covered={covered} onOpenMember={openMember}
    mentionRequest={mentionRequest} onMentionRequestHandled={onMentionRequestHandled} />
    {member && <MemberCardHost channel={channel} roomId={roomId} target={member} onClose={() => setMember(null)} />}</>;
}

/** The offer to join the selected room's voice, until this viewer talks there. */
export function RoomVoiceJoin({ channel, voice, room, connected }: {
  channel: ChannelController;
  voice: RoomVoice;
  room: ChannelRoom | undefined;
  connected: boolean;
}) {
  const { t } = useCopy();
  const busy = actionPending(channel.pending, "voice", room?.id ?? "");
  if (!room || !can(room, "read") || voice.joined && !busy || channel.pendingVoiceReadmission?.().includes(room.id)) return null;
  return <section className="c3-voice-entry" aria-label={t("channel.previewPage.voiceInThisRoom")}>
    <div className="c3-voice-entry-room"><small>{t("channel.previewPage.currentRoom")}</small><strong title={room.name}>{room.name}</strong></div>
    <ChannelJoinVoice disabled={!connected || !room.available || !hasPeerTransport()} busy={busy}
      unavailable={!connected ? "screen.actionAfterReconnect" : !room.available ? "screen.actionWhenRoomOnline" : undefined}
      error={voice.joinError} room={voice.intent ? room.name : undefined}
      onJoin={() => voice.joinRoom(false)}
      onJoinListenOnly={() => voice.joinRoom(true)} onDismiss={voice.dismissJoinError} />
  </section>;
}

/** The voice dock, under the offer to join the selected room where that offer has no place of its own. */
export function RoomVoiceDock({ joinApart, room, connected, voice, ...dock }: ComponentProps<typeof RoomVoiceJoin> &
  Pick<ComponentProps<typeof ChannelVoiceDock>, "density" | "shortcuts" | "onSettings" | "onOpenConnections" | "onBrowse"> & {
  joinApart?: boolean;
}) {
  return <>
    {!joinApart && <RoomVoiceJoin channel={dock.channel} voice={voice} room={room} connected={connected} />}
    <ChannelVoiceDock {...dock} directRoomId={voice.focus} browsingRoomId={room?.id ?? ""} renderingBySpeaker={voice.renderingBySpeaker} />
  </>;
}
