# WebRTC Adaptation And Encoder Reuse

The [network model](./channel-network-design.md#implementation-boundary) owns
current 3.0 behavior. The first sections record Rust representation boundaries
and measured worker behavior. The [pinned libwebrtc review](#pinned-baseline)
and the controls after it describe 2.x C++/Go work under
[ADR-0013](../adr/0013-embedded-node-local-media.md) unless a control says it
used the Rust path. The full 2.x record is the
[published copy](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/research/webrtc-encoder-pool.md).

## 3.0 H264 Profile Compatibility

The [network model](./channel-network-design.md#implementation-boundary) owns routing,
source lifetime and automatic adaptation. This section owns the profile and
representation extension; it does not expand support to other codec families.

OBS initializes its selected encoder before connecting. Its WHIP adapter calls
`addH264Codec` without the encoder's profile, then applies the SDP answer to its
transport without reconfiguring that encoder. A Baseline answer therefore cannot
make an existing High encoder produce Baseline. The complete input SPS supplies
the actual encoded format. [OBS 33.0.1 source](https://github.com/obsproject/obs-studio/blob/33.0.1/plugins/obs-webrtc/whip-output.cpp)
owns that upstream behavior.

Current local input accepts 8-bit 4:2:0 H264 Baseline, Main and High, not
High 10. Windows uses the [Media Foundation H264 decoder](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-decoder)
with NV12 output; its supported profiles do not include High 10. OBS NVENC can
[force High 10 for P010 input](https://github.com/obsproject/obs-studio/blob/33.0.1/plugins/obs-nvenc/nvenc.c#L458),
even when another profile was selected. Stop streaming, select NV12 (8-bit 4:2:0)
in OBS Advanced video settings and H264 Baseline, Main or High in streaming output,
then restart. Automatic compatibility covers supported 8-bit profiles; the WHIP
answer cannot downgrade a running High 10 encoder.

Each complete-AU representation owns its actual codec/profile. The source exposes
its original representation; each output retains its negotiated formats and
payload mappings. Incoming SDP, expected encoding eligibility, actual SPS and
downstream capabilities remain separate facts. The expected encoder format admits
an encoding attempt; the produced H264 SPS establishes that feed's actual format.
A new local encoder supplies SPS and PPS before its first IDR. Starting or
replacing an encoder uses this same independent-frame check, and a rejected
replacement leaves the existing producer running.
Piik reuses str0m's `CodecConfig::match_params` for H264 profile and
packetization matching. A matching receiver gets the original bytes; a required
compatible representation uses the existing decoder and encoder pool. Every
output sends the payload type of the representation it actually selected, and a
profile change does not relabel queued frames.

This follows [mediasoup's producer/consumer codec matching](https://mediasoup.org/documentation/v3/mediasoup/rtp-parameters-and-capabilities/)
and [LiveKit's separation of WHIP forwarding and transcoding](https://docs.livekit.io/transport/media/ingress-egress/ingress/transcode/).
Codec negotiation does not perform conversion. Piik retains its platform encoder
adapters and actual runtime capability/failure results within the existing
transport graph.

An ordinary Native peer connection without H264 derivation negotiates the common
Constrained Baseline representation. A capable upstream App therefore converts
before the source enters a forwarding-only Server or Native transit node. This
keeps conversion with a source owner that can provide the compatible output.
Isolated local OBS input retains the full supported input profiles.
The current SDK config applies in both directions, so those connections negotiate
Constrained Baseline for both reception and forwarding.

The peer offer leaves payload type 109 free for Firefox to add Opus after
receiving video. The SDK's default uses it for H264 retransmissions, which
would give one number [two meanings in a bundle](https://www.rfc-editor.org/rfc/rfc9143.html#section-9.1.1).
The tested Browser and Native offers have no shared free slot in 96–127.
The peer uses an [available lower number](https://www.rfc-editor.org/rfc/rfc5761.html#section-4)
for this retransmission. Local input keeps the SDK defaults.

Forwarding cost, configured quality limits and the encoder's current allocation
have different owners. Observed input bitrate is the cost of those original
bytes, not a maximum for a compatible encoding. The publication's explicit
`VideoSettings` remains the quality authority; absent external settings remain
absent. An admitted conversion without a configured ceiling keeps SDK discovery
open across quiet input. Its encoder still receives a finite transport allocation,
even when the original's cost would fit. Before feedback, the existing SDK startup
value seeds the encoder; it is never reported as measured capacity.
Paused, muted, rejected and retired conversions withdraw that discovery demand.

Allocation retains relative weights and selected-before-optional admission. Capped
relative redistribution follows [libwebrtc's allocator](https://webrtc.googlesource.com/src/+/c8e422dde9fd36e50fd8ca3e4267cf05a2b49852/call/bitrate_allocator.cc):
ordinary forwarding retains its observed-cost cap; a required conversion uses
only an explicit configured ceiling, when present, and otherwise the available
connection allocation.

### Large H264 Reassembly

A December 2026 local control replayed FFmpeg-decodable 3840×2160 H264 through
Chrome 156.0.8078.80 directly and through the Native service. The compared
streams had the same profile and level: negotiated `42e01f`, with actual
`42c033` SPS. This tests observed delivery, not negotiated level-5.1 support.

Chrome's default H264 level is not a measurement of its maximum decoding
capability. The matching [Blink factory](https://chromium.googlesource.com/chromium/src/+/refs/tags/156.0.8078.80/third_party/blink/renderer/platform/peerconnection/rtc_video_decoder_factory.cc#63)
uses 720p30 to query hardware support and derive Level 3.1; its software formats
also default to 3.1. The [software encoder](https://webrtc.googlesource.com/src/+/19576e37870bfe5a0a910a32f98ff411f722f43a/modules/video_coding/codecs/h264/h264.cc#129)
reads the negotiated packetization mode, while [OpenH264](https://github.com/cisco/openh264/blob/9547f96ea5c47f4d465d97b07264b997ecc4b4b6/codec/encoder/core/src/au_set.cpp#L526-L538)
raises the SPS level to fit the actual stream. Piik retains its existing
profile/packetization admission: a strict 3.1 gate would reject the small 4K
frame that played successfully below. This practical interoperability does not
remove the declared-level discrepancy or establish real-time device performance.

A matched-level control on the same Chrome version could not negotiate Level
5.1: both endpoints rejected `42c033` in codec preferences, and a Level 5.1
offer received a genuine `42e01f` answer. No matched-level media replay followed.

| Access unit | Observed result |
| --- | --- |
| 633,769 bytes | Decoded and presented through both paths. |
| 2,786,375 bytes | Native forwarded it, but neither Browser path recorded a complete frame. |
| 4,634,907 bytes, including a 4,634,298-byte IDR NAL | Neither path presented it. The single NAL also exceeds locked rtc-rtp 0.21.2's 4 MiB FU-A reassembly bound, before Piik's complete-AU admission; the run did not identify that bound as the first loss. |

One follow-up changed only the viewer's generic WebRTC packet-buffer maximum
to 4096 slots. The same 2,786,375-byte input then produced complete, decoded
and presented frames. The matching [receiver source](https://webrtc.googlesource.com/src/+/19576e37870bfe5a0a910a32f98ff411f722f43a/video/rtp_video_stream_receiver2.cc)
uses a 512-slot initial buffer and 2048-slot default maximum.

Single-frame controls subsequently retained that default. For the
2,786,375-byte frame, all 2351 media packets observed at the Native UDP output
matched Chrome's post-SRTP input in order, without gaps or duplicates and with
only the final marker set. A separate Browser-to-Browser control matched all
2383 packets from its different payloader. Each receiver logged a generic
packet-buffer clear near its 2049th incoming packet and produced no complete
target frame. Log timing cannot identify the exact triggering packet, and
post-SRTP receipt does not trace every buffer insertion. These controls locate
the failure after complete transport receipt; they do not establish the cause
of the separately reported beta.129 freezes.

Offline Native packetization of the three inputs spans 536, 2351 and 3910
sequence numbers; the middle span now also has the live output measurement.
Native's incoming path uses a 4096-sequence window before the SDK's FU-A and
Piik's complete-frame bounds. The failed middle frame already passes Piik's
admission, so removing that byte limit cannot repair this observed Browser
failure. Production handling must work without requiring viewers to change
their Browser's packet-buffer setting.

Windows controls reuse `derived::Producer` and `Encodings` per output.
Genuine High-profile WHIP input and Constrained-Baseline-only negotiation
selected hardware derivation without a test override. Stock MF and a 1.2 MB
HRD experiment each received 162 source IDRs above 2048 packets; all target
frames fit Chrome 156's default packet buffer. HRD reduced the largest target
from 1380 to 762 packets, but presentation stayed near 7.3 fps and the longest
active-source gap near 4.43 seconds. Both resumed on the same worker and
output. An experimental compensated-mean bound was never reached, so this
control establishes neither a benefit from that bound nor improved cadence.

HRD alone still produced oversized output in earlier forced-derivation
controls; it is not a portable per-frame guarantee. Allocation exceeded the
SDK startup estimate, so a permanent 300 kbps ceiling does not explain these
controls. That experiment forced encoder rates above the RTC allocation. A
follow-up measured 28.4 Mbps of encoded output against a 12.5 Mbps average
grant, with 12.7 Mbps admitted. Substantial transport waiting is consistent
with normal pacing under that mismatch. Independent replay of the queue's
input and output records accounts for unread frames replaced by keyframes or
rejected while awaiting recovery; it does not establish IPC loss.

The earlier overflow path retained a decodable prefix while rejecting new
deltas, delaying the active consumer's next keyframe request. The reader now
clears that unread backlog and wakes the consumer at overflow. It skips some
decodable frames while preserving the in-flight frame and original timestamps.
Focused queue checks verify prompt recovery requests; improved receiver
presentation is not yet established by this correction.
Receiver timeout correlation does not establish why Chromium withholds a
specific complete frame. Its receive-side render/decode timing, not a
consecutive RTP timestamp jump alone, determines that decision.

A separate stock beta.137 control used real OBS NVENC H264 at 1080p60 and
8 Mbps with ordinary allocation. OBS reported 60 fps and no skips, while the
Host preview and independent Chrome 160 Viewer simultaneously paused for about
1.27 seconds. Both received more frames while decoded counts held. Source
packet timing and actual original/derived bytes were not captured, so the
shared cause remains open. Same-profile selection and sustained delivery
remain open too. PLI alone does not establish a conversion trigger, and no
experimental rate or buffer setting is adopted.

A later control with the queue correction and temporary selection traces had
no overflow and a smooth Host preview, but the Viewer paused for 1.86 seconds
near its return from derived Baseline to original High H264. Both initial
representations had presented. Native accepted the traced return AU as an
independent picture and packetized it, but its RTP timestamp was never presented; playback
resumed two source seconds later. Full transport admission, received parameter
sets and decoder acceptance of that AU remain unmeasured. This separates the
observed return stall from queue overflow without establishing its cause.

### Codec Interoperability Boundary

Prefer compatible output at the sender and reuse encoded data before considering
conversion. The table lists the owners for codec selection and reuse.

| Existing owner | Responsibility |
| --- | --- |
| Source adapter | User intent, actual input format and whether the sender can select another format before encoding |
| RTC transport and Output | Negotiated receive formats, payload mapping and the SDK's network allocation |
| Video and Layers | The format of each actual encoded representation and its reusable access units |
| Frames and Encodings | Source-frame reuse and the outputs needed by existing consumer demands |
| Decoder and encoding worker | Supported concrete configurations, execution, failure and joined retirement |
| WatchMedia and its Browser player | Container playback and local decoding of an online source's original bytes |

Codec family, bit depth, profile, packetization and colour are distinct format
properties. A sender's declaration, a local encoder's availability and a
receiver's successful playback are different facts. Keep each capability at the
operation that consumes it; a global codec-support boolean cannot represent them.

Use the original compatible representation or an already available source layer.
For a configurable source, prefer selecting a compatible representation before
encoding. For an unsupported new codec family or bit depth, expose the format
and required action when neither is possible. A new conversion path extends the
existing 8-bit H264 profile conversion's ownership: decode once, share Frames,
and retain each output's quality allocation and encoding lifetime. Compatible
outputs continue to reuse encoded data.

Stock OBS cannot be reconfigured by a WHIP answer today. Its public
[preferred video format API](https://docs.obsproject.com/reference-encoders#c.obs_encoder_set_preferred_video_format)
offers a possible sender-side path: convert raw input for the streaming encoder,
then encode once. It also needs a compatible encoder profile and must preserve
independent recording and explicit user format choices. Correct SDP advertisement
and automatic encoder selection are separate upstream changes. Respect WHIP's
[non-ICE renegotiation boundary](https://www.rfc-editor.org/rfc/rfc9725.html#section-4.3.3).

OBS supports [simulcast input layers](https://obsproject.com/kb/whip-streaming-guide#simulcast),
but Piik's external-input adapter currently admits only its first SSRC and
does not populate `Layers`. Ordinary pooled layer selection is not evidence
that OBS simulcast ingestion is supported. Piik also sends upstream keyframe
requests; OBS 33.0.1's [WHIP video handler](https://github.com/obsproject/obs-studio/blob/33.0.1/plugins/obs-webrtc/whip-output.cpp#L235-L249)
does not register a PLI-to-encoder keyframe callback, so an immediate publisher
response is unverified. Neither limitation explains the single-layer controlled
stall above, which continued receiving independent source pictures.

Native separates the input format from the requested output encoder
family and its positive bitrate allocation at the existing `Decoding`/`Encodings`
boundary. A capture source owns its available candidates under the user's
current mode. The local producer resolves pending requests against that source
before applying them, so an older Auto request cannot undo a manual choice.
Compatible supply is forwarded; encoding workers are reused by family and
allocation. The first access unit establishes the actual output format.

Additional formats extend those owners without a new source registry or a
second scheduler. Hardware/software execution recovery stays with the worker;
congestion control stays with the RTC SDK. Original-byte website playback does
not imply Native RTP, decoding or encoding support for that codec. P010-to-NV12
conversion alone is not HDR tone mapping.

For a [legacy picture trial](../standards/media-quality.md#codec-decision),
an App can request a declared upstream representation for its participant's
own page. The first-release scope requires that page to be the source's only
active or requested reader behind the App; forwarding advanced pictures to
other participants remains later work. Native received representations share
the existing Source lifetime. Their family is explicit in the Track binding,
and reversible SDP direction carries demand. Only an independent access unit
establishes the received format. Presentation proof stays on the App-to-page
leg, with the compatible picture and independent audio retained during a trial.
The received representation shares the matched compatible feed's source clock;
each SSRC uses its own sender report to correlate its RTP timestamps. Failed
publisher options belong to the existing output and source generation.

A Windows Native publisher-to-App-to-Chrome 156 control presented H264 and
switched to AV1. During five seconds after promotion, both upstream H264
layers stopped advancing and reported zero send rate; AV1 admitted 150 access
units. Adding another compatible reader behind that App restored H264 and
stopped AV1. Removing that reader allowed AV1 again. Manual withdrawal then
restored a fresh H264 picture in 636 ms on the promoted track, MID and SSRC.
Opus continued on its own unchanged track and SSRC throughout. Reversible SDP
direction carries the compatible demand; an ordinary layer selection restores
the picture on a fresh independent frame.

A Browser publisher-to-App-to-Chrome control also presented H265. Across
five seconds after promotion, neither upstream H264 layer added frames, packets
or bytes, while H265 and Opus continued. Adding another compatible reader
restored H264 presentation on both pages; the original page retained its video
track, MID and SSRC and its independent Opus track. The advanced section became
inactive until publication teardown. Carrier return and the former CPU-triggered return used the same live
cross-encoding freshness rule as other switches: encoders can complete an
independent frame at the same or slightly earlier source time. A paused input
still requires a newer source frame. Constrained-uplink behavior and remaining
platform acceptance stay in [TODO](../todo.md#now).

A Chrome 156 control paused an AV1 media section through ordinary SDP direction
changes while H264 and Opus continued. Resuming the same section produced an
independent frame and fresh presentation on the same MID, SSRC and track. This
establishes the Browser-to-Browser actuator, not Native admission. A separate
trackless control retained its declared stream identity through pause and resume
before attaching media. Both sections advertised AV1 after the receiver's
reoffer: an allowed codec list alone does not identify a representation's role.
[SDP direction changes](https://www.rfc-editor.org/rfc/rfc3264#section-8)

An isolated Windows AV1 control used adapter-bound hardware
[MFTEnum2](https://learn.microsoft.com/en-us/windows/win32/api/mfapi/nf-mfapi-mftenum2)
enumeration and real NV12 GPU samples. One 1080p60 Main 8-bit 4:2:0
configuration produced 180 AUs in three seconds, all recovered by an
independent libaom decoder with unchanged timestamps, at 5.884 Mbps for a
6 Mbps request. This proves that hardware configuration, not product codec
admission, mixed-capability forwarding, end-to-end latency or codec efficiency.

A follow-up with generated GPU frames supplied one AV1 and one H264 encoding
to three RTC receivers. The second AV1 receiver reused the existing Video and
worker through normal demand reconciliation; all three independently decoded
their streams. One controlled PLI was traced through its forced input PTS,
encoded AU, both AV1 outputs' actual RTP identities and receiver markers.
Both receivers cold-decoded from that AU and matched the full-stream suffix.
The experiment supplied the initial two-codec representation set; it does not
establish automatic codec creation, different-budget reuse or field-network
recovery.

Each output reader retains a decodable frame prefix while the SDK paces its
packets. A new independent picture supersedes unconsumed older frames. The
reader shares the existing access-unit byte allowance across queued frames,
while preserving space for any two legal access units. If another delta exceeds
that allowance, it discards the unread chain and wakes the active consumer to
request an independent picture. It neither interrupts an AU already being sent
nor makes an idle producer request keyframes. Other readers keep their own
progress. SDK congestion control and writable waits remain unchanged.

A generated high-detail OBS/NVENC H264 1080p60 control reproduced the old
two-frame queue's recovery loop: 3,705 complete input frames yielded only
50 decoded frames in 61.699 seconds. With the earlier byte-budget policy, input and output
both advanced by 3,632 frames over 60.536 seconds, with no reader overflow or
Browser freeze. The control used Native `0cc7ae0e1` plus the reader change and
the beta.120 Web bundle. Visible presentation still had brief keyframe gaps,
up to 152.7 ms; field acceptance remains separate.

With AV1 selected manually, Windows capture can nominate a hardware AV1
encoder on the capture adapter. A positive bitrate allocation can start an encoder for a viewer. The pool shares
its output with compatible readers and stops it when the last reader leaves.
A manual AV1 lock starts in AV1. With the legacy `av1` preference,
Windows can use spare allocation to try a Main profile AV1 representation
above a receiver's declared level or tier. The
browser must decode and present that candidate on its own track before the
Driver retires the incumbent video. The selected representation and its
receiver proof belong to one output. Its MID retains all negotiated formats.
The pool may move that output to another worker for the same capture and actual
format, adopting its first independent access unit before transferring the proof.
Changing codec mode or rebuilding an encoding for new quality settings
releases the old proof and allows a compatible keyframe on an already
negotiated PT. A fresh AV1 upgrade requires its own presentation proof.
Promotion retains the source's attempted status: if that encoder fails, the
ordinary video can resume without repeatedly nominating the unchanged source.
A candidate whose allocation was withdrawn before promotion can be tried again.
Windows MFT and Chrome 156 exercised AV1, manual H264 on the same MID, and
a second AV1 upgrade with moving 1080p input. Audio and a second H264 viewer
continued through the changes. If the trial fails, the viewer keeps the incumbent video.

With HEVC selected manually, Windows can nominate adapter-bound hardware HEVC for compatible ordinary
peers. The supported form is Main profile, Main tier, 8-bit 4:2:0 with in-band
parameter sets. A receiver's negotiated ceiling and the configured source
determine the worker level before its current bitrate grant is applied. The
actual format comes from the SPS referenced by an independent picture; a VPS
may describe a higher level. The existing output admission checks each changed
format. Local WHIP input continues to negotiate H264.

An actual 1080p30 MFT worker retained Main-tier Level 4.1 and frame delivery
through a 5-to-15-Mbps grant increase. Through Linux Server/Native forwarding,
Chrome decoded VPS level 4.0 with an active level-3.1 SPS. A level-3.1 viewer
received no additional media during a level-4.0 SPS segment and resumed on the
same MID and SSRC when the compatible format returned. An invalid HEVC offer
still negotiated H264 and Opus. Missing HEVC profile, tier and level use
[RFC 7798's defaults](https://www.rfc-editor.org/rfc/rfc7798.html#section-7.1)
at the SDK's codec-aware parser, preserving explicit invalid values as refusals.

Earlier High-tier output was not accepted by the tested Chrome 156 RTP path;
the tested WebView2 158 did not advertise HEVC RTP. These controls establish the
implemented Main-tier path on the tested hardware, not broad device coverage
or an efficiency ranking against H264/AV1. Remaining field work stays in TODO.

A Native encoded feed keeps its first announced format as its admission envelope.
Later AV1 or HEVC keyframes may use a lower level or tier within that envelope;
an expansion still fails at the producer. The pump reuses the feed's directional
compatibility check instead of requiring identical format parameters. AV1
reception applies the same operating-point relation per picture, retaining its
negotiated bound and initial keyframe requirement. This
follows the receiver bounds in the
[AV1 RTP offer/answer rules](https://aomediacodec.github.io/av1-rtp-spec/#usage-with-the-sdp-offeranswer-model)
and [HEVC offer/answer rules](https://www.rfc-editor.org/rfc/rfc7798.html#section-7.2.2).
Incoming representation replacement and scoped advanced-format trials retain
their separate owners. The Native regression retains one AV1 feed through
Main/9/1 → Main/9/0 → Main/9/1 and rejects an expansion from Main/8/0;
the HEVC check retains its announced level through a compatible reduction.
The packetizer-to-receiver check covers compatible AV1 changes and refuses an
inter frame whose new sequence exceeds the feed's announcement.

### Rust Worker Cadence Control

The Rust Windows worker with owned 640 × 360 textures, H264 at 4 Mbps and a
120 fps producer delivered 120 frames every second after startup in both Auto
and Software, with no budget drops: there is no fixed 60 fps limit in that
low-load path. A Native-to-Chromium session through the production RTP sender
decoded 120.09 fps from the same kind of source. Window capture and display
refresh need a physical check.

A single run of each Windows encoder at 1920 × 1080, 30 fps and 6 Mbps on
synthetic text and motion (Ryzen 7 9700X, RTX 4070 SUPER), excluding the first
second:

| Common post-startup sample | Hardware H264 | Software H264 | Software VP8 |
| --- | ---: | ---: | ---: |
| Worker CPU over approximately 3.97 s | 187.5 ms | 1562.5 ms | 1703.1 ms |
| Source PTS-to-parent AU receipt p95 | 6.60 ms | 5.39 ms | 12.99 ms |
| Decoded luma PSNR against matching NV12 | 57.00 dB | 54.56 dB | 53.14 dB |

Worker CPU includes worker and driver work
([GetProcessTimes](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-getprocesstimes)).
Keyframe counts differed and none used the full bitrate, so this compares
actual presets, not an equal-quality ranking. Hardware used far less CPU;
Software H264's slightly lower latency came with more CPU and lower fidelity.
The control gives no reason to change automatic encoder selection or to infer
benefit under game contention.

Delaying the GPU-copy handoff, the encoder adapter or consumption of completed
AUs each produced raw-frame credit gaps and low output cadence, so neither
symptom identifies encoding pressure. Stage timing therefore separates
capture/copy, codec service and downstream waiting, and a Software benefit
needs complete input-to-AU delivery compared under the same contention. The
explicit Software choice and typed `E_FAIL` recovery are unchanged.

A paired 1080p30 control with moderate same-adapter rendering contention
delivered all steady-state frames with hardware and software H264. Source-to-AU
receipt p95 was 4.685 ms and 5.210 ms respectively; rendering cost was similar.
A software-path outlier occurred before conversion, not in encoding. This
instrumented, generated-input control does not justify automatic software
selection under load. A higher-contention ABBA control reached 83% median
GPU utilization, with peaks up to 95%. All four runs delivered their steady-state
frames; hardware p95 remained below software, whose GPU readback wait increased.
These synthetic controls do not establish the result for saturated game capture.

The following software AV1/H264 controls measured the former Auto nomination
and CPU-triggered return. Current codec selection follows the
[media-quality standard](../standards/media-quality.md#codec-decision).

A Windows software AV1/H264 control on `8959accf1` used the Ryzen 7 9700X's
ordinary multicore scheduling, a background transcode and a real Chromium
receiver at 720p30 and 4 Mbps. In the final 45 seconds, H264 reduced encoding
p95 from 15.24 to 1.75 ms, but both formats presented about 30 fps with a
41.7 ms presentation-interval p95 and no new freezes or decode drops. Both
processing estimators completed warm-up; neither reported CPU limitation.
This workload supports keeping the already-presented AV1 picture. It does not
establish a switching policy under sustained CPU saturation.

A matched software control with six continuous background video exports did
saturate the same machine. In the final 45 seconds, AV1 presented 7.38 fps at
990×556, while H264 presented 20.19 fps at 1280×720. Encoding p95 was 77.08
versus 16.91 ms; output waiting remained below 0.02 ms. H264 had more recorded
freezes despite its better cadence. The AV1 worker reported sustained CPU
limitation, but its pixel reduction restarted estimator warm-up. This supports
considering the cheaper compatible codec under software contention, not a
switching threshold or a claim that all freezes improve. The runs used separate
outputs, without a live codec change. The tested Auto mode with explicitly selected
Software could offer AV1; default Windows execution instead nominated an
adapter-bound hardware AV1 encoder. This software comparison does not establish
a policy for that hardware path.

A real Windows/Chrome receiver control then returned a presented software AV1
output to its negotiated H264 floor on the same MID and SSRC, with the other
H264 output and Opus continuing. It supplied the encoder's limitation counters
at the existing Browser policy's 40-second boundary; encoding, RTP delivery,
decoding and presentation were real. The selected reader switched at a fresh
H264 independent frame and retired its observation on source, settings, encoder
or connection changes. This verifies that transition, not a new optimal
threshold, hardware switching or downstream decoding cost.

A mixed-provider control at `424f50d74` ran real software AV1 beside hardware
H264 after an injected AV1 hardware-child failure. At 720p30, six background
exports reduced both encoded outputs below source delivery. AV1 reached
120 samples after 20.9 seconds, then ran over 87 more seconds without a CPU
restriction or a return request. Source cadence and codec service alone did
not explain the slowdown. The
reader's presented state was supplied by the fixture; no receiver was measured.
This does not establish a successful CPU-return policy or spare capacity.
Fixture SHA-256:
`f3ff94b33e1b555017f89041249a67edbeedf8eb2d9985622fb7ddea8c27bcf1`.

A per-frame QPC trace on the same production code joined every stage for
858 AV1 and 972 H264 output frames during a 90-second loaded window. Source
delivery was 27.81 fps; output was 9.53 and 10.8 fps. Waiting from completed
encoding to the child's AU dequeue reached 227.17 and 142.83 ms at p95.
The command-handling wait reached 80.96 and 72.59 ms. Texture allocation and
the queue insertion call were small; insertion is separate from residence.
A subsequent trace matched Read admission, output generation and raw-frame
credits. In 233 of 235 long AV1 waits and 79 of 90 long H264 waits, the Read
was admitted before the AU entered its queue. A NeedFrame write then began
after both were ready. Most delay was therefore inside the child's serialized
reply writer, not absent read demand. Usually one grant overlapped the wait;
continuous-request starvation was not observed. These observations do not
support changing texture ownership or codec thresholds.

Two alternatives were discarded. Adding
[Tokio BufWriter](https://docs.rs/tokio/1.54.1/tokio/io/struct.BufWriter.html)
while retaining every message flush reduced write time but worsened total
delivery in the loaded control. Giving already-demanded AUs priority over raw
grants removed most long queue waits, but delayed raw supply: before either
arm changed its 720p geometry, AV1 cadence fell from 7.95 to 5.03 AUs/s.
Neither control measured receiver presentation. Shorter queue waiting alone
is insufficient evidence for changing the scheduler.

The accepted correction keeps the existing priority and coalesces a raw grant
with an already-ready, authorized AU header. The two wire frames remain separate;
only their small headers share a write, followed by the unchanged AU payload.
An independent grant still flushes immediately. No new queue, timer or scheduler
is needed.

In the loaded mixed-provider control's equal-geometry window, AV1 delivery rose
from 6.42 to 15.85 AUs/s and H264 from 7.48 to 29.82. Source-to-consumer p95 fell
from 333 to 126 ms and 310 to 23 ms respectively, with raw grants also advancing.
The treatment subsequently attributed sustained CPU limitation and returned to
the hardware alternative on a real independent frame. Realized CPU allocation
and later geometry differed between the sequential arms, so these measurements
do not isolate a speedup. The fixture supplied the reader's presented state;
there was no independent Viewer or presentation measurement. Focused worker
checks cover grant/header order, complete payload bytes under a slow reader,
standalone grant flushing, encoder completion and failure, and a broken pipe.

A loaded Windows App control joined real CPU-return observations to actual
Chrome 156 presentation. It used a generated 720p30 source, six background
exports, Auto format/execution and an injected AV1 hardware-start failure;
CPU counters and presentation acknowledgments came from the product. The
Host self-view's output accumulated 40,664 ms of software AV1 CPU limitation.
Native admitted an NVIDIA hardware H264 independent frame 476 ms after the
return request. Chrome reported H264 decoding 146 ms later, on the same MID,
SSRC and track, followed by 151 visible selected frame callbacks. The active
App archive confirmed that output's hardware encoder and 4 Mbps allocation.

The independent Viewer continued presenting software AV1 at 10.54 fps. It
joined the advanced picture later and moved between workers; its last
continuous CPU observation accumulated 36,183 ms before the run ended,
below the unchanged 40-second threshold. Both readers ultimately observed
the same worker, but each return observation started at its own current
baseline. The source delivered 29.50 fps under the load. This control proves
output-specific return through presentation, not a performance advantage
between codecs or broad hardware coverage. Earlier failure-triggered and
unlabelled returns were insufficient evidence of that path. Presentation
cadence alone remains insufficient to change the CPU policy.

A follow-up return/stay control reached the real CPU boundary in both arms.
Both Host baselines presented 766×430 AV1. Returning to H264 produced mostly
1280×720 frames, but the next 20 seconds had 9.65 visible fps and 3.072 seconds
of recorded freezes, against 11.90 fps and 0.468 seconds while staying on AV1.
Neither arm lost RTP packets. Source supply, realized CPU load, the other
Viewer's earlier codec history and subsequent worker allocations differed;
this is not an isolated codec-cost comparison. The longest visible pause
coincided with a reader changing H264 workers while the original worker still
served another viewer with a higher grant. The trace does not establish whether
that worker still fit the Host's reduced grant; the implementation retains an
incumbent that fits until the replacement's independent frame. Larger delivered
frames do not by themselves establish a playback benefit. This video-only
control did not isolate a sustained playback benefit.

A separate H264 control joined the reader's actual fit decision to worker
startup and Chrome presentation. During one imposed grant window, neither
incumbent fit at the two required selections; between them, the original feed
was reselected and delivered an independent frame. The delivered replacement
used the same NVIDIA H264 provider and 720p geometry. Selection to first RTP
admission took 1.670 seconds, including 684 ms waiting for a usable raw frame
and device and 456 ms configuring the encoder. Once encoded, the frame reached
the RTP writer in 2 ms; its matching Chrome callback followed a 1.507-second
picture gap. Parent raw-send timing does not isolate child receipt, and the
initial incumbent exceeded the pre-intervention grant too. This identifies a
cold-start cost without attributing it to the imposed cap or demonstrating
premature retirement of an eligible feed. It does not justify warm spares,
an allocation grace period or a CPU-return policy change.

A Linux x264 control found that a static refresh advanced ordinary frame
admission and skipped the next due capture; admission now uses raw capture
time, as the [media-quality standard](../standards/media-quality.md#framework-owned-adaptation)
states. A Windows D3D control confirmed that after access-unit backpressure
cleared, a requested IDR carried the newest texture at its original timestamp.

Linux libaom, x264 and x265 feed the same software-usage estimator from matched
input and output at the selected encoder's own pads. The src DATA probe runs
before the downstream
push, following [GStreamer's probe order](https://gstreamer.freedesktop.org/documentation/additional/design/probes.html#push-dataflow).
Only an unambiguous pair with matching running-time PTS on the same thread
supplies a duration; input reconfiguration discards a pending pair. This observes
element service elapsed time, including scheduling, rather than CPU time or the
subsequent parser and sink wait.

Linux hardware encoders use the same detector, with admission timing owned by
the input frame's `ReferenceTimestampMeta`. Matching output advances the existing
observation window; dropped inputs retain no separate pending record. Running-time
PTS identifies a frame across encoder segment offsets. Missing identity or timing
produces no new processing sample. The existing two-access-unit handoff records
actual full-queue waits, so samples spanning downstream blockage are retired.
The worker releases that handoff before destroying its pipeline.

GStreamer 1.28.3 verified frame identity and first-frame timing with x264 and
x265, including x264's timestamp offset. The x264 worker also retained its
source time, independent output under backpressure and stop. Hardware plugins
still need physical-device verification of their metadata propagation and load feedback.

A GStreamer 1.28.3 / libaom 3.14.1 paired control used identical 640×360 frames
and ten 60 ms downstream holds. The following frame's median pre-encoder wait
rose from 0.094 to 28.941 ms, while its encoder service median was 1.684 and
1.714 ms. All 110 steady frames matched in both arms. This supports the selected
boundary for that synchronous AOM pipeline.

A separate Linux Native control delivered H264 and then software AV1 to two
independent Chrome 156 viewers for 155 seconds. Both kept presenting AV1 without
recorded RTP loss. The main AOM worker's matched service median was 14.17 ms
and P95 was 40.08 ms; no observed worker accumulated CPU limitation. The run
therefore validates delivery and observations, but never reached the condition
for an AV1-to-H264 return or a comparison of its benefit.

An output-correlated control at beta.129's media revision exercised the return
with generated 720p30 input, Auto format and execution, and a 2 Mbps video
ceiling. Under CPU contention, the actual AOM worker's median service time rose
from 9.283 to 25.817 ms and reported processing overuse, without bandwidth
limitation or output-queue waits. The selected reader requested return after
40.989 seconds of accumulated CPU limitation and accepted an independent H264
frame. Direct Chrome playback retained its pair, flow, track, MID and SSRC,
decoded H264 and presented 19 further frames over the next 597 ms. An independent
H264 reader kept presenting and decoding generated Opus. This established the
worker-to-player handoff and short continuation in that revision.

Android measures MediaCodec processing from Surface submission through
the matching complete output. This follows WebRTC's
[submission-to-output observation](https://webrtc.googlesource.com/src/+/3710345e71ad3a7c1f4ed4efef152fd4fc24869a/video/video_stream_encoder.cc),
including encoder queue and scheduling time rather than inferring CPU load
from delivery cadence. Android's [Surface timestamp conversion](https://android.googlesource.com/platform/frameworks/av/+/a04f6995de2e469cfb3164d88cf8fe54701c9124/media/libstagefright/omx/GraphicBufferSource.cpp)
provides the exact microsecond PTS match. The actual MediaCodec provider's
software/hardware declarations determine eligibility and the
[processing thresholds](https://webrtc.googlesource.com/src/+/3710345e71ad3a7c1f4ed4efef152fd4fc24869a/video/adaptation/video_stream_encoder_resource_manager.cc).
Physical Android provider behavior under sustained load remains to be verified.

### Windows 4K H264 Over Time

On an RTX 4070 SUPER, neither worker VideoEncode time per second nor dedicated
GPU memory showed sustained growth over eleven measured minutes. This isolates
the Windows encoding path of [#614](https://github.com/TNTcraftHIM/Piik/issues/614).

A test binary on `36cc8aacc` published four precomputed 3840 × 2160 BGRA
textures through Native `Frames` with capture timing. Fixed text occupied the
upper half. A checkerboard below advanced through four phases at 60 Hz, taking
alternate phases at 30 fps. Each setting ran once in table order with a
12 Mbps target, 30 s warm-up, 660 s of measurement and 30 s of observation
after shutdown of the encoder. Auto selected one NVIDIA H.264 Encoder MFT
worker generation per run. All observed IDRs signalled 3840 × 2160.

Frame rate and bitrate use encoded access units received by the test process.
Arrows compare the first and last measured minutes. Memory is the mean
dedicated GPU allocation of the encoder process in each minute.

| Setting | Output fps | Output Mbps | Worker VideoEncode | Worker MiB | Parent 3D |
| --- | ---: | ---: | ---: | ---: | ---: |
| Maintain resolution, 60 fps | 59.64 | 5.415 | 40.71% → 40.84% | 155.27 → 153.67 | 0.76% → 0.71% |
| Maintain resolution, 30 fps | 30.00 | 3.094 | 27.63% → 27.18% | 151.67 → 152.47 | 6.65% → 6.70% |
| Balanced, 60 fps | 59.55 | 5.170 | 40.68% → 40.77% | 159.07 → 159.27 | 0.98% → 0.87% |

Windows GPU counters sampled the parent and worker separately at a nominal
1 Hz. Queries occasionally took up to 5.45 s. Engine percentages divide
cumulative running time by the actual counter interval. Each endpoint minute
had 60 readings spanning 59.98–59.99 s. At 30 fps the worker used less
VideoEncode time while the parent used more 3D time. These engines can
overlap and cannot establish total GPU load or power. Each worker exited
cleanly. All 29 parent samples starting one second after each join showed
zero dedicated GPU memory.

The Native fixture bypassed Windows Graphics Capture, preview, transport
and the viewer. Growth in a full sharing session or on the reported RTX
5080 remains an open question.

**Browser control.** Chrome 160.0.8195.45 sent the same four phases from
a canvas over loopback WebRTC. With H264, the 12 Mbps ceiling and maintain
resolution at 60 fps, the 660 s interval averaged 59.38 fps and 5.228 Mbps.
The primary GPU process spent 39.99% → 40.18% of each endpoint minute on
VideoEncode. Its dedicated memory went from 488 to 489 MiB and held near
489 MiB from minute three. One additional GPU process appeared in one
sample outside the counter set. The browser also decoded and displayed
the stream. Its counters cover more work than the isolated Native worker.

The receiver reported 13 [freezes](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-freezecount),
50–51 s apart, with zero reported dropped frames. Each coincided with a
keyframe or followed in the next one-second interval. The intervals fit
the default 3,000-frame keyframe spacing in Chromium's Windows
[D3D12](https://chromium.googlesource.com/chromium/src/+/160.0.8195.45/media/gpu/windows/d3d12_video_encode_delegate.cc#447)
and [Media Foundation](https://chromium.googlesource.com/chromium/src/+/160.0.8195.45/media/gpu/windows/media_foundation_video_encode_accelerator_win.cc#801)
paths. The browser did not identify the provider. The timing alone cannot
locate the stall or establish its cause.

**Keyframe delivery.** Follow-ups used the synthetic pattern
above or its frame sizes and packet counts. Browser runs used
Chrome 160.0.8195.45.

**Browser.** On loopback at 60 fps with H264 and a 12 Mbps ceiling,
Chrome reported three freezes per 127 measured seconds at both 1080p
and 4K, with and without a sender
[encoded-frame observer](https://www.w3.org/TR/webrtc-encoded-transform/#rtcencodedvideoframe).
No packet loss, retransmissions, PLI, FIR or NACK were recorded.
At 1080p, the three periodic keyframes were 533–557 kB. Each matched
a presentation callback by RTP timestamp. The gap from the preceding
frame's [last packet arrival](https://wicg.github.io/video-rvfc/#dom-videoframecallbackmetadata-receivetime)
was 724–768 ms. At 4K, each was about 743 kB. Their timestamps fell
between callbacks, so the 755–923 ms arrival gaps only bracket them.
[Local packet waiting](https://www.w3.org/TR/webrtc-stats/#dom-rtcoutboundrtpstreamstats-totalpacketsenddelay)
rose around these frames. The ceiling does not specify the pacing rate.

In Piik's sharing UI at 1080p60, H264 had three freezes
with Balanced at 8 Mbps and three with Clarity at 12 Mbps. At the same
8 Mbps Balanced setting, VP8 had two, HEVC three and AV1 none over
roughly 126 measured seconds. AV1 produced no further keyframe during
measurement. This repetitive scene cannot establish a codec ranking.

**Viewer buffering.** Two paired runs at 1080p60 with Balanced, H264
and the 8 Mbps ceiling changed only the viewing page's
[buffer target](https://www.w3.org/TR/webrtc/#dom-rtcrtpreceiver-jitterbuffertarget).
The pairs reversed the order. Each run measured about 124 s after 30 s
of warm-up. All four had three freezes. At 300 ms the total time frozen
fell from 1,749 to 1,012 ms and from 1,781 to 997 ms. Estimated median
capture-to-presentation delay rose from 64–65 to 314–327 ms. Audio also
waited longer. A single 700 ms run hid the freezes at a median delay
of 695 ms. Large packet arrival gaps persisted. Keep buffering optional
for viewers who can trade responsiveness for smoother playback.

**Controlled Native sender.** A fixture used one NVIDIA
H.264 Encoder MFT, Native packetization and loopback UDP to Chrome,
without desktop capture or room allocation. At 4K60 and 12 Mbps,
ordinary pacing produced two freezes totaling 450 ms. The two periodic
IDRs took 223 and 216 ms from worker output to final local UDP submission.
The next pictures waited 199 and 208 ms for SDK admission. Same-device
presentation changed pacing and estimate classification. Both IDRs
took about 12 ms there, with no freeze. Both runs decoded all 6,600 frames.

**In-memory SDK.** Six paired simulations used
[str0m 0.26.0](https://github.com/TNTcraftHIM/str0m/tree/18a3671eec07886f1fc415b09da80d77419fa969)
with two video streams and Opus on one connection. They modeled
per-stream admission and immediate delivery. Replacing the 680 kB
or 732 kB IDR with 9,600 bytes
reduced the next primary frame's wait from 502–583 ms to under 0.1 ms.
During each large burst, 16–18 sibling frames and 26–30 Opus packets
arrived. The model omitted codec work, OS queues and playback. These
controls do not justify bypassing pacing on remote paths.

## Pinned Baseline

The initial review used Chrome 152.0.7977.82. Its [DEPS][chromium-deps] pins libwebrtc
to `6f37672d358475cd17544121a12494da454d85fb`; WebRTC references below use that
revision, not a floating upstream branch. Source shows available mechanisms,
not which field trials or hardware encoder a particular runtime selected.

## Actual Control Ownership

```text
receiver transport feedback
  -> GoogCC: network target, pacing, probes, congestion-window updates
  -> Call / BitrateAllocator: per-media allocation
  -> RtpVideoSender: transport, RTP, packetization and NACK/FEC costs
  -> VideoStreamEncoder: layer rates and encoder feedback
  -> VideoEncoder: encode, SetRates, encoded callback
  -> RTP packetization / pacer -> network

encoded QP, bytes, drops and completion timing
  -> quality/bandwidth scaler and encode-usage resource
  -> ResourceAdaptationProcessor / VideoStreamAdapter
  -> source pixel/FPS restrictions -> adapted input / encoder reconfiguration
```

These are connected but different owners:

| Owner | What it actually decides |
| --- | --- |
| [Transport controller][transport] / GoogCC | Estimates network capacity and drives pacing/probing, not a pixel-size ladder. |
| [RtpVideoSender][rtp-budget] | Computes the video payload budget after transport and protection costs. Network BWE is not the encoder's payload target. |
| [SimulcastRateAllocator][simulcast-rates] | Allocates among configured layers with activation minima/hysteresis and temporal rates. It does not derive their dimensions from BWE. |
| [VideoStreamEncoder][vse] | Applies target/adjusted rates, optional overshoot correction, queue/frame dropping and encoded feedback. One instance has one resource-adaptation chain, not one complete controller per RID. |
| [Resource manager][resources] | Uses trusted QP and drops, or eligible bandwidth-quality scaling, plus encode-time pressure. These paths depend on actual encoder capabilities and configuration. |
| [VideoStreamAdapter][video-adapter] | Requests fewer pixels or FPS according to degradation preference and resource constraints; a pre-encoded fixed tier is not required. |

For example, the adapter can request at most 3/5 of the current pixel count or
reduce FPS to 2/3 under the corresponding preference. These are upstream rules,
not Piik constants. The default [encoder minimum][encoder-api] is
320x180 pixels and can be overridden; no universal 108p floor is established.
VP8's [libvpx adapter][vp8] disables libvpx internal resizing because WebRTC owns
that work outside the codec. Turning on libvpx resizing alone does not restore
the omitted control chain.

### Motion And Simulcast Are Not Synonyms

Piik's `motion` hint becomes `kFluid` in the [Chromium sink][chromium-hint].
[VideoRtpSender][sender-hint] then sets `is_screencast=false`; this follows the
realtime-video path even for display capture. Explicit degradation preference
still has precedence over the hint's default, so display capture does not
necessarily use WebRTC's special screen-content policy.

At this pin, the [media engine][media-engine] permits its automatic quality
resizing path only when eligible and there is one configured SSRC or one active
stream. Multiple active simulcast outputs therefore do not each acquire an
independent version of that resizing path. The [simulcast encoder adapter][simulcast-encoder]
coordinates per-output codecs, rates, scaling and keyframes; it is not a pool
across independent PeerConnections. Adding a third preset cannot establish parity.

## Where A Pool Can Fit

[VideoEncoderFactory][encoder-factory] is a native injection point: its
`Create(env, format)` returns a VideoEncoder without a source identifier, and
Browser JS does not expose it. Source identity cannot be guessed from
dimensions or timestamps; a full-chain native integration is a dependency
decision.

[EncodedImage][encoded-image] permits shared immutable payloads. Correct reuse
still requires five independently owned contracts:

1. **Demand compatibility:** source generation, codec/profile, dimensions,
   cadence, rate allocation and reference state must agree. SetRates persists;
   last-writer/minimum/maximum arbitration and resolution-only keys are wrong.
   Exact compatibility may yield little reuse; measure before adding heuristics.
2. **Reference continuity:** independent VSE drops can omit a reference from one
   consumer. A skipped whole input is not packet loss NACK can repair; split and
   rejoin need codec-safe recovery rather than callback suppression.
3. **Callback ownership:** each virtual encoder retains initialization,
   keyframe requests, release, RTP/input identity, codec descriptors and QP.
   Share payload bytes, not mutable metadata.
4. **Honest resource feedback:** [frame metadata][frame-metadata] matches each
   caller's timestamp and encode interval. Cheap cache hits do not describe a
   busy physical encoder; do not fabricate CPU/QP feedback. Pinned VSE has no
   public removal counterpart to `AddAdaptationResource`, so repeated
   registration can retain restrictions until Stop.
5. **Original input availability:** [VideoBroadcaster][broadcaster] combines
   maximum-pixel/FPS restrictions separately from requested-resolution policy.
   Detail removed upstream cannot be recreated; preserve sibling isolation.

Per-node encode cost follows compatible active representations, not a fixed
three encodes. Usable received Native/SFU representations must bypass encoding;
an encoder factory alone cannot supply that bypass. One encoding for a whole
tree requires one active representation and Native/SFU intermediates: Browser
intermediates still encode, and leaves only decode. Cost comparisons include
lower standby encodes and split/rejoin work.

## Mature Precedent And Reuse

Epic's [Pixel Streaming 2 migration guide][epic-migration] records removal of
its former one-stream/one-quality-controller sharing because of stalls and
freezes, recommending per-peer encoding or its SFU. The older
[settings guide][epic-settings] explicitly describes mismatched client quality
under that design. This is a warning against selecting one peer's conditions
for everyone, not proof that a compatible-output pool cannot work.

Reuse upstream encoder factories, codec adapters, simulcast allocation,
resource adaptation and projection where their contracts fit. No reviewed
source supplies a production-ready pool with all five obligations above.
The WebRTC [test proxy factory][test-proxy] simply delegates to one encoder;
it supplies no callback/rate arbitration or frame deduplication. An embedded
forwarding SFU should keep the current mature forwarding components; it normally does not
encode, so sharing representations/demand is the common boundary, not forcing
every SFU subscriber through a codec factory.

The libwebrtc [build guide][webrtc-build] requires a native GN/Ninja build;
its headers are not a stable plug-in ABI. Build/update/package costs and
BSD/PATENTS/dependency notices remain part of any integration decision.
Epic's infrastructure MIT license does not cover Unreal Engine/EpicRtc.

## 2.x Encoder Sharing Controls

These controls ran the pinned libwebrtc pipeline in the 2.x helper; their data
files keep the counters without media.

- **Feasibility.** Two VSEs sharing one VP8 factory at 640x360@30 with
  externally supplied budgets: a shared factory with one upstream bitrate
  corrector per physical encoder made 187 physical encodes for 360 consumer
  frames, against 360 for independent encoders, while independent correctors
  diverged and fragmented reuse. Of 288 shared payloads none mismatched in
  reference checks; removing reference protection produced 29 mismatches
  despite successful decoding. A factory cache alone was insufficient, and the
  corrector's cadence and cache-hit timing still differed from VSE
  ([data](./data/webrtc-encoder-pool.json)).
- **Cross-level reuse.** A five-connection replay delivered byte-identical VP8
  AUs at the Host and two relay levels, and a Native fixture shared one encoder
  process between two compatible consumers and stopped it after the last; both
  used forced budgets, not network selection
  ([data](./data/webrtc-encoder-chain.json)).
- **Delay.** With 45 ms added to each encode, a shared codec behind separate
  VSEs decoded 391/378 frames in 30 s with 146/149 keyframes and 218 group
  changes, while one complete shared VSE, adaptation and codec pipeline decoded
  484/484 with no split or rejoin. This supports complete-pipeline ownership
  over cache churn, not overload parity
  ([data](./data/webrtc-encoder-latency.json)).
- **Hardware H264 adapter.** One stock VSE over the MFT encoder gave
  byte-identical AUs to two consumers and survived removal of one
  ([data](./data/webrtc-h264-pipeline.json)).

### Output Groups

The 2.x source kept per-consumer demand instead of a minimum across weak
children: equal requests share one complete pipeline, and differing requests
are isolated. An
ablation at 80 kbps and 1.25 Mbps requests kept the healthy child at
640x360 and about 1.08 Mbps with independent groups; one harmonic-mean output
cut it to about 138 kbps, and one maximum output sent about 1.20 Mbps to the
80 kbps child. Both saved encoders but lost independent budget ownership. A
VP8 relay control with 1.25 Mbps and 80 kbps children kept 640x360 against
320x180 but delivered 596 against 45 frames over about 20 seconds: spatial
isolation, not weak-path cadence parity. Budgets were explicit inputs, not BWE
observations.

In one control, automatic BWE left a 120 kbps-constrained child near 49 kbps
for twelve seconds after release, while repeats recovered in 1.3 to 1.5
seconds. The original supply was about 157 kbps on a 6 Mbps link, so capacity
must not be confused with payload demand; the successful runs did not justify a
new cooldown.

## H264 Burst And Recovery

Windows H264 scene changes trade encoded bursts against recovery. In 2.x at
826×612, 5 Mbps and 30 fps, each scene change produced a 170–182 KB access
unit holding one non-IDR picture with 19 bytes of framing and no SEI or
padding, so the coded data is not removable filler. On the Rust path, MF input
to output took about 1.0 ms median, but 215–225 KB AUs took 179–265 ms from SDK
admission to UDP submission at 5.6–7.4 Mbps, and 9–11 KB AUs behind them waited
223–244 ms; paint-to-presentation was 274 ms median. The dominant cost is
outgoing serialization at the existing whole-AU owner and the SDK
[bandwidth pacer](https://github.com/algesten/str0m/blob/3b5b7ed1ff25d9432a87336a20bc2de336896db3/src/pacer/control.rs).

| Rate-control change | Result |
| --- | --- |
| One-frame [HRD buffer](https://learn.microsoft.com/en-us/windows/win32/directshow/avenccommonbuffersize-property) | Largest AU 38 KB, but a 2 Mbps → 100 kbps → 2 Mbps fixture stayed at 320×180 and about 120 kbps. Rejected, not applied to Rust MF. |
| `LowLatencyMode` | 259 ms against 274 ms median paint-to-presentation; one weak feed stayed Limited 20 s after restoration while its allocation matched transport feedback. No clear benefit; request removed. |
| LowDelayVBR | Largest AU 226 → 116 KB and scene-change latency 259 → 121 ms median, but a 100 kbps start stayed near 207 kbps after a 2 Mbps update. Removed. |
| PeakConstrainedVBR with Chromium's [paired Mean/Max updates](https://chromium.googlesource.com/chromium/src/+/cf3aaf4828707a1c8cc3c6e8f6df91d37bea418b/media/gpu/windows/media_foundation_video_encode_accelerator_win.cc#1106) | Max stayed at the initial 100 kbps while Mean read 2 Mbps; about 208 kbps. Rejected. |
| CBR | About 2.07 Mbps at 30 fps from the same low start, all AUs decoded. Kept. |

The earlier NVIDIA RTX 4070 SUPER / 617.42 HRD controls wrote the buffer at
every rate change. Initial readback matched, but successful live writes retained
the previous value until encoder recreation. One-frame buffering stayed at
360p 69 seconds after restoration; four-frame recovery took 13.3 seconds against
1.9 seconds in that control. These are retained
[2.x experimental records](https://github.com/TNTcraftHIM/Piik/blob/9925486cec9910c0a76e47208b29b6f39942e096/docs/research/realtime-quality-adaptation.md#budget-restoration),
not an untried initialization setting. The current Rust H264 MFT requests low
latency but leaves HRD at the driver default; it does not rebuild encoders to
force live HRD writes. A new proposal must account for the recorded rate-recovery
failure as well as burst size.

**Windows H264 cold starts.** An NVIDIA H264 MFT encoded a repeating synthetic
1080p60 sequence in CBR mode without screen capture or networking. The fixture
started two runs at 100 kbps and requested 2 Mbps after six seconds. Native
starts its primary encoder at the selected ceiling (5 Mbps by default at
1080p30). A derived encoder can start at a smaller grant.

At 12–17 seconds after the increase, both runs produced 1.98–2.00 Mbps but
averaged only 24.6 dB decoded luma PSNR. The constant 2 Mbps control produced
1.54 Mbps and 47.9 dB over the corresponding interval. Both cold runs improved
before the next periodic IDR. In separate trials, requesting an IDR at the
increase produced one both times. Neither recovered sooner, and the first 100
ms carried 63–64 kB versus 2.9 kB without the request.

Starting at 2 Mbps, dropping to 100 kbps and restoring 2 Mbps gave mixed
results with a fixed 150,000-byte HRD buffer. At 15 seconds after restoration,
one run measured 31.7 dB versus 49.1 dB with driver defaults. The initial gap
between frames affected rate compensation. These runs did not isolate its
effect on quality. Keep the existing compensation, HRD defaults and recovery
policy.

The SDK [minimum transmit demand](https://github.com/algesten/str0m/blob/3b5b7ed1ff25d9432a87336a20bc2de336896db3/src/bwe/api.rs)
receives the selected original cost separately from desired capacity; the SDK
fills the gap within its estimate and owns congestion suppression and probes.
With it, both original feeds were adopted 6–7 s after restoration and the
healthy connection stayed on the original. This adapter is independent of the
rate mode.

Microsoft's [coded AU size](https://github.com/MicrosoftDocs/win32/blob/docs/desktop-src/codecapi/avencvideocodedvideoaccessunitsize-property.md)
is VBR-only, the pinned pacing factor is internal SDK policy, MF FPS
compensation cannot shrink the first scene AU, and QP adapts later input, not
encoded bytes. The reviewed Microsoft, Chromium and FFmpeg options offer no
small control that meets quality and recovery together, so the improvement
stays open rather than repeating the rejected HRD, VBR and latency modes.

## Budget Restoration

Transport allocation and encoder resolution recover separately. In the 2.x
helper, parsed QP recovery did not bring immediate resolution recovery: a
76-second control restored 640x360 about 29–34 seconds after budget release
because the pinned
[quality scaler](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/modules/video_coding/utility/quality_scaler.cc)'s
low-QP smoother stayed above its upscale threshold. Its default down and up
smoothers cover roughly two and ten seconds, later checks normally wait five
seconds, and 60 required frames further delay a low-cadence stream. The 2.x
helper supplied field trials for symmetric five-second smoothing, two-second
checks and 30 frames. The 3.0 Rust port in `capture/adaptation.rs` keeps the
library defaults: 0.9995 and 0.9999 smoothers, a two-second period and 60
samples.

The 2.x controls used the NV12/MFT H264 encoder with 1080p30 synthetic motion at
a 5 Mbps ceiling, either constraining the encoder directly to 400 kbps or a
12 Mbps Pion link to 400 kbps with real TWCC feedback:

| Control | Before the field trials | With the field trials |
| --- | --- | --- |
| Direct budget: three one-second limits | 720p after each pulse; 1080p about six seconds after release | Retained 1080p through all three pulses |
| Direct budget: fifteen-second limit | 1080p 17 seconds after release | 1080p 11 seconds after release |
| Coupled P2P: three one-second limits | Stable 1080p 26.6 seconds after final release | Stable 1080p 1.9 seconds after final release |
| Coupled P2P: fifteen-second limit | Stable 1080p 22.3 seconds after release | Stable 1080p 22.2 seconds after release |
| Coupled P2P: healthy link | Retained 1080p | Retained 1080p, about 30 fps, no router drops |

Stable recovery is five consecutive one-second samples at 1080p and at least
20 fps. In the sustained coupled run the transport budget recovered after 7.0
against 2.8 seconds while the encoder delay after it shortened from 19.5 to
15.2 seconds, so total recovery did not improve. Neither policy forces a minimum
resolution. These single synthetic controls are not a network success rate,
perceptual ranking or diagnosis of field reports, and page scripts cannot apply
these field trials to a Browser's encoder.

## CPU Adaptation

Restricting a 2.x VP8 helper at 2560x1440, 60 fps and 12 Mbps to one core
dropped delivery to about 0.24 fps with 1.4–3.8 s per encode, while stock
statistics reported two quality adaptations and no CPU adaptation. The pinned
[CPU detector][cpu-detector] uses software thresholds of 85/42% and needs 120
frame samples, three initial checks and two consecutive high checks, normally
every five seconds; pixel changes or input gaps above 1,500 ms reset sampling
and insufficient samples report the 64% midpoint. VSE samples CPU work just
before encoding, so dropped input never reaches the detector, and replaying it
as encoded work would fabricate feedback. Pinned Call also
[caches core count][cpu-count], so restricting affinity after start is not a
one-core-device comparison. The case is unresolved; the control does not
justify a stock-threshold change or a custom CPU controller.

## Evidence Boundary

These controls retain their stated implementation and workload scope; they do
not establish current 3.0 or cross-platform parity.
[Verification status](../verification-status.md) owns current device, overload,
perceptual and public-network limits; [TODO](../todo.md) owns unfinished work.

[chromium-deps]: https://chromium.googlesource.com/chromium/src/+/refs/tags/152.0.7977.82/DEPS
[chromium-hint]: https://chromium.googlesource.com/chromium/src/+/refs/tags/152.0.7977.82/third_party/blink/renderer/modules/peerconnection/media_stream_video_webrtc_sink.cc
[transport]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/call/rtp_transport_controller_send.cc
[rtp-budget]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/call/rtp_video_sender.cc
[simulcast-rates]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/modules/video_coding/utility/simulcast_rate_allocator.cc
[vse]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/video_stream_encoder.cc
[resources]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/adaptation/video_stream_encoder_resource_manager.cc
[cpu-detector]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/adaptation/overuse_frame_detector.cc
[cpu-count]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/rtc_base/cpu_info.cc
[video-adapter]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/call/adaptation/video_stream_adapter.cc
[vp8]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/modules/video_coding/codecs/vp8/libvpx_vp8_encoder.cc
[sender-hint]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/pc/rtp_sender.cc
[media-engine]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/media/engine/webrtc_video_engine.cc
[simulcast-encoder]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/media/engine/simulcast_encoder_adapter.cc
[encoder-factory]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/api/video_codecs/video_encoder_factory.h
[encoder-api]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/api/video_codecs/video_encoder.h
[encoded-image]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/api/video/encoded_image.h
[frame-metadata]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/frame_encode_metadata_writer.cc
[broadcaster]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/api/video/video_broadcaster.cc
[test-proxy]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/test/video_encoder_proxy_factory.h
[epic-migration]: https://github.com/EpicGames/PixelStreamingInfrastructure/blob/f826b19279ef5a8401341bc046129f1726999db2/Docs/pixel-streaming-2-migration-guide.md#L319
[epic-settings]: https://github.com/EpicGames/PixelStreamingInfrastructure/blob/f826b19279ef5a8401341bc046129f1726999db2/Frontend/Docs/Settings%20Panel.md
[webrtc-build]: https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/docs/native-code/development/README.md
