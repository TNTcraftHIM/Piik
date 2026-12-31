import { useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { DisclosureSummary, Btn } from "../../components/living/primitives";
import { ForwardingLimit } from "./ChannelForwardingSettings";
import { useCopy } from "../../ui/copy";
import { protectFormComposition } from "../../ui/shortcut-key";
import type { ChannelController } from "../types";
import { memberName } from "../member-name";
import { screenTitle } from "../presentation";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction } from "../../ui/use-settings-action";
import { ObsConnection } from "./ChannelExternalInput";
import { ObsFormat } from "../../components/living/ObsFormat";
import { DEFAULT_RELAY_CAPACITY, MAX_NAME_UNITS } from "../../../shared/core-limits";
import { ShareSettings, type ScreenShare, type ShareState } from "./ShareSettings";
import { WatchForwardSettings } from "./WatchForwardSettings";
import { TitledCard } from "../../components/living/TitledCard";
import type { SharingTab } from "../../components/living/SharingSettings";
import { remoteControlId, showRemoteControl } from "../../components/living/HostRemoteControl";
import { ShareFailure, shareWait, ShareWaitActions, ShareWaitText } from "./ShareWait";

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
  const automatic = screenTitle({ ...sharing, title: null }, memberName(sharing.userId, channel.self?.name), t);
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

/** The sound and the commentary microphone a share sends, each turned on or off for everyone who watches. Either can be
    turned off while the rest of the share is changing. OBS sends its own mix, which has neither. */
function ShareAudioTiles({ share, sharing }: { share: ShareState; sharing: ScreenShare }) {
  const { channel, pending, disabled, run } = share;
  const sound = channel.sourceAudio(sharing.id), microphone = channel.sourceMicrophone(sharing.id);
  if (!sound || !microphone) return null;
  const adjustable = sound.hasAudio && sound.available, canStop = microphone.enabled && microphone.canDisable;
  return <>
    <Btn icon={sound.audible ? "speaker" : "speakerOff"} size="compact" cap="host.settings.sound" title="screen.sharedSound" pressed={sound.audible}
      hintText={!sound.hasAudio ? "playback.noAudio" : !sound.available ? "host.shareVolume.unavailable"
        : sound.audible ? "host.shareVolume.mute" : "host.shareVolume.unmute"}
      disabled={!adjustable || (sound.busy || pending.source) && !(sound.canMute && sound.audible)}
      onClick={() => run(() => channel.setSourceAudio(sharing.id, { level: sound.level || 1, muted: sound.audible }))} />
    <Btn icon={microphone.enabled ? "microphone" : "microphoneOff"} size="compact" cap="host.device.microphone.short" title="host.commentary.device"
      pressed={microphone.enabled} busy={pending.microphone && !canStop}
      hintText={microphone.available ? "host.commentary.description" : "host.commentary.unavailable"}
      disabled={!microphone.available || (disabled || pending.source || pending.microphone) && !canStop}
      onClick={() => run(() => channel.setSourceMicrophone(sharing.id, { enabled: !microphone.enabled }))} />
  </>;
}

/** A running share's settings card, opened from its picture. The share's sound, microphone and remote control lead it, and
    while the card is open it also says what the share waits for and what came of its last change. */
export function ShareSettingsCard({ share, id, anchor, panel, open, onOpenChange, label, source, tab }: {
  share: ShareState; id: string; anchor: RefObject<HTMLElement | null>; panel: RefObject<HTMLDivElement | null>;
  open: boolean; onOpenChange(open: boolean): void; label: string;
  /** The share's source button, which shows here while the picture's row has no room for it. */
  source: ReactNode;
  tab: SharingTab;
}) {
  const { t } = useCopy();
  const { channel, roomId, target, sharing, watching, externalInput, pending, disabled } = share;
  const room = channel.state?.channel.rooms.find(room => room.id === roomId);
  const wait = target && shareWait(channel, roomId, target);
  const directLimit = sharing && <ScreenDirectLimit key={sharing.id} sharing={sharing} channel={channel}
    roomLimit={room?.relayCapacity ?? DEFAULT_RELAY_CAPACITY} disabled={disabled || pending.busy} />;
  const remote = sharing && channel.remoteControls.get(sharing.id);
  const externalBusy = !!externalInput && (channel.pending.has(`stop:${externalInput.publicationId}`) || !!wait?.committing);
  const cancelExternal = () => { if (target) share.run(() => channel.cancelExternalScreen(roomId, target)); };
  return <TitledCard id={id} panel={panel} anchor={anchor}
    placement={{ phoneSheet: "full", sheet: true, maxHeight: 640 }}
    title={watching ? t("watch.forward.title") : t("screen.shareSettings")} label={label}
    status={open && <ShareFailure error={share.error} onDismiss={share.clearError} />} className="c3-quality-picker" onOpenChange={onOpenChange}>
    {open && (watching ? <WatchForwardSettings channel={channel} activityId={watching.id} disabled={disabled} /> : <>
      {target && wait && (sharing || wait.cancellable || wait.committing) &&
        <div className="c3-share-publication-actions" role="group" aria-label={t("host.shareControls")}>
          {sharing && <div className="c3-share-tiles">
            {source}
            <ShareAudioTiles share={share} sharing={sharing} />
            {remote && <Btn icon="mouse" size="compact" cap="remote.title" title="remote.title" tone={remote.mode !== "off" ? "on" : undefined}
              hasPopup="dialog" controls={remoteControlId(sharing.id)} onClick={() => {
                panel.current?.hidePopover();
                showRemoteControl(sharing.id);
              }} />}
          </div>}
          <ShareWaitText target={target} wait={wait} />
          {wait.cancellable && <span className="c3-share-actions">
            <ShareWaitActions channel={channel} roomId={roomId} target={target} wait={wait} compact={false} /></span>}
        </div>}
      {sharing && <ShareTitleEditor sharing={sharing} channel={channel} disabled={disabled || pending.busy} />}
      {externalInput ? <div className="c3-settings-panels">
        {/* The picker has closed. Keep setup reachable, but wait for the room before reporting a live broadcast. */}
        {!sharing && externalInput.state === "live" ? <ObsFormat />
          : <ObsConnection input={externalInput} busy={externalBusy} onCancel={externalInput.replacing ? cancelExternal : undefined} />}
        {directLimit && <details className="lr-sharing-connection"><DisclosureSummary>{t("host.settings.connection")}</DisclosureSummary>{directLimit}</details>}
      </div>
        : <ShareSettings share={share} id={`${id}-quality`} tab={tab} connection={directLimit} />}
    </>)}
  </TitledCard>;
}
