# Third-Party Licenses

Piik-owned code uses the root [MIT license](../LICENSE). Dependencies retain
their own copyright, license and notice requirements.

## Current Packages

The shared Web builder collects installed, lockfile-matched JavaScript notices
and the Browser Rust/WASM adapter's notices into `third-party-licenses.txt`.
Rust App, Server and Android notices use the existing
[cargo-about configuration](./rust-about.toml) and each owning Cargo manifest/lock.
The dlopen2 crate omits its workspace license. For targets that include it,
the packager adds the versioned upstream text from [the local index](./upstream.json).
Missing license text or changed pinned contents stops packaging.
The [Native dependency owner](../crates/native/README.md#rtc-dependency)
records retained Rust repairs and their removal criteria.

App and Android notices also retain the WebRTC
[FrameDropper](../native/third_party/webrtc-frame-dropper/README.md) and
[quality adaptation](../native/third_party/webrtc-adaptation/README.md), plus the
[VP8 QP parser](../native/third_party/webrtc-vp8-qp/README.md),
source/license provenance.
Android includes its Kotlin/platform-verifier notices. Linux App notices describe
its unbundled GStreamer, Portal, PipeWire and encoder services through
[system dependency attribution](./linux-system-dependencies.txt).

## Independent Tunnel And Source Attribution

The [pinned source index](./upstream.json) records exact commits and SHA-256
values for Cloudflared, bundled native or platform libraries, and packages
missing complete license files. Retained texts normalize line endings and
incidental whitespace only. Cloudflared's text includes its root and dependency
LICENSE, COPYING and NOTICE files, including platform variants; regenerate its
inventory with `go mod vendor` at the pinned upstream revision. The
[Cloudflared build notes](../mobile/cloudflared/README.md) cover the official
desktop binaries and the Android source build with its Go overlays.

Published 2.x attribution remains with its immutable sources
([Native helpers](https://github.com/TNTcraftHIM/Piik/tree/72ca6f2bc97df88e216a392721250309aa53bc39/native),
[Go dependencies](https://github.com/TNTcraftHIM/Piik/blob/eef70ffda0ffddce6aec109521ab70871e5b7c2f/internal/thirdparty/README.md))
and matching release artifacts.

Copied or modified upstream files retain attribution, as the MIT and Apache-2.0
notice conditions require, and mark their changes, as Apache-2.0 section 4
requires of modified files. Update the
corresponding pinned text/index when a retained runtime or fixture SDK changes.
