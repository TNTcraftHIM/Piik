import { compareShareKeys, groupTitles, shareTitleKey } from "../src/client/channel/presentation";
import { t } from "../src/client/ui/copy";
import { afterEach, expect, it, vi } from "vitest";
import { newShareId } from "../src/client/channel/share-id";

afterEach(() => vi.useRealTimers());

it("orders ids from one page within one millisecond and after the clock steps back", () => {
  vi.useFakeTimers();
  const ids = [newShareId(), newShareId()];
  vi.setSystemTime(Date.now() - 60_000);
  ids.push(newShareId());
  expect(ids.toSorted()).toEqual(ids);
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

const screen = (id: string) => shareTitleKey("screen", id);
const watch = (id: string) => shareTitleKey("watch", id);

it("an earlier watch and a later screen share keep their order in the dock and identical titles", () => {
  const first = watch(newShareId()), second = screen(newShareId());
  const keys = [second, first];
  const titles = groupTitles({ distinguish: false, titles: keys.map(key => ({ key, title: "video.test/clip" })) },
    (key, values) => t("en", key, values));
  expect.soft(keys.toSorted(compareShareKeys)).toEqual([first, second]);
  expect(titles.get(first)?.suffix).toBe("(1)");
});

it("a mixed list has the same result from either snapshot order", () => {
  const keys = [screen("ffffffff-ffff-4fff-8fff-ffffffffffff"), watch(newShareId()), screen(newShareId()),
    watch("00000000-0000-4000-8000-000000000000")];
  const ranked = keys.toSorted(compareShareKeys);
  expect([...keys].reverse().sort(compareShareKeys)).toEqual(ranked);
  expect(new Set(ranked).size).toBe(keys.length);
});

it("within one page a second chooser does not jump ahead when it completes first", () => {
  const first = screen(newShareId()), second = screen(newShareId());
  expect([second, first].sort(compareShareKeys)).toEqual([first, second]);
});

it("a reused id remains distinct across source kinds", () => {
  const id = newShareId();
  expect(compareShareKeys(screen(id), watch(id))).toBeLessThan(0);
  expect(compareShareKeys(watch(id), screen(id))).toBeGreaterThan(0);
});
