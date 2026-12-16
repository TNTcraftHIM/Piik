/** One Space Priority step: the data attribute its CSS reads, and whether it serves the whole title or its first characters. */
type TitleStep = readonly [step: string, wholeTitle: boolean];

/**
 * Applies a row's steps in order until its title keeps what the next step serves: the whole title, or its first four em,
 * about four Chinese or eight Latin characters (visual language, Space Priority). The steps are data attributes on the row
 * that its CSS reads, so each measurement sees the row as the steps before it left it.
 */
function fitTitle(row: HTMLElement, title: HTMLElement, steps: readonly TitleStep[]) {
  for (const [step] of steps) delete row.dataset[step];
  const view = title.ownerDocument.defaultView;
  if (!view) return;
  const firstCharacters = Math.min(title.scrollWidth, 4 * parseFloat(view.getComputedStyle(title).fontSize));
  for (const [step, wholeTitle] of steps) {
    if (title.clientWidth >= (wholeTitle ? title.scrollWidth : firstCharacters)) return;
    row.dataset[step] = "";
  }
}

/** Keeps the rows' steps current while the rows or their titles change size, and returns the disposer. */
export function observeTitleFit(view: Window & typeof globalThis, rows: readonly (readonly [row: HTMLElement, title: HTMLElement, ...siblings: HTMLElement[]])[],
  steps: readonly TitleStep[]) {
  let frame = 0;
  const measure = () => { for (const [row, title] of rows) fitTitle(row, title, steps); };
  measure();
  const observer = new view.ResizeObserver(() => {
    view.cancelAnimationFrame(frame);
    frame = view.requestAnimationFrame(measure);
  });
  // A neighboring control can change size even when the entire title still fits.
  for (const parts of rows) for (const part of parts) observer.observe(part);
  return () => { view.cancelAnimationFrame(frame); observer.disconnect(); };
}
