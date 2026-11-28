import { useId, type ReactNode } from "react";
import type { ViewerRoutePreference } from "../../../shared/protocol";
import type { VideoFit, VideoRotation } from "../../media/video-geometry";
import { SCREEN_BUFFER_TARGET_MAX_MS } from "../../media/viewer-playback";
import type { RoomPreferences } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { Btn, Cap, Chip, FieldCap, Pill, RowGroup, SegmentedChoice, SwitchItem } from "./primitives";
import { NumberControl } from "./NumberControl";
import { Tooltip } from "./Tooltip";
import "./playback-controls.css";

// Editable starting target; the browser owns actual playout delay.
const INITIAL_PLAYBACK_BUFFER_TARGET_MS = 300;

export interface PlaybackSettingsProps {
  pictureFit: VideoFit;
  setPictureFit: (fit: VideoFit) => void;
  pictureRotation: VideoRotation;
  setPictureRotation: (rotation: VideoRotation) => void;
  buffering?: {
    target: number | null;
    status: "supported" | "unsupported" | "failed" | null;
    onChange(target: number | null): void;
  };
  preview?: {
    autoPause: boolean;
    onChange: (enabled: boolean) => void;
  };
  remoteTouch?: {
    mode: RoomPreferences["remoteTouchMode"];
    onChange: (mode: RoomPreferences["remoteTouchMode"]) => void;
  };
  route?: {
    preference: ViewerRoutePreference;
    sfuAvailable: boolean;
    sfuOnly: boolean;
    peerOnly: boolean;
    disabled: boolean;
    rejected: boolean;
    onChange: (preference: ViewerRoutePreference) => void;
  };
  relayVolunteer?: {
    enabled: boolean;
    pending: boolean;
    disabled: boolean;
    capacity: number;
    minimum: number;
    maximum: number;
    available: boolean;
    onChange: (enabled: boolean) => void;
    onCapacityChange: (capacity: number) => void;
  };
}

export function PlaybackPictureControls({ settings, captions = false }: {
  settings: Pick<PlaybackSettingsProps, "pictureFit" | "setPictureFit" | "pictureRotation" | "setPictureRotation">;
  captions?: boolean;
}) {
  const { t } = useCopy();
  const nextFit = settings.pictureFit === "contain" ? "cover" : settings.pictureFit === "cover" ? "fill" : "contain";
  return <>
    <Btn icon={settings.pictureFit === "contain" ? "fitContain" : settings.pictureFit === "cover" ? "fitCover" : "fitStretch"}
      title="playback.changeFit" cap={captions ? `playback.fit.${settings.pictureFit}` : undefined}
      hint={`hint-fit-${settings.pictureFit}`} hintText="playback.fitCycle"
      hintVars={{ current: t(`playback.fit.${settings.pictureFit}`), next: t(`playback.fit.${nextFit}`) }}
      onClick={() => settings.setPictureFit(nextFit)} />
    <Btn icon="rotatePicture" title="playback.rotation" cap={captions ? "playback.rotation" : undefined}
      hint="hint-picture-rotation" hintText="playback.rotationHint"
      onClick={() => settings.setPictureRotation((settings.pictureRotation + 90) % 360 as VideoRotation)} />
  </>;
}

export function RemoteTouchSettings({ mode, onChange }: NonNullable<PlaybackSettingsProps["remoteTouch"]>) {
  const { t } = useCopy();
  const id = useId();
  const hint = mode === "direct" ? "remote.touchMode.directHint" : "remote.touchMode.trackpadHint";
  return <section aria-label={t("remote.touchMode")}>
    <div className="lr-viewer-settings-heading">
      <h3><Glyph name="mouse" size={17} /><span>{t("remote.touchMode")}</span></h3>
    </div>
    <SegmentedChoice label={t("remote.touchMode")} describedBy={`${id}-hint`} value={mode} onChange={onChange}
      options={[
        { value: "direct", label: t("remote.touchMode.direct"), icon: "tv" },
        { value: "trackpad", label: t("remote.touchMode.trackpad"), icon: "mouse" },
      ]} />
    <p id={`${id}-hint`}>{t(hint)}</p>
  </section>;
}

export function PlaybackSettingsHeading({ onClose }: { onClose(): void }) {
  const { t } = useCopy();
  return <header className="lr-viewer-settings-heading lr-playback-settings-heading">
    <h3>{t("playback.more")}</h3>
    <Btn icon="x" title="common.close" quiet size="compact" textTooltip onClick={onClose} />
  </header>;
}

