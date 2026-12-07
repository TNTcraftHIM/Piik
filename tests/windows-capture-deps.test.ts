import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { windowsCaptureEnvironment } from "../scripts/windows-capture-deps.mjs";

vi.mock("node:fs", () => ({ existsSync: () => true, mkdirSync: () => undefined, readFileSync: vi.fn() }));
vi.mock("node:child_process", () => ({
  spawnSync: (_command: string, args: string[]) => ({
    status: 0, stdout: args.includes("--exec-path") ? "C:/fixture/Git/mingw64/libexec/git-core" : "C:/fixture/VS/CMake/bin/cmake.exe",
  }),
}));
afterEach(() => vi.unstubAllEnvs());

it.skipIf(process.platform !== "win32" || process.arch !== "x64")("keeps the caller's MSVC linker ahead of Git utilities while exposing Perl", () => {
  const msvc = "C:\\fixture\\MSVC\\bin", prior = `${msvc};C:\\fixture\\System32`;
  vi.stubEnv("PATH", prior);
  vi.stubEnv("VPX_LIB_DIR", "C:/fixture/vpx/lib");
  vi.stubEnv("SystemRoot", "C:/fixture/Windows");
  vi.stubEnv("ProgramFiles(x86)", "C:/fixture/Program Files (x86)");
  const output = "C:/fixture/deps";
  const env = windowsCaptureEnvironment("C:/fixture/source", output);
  const paths = env.PATH.split(";");
  const gitUtilities = join("C:/fixture/Git", "usr", "bin");
  expect(paths).toContain(gitUtilities);
  const inherited = prior.split(";"), first = paths.indexOf(msvc);
  expect(paths.slice(first, first + inherited.length)).toEqual(inherited);
  expect(first).toBeLessThan(paths.indexOf(gitUtilities));
  expect(process.env.PATH).toBe(prior);
});
