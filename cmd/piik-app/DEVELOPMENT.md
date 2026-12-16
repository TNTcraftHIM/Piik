# Piik App Development

Build, package and verify the shared Rust App from the repository root. The
[App guide](./README.md) and its Chinese counterpart describe published releases.

## Run From Source

Install the tools in [Run from source](../../docs/README.md#run-from-source), then:

```sh
npm ci
npm run build:web
```

Follow the [Rust App startup owner](../../crates/server/README.md#local-app-link)
for capture-enabled builds, local approval, saved sites and the tunnel helper.
The App and Server consume the same Rust core and shared Web bundle; native
capture is integrated through the Rust Native adapter.

On Windows, run network executables from the stable Cargo output or a fixed
`CARGO_TARGET_DIR`, so the firewall does not prompt again for each new
executable path. [Verification entrypoints](../../CONTRIBUTING.md#verification-entrypoints)
list the normal checks.

## Packaging

The [distribution workflow](../../docs/deployment.md#build-host) owns platform
prerequisites, App assembly and candidate checks. Packaging uses the built Rust
App, sibling `web/` tree, `REVISION`, licenses and the
[`runtime/tunnel/cloudflared` helper built from source](../../mobile/cloudflared/README.md).
On macOS these live inside
`Piik App.app/Contents/MacOS`; move the whole bundle when installing it.

App packages contain no optional input SDKs or drivers; the
[gamepad setup guide](../../docs/guide/remote-control.md#use-a-gamepad) and the
[Native platform owner](../../crates/native/README.md) cover their
installation.

### Desktop Icons

The Windows x64 App build embeds the shared Piik ICO through the
[Server build script](../../crates/server/build.rs).
Linux packages include the standard `share/applications` desktop entry and
hicolor icon. macOS packages include `Piik App.app` with an ICNS resource,
the App executable and its helpers. For terminal use, the executable is
`"Piik App.app/Contents/MacOS/piik-app"`.

The editable opaque App badge is [cmd/piik-app/piik-icon.svg](./piik-icon.svg).
Export it at 16/24/32/48/64/128/256 px as PNG entries in `cmd/piik-app/piik.ico`,
at 512 and 1024 px as `cmd/piik-app/piik-512.png` and
`cmd/piik-app/piik-1024.png` for the macOS Retina ICNS entries, and at 180 px as
`public/apple-touch-icon.png`. The transparent-background browser favicon source
is [public/favicon.svg](../../public/favicon.svg); export it at 96 px as
`public/favicon.png` and at 16/32/48 px as PNG entries in `public/favicon.ico`.
Render each SVG at its target size so its small-icon styling applies, and check
the small sizes on light and dark backgrounds.

## Checks

Use the [shared Rust/Browser checks](../../crates/server/README.md#checks)
and [Native checks](../../crates/native/README.md#checks). Their
finite runners own isolated profiles, test data, processes and cleanup.
