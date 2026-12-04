# Live media in a small room: distribution, budget, codecs

## Summary

1. Every stream runs over a single-parent tree per rendition, rooted at the sharer; a forwarder passes on the rendition it is itself watching, undecoded.
2. There are three deciders, each using facts it already holds: the site plans topology, each sender sets the rate of its own hops, each viewer fails over by itself.
3. A device's uplink is one shared quantity, kept as *proved* (the most it has delivered in total) and *ceiling* (where several of its connections congested together).
4. The planner spends proved capacity only; when it wants more it says so, and the estimator proves it with short padding probes on existing connections.
5. There is no speed test and no trial viewer.
6. The budget unit is bits per second of uplink: voice first, then the device's own share, forwarded video, probes, and files from what is left.
7. Reports carry coarse buckets; addresses reach only linked peers, and raw measurements never leave the device.
8. "Mesh" means spare connections with a second parent ready, added slowly; a parent that vanishes silently costs a held frame for about a second.
9. Codecs are elected per share and per rendition: a floor in H.264 or VP8, a better rendition beside it, and viewers moved one at a time after an invisible trial.
10. Messages, units and the privacy boundary are the costly decisions; every heuristic stays on one side of a message and remains free to change.

Bracketed tags refer to the source table near the end.

## 1. What is estimated

**Principle: an estimate is what has been proved.** The standard controller can say no more: its estimate is held below 1.5 times the rate actually received and rises only through probes [GCC, probe].

