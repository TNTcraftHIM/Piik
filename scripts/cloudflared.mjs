import { spawnSync, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOUDFLARED_VERSION, CLOUDFLARED_SOURCE_SHA256 } from './app-package-targets.mjs';
import { resetBuildWorkspace } from './build-workspace.mjs';
import { sha256 } from './package-files.mjs';

export async function prepareCloudflared(root, { android = false } = {}) {
  const directory = android ? 'android-cloudflared' : 'desktop-cloudflared';
  function run(command, args, options = {}) {
    const result = spawnSync(command, args, { cwd: root, env: process.env, stdio: 'inherit', windowsHide: true, ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}`);
  }

  // Build upstream in its own pinned module: the App never imports its CLI graph.
  const notice = JSON.parse(readFileSync(join(root, 'licenses', 'upstream.json'), 'utf8'))[`cloudflared@${CLOUDFLARED_VERSION}`];
  const commit = new URL(notice.source).pathname.split('/').at(-1);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Cloudflared source must pin a commit.');
  const cache = join(root, 'build', directory);
  mkdirSync(cache, { recursive: true });
  const supplied = process.env.PIIK_CLOUDFLARED_SOURCE;
  const archive = supplied ? resolve(supplied) : join(cache, `${commit}.tar.gz`);
  if (!supplied && !existsSync(archive)) {
    const response = await fetch(`https://codeload.github.com/cloudflare/cloudflared/tar.gz/${commit}`);
    if (!response.ok) throw new Error(`Cloudflared source download failed: ${response.status}`);
    writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
  }
  if (sha256(archive) !== CLOUDFLARED_SOURCE_SHA256) {
    if (!supplied) rmSync(archive);
    throw new Error('Cloudflared source archive differs from its pin.');
  }
  const source = resetBuildWorkspace(root, directory, `cloudflared-${commit}`);
  run('tar', ['-xzf', archive, '-C', cache]);
  const adapter = join(root, 'mobile', 'cloudflared');
  const patched = join(cache, 'overlay');
  const quick = join('cmd', 'cloudflared', 'tunnel');
  const replace = {};
  for (const file of [join('supervisor', 'tunnel.go'), join(quick, 'quick_tunnel.go')]) {
    const output = join(patched, file);
    mkdirSync(dirname(output), { recursive: true });
    copyFileSync(join(source, file), output);
    replace[join(source, file)] = output;
  }
  run('git', ['apply', '--unidiff-zero', `--directory=${join('build', directory, 'overlay').replaceAll('\\', '/')}`,
    join(adapter, 'edge-fallback.patch'), join(adapter, 'quick-throttle.patch')]);
  const overlay = join(cache, 'overlay.json');
  const entry = join('cmd', 'cloudflared', 'main.go');
  const main = readFileSync(join(source, entry), 'utf8');
  if (!main.includes('func main() {')) throw new Error('Missing cloudflared entry point.');
  writeFileSync(join(patched, entry), main.replace('func main() {', 'func main() {\n\tpiikLocalhostRun()'));
  writeFileSync(overlay, JSON.stringify({ Replace: {
    [join(source, entry)]: join(patched, entry),
    [join(source, 'cmd', 'cloudflared', 'piik_localhost_run.go')]: join(adapter, 'localhost_run.go'),
    [join(source, 'cmd', 'cloudflared', 'piik_localhost_run_test.go')]: join(adapter, 'localhost_run_test.go'),
    ...(android && { [join(source, 'cmd', 'cloudflared', 'piik_android_dns.go')]: join(adapter, 'android_dns.go') }),
    ...replace,
    [join(source, quick, 'piik_quick_throttle_test.go')]: join(adapter, 'quick_throttle_test.go'),
    [join(source, 'supervisor', 'piik_fallback_test.go')]: join(adapter, 'fallback_test.go'),
  } }, null, 2));
  const [hostOS, hostArch] = execFileSync('go', ['env', 'GOHOSTOS', 'GOHOSTARCH'], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  }).trim().split(/\r?\n/);
  run('go', ['test', '-mod=readonly', `-overlay=${overlay}`, '-tags=piik_cloudflared', '-count=1',
    '-run=^TestPiik(ExhaustedQuicHandshakeFallsBack|QuickTunnelThrottle|LocalhostRun)$', './supervisor', './cmd/cloudflared/tunnel', './cmd/cloudflared'],
    { cwd: source, env: { ...process.env, GOOS: hostOS, GOARCH: hostArch, CGO_ENABLED: '0', GOWORK: 'off' } });
  return { source, cache, overlay };
}

export async function buildDesktopTunnel(target, output) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { source, overlay } = await prepareCloudflared(root);
  mkdirSync(dirname(output), { recursive: true });
  execFileSync('go', ['build', '-mod=readonly', `-overlay=${overlay}`, '-trimpath', '-buildvcs=false',
    `-ldflags=-s -w -X main.Version=${CLOUDFLARED_VERSION} -X main.BuildTime=source-pinned`,
    '-o', resolve(output), './cmd/cloudflared'], { cwd: source, windowsHide: true, stdio: 'inherit',
    env: { ...process.env, GOOS: target.goos, GOARCH: target.goarch, CGO_ENABLED: '0', GOWORK: 'off' } });
}
