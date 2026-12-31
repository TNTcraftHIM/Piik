import { expect, test } from "vitest";
import { browserCheckOptions } from "../crates/server/browser-check-options.mjs";

const runner = (args: string[]) => browserCheckOptions(args, { runner: true });

test("the default five-peer check and protocol check stay distinct", () => {
  expect(browserCheckOptions([])).toMatchObject({ scenario: undefined, active: [0, 1, 2, 3, 4] });
  expect(runner(["--built-server"])).toEqual({ ...browserCheckOptions([]), builtServer: true });
  expect(runner(["--protocol", "--built-server"])).toMatchObject({ scenario: "protocol", active: [], builtServer: true });
  expect(() => browserCheckOptions(["--protocol"])).toThrow();
});

test.each([
  ["backup", [1]], ["identity", [0, 1]], ["playback", [0, 1]], ["rooms", [0, 1, 2]],
  ["hosts", [0, 1, 2]], ["lifecycle", [0, 1, 2]], ["native", [0, 1, 2]], ["previews", [0, 1, 2]],
  ["app", [0, 1, 2, 3]], ["base", [0, 1, 2, 3, 4]],
] as const)("both entries select %s with the same participants", (scenario, active) => {
  const flag = "--" + scenario;
  expect(browserCheckOptions([flag])).toMatchObject({ scenario, active, manualRelay: false });
  expect(runner([flag, "--built-server"])).toEqual({ ...browserCheckOptions([flag]), builtServer: true });
});

test("manual relay belongs to App, in either option order", () => {
  expect(browserCheckOptions(["--app", "--manual-app-relay"])).toMatchObject({ scenario: "app", manualRelay: true });
  expect(runner(["--manual-app-relay", "--built-server", "--app"])).toMatchObject({ scenario: "app", manualRelay: true });
});

test.each([
  [""], ["--"], ["--multi"], ["--previews=true"], ["--app --manual-app-relay"], ["-", "-", "a", "p", "p"],
  ["--app", "--previews"], ["--backup", "--rooms"], ["--app", "--app"], ["--manual-app-relay"],
  ["--previews", "--manual-app-relay"], ["--protocol", "--rooms"], ["--protocol", "--manual-app-relay"],
].map(args => ({ args })))("rejects invalid arguments $args before running a check", ({ args }) => {
  expect(() => browserCheckOptions(args)).toThrow();
  expect(() => runner(args)).toThrow();
});
