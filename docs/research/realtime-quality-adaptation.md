# Realtime Screen-Share Quality Evidence

- Scope: Browser capture, codecs, startup adaptation and Native encoder policy
- Status: evidence, not a decision. The [media-quality standard](../standards/media-quality.md)
  owns current behavior. Many runs used the 2.x Browser and LiveKit SDK
  composition that [ADR-0013](../adr/0013-embedded-node-local-media.md)
  replaced; each finding states its scope. The full 2.x record is the
  [published copy](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/research/realtime-quality-adaptation.md).

## Findings

- Browser settings are ceilings and content intent, not delivered floors.
  WebRTC owns each edge's congestion adaptation.
- Windows Chromium WebRTC VP8 is a software `libvpx` path. Web content cannot
  select NVENC, AMF, QSV, a GPU, or a particular Media Foundation transform.
- H.264 can be substantially cheaper when Chromium selects a good hardware MFT,
  but capability or `powerEfficientEncoder` does not prove sender cadence; only
  actual encoded output does.
- `contentHint = "motion"` is the correct game-motion intent. Removing it may
  retain spatial resolution by changing another quality tradeoff; the observed
  improvement was not free.
- Chromium's `motion + balanced` startup can retain a low resolution. Five
  frames at `maintain-resolution` were enough in the first VP8 tests. Later
  tests reproduced a drop when the target bitrate was still rising at handoff.
- With the 2.x LiveKit SDK, forcing a permanent lower encoding consumed the same
  Host-to-SFU budget and reduced the high representation, while publishing only
  the high representation abandoned constrained subscribers.
- Receiver-only freeze or loss data cannot prove that an unconnected parent is
  better.

