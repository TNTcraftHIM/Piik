# Live media in a serverless room: distribution, budget and codecs

Bracketed tags such as [GCC] refer to the source table near the end, which carries the links.

## Summary

1. Each device estimates its own links from traffic already flowing: one congestion-control estimate per connection, plus one aggregate uplink estimate that caps their sum.
2. No speed test, ever. Capacity beyond current use is confirmed by the transport's own short probe clusters, requested only when the plan has unmet demand.
3. The budget is on-the-wire bits per second of a device's uplink: voice first, then one floor picture per share, then quality, then file bytes on the residue.
4. One decider per room, inside the site process. Devices report coarse numbers without addresses; each receives only its own assignments.
5. Devices keep the reflexes: per-edge congestion response, layer dropping, failover to a pre-authorised standby.
6. Each rendition travels a tree of depth two (three only for connectivity). Forwarders pass bytes unchanged and preserve the source's frame numbering.
7. Repairs are immediate. Improvements are rare, one at a time, make-before-break, with a gain threshold and back-off.
8. "Mesh" means every viewer gains a warm standby parent whose upstream avoids its active parent, plus reserved floor-rate capacity. No duplication, no striping.
9. Codecs are elected per share. The floor is the best codec proved for the sharer and every current viewer, else H.264 or VP8; upgrade follows a shadow encode and an overlapped switch.
10. Every threshold lives in the planner on the site, so the behaviour most likely to be wrong is the cheapest to change after release.

## 1. What is estimated

**Per connection.** Decision: use the standard estimator unchanged (delay-based plus loss-based control over transport-wide feedback, at most 100 ms apart) [GCC]. Its value is only meaningful near the rate actually sent: the draft bounds it to 1.5 times the received rate [GCC], and libwebrtc needs probes to keep it up when application-limited [probe]. So each edge carries two numbers:
- **Confirmed:** the highest rate delivered cleanly in the last 30 s.
- **Ceiling:** 0.85 times the rate at the last overuse, with its age, or "unknown".

**Per device uplink.** Per-connection estimates do not sum, because flows from one sender through one bottleneck each overshoot [8699]. Decision: one aggregate estimator and one pacer per device, with the total capped and split by priority, which is the pooling idea of [8699].
- When connections to two or more different peers signal overuse in the same response interval, the bottleneck is the access uplink. The uplink ceiling becomes 0.85 times total egress at that moment.
- Overuse on one connection lowers only that edge.
- With a single active connection the two cases are indistinguishable, so both take the value.
- I rejected the delay-statistics grouping of [8382]: it is experimental, needs tens of seconds, and answers more than the one question asked here.

**Downlink.** Not estimated separately. It shows up as simultaneous ceilings on every edge into a device; the decider records an inbound bound at that total. It limits what that viewer is sent and nothing else.

**Processing.** Measured as work time over frame interval, the libwebrtc definition [overuse]: encode time per frame per running encoder, decode time per frame, achieved against target frame rate, and frames dropped. In browsers these are `qualityLimitationReason`, `totalEncodeTime`, `totalDecodeTime` and `framesDropped` [stats]. Forwarding without decoding costs uplink only; a transcode costs one decode and one encode.

**Freshness.** Three states:
- **Prior:** remembered on the device from the same network; ESM also reuses history [ESM].
- **Confirmed:** as above.
- **Stale:** confirmed but unused for 30 s; planned at 0.7 times.

Reports are sent on a change of one quantisation step (about 20%), at most one per second and at least one per 10 s.

**Correction.**
- **Too high:** the device notices within a feedback round, sheds by priority (section 2) and reports.
- **Too low:** this is only found by sending more. When unconfirmed capacity could satisfy unmet demand, or a standby reserve is wanted ahead of a join, the plan carries "confirm X" for that device. The device runs probe clusters (retransmission or padding bursts) across its live connections at once, capped at twice the confirmed value, as libwebrtc does for a new allocation [probe].
- No unmet demand means no probing.

