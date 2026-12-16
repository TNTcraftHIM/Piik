import type { NativeCaptureSelection } from "../../native/capture-selection";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";

import type { NativeCaptureTarget } from "../../native/wire";
import { ChannelDiagnosisHelp } from "../ChannelDiagnosisHelp";
import { channelErrorCopy, channelErrorPresentation } from "../../ui/error-presentation";
import { audioApplicationKey, audioApplications, nativeCaptureTargetKey } from "../../native/capture-selection";
import { useCopy } from "../../ui/copy";
import { useLayer } from "../../ui/layer-history";
import { Glyph, type GlyphName } from "../../ui/icons";
import { navigateTabs } from "../../ui/tab-navigation";
import { useElementWidthLayout } from "../../lib/use-element-width";
import { HintComic } from "./hints";
import { Btn, HelpButton, Pill, SwitchItem } from "./primitives";
import { AudioDeviceSelect } from "./AudioDeviceSelect";
import { CameraSources, cameraTitle, useCameraSources } from "./CameraSources";
import { CaptureSourceCard } from "./CaptureSourceCard";
import { WrappingSegmentedControl } from "./WrappingSegmentedControl";
import { usePageTransition } from "./use-page-transition";
import { AudioExclusionSelect } from "./AudioExclusionSelect";
import { ObsFormat } from "./ObsFormat";
import type { loadCameraPreviews } from "../../media/camera-previews";

const SOURCE_TABS = ["browser", "camera", "window", "display", "picker", "external"] as const;
type SourceTab = (typeof SOURCE_TABS)[number];
const SOURCE_ICONS = {
  browser: "globe",
  window: "window",
  display: "display",
  camera: "camera",
  picker: "share",
  external: "cast",
} satisfies Record<SourceTab, GlyphName>;
/** The narrowest panel, in CSS pixels, that shows the options beside the sources. A narrower one keeps them on a second page.
    The width alone decides, so a change of tab never resizes the tabs or the sources. */
const SPLIT_WIDTH = 860;
const unmeasured = () => 0;
const pickerLayout = (width: number) => ({ split: width >= SPLIT_WIDTH });
/** Camera ids share the staged slot with native target keys, which start with their own kind. */
const cameraKey = (deviceId: string) => `camera:${deviceId}`;

export type NativeSourceList =
  | { kind: "browser" }
  | { kind: "loading"; appDetected?: boolean }
  | { kind: "unavailable" }
  | { kind: "incompatible" }
  | { kind: "unsupported" }
  | { kind: "failed"; error?: string }
  | {
      kind: "ready";
      sources: NativeCaptureTarget[];
      processAudio: boolean;
      systemAudio: boolean;
      renderEndpoints?: { id: string; label: string }[] | null;
      processAudioExclusion?: boolean;
      captureBorderControl?: boolean;
      captureCursorControl?: boolean;
    };

export function RenderEndpointSelect({ devices, value, disabled, onChange, onRefresh }: {
  devices: { id: string; label: string }[] | null; value?: string; disabled?: boolean;
  onChange: (id?: string) => void; onRefresh: () => void;
}) {
  return <AudioDeviceSelect output label="host.sourcePicker.renderEndpoint" value={value ?? ""}
    list={{ status: devices === null ? "failed" : "ready", devices: devices ?? [] }}
    disabled={disabled} onChange={id => onChange(id || undefined)} onRefresh={onRefresh} />;
}

export function nativeAppDetected(sources: NativeSourceList | null): boolean {
  return sources?.kind === "loading" ? sources.appDetected === true
    : sources !== null && sources.kind !== "browser" && sources.kind !== "unavailable";
}

/** The chosen source's own options: what the capture shows, and where its sound comes from. */
export type SourceOptions = { picture: React.ReactNode; sound: React.ReactNode };

