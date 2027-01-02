import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { recordChannelWeb } from "../scripts/channel-web-artifact.mjs";
import { checkAppPackageStatic } from "../scripts/check-app-package.mjs";
import { appPackageTarget, MACOS_MIN_VERSION } from "../scripts/app-package-targets.mjs";

const source = vi.hoisted(() => ({
  revision: "a".repeat(40), built: false, finalState: "clean", output: "", machine: 0x3e,
  cargoTarget: "", web: "", webBuilds: 0, signed: [] as string[], helperVerified: false,
}));

// Exercise the actual assembler and final export. Only external build tools,
// Git observations and license generation are replaced by the fixture.
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFileSync: (command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => {
    if (command.endsWith("powershell.exe") && options.env?.PIIK_BUILD_ROOTS)
      return JSON.parse(options.env.PIIK_BUILD_ROOTS).join("\n");
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return options.cwd;
    if (args[0] === "rev-parse") {
      return source.built && source.finalState === "revision" ? "b".repeat(40) : source.revision;
    }
    if (args[0] === "status") {
      return source.built && source.finalState === "dirty" ? " M README.md\n" : "";
    }
    throw new Error(`Unexpected Git observation: ${args.join(" ")}`);
  },
  spawnSync: (command: string, args: string[]) => {
    if (command === "codesign") {
      const path = args.at(-1)!;
      if (args.includes("--verify")) {
        if (basename(path) === "cloudflared") {
          expect(args).toEqual(["--verify", "--strict", path]);
          if (source.finalState === "invalid-helper") return { status: 1, stderr: "invalid helper signature" };
          source.helperVerified = true;
          return { status: 0, stdout: "", stderr: "" };
        }
        expect(args).toEqual(["--verify", "--deep", "--strict", "--verbose=2", path]);
        if (source.finalState === "damaged") return { status: 1, stderr: "invalid signature" };
      } else {
        expect(args).toEqual(["--force", "--sign", "-", path]);
        expect(existsSync(path)).toBe(true);
        if (path.endsWith(".app")) {
          expect(source.helperVerified).toBe(true);
          expect(existsSync(join(path, "Contents/MacOS/piik-app"))).toBe(true);
          expect(existsSync(join(path, "Contents/Resources/web/index.html"))).toBe(true);
          if (source.finalState === "sign-error") return { status: 1, stderr: "cannot sign" };
        }
        source.signed.push(basename(path));
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    if (command === "otool") return { status: 0, stdout: "minos " + MACOS_MIN_VERSION };
    if (args[0] === "+1.91.0" && args[1] === "build") {
      const executable = Buffer.alloc(64);
      if (source.machine > 0xffff) {
        executable.set([0xcf, 0xfa, 0xed, 0xfe]);
        executable.writeUInt32LE(source.machine, 4);
      } else {
        executable.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
        executable.writeUInt16LE(source.finalState === "wrong-architecture"
          ? (source.machine === 0x3e ? 0xb7 : 0x3e) : source.machine, 18);
      }
      const directory = join(source.cargoTarget, args[args.indexOf("--target") + 1]!, "release");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "piik-app"), executable);
      source.built = true;
      if (source.finalState === "output-created") {
        mkdirSync(source.output);
        writeFileSync(join(source.output, "user.txt"), "keep");
      }
    } else {
      throw new Error(`Unexpected build operation: ${args.join(" ")}`);
    }
    return { status: 0, stdout: "", stderr: "" };
  },
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, cpSync: (...args: Parameters<typeof fs.cpSync>) => {
    if (String(args[0]).endsWith("channel-web")) {
      return fs.cpSync(source.web, args[1], args[2]);
    }
    if (source.finalState === "copy") {
      fs.writeFileSync(join(source.output, "partial"), "incomplete");
      throw new Error("copy interrupted");
    }
    return fs.cpSync(...args);
  } };
});
vi.mock("../scripts/cloudflared.mjs", () => ({ installDesktopTunnel: vi.fn() }));
vi.mock("../scripts/package-licenses.mjs", () => ({
  writeAppLicenseNotices: (_repo: string, root: string, _target: unknown, tunnel: string | null) => {
    for (const file of ["LICENSE", "THIRD-PARTY-NOTICES.txt"]) writeFileSync(join(root, file), "fixture");
    if (tunnel) {
      mkdirSync(join(root, "runtime/tunnel"), { recursive: true });
      writeFileSync(join(root, "runtime/tunnel/THIRD-PARTY-NOTICES.txt"), "fixture");
    }
  },
}));
vi.mock("../scripts/build-web.mjs", () => ({
  buildWeb: (root: string) => {
    source.webBuilds++;
    return join(root, "build", "channel-web");
  },
}));
vi.mock("../scripts/release-version.mjs", () => ({ buildVersion: () => "development" }));
vi.mock("../scripts/app-package-targets.mjs", async (original) => {
  const targets = await original<typeof import("../scripts/app-package-targets.mjs")>();
  return { ...targets, appPackageTarget: (id: string) => {
    const target = targets.appPackageTarget(id);
    return target && { ...target, nodePlatform: process.platform, nodeArch: process.arch };
  } };
});

