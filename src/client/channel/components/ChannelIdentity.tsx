import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MAX_NAME_UNITS } from "../../../shared/core-limits";
import { DisclosureSummary, Chip } from "../../components/living/primitives";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy, type CopyKey } from "../../ui/copy";
import { debugOperation } from "../../lib/debug";
import { isIdentityImage } from "../identity-image";
import { useIdentityImage } from "../use-identity-image";
import { ChannelAction } from "./ChannelAction";
import { ChannelIdentityCrop } from "./ChannelIdentityCrop";
import { ChannelSettingsDialog } from "./ChannelSettingsDialog";
import "./channel-identity.css";

/** A preset's key is what a room or channel stores; its glyph is drawn when the key names a symbol that marks a status
 *  elsewhere (the music key predates its notes, so the rooms that chose it keep their key). */
export const CHANNEL_ICON_PRESETS: { icon: GlyphName; glyph?: GlyphName; name: CopyKey }[] = [
  { icon: "couch", name: "channel.identity.lounge" },
  { icon: "gamepad", name: "channel.identity.games" },
  { icon: "clapperboard", name: "channel.identity.movies" },
  { icon: "popcorn", name: "channel.identity.popcorn" },
  { icon: "headphones", glyph: "music", name: "channel.identity.music" },
  { icon: "book", name: "channel.identity.reading" },
  { icon: "heart", name: "channel.identity.heart" },
  { icon: "star", name: "channel.identity.star" },
];

function presetGlyph(preset: (typeof CHANNEL_ICON_PRESETS)[number] | undefined): GlyphName {
  return preset?.glyph ?? preset?.icon ?? "couch";
}

/** Unknown decorative keys stay in the model; only their presentation falls back. */
export function ChannelIdentityMark({ icon, picture, size = 24 }: { icon: string; picture?: string | null; size?: number }) {
  const [failed, setFailed] = useState("");
  const image = picture ?? icon;
  return <span className="c3-identity-mark" style={{ width: size, height: size }} aria-hidden="true">
    {isIdentityImage(image) && failed !== image ? <img src={image} alt="" onError={() => setFailed(image)} />
      : <Glyph name={presetGlyph(CHANNEL_ICON_PRESETS.find(value => value.icon === icon))} size={size} />}
  </span>;
}

export function ChannelIconChoices({ value, onChange, disabled = false }: {
  value: string; onChange(icon: GlyphName): void; disabled?: boolean;
}) {
  const { t } = useCopy();
  return <div className="c3-identity-options" role="group" aria-label={t("channel.identity.icon")}>
    {CHANNEL_ICON_PRESETS.map(preset => {
      const title = t(preset.name);
      return <Chip key={preset.icon} title={title} selected={value === preset.icon} disabled={disabled}
        onClick={() => onChange(preset.icon)}><Glyph name={presetGlyph(preset)} size={21} /><span>{title}</span></Chip>;
    })}
  </div>;
}

/** A file changes only the owning form's draft; that form owns Save and Cancel. */
export function ChannelIdentityImageInput({ value, onChange, disabled = false, busy, onBusyChange, presets = false, round = false, fallbackPreview }: {
  value: string | null; onChange(image: string | null): void; disabled?: boolean;
  busy: boolean; onBusyChange(busy: boolean): void; presets?: boolean; round?: boolean; fallbackPreview?: ReactNode;
}) {
  const { t } = useCopy();
  const chooser = useRef<HTMLInputElement>(null);
  const pending = useRef<ReturnType<typeof debugOperation> | null>(null);
  function finishPicker(outcome: string) {
    pending.current?.(outcome);
    pending.current = null;
  }
  useLayoutEffect(() => () => finishPicker("retired"), []);
  function chooseImage() {
    const input = chooser.current;
    if (!input || input.disabled) return;
    // The browser can accept the request without displaying a system dialog.
    finishPicker("superseded");
    pending.current = debugOperation("files", "identity-image-picker", {
      integrated: window.piikNativeWindow === "integrated", userActive: navigator.userActivation?.isActive,
    });
    input.oncancel = () => { if (input === chooser.current) finishPicker("cancelled"); };
    input.click();
  }
  const { edit, open, cancel } = useIdentityImage(onBusyChange);
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const select = (icon: string | null) => {
    cancel(); onChange(icon);
  };
  const image = value && isIdentityImage(value) ? value : null;
  const fileInput = <input ref={chooser} hidden type="file" accept="image/*" disabled={disabled} onChange={event => {
    const file = event.currentTarget.files?.[0];
    finishPicker(file ? "selected" : "empty");
    event.currentTarget.value = "";
    if (file && !disabled) void open(file);
  }} />;
  const cropActions = <>
    <ChannelAction icon="arrowUp" quiet disabled={disabled} label={t("channel.identity.changeImage")}
      onClick={chooseImage} />
    <ChannelAction icon="x" quiet label={t("common.cancel")} onClick={cancel} />
  </>;
  return <>
    {presets && <ChannelIconChoices value={value ?? "couch"} onChange={select} disabled={disabled} />}
    <div className="c3-identity-upload">
      {image && image !== failedImage ? <img className="c3-identity-image-preview" data-round={round || undefined} src={image} alt=""
        onError={() => setFailedImage(image)} /> : fallbackPreview}
      <div className="c3-identity-upload-actions">
        <ChannelAction icon="arrowUp" quiet busy={busy && !edit} disabled={disabled} hasPopup="dialog"
          label={t(image ? "channel.identity.changeImage" : "channel.identity.chooseImage")}
          onClick={chooseImage} />
        {!edit && fileInput}
        {image && <ChannelAction icon="x" quiet disabled={disabled} label={t("channel.identity.remove")} onClick={() => select(presets ? "couch" : null)} />}
      </div>
    </div>
    {image && image === failedImage && <p className="c3-settings-error" role="alert">{t("channel.identity.imageOpenFailed")}</p>}
    {edit && <ChannelSettingsDialog compact title={t("channel.identity.cropTitle")} onClose={cancel}>
      <div className="c3-settings-panels c3-identity-crop">
        {fileInput}
        <ChannelIdentityCrop image={edit.status === "ready" ? edit.image : undefined} round={round} disabled={disabled}
          message={edit.status === "loading" ? <p role="status">{t("channel.identity.openingImage")}</p>
            : <p className="c3-settings-error" role="alert">{t("channel.identity.imageOpenFailed")}</p>}
          actions={cropActions} onApply={select} />
      </div>
    </ChannelSettingsDialog>}
  </>;
}

