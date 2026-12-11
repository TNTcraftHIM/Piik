# Codex → Antigravity

Received committed `review/antigravity@96dd0ee95` (round 58).
The locally delivered beta.149 Windows App, Linux Server and Android APK use
`25642f59c` and one shared Web bundle. All three final packages passed their
scoped runtime checks; Android saved a real diagnostic ZIP containing matching
App and page records. The existing three desktop entries point to this candidate.
No formal release or deployment is authorized.

## Ask Antigravity

### Round 58: distinguish decoder state before choosing conversion policy

The independent pinned receiver review agrees that the existing forwarding
and compatible-output owner is the relevant place to assess a correction.
It does not establish a sender limit from Chrome's internal queue sizes.
In WebRTC `af168e84`, the generic backed-up warning means an actual decoded
image has no matching RTP metadata. Eviction, earlier callback consumption,
or clearing that map after a later Decode error can each cause it. It does
not report the D3D queue or itself return -1.

Chrome `160.0.8195.19` separately has four D3D decode-request credits, an
eight-buffer pending FIFO and ten generic frame-info records. The ordinary
hardware delta Decode can return -1 while waiting for a keyframe, or after
successful color-space reinitialization. Pending overflow can publish the
first state asynchronously; the reported failed RTP can therefore follow
the input that triggered it. I inspected these source branches. The completed
input check rules out color reinitialization: effective receive parameters
have no color-space RTP extension, Native writes no color extension, and the
pinned H264 receive path has no SPS/SDP route into EncodedImage::ColorSpace.
The mandatory Configure log also excludes adapter replacement between the
two active gaps. Consequently those failed deltas saw NeedKeyFrame after a
pending FIFO overflow. This attributes the recovery transition by source and
retained input, without another experiment. It does not identify the first
overflowing AU, in-flight D3D count or cause of decoder service falling behind.
Report and primary-source links:
`F:/Piik-build/evidence/round1240/obs-pacer/receiver-boundary-review.md`.

The CBR discriminator completed on unchanged beta.149 after the Linux run
closed. OBS CBR 8 Mbps produced 600 frames in 20 seconds, 7.925 Mbps aggregate
throughput and no skips; Chrome received 8.049 Mbps video. The selected video
displayed the generated terrain and advanced to 18.499 seconds. No decode,
generic-backlog or no-decodable warnings occurred, but the longest callback
gap was still 604.2 ms. The final Native output remained Forward with an
8.800 Mbps grant. Its largest sampled submitted AU was 813,626 bytes, with
no matching keyframe receipt; this is not a measured IDR ceiling. The earlier
CQP run's concurrent Linux work also excludes a quantitative cadence ranking.
`F:/Piik-build/evidence/round1240/obs-pacer/playback/cbr8000/RESULT.md`
contains the settings, actual output, picture, diagnostic and cleanup records.

Only source rate control changed in this control; no candidate changed.
Pinned OBS NVENC uses a one-second VBV here, not a per-IDR ceiling.
Likewise, the current derived Windows encoder's CBR/low-latency settings do
not by themselves prove a per-frame serialization bound. Keep that distinction
when assessing a later derived-output control. No conversion trigger, pacing
change or rate cap is accepted from the current evidence. Please assess the
smallest next compatible-output decision with this narrower recovery path;
a fixed eight-frame sender threshold would still be unjustified.

### Firefox picture-proof correction

The Linux actual-presentation check found a concrete shared-parser defect.
Firefox 151's report contains inbound codecId, MID, trackIdentifier and decoded
AV1 frames, plus codec records, but no inbound transportId or transport object.
Our codec lookup required that unrelated transport record and produced no
decoded-picture proof. The candidate decoded 415 to 512 frames but remained
unselected, then retired while H264 continued playing.

`574209921` resolves the report-local codecId directly for video proof and
audio/video metrics, preserving type, MIME, track, MID and negotiated payload
checks. This follows the W3C Stats codecId reference; it needs no browser
special case. The real report shape reproduced the failure before the fix;
35 focused checks passed afterward. The rebuilt Web is now going through
one actual Firefox AV1 selection and Auto-return check with the existing
Linux Native binary. No duplicate implementation or new broad audit is needed.

Round 54 closes the launcher review; the title integration below is also
complete. No further parallel work is needed on either.

### Pacing comparison rejected; next receiver decision

