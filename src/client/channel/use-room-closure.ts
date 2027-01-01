import { useEffect, useRef, useState } from "react";
import type { CopyKey } from "../ui/copy";
import { diagnoseChannelFact, type ChannelHelpTopic } from "../ui/diagnosis";
import { browserRoomStorage } from "./browser-hosting";
import { offlineRoomStatus } from "./presentation";
import { roomOffline, type ChannelRoom } from "./protocol";
import { roomHolders } from "./room-archives";
import type { ChannelController } from "./types";

/** What a closed room tells this person, on its page and in its settings alike. */
export interface RoomClosure {
  state: "opening" | "unopened" | "offline";
  /** The App or server the sentences speak of, when that is not this browser. */
  holder?: CopyKey;
  message: CopyKey;
  next?: CopyKey;
  /** This person's share or voice there ended with the wait for the room. */
  shareEnded?: boolean;
  voiceEnded?: boolean;
  guide?: ChannelHelpTopic;
  /** This browser holds the room and can host it again. */
  reopen: boolean;
}

/** The answer to a question asked once per key: undefined until it comes, null when there is none. */
function useAnswer<T>(key: string | undefined, ask: (signal: AbortSignal) => Promise<T>): T | null | undefined {
  const [answer, setAnswer] = useState<{ key: string; value: T | null }>();
  const question = useRef(ask);
  question.current = ask;
  useEffect(() => {
    if (key === undefined) { setAnswer(undefined); return; }
    const asking = new AbortController();
    const settle = (value: T | null) => { if (!asking.signal.aborted) setAnswer({ key, value }); };
    void question.current(asking.signal).then(value => settle(value ?? null), () => settle(null));
    return () => asking.abort();
  }, [key]);
  return key === undefined ? null : answer?.key === key ? answer.value : undefined;
}

/** Why a room is closed and what this person can do about it. What this browser could not open comes first, then the
 *  reason its App or the site gives, then the line for a room that is simply offline. */
export function useRoomClosure(channel: ChannelController, room: ChannelRoom | undefined): RoomClosure | null {
  const roomId = room?.id ?? "", site = channel.state?.channel;
  const offline = room && roomOffline(room) ? offlineRoomStatus(channel, room) : undefined;
  const failure = offline && channel.roomOpenFailures.get(roomId);
  const asking = offline && !failure && channel.connection === "connected";
  const localHost = asking && typeof indexedDB !== "undefined" ? offline.localHost : undefined;
  const holders = asking ? roomHolders(channel, roomId) : [];
  const identity = [site?.id, channel.self?.id, channel.sessionId, roomId];
  // An offline room may have been deliberately stopped. Check its key without opening a writer.
  const stored = useAnswer(localHost && JSON.stringify(identity),
    async () => (await browserRoomStorage(localHost!.channelId, localHost!.userId)).hasRoom(roomId));
  const answer = useAnswer(holders.length ? JSON.stringify([...identity, holders, channel.appPort]) : undefined,
    signal => channel.nativeRoomOpenFailure(roomId, signal));
  if (!offline) return null;
  if (channel.pending.has(`reopen:${roomId}`)) return { state: "opening", message: "room.entry.opening", reopen: false };
  const reason = failure ?? answer?.reason;
  const diagnosis = reason && diagnoseChannelFact({ area: "roomOpen", failure: reason });
  const reopen = !!stored, ended = { shareEnded: channel.endedShareRooms?.has(roomId), voiceEnded: channel.endedVoiceRooms?.has(roomId) };
  if (diagnosis) {
    return { state: "unopened", message: diagnosis.message, next: diagnosis.next, guide: diagnosis.topic, reopen, ...ended,
      holder: failure ? undefined : answer?.holder === "app" ? "room.unopened.localOperator"
        : site?.hostingMode === "hosted" ? "room.unopened.siteServer" : "room.unopened.domainOperator" };
  }
  const checking = stored === undefined || answer === undefined;
  return { state: "offline", reopen, ...ended, message: reopen || checking ? "room.offline.unavailable" : offline.message,
    guide: asking && !reopen && !checking ? "offline" : undefined };
}
