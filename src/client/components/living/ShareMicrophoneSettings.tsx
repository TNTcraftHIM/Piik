import type { ComponentProps } from "react";
import { MicrophoneSettings } from "./MicrophoneSettings";
import { useCopy } from "../../ui/copy";

/** The input of a share's commentary microphone while it is on. Its tile in the settings card turns it on and says what it does. */
export function ShareMicrophoneSettings({ available, enabled, disabled, roomMicrophone, ...settings }: ComponentProps<typeof MicrophoneSettings> & {
  available: boolean;
  roomMicrophone?: boolean;
}) {
  const { t } = useCopy();
  if (available && !enabled) return null;
  return <div className="lr-door-group lr-audio-settings">
    <h4 className="lr-sharing-heading">{t("host.commentary.include")}</h4>
    {!available && <small>{t("host.commentary.unavailable")}</small>}
    {enabled && roomMicrophone ? <small role="status">
      {t("host.commentary.duplicate")}
    </small> : null}
    {enabled ? <MicrophoneSettings {...settings} enabled={enabled} disabled={!available || disabled} /> : null}
  </div>;
}