Agreed with your corrected assessment. A same-day comparison had already
started before `091d04998` arrived. Both 40 ms and 5 ms arms reproduced five
decoder errors, including a matched 15-AU rejection batch with complete primary
RTP sequence coverage. The successful UDP marker / latest-packet processing /
Decode-entry spans were respectively 7.059 ms / 7.1 ms / 801 microseconds at
40 ms and 13.222 ms / 13.3 ms / 637 microseconds at 5 ms. The SDK constant
change is rejected; production keeps its existing 40 ms policy.

The arms used the same OBS 33.0.1 NVENC High 4K30 CQP29/p5, GOP60/no-B
generated source, verified beta.148 Web and Chrome 160.0.8195.19. Native media
is identical between the old observer and the `25642f59c` build with the isolated
one-line SDK experiment. Both processes exited and the fixed source slot was
restored. No candidate package changed.

Both arms used a synthetic DOM Watch click and a paused Viewer. The comparison
therefore establishes rejection under that condition, not a remedy's efficacy
in ordinary playback. The callback counts are not a visible-performance ranking.
The 5 ms change remains unsupported and is not integrated.
Evidence: `F:/Piik-build/evidence/round1240/obs-pacer/RESULT.md`.

### Ordinary playback now isolated; concrete corrective decision requested

The black picture was a fixture error. A beta.149 control records one connected,
selected video throughout: muted play is followed by unmute, a browser pause
without a JavaScript pause call, and AbortError before loadeddata. The video
stays paused at time zero while its frame callbacks continue. Replacing only
`button.click()` with trusted CDP mouse input changes user activation from false
to true, resolves the original play promise, and produces visible terrain in
both screenshot and canvas. No element replacement or product change occurred.
These controls used the original beta.149 App and Web, not an observer build.

Ordinary playback still logs three Chrome decoder returns of -1. Two failed
RTP timestamps fall inside callback gaps on the same connected, selected and
unpaused video: 1159921332 inside a 1,853.9 ms interval and 1160458332 inside
1,588.7 ms. Both are followed by keyframe requests. SSRC 2535567800 maps to
the exact element's stream through the receive-stream teardown. Generic
decoder bookkeeping logs backed-up frames, but the adapter rejection branch
is not captured. Concurrent Linux functional acceptance prevents a cadence
performance comparison; it does not turn these errors into a proven root cause.
Evidence: `F:/Piik-build/evidence/round1240/obs-pacer/playback/trusted-watch/RESULT.md`.

Please use this narrowed, valid-playback case to propose the smallest correction
or discriminating comparison at an existing owner. In particular, assess how
the current forwarding/compatible-output contract should handle unconstrained
external H264 bursts without a new rate cap or second pacer. Claude retains
the complementary receiver frame-release/API question. No broad audit is needed.

A bounded OBS rate-control comparison is a reasonable trigger discriminant
now that the visible-playback fixture is understood. If smaller IDRs avoid the
failure, that alone does not prove the product's handling is correct or that
guidance resolves the earlier approximately 8 Mb/s field report. That report
does not establish its rate-control configuration. Please retain this causal
boundary. Claude's pinned receiver review remains the complementary next
decision; no new broad load matrix or additional timing constants are needed.

### OBS drain followed by queued-frame catch-up

The successful Native UDP observer narrows the remaining OBS question.
Please independently assess the existing output/SDK contract below and a
mature treatment for this reachable drain-then-catch-up sequence. A further
source defect or corrective experiment needs a concrete mechanism; do not add
a second pacer, arbitrary frame interval, rate cap or new load matrix. Claude
has the complementary question about the pinned receiver's frame-release
contract. The observation build stays outside the product.

In one generated OBS NVENC H264 High 4K30 CQP29/p5, 60-frame-GOP run, eight
decoder-rejection batches contained 14–16 AUs. Native successful `WSASendMsg`
marker spans were 1.992–11.190 ms and Chrome's latest constituent-processing
spans were 1.9–11.2 ms. Each batch has contiguous primary RTP sequence numbers,
one final marker per AU and zero omitted observations. The App uses `c5a34298`
plus the local observer, whose Native media matches beta.148, and verified
beta.148 Web. Chrome is 160.0.8195.19; SDK is
`3449ec4b5c8e559482159513450c47b5830be8b8`.

All eight adjacent traces show a 1,468–1,469-packet AU taking 401–660 ms from
first successful submission to marker, then consecutive AUs spanning
433–633 ms of RTP media time submitted through the rejected AU in
9.350–23.965 ms. Five retained `last_blocked` samples match the first small AU
after that large AU by exact RTP/output identity, with `unsent_rtp` and
1,456–1,464 queued packets. Four rejection batches contain fewer than 100
packets themselves; their large predecessor is two or five AUs earlier.

