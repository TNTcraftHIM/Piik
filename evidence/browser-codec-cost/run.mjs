// Evidence harness, not part of the product: drive the codec cost page in a running browser and
// record each cell with the browser's own CPU time for every process.
//   node run.mjs <debug port> <out.json> <codecs, comma separated> [<sender logical CPUs>] [<cell filter>]
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const [port, out, codecList = "none,vp8,h264,av1,h265", cpus = "", filter = ""] = process.argv.slice(2);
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
// A constrained sender needs time for the stack's own adaptation to settle before a window is read.
const settle = Number(process.env.SETTLE ?? 3), window = Number(process.env.SECONDS ?? 12);
const only = (process.env.WORKLOADS ?? "").split(",").filter(Boolean);

const { targetId } = await send("Target.createTarget", { url: "about:blank", newWindow: true, width: 1280, height: 800 });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
const evaluate = async expression => {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
};
const processes = async () => new Map((await send("SystemInfo.getProcessInfo")).processInfo.map(info => [info.id, info]));
const busiest = (before, after, type) => [...after.values()].filter(info => info.type === type)
  .map(info => [info.id, info.cpuTime - (before.get(info.id)?.cpuTime ?? 0)]).sort((a, b) => b[1] - a[1])[0]?.[0];

try {
  await send("Page.enable", {}, sessionId);
  await send("Page.navigate", { url: `http://127.0.0.1:8799/send.html?${Date.now()}` }, sessionId);
  for (let i = 0; i < 100; i++) {
    if (await evaluate("typeof start === 'function'").catch(() => false)) break;
    await sleep(200);
  }
  await evaluate("ready");
  // Which process is which: the one that worked while each side spun.
  let before = await processes();
  await evaluate("spin(800)");
  let after = await processes();
  const senderPid = busiest(before, after, "renderer");
  before = after;
  await evaluate("ask('spin', 800)");
  after = await processes();
  const receiverPid = busiest(before, after, "renderer");
  const gpuPid = [...after.values()].find(info => info.type === "GPU")?.id;
  if (senderPid === receiverPid) throw new Error("the receiver shares the sender's process");
  if (cpus) {
    const mask = (1n << BigInt(cpus)) - 1n;
    execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${senderPid}).ProcessorAffinity = [IntPtr]${mask}`]);
  }
  const head = { browser: version.Browser, cpus: cpus || "all", capabilities: await evaluate("capabilities()") };
  console.log(JSON.stringify(head));
  const cells = [];
  for (const [workload, fps, maxBitrate] of [["document", 30, 5e6], ["scroll", 30, 5e6], ["motion", 30, 5e6], ["motion", 60, 8e6]]) {
    if (only.length && !only.includes(workload)) continue;
    for (const hint of ["motion", "detail"]) {
      for (const codec of codecList.split(",")) {
        if (codec === "none" && hint === "detail") continue;
        const cell = { codec, workload, fps, hint, maxBitrate, ramp: 14, settle };
        if (!filter || filter.split(",").every(word => Object.values(cell).map(String).includes(word))) cells.push(cell);
      }
    }
  }
  const results = [];
  for (const cell of cells) {
    const started = await evaluate(`start(${JSON.stringify(cell)})`);
    if (!started.ok) { results.push({ ...cell, ...started }); console.log(JSON.stringify({ ...cell, ...started })); continue; }
    const p0 = await processes(), t0 = Date.now();
    await sleep(window * 1000);
    const p1 = await processes(), seconds = (Date.now() - t0) / 1000;
    const result = await evaluate("finish()");
    const cores = id => id === undefined ? null : +(((p1.get(id)?.cpuTime ?? 0) - (p0.get(id)?.cpuTime ?? 0)) / seconds).toFixed(3);
    const all = +([...p1.values()].reduce((sum, info) => sum + info.cpuTime - (p0.get(info.id)?.cpuTime ?? 0), 0) / seconds).toFixed(3);
    const row = { ...result, rampedKbps: started.rampedKbps, cores: { sender: cores(senderPid), gpu: cores(gpuPid), receiver: cores(receiverPid), all } };
    results.push(row);
    console.log(JSON.stringify(row));
    writeFileSync(out, JSON.stringify({ ...head, results }, null, 1));
  }
} finally {
  await send("Target.closeTarget", { targetId }).catch(() => {});
  socket.close();
}
