import { DisclosureSummary } from "./living/primitives";
import { GuideLink } from "./GuideLink";
import { useCopy, type CopyKey } from "../ui/copy";
import type { ChannelDiagnosis } from "../ui/diagnosis";
import "./channel-diagnosis-help.css";

export function ChannelDiagnosisHelp({ diagnosis, details }: {
  diagnosis: Pick<ChannelDiagnosis, "topic">;
  details?: readonly CopyKey[];
}) {
  const { t } = useCopy();
  return <div className="c3-diagnosis-help">
    <GuideLink topic={diagnosis.topic} />
    {!!details?.length && <details>
      <DisclosureSummary>{t("diagnosis.details")}</DisclosureSummary>
      <ul>{details.map(key => <li key={key}>{t(key)}</li>)}</ul>
    </details>}
  </div>;
}
