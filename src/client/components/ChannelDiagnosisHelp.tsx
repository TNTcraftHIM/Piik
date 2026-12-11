import { DisclosureSummary } from "./living/primitives";
import { Glyph } from "../ui/icons";
import { useCopy, type CopyKey } from "../ui/copy";
import { diagnosisGuide, diagnosisGuideLabel, type ChannelDiagnosis } from "../ui/diagnosis";
import "./channel-diagnosis-help.css";

export function ChannelDiagnosisHelp({ diagnosis, details }: {
  diagnosis: Pick<ChannelDiagnosis, "topic">;
  details?: readonly CopyKey[];
}) {
  const { lang, t } = useCopy();
  const guide = diagnosisGuide(diagnosis.topic, lang);
  return <div className="c3-diagnosis-help">
    <a href={guide} target="_blank" rel="noopener noreferrer">
      <Glyph name="book" size={16} />{t(diagnosisGuideLabel(diagnosis.topic))}
    </a>
    {!!details?.length && <details>
      <DisclosureSummary>{t("diagnosis.details")}</DisclosureSummary>
      <ul>{details.map(key => <li key={key}>{t(key)}</li>)}</ul>
    </details>}
  </div>;
}
