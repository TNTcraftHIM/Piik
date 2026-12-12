import { DisclosureSummary } from "../../components/living/primitives";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useCopy } from "../../ui/copy";
import { U32_MAX } from "../../../shared/core-limits";
import { NumberControl } from "../../components/living/NumberControl";
import type { ChannelController } from "../types";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import "./channel-interface-control.css";
import "./channel-settings-dialog.css";

export function ForwardingLimit({ name, label, value, min = 0, roomDefault, disabled = false, onChange }: {
  name: string; label: string; value: number | null; min?: number; roomDefault?: string; disabled?: boolean; onChange(value: number | null): void;
}) {
  const { t } = useCopy();
  const statusId = useId();
  const automatic = value === null;
  const status = roomDefault ?? t("channel.forwarding.auto");
  const followRoom = roomDefault ? t("screen.directLimitFollowRoom") : undefined;
  return <NumberControl name={name} label={label} value={value} min={min} max={U32_MAX} invalidMessage={t("room.relay.invalidCount")}
    step={1} buttonSteps={automatic ? undefined : 1} unit={t("room.relay.routes")} showUnit={false} placeholder={automatic ? followRoom ?? status : undefined}
    describedBy={automatic ? statusId : undefined} disabled={disabled} onChange={onChange} className="c3-forwarding-limit">
    {(input, _, reset) => <>
      <div className="c3-forwarding-row" data-room-default={!!roomDefault || undefined}>
        <span className="c3-forwarding-label">
          {label}
          {automatic && <small id={statusId} className={roomDefault ? undefined : "visually-hidden"}>{status}</small>}
        </span>
        {input}
      </div>
      {!automatic && <button type="button" className="lr-btn is-dense is-quiet c3-forwarding-reset" disabled={disabled} onClick={() => {
        reset(true);
        onChange(null);
      }}>{followRoom ?? t("channel.forwarding.restoreAuto")}</button>}
    </>}
  </NumberControl>;
}

export function ChannelForwardingSettingsForm({ channel }: { channel: ChannelController }) {
  const { t } = useCopy();
  const linked = channel.state?.linkedForwarding;
  if (!channel.self) return null;
  return linked ? <LinkedForwardingLimit key={JSON.stringify([channel.state?.channel.id, channel.sessionId,
      linked.appSessionId, channel.appConnected])} channel={channel} linked={linked} />
      : <ForwardingDetails summary={channel.forwardingLimit === -1 ? t("channel.forwarding.auto") : String(channel.forwardingLimit)}>
        <section aria-label={t("room.relay.webpage")}><ForwardingLimit name="browser-forwarding-limit" label={t("room.relay.webpage")}
        value={channel.forwardingLimit === -1 ? null : channel.forwardingLimit}
        onChange={value => channel.setForwardingLimit(value ?? -1)} /></section>
      </ForwardingDetails>;
}

function ForwardingDetails({ summary, children }: { summary: string; children: ReactNode }) {
  const { t } = useCopy();
  return <details className="c3-forwarding-settings c3-settings-details">
    <DisclosureSummary><span>{t("channel.forwarding.title")}</span><span className="c3-settings-value">{summary}</span></DisclosureSummary>
    <div className="c3-forwarding-form"><p>{t("channel.forwarding.note")}</p>{children}</div>
  </details>;
}

function LinkedForwardingLimit({ channel, linked }: {
  channel: ChannelController; linked: NonNullable<NonNullable<ChannelController["state"]>["linkedForwarding"]>;
}) {
  const { t } = useCopy();
  const [failed, setFailed] = useState(false);
  const { error, run } = useSettingsAction();
  const pendingRead = useRef<AbortController | null>(null);
  const read = channel.appRelayCapacity;
  const available = channel.appConnected;
  const app = channel.appForwarding?.sessionId === linked.appSessionId ? channel.appForwarding : null;
  useEffect(() => {
    if (app) setFailed(false);
  }, [app]);
  useEffect(() => {
    if (!available) return;
    const lifetime = pendingRead.current = new AbortController();
    setFailed(false);
    void read(lifetime.signal).then(result => {
      if (lifetime.signal.aborted) return;
      setFailed(result.sessionId !== linked.appSessionId);
    }, () => { if (!lifetime.signal.aborted) setFailed(true); });
    return () => lifetime.abort();
  }, [read, available, linked.appSessionId, linked.limit, linked.limitSeq]);
  const label = t("room.relay.linked");
  return <><ForwardingDetails summary={available && !failed && app
    ? app.relayOverride === null ? t("channel.forwarding.auto") : String(app.relayOverride)
    : t(available && !failed ? "common.loading" : "room.relay.appUnavailable")}>
    <section aria-label={label}>
    {available && !failed && app
      ? <ForwardingLimit name="app-forwarding-limit" label={label} value={app.relayOverride}
        disabled={channel.pending.has("app-relay")} onChange={value => {
          pendingRead.current?.abort();
          void run(async () => {
            const result = await channel.setAppRelayOverride(app, value);
            if (result.sessionId !== linked.appSessionId) throw new Error("app_context_changed");
          });
        }} />
      : <p role="status">{t(available && !failed ? "common.loading" : "room.relay.appUnavailable")}</p>}
    {available && !failed && app && (app.relayOverride !== linked.limit || app.seq > linked.limitSeq) && <p role="status">{t("room.relay.awaitingSite")}</p>}
    </section>
  </ForwardingDetails><ChannelSettingsError error={error} /></>;
}
