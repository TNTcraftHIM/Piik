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
  if (linked) return <LinkedForwardingLimit key={JSON.stringify([channel.state?.channel.id, channel.sessionId,
    linked.appSessionId, channel.appConnected])} channel={channel} linked={linked} />;
  const limit = channel.forwardingLimit === -1 ? null : channel.forwardingLimit;
  return <ForwardingDetails value={limit}>
    <ForwardingLimit name="browser-forwarding-limit" label={t("channel.forwarding.limit")} value={limit}
      onChange={value => channel.setForwardingLimit(value ?? -1)} />
  </ForwardingDetails>;
}

function ForwardingDetails({ value, children }: { value: number | null | string; children: ReactNode }) {
  const { t } = useCopy();
  const summary = typeof value === "string" ? value : value === null ? t("channel.forwarding.auto")
    : value === 0 ? t("channel.forwarding.off") : t("channel.forwarding.maximum", { count: String(value) });
  return <details className="c3-forwarding-settings c3-settings-details">
    <DisclosureSummary><span>{t("channel.forwarding.title")}</span><span className="c3-settings-value">{summary}</span></DisclosureSummary>
    <div className="c3-forwarding-form">
      {typeof value !== "string" && <p>{t("channel.forwarding.note")}</p>}
      {children}
    </div>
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
  const unavailable = !available || failed;
  if (unavailable || !app) return <ForwardingDetails value={t(unavailable ? "room.relay.unavailable" : "common.loading")}>
    {unavailable && <p role="status">{t(available ? "room.relay.appUnavailable" : "room.relay.connectApp")}</p>}
  </ForwardingDetails>;
  return <><ForwardingDetails value={app.relayOverride}>
    <ForwardingLimit name="app-forwarding-limit" label={t("channel.forwarding.limit")} value={app.relayOverride}
      disabled={channel.pending.has("app-relay")} onChange={value => {
        pendingRead.current?.abort();
        void run(async () => {
          const result = await channel.setAppRelayOverride(app, value);
          if (result.sessionId !== linked.appSessionId) throw new Error("app_context_changed");
        });
      }} />
    {(app.relayOverride !== linked.limit || app.seq > linked.limitSeq) && <p role="status">{t("room.relay.awaitingSite")}</p>}
  </ForwardingDetails><ChannelSettingsError error={error} /></>;
}
