// Evidence harness, not part of the product: one admission cell in a running browser.
//   node gate.mjs <debug port> <out.json> <floor> <candidate> <workload> <fps> <max bitrate> [<json of more: shape, cap, priority, retire, hint, before, after, shared, cpus, load, afterReturn>]
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createShaper } from "./shaper.mjs";

const [port, out, floor, candidate, workload, fps, maxBitrate, more = "{}"] = process.argv.slice(2);
const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const socket = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
let next = 0;
const waiting = new Map();
socket.onmessage = event => {
  const message = JSON.parse(event.data);
  const pending = message.id && waiting.get(message.id);
  if (!pending) return;
  waiting.delete(message.id);
  if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result);
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++next;
  waiting.set(id, { resolve, reject });
  socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const { targetId } = await send("Target.createTarget", { url: "about:blank", newWindow: true, width: 1280, height: 800 });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
const evaluate = async expression => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
};
try {
  await send("Page.enable", {}, sessionId);
  await send("Page.navigate", { url: `http://127.0.0.1:8799/send.html?${Date.now()}` }, sessionId);
  for (let i = 0; i < 100; i++) {
    if (await evaluate("typeof gate === 'function'").catch(() => false)) break;
    await sleep(200);
  }
  await evaluate("ready");
  const cell = { floor, candidate, workload, fps: Number(fps), maxBitrate: Number(maxBitrate), hint: "motion", ramp: 14, settle: 2, before: 6, after: 12, ...JSON.parse(more) };
  // "cpus": the sender's process runs on this many logical processors. It is the renderer that worked while the page spun.
  if (cell.cpus) {
    const processes = async () => new Map((await send("SystemInfo.getProcessInfo")).processInfo.map(info => [info.id, info]));
    const before = await processes();
    await evaluate("spin(800)");
    const after = await processes();
    const senderPid = [...after.values()].filter(info => info.type === "renderer")
      .map(info => [info.id, info.cpuTime - (before.get(info.id)?.cpuTime ?? 0)]).sort((a, b) => b[1] - a[1])[0][0];
    execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${senderPid}).ProcessorAffinity = [IntPtr]${(1n << BigInt(cell.cpus)) - 1n}`]);
  }
  // "shape": the sender's packets cross a local bridge that passes this many bits a second.
  const shaper = cell.shape ? await createShaper() : null;
  if (shaper) await evaluate(`bridge = ${JSON.stringify(shaper.ports)}, true`);
  const running = evaluate(`gate(${JSON.stringify(cell)})`);
  let done = false;
  running.finally(() => { done = true; }).catch(() => {});
  if (shaper) {
    shaper.setRate(cell.shape);
    let last = "";
    while (!done) {
      const text = await evaluate("JSON.stringify(ports)").catch(() => last), seen = JSON.parse(text || "{}");
      if (text !== last && seen.sender && seen.receiver) { shaper.setTargets(seen.sender, seen.receiver); last = text; }
      await sleep(50);
    }
  }
  const result = await running;
  if (shaper) { result.shaper = shaper.stats(); await shaper.close(); console.log(JSON.stringify(result.shaper)); }
  writeFileSync(out, JSON.stringify(result, null, 1));
  if (!result.rows) { console.log(JSON.stringify(result)); }
  else {
    console.log(`added at ${result.added}s, retired at ${result.retired}s, returned at ${result.returned}s, candidate cap ${Math.round(result.cap / 1000)}`);
    for (const row of result.rows) {
      const side = value => value ? `${String(value.target).padStart(5)} ${String(value.sent ?? "-").padStart(6)} ${String(value.fps ?? "-").padStart(3)} ${String(value.height ?? "-").padStart(4)} ${(value.reason ?? "-").padEnd(9)} ${(value.encoder ?? "").slice(0, 8)}` : "";
      console.log(`${String(row.t).padStart(6)} avail ${String(row.available).padStart(6)} | floor ${side(row.floor)} | cand ${side(row.candidate)}`);
    }
  }
} finally {
  await send("Target.closeTarget", { targetId }).catch(() => {});
  socket.close();
}
