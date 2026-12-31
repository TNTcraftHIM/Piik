# Capture, Audio, And Media Quality

This file owns the 3.0 Browser and App media contract; published 2.x follows
its [published media standard](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/media-quality.md).
Detailed measurements and platform limits live in
[realtime quality research](../research/realtime-quality-adaptation.md) and
[screen-audio research](../research/browser-screen-audio-quality.md).
[ADR-0008](../adr/0008-window-scoped-audio-capture.md) owns screen-audio scope,
[ADR-0013](../adr/0013-embedded-node-local-media.md) owns sharing one
encoding among children and [ADR-0014](../adr/0014-browser-node-local-encoding-pool.md)
owns the Browser encoding pool. [Status](../status.md) indexes delivery and
remaining acceptance.

## Capture And Controls

The [screen-delivery model](../research/channel-network-design.md#screen-demand-uses-reachable-paths)
owns the Viewer's playback buffer target, and
[fidelity evidence](../research/media-fidelity.md#playback-buffering) its
measured smoothness and delay.

Room voice handles room participants' conversation microphones, separate
from source sound and optional sharer source commentary. Its Browser capture owner supplies device selection, input
gain and optional speech processing, including on App-backed pages. Settings
remain local to the Browser origin; saved settings do not restore room membership
or activate a microphone. Stopping picture capture does not stop room voice. Source audio stays
with the picture; room voice prioritizes interactive latency and is not promised
to remain synchronized with a delayed picture.
Microphone gain, master voice listening volume and each person's local volume
range from 0% to 200%, defaulting to 100%. Master and per-person listening gains
multiply. Per-person levels and mutes are saved on this device for the current
participant identity; another identity in the same Browser has its own.
Listening gain, deafen and per-person mute affect only local playback,
never forwarding or the picture's source audio.

With the system default selected, an active browser microphone can follow a
change the browser reports or reopen the default after losing its device.
This applies to room voice and browser commentary. Automatic replacement
requires confirmed microphone permission and an active request for the default
input. An explicit device choice stays in effect even when unplugged.
Recovery must not turn an explicitly muted microphone on.

If input is lost and cannot be replaced, retire its outgoing tracks, including
those held for current-session recovery. Keep confirmed room participation
and listening. The capture owner handles device changes and track endings
together, as in [LiveKit's managed microphone recovery](https://github.com/livekit/client-sdk-js/blob/15ca5f8180ab8939c3a5a4dfee1d5e44f62f71cf/src/room/participant/LocalParticipant.ts#L1959-L2014).

Room voice has a 64 kbps default ceiling. That ceiling is room policy:
someone who can manage the room sets it from 6 to 320 kbps in the voice
settings, within the sender range under [screen audio](#screen-audio). Changing it
does not open voice, activate microphones or replace routes. With voice processing off it
requests stereo input; actual device channels remain platform-owned.
[Microphone fidelity](../research/media-fidelity.md#30-room-microphone) owns the
measured platform scope. Its local microphone modes are open, push to talk and
voice activation. Open mode adds no gate; the optional gate acts after processing
and gain on the audio thread. Mute overrides every mode. A held talk action ends
on key release, window inactivity or owner disposal, even if its binding changes.
Threshold and mode preferences do not join voice or open a microphone.

The sharer may enable **Sharing settings → Sound → Include my microphone** to mix
commentary into the picture's audio. It starts off for each new share and retires
with that share. Source replacement within the Browser or Native capture path
retains the enabled commentary input and gain. Room voice has its own room
lifetime. Both microphones may be enabled intentionally; the UI warns
that listeners may hear the same speech twice through the separate deliveries.
Piik does not automatically mute either microphone or switch between them.

- A Web sharer may share a display, application window, Browser tab or camera and may
  stop, synchronously pause/resume audio and video, or switch source.
- An App-launched sharer explicitly chooses either that Browser capture path or
  one native screen/window enumerated by the packaged platform capture boundary. The
  latter uses one supported native codec path and does not infer a target from
  a title. An ordinary Web sharer does not probe localhost.
- Camera is a peer source choice in the same picker, including on phones. Only
  the chosen source requests permission. Camera input and thumbnails request
  an uncropped device format; sender constraints own later scaling.
  Camera capture does not implicitly open a microphone. Source commentary and
  room voice require their own explicit activation. A microphone device/processing change keeps the previous input
  on failure and does not replace picture media. Browser processing preferences
  do not bypass device/system effects.
- The screen publication reports its capture origin. The title and source name
  take precedence over the capture-origin label. An unfamiliar origin uses
  the shared-screen fallback. A Browser camera is published without its device
  label, and the room names it after its person.
- Source-audio availability belongs to the sharer capture owner. A live source
  input makes source audio available; a retained Native output track alone does
  not. This describes input presence, not measured
  loudness; quiet content, share pause and Viewer-local mute remain separate facts.
  Source replacement and source-audio changes update this fact without rebuilding
  the output or media route. An opted-in room session carries it for the current
  publication, including late joins and signaling reconnects.
- An audio-only update with the same capture video preserves the Browser video
  sender, encoding state and startup evidence.
  A new video source owns a new startup baseline; audio changes do not.
  On Browser direct edges, source/audio renegotiation waits for the current
  answer and coalesces newer intent into the next offer. A local operation queue
  alone does not serialize the remote offer/answer exchange.
  When the viewer offers more video formats on an established send-only
  section, the sender can retain the negotiated payloads in the received
  offer under [JSEP §5.4](https://www.rfc-editor.org/rfc/rfc9429.html#section-5.4).
  This preserves the original order, codec parameters, repair bindings and
  feedback. An explicit HEVC selection can keep its lower negotiated level
  on an unshared payload. A change of direction, loss of a format or an
  ambiguous match leaves the section to ordinary negotiation. New tracks
  and answers to the sender's own offers use the normal format selection.
- Windows capture sets the WGC minimum update interval to 4 ms where the session
  supports it, and selects frames on deadlines that accumulate from the first
  frame instead of measuring from the last selected one. At a deadline, use
  the newest pending update even if the source has stopped repainting.
  Preserve its capture timestamp. A zero interval
  delivered 48 fps from a controlled 144 fps window, and sampling from the last
  emitted timestamp reduced that 48 fps input to 24 fps for a 30 fps profile;
  together the two changes delivered 29.99 and 60.00 fps from the same source
  ([2.x measurement](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/research/native-client-media.md#current-boundary)).
- Windows native capture follows an explicitly stretched active display path
  for an entire display or a window covering that display, when the captured
  frame matches its desktop source dimensions. Other frames retain their own
  aspect ratio. This changes only the encoded presentation, never the game or
  display settings; vendor-private scaling is not inferred.
- Windows and Linux outputs preserve source presentation aspect within the
  selected ceiling, rounded to even dimensions. Small sources are not enlarged
  to a fixed landscape canvas. Windows uses its existing converter; Linux uses
  GStreamer's size negotiation. GStreamer stays a system dependency of the
  Linux App ([requirements](../../crates/native/README.md)): bundling
  a media runtime of more than 80 MB would defeat the thin platform adapter.
  Source resizing does not create a new room or
  route, and frame envelopes carry actual output dimensions. Network adaptation
  remains owned by the existing media framework.
- Windows SDR conversion owns one output color contract: limited-range BT.601
  NV12 with matching encoded colour metadata. RGB capture and decoded video retain their
  input range/matrix through conversion and relay scaling; dimensions do not
  determine color space. Unspecified SDR follows the WebRTC convention.
- Windows native HDR sources retain scRGB FP16 until platform tone mapping,
  source-display white-level adjustment and sRGB conversion produce SDR. Live
  capture and source thumbnails share this owner; conversion precedes output
  fanout and does not add a media route or per-encoder tone curve. Ordinary SDR
  keeps its copy path. Source-display color changes refresh capture input,
  not room authority or transport. [Fidelity evidence](../research/media-fidelity.md)
  owns platform checks; this is HDR-to-SDR, not end-to-end HDR delivery.
- Where Windows supports border control, the native source picker offers
  **Show capture border**, off by default. The choice stays in the sharer page and
  follows native source and quality changes. Source previews request borderless
  capture independently. Windows owns consent and final border visibility;
  unsupported, pending, denied or failed access must leave ordinary capture and
  stop controls usable. Other capture sessions can keep the border visible.
  Browser indicators remain browser-owned.
- Native screen/window capture offers **Show mouse pointer** only when its
  source capability supports it. Omission preserves the platform default;
  an explicit choice follows that capture source through replacement and
  recovery. The choice changes the captured picture, not remote-input permission.
  Browser and unsupported native sources do not offer an inactive substitute.
- Display/window/tab capture requests ask the Browser for available audio by
  default; [ADR-0008](../adr/0008-window-scoped-audio-capture.md) owns missing
  audio. Native screen capture can include system playback audio and native
  window capture can include selected-process audio when the platform exposes it.
- Shared Browser encoders normalize capture orientation into pixels before
  reusing encoded frames across receivers: the producer's local negotiation
  omits the RTP video-orientation extension, which pooled outputs do not copy.
  Ordinary senders keep Browser-owned orientation handling.
- Authoritative Browser pause disables the current source and sender-owned tracks
  while retaining the room and established routes. The connection owns its
  encoded-output pause even when shared encoding is unavailable; the pool pauses
  a shared producer only when all its members pause. Native pause keeps capture
  alive but stops session output through the same owner. Black frames, track
  mute, or network failure are not interpreted as a user pause.
- A Browser sharer preview displays the capture stream directly without a media
  route. Native previews use a local presentation subscription. Neither adds a
  remote viewer to the audience count. Hiding the page may pause only that local
  video element; it must not intentionally stop capture, encoding, or upload.
- Live quality changes update the current capture and sharer sender-track
  constraints plus sender ceilings without reopening source selection or
  replacing a healthy route. Shared Browser capture constraints express size
  ceilings, not ideal dimensions or a fixed aspect ratio: lowering a ceiling
  must not request a crop, and source orientation remains Browser-owned. With
  `ideal` values on both axes, Chrome cropped a 540x960 camera to 540x720 under a
  1280x720 ceiling, while maximum-only constraints kept its shape; requested
  constraints, capabilities and actual settings have separate owners in
  [Media Capture](https://www.w3.org/TR/mediacapture-streams/#constrainable-interface).
- Native quality changes use the same room settings. The App prepares a new
  platform capture/encoder generation, then replaces the old generation behind
  the same encoded source and PeerConnections; audio-only changes update the
  current Opus encoder directly. A live profile update may remain pending while
  the selected source produces no frames; quiet-source waiting must not block
  pause, stop or connection control.
  Applied settings change only after the replacement is ready and installed;
  required-output failure preserves the previous capture and profile. Failed lower
  outputs stay unavailable across preparation and installation without rejecting
  a healthy original output. The shared Native quality policy applies the
  preference when reducing frame rate or resolution. Windows VP8 uses
  libvpx's realtime mode with that policy.

## Video Profiles

The sharer remembers explicitly applied picture and source-audio quality settings
for the Browser origin. These preferences seed a new page, never an active share.
Failed or superseded changes and server snapshots do not replace the preference.
Storage failure never fails capture or startup. This does not retain capture
permission, device/session identity, routing policy or microphone activation.

The three recommended profiles are ceilings, not delivery guarantees:

| Profile | Target | Video bitrate ceiling |
| --- | --- | ---: |
| `720p30` | 1280x720 at 30 fps | 3 Mbps |
| `1080p30` | 1920x1080 at 30 fps | 5 Mbps |
| `1080p60` | 1920x1080 at 60 fps | 8 Mbps |

`1080p30` is the default. Quality settings carry numeric width/height ceilings;
480p, 720p, 1080p, 1440p and 4K are UI shortcuts. Advanced picture settings also
accept positive even dimensions within the unsigned 32-bit wire format.
Width and height form one applied edit and preserve the requested frame rate.
Current controls accept integer 1..240 fps and positive whole-bit-per-second
video ceilings up to 240 Mbps. The Mbps field accepts six decimal places,
and its adjustment buttons move by 0.1 Mbps. Capture sources
and encoders determine achievable output. An unsupported request is
an operation failure, not malformed signaling. An unsupported saved preference
does not seed capture or overwrite its stored value with a fallback.
Derived outputs must stay within their source bitrate ceiling, including when
that ceiling is below a usual lower-output floor. Codec preflight must observe
real encoded progress; cadence tolerance alone cannot make zero output pass.
The picture preference is `maintain-resolution`, `balanced` or
`maintain-framerate`. Browser senders and codec preflight use the `detail`
content hint for a screen with `maintain-resolution` and `motion` otherwise.
Relays use the publication's capture origin. Browser senders start with
`maintain-resolution` for the first five encoded frames of each source.
Most senders then apply the user's preference. A single-layer H.264 or VP8
publisher returning to `balanced` can keep that preference on hold if the
reported target is still low for the encoded size and the user's ceiling
allows it to rise. The hold ends when the target catches up or two seconds
after the first sample with at least five frames, whichever comes first. Missing target or
size evidence adds no wait. See the
[startup measurements](../research/realtime-quality-adaptation.md#startup-quality-restriction).

A pause stops sampling. Pausing, editing settings and restoring previous
settings preserve the same source's progress and any existing deadline.
A viewer joining during a pause and a source replaced during a pause both
start with the same protection when sending resumes. Startup protection
changes only the sender preference. Forwarders, layered senders and shared
producers keep the five-frame rule. A pooled carrier keeps its own transport hint.

Native H264 retains Constrained Baseline, which
[RFC 7742](https://www.rfc-editor.org/rfc/rfc7742.html#section-6.2) requires of
WebRTC endpoints. Main and High gave a small synthetic gain at equal bitrate on
one hardware encoder, which does not justify coordinating profile fallback across
one shared encoded source
([comparison](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/research/native-client-media.md#profile-and-parameter-comparison)).
Capture validates the coding-tool subset under
[RFC 6184 Table 5](https://www.rfc-editor.org/rfc/rfc6184.html#section-8.1),
including equivalent Constrained Baseline constraint bytes, and reports
the actual SPS profile/level; one vendor's byte spelling is not the contract.
The platform encoder selects its level from the requested format, following
[Microsoft's automatic level selection](https://learn.microsoft.com/en-us/windows/win32/medfound/h-264-video-encoder):
forcing Level 5.2 failed one hardware encoder's output-type setup, while the
unset level encoded the same 4K60 input at Level 5.2. Validate the
actual supported level instead of forcing a calculated minimum into the encoder.
Native ingress and relay accept only a negotiated profile/packetization compatible
with their unchanged encoded downstream source. A codec name alone is not enough;
same-source renegotiation must preserve that boundary before altering the live peer.
Received picture summaries are not decoder allocation limits. Before Native
derivation, validate every H.264 sequence parameter set's supported format,
coded storage and visible crop; a later small descriptor cannot authorize earlier
large input. Visible dimensions come from the platform's display or clean
aperture, separately from coded storage: a valid 3840x2160 picture is stored in a
3840x2176 surface.

Browser WebRTC adapts the request to the chosen source and encoder. Native H.264
encoders fit dimensions and cadence to the supported Level 5.2 frame and
processing bounds, including partial macroblocks. The longest coded axis is
limited to 543 macroblocks (8688 pixels) by the level’s MaxFS. A preference for frame rate
can reduce the fitted size to retain cadence. Native VP8 uses the requested
ceiling through its own encoder. Encoders and devices determine attainable
output.

Decoder coded-picture and
reference-picture storage follow the Level 5.2 row of
[H.264 Table A-1](https://www.itu.int/rec/T-REC-H.264), which keeps Level 5.1's
storage and raises only throughput. These are admission limits, not a device
performance promise.
Use platform decoder defaults for internal provisioning, rather than turning
independent axis ceilings into a maximum-square preallocation: setting both
Windows decoder axes to 8192 made a 4K stream fail with `E_OUTOFMEMORY`. A
Native encoded access unit is limited to 4 MiB; a larger frame is rejected.

A valid capacity estimate above the requested send rate remains evidence:
[WebRTC statistics](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatepairstats-availableoutgoingbitrate)
describe estimated capacity, not a configured ceiling; in a local control, a
100 Mbps cap on that observation closed the whole Native connection. Invalid Native quality
samples are discarded without closing media control
([observations](./engineering.md#contract-map)). Required identity,
generation and state evidence must still pass before a sample can influence
route decisions.

Framework-driven downscaling under bandwidth or device pressure is valid within
the selected degradation preference. A low decoded resolution alone is not a
defect and does not justify a new quality floor.

## Codec Decision

The codec selector offers Auto and the formats the selected runtime can send,
and defaults to Auto. Before choosing a source, it includes the available
Browser and App formats. Before sharing
it sets the next source's preference; during sharing it edits the selected
source when that runtime supports the operation. This preference is local
state, separate from each output's observed codec and from room quality.

With the video format set to Auto, Browser and Native capture use only
H.264 or VP8, including after a live change or a late join.
AV1 and HEVC require an explicit choice. Auto never tries either format.
Receivers and relays can still carry compatible pictures in those formats.

Hide the encoding method in Auto and reset it to Auto whenever the format
changes. Discard hidden method choices. Browser capture never exposes an
encoding method.

A manual choice locks H.264, VP8, AV1 or HEVC from the first frame, including
derived outputs. Relays preserve the selected codec. A receiver or route that
cannot use it loses only the affected video. Keep audio, other video and other
viewers independent. If the sender cannot honor the requested codec or method,
fail startup with an explicit error. If a live edit fails, report the error and
keep the working share and its settings. A timeout alone
does not establish codec incompatibility, encoder failure or decoder failure.

The lock requires support from the runtime that owns the source. Preserve the
existing behavior for older pages and protocol peers. An older App's list of
formats cannot establish support for locking a codec. Do not present a legacy
preference as a lock. The App advertises `strictEncoding` with its capture
formats. New pages send `auto` for automatic format selection regardless of
that capability. They use `strictAv1`, `strictHevc` and `hardwareOnly` only
when the App advertises it. Preserve legacy requests from older pages.
Their `av1` and `hevc` request optional pictures above a compatible stream,
and `hardware` expresses a preference rather than a lock.

A locked publication carries `videoSettings.strictCodec`. Only intermediate
senders that advertise `canForwardStrictVideo` can carry the lock to
another viewer. Direct viewing and presentation from a viewer's own linked
App remain available. An older room writer may omit the lock. Without that
evidence the page cannot verify a codec across the whole route.
On a live lock change, an already playing receiver can still decode buffered
frames in the old format. Those frames do not prove the new lock. Allow the
existing picture preparation window for matching frames to arrive. A persistent
mismatch indicates a delivery failure. It does not establish decoder support.

If a Browser relay cannot prepare or attach the locked encoder, report
`capacity_unavailable` for that output. The room can select another sender.
The new viewer waits for both video and its accompanying audio until a sender
can supply the copy. Keep other viewers and voice sessions running. A probe
timeout declines the current assignments. A new assignment may start one
fresh probe, shared by the children of that input. An unsupported or
unnegotiated format stays refused for the same input and lock. Changing
the locked format lets that publication try previously refused senders again.
If the receiving device rejects the negotiated format, preserve the audio
sender on the existing path.

In Auto, the Browser clones the live video track and tries H.264
on a temporary local WebRTC
pair: [WebRTC codec discovery](https://www.w3.org/TR/webrtc/#rtcrtpsender-interface)
is optimistic and reserves no hardware, so an advertised codec does not prove
that an encoder configuration can start. An outbound H.264 report with at least one
encoded frame selects H.264 with VP8 fallback. Unsupported, failed or
inconclusive probes select VP8.
The disposable sender requests the same startup preference as a live sender
before making its offer. A Browser that rejects the preference can still
prove the codec by encoding a frame. The four-second deadline covers setup,
negotiation and statistics. Cancellation retires the probe's resources even
when a Browser operation remains pending. This selection runs when starting a Browser share in Auto or
switching a live share to Auto. The [codec preflight](../../src/client/webrtc/video-codec-preflight.ts)
owns probe mechanics.

During Browser sharing, the operation applies a negotiated codec to each
sender and checks its parameter readback. A manual first offer contains
only the selected family and repair formats. To change families on an
established sender, pin the current codec and negotiate alternatives on
the same media section. Keep the current codec available for rollback.
An unanswered offer or a missing compatible codec does not authorize
the change. New outputs use the source's accepted policy.
The encoding pool returns affected members to ordinary sending before the
change and groups them again from their actual format. This operation keeps
the existing external connection and media section. Browsers without this
sender capability retain initial codec selection.

Browser publishers do not offer codec trials or declare trial supplies.
A Browser viewer can still receive an optional AV1 or HEVC picture from
an older sender or an App serving a legacy request. The receiving App can
also request a trial for its sole linked page. A locked picture cannot
serve as the original for a trial. Keep the original video until
the viewer decodes and presents the candidate. When both tracks have
comparable inbound statistics, use the existing statistics window. Keep a stable
original if the candidate drops frames, freezes or falls below the lower of
the original rate and the requested frame rate. A static picture or missing
samples alone cannot establish a regression. Audio keeps its original sender.
On resync the viewer can repeat the presentation receipt for the same live
attempt. If the sender's decision is missing, expiry alone cannot distinguish
promotion from withdrawal.
After the preparation interval, the viewer can return to the original when
it keeps decoding over a full sample window while the candidate receives
no packets and decodes no frames.
A short or cached sample cannot establish withdrawal. Keep the baseline
until a full interval is available or the counters change.
Refusal or failed preparation retires only the candidate.

Codec selection preserves the negotiated repair stream associated with the
selected primary codec. Codec restrictions must not strip recovery or disable
SRTP replay protection.

The Browser chooses the concrete encoder implementation. A reported H.264 codec
does not by itself prove hardware acceleration, and Web content cannot select a
specific MFT, NVENC, AMF, or QSV implementation.

For a manually selected format, Native capture offers Auto, Hardware
and Software. With the method set to Auto, try hardware first, then
eligible software for the same format. Never substitute software for
explicit Hardware or hardware for explicit Software. Apply that restriction
to startup, retries and live changes. Report the observed encoder separately
from the requested method. Its name alone does not establish decoding cost.
See [pending acceptance](../todo.md#now).

On Windows, if the actual AV1 format exceeds a viewer's negotiated limits,
Auto can use software AV1 for that viewer's allocated copy. Check the
derived stream against the same limits. Only readers with matching encoder
requirements and rate can share that copy.

Native capture accepts the applicable settings. Its source catalog
nominates locally available formats; the selected capture and actual output
determine which can run. Windows VP8 uses the bundled libvpx encoder
and software AV1 uses libaom. macOS also uses libaom for software AV1; Linux
uses the installed AOM `av1enc` plugin. These codec paths do not establish
hardware acceleration or successful startup on a particular device. Android's
explicit software choice uses a software-only Surface provider that accepts
the requested format; it does not silently select hardware instead.
Android can retry an eligible software provider in Auto when
the chosen provider cannot initialize. The format, fitted settings and capture
grant stay the same; a capture or graphics failure remains with that owner.
Linux retains eligible same-format providers until the first usable picture,
including when a pipeline reaches Playing but fails on its first input. A
failed pipeline retires before the next provider uses the existing capture;
failure after usable output stays with the running encoder's failure path.
Windows output details report the provider and hardware/software implementation
of the encoder that actually supplied that output. A replacement updates the
result only after its independent frame is accepted. macOS reports software
execution for libaom; Linux does so for libaom, x264 and x265.
VideoToolbox reports the active compression
session's hardware/software execution after it produces a valid picture.
Android reports the active MediaCodec provider's declared hardware or software
execution after it produces a complete picture; provider replacement retires
the previous result. Conflicting or absent implementation evidence remains unknown.
Pure forwarding and adapters without implementation evidence leave that result unknown.
Native Auto opens the compatible capture encoder and admits its first
independent frame, with a parseable initial SPS for H.264. Where VP8 is
supported, Auto allows four seconds for H.264 output and retires a failed
encoder before starting VP8. Android waits for capture input before starting
that output timeout. A manual selection requires valid output in the selected
format. Successful startup reuses the encoder and its first frame as the
shared source and preview.

Native changes use the MID's retained negotiated formats. A new representation
cannot borrow an old candidate's proof. In Auto, a confirmed encoder startup
failure excludes that family for the output's current capture encoding.
Only a negotiated H.264 or VP8 alternative remains eligible. Generic
rejection or elapsed proof time does not establish encoder failure.
[Encoding ownership and interoperability](../research/webrtc-encoder-pool.md#codec-interoperability-boundary)

For a legacy request, a Native trial may share the selected video's allocation
while its compatible H.264 picture continues unchanged. Its measured cost is
reserved; the candidate uses only the remainder. Ordinary quality recovery
takes priority, and withdrawal restores the ordinary allocation in the same
update. Other flows keep their allocations.

Android feeds the processing-usage estimator with elapsed time from Surface
submission to the matching complete encoded picture when the actual MediaCodec
execution is known. Capture and downstream-capacity waiting precede that
measurement. Hardware uses WebRTC's thresholds for pipelined encoding.
Replacing the actual provider or execution clears its processing restriction
and preserves independent quality feedback and cumulative limitation history.

Windows hardware measures admitted MFT input through its matching output,
excluding conversion and bitstream copying. When a full output queue blocks
that worker, unfinished timings crossing the wait are discarded; completed
samples remain valid. Encoding and downstream waiting keep separate owners.

For explicit HEVC selection or a legacy HEVC request, Native capture can
nominate platform-provided HEVC for a compatible ordinary peer.
The negotiated Main-tier level limits what that peer can receive. Capture and
forwarding identify the actual format from the VPS and SPS used by an
independent picture. An incoming format change replaces the encoded feed for
that layer while preserving source identity and timing. An incompatible
downstream output can resume on a later compatible independent picture.
External local input still negotiates H.264. HEVC forwarding uses encoded
pictures directly. Android uses available MediaCodec providers, Linux uses
installed GStreamer encoders and parsers, and macOS uses VideoToolbox for HEVC.
Enumeration only nominates a candidate; actual startup and receiver evidence
decide whether it can be used. Pure Server forwarding is independent of these
capture adapters and can carry compatible AV1 Main 8/10-bit and HEVC media
without decoding. Local AV1 capture still requires its expected 8-bit format.

A live Native change proves the candidate's independent frame and checks its
actual format against the current outputs' negotiated formats, including
paused outputs. Refusal keeps the incumbent. Acceptance retains the capture,
sound, publication and RTP timeline. The encoding pool continues to allocate
derived representations from current bandwidth demand; a moving bitrate is
not codec incompatibility. Allocation failure affects that representation's
consumers under the existing failure boundary. Returning to Auto restores
H.264 or VP8 selection and automatic execution. Preserve the working capture
and sound while preparing a change.

Load adaptation uses the current encoder and the accepted RTC/encoder policy
to adjust bitrate, frame rate and resolution. Piik does not switch hardware/software providers
merely because load changes. Buffering changes must account for their effect on
end-to-end latency. Platform and physical-device acceptance remain open;
[TODO](../todo.md#now) tracks them.

## Framework-Owned Adaptation

Browser WebRTC, the Native RTC SDK and accepted encoder policies own media
adaptation. Piik has no application bitrate/resolution ladder, scene
detector, periodic quality controller, manual layer selector, or
application-defined whole-room lowest-common-denominator target.

Requested ceilings, committed network allocation and actual encoded output are
separate facts. Congestion must not turn a temporary reduced output into a new
requested ceiling. Recovery demand must survive lower-layer selection and reach
the existing encoder or dormant-output owner without recreating the connection.

Native outputs share one source presentation timeline across encoder groups,
dormancy and capture replacement. Capture and refresh timestamps express elapsed
source time; encoder completion and pipe arrival do not establish another clock.
Raw capture time still owns frame admission and cadence. A local refresh uses
the capture clock; a subsequently published capture update keeps its new pixels
and advances presentation only as far as the next distinct RTP tick when needed.
Decoded-source frames retain their original source time.
Internal RTP copies reuse the original ingress's accepted remote-to-local clock
mapping. Only that ingress estimates network delay; outgoing sender reports
project the source timeline onto the media core's local clock at emission.

Each Browser direct or relay video sender owns a separate track. The original
track remains a source and local presentation track; it is never attached directly
to an outbound sender. Display capture with raw-frame stream support forwards a
bounded input clone into a generated sender track, without resizing or encoding.
This prevents encoder feedback from shrinking its own capture recovery input;
[the Chromium capture lock](../research/browser-local-encoding-pool.md#sustained-h264-recovery)
owns the evidence. Camera/received tracks and unsupported Browsers retain ordinary
clones. Capture constraints and capture metadata belong to the input. A frame
processor does not request idle refresh frames as an RTC sender does, so the input
keeps the native idle refresh through a 1 fps capture constraint; sender
adaptation has no new FPS or resolution floor. Pause gates the outgoing track. Replacement and
retirement cancel the frame pipe and stop both owned ends; an unexpected input
end belongs to the current sending operation, never the shared source or siblings.
Connection retirement also settles its pending sender and negotiation waits;
closing a Browser PeerConnection alone does not guarantee that its promises
settle. Cancellation starts before joining work that depends on it, while a
replacement still waits for the retired owner's cleanup.

Browser and Native encoder-group admission uses current native demand, not the
previously applied rate. A new or pending join must not displace an existing
rate owner by raising or retaining its budget against that owner's demand.
Revalidate pending admission before planning other memberships.

Eligible Browser P2P parents use the source-owned pool of
[ADR-0014](../adr/0014-browser-node-local-encoding-pool.md). Beyond that record:
joining another producer must fit the child's native allocation;
a quiet scene's low byte rate does not prove that producer's rate budget fits.
Pending separation remains necessary while another compatible member needs a
higher native budget; quiet output alone cannot cancel it. When that demand
leaves or the child's budget recovers, the current producer can adapt in place.
Optional reuse also preserves the healthy current output's rate budget and
observed quality within sharer ceilings through recovery-frame commitment, using
the actual candidate frame and current output rather than preparation alone.
Rejected membership retains current delivery and its recovery requests.
When a playing sender joins a running producer and immediately has to leave
because a keyframe window exceeded its original allocation while its grant
fell, it keeps sending independently. Reconsider that producer on a change
in admission conditions or evidence that a keyframe window now fits.
This does not delay initial delivery, a required downgrade or a recovery request.
A recovery frame already being written retains its owner until completion,
including across pause/resume; cancellation belongs to the output that knows
whether writing has started. A new producer seeds its
local WebRTC start rate from the native allocation, without a minimum or a change to
the outgoing connection's estimate. Producer startup protection begins at actual
outgoing publication, excluding local warmup and paused frames. The synthetic
carrier uses screen-content transport probing and preserves its frame rate
instead of adapting picture cadence a second time; the real producer keeps the
sharer's picture adaptation, degradation preference, capture constraints and
sender FPS ceiling. Outgoing transport
bitrate still follows the sharer ceiling; ordinary fallback restores its picture
sender limits. Encoded compatibility includes the destination
writer's connection-local RTP payload mapping, checked at the actual handoff.
Negotiated codec or writer incompatibility retires only
that connection's pool membership; healthy siblings keep their producers.

Each ordinary Browser PeerConnection owns stock WebRTC congestion control and
sender adaptation. Ordinary clones share one underlying media source and therefore
do not provide complete simultaneous isolation: framework source-wants aggregation
may still partially reduce frames available to sibling clones. Sibling outputs may differ;
Piik does not impose a room-wide minimum. A Browser screen sender toward a peer
that accepts video layers uses the share-generation codec and selected
ceilings. The high layer keeps the selected bitrate ceiling. Following
[LiveKit](https://github.com/livekit/client-sdk-js/blob/15ca5f8180ab8939c3a5a4dfee1d5e44f62f71cf/src/room/participant/publishUtils.ts),
the lower layer halves both dimensions at the same frame rate and defaults to
a quarter of that ceiling. Only the original local capture adjusts this value.
Fit it within the selected resolution without upscaling and multiply the
quarter by the fraction of the selected pixel area it occupies. Apply LiveKit's
150 kbps floor, capped at the selected bitrate. Unknown dimensions and relays
use the default so an already reduced received picture cannot shrink the
budget again.

libwebrtc [derives layer targets from bitrate limits](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/video/config/encoder_stream_factory.cc)
and [allocates the lower target first](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/modules/video_coding/utility/simulcast_rate_allocator.cc).
An oversized lower target can leave a small window's high layer idle.
Browser WebRTC budgets the aggregate connection. There is no backup codec or
third product preset. Viewport size does not choose a layer because a Viewer
may relay its received media.

Tracks received from a PeerConnection do not own capture constraints, so Native
capture keeps source resolution and frame-rate ownership while the sharing page
previews it.

Native parents follow [ADR-0013](../adr/0013-embedded-node-local-media.md).
A Native source with one rendition shares that encoding across its consumers,
and its encoder budget follows the largest active remote allocation within the
source ceiling. Local preview alone can use the ceiling, but cannot mask remote
demand. One shared rendition cannot provide different encoded qualities to its
children; each further encoded output has its own encoder and rate.

For a linked page displaying an incoming share, Native can select the original
compatible layer when the active UDP path sends from a host interface back to
that same address. A relayed or server-reflexive address cannot establish
this. While that display is active, the connection's video streams use the
[SDK's unpaced mode](https://github.com/TNTcraftHIM/str0m/blob/18a3671eec07886f1fc415b09da80d77419fa969/src/streams/send.rs#L481)
together because they share a pacer. Media clocks, output queues, transport
feedback and encoder budgets remain in effect. Leaving the display or changing
to a network path restores ordinary pacing.

Recovery-probe traffic is exploration, not a reduction of committed media
capacity. Allocation and encoder consumers retain the same budget through probe
settling. A locally rate-controlled output has unmet demand within its current
layer as well as demand for larger outputs; raw forwarding cannot synthesize it.
Native keyframe requests retain their output scope through coalescing; a relay
requests its single upstream stream once per batch while keeping local output
recovery separate.
Only actual independent output fulfills an encoder recovery request. A delayed
keyframe leaves the request pending while usable delta frames continue; it does
not itself fail a healthy output. Initial encoder admission still requires a
decodable starting point, and real encoding failures retain their existing owner.
Native H264 delivery checks the actual packet count of each access unit.
A receiver with Native desktop H264 derivation can receive the original stream.
Browser and forwarding-only receivers use a compatible layer or a derived
output once the original exceeds the Browser reassembly bound.
A constrained output drops an oversized access unit before assigning RTP
sequence numbers and waits for an independent picture. This leaves audio
and other outputs active. Returning from an advanced picture to an incompatible
original requires a compatible derived output; that picture can pause until
the derived output delivers its first independent frame.
[Reassembly evidence](../research/webrtc-encoder-pool.md#large-h264-reassembly)

Native relay assembly bounds both packet storage and stalled media progress.
An incomplete frame must not wait for a memory-sized packet window to fill before
requesting recovery. Quiet input and ordinary reordering remain valid.
Drain repaired pictures in sequence first. A later picture on the same
layer can pass a gap when its packets form a complete access unit and its
own parameters establish an independent picture within the accepted format.
A failed check preserves the pending repair and active decoder parameters.
After recovery, late packets from the skipped interval cannot rewind playback.

When an incoming layer keeps delivering complete pictures and its measured
arrival leads the selected layer by more than one rate window, wake the
existing selector once for that stall. Only active single-output readers
waiting on the stalled layer need this check. A fixed relay keeps its layers.
The selector still owns the budget and the switch requires an independent
picture.

Native capture uses the same screen-share output construction within sharer
ceilings. Its source, source clock and higher outputs remain independent of
lowest-output bitrate adaptation.

Each outbound PeerConnection owns its RTP identity, transport feedback and
delivered counters. Unused outputs do not inflate that edge's FPS or bitrate.
Codec workers and packet queues isolate slow children and retire with the
source generation.
On Windows, resolution/FPS adaptation keeps the capture and transport identities;
actual output dimensions update forwarding metadata without resetting sibling
stream trackers. H264 uses native NV12/MFT and WebRTC's parsed-QP adaptation;
VP8 uses the library encoder. Codec thresholds and the adaptation controller
remain WebRTC-owned. Android, macOS and Linux encoders apply the same quality
policy's size and frame-rate restrictions; Android and macOS recreate the codec
when the fitted size changes.
Android shares one Projection and capture clock across demand-driven MediaCodec
outputs. Each output's WebRTC FrameDropper uses its allocation and encoded-byte
feedback. Its schedule advances once per fresh input, including requested
keyframes. Dropping an output frame leaves capture running. If an optional
encoder is unavailable, the original output stays usable.
A relay uses one decoder process for its independently activated missing
outputs. Source-generation retirement rejects old frames before they
can change attachment.

## Screen Audio

The sharer's playback volume adjusts the share's mixed source sound and optional
commentary from 0% to 200%, starting at 100% for each share. Browser gain precedes
outgoing fanout; native gain precedes the shared Opus encoder. Source replacement
preserves the level, and room voice remains independent. Viewer volume adds only
local listening gain.

Viewer sound starts on the native output. Changing volume from 100% uses local
[Web Audio gain](https://www.w3.org/TR/webaudio/#GainNode) from 0% to 200%.
Boosted peaks can clip. One output follows
the displayed track, pause and mute, and releases its resources with the
player. Browsers without gain support and video-only system fullscreen use
native volume up to 100%.

Piik supports mono and stereo Opus content through the existing audio
track. Mono inputs remain valid; Browser and Native mixing use a stereo output.
A stereo receive preference or two-channel declaration does not prove distinct
source channels. [Fidelity evidence](../research/media-fidelity.md#stereo) owns
decoded-channel checks. Surround delivery is outside the current scope; it needs
capture, channel-layout, mixing, codec and playback support, not only a channel
count setting.

Display audio uses `contentHint = "music"`. Source audio offers 64/128/192 kbps
shortcuts and the 128 kbps default, with a custom numeric ceiling in the same
sound settings. Current Browser/native senders support 6..320 kbps: at 20 ms per
frame, 320 kbps leaves room for RTP/SRTP overhead in a 1200-byte packet, and the
[numeric audio assessment](../research/browser-screen-audio-quality.md#numeric-bitrate-assessment)
measured local 256/320 kbps encoding and reception. The numeric wire format uses
the 6..510 kbps span of [RFC 7587](https://www.rfc-editor.org/rfc/rfc7587.html#section-6.1)
independently of those shortcuts.
The native 20 ms encoder runs at constant bitrate: an average ceiling alone
would not bound VBR peaks, and Opus RTP keeps each encoded frame intact.
A request above the current sender's bitrate ceiling fails that operation
without retiring native control.
An audio-only update retains capture, media connections and video startup state.

Browser and Native receive answers request Opus stereo and the full Opus
receive range, including renegotiation. Browser senders enforce a smaller
negotiated receive limit on their own encoding, falling back to libwebrtc's
mode-dependent default when no valid limit is declared. An omitted preference
does not mean unrestricted reception. These receive preferences are independent
of the offer's receive preferences. The Browser and source still decide whether
an audio track exists and what is actually delivered.

A Native audio-process failure does not end healthy video. A later explicit
source replacement resumes audio through the existing track and encoder owner;
it does not trigger an automatic capture retry or change room audio topology.

Optional Windows screen-audio exclusion binds one selected process tree to its
PID and creation time under [ADR-0008](../adr/0008-window-scoped-audio-capture.md).
The selection lasts for the share, survives source-audio off/on and refresh,
and is never saved across App runs or rebound by executable name. Changing to a
window source or explicitly selecting no exclusion clears it. A requested
exclusion retires previous source audio before replacement preparation; failure
or target exit leaves source audio silent while healthy video and the sharer
microphone continue. Only an explicit audio/source selection resumes it. Live
sound controls reuse source replacement and its serialization owner; when the
video target and capture options are unchanged, update only the audio input.
Keep the video generation, encoder, media connections and quality evidence.
A missing capability rejects the request rather than discarding the exclusion.

## Observable Truth

Requested resolution, frame rate, bitrate, content intent, codec, and audio
quality are inputs or ceilings. Sender parameter readback and current RTCStats
are the observable result. Connection detail may show actual path, codec,
resolution, FPS, bitrate, loss, jitter, RTT, and encode/decode behavior when the
Browser exposes them; missing or reset counters remain unknown.

Web pages cannot guarantee sharer background capture, mobile background playback,
or relay execution after Browser/OS suspension. Those remain physical lifecycle
boundaries, not keepalive features.
