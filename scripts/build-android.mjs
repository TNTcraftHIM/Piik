#!/usr/bin/env node
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAndroidLicenseNotices } from './package-licenses.mjs';
import { copyChannelWeb } from './channel-web-artifact.mjs';
import { buildWeb } from './build-web.mjs';
import { writeAndroidAppIcon } from './app-icons.mjs';
import { CLOUDFLARED_VERSION, CLOUDFLARED_SOURCE_SHA256, ANDROID_APP_PACKAGE_TARGET, androidVersionCode } from './app-package-targets.mjs';
import { buildVersion } from './release-version.mjs';
import { assertBuildInputRetained, assertCleanRevision } from './build-workspace.mjs';
import { sha256 } from './package-files.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const android = join(root, 'mobile', 'android');
const gradleHome = process.env.GRADLE_HOME;
const targets = [
  { abi: 'arm64-v8a', goarch: 'arm64', rust: 'aarch64-linux-android', machine: 'AArch64' },
  { abi: 'x86_64', goarch: 'amd64', rust: 'x86_64-linux-android', machine: 'Advanced Micro Devices X86-64' },
];
const tunnelOnly = process.argv.includes('--tunnel-only');
const release = process.argv.includes('--release');
let output;
let webInput;
for (let index = 2; index < process.argv.length; index++) {
  const option = process.argv[index];
  if (option === '--output' && !output && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) {
    output = resolve(process.argv[++index]);
  } else if (option === '--web' && webInput === undefined && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) {
    webInput = resolve(process.argv[++index]);
  } else if (option !== '--tunnel-only' && option !== '--release') {
    throw new Error(`Unknown Android build option: ${option}`);
  }
}
if ((release && tunnelOnly) || (release !== Boolean(output)))
  throw new Error('Use --release --output <new-directory> for a signed release APK.');
if (tunnelOnly && webInput !== undefined) throw new Error('--web requires an Android App build.');
if (output && existsSync(output)) throw new Error('Android release output must not already exist.');
const releaseRevision = release ? assertCleanRevision(root) : undefined;
if (release) {
  for (const name of ['PIIK_ANDROID_KEYSTORE', 'PIIK_ANDROID_STORE_PASSWORD', 'PIIK_ANDROID_KEY_ALIAS', 'PIIK_ANDROID_KEY_PASSWORD'])
    if (!process.env[name]) throw new Error(`Android release signing requires ${name}.`);
  if (!existsSync(process.env.PIIK_ANDROID_KEYSTORE)) throw new Error('Android release keystore does not exist.');
}
if (!process.env.ANDROID_NDK_HOME || (!tunnelOnly && (!process.env.ANDROID_HOME || !gradleHome))) {
  throw new Error('Set ANDROID_HOME, ANDROID_NDK_HOME and GRADLE_HOME to the installed SDK, NDK and Gradle distribution.');
}
const revision = tunnelOnly ? undefined : releaseRevision ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
const version = tunnelOnly ? undefined : buildVersion(root, revision);
const webAssets = join(android, 'app', 'src', 'main', 'assets', 'web');
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, env: process.env, stdio: 'inherit', windowsHide: true, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}`);
}

function hasAndroidLoadAlignment(elf) {
  const loads = elf.match(/^\s*LOAD\s+.*$/gm) ?? [];
  return loads.length > 0 && loads.every(line => {
    const field = line.trim().split(/\s+/).at(-1);
    if (!/^0x[0-9a-f]+$/i.test(field)) return false;
    const alignment = BigInt(field);
    return alignment >= 0x4000n && (alignment & (alignment - 1n)) === 0n;
  });
}

function archiveFrontend(frontend, archive) {
  // AGP rewrites .gz assets; an opaque archive preserves the shared Web tree.
  run('jar', ['--create', '--no-manifest', '--file', archive, '-C', frontend, '.']);
}

function prepareSharedFrontend(input) {
  assertBuildInputRetained(input, webAssets);
  const temporary = mkdtempSync(join(tmpdir(), 'piik-android-frontend-'));
  try {
    const frontend = join(temporary, 'web');
    copyChannelWeb(input, frontend, { version, revision });
    const archive = join(temporary, 'frontend.zip');
    archiveFrontend(frontend, archive);
    return readFileSync(archive);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const reusedFrontend = webInput === undefined ? undefined : prepareSharedFrontend(webInput);
// Build upstream in its own pinned module: the App never imports its CLI graph.
const notice = JSON.parse(readFileSync(join(root, 'licenses', 'upstream.json'), 'utf8'))[`cloudflared@${CLOUDFLARED_VERSION}`];
const commit = new URL(notice.source).pathname.split('/').at(-1);
if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Cloudflared source must pin a commit.');
const cache = join(root, 'build', 'android-cloudflared');
mkdirSync(cache, { recursive: true });
const archive = join(cache, `${commit}.tar.gz`);
if (!existsSync(archive)) {
  const response = await fetch(`https://codeload.github.com/cloudflare/cloudflared/tar.gz/${commit}`);
  if (!response.ok) throw new Error(`Cloudflared source download failed: ${response.status}`);
  writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
}
if (sha256(archive) !== CLOUDFLARED_SOURCE_SHA256) {
  rmSync(archive);
  throw new Error('Cloudflared source archive differs from its pin.');
}
run('tar', ['-xzf', archive, '-C', cache]);
const source = join(cache, `cloudflared-${commit}`);
const adapter = join(root, 'mobile', 'cloudflared');
const patched = join(cache, 'overlay');
mkdirSync(join(patched, 'supervisor'), { recursive: true });
copyFileSync(join(source, 'supervisor', 'tunnel.go'), join(patched, 'supervisor', 'tunnel.go'));
run('git', ['apply', '--unidiff-zero', `--directory=${join('build', 'android-cloudflared', 'overlay').replaceAll('\\', '/')}`,
  join(adapter, 'edge-fallback.patch')]);