export function ChannelIdentityPicker({ value, onChange, disabled = false, busy, onBusyChange }: {
  value: string; onChange(icon: string): void; disabled?: boolean;
  busy: boolean; onBusyChange(busy: boolean): void;
}) {
  const { t } = useCopy();
  return <fieldset className="c3-identity-picker" disabled={disabled}>
    <legend>{t("channel.identity.iconOrImage")}</legend>
    <ChannelIdentityImageInput value={value} presets
      onChange={image => onChange(image ?? "couch")} disabled={disabled} busy={busy} onBusyChange={onBusyChange} />
  </fieldset>;
}

export function ChannelIdentityFields({ name, icon, label, disabled, onName, onIcon, imageBusy, onImageBusyChange, roomPicture, selectInitialName }: {
  name: string; icon: string; label: string; disabled: boolean;
  onName(name: string): void; onIcon(icon: string): void;
  imageBusy: boolean; onImageBusyChange(busy: boolean): void;
  roomPicture?: { value?: string | null; onOpenRoom?(): void; onChange(picture: string | null): void };
  selectInitialName?: boolean;
}) {
  const id = useId();
  const initialName = useRef(selectInitialName ? name : null);
  const [refused, setRefused] = useState(false);
  const { t } = useCopy();
  return <>
    <label className="c3-identity-name" htmlFor={id}><span>{label}</span>
      <input id={id} className="c3-input" required maxLength={MAX_NAME_UNITS} autoComplete="off" value={name}
        aria-invalid={refused || undefined} onInvalid={() => setRefused(true)}
        onFocus={event => {
          if (initialName.current === name) event.currentTarget.select();
          initialName.current = null;
        }} disabled={disabled} onChange={event => {
          setRefused(false);
          // Spaces alone are no name, so `required` refuses them as it refuses an empty field.
          onName(event.target.value.trimStart());
        }} />
    </label>
    <details className="c3-identity-appearance">
      <DisclosureSummary><span>{t(roomPicture ? "room.settings.appearance" : "channel.identity.appearance")}</span>
        <span className="c3-settings-value"><ChannelIdentityMark icon={icon} picture={roomPicture?.value} size={24} /></span></DisclosureSummary>
      {roomPicture ? <fieldset className="c3-identity-picker" disabled={disabled}>
        <legend>{t("room.settings.publicIcon")}</legend>
        <ChannelIconChoices value={icon} onChange={onIcon} disabled={disabled} />
        <p className="c3-room-picture-label">{t("room.settings.picture")}</p>
        {roomPicture.value !== undefined
          ? <ChannelIdentityImageInput value={roomPicture.value} onChange={roomPicture.onChange}
              disabled={disabled} busy={imageBusy} onBusyChange={onImageBusyChange} />
          : roomPicture.onOpenRoom
            ? <ChannelAction icon="couch" quiet label={t("room.settings.openForPicture")} disabled={disabled} onClick={roomPicture.onOpenRoom} />
            : !disabled && <p role="status">{t("room.entry.opening")}</p>}
      </fieldset> : <ChannelIdentityPicker value={icon} onChange={onIcon} disabled={disabled} busy={imageBusy} onBusyChange={onImageBusyChange} />}
    </details>
  </>;
}