**Speed test: never justified.**
- There is no product server to test against.
- Testing against the site measures the path to one friend's home and spends his bandwidth.
- A bulk figure toward one point is not real-time capacity toward peers.
- It disturbs live media.

Mature stacks probe in-band instead: 3 and 6 times the start rate, twice the estimate every 5 s while application-limited, and 0.85 of the old rate after a drop [probe].

## 2. The budget's unit and a flow's cost

**Unit.** Bits per second on the wire, headers and repair included, against the device's uplink. The planned total is at most 0.85 of confirmed uplink; the remainder absorbs keyframes and estimate error.

**Cost.**
- A flow is (stream, rendition, layer ceiling) on one edge. It costs the encoder target at that ceiling plus 10% for retransmission.
- Voice costs about 50 kbit/s per listener while speaking (Opus fullband speech at 28 to 40 kbit/s plus headers), and almost nothing in silence with DTX [Opus].
- Forwarding costs the forwarder the same rate and no processing.

**Priorities**, strict, in each device's pacer and in the plan:
1. Voice and control.
2. The floor of every watched share. Every picture low is better than one frozen [LiveKit].
3. Quality steps, raised one at a time across shares by each viewer's focus (visible size; hidden means none), as in Jitsi's `improve()` loop [Jitsi].
4. Standby reserve.
5. File bytes.

**Files** are not in the plan. They take the residue under the aggregate cap at lowest pacer priority. I rejected LEDBAT alone: a scavenger that may hold up to 100 ms of standing queue [LEDBAT] is hostile to a 60 fps game on the same uplink. It is acceptable only when no live media leaves the device.

**Several shares.** Each has its own renditions and tree, drawing on the same device budgets. The room check is arithmetic: the total rate received by all viewers of all shares cannot exceed the sum of contributed uplinks. The quality ladder is set from that, not from a viewer count.

**Optional cap.** One number: the uplink the program may spend on other people's streams. Zero makes the device a leaf. The operator's forwarder has the same cap. Metered or battery-powered devices default to leaf.

## 3. Who decides the graph

Decision: one decider per room, in the site process, which already owns room state. Devices decide only reflexes.

- **Not each participant for itself.** That design serves thousands of hosts with no trusted centre. ESM has each host probe 30 random others and learn their state [ESM], which spreads link facts and addresses among participants. Here there are at most 50 people and the site is already trusted with sign-in.
- **Not the sharer.** Several shares compete for the same forwarders' budgets, so one allocator must arbitrate.
- **Precedent.** This is the SFU allocator pattern (estimates in, per-receiver choices out [LiveKit] [Jitsi]) with the forwarding moved onto participants.
- **If the site stops.** Media continues on the last plan with local failover. Nothing new starts, which is already true of signalling.

**Requirement 7.**
- Reports contain no addresses.
- The site relays connection candidates only between two devices the plan connects, never to the room. The exposure [8828] describes is bounded to chosen neighbours.
- Measurements go only to the decider, quantised. No participant sees another's numbers.
- The network identity behind a prior never leaves the device.
- Reachability is learned by attempting planned connections, not by connecting all pairs.

**Wire.**
- **Report** (device to decider): `v, seq, device{uplink_confirmed, uplink_ceiling, age, forward_cap, power, roles[]}, edges[{peer, state, confirmed, ceiling, rtt_class}], encoders[]/decoders[]{codec, size_class, fps, state: claimed|proved|failed, load}, views[{stream, rendition, fps, height, freezes, freeze_ms, dropped}], wants[{stream, max_height, focus}]`.
- **Plan** (decider to one device): `v, epoch, streams[{stream, receive{rendition, parent, standby}, send[{child, rendition, layer_ceiling}], standby_children[], encode[{rendition, codec, height, fps, layers, target, content_class}]}], budget, confirm_uplink?`.
- Plans are whole-state, idempotent and ordered by epoch. Rates are plain kbit/s, and unknown fields are ignored.
- The decider assigns only roles a device listed. That is the whole versioning mechanism.

## 4. The planning

