# Controlled Network Laboratory

This document owns the laboratory's method, its evidence limits and the
recorded results of the current Rust process controls. Product routing belongs
to the [network model](./channel-network-design.md) and remaining work to
[TODO](../todo.md). The [current Rust source map](../standards/engineering.md#module-map)
owns the 3.x implementation. The retired 2.x Go/Pion runners, their media
lifecycle gate and their results remain in the
[record at c4e55b99](https://github.com/TNTcraftHIM/Piik/blob/c4e55b99b1eda5302d488ce21949f552a5f5003d/docs/research/network-lab.md)
and need that snapshot's matching source.

## Design And References

- [Tailscale NAT Lab](https://github.com/tailscale/tailscale/issues/13038)
  combines precise in-memory models with real systems attached to a virtual
  Internet. Keep both layers: a model regression cannot establish complete App
  or Browser behavior.
- [WebRTC Network Emulation Framework](https://webrtc.googlesource.com/src/+/HEAD/test/network/g3doc/index.md)
  separates endpoints, routes, traffic behavior and measurements. Preserve
  directional links and distinguish simulated time from real-process timing.
- [Mahimahi, ATC 2015](https://www.usenix.org/conference/atc15/technical-session/presentation/netravali)
  motivates isolated, reproducible network conditions around real applications.
- [CellReplay, NSDI 2025](https://www.usenix.org/conference/nsdi25/presentation/sentosa)
  shows that replay can be workload-sensitive. Synthetic delay/loss profiles are
  named impairments, not validated replicas of a carrier or Wi-Fi network.
- [MirrorNet, NSDI 2026](https://www.usenix.org/conference/nsdi26/presentation/miao)
  reinforces checking control, data and traffic together. Piik needs that
  consistency, not a large WAN orchestration platform.
- [RFC 4787](https://www.rfc-editor.org/rfc/rfc4787) separates UDP mapping from
  filtering. Describe both; a random-port Linux SNAT rule alone does not prove a
  named consumer-router NAT type.
- [Linux network namespaces](https://man7.org/linux/man-pages/man8/ip-netns.8.html),
  [nftables NAT](https://wiki.nftables.org/wiki-nftables/index.php/Performing_Network_Address_Translation_(NAT))
  and [netem](https://man7.org/linux/man-pages/man8/tc-netem.8.html)
  provide the real-process substrate without another product dependency.

## Evidence Rules

- Only laboratory namespaces, profiles and files change; ordinary host routes
  and firewall rules stay as they were, so the host remains usable.
  Cancellation and failed setup clean up the resources the run owns.
- Calibration checks the configured NAT, reachability, delay, rate and loss
  before an outcome is attributed to Piik. Actual packets and counters must
  corroborate each impairment: DevTools accepting a network-emulation request
  is not enough, because a Piik check observed RTP outside the requested
  limits. A rate check needs offered traffic above the ceiling, so a slow test
  process cannot impersonate a constrained network.
- Controls use the actual UI, signaling and media owners. A generated picture
  or tone replaces physical capture only; no route, SDP, candidate, timeout or
  readiness is synthesized.
- A playback or recovery result requires decoded, progressing media, not
  merely an ICE connection or a route message; `prepared` claims only a
  connected pair with wire traffic in both directions. Unmatched measurements and timed-out cases are failures,
  never zero-valued successes. A Browser fallback path cannot validate Native
  recovery.
- Unsupported environments fail preflight rather than silently omitting cases.
- An experiment measures product recovery as it is; product recovery is not
  changed to make an experiment pass.
- Compare restored allocation, encoded dimensions and received/decoded progress
  separately: single-codec recovery and an unblocked packet stream do not
  establish recovery of every receiver. The
  [Browser shared/ordinary probe](./browser-local-encoding-pool.md#sustained-h264-recovery)
  and [coupled Native encoding/transport controls](./webrtc-encoder-pool.md#budget-restoration)
  hold those comparisons.
- Report counts and their scope. A laboratory pass rate is not an Internet
  success probability.

The process layer uses Linux namespaces, kernel NAT/firewall rules and traffic
shaping. It does not establish Windows/macOS driver behavior, physical radio
scheduling, mobile suspension or the distribution of real-world NATs.

### Probe Effects

An extra `requestVideoFrameCallback` observer can change what it measures. On
Chrome 152.0.7977.82, one empty callback before player removal stalled a
relay's decoder, and both downstream pictures, while input RTP and sender
tracks stayed live; a continuous observer stalled a receiver during a route
switch. Chrome 156.0.8078.80 passed the relay control in the reduced fixture
and the product, and Chrome 155.0.8059.84 passed the route switch with the
continuous observer. The first fixed engine version is unknown, so record the
browser version. Recheck
a failed probe with passive frame counters and changing pixels before adding
playback resets or transport workarounds.

The [Browser fixture](../../crates/server/browser-fixture.mjs) checks each
publication on its own receiving track. A deafened relay can stop decoding,
so check incoming bytes and packets there. At a listener, also require audio
energy and samples beyond [loss concealment](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-concealedsamples)
to increase on the same inbound stream. Concealment can increase both total
samples and energy during an outage. Check audible output separately.

## Rust Process Controls

The maintained runner uses the Server's `network_lab` example and the shared
Browser fixture, with the production domain, room core and str0m socket
adapter. Build the matching source and WASM, then select a control on the
isolated Linux host:

```sh
cargo +1.91.0 build --locked --manifest-path crates/server/Cargo.toml --example network_lab -j2
node crates/browser/build.mjs
node --import tsx scripts/network-lab.ts --list
node --import tsx scripts/network-lab.ts --case ordinary --output build/network-lab/ordinary-current
```

| Case | What must hold |
| --- | --- |
| `ordinary` | Port-preserving NAT at all three endpoints. History, a file and Browser media pass through the real Native room. |
| `prepared` | UDP preparation completes and a physical pair connects to the current Native room host. |
| `recovery` | A screen and audio publication stays active through 50 seconds of UDP loss and a transit-router UDP remap; the receiver resumes decoding through a replacement Native pair to the same host within the runner's 30 seconds. |
| `media` | Decoded media through a prepared Native transit probe, then a 50-second outage and decoded recovery through that transit while the source stays active. |
| `browser-relay` | Decoded picture and source sound return after a 50-second UDP outage around a Browser relay, with the source healthy. |

`--mapping descending` selects decreasing sequential NAT allocation for the
Native pair in `prepared` and `media`; the default `sequential` increases.
Calibration checks the observed destination order, not just a sorted set of
ports, and each report records the configured `endpointMappings` in the order
of its calibration results. Both variants keep the same preparation socket and
packet budgets.

Each run needs a new output directory, because a failed observation is
retained. The runner follows `CARGO_TARGET_DIR`, or accepts `--executable` for
the matching example binary. It needs root on the isolated host, since
namespaces require it, the repository's Node/Rust toolchains, the normal
`agent-browser` and Chromium setup, and `iproute2`, `nftables`, `conntrack` and
`tcpdump`. `AGENT_BROWSER_BIN` and `CHROMIUM_BIN` select their executables.

The CI workflow runs one control on a temporary Ubuntu 24.04 runner:

```sh
gh workflow run repository-hygiene.yml --ref main -f channel_network_lab=browser-relay
```

`channel_network_lab` defaults to `none`; choosing a case runs only the LAB job
and skips normal validation, packaging and publication. The five kernel
controls use NAT and UDP filtering, not netem delay/loss, so system `iproute2`
is sufficient. Build identity, tool versions, logs, bounded packet captures and
the result are kept for seven days, including failed runs.

The separate `public-peer` control opens a normal Android App's temporary
public room from the runner's Chrome. Share only test content in that room:
the runner saves a frame of the picture, and the workflow uploads it with the
results. Supply that trial's member invitation,
expected identities and package provenance through the `CHANNEL_PUBLIC_LAB`
repository secret; the [runner](../../crates/server/browser-public-peer.mjs)
owns its input contract.

```sh
gh workflow run repository-hygiene.yml --ref main -f channel_network_lab=public-peer
```

It sends a unique message, waits for its confirmed sequence and checks that a
fresh history response returns it. Independent UDP egresses and an
advancing H264 picture are what the control exists to prove. It loads the App's
existing Web/WASM without building another server or changing network
settings, and keeps only redacted results and the test picture.

### Results

These are isolated kernel-NAT results, not physical-network success rates.
Failed controls and exact source closures are in the
[Native evidence index](../../crates/native/README.md#rtc-dependency).

- **Coordinated preparation.** In a two-Native control with a
  port-preserving source and a sequential receiver, omitting preparation gave
  neither SCTP nor a first frame within 20 seconds; with preparation, both
  RTCs selected the prepared tuples and the receiver decoded VP8, with all
  STUN responders available and with one silent.
- **Mapping direction.** Increasing-map playback was retained; the decreasing
  map failed until the signed-step change and then decoded in both directions
  and recovered after a 50-second interruption.
- **Browser through a Native room.** Changing pictures, voice, source sound,
  confirmed history and a 1 MiB file with a matching digest crossed the
  ordinary path (`3f52e4a8`). On `8c1c9026` the file downloaded in 402.4 ms on
  the connection carrying live video, with the same selected ICE pair before
  and after; the median frame interval rose from 100.0 to 116.7 ms during the
  download.
- **Two Native nodes.** With sequential, destination-dependent Native routers,
  Core required preparation on the Native-to-Native edge; the receiver decoded
  30 new 640×360 frames over 3.009 seconds while both audio streams advanced.
  The second Native was a transport/media probe, not a room session.
- **Outage recovery.** After 50-second UDP outages, the
  [Browser-relay control](https://github.com/TNTcraftHIM/Piik/actions/runs/41362949305)
  (`7e85df27`) restored picture and source sound in 21.1 seconds and the
  [prepared two-Native control](https://github.com/TNTcraftHIM/Piik/actions/runs/41366641152)
  (`7e146910`) in 9.8 seconds. On `295ad897`, after a blackout and a relay NAT
  address change, the Native path restored picture and audio in 5.906 seconds
  and the Browser relay in 2.805 seconds.
- **Public peer.** The
  [normal-package control](https://github.com/TNTcraftHIM/Piik/actions/runs/41735189331)
  (runner `c94ed790`, Android package `5fe433e9`) carried signed history and a
  confirmed message over UDP between distinct public egresses; H264 advanced
  by 33 decoded frames at 960 × 540.

Every owned process, namespace and link retired in these controls, and host
network configuration stayed unchanged.

## Loopback And Core Measurements

The sections below are single or few-run measurements on loopback Chromium,
Core regressions or one machine. Each states its scope; none is a NAT success
rate or field latency bound.

### Joining and relay departure under measured loss

With 12% loss and 40–95 ms latency injected through the
[Chromium P2P network interceptor](https://chromium.googlesource.com/chromium/src/+/main/services/network/throttling/throttling_p2p_network_interceptor.cc),
a joining viewer reached through the incumbent took 3.72 s to its first frame
against 2.46 s without loss, and the incumbent kept its direct pair. A relay
departure took about 950 ms from the last relay frame to sustained direct
playback in both arms. One control and one conditioned run per scenario
establish delivery under those conditions; production thresholds need repeated
trials on independent networks. With direct signaling held closed until the
sole relay left, both viewers presented frames on new direct paths, and voice
in another room kept advancing on its original publications.

### Hosted H.264 with two viewers

In three loopback runs on `19948350`, the first viewer's video element measured
0 × 0 and its frame count stalled at 13–16 while received frames kept rising.
In one run the relay input matched the RTP writer's 300 consecutive packets,
and payload digests matched except for five H.264 aggregation packets. The
cause of the plateaus is unresolved. Opening the foreground player with Watch
gave a 640 × 254 element that kept advancing. At `8d18463c`, a 640 × 360 H.264
clock fed two visible players: on a direct route the first viewer kept
advancing across the second's arrival, and with only a server path both
viewers kept the same SSRC and reported 20 fps.

### UDP failure with signaling intact

On `d8e86667`, with ordinary TCP signaling and both endpoints silently
dropping UDP, the browser reported `connectionState: failed` at 15.176 s and
Piik sent `link_state` 3 ms later, before the 20-second preparation deadline.
This single control shows prompt propagation of the browser's failure; it does
not identify the next attempt's timer or a general connection deadline.

### Slow Direct Signaling And Early Relay Preparation

With UUID order `D < A < B < C`, B–C UDP blocked, the writer offering no
forwarding and A offering one slot, completing the missing A–C pair early cut
C's first frame from 15.794 s to 1.279 s after its watch request. The selected
video track, B–A and the writer's binding were retained. A Core regression
verifies that later necessary work can reclaim an optional attempt without
retiring necessary connections or renewing its deadline. Endpoint order
matters: another UUID ordering makes A–C ordinary standby.

On `3c7059b0`, ten loopback runs compared on-demand recovery with preparing
relays while direct B–C signaling was pending:

| B–C signaling | First frame, on demand | First frame, early preparation | Distinct pair IDs, on demand / early |
|---|---:|---:|---:|
| Immediate | 2.083 s | 2.055 s | 1 / 2 |
| 2 s delay | 3.058 s | 2.895 s | 1 / 3 |
| 5 s delay | 5.885 s | 6.062 s | 1 / 2 |
| 10 s delay | 10.862 s | 10.866 s | 1 / 3 |
| Blackhole | 23.980 s | 23.906 s | 7 / 7 |

On-demand recovery remains the default: early preparation added one or two
pair attempts when direct signaling succeeded, and the single blackhole
comparison differed by 74 ms. On `c40d335c`, with every link cold and
signaling dropped between nonadjacent peers, C's first frame through
B–A–D–C arrived at 66.099 s; that single run measures neither NAT recovery
rates nor the effect of shorter timers.

### Moving an incumbent to admit a waiting viewer

At `e04f46a0`, assigning a waiting viewer C to an incumbent A that was itself
being moved made C depend on the input being replaced, and C displayed nothing.
Deferring C's first parent assignment during the switch let A report
`SwitchReady` and C display frames 10.138 s after its request. With the
candidate video stalled, the switch stayed unapproved. Each condition ran once
on one fixed graph.

### Screen coverage on five-endpoint graphs

At `b43edf0c`, with every endpoint able to send to one downstream and an empty
initial tree, the production planner matched the exact largest viewer count
(by enumerating simple paths) in 1,005 of the $2^{10}=1{,}024$ labeled graphs;
the regression `confirmed_routes_on_five_nodes_match_simple_path_bounds`
reproduces it. For edges $(0,1),(0,2),(1,2),(1,3),(1,4),(2,3)$ the planner
chose 0→1→2→3 while 0→2→3→1→4 serves all four. Trying interior endpoints
before leaves when coverage is incomplete reached the optimum on 1,012 graphs,
covered all four viewers in
`confirmed_chain_reuses_a_publishers_edge_to_the_only_leaf`, and added coverage
in 19 of 672 paired 20-endpoint fixtures without losing any. Stopping at the
proven maximum preserved every parent assignment in 6,144 comparisons with
`579e337c` and cut median cold planning from 125.2 to 6.6 µs with ten source
slots. At `b079e283`, removing each active relay in turn (2,127 departures)
always reached the maximum viewer count that keeps the healthy part of the
path; rebuilding the whole path served one more viewer in 194 cases, each by
changing a healthy viewer's path. These fixtures use confirmed edges and fixed
limits. [Delivery tree model](./channel-forwarding-plan.md#selecting-delivery-trees)

At `94b279635`, trying a second interior order that discounts the edge back
to the source matched the optimum on 1,020 of those 1,024 graphs. In
`confirmed_chain_uses_an_interior_viewer_before_the_only_leaf`, the new
ordering serves all four viewers on a cold start. If three already have
decoded paths, the planner keeps those paths. This measures reachable
viewers under a one-output limit. It does not predict frame rate or delay.

Breaking ties in a repeated cold order by trying direct neighbors first
serves all four viewers on the remaining four graphs. For example, with
edges $(0,1),(0,3),(1,2),(1,3),(1,4),(2,3)$, starting through 3 preserves
the only bridge to 4. The resulting path is 0→3→2→1→4.
The same exhaustive comparison against `f1e09fce3` on six endpoints improved
153 of 32,768 graphs and reduced coverage on none. The new order matched
the largest count on 31,424 graphs, so the five-endpoint result does not
generalize. Both runs used fixed request order, a cold start and one output
per endpoint. The five-endpoint test checks equality with the exact count.

The candidate matched the maximum count on all 1,024 five-endpoint graphs. With six
endpoints it reached the exact viewer count on 32,584 of 32,768 graphs,
up from 31,424. All 1,160 gains retained the previous viewers. Each of the
remaining 184 graphs fell short by one viewer. On 111 of those graphs a
longer path could still keep every viewer served by the baseline. In a
separate 6,912-case comparison, 34 plans changed, all improving coverage.

### Planning on confirmed links

The candidate reused path prefixes and output counts while extending each
tree. The baseline used the routing logic in `f019e70f8`. These local
optimized Core tests measure planning and assignments. They exclude media
delivery and time to first frame.

For one voice publication on a ring, each endpoint had 12 confirmed
neighbors (six on either side) and one output slot. Both planners assigned
every listener. Each cell shows the median of five runs in milliseconds,
baseline → candidate. The next pass kept the same flow IDs.

| Endpoints | Assigned | First pass | Next pass |
| ---: | ---: | ---: | ---: |
| 20 | 19 | 2.5661 → 0.1001 | 0.0716 → 0.0764 |
| 80 | 79 | 385.7092 → 0.3518 | 0.7821 → 0.7677 |
| 128 | 127 | 2343.5719 → 0.5379 | 2.2009 → 2.1491 |

The 20-endpoint next pass took 4.8 µs longer. In separate single runs at
400 endpoints for one screen, the baseline exceeded the 14-second process limit on both
a complete graph from cold and a ring with 199 viewers already playing,
at both one and four outputs. The candidate assigned all 399 viewers in
15.78 and 12.60 ms from cold and 0.50 and 1.08 ms with incumbents,
respectively. Two disconnected rings still cost 149.68 ms at four outputs
to assign the 199 reachable viewers.

At 80 endpoints with one in four limited to a single output and the rest
on automatic limits, three-run medians fell from 131.24 to
8.72 ms for shared destinations, 119.92 to 10.02 ms for an App helper and
277.41 to 21.54 ms for service fallback. Both versions assigned all 79
non-root nodes, including one non-viewer in each of the last two cases.
Parent assignments matched at 16 and 80 endpoints. At 16 endpoints the
helper case rose from 181.0 to 199.9 µs.

### Screen Capacity With An Unreachable First Viewer

At `0fb4f74a`, with media signaling blocked between A and both other peers and
a room direct limit of one, A's pending request held the only screen slot.
C, subscribing after A, waited about 20 s for B to select B→C (two runs), and
about 2.3 s when A cancelled. With two slots C's pair was assigned in a few
milliseconds while A still had no frames. On the packaged Web UI with an
existing B–C voice connection, C's first frame took 20,545 ms at `9e3ca608`
and 889 ms at `9bb55c3e`. These are loopback runs; independent networks remain
open.

### Concurrent connection admission

In a Core control with 20 rooms, one silent first candidate and reachable peers
connecting 100 ms after allocation, allowing four channel attempts and two per
endpoint cut the other rooms' allocation range from 20.0–21.8 s to 0–0.6 s,
and the existing selected flow kept its pair and flow IDs. These virtual-clock
timings measure admission, not first picture. The control also verified that
an untried connection takes a vacated slot before a retry with no earlier
success. In a four-browser control with only A–C signaling blocked, D decoded
A's source by 4.570 s, existing voice kept its pair, and at most three attempts
ran at once. On Windows, a shared netwatch monitor replaced a 1.1–1.2 s
interface scan before each new pair; one Browse fell from 2,423 to 133 ms in a
single instrumented comparison.

**Reconnect bursts and processor affinity.** In a Windows test on 2026-12-29,
Node 24.22.3 resumed 80 loopback WebSocket sessions in batches of eight
against Server `b1c3b4055` in lightweight mode. A separate worker measured Browse
round trips through another room's WebAssembly host. With Server restricted
to one logical processor, the median of six per-run maxima was 133.25 ms
at default settings and 1.55 ms with `TOKIO_WORKER_THREADS=1`. Four default
runs exceeded 100 ms. The observation window ended at the last Welcome,
yielding just 3–13 requests per run at these settings.

With two or four logical processors, a fixed 750 ms window starting at the
burst captured 25 requests per run. The median first request took 0.65 and
0.64 ms respectively across six runs per setting. Requesting as many
workers as allowed processors gave 0.67 and 0.68 ms. All 80 sessions
resumed each time. A separate probe on this 16-thread host reported 16
default [Tokio 1.54.1 workers](https://docs.rs/tokio/1.54.1/tokio/runtime/struct.Builder.html#method.worker_threads)
under all three masks, consistent with [Rust's Windows estimate](https://github.com/rust-lang/rust/blob/1.91.0/library/std/src/sys/thread/windows.rs#L75-L85).
The probe did not measure the running Server. These timings include host
and observer scheduling and give no general worker-count recommendation.

### Recovery after a screen relay leaves

On Windows loopback, after a relay's hard exit, the first terminal RTC failure
arrived at 16.034 s and the viewer presented the direct frame 134 ms later.
Preparing an already confirmed sibling path while the parent was offline
recovered a Browser leaf in 7.284 s against 16.127 s by default, one sample
each, with spare forwarding capacity; the incumbent stayed selected until the
candidate presented.

With signaling alive and one screen's RTP/RTX or all A–C UDP dropped
(`9a55f859`, one run each), the room selected direct B–C after about 6.6–6.9 s
and C presented within 70 ms. The 6.009 s between `decoded` and `switch_ready`
matches three passing two-second quality windows; opening the alternate during
the fault prevents attribution to stall detection alone.
[Viewer readiness](../../src/client/channel/media.ts) · [Quality windows](../../src/client/media/candidate-quality-probe.ts)

### File forwarding during a room call

With a relay offering one file slot, the relay refused a second recipient's
file branch; over the next 725 ms that recipient received no file bytes while
its voice stream kept delivering. Raising the file limit to two resumed the
download, which verified all 12,582,929 bytes by SHA-256 (`5493e339`). On a
shared UDP path shaped to 4 Mbit/s, a 2 MiB transfer verified in 4.86 s and the
receiver decoded all ten synthetic Opus markers; the first marker interval
exceeded its spacing by 62–71 ms and the cause and audibility stay open. The
pinned str0m interface exposes no DataChannel priority setting.

### Idle physical connection cost

On one Windows host, two Chromium 156 instances using the production transport
adapter reached 64 idle pairs per endpoint, exchanging 7.825 KiB/s of UDP
payload each; growing from two to 64 pairs added about 26 MiB to each working
set. Two debug Native drivers at 64 pairs each used about 6% of one logical CPU
and about 15,100 UDP payload bytes/s. These used local signaling, no business
payload and same-host ICE; mobile cost and public NAT success need those
networks.

In a separate four-endpoint ring, one extra confirmed idle pair exchanged
50 UDP packets and 3,924 payload bytes in 30 seconds with Chrome 156, and
24 packets and 2,136 bytes with Native. Counts include both directions.
Removing that pair reduced process-tree private commit by 676 KiB and 152 KiB
respectively; working-set drift prevents treating either as a fixed per-pair
memory cost. These small-room controls support retaining established pairs,
without setting an automatic growth or pressure threshold.

The packaged `49e59f2e2` mixed App/Browser pool grew from two endpoints and one
pair to four endpoints and six pairs without media grants. In matched roughly
30-second idle windows, the Native App used 0.172 and 0.422 CPU seconds,
with working sets around 46.8 and 48.1 MiB. Native UDP endpoints changed from
two to six, then four after one participant left. The six-pair sample counted
990 bytes of RTC payload separately from 117 STUN requests and their responses.
Browser process-tree memory includes loading Piik and shared pages, so it is
not a per-pair memory measurement. Normal exit released the owned resources.
This is a small local retained-pool observation, not a permanent node limit,
long-run memory bound or WAN result.

An owned sequential-NAT control at `dc57b4867` added a Native pair while the
same runtime kept sending an existing Opus flow. Enhanced preparation completed
in about 61 ms and both endpoints confirmed the pair after 1.266 s. Over ten
seconds, the new path used 150 UDP datagrams (14,181 payload bytes) and 16
Native signaling commands (5,126 bytes, excluding the site envelope). Each
endpoint held at most 13 additional UDP sockets; three remained at the window's
end and all were released on shutdown. Both stay and add controls received 500
consecutive RTP packets; arrival-spacing p95 was 20.780 and 20.803 ms. This
measures one sequential-mapping handshake and packet delivery, not decoded
playback, random-mapping Pool/Search or full-graph steady-state cost.

### Physical confirmation notifications

In a separate Core notification control with 32 Full sessions in a roomless
lobby, confirming the ring's 32 pairs previously emitted 1,024 unchanged
snapshots totalling 9,720,832 UTF-8 bytes. Reporting only actual peer-plan
changes reduced that step to zero snapshots. Real SQLite room writers still
received their inputs and advanced media plans. Their later room outputs can
still notify an unchanged outside receiver. That broader notification remains:
room output can also prune other rooms' delivery plans or remove a reader's
access. Tracking all affected projections would add ownership and copying cost
that the measured duplicate has not justified.
This measured encoded control messages with simulated pair confirmations,
not network throughput or device-side handshake cost.

### First frame on a cold and reused connection

At `f28d8205`, a confirmed idle pair cut first picture from 1,235 to 1,048 ms
through a Browser relay in kernel NAT, and from 279 to 199 ms through a Server
Native relay. Each topology ran once; standby budgets and field hit rates need
more evidence.

### Playable Route Improvement

An independently supplied parent can improve playback. On 2026-12-08 two
ordinary beta.123 Apps (`19bf1b5d6`) received independent supplies from S
through linked Browser demand. A served V1 and V2; B held confirmed standby
pairs. A's two external outputs shared a 916-kbit/s queue, sufficient for one
measured copy but not both. Actual limitation reports opened B's candidate;
receiver proof selected it at +25.32 s, then A's old V2 copy retired. The
selected video elements had a 14.3 ms handoff gap.

In the matched post-selection interval, V2 presented all 331 frames at
640×360, versus 38 of 330 when staying on A. V1 presented 269 of 327 full-size
frames, versus none of 330. Both retained about 24 fps. The comparison stops
at +39 s, before the stay arm opened its own competing candidate. During
overlap, V2's old route accrued another 199 ms of RTC freeze; that arm had
already suffered freezes and greater queue backlog before comparison, so
the extra freeze cannot be attributed to the candidate. No matched-content
fidelity or end-to-end latency was measured. The Apps forwarded VP8 rather
than encoding it: their output metrics and real limitation transitions do
not verify worker CPU attribution or expose numeric encoder grants.

Replaying the current receiver proof against the historical `0babfe65`
controls approved the continuing edge-limit case and rejected all ten
observations under a common Viewer downlink limit. It also approved the
natural-recovery case: staying recovered full-size pictures at the first
2.26 s sample, ahead of the trial at 14.53 s. Those controls used an
experimental single-copy trigger, not the current two-copy limitation rule,
and lack the second flow's clearance time. They do not establish a current
production miscommit. Requiring strictly greater candidate dimensions would
also approve the slower recovery, so it does not resolve that question.

A second ordinary-App pair removed the same egress restriction as soon as
the room writer received the second real limited report. B's candidate decoded
after 120 ms, but V2 regained full-size pictures on A at +2.38 s. A reported
clear at +4.002 s; the room withdrew B in the next millisecond, before readiness
or selection. Both original flows stayed selected through the 28-second
recovery interval without new RTC freezes, as did the stay arm. The arms
reached the trigger after different shaped durations, so their recovery times
do not measure a benefit from opening the candidate. This verifies the existing
withdrawal in that condition without adding a receiver gate.

The beta.127 recovery control instead waited for the candidate's first actual
presentation, while it remained unselected and unproved. The same restriction
ended at +14.566 s in automatic and +14.565 s in stay. V2 recovered full-size
pictures on A after 3.098 s; A reported clear at +4.881 s and B withdrew two
milliseconds later, before readiness or selection. Both original routes stayed
selected. Automatic recorded no new RTC freezes; stay recorded one roughly
298 ms freeze per viewer much later, outside the candidate overlap. Although
unshaped delivery and restriction duration matched, the shaped queue and
receiver histories differed. The pair verifies the existing withdrawal after
candidate presentation, not a causal recovery or freeze advantage, and gives
no reason to add another gate.

With a shared source uplink, both Browser and Native alternates have presented
without obtaining continuous non-regression proof. Changing the share's direct
limit manually released a copy and repaired playback through Native in about
half a second. In a separate `02fa7b4c` pair, releasing about two seconds after
first candidate presentation instead of ten raised the relay's input rate
while viewer playback fell from 9.75 to 7.50 fps. Alignment by bottleneck onset
gave the same direction. Both original candidates remained unproved, and the
manual limit change recovered through a different flow. Encoder scheduling has
since changed.

The Linux kernel control isolates the source WAN at 2.1 Mbit/s with 720p24
moving content and a 1.25 Mbit/s encoding target. Local encoder packets stay
on loopback. The earlier Windows Chromium throttle also queued local encoder
traffic. At `3fad9a921`, the stable Native tree presented 23.12/23.00 fps at
640 × 360 over shaped seconds 5–30, versus 8.80/8.96 fps and occasional smaller
frames over direct paths. Unshaped baselines already differed at 15.65/15.65
and 23.88/9.98 fps respectively. The stable tree comparison measures an end
state and leaves the effect of copy removal and the timing of retirement open.

The original automatic Linux handoff selected the proved relay at +13.27 s
with a 151 ms gap. Both viewers later froze for 1.109 s while Native input
continued and both outputs stalled. High-layer RTP advanced to a new timestamp
with consecutive sequence numbers and without an end marker. Native assembly
used to wait for its one-second expiry. It now retires the unrepairable prefix
immediately and uses existing
independent-frame recovery. A sequence hole still allows a late marker. The
captured boundary and reordering control verified the correction.

With Native rebuilt at `d9a5c8b77` and frozen beta.120 Browser/WASM inputs, the
60-second WAN fixture admitted comparison at +6.864 s and selected the proved
relay at +15.347 s with a 217 ms gap. Both viewers presented about 10 fps over
the remaining 44.65 s, each with a maximum gap of 200 ms. The earlier shared
stall did not recur. In the final steady interval, Native served V at
1,300 kbit/s and source→V dropped to residual traffic. Source→Native adapted
from 824 kbit/s before comparison to 1,640 kbit/s, and the bandwidth-limited high
layer was supplied at about 10 fps. Both viewers presented 480 × 270. The
result demonstrates a proved handoff and retirement of one source copy in
that fixture. It establishes neither a fixed bandwidth saving nor delivery at
the requested 24 fps.

On 2026-12-08 the 90-second Linux pair used `56d1d4e6d` Native/Server and
identical frozen Browser/WASM inputs, with congestion relief disabled in the
control. The first candidate presented at +8.348 s. The source's limited
state cleared, the candidate withdrew at +22.922 s, and V kept its incumbent.
Later trials followed new limited episodes. Selected playback during the
matched first-trial window was:

| Viewer | Presented fps, trial / control | Max frame gap (ms), trial / control | RTC freezes (count / total duration), trial / control |
|---|---:|---:|---:|
| V | 9.47 / 9.47 | 284.5 / 216 | 0 / 0 |
| R | 7.89 / 7.41 | 1,519.7 / 1,189 | 1 in 1.531 s / 2 in 1.687 s |

V presented 138 frames at 480 × 270 per arm. R's measures moved in different
directions and the arms already differed before the trial. The result supports
keeping current receiver proof. This single pair provides no basis for early
release, threshold changes, or a general claim of harmless overlap. Both Linux
reruns used frozen Browser/WASM inputs outside packaged-candidate acceptance.

### Direct shortcut with a cross-room relay

A four-Browser control on the `dc57b4867` routing implementation kept A's own
screen playing at B while A relayed D's separate room screen to C. D and C
already had a confirmed physical connection. Raising D's direct limit from
one to two invoked the ordinary planner, candidate playback and switch proof;
neither readiness nor failure was injected. Each condition ran once with the
relay retained and once with the shortcut, using the same synthetic content.

After A's old output retired, both shortcut runs presented 120 frames at C in
twelve seconds, against 86 and 87 through the retained relay. Each comparison
matched 60 distinct content frames; the text-region PSNR gain was about 18.2 dB.
C received 640×360 directly instead of the relay's 480×270 or 320×180. B kept
its original flow and about 120 frames in both arms. These results held whether
all of A's outgoing connections shared the 260-kbit/s queue or only A→B used it.
The shortcut removed one re-encoding generation and changed the network path;
the experiment does not separate their contributions. Later controls found
missing congestion feedback on the reused Browser relay connection. These
affected runs are not a calibration of healthy relay cost or Auto capacity.
B recovered without a switch too, so they supply no rule for rejecting C to
protect B.

The switches committed after 6.222 and 6.301 seconds. C had decoded the new
input after 211 and 289 ms, then waited another 6.006 and 6.007 seconds for the
existing three quality windows; the new selected state arrived 5 ms after each
readiness report. Ordinary first playback in the four arms took 1.58–2.65 s and
does not use that comparison gate. Decoded frames and dimensions come from
the real receiving RTP tracks; the player separately proves a composed frame.

An offline comparison retained the three-window rule. A single window accepts
a half-rate low-frame-rate candidate within its one-frame boundary allowance.
Even an early window with no deficit accepts an existing regression that is
equal for two windows and falls behind in the third. A warm receiver could
qualify about four seconds earlier in one recorded control, but that does not
establish readiness for its whole branch or the effect of releasing the old
path earlier. These results justify retaining the current protection, not a
claim that its duration is optimal.

After the media-retirement and padding-queue repairs, a control on `80d9787e`
freed a publisher slot by an ordinary viewer unsubscribe. The planner moved
another leaf from relay to source without stopping the publisher. Both stay
and switch presented 120 frames at 640×360 over the following twelve seconds,
with no new freezes at that viewer or the two observed incumbents. The switch
had a 167 ms handoff gap. This confirms the automatic shortcut and continued
delivery in that control, not a repeatable picture-quality advantage or a
general continuous route optimizer.

### Native source replacement

Native retains a compatible external-video sender and its RTP clock when the
same publication changes source. Readiness follows driver staging; commit
installs the prepared audio/video batch before reconciling outputs. Each new
input owns its readers, feedback and failure identity. Incompatible formats
follow ordinary sender retirement and negotiation.

In the production Windows control, Chrome 156.0.8078.80 presented generated
640×360/24 H264 red then blue 48.4 ms apart. The directed flow, PeerConnection,
MID, SSRC and track stayed unchanged, without a Viewer SDP exchange. The 135
admitted Viewer access units kept contiguous RTP sequence numbers and increasing
timestamps; the first new timestamp matched the first displayed blue frame.
Both source generations were staged before their commit acknowledgments.
Pause held the displayed-frame count and resume advanced it. The browser run
exercised successor keyframe requests but emitted no Viewer PLI; the focused
receiver control covers RTCP delivery to the successor, incompatible rebuild,
and stale versus current output failures.

This establishes same-endpoint source replacement, not a relay-parent move or
difficult-network continuity. The earlier retirement comparison stopped
delivering after receiving the successor, but lacked commit and termination
records, so it does not establish the cause of that stall. Browser's existing
sender replacement follows the same negotiated-envelope boundary.
[WebRTC replaceTrack](https://www.w3.org/TR/webrtc/#dom-rtcrtpsender-replacetrack)

### Congestion feedback after media retirement

Chrome 156.0.8078.80 reproduced the failure with two ordinary PeerConnections,
without Piik, relaying or a traffic shaper. After removing VP8 and negotiating,
the old media section retained its SSRCs while the receiver became inactive.
New H264 RTP continued to arrive with transport sequence numbers, and RR/XR
continued, but TWCC stopped. Stopping only the old transceiver and completing
negotiation restored TWCC after 244 ms and the estimate rose from 98.7 kbit/s
to 5.48 Mbit/s. The new media/RTX SSRCs, track, selected ICE path, DTLS and
data channel did not change.

The Browser correction gives each output its own send-only section and stops
it when that binding ends. Production Chrome-to-Chrome and Chrome-to-Native
controls retained simultaneous reverse media and SCTP, retired a separate
sibling stream and decoded the new H264 picture at 640×360 with matching TWCC.
A normal same-publication switch continued presenting its new input after the
old relay output retired. Native-to-Chrome already removed the old SSRCs and
reused its media section without losing feedback; its retirement was unchanged.
These controls do not identify the separate field report of Native 16-kbit/s
allocation or establish every browser engine's behavior.

### Native Desired Capacity

At `dc15472f`, measured original video and both audio flows contributed to
Native desired demand. In the `2e051685` SDK netem control (20 ms each way,
100 kB queue), raising desired demand from 2 to 5 Mbps triggered SDK probing;
the SDK estimate admitted a negotiated 3 Mbps optional flow on a 6 Mbps link
and withheld it on a 3 Mbps link.
[str0m probe controller](https://github.com/TNTcraftHIM/str0m/blob/2d0d6eaaf4d19d7530588f695cd631eedf42acf5/src/bwe/probe/control.rs)
On Windows, the Driver at `ebe92f57` kept selected outputs decoding at injected
100 kbps feedback and admitted optional video and audio together at 180 kbps;
these measure admission and decoded delivery under injected feedback.

With the `fb1029f7` Native runtime and pinned SDK, a separate control sent two
real packet streams over one shaped uplink. The nominal 3/6-Mbit/s arms
calibrated at 2.889/5.781 Mbit/s UDP payload; each existing copy cost about
1.255 Mbit/s. Raising only one active pair's desired rate by one measured copy
was followed by actual Exponential probe clusters at 4.637/4.711 Mbit/s.
No Allocation-kind event was logged, and those targets exceeded the requested
2.556/2.609 Mbit/s: this did not prove an exact probe at the requested rate.

After probing, that pair's estimate minus its own actual rate left less than
one copy in all eleven aligned low-cap windows and more than one in all twelve
high-cap windows. Taking the highest pair estimate and subtracting total
endpoint traffic rejected both arms, including the calibrated higher-capacity
case. Those windows belong to one run per arm, not independent trials. Both
receivers continued receiving RTP markers; sub-second continuity, decoding and
an actual third delivery were not established. The result supports using the
active-path observation and correcting overly conservative aggregate arithmetic,
without treating either expression as an exact device ceiling.

A later control actually added the third receiver. Its 5.781-Mbit/s arm
sustained three copies at about 1.240 Mbit/s and 25 RTP markers per second
each, although all six pre-join samples put the reference pair's spare rate
below the 1.255-Mbit/s copy cost. The 2.889-Mbit/s arm also predicted no room;
forcing that third copy reduced two receivers' cadence. Each arm is one run,
and packet delivery does not establish decoded picture quality. The admission
estimate can be conservative even with genuine feedback; no empirical
tolerance or second estimator was introduced from this control.

The integrated Native admission path was also exercised through a real room
writer, Native Session and RTC endpoints. A constrained uplink calibrated at
2.889 Mbit/s carried two generated streams, refused the third without sending
it RTP, then served its unchanged watch after one incumbent unsubscribed.
The remaining viewer continued receiving. A separate unconstrained control
admitted the third while both incumbents advanced. These verify admission and
recovery with actual RTP, not decoded picture quality.

At `9e359a52`, coarse Windows system ticks delayed RTC pump deadlines and
suppressed bandwidth estimation; a machine with about 1 ms timer resolution
admitted optional media. One high-resolution timer and stopping event per pump
cut worker CPU from 187.5 to 62.5 ms over ten seconds against 1 ms sleep slices.
[Windows timer](https://learn.microsoft.com/en-us/windows/win32/api/synchapi/nf-synchapi-createwaitabletimerexw) · [Wait API](https://learn.microsoft.com/en-us/windows/win32/api/synchapi/nf-synchapi-waitformultipleobjects)

### Duplicate NACK Feedback

A Windows UDP comparison uses Piik's `Transport.write_au`, real
SDP/DTLS/SRTP/RTCP and received RTP events, through a proxy adding 25 ms each
way, holding reverse feedback for 350 ms and delaying repairs by 120 ms. For one
lost video packet, official str0m `8e0067cc` emits five repairs within its
measured 53 ms round trip; the
[patched dependency](../../crates/native/README.md#rtc-dependency)
emits one and recovers. When the first repair is also lost, it retries after
68 ms and recovers. The SDK reset regression also clears resend history when
transmit buffers or the SSRC reset, and Piik's immediate-retirement check keeps
another sender on the same transport. The adapter holds no
packet-deduplication state. This exercises encrypted transport repair, not
decoded picture quality or public-network success.
