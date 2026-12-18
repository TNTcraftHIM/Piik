import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { COMPANION, PHONE_WIDTH, ROOM_INSET, ROOM_LIST, ROOM_RAIL } from "../src/client/lib/workspace-metrics";

const stylesheet = (path: string) => readFileSync(new URL(`../src/client/${path}`, import.meta.url), "utf8");
const living = stylesheet("pages/channel-living.css");
const heading = stylesheet("components/living/sidebar-heading.css");
const pixels = (source: string, pattern: RegExp) => Number(source.match(pattern)?.[1]);

test("the stylesheets size the workspace's columns as the layout measures them", () => {
  expect(pixels(living, /--room-list: (\d+)px;/)).toBe(ROOM_LIST);
  expect(pixels(living, /--room-inset: (\d+)px;/)).toBe(ROOM_INSET);
  expect(pixels(heading, /--workspace-rail: (\d+)px;/)).toBe(ROOM_RAIL);
  expect(pixels(heading, /--room-companion: (\d+)px;/)).toBe(COMPANION);
});

test("the narrowest framed workspace is still wider than the phone form", () => {
  const frame = living.match(/@media \(max-width: (\d+)px\), \(orientation: landscape\) and \(max-height: (\d+)px\) and \(pointer: coarse\) \{\s*\.c3-living-app-frame \{ --c3-content-width: 100%;/);
  const landscape = pixels(stylesheet("styles.css"), /@media \(orientation: landscape\) and \(max-height: (\d+)px\)/);
  const inset = pixels(living, /@media \(max-width: 1100px\) \{\s*\.c3-app \{ --c3-content-width: calc\(100% - (\d+)px\); \}/);
  expect(Number(frame?.[1]) + 1 - inset).toBeGreaterThan(PHONE_WIDTH);
  expect(Number(frame?.[2])).toBe(landscape);
});
