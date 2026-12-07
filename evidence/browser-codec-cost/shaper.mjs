// Evidence harness, not part of the product: a loopback bridge that passes one direction at a fixed rate.
// Unlike a timer-driven bridge it releases each packet at its own time: a timer on this system wakes
// every several milliseconds and would deliver a probe's packets in one clump, which reads as a fast link.
import { createSocket } from "node:dgram";
import { once } from "node:events";

export async function createShaper(queueMs = 250) {
  const left = createSocket("udp4"), right = createSocket("udp4");
  for (const socket of [left, right]) { socket.bind(0, "127.0.0.1"); await once(socket, "listening"); }
  let targetLeft = 0, targetRight = 0, rate = 0, next = 0, closed = false, spinning = false;
  const queue = [], counters = { forwardedBytes: 0, droppedBytes: 0, packets: 0, reverseBytes: 0 };
  function spin() {
    if (closed) return;
    const now = performance.now();
    while (queue.length && queue[0].at <= now) {
      const packet = queue.shift();
      right.send(packet.data, targetRight, "127.0.0.1");
      counters.forwardedBytes += packet.data.length; counters.packets++;
      if (queue.length && queue[0].at > performance.now()) break;
    }
    if (queue.length) setImmediate(spin); else spinning = false;
  }
  left.on("message", data => {
    if (!targetRight || closed) return;
    if (!rate) { right.send(data, targetRight, "127.0.0.1"); counters.forwardedBytes += data.length; counters.packets++; return; }
    const now = performance.now();
    if (next - now > queueMs) { counters.droppedBytes += data.length; return; }
    next = Math.max(now, next) + data.length * 8 * 1000 / rate;
    queue.push({ at: next, data });
    if (!spinning) { spinning = true; setImmediate(spin); }
  });
  right.on("message", data => { if (targetLeft && !closed) { left.send(data, targetLeft, "127.0.0.1"); counters.reverseBytes += data.length; } });
  return {
    ports: { left: left.address().port, right: right.address().port },
    setTargets(a, b) { targetLeft = a; targetRight = b; },
    setRate(value) { rate = value; },
    stats() { return { ...counters, rate }; },
    async close() { closed = true; queue.length = 0; await Promise.all([left, right].map(socket => new Promise(resolve => socket.close(resolve)))); },
  };
}
