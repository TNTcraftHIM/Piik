import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RemovableRoomPage } from "../../channel/protocol";
import type { ChannelController } from "../../channel/types";

type Room = RemovableRoomPage["rooms"][number];
interface Listing {
  session: string;
  open: boolean;
  rows: Room[];
  next?: string | null;
  pending?: boolean;
  error?: boolean;
}

export function useRemovableDirectory(channel: ChannelController, session: string) {
  const total = channel.state?.channel.removableRoomCount;
  const [list, setList] = useState<Listing>({ session, open: false, rows: [] });
  const request = useRef<AbortController | null>(null);
  const open = list.session === session && list.open && !!total;
  const active = open && channel.connection === "connected";
  if (list.session !== session || list.open !== open || (!active && (list.next !== undefined || list.pending || list.error))) {
    setList({ session, open, rows: [] });
  }

  useLayoutEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [session, active]);

  async function load() {
    if (!active || request.current || list.next === null) return;
    const controller = request.current = new AbortController();
    const after = list.next;
    setList(previous => ({ ...previous, pending: true, error: false }));
    try {
      const page = await channel.loadRemovableRooms(after, controller.signal);
      if (controller.signal.aborted) return;
      setList(previous => ({ ...previous, pending: false, next: page.nextCursor,
        rows: after ? [...previous.rows, ...page.rooms] : page.rooms }));
    } catch {
      if (!controller.signal.aborted) setList(previous => ({ ...previous, pending: false, error: true }));
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  const first = active && list.next === undefined;
  useEffect(() => {
    if (first) void load();
  }, [session, first, list.rows]);

  function reset(open?: boolean) {
    request.current?.abort();
    request.current = null;
    setList(previous => ({ session, open: open ?? previous.open, rows: [] }));
  }

  const directory = total === undefined ? undefined : {
    total, open, setOpen: reset,
    loading: active && (!!list.pending || list.next === undefined && !list.error),
    more: !!list.next, error: !!list.error,
    loadMore: () => { if (list.next && !list.error) void load(); },
    retry: () => { void load(); },
  };
  function removed(id: string) {
    setList(previous => ({ ...previous, rows: previous.rows.filter(room => room.id !== id) }));
  }
  return { directory, rows: list.rows, removed, refresh: () => reset() };
}

export type RemovableDirectory = NonNullable<ReturnType<typeof useRemovableDirectory>["directory"]>;