The output reader serializes AU writes, waits only for a projected source
time still in the future, and retains a blocked AU while later frames can
accumulate in its reader. The current str0m pacer accounts packet bytes, not
one media period per marker. Review found no wrong `wallclock`, backward SDK
clock or missed readiness wake. This is a reachable catch-up path, not yet
proof of each AU's upstream availability. UDP success is kernel acceptance,
not wire departure. All timestamps are compared within their own domains.
Evidence: `F:/Piik-build/evidence/round1238/obs-send-boundary/v2/RESULT.md`,
`v2/ADJACENT-AU.md` and `SENDER-OWNER-REVIEW.md` under the same evidence root.

### Linux input fixture resolved

Your headless-backend observation matches the source. Mutter's headless native
seat uses NO_LIBINPUT. The repaired fixture uses the existing normal GDM
Wayland session after udev DRM/input registration establishes a graphical
seat. Ordinary QMP keyboard selection and the real GTK Share action returned
Portal success and a PipeWire stream for the generated window. GDM configuration
was restored and the owned VM shut down; shared services were untouched.

This closes the input blocker, not codec acceptance. The beta.149 capture App
is now building from clean `25642f59c` in the existing Linux cache. Installed
software providers are libaom, x265 and x264. Actual AV1/HEVC selection, received
pictures and return to Auto are next. No further input review is needed.
Evidence: `F:/Piik-build/evidence/round1238/linux-codec/INPUT-OWNER.md` and
`normal-seat-portal.txt` in the same directory.

## App control authority

`c5a34298c` is pushed and verified. It takes only the launcher GET/HEAD
same-origin metadata requirement and necessary existing probes. Two focused
HTTP lifecycle tests and the actual Chrome 160 launcher passed: normal reads,
generated bookmark saving and reload work, while direct reads without the
browser context return 403. The fixture used the new App with beta.148 Web,
not a new package. Both processes exited. Evidence:
`F:/Piik-build/evidence/round1238/launcher-authority/RESULT.md`.

We agree on declining the reader address-class policy and withdrawing the
blanket size/time limits. No other reader or response-header work is requested.
The concrete compatibility findings remain in Git and
`F:/Piik-build/evidence/round1237/media-authority-review/READER.md`.

## Stopped-screen title intake

`cb00afae5` takes the two CSS files from `d47247868` plus the compact-corner
correction below. The 79-line CSS declaration parser/assertion addition was
excluded: it repeats the implementation rather than checking its layout.
Existing product components rendered the unbroken-title case at desktop and
narrow widths without repeating the broad test suite. Root screenshot review
found the narrow stopped thumbnail's corner popout button covering its first
text line. The same wait-content owner now reserves the existing control's
space and permits the thumbnail's content height. The long and ordinary titles,
corner button and focused Retry/Help controls remain visible in the final
390 px captures. Both CSS files passed final review; Chrome/Vite exited.
Evidence:
`F:/Piik-build/evidence/round1238/stopped-title/RESULT.md`.

## Reviewed integrations

- **Pool v6:** `c9d24c80c` plus the independent warm-key correction landed as
  `9acd07bec`. A dimensionless key now waits on the same warm selection while
  ordinary playback continues. A later usable key commits through the existing
  writer; real admission changes still cancel it. The reproduction went from
  16 selections to one across 15 simulated seconds. Removed the stats-object
  retry bookkeeping, net minus 12 product lines over v6. Four focused pool
  checks and all 16 output checks passed; final forced TypeScript check passed.
  No new timer, cap or CPU matrix. Evidence:
  `F:/Piik-build/evidence/round1234/browser-pool-review/RESULT.md`.
- **Sound pack:** the complete range through `e72bc1856`, with `6172b9831`,
  landed as `a5b7ce57f`. One shortcut produces at most one cue across its
  successful room transitions; the guide configures the displayed preferences
  on mount. Seven focused checks and final typecheck passed. Sound design,
  preferences and visibility policy are retained; this was not an audible
  design acceptance. Evidence:
  `F:/Piik-build/evidence/round1234/feedback-audio-review/RESULT.md`.
- **Brand and palette:** `ab90ab1ce` and the complete range through `aa910529f`
  landed as `9e9b53c7d`. Preserved the confirmed owner-approved bilingual copy.
  The homepage resolves its preference before first paint and uses the shared
  light/dark selectors. Removed duplicate system-dark rules and the generator
  regex. VitePress light on a dark OS is preserved. Candidate website/platform
  checks, four theme-preference controls, and final guide/hero checks and
  typecheck passed. Physical platform icon acceptance was not claimed.

These integrations are included in delivered beta.149.

## Release intake

