import { useEffect, useId, useState } from "react";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { U32_MAX } from "../../../shared/core-limits";
import { NumberControl } from "../../components/living/NumberControl";
import type { NativeRelayCapacity } from "../app-link";
import type { ChannelController } from "../types";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import "./channel-interface-control.css";

export function ForwardingLimit({ name, label, value, min = 0, roomDefault, disabled = false, onChange }: {
  name: string; label: string; value: number | null; min?: number; roomDefault?: string; disabled?: boolean; onChange(value: number | null): void;
}) {
  const { t } = useCopy();
  const statusId = useId();
  const automatic = value === null;
  const status = roomDefault ?? t("channel.forwarding.auto");
  const followRoom = roomDefault ? t("screen.directLimitFollowRoom") : undefined;
  return <NumberControl name={name} label={label} value={value} min={min} max={U32_MAX} invalidMessage={t("room.relay.invalidCount")}
    step={1} unit={t("room.relay.routes")} showUnit={false} placeholder={automatic ? followRoom ?? status : undefined}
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

export function ChannelForwardingSettings({ channel }: { channel: ChannelController }) {
  const { t } = useCopy();
  const [open, setOpen] = useState(false);
  const [app, setApp] = useState<NativeRelayCapacity | null>(null);
  const [failed, setFailed] = useState(false);
  const { error, run } = useSettingsAction(open);
  const read = channel.appRelayCapacity;
  const siteConnected = channel.connection === "connected";
  useEffect(() => {
    setApp(null);
    setFailed(false);
    if (!open || !channel.appConnected) return;
    const lifetime = new AbortController();
    void read(lifetime.signal).then(value => { if (!lifetime.signal.aborted) setApp(value); },
      () => { if (!lifetime.signal.aborted) setFailed(true); });
    return () => lifetime.abort();
  }, [open, siteConnected, channel.appConnected, channel.sessionId, read]);
  if (!channel.self) return null;
  return <details className="c3-forwarding-settings" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="lr-btn is-compact is-quiet"><Glyph name="chevron" size={16} /><span className="lr-cap">{t("channel.forwarding.title")}</span></summary>
    <p>{t("channel.forwarding.note")}</p>
    <ForwardingLimit name="browser-forwarding-limit" label={t("room.relay.webpage")}
      value={channel.forwardingLimit === -1 ? null : channel.forwardingLimit}
      onChange={value => channel.setForwardingLimit(value ?? -1)} />
    {channel.appConnected && (app ? <ForwardingLimit name="app-forwarding-limit" label={t("room.relay.app")} value={app.relayOverride}
      disabled={channel.pending.has("app-relay")} onChange={value => {
        void run(() => channel.setAppRelayOverride(app, value), setApp);
      }} /> : <p role="status">{t(failed ? "room.relay.appUnavailable" : "common.loading")}</p>)}
    <ChannelSettingsError error={error} />
  </details>;
}
