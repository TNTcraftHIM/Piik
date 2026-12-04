import { useEffect, useState } from "react";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { U32_MAX } from "../../../shared/core-limits";
import { NumberControl } from "../../components/living/NumberControl";
import { Chip } from "../../components/living/primitives";
import type { NativeRelayCapacity } from "../app-link";
import type { ChannelController } from "../types";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import "./channel-interface-control.css";

export function ForwardingLimit({ name, label, value, min = 0, resetLabel, disabled = false, onChange }: {
  name: string; label: string; value: number | null; min?: number; resetLabel?: string; disabled?: boolean; onChange(value: number | null): void;
}) {
  const { t } = useCopy();
  const auto = resetLabel ?? t("channel.forwarding.auto");
  return <NumberControl name={name} label={label} value={value} min={min} max={U32_MAX} invalidMessage={t("room.relay.invalidCount")}
    step={1} unit={t("room.relay.routes")} showUnit={false}
    disabled={disabled} onChange={onChange} className="c3-forwarding-limit">
    {(input, _, reset) => <div className="c3-interface-choice">
      <span>{label}</span>
      <div className="c3-forwarding-value">
        {input}
        <Chip selected={value === null} disabled={disabled} title={auto} onClick={() => {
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
