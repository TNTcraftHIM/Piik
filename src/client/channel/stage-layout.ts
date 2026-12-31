function containedWidth(width: number, height: number, ratio: number) {
  return Math.max(0, Math.min(width, height * ratio));
}

export interface StageTile { width: number; height: number }

/** A picture alone on the stage has room beside it, so its tile holds the player's buttons at their size and the caption's in their row. */
const LONE_TILE_MIN = 336;

/** Choose the grid with the largest total contained picture area after source controls. */
// Geometry-based selection: https://github.com/jitsi/jitsi-meet/blob/master/react/features/filmstrip/functions.web.ts
export function fittedStage(width: number, height: number, ratios: readonly number[], gap: number, footer: number,
  minimumWidth: number, minimumHeight: number) {
  const count = ratios.length;
  if (!count) return { columns: 1, tiles: [] };
  const tileMinimum = count === 1 ? LONE_TILE_MIN : minimumWidth;

  const maximum = Math.min(count, Math.max(1, Math.floor((width + gap) / (minimumWidth + gap))));
  const rowsThatFit = Math.floor((height + gap) / (minimumHeight + footer + gap));
  // When the stage must scroll, compare all layouts that use the fewest possible rows.
  const rowBudget = Math.max(rowsThatFit, Math.ceil(count / maximum));
  const minimum = Math.ceil(count / rowBudget);
  let selected: { columns: number; tiles: StageTile[] } = { columns: minimum, tiles: [] };
  let largest = 0, empty = Infinity;
  for (let columns = minimum; columns <= maximum; columns++) {
    const rows = Math.ceil(count / columns);
    const cellWidth = (width - (columns - 1) * gap) / columns;
    const pictureHeight = Math.max(minimumHeight, (height - (rows - 1) * gap) / rows - footer);
    let area = 0;
    const tiles = ratios.map(ratio => {
      const pictureWidth = containedWidth(cellWidth, pictureHeight, ratio);
      area += pictureWidth * pictureWidth / ratio;
      return {
        width: Math.max(Math.min(cellWidth, tileMinimum), pictureWidth),
        height: Math.max(minimumHeight, pictureWidth / ratio),
      };
    });
    const unused = rows * columns - count;
    if (area > largest || area === largest && unused < empty) {
      selected = { columns, tiles };
      largest = area;
      empty = unused;
    }
  }
  return selected;
}

/** `previewHeight` is set where a column of the narrowest previews has to give up a little height to stand whole. */
export interface FocusedStage { width: number; height: number; beside: boolean; previewWidth: number; previewHeight?: number }

/** A preview's width in CSS pixels: its controls stay on one line, and it never becomes a second main picture. */
const PREVIEW_MIN = 232, PREVIEW_MAX = 320, PREVIEW_RATIO = 16 / 9;

/** The width of the list of other shares on an empty television (channel-living.css), its most beside pictures. */
const OFFERS_MAX = 448;

/** The width for the list of other shares beside fitted pictures: what those, bound by the height, leave free there. None
 *  where that is less than a preview's, and the list needs its place below them. */
export function offersColumn(width: number, { columns, tiles }: { columns: number; tiles: readonly StageTile[] }, gap: number, inset: number) {
  const rows = Array.from({ length: Math.ceil(tiles.length / columns) }, (_, row) => tiles.slice(row * columns, (row + 1) * columns));
  const used = Math.max(...rows.map(row => row.reduce((sum, tile) => sum + tile.width, (row.length - 1) * gap)));
  const free = Math.floor(width - used - inset);
  return free < PREVIEW_MIN ? undefined : Math.min(free, OFFERS_MAX);
}

/**
 * Give the focused picture the place that leaves it larger: above a row of its previews or beside a column of them.
 * Previews narrow, then shorten, to fit their row or column; more than fit scroll there. `caption` is the bar under a picture with the
 * tile's two border lines.
 */
export function focusedStage(width: number, height: number, ratio: number, gap: number, caption: number,
  previews: number, minimumWidth: number): FocusedStage {
  const between = (previews - 1) * gap;
  const fit = (room: number) => Math.floor(Math.max(PREVIEW_MIN, Math.min(room, width * 0.24, PREVIEW_MAX)));
  const row = fit((width - between) / previews);
  const share = Math.floor((height - between) / previews - caption);
  const column = fit(share * PREVIEW_RATIO);
  const above = containedWidth(width, height - gap - (row / PREVIEW_RATIO + caption) - caption, ratio);
  const remaining = width - column - gap;
  const beside = remaining >= minimumWidth && containedWidth(remaining, height - caption, ratio) > above;
  return { width, height, beside, previewWidth: beside ? column : row, previewHeight: beside && share * PREVIEW_RATIO < column ? share : undefined };
}
