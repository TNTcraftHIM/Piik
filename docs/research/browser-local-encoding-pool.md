# Browser Node-Local Encoding Pool

[ADR-0014](../adr/0014-browser-node-local-encoding-pool.md) owns the selected
design and [media quality](../standards/media-quality.md) owns the pool's
current rules. This note keeps the evidence behind them: which traced defect
each mechanism repairs, and what was measured not to help.
[Verification status](../verification-status.md) owns remaining physical
limits. The runs used Windows Chrome 152 to 160 and Edge 159 with synthetic or isolated-tab
sources; the [selected summaries](./data/browser-local-pool.json) keep fixture
hashes, raw artifact names, delivered frames, source ages and limitations.

## Result And Scope

An independent local WebRTC producer can supply compatible direct children
without making one real child the encoding authority. Each child's existing
connection retains RTP, ICE, congestion control and recovery. Different weak
demands can require separate local producers; healthy siblings keep their
original producer. There is no ancestor cache or application quality ladder.

This is one full encode plus small carrier encodes for compatible children,
not literally one encoder or one Encode call. Each producer also has a local
connection and receiver decoder. Browser relay reuses its local encoded output
across direct children; it still decodes and re-encodes its received source.

The source generates moving bars and a frame-ID barcode. It is not a game
perceptual-quality benchmark. Played audio is recaptured from the receiving
video element, which is element-level synchronization, not physical speakers
or display scanout. Hidden-page checks use a native fake source because a
background canvas timer is itself throttled. The constrained runs use a
test-only forward UDP bridge with about 250 ms maximum queued service and
unshaped reverse feedback; they do not model public NAT, geographic RTT or
every congestion and loss pattern. Each result is a single bounded run, not an
average or a field diagnosis.

## Mechanisms And Their Causes

- **An independent producer.** Borrowing a real child's encoder couples
  siblings to that child's adaptation. Quiet placeholders omit native sender
  accounting and provide no usable clock.
- **Complete-frame copy.** Standard own-frame payload replacement transmits
  real pictures but retains carrier metadata; at 1080p VP8 intermittently
  stalled, and extra key-type rendezvous and a canvas clock did not restore
  parity. The selected complete-frame API removes that Worker and rendezvous.
  It preserves exposed metadata, not every internal native capture timestamp,
  so played-audio and source-age measurements remain necessary.
- **Payload type at the write.** The copy includes the producer's RTP payload
  type, and equal MIME, clock rate and fmtp do not establish the same payload
  mapping. Chrome 156 rejects payload-type changes through the frame-copy
  constructor, so the output checks the actual producer and carrier frame at
  each shared write and an incompatible child returns to ordinary sending.
- **A tiny carrier from the start.** Starting two full ordinary encoders before
  pooling caused a transient extra encoding load and, in one run, 500 to 700 ms
  early played-audio lag. Starting the tiny carrier immediately measured
  offsets between about -64 and +42 ms.
- **A CPU-resident Canvas carrier driven by producer frames.** Scaling the full
  received H264 track for each carrier kept substantial cost. The Canvas
  carrier cut a six-second relay fixture from 7.27 to 5.36 CPU-seconds
  (ordinary relay: 5.39) and summed relay encoding time from about 4,840 to
  1,177 ms (ordinary: 2,268 ms). Picture-age p95 was 124/161 ms against
  43/49 ms for ordinary relay; no timing controller was added to chase it.