**Objective**, lexicographic:
1. Every wanted (viewer, share) has a picture.
2. Nothing healthy is moved.
3. Maximise the sum of log delivered rate up to each viewer's want, the concave utility of peer-to-peer conferencing work [Chen].
4. Fewer hops.
5. Least use of the operator's forwarder, then of third-party relaying.

**Constraints.**
- Per device: outgoing at most 0.85 of confirmed uplink, and forwarded traffic within the cap.
- Per edge: at most its confirmed rate.
- Inbound bound, and encoder and decoder ability.
- A child never gets a rendition its parent lacks.
- Depth at most 2 (source, forwarders, leaves), or 3 when a pair has no other path. In the uplink-limited model, trees of depth one and two suffice for the optimal rate [Chen].

**Method.** Greedy construction plus local improvement, with no solver.
- Rank forwarders by spare confirmed uplink, time in the room without stalls, app before browser, and mains power.
- The source feeds the best forwarders first. Leaves attach to the forwarder with most headroom that reaches them. Bandwidth comes first and delay breaks ties [ESM].
- A browser forwards only by re-encoding, so it is a leaf unless it is the only bridge.
- A browser sharer runs one encoder per connection, so it gets as few direct children as possible.

**Requirement 6.**
- The source's encoder target comes from the plan, never from the minimum over viewers.
- Congestion is handled per edge.
- A weak viewer gets a lower temporal layer or the low rendition (section 6), and is always a leaf for anything above what it receives.

**Events.**
- **Join:** attach as a leaf where headroom is confirmed. The keyframe request goes upstream, limited to one per second per stream.
- **Announced leave:** the leaver keeps forwarding for 5 s while its children switch [ESM].
- **Estimate drop:** only edges that now violate a constraint are re-homed.

**Damping.** Repairs act at once. Improvements are limited:
- One per viewer per 30 s, and only after 30 s of healthy playback.
- Only for a predicted gain of 25% or the removal of a relay or hop.
- Make-before-break.
- A reverted move doubles the wait, from 40 s up to 4 minutes. This is the libwebrtc ramp-up pattern [overuse]; ESM likewise lengthens detection time after repeated parent changes [ESM].

The judge is the viewer's report: an edge that delivers less than planned is written down to what it delivered.

**Sizes.**
- **2:** one direct edge, else the operator's forwarder, else an explanation.
- **8:** the source feeds two or three, who feed the rest. Voice is direct.
- **20:** several forwarders. Everyone is protected within minutes.
- **50:** depth two still covers it if forwarders have uplink; otherwise the ladder falls evenly. A speaker's voice is forwarded down the trees as unchanged Opus packets, since 49 direct copies cost about 2.5 Mbit/s. Planning stays quadratic per event, which is trivial.

## 5. Redundancy

Decision: a viewer is "meshed" when, per share, it has an active parent and a warm standby. The standby is an established connection to a node that holds the same rendition and whose upstream avoids the active parent. Its plan lists the child as authorised, and the decider reserves floor-rate capacity for the worst single departure.

| Option | Idle cost | Decision |
|---|---|---|
| Spare connection | Consent checks every 4 to 6 s [7675] | Adopted |
| Second parent with reservation | Planned capacity at priority 4 | Adopted |
| Duplicated media | Doubles uplink, the scarce resource | Rejected |
| Striped media [SplitStream] | Needs a coding where any subset of stripes is useful; these codecs are hierarchical | Rejected |
| Playout buffer | Latency; wrong for games | Later, for films; receiver-local |

**Silent loss.** Standard detection is too slow: ICE consent takes 30 s [7675] and libwebrtc's receive timeout is 2.5 s [p2p].
- Parents send a heartbeat every 100 ms on idle streams, because a static screen sends no frames.
- After 500 ms of silence the child asks its standby directly.
- Forwarders preserve frame numbering and keep 1 s of packets for retransmission, so the standby resumes from the child's last frame. A keyframe is needed only if the gap exceeds the cache.
- The viewer sees the last frame held for under a second, then motion. There is no black frame and no dialog, and voice on other edges is unaffected.
- The decider then assigns a new standby.