const overlay = join(cache, 'overlay.json');
writeFileSync(overlay, JSON.stringify({ Replace: {
  [join(source, 'cmd', 'cloudflared', 'piik_android_dns.go')]: join(adapter, 'android_dns.go'),
  [join(source, 'supervisor', 'tunnel.go')]: join(patched, 'supervisor', 'tunnel.go'),
  [join(source, 'supervisor', 'piik_fallback_test.go')]: join(adapter, 'fallback_test.go'),
} }, null, 2));
const [hostOS, hostArch] = execFileSync('go', ['env', 'GOHOSTOS', 'GOHOSTARCH'], {
  cwd: root, encoding: 'utf8', windowsHide: true,
}).trim().split(/\r?\n/);
const fallbackTest = join(cache, `fallback.test${hostOS === 'windows' ? '.exe' : ''}`);
run('go', ['test', '-c', '-mod=readonly', `-overlay=${overlay}`, '-tags=piik_cloudflared',
  '-o', fallbackTest, './supervisor'], { cwd: source,
  env: { ...process.env, GOOS: hostOS, GOARCH: hostArch, CGO_ENABLED: '0', GOWORK: 'off' } });
run(fallbackTest, ['-test.run=^TestPiikExhaustedQuicHandshakeFallsBack$', '-test.count=1']);
const host = { win32: 'windows-x86_64', linux: 'linux-x86_64', darwin: 'darwin-x86_64' }[process.platform];
if (!host) throw new Error('Unsupported NDK build host.');
const tools = join(process.env.ANDROID_NDK_HOME, 'toolchains', 'llvm', 'prebuilt', host, 'bin');
const exe = process.platform === 'win32' ? '.exe' : '';
const clang = join(tools, `clang${exe}`);
for (const { abi, goarch, rust, machine } of targets) {
  const output = join(android, 'app', 'src', 'main', 'jniLibs', abi, 'libcloudflared.so');
  mkdirSync(dirname(output), { recursive: true });
  const env = { ...process.env, GOOS: 'android', GOARCH: goarch, CGO_ENABLED: '1',
    CC: `"${clang}" --target=${rust}29`, GOWORK: 'off' };
  run('go', ['build', '-mod=readonly', `-overlay=${overlay}`, '-tags=piik_cloudflared', '-trimpath', '-buildvcs=false', '-buildmode=pie',
    `-ldflags=-s -w -X main.Version=${CLOUDFLARED_VERSION} -X main.BuildTime=source-pinned -linkmode=external -extldflags=-Wl,-z,max-page-size=16384`,
    '-o', output, './cmd/cloudflared'], { cwd: source, env });
  chmodSync(output, 0o755);
  const elf = execFileSync(join(tools, `llvm-readelf${exe}`), ['-h', '-l', '-d', output], { encoding: 'utf8', windowsHide: true });
  if (!elf.includes(machine) || !/Type:\s+DYN/.test(elf) || !/INTERP/.test(elf) ||
      !/\/system\/bin\/linker64/.test(elf) || !hasAndroidLoadAlignment(elf)) {
    throw new Error(`Cloudflared ${abi} must be Android PIE with at least 16KB LOAD alignment.`);
  }
  for (const [, library] of elf.matchAll(/Shared library: \[([^\]]+)\]/g)) {
    if (!['libc.so', 'libdl.so', 'libm.so', 'liblog.so', 'libandroid.so'].includes(library)) {
      throw new Error(`Unexpected cloudflared Android dependency: ${library}`);
    }
  }
  writeFileSync(join(cache, `${abi}-elf.txt`), elf);
  console.log(`Android cloudflared ${CLOUDFLARED_VERSION}: ${abi} PIE (16KB)`);
}
if (!tunnelOnly) {
  const variant = release ? 'release' : 'debug';
  const rustLibrary = 'libpiik_android.so';
  const versionCode = androidVersionCode(version);
  const versionName = version === 'development' ? `${version}-${revision.slice(0, 7)}` : version;
  const launcher = readdirSync(join(gradleHome, 'lib')).find(name => /^gradle-launcher-.*\.jar$/.test(name));
  if (!launcher) throw new Error('GRADLE_HOME does not contain a Gradle launcher.');
  const cargoTarget = resolve(process.env.CARGO_TARGET_DIR ?? join(root, 'build', 'android-rust-target'));
  const libclangName = { win32: 'libclang.dll', linux: 'libclang.so', darwin: 'libclang.dylib' }[process.platform];
  const libclang = [tools, join(dirname(tools), 'lib'), join(dirname(tools), 'lib64')]
    .find(directory => existsSync(join(directory, libclangName)));
  if (!libclang) throw new Error('The configured Android NDK must contain libclang for native bindings.');
  const sysroot = join(dirname(tools), 'sysroot').replaceAll('\\', '/');
  for (const { abi, rust, machine } of targets) {
    const output = join(android, 'app', 'src', 'main', 'jniLibs', abi, rustLibrary);
    const key = rust.replaceAll('-', '_');
    const env = { ...process.env, CARGO_TARGET_DIR: cargoTarget,
      PATH: [tools, process.env.PATH].filter(Boolean).join(delimiter), LIBCLANG_PATH: libclang,
      [`BINDGEN_EXTRA_CLANG_ARGS_${key}`]: `--target=${rust}29 --sysroot="${sysroot}"`,
      PIIK_BUILD_VERSION: version, PIIK_BUILD_REVISION: revision, PIIK_BUILD_TARGET: ANDROID_APP_PACKAGE_TARGET.id,
      [`CARGO_TARGET_${key.toUpperCase()}_LINKER`]: clang,
      [`CARGO_TARGET_${key.toUpperCase()}_RUSTFLAGS`]: `-C link-arg=--target=${rust}29 -C link-arg=-Wl,-z,max-page-size=16384`,
      [`CC_${key}`]: clang, [`CXX_${key}`]: join(tools, `clang++${exe}`),
      [`AR_${key}`]: join(tools, `llvm-ar${exe}`),
      [`CFLAGS_${key}`]: `--target=${rust}29`, [`CXXFLAGS_${key}`]: `--target=${rust}29` };
    run('cargo', ['+1.91.0', 'build', '--locked', '--manifest-path', join(root, 'crates', 'android', 'Cargo.toml'),
      '--target', rust, '--lib', ...(release ? ['--release'] : [])], { env });
    run(join(tools, `llvm-strip${exe}`),
      ['--strip-unneeded', '-o', output, join(cargoTarget, rust, variant, rustLibrary)]);
    rmSync(join(dirname(output), 'libpiik_channel_android.so'), { force: true });
    rmSync(join(dirname(output), 'libpiik_frame_dropper.so'), { force: true });
    const elf = execFileSync(join(tools, `llvm-readelf${exe}`), ['-h', '-l', '-d', output], { encoding: 'utf8', windowsHide: true });
    if (!elf.includes(machine) || !/Type:\s+DYN/.test(elf) || !hasAndroidLoadAlignment(elf))
      throw new Error(`Rust JNI ${abi} must have at least 16KB LOAD alignment.`);
    for (const [, library] of elf.matchAll(/Shared library: \[([^\]]+)\]/g))
      if (!['libc.so', 'libdl.so', 'libm.so', 'liblog.so', 'libandroid.so', 'libmediandk.so', 'libEGL.so', 'libGLESv2.so'].includes(library))
        throw new Error(`Unexpected Rust JNI Android dependency: ${library}`);
    console.log(`Android Rust runtime: ${abi} (16KB)`);
  }
  const frontend = reusedFrontend ?? buildWeb(root, { version, revision, cargoTarget });
  rmSync(webAssets, { recursive: true, force: true });
  mkdirSync(webAssets, { recursive: true });
  const frontendArchive = join(webAssets, 'frontend.zip');
  if (typeof frontend === 'string') archiveFrontend(frontend, frontendArchive);
  else writeFileSync(frontendArchive, frontend);
  writeAndroidLicenseNotices(root, join(android, 'app', 'src', 'main', 'assets', 'THIRD-PARTY-NOTICES.txt'));
  writeAndroidAppIcon(join(root, 'cmd', 'piik-app', 'piik.ico'), join(android, 'app', 'src', 'main', 'res', 'drawable-nodpi', 'piik.png'));
  // Recreate the final ZIP so replaced native libraries leave no free blocks.
  run('java', ['-classpath', join(gradleHome, 'lib', launcher), 'org.gradle.launcher.GradleMain',
    '-Dorg.gradle.jvmargs=-Xmx2g', '-p', android, '--no-daemon',
    `-PpiikVersion=${versionName}`, `-PpiikVersionCode=${versionCode}`,
    release ? ':app:packageRelease' : ':app:packageDebug', '--rerun',
    release ? ':app:assembleRelease' : ':app:assembleDebug', '--console=plain']);
  const apk = join(android, 'app', 'build', 'outputs', 'apk', variant, `app-${variant}.apk`);
  if (!existsSync(apk)) throw new Error('The Android build did not produce its APK.');
  if (release) {
    const sdkTools = join(process.env.ANDROID_HOME, 'build-tools', '35.0.0');
    const signing = execFileSync('java', ['-jar', join(sdkTools, 'lib', 'apksigner.jar'),
      'verify', '--verbose', '--print-certs', apk], { encoding: 'utf8', windowsHide: true });
    if (/CN=Android Debug\b/i.test(signing)) throw new Error('A release APK cannot use an Android debug signing key.');
    const badging = execFileSync(join(sdkTools, `aapt${exe}`), ['dump', 'badging', apk], { encoding: 'utf8', windowsHide: true });
    if (!badging.includes(`package: name='tv.piik.android.channel3' versionCode='${versionCode}' versionName='${versionName}'`) ||
        /application-debuggable/.test(badging) || !badging.includes("native-code: 'arm64-v8a' 'x86_64'"))
      throw new Error('Android release identity, ABIs or debuggable flag differs from the package contract.');
    assertCleanRevision(root, revision);
  }
  const symbols = join(output ?? dirname(apk), 'native-symbols');
  for (const { abi, rust } of targets) {
    const directory = join(symbols, abi);
    mkdirSync(directory, { recursive: true });
    copyFileSync(join(cargoTarget, rust, variant, rustLibrary), join(directory, rustLibrary));
  }
  console.log(`Piik Android native symbols: ${symbols}`);
  if (release) {
    const { id: target, artifact } = ANDROID_APP_PACKAGE_TARGET;
    const digest = sha256(apk);
    copyFileSync(apk, join(output, artifact));
    writeFileSync(join(output, `${artifact}.sha256`), `${digest}  ${artifact}\n`, 'ascii');
    writeFileSync(join(output, artifact.replace(/\.apk$/, '.release.json')),
      `${JSON.stringify({ schema: 2, version, revision, target, artifact, artifactSha256: digest }, null, 2)}\n`);
    console.log(`Piik Android signed release APK: ${join(output, artifact)}`);
  } else console.log(`Piik Android development APK: ${apk}`);
}