- **The sender's native target as the budget.** Hand-subtracting audio and
  repair from available bandwidth was another inaccurate allocator. The pool
  uses the existing sender's native video payload target, bounded by Host
  settings. `targetBitrate` is the encoder's allocated target, not raw link
  bandwidth ([upstream stats correction](https://webrtc.googlesource.com/src/+/fe25b0e928ea4e64aa134f5dc8012343320deec5%5E%21/));
  replacing it with `availableOutgoingBitrate` would bypass native allocation
  and protection.
- **Replanning a waiting member.** A waiting member must replan when a shared
  producer outgrows its allocation, and an available better output must not
  wait for its old encoder to recover. Both conditions failed startup checks.
- **Connection-local failure.** A Chrome 154 late-Viewer control reproduced all
  members losing pooling when only the new Viewer advertised different codec
  parameters. Scoped fallback keeps the first Viewer's producer and delivers
  fresh pictures to both Viewers in VP8 1080p and H264 4K controls. Producer
  failure keeps its source-wide fallback, which in an actual-tab check cost the
  healthy child a largest frame-callback gap of 271 ms (H264) and 80 ms (VP8)
  without a resolution drop or connection failure.
- **Startup protection from the first committed frame.** A group's local warmup
  spent its five-frame startup protection before any child published, and
  restoring balanced then allowed native initial downscaling against an
  untrained allocation. Pinned WebRTC
  [restarts initial frame dropping](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/adaptation/video_stream_encoder_resource_manager.cc#230)
  when the quality scaler starts.
- **A detail hint on the carrier.** With motion intent, Chromium treats the
  carrier as realtime video without screen-content ALR probing, so after a
  producer adapted downward the outgoing estimate was slow to recover.
  [Content hints select the screencast option](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/pc/rtp_sender.cc#1423),
  which selects [ALR probing](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/video_send_stream_impl.cc#183),
  [enabled by default for screens](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/rtc_base/experiments/alr_experiment.cc#51).
  Detail changes only the tiny encoder's content type; the real producer keeps
  the Host's degradation preference and the content hint that preference
  selects (detail for a display source under `maintain-resolution`, motion
  otherwise; `screenContentHint` in [`quality.ts`](../../src/client/media/quality.ts)).
- **Immediate re-evaluation.** Preparation and budget updates waited for the
  next 500 ms sample before re-evaluating membership, and a falling budget
  could repeatedly fail the comparison while the old high-rate output kept
  sending. Invoking the existing coordinator on both completions cut a
  cold-producer preparation-to-selection interval from 1,712 to 67 ms.
- **No capture constraints or FPS limit on the carrier.** Real capture
  constraints on the producer-driven canvas filtered clock frames, leaving
  encoded data queued until the four-frame bound discarded the dependency chain
  and requested recovery; a second FPS limit on the carrier sender filtered
  unevenly delivered clock frames. At 30 fps, queue-overflow recoveries fell
  from 36/31 to 1/0 with both removed; removing only the sender limit left
  29/27. Supplemental clock draws added no benefit, so no pump or timer was
  added. The [canvas capture draft](https://w3c.github.io/mediacapture-fromelement/#html-canvas-element-media-capture-extensions)
  models `requestFrame()` as a pending request, not a counted queue of ticks,
  so one delivered frame per call cannot be inferred and a larger queue would
  only hide lost timing.
- **`maintain-framerate` on the carrier.** After two rate/loss pulses the
  producer delivered about 15 fps while its carrier fell to 1 to 3 fps,
  overflowing the queue. Keeping only the carrier's native preference at
  `maintain-framerate` retained about 15 decoded fps, with four queue-overflow
  recoveries in the last 31 seconds instead of 69. The producer stays balanced.
- **First key after carrier replacement.** Suppressing the first 16×16 key
  avoided asking the producer for another key just after selection. In two
  eight-participant H264 loopback runs on Chrome 160.0.8195.45, the last
  transform write before each replacement was already a key. With suppression
  at `64a81e035`, the first subsequent write was a delta in all ten transitions.
  Eight switched tracks again before the next key write. In the other two,
  that write followed the replacement request by 1,958 and 3,080 ms. With
  only suppression removed in the test bundle, all seven first writes were
  keys, 41–74 ms after the request. These are writer observations, not receiver
  decode times. A carrier key alone does not identify a remote request. The
  runs had different handoff counts and do not establish the cost of extra
  keyframes or the cause of every playback interruption.
- **Repeated handoff to the same producer.** In a Chrome 160 H264 720p30
  loopback with four direct viewers, 15 handoffs in 39 seconds ended on the
  next sample. Each included two keyframes. The producer sent 5.17 to
  6.32 Mbps over that interval and the joining sender's target dropped from
  4 to 3.33 Mbps. The target also fell during ordinary startup. The trace
  cannot attribute the grant change to the keyframes. Once a sender had to
  leave, restoring that same grant on a quiet picture repeated the transition
  and interrupted other viewers. Deferring just that retry reduced 15 full
  cycles to one in two repeats. After the first ten seconds neither repeat
  recorded another freeze in the remaining 29 seconds. Initial joins still
  caused gaps and more senders kept their own encoders. The test used a
  generated moving pattern and measures neither field frequency nor CPU savings.
- **Admission against current demand.** Two-Viewer traces showed a newcomer
  raising an incumbent group's allocation because matching used the previous
  applied budget, so the incumbent needed another encoder. A quiet 500 ms
  byte-rate sample repeatedly moved a 3 Mbps child into a 5 Mbps producer and
  motion split it out again, creating five producers over a scene cycle;
  requiring the candidate's rate budget to fit the child's allocation kept two
  producers with no scene-driven handoffs. A healthy Viewer also moved to a
  lower-budget group because it sampled 29 rather than 27 fps at the same size,
  while the candidate's interval-average QP was about 51 against 37 and it then
  fell to 786p; [`qualityLimitationReason:none`](https://www.w3.org/TR/webrtc-stats/#dom-rtcqualitylimitationreason-none)
  describes resolution and FPS limitation, not equal quantization. One
  non-regression predicate, FPS compared under the Host ceiling, and
  revalidation of authority, budget and actual key dimensions at the write
  boundary (a candidate downscaled while waiting for a key) keep the healthy
  sibling at 1048p and about 29 fps through recovery.
- **The allocation as the local start bitrate.** A replacement local
  PeerConnection otherwise starts at WebRTC's default 300 kbps even when the
  outgoing connection allocates 4 Mbps. Seeding only the local answer raised
  VP8 output in the first second from 6 to 27 frames on an isolated textured
  tab. WebRTC reads the send configuration from the
  [remote description](https://webrtc.googlesource.com/src/+/3a8b0c76e6b7bf0e72141047f82eb2c3f4862c8d/pc/channel.cc)
  and accepts a positive `x-google-start-bitrate` in its
  [codec bitrate configuration](https://webrtc.googlesource.com/src/+/3a8b0c76e6b7bf0e72141047f82eb2c3f4862c8d/media/engine/webrtc_media_engine.cc);
  an offer-only control lost the hint in Chrome's answer, which is why only the
  owned local answer carries it, once per producer.

### What Was Measured Not To Help

A new producer still dips while it adapts at an already low allocation.
Pinned WebRTC's [initial size check](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/video_stream_encoder.cc#2535)
and the [encoder bitrate adjuster](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/encoder_bitrate_adjuster.h)
use conservative startup behaviour until they have enough frames, and the
evidence does not separate their contributions. There is no verified API for
transferring a mature encoder's adaptation history. A bitrate multiplier,
longer protection, delayed demand or budget, bitrate floor or manual recovery
probe would change adaptation policy rather than repair a defect, so none was
added. Keeping every producer separate from startup sacrifices sharing, and
reversing the handoff moves a healthy child onto a cold encoder; neither is an
accepted fix. Replaying a pooled child's budget sequence on a warmed producer
without shaper, carrier, queue or handoff reproduced the same stalls, so the
remaining VP8 stalls do not call for removing recovery or protection, growing
queues or resetting encoders.

## Returning to Auto after AV1 rejection

On 2026-12-29, two viewers joined a synthetic 1080p30 share capped at
5 Mbps on Windows loopback (packaged `aea60d258`, Chrome 160.0.8195.45).
One watched AV1. The other rejected AV1 in its answer. After the publisher
selected Auto, the second viewer saw H264 without a retry in all four
initial runs, 1.25–1.61 s after the command. One 13-second run ended at
360p after the sender scaled down. Both 100-second runs ended at 1080p.

In the other short run the first viewer went 3.389 s between pictures.
Received video bytes advanced across 17 samples while decoded frames
stayed at 405. The browser recorded a 3.384 s freeze. In three additional
100-second runs, the visible gaps at the switch were 458, 250 and 285 ms.
In each of the first two runs a pair of samples 200 ms apart showed more
bytes with no increase in [complete frames](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-framesreceived),
jitter buffer output or decoded frames. Decoding resumed with an H264
keyframe. These shorter gaps do not explain the long freeze.

One sender later reported 16×16 in 467 raw RTP samples while its viewer
continued to receive and display 1080p. The [two-viewer control](#reproduction)
on the same build confirmed shared encoding. Both senders reported a
16×16 carrier. The connection details initially had no dimensions, then
reported 1920×1080 and 29.31 fps. Each receiver decoded 176 pictures
in 6.009 s. The control sampled the product metrics behind the panel.

## Sustained H264 Recovery

These controls look for the cause of sustained low resolution after a
disturbance at 1080p30, balanced, 5 Mbps. None diagnoses a field report.

**Bandwidth and resolution recover separately.** After repeated one-second
400 kbps pulses, ordinary sending regained a 5 Mbps estimate six seconds after
release but decoded 720p persisted until 19 seconds. With a textured scene,
the shared-encoding, ordinary and bare WebRTC senders all sustained decoded
1080p at 20 fps or more (five consecutive one-second observations, not a single
frame) only about 22 to 33 seconds after release. H264 recovery latency therefore cannot
all be attributed to the pool. The [coupled Native controls](./webrtc-encoder-pool.md#budget-restoration)
separate transport recovery from Native encoding and frame assembly.

**Encoder hysteresis is content-dependent.** WebRTC's
[quality scaler](https://webrtc.googlesource.com/src/+/3a8b0c76e6b7bf0e72141047f82eb2c3f4862c8d/modules/video_coding/utility/quality_scaler.cc)
uses QP thresholds and sampling history as well as bandwidth. An ordinary tab
sender stayed at 524p for 120 recovery seconds with actual capture at
1904x1048 and its slow QP filter around 27, above the upscale threshold of 24.
Changing only the scene to simple bars restored full size in about 12 seconds,
and it held when the textured scene returned. Restored bandwidth alone does
not require the scaler to restore resolution.

**Scrolling text after an uplink drop.** On Chrome 160.0.8195.19 at
`314d67592`, two direct H264 runs used a silent 1080p30 canvas, moving scenery,
scrolling text and a 5 Mbps ceiling. Both presented 1080p before the cap.
With the sender capped at 1.25 Mbps for 12 seconds, playback fell to 540p,
returned to 720p about 20.5 seconds after release and stayed there through
95 seconds. The last five seconds averaged 4.95 Mbps received. Keeping the
50 Mbps cap for the same interval preserved 1080p.

In a second pair, both pictures were at 720p after 95 seconds of recovery.
Holding only the text position for 25 seconds let one encoder lift its last
resolution restriction. The first 1080p presentation followed about 10.4
seconds into the hold. It remained at 1080p for 25 seconds after scrolling
resumed. The freeze counter increased once during the hold and five times
after scrolling resumed. The continuously scrolling control
stayed at 720p. Another run recovered before the hold. These are controlled
examples of content-dependent recovery. They do not establish a waiting
period, a field failure rate or a reason to reset the sender.

At `f1e09fce3` on Chrome 160.0.8195.45, repeating the cap and control
in both run orders gave 720p in both capped runs after 95 seconds (4.87
and 4.89 Mbps in the final five seconds). One uncapped control ended at
720p and the other at 1080p. The runs started at different resolutions
before the cap, so they cannot isolate the effect of bandwidth.

Two more capped runs reached 720p by the same 95-second mark. Both had
an interval mean QP near 36.6 and received about 4.9 Mbps. Holding the
text position in one run brought back 1080p in 10.24 seconds. The sender's
quality scaler reported low QP and removed the last size restriction.
Resuming scrolling kept 1080p for 25 seconds with one additional freeze.
Continuous scrolling in the other run kept 720p through 145 seconds.
In a separate run, using the existing Clarity control at 95 seconds
restored 1080p in 0.48 seconds. Between seconds 1 and 40 after the switch,
the receiver reported ten freezes and a 438 ms presentation gap. This supports
keeping the choice with the sharer. The experiments used a local UDP
pair with a single H264 sender and no relay or audio. A sender's mean
QP over an interval differs from the scaler's filtered samples.

**Motion without fine detail.** On 2026-12-27 at `7d8894bb2`, a direct H264
canvas share on Windows Chrome 160.0.8195.45 still showed 720p 95 seconds
after release despite receiving 4.95 Mbps over the last five seconds.
To test whether recovery required stopping motion, two more runs kept
1080p30, Balanced, `motion`, a 5 Mbps ceiling and one loopback UDP stream.
The sender's upload rule started at 50 Mbps before viewing, fell to
1.25 Mbps 20 seconds after the first picture and returned to 50 Mbps
12 seconds later. Both showed 720p 60 seconds after release. At that
point one run replaced the scrolling text and scenery with moving bars
on the same canvas at 30 fps.

Chrome logged a low QP threshold of 24. With bars the low-side QP fell from 36
to 28, then 23. At 23 the quality scaler removed its last restriction.
The receiver presented 1080p 10.4 seconds after the scene change. With
the original scene the filter stayed at 36 and playback stayed at 720p
through 95 seconds. This single pair shows recovery during motion.
It does not establish a recovery deadline or a threshold for other builds.

At `a3b1ad107`, four Chrome 160.0.8195.45 runs captured the same moving
tab with a 1080p30, 5 Mbps H264 sender using D3D12 hardware encoding.
The loopback test installed a 50 Mbps upload rule before viewing, requested
1.25 Mbps for 12 seconds, then restored the 50 Mbps rule. After 95 seconds
all four runs showed 720p. The second pair reversed the order of the actions.

| Action | Time to 1080p | New freezes in the following 40 seconds |
| --- | --- | --- |
| Select Clarity | 452, 443 ms | At least 8 and 9, respectively |
| Change only the sender preference to `maintain-resolution` | 266, 274 ms | 0, 0 |

One counter interval was unknown in each Clarity run. The second action
kept `contentHint` at `motion`. Clarity set it to `detail` and also
reapplied the original track's unchanged capture constraints. This
comparison cannot separate those two changes.

**Changing Clarity during playback.** At `fa50d5d03` both arms selected
Clarity in the UI after the same recovery interval. The test intercepted
the content hint, passing through `detail` or retaining `motion`. Both
kept `maintain-resolution` without reapplying capture constraints.
In four Chrome 160 H264 pairs the receiver recorded 9–10 freezes with
`detail` and 0–1 with `motion` over 40 seconds. Each `detail` run had one
unknown interval after a counter reset. All started the switch at 720p
except one `motion` run at 540p. All showed 1080p from seconds 2 to 40.
One pair each on Edge 159 H264, Chrome VP8 and Chrome AV1 recorded no
freezes in known intervals. Each of those `detail` runs reset its counter
across the click. Gaps in `presentedFrames` count presentations missed by
the observer. They establish neither dropped frames nor freezes.

Across 14 Chrome H264 recovery runs at `a3b1ad107` and `fa50d5d03`,
including two additional UI runs, senders used Balanced with `motion` before the action.
In the final five seconds before the switch, the media source reported
1080p and the sender scale was 1. Twelve runs sent and received 720p
with a median encoder target of 5 Mbps and 4.71 to 4.89 Mbps sent. Two
were at 540p. All reported `bandwidth`. The quality scaler still held
resolution restrictions. These observations identify neither an ongoing
network bottleneck nor a D3D12 defect.

**Selecting Clarity before capture.** Chrome 160.0.8195.45 captured the
same synthetic tab over loopback with one D3D12 H264 layer at 1080p30.
Each setting ran once per build, `fa50d5d03` with `detail` first and
experimental `c73399692` with `motion` second. Both retained 1080p.
The pairs below follow that order. The UI limited encoder bitrate
without imposing a network cap.

| UI ceiling | Common scroll markers | Median draw to first readback (ms) | Final Chinese text luma MAE |
| --- | ---: | ---: | ---: |
| 1.25 Mbps | 230 | 131.85 / 52.00 | 5.37 / 6.70 |
| 2.5 Mbps | 221 | 60.60 / 49.50 | 1.69 / 1.65 |
| 5 Mbps | 228 | 88.00 / 79.95 | 1.58 / 1.60 |

Readback includes capture, encoding, delivery, decoding and page scheduling.
The final score averages foreground errors on light and dark backgrounds
at the same first scored still frame. At 1.25 Mbps, the 37 common scored
scroll markers gave opposite rankings by mean (5.13 / 4.61) and median
(5.16 / 5.44). Reading the marker and crop separately can span frames.
A separate 5 Mbps pair requested a 1.25 Mbps network cap but received
2.81 / 2.87 Mbps while scrolling. It did not establish that bottleneck.

**Throughput, presentation size and text legibility.** At `7d8894bb2` on
Chrome 160.0.8195.45, a moving 1080p30 H264 canvas ran over a local UDP
pair. At 20 seconds the sender's upload rule changed from 50 Mbps to
1.25 Mbps for 12 seconds and then returned to 50 Mbps. The control kept
50 Mbps. Each cell below is one run. The receiver measured the last five
seconds of a 95-second recovery.

| Balanced ceiling | Received after the drop / control | Mean QP after the drop / control | Both pictures |
| --- | --- | --- | --- |
| 5 Mbps | 4.95 / 4.90 Mbps | 36.6 / 36.6 | 720p |
| 10 Mbps | 9.81 / 9.99 Mbps | 32.3 / 32.1 | 720p |

With Clarity selected before capture at 5 Mbps, both pictures stayed at
1080p. Across the full runs the receiver recorded 29 and 32 freezes.
Changing just the [content hint](https://www.w3.org/TR/mst-content-hint/)
from `detail` to `motion` in the test reduced those counts to 12 and 7.

A separate scrolling-text pair kept `maintain-resolution` and applied a
400 kbps rule for 20 seconds. Both receivers showed 1080p. Matching the
same numbered source frames to the displayed pictures, the mean absolute
luma error on Chinese glyph pixels was 10.6 with `detail` and 49.3 with
`motion` under load, then 10.6 and 59.2 after release. The `motion` run
lacked inbound statistics for 20 of 312 samples. Frame captures were
independent of that series. The comparison supports keeping the text
option and measuring legibility alongside [freezes](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-freezecount).
It gives no general recovery deadline or case for doubling the default rate.

**Upload rule timing.** Two follow-up rounds on the same
Chrome version used a 5 Mbps Clarity ceiling over loopback with H264
(`64a81e035` with `detail`, `c73399692` with `motion`). Within each build,
installing the first upload rule at 1.25 Mbps after viewing began gave
2.80 to 2.87 Mbps of received RTP payload in the middle of the scroll,
excluding the first and last second. Installing a 50 Mbps rule before
navigation and then changing it to 1.25 Mbps gave 0.79 to 1.08 Mbps.
The second round reversed the order. All eight runs retained 1080p.
Throughput varied with rule timing. Unequal delivered rates preclude
an equal-bitrate comparison. These runs cannot establish the browser's
internal mechanism, predict Balanced recovery or justify a default change.

**Sustained motion after release.** On 2026-12-29, one loopback run per
preference used the packaged Web client at `b1c3b4055`, Windows Chrome
160.0.8195.45 and a single D3D12 H264 layer at 1080p30, 5 Mbps. With
continuous motion and scrolling text, upload fell from 50 to 1.25 Mbps
for 12 seconds, then returned to 50 Mbps. Excluding the first three
seconds of the cap, Balanced displayed 28.15 fps and Clarity 3.31 fps.
During the next 95 seconds Balanced recorded one 219 ms freeze and
Clarity 14 totaling 4.47 s. In the final five seconds Balanced still
displayed 720p at 4.87 Mbps received. Clarity retained 1080p throughout.
Both preferences were selected before capture, so this pair does not
measure switching during playback or isolate the cost of the content hint.

**The picture can shrink before a rate cut.** On 2026-12-29 at
`33615584a`, Windows Chrome 160.0.8195.45 sent the same moving canvas
with scrolling text to one local viewer. All four runs used Balanced,
1080p30, a 5 Mbps ceiling and one H264 layer. Each first displayed 1080p
and fell to 720p about three seconds after viewing began. The rate cuts
began around 21 seconds and lasted 12 seconds. Each observation window
covered the following 95 seconds or the same period in a control.

| Browser capabilities | Upload rule (Mbps) | Picture and received bitrate in the final five seconds |
| --- | --- | --- |
| H264 only | 50 → 1.25 → 50 | 720p at 5.00 Mbps received |
| H264 only | 50 throughout | 720p at 4.92 Mbps received |
| Unfiltered, Auto | 50 → 1.25 → 50 | 1080p at 4.78 Mbps received |
| Unfiltered, Auto | No rule | 1080p at 4.73 Mbps received |

The constant 50 Mbps run recorded two quality-scaler reductions and one
increase. In the next 21 checks the low-side QP stayed at 35–36, above
the observed threshold of 24. The input remained 1080p. With Auto and the
rate cut, playback fell to 270p after release. The first sustained 1080p
interval (five seconds or more) began 50.6 seconds after release.
Chrome switched from D3D12 to
OpenH264 near 270p and back at 360p. This is consistent with
[Chromium's low-resolution fallback](https://github.com/chromium/chromium/blob/160.0.8195.45/third_party/blink/renderer/platform/peerconnection/rtc_video_encoder.cc#L639-L668).
The packaged run did not record the switch reason.

With Auto and no upload rule, stable 1080p began 23.1 seconds after
viewing started. In a post hoc check, all 14 freezes in the observation
window (2.91 seconds total) fell within the roughly half-second windows
around 24 jumps in the scrolling text. Packet loss and retransmission
counters did not increase. A continuous back-and-forth control recorded
no freezes but stayed at 720p for that window. Each condition ran once.
Starting resolutions, delivered sizes and encoder choices differed, so
these runs cannot isolate a single cause of recovery or freezing.

**Changed budgets reset the bitrate adjuster.** Alternating 5.0/4.9 Mbps every
500 ms caused 122 native reconfigurations against 2 for fixed or repeated
identical writes, and lowered the encoded rate from about 4.9 to 4.1 Mbps by
returning the target to the
[adjuster's conservative startup state](https://webrtc.googlesource.com/src/+/3a8b0c76e6b7bf0e72141047f82eb2c3f4862c8d/video/encoder_bitrate_adjuster.cc).
Resolution did not change. Equal product updates are already deduplicated; this
does not justify delaying real demand, bitrate compensation or periodic resets.

**Hardware encoder startup blocks sibling encoding.** Adding NVIDIA H264
producers coincided with 174 to 225 ms gaps in the existing producer while
capture continued; software VP8 gave 48 to 109 ms. A trace recorded 148 ms of
`CreateAndInitializeVEA` on the shared Renderer Media thread, consistent with
[Chromium's synchronous initialization IPC](https://github.com/chromium/chromium/blob/154.0.8037.58/media/mojo/clients/mojo_video_encode_accelerator.cc#L117).
The [VEA provider](https://github.com/chromium/chromium/blob/154.0.8037.58/media/mojo/services/mojo_video_encode_accelerator_provider.cc)
already gives each service its own runner, so asynchronous Renderer
initialization is a plausible upstream repair; it needs a patched Browser
comparison. No codec-default change, prewarmed encoder or pool reset follows.

**Tab capture can lock below its recovery target.** A Chromium trace kept the
source geometry at 1904x1049 while capture supplied 268x148. Chrome 154's
[source adapter](https://raw.githubusercontent.com/chromium/chromium/154.0.8037.58/third_party/blink/renderer/platform/peerconnection/webrtc_video_track_source.cc)
forwards the adapter's soft target pixels as the maximum, and its
[capture oracle](https://raw.githubusercontent.com/chromium/chromium/154.0.8037.58/media/capture/content/video_capture_oracle.cc)
moves in [90-row steps](https://raw.githubusercontent.com/chromium/chromium/154.0.8037.58/media/capture/content/capture_resolution_chooser.cc):
the next step above 270x149 needs 103,487 pixels, but the soft target was
66,600. WebRTC's [up-adaptation](https://webrtc.googlesource.com/src/+/3a8b0c76e6b7bf0e72141047f82eb2c3f4862c8d/call/adaptation/video_stream_adapter.cc)
intends a larger hard maximum (159,840 here), so forwarding only the soft target
prevents the next capture step. A standalone page without Piik, audio or a
shaper reproduced the lock by lowering only `maxBitrate`, so network loss is
not necessary for it. Reapplying exact dimensions did not unblock it. Keeping
the hard maximum separate from the soft target is a narrow upstream repair
candidate, not an accepted patch.

Forwarding bounded raw display frames through
[Chromium's track streams](https://developer.chrome.com/docs/capabilities/web-apis/mediastreamtrack-insertable-media-processing),
without resizing, re-encoding or generated cadence, kept all but the first
source frame at 1904x1048, and output escaped 192p to 524p. That removes the
capture lock, not encoder hysteresis. A non-Browser window kept full input and
recovered gradually, so the tab mechanism does not generalize to all desktop
capture. Unlike an RTC sink, a Processor requests no idle refresh frames, and a
static tab then delivered no first encoded frame; the input keeps the RTC
sink's [1 fps refresh](https://raw.githubusercontent.com/chromium/chromium/154.0.8037.58/third_party/blink/renderer/modules/peerconnection/media_stream_video_webrtc_sink.h)
through the native
[capture constraint handler](https://raw.githubusercontent.com/chromium/chromium/154.0.8037.58/third_party/blink/renderer/modules/mediastream/media_stream_video_track.cc),
with no synthesized frame or quality floor. A matched full-resolution pair
used 12.30 against 12.46 whole-fixture CPU-seconds over 15 seconds.

**The existing preference control recovers the lock manually.** After 65
seconds at 148p despite restored allocation, changing from balanced to
`maintain-resolution` restored 1048p within two seconds, and switching back
kept it. The pinned `VideoStreamAdapter` clears adaptation restrictions when
switching to or from balanced. This is a manual recovery, not a reason for
automatic preference toggling.

**A new Viewer can help, but need not.** In a Canvas comparison a degraded
incumbent adopted a newcomer's fresh producer and returned to 1080p in about
1.5 seconds; in the tab comparison both stayed at 148p on the shared producer.

**No removed protection was found.** The
[sender-owned clone and five-frame protections](./realtime-quality-adaptation.md)
remain implemented, and field same-parent quality attempts failed proof.
Weakening candidate proof, imposing output floors or resetting encoders
periodically would not repair a reproduced defect.

Capture diagnostics read the optional
[track frame counters](https://w3c.github.io/mediacapture-extensions/#mediastreamtrack-statistics)
alongside producer, carrier and receiver RTCStats. Cumulative counts are
compared within one track lifetime using event timestamps, because each
isolated input track keeps its own identity. `discardedFrames` counts frames
discarded to meet the capture frame-rate target.

## Cost And Accounting

A VP8 1080p30 two-child pair made 350 full-size encodes in six seconds
ordinarily against 174 full-size and 348 tiny encodes pooled; whole-fixture CPU
was 10.588 against 10.856 CPU-seconds, including the measuring receivers. The
producer's local receiver decoded every frame (about 420 ms of decode time),
and removing its detached player did not remove that work. An H264 pair cut
summed encode time from about 1,649 to 927 ms while whole-fixture CPU rose from
4.17 to 4.56 CPU-seconds. Less full-resolution encoding therefore does not
guarantee lower overall CPU on hardware codecs, one percentage does not
generalize, and dropped frames are not an optimization.
[ADR-0014](../adr/0014-browser-node-local-encoding-pool.md) now owns the
ordinary-first entry and warm-singleton retention policy; the singleton and
hardware measurements above remain explicit.

### Four-receiver software AV1 control

On 11 December 2026, a generated 1080p30 source at `2bb3a6193` fed four local
Chrome 160 receivers using software AV1 (`libaom`). Both arms requested a
5 Mb/s ceiling and `maintain-resolution`, with a five-second warmup.

| Six-second healthy window | Ordinary | Pooled |
| --- | ---: | ---: |
| Whole-Chrome CPU seconds | 13.675 | 7.246 |
| Full-size encodes | 696 | 175 |
| Decoded frames per receiver | 174 | 175 |
| Received size throughout | 1920×1080 | 1920×1080 |
| Mean picture QP | 40 | 40 |
| Picture age p95 across receivers | 49.4–55.3 ms | 48.8–59.2 ms |

The pool retained one producer. Three child targets ended at 4.913 Mb/s while
the producer and other child held 5 Mb/s; delivered payload was approximately
0.53–0.55 Mb/s per child. This establishes a whole-fixture CPU saving of about
47% for this workload, including receivers and measurement. It does not isolate
sender CPU, establish pixel fidelity, or generalize to other codecs, startup,
content or networks. Four is a fixture input, not an admission threshold.
The initial balanced-profile pair is excluded from the matched comparison:
pooled receivers spent most of the window at 720p and encoder identity was
unavailable. Both pairs remain in the [measurement data](./data/browser-local-pool.json).
This software case complements the two-child costs above; neither alone
settles the universal policy or a new membership transition.

Receiver details stay real inbound observations. Sender transport bytes and
loss belong to each connection; dimensions and cadence describe the frames
actually written; native limitation evidence comes from the assigned real
producer. Shared encode counts and total encode time are not duplicated per
child. Retired producer samples keep their latest per-instance report.

## Reproduction

Use the existing isolated-browser harness and stable executable paths:

```sh
npx tsx scripts/browser-local-pool-probe.ts ordinary --1080 --av --preference=balanced
npx tsx scripts/browser-local-pool-probe.ts carrier --1080 --av --preference=balanced
npx tsx scripts/browser-local-pool-probe.ts carrier --1080 --av --network --auto --rate=400000 --preference=balanced
npx tsx scripts/browser-local-pool-probe.ts carrier --1080 --av --lifecycle
npx tsx scripts/browser-local-pool-probe.ts carrier --1080 --av --relay
npx tsx scripts/browser-local-pool-probe.ts carrier --1080 --background
npx tsx scripts/browser-local-pool-probe.ts carrier --display --quiet-start --1080 --h264 --av --lifecycle
npx tsx scripts/browser-local-pool-probe.ts ordinary --display --quiet-start --1080 --av --lifecycle
npx tsx scripts/browser-local-pool-probe.ts carrier --display --1080 --h264 --av --network --auto --rate=400000 --preference=balanced
npx tsx scripts/browser-local-pool-probe.ts carrier --display --size=3840x2160 --h264 --single --lifecycle
npx tsx scripts/browser-local-pool-probe.ts carrier --size=2160x3840 --h264 --relay --late
```

Add `--h264`, `--single` or `--late` for the corresponding case. Set
`--size=WIDTHxHEIGHT` for a numeric source and quality ceiling within current
30 fps capture bounds; this also requests that window size for real tab
capture, which Chrome's content area and capture toolbar can make smaller. The
pool check records the initial output in `controls` after each viewer presents
a fresh frame. A single viewer starts on ordinary encoding. In this fixture
two viewers with the same budget and codec must share a producer. Different
budgets can still use ordinary encoding at the deadline. Only `shared` proves
sharing. A positive `injected` count under `producer-failure` records a fault.
Recovery also requires fresh frames on the original connections after all
groups retire.

`--network --auto --short-pulse` gives a 45-second warmup,
one-second constraint and 40-second recovery instead
of the ordinary 14-second constraint. `--network --auto --repeated-pulses
--textured --rate=400000 --preference=balanced` with `--1080 --h264 --av`
repeats the textured comparison; run `ordinary` and `carrier` serially.
`--textured` changes only the synthetic picture. Set `CHROME_PATH` for another
installed Chromium binary. `--auto` extends the recovery observation; product
code owns all adaptation. Results go to ignored `build/browser-local-pool`;
summarize with `node scripts/browser-local-pool-summary.mjs <result.json>`.

For each viewer, `maxGapMs` measures gaps in callback delivery within a
window. `maxPresentationGap` uses the browser's [frame submission
timestamps](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
and assigns the complete interval to the window containing its end.
`crossingPresentationGap` keeps the longest such interval that began before
the window. Both can describe the same pair of frames. Check `crossedAtMs`
before attributing a stall to a change at a window boundary.
Only consecutive frame numbers from one observed live track in the same
visible segment qualify. Missing evidence gives a null value. A receiver
track may outlive its upstream source. These measurements cannot establish
when pixels reached the display.

For `carrier: true` edges, `rawEncoderSize` (formerly `output`) and QP
describe the small carrier. Use `details` for the sender's picture metrics
and `receive` for the size decoded by that viewer.
Video deltas require two reports from one unambiguous stream with advancing
[statistics timestamps](https://www.w3.org/TR/webrtc-stats/#dom-rtcstats-timestamp).
Missing counters, resets and changes of stream or codec leave the affected
values null. The interval mean uses the change in
[QP sum](https://www.w3.org/TR/webrtc-stats/#dom-rtcoutboundrtpstreamstats-qpsum)
per newly encoded frame. It requires matching positive frame dimensions and
an unchanged resolution change counter when available. The counter alone
missed observed changes in Chrome 160. A resize and return between samples
can still go undetected. Browser diagnostics also require a reported encoder
implementation and media source. The offline probe can compare a single RTP
stream when both reports omit the implementation, without establishing
encoder identity. Neither mean reproduces the encoder's internal filters.

Older captures without report timestamps still show observed
dimensions and presentation, but cannot establish these intervals.
A successful process exit does not establish visual or performance parity.
`--display` captures only the isolated probe tab and records actual
source-frame sizes; its receiver observations establish frame progress, not
glass-to-glass latency or audiovisual offset, and the summary suppresses those
values. `--quiet-start` requires a decoded frame before the source animation
starts.

## Primary References And Remaining Boundaries

- [W3C Encoded Transform](https://www.w3.org/TR/webrtc-encoded-transform/#stream-processing)
  enforces standard frame owner and order. The selected legacy API is a
  different available API boundary, not a feature flag relaxing those checks.
- [Chromium M152 encoded frame](https://raw.githubusercontent.com/chromium/chromium/152.0.7977.82/third_party/blink/renderer/modules/peerconnection/rtc_encoded_video_frame.cc)
  supports copy construction with validated RTP timestamp metadata.
- [Pinned WebRTC transform delegate](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/modules/rtp_rtcp/source/rtp_sender_video_frame_transformer_delegate.cc)
  reconstructs copied native frames; internal capture and presentation timing
  is not wholly preserved. Current negotiated VP8/H264 connections lack generic
  dependency-descriptor extensions, so no frame-ID mapping was added.
- [Chrome timer throttling](https://developer.chrome.com/blog/timer-throttling-in-chrome-88/)
  explains why a JS canvas timer is not a reliable hidden-page media clock.

The [RTCEncodedSource proposal](https://chromestatus.com/feature/5177374353260544)
was not exposed by the installed Chrome 152. No future API, feature flag, Browser
cross-level encoded passthrough or public-network performance guarantee is
assumed.
