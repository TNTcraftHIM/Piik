# Cross-Platform App Runtime Research

This record holds the platform and dependency facts behind the App shell, the
public invitation tunnel and the Android entry. The
[App reference](../../crates/server/README.md#local-app-link) owns
the App's behavior, the [Android runtime reference](../../mobile/README.md) the
Android shell, [verification status](../verification-status.md#windows-and-android)
current coverage and [TODO](../todo.md) remaining work. The 2.x Go App's control
boundary, package runs and update-checker replay are in the
[record at 0766c055](https://github.com/TNTcraftHIM/Piik/blob/0766c055590bad0716ce0ea014639905a70510d6/docs/research/cross-platform-client-runtime.md).

## Loopback Discovery

The App listens on IPv4 loopback, by default on the first free port of
`39721`–`39730`; `PIIK_APP_PORT` names one port instead, and a failure
to bind it is an error with no scan of the range
([`app.rs`](../../crates/server/src/app.rs) `listen`). A hosted
site's page that reaches it makes a cross-origin request into the local
network: Chromium blocks it unless the user grants the
[Local Network Access](https://developer.chrome.com/blog/local-network-access)
permission. The App checks the request's Origin and answers the
private-network preflight.

## UI Runtime Boundary

Current WebView2 exposes `getDisplayMedia` screen-capture events and its
Evergreen runtime updates independently; WebKitGTK exposes display capture and
uses GStreamer for WebRTC. Electron instead bundles one Chromium and Node, which
makes the App responsible for shipping those updates and adds substantial
package size. These facts do not prove equivalent Piik media behavior: sharing
the same HTML does not establish equivalent capture, playback, permissions or
lifecycle, so a replacement shell needs that evidence on its target platforms.
Piik keeps one frontend and one runtime owner.

## 3.0 Windows Native Entry Prototype

A graphical status window does not deliver the complete native client that was
requested, so it is not integrated. An isolated Windows `eframe`/`egui` 0.33.3
proof ran the existing `app::serve` in the same process, with a main-thread
window and one backend thread; Native room chat, ordered window-close
retirement and same-data history recovery worked, and a paired release build
added about 4.3 MiB. It does not establish a native room UI, capture/tunnel
shutdown or macOS/Linux behavior.

## 3.0 System WebView Client Evaluation

The Windows App uses the shared Web UI inside a system-WebView window, with the
Browser as an alternative entry.

[Wry](https://github.com/tauri-apps/wry) supplies the WebView used by Tauri.
Windows WebView2's [Evergreen runtime](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/evergreen-vs-fixed-version)
is shared and separately updated, so it need not be bundled with each App. That
reduces Piik's download cost, not the machine's need for a Web engine. The
Wry/Tao shell, including authorization child windows, added 548,352 bytes to the
executable (224,732 bytes at gzip level 9) with the system WebView2 runtime not
bundled. Wry's other backends are WKWebView on macOS and WebKitGTK on Linux;
Piik includes Wry only on Windows, and its other desktop platforms open the
system Browser. With Wry on Linux, a missing dynamically linked library can
prevent process startup, before a window-creation fallback could run.

The window presents Piik as an application: Piik owns navigation, settings and
player controls; the host window owns minimize, maximize and close. It shows no
browser address/history toolbars and exposes no browser zoom overlays as
product controls; Piik's picture pan/zoom is separate.

The shell keeps one `app::serve`, one persistent WebView profile and the HTTP(S)
frontend and authorization protocol. It exposes no generic Native command
bridge to remote sites. Failure to create the WebView before a session starts
can open the same entry in the system Browser while keeping the App service.
Reopening an active session in a Browser is explicit: per-origin Browser storage
does not inherit WebView credentials, history or live media.

The default WebView2 microphone request stayed pending without a visible
permission prompt on the tested runtime. An official `PermissionRequested`
deferral completed both allow and deny through the shared voice UI, which is
why the App answers through its own permission window under the same request
owner. Shared attachment upload and download kept the filename and exact bytes
with the runtime's default download behavior and needed no shell adapter.

WebView document focus alone does not prove that the native window is active.
The Windows shell therefore projects foreground activation for each main or
conversation window into that window's document. The shared document-activity
predicate combines this fact with visibility and document focus for read
markers, message feedback, keyboard ownership and attended remote input.
Ordinary Browsers use their own document focus; media visibility remains
separate from foreground activity.

## Public Invitation Startup

When the host selects Cloudflare Tunnel, the App starts a Quick Tunnel
([`app_cloudflared.rs`](../../crates/server/src/app_cloudflared.rs)). The
upstream source below was reviewed at cloudflared 2026.8.3.

Quick Tunnel defaults to explicit QUIC, which disables its HTTP/2 fallback.
Piik requests `--protocol auto` and `--max-edge-addr-retries 0` on all platforms.
With the pinned 2026.12.2 helper, a local supervisor test replayed a QUIC
handshake timeout before first registration. Desktop selected HTTP/2 after
the fifth failed attempt. Android selected it after the first. An idle
timeout followed a separate path and switched on the first failure.
The App waits for the first registration until the provider exits or the user stops
waiting. The test measures protocol choice. Actual connection time depends
on the network. This affects HTTP/WebSocket control only. DNS failures, API rejection and
networks blocking both transports can still fail. The preceding Quick Tunnel
allocation is a single HTTPS request with a 15-second dependency timeout;
failure exits before transport fallback applies, and the exit code alone does
not identify that cause. Upstream
[Quick Tunnel setup](https://github.com/cloudflare/cloudflared/blob/2026.8.3/cmd/cloudflared/tunnel/quick_tunnel.go)
and [protocol fallback](https://github.com/cloudflare/cloudflared/blob/2026.8.3/supervisor/tunnel.go)
own the dependency behavior.

Forcing `--protocol http2` on Desktop would regress networks where TCP/7844 is
blocked while UDP/7844 works, because upstream `HTTP2.fallback()` has no reverse
fallback to QUIC. Desktop uses the official binary's fallback behavior. The
[Android overlay](../../mobile/cloudflared/README.md) also handles QUIC
handshake timeouts when edge retries run out. Transport fallback cannot
resolve HTTP 429 during address allocation.

App diagnostics record each acquisition's start, success, failure and cancellation,
its attempt number, observed allocation or edge-registration stage, bounded
pre-registration edge connection issue classes (`quic-dial-failed`,
`protocol-fallback`, `edge-connect-failed`, `edge-serve-error`), and a provider
rejection's HTTP status and first structured numeric error code, when present.
Missing code does not identify the rejecting limiter. Retry waits use
the same attempt and recorder;
first-attempt success is also recorded. The packaged cloudflared can exit
with code 1 for an unsuccessful allocation request, an invalid response or an
HTTP rejection; its final CLI error may be plain stderr even in JSON log mode.
The recorder extracts these fixed facts without copying provider text or URLs.
[Pinned allocation implementation](https://github.com/cloudflare/cloudflared/blob/73fc76dfd2d2af8e9714d0b31fbb81b95e4f40df/cmd/cloudflared/tunnel/quick_tunnel.go)

[HTTP 1033](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1033/)
means Cloudflare cannot find a healthy tunnel connector. A temporary public
entry is available to copy as soon as cloudflared assigns a valid origin and
registers a connection. Registration alone cannot establish reachability
from a friend's network.

Before publication the App retries Quick Tunnel until success or
cancellation. Address management shows the attempt and
remaining wait. A missing or inaccessible helper requires local repair.
Every child restart starts a new allocation, including after an address was
allocated but edge registration failed. A request that exits before assignment
while requesting the address, reports a transport failure or returns HTTP
408, 502 or 504 gets one-second pauses within the first four attempts.
Slow registration keeps its child. Registration failures, other unclassified
exits and retries beyond that initial window use randomized backoff from
Cloudflare's own
[Quick Tunnel creation tests](https://github.com/cloudflare/cloudflared/commit/11136385a2).
The intervals are 5–10, 10–20, 20–40, then 30–60 seconds.
For HTTP 429 the Android overlay reports the provider's
[Retry-After](https://www.rfc-editor.org/rfc/rfc6585#section-4) when present.
The desktop helper omits this header from its output. Its final status
usually identifies a 429 even for an empty or HTML response. If reading
the body fails or the 1 MiB limit is exceeded, the helper reports an invalid
response without an HTTP status. The App cannot infer a rate limit from it.
The initial sequence covers four attempts, including the first request.
After a 429 in the first three attempts the App waits at least one second
and respects any longer delay it receives. Each child exits before its successor
starts. For a 429 on the fourth or later attempt,
the longer of the provider delay and the App’s bounded exponential backoff
determines the automatic retry time. The same profile retains the remaining
extended wait across cancellation, reopening and restart. Success resets the
sequence. Ordinary failures allow immediate manual retry.

cloudflared owns reconnection: its
[supervisor](https://github.com/cloudflare/cloudflared/blob/2026.8.3/supervisor/supervisor.go)
uses [indefinite retries with bounded exponential backoff](https://github.com/cloudflare/cloudflared/blob/2026.8.3/retry/backoffhandler.go)
for recoverable edge disconnects. Its process exit withdraws the public address
while the local App site and room authority continue. This HTTP failure precedes
WebRTC candidate exchange and is distinct from media-route exhaustion on an
already reachable site.

### Alternative Invitation Providers

No matched evidence establishes a universally more reachable replacement for
Quick Tunnel, especially across mainland networks. Viewers only open the
invitation in a Browser, so a provider that requires their own account, extra
software or proxy/network configuration does not fit this path.
Operator-managed tunnels belong with self-hosted Sites.

| Candidate | Relevant capability | Cost to Piik's account-free invitation |
| --- | --- | --- |
| [localhost.run](https://localhost.run/docs/forever-free/) | An account-free HTTPS/SSH probe carried Piik HTTP and signaling. | Free domains rotate and share bandwidth. Later cold loads failed, including with OpenSSH. |
| [Pinggy](https://pinggy.io/) | Account-free temporary tunnels and several global regions. | Free tunnels expire after 60 minutes and show a [browser screening page](https://pinggy.io/docs/http_tunnels/screening/). Paid service changes that boundary. |
| [ngrok](https://ngrok.com/docs/pricing-limits/free-plan-limits) | Account-bound domains; free endpoints have no session timeout. | Account/token setup, usage quotas and a browser interstitial prevent a transparent free replacement. |
| [cpolar](https://www.cpolar.com/docs) | HTTP(S), WebSocket and selectable mainland/Hong Kong regions. | Requires account/token setup; free addresses may change within 24 hours. Region choice is not proof of access from every ISP. |
| [frp](https://gofrp.org/en/docs/overview/) | Open-source HTTP(S) forwarding with operator-selected hosting. | Someone must run the public endpoint, domain/TLS and admission. It is not a hosted, account-free service by itself. |

cloudflared has two separate proxy gaps: [Quick Tunnel allocation](https://github.com/cloudflare/cloudflared/blob/2026.8.3/cmd/cloudflared/tunnel/quick_tunnel.go)
constructs an HTTP transport without `ProxyFromEnvironment`, and [edge dialing](https://github.com/cloudflare/cloudflared/blob/2026.8.3/edgediscovery/dial.go)
uses a direct TCP dialer. Browser proxy settings or `HTTP_PROXY`/`HTTPS_PROXY`
alone therefore do not route these connections. [Community #1076](https://github.com/cloudflare/cloudflared/issues/1076)
reports the same distinction; the open [proxy PR #1514](https://github.com/cloudflare/cloudflared/pull/1514)
does not establish a working Quick Tunnel fix. For users with an existing proxy,
process or transparent routing must actually cover cloudflared. DNS overrides
and another retry cannot repair an unreachable edge. Cloudflare's
[China Network](https://developers.cloudflare.com/china-network/) is a separate
Enterprise subscription, not a Quick Tunnel region switch.

Changing the invitation provider cannot repair blocked
STUN or UDP. See [NAT research](./nat-traversal.md) for STUN redundancy.

#### localhost.run Probe

An isolated Windows probe established anonymous `nokey` tunnels in about 2.5
seconds with OpenSSH and 3 seconds with an in-process SSH client. Forwarding a
Piik core, its public page, invitation origin, Host/Viewer authentication, chat
delivery and Viewer WebSocket reconnection passed; a fresh Browser reached the
HTTPS page without an interstitial. The service therefore works without a
separate executable or user account. System SSH is another option, but
[Windows treats it as an optional feature](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh-overview).
The service emitted its registration event without acknowledging an SSH `exec`
request; requesting no acknowledgement, as OpenSSH does, avoids waiting for an
absent reply.

Reconnecting `nokey` allocated a different origin, and a fresh unregistered
Ed25519 key was refused, so account-free address retention is not established.
The [provider FAQ](https://localhost.run/docs/faq/) documents free-name rotation
after a few hours. One cold Piik load took 18.4 seconds to DOMContentLoaded, its
592 kB main script 17.1 seconds. Reachable TCP port 22 here does not establish
mainland ISP coverage.

In two later cold loads the main document returned HTTP 200, but some
scripts and styles returned HTTP 502. The OpenSSH comparison also failed
to finish loading the page.

A loopback SSH replay isolated a defect in the experimental forwarder.
When the peer finished writing its HTTP request, the forwarder closed both
directions before the response arrived. Closing only the TCP write side
and draining the reply recovered all 24 delayed responses, up from zero.
All 24 ordinary requests succeeded in both runs. A separate Windows replay
against Piik's channel HTTP listener received none of 80 precompressed script
and stylesheet responses when the client closed its write side immediately
after the request. Allowing HTTP/1 half-close on the channel recovered all
80. The App control listener still cancels requests on disconnect. No trace
shows whether the public service half-closed the original failed requests.

On one network both the helper and OpenSSH took about 20 seconds for an
80 kB file. The [free tier](https://localhost.run/docs/free-tier) shares
bandwidth and rotates names. That measurement cannot predict another
network's throughput. The App does not offer this service in this release.

## 3.0 App Update Delivery

[App download and installation](../standards/versioning.md#app-download-and-installation)
defines release notices and manual package downloads.
[Tauri's updater](https://v2.tauri.app/plugin/updater/) supplies signing and
installer semantics, but its host and installer layout do not fit the existing
Wry portable bundle. [CC Switch's update interface](https://github.com/farion1231/cc-switch/blob/3c76d3bda670297dd8c27d7d9be9b18a4c9143f5/src/components/settings/AboutSection.tsx)
is a public example of inline notes and explicit restart.

## Android Capture Bridge Assessment

The Android App presents the shared Web UI in the system WebView, with an
external browser as another entry; the
[Android runtime reference](../../mobile/README.md) owns its structure. These
platform facts bound it:

- [MediaProjection](https://developer.android.com/media/grow/media-projection)
  requires consent for each capture session, and Android 14 permits one
  VirtualDisplay per consent token. Source audio uses
  [playback capture](https://developer.android.com/media/platform/av-capture)
  from Android 10, subject to `RECORD_AUDIO` permission, the same user profile
  and the source application's capture policy.
- Android's [audio-input sharing policy](https://developer.android.com/media/platform/sharing-audio-input)
  limits concurrent microphone input across separate apps. System echo
  processing does not make the App's microphone and an external browser's room
  voice share one capture or remove that limit.
- [Background activity restrictions](https://developer.android.com/guide/components/activities/secure-bal)
  prevent opening the consent UI behind an external browser, so each new
  recording uses an explicit consent action in the App. Android can suspend or kill
  [cached processes](https://developer.android.com/guide/components/activities/process-lifecycle),
  so a foreground service, not a background Activity, keeps local rooms alive.
- [Chrome Intents](https://developer.chrome.com/docs/android/intents) let an
  explicit gesture wake the App and return to the current browser tab. Waking is
  not authorization: the exact site still needs approval and an authorized
  health recheck. [Verified App Links](https://developer.android.com/training/app-links/verify-applinks)
  require domain association, so they cannot be the universal entry for
  arbitrary self-hosted sites.

### Android Encoder Budget

On an API 35 emulator, the software `OMX.google.vp8.encoder` fed a changing
1080p30 Surface produced about 2.65 Mbps at either a 1 Mbps or 100 kbps CBR
request. The [AOSP software VPX implementation](https://android.googlesource.com/platform/frameworks/av/+/ffede69924118c5454484164fd590b3474cc716a/media/libstagefright/codecs/on2/enc/SoftVPXEncoder.cpp)
disables frame dropping and CBR resizing, so reaching its compression limit can
exceed the budget even when bitrate updates succeed.

The unmodified
[WebRTC FrameDropper](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/modules/video_coding/utility/frame_dropper.cc),
driven by the
[VideoStreamEncoder call sequence](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/video_stream_encoder.cc),
brought a 960x540 output at 100 kbps to 99.1 kbps and 1080p at 1 Mbps to about
1.03 Mbps; at 1080p and 100 kbps output stayed near 175 kbps, because the
component bounds frame suppression rather than promising a hard byte ceiling.
Android therefore runs that component at each encoder's Surface input
([`capture/frame_dropper.rs`](../../crates/native/src/capture/frame_dropper.rs)),
with one capture clock. These are synthetic emulator results; physical-device
codec capacity is open.

## iOS External-Browser Assessment

iOS 26's `BGContinuedProcessingTask` can keep an explicit native session
running while the local Web UI is open in Safari;
[Apple DTS](https://developer.apple.com/forums/thread/840384) describes
user-controlled sessions without a fixed duration ceiling. Admission, progress,
cancellation and retirement remain part of that session's lifecycle. Hosted
HTTPS access to insecure loopback is a separate
[WebKit boundary](https://bugs.webkit.org/show_bug.cgi?id=171934).
`SFSafariViewController` is a system-managed in-App browser, distinct from a
standalone-browser workflow.

## Sources

- [Cloudflare Quick Tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)
- [Cloudflare Tunnel WebSockets](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/)
- [cloudflared 2026.8.3](https://github.com/cloudflare/cloudflared/releases/tag/2026.8.3)
- [W3C Screen Capture](https://www.w3.org/TR/screen-capture/)
- [WebView2 Evergreen runtime](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/evergreen-vs-fixed-version)
- [WebView2 screen capture](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2screencapturestartingeventargs)
- [WebKitGTK multimedia](https://docs.webkit.org/Ports/WebKitGTK%20and%20WPE%20WebKit/Multimedia.html)
- [WebKitGTK display capture](https://webkitgtk.org/reference/webkit2gtk/stable/class.WebView.html)
- [Electron architecture](https://www.electronjs.org/docs/latest/why-electron)
