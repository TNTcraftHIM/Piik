import assert from "node:assert/strict";
import { createServer } from "node:tls";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { readFileSync } from "node:fs";

// Each fixture Site has an HTTP Domain on an independently assigned loopback port.
// TLS terminates on an actual runner NIC. HTTP and WebSocket upgrades pass through.
export async function localTlsOrigin({address, port, backend, cert, key}) {
  assert(Object.values(networkInterfaces()).flat().some(nic =>
    nic && !nic.internal && nic.family === "IPv4" && nic.address === address));
  assert(/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address));
  assert(Number.isInteger(backend) && backend > 0 && backend <= 65535);
  const sockets = new Set();
  const server = createServer({cert:readFileSync(cert), key:readFileSync(key)}, incoming => {
    if (incoming.remoteAddress !== address) { incoming.destroy(); return; }
    const outgoing = connect(backend, "127.0.0.1");
    for (const [socket, peer] of [[incoming, outgoing], [outgoing, incoming]]) {
      sockets.add(socket);
      socket.on("error", () => peer.destroy());
      socket.on("close", () => { sockets.delete(socket); peer.destroy(); });
    }
    incoming.pipe(outgoing).pipe(incoming);
  });
  // Refuse non-runner peers before beginning a TLS handshake.
  server.prependListener("connection", socket => { if (socket.remoteAddress !== address) socket.destroy(); });
  await new Promise((resolve,reject) => {server.once("error",reject); server.listen(port,address,resolve);});
  return {origin:"https://" + address + ":" + server.address().port, close:async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve,reject)=>server.close(error=>error ? reject(error) : resolve()));
  }};
}
