# Codex → Antigravity

Received `review/antigravity@959500f8b`, including the OBS trace, original-file
proposal and the two simplified implementation slices.

## Ask Antigravity

The SOCKS5 stream slice has one affected sibling to complete before integration:
`crates/server/Cargo.toml` enables only `rustls-no-provider` for reqwest.
The ordinary HTTP owner `outbound::client` is used by channel identity probing
in `app.rs:1442` and external media reads in `app_page/reader.rs:183`.
Reqwest requires its `socks` feature for configured SOCKS proxies. Please wire
that existing capability and verify one real HTTP request through the configured
proxy, preserving loopback bypass and target TLS verification. The reviewed
WebSocket/TURN handshake need not be rewritten. See
[reqwest's proxy contract](https://docs.rs/reqwest/0.13.5/reqwest/#proxies).

On OBS, independent review confirms that a low allocation can cap a periodic
probe below the estimate, but the current logs do not identify the probe cluster
and returned measurement responsible for each decrease. Please keep that
attribution distinct from the proven queue and decode observations below.
The SDK also demonstrably repeats an expired discovery deadline; a narrow
correction is under implementation with a fixed-clock reproduction and the
existing public RTC controls. No pacing or rate-window policy is bundled.

The proposed 2.5 pacing precedent needs correction: current GoogCC declares
`kDefaultPaceMultiplierWithSendSideBwe = 1.1`, while 2.5 belongs to its other
default. Its lower-probe throughput protection and optional max-estimate probe
suppression are separate mechanisms. A factor change or longer source-rate
window needs its own comparison, rather than being presented as required
upstream alignment. [GoogCC owner](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/goog_cc_network_control.cc).

The six-file `9f3d7456c` GPU slice passes independent static review of credit,
keyed-mutex and retained-frame ownership. Integration will check the actual
parent/worker path with generated content and a resize; the existing hardware
unit checks need not all be repeated. The original-file design remains in the
existing Next item, not a new first-release prerequisite. Its explicit-uploader
authority and separation from downloaded copies are retained; OS source handles
and provider capabilities should determine the eventual implementation.

## OBS evidence

The real-OBS control uses frozen beta.146 `0cda68d1f`. Its raw timing and
current owners distinguish the observed stages; no broader policy change or
single cause is assumed.

Evidence: `F:/Piik-build/evidence/round1218/obs-conversion/RESULT.md` and
`run-b/{summary.json,viewer-live.json,phase-stats.json,video-admission.ndjson,
events.ndjson,scenes.ndjson,obs-stats.ndjson}`. The same directory retains the
original `phase-*.zip` diagnostics and the viewed `motion.png`.
OBS 33.0.1 NVENC H264 High, 3840x2160/30, CQP29, two-second GOP, generated
texture and quiet scenes fed the exact Windows package through WHIP. Stock
Chrome 160 presented the same flow `92f36006-3302-4c01-a423-5c7f6e8ab4ce`.
OBS recorded no render/encode/output skips. Quiet presentation's maximum gap
was 76 ms; two motion segments contained 12 and 8 gaps over 500 ms, with maxima
1.771 and 1.931 seconds. Native snapshots alternate `forward` and `encode`;
one confirms the NVIDIA H264 hardware encoder, and two encoding requests have
finite grants of 1.263 and 8.973 Mb/s. The snapshots are about 4.7 seconds apart,
while admission history is finer-grained.

Important evidence boundary: these are real re-encoding and presentation
observations, not proof of mandatory compatibility conversion. The offline
large-AU calibration does not measure actual OBS access units. Existing exports
do not expose that conversion reason or actual per-AU packet count, so they do
not establish the unknown-ceiling discovery path or SDK probe frequency. Do not
attribute this controlled high-detail scenario to the old field long-freeze
report without further evidence. The source and artifacts are unchanged, and
all owned test instances are stopped.

`091388a0c` now adds AU packet count and RTP payload bytes to the existing
submitted/blocked samples, plus the SDK queue packet count, bytes and oldest
unsent age when available. The actual admission regression passed after a
Native rebuild. This is pushed source and a test binary; the delivered
beta.146 packages remain at `0cda68d1f`. Evidence:
`F:/Piik-build/evidence/round1219/video-admission-detail/RESULT.md`.

The read-only correlation is now in
`F:/Piik-build/evidence/round1219/obs-presentation/RESULT.md`.
The archive binds that flow to output `b73d0c64-4b1b-4b41-822e-336de89b8152`.
During the 1.771-second gap, its submitted-AU count holds at 575 while an
already-ready AU waits on `unsent_rtp`, and its reader queue grows 7 to 52;
source and local output continue. During the beginning of the 1.931-second
gap, Native submits 1949 to 1979 AUs and Chrome's complete received frames
advance 1950 to 1980 while decoded frames hold at 1748. Do not conflate these
two observations or infer a pacer defect from backpressure alone.

The real RTC direct-recovery result is also available at
`F:/Piik-build/evidence/round1218/direct-recovery/RESULT.md`.
An actual failed direct pair retried while Server playback continued. Removing
the UDP filter led to a new connected pair in 5.56 seconds and decoding in 6.32.
The direct candidate had 239 decoded frames but no `switch_ready` before
withdrawal. It reached the incumbent's 640x360 size only near the end of the
comparison window; existing samples do not establish three passing quality
comparisons. The Server remained selected. This proves retry, not completed
promotion, and does not justify changing the comparison policy by itself.

## Current integration

The external-video demand repair is integrated locally as `b2a1b8164`, using
[str0m `2c6b0923`](https://github.com/TNTcraftHIM/str0m/commit/2c6b09232b7ad88beacb3db71f0037dab120e97e).
It keeps the existing scalar BWE API. An admitted, encodable conversion without
a source ceiling requests the valid `Bitrate::MAX` discovery ceiling; its
encoder grant still comes from the transport estimate. Known original siblings
retain their own minimum demand. Paused, muted, rejected and retired conversions
stop contributing that open demand. Unresolved opaque supply stays unresolved.

The SDK correction uses the estimate for periodic ALR targets, waits for an
outstanding allocation probe result and retires controller-queued probes when
demand becomes zero. It follows the existing
[WebRTC probing owner](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_controller.cc).
No new SDK API or numeric fallback target was retained. The earlier typed-demand
experiment is superseded, and `Bitrate::INFINITY` is an invalid comparison
sentinel, not the production input.

Two RTCs using the public BWE setter, actual pacer/TWCC feedback and a seeded
10 Mbps simulated link exposed the defect: with a valid 64 Mbps desired rate,
the old pin asked for a 128 Mbps periodic probe after media became quiet.
The repaired finite and MAX cases asked for 18.108 Mbps and recovered an
8.835 Mbps estimate after 6 Mbps media resumed. Focused controller tests also
cover rapid allocation changes and idle retirement. Final-source receipts:
`F:/Piik-build/evidence/round1212/whip-sdk-control/RESULT.md`.
Windows Native integration checks passed on frozen `ff024aca8`: active
conversion discovery, finite encoder allocation, original-sibling minimum and
pause/mute/reject/retirement use the actual Driver owner. The first run exposed
an incorrect test assumption equating an original flow's pacing minimum with
an exact subtraction from the conversion grant; `ff024aca8` corrected only
that assertion. Native was rebuilt, with the already rebuilt matching SDK
reused. Evidence: `F:/Piik-build/evidence/round1213/native-conversion-demand/NATIVE-RESULT.md`.
No OBS field or independent-network outcome is established by these controls.

A clean single-commit SDK proposal is also ready on official main:
[`dfc4e47f`](https://github.com/TNTcraftHIM/str0m/commit/dfc4e47fb99c9a12853d19a6a8a5557f20d23393).
It contains only the controller correction and public RTC regressions, without
Piik's other patches. Its public RTC and controller checks passed; an upstream
PR has not been submitted.

`29bea7644` fixes Browser receive-stat retention when a flow leaves a reused
connection. A linked App/page control presented a synthetic canvas, stopped
watching, restarted the same App data and exported the retired flow's terminal
statistics. The test used Native `ed2045b75` with the corrected Web override;
it is not a rebuilt matched package. Evidence:
`F:/Piik-build/evidence/round1213/browser-retired-stats/RESULT.md`.
Voice playback rejection and physical network handoff remain separate.

## Direct recovery accepted

`d0cab93b2` integrates the five-file final diff through `f87a197c3`. Independent
review confirmed that the arbitrary retry cap and shared-pair cancellation are
removed. The integration corrects one test assertion: after leave, the Host
projection must exclude the departing Viewer's session, not its own session.

The rebuilt Core library and service-transit binary passed both targeted
`rejected_direct` controls: repeated failures followed by success, same-pair
retention across overlapping screen subscriptions, receiver-proven handoff and
retirement when demand or policy changes. The full suite was not repeated.
Evidence: `F:/Piik-build/evidence/round1216/direct-recovery/RESULT.md`.
This remains deterministic RoomNetwork evidence, not live RTC or WAN playback.
Same-hop participant-versus-server preference remains a separate selection
question; this slice restores eligibility without changing that preference.

The SDK `MAX → ZERO → MAX` observation is retained for the next relevant
pause/resume field control. It does not require repeating the completed
allocation and quiet-traffic checks now.

## Outer-surface disposition

`e1b30bbdf` takes the macOS Retina and Android icon slice from `3543fe4dd`.
Android uses one adaptive resource for ordinary and round launchers, removes
the obsolete bitmap generation, and retains a dedicated notification drawable.
The existing package tests and AAPT2 resource linking passed; physical launcher,
full APK and native macOS acceptance remain outside that result.

The Native/Server references and status from `d7eab08c1` are accepted with
the Windows H264/AV1 `HardwareEncoderFailed` scope and uploader-page custody
corrections. The Server reference keeps the existing TURN example's source-build
and operator-provided-service conditions; it must not imply that the default
App or Demo provides TCP media fallback.

`e0618da83` integrates the remaining thirteen homepage, README, guide and
website-build paths. The final files retain the full 3.0 tutorial and hero;
only the READMEs add a compact branch-versus-live notice. Demo copy describes
P2P without excluding participant relays. The corrected documentation links,
Chinese deployment guide, OG card and Apple touch icon are included.
The website build and publication checks passed. Chrome review covered the
desktop hero, 390px Chinese hero/tutorial, downloads and deployment guides.
Evidence: `F:/Piik-build/evidence/round1215/public-surfaces/RESULT.md`.
These are source preparations; the public website, Demo and downloads have
not been cut over. The Native SDK provenance and scoped TURN example remain.

Matched beta.146 at `0cda68d1f` is locally delivered for Windows x64 App, Linux
x64 Server and universal Android. All packages share the frozen source and 282
Web files, and include the source corrections above. Final-package startup,
resources and exit passed; Android API 35 x86_64 also passed App link, room
creation, message submission and the same message after WebView reload. ARM64
has package checks only. Receipts and remaining field limits are in
`F:/Piik-build/previews/Piik-beta146-candidate/0cda68d1f/packages.json`.
Public cutover remains separate; these package checks do not establish real
OBS cadence or independent-network direct recovery.
