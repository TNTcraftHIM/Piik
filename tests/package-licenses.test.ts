import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { writeServerLicenseNotices } from "../scripts/package-licenses.mjs";

const cargo = vi.hoisted(() => ({ notices: "" }));
vi.mock("node:child_process", () => ({
  execFileSync: (_command: string, args: string[]) => {
    if (args[0] === "--version") return "cargo-about 0.9.3";
    expect(args[0]).toBe("generate");
    writeFileSync(args[args.indexOf("--output-file") + 1], cargo.notices);
  },
}));

it("pins the omitted workspace license only for targets shipping that version of dlopen2", () => {
  const root = mkdtempSync(join(tmpdir(), "piik-notices-"));
  const file = join(root, "notices.txt");
  const render = (row: string) => {
    cargo.notices = `===== MIT License (MIT) =====\n${row} — https://example.invalid/repo\n\nCopyright (c) <year> <copyright holders>\n`;
    writeServerLicenseNotices(root, file, { rustTarget: "fixture" });
    return readFileSync(file, "utf8");
  };
  try {
    mkdirSync(join(root, "crates/mpd"), { recursive: true });
    writeFileSync(join(root, "crates/mpd/THIRD-PARTY-NOTICES.txt"), "MPD notices");
    const license = readFileSync(new URL("../licenses/dlopen2-0.8.2.txt", import.meta.url), "utf8");
    expect(render("dlopen2 0.8.2").split(license)).toHaveLength(2);
    expect(render("dlopen2_derive 0.4.3")).not.toContain(license);
    expect(() => render("dlopen2 0.9.0")).toThrow("Missing pinned license text for dlopen2@0.9.0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
