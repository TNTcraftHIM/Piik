# Capacity, the mesh and codecs before the release: what three independent designs agree on

The owner decided on 2026-12-03 that two things are finished before the first public release: capacity that the
program estimates and allocates, and AV1 and H.265 with an automatic choice. Three designers were given the
requirements alone (no source, no present design, no names of our layers) and asked for the distribution, the
budget, the redundancy and the codec choice of a serverless room. One of the three was told to attack the
conventional answers. Their documents are beside this file ([A](./media-plan-design-a.md), [B](./media-plan-design-b.md), [C](./media-plan-design-c.md); C is the one
that attacked). They are
one model family, so their agreement is weaker evidence than three people agreeing, and nothing here is built or
measured.

This note says where they agree, where the tree stands against that, what must be fixed before the wire
freezes, and what I propose. It is a proposal to settle with the maintainer, not a decision.

## Where all three agree

| Question | Their answer | Sources they rest on |
|---|---|---|
| Who decides | One decider per room for topology only. Each sender keeps the rate and admission of its own hops. Each viewer fails over by itself onto an alternate it was given beforehand. | ALMI, CoopNet (central trees for tens of members); RFC 7667 (independent legs per hop); Narada's cost in control traffic and in spreading link facts |
| What capacity is | One uplink quantity per participant, shared by all its connections, in bits per second on the wire. Not a count of viewers and not a sum of per-connection estimates. | RFC 8699 (flows through one bottleneck cannot be controlled or summed separately); the GCC draft (an estimate is bounded near the rate actually sent) |
| How it is known | *Proved*: the most the device has delivered in total without congestion. *Ceiling*: the total at which several of its connections congested together. Each carries a basis and an age. The planner spends 0.85 of proved, under the person's optional cap. | GCC's 0.85; BBR's windowed maximum of delivery rate |
| How it grows | The plan says how much uplink it would like to use. Where that exceeds what is proved, the sender's transport probes in band on connections that already carry media, as its probe controller does for a raised allocation. No speed test, no trial viewer, nothing sent on an idle pair. A browser is planned on what it has delivered. | libwebrtc's probe controller (allocation probes at one and two times the wanted rate) |
| What a flow costs | The measured wire rate of its rendition, once per child. | — |
| Order on one uplink | Voice; then one picture at the floor for every viewer of every share; then quality; then the reserve for alternates; files from what is left, with no scavenger controller beside live media. | libwebrtc's pacer order; LiveKit and Jitsi (a low picture for all before a high one for any); RFC 6817's own caveat |
| Demand | What a viewer displays. A hidden share costs nothing. | Jitsi's receiver constraints, LiveKit's dynacast |
| Planning | In strict order: everyone has a picture; nothing healthy moves; more delivered rate; fewer hops; least use of the operator's forwarder. Incremental and greedy, never a re-solve of the room. Repairs at once; improvements one at a time, make before break, judged by the viewer's playback afterwards, reverted if worse, with a penalty that decays. | Deployed End System Multicast; RFC 2439 |
| Redundancy for one stream | Every viewer has an active parent and one silent alternate: a connection already open to a member that holds the same rendition and reaches the source without passing through the active parent, with floor-rate budget reserved for one failure. No second copy of the media, no stripes, no added playout buffer. This is their answer to "a mesh"; it is not ours, see below. | RFC 7198 (no duplication where loss is congestion); RFC 5286 (node-protecting alternate); CoolStreaming's buffer of tens of seconds |
| A parent that vanishes | Consent expiry takes thirty seconds, so the parent says `alive` on a stream whose screen is still. After a few hundred milliseconds of silence the viewer asks its alternate, which forwards from its next packet and passes one keyframe request up. The viewer holds the last frame for about a second. | RFC 7675 |
| How the room gets there | A joiner has one parent. After steady playback it is given an alternate, one new link at a time across the room. | — |
| Codec scope | Per share, at most two renditions: a floor in H.264 or VP8, and a better one beside it. Each viewer is on one. The room is never the scope: a rule of "the best codec everyone decodes" lets one old phone move everyone back. | RFC 7742 (the mandatory pair); LiveKit's backup codec against Jitsi's and Discord's room-wide switch |
| How ability is known | Three levels: *claimed* (what the platform says), then *proved* by real work at the real size and rate: the sharer runs the better encoder beside the floor for tens of seconds with nobody depending on it; a viewer decodes the better rendition unseen for some seconds before its picture moves. Software passes on the same terms as hardware. Proofs and failures are remembered on the device and expire. No vendor list. | Sunshine (capability from real encode sessions); libwebrtc's overuse detector; Media Capabilities as a claim only |
| The switch | Both decoders run; the display changes on a frame of the same capture time. If the new one yields nothing, the old one is still arriving. When the floor has no viewers its encoder stops and restarts for a joiner without proof. | RFC 3264 (formats negotiated up front) |
| What is expensive to change later | The split of authority and the messages between peers; the identity of a stream (share and rendition) kept through forwarders; the meaning and units of what is reported; the rendition descriptor. The planner's order, margins and damping stay free, because they live in the decider. | — |

Where they differ is in numbers nobody has measured (tree depth of two to four, an alternate after thirty seconds
or after minutes, silence thresholds of three to five hundred milliseconds) and in three things each of them
listed as least sure: inferring the device's own uplink from congestion that coincides on several connections
(RFC 8382 is experimental and no mature end host does exactly this); a failover inside one second; and two
encoders beside a running game.

