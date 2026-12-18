import { elementVisible } from "./element-visible";

/** One Space Priority step: the data attribute its CSS reads, and whether it serves the whole title or its first characters. */
type TitleStep = readonly [step: string, wholeTitle: boolean];

/**
 * Applies a row's steps in order until its title keeps what the next step serves: the whole title, or its first four em,
 * about four Chinese or eight Latin characters (visual language, Space Priority). The steps are data attributes on the row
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
  const firstCharacters = 4 * parseFloat(style.fontSize);
  for (const [step, wholeTitle] of steps) {
    const textWidth = text.getBoundingClientRect().width;
    if (title.getBoundingClientRect().width - frame >= (wholeTitle ? textWidth : Math.min(textWidth, firstCharacters))) return;
    row.dataset[step] = "";
  }
}

/** Keeps the rows' steps current while the rows or their titles change size, and returns the disposer. A row lists the
    titles its forms show, and the one shown is measured. */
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
  return () => { view.cancelAnimationFrame(frame); observer.disconnect(); };
}
