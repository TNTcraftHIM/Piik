# Evidence for Quiet Topology Improvement

- Date: 2026-11-26
- Status: evidence for [ADR-0018](../adr/0018-quiet-topology-improvement.md),
  not a decision.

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
  frames between streams. A test in Chrome 156 settled it for now: a
  constructed copy of an encoded audio frame delivered no frames, on the same
  sender and across connections, so a Browser relay still decodes and encodes
  again.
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
| When to try another child | Observe unmet demand and a healthy incumbent at the current fanout. Compare sender and receiver measurements before and after admission, including effects on siblings. Remembering capacity across days requires evidence that it repeats. |
| Which path is impaired | A shared loss of cadence can start an investigation. Source capture, parent ingress or egress, and a shared access network can all affect siblings. Comparing paths requires matching layers, intervals and frame-rate intent. |
| When to repair | Measure viewer delay after silent parent failure and how long an untreated stall lasts. Source-frame counters proposed for detection are unavailable on some runtimes. A static screen can legitimately produce no new frames. |
| How much depth costs | Compare the delay and encoding cost of an extra hop against the coverage it affords. A direct voice mesh increases speaker upload. Browser relay measurements below cover Opus re-encoding on loopback. |

The alternatives assumed one encoding per stream and access to sender and
receiver counters. Those assumptions break across layers or re-encoding.
Reporting every second would also expose private path facts to the room and
trigger a full snapshot per state change in the reviewed implementation.
ADR-0018 proposes offline replay first and retains the shared connection pool,
per-kind limits and receiver proof. Move thresholds, learning across days
and additional runtime measurements remain open.
[ADR-0018](../adr/0018-quiet-topology-improvement.md)

## Offline Placement Study

A test-only harness drives the real planner on synthetic sessions: one sharer,
N viewers who arrive, leave and sometimes leave while relaying, with pair
connectivity drawn from an assumed mix of NAT classes. It compares each tree
with a search over the same confirmed pairs and limits, maximizing coverage
before minimizing summed depth. The harness is on the branch
`test/placement-study` at `84b46474`,
excluded from the ordinary suite. It measures placement only: it has no
latency, bandwidth, picture quality or overlap reservations. Moves and pair
attempts are free and instant, and the NAT shares are invented.

At a limit of two, the confirmed-pair results are medians across seeds. Extra
hops divide the summed depth gap by placed viewers across equal-coverage
snapshots. Deepest depth averages snapshot maxima and has its own search
objective at maximum coverage. A snapshot counts as improved if the search
served more viewers or served as many at lower summed depth. These columns
use the best trees found. The harness reports exactness separately.

| Viewers | Extra hops per viewer | Deepest viewer, planner and search | Snapshots improved |
| --- | --- | --- | --- |
| 4 | 0.00 | 1.50 and 1.43 | 0% |
| 8 | 0.13 | 2.40 and 2.00 | 45% |
| 16 | 0.33 | 3.68 and 2.77 | 75% |
| 32 | 0.51 | 5.31 and 3.78 | 88% |

- Across sampled states, the confirmed-pair search found no tree serving
  more viewers. No waiting viewer had a linked parent with a free place.
- **Depth loss grows with the sampled room size.** At four viewers the median
  gap rounds to zero. The loss is lower before the first departure, suggesting
  repairs add most of it: orphans are placed again by fewest hops on whatever
  pairs exist, and nothing improves them afterwards.
- **A leaf move over existing pairs is worth little.** An opportunity that
  recurs appears in 59% of sessions of 16 and 96% of 32, and the rule never
  cycled. It recovers 9 to 14% of the loss. The shallow places are free; the
  confirmed pairs to them are missing.
- **One pair attempt closes more of the sampled depth gap**: 93 to 98% of the
  summed depth gap to the best tree found on all connectable pairs. The
  fraction pools hops across seeds and equal-coverage snapshots, with moves
  simulated afresh on each observed tree. The median session tried about 20
  distinct hypothetical pairs at 16 viewers and 72 at 32, deduplicated
  across snapshots.
  A leaf that moves can leave its parent childless, and that parent becomes a
  movable leaf, permitting further rearrangement on the wider graph.
- **Keeping released pairs closes little.** If the pool kept every pair it had
  confirmed while both ends stay, leaf moves would close 19, 16 and 11% of the
  gap to the best tree on all connectable pairs at 8, 16 and 32 viewers, against
  15, 12 and 7% on the pairs confirmed at that moment and 80, 93 and 98% with
  one pair attempt. The pool releases 4 to 8% of confirmed pairs. The missing
  pairs were never tried. A kept pair never fails in this model, which
  flatters keeping it.
