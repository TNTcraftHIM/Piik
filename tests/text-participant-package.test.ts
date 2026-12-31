import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { tarExecutable } from "../scripts/archive-tool.mjs";

const project = fileURLToPath(new URL("..", import.meta.url));
const npm = process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");

test("stable SDK packages require their clean source; development and beta keep dirty provenance", () => {
  const root = mkdtempSync(join(tmpdir(), "piik-sdk-package-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const write = (name: string, text: string) => { const file = join(root, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const buildMarker = join(root, "build/fixture-built");
  const source = "crates/browser/node/index.ts";
  const packageEntry = join(root, "scripts/package-text-participant.mjs");
  const run = (version: string, suffix: string, changeDuringBuild = false) => {
    const output = join(root, "build", suffix);
    const result = spawnSync(process.execPath, [packageEntry, output], {
      cwd: root, encoding: "utf8", windowsHide: true,
      env: { ...process.env, npm_execpath: npm, PIIK_BUILD_VERSION: version,
        PIIK_SDK_FIXTURE_CHANGE: changeDuringBuild ? "1" : "", TMP: join(root, "build"), TEMP: join(root, "build") },
    });
    return { ...result, output };
  };
  try {
    git("init", "--quiet");
    expect(resolve(git("rev-parse", "--show-toplevel"))).toBe(resolve(root));
    for (const file of ["package-text-participant.mjs", "build-workspace.mjs", "package-files.mjs", "release-version.mjs"]) {
      mkdirSync(join(root, "scripts"), { recursive: true });
      copyFileSync(join(project, "scripts", file), join(root, "scripts", file));
    }
    symlinkSync(resolve(project, "node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    write(".gitignore", "/build/\n/node_modules/\n/crates/browser/pkg/\n");
    const { ws, zod } = JSON.parse(readFileSync(join(project, "package.json"), "utf8")).devDependencies;
    write("package.json", JSON.stringify({ type: "module", license: "MIT", devDependencies: { ws, zod } }));
    write("crates/core/development-version.json", '{"major":3,"minor":0}\n');
    write("LICENSE", "Generated fixture license\n");
    write("crates/browser/node/README.md", "Generated SDK packaging fixture\n");
    write(source, 'export const generated = "unchanged";\n');
    // Exercise the real package entry, TypeScript, esbuild and npm pack without a Rust build.
    write("scripts/package-licenses.mjs", 'import {writeFileSync} from "node:fs"; export function writeChannelWebLicenseNotices(_root, output) {writeFileSync(output,"Generated notices\\n");}\n');
    write("crates/browser/build.mjs", `import {mkdirSync,writeFileSync,appendFileSync} from "node:fs";
mkdirSync("build",{recursive:true}); writeFileSync("build/fixture-built","built");
mkdirSync("crates/browser/pkg",{recursive:true});
writeFileSync("crates/browser/pkg/piik_browser_bg.wasm",new Uint8Array([0,97,115,109,1,0,0,0]));
if(process.env.PIIK_SDK_FIXTURE_CHANGE) appendFileSync(${JSON.stringify(source)},"export const duringBuild=true;\\n");
`);
    git("add", "--", ".");
    git("-c", "user.name=Piik fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=.git/hooks", "commit", "--quiet", "-m", "SDK packaging fixture");
    const revision = git("rev-parse", "HEAD");
    mkdirSync(join(root, "build"));
    write(source, 'export const generated = "dirty";\n');
    const rejected = run("v3.0.0", "dirty-stable");
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("clean Git checkout");
    expect(existsSync(buildMarker)).toBe(false);
    expect(existsSync(rejected.output)).toBe(false);

    for (const [version, suffix] of [["development", "dev"], ["v3.0.0-beta.114", "beta"]]) {
      const built = run(version, suffix);
      expect(built.status, built.stderr).toBe(0);
      const descriptor = JSON.parse(readFileSync(join(built.output, "text-participant.release.json"), "utf8"));
      expect(descriptor).toMatchObject({ schema: 2, version, revision, target: "text-participant" });
      const metadata = JSON.parse(execFileSync(tarExecutable(), ["-xOf", join(built.output, descriptor.artifact), "package/package.json"], { encoding: "utf8", windowsHide: true }));
      expect(metadata.piikBuild).toEqual({ version, revision, dirty: true });
    }

    git("restore", "--", source);
    const clean = run("v3.0.0", "clean-stable");
    expect(clean.status, clean.stderr).toBe(0);
    const descriptor = JSON.parse(readFileSync(join(clean.output, "text-participant.release.json"), "utf8"));
    const metadata = JSON.parse(execFileSync(tarExecutable(), ["-xOf", join(clean.output, descriptor.artifact), "package/package.json"], { encoding: "utf8", windowsHide: true }));
    expect(metadata.piikBuild).toEqual({ version: "v3.0.0", revision, dirty: false });
    expect(metadata.dependencies).toEqual({ ws, zod });
    expect(readFileSync(join(clean.output, descriptor.artifact + ".sha256"), "utf8").trim()).toBe(`${descriptor.artifactSha256}  ${descriptor.artifact}`);

    const changed = run("v3.0.0", "changed-during-build", true);
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toContain("clean Git checkout");
    expect(existsSync(join(changed.output, "text-participant.release.json"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60_000);
