# Scoped Go Dependency Changes

Use the shared [upstream refresh procedure](../../CONTRIBUTING.md#temporary-dependency-patches)
to compare retained patches with current official source.

The root `go.mod` replaces these two modules with local source. They retain
their original module paths and Apache-2.0 licenses. The checked-in source,
upstream tests and focused regressions are built and tested by
`npm run check:go`.

| Module | Source baseline | Local changes |
| --- | --- | --- |
| `go-nat` | [netbirdio/go-nat at 6b2c8c5c74e8](https://github.com/netbirdio/go-nat/tree/6b2c8c5c74e8331ed41811cfd2fdc4c3dd8c3ff0) | NAT-PMP honors contexts, assigned ports and deletion; optional PCPv6 finishes inside Piik's mapping budget so it cannot withhold successful IPv4; regressions retain both gateway paths |
| `go-nat-pmp` | [jackpal/go-nat-pmp v1.0.2](https://github.com/jackpal/go-nat-pmp/tree/v1.0.2) | Context-aware request methods, deadline/cancellation through UDP I/O, adapted recorder/test caller, and a module manifest |

Upstream source and tests are retained, excluding examples and CI configuration.
Modified upstream files carry a notice; formatting follows the project Go
toolchain. The package notice collector reads the replacement modules' license
files directly, so App archives retain their attribution.

Assigned-port and deletion handling repair NAT-PMP behavior. The Context methods
extend cancellation support; the shorter optional PCPv6 waits are Piik's mapping
budget policy. These changes preserve the gateway selector and PCPv6 composition.
The [NAT research owner](../../docs/research/nat-traversal.md#gateway-and-survey-limits)
describes the runtime limits. Do not add a second gateway client in Piik.

When maintained upstream revisions cover these fixes and the same regressions
pass, replace both local module directives with version pins, remove their source
directories and the extra dependency test patterns in `scripts/check-go.mjs`.
Until then, review updates against the named baselines; do not edit Go's shared
module cache or apply build-time patches.

## LiveKit Send-Side Bandwidth Estimation

`livekit/sendsidebwe` retains only the eight source files from
[LiveKit v1.13.6's package](https://github.com/livekit/livekit/tree/v1.13.6/pkg/sfu/bwe/sendsidebwe),
with its original `LICENSE` and `NOTICE`. It uses the existing pinned LiveKit
interfaces; the rest of LiveKit comes from the pinned Go dependency, including
the temporary allocator input described below. No build-time patch is applied.

Measurement corrections are marked in the modified files: probe finalization
returns the current acknowledged capacity and rejects invalid/empty feedback;
probe timing begins with its first acknowledged packet, excluding pre-probe idle
time; congestion statistics retain the packet that starts each new CTR group,
including its received/lost accounting; overlapping TWCC feedback changes each
packet's state once, retaining late ACKs without duplicating counts or moving
the receive-time baseline. Only new observations advance congestion state.
Group loss membership covers the packet tracker's history. Delay measurement
advances in send order with a receive-time watermark, while older ACKs repair
counts without rewinding it. Reset reseeds that delay baseline without discarding
delivery history. Piik's shared
forwarding package uses this copy for both individual transports and publications.
The copy carries the send-side settle correction from [upstream #5247](https://github.com/livekit/livekit/pull/5247).
Native transport also measures the probe duration in the same monotonic clock
as the LiveKit prober's creation timestamp.
Two recovery policies accompany those corrections. Inconclusive probes use
existing backoff from completion without growing the next probe or reporting
measured congestion. Delay inference tolerates clock-rate skew using RFC 6817 A.2's
500 ppm virtual-sender-clock allowance; packet timestamps, acknowledged traffic
and loss remain unadjusted. Long, lossless TWCC controls and real queue/loss
recovery controls exercise both policies.
Its regression checks use real TWCC feedback and retain the no-feedback and
idle-before-probe controls. The
[media research owner](../../docs/research/node-local-media-design.md#send-queue-recovery)
records the runtime evidence and remaining limits.

The package notice collector still includes LiveKit's upstream license and
notice through the other compiled LiveKit packages. When a maintained upstream
version covers these corrections and the same regressions pass, remove this
directory and restore the upstream imports. Review dependency bumps against the
named baseline; do not evolve a separate congestion-control algorithm here.

The LiveKit dependency includes
[upstream #5013](https://github.com/livekit/livekit/pull/5013), which restores
probe delivery after cached RTX packets expire. Its earlier
[padding correction](https://github.com/livekit/livekit/pull/4993) also replaces
Piik's former padding writer. Those repairs use the upstream dependency; no
additional LiveKit package is copied here. The local send-side measurement
corrections above remain necessary.

The dependency also includes [upstream #5018](https://github.com/livekit/livekit/pull/5018)
and [#5019](https://github.com/livekit/livekit/pull/5019): dummy-start timestamp
offsets stay within the RTP clock's wrap domain and are cleared on receiver
restart. These correct layer/source-switch continuity in the existing DownTrack;
Piik adds no timestamp repair alongside it.

The retained detector also includes [upstream #4935](https://github.com/livekit/livekit/pull/4935)
and its regression from v1.13.9, adapted to standard Go assertions. Reserved
TWCC symbols carry no receive delta: skip their measurement rather than consuming
the next packet's delta or indexing past the feedback array.

### Local Encoder Probe Demand

Until [upstream #5016](https://github.com/livekit/livekit/pull/5016) is available,
the root module replaces LiveKit with the immutable
[3fb53ddc revision](https://github.com/TNTcraftHIM/livekit/commit/3fb53ddcdd0f9b2539e9dea54a6692276dba9051),
based on [upstream v1.13.11](https://github.com/livekit/livekit/tree/385aa40f9292fe1db8caad87301e4b285b7c198a).
The patch adds optional local encoder demand to `StreamAllocator` and regression
tests. Native publication uses that input. Ordinary forwarding leaves it unset.
Probe pacing and elapsed logging use the same monotonic clock as their start time.
The tag includes [upstream #5055](https://github.com/livekit/livekit/pull/5055),
which permits concurrent retransmission reads. The existing allocator still
owns probe timing, congestion response and allocation; encoder demand does not
change track-deficiency state. No allocator source is copied into Piik and no
build-time patch is applied.

The explicit `TestPublicationConstrainedRecovery` gate and the upstream tests
cover recovery and withdrawal without replacing measured source rates or
capacity. Once an upstream revision supports this input and passes those
checks, remove the replacement directive and its replacement checksums. The
separate local send-side estimator corrections retain their own removal gate.

## Pion ICE Consent And Local UDP Addresses

The root module uses the MIT-licensed
[patch `2e1dd5d2`](https://github.com/TNTcraftHIM/pion-ice/commit/2e1dd5d246fb34705a6f90bdd42ccd1d8879bdb2),
based on Pion ICE v4.4.9. It applies
[Pion #894](https://github.com/pion/ice/pull/894) to expire send consent without
an authenticated response and to handle explicit revocation. The UDP mux also
keeps candidates on a wildcard socket distinct by their actual local address,
so a valid response reaches the candidate that sent its request. Piik enables
packet information through the Apache-2.0
[hybrid adapter](https://github.com/vnxme/hybrid/tree/v0.1.1), retaining the
original prepared socket. A hosted SFU advertising one public IPv4 keeps its
single logical candidate and kernel source selection.

Remove the replacement and its checksums once an official compatible release
passes consent expiry and revocation, multiple-local-address delivery,
prepared-socket reuse and public-address SFU checks. The packet-info hook changes
socket routing; it does not relax consent validation.

## Pion H.264 Profile Matching

Until [upstream #3668](https://github.com/pion/webrtc/pull/3668) is available,
the root module replaces Pion with the immutable
[94d7bae6 revision](https://github.com/TNTcraftHIM/pion-webrtc/commit/94d7bae66f92a292d84194daf848d9d5dc8ba14b),
based on [official v4.2.29](https://github.com/pion/webrtc/tree/96acb16fcd2d00ec0c8a3ac372b078d73ae4722f).
The patch matches equivalent H.264 subprofiles according to [RFC 6184 Table 5](https://www.rfc-editor.org/rfc/rfc6184.html#section-8.1).
Without this repair, an offer containing Constrained Baseline `42c01f` and VP8
can select VP8 even though the receiver prefers and supports that H.264 profile.
The patch changes only profile matching and its regressions; level and
packetization handling stay upstream-owned. Piik adds no SDP aliases or local
Pion source. The package notice collector reads the replacement's MIT license.

Once an upstream revision passes the actual receiver negotiation and encoded
forwarding controls, remove this replacement and its checksums. Keep the mixed
H.264/VP8 regression in the existing media-edge receiver test table.

## Pion Repaired-Packet Identity

The shared [RTP receive adapter](../media/forwarding/codecs.go) uses the negotiated
primary codec for packets Pion identifies as repaired. In Pion v4.2.23,
[`receiveForRid`](https://github.com/pion/webrtc/blob/v4.2.23/rtpreceiver.go)
initializes the codec before the first primary read initializes `PayloadType`;
an earlier RTX packet can therefore be queued with payload type zero.
Ordinary packet validation remains unchanged. A real simulcast/NACK regression
fences that ordering without sleeps and fails when the correction is removed.
Remove the adapter when a maintained upstream version passes that same control
without it; this repair adds no second retransmission handler.

Pion's [wire-level NACK generator](https://github.com/pion/interceptor/blob/v0.1.51/pkg/nack/generator_interceptor.go)
also does not observe repaired primary sequence numbers. Native receive and SFU
publication use the public [interceptor options](https://github.com/pion/webrtc/blob/v4.2.26/interceptor.go)
to leave video NACK generation to their existing LiveKit input buffer, after
deencapsulation. That buffer retries missing packets and removes repaired holes;
its existing RTCP callback returns NACKs to the actual upstream SSRC. Pion retains
audio NACK behavior, receiver reports, TWCC and the retransmission responder.
The shared real-peer regression holds a hole open, restores its exact primary
packet through RTX, and verifies that retries stop on both receiving paths.