- **Per connection:** the transport stack's estimate, RTT and loss, used only by the sender.
- **Uplink per participant**, shared by all its connections:
  - *proved* is the windowed maximum of the acknowledged send rate summed over all connections (BBR's max filter applied to the host) [BBR].
  - *ceiling* is that sum when two or more connections to different peers signal over-use together, which places the bottleneck on the participant's own link. This is a crude shared-bottleneck test; the full one needs about 20 seconds of statistics and is experimental [RFC 8382].
  - *budget* is 0.85 × proved (GCC's decrease factor, as headroom for keyframes and retransmission), under the person's optional cap.
  - One allocator per device divides the budget and caps each connection at the smaller of its own estimate and its share. This is the flow-state-exchange idea with the controllers untouched [RFC 8699].
- **Probing is a step of the estimator.** The plan tells each participant the uplink the planner would like to use (`want_up`).
  - If that exceeds *proved*, the estimator sends padding clusters at 1× and then 2× the wanted total, split across its open connections so their sum loads the uplink. This is libwebrtc's allocation probe, with clusters of at least 5 packets and 15 ms [probe].
  - On join, the usual 3× and 6× start-up probes ride the first voice connections.
  - Browsers cannot craft probes, so a browser is planned on what it has delivered.
- **No speed test, ever.** It needs a server, and the only one is the operator's uplink, the resource being protected. It measures the path to the site rather than to peers, and it is stale within minutes. libwebrtc, LiveKit and BBR all probe in-band [probe, LiveKit, BBR]. Self-declared capacity is also out: in a deployed overlay 28% of users gave wrong or inconsistent answers [ESM04].
- **Downlink:** the mirror image at the receiver. It matters on cellular and weak Wi-Fi.
- **Processing:**
  - Encoding: time per frame under 85% of the frame interval, with output rate equal to capture rate [overuse].
  - Decoding: time per frame and dropped frames.
  - Forwarding: pacer lateness only; it is cheap and uplink runs out first.
  - Transcoding: one decode plus one encode, proved by the trial in section 6.
  - Operating-system facts (on battery, metered network, thermal pressure) mark a device *reluctant*.
- **Per pair:** reachability exactly as ICE proved it (direct, relayed only, failed, untried) and an RTT bucket. It is never predicted from NAT type.
- **Freshness and error:** each value carries a basis (proved, probed, inferred) and an age.
  - A value unexercised for ten minutes is stale and is re-proved before use.
  - Decreases apply at once; increases apply after holding.
  - An over-estimate shows as coincident over-use: the ceiling falls, the sender sheds within its own hops immediately, then reports.
  - An under-estimate shows as unmet want beside idle budget, and triggers a probe.
  - Each device keeps its last proved values per network, so a known home link starts warm.

## 2. The budget's unit and a flow's cost

The unit is **bits per second of sustained uplink** (and downlink) at one participant. A flow costs the measured wire rate of its rendition, including headers and retransmission, published by the source as a bucket and charged once per child. A standby claim (section 5) costs no bits but holds budget, sized for one failure rather than the sum.

Order on one uplink, strict between classes:

1. Voice: Opus at 28–40 kbps [RFC 6716], which I estimate at about 50 kbps on the wire, and almost nothing when silent.
2. The device's own share to its direct children, since nobody else can supply it.
3. Forwarded video, light renditions before full.
4. Probe padding.
5. File bytes, paced into what the budget leaves. A separate scavenger controller is rejected: LEDBAT may add up to 100 ms of queue, which live media on the same uplink would feel [RFC 6817].

Within a class, shares are weighted in the manner of [RFC 8835].

**Several shares** are separate trees drawing on the same budgets. Demand is what each viewer actually displays, so a hidden share costs nothing. Everyone gets a light rendition of each displayed share before anyone gets a full one [Signal, Jitsi].

The person's cap limits what the device lends to others; zero makes it a pure leaf. The operator's forwarder has the same cap.

## 3. Who decides the graph

Authority is split by who already holds the facts.

- **Topology: one decider per room, at the site.** It holds room state and signalling, outlives every participant, and makes loop-freedom and joint budgeting across shares hold by construction. Central control for groups of tens is ALMI's design [ALMI].
- **Rate on each hop: the sender.** Each hop has its own congestion control and layer choice, as in a selective forwarding middlebox [RFC 7667]. Nothing is reported for this.
- **Failover: the viewer**, onto a precomputed alternate (section 5).

Two common approaches are rejected:

- **Each participant choosing its own parent.** ESM gossips member addresses to random members and converges by probing candidates, which is "one more and see" in another form [Narada, ESM04].
- **A selective forwarding server.** That server would be the operator's uplink. Its allocation rule is kept; its forwarding is lent by participants [Signal].

If the site is down, media keeps flowing and failover still works; only re-planning stops.

**Requirement 7.**
- Candidates are relayed only between two participants the plan links, and are not stored. At 50 people an address reaches four to six peers, not 49.
- Raw measurements stay on the device.
- The decider receives quarter-octave buckets and holds them in memory for the life of the room.
- A participant sees only its own rows of the plan.
- The accepted trade-off is that the site learns coarse capacities.

**Messages** (versioned; unknown fields ignored):

- `caps`, participant to decider: per codec `{codec, direction, max_pixel_rate, basis}`, plus `can_forward`, `can_transcode`, `reluctant`, `lend_cap`.
- `report`, on bucket change and at a slow refresh: `up{bucket, basis, age}`, `down{…}`, `edges[{peer, state, health, rtt}]`, `wants[{share, rendition}]`. A sharer adds `renditions[{id, codec, size, rate, layers[], content}]`.
- `plan`, decider to one participant: `epoch`, `links[{peer, role: parent|child|spare, share, rendition, max_rate, path}]`, `want_up`, `encode[]`.
- Between peers: `subscribe`, `unsubscribe`, `goodbye`, `hold`, `alive`, and standard keyframe requests.

## 4. The planning

**Objective, in strict order:**

1. Every viewer of a share receives a rendition it can decode.
2. Fewest viewers below the rendition they want.
3. Least use of the operator's forwarder, then of reluctant devices, then of transcoding hops. A forwarding browser re-encodes, so it counts as a transcoding hop.
4. Smallest depth.
5. Fewest changes.

**Constraints:** outgoing flows within budget and incoming within downlink; edges on proved pairs; a forwarder forwards only a rendition it receives; one parent per (share, rendition), hence no loops.

**Method: incremental greedy, never a global re-solve.**

- *Join or new want:* attach to the shallowest node that holds the rendition, with budget and a proved pair; ties go to lower RTT.
- *Share start:* the whole tree is computed before the first frame, because members and budgets are already known. That is allocation ahead of demand.
- *Leave or failure:* viewers have already switched; the decider confirms and assigns new spares.
- *Budget falls:* the sender has already lowered layers; the decider moves a child that has a ready spare.
- *Improvement, slowly:* one move at a time, ranked as follows.
  - Off the operator's forwarder (a transparent path upgrade [Tailscale]).
  - Up to the wanted rendition.
  - Strong devices toward the root. Treating hosts by contribution cut rejections from 78% to 11% in simulation [ESM04].
  - Shallower where playback is poor.

Every move is make-before-break: subscribe to the new parent, switch on an aligned frame, drop the old. If the new path is not ready, nothing changes.

**Damping:**
- Reports are bucketed, with hysteresis.
- Repairs are immediate; improvements are rate-limited.
- Each move is judged afterwards by playback (freezes, rendered frame rate, delay).
- A move that did not help is reverted, and the edge takes a decaying penalty [RFC 2439].

**By size:**

- *2:* one edge, direct if ICE succeeds, else the forwarder if offered.
- *8:* a star while the sharer's budget covers seven copies; otherwise two or three strong peers fan out. Voice is a full mesh, which also proves every pair.
- *20:* depth 2–3. Voice stays meshed only while 19 flows fit every budget; otherwise it uses one shared tree whose nodes forward the loudest few undecoded [RFC 6464].
- *50:* depth 3–4, with four to six connections each; planning is a few hundred comparisons.

## 5. Redundancy

**Decision: "mesh" is spare connections with a second parent ready.**

| Option | Idle cost | Decision |
|---|---|---|
| Spare connection | a consent check about every 5 s [RFC 7675]; radio wake-ups on phones | yes, one per viewer |
| Second parent ready | a shared budget claim | yes |
| Duplicated media | double the scarcest resource | no |
| Striping across trees | needs coding that hardware encoders do not produce [Magharei] | no |
| Mesh-pull swarming | a buffer of tens of seconds [CoolStreaming] | no |
| Longer playout buffer | delays every frame for everyone, always | no |

The spare already receives the same rendition, is not the viewer's descendant, and reaches the source without passing through the viewer's parent. This is the node-protecting alternate of IP fast reroute [RFC 5286].

**Silent loss.**
- Consent expiry takes 30 seconds, so detection is by media silence. A parent sends something on every stream at least every 100 ms (`alive` when the screen is static).
- After about three missed intervals the viewer sends `subscribe` to its spare while keeping the old link; whichever delivers first wins.
- The spare forwards, and passes one keyframe request to the source, rate-limited per rendition [mediasoup].
- A forwarder that has lost its own parent sends `hold`, so its subtree waits briefly instead of cascading.
- The viewer sees the last frame held for roughly half a second to a second; voice continues. This figure is a design estimate, not a measurement.
- A `goodbye` produces no gap.

**The slow path.** A joiner has a primary only. After a few minutes of steady playback it is given one spare. Spares are opened one at a time across the room, untried pairs first, which also fills in reachability.

## 6. Codec election

**Scope: per share and per rendition, never the room.** A share has at most two renditions live, the *floor* and the *better*, and each viewer is on one. A forwarder forwards what it watches, so a subtree shares a codec, and the planner groups capable viewers under capable forwarders.

*Rejected:* one codec that the streamer can encode and all viewers can decode, renegotiated at each join and leave [Discord]. With that rule one old phone moves everyone back, and third-party client reports describe a freeze at each switch. Here the phone takes the floor and nobody else notices.

**Floor:** H.264 Constrained Baseline or VP8, both mandatory for browsers [RFC 7742]. The choice is whichever every current viewer decodes and the sharer encodes at lower measured cost.

**Learning ability, with no vendor list:**

1. *Claim:* what the platform reports (codec capabilities, Media Capabilities `smooth` and `powerEfficient`, Android performance points) [W3C, Android]. A claim only nominates.
2. *Encode trial:* the sharer runs the better encoder beside the floor on the real content at real size and rate.
   - It passes when encode time stays under 85% of the frame interval, output matches capture, and the floor encoder is unharmed, for 30 seconds. It is watched thereafter.
   - Sunshine likewise validates encoders by opening real sessions, and libwebrtc falls back when one fails [Sunshine, fallback].
3. *Decode trial:* the viewer receives the better rendition beside the one it displays and decodes off-screen for about ten seconds.
   - It passes with decode time within the frame interval, no drops and no errors. Software decoding passes on the same terms.
   - The cost is double downlink for those seconds, so one viewer at a time.
4. *Memory:* each device stores `{codec, implementation, proved pixel rate, date, outcome}`. Failures expire, so an updated driver is retried.

**Upgrade:** a viewer that passes keeps the shadow stream as its picture. When the floor has no viewers its encoder stops, and the room has moved. AV1 or H.265 is settled by results; a tie goes to AV1, since H.265 in Chromium is hardware-only [Chrome].

**Fallback:**
- Sustained decode trouble returns that viewer to the floor by the same move. If the floor had stopped, the sharer restarts it and the viewer keeps its present picture meanwhile.
- Encoder overload ends the better rendition after its viewers have moved.
- A late joiner without a stored proof starts on the floor. Nobody's only picture is ever in an unproved codec.

**Layers and encodings:**
- Temporal layers are used in every rendition whose encoder passes a trial for them. A sender can then lower frame rate for one weak child without touching the source.
- The two renditions are also the quality ladder. The floor is the light rendition while both exist; afterwards a light rendition, if wanted, uses the better codec. That is two encoders, or three during a floor change.
- Spatial scalable coding is left out, but `layers[]` is on the wire from the start.
- Content class is measured from the capture's changed regions. Text keeps native resolution and gives up frame rate; motion does the reverse [content-hint].
- A browser sharer uses one sender per rendition, since switching codec inside a sender may be refused [W3C].

**During a switch** both decoders run, and the display swaps on a frame of matching capture time. There is no black frame and no resize.

## 7. Failure modes

| Failure | What people see |
|---|---|
| Parent sleeps silently | held frame for up to about a second; voice continues |
| Spare gone as well | freeze of a few seconds and "reconnecting" |
| Uplink over-estimated | that sender's children lose frame rate while the picture stays sharp; a child may be moved invisibly |
| Uplink under-estimated | someone holds a light rendition until a probe completes |
| One viewer on bad Wi-Fi | only that viewer drops frame rate or rendition |
| Site unreachable | pictures and voice continue; no joins or new shares |
| No path, and forwarder off or at its cap | that viewer has no picture from that sharer, and is told why |
| Better codec fails a trial | nothing |
| Decoder fails after upgrade | freeze under about a second, then the floor; the failure is remembered |
| Hardware encoder lost mid-share | brief freeze, then software floor at lower frame rate |
| Sharer with a 2 Mbps uplink | one copy to the strongest peer, which fans out; with no capable peer, light renditions for all |
| Flapping forwarder | damped to a leaf; its children are moved once |

## 8. Cost of change after release

**Frozen, most expensive first:**

1. The split of authority and the message set, in particular that a viewer may subscribe to its spare without asking.
2. Units and quantisation: bits per second, log buckets, the basis enumeration.
3. The rendition descriptor: open codec string, `layers[]`, content class.
4. The privacy boundary. Fields can be added later but never withdrawn, so it starts minimal.

**Cheap:** the device-local proof and estimate stores, which are versioned and discardable. The site stores nothing about links.

**Free:** planner order, margins, probe schedule, trial lengths, damping constants.

**First version, complete for its users:** everything above, with single-parent trees, one spare, two renditions, temporal layers, a floor plus one better codec, in-band probing, and the forwarder as last resort.

**Compatible later:** spatial layers, a second spare, forward error correction, transcoding hops on strong desktops, further codecs.

## 9. What to measure

- **Estimator:** share of assignments that hit a ceiling within a minute; unmet want beside idle budget; probe bytes over media bytes.
- **Playback:** freezes per viewer-hour, rendered over source frame rate, capture-to-display delay by depth, time to first picture [W3C].
- **Failover:** gap distribution after silent loss; share of viewers with a ready spare after five minutes; cascades.
- **Stability:** moves per viewer-hour, reverted moves, visible moves (expected: none outside failures).
- **Forwarder:** bytes relayed over total; relayed pairs that had a direct path (expected: none).
- **Codecs:** share-minutes on the better codec, trials passed and failed, fallbacks after upgrade, frames repeated across a switch.
- **Isolation:** correlation between one viewer's loss and the others' frame rate (expected: none).
- **Privacy:** peers that learned each address, against room size.

All of this is gathered on the devices, shown in a diagnostics view, and reproduced in an emulated-network harness at 2, 8, 20 and 50.

## Mature systems read

| Tag | Source | Took | Rejected or note |
|---|---|---|---|
| GCC | [draft-ietf-rmcat-gcc-02](https://datatracker.ietf.org/doc/html/draft-ietf-rmcat-gcc-02) | estimate bounded by 1.5× received rate; 0.85 decrease | — |
| probe | [libwebrtc probe_controller.cc](https://chromium.googlesource.com/external/webrtc/+/lkgr/modules/congestion_controller/goog_cc/probe_controller.cc) | allocation probes at 1× and 2×, start-up 3× and 6×, cluster size | its per-connection scope |
| BBR | [draft-ietf-ccwg-bbr](https://datatracker.ietf.org/doc/html/draft-ietf-ccwg-bbr) | windowed maximum of delivery rate | — |
| RFC 8699, RFC 8382 | [coupled control](https://www.rfc-editor.org/rfc/rfc8699.html), [shared bottleneck detection](https://www.rfc-editor.org/rfc/rfc8382.html) | one holder of the summed rate; the shared-bottleneck idea | the full statistics |
| LiveKit | [stream allocator](https://github.com/livekit/livekit/blob/master/pkg/sfu/streamallocator/streamallocator.go), [defaults](https://pkg.go.dev/github.com/livekit/livekit-server/pkg/sfu/streamallocator) | padding probes at 120% when deficient | the server |
| Jitsi | [allocation.md](https://github.com/jitsi/jitsi-videobridge/blob/master/doc/allocation.md) | receiver constraints; stepwise priority loop | speaker-ordered last-N for shares |
| Signal | [group calls](https://signal.org/blog/how-to-build-encrypted-group-calls/) | low layers for all first; mesh does not scale | the forwarding server |
| RFC 7667 | [RTP topologies](https://www.rfc-editor.org/rfc/rfc7667.html) | independent legs per hop | — |
| mediasoup | [scalability](https://mediasoup.org/documentation/v3/scalability/) | keyframe request delay | — |
| ALMI | [USENIX 2001](https://www.usenix.org/conference/usits-01/almi-application-level-multicast-infrastructure) | central controller for tens of members | periodic full recomputation |
| Narada, ESM04 | [SIGMETRICS 2000](http://www.cs.cmu.edu/~dragnet/15744/papers/esm.pdf), [USENIX 2004](https://www.usenix.org/legacy/event/usenix04/tech/general/full_papers/chu/chu_html/) | contribution-aware placement; automatic estimation; NAT awareness | gossip, candidate probing, self-report, 5 s detection |
| CoolStreaming, Magharei | [INFOCOM 2005](https://www.cs.sfu.ca/~jcliu/Papers/CoolStreaming.pdf), [INFOCOM 2007](http://mirage.cs.uoregon.edu/pub/infocom07-treemesh.pdf) | — | swarming and multi-tree striping: delay, coding |
| RFC 5286 | [loop-free alternates](https://www.rfc-editor.org/rfc/rfc5286.html) | node-protecting spare | — |
| RFC 7675 | [consent freshness](https://www.rfc-editor.org/rfc/rfc7675.html) | idle cost of a spare | 30 s expiry as a detector |
| RFC 2439 | [flap damping](https://www.rfc-editor.org/rfc/rfc2439.html) | decaying penalty | — |
| Tailscale | [NAT traversal](https://tailscale.com/blog/how-nat-traversal-works) | transparent path upgrade | relay first: the relay here is a friend's uplink |
| Discord | [Go Live](https://discord.com/blog/how-it-all-goes-live-an-overview-of-discords-streaming-technology), [third-party report](https://github.com/ViceVerse-cz/Serein/issues/1326) | send only when watched | room-wide codec; slowest viewer limits all |
| Sunshine | [video.h](https://docs.lizardbyte.dev/projects/sunshine/latest/video_8h_source.html), [probe call chain](https://github.com/SunshineStream/Sunshine/pull/6054) | proof by real encode session | — |
| fallback, overuse | [fallback wrapper](https://chromium.googlesource.com/external/webrtc/+/lkgr/api/video_codecs/video_encoder_software_fallback_wrapper.cc), [overuse detector](https://webrtc.googlesource.com/src/+/refs/heads/main/video/adaptation/overuse_frame_detector.h) | fall back on failure; 85% | never retrying the primary |
| W3C, content-hint | [WebRTC](https://www.w3.org/TR/webrtc/), [Media Capabilities](https://www.w3.org/TR/media-capabilities/), [stats](https://www.w3.org/TR/webrtc-stats/), [content hints](https://www.w3.org/TR/mst-content-hint/) | claims; playback statistics; text against motion | claims as proof |
| RFC 7742, Chrome | [video codecs](https://www.rfc-editor.org/rfc/rfc7742.html), [H.265 intent](https://groups.google.com/a/chromium.org/g/blink-dev/c/3h8lL8a377c/m/_vnatJetAQAJ) | the floor; H.265 has no software fallback | — |
| RFC 8835, RFC 6817 | [transports](https://www.rfc-editor.org/rfc/rfc8835.html), [LEDBAT](https://www.rfc-editor.org/rfc/rfc6817.html) | weighted priorities | LEDBAT beside live media |
| RFC 6716, RFC 6464 | [Opus](https://www.rfc-editor.org/rfc/rfc6716.html), [audio level](https://www.rfc-editor.org/rfc/rfc6464.html) | voice cost; loudest-speaker forwarding | — |
| Android | [PerformancePoint](https://developer.android.com/reference/android/media/MediaCodecInfo.VideoCapabilities.PerformancePoint) | a claim | — |

Some sources were read only in part, and the claims resting on them are correspondingly weaker:
- ALMI, Narada, Magharei and CoolStreaming: abstract or search excerpts only.
- RFC 8699: search summary only.
- LiveKit: the visible part of the source file plus its documented defaults.
- Sunshine: header documentation and a call chain quoted in a pull request.
- mediasoup and the overuse-detector header: search excerpts.

## Least sure

1. **The shared-uplink ceiling.** No mature end host infers its own link from coincident over-use across connections, and the nearest specifications are experimental. Correlated Wi-Fi loss, or two peers behind one remote bottleneck, could place the ceiling wrongly. If so, the fallback is to plan on *proved* alone.
2. **Sub-second failover.** It depends on a silence threshold that Wi-Fi stalls can trip, and on how fast a keyframe arrives through several hops from a hardware encoder. The parallel subscribe and `hold` are meant to make false alarms cheap, but the figures are estimates.
3. **Two encoders and shadow decoding at once.** A sharer running a game may not sustain floor plus better, and hardware session limits vary. Where the trial fails the share stays on the floor, which is correct but means the upgrade may be rarer than hoped. The doubled downlink of a decode trial may also be unaffordable for the viewers who most need it.
