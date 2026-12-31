import { useId, type ReactNode } from "react";
import type { VideoFit, VideoRotation } from "../../media/video-geometry";
import { SCREEN_BUFFER_TARGET_MAX_MS } from "../../media/viewer-playback";
import type { RoomPreferences } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";
import { Glyph, type GlyphName } from "../../ui/icons";
import { Btn, FieldCap, Pill, RowGroup, SegmentedChoice, SwitchItem } from "./primitives";
import { NumberControl } from "./NumberControl";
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
    playback?: { enabled: boolean; disabled: boolean; toggle(): void };
    autoPause: boolean;
    onChange: (enabled: boolean) => void;
  };
  remoteTouch?: {
    mode: RoomPreferences["remoteTouchMode"];
    onChange: (mode: RoomPreferences["remoteTouchMode"]) => void;
  };
}

function ModeSection({ icon, label, children }: { icon: GlyphName; label: string; children: ReactNode }) {
  return <section aria-label={label}>
    <div className="lr-viewer-settings-heading">
      <h3><Glyph name={icon} size={17} /><span>{label}</span></h3>
    </div>
    {children}
  </section>;
}

function PictureFitSettings({ fit, onChange }: { fit: VideoFit; onChange(fit: VideoFit): void }) {
  const { t } = useCopy();
  const label = t("playback.fit");
  return <ModeSection icon="tv" label={label}>
    <SegmentedChoice label={label} value={fit} onChange={onChange}
      options={[
        { value: "contain", label: t("playback.fit.contain"), icon: "fitContain" },
        { value: "cover", label: t("playback.fit.cover"), icon: "fitCover" },
        { value: "fill", label: t("playback.fit.fill"), icon: "fitStretch" },
      ]} />
  </ModeSection>;
}

export function RemoteTouchSettings({ mode, onChange }: NonNullable<PlaybackSettingsProps["remoteTouch"]>) {
  const { t } = useCopy();
  const id = useId();
  const hint = mode === "direct" ? "remote.touchMode.directHint" : "remote.touchMode.trackpadHint";
  return <ModeSection icon="mouse" label={t("remote.touchMode")}>
    <SegmentedChoice label={t("remote.touchMode")} describedBy={`${id}-hint`} value={mode} onChange={onChange}
      options={[
        { value: "direct", label: t("remote.touchMode.direct"), icon: "tv" },
        { value: "trackpad", label: t("remote.touchMode.trackpad"), icon: "mouse" },
      ]} />
    <p id={`${id}-hint`}>{t(hint)}</p>
  </ModeSection>;
}

// Local display and connection intent; media and routing keep their owners.
export function PlaybackSettings({ picture, preview, remoteTouch, buffering, overlaySettings, reconnect, onOpenConnections }: Pick<PlaybackSettingsProps, "preview" | "remoteTouch" | "buffering"> & {
  onOpenConnections?(): void;
  picture?: PlaybackSettingsProps;
  overlaySettings?: ReactNode; reconnect: ReactNode;
}) {
  const { t } = useCopy();
  return <div className="lr-viewer-settings">
    {preview && <section aria-label={t("host.preview")}>
      <RowGroup>
        {preview.playback && <SwitchItem label={t("host.showPreview")} checked={preview.playback.enabled}
          disabled={preview.playback.disabled} onChange={preview.playback.toggle} />}
        <SwitchItem checked={preview.autoPause} onChange={preview.onChange}
          label={t("host.previewAutoPause")} description={t("host.previewAutoPauseHint")} />
      </RowGroup>
    </section>}
    {picture && <PictureFitSettings fit={picture.pictureFit} onChange={picture.setPictureFit} />}
    {(picture || reconnect || onOpenConnections) && <section className="lr-playback-actions">
      {picture && <Btn icon="rotatePicture" title="playback.rotation" cap="playback.rotation"
        textTooltip hintText="playback.rotationHint"
        onClick={() => picture.setPictureRotation((picture.pictureRotation + 90) % 360 as VideoRotation)} />}
      {reconnect}
      {onOpenConnections && <Btn icon="bars" title="host.details" cap="host.details" onClick={onOpenConnections} />}
    </section>}
    {buffering && <section aria-label={t("playback.buffering")}>
      <RowGroup><SwitchItem checked={buffering.target !== null} onChange={enabled => buffering.onChange(enabled ? INITIAL_PLAYBACK_BUFFER_TARGET_MS : null)}
        disabled={buffering.status === "unsupported" && buffering.target === null}
         label={t("playback.increaseBuffer")} description={t("playback.bufferHint")} /></RowGroup>
      {buffering.target !== null && <NumberControl value={buffering.target} min={0} max={SCREEN_BUFFER_TARGET_MAX_MS} step={1} unit="ms"
        name="screen-buffer-target" label={t("playback.bufferTarget")} disabled={buffering.status === "unsupported"}
        onChange={buffering.onChange} className="lr-door-group">{input => <div className="lr-quality-heading">
          <FieldCap k="playback.bufferTarget" />
          {input}
        </div>}</NumberControl>}
      {buffering.status === "unsupported" && <Pill icon="alert" label={t("playback.bufferUnsupported")} />}
      {buffering.status === "failed" && <p className="c3-settings-error" role="alert">{t("playback.bufferFailed")}</p>}
    </section>}
    {remoteTouch && <RemoteTouchSettings {...remoteTouch} />}
    {overlaySettings && <section aria-label={t("playback.overlay")}>{overlaySettings}</section>}
  </div>;
}
