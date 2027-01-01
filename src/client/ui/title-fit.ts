import { elementVisible } from "./element-visible";

/** What a step serves, in em of the title: all of it, or its first characters, about four Chinese or eight Latin ones. */
export const WHOLE_TITLE = Infinity, FIRST_CHARACTERS = 4;

/** One Space Priority step: the data attribute its CSS reads, and how many em of the title it serves. */
type TitleStep = readonly [step: string, keep: number];

/**
 * Applies a row's steps in order until its title keeps what the next step serves: the whole title, or that
 * many em of it (visual language, Space Priority). The steps are data attributes on the row
 * that its CSS reads, so each measurement sees the row as the steps before it left it.
 */
function fitTitle(row: HTMLElement, titles: readonly HTMLElement[], steps: readonly TitleStep[]) {
  for (const [step] of steps) delete row.dataset[step];
  const title = titles.find(candidate => elementVisible(candidate));
  const view = title?.ownerDocument.defaultView;
  if (!title || !view) return;
  // Whole-pixel clientWidth and scrollWidth pass a title over by less than half a pixel while it shows an ellipsis.
  // A range keeps the text's full width while the box clips it.
  const text = title.ownerDocument.createRange();
  text.selectNodeContents(title);
  const style = view.getComputedStyle(title);
  const frame = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
    + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
  const em = parseFloat(style.fontSize);
  // A title that stops at a width of its own asks for no more than that.
  const limit = style.maxWidth.endsWith("px") ? parseFloat(style.maxWidth) : Infinity;
  for (const [step, keep] of steps) {
    const textWidth = Math.min(text.getBoundingClientRect().width, limit);
    if (title.getBoundingClientRect().width - frame >= Math.min(textWidth, keep * em)) return;
    row.dataset[step] = "";
  }
}

/** Keeps the rows' steps current while the rows or their titles change size, and returns the disposer, which takes the
    steps back. A row lists the titles its forms show, and the one shown is measured. */
export function observeTitleFit(view: Window & typeof globalThis,
  rows: readonly (readonly [row: HTMLElement, titles: readonly HTMLElement[], ...siblings: HTMLElement[]])[], steps: readonly TitleStep[]) {
  let frame = 0;
  const measure = () => { for (const [row, titles] of rows) fitTitle(row, titles, steps); };
  measure();
  const observer = new view.ResizeObserver(() => {
    view.cancelAnimationFrame(frame);
    frame = view.requestAnimationFrame(measure);
  });
  // A neighboring control can change size even when the entire title still fits.
  for (const [row, titles, ...siblings] of rows) for (const part of [row, ...titles, ...siblings]) observer.observe(part);
  return () => {
    view.cancelAnimationFrame(frame);
    observer.disconnect();
    for (const [row] of rows) for (const [step] of steps) delete row.dataset[step];
  };
}
