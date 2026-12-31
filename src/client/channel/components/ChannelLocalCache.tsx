import { useEffect, useState } from "react";
import { useCopy } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import { fileSize, type RoomCache } from "../attachments";
import type { ChannelController } from "../types";
import { ChannelRemovalRow } from "./ChannelRemovalRow";
import { ChannelSettingsError } from "./ChannelSettingsDialog";

/** The attachments this device keeps: each listed room by name, largest first, then one row for all the others. */
export function ChannelLocalCache({ channel }: { channel: ChannelController }) {
  const { t } = useCopy();
  const { attachments } = channel;
  // Clearing the rooms this page hosts takes their cached files along, so the list is read again after it.
  const readable = channel.connection === "connected" && !channel.pending.has("host-media:browser");
  const { error, run } = useSettingsAction(readable);
  const [caches, setCaches] = useState<RoomCache[]>();
  const [cleared, setCleared] = useState<Set<RoomCache>>(new Set());
  useEffect(() => {
    if (!readable) { setCaches(undefined); return; }
    void run(() => attachments.roomCaches(), next => { setCaches(next); setCleared(new Set()); });
  }, [readable, attachments, run]);
  // Only retire the exact inventory entry we cleared. A refresh may already hold new files.
  const retire = (entries: RoomCache[]) => setCleared(previous => new Set([...previous, ...entries]));
  const names = new Map(channel.state?.channel.rooms.map(room => [room.id, room.name]));
  const unlisted = caches?.filter(cache => !names.has(cache.roomId)) ?? [];
  const rows = caches?.filter(cache => names.has(cache.roomId)).sort((a, b) => b.bytes - a.bytes)
    .map(cache => ({ name: names.get(cache.roomId)!, caches: [cache] }));
  if (unlisted.length) rows?.push({ name: t("room.settings.localCacheUnlisted"), caches: unlisted });
  return <section>
    <h3>{t("room.settings.localCache")}</h3>
    {rows ? <p>{t(rows.length ? "room.settings.localCacheScope" : "room.settings.localCacheEmpty")}</p>
      : !error && <p role="status">{t("common.loading")}</p>}
    <ChannelSettingsError error={error} fallback="channel.attachment.storageUnavailable" />
    {readable && !!rows?.length && <div>{rows.map(row => <CacheRow
      key={JSON.stringify([row.name, row.caches.map(cache => cache.roomId)])} channel={channel} name={row.name}
      remaining={row.caches.filter(cache => !cleared.has(cache))} retire={retire} />)}</div>}
  </section>;
}

function CacheRow({ channel, name, remaining, retire }: { channel: ChannelController; name: string; remaining: RoomCache[]; retire(entries: RoomCache[]): void }) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const clear = async (signal: AbortSignal) => {
    const done: RoomCache[] = [];
    let failure: unknown;
    for (const cache of remaining) {
      if (signal.aborted) break;
      try { await channel.clearLocalRoomCache(cache.roomId); done.push(cache); }
      catch (error) { failure ??= error; }
    }
    if (done.length) retire(done);
    if (failure) throw failure;
  };
  const total = (value: (cache: RoomCache) => number) => remaining.reduce((sum, cache) => sum + value(cache), 0);
  return <ChannelRemovalRow title={name}
    scope={<span role="status">{!remaining.length ? t("room.cache.cleared")
      : t("room.settings.localCacheSize", { count: String(total(cache => cache.files)), size: fileSize(total(cache => cache.bytes)) })}</span>}
    label={t("room.settings.clear")} accessibleLabel={t("room.settings.clearLocalCache", { name })}
    question={t("room.settings.confirmClearLocalCache", { name })}
    busy={remaining.some(cache => channel.pending.has(`clear-local-cache:${cache.roomId}`))} disabled={!remaining.length || channel.connection !== "connected"}
    onConfirm={() => { void run(clear); }}>
    <ChannelSettingsError error={error} />
  </ChannelRemovalRow>;
}
