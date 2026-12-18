import { useState, type ReactNode } from "react";
import { audioApplicationKey, audioApplications, type NativeCaptureSelection } from "../../native/capture-selection";
import type { NativeCaptureTarget } from "../../native/wire";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { AudioDeviceSelect } from "./AudioDeviceSelect";
import { AudioExclusionSelect } from "./AudioExclusionSelect";
import { appSourceTab, type SourceTab } from "./CaptureSourceTabs";
import type { NativeSourceList } from "./NativeSourceList";
import { HelpButton, SwitchItem } from "./primitives";

export function RenderEndpointSelect({ devices, value, disabled, onChange, onRefresh }: {
  devices: { id: string; label: string }[] | null; value?: string; disabled?: boolean;
  onChange: (id?: string) => void; onRefresh: () => void;
}) {
  return <AudioDeviceSelect output label="host.sourcePicker.renderEndpoint" value={value ?? ""}
    list={{ status: devices === null ? "failed" : "ready", devices: devices ?? [] }}
    disabled={disabled} onChange={id => onChange(id || undefined)} onRefresh={onRefresh} />;
}

/** The chosen source's own options: what the capture shows, and where its sound comes from. */
export type SourceOptions = { picture: ReactNode; sound: ReactNode };

/** The options of the App's sources in the open tab: whether their sound is shared and where it comes from, and what
    their picture shows. A switch reports its change on its own; a commit takes the current values into its selection. */
