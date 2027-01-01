import type { NativeCaptureSelection } from "../../native/capture-selection";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";

import type { NativeCaptureTarget } from "../../native/wire";
import { audioApplicationKey, nativeCaptureTargetKey } from "../../native/capture-selection";
import { useCopy } from "../../ui/copy";
import { useLayer } from "../../ui/layer-history";
import { Glyph } from "../../ui/icons";
import { useElementLayout } from "../../lib/use-element-size";
import { Btn } from "./primitives";
import { CameraSources, cameraTitle, useCameraSources } from "./CameraSources";
import { CaptureSourceTabs, SOURCE_ICONS, appSourceTab, sourceTabs, type SourceTab } from "./CaptureSourceTabs";
import { NativeSourceCard, NativeSourceStatus, type NativeSourceList } from "./NativeSourceList";
import { usePageTransition } from "./use-page-transition";
import { ObsFormat } from "./ObsFormat";
import { useSourceOptions, type SourceOptions } from "./use-source-options";
import type { loadCameraPreviews } from "../../media/camera-previews";

/** The narrowest panel, in CSS pixels, that shows the options beside the sources. A narrower one keeps them on a second page.
    The width alone decides, so a change of tab never resizes the tabs or the sources. */
const SPLIT_WIDTH = 860;
const unmeasured = () => [0, 0] as const;
const pickerLayout = (width: number) => ({ split: width >= SPLIT_WIDTH });
/** Camera ids share the staged slot with native target keys, which start with their own kind. */
const cameraKey = (deviceId: string) => `camera:${deviceId}`;

function sameNativeSelection(a: NativeCaptureSelection, b: NativeCaptureSelection): boolean {
  return nativeCaptureTargetKey(a.target) === nativeCaptureTargetKey(b.target)
    && a.audio === b.audio && a.showCaptureBorder === b.showCaptureBorder
    && (a.showCursor ?? true) === (b.showCursor ?? true)
    && (!a.audio || (a.renderEndpointId ?? "") === (b.renderEndpointId ?? "")
      && (a.excludeAudio ? audioApplicationKey(a.excludeAudio) : "") === (b.excludeAudio ? audioApplicationKey(b.excludeAudio) : ""));
}