export function CaptureSourcePicker({
  nativeSources,
  systemPicker = false,
  roomName,
  title,
  switching = false,
  settings,
  settingsSummary,
  onBrowser,
  onWatch,
  onCamera,
  onNative,
  onOptions,
  external,
  onPreview,
  onRefresh,
  onCancel,
  browserSupported = true,
  cameraSupported = true,
  initialTab = "window",
  initialCamera = "",
  activeCameraVideo,
  loadCameras,
  initialAudio = true,
  initialShowCaptureBorder = false,
  initialShowCursor,
  initialExcludeAudio,
  initialRenderEndpointId,
  selectionDisabled = false,
  soundCarrier,
}: {
  nativeSources: NativeSourceList;
  /** The App offers the system's picker in place of windows and screens. Known before any source is listed. */
  systemPicker?: boolean;
  roomName?: string;
  /** The action that opened the picker, when it names more than starting or switching. */
  title?: string;
  /** The picker replaces a running source, so its commit switches instead of starting. */
  switching?: boolean;
  /** The next share's picture and sound settings, given the chosen source's own options to lead their sections. They stand
      beside the sources where the panel has room; elsewhere a row beside the commit names the current value and opens them
      as the picker's second page. */
  settings?: (source: SourceOptions) => React.ReactNode;
  settingsSummary?: React.ReactNode;
  onBrowser: () => void;
  onWatch?: () => void;
  onCamera: (deviceId: string) => void;
  initialCamera?: string;
  activeCameraVideo?: HTMLVideoElement | null;
  loadCameras?: typeof loadCameraPreviews;
  onNative: (selection: NativeCaptureSelection) => void;
  /** A switch the person changes is reported on its own, whether or not a source is picked. */
  onOptions?: (change: { audio?: boolean; showCaptureBorder?: boolean; showCursor?: boolean }) => void;
  /** OBS connects to Piik itself. Its page holds the steps in OBS with the values Piik makes when the page opens and
   *  releases when it is left; its foot starts the share as every source's does once the values are ready. */
  external?: { steps: React.ReactNode; status: React.ReactNode; ready: boolean; onOpen(): void; onLeave(): void; onStart(): void };
  onPreview: (
    target: NativeCaptureTarget,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  onRefresh: () => void;
  onCancel: () => void;
  browserSupported?: boolean;
  cameraSupported?: boolean;
  initialTab?: SourceTab;
  initialAudio?: boolean;
  initialShowCaptureBorder?: boolean;
  initialShowCursor?: boolean;
  initialRenderEndpointId?: string;
  initialExcludeAudio?: NativeCaptureTarget;
  selectionDisabled?: boolean;
  soundCarrier?: (target: NativeCaptureTarget, options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">) => string | undefined;
}) {
  const { t } = useCopy();
  const pickerId = useId();
  useLayer(true, onCancel);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<SourceTab | null>(null);
  const [shareAudio, setShareAudio] = useState(initialAudio);
  const [showCaptureBorder, setShowCaptureBorder] = useState(initialShowCaptureBorder);
  const [showCursor, setShowCursor] = useState(initialShowCursor);
  const [renderEndpointId, setRenderEndpointId] = useState(initialRenderEndpointId);
  const [excludeAudio, setExcludeAudio] = useState(initialExcludeAudio);
  // A click only stages a source; nothing is captured or shown to the room before the commit.
  const [staged, setStaged] = useState<string | null>(initialCamera ? cameraKey(initialCamera) : null);
  const appDetected = nativeAppDetected(nativeSources);
  const hasNativeGrid = (appDetected || nativeSources.kind === "loading") && !systemPicker;
  const tabs = SOURCE_TABS.filter(value => value === "browser" ? browserSupported || !!onWatch
    : value === "external" ? !!external
    : value === "camera" ? cameraSupported
    : (appDetected || nativeSources.kind === "loading") && (value === "picker") === systemPicker);
  const requestedTab = tab ?? initialTab;
  const preferredTab = systemPicker && (requestedTab === "window" || requestedTab === "display") ? "picker" : requestedTab;
  const activeTab = tabs.includes(preferredTab) ? preferredTab : tabs[0];
  const nativeTab = activeTab === "window" || activeTab === "display" || activeTab === "picker";
  const retryNativeTab = nativeSources.kind === "unavailable" &&
    (requestedTab === "window" || requestedTab === "display" || requestedTab === "picker");
  useEffect(() => { bodyRef.current?.scrollTo({ top: 0 }); }, [activeTab]);
  // What is not needed for every share stands beside the sources where the panel has room and is the picker's second page
  // elsewhere. Leaving that page returns to the same place in the list and to its row.
  const [settingsPage, setSettingsPage] = useState(false);
  const [panelRef, { split }] = useElementWidthLayout(unmeasured, pickerLayout);
  const settingsRow = useRef<HTMLButtonElement>(null), headRef = useRef<HTMLElement>(null), rootRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLElement>(null);
  const listScroll = useRef<number>(undefined);
  const closeSettings = useCallback(() => setSettingsPage(false), []);
  const browserCapture = activeTab === "browser";
  const cameraSources = useCameraSources(activeTab === "camera", activeCameraVideo, loadCameras);
  const supportsCaptureBorder = nativeTab && nativeSources.kind === "ready" && nativeSources.captureBorderControl === true;
  const supportsCaptureCursor = (activeTab === "window" || activeTab === "display") && nativeSources.kind === "ready" && nativeSources.captureCursorControl === true;
  const issueKey = !nativeTab ? null : nativeSources.kind === "incompatible" ? "native.incompatible"
    : (nativeSources.kind === "unsupported" || nativeSources.kind === "failed")
      ? `host.sourcePicker.${nativeSources.kind}` as const
      : null;
  const nativeFailure = nativeTab && nativeSources.kind === "failed" ? channelErrorCopy(nativeSources.error, "host.sourcePicker.failed") : null;
  const issueMessage = nativeFailure ? channelErrorPresentation(nativeFailure, t).message : issueKey ? t(issueKey) : null;

  const sources =
    nativeTab && nativeSources.kind === "ready"
      ? nativeSources.sources.filter(
          (target) => target.kind === activeTab || target.kind === "picker",
        )
      : [];
  const supportsAudio = (target: NativeCaptureTarget): boolean =>
    nativeSources.kind === "ready" &&
    (target.kind === "window"
      ? nativeSources.processAudio
      : nativeSources.systemAudio);
  const audioOptions = { renderEndpointId, excludeAudio };
  const carriers = new Map(sources.map(target => [target, supportsAudio(target) ? soundCarrier?.(target, audioOptions) : undefined]));
  const windowSound = activeTab === "window" && sources.some(target => target.kind === "window");
  const computerCarrier = !windowSound ? sources.map(target => carriers.get(target)).find(Boolean) : undefined;
  const anyNativeAudio = sources.some(target => supportsAudio(target) && !carriers.get(target));
  // Source enumeration already owns process identity; do not create a second app scanner.
  const applications = nativeSources.kind === "ready" ? audioApplications(nativeSources.sources) : [];
  const exclusionKey = excludeAudio ? audioApplicationKey(excludeAudio) : "";
  const canExcludeAudio = activeTab === "display" && nativeSources.kind === "ready" && nativeSources.processAudioExclusion;
  const missingExclusion = !!excludeAudio && !applications.some(target => audioApplicationKey(target) === exclusionKey);
  const exclusionUnavailable = activeTab === "display" && !computerCarrier && shareAudio && !!excludeAudio && (!canExcludeAudio || missingExclusion);
  const refreshing = activeTab === "camera" ? cameraSources.busy : nativeSources.kind === "loading";
  const refreshLabel = t(refreshing ? "host.sourcePicker.loading" : "host.sourcePicker.refresh");
  const showDevices = activeTab === "display" && !computerCarrier && shareAudio && nativeSources.kind === "ready";
  const outputs = showDevices && !excludeAudio ? nativeSources.renderEndpoints : undefined;
  const showExclusion = showDevices && anyNativeAudio && !renderEndpointId && (canExcludeAudio || excludeAudio);
  const borderHint = t("host.sourcePicker.showCaptureBorderHint");
  const audioHint = t(anyNativeAudio ? "host.sourcePicker.audioHint" : "host.sourcePicker.audioUnavailable");
  const audioLabel = t(windowSound
    ? soundCarrier ? "host.sourcePicker.shareApplicationSound" : "host.sourcePicker.windowAudio"
    : soundCarrier ? "host.sourcePicker.shareComputerSound" : "host.sourcePicker.systemAudio");
  const startNative = (target: NativeCaptureTarget) => onNative({
    target, audio: shareAudio && supportsAudio(target) && !carriers.get(target),
    showCaptureBorder: supportsCaptureBorder && showCaptureBorder,
    showCursor: supportsCaptureCursor && target.kind !== "picker" ? showCursor : undefined,
    excludeAudio: target.kind === "display" ? excludeAudio : undefined,
    renderEndpointId: target.kind === "display" ? renderEndpointId : undefined,
  });
  const startCamera = (deviceId: string) => { cameraSources.cancel(); onCamera(deviceId); };
  // The staged key only counts while its source is listed in the open tab.
  const stagedTarget = sources.find(target => target.kind !== "picker" && nativeCaptureTargetKey(target) === staged);
  const stagedCamera = activeTab === "camera" ? cameraSources.sources.findIndex(source => cameraKey(source.id) === staged) : -1;
  const stagedTitle = stagedTarget?.title ?? (stagedCamera < 0 ? undefined
    : cameraTitle(cameraSources.sources[stagedCamera], stagedCamera, t("host.device.camera")));
  const commit = stagedTarget ? () => startNative(stagedTarget)
    : stagedCamera < 0 ? undefined : () => startCamera(cameraSources.sources[stagedCamera].id);
  const staging = activeTab === "camera" || activeTab === "window" || activeTab === "display";
  const stageable = activeTab === "camera" ? cameraSources.sources.length > 0 : sources.some(target => target.kind !== "picker");
  const commitLabel = switching ? "host.sourcePicker.switch" : "host.start";
  const settingsOffered = activeTab !== "external" ? settings : undefined;
  // The OBS page holds its input while it is shown, as the camera page holds its cameras.
  const obsPage = activeTab === "external" ? external : undefined;
  const obsPageShown = !!obsPage;
  const openObsPage = useEffectEvent(() => external?.onOpen());
  const leaveObsPage = useEffectEvent(() => external?.onLeave());
  useEffect(() => {
    if (!obsPageShown) return;
    openObsPage();
    return () => leaveObsPage();
  }, [obsPageShown]);
  const sourceOptions = nativeTab && nativeSources.kind === "ready";
  const moreSourceOptions = sourceOptions && (supportsCaptureBorder || supportsCaptureCursor || outputs !== undefined || !!showExclusion);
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
      <SwitchItem checked={showCursor ?? true} onChange={value => { setShowCursor(value); onOptions?.({ showCursor: value }); }} disabled={selectionDisabled} label={t("host.sourcePicker.showCursor")} />
    </div>}
  </> : null;
  // What the sound is taken from stays with the sound switch. A narrow panel keeps that switch beside the commit.
  const devices = sourceOptions && (outputs !== undefined || showExclusion) ? <div className="lr-source-devices">
    {outputs !== undefined && <RenderEndpointSelect onRefresh={onRefresh} devices={outputs}
      value={renderEndpointId} disabled={selectionDisabled} onChange={setRenderEndpointId} />}
    {showExclusion && <AudioExclusionSelect sources={canExcludeAudio ? applications : []}
      value={excludeAudio} disabled={selectionDisabled} onChange={setExcludeAudio} />}
  </div> : null;
  const soundOptions = (split && soundSwitch) || devices ? <>{split && soundSwitch}{devices}</> : null;
  const sourceOptionGroups: SourceOptions = {
    picture: pictureOptions && <div className="lr-source-picker-options">{pictureOptions}</div>,
    sound: soundOptions && <div className="lr-source-picker-options">{soundOptions}</div>,
  };
  const pageOffered = !split && (!!settingsOffered || moreSourceOptions);
  const onSecondPage = settingsPage && pageOffered;
  const optionsShown = split || onSecondPage;
  // Where the picture and sound are set when this picker does not hold them: OBS sets its own, and a running share
  // keeps its Share settings. It stands in the options column, or under the sources on a narrow panel.
  const settingsElsewhere = activeTab === "external" ? <div className="lr-source-picker-options" role="group" aria-labelledby={`${pickerId}-obs`}>
    <small id={`${pickerId}-obs`} className="lr-sharing-heading">{t("host.sourcePicker.options")}</small><ObsFormat />
  </div> : switching && <p className="lr-source-picker-note">{t("host.sourcePicker.shareSettingsElsewhere")}</p>;
  // Only a separate page takes a Back step. A wider panel shows both columns at once.
  if (settingsPage && !onSecondPage) setSettingsPage(false);
  useLayer(onSecondPage, closeSettings, true);
  useLayoutEffect(() => {
    if (onSecondPage) {
      headRef.current?.querySelector("button")?.focus();
      return;
    }
    const root = rootRef.current!;
    const returning = listScroll.current !== undefined;
    if (returning) {
      bodyRef.current?.scrollTo({ top: listScroll.current });
      listScroll.current = undefined;
    }
    // A focused setting may still be visible in the second column after resizing.
    if (root.matches(":focus-within")) return;
    const target = (returning ? settingsRow.current : null)
      ?? root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?? titleRef.current;
    target?.focus({ preventScroll: true });
  }, [onSecondPage, split]);
  usePageTransition(rootRef, Number(onSecondPage));

  return (
    <div
      ref={rootRef}
      className="lr-tv-overlay lr-source-picker"
      data-source-grid={hasNativeGrid ? "" : undefined}
      role="dialog"
      aria-labelledby={`${pickerId}-title`}
      aria-describedby={roomName ? `${pickerId}-room` : undefined}
      onKeyDown={event => {
        if (event.key !== "Tab" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        // This TV-local task keeps its keyboard loop without making the room
        // modal; pointer users can still reach the surrounding room controls.
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(
          'button, input, select, textarea, a[href], summary, [tabindex]',
        )].filter(element => element.tabIndex >= 0 && !element.matches(":disabled") && element.getClientRects().length);
        const next = event.shiftKey && event.target === controls[0] ? controls.at(-1)
          : !event.shiftKey && event.target === controls.at(-1) ? controls[0] : undefined;
        if (next) { event.preventDefault(); next.focus(); }
      }}
    >
      <div ref={panelRef} className="lr-source-picker-panel" data-split={split || undefined}>
        <header ref={headRef} className="lr-source-picker-head">
          {roomName && <small id={`${pickerId}-room`}>{roomName}</small>}
          <div className={onSecondPage ? "lr-anchored-dialog-heading has-back" : "lr-anchored-dialog-heading"}>
            {onSecondPage && <Btn icon="arrowLeft" size="compact" quiet title="common.back" onClick={closeSettings}
              textTooltip hintPlace="below" hintAlign="start" />}
            <strong id={`${pickerId}-title`} ref={titleRef} tabIndex={-1}>{onSecondPage ? t("host.sourcePicker.moreOptions") : title ?? t(switching ? "host.switchSource" : "host.start")}</strong>
            {!onSecondPage && (activeTab === "camera" || nativeTab || retryNativeTab) ? <Btn
              icon="refresh" size="compact" quiet className="lr-source-picker-refresh" title={{ text: refreshLabel }}
              disabled={refreshing} busy={refreshing} onClick={activeTab === "camera" ? cameraSources.refresh : onRefresh}
              textTooltip hintPlace="below" hintAlign="end" /> : null}
            <Btn icon="x" size="compact" quiet className="lr-source-picker-close" title="common.close"
              onClick={onCancel} textTooltip hintPlace="below" hintAlign="end" />
          </div>
        </header>

        <div className="lr-source-picker-view" data-page hidden={onSecondPage}>
        {tabs.length > 0 && <WrappingSegmentedControl
          className="lr-source-picker-tabs"
          role="tablist"
          aria-label={t("host.sourcePicker.title")}
          onKeyDown={navigateTabs}
        >
          {tabs.map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              id={`${pickerId}-${value}`}
              className={activeTab === value ? "is-selected" : undefined}
              data-source-tab={value}
              aria-controls={`${pickerId}-panel`}
              aria-selected={activeTab === value}
              aria-label={t(`host.sourcePicker.tab.${value}`)}
              tabIndex={activeTab === value ? 0 : -1}
              onClick={() => {
                setTab(value);
              }}
            >
              <Glyph
                name={SOURCE_ICONS[value]}
                size={20}
                draw={`source-tab-${value}`}
              />
              <span>{t(`host.sourcePicker.tab.${value}`)}</span>
            </button>
          ))}
        </WrappingSegmentedControl>}

        <div
          ref={bodyRef}
          className="lr-source-picker-body"
          role={activeTab ? "tabpanel" : undefined}
          id={`${pickerId}-panel`}
          aria-labelledby={activeTab ? `${pickerId}-${activeTab}` : undefined}
        >
          {activeTab === "camera" ? <CameraSources {...cameraSources}
            selected={stagedCamera < 0 ? undefined : cameraSources.sources[stagedCamera].id}
            disabled={selectionDisabled} onRefresh={cameraSources.refresh}
            onSelect={id => setStaged(cameraKey(id))} onCommit={startCamera} /> : <>
          <div className="lr-source-picker-list" data-tooltip-controls>
            {browserCapture ? (
              <button
                type="button"
                className="lr-source-option is-action"
                aria-label={t("host.sourcePicker.browser")}
                disabled={selectionDisabled || !browserSupported}
                onClick={onBrowser}
              >
                <span className="lr-source-option-icon" aria-hidden="true">
                  <Glyph name={SOURCE_ICONS.browser} size={23} />
                </span>
                  <span className="lr-source-option-copy">
                    <strong>{t("host.sourcePicker.browser")}</strong>
                    <small>{t(browserSupported ? "host.sourcePicker.browserHint" : "host.sourcePicker.browserUnavailable")}</small>
                  </span>
              </button>
            ) : null}
            {browserCapture && onWatch && <button type="button" className="lr-source-option is-action"
              disabled={selectionDisabled} onClick={onWatch} aria-label={t("watch.start")}>
              <span className="lr-source-option-icon" aria-hidden="true"><Glyph name="play" size={23} /></span>
              <span className="lr-source-option-copy"><strong>{t("watch.start")}</strong><small>{t("watch.sourceHint")}</small></span>
            </button>}

            {nativeTab && !browserCapture
              ? sources.map((target) => {
                const carrier = carriers.get(target);
                // The system's picker asks for its own confirmation, so its card opens it at once.
                const stages = target.kind !== "picker";
                return <CaptureSourceOption
                    key={nativeCaptureTargetKey(target)}
                    target={target}
                    description={carrier && target.kind === "window"
                      ? t("host.sourcePicker.applicationSoundInUse", { title: carrier }) : undefined}
                    disabled={
                      selectionDisabled || exclusionUnavailable
                    }
                    selected={target === stagedTarget}
                    onPreview={onPreview}
                    onSelect={stages ? () => setStaged(nativeCaptureTargetKey(target)) : () => startNative(target)}
                    onCommit={stages ? () => startNative(target) : undefined}
                  />;
                })
              : null}
          </div>
          </>}

          {activeTab === "external" && external?.steps}
          {retryNativeTab && <p className="lr-source-picker-status" role="status">{t("channel.error.appDisconnected")}</p>}
          {nativeTab && nativeSources.kind === "loading" ? (
            <span className="lr-source-picker-status" role="status" aria-label={t("host.sourcePicker.loading")}>
              <Glyph name="loader" className="lr-spin" size={18} />{t("host.sourcePicker.loading")}
            </span>
          ) : issueMessage ? (
            <Pill icon="alert" label={issueMessage} tone={nativeFailure ? "bad" : "warn"} alert={!!nativeFailure}
              comic={nativeFailure ? "source-failed" : "warning"} />
          ) : browserCapture || activeTab === "camera" || activeTab === "external" ? null : sources.length === 0 ? (
            <span
              className="lr-source-picker-status"
              role="status"
              aria-label={t(activeTab ? "host.sourcePicker.empty" : "host.capture.noSource")}
            >
              <HintComic kind="hint-no-sources" size={180} />
              {t(activeTab ? "host.sourcePicker.empty" : "host.capture.noSource")}
            </span>
          ) : null}
          {nativeTab && (nativeSources.kind === "failed" || (nativeSources.kind === "ready" && sources.length === 0)) &&
            <ChannelDiagnosisHelp diagnosis={nativeFailure?.diagnosis && nativeFailure.diagnosis.topic !== "permissions"
              ? nativeFailure.diagnosis : { topic: "capture" }} />}
          {!split && settingsElsewhere}
        </div>

        {/* Only the sources scroll. Beside the commit stay the one switch people reach for, and the way to the rest. */}
        {!split && soundSwitch}
        {pageOffered && <button ref={settingsRow} type="button" className="lr-disclosure-summary lr-source-picker-settings"
          onClick={() => { listScroll.current = bodyRef.current?.scrollTop ?? 0; setSettingsPage(true); }}>
          {t("host.sourcePicker.moreOptions")}{settingsOffered && settingsSummary}<Glyph name="chevron" size={16} />
        </button>}
        </div>
        {(split || pageOffered) && <div className="lr-source-picker-body lr-source-picker-page" data-page hidden={!optionsShown} data-tooltip-controls>
          {/* The sharing settings mount when they are shown, as they did behind a disclosure, and the source's own options
              lead their sections. Otherwise those options keep the same order under one heading. */}
          {settingsOffered && optionsShown ? settingsOffered(sourceOptionGroups)
            : (pictureOptions || soundOptions) && <div className="lr-source-picker-options" role="group" aria-labelledby={`${pickerId}-options`}>
              <small id={`${pickerId}-options`} className="lr-sharing-heading">{t("host.sourcePicker.options")}</small>
              {pictureOptions}{soundOptions}
            </div>}
          {split && settingsElsewhere}
        </div>}

        {(obsPage || staging) && <footer className="lr-source-picker-foot">
          <span role="status">{obsPage ? obsPage.status : stagedTitle ? t("host.sourcePicker.chosen", { title: stagedTitle })
            : stageable ? t("host.sourcePicker.choose") : null}</span>
          <Btn icon={switching ? "switchSource" : "cast"} size="compact" tone="primary" title={commitLabel} cap={commitLabel}
            disabled={obsPage ? !obsPage.ready || selectionDisabled : !commit || selectionDisabled || !!stagedTarget && exclusionUnavailable}
            onClick={obsPage ? obsPage.onStart : commit} />
        </footer>}
      </div>
    </div>
  );
}

