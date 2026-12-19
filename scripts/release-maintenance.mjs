#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { checkAssets, pageAssets, pagesFallbackStatus, pagesOriginStatus } from "./release-pages-origin.mjs";

const { values, positionals } = parseArgs({ options: {
  help: { type: "boolean" }, revision: { type: "string" },
}, allowPositionals: true });
const command = positionals[0] ?? "website-check";
const commands = ["website-check", "website-purge", "server-check"];
if (values.help) {
  console.log("Usage: node --env-file=.env.maintenance.local scripts/release-maintenance.mjs <command> [--revision <full-source-SHA>]\nCommands: " + commands.join(", ") + "\n--revision verifies the expected server deployment.");
  process.exit(0);
}
assert.ok(commands.includes(command) && positionals.length <= 1, "Unknown maintenance command; use --help.");
if (values.revision !== undefined) {
  assert.equal(command, "server-check", "--revision applies only to server-check.");
  assert.match(values.revision, /^[a-f0-9]{40}$/, "Use the release descriptor's full source revision.");
}
const required = name => {
  const value = process.env[name]?.trim();
  assert.ok(value, `Set ${name} in the local maintenance env file.`);
  return value;
};
const request = (url, options = {}) => fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });

async function cloudflare(method, path, body) {
  const zone = encodeURIComponent(required("CLOUDFLARE_ZONE_ID"));
  const response = await request(`https://api.cloudflare.com/client/v4/zones/${zone}${path}`, {
    method,
    redirect: "error",
    headers: { Authorization: `Bearer ${required("CLOUDFLARE_API_TOKEN")}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  assert.ok(response.ok && data.success,
    `Cloudflare ${method} ${path}: HTTP ${response.status}; codes ${data.errors?.map(error => error.code).join(", ")}`);
  return data.result;
}

function websiteHosts() {
  const hosts = required("PIIK_WEBSITE_HOSTS").split(",").map(value => value.trim());
  for (const host of hosts) assert.equal(new URL(`https://${host}`).host, host, "Use comma-separated website hostnames.");
  return hosts;
}

async function checkWebsite() {
  const mode = process.env.PIIK_WEBSITE_ORIGIN ?? "github-pages";
  assert.ok(["github-pages", "cloudflare-pages"].includes(mode), "Unknown PIIK_WEBSITE_ORIGIN.");
  const configuration = await Promise.all(["http_request_cache_settings", "http_response_headers_transform"].map(async phase => {
    const result = await cloudflare("GET", `/rulesets/phases/${phase}/entrypoint`);
    const rules = result.rules
      .filter(rule => rule.ref?.startsWith("piik_website_html_"))
      .map(({ ref, action, action_parameters, expression, enabled }) => ({ ref, action, action_parameters, expression, enabled }));
    return { phase, rules };
  }));
  const pages = [];
  for (const host of websiteHosts()) {
    let previousAssets;
    for (const path of ["/", "/index.html"]) {
      const url = `https://${host}${path}`;
      const response = await request(url);
      assert.equal(response.status, 200, url);
      assert.ok(response.headers.get("cache-control")?.split(",").some(value => value.trim() === "no-cache"), `${url}: HTML must revalidate.`);
      assert.notEqual(response.headers.get("cf-cache-status"), "HIT", `${url}: stale HTML must not remain at the edge.`);
      const assets = pageAssets(await response.text(), response.url);
      if (previousAssets) assert.deepEqual(assets, previousAssets, `${host}: root and index.html reference different builds.`);
      else await checkAssets(assets, request);
      previousAssets = assets;
      pages.push({ url, cacheControl: response.headers.get("cache-control"), edge: response.headers.get("cf-cache-status"), assets });
    }
  }
  // Successful proxied HTTPS alone says nothing about certificate renewal on Pages.
  const origin = mode === "cloudflare-pages"
    ? await pagesFallbackStatus(request, pages[0].assets)
    : pagesOriginStatus(websiteHosts());
  return { configuration, pages, visitor: { passed: true }, origin, passed: origin.passed };
}

async function checkServer() {
  const identity = process.env.PIIK_SSH_KEY?.trim();
  const args = [...(identity ? ["-i", identity] : []), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", required("PIIK_SSH_TARGET"), "python3 -"];
  const remote = JSON.parse(execFileSync("ssh", args, {
    input: `import json, os, pathlib, subprocess
p = pathlib.Path('/opt/piik3/current')
state = subprocess.run(['systemctl', 'is-active', 'piik3'], capture_output=True, text=True).stdout.strip()
pid = int(subprocess.check_output(['systemctl', 'show', '--value', '-p', 'MainPID', 'piik3']))
print(json.dumps({
    'revision': (p / 'REVISION').read_text().strip(),
    'service': state,
    'runningPackage': pid > 0 and os.path.samefile('/proc/' + str(pid) + '/exe', p / 'piik-server'),
}))
`,
    encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 25_000, windowsHide: true,
  }));
  const origin = new URL(required("PIIK_SERVER_ORIGIN"));
  assert.ok(["http:", "https:"].includes(origin.protocol) && !origin.username && !origin.password, "Use a credential-free Server origin.");
  const response = await request(new URL("/healthz", origin));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "piik-channel");
  // Exercise the same writer as a channel join without creating a guest.
  const writer = await fetch(new URL("/channel/identity", origin), {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5_000),
  });
  assert.ok(writer.status === 403 && await writer.text() === '{"error":"forbidden"}',
    "Unexpected channel writer response.");
  assert.equal(remote.service, "active");
  assert.equal(remote.runningPackage, true, "The running binary differs from the current release.");
  if (values.revision) assert.equal(remote.revision, values.revision, "The service is not running the expected release.");
  return { ...remote, origin: origin.origin, health: true, channelWriter: true, passed: true };
}

try {
  let result;
  if (command === "website-check") result = await checkWebsite();
  else if (command === "server-check") result = await checkServer();
  else {
    const files = websiteHosts().flatMap(host => [`https://${host}/`, `https://${host}/index.html`]);
    await cloudflare("POST", "/purge_cache", { files });
    result = { purged: files.length, files };
  }
  console.log(JSON.stringify(result, null, 2));
  if (result.passed === false) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
