import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { COMPANION, PHONE_WIDTH, ROOM_INSET, ROOM_LIST, ROOM_RAIL, SHORT_WORKSPACE_HEIGHT, workspaceLayout } from "../src/client/lib/workspace-metrics";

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

test("the companion tab slot offsets the opening track by the panel width and both header insets", () => {
  expect(living).toContain("padding-inline: var(--companion-bar-start) var(--companion-bar-end);");
  expect(living).toMatch(/\.c3-companion-bar-slot\s*\{\s*margin-inline-start:\s*calc\(100% \+ var\(--companion-bar-start\) \+ var\(--companion-bar-end\) - var\(--room-companion\)\);/);
});

test("the narrowest framed workspace is still wider than the phone form", () => {
  const frame = living.match(/@media \(max-width: (\d+)px\), \(orientation: landscape\) and \(max-height: (\d+)px\) and \(pointer: coarse\) \{\s*\.c3-living-app-frame \{ --c3-content-width: 100%;/);
  const landscape = pixels(stylesheet("styles.css"), /@media \(orientation: landscape\) and \(max-height: (\d+)px\)/);
  const inset = pixels(living, /@media \(max-width: 1100px\) \{\s*\.c3-app \{ --c3-content-width: calc\(100% - (\d+)px\); \}/);
  expect(Number(frame?.[1]) + 1 - inset).toBeGreaterThan(PHONE_WIDTH);
  expect(Number(frame?.[2])).toBe(landscape);
});

test("the short-window personal bar reuses the stylesheet's couch-collapse height threshold", () => {
  expect(pixels(living, /@container channel-living \(height < (\d+)px\)/)).toBe(SHORT_WORKSPACE_HEIGHT);
  expect(workspaceLayout(840, 390).shortHeight).toBe(true);
  expect(workspaceLayout(840, 519).shortHeight).toBe(true);
  expect(workspaceLayout(840, 520).shortHeight).toBe(false);
  expect(workspaceLayout(840, 580).shortHeight).toBe(false);
});

test("control requests keep their room and source, and activity actions give the text the same wrapping space", () => {
  const notices = stylesheet("pages/room-workspace/workspace-notices.css");
  const activities = stylesheet("pages/room-workspace/other-activities.css");
  const title = notices.match(/\.c3-remote-notice-title\s*\{([^}]*)\}/)?.[1];
  expect(title).toBeDefined();
  expect(title).not.toMatch(/line-clamp|overflow:\s*(hidden|clip)/);
  expect(notices).toMatch(/\.c3-remote-notice-part\s*\{[^}]*text-overflow:\s*ellipsis/);
  const space = notices.match(/\.c3-remote-banner-row > \.lr-notice-message\s*\{[^}]*flex:\s*([^;]+)/)?.[1];
  expect(space).toBeTruthy();
  expect(activities.match(/\.c3-activity-description\s*\{[^}]*flex:\s*([^;]+)/)?.[1]).toBe(space);
  expect(activities).toMatch(/\.c3-other-activity\s*\{[^}]*flex-wrap:\s*wrap/);
});

test("the room's middle pane owns scrolling beneath notices while keeping the stage minimum and short-height flow", () => {
  const activities = stylesheet("pages/room-workspace/other-activities.css");
  const notices = stylesheet("pages/room-workspace/workspace-notices.css");
  expect(living).toContain(".c3-shell:not([data-main-chat], [data-panel-below], [data-theater]) .c3-main-body {\n  overflow: hidden auto;\n  overscroll-behavior-y: contain;\n}");
  expect(living).toContain("min-height: calc(var(--c3-stage-picture-min) + var(--control-compact-size) + var(--room-inset) + 6px);");
  expect(living).toContain(".c3-shell:not([data-main-chat]) .c3-monitor:not(.is-theater) {\n  &, & .c3-monitor-grid.is-focused { overscroll-behavior-y: auto; }");
  expect(living).toContain("overflow: visible;");
  expect(living).toContain("container: channel-stage / inline-size;");
  expect(pixels(activities, /@container channel-living \(height < (\d+)px\)/)).toBe(SHORT_WORKSPACE_HEIGHT);
  expect(activities).toContain("max-height: none; overflow: visible;");
  expect(pixels(notices, /@container channel-living \(height < (\d+)px\)/)).toBe(SHORT_WORKSPACE_HEIGHT);
});
