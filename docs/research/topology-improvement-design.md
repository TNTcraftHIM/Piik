# Evidence for Quiet Topology Improvement

- Status: evidence for [ADR-0018](../adr/0018-quiet-topology-improvement.md),
  not a decision. Per-run tables and pinned commits for the studies below are
  in this file's Git history and on the `test/placement-study` branch.

## Question

The [canon](../canon.md#media-and-network) asks for a topology that keeps
improving by itself, judged by how playback goes, without disturbing what
works. Sparse observations make edge scores unreliable. Probing every pair consumes
media resources, and periodic rebalancing risks interrupting playback. The
question is when the expected benefit justifies a trial on a live stream.

## What Mature Systems Do

No system found faces all three difficulties at once. Each well-known
mechanism leans on a condition a room of friends lacks: a playout buffer of
many seconds, trial traffic that is useful in itself, hundreds of peers, or a
history over many sessions.

- **Round-trip time is free, capacity is not.** The candidate pair's
  round-trip time comes from connectivity checks, including consent checks, so
  it exists on an idle pair. The available outgoing bitrate does not exist for
  a pair that never sent media.
  [WebRTC statistics](https://www.w3.org/TR/webrtc-stats/) ·
  [RFC 7675](https://www.rfc-editor.org/rfc/rfc7675.html)
- **A deployed single-tree broadcast** changed parent only when throughput
  fell below 90% of the source rate and loss confirmed it. It lengthened the
  detection time after recent changes. Loss seen by siblings at the same time
  pointed at the parent, and a node that kept changing parent and still
  suffered was itself the cause.
  [End System Multicast, USENIX 2004](https://www.usenix.org/legacy/publications/library/proceedings/usenix04/tech/general/full_papers/chu/chu.pdf)
- **Comparing a loaded path with an idle one fails.** A multipath transport
  did so, switched about once a minute, and lost most of its throughput. Its
  maintainers concluded that minimum round-trip times should be compared and
  that a switch needs a real margin.
  [Path selection under load](https://github.com/n0-computer/iroh/issues/4644)
- **Sending on both paths until the new one is trusted** is how a mesh VPN
  moves from a relay to a direct path, with a retry at most once a minute and
  no switch for a marginal gain.
  [magicsock](https://github.com/tailscale/tailscale/blob/main/wgengine/magicsock/endpoint.go)
- **Exploration budgets** such as the optimistic unchoke work where a trial is
  cheap and useful. A relay-selection study for a large calling service
  explored only at call setup, from history across calls, never mid-call.
  [BitTorrent](https://bittorrent.org/bittorrentecon.pdf) ·
  [VIA](https://www.cs.cmu.edu/~junchenj/via.pdf)
- **Voice.** A tree per speaker saves a listener nothing, because each
  listener still receives one copy of each speaker. It moves upload from the
  speaker to relaying listeners and adds hops. A direct mesh of 20 needs about
  1 Mbps of upload from whoever is speaking, with discontinuous transmission
  on. [RFC 7587](https://www.rfc-editor.org/rfc/rfc7587)

## What The Literature Does Not Answer

- What a viewer sees when a parent changes at sub-second latency.
- The delay and quality cost of a forwarder that decodes and encodes again,
  for video and for Opus speech.
- Whether an adaptive overlay beats a static one at 2 to 50 nodes.
- What 7 or 19 idle audio connections cost a phone.
- Whether a Browser can forward encoded frames unchanged. Chrome shipped
  constructors for encoded frames and named forwarding to another peer
  connection as a use, while the specification says a processor cannot move
  frames between streams. In Chrome 156 a constructed copy of an encoded audio
  frame delivered no frames, on the same sender and across connections, so a
  Browser relay still decodes and encodes again.
  [Intent to ship](https://www.mail-archive.com/blink-dev@chromium.org/msg10120.html) ·
  [Encoded Transform](https://w3c.github.io/webrtc-encoded-transform/)

## Candidate placement model

For an optional improvement, compare the incumbent and candidate while both
carry the same stream under the same viewing intent. The overlap measures
the benefit and cost of the handoff. A proposed search orders candidates by
re-encoding generations, depth and proved headroom. If each move strictly
decreases a bounded integer measure, a sequence of such moves terminates.
Whether that ordering improves playback requires matched trials.

| Question | Evidence needed |
| --- | --- |
| Which pairs to try | Compare existing standby pairs with a targeted spare to an eligible parent. An idle pair supplies RTT. Its capacity still needs a loaded observation. |
| How well automatic admission serves real demand | Compare the estimated load with delivery at the new receiver and at existing siblings under the same workload. |
| Which path is impaired | A shared loss of cadence can start an investigation. Source capture, parent ingress or egress, and a shared access network can all affect siblings. Comparing paths requires matching layers, intervals and frame-rate intent. |
| When to repair | Measure viewer delay after silent parent failure and how long an untreated stall lasts. Source-frame counters proposed for detection are unavailable on some runtimes. A static screen can legitimately produce no new frames. |
| How much depth costs | Compare the delay and encoding cost of an extra hop against the coverage it affords. A direct voice mesh increases speaker upload. Browser relay measurements below cover Opus re-encoding on loopback. |

These alternatives assumed one encoding per stream and access to sender and
receiver counters; both assumptions break across layers or re-encoding.

## Offline Placement Study

A test-only harness on `test/placement-study` drives the real planner on
synthetic sessions: one sharer and N viewers who arrive, leave and sometimes
leave while relaying, with pair connectivity drawn from an invented mix of NAT
classes. It compares each tree with a search over the same confirmed pairs and
limits, maximizing coverage before minimizing summed depth. It measures
placement only: no latency, bandwidth, picture quality or overlap
reservations, and moves and pair attempts are free and instant.

At a limit of two, medians across seeds:

| Viewers | Extra hops per viewer | Deepest viewer, planner and search | Snapshots improved |
| --- | --- | --- | --- |
| 4 | 0.00 | 1.50 and 1.43 | 0% |
| 8 | 0.13 | 2.40 and 2.00 | 45% |
| 16 | 0.33 | 3.68 and 2.77 | 75% |
| 32 | 0.51 | 5.31 and 3.78 | 88% |

- The search found no tree serving more viewers over the same confirmed pairs.
- **Depth loss grows with room size and comes mostly from repair.** It is
  lower before the first departure: orphans are placed again by fewest hops on
  whatever pairs exist, and nothing improves them afterwards.
- **A leaf move over existing pairs is worth little.** It recovers 9 to 14% of
  the loss and never cycled. The shallow places are free; the confirmed pairs
  to them are missing.
- **Leaf moves that may each attempt one new pair close most of the gap.**
  Applied repeatedly, they closed 80, 93 and 98% of the summed depth gap at 8,
  16 and 32 viewers, measured against the best tree the search found on all
  connectable pairs (the harness reports exactness separately). The median
  session tried about 20 distinct hypothetical pairs at 16 viewers and 72 at
  32. Keeping every released pair instead closed only 19, 16 and 11%.
- **A refused viewer whose linked parents are all full is rare** at a limit of
  two or more. "Placed deeper while a parent was full" is true of almost every
  viewer and cannot serve as evidence.

The depth loss, the small value of leaf moves and the absence of cycles hold
under pessimistic and optimistic connectivity; the number of pair attempts and
of refusals do not.

Local saturation alone does not establish maximum coverage. With capacity one
and undirected edges S–A, S–B, B–A and A–W, the tree S→A→B strands W, while
S→B→A→W serves all three viewers. This is a static alternative; its transition
must still respect the live operation's overlap and proof budget.

## First Picture And The Order Of Pair Attempts

A timed version of the same harness (`time_model`) assumes 0.5 s for a
successful pair and 0.5 s for flow proof, with failure reported after 5 s
(Native) or 20 s (Browser). The median wait for a first picture is 0.5 to
1.0 s. In the base NAT mix at a limit of two, 7 to 17% of viewers wait over
5 s, more when they arrive without a pair or failures take 20 s; the
optimistic mix gave 2 to 7% and the pessimistic one 14 to 35%. At 16 and 32 viewers, half to two thirds of those
long waits belong to a viewer whose confirmed pairs all end at full members,
while one pair to a relay is tried at a time.

- **Racing an alternative beside a pending direct pair changes little** (the
  share over 5 s moved between +0.3 and −2.2 points), because other pairs
  already start beside the direct one. The proposal is withdrawn.
- **Ranking a missing pair by the depth of the offered parent** before its
  identifiers cut extra hops per viewer at 32 viewers from 0.49–0.52 to
  0.19–0.34, with pairs started, unplaced viewers and first-picture figures
  within a point. An independent replay of 64 sessions found 6.8–14.3% lower
  summed depth at 32 viewers. This supports the depth tie-break, not unchanged
  reachability, lower playback latency or cost-free live movement. Choosing
  which child a reduction moves by depth is unmeasured and not proposed.

## Bounded Second Trial: Runtime Control

In Chrome 156 with real UDP and one unreachable preferred crossing, a waiting
viewer's first frame took 17.1 s with serial trials and 2.3 s with a
conditional second trial. With four slots and standby disabled, the total wait
for two viewers fell from 21–22 s to 8.2–8.5 s in either request order.
Existing streams kept their identities, but frame gaps reached about 0.4–0.5 s
in both arms, so continuity still needs measurement. These are single paired
runs on one host with controlled UDP bridges; they did not change the
production policy.

## Voice Fan-out Measured

The room planner was run with every pair confirmed and everyone in voice. Under
the room default of two downstream connections the speaker sent to two
listeners however many it could reach:

| In voice | Listeners | Direct from the speaker | Deepest listener |
| --- | --- | --- | --- |
| 3 | 2 | 2 | 1 hop |
| 4 | 3 | 2 | 2 hops |
| 6 | 5 | 2 | 2 hops |
| 8 | 7 | 2 | 3 hops |

In Chrome 158, a 20 ms Opus tone burst was timed from generation to decode
over loopback, with a relay re-sending the received track as the Browser client
does (medians of 35 bursts):

| Path | Onset delay | Added by the hop |
| --- | --- | --- |
| Direct | 40.9 ms | |
| One Browser relay | 91.8 ms | 50.9 ms |
| Two Browser relays | 139.4 ms | 47.6 ms |

This is a floor: loopback has no transit, jitter or loss, and a real path adds
its own transit and a larger buffer at every hop. Chrome 156 gave 43 to 55 ms a
hop. A Native forwarder does not decode: on Windows loopback it took 0.173 ms
median and 0.392 ms at p99 from incoming RTP to the outgoing writer, and both
paths decoded identical Opus markers.

What a speaker pays for direct copies, as n loopback outputs of one noise-like
track. Processor time covers the browser and the n receiving connections in
the same page, so it is an upper bound for a sender:

| Outputs | On the wire at 64 kbit/s | At 320 kbit/s | Processor |
| --- | --- | --- | --- |
| 1 | 84 kbit/s | 285 kbit/s | 4 to 6% of a core |
| 3 | 253 kbit/s | 853 kbit/s | 9 to 12% |
| 7 | 590 kbit/s | 1,991 kbit/s | 12 to 14% |
| 15 | 1,265 kbit/s | 4,266 kbit/s | 24 to 26% |
| 31 | 2,616 kbit/s | 8,815 kbit/s | 47 to 51% |

## Sender Capacity Observations

An in-process study tried one additional child at a sender on unmet demand.
With sender capacity stepping 4, 3, 5, keeping previously proved occupancy
served 4/4, 3/5 and 5/6 viewers against 2 for the baseline. Comparing what to
refuse after a newcomer failed its trial: refusing the whole sender stopped
quickly but served only 2 of 8 with spare capacity; refusing the
sender–receiver pair served 7 of 8 but at capacity 4 kept trying through
82 s against 22 s. Stored refusals are bounded per cohort, but trials over a
publication's lifetime are not, and quiet degradation before a flow failure
was outside the study. The policy is study-only
([implementation](https://github.com/TNTcraftHIM/Piik/commit/d99df5c0)). A
loopback runtime control with a Native room writer and Browser media verified
admission, budget changes and delivery of a third viewer; quality under load,
source fidelity and NAT behavior remain open.

Browser readings around an admission, each a single run:

- At 2.6 Mbit/s uplink with a 854×480 30 fps source, adding a second viewer
  left the incumbent with a 145.9 ms presentation gap and no reported freeze;
  its cause remains open.
- At 212 kbit/s with a 640×360 10 fps source, the second viewer cut the
  incumbent from 7.66 to 2.55 presentation callbacks/s with 15 new freezes, and
  removal did not restore the original cadence: congestion without a stable
  baseline.
- At 1 Mbit/s the incumbent held 10 fps through admission and removal while the
  two viewers used about 388 kbit/s, yet the carrier's target fell from 2.429
  to 0.627 Mbit/s. Target reduction did not establish a cadence failure;
  this run did not measure image fidelity.

A pooled carrier's 16×16 frame size described the carrier, not the received
picture. A per-flow comparison therefore keeps the selected representation,
source supply, encoding, transport and presentation measurements distinct, and
packet loss cannot be subtracted from a frame count.

A held-out replay estimated one outgoing copy's marginal cost from an earlier
two-room control, then subtracted current traffic from a measured busy queue's
service rate. Two shared-uplink controls gave opposite errors: an admitted copy
coincided with a new incumbent freeze, while a refused copy subsequently played
alongside the incumbent. Even the laboratory's known shared queue did not make
fixed historical-rate subtraction a sufficient admission rule. Stable frame
cadence does not establish equal image fidelity. Capacity can remain uncertain;
ordinary demand still starts when the resource evidence cannot decide it.
A subsequent four-Browser, two-room comparison used a real authorized switch
from a relay to the original publisher. The moved viewer received more frames
and clearer matching source content under both a shared sender limit and a
limit affecting only the incumbent's path. The incumbent also recovered when
the relay stayed. Removing a re-encoding generation and changing the path were
combined, so this supports the existing direct shortcut without identifying an
endpoint-wide capacity ceiling or justifying refusal of the new viewer.
[Measured handoff](./network-lab.md#direct-shortcut-with-a-cross-room-relay)

### Native source with a stable incumbent

A Windows Native VP8 encoder sent 640x360 at 30 fps to two Chrome 156
receivers over a shared token bucket, through the production allocator:

| Shared limit | Incumbent frames/s, freezes | New viewer frames/s, freezes | Samples with the only representation above the pair estimate (incumbent, new) |
| --- | --- | --- | --- |
| 12 Mbit/s | 29.9, 0 | 29.9, 0 | 0/50, 0/50 |
| 600 kbit/s | 14.3, 9 | 11.5, 8 | 10/49, 24/50 |

Only the representation exceeding the pair estimate distinguished the two
runs. With 640x360 and 320x180 offered at 600 kbit/s, the incumbent kept
29.7 frames/s with no freeze while the newcomer switched sizes, presented
22.3 frames/s and was allocation-limited in 36 of 50 samples, yet its lowest
representation never exceeded the pair estimate: that reading missed the
newcomer's adaptation. Its predictive value across workloads remains open.

A separate matched control at `731582de8` kept one Native VP8 source and one
Chrome viewer on a 12-Mbit/s local path. Reducing the encoder target from
900 to 225 kbit/s preserved 640×360, about 30 presented frames/s and zero
new freezes or reported drops. All twenty matched post-change source frames
nevertheless lost fidelity: median paired luma SSIM fell by 0.02514 and PSNR
by 12.14 dB, while paired pre-change differences were zero. Actual received
rate changed from 311.0 to 250.8 kbit/s and median encoder QP from 4 to 30.
This single synthetic source demonstrates a size/cadence blind spot; it does
not provide a perceptual threshold or attribute impairment to an added viewer.

## Room Writer Turn Cost

A local control ran 240 ordinary `Sync` or assigned-flow `Forwardable` turns
with 8 and 8,192 retained messages and 0, 1 and 20 participants. The Native
writer executed no SQLite statements; the Browser writer made one read-only
primary-key lookup of its room record per turn. With 20 participants and one
voice flow, Native turns took 19.8–28.2 µs median and Chrome 156 Browser turns,
including WASM and IndexedDB, 0.4–0.5 ms median and 0.5–0.7 ms P95, with about
13.5 kB serialized per turn. History length did not change the cost.

These warm-turn costs do not justify moving routing authority out of the room
writer. They exclude remote-writer round-trip time, cold planning, concurrent
tab claims and writer loss.

## Measurements That Decide

1. The share of bad viewer-time caused by a parent or an edge, as opposed to
   the viewer's own link. If small, placement and failure repair are enough.
2. How long an untreated bad episode lasts.
3. The cost of a switch on a pooled connection: time to proved render, and any
   glitch at the cut.
4. The cost of one re-encoding hop: delay, resolution, frame rate.
5. Whether a node's proved capacity repeats from day to day.
6. Idle audio connections on a phone, at 3, 7 and 19, compared with the
   [desktop measurement](./network-lab.md#idle-physical-connection-cost).
7. How long a viewer waits after a parent dies silently.
8. Source-stars that start from a stable single viewer, one that the added
   viewer overloads and one that it does not, the newcomer on the source
   itself: what each flow's adaptation reports and the other sender and pool
   readings, beside what each receiver presents, recorded independently.
