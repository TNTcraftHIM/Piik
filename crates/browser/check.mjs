import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

const listener = createServer();
await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const session = `channel-browser-${randomUUID().slice(0, 8)}`;
const executable = process.env.AGENT_BROWSER_PATH ?? (process.platform === "win32"
  ? join(process.env.APPDATA, "npm/node_modules/agent-browser/bin/agent-browser-win32-x64.exe") : "agent-browser");
async function browser(...args) {
  const child = spawn(executable, ["--session", session, "--json", ...args], { windowsHide: true, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; });
  const [code] = await once(child, "exit");
  child.stdout.destroy(); child.stderr.destroy();
  assert.equal(code, 0, stderr || stdout);
  const result = JSON.parse(stdout);
  assert(result.success, result.error);
  return result.data;
}
const web = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--config", "crates/browser/vite.config.ts"], {
  env: { ...process.env, PIIK_BROWSER_ROOM_PORT: String(port) }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
});
let serverOutput = "", result;
web.stdout.on("data", bytes => { serverOutput += bytes; });
web.stderr.on("data", bytes => { serverOutput += bytes; });
try {
  const deadline = Date.now() + 15_000;
  while (!await fetch(`${origin}/tests/browser.html`, { signal: AbortSignal.timeout(1000) }).then(response => response.ok).catch(() => false)) {
    assert(web.exitCode === null && Date.now() < deadline, serverOutput);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await browser("open", `${origin}/tests/browser.html`);
  await browser("wait", "--fn", "typeof window.runBrowserRoomCheck === 'function'");
  result = (await browser("eval", "window.runBrowserRoomCheck()" )).result;
  assert(result?.passed, JSON.stringify(result));
  for (const height of [680, 812]) {
    await browser("set", "viewport", "320", String(height));
    const measured = await browser("eval", "window.checkLauncherLayout()");
    assert.deepEqual(measured.result, { width: 320, height });
  }
  assert.deepEqual((await browser("errors")).errors, []);
} finally {
  try { await browser("close"); }
  finally {
    if (web.exitCode === null) { const exited = once(web, "exit"); web.kill(); await exited; }
    web.stdout.destroy(); web.stderr.destroy();
  }
}
const cleanup = { browserClosed: true, serverClosed: web.exitCode !== null || web.signalCode !== null };
await mkdir("build/channel-browser-check", { recursive: true });
await writeFile("build/channel-browser-check/result.json", JSON.stringify({ ...result, cleanup }, null, 2) + "\n");
console.log(JSON.stringify({ ...result, cleanup }, null, 2));