it.each(["matched", "mismatched"])("App assembly consumes an existing shared Web build (%s)", async scenario => {
  const root = mkdtempSync(join(tmpdir(), "piik-app-shared-web-")), output = join(root, "output");
  const previousArguments = process.argv, stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  source.web = join(root, "web"); source.output = output; source.cargoTarget = join(root, "target");
  source.built = false; source.finalState = "clean"; source.machine = 0x3e; source.webBuilds = 0;
  mkdirSync(join(source.web, "assets"), { recursive: true });
  writeFileSync(join(source.web, "index.html"), '<script src="/assets/index-fixture.js"></script>');
  writeFileSync(join(source.web, "assets/index-fixture.js"), source.revision);
  writeFileSync(join(source.web, "assets/adapter.wasm"), Buffer.from([0, 97, 115, 109]));
  writeFileSync(join(source.web, "third-party-licenses.txt"), "Fixture notices");
  recordChannelWeb(source.web, { version: scenario === "matched" ? "development" : "v3.0.0-beta.31", revision: source.revision });
  vi.stubEnv("CARGO_TARGET_DIR", source.cargoTarget);
  try {
    process.argv = [process.execPath, "assemble-app.mjs", output, "--target", "linux-amd64", "--web", source.web];
    vi.resetModules();
    const assembly = import("../scripts/assemble-app.mjs");
    if (scenario === "matched") {
      await assembly;
      expect(readFileSync(join(output, "web/assets/adapter.wasm"))).toEqual(Buffer.from([0, 97, 115, 109]));
      expect(source.built).toBe(true);
    } else {
      await expect(assembly).rejects.toThrow("Shared Web build identity mismatch");
      expect(existsSync(output)).toBe(false);
      expect(source.built).toBe(false);
    }
    expect(source.webBuilds).toBe(0);
  } finally { process.argv = previousArguments; stdout.mockRestore(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});

describe.each(["linux-amd64", "linux-arm64"])("App package source identity (%s)", (target) => {
  it.each(["clean", "nested", "dirty", "revision", "copy", "existing", "output-created", "wrong-architecture"])("exports only complete owned output from unchanged source (%s)", async (finalState) => {
    const root = mkdtempSync(join(tmpdir(), "piik-app-assembly-"));
    const output = join(root, ...(finalState === "nested" ? ["new-parent"] : []), "app");
    const previousArguments = process.argv;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    source.cargoTarget = join(root, "target");
    source.web = join(root, "web");
    mkdirSync(source.web);
    writeFileSync(join(source.web, "index.html"), "fixture web");
    vi.stubEnv("CARGO_TARGET_DIR", source.cargoTarget);
    source.built = false;
    source.finalState = finalState;
    source.output = output;
    source.machine = target === "linux-arm64" ? 0xb7 : 0x3e;
    try {
      if (finalState === "existing") {
        mkdirSync(output);
        writeFileSync(join(output, "user.txt"), "keep");
      }
      process.argv = [process.execPath, "assemble-app.mjs", output, "--target", target];
      vi.resetModules();
      const assembly = import("../scripts/assemble-app.mjs");
      if (finalState === "clean" || finalState === "nested") {
        await assembly;
        expect(readFileSync(join(output, "REVISION"), "ascii")).toBe(`${source.revision}\n`);
        expect(existsSync(join(output, "piik-app"))).toBe(true);
        expect(readFileSync(join(output, "web", "index.html"), "utf8")).toBe("fixture web");
        expect(existsSync(join(output, "runtime", "native"))).toBe(false);
      } else if (finalState === "existing" || finalState === "output-created") {
        await expect(assembly).rejects.toThrow(finalState === "existing" ? "must not already exist" : "EEXIST");
        expect(readFileSync(join(output, "user.txt"), "utf8")).toBe("keep");
        expect(existsSync(join(output, "piik-app"))).toBe(false);
      } else if (finalState === "copy") {
        await expect(assembly).rejects.toThrow("copy interrupted");
        expect(existsSync(output)).toBe(false);
      } else if (finalState === "wrong-architecture") {
        await expect(assembly).rejects.toThrow(`App executable does not match App package target ${target}`);
        expect(existsSync(output)).toBe(false);
      } else {
        await expect(assembly).rejects.toThrow(finalState === "dirty" ? "clean Git checkout" : "package source");
        expect(existsSync(output)).toBe(false);
      }
      expect(source.built).toBe(finalState !== "existing");
    } finally {
      process.argv = previousArguments;
      stdout.mockRestore();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it.each([
  ["darwin-arm64", "clean"], ["darwin-amd64", "clean"],
  ["darwin-arm64", "sign-error"], ["darwin-arm64", "damaged"], ["darwin-arm64", "invalid-helper"],
] as const)("seals and verifies a movable %s bundle (%s)", async (target, scenario) => {
  const root = mkdtempSync(join(tmpdir(), "piik-mac-bundle-"));
  const output = join(root, "archive");
  const previousArguments = process.argv;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  source.built = false;
  source.finalState = scenario;
  source.signed = [];
  source.helperVerified = false;
  source.output = output;
  source.machine = target === "darwin-arm64" ? 0x0100000c : 0x01000007;
  source.cargoTarget = join(root, "target");
  source.web = join(root, "web");
  mkdirSync(join(source.web, "assets"), { recursive: true });
  writeFileSync(join(source.web, "index.html"), '<script src="/assets/index-fixture.js"></script>');
  writeFileSync(join(source.web, "assets/index-fixture.js"), source.revision);
  writeFileSync(join(source.web, "assets/adapter.wasm"), Buffer.from([0, 97, 115, 109]));
  writeFileSync(join(source.web, "third-party-licenses.txt"), "Fixture notices");
  vi.stubEnv("CARGO_TARGET_DIR", source.cargoTarget);
  try {
    const helper = Buffer.alloc(64);
    helper.set([0xcf, 0xfa, 0xed, 0xfe]);
    helper.writeUInt32LE(source.machine, 4);
    const { installDesktopTunnel } = await import("../scripts/cloudflared.mjs");
    vi.mocked(installDesktopTunnel).mockImplementationOnce(async (_target, path) => writeFileSync(path, helper));
    process.argv = [process.execPath, "assemble-app.mjs", output, "--target", target, "--with-tunnel"];
    vi.resetModules();
    const assembly = import("../scripts/assemble-app.mjs");
    if (scenario === "sign-error" || scenario === "invalid-helper") {
      await expect(assembly).rejects.toThrow(scenario === "sign-error" ? "cannot sign" : "invalid helper signature");
      if (scenario === "invalid-helper") expect(source.built).toBe(false);
      expect(existsSync(output)).toBe(false);
      return;
    }
    await assembly;
    expect(source.signed).toEqual(["Piik App.app"]);
    const checking = checkAppPackageStatic(output, { ...appPackageTarget(target), tunnelSha256: hash("sha256", helper) },
      source.revision, "development");
    if (scenario === "damaged") {
      await expect(checking).rejects.toThrow("invalid signature");
      return;
    }
    await checking;
    const relocated = join(root, "Moved Piik.app");
    renameSync(join(output, "Piik App.app"), relocated);
    const contents = join(relocated, "Contents");
    const plist = readFileSync(join(contents, "Info.plist"), "utf8");
    const entry = plist.match(/<key>CFBundleExecutable<\/key><string>([^<]+)<\/string>/)![1]!;
    const executable = join(contents, "MacOS", entry);
    expect(readFileSync(executable).subarray(0, 4)).toEqual(helper.subarray(0, 4));
    expect(readFileSync(join(contents, "MacOS", "cloudflared"))).toEqual(helper);
    expect(readFileSync(join(contents, "Resources", "web/assets/index-fixture.js"), "utf8")).toBe(source.revision);
    expect(existsSync(join(contents, "MacOS", "web"))).toBe(false);
    expect(readFileSync(join(contents, "Resources", "REVISION"), "ascii").trim()).toBe(source.revision);
    expect(existsSync(join(output, "piik-app"))).toBe(false);
  } finally {
    process.argv = previousArguments;
    stdout.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