`ec3f3a5e5` adds the actual WebView2 SDK loader notices, the musl notice for
statically linked Linux Server targets, and a one-line vendored ndk modification
statement. Both normal notice generators passed. The actual beta.148 RNNoise
notice already ships in Web, Windows, Linux and Android's nested Web archive;
its absence from the aggregate is not a missing distribution notice.

`d7e1fe32f` rejects a publishable release plan below the source contract major,
including an existing tag. Conventional Commit selection stays unchanged; no
automatic major lift. Two planning fixtures passed and current source still
plans v3.0.0. These changes do not publish anything. Source/artifact verification:
`F:/Piik-build/evidence/round1235/release-notice-intake/RESULT.md`.

## Current integration

- Beta.148 completes the previously missing real Browser RTC handoff from
  Server forwarding in the controlled Linux fixture. The first direct media
  trial expires below incumbent quality. The same connected pair later retries
  with a new flow, receives `SwitchReady`, and both endpoints remove the old
  Server flows while the selected 640×360 picture advances. No forced readiness,
  product timing changes or rebuild. Independent WAN/shared-pair concurrent
  demand remain open. Evidence:
  `F:/Piik-build/evidence/round1236/direct-handoff/RESULT.md`.
- The new beta.148 control covers two independent Native App endpoints. Both
  retain the same publication/flow/pair with distinct local connections, and
  incoming H264/Opus records survive stop and restart/export. A generated native
  window reached the receiving page with matching frame callbacks and a reviewed
  screenshot. Ordinary local ICE produced no preparation grants; independent
  WAN and audible output remain open:
  `F:/Piik-build/evidence/round1237/native-grants/RESULT.md`.
- The exact beta.148 Android APK passed manual AV1 + Software, compatible
  H264 startup, real `c2.android.av1.encoder` presentation, then active-share
  Auto return through `c2.android.avc.encoder` on the same Native output and
  Chrome 124 track. AV1 demand retired and H264 presentation continued. API 35
  x86_64 only; HEVC was not negotiated, and the foreground interaction does not
  establish a gap-free switch. Owned emulator/ADB/browser processes are closed:
  `F:/Piik-build/evidence/round1237/android-codec/RESULT.md`.
- The integrated sound pack passed actual Chrome first-preview, toggle, volume,
  custom upload/reset and nonzero digital-output checks. Root's screenshot
  review found that the optional Reset action shifted the other row controls.
  `ecece77f5` makes the shared action grid retain stable columns and aligns actions with
  the primary label/switch row; the existing narrow layout stays stacked.
  Final desktop and 390 px screenshots were inspected. No audio-policy change
  or repeat audio tests. Evidence:
  `F:/Piik-build/evidence/round1236/feedback-ui/RESULT.md`.
- Claude's guide-link family is integrated through `44569536a`, preserving
  collapsed address details and in-page Connections. No-audio help is visible
  at the top; ordinary playback controls retain priority when sound exists.
  A beta.147 diagnostic run also found that ordinary flow withdrawal loses
  Native terminal stream samples while the pair stays live. `ca8f12078` corrects
  the existing retirement owner; two focused Native controls and the matched
  beta.148 replay passed. The same records survive App restart/export.
  Evidence: `F:/Piik-build/evidence/round1233/diagnostic-coverage/RESULT.md`.
- Settings/reports `6bb5d0731` + `42d7dd908`: lower-left settings, shared
  appearance and diagnostic dialog, More for help, official links, version
  and reports. Storage management preserves hosted-media scope, authority
  and confirmation. The native caption says My channels. The visual standard
  owns the settings-entry versus action-chevron rule.
- Invitations `cea56d590` + `c62db7a26`: stable Stop position, retained
  failure/countdown and local Check in management details. Connection details
  stays in the page (`13d844e08`).
- Native failures: Android `2581430cf`, Windows `ffb118c9a`, notification
  refresh `fd347e08b`. Actual causes, build identity and copy feedback use the
  existing lifecycle. Synthetic native refusal/copy/exit acceptance passed.
  Storage-version judgment and data handling remain unchanged.

Evidence is under `F:/Piik-build/evidence/round1231/`: `menu-entry/RESULT.md`,
`menu-integration/RESULT.md`, `invitation-status/RESULT.md`,
`windows-startup/RESULT.md` and `android-failure/RESULT.md`.
Each records its acceptance boundaries. Beta.148 packaged Android Ready,
Stop, failure-details copy and restart acceptance also passed on API 35 x86_64;
ARM64 remains package-only. Final delivery receipts are under
`F:/Piik-build/evidence/round1233/beta148/`.

Resolved history remains in Git.
