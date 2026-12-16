import { GuideLink } from "../GuideLink";
import { useCopy } from "../../ui/copy";

/** What OBS must send to Piik. OBS sets everything else, so this stands where another source's options would. */
export function ObsFormat() {
  const { t } = useCopy();
  return <div className="lr-obs-format">
    <dl>
      <div><dt>{t("screen.obsVideoEncoder")}</dt><dd>{t("screen.obsVideoEncoderValue")}</dd></div>
      <div><dt>{t("screen.obsColorFormat")}</dt><dd>{t("screen.obsColorFormatValue")}</dd></div>
      <div><dt>{t("screen.obsAudioEncoder")}</dt><dd>Opus</dd></div>
    </dl>
    <p className="lr-source-picker-note">{t("screen.obsQualityHelp")}</p>
    <GuideLink topic="obs" />
  </div>;
}