**Slow path.** A join gets a single parent, picture first. After 30 s of healthy playback a standby opens in the background, at most one new link per device per 10 s. Later improvements make upstreams disjoint. A sharer's own departure cannot be protected.

## 6. Codec election

**Scope.** Per share, because the encoder is the sharer's. Delivery is per subtree and fallback per viewer. A share has at most two renditions by codec, plus an optional low one.

**Learning without a vendor list.**
- **Claim:**
  - Browser: `decodingInfo` and `encodingInfo` with type `webrtc` for codec, size, rate and frame rate [MC]. Only `supported` and `smooth` are used. `powerEfficient` commonly means hardware [MC], and software decoding counts.
  - Android: published performance points [Android].
  - Desktop: open the codec and run a built-in sample at target size. This is Sunshine's trial-encode practice [Sunshine], without its vendor-ordered chain.
- **Proof:** sustained real work, since Android's own documentation says claims vary with temperature and load [Android].
  - Decoder: 20 s of the live rendition with decode time under half the frame interval, drops under 1%, and no errors.
  - Encoder: a shadow encode. The app runs the candidate beside the floor encoder for 20 s at real size and rate, sent to nobody. It passes if it holds the frame rate and leaves the floor encoder undisturbed.
  - Proofs and failures are cached on the device by codec, size class and software version.

**Floor.** The best codec proved for the sharer and every current viewer. Otherwise it is whichever of the mandatory pair, VP8 or H.264 Constrained Baseline [7742], the sharer's encoder sustains. Strangers start on H.264; friends who shared yesterday start on AV1.

**Upgrade.** After 30 s of healthy playback with encode headroom, run the shadow encode. Then switch claiming viewers one subtree at a time:
- The parent sends the new rendition from a keyframe while the old one continues.
- The viewer swaps at the first decoded frame, and the old flow stops.
- All mutually supported codecs are negotiated at connection start, so the switch is a payload change, which offer/answer allows mid-session [3264].
- Browsers use per-encoding `codec` in `setParameters` [pc] where shipped, else a parallel sender.
- The viewer sees at most a change in sharpness. If the new decoder yields nothing, the old rendition is still arriving.

**Mixed audience.**
- With uplink and encoder headroom there are two renditions and two codec-homogeneous subtrees; a forwarder forwards what it decodes.
- Without that headroom the whole share stays on the floor.
- A newcomer who cannot decode the upgrade joins the floor subtree. If the floor encoder had stopped, it restarts and only the newcomer waits.

**Fallback.**
- A viewer with decode errors or drops above its floor baseline returns to the floor.
- An encoder that falls behind or resets returns the share to the floor.
- Retries back off, doubling.

**Layers.**
- Every rendition has three temporal layers, which all five codecs allow [SVC]. A parent can cut a child's frame rate without touching the payload.
- That is the right degradation for text: `text` and `detail` map to maintain-resolution [hint].
- The sharer measures the content class from frame-change statistics and the plan carries it.
- For motion, a constrained viewer gets the low rendition (lower resolution, full frame rate), encoded only while someone needs it [LiveKit].
- AV1 spatial layers selected through the dependency descriptor [AV1] come later; `layers` already carries a mode string.

## 7. Failure modes

| Failure | What people see |
|---|---|
| A forwarder's laptop sleeps | Its children hold the last frame for under a second, then continue |
| The sharer's uplink collapses | Everyone's picture softens (text stays sharp but slower); a mark on the share says the sharer's connection is limited |
| A forwarder's uplink was over-estimated | Its children dip in quality briefly, with no freeze, then are re-homed |
| The site stops | Running shares continue; a banner says the room is reconnecting; nothing new starts |
| A pair has no path and no forwarder is offered | That viewer is told the share is unreachable and that the operator's forwarder is off |
| A phone cannot decode the upgrade | It stays on the floor; nobody else changes |
| A hardware encoder dies after an upgrade | One freeze under a second, then the floor codec |
| Demand exceeds the room's total uplink | Every share is shown at floor quality, none frozen; a mark says the room's upload is the limit |
| Flaky Wi-Fi participant | It stays a leaf; others never depend on it |
| A plan is lost or reordered | Nothing; epochs and whole-state plans make it harmless |

