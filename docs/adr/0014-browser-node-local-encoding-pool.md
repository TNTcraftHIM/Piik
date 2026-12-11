# ADR-0014: Browser Node-Local Encoding Pool

- Status: accepted; the limits of its evidence are in [verification status](../verification-status.md)
- Scope: in force for 3.0. A Browser that relays a picture reuses these encoding groups for its eligible outputs, as the [network implementation](../research/channel-network-design.md) describes.
- Date: 2026-09-09

## Context

The [Browser pool research](../research/browser-local-encoding-pool.md) proves
that an independent local WebRTC encoder can supply real video to multiple
outgoing senders. The initial standard payload-only transform retained carrier
metadata and failed intermittent VP8 startup checks. The
selected refinement uses Chromium's existing encoded-stream API to retain the
producer's encoded payload/type and exposed codec metadata, with the outgoing
stream's RTP clock. It avoids making one downstream
connection the shared encoding authority. Small carrier encodes and local
transport/decoder work remain real costs. Measured savings and recovery vary
by codec.

This decision extends [ADR-0013](./0013-embedded-node-local-media.md) for
eligible Browser outputs. The ordinary Browser path remains available.

## Decision

1. A Browser source owner manages a bounded set of local encoding groups for
   its direct children. A consumer $c$ and a healthy producer group $g$
   are compatible when $K(c)=K(g)$. Here $K$ is the tuple of source track
   identity, negotiated codec key and video quality profile. The profile
   includes resolution, maximum frame rate, maximum bitrate and degradation
   preference; adapted dimensions alone are not a key. Raw native bitrate
   allocation (bounded by the profile ceiling, with no application bitrate
   ladder) and observed output determine producer budgets and group reuse.
   Senders start on ordinary direct encoding; a shared producer starts only
   when at least two active compatible consumers share the same raw allocation,
   or when a compatible newcomer joins an existing compatible group.
   Preparation of an unconsumed producer is bounded and retired independently of
   admission eligibility (including when native grants disappear or during
   required downgrades and profile edits, settling departing consumers through
   ordinary return or profile refusal without recreating the unused producer);
   pause time does not count against preparation, an already-consumed warm
   producer retains a compatible newcomer's optional selection until a usable
   key commits or admission changes, and deferred preparation or adoption
   preserves healthy senders and re-arms when admission conditions change.
   Warm-singleton retention keeps a successfully selected producer live
   for its last remaining consumer until normal lifecycle retirement (stop,
   disconnect, source replacement, codec change or producer failure), trading
   additional loopback work after a departure for picture continuity and
   uninterrupted live settings updates. A pooled consumer that must leave its
   group alone without a compatible existing group or second matching peer
   returns to ordinary direct encoding rather than starting a new singleton
   producer. Current and pending consumers both keep a producer live.
   [Browser encoding pool](../../src/client/media/browser-encoding-pool.ts)
2. Each group uses stock WebRTC encoding and adaptation through an independent
   local producer. Each outgoing connection retains stock ICE, DTLS-SRTP,
   bandwidth estimation, RTP packetization, pacing and loss recovery. Piik
   connects existing demand observations to group budgets and membership.
3. Reuse the connection's existing signaling, sender-mutation and retirement
   owners in the [channel transport](../../src/client/channel/transport.ts).
   A connection-owned encoded output stays attached across source
   changes. It copies complete producer frames, preserving codec/reference
   metadata, and assigns the outgoing carrier's RTP timestamp. A scaled source
   clone bootstraps negotiation; once the producer supplies real frames, the
   existing track-replacement owner installs a tiny CPU-resident Canvas carrier.
   Producer frame events drive it directly, without an independent clock timer
   or Worker. This avoids processing a full received decoder surface for every
   carrier. Chromium's `createEncodedStreams()` path is
   required for this composition. Do not force this through the standard
   `RTCRtpScriptTransform` owner restrictions, use feature flags to weaken them,
   or fabricate native frame statistics. Unsupported APIs use ordinary senders.