- **A refused viewer whose linked parents are all full is rare** at a limit
  of two or more. "Placed deeper while a parent was full" is true of almost
  every viewer and cannot serve as evidence.

The loss in depth, the small value of plain leaf moves and the absence of
cycles hold under a pessimistic and an optimistic connectivity setting. The
number of pair attempts and the count of refusals do not.

Local saturation alone does not establish maximum coverage. With capacity one
and undirected edges S–A, S–B, B–A and A–W, the tree S→A→B strands W, while
S→B→A→W serves all three viewers. This is a static alternative; its transition
must still respect the live operation's overlap and proof budget.

## First Picture And The Order Of Pair Attempts

The timed placement model assumes 0.5 s for a successful pair and 0.5 s
for flow proof. Failure is reported after 5 s or 20 s, modeling Native and
Browser attempts respectively. The authority's own deadlines
run as they do in a runtime. A warm viewer was on the site before it started
watching. A cold one enables peer transport as it arrives, so it has no pair
yet. Everything else is as in the study above, with the same invented NAT
mix, and the figures below are for its base setting at a limit of two with
`STUDY_SCALE=2`. The harness is `time_model` on `test/placement-study`.

**How long a viewer waits for its first picture.** The median is 0.5 to 1.0 s
in every row. The tail is long:

| Arrival and failure time | Over 5 s at 8, 16, 32 viewers | Over 20 s | Ninetieth percentile |
| --- | --- | --- | --- |
| Warm, 5 s | 7%, 9%, 9% | 4%, 2%, 2% | 1.0, 1.5, 1.5 s |
| Warm, 20 s | 8%, 11%, 12% | 6%, 8%, 9% | 1.5, 12.7, 14.4 s |
| Cold, 5 s | 13%, 15%, 15% | 4%, 3%, 2% | 6.0 s |
| Cold, 20 s | 14%, 16%, 17% | 11%, 13%, 14% | 21.0 s |

The optimistic setting gives 2 to 7% over 5 s and the pessimistic one 14 to
35%. At 16 and 32 viewers, half to two thirds of the waits over 5 s belong to
a viewer whose confirmed pairs all end at members that are full, usually its
own pair with a sharer that already has two children, while one pair to a
relay is tried at a time and each failure costs the failure time.

**Racing an alternative beside a pending direct pair changes little.** The
share over 5 s moved between +0.3 and −2.2 points. The present rule already
starts other pairs for a viewer beside its pending direct pair, about nine
in ten of them at the same moment as the direct pair. The proposal is
withdrawn.

**Asking the shallowest parent first shortens the simulated trees.** A
missing pair from a reached forwarder to an unreached node was ranked by
freshness and then by the identifiers of its two ends. With the depth of the
offered parent placed before the identifiers:

| Viewers | Extra hops per viewer, before | After | Deepest viewer, before and after |
| --- | --- | --- | --- |
| 8 | 0.13 to 0.17 | 0.12 to 0.17 | 2.4 and 2.4 |
| 16 | 0.29 to 0.35 | 0.22 to 0.28 | 3.6 to 3.8 and 3.5 to 3.6 |
| 32 | 0.49 to 0.52 | 0.19 to 0.34 | 5.1 to 5.2 and 4.6 to 4.9 |

The ranges span the four rows of arrival and failure time. Pairs started in a
session, viewers left unplaced and the first-picture figures stay within a
point of the present rule. The depth is that of the parent offered: when the
pair enters an unplaced relay that leads on to the viewer, the hops after it
are not counted. The same switch also chose which child a reduction moves by
depth, but no session in the harness lowers a limit, so that half is
unmeasured and is not proposed.

An independent bounded replay of 64 sessions found 6.8–14.3% lower summed depth
at 32 viewers, with mixed first-picture tails and one additional censored arrival
in a cold, slow-failure cell. The workload removes relays selected from each
policy's resulting tree, so it can remove different participants after the
policies diverge. This supports the local depth tie-break; it does not establish
unchanged reachability, lower real playback latency or cost-free live movement.

## Bounded Second Trial: Runtime Control

A Chrome 156 control used the current planner and real UDP/WebRTC with one
unreachable preferred crossing. With ordinary standby enabled in both arms,
one waiting viewer reached its first presented frame in 17.069 s with serial
trials and 2.279 s with the conditional second trial. Both existing viewers kept
their selected streams. The alternate relay sent 19,130 and 18,924 RTP bytes per
second of actual presentation respectively.

