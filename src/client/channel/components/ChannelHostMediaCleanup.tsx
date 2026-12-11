import { useEffect, useId, useState } from "react";
import { useCopy } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import type { ChannelController, HostMediaTarget } from "../types";
import { ChannelInlineConfirm } from "./ChannelInlineConfirm";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./channel-room-controls.css";

type CleanupResult = Awaited<ReturnType<ChannelController["clearHostMedia"]>>;

export function ChannelHostMediaCleanup({ channel }: { channel: ChannelController }) {
  const { t } = useCopy();
  const { hostMediaTargets, connection, sessionId, appConnected, appPort } = channel;
  const [targets, setTargets] = useState<HostMediaTarget[]>();
  const site = channel.state?.channel;
  const owner = !!channel.self && site?.ownerId === channel.self.id;
  const scopeId = useId();
  const busy = [...channel.pending].some(key => key.startsWith("host-media:"));

  useEffect(() => {
    setTargets(undefined);
    const lookup = new AbortController();
    void hostMediaTargets(lookup.signal).then(available => {
      if (!lookup.signal.aborted) setTargets(available);
    }).catch(() => { if (!lookup.signal.aborted) setTargets([]); });
    return () => lookup.abort();
  }, [hostMediaTargets, connection, sessionId, site?.id, site?.hostingMode, owner, appConnected, appPort]);

  return <section className="c3-host-media">
    <h3>{t("channel.hostMedia.title")}</h3>
    {targets === undefined ? <p role="status">{t("common.loading")}</p> : targets.length === 0
      ? <p>{t("personal.storageUnavailable")}</p> : <>
        <p id={scopeId}>{t("channel.hostMedia.scope")}</p>
        <ul>
          {targets.map(target => <CleanupTarget key={target} target={target} channel={channel} describedBy={scopeId}
            disabled={busy || connection !== "connected" || target === "app" && !appConnected} />)}
        </ul>
      </>}
  </section>;
}

function CleanupTarget({ channel, target, disabled, describedBy }: {
  channel: ChannelController;
  target: HostMediaTarget;
  disabled: boolean;
  describedBy: string;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const [result, setResult] = useState<CleanupResult | null>(null);
  const busy = channel.pending.has(`host-media:${target}`);
  const name = t(`channel.hostMedia.target.${target}`);
  // Cache (Browser) and compaction (Native) failures each count only rooms whose clear committed.
  const followUpFailures = result ? result.cacheFailures + result.compactionFailures : 0;
  const completedRooms = result ? result.clearedRooms - followUpFailures : 0;
  const retryRooms = result ? result.failedRooms + followUpFailures : 0;
  return <li>
    <strong>{name}</strong>
    <ChannelInlineConfirm label={t("channel.hostMedia.clear")}
      describedBy={describedBy}
      accessibleLabel={t("channel.hostMedia.clearTarget", { target: name })}
      question={t("channel.hostMedia.confirm", { target: name })}
      busy={busy} disabled={disabled}
      onConfirm={() => {
        setResult(null);
        void run(() => channel.clearHostMedia(target), setResult);
      }} />
    <div className="c3-host-media-result" role="status">
      {busy && <p>{t("channel.hostMedia.clearing")}</p>}
      {result && <>
        <p data-result={completedRooms > 0 ? "cleared" : undefined}>
          {t("channel.hostMedia.result", { count: String(completedRooms) })}
        </p>
        {retryRooms > 0 && <p data-result="failed">
          {t("channel.hostMedia.retry", { count: String(retryRooms) })}
        </p>}
      </>}
    </div>
    <ChannelSettingsError error={error} />
  </li>;
}