export function useSourceOptions({ nativeSources, tab, sources, split, disabled, soundCarrier, initial, onOptions, onRefresh }: {
  nativeSources: NativeSourceList;
  tab: SourceTab | undefined;
  /** The App's sources the open tab lists. */
  sources: readonly NativeCaptureTarget[];
  /** The options stand beside the sources, so the sound switch joins them rather than staying beside the commit. */
  split: boolean;
  disabled: boolean;
  soundCarrier?: (target: NativeCaptureTarget, options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">) => string | undefined;
  initial: { audio: boolean; showCaptureBorder: boolean; showCursor?: boolean; renderEndpointId?: string; excludeAudio?: NativeCaptureTarget };
  onOptions?: (change: { audio?: boolean; showCaptureBorder?: boolean; showCursor?: boolean }) => void;
  onRefresh: () => void;
}) {
  const { t } = useCopy();
  const [shareAudio, setShareAudio] = useState(initial.audio);
  const [showCaptureBorder, setShowCaptureBorder] = useState(initial.showCaptureBorder);
  const [showCursor, setShowCursor] = useState(initial.showCursor);
  const [renderEndpointId, setRenderEndpointId] = useState(initial.renderEndpointId);
  const [excludeAudio, setExcludeAudio] = useState(initial.excludeAudio);
  const nativeTab = appSourceTab(tab);
  const supportsCaptureBorder = nativeTab && nativeSources.kind === "ready" && nativeSources.captureBorderControl === true;
  const supportsCaptureCursor = (tab === "window" || tab === "display") && nativeSources.kind === "ready" && nativeSources.captureCursorControl === true;
  const supportsAudio = (target: NativeCaptureTarget): boolean =>
    nativeSources.kind === "ready" &&
    (target.kind === "window"
      ? nativeSources.processAudio
      : nativeSources.systemAudio);
  const audioOptions = { renderEndpointId, excludeAudio };
  const carriers = new Map(sources.map(target => [target, supportsAudio(target) ? soundCarrier?.(target, audioOptions) : undefined]));
  const windowSound = tab === "window" && sources.some(target => target.kind === "window");
  const computerCarrier = !windowSound ? sources.map(target => carriers.get(target)).find(Boolean) : undefined;
  const anyNativeAudio = sources.some(target => supportsAudio(target) && !carriers.get(target));
  // Source enumeration already owns process identity; do not create a second app scanner.
  const applications = nativeSources.kind === "ready" ? audioApplications(nativeSources.sources) : [];
  const exclusionKey = excludeAudio ? audioApplicationKey(excludeAudio) : "";
  const canExcludeAudio = tab === "display" && nativeSources.kind === "ready" && nativeSources.processAudioExclusion;
  const missingExclusion = !!excludeAudio && !applications.some(target => audioApplicationKey(target) === exclusionKey);
  const exclusionUnavailable = tab === "display" && !computerCarrier && shareAudio && !!excludeAudio && (!canExcludeAudio || missingExclusion);
  const showDevices = tab === "display" && !computerCarrier && shareAudio && nativeSources.kind === "ready";
  const outputs = showDevices && !excludeAudio ? nativeSources.renderEndpoints : undefined;
  const showExclusion = showDevices && anyNativeAudio && !renderEndpointId && (canExcludeAudio || excludeAudio);
  const borderHint = t("host.sourcePicker.showCaptureBorderHint");
  const audioHint = t(anyNativeAudio ? "host.sourcePicker.audioHint" : "host.sourcePicker.audioUnavailable");
  const audioLabel = t(windowSound
    ? soundCarrier ? "host.sourcePicker.shareApplicationSound" : "host.sourcePicker.windowAudio"
    : soundCarrier ? "host.sourcePicker.shareComputerSound" : "host.sourcePicker.systemAudio");
  const selection = (target: NativeCaptureTarget): NativeCaptureSelection => ({
    target, audio: shareAudio && supportsAudio(target) && !carriers.get(target),
    showCaptureBorder: supportsCaptureBorder && showCaptureBorder,
    showCursor: supportsCaptureCursor && target.kind !== "picker" ? showCursor : undefined,
    excludeAudio: target.kind === "display" ? excludeAudio : undefined,
    renderEndpointId: target.kind === "display" ? renderEndpointId : undefined,
  });
  const sourceOptions = nativeTab && nativeSources.kind === "ready";
  const more = sourceOptions && (supportsCaptureBorder || supportsCaptureCursor || outputs !== undefined || !!showExclusion);
  const soundSwitch = !sourceOptions ? null : computerCarrier ? <p className="lr-source-picker-status" role="status">
    {t("screen.computerSoundInUse", { title: computerCarrier })}
  </p> : sources.length > 0 ? <div className="lr-source-picker-option is-sound" data-tooltip-controls>
    <span aria-hidden="true"><Glyph name="speaker" size={19} /></span>
    <SwitchItem checked={shareAudio && anyNativeAudio} disabled={!anyNativeAudio}
      onChange={value => { setShareAudio(value); onOptions?.({ audio: value }); }}
      label={audioLabel} note={audioHint} help={anyNativeAudio && <HelpButton label={audioLabel} text={audioHint} />} />
  </div> : null;
  const pictureOptions = sourceOptions && (supportsCaptureBorder || supportsCaptureCursor) ? <>
    {supportsCaptureBorder && <div className="lr-source-picker-option">
      <span aria-hidden="true"><Glyph name="window" size={19} /></span>
      <SwitchItem checked={showCaptureBorder} onChange={value => { setShowCaptureBorder(value); onOptions?.({ showCaptureBorder: value }); }}
        label={t("host.sourcePicker.showCaptureBorder")} note={borderHint}
        help={<HelpButton label={t("host.sourcePicker.showCaptureBorder")} text={borderHint} />} />
    </div>}
    {supportsCaptureCursor && <div className="lr-source-picker-option">
      <Glyph name="mouse" size={19} />
      <SwitchItem checked={showCursor ?? true} onChange={value => { setShowCursor(value); onOptions?.({ showCursor: value }); }} disabled={disabled} label={t("host.sourcePicker.showCursor")} />
    </div>}
  </> : null;
  // What the sound is taken from stays with the sound switch. A narrow panel keeps that switch beside the commit.
  const devices = sourceOptions && (outputs !== undefined || showExclusion) ? <div className="lr-source-devices">
    {outputs !== undefined && <RenderEndpointSelect onRefresh={onRefresh} devices={outputs}
      value={renderEndpointId} disabled={disabled} onChange={setRenderEndpointId} />}
    {showExclusion && <AudioExclusionSelect sources={canExcludeAudio ? applications : []}
      value={excludeAudio} disabled={disabled} onChange={setExcludeAudio} />}
  </div> : null;
  const soundOptions = (split && soundSwitch) || devices ? <>{split && soundSwitch}{devices}</> : null;
  const groups: SourceOptions = {
    picture: pictureOptions && <div className="lr-source-picker-options">{pictureOptions}</div>,
    sound: soundOptions && <div className="lr-source-picker-options">{soundOptions}</div>,
  };
  return {
    /** The share each listed source's sound already rides on, if any, named for its card. */
    carriers,
    /** The chosen application to leave out of the computer's sound can no longer be left out, so no screen may start. */
    exclusionUnavailable,
    selection,
    /** The source has options beyond the sound switch, which a narrow panel keeps on its second page. */
    more,
    soundSwitch,
    pictureOptions,
    soundOptions,
    groups,
  };
}
