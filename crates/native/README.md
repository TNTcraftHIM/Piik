# Native channel participant

This 3.0 Rust participant operates rooms through the same [shared `RoomHost` core](../core/README.md)
as the Browser adapter. SQLite stores each room's policy and confirmed history;
the domain supplies identity, directory views and transport leases. Room admission stays with this runtime. Its
str0m endpoint carries room DataChannels, encoded media and requested file
ranges without retaining file contents in SQLite. Opus and compatible original
video are forwarded without decoding. Capture-enabled desktop Apps derive
constrained H264 outputs through one demand-driven decoder; Windows also supports
VP8. The original encoded feed remains available. Server forwarding builds without capture,
including compatible AV1 Main and HEVC encoded streams. Parsing and RTP forwarding
do not imply a local decoder or encoder.

The [network design](../../docs/research/channel-network-design.md) owns the model.
This executable is an explicitly started development host. Chat/history
and replies travel through the domain WebSocket to this room's SQLite owner.
Reading does not create a peer path. Voice, file bytes and file-pull control use
the base paths, and screen startup reuses them through the same participant.
The default Server embeds one participant for its three rooms and owns its
service lifetime. The [App composition](../server/README.md#local-app-link) owns its Native hosting endpoint, separately
from the Browser's personal activities. The App reuses the product's site approval
and saved-site interface, and starts its own domain through the shared
Local/public-invitation launcher. Windows WGC captures each source once in the
parent, which copies each selected surface into a texture of its own before
releasing the frame: the
[capture frame pool](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.direct3d11captureframepool)
reuses a returned frame's surface. Each encoding owns a separate same-executable child for D3D11 conversion,
hardware H264/AV1/HEVC or software H264/VP8/AV1, bitrate, keyframe requests and ordered output.
Auto codec selection is limited to H264 and VP8. AV1 and HEVC require
explicit selection. A manual choice applies from the first frame.
For a manually selected codec, the App's Auto encoding method prefers hardware
and can fall back to software only for the same codec. Selecting Hardware
or Software restricts the App to that method.
On Windows, the Auto method can retry H264 or AV1 in software after a classified
`HardwareEncoderFailed` initialization or encode-operation failure. HEVC
requires hardware and VP8 uses software. Device loss has separate recovery.
With Auto codec selection, software startup uses the system CPU H264 encoder.
In this mode, Piik can try software VP8 if H264 fails to start.
[Codec decisions](../../docs/standards/media-quality.md#codec-decision)
Software availability is advertised from the local component; actual startup
still requires an independent encoded frame. This choice belongs to the capture
and all its encodings, including child-process replacement. Remote forwarding
uses the receiving device's own encoding policy. Software H264, VP8 and AV1 share
one synchronous scheduling, adaptation and NV12 readback owner. AV1 uses the
published `libaom-sys` binding and its vendored encoder; it borrows the mapped
NV12 frame for the synchronous call and copies the encoded output before reuse.
Their measured encoding time also feeds the shared quality policy, which adjusts
pixels or frame rate according to the selected preference. The measurement ends
before output delivery and does not represent GPU-copy or network pressure.
Each hardware H264 child activates its own MFT: repeated
[`IMFActivate::ActivateObject`](https://learn.microsoft.com/en-us/windows/win32/api/mfobjects/nf-mfobjects-imfactivate-activateobject)
on one activation returns the same instance, which would let independent
profiles overwrite one encoder. The Encoding owner stops and joins its child; a
Windows Job also releases it when the App exits. Each picture producer retires
its own source-sound input. The selecting page's share lease
retains the mixer across replacement and stops it when the share ends. Its volume
and audio bitrate belong to the publication, so preparing or committing another
picture cannot restore older sound settings. Turning off the microphone cancels
only microphone preparation; picture and system-sound preparation keep their owners.
The [capture lifetimes](../../docs/research/channel-network-design.md#capture-and-platform-lifetimes)
own the process, output and frame-rate boundaries.
On supported Windows versions, the source picker can request capture without
the system border. Windows grants that access; denial keeps ordinary bordered
capture. Cancelling selection also cancels the pending permission request under
the existing capture lease.
Windows encoders feed their actual output size into the existing WebRTC FrameDropper
algorithm. Windows, Android, macOS and Linux expose the shared detail/balanced/motion
preference inside each encoder through the pinned
[WebRTC quality policy](../../native/third_party/webrtc-adaptation/README.md)
and optional codec QP feedback, as the
[encoder boundary](../../docs/research/channel-network-design.md#transport-and-encoded-supply)
describes.
Windows hardware H264 uses CBR so live bitrate updates also restore encoding quality
after low-rate startup. The [encoder assessment](../../docs/research/webrtc-encoder-pool.md#h264-burst-and-recovery)
records the rejected low-delay VBR control. Live updates keep the same owner.
The macOS 13+ adapter uses ScreenCaptureKit and VideoToolbox H264/HEVC through the published
MIT-licensed `cidre` bindings. It plugs into the same producer, source picker,
encoding demand and page lease; it does not use the Windows worker process.
Software AV1 uses the same libaom binding as Windows. The current worker
converts into a reusable NV12 buffer and borrows its independently locked
planes during encoding. Its software processing feedback uses the existing
quality policy, while conversion and output delivery remain outside that timing.
[Platform verification](../../docs/verification-status.md#device-evidence-boundary)
owns SDK builds and native acceptance on every platform.

Linux uses the system Portal picker through `ashpd` and one PipeWire capture.
Each encoding has its own GStreamer pipeline; system-output audio
uses the PulseAudio monitor, including PipeWire's PulseAudio compatibility service.
The App enables the Native `capture`
Cargo feature; Server disables it so forwarding does not require desktop media
libraries. Linux App builds need GStreamer 1.20+ development libraries and
`pkg-config`. GStreamer stays a system dependency: bundling an 80+ MB media
runtime would defeat the thin platform adapter, and an unavailable dependency
leaves Browser capture available. Current Linux App packages require glibc 2.39+ and GStreamer 1.20+
core, app and video libraries, plus GLib/GObject/GIO, before the launcher can start.
Native capture additionally needs the PipeWire, conversion, H264 parser and
an available H264 encoder plugin, plus a working desktop Portal backend.
The optional global stop shortcut also needs normal desktop integration: install
the package's `piik-app.desktop` entry with `piik-app` on the desktop's PATH.
Without that identity or a GlobalShortcuts backend, ordinary control and its
manual stop remain available.
Hardware selection uses the VA/VA-API, NVENC, MSDK and QSV plugins only when the installed encoder exposes
live bitrate control. Selection opens the actual device and skips unavailable encoders.
An installed `x264enc` is tried after the hardware candidates, with low-latency
software settings and the same live bitrate control. Optional AV1/HEVC uses
matching installed encoder and parser plugins; `x265enc` supplies software
HEVC and the AOM `av1enc` plugin supplies software AV1. The AOM path negotiates
8-bit I420 Main profile and allows its quantizer to vary for live rate control.
Hardware discovery is a hint: the actual pipeline and independent
first frame must still succeed. GPL-licensed encoder plugins remain system
dependencies; Piik does not bundle or install them.
`ashpd` and the `reis` input bindings use MIT licensing;
the GStreamer Rust bindings use MIT/Apache-2.0. GStreamer and system-installed
plugins retain their own licenses.

Android uses MediaProjection and independent NDK MediaCodec encodings through
the Rust JNI, NDK and EGL bindings. H264/VP8 remain the startup and Auto formats;
manual AV1/HEVC can nominate those families from the device's actual Surface encoder capabilities.
Software execution selects a provider Android reports as software-only. Codec
metadata is queried without starting projection or an encoder. At startup the
named provider must accept the requested Surface format and emit an independent
frame before use. The [Android runtime](../../mobile/README.md)
owns the system-browser shell and build inputs; source permission and capture
retain the same selecting-page lease.

The App's source picker starts that producer on its existing Native endpoint.
Local and received sources share the same encoded outputs and room routes.
Each local output packetizes complete access units on its own stable RTP clock;
selecting another encoding of the same capture keeps its sender and SSRC and
switches at a replacement keyframe. A slow output recovers independently of its siblings.
The selecting page holds the capture lease: closing it stops its captures while
App-hosted rooms continue. Startup completes after the first encoded access unit;
errors before that point return to the page. The producer's completion ends its
App capture lease and reports an active capture failure to the selecting page.
Room snapshots describe publication availability; they do not retire that lease
ahead of its completion. Normal source closure, explicit stop, cancelled
candidates and retired producers keep quiet cleanup. Optional WASAPI source audio uses
process loopback for a selected window and render-device loopback for a screen.
The Rust Opus encoder shares the picture's capture clock and routes. Silence does
not delay picture startup; an audio failure warns the page while picture sharing
continues. Each physical connection's target allocates its confirmed local
video outputs under the
[encoded supply rules](../../docs/research/channel-network-design.md#transport-and-encoded-supply);
[TODO](../../docs/todo.md) owns remaining adaptation, input and platform work.

Windows keyboard, mouse and text input share one App-owned desktop executor.
The Browser reuses the existing remote-control and source-consent components;
input returns over the selected screen route on the same peer connections.
Capture leases own consent and held-key cleanup, independently of room hosting.
Changes to remote-control policy identify the selected capture lease, so a late
request for a replaced source cannot enable control on its replacement.
The Browser preference selects the process-wide Windows stop chord. Its existing
registration checks availability; a limited observer also recognizes the chord
with Shift or Win held. It records no keys. The input executor consumes the stop
intent and releases held input, independently of the Windows message callback.
The [activity model](../../docs/research/channel-network-design.md#activity-and-lifecycle)
owns authorization and retirement. Optional Windows gamepads use an already
installed ViGEmBus through `vigem-rust`; Piik bundles or installs neither a
driver nor a client DLL. Up to four approved controllers have independent
device workers. Focus/reset keeps the neutral device, while grant retirement
stops it; gamepad failures leave keyboard and mouse permission intact.
The macOS input backend uses public Quartz/Accessibility bindings in the same
executor, including physical keys, Unicode text, pointer/drag/scroll and the
Browser-selected stop chord. The App samples the bound chord about every 20 ms
while a grant exists. Pending requests and automatic policies use the ordinary
100 ms check. An idle Ask source needs no samples once the chord is released. A short tap between samples can be missed.
Target checks and release retries stay at 100 ms. Only the source
page enabling control can request Accessibility permission. Window identity,
focused-window geometry and permission are checked separately; macOS does not
advertise gamepad support.
Linux control requests the system RemoteDesktop permission when the source page
enables it. The selected monitor and its EIS input connection belong to that one
Portal session. Approval preserves the existing producer, encoders and media
clock; cancelling keeps the current sharing session. The same source consent
owner cancels pending permission on replacement, local stop or capture closure.
The backend must provide RemoteDesktop and ConnectToEIS; text entry is advertised
only when the granted device provides it. Linux global stop uses one process-owned
GlobalShortcuts Portal session. The Browser's key is a preference; the source UI
shows the actual system binding, including remapping or an unbound state.
Linux prefers Super + Alt + Fn to avoid the Ctrl + Alt + Fn virtual-terminal chord.
Enabling control requests missing shortcut consent; opening its panel does not.
Source retirement cancels pending registration while the committed binding stays
process-owned. Global stop revokes input without stopping capture.
[Platform verification](../../docs/verification-status.md#device-evidence-boundary)
records real binding/activation with capture continuity and the remaining GNOME
shortcut-dialog cleanup limitation. Linux
gamepads remain platform work.

The App entry point keeps the Windows MTA alive outside its async runtime.
Cached WinRT factories span successive captures and source-list refreshes; their
runtime must therefore span the process, while capture workers still stop and
join with their individual page lease.

The source picker requests up to two independent still images per App connection
when the App advertises this limit, and one otherwise. Windows uses WGC and
the system bitmap encoder. The catalog marks cloaked windows so the picker
can omit their cards while retaining their processes for audio exclusion.
Minimized windows keep their cards. The App checks both states again before
starting a preview worker. macOS 13 uses ScreenCaptureKit and ImageIO.
Each JPEG fits within 640×360. If it exceeds 64 KiB, the encoder tries the
same frame at up to 320×180. The two-second first-frame deadline, picker
cancellation and connection closure stop the capture. Its slot stays occupied
until the request finishes. Previews are private and transient. Linux and
Android keep their system picker.

Each incoming audio/video track keeps its RTP clock and source Sender Report
mapping. Outputs in one flow share a stream while owning separate SSRCs and
writers; WebRTC handles each hop's retransmission and congestion control.
Readers, outputs and their completion reports belong to the exact directed flow
lease. Removing that lease retires its work even if the same publication is
subscribed again on the shared connection; the replacement has a new flow ID.
Each outgoing lease references its admitted incoming flow. Incumbent and shadow
inputs can forward concurrently; selecting the shadow preserves its already
warm output, stream, SSRC, source clock and feedback owner.

Local WHIP input can start on the first complete independent picture, before
the first usable RTCP sender report. RTP timestamps retain the encoder's
intervals. Once reports arrive, the two tracks share a local time offset.
A sample already received bounds that mapping even if the report arrives
after the last packet. Adjusting the offset leaves the source NTP values intact.

## Android NDK Binding

The Native, Server and Android workspaces use the same local patch of
`ndk` 0.9.0 in `native/third_party/ndk`. The source is from the published
crate (SHA-256 `c3f42e7bbe13d351b6bead8286a43aac9534b82bd3cc43e47037f012ebfd62d4`)
at [upstream commit 49bbbba](https://github.com/rust-mobile/ndk/tree/49bbbba16c58ff63cb8a0ad0eca5a9fb7ecaec25/ndk)
with both upstream licenses; links to sibling upstream crates point to that revision.
The patch uses `BufferInfo.size` directly at
the returned payload pointer, as required by the [Android NDK output buffer contract](https://developer.android.com/ndk/reference/group/media#group___media_1gae06204eb516af7546b4f4535bbca1dba).
Remove all three overrides and the local crate when a published binding
provides this behavior across supported Android API levels.

## SOCKS5 Connector

Native, Server and Android share the local `hyper-util` 0.1.21 patch in
`native/third_party/hyper-util`. The source comes from the [published crate](https://crates.io/crates/hyper-util/0.1.21)
(SHA-256 `ddc03d96684f9226b8a787cdb71488417b53ab5ea8fdb1dac946cb9431cc8bff`)
at [upstream commit `23a8689`](https://github.com/hyperium/hyper-util/tree/23a868965964c1d6bb1b94f30ba4c420a4bebe7c),
with its MIT license. The connector reuses its SOCKS5 send buffer after each
request and supports the full protocol lengths for username, password and
destination. Reqwest and Native resolve to this same crate.

Remove the local crate and all three workspace overrides once a published
release passes the public connector regressions for maximum-length credentials,
a long destination with and without authentication, and optimistic sending.
Refresh all three workspace lockfiles and verify Native proxy and TURN
operation and Server outbound HTTP with that release.

## RTC Dependency

Native, Server and Android use the published `rtc-rtp` and `rtc-shared` 0.21.2.
This release includes [the H264 parser repair](https://github.com/webrtc-rs/rtc/pull/308)
for interrupted FU-A sequences and truncated STAP-A lengths.
STUN and crypto use the published 0.21.2 crates. The three workspace roots
take rtc-turn 0.21.2 from native/third_party/rtc-turn, based on the published
archive (SHA-256 40837a136cd6307aca6b962c232d895d36ac0141896799cef09549ee851454eb)
at [upstream commit d37c9a5f](https://github.com/webrtc-rs/rtc/tree/d37c9a5feb5efcc5c5d4ad67115b910cf220fa4c/rtc-turn).
The retained MIT and Apache-2.0 notices accompany the source. The local
changes retry a Refresh challenged by a stale nonce once, preserving the
requested lifetime and using a new transaction. TURN permissions track each
peer IP until its confirmed lease expires, and channel bindings retain their
peer ports. [Upstream 0.21.3](https://github.com/webrtc-rs/rtc/releases/tag/v0.21.3)
includes Refresh nonce rotation, but still caches permissions by socket address
without a confirmed expiry. When an official release passes the Refresh nonce-rotation and
permission-lifetime regressions and the Piik relay check, remove the local crate and override from all three roots and update
their lockfiles.
The existing `url` crate parses UDP STUN and TURN addresses. TURN also supports
TCP and TLS over TCP, using the same trust sources as signaling and the
`rtc-shared` TURN stream decoder. ICE advertises the allocated UDP relay
address. Piik does not depend on the umbrella
RTC engine; str0m owns negotiation and transport.

The incoming-source adapter owns complete-AU ordering and first-packet metadata.
Actual SPS identifies each H264 representation; the SDK matches negotiated
profiles and packetization. The [profile compatibility contract](../../docs/research/webrtc-encoder-pool.md#30-h264-profile-compatibility)
owns compatible derivation and forwarding-only reception within the
[network design](../../docs/research/channel-network-design.md).

Use the shared [upstream refresh procedure](../../CONTRIBUTING.md#temporary-dependency-patches)
for the remaining temporary forks below; it prepares review candidates without
changing their current pins.

Native pins `netwatch` and `portmapper` 0.20.0, and Server pins `netwatch`, to the same
[net-tools revision](https://github.com/TNTcraftHIM/net-tools/commit/d13e83360e917a63dfad6ed6254757542f7a45f9).
On desktop, interface address and IPv6 DAD changes reach the existing monitor.
A connecting Native pair can then advertise a newly usable address on its
original UDP socket until ICE selects its first path. Android takes an interface snapshot when creating the pair.

The socket-owned mapping worker delegates synchronous gateway discovery to Tokio's
blocking pool. When a gateway advertises NAT-PMP and explicitly reports that
PCP mapping is unsupported, the worker can create a NAT-PMP lease and renew it
if the gateway changes the external port. PCP renewal reuses the active lease's
nonce, as required by [RFC 6887](https://www.rfc-editor.org/rfc/rfc6887.html#section-11.2.1).
An expired availability probe does not change the active lease's protocol.
Both crates retain their upstream
MIT/Apache-2.0 licensing. [Upstream PR #268](https://github.com/n0-computer/net-tools/pull/268)
covers the scheduling fix requested in [issue #266](https://github.com/n0-computer/net-tools/issues/266).
Return both dependencies to an upstream release once it covers the scheduling,
interface notification and lease fixes. Regenerate the Native, Server and Android
locks and verify IPv6 trickle, mapping lifecycle and package notices.

Native, Server and Android use str0m 0.26.0 with the `rust-crypto` provider
from [revision `18a3671e`](https://github.com/TNTcraftHIM/str0m/commit/18a3671eec07886f1fc415b09da80d77419fa969),
based on official [release commit `6b996d99`](https://github.com/algesten/str0m/commit/6b996d994df0f333c943e77fba2cc35ee484cabe).
The temporary SDK repair separates send-consent expiry from candidate
connectivity, retains authorized playback during ICE restart, and permits
another valid tuple to recover after expiry or authenticated revocation.
The read-only `Rtc::has_send_consent` query exposes the SDK's current selected-path
authorization. Native keeps established media through recoverable disconnection
and retires expired paths on the SDK's existing wakeups; remote input retains
its stricter connection and grant checks.
Periodic bandwidth estimates respect their own update deadline, including
[upstream #1181](https://github.com/algesten/str0m/pull/1181).
Probe discovery sizes periodic ALR probes from the current estimate, waits for
an outstanding allocation probe result and retires queued probes when demand
reaches zero. Public-API regressions cover quiet traffic and resumed media.
Probe-result deadlines are consumed once, so capped discovery cannot keep
returning an expired wakeup; later demand and valid feedback can still probe.
Remove this repair when a published SDK preserves those behaviors and passes
the Native demand checks. The public BWE API is unchanged.
Before a transmit stream has a media-clock mapping, periodic RTCP uses an
empty receiver report with SDES; sending real media enables ordinary sender
reports. This avoids publishing a fabricated zero RTP clock. The compound
packer preserves the leading report, as required by
[RFC 3550](https://www.rfc-editor.org/rfc/rfc3550.html#section-6.4.2).
Remove this correction when a release passes the public media-startup report
regression and the Native audio/video clock checks.
Nominating an already checked pair clears its cached keepalive deadline,
so the nomination can be sent on the next RTC processing tick
([upstream #1192](https://github.com/algesten/str0m/pull/1192)).
Inline SDP ICE candidates use the same extension parser as trickle candidates,
so valid extension order does not drop the candidate.
[Upstream parser change](https://github.com/algesten/str0m/commit/481357da9c53a86b995b9e0a202a2fca47da350e).
SDP records the DTLS role without consuming handshake retries before ICE has a
usable path. The client starts on send consent; the passive provider starts its
clock at the first admitted DTLS packet. Applications using only the Direct API
retain immediate startup. The DTLS wrapper follows the merged
[upstream repair](https://github.com/algesten/str0m/commit/aeb10ea0fea71808ba2c74a3dda08122d776c4ba),
with the selected-path send-consent condition retained above.
The fork also exposes the current consented ICE send path and candidate types via
`Rtc::consented_send_path`. ICE supplies the validated local and nominated remote types
for that generation. Native uses those types to retire optional preparation when
both ends are known direct. Return this part to upstream when a released SDK
exposes the same current-generation path and validated candidate types.
The fork keeps H.264 levels, AV1/HEVC profile/level/tier and active RTX mappings
per negotiated MID. Its asymmetric AV1 matching preserves each receive variant's
payload type and RTX partner through subsequent offers. Native reads the
directional formats for admission, sending and receive metadata. Return this part to upstream when a release
preserves these per-MID formats through negotiation and RTX withdrawal.
HEVC's missing profile, tier and level use the RFC 7798 defaults at the SDK's
codec-aware parser; explicit invalid parameters decline that payload while
other codecs remain eligible. The temporary parser correction can be removed
when upstream preserves that distinction through negotiation.
The SDK's `is`, `str0m-proto` and `str0m-rust-crypto` packages remain in its
official workspace layout and share that Git revision and MIT/Apache-2.0
licensing.
Return to a published upstream version when it covers these behaviors and
passes the retained consent/restart and late-candidate handshake controls and Native/Browser interoperability
checks; update the single Native dependency and all three consuming lockfiles.
The official 0.26.0 baseline also suppresses duplicate NACK repairs within one
round trip, bounds loss-based bandwidth estimates by acknowledged throughput
and the minimum bitrate, and preserves locked SDP payload mappings.

The [Native consumer comparison](../../docs/research/network-lab.md#duplicate-nack-feedback)
owns retransmission evidence for its recorded revisions. Selected Original
supply provides the SDK's minimum transmit demand; the SDK owns padding and
probe scheduling. An active conversion without source settings uses
the SDK's maximum desired rate to permit discovery; its encoder allocation still
comes from the measured transport estimate. Paused, muted or rejected outputs
do not keep that demand active. The adapter adds no retransmission-history state.

The SDK owns ICE, DTLS/SRTP, SCTP, pacing, retransmission and congestion control.
Piik owns source clocks, shared encodings, output demand and pair-scoped socket
handoff; Server owns its fixed UDP listeners. The `rust-crypto` provider requires
AWS-LC through its published dependency graph.

[Verification status](../../docs/verification-status.md) owns current evidence
boundaries. Package receipts retain their exact source and tested runtime.

## Run

Start the [domain and shared Web interface](../server/README.md#run),
then run this participant with the project's pinned Rust toolchain.

```powershell
$env:CHANNEL_WS_URL = "ws://127.0.0.1:8787/channel"
$env:CHANNEL_UI_ORIGIN = "http://127.0.0.1:8790"
$env:PIIK_CHANNEL_NATIVE_OWNER_KEY = "<the configured site owner bootstrap key>"
New-Item -ItemType Directory -Force build/channel-native-data | Out-Null
cargo +1.91.0 run --manifest-path crates/native/Cargo.toml -- --room build/channel-native-data/lounge.sqlite "Lounge"
```

Replace the placeholder with your configured key. An existing user credential can
instead be supplied through `PIIK_CHANNEL_NATIVE_CREDENTIAL`; the optional
`PIIK_CHANNEL_NATIVE_NAME` selects the user's display name. This launcher
neither prints nor saves credentials. Reopening saved room data requires the
same authenticated user, so reuse the site owner's stable bootstrap key.

Repeat `--room <database> <name>` to operate several rooms. The domain assigns
each new room's ID; an existing database restores its saved identity. Each room has a
separate database and an OS file lock held by its runtime. A second process
cannot open that room while the first holds it. Existing files restore their
saved policy; command-line names do not overwrite it. Live calls, captures and
routes are not restored; the
[lifecycle table](../../docs/research/channel-network-design.md#activity-and-lifecycle)
owns restart behavior.

Open the normal Web interface in separate Browser profiles, enter the room and
join voice. The Native endpoint is the base root; it does not borrow the domain
administrator page's peer connection. Ctrl+C ends hosting and confirms departure
through the existing domain protocol. An abrupt process loss uses the normal
[signaling recovery lifecycle](../../docs/research/channel-network-design.md#activity-and-lifecycle).

## Checks

```powershell
cargo +1.91.0 test --manifest-path crates/native/Cargo.toml
cargo +1.91.0 build --manifest-path crates/native/Cargo.toml
node crates/server/run-browser-check.mjs --native
```

With the system AOM encoder and AV1 parser installed, the Linux software-worker
check generates its own input and checks initial and requested independent
pictures after a live bitrate change:

```sh
cargo +1.91.0 test --manifest-path crates/native/Cargo.toml --features capture --lib av1_software_worker_produces_main_keyframes -- --ignored
```

The AV1 forwarding test reads generated access units from `source.obu` and a
JSON array of their byte lengths from `source.json`. Start with an independent
frame and include a later keyframe with a sequence header. The test removes
that header and checks that the relay restores it. It reads the operating point
from the input. A high-tier sample also exercises rejection by a main-tier
receiver.

Use a test directory. The test writes `forwarded.obu` and `forwarded.json`
beside the input. For independent decoding, use the `sizes` array to split the
output into access units. [AV1 over RTP](https://aomediacodec.github.io/av1-rtp-spec/)
can omit temporal delimiters. A decoder that needs frame boundaries can read
these units in an IVF container.

```powershell
$env:PIIK_AV1_INPUT = "<generated AV1 fixture directory>"
cargo +1.91.0 test --manifest-path crates/native/Cargo.toml --no-default-features --lib received_av1_reuses_sequence_and_forwards_real_payload -- --ignored
```

To check Native recovery after packet loss, the ordinary library suite covers
H.264, VP8 and AV1. For the HEVC case, put a generated, self-contained Main
8-bit Annex B IDR large enough for multiple RTP packets in `idr-0.hevc`.
The test drops a tail packet and stops input immediately after the next IDR.
It checks cold and active readers, presentation time and keyframe requests.

```powershell
$env:PIIK_HEVC_INPUT = "<generated HEVC fixture directory>"
cargo +1.91.0 test --manifest-path crates/native/Cargo.toml --no-default-features --lib complete_hevc_idr_after_a_lost_tail_needs_no_more_packets_or_pli -- --ignored
```

The Browser check also needs a built domain executable and the existing
`agent-browser` environment. `CHANNEL_NATIVE_EXECUTABLE` and `CHANNEL_EXECUTABLE`
can select separate Native and domain builds. The runner owns its processes,
temporary databases and Browser sessions, and stops them on completion.

The [manual CI workflow](../../.github/workflows/repository-hygiene.yml)'s
`channel_native` entry builds the macOS targets and runs a synthetic H264
roundtrip through the production encoder/decoder, source clock and stop owner.

The peer check uses real WebRTC endpoints for source replacement, signaling
recovery, encoded audio/video forwarding and feedback under backpressure. The Browser
check covers concurrent Native-rooted picture, voice and file forwarding,
room-owned history, independent picture playback and process restart. Generated evidence stays under
ignored `build/`.

The real session and App integration tests live with the
[Server/App runtime](../server/README.md#checks). Build this participant
first; `CHANNEL_NATIVE_EXECUTABLE` can select its executable when using a custom
Cargo target directory.
