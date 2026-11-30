import { useEffect, useState } from "react";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { MAX_RELAY_CAPACITY } from "../../../shared/core-limits";
import { NumberControl } from "../../components/living/NumberControl";
import { Chip } from "../../components/living/primitives";
import type { NativeRelayCapacity } from "../app-link";
import type { ChannelController } from "../types";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import "./channel-interface-control.css";

function ForwardingLimit({ name, label, value, disabled = false, onChange }: {
  name: string; label: string; value: number | null; disabled?: boolean; onChange(value: number | null): void;
}) {
  const { t } = useCopy();
  const auto = t("channel.forwarding.auto");
  return <NumberControl name={name} label={label} value={value} min={0} max={MAX_RELAY_CAPACITY}
    step={1} unit={t("room.relay.routes")} showUnit={false} placeholder={`0–${MAX_RELAY_CAPACITY}`}
    disabled={disabled} onChange={onChange} className="c3-forwarding-limit">
    {(input, _, reset) => <div className="c3-interface-choice">
      <span>{label}</span>
      <div className="c3-forwarding-value">
        {input}
        <Chip selected={value === null} disabled={disabled} title={`${label}\n${auto}`} onClick={() => {
          reset();
          if (value !== null) onChange(null);
        }}>{auto}</Chip>
      </div>
    </div>}
  </NumberControl>;
}

export function ChannelForwardingSettings({ channel }: { channel: ChannelController }) {
  const { t } = useCopy();
  const [open, setOpen] = useState(false);
  const [app, setApp] = useState<NativeRelayCapacity | null>(null);
  const [failed, setFailed] = useState(false);
  const { error, run } = useSettingsAction(open);
  const read = channel.appRelayCapacity;
  const connected = channel.connection === "connected";
  useEffect(() => {
    setApp(null);
    setFailed(false);
    if (!open || !connected || !channel.appConnected) return;
    const lifetime = new AbortController();
    void read(lifetime.signal).then(value => { if (!lifetime.signal.aborted) setApp(value); },
      () => { if (!lifetime.signal.aborted) setFailed(true); });
    return () => lifetime.abort();
  }, [open, connected, channel.appConnected, channel.sessionId, read]);
  if (!channel.self) return null;
  return <details className="c3-forwarding-settings" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="lr-btn is-compact is-quiet"><Glyph name="chevron" size={16} /><span className="lr-cap">{t("channel.forwarding.title")}</span></summary>
    <p>{t("channel.forwarding.note")}</p>
    <ForwardingLimit name="browser-forwarding-limit" label={t("room.relay.webpage")}
      value={channel.forwardingLimit === -1 ? null : channel.forwardingLimit}
      onChange={value => channel.setForwardingLimit(value ?? -1)} />
    {channel.appConnected && (app ? <ForwardingLimit name="app-forwarding-limit" label={t("room.relay.app")} value={app.relayOverride}
      disabled={!connected || channel.pending.has("app-relay")} onChange={value => {
        void run(() => channel.setAppRelayOverride(app, value), setApp);
      }} /> : <p role="status">{t(failed || !connected ? "room.relay.appUnavailable" : "common.loading")}</p>)}
    <ChannelSettingsError error={error} />
  </details>;
}
