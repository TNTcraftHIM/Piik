# Media Fidelity

[Media quality](../standards/media-quality.md) owns behavior;
[TODO](../todo.md) owns remaining work. This record holds the findings behind
that behavior. These synthetic checks do not establish all-device acceptance or
full HDR support.

## Playback Buffering

Browser receivers default to WebRTC's adaptive buffer; Piik does not default to
a zero-delay target. The standard
[`jitterBufferTarget`](https://www.w3.org/TR/webrtc/#dom-rtcrtpreceiver-jitterbuffertarget)
requests a preferred total buffer duration, not extra delay or a quality level.
More buffering can help late arrivals; it cannot restore detail already lost
in capture or encoding, or overcome sustained bandwidth/decode shortages.

In a two-hop Browser control, setting the relay's target to 300 ms increased
the leaf's measured picture-delay median from 26.8 to 284.1 ms. The relay
re-encodes its received track, so this setting is not purely local to its viewer.

A matched 3.0 fixture (str0m 0.25.0 at `f319649`, Chromium 152, synthetic
640×360 at 10 fps) ran a seeded 100 ± 20 ms path, two 30-second windows per
target in forward then reverse order:

| Requested target | Freezes | Frozen seconds | Actual video buffer |
| --- | ---: | ---: | ---: |
| Automatic | 3 | 2.795 | 162.4 ms |
| 150 ms | 5 | 2.380 | 179.7 ms |
| 300 ms | 0 | 0 | 346.2 ms |
| 600 ms | 1 | 0.407 | 641.0 ms |

The shared connection retained adaptation history and per-window frame
dimensions were not recorded, so the comparison cannot separate buffering
effects from encoding changes. It measured neither end-to-end latency nor
sharpness nor an optimal target. 300 ms is a tested starting value for an
editable setting, not a fixed preset or evidence that manual buffering always
improves on automatic. The
[2.x receiver controls](https://github.com/TNTcraftHIM/Piik/blob/61655832c7e10dd396e5a29a2b91caedf80765b1/docs/research/realtime-quality-adaptation.md#2x-receiver-buffering-and-source-gaps)
show the same trade: smoother delivery with a 300 ms request at additional
viewing delay, while missing source pictures remain missing.

The setting follows the [screen-delivery owner](./channel-network-design.md#screen-demand-uses-reachable-paths).

## Stereo

Browser display capture requests two channels without speech processing. The
Host mixer uses a stereo Web Audio destination; Native capture and mixing use
48 kHz, two-channel Float32 PCM, and Native Opus uses the audio application
mode. Browser and Native receivers request stereo.

`opus/48000/2` alone does not prove stereo content: Opus permits mono packets
under that declaration. [RFC 7587](https://www.rfc-editor.org/rfc/rfc7587.html#section-7)
distinguishes receive preferences from packet content. Test distinct signals
after decoding instead of inferring fidelity from SDP or a two-channel mixer.

A local Chrome 154 check through the production Host/Viewer peers sent 500 Hz
left and 1500 Hz right and retained more than 57 dB separation after direct
reception and after one decoding/re-encoding relay, with a third tone mixed as
Host microphone input. A receiver-only Web Audio probe without a playback sink
returned silence and was not a fidelity result. This does not cover every
physical source device, browser or acoustic setup, or surround sound.

### 3.0 Room Microphone

With voice processing disabled, the shared microphone requests two channels and
disables echo cancellation, noise suppression, automatic gain and voice isolation
where supported. A synthetic two-channel WAV through the production microphone
graph, Browser transport and playback retained separate 500 Hz left and 1500 Hz
right signals at the default 64 kbps, with over 53 dB separation on Chrome 152.
Two peer hops and the receiver's per-person volume graph kept the channels
distinct; 50% volume reduced both by 6 dB without downmixing them.

The reported iOS/iPadOS mono input remains under investigation. WebKit's
[microphone configuration](https://github.com/WebKit/WebKit/blob/ff77ff95a2e470c383e2b87fb1c78ee6a8c97caf/Source/WebCore/platform/mediastream/cocoa/CoreAudioCaptureUnit.cpp#L458)
inherits its AudioUnit channel format; its capture capabilities do not expose
`channelCount`. The open [stereo-capture issue](https://bugs.webkit.org/show_bug.cgi?id=210231)
records this limitation. Determine the affected device's actual input channels
before attributing mono content to Piik's mixer or Opus transport. Turning off
voice processing does not turn a mono source into stereo.

### Stronger Microphone Suppression

Voice settings offer one choice of three. Standard, the default, is Browser
voice processing. Enhanced adds RNNoise speech suppression before gain in the
shared MicrophoneInput; room outputs keep borrowing the same track. It processes
mono, retains Browser AEC/AGC and replaces Browser noise suppression. Off sends
the input without suppression, AEC or AGC. Screen/system audio does not use this
choice.

Room voice requests a 48 kHz input context for both ordinary and enhanced
processing, keeping the default `latencyHint`, and ordinary processing does not
load the noise suppression worklet or WASM binary. When enhancement is already
enabled at microphone open, `createVoiceAudioContext` also passes
`renderSizeHint: 480` (ignored by browsers that do not implement it) to match
RNNoise's 480-sample frame directly; runtime toggling reuses the existing
context and outgoing track and frames whatever actual render quantum size the
context delivers. A page that opens a room already has AudioWorklet and
WebAssembly. When the worklet or model cannot load, enabling enhancement fails
and the UI points to Standard. Preparation and device replacement commit only
after readiness; the last microphone consumer cancels pending preparation and
retires its capture/context.

The bundled [Jitsi rnnoise-wasm v0.2.1 binary](https://github.com/jitsi/rnnoise-wasm/tree/cb529a59a8478fe604e57986fc96afdaecfa6fb7)
(`rnnoise.wasm`, 1,440,118 bytes, SHA-256 `4f513a50613de74378331237886138eab52fa2650e8b1a41eb587d932d9b8850`)
wraps Xiph RNNoise [v0.2](https://github.com/xiph/rnnoise/tree/372f7b4b76cde4ca1ec4605353dd17898a99de38)
(`rnnoise_data-0b50c45.tar.gz`, SHA-256 `4ac81c5c0884ec4bd5907026aaae16209b7b76cd9d7f71af582094a2f98f4b43`,
trained on public datasets under BSD-3-Clause; the Jitsi wrapper is Apache-2.0).
Packaged attribution is served at `/rnnoise-NOTICE.txt`. The main thread fetches
and compiles `rnnoise.wasm` asynchronously once per page (~1.17 MB brotli, ~11.6 ms
compile in Chrome 160) only when enhancement is enabled and transfers the
compiled `WebAssembly.Module` via `processorOptions` into Piik's zero-allocation
worklet (`rnnoise-worklet.ts`, ~3.4 kB). It allocates a 16 MiB WASM heap once
per shared microphone; the Browser owns reclamation.

Replacing the previous Jitsi v0.1 worklet removes a deterministic 128-sample
zero-gap on startup quantum 6 and ~500 per-second `subarray` allocations in
`process()`. On the licensed 32 kHz WebRTC speech sample resampled to 48 kHz
mixed with synthetic fan and keyboard noise (Ryzen 7 9700X, Node 24), v0.2
improved pause suppression from 26.3 to 36.2 dB (fan) and from 22.8 to 38.9 dB
(fan + keyboard), and improved 0.25x quiet-speech frame survival under fan noise
from 61.2% (VAD 0.486) to 81.6% (VAD 0.960) at 0.23–0.39 ms per 10 ms frame.

In Chrome 160 on Windows against the built production assets (`sampleRate = 48000`,
`baseLatency = 10 ms`), end-to-end added delay through the suppressor and voice
gate was **19.35 ms** (929 samples, `renderQuantumSize = 480`) and **30.02 ms**
(1,441 samples, `renderQuantumSize = 128`), with zero dropped chunks during
continuous signal and an unchanged outgoing track across runtime off/on/off
toggles. Under synthetic single-core contention plus Windows EcoQoS applied to
the test renderer, 128-sample framing spiked to 10 ms WebRTC jitter while
480-sample framing held 1 ms jitter with zero concealment. Browser code cannot
override OS-level background throttling (Windows Efficiency Mode on minimized
tabs under full-screen games, cf. [Jitsi #14125](https://github.com/jitsi/jitsi-meet/issues/14125)),
and real low-end hardware game-load reproduction remains pending user evidence;
enhancement therefore stays optional, and troubleshooting advises keeping the
window unminimized or turning off enhanced suppression.

## Windows Output Routing

Windows display capture without exclusion reads the default render endpoint.
Process inclusion or exclusion uses the
[endpoint-independent process loopback API](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/).
A control that rendered a stereo tone only to a virtual endpoint, leaving the
default device unchanged, received no packets through default-endpoint loopback
and both tones through process exclusion of an unrelated process
([#534](https://github.com/TNTcraftHIM/Piik/issues/534)). The two capture
modes therefore read different endpoints. Clearing exclusion selects a fresh
default capture, so keeping an arbitrary exclusion is not a repair.

Exclusion follows the selected window's process identity, not its title.
Windows excludes that [process and its children](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ne-audioclientactivationparams-process_loopback_mode).
Classic console windows can [report their attached client as their owner](https://github.com/microsoft/terminal/blob/main/src/interactivity/win32/windowio.cpp),
so neither Piik nor the terminal host can be inferred from the title alone, and
a browser started by Piik's launcher may belong to its tree. Confirm the actual
selected process and that the intended sound survives exclusion before
attributing a result to Piik playback; with the capture mode unchanged, muting
only Piik's Browser playback separates the two. Opt-in App diagnostics record the
configured sound scope, the selected process ID and the Native process ID; they
record configuration, not proof that the stream started.

An [OBS reporter](https://obsproject.com/forum/threads/application-audio-capture-beta-not-working-properly.162419/)
resolved application-capture interference by disabling Windows audio
enhancements, which makes endpoint effects a plausible cause of such reports.
Piik's shared-mode Float32 reader and Opus input agree on sample layout, and
the known WASAPI silent-buffer reader defect is bypassed. A
dependency upgrade or driver change is not justified without a matching
reproduction.

### 3.0 PCM Continuity

On a physical WASAPI endpoint, 17 of 150 assembled 20 ms frames had timestamp
steps early by more than half a sample while device sample positions stayed
continuous. Process loopback returned zero device positions, so those positions
cannot supply a common Windows clock. WASAPI's
[device-clock contract](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudioclock-getfrequency)
allows drift and jitter relative to QPC. Chromium's
[WASAPI input](https://github.com/chromium/chromium/blob/main/media/audio/win/audio_low_latency_input_win.cc)
keeps PCM in FIFO order and supplies capture time separately, rather than
treating each QPC observation as an instruction to remove or insert samples.

Fed those recorded timestamps and a continuous tone, the production mixer
aligned every frame independently to its previous output deadline: it changed
PCM in 134 of 150 frames and inserted 1,010 zero samples, which survived Opus
encoding. Exact 20 ms timestamps produced identical packets. The defect was in
Piik's continuity before encoding, not in Opus or stereo.

The mixer (`Mix` in
[`media/mix.rs`](../../crates/native/src/media/mix.rs))
therefore carries capture-segment sample positions: continuous frames keep their
PCM order, and a new segment uses the current capture-time correlation for
alignment. Audio RTP follows output sample positions, including known queue
losses, while sender reports keep the original capture timestamps. The recorded
sequence then matched the direct-PCM control sample-for-sample after decoding.

With two inputs 100 ppm apart, fixed input anchors made the slower input
expire after about 200 seconds. A smaller timing offset could also cut part
of each microphone frame when the system sound arrived first. With 17 ms
between capture clocks and another 5 ms of microphone delivery delay, the
previous mixer cut the microphone signal 14,998 times in 300 simulated seconds.

The mixer now waits for both active inputs to cover the output window.
If one stalls, two frames of progress on the other suffice to release it.
A continuing input that partly missed the window can realign only while
its capture is current. The regression checks sample order across the full
five minutes, including independent clocks running 100 ppm apart. Continued
drift can still require occasional realignment.

## SDR Conversion

Microsoft documents full-range RGB as the
[video processor's default input range](https://learn.microsoft.com/en-us/windows/win32/api/d3d11/ns-d3d11-d3d11_video_processor_color_space).
A converter that leaves input/output range and matrix implicit produced
full-range NV12 from BGRA color bars, and VP8 playback in Chrome 154 crushed
shadows and clipped highlights
([#445](https://github.com/TNTcraftHIM/Piik/issues/445)):

| Source gray RGB | Implicit conversion, WebRTC playback | Explicit limited-range BT.601 |
| --- | --- | --- |
| 0 | 0 | 0 |
| 32 | 19 | 33 |
| 128 | 130 | 128 |
| 235 | 255 | 235 |
| 255 | 255 | 255 |

The same converter handles BGRA capture and decoded NV12 relay input, so both
need the explicit contract. WebCodecs and WebRTC are not interchangeable
acceptance paths: explicit BT.709 looked correct through WebCodecs but shifted
primary colors through this WebRTC receiver. Chromium's
[remote-frame conversion](https://chromium.googlesource.com/chromium/src/+/master/third_party/blink/renderer/modules/peerconnection/media_stream_remote_video_source.cc)
can use BT.601 when color metadata is unspecified. White Y=235 is normal for
limited-range YUV; it must become display RGB=255.

The [converter](../../crates/native/src/capture/converter.rs)
declares RGB capture as full range and reads decoded H.264 color metadata from
Media Foundation; unspecified SDR and VP8 use the WebRTC BT.601 convention. It
produces limited-range BT.601 NV12, and the H.264 media types declare matching
range, matrix, primaries and transfer: setting only matrix/range did not
produce matching H.264 VUI on the tested NVIDIA encoder. No wire field or user
setting is added.

It uses the Windows 10
[explicit video color-space API](https://learn.microsoft.com/en-us/windows/win32/api/d3d11_1/nf-d3d11_1-id3d11videocontext1-videoprocessorsetstreamcolorspace1):
the legacy nominal-range API squeezed decoded NV12 a second time in local
tests. Even with the explicit API, NV12 BT.709-to-BT.601 conversion changed
levels on NVIDIA when scaling and left the matrix unchanged on AMD, so
noncanonical NV12 passes through RGB on the GPU before the shared output
conversion. Ordinary RGB capture and canonical NV12 keep one pass; no CPU
readback, vendor branch or custom shader is added.

In Chrome 156 WebRTC controls through the production converter and encoders,
canonical conversion reduced direct VP8's maximum RGB channel error from 22/255
to 2/255; direct H264 and outputs derived from VP8, BT.601 H264 and tagged
BT.709 H264 also stayed within 2/255. These local checks do not cover all
hardware encoders, HDR content or missing upstream color declarations.

## HDR To SDR

An 8-bit BGRA WGC frame pool discards HDR range before the 8-bit H.264/VP8
encoder, and Microsoft's
[capture guidance](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture)
says HDR needs floating-point capture throughout the input pipeline to avoid
clipping ([#420](https://github.com/TNTcraftHIM/Piik/issues/420)). Reducing
brightness after encoding cannot restore clipped highlights.

Windows source adapters tone-map before native output fanout and in thumbnails.
HDR displays use an scRGB FP16 pool, then Windows Direct2D's
[HDR tone-map effect](https://learn.microsoft.com/en-us/windows/win32/direct2d/hdr-tone-map-effect)
compresses luminance, the
[white-level effect](https://learn.microsoft.com/en-us/windows/win32/direct2d/white-level-adjustment-effect)
accounts for the source display's SDR white, and color management converts to
sRGB BGRA8. Ordinary SDR keeps its texture-copy path. These platform effects
replace a custom shader, CPU readback, new dependency or per-output tone mapper.

Source-monitor movement and DXGI factory invalidation refresh color metadata,
following [GetDesc1's contract](https://learn.microsoft.com/en-us/windows/win32/api/dxgi1_6/nf-dxgi1_6-idxgioutput6-getdesc1).
A format change recreates WGC resources inside the source owner; it does not
restart routes or encoders. WGC supplies no per-frame MaxCLL, so conversion uses
the display peak (at least the configured SDR white), or the HDR10 10,000-nit
range when usable peak metadata is absent
([`capture/sdr.rs`](../../crates/native/src/capture/sdr.rs)). A
stable platform policy avoids a second image-content adaptation loop.

Real-GPU synthetic controls of the Rust source adapter preserve highlight
detail, white-level changes, resizing and texture ownership, and SDR sharing
passes with H264, VP8, live quality changes and source replacement. Warmed GPU
medians for conversion, including the owned input copy, were:

| Adapter | 1920x1080 | 3840x2160 |
| --- | --- | --- |
| RTX 4070 SUPER | 0.045 ms | 0.240 ms |
| AMD Radeon | 2.39 ms | 11.17 ms |

HDR conversion has a real GPU cost on weaker devices. The measurements exclude
encoding. The monitors were SDR: physical HDR highlights, SDR content on HDR
displays, mixed displays and mode changes under load remain unaccepted.

Browser capture owns its own conversion. The reviewed
[WebRTC WGC implementation](https://webrtc.googlesource.com/src/+/b5cf1fa607113788cf894d5b6895c72fba1d9254/modules/desktop_capture/win/wgc_capture_session.cc)
requests an 8-bit BGRA frame pool, and the Web capture API exposes no portable
HDR-tone-mapping control; once highlights are clipped, Piik cannot recover
them. Troubleshooting therefore offers native capture or disabling system HDR,
and a second Browser pixel pipeline would need evidence that it receives
intact HDR.

## Full HDR And Surround

Changing Piik's signaling does not by itself extend WebRTC codecs, capture
formats or decoded outputs. Full HDR and surround are not claimed.

| Capability | Current evidence and additional work |
| --- | --- |
| Mono/stereo | Carried by the existing Opus track, including microphone mixing and relay. Decoded-channel checks verify it; no channel selector is needed. |
| HDR source viewed as SDR | Windows native capture and thumbnails use the platform tone mapper. Browser-owned capture may already have clipped highlights. |
| End-to-end HDR | Needs intact high-bit-depth capture, a supported HDR codec, color metadata and compatible decoding through every relay/output. Native output uses 8-bit H.264/VP8. Mixed SDR viewers need a defined conversion owner; an HDR flag cannot provide this. |
| 5.1/7.1 surround | Needs channel-layout-preserving capture/mixing, multistream encoding, receiver admission and a stereo downmix boundary. Native PCM/Opus and the Browser microphone mix use two channels; a numeric channel count would overstate them. |

The [W3C HDR interoperability discussion](https://github.com/w3c/webrtc-extensions/issues/253)
documents Chrome decoding with VP9 profile 2 and color-space RTP metadata, while
capture controls, interoperability tests and metadata standardization remain
open. A local Chrome 152 capability query advertised VP9 profile 2 without
exercising HDR capture, encoding, display or mixed viewers.

[RFC 7587](https://www.rfc-editor.org/rfc/rfc7587.html#section-7)
defines ordinary Opus RTP mono/stereo negotiation. Libwebrtc has a separate
[multiopus implementation](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/codecs/opus/audio_encoder_multi_channel_opus_impl.cc)
with stream counts and channel mapping, and Chromium's
[SDP handling](https://chromium.googlesource.com/chromium/src/third_party/+/refs/heads/main/blink/renderer/modules/peerconnection/rtc_peer_connection.cc)
does not generate multiopus itself; the same query offered two-channel Opus and
no multiopus. An existing Opus connection does not become surround by itself.

Speculative wire fields are not reserved for either capability, since a
format needs capture, codec and decode support that a field cannot supply. An
isolated prototype reopens the question when a concrete source/receiver pair
justifies it, verifies decoded colors or channel separation and a
mixed-capability relay path, and reuses SDP/RTP format negotiation where it
suffices.