## 8. Cost of change after release, and the first version

Ranked from dearest to cheapest:
1. **Authority split.** Site decides, devices keep reflexes, and Plan and Report keep their semantics (epoch, whole-state, roles).
2. **Media framing.** Rendition identity and source frame numbering are preserved through forwarders. Failover and repair depend on it.
3. **Meaning of reported numbers.** On-the-wire kbit/s, confirmed against ceiling, and the claimed, proved and failed vocabulary.
4. **Negotiating every shared codec up front.**
5. **Device caches** (uplink priors, codec proofs). These are local, versioned and discardable.
6. **Planner behaviour.** Objective order, thresholds, headroom and damping all live in site software only.

**First version, complete.** Everything above, with:
- temporal layers only;
- a floor plus one upgraded rendition from the sharer;
- warm standby;
- the operator's forwarder as last resort;
- files on the residue.

**Compatible later**, each as a new role or field:
- spatial layers;
- transcoding at a forwarder for a mixed audience;
- a film playout buffer;
- an enhancement layer from a second parent.

## 9. What to measure

On the device and in emulated rooms of 2, 8, 20 and 50 with capped, lossy, translated and killed nodes. There is no company telemetry.

- Time from join to first frame.
- Freeze count and duration per viewer-hour, and freeze length around a parent kill (target under a second).
- Overuse within 10 s of a plan change, which is the wrong-estimate rate, and planned against delivered rate per edge.
- Moves per viewer-hour and the share of them reverted.
- Protected fraction against time since join.
- The operator forwarder's share of bytes.
- Share-time on the upgraded codec, upgrade attempts against fallbacks, and freezes within 2 s of a switch.
- Isolation: throttle one viewer and confirm the others' rates do not move.
- For text shares, delivered height stays native while frame rate varies.
- Voice loss during share congestion.

## Sources read, and what I took or rejected

Rows marked (excerpt) were read only through abstracts or search excerpts, because my fetch tool could not decode those PDFs.