function CaptureSourceOption({
  target,
  description,
  disabled,
  selected,
  onPreview,
  onSelect,
  onCommit,
}: {
  target: NativeCaptureTarget;
  description?: string;
  disabled: boolean;
  selected: boolean;
  onPreview: (
    target: NativeCaptureTarget,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  onSelect: () => void;
  onCommit?: () => void;
}) {
  const { t } = useCopy();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const previewRequestRef = useRef<AbortController | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const requestPreview = useCallback(() => {
    if (target.kind === "picker" || preview || previewRequestRef.current) return;
    const request = new AbortController();
    previewRequestRef.current = request;
    void onPreview(target, request.signal).catch(() => null).then((value) => {
      if (previewRequestRef.current !== request) return;
      if (value) setPreview(value);
      else previewRequestRef.current = null;
    });
  }, [onPreview, target, preview]);

  useEffect(() => {
    const button = buttonRef.current;
    if (!button || preview || target.kind === "picker") return;
    const cancel = () => {
      previewRequestRef.current?.abort();
      previewRequestRef.current = null;
    };
    const observer = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting) requestPreview();
      else cancel();
    });
    observer.observe(button);
    return () => { observer.disconnect(); cancel(); };
  }, [requestPreview, preview, target.kind]);

  const title =
    target.kind === "picker" ? t("host.sourcePicker.system") : target.title;
  const action =
    target.kind === "picker"
      ? t("host.sourcePicker.systemAction")
      : t(
          target.kind === "display"
            ? "host.sourcePicker.display"
            : "host.sourcePicker.window",
          { title },
        );

  return <CaptureSourceCard title={title} description={description} action={action}
    icon={target.kind === "picker" ? "share" : target.kind} appIcon={target.kind === "window" ? target.appIcon ?? null : undefined}
    preview={target.kind === "picker" ? undefined : preview} nativeKey={nativeCaptureTargetKey(target)} buttonRef={buttonRef}
    disabled={disabled} selected={selected} onPreview={requestPreview} onSelect={onSelect} onCommit={onCommit} />;
}
