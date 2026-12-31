import { useId, useState, type Ref } from "react";
import { useCopy } from "../../ui/copy";
import { Glyph, type GlyphName } from "../../ui/icons";
import { Tooltip } from "./Tooltip";

/** One visual source card; its caller owns discovery and preview resources.
 *  A card with `onCommit` only stages its source: the picker's commit, a double click or Enter on the staged card starts it.
 *  A card given `appIcon` shows it before the title; without the picture, or when it fails to load, the card's glyph stands there. */
export function CaptureSourceCard({ title, description, action, icon, preview, appIcon, disabled, selected, current,
  nativeKey, cameraKey, buttonRef, onPreview, onSelect, onCommit }: {
  title: string; description?: string; action: string; icon: GlyphName; preview?: string | null; appIcon?: string | null;
  disabled?: boolean; selected?: boolean; current?: boolean; nativeKey?: string; cameraKey?: string;
  buttonRef?: Ref<HTMLButtonElement>; onPreview?: () => void; onSelect: () => void; onCommit?: () => void;
}) {
  const { t } = useCopy();
  const descriptionId = useId();
  const [brokenIcon, setBrokenIcon] = useState<string>();
  return <Tooltip overflow={{ text: title, selector: ".lr-source-option-copy strong" }} className="lr-source-option-hint">
    <button ref={buttonRef} type="button" className={`lr-source-option${preview === undefined ? " is-action" : ""}`}
      data-native-source={nativeKey} data-camera-source={cameraKey}
      data-current-source={current ? "" : undefined} aria-current={current ? "true" : undefined}
      aria-label={action} aria-describedby={description ? descriptionId : undefined} aria-pressed={onCommit ? !!selected : undefined} disabled={disabled}
      onMouseEnter={onPreview} onFocus={onPreview} onClick={onSelect} onDoubleClick={onCommit}
      onKeyDown={onCommit && selected ? event => {
        if (event.key === "Enter" && !event.repeat) { event.preventDefault(); onCommit(); }
      } : undefined}>
      {preview === undefined && <span className="lr-source-option-icon" aria-hidden="true"><Glyph name={icon} size={23} /></span>}
      <span className="lr-source-option-copy">
        {appIcon !== undefined && (appIcon && appIcon !== brokenIcon
          ? <img className="lr-source-option-app" src={appIcon} alt="" onError={() => setBrokenIcon(appIcon)} />
          : <Glyph name={icon} size={16} className="lr-source-option-app" />)}
        <strong>{title}</strong>
        {current && <span className="lr-source-option-live"><span className="lr-source-live-dot" aria-hidden="true" />{t("channel.roomParticipants.sharing")}</span>}
        {description && <small id={descriptionId}>{description}</small>}
      </span>
      {preview !== undefined && <span className="lr-source-option-preview" aria-hidden="true">
        {preview ? <img src={preview} alt="" /> : <Glyph name={icon} size={23} />}
      </span>}
    </button>
  </Tooltip>;
}
