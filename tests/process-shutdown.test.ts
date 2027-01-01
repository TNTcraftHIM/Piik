import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { spawnProcess } from "../scripts/process-shutdown.mjs";

// Match the Windows-subsystem App attaching to its hidden parent console.
// Signal only the fixture and its own waiter, after verifying both process IDs.
const fixture = `
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
class ExitFixture {
    [DllImport("kernel32.dll")] static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll")] static extern uint GetConsoleProcessList([Out] uint[] ids, uint count);
    [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint signal, uint group);
    static int Main(string[] args) {
        if (!AttachConsole(uint.MaxValue)) return 91;
        var received = new ManualResetEvent(false);
        Console.CancelKeyPress += (sender, e) => { e.Cancel = true; received.Set(); };
        for (int i = 0; i < 500 && !File.Exists("waiter"); ++i) Thread.Sleep(10);
        if (!File.Exists("waiter")) return 92;
        uint parent = uint.Parse(File.ReadAllText("waiter"));
        uint child = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
        var ids = new uint[2];
        if (parent == child || GetConsoleProcessList(ids, 2) != 2 ||
            !Array.Exists(ids, x => x == parent) || !Array.Exists(ids, x => x == child)) return 93;
        if (!GenerateConsoleCtrlEvent(0, 0) || !received.WaitOne(5000)) return 94;
        File.WriteAllText("returned", args[0]);
        return int.Parse(args[0]);
    }
}`;

it.skipIf(process.platform !== "win32")("forwards the target exit after Ctrl+C and rejects launcher failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "piik-waiter-"));
  try {
    const exe = join(root, "fixture.exe");
    writeFileSync(join(root, "fixture.cs"), fixture);
    execFileSync(join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      ["/nologo", "/target:winexe", "/out:fixture.exe", "fixture.cs"], { cwd: root, windowsHide: true });
    for (const expected of [0, 1, 7, 8]) {
      const cwd = mkdtempSync(join(root, "exit-"));
      // Reproduce a waiter that inherited an ignored Ctrl+C. Use the real launcher in that same process.
      const child = expected === 8 ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `
        Add-Type -Name Ignore -Namespace Fixture -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);'
        if (-not [Fixture.Ignore]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)) { exit 95 }
        & $env:TEST_WAITER Start $env:TEST_PAYLOAD
        exit $LASTEXITCODE
      `], { cwd, windowsHide: true, env: { ...process.env,
        TEST_WAITER: fileURLToPath(new URL("../scripts/process-shutdown.ps1", import.meta.url)),
        TEST_PAYLOAD: Buffer.from(JSON.stringify({ command: exe, arguments: [String(expected)], directory: cwd })).toString("base64"),
      } }) : await spawnProcess(exe, [String(expected)], { cwd, env: process.env, logDirectory: cwd });
      const closed = once(child, "close");
      if (expected === 8) await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
      child.stdout.resume();
      child.stderr.resume();
      writeFileSync(join(cwd, "pid.tmp"), String(child.pid));
      renameSync(join(cwd, "pid.tmp"), join(cwd, "waiter"));
      const [code, signal] = await closed;
      expect([code, signal]).toEqual([expected, null]);
      expect(readFileSync(join(cwd, "returned"), "utf8")).toBe(String(expected));
    }
    await expect(spawnProcess(join(root, "missing.exe"), [], { cwd: root, env: process.env, logDirectory: root }))
      .rejects.toThrow("Windows launcher stopped before reporting its process ID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
