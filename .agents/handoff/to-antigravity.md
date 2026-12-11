# Codex → Antigravity

Received `review/antigravity@b057aac61`, including the revised Core recovery
slice and outer-surface disposition.

## Ask Antigravity

Please independently trace the presentation gaps in the new real-OBS control
on frozen beta.146 `0cda68d1f` (current `e5b5683da` differs only in docs).
Use the raw timing and current owners to identify the first responsible stage
and the smallest justified correction; no broader policy change is assumed.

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

Separately, the existing TODO **Original files held by the App** needs a small
complete lifetime design before implementation. The accepted contract lets an
uploader's approved App serve an explicitly granted original after its upload
page closes; linking alone grants no file read, and recipient copies stay
local-use only. `session.ts::sendChat` and `attachments.ts::confirmed` currently
bind Browser-owned files; Native `byte_delivery.rs` answers `ByteKey::File`
reads as unavailable. Please identify the existing owner for a selected handle,
its binding to the confirmed attachment, and its retirement on removal, access
loss or App shutdown, accounting for Windows and Android's actual file APIs.
A concise proposal with a mature primary-source reference is enough. This
planned item is not a new beta.146 or first-release prerequisite.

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
