import type { ChannelSnapshot } from "../../src/client/channel/protocol";
import { SourceFollowing } from "../../src/client/channel/source-following";
import type { ChannelController } from "../../src/client/channel/types";

/** One page's real record of what it follows, taken through the states of its rooms in the session's order. A source plays
    here from the state that subscribes to it until the one that no longer lists it, and a named screen is watched at once. */
export function followedPage() {
  const playing = new Set<string>();
  let local: ReadonlySet<string> | undefined;
  const following = new SourceFollowing(id => playing.has(id), id => playing.has(id), () => false, id => !!local?.has(id));
  let previous: ChannelSnapshot | undefined;
  return {
    following,
    /** The channel with what the page shows of its follows at this state. */
    show(channel: ChannelController): ChannelController {
      const state = channel.state!;
      local = channel.localScreens;
      const joined = new Set([...state.subscriptions, ...state.watchSubscriptions.map(subscription => subscription.id)]);
      for (const id of joined) playing.add(id);
      const { nextScreens } = following.observeSnapshot(state, previous);
      const present = new Set([...state.publications, ...state.watchActivities].map(source => source.id));
      for (const id of playing) if (!present.has(id)) playing.delete(id);
      for (const { id } of nextScreens) playing.add(id);
      const view = { missingSources: following.missingSources(state), waitingWatchPages: following.waitingPages() };
      for (const [id, waiting] of following.waitingSources())
        following.settleWait(id, waiting, { present: present.has(id), joined: joined.has(id), playing: playing.has(id) }, state, previous);
      previous = state;
      return { ...channel, ...view };
    },
  };
}
