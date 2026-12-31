import { expect, test } from "vitest";
import { fittedStage, focusedStage, offersColumn } from "../src/client/channel/stage-layout";

test("maximizes the contained picture after reserving source controls, without a source-count layout table", () => {
  expect(fittedStage(1541, 655, Array(3).fill(16 / 9), 14, 62, 280, 160).columns).toBe(3);
  expect(fittedStage(1541, 655, Array(4).fill(16 / 9), 14, 62, 280, 160).columns).toBe(2);
  expect(fittedStage(360, 80, Array(4).fill(16 / 9), 14, 54, 280, 160).columns).toBe(1);
  expect(fittedStage(920, 400, [16 / 9], 14, 62, 280, 160).columns).toBe(1);
  expect(fittedStage(1541, 655, [9 / 16, 16 / 9, 9 / 16, 16 / 9], 14, 62, 280, 160).columns).toBe(4);
});

test("keeps pictures usable when the stage needs to scroll", () => {
  const ratios = Array(8).fill(16 / 9);
  const short = fittedStage(500, 121, ratios, 12, 40, 200, 160);
  expect(short.columns).toBe(2);
  expect(short.tiles).toEqual(Array(8).fill({ width: 244, height: 160 }));

  const wide = fittedStage(1500, 121, ratios, 12, 40, 200, 160);
  expect(wide.columns).toBe(4);
  expect(wide.tiles).toHaveLength(8);
  for (const tile of wide.tiles) {
    expect(tile.width).toBeCloseTo(160 * 16 / 9);
    expect(tile.height).toBeCloseTo(160);
  }

  const phone = fittedStage(390, 550, ratios, 4, 36, 200, 160);
  expect(phone.columns).toBe(1);
  expect(phone.tiles.every(tile => tile.width >= 200 && tile.height >= 160)).toBe(true);
});

test("gives a lone upright picture a tile its controls fit, and leaves upright pictures in a grid their width", () => {
  const [phone] = fittedStage(374, 497, [9 / 16], 12, 48, 200, 140).tiles;
  expect(phone).toEqual({ width: 336, height: 449 });
  expect(fittedStage(320, 497, [9 / 16], 12, 48, 200, 140).tiles[0]!.width).toBe(320);
  expect(fittedStage(1200, 497, [9 / 16, 9 / 16], 12, 48, 200, 140).tiles[0]!.width).toBeCloseTo(449 * 9 / 16);
});

test("keeps the focused picture larger than its previews and lets them fit before they scroll", () => {
  // A laptop window with both side panes open: a row under the picture would leave it smaller than its previews.
  for (const previews of [1, 2, 3, 6]) {
    const laptop = focusedStage(740, 388, 16 / 9, 12, 42, previews, 200);
    expect(laptop.beside).toBe(true);
    expect(740 - laptop.previewWidth - 12).toBeGreaterThan(laptop.previewWidth * 1.8);
  }
  // A stage taller than its picture keeps the row, and three previews share its width.
  expect(focusedStage(734, 574, 16 / 9, 12, 42, 3, 200)).toEqual({ width: 734, height: 574, beside: false, previewWidth: 232 });
  // Two previews narrow by a little to stand in the column without a scroll bar.
  const desktop = focusedStage(1330, 434, 16 / 9, 12, 42, 2, 200);
  expect(desktop.beside).toBe(true);
  expect(2 * (desktop.previewWidth * 9 / 16 + 42) + 12).toBeLessThanOrEqual(434);
  expect(desktop.previewHeight).toBeUndefined();
  // Three at their narrowest give up a few pixels of height for the same reason.
  const three = focusedStage(1284, 510, 16 / 9, 14, 42, 3, 200);
  expect(three).toMatchObject({ beside: true, previewWidth: 232 });
  expect(3 * (three.previewHeight! + 42) + 2 * 14).toBeLessThanOrEqual(510);
});

test("puts the other shares beside pictures bound by the height, and below those bound by the width", () => {
  const beside = (width: number, height: number, count: number) =>
    offersColumn(width, fittedStage(width, height, Array(count).fill(16 / 9), 12, 42, 200, 160), 12, 12);
  expect(beside(1200, 420, 1)).toBe(448);
  expect(beside(960, 420, 1)).toBe(276);
  expect(beside(700, 700, 1)).toBeUndefined();
  expect(beside(390, 500, 2)).toBeUndefined();
});
