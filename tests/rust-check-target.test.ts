import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";

const build = vi.hoisted(() => ({
  target: undefined as string | undefined,
  missing: false, fail: false, fresh: false,
  calls: [] as { command: string; args: string[]; env: NodeJS.ProcessEnv }[],
  paths: {} as Record<string, string>,
}));

vi.mock("node:child_process", () => ({
  spawnSync: (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    build.calls.push({ command, args, env: { ...options.env } });
    return { status: 0 };
  },
  spawn: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
    build.calls.push({ command, args, env: { ...options.env } });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    const manifest = args[args.indexOf("--manifest-path") + 1]!;
    const name = args[args.indexOf("--bin") + 1]!;
    // The reported path is intentionally unlike the cache's conventional layout.
    const executable = join(options.cwd, "emitted", build.target ?? "host", `${name}.current`);
    build.paths[name] = executable;
    queueMicrotask(() => {
      const artifact = { reason: "compiler-artifact", manifest_path: manifest,
        target: { kind: ["bin"], name }, profile: { test: false }, executable, fresh: build.fresh };
      for (const record of [
        { ...artifact, manifest_path: join(options.cwd, "dependency/Cargo.toml"), executable: "wrong-package" },
        { ...artifact, profile: { test: true }, executable: "test-harness" },
        ...(build.missing ? [] : [artifact]),
        { ...artifact, target: { kind: ["bin"], name: "another-bin" }, executable: "last-other-bin" },
        { reason: "compiler-message", message: { rendered: "fixture compiler warning\n" } },
        { reason: "build-finished", success: !build.fail },
      ]) child.stdout.write(`${JSON.stringify(record)}\n`);
      child.stdout.end();
      setImmediate(() => child.emit("close", build.fail ? 101 : 0));
    });
    return child;
  },
}));

vi.mock("../scripts/build-web.mjs", () => ({
  buildWeb: (_root: string, options: { cargoTarget?: string }) => {
    expect(options.cargoTarget).toBe(process.env.CARGO_TARGET_DIR);
    return "matched-web";
  },
  verifyCheckoutWeb: (root: string, directory: string) => {
    expect(root).toBe(process.cwd());
    expect(directory).toBe("downloaded-web");
    return "verified-web";
  },
}));

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function setup(target?: string) {
  build.target = target; build.missing = false; build.fail = false; build.fresh = false;
  build.calls = []; build.paths = {};
  vi.stubEnv("CARGO_TARGET_DIR", join(process.cwd(), "shared-cache"));
  vi.stubEnv("CARGO_BUILD_TARGET", target);
  vi.stubEnv("PIIK_WEB_DIR", undefined);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.resetModules();
}

test.each([undefined, "x86_64-pc-windows-msvc"])(
  "standard checks use this build's reported executable with target %s", async target => {
    setup(target);
    build.fresh = target !== undefined;
    await import("../scripts/check-rust.mjs");
    const cargo = build.calls.filter(call => call.command === "cargo");
    expect(cargo.every(call => call.env.CARGO_BUILD_TARGET === target)).toBe(true);
    const serverTests = cargo.find(call => call.args[1] === "test" && call.args.includes("crates/server/Cargo.toml"))!;
    expect(serverTests.env.CHANNEL_NATIVE_EXECUTABLE).toBe(build.paths["piik-native"]);
    const protocol = build.calls.find(call => call.args[0] === "crates/server/run-browser-check.mjs")!;
    expect(protocol.env.CHANNEL_EXECUTABLE).toBe(build.paths["piik-server"]);
    expect(protocol.env.CHANNEL_NATIVE_EXECUTABLE).toBe(build.paths["piik-native"]);
    expect(protocol.args).toContain("--built-server");
    expect(protocol.env.PIIK_WEB_DIR).toBe("matched-web");
    expect(cargo.filter(call => call.args[1] === "build").every(call => call.args.includes("--message-format=json-render-diagnostics"))).toBe(true);
    expect(process.stderr.write).toHaveBeenCalledWith("fixture compiler warning\n");
  },
);

test("packaging checks run the protocol against the verified shared Web", async () => {
  setup();
  vi.stubEnv("PIIK_WEB_DIR", "downloaded-web");
  await import("../scripts/check-rust.mjs");
  const protocol = build.calls.find(call => call.args[0] === "crates/server/run-browser-check.mjs");
  expect(protocol?.env.PIIK_WEB_DIR).toBe("verified-web");
});

test.each(["missing", "failed"])("standard checks never fall back to an old executable after a %s build", async failure => {
  setup("x86_64-pc-windows-msvc");
  build.missing = failure === "missing"; build.fail = failure === "failed";
  vi.stubEnv("CHANNEL_NATIVE_EXECUTABLE", "previous-run.exe");
  await expect(import("../scripts/check-rust.mjs")).rejects.toThrow(failure === "missing"
    ? "Cargo did not report the piik-native executable" : "cargo build failed with exit code 101");
  expect(build.calls.some(call => call.args[1] === "test" && call.args.includes("crates/native/Cargo.toml"))).toBe(false);
  expect(build.calls.some(call => call.args[0] === "crates/server/run-browser-check.mjs")).toBe(false);
});
