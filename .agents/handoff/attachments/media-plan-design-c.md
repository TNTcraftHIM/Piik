# Live media for a serverless friends' room: graph, budget, codecs

## 0. Verdicts on the conventional answers

| Conventional answer | Strongest alternative | Verdict |
|---|---|---|
| One decider computes a forwarding tree per stream | Every participant picks its own parents | **Survives, narrowed**: the decider sets topology only |
| Capacity is a rate learned from congestion controllers | Capacity learned by a deliberate probe | **Falls**: controllers supply observations; capacity is an aggregate proved by allocation-triggered probes |
| Spare connections idle as standby | Second parent carrying media, or stripes | **Survives, amended**: standby stays, but reserved, re-proved and with its own liveness signal |
| One codec per share, the best everyone decodes | Several encodings, layers, relay transcoding | **Falls** where the sharer can run two encodings; survives as the degenerate case |

**Decider.**
- The case for self-choice is real: the viewer sees playback, nothing need leave the device, and mesh swarming beat multi-tree push under churn ([Magharei et al.](https://dblp.org/rec/conf/infocom/MaghareiRG07)).
- Swarming buys robustness with buffering: PPLive's start-up delay and lag ran "several seconds to a couple of minutes" ([Hei et al.](https://cse.engineering.nyu.edu/~ross/papers/P2PliveStreamingMeasurement.pdf)). That is useless for a game talked over.
- The push variant, Narada, has every member hold the member list and run distance-vector routing over measured links, with 10–15% control traffic at 20 members ([Chu et al.](http://www.cs.cmu.edu/~dragnet/15744/papers/esm.pdf)). Link measurements spread to everyone, which is worse for requirement 7 than one decider.
- Requirement 2 forbids discovering a parent's limit by asking, and putting wide uplinks in the interior is a room-level packing. CoopNet chose central tree management for quick joins and short, diverse trees ([summary](https://www.cs.ubc.ca/~krasic/cpsc538a/summaries/12/)).
- Product-specific: after release, policy inside every client is frozen and mixed versions would fight. Policy in the site stays replaceable.
- Kept from the alternative: the viewer's playback judges an edge, the viewer fails over by itself, and the sender may refuse.

**Capacity.**
- GCC bounds its estimate to 1.5 times the rate actually received ([draft](https://datatracker.ietf.org/doc/html/draft-ietf-rmcat-gcc-02)). An idle connection cannot report headroom.
- Estimates of connections sharing one uplink cannot be added; independent controllers overshoot a shared bottleneck, which is what [RFC 8699](https://datatracker.ietf.org/doc/html/rfc8699) exists to fix.
- So "ahead of demand" is unreachable passively. The mature answer is [libwebrtc's probe controller](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_controller.cc): padding clusters (at least 5 packets, 15 ms) at 1x and 2x a newly raised allocation, and every 5 s while application-limited.
- A speed test against the site loses: it bills the operator, measures the wrong path and floods the uplink voice is using.

**Standby.**
- Duplication is hitless, but [RFC 7198](https://datatracker.ietf.org/doc/html/rfc7198) says it "MUST NOT be used in cases where the primary cause of packet loss is congestion". Uplink is the scarce resource here.
- Striping needs multiple-description coding (CoopNet), which no deployed real-time encoder produces. Splitting layers across two parents leaves half the failures as breaks.
- Requirement 4 accepts "only for a moment". [Tailscale](https://tailscale.com/blog/how-nat-traversal-works) reaches the same economy: fall back rather than keep warm backups.
- The plain idle spare fails too: its estimate is unproven, nobody reserved the standby's uplink, and ICE consent takes 30 s to expire ([RFC 7675](https://datatracker.ietf.org/doc/html/rfc7675)).

**Codec.**
- "Best codec everyone decodes" is LiveKit's default "codec regression" and Jitsi's behaviour: when Firefox or Safari joins, "all other participants automatically switch to the next codec" ([Jitsi](https://jitsi.org/blog/av1-and-more-how-does-jitsi-meet-pick-video-codecs/)). That is one weak viewer degrading the others.
- LiveKit's other policy wins: an on-demand backup encoding with "multi-codec simulcast" ([docs](https://docs.livekit.io/reference/client-sdk-js/interfaces/TrackPublishOptions.html)).
- Layers do not remove the election, because they live inside one codec. A browser that decoded AV1 but not its SVC reportedly got black frames ([LiveKit issue](https://github.com/livekit/client-sdk-js/issues/2116), seen in search results only).
- Relay transcoding stays out of the first version (generation loss, delay, a friend's GPU), but the model admits it.

## Summary

1. The site plans topology for the room; senders admit against their own live budget; viewers fail over by themselves.
2. Each participant has one uplink budget in wire kbps for all its connections, held as proven, probed and ceiling values.
3. Capacity ahead of demand comes from in-band padding probes triggered by a planned allocation, never a speed test.
4. A share is one or two renditions: a floor (H.264 or VP8) and, once proved, a primary (AV1 or H.265), each with its own tree.
5. Each viewer is assigned a rendition by what its decoder and downlink have achieved; a rendition's rate is never set from one viewer's link.
6. Every viewer gets one backup parent: connected, reserved in that parent's budget, re-proved by probes. Failover is local and should take about a second.
7. Changes are make-before-break, one at a time, with hysteresis and decaying penalties.
8. Voice is a stream in the same plan at top priority; files take leftovers.
9. Reports carry coarse aggregates and classes, never addresses or raw link series; each participant sees only its own slice.
10. Policy lives in the site and stays changeable; clients carry mechanism, which is what freezes.

All numeric thresholds below are my starting values, not measured ones.

## 1. What is estimated

**Uplink budget, per participant.**
- The sender observes it. Each connection runs the standard controller on transport-wide feedback, and one local allocator sets all their targets (the coupling idea of RFC 8699).
- The participant tracks its aggregate send rate and distinguishes joint congestion (several connections backing off together means the uplink) from a lone connection (that path). This is a coarse use of [RFC 8382](https://datatracker.ietf.org/doc/html/rfc8382), whose full statistics need tens of seconds.
- Three values, each with an age:
  - `proven`: a low percentile of the aggregate held about 10 s without joint congestion.
  - `probed`: the highest aggregate a recent probe passed.
  - `ceiling`: the aggregate at which joint congestion last hit, aged out over minutes.
- Unexercised `proven` decays to `probed` and must be re-proved before new commitments.

**The probe.**
- When the plan wants load beyond `proven`, it issues `prove(to, kbps)`. The sender adds padding clusters toward that peer on top of live traffic, laddered as libwebrtc does, and not while delay- or loss-limited.
- Sustained proof comes from make-before-break: the new edge carries real media for a couple of seconds while the old edge still feeds the viewer.
- A dedicated speed test is never justified.

**Processing.**
- Encoding: achieved against target frame rate, encode time against the frame interval (libwebrtc's [encode-usage resource](https://webrtc.googlesource.com/src/+/refs/heads/main/video/g3doc/adaptation.md)), and `qualityLimitationReason` ([webrtc-stats](https://www.w3.org/TR/webrtc-stats/)).
- Forwarding without decoding is bounded by uplink; send-queue delay (`totalPacketSendDelay`) is the check.
- Transcoding is not assumed. A browser relay re-encodes and is measured as an encoder.

**Downlink and playback.**
- Only the viewer sees all its incoming flows, so it reports the highest aggregate received with healthy playback.
- Health per received stream is the judge for requirement 3: freezes, `framesDropped`, rendered against sent frame rate, jitter-buffer delay and decode time, reduced to ok, degraded or stalled.

**Per pair.** Reachability from ICE, a path class from round-trip time and loss, and the sender's rate bound. These are known only for pairs that have connected and are kept by the two ends.

**Freshness.** Reports are event-driven: on a changed class or rounded number, at most about once a second, at least every 30 s.

**Wrong estimates.**
- Too high: controllers back off, the local allocator sheds by priority at once (never voice), `ceiling` is recorded, and the planner moves one child.
- Too low: found by application-limited probing and the next `prove`.
- A newcomer's `proven` is whatever its first seconds showed, so newcomers start as leaves.

## 2. The budget's unit and a flow's cost

- **Unit:** kbps on the wire at the participant's uplink, including headers, retransmission and FEC, measured and smoothed rather than nominal.
- **Planning budget:** min(`proven`, the person's optional cap) times 0.85, leaving room for keyframes. A cap of zero makes a leaf.
- **Video cost:** the rendition's target rate times the overhead factor measured on that edge.
- **Voice cost:** Opus full-band speech at 28–40 kbit/s ([RFC 7587](https://datatracker.ietf.org/doc/html/rfc7587)) plus headers per directly fed listener. DTX makes silence nearly free, as LiveKit enables by default and [Discord](https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc) relies on.
- **Reservation:** a backup costs no bits but occupies budget. A node reserves the largest load it would inherit from any single other node's failure, not the sum.

**Priority on one uplink, strict:**
1. Voice.
2. Control and feedback.
3. Retransmissions.
4. Floor renditions.
5. Primary renditions.
6. Probes.
7. File bytes.

- This mirrors the [libwebrtc pacer](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/pacing/g3doc/index.md) order (audio, retransmissions, video, padding).
- Files get leftovers under an allocator cap and yield by delay in the LEDBAT manner. [RFC 6817](https://datatracker.ietf.org/doc/html/rfc6817) admits it may not yield to low-rate latency-sensitive traffic, so the cap is the guarantee.

**Several shares.**
- Each (share, rendition) is its own stream and tree, drawing on the same budgets.
- Every share's floor gets its guaranteed minimum first; primaries then grow by proportional fairness.
- Each viewer's displayed size bounds its demand, so a hidden tile demands nothing. This follows Jitsi's [receiver constraints](https://github.com/jitsi/jitsi-videobridge/blob/master/doc/allocation.md) and LiveKit's dynacast.

## 3. Who decides the graph

**Decision: the site decides topology and nothing else.** It already holds sign-in and room state, so no election is needed.

- The site decides who feeds whom with which rendition, who backs whom, and which renditions exist at what rate.
- The sender decides per-packet allocation and admission. A parent refuses a `subscribe` its live budget cannot honour, and the site replans.
- The viewer decides failover.
- The plan is a lease: with the site unreachable, media and failover continue.
- The site keeps only soft state, rebuilt from reports after a restart.

```
report (participant -> site)
  up:    {proven, probed, ceiling, committed, cap?}   kbps in ~20% steps, with age class
  down:  {proven}
  can:   {forward: yes|last-resort|no, encodings: 0..2}
  codecs:[{codec, dir, evidence: claimed|probed|proven, max_pixel_rate}]
  pairs: [{peer, reach: direct|none, path: good|fair|poor}]   only pairs the site asked about
  recv:  [{stream, from, health: ok|degraded|stalled}]
  want:  [{share, max_height}]

plan slice (site -> one participant; versioned; its own edges only)
  connect:    [peer]
  renditions: [{id, share, source, codec, width, height, fps, kbps, content}]
  send:       [{stream, to, kbps, role: active|backup}]
  recv:       [{stream, from, backup}]
  prove:      [{to, kbps}]

edge (peer <-> peer)
  subscribe, accept, refuse, release, takeover, alive(last_seq), need-keyframe
```

**Requirement 7.**
- Addresses travel only in a pairwise envelope the plan protocol never reads, to peers the plan pairs you with. Connections are not opened to everyone.
- Raw round-trip time, loss and per-connection estimates stay on the link's two ends.
- The site gets rounded aggregates and three-level classes, keeps no history, and tells nobody another's numbers.
- `forward: last-resort` covers battery and metered links without saying why.
- Discord hides addresses by routing everything through servers. That option does not exist here, so the residual exposure is to peers you exchange media with.

## 4. The planning

**Objective, in order:**
1. Voice reaches everyone.
2. Every wanted (viewer, share) pair has a picture.
3. Working edges stay.
4. Proportional-fair delivered rate, bounded by demand.
5. Shallow trees, with long-stayers on mains power and wide uplinks inside.
6. The operator's forwarder only when goals 1 or 2 are otherwise infeasible.
7. Every viewer has a backup outside its ancestor chain.

**Constraints:**
- Committed plus reserved load stays within each node's planning budget.
- Downlink is respected.
- Edges exist only where a direct path is proven.
- Depth is at most 3 (4 at 50 people).
- Browser relays re-encode and are used last.
- A rendition's rate is the highest step of a ladder at which its tree still closes. Viewers it cannot reach take the floor.

**Method: incremental greedy with single-move improvement, never a global re-solve.**
- Join: attach to the shallowest feasible parent. Age-based and minimum-depth parent choice are both evaluated in [Sripanidkulchai et al.](https://dl.acm.org/doi/10.1145/1030194.1015480); I use depth first and age as tie-break.
- Leave: children are moved first, then the edge closes.
- Silent loss: children are already on their backups; the planner confirms and assigns new backups.
- Estimate falls: nothing happens unless commitments no longer fit, then the lowest-priority child moves.
- Estimate rises: nothing immediate.

**Damping.**
- An optional move needs a clear predicted gain, such as one level shallower, floor to primary, or poor health.
- Its target must be proven and it runs make-before-break.
- It is judged by the viewer's health afterwards and reverted if worse.
- A reverted or failed edge takes a penalty that decays exponentially, as in route-flap damping ([RFC 2439](https://datatracker.ietf.org/doc/html/rfc2439)).
- At most one optional move per viewer every few minutes and one per room every few seconds. Repairs are immediate.

**Scale.**
- **2 people:** one edge; if no direct path, the operator's forwarder or an honest "no path".
- **8:** the sharer feeds one to three; one or two wide uplinks relay; depth 2.
- **20:** a backbone of the two to four widest uplinks, depth 3. Thin uplinks send voice to one relay that fans it out.
- **50:** voice runs on trees whose forwarders pass only the loudest few speakers, using audio levels without decoding ([RFC 6464](https://datatracker.ietf.org/doc/html/rfc6464)). Connections exist only where planned, and planning stays linear per event.

## 5. Redundancy

**Decision: "mesh" means every viewer has two ancestor-disjoint ways to the source, one silent.**

- **Rejected: duplication and striping**, for the reasons in section 0.
- **Rejected: an added playout buffer.** It breaks talk-over and games; only the adaptive jitter buffer is used.

**Idle cost of a backup:**
- Consent checks about every 5 s (RFC 7675).
- One probe cluster every few minutes; I calculate about 11 kB at 6 Mbps.
- A shared reservation in the standby's budget.

**Silent loss of a parent.**
- Every active edge carries `alive(last_seq)` when media is sparse. A static screen sends no frames, so silence alone proves nothing.
- The viewer declares the parent gone after about 300 ms or a few times the edge's recent jitter, whichever is larger.
- It sends `takeover` on the open backup connection. The backup forwards from its next packet and passes one `need-keyframe` upstream.
- The source coalesces requests to at most one keyframe a second.
- The viewer sees the last frame held for roughly half a second to a second. Voice continues, since it does not ride the video parent.
- With no backup yet, or one sharing the dead ancestor, the site replans: 1–3 s and a small "reconnecting" mark.

**Slow path.**
1. Join: one parent.
2. After about a minute of stability: a backup among peers already connected, reserved and proved.
3. Continuing: one untested pair per participant at a time is asked to `connect`. Backups are re-proved, and interior roles drift to long-stayers.
4. Growth stops when every viewer has a proven disjoint backup.

## 6. Codec election

**Scope.** Election is per rendition (at most two per share); assignment is per viewer. Room and branch are not scopes. Trees are per rendition, so each is single-codec, which is what forwarding without transcoding needs.

**Evidence without a vendor list**, keyed by codec, direction and pixel rate:
- **Claimed:** platform enumeration; in browsers, [Media Capabilities](https://www.w3.org/TR/media-capabilities/) `smooth` for type `webrtc`.
- **Probed:** a real session opened and a keyframe obtained. [Sunshine](https://raw.githubusercontent.com/LizardByte/Sunshine/master/src/video.cpp) does this per encoder at 1080p60 and sets capability flags from actual attempts.
- **Proven:** sustained real operation. The encoder holds target frame rate inside the frame interval with no CPU limitation; the decoder shows no drops or freezes beyond network cause.
- Proof is stored on the device with its date, decays over weeks, and is void when the implementation string changes.
- Hardware or software is irrelevant; only achieved numbers count.

**Floor.**
- H.264 Constrained Baseline or VP8. Both are mandatory in every WebRTC browser ([RFC 7742](https://datatracker.ietf.org/doc/html/rfc7742)).
- The one chosen is whichever the sharer's encoder sustains at capture size.
- The first picture is always the floor.

**Upgrade.**
1. After about 30 s, the sharer starts a second encoder in shadow, in the best codec it has probed and some viewer claims.
2. It counts as proven when it holds for about 20 s without hurting the first encoder or the captured application.
3. Each capable viewer then receives the primary beside the floor, decodes it unseen for a few seconds, and swaps at a frame boundary.
4. The viewer sees sharpness change and nothing else.
5. A floor with no viewers pauses and restarts on demand for a joiner lacking proof.

**Fallback.**
- Per viewer: decode trouble sends it back to the floor at a keyframe, demotes the proof, and doubles the retry interval.
- Per share: a faltering encoder drops the primary.
- Jitsi likewise steps down codecs on CPU limitation read from outbound stats.

**One-encoder sharers.**
- One rendition; the conventional election among codecs every current viewer has proven.
- The switch happens in place at a keyframe. In browsers, the per-encoding `codec` in `setParameters` needs no renegotiation ([intent](https://groups.google.com/a/chromium.org/g/blink-dev/c/qNh2IXCnlUM)); all decodable codecs are negotiated up front.
- Viewers may see a few held frames.
- Here a weak viewer does pull the others to the floor. Relay transcoding (`source` set to a relay) is the later remedy.

**Layers.**
- The floor doubles as the low simulcast layer for weak downlinks and small tiles.
- Temporal layers, announced in the [Dependency Descriptor](https://aomediacodec.github.io/av1-rtp-spec/) so forwarders thin without parsing, are a compatible later addition.
- Spatial SVC is not used, because encoder support is uneven.

**Text.**
- A content class per share comes from changed-pixel statistics, or `contentHint` in browsers.
- Text keeps resolution and sheds frame rate ([content hints](https://www.w3.org/TR/mst-content-hint/)). Its floor minimum is full resolution at low frame rate.
- AV1's screen-content tools make the upgrade matter most for text.

## 7. Failure modes

| Failure | What people see |
|---|---|
| Parent sleeps silently | Frame held about a second; sound continues |
| No usable backup yet | 1–3 s freeze; "reconnecting" mark |
| Estimate too high | New viewer gets a picture; others on that sender soften for seconds; one viewer is moved. Voice untouched |
| Sharer's uplink collapses | Files stall first; the primary loses frame rate (text) or sharpness (motion) |
| Site down | Calls and shares continue, failover works; no joins or new shares; "site unreachable" |
| No path, no forwarder offered | That tile says "no path to X"; others unaffected |
| Decoder too slow after upgrade | One step down in sharpness, once |
| Decoder fast but wrong (garbled) | Statistics cannot see it; a "picture broken" action on the tile revokes that device's proof |
| Weak viewer keeps requesting keyframes | It is moved to the floor; requests are coalesced, so others see nothing |
| Half the room leaves at once | Seconds of freezes for some, then rebuilt |

## 8. Decisions ranked by cost to change after release

1. **Edge protocol and stream identity.** A stream is a voice source or a (share, rendition); forwarded packets keep source sequence numbers; the edge message set. Every client and mixed versions in one room depend on it.
2. **Report semantics.** Aggregate wire kbps, three values with age, the evidence ladder, the classes.
3. **Plan slice.** Per participant, versioned, a lease, with `backup` and `prove`.
4. **Capability naming.** Codec strings as in SDP, no vendor field.
5. **Stored state.** Only the device-local proof cache, which is discardable; nothing durable at the site.
6. **Behaviour.** Objective, thresholds and damping live in the site and are cheap to change.

Freedom bought now: a rendition's `source`, an open `role`, and ignoring unknown fields.

**Smallest complete first version:**
- Site planner.
- Aggregate estimator with `prove`.
- One tree per rendition plus one reserved backup per viewer.
- At most two renditions, produced by the sharer.
- Voice as a planned stream.
- Files as scavenger.
- The operator's forwarder as last resort.

**Compatible later:** relay transcoding, temporal thinning, duplication where uplinks are vast, a film buffer, a third rendition.

## 9. What to measure

All of this is read locally, since there is no company to send it to.

- **Calibration:** rate achieved after activation against `proven`; shed events per hour; probe bytes.
- **Join:** delay to first picture.
- **Failover:** freeze length when a laptop is suspended; share of viewers with a proven disjoint backup against minutes in the room.
- **Churn:** optional moves per viewer-hour and the fraction reverted.
- **Isolation:** other viewers' rate and frame rate before and after a weak viewer joins.
- **Codecs:** viewer-time on primary; upgrades against fallbacks; frames held at a swap.
- **Text:** delivered against captured resolution.
- **Cost and privacy:** the operator forwarder's byte share; a schema audit that no address or raw series leaves a device.
- **Scale:** planner time and report bytes at 50.

## Systems read

| System | Taken | Rejected |
|---|---|---|
| [libwebrtc probe controller](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_controller.cc), [pacer](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/pacing/g3doc/index.md), [adaptation](https://webrtc.googlesource.com/src/+/refs/heads/main/video/g3doc/adaptation.md) | Allocation-triggered probes, priority order, encode-usage signal | Per-connection estimate as capacity |
| [GCC draft](https://datatracker.ietf.org/doc/html/draft-ietf-rmcat-gcc-02), [RFC 8699](https://datatracker.ietf.org/doc/html/rfc8699), [RFC 8382](https://datatracker.ietf.org/doc/html/rfc8382) | 1.5x bound as proof idle links know nothing; one allocator per uplink | Full bottleneck-detection statistics (too slow, Experimental) |
| [RFC 7675](https://datatracker.ietf.org/doc/html/rfc7675), [RFC 7198](https://datatracker.ietf.org/doc/html/rfc7198) | Consent as idle cost | Consent as liveness; duplication |
| [CoopNet](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/02/icnp2003.pdf) | Central trees, child-detected loss | Multiple-description striping |
| [Narada](http://www.cs.cmu.edu/~dragnet/15744/papers/esm.pdf), [PPLive study](https://cse.engineering.nyu.edu/~ross/papers/P2PliveStreamingMeasurement.pdf), [MoQ transport](https://datatracker.ietf.org/doc/html/draft-ietf-moq-transport) | Receiver-side judgement; renditions as separately subscribable tracks | Self-organised routing; pull swarming |
| [LiveKit](https://docs.livekit.io/reference/client-sdk-js/interfaces/TrackPublishOptions.html), [advanced tracks](https://docs.livekit.io/home/client/tracks/advanced/) | On-demand backup encoding, pausing unconsumed layers, maintain-resolution for screens | Codec regression as default |
| [Jitsi codecs](https://jitsi.org/blog/av1-and-more-how-does-jitsi-meet-pick-video-codecs/), [allocation](https://github.com/jitsi/jitsi-videobridge/blob/master/doc/allocation.md) | Step-down on measured CPU limit; receiver constraints | Room-wide switch on one joiner |
| [Sunshine](https://raw.githubusercontent.com/LizardByte/Sunshine/master/src/video.cpp) | Capability from real encode attempts | Start-up-only proof |
| [mediasoup](https://mediasoup.org/documentation/v3/mediasoup/rtp-parameters-and-capabilities/), [AV1 RTP](https://aomediacodec.github.io/av1-rtp-spec/) | Forward verbatim; layer choice per consumer | Spatial SVC now |
| [Discord](https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc), [Jami](https://docs.jami.net/en_US/developer/jami-concepts/conference-protocol.html), [Tailscale](https://tailscale.com/blog/how-nat-traversal-works) | Silence suppression; relay as last resort | Servers for everything; one host mixing for all |

My fetch tool could not parse PDFs. CoopNet, Narada, the PPLive study, Magharei et al. and Sripanidkulchai et al. were read through abstracts, search extracts and one course summary, not full text.

## Three things I am least sure of

1. **The aggregate uplink estimate in the wild.** Short clusters can be fooled by shapers with burst allowances and by Wi-Fi. Telling joint from lone congestion by coincidence is my simplification of an Experimental RFC.
2. **Shadow proof on consumer hardware.** Two encoders beside a running game, two decoders on a phone, and whether browsers decode an unrendered track and report it faithfully are all unverified. A decoder that is fast and wrong is caught only by a person.
3. **The one-second failover.** It depends on the keyframe round trip through a deep tree and on a detection threshold that Wi-Fi jitter can trip falsely. I have not measured it.
