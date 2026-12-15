# Desktop and Android cloudflared builds

Desktop and Android packages build cloudflared from the same upstream source.
[`scripts/cloudflared.mjs`](../../scripts/cloudflared.mjs) checks the archive
against `CLOUDFLARED_SOURCE_SHA256` in `scripts/app-package-targets.mjs`.
Install the Go version in [`.go-version`](../../.go-version). Go overlays keep
the cached source, upstream dependencies and toolchain unchanged.
Desktop assembly includes the helper with `--with-tunnel`. Desktop release
packages build it automatically.

`quick-throttle.patch` reports HTTP 429 before reading the allocation response
body. It passes a positive Retry-After delay in seconds to the App, which owns
retry scheduling. The build runs the focused test on the host.

The same executable handles `piik-localhost-run --url http://127.0.0.1:<port>`
before the upstream CLI starts. It uses the pinned module's Go SSH client and
the provider's [anonymous access](https://localhost.run/docs/faq) with a
[pinned ED25519 host key](https://localhost.run/docs/security). The helper
reads no user SSH configuration or keys. It forwards only to the specified
IPv4 loopback port, with at most 64 simultaneous streams.

The first valid registration writes one JSON line with `event` set to
`ready` and `origin` set to the temporary HTTPS origin. An address change,
loss of registration or SSH failure ends the process. The App owns recovery.
Provider output and connection details stay out of error messages.

Only Android adds `android_dns.go`. It sends stock Go Resolver DNS messages through Android API 29
`android_res_nsend/nresult/cancel`. It keeps Android's default network, VPN and
Private DNS handling. Go retains DNS parsing, retry and SRV ordering. The NDK
result FD has one owner: `nresult` consumes it, or cancellation closes it, never
both. A context wake pipe interrupts waiting without polling or a sampling timer.
Closing the Go connection cancels and joins its relay.

`edge-fallback.patch` makes an exhausted QUIC dial failure enter the existing
HTTP/2 fallback on both platforms, including quic-go's separate
`HandshakeTimeoutError`. HTTP 429 during address allocation occurs before
the edge connection and is unaffected by this patch. Address
retry limits and explicit protocol selection remain upstream-owned. The focused
test runs on the build host for both desktop and Android. It stays out of the
shipped helper.
Remove the supervisor overlay and its focused test when the pinned official
source provides equivalent fallback; the Android resolver adapter keeps its
separate platform responsibility.

To check the Android helpers separately, run
`node scripts/build-android.mjs --tunnel-only` with Go and `ANDROID_NDK_HOME`.
This includes the focused fallback and throttle tests and Android PIE/16KB ELF checks.

Sources:

- <https://developer.android.com/ndk/reference/group/networking>
- <https://android.googlesource.com/platform/system/netd/+/refs/heads/android15-release/client/NetdClient.cpp>
- <https://github.com/cloudflare/cloudflared/blob/735442ba3f83806cb7e9c350d94b1b3904de1638/supervisor/tunnel.go>

Desktop and Android third-party notices include the pinned cloudflared source and
dependency licenses. Generated source overlays, probes and executables remain
ignored. No test command or environment switch is added to the shipped CLI.
