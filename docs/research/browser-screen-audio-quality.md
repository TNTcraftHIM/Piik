# Browser Screen-Audio Evidence

- Scope: Browser display audio and the Opus bitrate range
- Status: evidence; current controls are owned by
  [media quality](../standards/media-quality.md#screen-audio)

## Findings

- `getDisplayMedia()` may return no audio track depending on Browser, operating
  system, selected surface, and user choice. Audio constraints are preferences,
  not a portable source or fidelity guarantee.
- Screen audio is distinct from microphone/voice processing. Echo cancellation,
  noise suppression, gain control, voice isolation, channel count, and content
  hint requests must be interpreted through actual capture and RTP evidence,
  because the specifications treat them as preferences.
- One structured `sdp-transform` operation can request Opus stereo and a receive
  ceiling while preserving unrelated codecs, media sections, and attributes.
  Missing or ambiguous Opus targets leave the Browser answer unchanged, so the
  edit never damages a section it does not understand.
- Sender `maxBitrate` is a ceiling. Fresh parameter readback and interval RTP
  stats are required; content and congestion may produce lower traffic.
- Browser relay can keep screen audio in the same persistent `MediaStream` while
  source tracks are added, removed, or replaced. It does not need a Web Audio
  mix/resample graph or second clock.

## Open Evidence

- Chrome/Edge tab, window, and system-audio combinations on supported Windows.
- Real game/music quality and A/V synchronization over direct and relay paths.
- Lossy Wi-Fi/cellular concealment and Opus FEC behavior with current options.
- macOS, Android, and iOS capture/playback behavior.

## Numeric Bitrate Assessment

[RFC 7587](https://www.rfc-editor.org/rfc/rfc7587.html#section-3.1.1)
recommends 64..128 kbps for fullband stereo music with 20 ms frames, and
[LiveKit's high-quality stereo preset](https://github.com/livekit/client-sdk-js/blob/main/src/room/track/options.ts)
uses 128 kbps. These support the 128 kbps default; they are neither codec
maxima nor proof of quality for every source. Higher custom settings remain
subject to the packet and receiver bounds below.

A Chrome loopback with generated stereo audio kept the same PeerConnections
while the sender ceiling changed live, and received payload tracked roughly
96 to 320 kbps with decoded audio advancing. It is a local Browser check, not
relay, mobile, impaired-network or listening acceptance, and it establishes
continuity, not audible benefit.

- **Receive limit.** Chrome kept `maxaveragebitrate=192000` in the remote answer
  and sender codec parameters, yet later `setParameters()` calls produced about
  256/320 kbps. This runtime counterexample does not change
  [RFC 7587's receive-limit semantics](https://www.rfc-editor.org/rfc/rfc7587.html#section-7.1):
  a numeric sender setting must respect the admitted receiver limit, and SDP
  presence or successful parameter readback does not prove enforcement.
- **Packet size.** With native 20 ms frames, a tone/noise input produced
  maximum Opus payloads of 641 bytes at 256 kbps and 801 at 320 kbps. At
  510 kbps, every frame produced an RTP packet larger than the 1200-byte
  packetizer budget, and an
  [Opus payloader](https://github.com/pion/rtp/blob/v1.10.5/codecs/opus_packet.go)
  keeps each Opus payload intact. This is a packet-size result, not measured
  network loss: accepting the codec's maximum requires a transport or
  packet-duration decision, and the codec range is not every route's safe
  operating range.

RFC 7587 gives an omitted receive bitrate a mode-dependent default, not an
unrestricted value, and asks receivers to ignore out-of-range preferences;
[libwebrtc computes that default](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/audio_coding/codecs/opus/audio_encoder_opus.cc).
This is the reason behind the receive declaration and sender fallback that
[media quality](../standards/media-quality.md#screen-audio) states.

## Primary Sources

- [Screen Capture](https://www.w3.org/TR/screen-capture/)
- [Media Capture and Streams](https://www.w3.org/TR/mediacapture-streams/)
- [WebRTC](https://www.w3.org/TR/webrtc/)
- [Opus RTP, RFC 7587](https://www.rfc-editor.org/rfc/rfc7587.html)
- [sdp-transform](https://github.com/clux/sdp-transform)
