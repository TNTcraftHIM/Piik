# ADR-0013: Embedded Node-Local Media

- Status: accepted
- Scope: in force for 3.0 as the rules for a parent's direct children, with one difference: 3.0 shares forwarded encodings among children but keys each derived encoder to one child's output and representation ([encodings](../../prototype/channel-native/src/media/encodings.rs)), so two children that need the same derived encoding at the same rate each run an encoder. Published 2.x keeps its Pion, LiveKit and SFU embedding on `main`; 3.0 uses the Native RTC SDK of [ADR-0016](./0016-shared-rust-core.md).
- Date: 2026-09-07

## Context

The [encoding comparison](../research/node-local-encoding-probe.md) and
[decode comparison](../research/node-local-browser-probe.md) establish real
unused-layer cost and codec lifecycle costs, but not complete network/hardware
acceptance. Mature simulcast implementations provide the starting model.

## Decision

1. Every parent, including the source, owns only its direct children's media
   demands; indirect descendants are not included. Keep the existing single
   room authority, committed route graph and serial route operation. Media
   layer changes are not topology operations.
2. Forward a suitable existing encoding. Derive a missing lower output at its
   direct parent and share that encoded output among compatible children. Do
   not create an encoder per child. A forwarding-only healthy relay creates no
   decoder/encoder group just to manufacture unused fallback layers.
3. An already-needed encoding group uses a finite highest-demand envelope:
   produce the highest required output and its lower fallbacks, and stop upper
   outputs no child needs. This is not a promise of a single source encode under
   all conditions. Representation settings come from the chosen media component
   within Host ceilings, not a new Piik quality score or arbitrary ladder.
4. Each child receives only its selected output. Multiple active encodings do
   not imply sending every output to every child. Preserve the original input,
   source clock and unaffected siblings. Playback quality, cadence and recovery
   take priority over reducing the number of encoders.
5. Mature media components own bandwidth estimation, rate allocation, pacing,
   loss recovery and safe switching; the shared group owns representation
   lifetime and reuse.
6. Pure Browser peers retain normal WebRTC capture/senders and can consume the
   same H264/VP8 output. No Browser encoded-passthrough promise, new codec family
   or application transport is introduced by this architecture;
   [ADR-0014](./0014-browser-node-local-encoding-pool.md) refines Browser reuse.

Framework estimates distinguish desired, available and actually delivered
output so missing high input cannot be mistaken for a healthy high-quality path.

## Consequences

The Native integration uses one complete stock WebRTC encoding/adaptation
pipeline per shared local output. Its source adapter, rate correction, resource
feedback and input dropping share that output's lifetime; they are not cloned
per consumer behind an encoder cache. The transport owns the input bitrate
budget and forwarding. Ordinary encoder adaptation preserves the unadapted
capture/received original, source timeline and route identity. The
[encoder-pool evidence](../research/webrtc-encoder-pool.md) shows why sharing
the codec alone loses reuse or churns under independent drops.

Incompatible direct-child budgets own separate adaptive outputs. Equal effective
requests within the same source generation, codec, preference and ceiling may
share; dimensions alone are not a compatibility key. Rates update an owned
pipeline in place, not by recreating it for every bitrate sample. Membership
changes wait for independent recovery, retain existing transport identity and
stop the last unused codec slot. The original input is not lowered by a derived
group. Physical codec slots are bounded by endpoint admission; each connection
sees the original plus its assigned adaptive output. No ancestor lookup, extra
upstream layer subscription or new congestion policy is introduced.

- Extra low encodes, decoder work, frame copies and upload remain real costs.
  A fixed set of layers does not solve bandwidth below its lowest layer or CPU
  overload; those cases need framework adaptation.
- The lowest available output of a live local rate-controlled codec stays at a
  positive budget rather than pausing. Cold codec preparation and existing
  estimation windows still impose transition cost, so eventual recovery does
  not establish low-bandwidth latency parity.

## References

- [RTP simulcast design and tradeoffs, RFC 8853](https://www.rfc-editor.org/rfc/rfc8853)
- [RTP switching and source projection, RFC 7667](https://www.rfc-editor.org/rfc/rfc7667)
- [LiveKit demand envelope](https://github.com/livekit/livekit/blob/v1.13.6/pkg/rtc/dynacast/dynacastmanagervideo.go)
