import { useId, useRef, useState, type RefObject } from "react";
import { DisclosureSummary, Btn } from "../../components/living/primitives";
import { ForwardingLimit } from "./ChannelForwardingSettings";
import { useCopy } from "../../ui/copy";
import { protectFormComposition } from "../../ui/shortcut-key";
import type { ChannelController } from "../types";
import { screenTitle } from "../presentation";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { ObsConnection } from "./ChannelExternalInput";
import { ObsFormat } from "../../components/living/ObsFormat";
import { DEFAULT_RELAY_CAPACITY, MAX_NAME_UNITS } from "../../../shared/core-limits";
import { ShareSettings, type ScreenShare, type ShareState } from "./ShareSettings";
import { WatchForwardSettings } from "./WatchForwardSettings";
import { TitledCard } from "../../components/living/TitledCard";

function ScreenDirectLimit({ sharing, channel, roomLimit, disabled }: {
  sharing: ScreenShare; channel: ChannelController; roomLimit: number | null; disabled: boolean;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const pending = channel.pending.has(`direct-limit:${sharing.id}`);
  const label = t("screen.directLimit");
  const roomDefault = t("screen.directLimitDefault", { count: roomLimit === null ? t("channel.forwarding.auto") : String(roomLimit) });
  const value = sharing.directLimit ?? null;
  const change = (limit: number | null) => { void run(() => channel.setScreenDirectLimit(sharing.id, limit)); };
  return <div aria-busy={pending}>
    <ForwardingLimit name="screen-direct-limit" label={label} value={value} min={1} roomDefault={roomDefault}
      disabled={disabled || pending} onChange={change} />
    <p>{t("screen.directLimitHelp")}</p>
    {pending && <p role="status">{t("common.loading")}</p>}
    <ChannelSettingsError error={error} />
  </div>;
}

function ShareTitleEditor({ sharing, channel, disabled }: {
  sharing: ScreenShare; channel: ChannelController; disabled: boolean;
}) {
  const { t } = useCopy();
  const id = useId(), details = useRef<HTMLDetailsElement>(null), summary = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false), [draft, setDraft] = useState("");
  const { error, run } = useSettingsAction(open);
  const pending = channel.pending.has(`title:${sharing.id}`);
  const automatic = screenTitle({ ...sharing, title: null }, t);
  const close = () => {
    const disclosure = details.current;
    if (!disclosure) return;
    if (disclosure.contains(disclosure.ownerDocument.activeElement)) summary.current?.focus({ preventScroll: true });
    disclosure.open = false;
  };
  return <details ref={details} className="c3-share-title" onToggle={event => {
    if (event.target !== event.currentTarget) return;
    setOpen(event.currentTarget.open);
    if (event.currentTarget.open) setDraft(sharing.title ?? "");
  }}>
    <DisclosureSummary ref={summary}>{t("screen.shareTitle")}</DisclosureSummary>
    {open && <form onSubmit={event => {
      event.preventDefault();
      void run(() => channel.setScreenTitle(sharing.id, draft.trim() || null), close);
    }} onKeyDownCapture={protectFormComposition}>
      <label className="c3-field-label" htmlFor={id}>{t("screen.shareTitle")}</label>
      <input className="c3-input" id={id} value={draft} maxLength={MAX_NAME_UNITS} placeholder={automatic}
        autoComplete="off" disabled={disabled || pending} onChange={event => setDraft(event.target.value)} aria-describedby={`${id}-help`} />
      <p id={`${id}-help`}>{t("screen.shareTitleHelp")}</p>
      <div className="c3-form-actions">
        <Btn icon="x" cap="common.cancel" title="common.cancel" quiet size="compact" disabled={pending} onClick={close} />
        <Btn icon="check" type="submit" cap={{ text: t("screen.save") }} title={{ text: t("screen.saveTitle") }}
          tone="primary" size="compact" busy={pending} disabled={disabled || pending} />
      </div>
      <ChannelSettingsError error={error} />
    </form>}
  </details>;
}

/**
 * A running share's settings card, opened by its row's settings button. It owns the result of the share's setting
 * changes, shown under its heading, for as long as it is open on that share.
 */
export function ShareSettingsCard({ share, id, anchor, panel, open, onOpenChange, label, actionsSlot, inert }: {
  share: ShareState; id: string; anchor: RefObject<HTMLElement | null>; panel: RefObject<HTMLDivElement | null>;
  open: boolean; onOpenChange(open: boolean): void; label: string;
  /** Where the share's own picture tools go while the card holds them. */
  actionsSlot?: RefObject<HTMLDivElement | null>;
  inert: boolean;
}) {
  const { t } = useCopy();
  const { channel, roomId, target, sharing, watching, externalInput, pending, disabled } = share;
  const shareSettings = useSettingsAction(open, sharing?.id);
  const room = channel.state?.channel.rooms.find(room => room.id === roomId);
  const directLimit = open && sharing ? <ScreenDirectLimit key={sharing.id} sharing={sharing} channel={channel}
    roomLimit={room?.relayCapacity ?? DEFAULT_RELAY_CAPACITY} disabled={disabled || pending.busy} /> : undefined;
  const externalBusy = !!externalInput && (channel.pending.has(`stop:${externalInput.publicationId}`) || !!target && channel.sourceSelectionCommitting(roomId, target));
  const cancelExternal = () => { if (target) void channel.cancelExternalScreen(roomId, target).catch(() => {}); };
  return <TitledCard id={id} panel={panel} anchor={anchor}
    placement={{ phoneSheet: true, sheet: true, maxHeight: 640 }}
    title={watching ? t("watch.forward.title") : t("screen.shareSettings")} label={label}
    status={<ChannelSettingsError error={shareSettings.error} />} className="c3-quality-picker" onOpenChange={onOpenChange}>
    {actionsSlot && <div ref={actionsSlot} className="c3-share-publication-actions" role="group" aria-label={t("host.shareControls")} />}
    <div className="c3-share-settings-content" inert={inert}>
    {watching ? open && <WatchForwardSettings channel={channel} activityId={watching.id} disabled={disabled} /> : <>
    {open && sharing && <ShareTitleEditor key={sharing.id} sharing={sharing} channel={channel} disabled={disabled || pending.busy} />}
    {externalInput ? open && <div className="c3-settings-panels">
      {/* The picker has closed. Keep setup reachable, but wait for the room before reporting a live broadcast. */}
      {!sharing && externalInput.state === "live" ? <ObsFormat />
        : <ObsConnection input={externalInput} busy={externalBusy} onCancel={externalInput.replacing ? cancelExternal : undefined} />}
      {directLimit && <details className="lr-sharing-connection"><DisclosureSummary>{t("host.settings.connection")}</DisclosureSummary>{directLimit}</details>}
    </div>
      : <ShareSettings share={share} run={shareSettings.run} shown={open} id={`${id}-quality`} connection={directLimit} />}</>}
    </div>
  </TitledCard>;
}
