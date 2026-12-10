# Browser And Native NAT Traversal

This document owns evidence and its limits. Current 3.0 behavior belongs to the
[network model](./channel-network-design.md#reachability-and-repair), execution
methods to the [laboratory](./network-lab.md), and dependency pins to
[Native provenance](../../crates/native/README.md#rtc-dependency).
An isolated candidate is not a delivered product feature. Earlier 3.0 trials
are in the [record at c4e55b99](https://github.com/TNTcraftHIM/Piik/blob/c4e55b99b1eda5302d488ce21949f552a5f5003d/docs/research/nat-traversal.md),
and the 2.x measurements in the [historical record](#historical-2x-evidence).

## Confirmed Boundaries

- STUN exposes a socket's mapped address to ICE. It carries no media; its operator
  sees source address/port, request timing and protocol metadata.
- Reachable STUN destinations, accepted candidate syntax, authenticated checks,
  nomination and decoded media are different observations. None substitutes for
  the next. Browser gathering can deduplicate equal mappings or finish after a
  useful candidate has already arrived.
- Mapping samples do not establish filtering behavior or a persistent NAT type.
  Source ports, destination IPs, interfaces and network changes affect the result.
- Ordinary Browser WebRTC owns its sockets. A page cannot open an arbitrary UDP
  pool or replace ICE with a Native QUIC/WireGuard hole-punching socket.
- Direct reachability, relay coverage, setup latency and recovery are separate
  outcomes. Controlled success counts are not public-network success rates.

### ICE Recovery Boundaries

The [network model](./channel-network-design.md#reachability-and-repair) divides
ownership between Piik and the RTC framework. Stale signaling must not mutate
a replacement, and a failure already handled by the current operation must not
create a second restart. Increasing retry counts does not repair those
ownership defects. The 2.x
[recovery findings](https://github.com/TNTcraftHIM/Piik/blob/81b4f27eff2a1de1dfe6131c06b525b7ba3508a8/docs/research/nat-traversal.md#ordinary-ice-and-media-recovery)
stay in that record. Names of libraries or packaged classes do not prove
active relay use.

A controlled Native resume changed the STUN mapping on a retained shared UDP
socket and emitted the new candidate while keeping its ICE generation and
data channel. A silent first configured server still allowed the next server's
observation. This establishes the resume path's candidate ownership, not
public-network path replacement or recovery after a switch with signaling alive.

## Rust Integration

The [network model](./channel-network-design.md#reachability-and-repair) defines
Native UDP preparation, its socket and request budgets, and ordinary ICE
fallback. The [ICE triggered-check principle](https://www.rfc-editor.org/rfc/rfc8445.html#section-7.3.1.4)
lets an authenticated incoming request trigger the local check while its owner
continues answering; initial and triggered requests share the finite request
budget.

Current preparation uses the pure [allocator model](../../crates/nat/src/mapping.rs),
[peer plan](../../crates/nat/src/plan.rs) and [search order](../../crates/nat/src/search.rs).
Native owns the sockets, authenticated checks, pacing and RTC handoff. Naming
ports predicts where to try; it proves neither filtering nor reachability.
Unknown observations and failed predictions retain ordinary fallback. This keeps
mapping and filtering separate, as defined by [RFC 4787](https://www.rfc-editor.org/rfc/rfc4787.html#section-4.1)
and [RFC 5780](https://www.rfc-editor.org/rfc/rfc5780.html#section-4.3).

Named/Irregular observations do not by themselves exclude a direct path. A
controlled model using the existing allocator and planner found reciprocal
retained-socket tuples with address-dependent mapping and endpoint-independent
filtering, for both Named/Irregular and Irregular/Irregular. Address-dependent
or address-and-port-dependent filtering on the same observer bindings blocked
those checks. This establishes a possible path, not a field success rate or
the filtering policy of a reported network. The
[frp selector](https://github.com/fatedier/frp/blob/9a4fc85101251ca7795e28a95b50f3fc4919b50f/pkg/nathole/analysis.go#L209-L216)
also tries a one-predictable-side strategy; its scanning and priming assumptions
require a separate matched comparison before adoption. Piik reuses its measured
endpoint checks without claiming that port prediction proves reachability.

The named-port implementation was exercised in the owned Linux kernel lab with
increasing and decreasing mappings. Both controls associated the prepared pair
with the selected Native media route, actual Browser H264 decoding and Opus
progress. After an approximately 50-second UDP interruption, the two viewers
resumed in about 15.6 and 15.3 seconds. These are controlled mapping and recovery
results, not a public-network success rate. Only the participant's Named
classification was independently logged; the controls do not prove both sides
classified themselves as Named. A separate Browser-relay recovery run initially
failed its final leave-voice step without preserving the original error. A
targeted localhost control and one repeat of the kernel recovery scenario later
completed all three leaves, with matched request/reply IDs and converged room
membership. These passing checks do not identify the earlier error's cause.

An additional control on `ad9591a93` independently recorded Named on both
ends: increasing and decreasing endpoint-dependent IPv4 mappings, with
address-and-port-dependent filtering. A 352 ms delayed observation still
completed authenticated preparation, selected the prepared IPv4 route and
delivered decoded video and reverse RTCP. This establishes that bilateral
predictable mappings can work; it does not establish a field success rate.

Sharing one source allocator across three concurrent voice preparations
exposed interference. Two connected on the first attempt. The third peer's
predicted source port had been allocated to another peer, so its strict filter
could not form a mutually reachable tuple. It later connected after ordinary
route replacement; all three independent receivers decoded advancing Opus.
The third first-audio delay was about 68 seconds, including intervening route
attempts, not one preparation timeout. Coordinate the local prediction and
allocation phase before increasing probe counts; ordinary ICE and selected
media paths have separate lifetimes.
After the delivery-spare retention correction, one three-reader run completed
only one pair; the other two kept their spares until actual failure and named
the same source port. That separates premature route withdrawal from remaining
prediction failure. Different endpoint identities changed the initiator roles
between these runs, so their ratios are not a controlled comparison of success
probability.

With eight fixed test endpoint identities and roles, the uncoordinated control
completed no audible path among three readers within 90 seconds; a short local
mapping coordinator completed all three. The Native WAN legs connected in
1.46–3.06 seconds. Later audio startup included the fixture's discovery among
independent Browser users, without AppLink, and is not an App startup measure.
The original coordinator counted permit waiting against its phase deadline and
is not a production candidate.

The Native adapter exchanges `Begin` after each endpoint obtains its local
turn, in endpoint-ID order, and starts active observation timing after both
turns are held. Its matched kernel control completed all three IPv4 Native
paths and delivered decoded Opus, while the real Server protocol controls
verified authorized relay and Browser boundaries. A Native owner control also
verified that refusing a Named pool's capacity wait releases its turn for a
non-pool sibling, while ordinary UDP remains usable. These controls
do not establish Internet success probability or remove interference from
other processes and ordinary ICE mappings.

Earlier preparation controls below established these
separate improvements; they are not measurements of the current named-port plan:

- A one-second signaling skew plus a lost first triggered request completed
  within the five-second preparation lifetime.
- Four intervening allocations defeated the single predicted target; the bounded
  alternative connected and carried advancing picture and sound with fewer
  requests. This covers one stable/sequential allocation-drift model.
- TCP-header controls isolated approximately 0.94 seconds of additional
  Ping/ACK skew. Disabling Nagle through existing Native/App/Domain socket APIs
  removed that component without removing the injected network delay.
- With three delayed STUN destinations, issuing the observations concurrently
  reduced survey and signaling time while preserving their original send order.
- Under sequential mapping with address-and-port-dependent filtering (APDF),
  retaining the existing RTC connected sooner than replacing it. Both paths
  carried decoded video, audio and a verified file.
- Two Native RTCs initially using coturn moved decoded video to the authenticated
  prepared tuple while keeping their credentials, DTLS and DataChannel. Withholding
  the prepared socket kept traffic on TURN.

The adapter also translates the selected ICE implementation's terminal boundary.
The `is` crate at the [current str0m pin](https://github.com/TNTcraftHIM/str0m/tree/e8d043a02f0ab4363cb3d10aebce34e227f95b44/crates/is/src)
emits `Disconnected` when no nominated or viable candidate remains, with no later
`Failed` event; its default unanswered-check budget is about 21.5 seconds.
Native lets the SDK's send-consent gate determine when an established path
retires. Browser disconnection retains Browser semantics, and short
interruptions remain SDK-owned.

### Allocator Prediction Controls

In the predecessor stable/sequential implementation, the stable side searched
`last + 4*step` and then `last + 8*step` from its retained survey socket. Linux namespace
controls varied where unrelated allocations fell relative to the peer's
allocations; bidirectional UDP reached different targets accordingly.

| Allocation sequence | Existing search | Candidate search |
| --- | --- | --- |
| Four foreign allocations before each side's eight mappings | Target `+4` missed | Target `+8` reached both peers |
| Four foreign allocations between each side's fourth and fifth mappings | Target `+4` reached both peers | Target `+8` missed |
| Stable/sequential, twelve foreign allocations before the sequential side | Eight sockets and two targets missed | One socket and 64 targets reached both peers |

Searching 64 targets from a retained socket created 64 peer-directed tracking
entries.

A same-socket STUN census across three IPs and two ports distinguished port
preservation, address-dependent mapping and sequential per-flow mapping in
programmed routers. The next two peer mappings fell outside the observed port
range. Prediction accuracy requires held-out peer mappings, including missing
observations. Filtering requires its own measurement. [RFC 4787](https://www.rfc-editor.org/rfc/rfc4787.html#section-4.1)

With a stable peer and a sequential or four-counter tuple-hashed allocator,
ten targets chosen before contacting the peer carried bidirectional synthetic
UDP within a 64-datagram budget. Sending only to the advertised port failed in
both controls. These experiments ended at UDP delivery.

#### Authenticated Window Comparison

A four-run Linux kernel-NAT control compared the current search with a window
observed around pool creation. Both used the same allocation/filter rules,
search seed and five-second preparation lifetime, including observation time
and requests. Each condition ran once. Both peers authenticated, transferred
the winning sockets to their original ICE connection and received a DataChannel
marker on the prepared tuple.

| Allocator | Both peers authenticated: current → window | Both markers observed: current → window |
| --- | --- | --- |
| One counter across destinations | 1.077 → 0.549 s | 1.503 → 1.001 s |
| A counter per destination | 1.074 → 1.074 s | 1.503 → 3.507 s |

With one counter, peer requests fell from 775 to 269 and observer requests rose
from 12 to 14. The per-destination window run waited for a DTLS ClientHello
retransmission: its first ServerHello arrived 1.954 seconds later than the
control's. DTLS roles also differed. Marker delivery was sampled on the existing
500 ms statistics callback. This comparison demonstrates a shared-counter
benefit; it does not establish a general latency improvement or field success
rate. That comparison did not change the then-current production search order.

### Changed Mapping During Preparation

In an owned Linux kernel-NAT control, a peer's mapping changed while pool work
waited for admission. The original observed address failed in both trials;
authenticated return-path checking reached the new address in both trials,
and both unchanged-address controls still passed. A wrong key received no reply.
An authenticated but unanswered challenge on one socket did not prevent another
socket from winning. A follow-up transferred generated data in both directions
over DTLS/SCTP on the original RTC identities and adopted sockets. These controls
demonstrate changed-address recovery for the pool role in that fixture.

Local Windows UDP controls for retained single-target checks, Meet, directed
multi-target checks and Search after Ready timed out before the change and
completed on both peers with the change. After handoff, both peers exchanged
UDP markers on the same sockets. These local controls do not measure Internet
success rates.

Recovery requires an authenticated request to reach a preparation socket.
The [network model](./channel-network-design.md#reachability-and-repair) owns
the authentication and adoption rules.

### Native NAT64 Assessment

Native adds IPv6 aliases for numeric IPv4 UDP candidates through the SDK's public
API. One connection-scoped lookup of `ipv4only.arpa` discovers prefixes under
[RFC 7050](https://www.rfc-editor.org/rfc/rfc7050.html#section-3); synthesis follows
the six [RFC 6052 layouts](https://www.rfc-editor.org/rfc/rfc6052.html#section-2.2).
Distinct prefixes retain resolver order; an IPv4 endpoint may need a different
translator from another endpoint. Synthesized endpoints are deduplicated. The
SDK owns ICE checklist pruning and check pacing; those do not bound its retained
remote-candidate records, which live until ICE restart or engine retirement.
Initial ICE starts discovery once it has both a non-loopback IPv6 base and an
IPv4 peer candidate. Desktop interface refresh watches both bound address
families until ICE nomination, and can supply the first usable IPv6 base after
gathering starts. Newly available IPv4 bases also reach the shared gateway
publisher. First ICE nomination or pair retirement releases bootstrap work.
Failed discovery or exhausted aliases preserve ordinary candidates. There is no
persistent prefix cache or SDK fork. Well-known prefix synthesis is limited to
global IPv4; network-specific prefixes retain private-address support.

An isolated network-specific `/64` control delayed DNS64 and used real NAT64
translation. Ordinary ICE nominated the path; room/file/input DataChannels opened,
and picture and sound advanced through an IPv6-only Native relay. Other prefix
lengths have RFC-vector coverage. Physical networks, multiple translators and
interface changes remain outside this evidence; [status](../status.md) owns the
delivered-package snapshot.

### Random-Mapping Collision Control

Native stable/irregular preparation constructs two intersecting sets:
independent hard-side mappings toward one stable peer tuple, and distinct ports
searched from that peer's retained socket. Repeating a single prediction does
not construct this search space. Both-irregular observations retain ordinary
ICE, since neither side then offers a fixed tuple for the other to search.

For `M` independent uniform mapping draws and `N` distinct targets in an effective
port pool `R`, the idealized hit probability is
`1 - (1 - N/R)^M ≈ 1 - exp(-M*N/R)`. If both sets are sampled without replacement,
the exact hit probability is `1 - ∏(1 - N/(R-i))` for `i=0..M-1`.
With `M=N=256` and `R=65535`, the exponential approximation
is about 63.2%, not near certainty. Piik's target range 1024–65535 has 64,512 ports;
real NAT allocation, occupied mappings, filtering and packet timing need not be
independent or uniform. Request/reply counts are not distinct-target counts.
The [original traversal analysis](https://tailscale.com/blog/how-nat-traversal-works)
distinguishes this one-hard-peer model from two independently random mappings.

In calibrated Linux kernel NAT with 256 hard-side sockets and 256 pre-frozen
targets, five ordinary controls opened no DataChannel within 30 seconds, while
two of five matching experiments authenticated a natural match and one carried
decoded video and audio through the original winner. The production generator
then opened DataChannels in two of three trials. Resource controls released the
255 losing sockets, retained the winner and released all owned sockets on pair
withdrawal. These establish mechanism and ownership, not a population success
rate.

With 256 pool sockets, a 2 ms search schedule and a five-second lifetime, increasing
the search from 512 to 1,024 targets raised the number of mappings reached by
mutual checks from 55 to 63 across 64 matched seeded SNAT/APDF mappings. No-hit
traffic rose from 80 to 120 KiB per pair. A separate Rust preparation reached a
mapping at target 586 and opened a DataChannel. Matched media controls carried
video and audio under both budgets.

Initial pool priming uses a 5 ms gap after each completed send, following the
mapping-creation baseline discussed in [RFC 8445 Appendix B.1](https://www.rfc-editor.org/rfc/rfc8445.html#appendix-B.1).
The existing native deadline timer prevents delayed work from becoming a burst.
This choice is scoped to priming; it does not establish aggregate ICE pacing.
The active search gets five seconds from peer readiness. External mapping yield
still needs field evidence.

A three-request kernel NAT control compared this per-task priming with a shared
5 ms first-mapping pacer. Both completed the two retained pairs at both ends;
one request was deliberately cancelled. Both issued 768 first mappings and
peaked at 516 socket descriptors and 840 UDP conntrack entries. Sharing the
pacer removed sub-5 ms aggregate gaps but increased the initial pool's
activation-to-authentication time from 4.14 to 5.49 seconds and the queued
pool's from 1.68 to 2.28 seconds. This single corrected comparison establishes
neither a completion advantage nor lower resource use, so it does not replace
the per-task policy. That comparison did not measure concurrent media.

A later control kept all three requests, first with an irregular source and
three stable readers, then with a stable source and three irregular readers.
All six pairs completed both authenticated checks and delivered decoded Opus.
The irregular source created 777 new destination tuples using 769 external
ports; in the reverse direction each irregular reader created 259 tuples and
used 259 ports. Traffic on existing tuples was counted separately. The source's
sampled socket peak was 530 in the first direction. An existing Opus stream
crossing the same source router had no missing RTP sequence numbers during
either authentication window; its maximum packet gap rose from about 22 ms to
28 and 32 ms respectively. These two short, unshaped kernel runs establish
concurrent completion and measured traffic, not a general socket allowance,
field success rate or absence of delay under constrained bandwidth.

A separate late-mapping control compared the existing Named-plus-fallback
order with one repeated target replaced. In both arms the first Named packet
preceded the Pool mapping by over 300 ms. The Pool's first request then caused
an authenticated triggered check, and both endpoints completed before the
scheduled revisit. Deduplication showed no useful gain in this loss-free
control, so the search order stays unchanged. The result does not cover loss
of that initial Pool request or measure field success rates.

At `7fcb906fc`, a Linux ABBA resource control compared 512 and 768 Pool
sockets across three pairs in one process, with a soft descriptor limit of
1,024. The third pool waited 1.597–1.614 seconds at 512 and 24–35 milliseconds
at 768; sampled process descriptor peaks were 526 and 782. All twelve prepared
pairs and four concurrent ordinary RTC controls delivered data in both
directions. The search used known mapped targets to isolate resource contention.
This establishes the cost of the extra pool, not a general safe allowance,
random-search success rate or absence of a latency effect on ordinary traffic.

A 2026-12-08 Linux control at `0419aba73` compared returning a Pool bind error
with continuing on its successfully bound subset. With a 1,024-descriptor soft
limit, 267 existing descriptors and 629 externally held files, the next bind
failed with `EMFILE` after 128 sockets. Releasing the failed group let ordinary
RTC deliver both ways in both constrained cases; retaining the subset left no
UDP socket for either ordinary connection. After external pressure ended, the
subset recovered a prepared connection whose peer searched known live mappings.
Its no-hit Search expired after 5.001 seconds and withdrew the Pool. All six
arms returned to their initial descriptors and restored the preparation permits.
Keep whole-attempt failure on resource exhaustion. This control does not choose
a general socket allowance or establish field success rates; its test-only
patch SHA-256 is `f58623b5969d76ea75db5838ec48bc55601970d767b73065fc3f7878caf5f7e7`.

The [Native pool](../../crates/native/src/peer/preparation.rs) keeps
its sockets until both peers confirm their checks or preparation ends.
In a controlled Native run, the pool authenticated on one socket and the peer's
own check reached another. Keeping both sockets allowed the original RTCs to
exchange data over DTLS. Closing the other candidates after local success left
the peer waiting for a response until its search expired.

The search divides ports 1,024–65,535 into 1,024 strata of 63 ports. It visits
strata in bit-reversed order with a random rotation and draws an independent,
uniform port within each stratum. Rejection sampling avoids modulo bias. This
combines early range coverage with independent offsets, following
[stratified sampling](https://artowen.su.domains/mc/Ch-var-basic.pdf). A single
rotation of bit-reversed ports instead leaves the first 1,024 targets in one
residue class modulo 32: fixed pools at strides 2, 4 and 8 are then missed for
half, three quarters and seven eighths of rotations. Contiguous-pool tests alone
do not reveal that blind spot.

The first 512 stratified targets leave at most 187 consecutive ports untested,
so they reach any fixed contiguous 256-port pool. For any fixed pool of 256
ports, the full-budget miss probability is at most `(62/63)^256`, about 1.664%,
under independent uniform draws. Uniform distinct targets miss about 1.650%.
These are static pool bounds, not unconditional dominance or field success rates.

Fixed 256-port loopback pools at strides 1, 2, 4 and 8 all completed mutual
authentication and exchanged SCTP on the retained socket. This control exercised
the search and handoff with a programmed allocator.

Default observations use three documented services on different destination
ports: [Cloudflare](https://developers.cloudflare.com/realtime/turn/faq/),
[Google](https://webrtc.org/getting-started/peer-connections) and
[Nextcloud](https://github.com/nextcloud/spreed/blob/main/docs/settings.md).
Different ports can expose counter differences hidden by a common destination
port. A local Windows sample received first-attempt IPv4 Binding replies from
all three defaults and sixteen ports on one observer address. The actual UDP
egress was unverified with a proxy and tunnel present. The sample establishes
STUN availability on that machine's active path during the measurement.

A search window bounded by two counter observations remains experimental.
The bounds imply containment only when the peer mappings use the same counter
and public exit. Even with containment, interleaved allocation can leave gaps:
in a 128-position window, eight mappings at even offsets 2 through 16 were all
missed by 64 bit-reversed probes starting at offset 1, while the current
sequential strategy's first target hit offset 4. The
[authenticated comparison](#authenticated-window-comparison) found a benefit
with one counter, without faster authentication under per-destination allocation.

Native-to-Browser controls distinguish allocator behavior, candidate admission
and media delivery.

| Controlled model | Result |
| --- | --- |
| Random destination-dependent mapping opposite a stable/APDF Browser | Ordinary ICE checked the observed addresses but failed with either one or eight Native sockets. Peer-facing mappings differed. |
| Sequential Native mapping opposite a stable Browser, both APDF | The predicted socket carried decoded H.264, advancing Opus and reverse RTCP in both media directions. Suppressing hypotheses left both controls disconnected. SDP roles differed across the reverse-direction comparison, which limits timing comparisons. |
| Address-dependent allocation | Three ports on one IP concealed the sequence. Three observer IPs exposed it and enabled bidirectional SCTP with either SDP offerer. Distinct hostnames alone do not guarantee distinct IPs. |
| Multiple Native IPv4 bases | A stable or silent first base left the second base eligible. Two qualifying bases yielded one batch from a single base. Only measured mappings entered the Native SDK as local candidates. |

Four more runs used the sequential Native / stable Browser model with APDF
on both sides. Delaying the third STUN reply by 5.6 seconds suppressed the
first batch under the five-second limits. Delaying the Browser's first remote
SDP by the same interval let all 16 candidates reach the Browser, which
discarded them at admission. Both baselines stayed disconnected during
observation. With the clock limits removed, each run admitted 16 current-generation
candidates and nominated a predicted tuple on the original pair. The Browser
decoded moving video and audio, and reverse RTCP crossed the selected tuple.

The separate eight-socket pool experiments remain research candidates.
Abrupt Browser closure in the media control did not establish retirement
within its ten-second observation window.

### Field Survey And Search Order

Three beta.120 reports also establish results for actual remote pairs:

| IPv4 mapping observations | Selected path | Delivery evidence |
| --- | --- | --- |
| Native publisher irregular, Native viewer stable | Enhanced preparation completed; the prepared IPv4 UDP path was selected | H264 and Opus sent on that pair with receiver feedback across two exports about seven minutes apart; viewer presentation was not exported |
| Unknown at both endpoints | Ordinary IPv6 UDP to a remote Firefox viewer | The selected screen flow presented 9,229 frames |
| One Native survey socket received different mapped IPv4 addresses; remote observation unknown | Enhanced preparation stopped; ordinary ICE never nominated a path in either attempt | No media on the failed pair |

These reports distinguish the remote media pair from same-device preview and
unused sibling connections. Access-network types and filtering were not
independently measured. They do not establish two-sided symmetric-mapping
success, a population success rate, or a matched comparison with beta.110.

A one-sided survey covered 13 home, campus and mobile access networks in
35 runs. The survey included STUN observers on different IPs and, in later
runs, sixteen ports on one observer IP. [Observer runbook](../operations/website.md#nat-survey-observer)

| What a network did | Networks |
| --- | --- |
| One mapping per socket whatever the destination, five of them keeping the local port | 8 |
| A counter for each destination, counting up by one | 2 (a campus, a carrier's hotspot) |
| One counter per public address for every destination, moving 300 to 550 ports a second | 1 (a hotspot with three addresses) |
| A few slow counters, or one block of some tens of ports, shared by all destinations | 3 |

Four of the thirteen left through more than one public address, chosen by
destination or by socket. One hotspot is counted in two rows: its two
addresses behaved differently.

On nine networks, a socket that sent only to the primary observer port received
no response from the alternate port. An isolated direct-link control matched a
valid alternate-port reply to its transaction. The field samples do not locate
where those replies were lost.

Where each destination has its counter, the observer's sixteen ports showed
what the public servers could not. Each even port and the odd one above it
shared a counter, 14 of 14 pairs on the two networks. Of the mappings made
toward one pair, 100 of 106 took the port after the last, across sockets and
over twenty seconds, with no other traffic on those counters; the rest were
jumps of a few ports or of one fixed size per network. On the campus a second
run half an hour later continued most counters where the first had left them.
Where a counter starts cannot be read from other destinations' counters: the
held-out replay reached 1 to 4 of about 65. Counters of popular destinations
move in bursts, since every subscriber's traffic to them shares one.

A simulation compared search orders using 256 pool sockets and 1,024 targets.
For pools with consecutive ports, a bit-reversed search reached the pool in a
median of 126 probes versus 166 for random targets. For a pool with stride four,
a fixed bit-reversed order hit in 25.5% of 4,000 trials. Drawing independently
within each stratum raised this to 98.9%. These results depend on the programmed
pool. The static bounds and production order are given [above](#random-mapping-collision-control).

**A pool between two observations.** Where one counter serves every
destination, an observation just before the pool is made and one just after
bound the pool's ports. With others taking 800 ports a second from the
counter, twice what the hotspot showed, a pool of eight sockets was reached
within 52 packets in 95 of 100 trials and within 123 in all; a pool of 64
within 28 in all.

A window-first search followed by a full-range search is an experimental
alternative when observations bracket peer allocations on the same counter
and public address. The [kernel control](#authenticated-window-comparison)
does not establish that condition on an unmeasured peer destination.
Prior work describes sequential prediction, random probes against a socket
pool and empirical carrier allocation patterns. [Sequential prediction draft](https://datatracker.ietf.org/doc/html/draft-takeda-symmetric-nat-traversal-00), [pool analysis](https://tailscale.com/blog/how-nat-traversal-works), [carrier NAT measurements](https://arxiv.org/abs/1605.05606)

On two multi-exit networks, Cloudflare and Google consistently observed
different public IPs. On another multi-exit campus network, both observed the
same IP in all four runs. The same-port defaults also produced apparently
sequential mappings on a campus where peer destinations used separate counters.
In this survey Cloudflare answered in 34 of 35 runs and Google in all 35.
The third current default, Nextcloud on UDP 443, was outside this field sample.

A seven-run subset provides [331 anonymous observations](https://github.com/TNTcraftHIM/Piik/blob/d1aab41fa165a20ab26f0ceb93f948fa9e04ca41/.agents/handoff/to-codex.md#2-the-field-rows-on-the-owners-word).
For each socket with answers from `stun.cloudflare.com:3478` and
`stun.l.google.com:19302`, compare the first answer from each other observer
host against those two address-and-port tuples. The first
network matches 8 of 8 comparisons across six sockets; the second matches 0 of
30 across seven. Five and fourteen comparisons respectively precede collection
of both default answers. These counts describe observed tuple coverage, not
prediction or peer connectivity. In the first run, both later answers from
another port on the same held-out host differ, so the host's first-answer rule
matters.

Concurrent STUN transactions preserved original send order for classification
while receiving independently. With delayed replies and a dropped first request,
the sequential control exhausted the 1.5-second observation window and
concurrent observation completed within it. A slow DNS result can still arrive
too late for a complete classification. On a split-route fixture, choosing the
source for the actual STUN destination restored its return path and allowed the
peer check to reuse the socket. The active OS route determines what that source
can reach.

The [network model](./channel-network-design.md#reachability-and-repair) states
how partial observations are classified, following
[RFC 5780 §4.3](https://www.rfc-editor.org/rfc/rfc5780.html#section-4.3). In
isolated kernel-NAT controls with destination filtering, a port-preserving peer
missing its third STUN reply carried bidirectional SCTP and decoded VP8 with a
fully observed sequential peer. With a random peer reporting two different
ports, the search also carried SCTP and decoded VP8 from a retained endpoint
measured by one or two replies. The matched baseline that treated both partial
endpoints as unclassified delivered no frame in eight trials. The final
one-reply and two-reply positive controls each ran once. Two partially observed
sequential peers remained unreachable. If the retained endpoint's mapping
varies toward the peer, the bounded search can exhaust its targets. Ordinary
ICE keeps its independently gathered candidates.

Internal beta preparation across multiple exits uses the existing Pool/Search
roles when paired with a fixed observed endpoint. Known tuples stay eligible
while the additional pool waits or opens, and search is distributed across the
observed public addresses. Ordinary ICE remains active. Field feedback is
collected through the beta, rather than required before including this path.

In the earlier kernel NAT control with
destination-selected, port-preserving exits and endpoint-dependent filtering,
the stable endpoint completed authenticated preparation and an unknown exit
returned Unavailable after about five seconds. In matched media runs, ordinary
ICE and the multi-exit candidate each decoded 30 more frames at 640×360, and
the candidate's media traveled on a competing ordinary ICE tuple, leaving the
value of the prepared tuple unproved. Field acceptance compares decoded media
through the selected prepared tuple on a pair where ordinary ICE fails, or
repeatable first-picture improvement under matched conditions. Until those
observations are available, the beta does not establish an improved field
success rate.

### External Forwarding And Participant Relays

A review of [frp v0.71.1](https://github.com/fatedier/frp/releases/tag/v0.71.1)
established fixed-UDP forwarding feasibility, not an integrated Piik provider.
A public HTTP/WebSocket entry does not forward dynamic media sockets. Current
Server binding/public-address ownership belongs to the
[3.0 network model](./channel-network-design.md#reachability-and-repair).

- STUN stays directly reachable. frp's [UDP forwarder](https://github.com/fatedier/frp/blob/v0.71.1/pkg/proto/udp/udp.go)
  opens a local socket per remote endpoint, so backend STUN observes frpc rather
  than the participant. Piik's listener does not interpret Proxy Protocol.
- The [UDP proxy](https://github.com/fatedier/frp/blob/v0.71.1/client/proxy/udp.go)
  frames datagrams into a work connection. Choosing QUIC does not make that path
  QUIC DATAGRAM or prove immunity to ordered-stream blocking.
- [XTCP](https://gofrp.org/en/docs/examples/xtcp/) needs frpc on both endpoints.
  The reviewed [VirtualNet](https://gofrp.org/en/docs/examples/virtualnet/) was
  an Alpha TUN/client deployment, not an ordinary Browser invitation mechanism.
- [Tailscale Peer Relays](https://tailscale.com/docs/features/peer-relay) likewise
  need reachable, authorized participants. Bandwidth alone cannot qualify a relay;
  Piik accepts no second graph or App-hosted SFU from this comparison.

## Iroh And Tailscale Comparison

Iroh's [NAT guide](https://docs.iroh.computer/concepts/nat-traversal) estimates
roughly nine-in-ten direct reachability; Tailscale
[reports above 90% in typical conditions](https://tailscale.com/blog/nat-traversal-improvements-pt-1).
Neither is a matched before/after measurement against Piik. Keep these direct
figures separate from [relay fallback](https://docs.iroh.computer/concepts/relays).

| Primary implementation | Reusable lesson; integration boundary |
| --- | --- |
| Tailscale v1.104.1 [DISCO](https://github.com/tailscale/tailscale/blob/v1.104.1/disco/disco.go) and [endpoints](https://github.com/tailscale/tailscale/blob/v1.104.1/wgengine/magicsock/endpoint.go) | Coordinate outbound probes, authenticate transactions and expire endpoint observations. Piik already has current-pair signaling, ICE checks and connection-owned discovery; no parallel peer-address database is needed. |
| [ICE peer-reflexive processing](https://www.rfc-editor.org/rfc/rfc8445.html#section-7.2.5.3) | ICE can learn endpoints different from advertised candidates. Preparation fixes one authenticated bounded tuple; accepting arbitrary reply ports would duplicate winner/nomination ownership. |
| [libp2p DCUtR](https://github.com/libp2p/specs/blob/master/relay/DCUtR.md#the-protocol) | Relative timing can synchronize sends. Measure RTT after both surveys; survey duration is not network RTT. Full Swarm/relay integration would duplicate Piik owners. |
| [netwatch monitor](https://github.com/TNTcraftHIM/net-tools/blob/0a61bb64facc469d015f5ba537dda57c94cdcb17/netwatch/src/netmon.rs) | Reuse interface snapshots/change events through the existing pair owner, without a polling controller. |
| [iroh 1.4.1](https://github.com/n0-computer/iroh/blob/v1.4.1/iroh/src/endpoint.rs), [noq](https://github.com/n0-computer/noq/blob/main/noq/src/connection.rs), [Magicsock](https://github.com/tailscale/tailscale/blob/main/wgengine/magicsock/magicsock.go) | Their QUIC/WireGuard traversal is not a drop-in Browser WebRTC socket. Piik already reuses lower-level noq-udp. Iroh's reviewed [Browser path](https://docs.iroh.computer/languages/wasm-browser) used relay traffic. |

Tailscale's [network-change work](https://tailscale.com/blog/nat-traversal-improvements-pt-1)
and Iroh's [asymmetric repair](https://www.iroh.computer/blog/iroh-1-0-0-rc-1)
describe endpoint freshness and repair from either initiator in those systems.
Comparisons must hold endpoint pairs, mapping/filtering, IPv6 and relay policy
constant. The 2.x Go Magicsock composition, which required Native at both ends,
found the same reachability as the direct transport across seven tested pairs:
it established cost and local feasibility, not a Browser-compatible
reachability advantage.

### Browser-Compatible Follow-Up

These are research boundaries, not accepted framework or protocol upgrades:

- The [2026 DCUtR paper](https://arxiv.org/abs/2604.12484) measured 4.4 million
  attempts across more than 85,000 networks. Its roughly 70% success is
  conditional on relay reservation/address discovery; 97.6% of successful
  punches used the first attempt. Proposed role reversal and probabilistic
  search were future work, not measured improvements. Separate preparation
  failures from punch failures before copying retries.
- [QUIC punching/migration](https://arxiv.org/abs/2408.01791) reported latency
  benefits against its own TCP/re-punch controls. [WebTransport](https://www.w3.org/TR/webtransport/)
  is Browser-to-server, not arbitrary UDP; [Direct Sockets](https://developer.chrome.com/docs/iwa/direct-sockets)
  requires an installed Isolated Web App.
- [ICE renomination](https://datatracker.ietf.org/doc/draft-thatcher-tsvwg-renomination/)
  concerns path changes after connection. The 2.x Pion experiment did not
  establish bidirectional stock-Browser interoperability, and the SDK owns
  nomination under the [network model](./channel-network-design.md#reachability-and-repair).
- [SPED](https://datatracker.ietf.org/doc/draft-hancke-webrtc-sped/) overlaps ICE
  and DTLS establishment; [WARP](https://datatracker.ietf.org/doc/html/draft-uberti-tsvwg-warp-00)
  combines it with SCTP negotiation and DTLS 1.3. The WARP model reduced
  media/data setup from six RTTs to two, with media at four RTTs in its baseline.
  This is handshake latency, not a new reachable NAT class. The reviewed
  [Pion ICE v5 RC](https://github.com/pion/ice/releases/tag/v5.0.0-rc.6) contained
  related work; draft expiry alone does not prove abandonment. Adoption still
  needs stable framework and negotiated stock-Browser support, not field flags
  or changed ICE consent.

## Historical 2.x Evidence

The released [v2.8.0 NAT research](https://github.com/TNTcraftHIM/Piik/blob/81b4f27eff2a1de1dfe6131c06b525b7ba3508a8/docs/research/nat-traversal.md)
owns the Go/Pion/LiveKit measurements, including STUN destination redundancy,
Browser candidate deduplication, same-socket Native preparation, coordinated Go
punching, renomination, recovery ownership, mapping-cache lifetimes, virtual-LAN
discovery and participant relays. [ADR-0009](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/adr/0009-optional-nat-prediction.md)
records the 2.x optional-prediction decision. The 3.0 process controls run
prepared and ordinary media over kernel NAT:
[Rust process controls](./network-lab.md#rust-process-controls).

## Native ICE Disconnection And Send Consent

In an SDK control at str0m
[2d0d6eaa](https://github.com/TNTcraftHIM/str0m/tree/2d0d6eaaf4d19d7530588f695cd631eedf42acf5)
(its STUN timing and 30-second consent expiry are unchanged at the current pin),
suppressing STUN responses produced ICE disconnection after about 21.5 seconds. Restoring STUN while send consent remained valid recovered
RTP and SCTP on the same RTC. After consent expired at 30 seconds, late checks
on the old tuple did not restore delivery; fresh credentials or another tuple
did. Native uses the SDK's send authorization and expiry wakeup when deciding
whether to keep an established connection. [RFC 7675 §5.1](https://www.rfc-editor.org/rfc/rfc7675.html#section-5.1)

In a Browser–Native–Native–Browser chain with synthetic media, the middle pair
survived short STUN loss and kept decoding. Prolonged loss retired the pair at
consent expiry and a fresh path resumed video. A confirmed spare took over
after decode proof when it had forwarding capacity.

## Primary Sources

- [RFC 8445: ICE](https://datatracker.ietf.org/doc/html/rfc8445)
- [RFC 4787: UDP NAT behavior](https://datatracker.ietf.org/doc/html/rfc4787)
- [RFC 5780: STUN behavior discovery](https://datatracker.ietf.org/doc/html/rfc5780)
- [RFC 7675: STUN consent freshness](https://www.rfc-editor.org/rfc/rfc7675.html)
- [Symmetric NAT prediction draft](https://datatracker.ietf.org/doc/html/draft-takeda-symmetric-nat-traversal-00)
- [W3C WebRTC candidate model](https://www.w3.org/TR/webrtc/)
- [Chromium shared-socket STUN tests](https://webrtc.googlesource.com/src/+/refs/heads/main/p2p/base/stun_port_unittest.cc)
- [Tailscale mapping observations](https://github.com/tailscale/tailscale/blob/main/net/netcheck/netcheck.go)
- [libp2p Browser/DCUtR boundary](https://github.com/libp2p/specs/blob/master/connections/hole-punching.md)
- [coturn endpoints](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf)
- [Cloudflare STUN service](https://developers.cloudflare.com/realtime/turn/)
- [Selected-candidate statistics](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatestats-foundation)