## Where the tree stands

From the readings of 2026-12-03 and ADR-0018.

- The decider exists: the room writer plans every route. The sender's reflexes exist: one congestion controller
  per pair with probing, and an allocator per hop.
- The planner receives no measured fact. Capacity is `DEFAULT_RELAY_CAPACITY = 2`, a count of distinct
  downstream peers per kind, and several screens to one peer count once. ADR-0018 already says "a pair's
  estimate is not an endpoint's headroom" and that the allocator "judges inside one pair, not across the pairs
  that share an uplink": the missing piece is the aggregate.
- ADR-0018's fifth decision grows capacity by trying one more child on unmet demand. The owner has twice said
  that this is not the rule: with a right estimate it is not needed, and beyond a right estimate it is wrong.
  All three designs put the probing inside the estimator, asked for by the plan. ADR-0018's "no probe with dummy
  traffic on a pair that carries nothing" stands and none of the three needs one.
- **The mesh is already designed, and it is not where the three designs put it.** The canon has two layers:
  an activity delivers over a one-way tree, and the channel and the room keep one graph of real connections that
  completes itself ("Two shared pools": a pool "improves itself slowly: connections toward a more reliable
  graph"; "When idle, the pool may also build and check connections ahead of need"). The forwarding plan gives
  the method under "One channel connection graph" and "Pool maintenance aims for reachability and alternate
  paths", and `connectivity::standby` is its first form: tree and back edges kept, ring neighbours tried across
  a gap or a cut. The designers were given neither layer and answered with an alternate parent per viewer,
  which is a rule inside one activity's tree. I first carried their answer over as the meaning of the mesh;
  the owner corrected it on 2026-12-04, and the correction is right.
- Where the first form stops: once no single departure separates the others. Six idle friends who all reach
  one another settle on a ring of six links, and a confirmed link outside the kept subset is released with its
  last use. The owner's word, 2026-12-04: the graph spreads into a mesh in which every member has a connection
  with the others, and that is all: one connection a pair, never several ("正常的做到每个节点都有和别的节点
  连接就行"). One transport a pair is already the pool's rule, so the end state is the complete graph over the
  pairs that can connect.
- A still screen sends nothing by which a child could tell a dead parent from a quiet one: the recorded waits
  after a relay vanished are 7 and 16 seconds. That is a question inside the activity's tree, and ADR-0018's
  ninth decision holds it for a measurement of silent loss.
- The live picture knows H.264 and VP8. Automatic choice proves one H.264 frame at the start of a share and
  nothing afterwards. One capture has one codec family across its renditions. The pool that already runs several
  encodings of a screen by rate is the mechanism a second rendition by codec would use.

## What I propose

1. **A sender reports its uplink as a rate with its basis.** Proved, and where it has one a ceiling, each with
   an age, quantised; under the person's optional cap. The existing number a person can set becomes that cap and
   nothing else; unset means the program decides.
2. **The planner budgets in rate.** A flow costs its rendition's measured wire rate per child. The order is the
   one above. The count of two is removed with nothing in its place.
3. **Probing stays with the transport.** The plan carries the uplink it would like to use; the sender raises the
   desired rate on its live connections and the library's own probe controller does the rest. This also repairs
   the reading's finding that an unresolved source asks for 100 Mbps.
4. **The mesh stays the pool's, and the pool keeps growing.** Delivery remains a one-way tree per activity. The
   channel's and the room's graph goes on past the first graph that survives one departure, until every pair
   that can connect has its one link: while idle, one more link at a time, ordered by what it protects (a cut
   first, then a receiver's only relay, then the rest), within what a device affords. The measured cost on a desktop is small (64 idle pairs: 7.8 KiB/s and 26 MiB
   an endpoint); a phone's is not measured, and that is what sets its pace there. What changes is the stopping
   rule and the release of a confirmed link that has no other use. A tree that loses a parent then finds its
   alternate already confirmed, which is what the pool is for. The designers' `alive` on a quiet stream and a
   takeover the viewer starts are a possible later step inside the tree, not part of this.
5. **A share has a floor and, once proved, a better rendition**, each with its own tree; viewers are assigned by
   what their decoder has proved. Where the sharer can run only one encoder, the choice is among what every
   current viewer has proved, and the change happens at a keyframe.
6. **The inferred ceiling waits for a measurement.** Until a matched control shows that coincident congestion
   identifies the device's own uplink, plan on proved alone, as the designs themselves fall back to.

## What has to be right before the wire freezes

Shapes, not behaviour: the report (uplink with basis and age; a viewer's health per received stream in three
levels; what it wants to see); the plan slice (the uplink the plan would like to use); the rendition descriptor
(an open codec string, size, rate, a layers field from the start); and the capability with its evidence level.
The pool's growth needs no new shape: it is the channel's own scheduling. Every threshold and every ordering rule can change
after the release without a client noticing, as long as it lives in the room writer.

## What only a measurement can settle

What idle links cost a phone, at 3, 7 and 19 (the topology research already lists it); whether a sharer running
a game sustains a second encoder; how long a tree waits after a parent vanishes silently. None can be measured from this machine. They are for the
maintainer's lab and the private beta, as verification and not as a gate.
