import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { hash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { appPackageTarget } from "../scripts/app-package-targets.mjs";
import { checkWindowsVersion } from "../scripts/package-files.mjs";
import { installDesktopTunnel } from "../scripts/cloudflared.mjs";
import { checkAppPackageStatic, waitForAppPortClosed } from "../scripts/check-app-package.mjs";

const readVersion = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  execFileSync: readVersion,
  spawnSync: () => { throw new Error("Static Linux package checks must not execute a process"); },
}));
vi.mock("../scripts/process-shutdown.mjs", () => ({
  spawnProcess: () => { throw new Error("Static package checks must not launch the App"); },
  requestShutdown: () => { throw new Error("No App should be running"); },
}));

const revision = "a".repeat(40);

it.each(["piik-app.exe", "piik-server.exe"])("requires matching Windows release metadata for %s", name => {
  const version = "v3.3.0";
  const metadata = { ProductName: "Piik", OriginalFilename: name, Comments: `Source revision: ${revision}`,
    ProductVersion: version, FileVersion: version, IsPreRelease: false };
  const read = (changes: Partial<typeof metadata>) => readVersion.mockReturnValueOnce(JSON.stringify({ ...metadata, ...changes }));
  read({});
  checkWindowsVersion(name, version, revision);
  for (const mismatch of [{ ProductName: "" }, { OriginalFilename: "other.exe" }, { Comments: "different" },
    { FileVersion: "v3.2.1" }, { ProductVersion: "v3.3.0-preview.6" }, { IsPreRelease: true }]) {
    read(mismatch);
    expect(() => checkWindowsVersion(name, version, revision)).toThrow("Windows version resource mismatch");
  }
  for (const candidate of ["v3.3.0-preview.6", "development"]) {
    read({ ProductVersion: candidate, FileVersion: candidate, IsPreRelease: true });
    checkWindowsVersion(name, candidate, revision);
  }
});

it("checks the same upstream pin for a local or downloaded desktop helper before installing", async () => {
  const root = mkdtempSync(join(tmpdir(), "piik-upstream-"));
  const original = Buffer.from("fixture helper");
  const target = { ...appPackageTarget("linux-amd64")!, tunnelSha256: hash("sha256", original) };
  const supplied = join(root, "input"), output = join(root, target.tunnelName);
  const fetch = vi.fn().mockResolvedValueOnce(new Response("unexpected"))
    .mockResolvedValueOnce(new Response(original));
  vi.stubGlobal("fetch", fetch);
  try {
    writeFileSync(supplied, "wrong target");
    await expect(installDesktopTunnel(target, output, supplied)).rejects.toThrow("differs from the pinned release");
    expect(fetch).not.toHaveBeenCalled();
    await expect(installDesktopTunnel(target, output, undefined)).rejects.toThrow("differs from the pinned release");
    await installDesktopTunnel(target, output, undefined);
    expect(readFileSync(output)).toEqual(original);
    await installDesktopTunnel(target, join(root, "copy"), output);
    expect(readFileSync(join(root, "copy"))).toEqual(original);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); rmSync(root, { recursive: true, force: true }); }
});

it.each(["valid", "legacy", "writer", "revision", "web", "wasm", "architecture", "notices", "tunnel"] as const)(
  "checks existing package contents without running binaries (%s)", async scenario => {
    const root = mkdtempSync(join(tmpdir(), "piik-package-check-"));
    const write = (path: string, value: string | Buffer) => writeFileSync(join(root, path), value);
    try {
      for (const path of ["runtime/tunnel", "web/assets", "share/applications", "share/icons/hicolor/256x256/apps"])
        mkdirSync(join(root, path), { recursive: true });
      const executable = Buffer.alloc(64);
      executable.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]); executable.writeUInt16LE(0x3e, 18);
      write("piik-app", executable); write("runtime/tunnel/cloudflared", executable);
      const target = { ...appPackageTarget("linux-amd64"), tunnelSha256: hash("sha256", executable) };
      write("REVISION", revision);
      for (const path of ["LICENSE", "THIRD-PARTY-NOTICES.txt", "runtime/tunnel/THIRD-PARTY-NOTICES.txt", "web/third-party-licenses.txt"])
        write(path, "Fixture notices");
      write("web/index.html", '<script src="./assets/index-current.js"></script>');
      write("web/assets/index-current.js", 'const revision="' + revision + '"');
      write("web/assets/adapter.wasm", Buffer.from([0, 0x61, 0x73, 0x6d]));
      write("share/applications/piik-app.desktop", "Icon=piik-app\nTerminal=true\n");
      write("share/icons/hicolor/256x256/apps/piik-app.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]));
      if (scenario === "legacy" || scenario === "writer") {
        const file = "assets/piik_browser_bg-a1234567.wasm";
        write(`web/${file}`, Buffer.from([0, 97, 115, 109]));
        write("web/vite-manifest.json", JSON.stringify({
          "crates/browser/pkg/piik_browser_bg.wasm": { file },
          ...(scenario === "writer" && { "crates/browser/pkg/piik_writer_bg.wasm": { file: "assets/piik_writer_bg-b1234567.wasm" } }),
        }));
      }
      if (scenario === "revision") write("REVISION", "b".repeat(40));
      if (scenario === "web") write("web/assets/index-current.js", "export{};");
      if (scenario === "wasm") write("web/assets/adapter.wasm", "invalid");
      if (scenario === "architecture") { executable.writeUInt16LE(0xb7, 18); write("piik-app", executable); }
      if (scenario === "notices") write("web/third-party-licenses.txt", "");
      if (scenario === "tunnel") write("runtime/tunnel/cloudflared", Buffer.concat([executable, Buffer.from("changed")]));
      const checking = checkAppPackageStatic(root, target, revision, "development");
      if (scenario === "valid" || scenario === "legacy") await expect(checking).resolves.toBeUndefined();
      else await expect(checking).rejects.toThrow({ revision: "revision mismatch", web: "same source identity",
        writer: "piik_writer_bg", wasm: "Rust/WASM adapter", architecture: "does not match", notices: "license text is missing",
        tunnel: "Packaged cloudflared differs from its pin" }[scenario]);
      expect(readFileSync(join(root, "REVISION"), "ascii")).toBe(scenario === "revision" ? "b".repeat(40) : revision);
    } finally { rmSync(root, { recursive: true, force: true }); }
  },
);

it("requires a refused connection, not a silent App listener, to confirm shutdown", async () => {
  const server = createServer(socket => socket.resume());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  try {
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    await expect(waitForAppPortClosed(address.port, 300)).rejects.toThrow("left its loopback server listening");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  await expect(waitForAppPortClosed(address.port)).resolves.toBeUndefined();
}, 10_000);
