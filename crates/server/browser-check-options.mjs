import { parseArgs } from "node:util";

// Each scenario owns its browser indices. Omitting a scenario selects the five-peer media check.
const all = [0, 1, 2, 3, 4];
const groups = {
  backup: [1], identity: [0, 1], playback: [0, 1], app: [0, 1, 2, 3], base: all,
  lifecycle: [0, 1, 2], rooms: [0, 1, 2], hosts: [0, 1, 2], native: [0, 1, 2], previews: [0, 1, 2],
};

export function browserCheckOptions(args, { runner = false } = {}) {
  const names = [...Object.keys(groups), "manual-app-relay"];
  if (runner) names.push("protocol", "built-server");
  const options = Object.fromEntries(names.map(name => [name, { type: "boolean" }]));
  const { values } = parseArgs({ args, options });
  const selected = Object.keys(values).filter(name => name !== "built-server" && name !== "manual-app-relay");
  if (selected.length > 1 || Object.keys(values).length !== args.length)
    throw new Error("Choose at most one browser check and pass each option once");
  const [scenario] = selected;
  const manualRelay = !!values["manual-app-relay"];
  if (manualRelay && scenario !== "app") throw new Error("Use --manual-app-relay with --app only");
  return { scenario, active: scenario === "protocol" ? [] : scenario ? groups[scenario] : all, manualRelay, builtServer: !!values["built-server"] };
}