export function CaptureSourcePicker({
  nativeSources,
  systemPicker = false,
  roomName,
  title,
  switching = false,
  settings,
  settingsSummary,
  onBrowser,
  onConnectApp,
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
  currentNative,
  currentBrowser = false,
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
  settings: (source: SourceOptions) => React.ReactNode;
  settingsSummary: React.ReactNode;
  onBrowser: () => void;
  /** On a phone whose browser cannot share the screen, the App can. */
  onConnectApp?: () => void;
  onWatch: () => void;
  onCamera: (deviceId: string) => void;
  initialCamera?: string;
  /** The running App capture this switch picker is replacing, marked in place. */
  currentNative?: NativeCaptureSelection;
  /** Whether the running share this switch picker is replacing is a browser screen capture. */
  currentBrowser?: boolean;
  loadCameras: typeof loadCameraPreviews;
  onNative: (selection: NativeCaptureSelection) => void;
  /** A switch the person changes is reported on its own, whether or not a source is picked. */
  onOptions: (change: { audio?: boolean; showCaptureBorder?: boolean; showCursor?: boolean }) => void;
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
  soundCarrier: (target: NativeCaptureTarget, options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">) => string | undefined;
}) {
  const { t } = useCopy();
  const pickerId = useId();
  useLayer(true, onCancel);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<SourceTab | null>(null);
  // A click only stages a source; nothing is captured or shown to the room before the commit.
  const [staged, setStaged] = useState<string | null>(null);
  const windowsUnavailable = !systemPicker && nativeSources.kind === "ready" && nativeSources.windowsCaptureUnavailable;
  // A later catalog can reuse the same source ID after capture recovers.
  if (windowsUnavailable && staged && !staged.startsWith(cameraKey(""))) setStaged(null);
  const nativeOffered = nativeSources.kind !== "browser" && nativeSources.kind !== "unavailable";
  const hasNativeGrid = nativeOffered && !systemPicker;
  const requestedTab = tab ?? initialTab;
  const { tabs, active: activeTab } = sourceTabs({ native: nativeOffered, systemPicker,
    camera: cameraSupported, external: !!external, requested: requestedTab });
  const nativeTab = appSourceTab(activeTab);
  const retryNativeTab = nativeSources.kind === "unavailable" && appSourceTab(requestedTab);
  useEffect(() => { bodyRef.current?.scrollTo({ top: 0 }); }, [activeTab]);
  // What is not needed for every share stands beside the sources where the panel has room and is the picker's second page
  // elsewhere. Leaving that page returns to the same place in the list and to its row.
  const [settingsPage, setSettingsPage] = useState(false);
  const [panelRef, { split }] = useElementLayout(unmeasured, pickerLayout);
  const settingsRow = useRef<HTMLButtonElement>(null), headRef = useRef<HTMLElement>(null), rootRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLElement>(null);
  const listScroll = useRef<number>(undefined);
  const closeSettings = useCallback(() => setSettingsPage(false), []);
  const browserCapture = activeTab === "browser";
  const cameraSources = useCameraSources(activeTab === "camera", loadCameras);

  const sources =
    nativeTab && !windowsUnavailable && nativeSources.kind === "ready"
      ? nativeSources.sources.filter(
          target => target.kind === "picker" || (target.kind === activeTab
            && !(target.kind === "window" && nativeSources.cloakedWindows?.has(target.sourceId))),
        )
      : [];
  const options = useSourceOptions({ nativeSources, tab: activeTab, sources, split, disabled: selectionDisabled, soundCarrier, onOptions, onRefresh,
    initial: { audio: initialAudio, showCaptureBorder: initialShowCaptureBorder, showCursor: initialShowCursor,
      renderEndpointId: initialRenderEndpointId, excludeAudio: initialExcludeAudio } });
  const refreshing = activeTab === "camera" ? cameraSources.busy : nativeSources.kind === "loading";
  const refreshLabel = t(refreshing ? "host.sourcePicker.loading" : "host.sourcePicker.refresh");
  const startNative = (target: NativeCaptureTarget) => onNative(options.selection(target));
  const startCamera = (deviceId: string) => { cameraSources.cancel(); onCamera(deviceId); };
  // The staged key only counts while its source is listed in the open tab.
  const stagedTarget = sources.find(target => target.kind !== "picker" && nativeCaptureTargetKey(target) === staged);
  const stagedCamera = activeTab === "camera" ? cameraSources.sources.findIndex(source => cameraKey(source.id) === staged) : -1;
  const stagedTitle = stagedTarget?.title ?? (stagedCamera < 0 ? undefined
    : cameraTitle(cameraSources.sources[stagedCamera], stagedCamera, t("host.device.camera")));
  const currentNativeKey = switching && currentNative && currentNative.target.kind !== "picker"
    ? nativeCaptureTargetKey(currentNative.target) : undefined;
  const stagedSameNative = Boolean(switching && currentNative && stagedTarget
    && sameNativeSelection(options.selection(stagedTarget), currentNative));
  const stagedSameCamera = Boolean(switching && initialCamera && stagedCamera >= 0
    && cameraSources.sources[stagedCamera].id === initialCamera);
  const sameSourceUnchanged = stagedSameNative || stagedSameCamera;
  const commit = sameSourceUnchanged ? undefined
    : stagedTarget ? () => startNative(stagedTarget)
    : stagedCamera < 0 ? undefined : () => startCamera(cameraSources.sources[stagedCamera].id);
  const staging = activeTab === "camera" || activeTab === "window" || activeTab === "display";
  const stageable = activeTab === "camera" ? cameraSources.sources.length > 0 : sources.some(target => target.kind !== "picker");
  const commitLabel = switching ? "host.sourcePicker.switch" : "host.start";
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
  // OBS sets its own picture and sound. What it must send stands in the options column, or under its steps on a narrow panel.
  const obsFormat = activeTab === "external" && <div className="lr-source-picker-options" role="group" aria-labelledby={`${pickerId}-obs`}>
    <small id={`${pickerId}-obs`} className="lr-sharing-heading">{t("host.sourcePicker.options")}</small><ObsFormat />
  </div>;
  const pageOffered = !split && !obsFormat;
  const onSecondPage = settingsPage && pageOffered;
  const optionsShown = split || onSecondPage;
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
        <CaptureSourceTabs id={pickerId} tabs={tabs} active={activeTab} onSelect={setTab} />

        <div
          ref={bodyRef}
          className="lr-source-picker-body"
          role="tabpanel"
          id={`${pickerId}-panel`}
          aria-labelledby={`${pickerId}-${activeTab}`}
        >
          {activeTab === "camera" ? <CameraSources {...cameraSources}
            selected={stagedCamera < 0 ? undefined : cameraSources.sources[stagedCamera].id}
            current={switching ? initialCamera : undefined}
            disabled={selectionDisabled} onRefresh={cameraSources.refresh}
            onSelect={id => setStaged(cameraKey(id))}
            onCommit={deviceId => {
              if (!(switching && initialCamera && deviceId === initialCamera)) startCamera(deviceId);
            }} /> : <>
          <div className="lr-source-picker-list">
            {browserCapture ? (
              <button
                type="button"
                className="lr-source-option is-action"
                data-current-source={switching && currentBrowser ? "" : undefined}
                aria-current={switching && currentBrowser ? "true" : undefined}
                aria-label={t("host.sourcePicker.browser")}
                disabled={selectionDisabled || !browserSupported && !onConnectApp}
                onClick={browserSupported ? onBrowser : onConnectApp}
              >
                <span className="lr-source-option-icon" aria-hidden="true">
                  <Glyph name={SOURCE_ICONS.browser} size={23} />
                </span>
                  <span className="lr-source-option-copy">
                    <strong>{t("host.sourcePicker.browser")}</strong>
                    <small>{t(browserSupported ? "host.sourcePicker.browserHint" : onConnectApp ? "client.connect.androidHint" : "host.sourcePicker.browserUnavailable")}</small>
                  </span>
                {switching && currentBrowser && <span className="lr-source-option-live"><span className="lr-source-live-dot" aria-hidden="true" />{t("channel.roomParticipants.sharing")}</span>}
              </button>
            ) : null}
            {browserCapture && <button type="button" className="lr-source-option is-action"
              disabled={selectionDisabled} onClick={onWatch} aria-label={t("watch.start")}>
              <span className="lr-source-option-icon" aria-hidden="true"><Glyph name="play" size={23} /></span>
              <span className="lr-source-option-copy"><strong>{t("watch.start")}</strong><small>{t("watch.sourceHint")}</small></span>
            </button>}

            {nativeTab && !browserCapture
              ? sources.map((target) => {
                const carrier = options.carriers.get(target);
                // The system's picker asks for its own confirmation, so its card opens it at once.
                const stages = target.kind !== "picker";
                return <NativeSourceCard
                    key={nativeCaptureTargetKey(target)}
                    target={target}
                    description={carrier && target.kind === "window"
                      ? t("host.sourcePicker.applicationSoundInUse", { title: carrier }) : undefined}
                    disabled={
                      selectionDisabled || options.exclusionUnavailable
                    }
                    selected={target === stagedTarget}
                    current={target.kind !== "picker" && nativeCaptureTargetKey(target) === currentNativeKey}
                    onPreview={onPreview}
                    onSelect={stages ? () => setStaged(nativeCaptureTargetKey(target)) : () => startNative(target)}
                    onCommit={stages ? () => {
                      if (!(switching && currentNative && sameNativeSelection(options.selection(target), currentNative))) startNative(target);
                    } : undefined}
                  />;
                })
              : null}
          </div>
          </>}

          {activeTab === "external" && external?.steps}
          {retryNativeTab && <p className="lr-source-picker-status" role="status">{t("channel.error.appDisconnected")}</p>}
          {nativeTab && <NativeSourceStatus sources={nativeSources} listed={sources.length}
            emptyLabel={windowsUnavailable ? t(browserSupported && !selectionDisabled && nativeSources.browserFallback !== false
              ? "host.sourcePicker.windowsBrowser" : "host.sourcePicker.windowsRetry") : undefined} />}
          {!split && obsFormat}
        </div>

        {/* Only the sources scroll. Beside the commit stay the one switch people reach for, and the way to the rest. */}
        {!split && options.soundSwitch}
        {pageOffered && <button ref={settingsRow} type="button" className="lr-disclosure-summary lr-source-picker-settings"
          onClick={() => { listScroll.current = bodyRef.current?.scrollTop ?? 0; setSettingsPage(true); }}>
          {t("host.sourcePicker.moreOptions")}{settingsSummary}<Glyph name="chevron" size={16} />
        </button>}
        </div>
        {(split || pageOffered) && <div className="lr-source-picker-body lr-source-picker-page" data-page hidden={!optionsShown}>
          {/* The sharing settings mount when they are shown. The source's own options lead their sections. */}
          {obsFormat || optionsShown && settings(options.groups)}
        </div>}

        {(obsPage || staging) && <footer className="lr-source-picker-foot">
          <span role="status">{obsPage ? obsPage.status : stagedTitle
            ? (sameSourceUnchanged ? `${t("channel.roomParticipants.sharing")} · ${stagedTitle}` : t("host.sourcePicker.chosen", { title: stagedTitle }))
            : stageable ? t("host.sourcePicker.choose") : null}</span>
          <Btn icon={switching ? "switchSource" : "cast"} size="compact" tone="primary" title={commitLabel} cap={commitLabel}
            disabled={obsPage ? !obsPage.ready || selectionDisabled : !commit || selectionDisabled || !!stagedTarget && options.exclusionUnavailable}
            onClick={obsPage ? obsPage.onStart : commit} />
        </footer>}
      </div>
    </div>
  );
}