Two four-slot controls gave W's first attempt priority over V's second
trial. Both disabled standby. Times below are from Watch to first presented
frame. The reverse-order control ran the conditional arm first and let W
request before V.

| Control | Serial V / W | Conditional V / W | Total wait, serial / conditional |
| --- | ---: | ---: | ---: |
| V requested first | 17.699 / 3.587 s | 4.677 / 3.844 s | 21.286 / 8.522 s |
| W requested first | 18.914 / 3.405 s | 4.453 / 3.768 s | 22.319 / 8.221 s |

In the first control W reclaimed V's fourth slot after 239 ms. The same
crossing was allocated twice more before succeeding. The reverse-order
control started three demand-driven attempts serially and four conditionally.
Peak concurrency stayed within four and all waiting viewers completed.
Existing streams kept their identities. Their maximum frame gaps in the
reverse-order control were 396/486 ms serially and 416/521 ms conditionally,
so continuity still needs measurement.

These are single paired runs on one Windows host with controlled UDP bridges.
Independent networks and fourth-slot competition with ordinary standby remain
unmeasured. The production policy is unchanged.

## Voice Fan-out Measured

The room planner was run with every pair confirmed and everyone in voice, and
one speaker's flows were counted. Under the room default of two downstream
connections the speaker sent to two listeners however many it could reach:

| In voice | Listeners | Direct from the speaker | Deepest listener |
| --- | --- | --- | --- |
| 3 | 2 | 2 | 1 hop |
| 4 | 3 | 2 | 2 hops |
| 6 | 5 | 2 | 2 hops |
| 8 | 7 | 2 | 3 hops |

The delay of a Browser relay was measured in Chrome 158 in one page on one
audio clock. A 20 ms tone burst once a second was sent as Opus over loopback
connections, and its onset was timed where it was generated and where each
receiver decoded it. A relay re-sent the track it received, as the Browser
client does. Medians of 35 bursts, with the tenth and ninetieth percentiles
within 3 ms of them:

| Path | Onset delay | Added by the hop |
| --- | --- | --- |
| Direct | 40.9 ms | |
| One Browser relay | 91.8 ms | 50.9 ms |
| Two Browser relays | 139.4 ms | 47.6 ms |

Each receiving connection reported a jitter-buffer delay of about 30 ms. This
is a floor: loopback has no transit time, jitter or loss, and a real path adds
its own transit and a larger buffer at every hop. A second measurement in
Chrome 156 gave 43 to 55 ms a hop. Neither measures a Native forwarder, which
forwards packets without decoding.

A warmed Windows loopback run at `32027766` timed Native voice forwarding in
a debug build with default features disabled. A single monotonic clock measured
from the incoming RTP event to submission to the outgoing RTP writer. Wire
transit and receiver playout fall outside this interval. In ten seconds, 500
nonempty Opus packets matched by RTP timestamp and payload length, with one
unmatched record. Forwarding took 0.173 ms median, 0.282 ms at p95 and
0.392 ms at p99. Timing records stayed in memory until shutdown.

Both paths carried the same encoded Opus sequence. After 27 seconds of warmup,
Chrome 156 decoded all ten tone markers on each path at identical samples on
a shared 48 kHz AudioWorklet clock. The largest interval error was 0.083 ms.
Two earlier loopback runs with independent encoders also recovered all ten
markers per path, with a maximum interval error of 0.32 ms.

What a speaker pays for direct copies was measured the same way: n loopback
outputs of one noise-like track for ten seconds. Processor time covers every
process of the browser and the n receiving connections in the same page, so it
is an upper bound for a sender.

| Outputs | On the wire at 64 kbit/s | At 320 kbit/s | Processor |
| --- | --- | --- | --- |
| 1 | 84 kbit/s | 285 kbit/s | 4 to 6% of a core |
| 3 | 253 kbit/s | 853 kbit/s | 9 to 12% |
| 7 | 590 kbit/s | 1,991 kbit/s | 12 to 14% |
| 15 | 1,265 kbit/s | 4,266 kbit/s | 24 to 26% |
| 31 | 2,616 kbit/s | 8,815 kbit/s | 47 to 51% |

## Sender Capacity Observations

