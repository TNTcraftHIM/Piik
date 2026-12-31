import { spawnSync, execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tarExecutable } from './archive-tool.mjs';
import { CLOUDFLARED_VERSION, CLOUDFLARED_SOURCE_SHA256 } from './app-package-targets.mjs';
import { resetBuildWorkspace } from './build-workspace.mjs';
import { sha256 } from './package-files.mjs';

export async function prepareAndroidTunnel(root) {
  const directory = 'android-cloudflared';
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
  writeFileSync(overlay, JSON.stringify({ Replace: {
    [join(source, 'cmd', 'cloudflared', 'piik_android_dns.go')]: join(adapter, 'android_dns.go'),
    ...replace,
    [join(source, quick, 'piik_quick_throttle_test.go')]: join(adapter, 'quick_throttle_test.go'),
    [join(source, 'supervisor', 'piik_fallback_test.go')]: join(adapter, 'fallback_test.go'),
  } }, null, 2));
  const [hostOS, hostArch] = execFileSync('go', ['env', 'GOHOSTOS', 'GOHOSTARCH'], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  }).trim().split(/\r?\n/);
  run('go', ['test', '-mod=readonly', `-overlay=${overlay}`, '-tags=piik_cloudflared', '-count=1',
    '-run=^TestPiik(ExhaustedQuicHandshakeFallsBack|QuickTunnelThrottle)$', './supervisor', './cmd/cloudflared/tunnel'],
    { cwd: source, env: { ...process.env, GOOS: hostOS, GOARCH: hostArch, CGO_ENABLED: '0', GOWORK: 'off' } });
  return { source, cache, overlay };
}

async function downloadAsset(name) {
  const response = await fetch(`https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${name}`);
  if (!response.ok) throw new Error(`Cloudflared download failed for ${name}: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function installDesktopTunnel(target, output, asset) {
  const bytes = asset ? readFileSync(asset) : await downloadAsset(target.tunnelAsset);
  if (hash('sha256', bytes) !== (target.tunnelArchiveSha256 ?? target.tunnelSha256)) {
    throw new Error(`Cloudflared asset differs from the pinned release: ${target.tunnelAsset}`);
  }
  if (target.tunnelArchiveSha256) {
    // macOS ships a signed executable inside the release tarball. Extract only that member.
    execFileSync(tarExecutable(), ['-xzf', '-', '-C', dirname(output), target.tunnelName], { input: bytes, windowsHide: true });
    if (sha256(output) !== target.tunnelSha256) throw new Error('Extracted cloudflared differs from its pin.');
  } else {
    writeFileSync(output, bytes, { flag: 'wx' });
  }
}
