#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { resetBuildWorkspace } from "./build-workspace.mjs";
import { checkWebSourceIdentity } from "./container-web-identity.mjs";
import { productVersion } from "./release-version.mjs";

const [image, revision] = process.argv.slice(2);
if (process.argv.length !== 4 || !image || !/^[0-9a-f]{40}$/.test(revision ?? "")) {
  throw new Error("Usage: node scripts/check-container.mjs <local-image> <full-source-sha>");
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const project = `piik-check-${randomUUID()}`;
const workspace = resetBuildWorkspace(root, "container-check", project);
const origin = "https://share.example.com";
const ownerKey = randomUUID();
let credential;
const environment = { ...process.env, PIIK_IMAGE: image,
  PIIK_OWNER_KEY: ownerKey, PIIK_HOST_HTTP_PORT: "8787" };
function docker(...args) {
  return execFileSync("docker", args, {
    cwd: workspace, env: environment, encoding: "utf8", timeout: 90_000,
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  }).trim();
}
function compose(...args) {
  return docker("compose", "--project-name", project, "--file", "compose.yaml", ...args);
}
async function until(check, label) {
  const deadline = Date.now() + 20_000;
  let failure;
  do {
    try { return await check(); } catch (error) { failure = error; }
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Container check timed out: ${label}`, { cause: failure });
}
async function request(path) {
  const response = await fetch(`http://127.0.0.1:8787${path}`, { signal: AbortSignal.timeout(2_000) });
  assert.ok(response.ok, `${path}: HTTP ${response.status}`);
  return response;
}
// Startup sweeps stale uploads. Inspect the live data volume before a restart can conceal a leak.
function checkRestoreCleanup(outcome) {
  const scratch = join(workspace, outcome);
  mkdirSync(scratch);
  compose("cp", "piik:/home/nonroot/tmp/.", scratch);
  assert.ok(!readdirSync(scratch).some(name => name.startsWith("piik-restore-")),
    `Room restore left staging files after ${outcome}`);
}
async function rooms(version) {
  const socket = new WebSocket("ws://127.0.0.1:8787/channel", { origin });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Server rooms did not become available")), 10_000);
      socket.once("error", reject);
      socket.once("open", () => {
        socket.send(JSON.stringify({ type: "join", ...version, canUsePeerTransport: false, name: "Container check", ownerKey }));
      });
      socket.on("message", bytes => {
        try {
          const event = JSON.parse(bytes.toString());
          assert.notEqual(event.type, "error", event.code);
          assert.notEqual(event.type, "incompatible_version", "Server major must match the image label");
          if (event.type === "welcome") {
            assert.deepEqual({ major: event.major, minor: event.minor }, version);
            credential = event.credential;
          }
          if (!["welcome", "state"].includes(event.type)) return;
          const { channel } = event.state;
          if (channel.rooms.length === 3 && channel.rooms.every(room => room.available)) {
            assert.equal(typeof channel.ownerId, "string", "Server domain must identify its owner");
            resolve({ channelId: channel.id, ownerId: channel.ownerId, roomIds: channel.rooms.map(room => room.id).sort() });
          }
        } catch (error) { reject(error); }
      });
    });
  } finally { clearTimeout(timer); socket.terminate(); }
}

copyFileSync(join(root, "deploy/container/compose.yaml"), join(workspace, "compose.yaml"));
const sample = readFileSync(join(root, "deploy/container/.env.example"), "utf8");
writeFileSync(join(workspace, ".env"), sample
  .replace(/^PIIK_OWNER_KEY=$/m, `PIIK_OWNER_KEY=${ownerKey}`));