The in-process D1 study tries one additional child on unmet demand. It
retains previously proved occupancy and stops further trials at a sender
after a refused trial during that routing lifetime. With scalar sender
capacity stepping from 4 to 3 to 5, the harness injected one background
flow failure into each D1 run at the drop. Trial-induced loss was disabled.
The table counts simulated ready viewers / requested viewers.
[Core study implementation](https://github.com/TNTcraftHIM/Piik/commit/d99df5c0)

| Study policy | Capacity 4 | Capacity 3 | Capacity 5 | After one viewer leaves, immediate → 60 s |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 2/4 | 2/5 | 2/6 | 2/5 → 2/5 |
| Preserve proved occupancy | 4/4 | 3/5 | 5/6 | 4/5 → 5/5 |
| Use current proved children | 4/4 | 3/5 | 3/6 | 3/5 → 3/5 |

The source-only Rust D1 study compared refusals after a newcomer failed
to prove its trial flow. Each run observed eight viewers over 300 seconds.
Cells show viewers served at the end and trials started.

| Sender capacity and failure | Sender-wide refusal | Temporary viewer refusal | Sender–receiver refusal |
| --- | ---: | ---: | ---: |
| Enough for all eight, third viewer fails | 2 / 1 | 7 / 17 | 7 / 6 |
| 4, quiet | 4 / 3 | 4 / 17 | 4 / 6 |
| 4, incumbent picture lost | 4 / 3 | 4 / 3 | 4 / 3 |

With spare capacity, the pair policy served seven viewers and finished its last
trial at 23.5 s. At capacity 4 in the quiet case, it kept trying through 82 s,
compared with 22 s for sender-wide refusal. Each harmful run lost one
incumbent picture.

The study stores a sender or a sender–receiver pair in the publication's
existing refusal set. A newcomer failure excludes that pair from extra-child
trials. Ordinary routing still considers it. An incumbent failure closes the
sender to further trials. For a fixed cohort of N routable sessions, the set can
hold at most N(N−1) pair refusals and N sender refusals before pruning or
reset. This bounds stored refusals for that cohort. Cancellations and
participant churn leave total trials over the publication lifetime unbounded
by this calculation. Quiet quality degradation before a flow failure remains
outside the study. The policy is study-only.

A loopback runtime control exercised D1 (62439411) with a Native room
writer and Browser media. Both arms used the same binary and began without
reachability warm-up. A manual publication cap of two served two of three
viewers in both arms. Clearing the override served two in the baseline and
three with D1. An explicit cap of three also served all three in the
baseline. With D1, the third pair was confirmed and the incumbent flows
retained their IDs. The room recorded decoded proof; over five seconds the
three player frame counters rose from 95, 80 and 6 to 147, 133 and 58.
This verifies admission, budget changes
and media delivery on loopback. Quality under load, source fidelity and NAT
behavior remain open.

A Chrome 156 loopback control used an ordinary, non-pooled 854×480 source
at 30 fps and a local UDP policer. The source and receiving presentation
used the same page clock.
Over a matched 12.19 s interval after adding a second viewer, sender RTP
stats and incumbent receiver counters showed the following.

| Uplink | Source frames | Encoded | Sent | Decoded | Presented | Reported freezes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 6 Mbit/s | 366 | 366 | 366 | 365 | 362 | 0 |
| 2.6 Mbit/s | 366 | 327 | 327 | 325 | 294 | 0 |

At 2.6 Mbit/s, the longest callback gap was 145.9 ms and the render
metadata also recorded a 145.9 ms gap between consecutive presented
frames. The control establishes a presentation gap. Its cause remains open.

Two controls used the frozen beta.59 source at `b29f3712` with Chromium
152.0.7977.64 in isolated Linux networks. A 640×360 canvas supplied motion at
10 fps. Both viewers connected directly to the Browser source, without service
transit or a viewer relay. Each measured phase lasted fifteen seconds.

| Source uplink | Viewers | Incumbent presentation callbacks/s | New reported freezes |
| --- | --- | ---: | ---: |
| 212 kbit/s | One | 7.66 | 0 |
| 212 kbit/s | Two | 2.55 | 15 |
| 212 kbit/s | One after removal | 5.24 | 2 |
| 1 Mbit/s | One | 10 | 0 |
| 1 Mbit/s | Two | 10 | 0 |
| 1 Mbit/s | One after removal | 10 | 0 |

The 212 kbit/s single-viewer baseline was already changing resolution. Adding
the second viewer produced queue loss and 10.975 seconds of new reported freeze
duration. Removing it did not restore the original cadence within the measured
window. This establishes congestion in that sequence, without a stable baseline.

The 1 Mbit/s baseline held 640×360 and 10 fps for 10.5 sampled seconds. The
incumbent retained that presentation after admission and removal. The two-viewer
phase used about 388 kbit/s in total, with no queue drops. Yet the incumbent
carrier's target fell from 2.429 Mbit/s to 627 kbit/s after admission. Target
reduction alone would reject a healthy trial.

These were single runs of each condition. They do not establish a stable-to-
overloaded transition or a general sender threshold. The probe recorded carrier,
producer and receiver rows separately, but did not record source-frame counters
or an explicit producer-to-flow binding. A carrier's 16×16 frame size described
the pooled carrier, not the actual received picture. A per-flow comparison must
keep the selected representation, source supply, encoding, transport and
presentation measurements distinct. Packet loss cannot be subtracted directly
from a frame count.

### Native source with a stable incumbent

At 3d460bb4 a Windows Native VP8 encoder supplied 640x360 synthetic motion
at 30 fps to two direct Headless Chrome 156 receivers over a shared UDP
token bucket. Before admission the incumbent presented 30 frames/s with zero
freezes over ten seconds in both runs. The table uses ten seconds from each
receiver's first sample five seconds after requesting the second viewer.
Both retained 640x360. Freezes are receiver-reported.

| Shared limit | Incumbent frames/s, freezes | New viewer frames/s, freezes | Samples with the only representation above the pair estimate (incumbent, new) |
| --- | --- | --- | --- |
| 12 Mbit/s | 29.9, 0 | 29.9, 0 | 0/50, 0/50 |
| 600 kbit/s | 14.3, 9 | 11.5, 8 | 10/49, 24/50 |

Native Output workers, SDK feedback and the production bandwidth allocator
ran on loopback. The fixture constructed one selected single-representation
allocator request per pair. The encoder policy received real encoded QP
samples and omitted capture processing load. Neither run restricted pixels
or frame rate, and the allocator kept the original representation throughout.
Only the representation exceeding the pair estimate distinguished the two
runs. Sender and receiver windows were aligned approximately. Predictive
value across workloads remains open.

A second 600 kbit/s run offered both 640x360 and 320x180 VP8. The fixture
passed the larger feed first to the single-output selector. This matches the
Native capture path: its layer inventory holds the half-size feed followed by
the original, and single-output selection walks that inventory in reverse.
The fixture still built the allocator request directly.

The incumbent kept 640x360, going from 30.0 to 29.7 presented frames/s with
zero freezes. The newcomer switched between the two sizes, presented 22.3
frames/s and reported three freezes. Its allocation was limited in 36 of 50
samples, while its lowest representation exceeded the pair estimate in zero.
The latter reading missed adaptation of the newcomer. The incumbent's own
presentation showed no comparable loss during admission.

## Room Writer Turn Cost

A local control at `8e2ae86b` compared 8 and 8,192 retained messages with
0, 1 and 20 participants. Each cell ran 240 ordinary `Sync` or assigned-flow
`Forwardable` turns. The Native writer executed no SQLite statements during
the measured turns. The Browser writer used one read-only primary-key lookup
of its room record per turn to validate the current writer binding, with no
message-store access or database writes.

With 20 participants and one voice flow, Native writer-turn medians were
19.8–28.2 µs. Chrome 156 Browser turns, including WASM and IndexedDB, had
0.4–0.5 ms medians and 0.5–0.7 ms P95. Serialized input and output totaled
about 13.2–13.7 kB per turn. Increasing history length changed only the digits
of the high-water sequence in these outputs. The test used the retained
protocol-55 WASM package; its artifact hash was recorded separately from the
reviewed TypeScript source.

These local warm-turn costs do not justify moving routing authority out of
the room writer. They exclude remote-writer round-trip time, cold planning,
concurrent tab claims and writer loss. Physical-pair reuse and the lifetime of
room grants remain separate responsibilities.

## Measurements That Decide

1. The share of bad viewer-time caused by a parent or an edge, as opposed to
   the viewer's own link. If small, placement and failure repair are enough.
2. How long an untreated bad episode lasts.
3. The cost of a switch on a pooled connection: time to proved render, and any
   glitch at the cut.
4. The cost of one re-encoding hop: delay, resolution, frame rate.
5. Whether a node's proved capacity repeats from day to day.
6. Idle audio connections on a phone, at 3, 7 and 19. On a desktop Browser,
   twenty idle pairs cost about 2.4 KiB/s per endpoint
   ([network lab](./network-lab.md#idle-physical-connection-cost)).
7. How long a viewer waits after a parent dies silently.