4. Update an owned group's rates in place; a new observation does not itself
   require recreating an encoder. Re-evaluate pending membership when a shared
   producer outgrows a waiting child's allocation; it cannot depend on bandwidth
   growth before delivering its first frame. Unproven compatibility uses ordinary encoding.
5. The original captured or received track remains intact for presentation and
   source ownership. Producers own their input clones; outgoing bindings own
   their carriers. Group queues, retained frames and references are bounded by
   admitted consumers and existing prepared operations. Last-use retirement
   closes unused producers and local connections. The outgoing encoded stream
   belongs to its PeerConnection, so replacing a source cannot detach it or
   create a second writer. Audio passes through the same API unchanged.
6. Live settings and source replacement follow the existing requested/applied
   boundary. Prepare the replacement while retaining healthy output, reject
   stale completion, and release the old group only after the owning operation
   commits. Failure preserves the prior applied state. Pause synchronously gates
   borrowed payload, including pending output; stop cancels pending preparation
   and releases resources. Local transport startup is bounded so a stalled
   producer yields to ordinary encoding before the outer route readiness
   deadline. Both local connections must connect; once connected, a quiet or
   paused source is not evidence of failure.
7. Switching requires an accepted recovery frame and compatible key/delta,
   dependency, codec and packetization metadata. Preserve ordering and discard
   obsolete data only at a valid recovery boundary. Carrier timestamps and
   sender reports must remain consistent with real content and audio timing.
   A copied frame does not preserve every internal native capture timestamp;
   paired source-age and played-audio measurements are required. Current
   H264/VP8 connections do not negotiate generic dependency descriptors and
   do not need another frame-ID mapping layer.
8. Keep producer, carrier, actual egress and receiver observations distinct.
   Receiver details use inbound decoded dimensions/FPS and received-byte rates.
   Fresh receiver reports remain authoritative for remote delivery details.
   Carrier dimensions, encode time and limitation reason describe its tiny
   encoder; they cannot establish real-picture quality or per-child CPU cost.
   Preserve raw RTCStats and report unknown when actual-media attribution is
   unproved. Quality convergence requires evidence from the attached output
   and the same receiving connection, not substituted shared-producer counters.
9. Browser-to-Native ingress and dedicated ordinary recovery candidates remain
   distinct compositions. Unproven compositions retain the ordinary Browser
   path.

## Consequences

The pool is judged by useful delivery and whole-node CPU/GPU cost against
ordinary senders; fewer full-size encodes alone do not justify it. Sampling
intervals, test budgets and fixture thresholds remain research evidence, not
product rules.

## API And Primary References

- [W3C Encoded Transform](https://www.w3.org/TR/webrtc-encoded-transform/#stream-processing)
  permits own-frame payload modification while enforcing owner and order.
- [Chromium M152 sender implementation](https://chromium.googlesource.com/chromium/src/+/refs/tags/152.0.7977.82/third_party/blink/renderer/modules/peerconnection/rtc_rtp_sender.cc)
  supports keyframe requests through `setParameters` encoding options.
- [M152 transformer IDL](https://chromium.googlesource.com/chromium/src/+/refs/tags/152.0.7977.82/third_party/blink/renderer/modules/peerconnection/rtc_rtp_script_transformer.idl)
  does not expose `generateKeyFrame`; do not assume that API exists.
- [M152 encoded frame implementation](https://raw.githubusercontent.com/chromium/chromium/152.0.7977.82/third_party/blink/renderer/modules/peerconnection/rtc_encoded_video_frame.cc)
  exposes copy construction with validated RTP timestamp metadata.
- [LiveKit encoded-stream capability detection](https://github.com/livekit/client-sdk-js/blob/main/src/e2ee/utils.ts)
  recognizes the existing Chromium API. This is reuse of an available platform
  boundary, not a claim that LiveKit provides this encoding pool.
- [Pinned WebRTC transform delegate](https://webrtc.googlesource.com/src/+/6f37672d358475cd17544121a12494da454d85fb/modules/rtp_rtcp/source/rtp_sender_video_frame_transformer_delegate.cc)
  retains original frame type and pre-transform size, motivating the metadata
  and accounting requirements above.