try {
  const metadata = JSON.parse(docker("image", "inspect", image))[0];
  assert.equal(metadata.Config.User, "65532:65532");
  assert.equal(metadata.Config.Labels["org.opencontainers.image.revision"], revision);
  const label = metadata.Config.Labels["org.opencontainers.image.version"];
  assert.equal(typeof label, "string");
  const version = productVersion(label);
  assert.equal(metadata.Os, "linux");
  assert.equal(metadata.Architecture, process.arch === "x64" ? "amd64" : process.arch);
  compose("config", "--quiet");
  compose("up", "-d", "--pull", "never");
  await until(async () => assert.equal(await (await request("/healthz")).text(), "piik-channel"), "ready");
  const html = await (await request("/")).text();
  await checkWebSourceIdentity(html, revision, async asset => (await request(asset)).text());
  const initial = await rooms(version);
  const backupURL = "http://127.0.0.1:8787/channel/rooms/living/backup";
  const headers = { Origin: origin, Authorization: `Bearer ${credential}` };
  const backup = await fetch(backupURL, { headers, signal: AbortSignal.timeout(10_000) });
  assert.equal(backup.status, 200, `Native room snapshot needs writable temporary space${backup.ok ? "" : `: ${await backup.text()}`}`);
  const archive = await backup.arrayBuffer();
  assert.equal(Buffer.from(archive).subarray(0, 2).toString(), "PK");
  const restoreURL = "http://127.0.0.1:8787/channel/rooms/backup";
  const restored = await fetch(restoreURL, { method: "PUT", headers: { ...headers, "Content-Type": "application/zip" }, body: archive, signal: AbortSignal.timeout(10_000) });
  assert.equal(restored.status, 200, "Native room restore stages its upload before replacement");
  await restored.body?.cancel();
  checkRestoreCleanup("success");
  const invalid = await fetch(restoreURL, { method: "PUT", headers: { ...headers, "Content-Type": "application/zip" }, body: "invalid owned archive", signal: AbortSignal.timeout(10_000) });
  assert.equal(invalid.status, 400, "invalid archives fail without replacing the room");
  await invalid.body?.cancel();
  checkRestoreCleanup("rejection");
  assert.deepEqual(await rooms(version), initial);
  const container = JSON.parse(docker("inspect", compose("ps", "-q", "piik")))[0];
  assert.equal(container.HostConfig.ReadonlyRootfs, true);
  assert.ok(container.HostConfig.CapDrop.includes("ALL"));
  assert.ok(container.HostConfig.SecurityOpt.some(value => value.startsWith("no-new-privileges")));

  compose("up", "-d", "--force-recreate", "--pull", "never");
  await until(async () => assert.equal(await (await request("/healthz")).text(), "piik-channel"), "restart");
  assert.deepEqual(await rooms(version), initial, "Recreated Server must reopen its persistent rooms");
  compose("stop");
  const stopped = JSON.parse(docker("inspect", compose("ps", "-aq", "piik")))[0];
  assert.equal(stopped.State.ExitCode, 0, "SIGTERM must shut down cleanly");
  const state = join(workspace, "state");
  mkdirSync(state);
  compose("cp", "piik:/home/nonroot/.", state);
  const scratch = join(workspace, "scratch");
  mkdirSync(scratch);
  compose("cp", "piik:/tmp/.", scratch);
  assert.ok(!readdirSync(scratch).some(name => /^piik-(backup|restore)-/.test(name)), "No backup or restore staging files remain in the system temporary directory");
  for (const file of ["channel.sqlite", ...initial.roomIds.map(id => join("rooms", initial.channelId, initial.ownerId, `${id}.sqlite`))]) {
    assert.equal(readFileSync(join(state, file)).subarray(0, 16).toString(), "SQLite format 3\0");
  }
  process.stdout.write("Container checks passed: shared frontend, authenticated Native rooms, backup/restore, persistence and shutdown.\n");
} catch (error) {
  try { process.stderr.write(`${compose("logs", "--no-color", "--tail", "60")}\n`); } catch { /* Startup may have failed. */ }
  throw error;
} finally {
  try { compose("down", "--volumes", "--remove-orphans"); }
  finally { rmSync(workspace, { recursive: true, force: true }); }
}
