import { useId } from "react";
import { REMOTE_SHORTCUT_KEYS } from "../../remote-control/protocol";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";

export function RemoteShortcutSelect({ value, onChange, host = false, mac = false, disabled, actualLabel, modifierLabel }: {
  value: number; onChange: (value: number) => void; host?: boolean; mac?: boolean; disabled?: boolean;
  actualLabel?: string | null;
  modifierLabel?: string | null;
}) {
  const { t } = useCopy();
  const id = useId();
  const modifiers = modifierLabel === undefined ? `Ctrl + ${mac ? "Option" : "Alt"}` : modifierLabel;
  const label = t(actualLabel !== undefined ? "remote.preferredStopKey" : host ? "remote.hostStopKey" : "remote.releaseKey");
  const help = t(actualLabel !== undefined ? "remote.preferredStopKeyHelp" : host ? "remote.hostStopKeyHelp" : "remote.releaseKeyHelp");
  return <><div className="lr-capture-device lr-remote-shortcut">
    <label htmlFor={id}><Glyph name="keyboard" size={16} />{label}</label>
    <div className="lr-capture-device-controls">
      <select id={id} aria-label={label} aria-describedby={`${id}-help`} value={value} disabled={disabled} onChange={event => onChange(Number(event.target.value))}>
        {REMOTE_SHORTCUT_KEYS.map(key => <option key={key} value={key}>{modifiers ? `${modifiers} + ` : ""}F{key}</option>)}
      </select>
    </div>
    <small id={`${id}-help`}>{help}</small>
  </div>
    {actualLabel !== undefined && <p className="lr-remote-note lr-remote-shortcut-actual" aria-live="polite">
      <Glyph name="keyboard" size={14} /> <span>{t("remote.hostStopKey")}</span>{" "}
      {actualLabel ? <kbd>{actualLabel}</kbd> : <span>{t("remote.shortcutUnbound")}</span>}
    </p>}
  </>;
}
