import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { SITE_IP } from "./network";

const targets = [{ host: SITE_IP, port: 41001 }, { host: SITE_IP, port: 41002 }, { host: "198.51.100.2", port: 41001 }];

export async function echoWorker(): Promise<void> {
  const sockets: Socket[] = [];
  try {
    for (const { host, port } of targets) {
      const socket = createSocket("udp4"); sockets.push(socket);
      socket.on("message", (data, remote) => {
        if (data.length !== 1200 || data.readUInt32BE(0) !== 0x50494c42) return;
        const reply = Buffer.from(data);
        reply.writeUInt16BE(remote.port, 16);
        remote.address.split(".").forEach((part, index) => reply[18 + index] = Number(part));
        reply.write(remote.address, 32, 64, "utf8");
        socket.send(reply, remote.port, remote.address, () => {});
        // A separate filtering probe contacts only the first address/port. Send
        // back from the other two without any preceding outbound permission.
        if (data[24] === 1 && socket === sockets[0]) {
          for (const alternate of sockets.slice(1, 3)) alternate.send(reply, remote.port, remote.address, () => {});
        }
      });
      socket.bind(port, host); await once(socket, "listening");
    }
    process.stdout.write(JSON.stringify({ ready: true }) + "\n");
    await new Promise<void>(resolve => { process.stdin.once("end", resolve); process.stdin.resume(); });
  } finally { for (const socket of sockets) socket.close(); }
}

export interface ProbeResult {
  sent: number;
  received: number;
  receivedBytes: number;
  durationMs: number;
  sendDurationMs: number;
  rttMs: number[];
  mappings: Array<{ destination: string; address: string; port: number }>;
}

export async function filteringProbe() {
  const socket = createSocket("udp4"), received = new Set<string>();
  socket.on("message", (data, remote) => {
    if (data.length === 1200 && data.readUInt32BE(0) === 0x50494c42) received.add(`${remote.address}:${remote.port}`);
  });
  socket.bind(0, "0.0.0.0"); await once(socket, "listening");
  try {
    const packet = Buffer.alloc(1200); packet.writeUInt32BE(0x50494c42); packet[24] = 1;
    for (let i = 0; i < 3; i++) {
      await new Promise<void>((resolve, reject) => socket.send(packet, targets[0]!.port, targets[0]!.host, error => error ? reject(error) : resolve()));
      await delay(100);
    }
    await delay(600);
    const [sameEndpoint, changedPort, changedAddress] = targets.map(target => received.has(`${target.host}:${target.port}`));
    return { sameEndpoint, changedPort, changedAddress };
  } finally { socket.close(); }
}

export async function udpProbe(): Promise<ProbeResult> {
  const socket = createSocket("udp4"), start = performance.now();
  const result: ProbeResult = { sent: 0, received: 0, receivedBytes: 0, durationMs: 0, sendDurationMs: 0, rttMs: [], mappings: [] };
  const seen = new Set<number>();
  socket.on("message", (data, remote) => {
    if (data.length !== 1200 || data.readUInt32BE(0) !== 0x50494c42) return;
    const id = data.readUInt32BE(4);
    if (id >= result.sent || seen.has(id)) return;
    seen.add(id); result.received++; result.receivedBytes += data.length;
    result.rttMs.push(performance.now() - data.readDoubleBE(8));
    const destination = `${remote.address}:${remote.port}`;
    if (!result.mappings.some(value => value.destination === destination)) result.mappings.push({
      destination, address: data.subarray(32, 96).toString("utf8").replace(/\0.*$/, ""), port: data.readUInt16BE(16),
    });
  });
  socket.bind(0, "0.0.0.0"); await once(socket, "listening");
  try {
    const sendingAt = performance.now();
    for (let i = 0; i < 12; i++) {
      const target = targets[i % targets.length]!;
      const packet = Buffer.alloc(1200); packet.writeUInt32BE(0x50494c42, 0);
      packet.writeUInt32BE(result.sent++, 4); packet.writeDoubleBE(performance.now(), 8);
      await new Promise<void>((resolve, reject) => socket.send(packet, target.port, target.host, error => error ? reject(error) : resolve()));
      await delay(20);
    }
    result.sendDurationMs = performance.now() - sendingAt;
    await delay(600);
    result.durationMs = performance.now() - start;
    return result;
  } finally { socket.close(); }
}
