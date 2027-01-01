import { Tooltip } from "../../components/living/Tooltip";
import { graphemes } from "../../lib/graphemes";

/** How much of a name before its type always stays: enough for a number or a last word. */
const KEPT_BEFORE_TYPE = 4;
/** A shorter name stays one text, which a search on the page and a copy keep whole. */
const CUT_FROM = 12;

/** A file's name on one line. One that does not fit is cut in the middle and shows in full as its hint. */
export function FileName({ name }: { name: string }) {
  const type = /\.[^.\s]{1,8}$/.exec(name)?.[0] ?? "";
  const stem = Array.from(graphemes.segment(name.slice(0, name.length - type.length)), ({ segment }) => segment);
  const start = stem.length < CUT_FROM ? name : stem.slice(0, -KEPT_BEFORE_TYPE).join("");
  return <Tooltip overflow={{ text: name, selector: ".c3-file-name > :first-child", visibleText: start }}>
    <span className="c3-file-name"><span>{start}</span><span>{name.slice(start.length)}</span></span>
  </Tooltip>;
}
