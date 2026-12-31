# Desktop and Android cloudflared builds

The App defaults to Piik Tunnel. Cloudflare Quick Tunnel uses a separate
helper. [Package targets](../../scripts/app-package-targets.mjs) pin the same
upstream release for desktop and Android.

## Desktop

Desktop release packages and local assembly with `--with-tunnel` use the
[official release assets](https://github.com/cloudflare/cloudflared/releases).
For an offline build, set `PIIK_CLOUDFLARED_ASSET` to the target's original
download. [The packager](../../scripts/cloudflared.mjs) checks its SHA-256
before installation. On macOS, GitHub's asset digest covers the `.tgz` and
the upstream release notes give the executable digest. Verify both when
updating the pins. The extracted App package must contain that exact executable.

The desktop helper reports a normal HTTP 429 in its final error. It does not
forward the server's retry delay, so Piik uses its own countdown. The helper
owns the switch from QUIC to HTTP/2. A slow registration keeps its address.

## Android

Install the Go version in [`.go-version`](../../.go-version). The builder
checks the upstream source archive against `CLOUDFLARED_SOURCE_SHA256`.
For an offline build, set `PIIK_CLOUDFLARED_SOURCE` to that archive.
Go overlays leave the cached source and upstream dependencies untouched.

`quick-throttle.patch` reports HTTP 429 before reading the allocation response
body. It passes a positive Retry-After delay in seconds to the App, which owns
retry scheduling. The build runs the focused test on the host.

`android_dns.go` configures DNS. Edge discovery binds its SRV and IP lookups to Go’s
default resolver during package initialization. The adapter configures that same
resolver before the first lookup. It sends Go DNS messages through Android API 29
`android_res_nsend/nresult/cancel`. It keeps Android's default network, VPN and
Private DNS handling. Go retains DNS parsing, retry and SRV ordering. The NDK
result FD has one owner. Either `nresult` consumes it or cancellation closes it.
A context wake pipe interrupts waiting without polling or a sampling timer.
Closing the Go connection cancels and joins its relay.

`edge-fallback.patch` makes an exhausted QUIC dial failure enter the existing
HTTP/2 fallback on Android, including quic-go's separate
`HandshakeTimeoutError`. HTTP 429 during address allocation occurs before
the edge connection and is unaffected by this patch. Address
retry limits and explicit protocol selection remain upstream-owned. The focused
test runs on the Android build host. It stays out of the
shipped helper.
Remove the supervisor overlay and its focused test when the pinned official
source provides equivalent fallback. The Android resolver adapter keeps its
separate platform responsibility.

To check the Android helpers separately, run
`node scripts/build-android.mjs --tunnel-only` with Go and `ANDROID_NDK_HOME`.
This includes the focused fallback and throttle tests and Android PIE/16KB ELF checks.

## Sources

- <https://developer.android.com/ndk/reference/group/networking>
- <https://android.googlesource.com/platform/system/netd/+/refs/heads/android15-release/client/NetdClient.cpp>
- <https://github.com/cloudflare/cloudflared/blob/73fc76dfd2d2af8e9714d0b31fbb81b95e4f40df/supervisor/tunnel.go>

Desktop and Android third-party notices include the pinned cloudflared source and
dependency licenses. Generated source overlays, probes and executables remain
ignored. No test command or environment switch is added to the shipped CLI.
