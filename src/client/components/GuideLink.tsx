import { Glyph } from "../ui/icons";
import { useCopy, type CopyKey } from "../ui/copy";
import { diagnosisGuide, diagnosisGuideLabel, type ChannelHelpTopic } from "../ui/diagnosis";
import "./channel-diagnosis-help.css";

/** The link from a piece of help to its guide, drawn one way wherever help offers it. */
export function GuideLink({ topic, label = diagnosisGuideLabel(topic) }: { topic: ChannelHelpTopic; label?: CopyKey }) {
  const { lang, t } = useCopy();
  return <a className="c3-guide-link" href={diagnosisGuide(topic, lang)} target="_blank" rel="noopener noreferrer">
    <Glyph name="book" size={15} />{t(label)}
  </a>;
}