For Go runtime effects on the 2.x media paths, see the
[published Go GC assessment](https://github.com/TNTcraftHIM/Piik/blob/81b4f27eff2a1de1dfe6131c06b525b7ba3508a8/docs/research/realtime-quality-adaptation.md#go-gc-attribution).

## VP8 Cost And Hardware Boundary

Chromium 151's Windows Media Foundation and D3D12 WebRTC encoder factories do
not enumerate VP8, and libwebrtc reports its VP8 implementation as software.
GPU Engine samples in isolated Chrome and Edge runs showed zero
`VideoEncode`/`VideoDecode`; 3D activity reflected rendering, not encoding.

In isolated 1080p loopbacks, one VP8 sender encoded in 3.2-4.9 ms per frame,
well inside the 16.7 ms budget at 60 fps. Where 60 fps cadence fell short, stock
bandwidth adaptation and startup ramp coincided with it, not a slow encoder
call. Browser CPU was 97-138% of one logical core for one sender, so Web VP8
still competes materially with a game for CPU. The archived
[peer-assisted runner](https://github.com/TNTcraftHIM/Piik/blob/eef70ffda0ffddce6aec109521ab70871e5b7c2f/scripts/peer-assisted-benchmark.ts)
reproduces these runs.

### Concurrent Senders And Clone Generations

In a Chrome 151 loopback, three simultaneous 1080p30 VP8 senders raised median
encode time from about 5.0 to 14.9 ms per frame and renderer CPU from about 88%
to 423%; one path fell to 18-22 fps short-window lows while RTT stayed below
4 ms, loss stayed zero and `qualityLimitationReason` stayed `none`. Browser
encode and render contention can therefore be invisible to native limitation
classification; this does not justify deriving endpoint capacity from one
RTCStats field. A low-motion control sustained 29.8 fps at about 0.24 Mbps, so
payload bitrate alone is not a quality measure.

A sender that shares the original track with another sender is coupled to it.
With the original track feeding only local preview and each PeerConnection
owning its own clone, constraining one sender to 120 kbps still disturbed the
other transiently, so clones do not give complete isolation. The constrained
sender then stayed limited after its budget returned to 5 Mbps. Closing that
sender and its clone and starting a new sender with a fresh clone restored both
paths to 1768x938 at about 30 fps. This establishes a Chrome 151
generation ratchet and its standards-based escape: an outbound sender owns one
clone and retires it with the sender. It does not establish complete source
isolation, cross-Browser behavior, or a new congestion controller. Production
rooms showed the same partial coupling and ratchet shape at larger scale.

## H.264 Root Cause And Gate

Chromium's `has_trusted_rate_controller` is encoder coordination, not a Windows
security classification. Some Media Foundation H.264 paths let both the MFT and
libwebrtc drop frames. A controlled Chrome 151 AMD loopback at roughly
1904x928@30 showed:

- ordinary hardware MFT: 14.18 fps at 14.24 ms encoded-frame cost;
- forced Chromium desktop software BRC on the same MFT: 29.93 fps at 8.17 ms;
- OpenH264 software fallback: 10.47 fps.

This isolates the AMD failure to outer bitrate-control and frame-drop
interaction, not a fixed MFT throughput ceiling. The page cannot enable the
process feature, override Chromium's AMD workaround, or select a different MFT.
Chromium main's
[driver bug list](https://raw.githubusercontent.com/chromium/chromium/main/gpu/config/gpu_driver_bug_list.json)
entry 449 disables H.264 software bitrate control on AMD Windows without a
driver-version exception
([crbug 417752242](https://issues.chromium.org/issues/417752242)), and the
[AMD override](https://raw.githubusercontent.com/chromium/chromium/main/media/gpu/windows/mf_video_encoder_switches.cc)
is disabled by default. This establishes the Browser workaround, not the state
of every AMD driver or native device, and supports judging H.264 by actual
output rather than by a device name. Chromium's
[MFVEA repair](https://chromium.googlesource.com/chromium/src/+/b12ee1f641ce7de36d6c5c97b1b3ee5d3f6090c9)
recreates software rate control on a resolution change; it does not remove the
AMD workaround. Integrated versus discrete GPU is not a reliable
encoder-quality rule. Native AMD hardware has not been measured.

Exact Browser cohorts:

| Path | Actual encoder | Source / encoded / decoded | Result |
| --- | --- | --- | --- |
| Chrome 151 direct H.264 | AMD Media Foundation | 30.0 / 12.5 / 12.4 fps | failed cadence despite efficient flag |
| Chrome 153 direct VP8 | `libvpx` software | 29.9 / 29.9 / 29.9 fps | full-cadence control |
| Chrome 153 direct H.264 | NVIDIA Media Foundation | 29.9 / 29.9 / 30.0 fps | full-cadence hardware path |

On another machine, forced H.264 at 1080p30 encoded 13-19 fps from a 30 fps
source with 6.1-8.6 Mbps of estimated outgoing bandwidth, while Chromium
reported `none` for every limitation sample; the equivalent VP8 arm averaged
28.64 fps. The stats named neither encoder nor power-efficiency flag, so this
shows only that one Browser/device/profile H.264 path was unsuitable, not a
GPU-vendor rule.

The [media-quality standard](../standards/media-quality.md#codec-decision) owns
the current Auto gate; it proves one actual H.264 encode, not cadence.

Browser support for VP9, AV1 or H.265 does not prove the desired hardware
profile, cross-Browser relay compatibility, or better real-time cadence.
Screego's VP9 default was reverted after a frame-rate regression and supplies no
hidden encoder-selection workaround.

## Startup Quality Restriction

Chrome 151 reproduced the poor initial `motion + balanced` picture in a local
loopback with no external network, VP8 `libvpx`, 1920x1080@30 capture, and 5 Mbps
sender ceiling:

| Startup input | About 1 s | About 8 s | Limitation |
| --- | --- | --- | --- |
| `motion + balanced` | 480x270, 13 fps | 480x270, 14 fps | bandwidth |
| same plus SDP start-bitrate hint | 480x270, 14 fps | 480x270, 14 fps | bandwidth |
| no hint + balanced | 1920x1080, 18 fps | 1920x1080, 20 fps | none |
| `detail + balanced` | 1920x1080, 18 fps | 1920x1080, 20 fps | none |
| `motion + maintain-resolution` | 1920x1080, 17 fps | 1920x1080, 20 fps | none |

Changing only degradation preference at connection or after one encoded frame
retained 270p or 720p. Changing after five encoded frames retained 1080p and
cleared the limitation through the measured window. Five frames was the first
safe point measured in this experiment.

Chrome 160.0.8195.45 on Windows later reproduced the drop in a local Piik
room with a single H.264 layer. The publisher captured a moving 640×360
canvas at 30 fps. At frame eight the target was 228 kbps. The sender returned
to `balanced` and encoded frame nine at 320×180. The viewer reached 360p
again about 16 seconds later. The input size never changed.

Enabling the quality scaler can
[restart initial drops](https://webrtc.googlesource.com/src/+/af168e84bf68c2224eb4646cb142d0552276cf8e/video/adaptation/video_stream_encoder_resource_manager.cc#230).
For a single layer, [libwebrtc's size check](https://webrtc.googlesource.com/src/+/af168e84bf68c2224eb4646cb142d0552276cf8e/video/video_stream_encoder.cc#2698)
uses encoder limits when available. Its fallback checks for 300 kbps above
320×240 pixels and 500 kbps above 640×480 pixels. The outbound RTP
[target bitrate](https://www.w3.org/TR/webrtc-stats/#dom-rtcoutboundrtpstreamstats-targetbitrate)
and encoded dimensions give a proxy for that check. The browser exposes
neither the encoder's private thresholds nor the exact cause of each drop.

Local loopbacks held the sender to 230 kbps for the first second after the
first presented frame, then raised the limit to 2.5 Mbps. Each test used a
new pair and ran for 12 seconds. The target check used the same 500 ms
sampling as the five-frame check, with up to two extra seconds.

| Source | Handoff at five frames, lowest → final | Handoff after target check |
| --- | --- | --- |
| H.264 and VP8, 360p | 180p → 270p | 360p throughout |
| VP8, 720p | 180p → 270p | 720p throughout |
| H.264, 720p | 270p → 360p | 720p throughout |

In both runs per setting the five-frame handoff dropped resolution and
the target check kept the input size. Waiting one extra 500 ms sample
still dropped resolution in both H.264 360p runs. With a sustained limit
the bounded wait expired and the browser reduced resolution as usual.
These tests varied the sending ceiling on loopback. They do not measure
WAN congestion or establish an optimal threshold. In Chrome 159 a 1080p
H.264 loopback still fell to 720p several seconds after either handoff.

A static tab can exhaust the codec probe's four seconds before a sender
encodes a frame. On Windows with Chrome 160.0.8195.45, the AV1 probe at
`58ed252b1` received three 1904×928 source frames and encoded none.
The local pair connected and reported a 235,533 bps target. With only
the probe requesting `maintain-resolution` before the offer, it encoded one
of two input frames at the same target and passed in 2.38 seconds. Both
runs used the `motion` hint and a synthetic tab. This check ends at the first
confirmed encode. A later relay received no new input during its probe.
The next picture arrived about 603 ms after that probe ended.

On 2026-12-29, four browser media runtimes at `f6f86d149` shared a single
synthetic tab through three real AV1 hops on the same Windows machine. In
two runs, the last relay received no new probe input within four seconds.
The test room withdrew that copy, kept the same decoded upstream and assigned
a new downstream flow about five seconds later. Both probes then encoded a
frame. The last viewer saw a picture 2.70 and 1.90 seconds after reassignment,
respectively. Measured from the viewer's first assignment, those waits were
17.47 and 10.91 seconds. The room schedule was simulated. The
[room tests](../../crates/core/src/room.rs) check reassignment and stale
reports separately. In a separate timing experiment, starting the local
probe before upstream decode still required one reassignment.

Keep live codec changes separate from this one-frame probe. In two synthetic
Chrome 160 runs, two video tracks shared a BUNDLE connection and the same
960×540 canvas. Both switched from AV1 to VP8 at 250 kbps per track and
reported a 208,333 bps target. The track kept at `balanced` displayed all
ten updates. The track returned to `balanced` after five VP8 frames had
source input but no encoding on updates six through eight. Reversing the
track order reproduced the difference. WebRTC can
[restart initial drops when scaling changes](https://webrtc.googlesource.com/src/+/af168e84bf68c2224eb4646cb142d0552276cf8e/video/adaptation/video_stream_encoder_resource_manager.cc#230).
The experiment did not isolate an internal drop cause. A manually stepped
canvas also lacks the native idle refresh observed on the shared tab.

Six Chrome 152 loopbacks with VP8 at 1080p30 and a 5 Mbps ceiling found no new
startup restriction after `replaceTrack` on an established connection: immediate
`balanced`, a two-second delay and five-frame protection all kept 1080p. They
did not test H.264, other Browsers or cold recovery. The RTP stream's
`framesEncoded` counter survives replacement, as the
[WebRTC statistics model](https://www.w3.org/TR/webrtc-stats/#dom-rtcoutboundrtpstreamstats-framesencoded)
defines it per RTP stream.

Chrome 151 exposes `fractionLost`, `packetsLost`, jitter and RTT on the linked
`remote-inbound-rtp` report but not `packetsReceived`, so the sender's loss
percentage comes from `fractionLost`. RTCP defines it over the receiver's
report interval, and the 3.0 connection panel keeps the latest value from the
same source until the next report; a source change resets it.

## Browser Page Limits

Each ordinary Browser child is an independent PeerConnection and normally an
independent encode and network copy. A Browser relay decodes its upstream track
and re-encodes each child. Hardware codec success can reduce per-copy CPU but
does not prove shared encode.

Host page visibility, captured-surface visibility, capture production, encode,
transport, Viewer decode and local presentation are separate variables.
Browser/OS capture muting, mobile suspension, page reclamation and relay
survival are platform behavior described in
[background capture research](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/research/browser-background-capture.md),
not Web keepalive features.

Web content has no supported API for raising capture, encoder, renderer-process,
GPU, or operating-system scheduling priority. WebRTC sender `priority` allocates
bandwidth relative to other RTP senders and `networkPriority` requests DSCP;
neither reserves encoder CPU or coordinates independent PeerConnections.
`scheduler.postTask()` orders JavaScript work, Screen Wake Lock prevents display
sleep while visible, and Picture-in-Picture does not change page visibility.
Silent audio, animation loops, or command-line throttling flags are therefore
not product keepalive mechanisms.

### Same-Machine Benchmarks

Fresh-process Chrome 151 loopbacks with three Viewer pages at 1080p30 ranged
from 10.8 to 19.7 ms Host encode and 25.3 to 29.3 fps cadence across repeats:
a resource cliff and run-to-run sensitivity, not a deterministic three-Viewer
limit. A sequence of arms in one Browser process carried state across arms and
produced a misleading last arm, so performance comparisons use independent
processes, repeated or randomized order, actual output resolution and
system-load context. Aggregate `qualityLimitationReason` alone did not describe
the worst arm.

Each Browser receive-buffer, decode and encode hop has a cumulative cost. In
clean 1080p30 H.264 loopbacks, depth-two Viewers kept depth one's 1280x720 and
cadence, but jitter-buffer delay was 9.6-36.6 ms against 3.5-5.4 ms. In a
20-Viewer VP8 stress arm on one shared Chrome and GPU, cadence fell from
23.5 fps at depth one to 20.3 fps at depth four and jitter-buffer delay rose
from 28.6 to 88.8 ms. Removing that cost requires encoded forwarding or fewer
hops.

## Recovery Ownership

The [media-quality standard](../standards/media-quality.md#framework-owned-adaptation)
owns the recovery behavior of each path. To locate persistent degradation,
follow requested quality -> committed network allocation -> source frames ->
encoded output -> delivered and decoded output. Restored bandwidth with reduced
source frames, restored full-size source with reduced encoder output, and an
allocator that stopped probing are different failures. A quiet scene can
legitimately use fewer bytes than its budget; receiving packets or regaining one
low layer does not prove full recovery. Refresh replaces several of these owners
at once and cannot identify the cause.

Upstream WebRTC keeps the same separation: its
[probe controller](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_controller.cc)
keeps maximum allocation separate from estimated bandwidth, and its
[quality scaler](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/modules/video_coding/utility/quality_scaler.cc)
requires its own samples and smoothed QP. A GCC field trial copied into the
encoder would not repair transport allocation. Piik's
[Browser controls](./browser-local-encoding-pool.md#sustained-h264-recovery)
include both successful recovery and content-dependent encoder hysteresis after
allocation recovered, and the
[Native encoder controls](./webrtc-encoder-pool.md#budget-restoration) separate
restored allocation from later resolution recovery. Neither set establishes a
single cause for unmatched field reports; no reset loop, minimum quality or
second congestion controller follows from the shared symptom.

### Native Encoder Policy Experiments

These controls ran on the 2.x Windows NV12/MFT H.264 libwebrtc pipeline with a
Pion transport; the encoder-side settings below cannot configure that
transport.

| Native setting | Meaning and transfer boundary |
| --- | --- |
| `WebRTC-CongestionWindow/QueueSize:350,MinBitrate:300000,DropFrame:false/` | Configure GCC congestion-window pushback. The 300 kbps pushback floor is not a guaranteed media bitrate; disabling drop-frame-only pushback does not disable congestion control. |
| `WebRTC-VideoRateControl/bitrate_adjuster:false/` | Disable WebRTC's encoder overshoot bitrate adjuster, not the codec's own rate control. |
| `WebRTC-FrameDropper/Disabled/` | Disable the external encoder frame dropper; other codec, queue and transport drop paths remain. |

The [upstream parser](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/rtc_base/experiments/rate_control_settings.cc)
and [encoder contract](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/api/video_codecs/video_encoder.h)
explain these controls. Encoder backend options are not portable merely because
they have similar names. Media Foundation does not expose every NVENC
quality/cost control; Piik's limited
[profile comparison](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/research/native-client-media.md#profile-and-parameter-comparison)
does not establish parity with another native pipeline.

The two encoder trials ran together and separately with 1080p30 synthetic
motion, a 5 Mbps ceiling and a 12 Mbps link with 20 ms delay limited to
400 kbps. Recovery is five consecutive samples at 1080p with at least 27
complete access units per second; gaps are complete-AU delivery, not decoded
pictures.

| Encoder experiment | Three one-second limits: recovery / longest receive gap | Fifteen-second limit: recovery / longest receive gap |
| --- | --- | --- |
| Existing settings | 1.9 s / 1.48 s | 22.2 s / 6.43 s |
| Both encoder trials | 17.3 s / 2.84 s | 16.2 s / 14.96 s |
| Only disable frame dropper | 8.1 s / 2.83 s | Not run |
| Only disable bitrate adjuster | 15.2 s / 1.97 s | Not run |

With a direct budget and no transport feedback, both trials looked better, but
a sustained 400 kbps budget then produced about 746 kbps instead of 380 kbps.
Pulses and sustained limits ranked the settings differently, so a policy
comparison needs both, and low-cadence sources. These single runs reject a
blanket transplant: the dropper and adjuster stay, and no new controller,
FFmpeg dependency or periodic connection reset follows.

Filtering encoder demand updates below 10% or 200 kbps cut updates from 1,829
to 17, but delayed recovery (14.1 to 16.2 s for pulses, 19.1 to 23.3 s
sustained) and delivered fewer picture AUs, so no filter is kept.

Setting the MFT [H.264 HRD buffer](https://learn.microsoft.com/en-us/windows/win32/codecapi/avenccommonbuffersize-property)
to one or four frames: on an RTX 4070 SUPER, live writes returned success but
kept the previous value until encoder recreation. Four-frame buffering lowered
settled output to 427 kbps at a 400 kbps budget but took 13.3 s to recover
under periodic impairment against 1.9 s for the existing control; one-frame
buffering was still at 360p 69 s after the budget returned. The buffer variant
stays lab-only, and no encoder recreation on bitrate updates is added.

Shared encoding needs independent per-receiver rate and dependency state, so
incompatible consumer budgets stay in separate
[output groups](./webrtc-encoder-pool.md#output-groups); replacing them with one
rate aggregate changes their semantics.

[Chromium's Media Foundation adapter](https://chromium.googlesource.com/chromium/src/+/d5070a6099ade2fe3c953d3b3677843e1a43e87e/media/gpu/windows/media_foundation_video_encode_accelerator_win.cc)
records whether a keyframe request was fulfilled and delivers the actual frame
type rather than failing because it was not. Piik's Windows path had required
immediate SPS/PPS/IDR for every forced request and failed the output otherwise.
In a 720p30 MFT control that suppressed one force command, that path failed at
`bitstream-recovery-unit`; keeping the recovery intent until actual independent
output decoded all 75 incumbent frames and gave the new viewer its recovery on
the next frame. This is controlled behavior, not a diagnosis of a user's driver
failure.

Individual talker loss belongs to a different audio-feedback model than Piik's
shared screen-audio output; it does not justify a per-viewer audio encoder.

[ICE recovery boundaries](./nat-traversal.md#ice-recovery-boundaries) own
connection establishment separately.

## Route Evidence

A receiver cannot tell whether a poor result came from source capture, an
ancestor, the exact sender, its decoder or presentation, and it cannot prove an
unconnected path is better; combining loss, RTT, bitrate, FPS, resolution and
freezes into a score repairs neither gap. W3C `qualityLimitationReason` is only
the most limiting factor at one instant; cumulative
`qualityLimitationDurations` can show a same-identity interval spent in `none`,
`bandwidth` or `cpu`, which gives a categorical edge state. One report is not a
future guarantee, so a candidate carries real media while the working route
remains, as [QUIC path validation](https://www.rfc-editor.org/rfc/rfc9000.html#name-path-validation)
keeps a working path until a new one is proved.
[ADR-0018](../adr/0018-quiet-topology-improvement.md) owns the current decision.

[Verification status](../verification-status.md) owns the limits of this
evidence, and [TODO](../todo.md) owns pending work.

## Primary Sources

- [WebRTC](https://www.w3.org/TR/webrtc/)
- [WebRTC Statistics](https://www.w3.org/TR/webrtc-stats/)
- [WebRTC Priority](https://www.w3.org/TR/webrtc-priority/)
- [MediaStreamTrack Content Hints](https://www.w3.org/TR/mst-content-hint/)
- [Screen Capture](https://www.w3.org/TR/screen-capture/)
- [libwebrtc adaptation](https://webrtc.googlesource.com/src/+/HEAD/video/g3doc/adaptation.md)
- [libwebrtc source-wants aggregation](https://webrtc.googlesource.com/src/+/refs/heads/main/api/video/video_broadcaster.cc)
- [libwebrtc VP8 encoder](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/video_coding/codecs/vp8/libvpx_vp8_encoder.cc)
- [libwebrtc startup frame dropper](https://webrtc.googlesource.com/src/+/f20ebb8adbf4fa781830e4384c61f732bd28a217/video/adaptation/video_stream_encoder_resource_manager.cc)
- [Chromium WebRTC encoder factory](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/platform/peerconnection/rtc_video_encoder_factory.cc)
- [Chromium Media Foundation encoder](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/media/gpu/windows/media_foundation_video_encode_accelerator_win.cc)
- [Chromium H.264 software BRC](https://chromium.googlesource.com/chromium/src/media/+/24e0453977d38aada35c5e78fcec3d11d6cdea6e)
- [Chromium AMD H.264 workaround](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/gpu/config/gpu_driver_bug_list.json)
- [LiveKit publish options](https://github.com/livekit/client-sdk-js/blob/v2.22.0/src/room/track/options.ts)
- [LiveKit screen-share encodings](https://github.com/livekit/client-sdk-js/blob/v2.22.0/src/room/participant/publishUtils.ts)
- [Scheduling APIs](https://wicg.github.io/scheduling-apis/)
- [Screen Wake Lock](https://www.w3.org/TR/screen-wake-lock/)
- [Picture-in-Picture](https://www.w3.org/TR/picture-in-picture/)
- [Chrome timer throttling](https://developer.chrome.com/blog/timer-throttling-in-chrome-88)
- [Chrome Page Lifecycle](https://developer.chrome.com/docs/web-platform/page-lifecycle-api)
- [Agora degradation preferences](https://api-ref.agora.io/en/video-sdk/android/4.x/API/enum_degradationpreference.html)
- [TRTC encoding and QoS parameters](https://trtc.io/document/50775)
- [Screego codec ordering](https://github.com/screego/server/blob/v1.12.4/ui/src/useRoom.ts)
- [Screego VP9 regression](https://github.com/screego/server/pull/132)
- [Media Capabilities](https://www.w3.org/TR/media-capabilities/)
- [QUIC path validation and migration](https://www.rfc-editor.org/rfc/rfc9000.html#name-path-validation)

No implementation code was copied. LiveKit is Apache-2.0, libwebrtc uses its
BSD-style license, and Screego remains GPL research-only.
