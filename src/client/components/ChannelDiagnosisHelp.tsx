import { DisclosureSummary } from "./living/primitives";
import { GuideLink } from "./GuideLink";
import { ReportProblemButton } from "./living/ReportProblem";
import { useCopy, type CopyKey } from "../ui/copy";
import type { ChannelDiagnosis } from "../ui/diagnosis";
import "./channel-diagnosis-help.css";

/**
 * A failure's help, in the order a person works through it: the guide, then the report for a failure that is not
 * theirs to fix, such as a picture or the App that will not start; a refused password or an update to install is.
 */
export function ChannelDiagnosisHelp({ diagnosis, details, report = false }: {
  diagnosis: Pick<ChannelDiagnosis, "topic">;
  details?: readonly CopyKey[];
  report?: boolean;
}) {
  const { t } = useCopy();
  return <div className="c3-diagnosis-help">
    <GuideLink topic={diagnosis.topic} />
    {!!details?.length && <details>
      <DisclosureSummary>{t("diagnosis.details")}</DisclosureSummary>
      <ul>{details.map(key => <li key={key}>{t(key)}</li>)}</ul>
    </details>}
    {report && <ReportProblemButton topic={diagnosis.topic} size="dense" quiet />}
  </div>;
}