// Local display and connection intent; media and routing keep their owners.
export function PlaybackSettings({ picture, windowControls, preview, remoteTouch, route, relayVolunteer, buffering, overlaySettings, reconnect }: Pick<PlaybackSettingsProps, "preview" | "remoteTouch" | "route" | "relayVolunteer" | "buffering"> & {
  picture?: PlaybackSettingsProps;
  windowControls?: ReactNode; overlaySettings?: ReactNode; reconnect: ReactNode;
}) {
  const { t } = useCopy();
  const routeHint = route?.rejected ? "playback.routeRejected" : route?.sfuOnly ? "playback.routeSfuOnly"
    : route?.peerOnly ? "playback.routePeerOnly" : !route?.sfuAvailable ? "playback.routeNoSfu"
    : `playback.routeHint.${route.preference}` as const;
  const detailedSections = [preview, buffering, remoteTouch, overlaySettings, route || relayVolunteer || reconnect].filter(Boolean).length;
  return <div className={`lr-viewer-settings${detailedSections <= 1 ? " is-single" : ""}`}>
    {picture && <section className="lr-playback-compact-picture" aria-label={t("playback.viewControls")}>
      <div className="lr-viewer-settings-heading">
        <h3><Glyph name="tv" size={17} /><span>{t("playback.viewControls")}</span></h3>
      </div>
      {windowControls}
      <div className="lr-playback-picture-options"><PlaybackPictureControls settings={picture} captions /></div>
    </section>}
    {preview && <section aria-label={t("host.preview")}>
      <div className="lr-viewer-settings-heading">
        <h3><Glyph name="tv" size={17} /><span>{t("host.preview")}</span></h3>
      </div>
      <RowGroup><SwitchItem checked={preview.autoPause} onChange={preview.onChange}
        label={t("host.previewAutoPause")} note={t("host.previewAutoPauseHint")} hint="hint-local-pause" /></RowGroup>
      <p>{t("host.previewAutoPauseHint")}</p>
    </section>}
    {buffering && <section aria-label={t("playback.buffering")}>
      <div className="lr-viewer-settings-heading"><h3><Glyph name="clock" size={17} /><Cap k="playback.buffering" /></h3></div>
      <RowGroup><SwitchItem checked={buffering.target !== null} onChange={enabled => buffering.onChange(enabled ? INITIAL_PLAYBACK_BUFFER_TARGET_MS : null)}
        disabled={buffering.status === "unsupported" && buffering.target === null}
         label={t("playback.increaseBuffer")} /></RowGroup>
      {buffering.target !== null && <NumberControl value={buffering.target} min={0} max={SCREEN_BUFFER_TARGET_MAX_MS} step={1} unit="ms"
        name="screen-buffer-target" label={t("playback.bufferTarget")} disabled={buffering.status === "unsupported"}
        onChange={buffering.onChange} className="lr-door-group">{input => <div className="lr-quality-heading">
          <FieldCap k="playback.bufferTarget" />
          <Tooltip kind="hint-metric-video-buffer" text={t("playback.bufferHint")}>{input}</Tooltip>
        </div>}</NumberControl>}
      <p>{t("playback.bufferHint")}</p>
      {buffering.status === "unsupported" && <Pill icon="alert" label={t("playback.bufferUnsupported")} comic="warning" />}
      {buffering.status === "failed" && <Pill icon="alert" tone="bad" label={t("playback.bufferFailed")} comic="settings-failed" />}
    </section>}
    {remoteTouch && <RemoteTouchSettings {...remoteTouch} />}
    {overlaySettings && <section aria-label={t("playback.overlay")}>
      <div className="lr-viewer-settings-heading">
        <h3><Glyph name="danmaku" size={17} /><span>{t("playback.overlay")}</span></h3>
      </div>
      {overlaySettings}
    </section>}
    {(route || relayVolunteer || reconnect) && <section aria-label={t("playback.connection")}>
      <div className="lr-viewer-settings-heading">
        <h3><Glyph name="branch" size={17} /><span>{t("playback.connection")}</span></h3>
        {reconnect}
      </div>
      {route && <>
        <RowGroup>{(["auto", "p2p", "sfu"] as const).map(preference => {
          const locked = preference === "p2p" && route.sfuOnly ? "playback.routeSfuOnly"
            : preference === "sfu" && !route.sfuAvailable ? route.peerOnly ? "playback.routePeerOnly" : "playback.routeNoSfu" : undefined;
          return <Chip key={preference}
            selected={route.preference === preference} title={t(`playback.route.${preference}`)}
            disabled={route.disabled || Boolean(locked)}
            hint={locked ? preference === "p2p" ? "hint-route-sfu-required" : "hint-route-p2p-required"
              : preference === "auto" ? "hint-route-auto" : preference === "p2p" ? "hint-route-p2p" : "hint-route-sfu"}
            hintText={t(locked ?? `playback.routeHint.${preference}`)}
            onClick={() => { if (route.preference !== preference) route.onChange(preference); }}>
            <Cap k={`playback.route.${preference}`} />
          </Chip>;
        })}</RowGroup>
        <p className={route.rejected ? "is-error" : undefined} role={route.rejected ? "status" : undefined}>{t(routeHint)}</p>
      </>}
      {relayVolunteer && <div className="lr-viewer-relay-setting" aria-busy={relayVolunteer.pending}>
        <div className="lr-door-group">
        <RowGroup>
          <SwitchItem checked={relayVolunteer.enabled} disabled={relayVolunteer.disabled}
            onChange={relayVolunteer.onChange} label={t("playback.relayVolunteer")}
            note={t(relayVolunteer.available ? "playback.relayVolunteerHint" : "playback.relayUnavailable")} hint="hint-relay-volunteer" />
        </RowGroup>
        {relayVolunteer.enabled && <NumberControl value={relayVolunteer.capacity} min={relayVolunteer.minimum} max={relayVolunteer.maximum}
          step={1} unit={t(relayVolunteer.capacity === 1 ? "playback.relayPerson" : "playback.relayPeople")} name="relay-capacity" label={t("playback.relayLimit")}
          disabled={relayVolunteer.disabled || !relayVolunteer.available} onChange={relayVolunteer.onCapacityChange}
          className="lr-door-group">{input => <div className="lr-quality-heading">
            <FieldCap k="playback.relayLimit" />
            <Tooltip kind="hint-relay-volunteer" text={`${t("playback.relayLimit")}\n${t("playback.relayVolunteerHint")}`}>{input}</Tooltip>
          </div>}</NumberControl>}
        </div>
        <p>{t(relayVolunteer.available ? "playback.relayVolunteerHint" : "playback.relayUnavailable")}</p>
      </div>}
    </section>}
  </div>;
}
