import { useEffect, useId, useState } from "react";
import { useCopy } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import { can } from "../protocol";
import type { ChannelController, HostMediaTarget } from "../types";
import { ChannelInlineConfirm } from "./ChannelInlineConfirm";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import "./channel-room-controls.css";

type CleanupResult = Awaited<ReturnType<ChannelController["clearHostMedia"]>>;

type CleanupProps = { channel: ChannelController; active: boolean };

export function ChannelHostMediaCleanup({ channel, active }: CleanupProps) {
  const site = channel.state?.channel;
  const owner = JSON.stringify([site?.id, site?.hostingMode, site?.ownerId, can(site, "manage_site"), channel.self?.id, channel.sessionId]);
  return <CleanupTargets key={owner} channel={channel} active={active} />;
}

function CleanupTargets({ channel, active }: CleanupProps) {
  const { t } = useCopy();
  const { hostMediaTargets, connection, appConnected, appPort } = channel;
  const [targets, setTargets] = useState<HostMediaTarget[]>([]);
  const [loading, setLoading] = useState(true);
  const scopeId = useId();
  const busy = [...channel.pending].some(key => key.startsWith("host-media:"));

  useEffect(() => {
    setLoading(true);
    if (!active) return;
    const lookup = new AbortController();
    void hostMediaTargets(lookup.signal).catch(() => []).then(available => {
      if (lookup.signal.aborted) return;
      setTargets(available);
      setLoading(false);
    });
    return () => lookup.abort();
  }, [active, hostMediaTargets, connection, appConnected, appPort]);

  if (!targets.length) return null;
  return <section className="c3-host-media">
    <h3>{t("channel.hostMedia.title")}</h3>
    {loading ? <p role="status">{t("common.loading")}</p> : <p id={scopeId}>{t("channel.hostMedia.scope")}</p>}
    {/* Keep each action through navigation and lookup, but retire its confirmation. */}
    <ul hidden={loading}>
      {targets.map(target => <CleanupTarget key={target === "app" ? `app:${appPort}:${appConnected}` : target}
        target={target} channel={channel} describedBy={scopeId} visible={active && !loading}
        disabled={busy || connection !== "connected" || target === "app" && !appConnected} />)}
    </ul>
  </section>;
}

function CleanupTarget({ channel, target, visible, disabled, describedBy }: {
  channel: ChannelController;
  target: HostMediaTarget;
  visible: boolean;
  disabled: boolean;
  describedBy: string;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const [result, setResult] = useState<CleanupResult | null>(null);
  if (!visible) return null;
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
        {retryRooms > 0 && <p className="c3-settings-error">
          {t("channel.hostMedia.retry", { count: String(retryRooms) })}
        </p>}
      </>}
    </div>
    <ChannelSettingsError error={error} />
  </li>;
}