| Tag | Source | Took / rejected |
|---|---|---|
| [GCC] | [draft-ietf-rmcat-gcc-02](https://datatracker.ietf.org/doc/html/draft-ietf-rmcat-gcc-02) | Took the per-connection estimator, the 0.85 back-off and the 1.5 times bound, hence "confirmed" |
| [probe] | [libwebrtc probe_controller.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/modules/congestion_controller/goog_cc/probe_controller.cc), [webrtcHacks](https://webrtchacks.com/probing-webrtc-bandwidth-probing-why-and-how-in-gcc/) | Took in-band probe clusters and allocation-triggered probing; rejected speed tests |
| [8699] [8382] | [RFC 8699](https://www.rfc-editor.org/rfc/rfc8699.html), [RFC 8382](https://www.rfc-editor.org/rfc/rfc8382.html) | Took the pooled aggregate split by priority; rejected the full statistics grouping |
| [overuse] | [overuse_frame_detector.cc](https://webrtc.googlesource.com/src/+/refs/heads/main/video/adaptation/overuse_frame_detector.cc) | Took load as work time over frame interval, and the doubling ramp-up delay |
| [stats] | [WebRTC Statistics](https://www.w3.org/TR/webrtc-stats/) | Took the proof signals; implementation names are restricted, so nothing depends on them |
| [MC] | [Media Capabilities](https://www.w3.org/TR/media-capabilities/) | Took `webrtc`-type claims; rejected `powerEfficient` as a gate |
| [Android] | [MediaCodecInfo.VideoCapabilities](https://developer.android.com/reference/android/media/MediaCodecInfo.VideoCapabilities) | Took performance points as a claim; its caveats justify proof |
| [Sunshine] | [Sunshine video.cpp reference](https://docs.lizardbyte.dev/projects/sunshine/latest/video_8cpp.html) (excerpt) | Took trial encoding; rejected the vendor-ordered chain |
| [7742] [3264] [pc] | [RFC 7742](https://www.rfc-editor.org/rfc/rfc7742.html), [RFC 3264](https://www.rfc-editor.org/rfc/rfc3264.html), [webrtc-pc](https://w3c.github.io/webrtc-pc/), [Chromium intent to ship](https://groups.google.com/a/chromium.org/g/blink-dev/c/-RicKxNXe4U) | Took the mandatory floor and the mid-session format change without renegotiation |
| [SVC] [AV1] [hint] | [webrtc-svc](https://www.w3.org/TR/webrtc-svc/), [AV1 RTP](https://aomediacodec.github.io/av1-rtp-spec/), [content hints](https://www.w3.org/TR/mst-content-hint/) | Took temporal layers everywhere and text mapped to resolution; spatial layers deferred |
| [LiveKit] [Jitsi] | [LiveKit 1.0](https://livekit.com/blog/livekit-one-dot-zero/), [Jitsi allocation](https://github.com/jitsi/jitsi-videobridge/blob/master/doc/allocation.md) | Took the central allocator, floor before quality, and encoding only what is consumed. Rejected the SFU itself: nobody here owns a well-connected server |
| [ESM] | [Chu et al., USENIX 2004](https://www.usenix.org/legacy/publications/library/proceedings/usenix04/tech/general/full_papers/chu/chu_html/index.html) | Took bandwidth-then-delay, the 5 s graceful leave, growing damping, and its lesson that uplink must be estimated automatically. Rejected its user-declared capacity and per-host parent search |
| [Chen] | [Utility maximization in P2P systems](https://www.mhchen.com/papers/p2p.utility.full.pdf) (excerpt); [Narada](https://www.cs.cornell.edu/courses/cs614/2003sp/papers/CRS99.pdf) (excerpt) | Took depth two and the log utility; rejected splitting one stream across many trees |
| [SplitStream] | [SplitStream](https://people.mpi-sws.org/~druschel/publications/SplitStream-sosp.pdf), [CoolStreaming](https://www.cs.sfu.ca/~jcliu/Papers/CoolStreaming.pdf) (both excerpt) | Rejected stripes and pull-based swarming: wrong coding and too much lag |
| [7675] [p2p] | [RFC 7675](https://www.rfc-editor.org/rfc/rfc7675.html), [p2p_constants.h](https://webrtc.googlesource.com/src/+/refs/heads/main/p2p/base/p2p_constants.h) | Took keepalive costs; their timeouts are too slow, hence the heartbeat |
| [LEDBAT] [Opus] [8828] | [RFC 6817](https://www.rfc-editor.org/rfc/rfc6817.html), [RFC 6716](https://www.rfc-editor.org/rfc/rfc6716.html), [RFC 8828](https://www.rfc-editor.org/rfc/rfc8828.html) | File scavenging only when idle; voice cost; address exposure bounded to neighbours |
| — | [Discord voice](https://discord.com/blog/how-discord-handles-two-and-half-million-concurrent-voice-users-using-webrtc), [Jami conferences](https://docs.jami.net/en_US/developer/jami-concepts/conference-protocol.html) (both excerpt) | Rejected hiding addresses behind company servers, and host mixing: one participant would pay all the processing and uplink |

## Least sure

1. **The aggregate uplink rule.** Treating simultaneous overuse on two connections as the access link follows the reasoning of [8699] and [8382], but I found no mature implementation of exactly this. Wi-Fi bursts may trigger it falsely (cost: caution), and one large flow among small ones may evade it.
2. **Sub-second failover.** It rests on the app transport keeping source frame numbering across forwarders and on a 500 ms silence threshold surviving Wi-Fi bursts. Neither is measured, and browsers, which re-encode, are outside it.
3. **Browsers and the theory.** Per-encoding `codec` is confirmed for Chromium only; Firefox and Safari are unverified. The accuracy of `smooth` for real-time streams is unknown. The depth-two argument rests on abstract-level reading of [Chen].

