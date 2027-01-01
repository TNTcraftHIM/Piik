# Channel, Room And Activity Forwarding

The agreed 3.0 topology is **Channel → Room → Activity / 频道 → 房间 → 业务**.
A channel maintains one reusable connection graph, a room exposes its authorized
subgraph, and each publication selects directed delivery paths. The algorithm
below is the implementation baseline. The
[network design](./channel-network-design.md#room-bootstrap-and-activity-paths)
describes what the current implementation covers, and the
[hosting plan](./server-hosting-plan.md) owns channel and room authority.

## Route planning procedure

Only sessions that advertise peer transport on their current Join enter physical
discovery, standby and room forwarding. A capable reader remains eligible under
the room's existing routing limits. A session that resumes without peer transport
releases its RTC work and keeps its room access and conversation.

A change in demand, a connection or available capacity wakes the channel's
connection scheduler and affected room planners. The channel admits physical
attempts; each room selects delivery paths on confirmed pairs using current
permissions, payload capabilities and endpoint grants.

| Situation | Method and result |
| --- | --- |
| One waiting receiver | Search eligible edges with BFS for equal hop costs. Seed the search at the source or eligible relays already receiving the stream. Dijkstra can use measured, non-negative additive costs. [Known paths](#finding-a-relay-outside-the-publication) |
| A needed path is incomplete | Select an unverified pair that can connect the reachable sides. Coalesce concurrent requests for the pair and let ICE check its candidates. On confirmation, publish the edge to the pool. [Lazy edge evaluation](#finding-a-relay-outside-the-publication) |
| Several receivers want the same publication | Reuse the live tree and compare feasible extensions within each sender's budget. An exact solver on small known graphs measures the gap for the online heuristic. [Delivery trees](#selecting-delivery-trees) |
| One relay's departure could divide a group | Find connected components and articulation points on confirmed bidirectional links. Try an eligible pair across the components that would separate. [Standby connectivity](#connectivity-and-route-lifetime) |
| A replacement is ready for testing | Keep the current delivery while the receiver checks the new payload. Commit on proof, or release the failed trial. [Route changes](#improving-a-working-path) |

## Scope, Priority And Payload

| Scope | Who decides | How it reaches participants |
| --- | --- | --- |
| Channel | One logical channel authority owns identity, presence and the discoverable room directory. | The channel service authenticates connections and distributes permitted updates and connection signals. Its public entry can use an App's Cloudflare Tunnel or a deployed Server's HTTPS endpoint. |
| Room | Its current host admits members, orders and confirms chat, stores room history and coordinates room voice. | Room commands and replies can travel through the channel WebSocket. Each speaker publishes audio on the authorized room paths to their listeners. |
| Activity | A sharer publishes a screen or offers a file. Viewers and downloaders request it within room permissions. | A ready peer path or authorized forwarding service carries the assigned traffic. The room history carries the attachment description and bounded thumbnail. |

The signaling plane carries identity, presence, room discovery and connection
negotiation. The data plane delivers the requested voice, screen and file
payloads. Room chat also uses the channel WebSocket to reach the room host,
which authorizes, orders and confirms messages. The channel carries these
messages without assuming ownership of their history.
LiveKit likewise uses a WebSocket for signaling and WebRTC connections to its
SFU for media. Jitsi separates signaling, conference coordination and the
media bridge. [LiveKit client protocol](https://docs.livekit.io/reference/internals/client-protocol/) · [Jitsi architecture](https://jitsi.github.io/handbook/docs/architecture/)

Each channel has one logical signaling authority. For public invitations,
the App defaults to Piik Tunnel. The optional Cloudflare Quick Tunnel
uses `cloudflared` to expose the host's local Piik service. A direct or proxied Server
can expose the same protocol. STUN can be configured independently for address
discovery. Room hosts and clients originate messages through that entry. Passing
a room command through the channel preserves the room's authority. If its host
is offline, the channel can still serve the permitted directory summary. A
Server operating a hosted channel can continue confirming room work when the
human creator is offline. [Channel modes](./server-hosting-plan.md#channel-modes) · [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)

### One channel connection graph

The channel maintains one graph of real peer connections. Room membership
and grants select a subgraph of that same graph. Entering the channel starts
discovery and can establish a useful standby neighbor, including in the
lobby. Entering a room creates demand for useful in-room connections
before anyone starts sharing. Room and activity demand grow the shared graph
from the endpoints up. The channel can then fill a missing link between
components or add an alternate path around a relay. Capacity is used first
where the endpoints actually need to communicate. A room can have many
neighbors, cycles and multiple paths.
Different rooms may overlap. Each endpoint pair has one transport owner and
one pending connection attempt.

At time $t$, let $G_t=(V_t,E_t)$ be the channel graph. A vertex is an endpoint
session. A pair $\{u,v\}$ enters $E_t$ when its two confirmations match the
current connections of $u$ and $v$. A pending pair can already have demand.
For a publication $p$ in room $r$, $E_{r,p}(t)$ contains the directions of
confirmed pairs that the room authorizes and the payload can use. A relay
assignment also requires capacity at the sending endpoint.
[TransportBook](../../crates/core/src/transport.rs)

The signaling authority supplies eligible candidates on demand. The channel
ranks activity needs, room interest and sparse standby proposals.
`TransportBook` coalesces uses of the same physical pair and retires it after
its last use. Room policy and personal forwarding settings govern which
payload an endpoint carries. A small channel can become fully connected through actual demand.
Room entry and playback can proceed as soon as their own requirements are met. Idle
connections still use device resources. The pool can build redundancy where
a single departing relay would separate peers.

A pending or established pair serves its room and activity uses together.
During replacement the activity releases its old use after delivery on the
new path is confirmed. The transport adapter owns the sockets used by Native
preparation.

Room demand selects connections. [Preconnection scope](../../crates/server/README.md#peer-preconnection)
determines whether idle peers prepare additional paths across the channel,
within a room, or only when an activity needs them.
When site policy permits participant paths for any kind, channel standby also
keeps established pairs whose peer-capable endpoints are online and confirmed
on their current signaling connections. Room grants and flows still follow
their own lifetimes.
Native UDP preparation requires support at both connected endpoints and the
configured STUN servers. The adapter schedules preparation against its local
resources. Each attempt keeps its current signaling sockets and recovery
evidence in TransportBook. In-flight completions retain their confirmed
prefixes together. Withdrawing one use preserves another activity's path.
In channel standby, a linked viewer waiting for both its App and its
picture may still have an eligible last hop to its Browser under check.
After ordinary admission and repairs, the pool retains at most one such
pending check per source and display with a confirmed upstream path.
The room still decides delivery after the check succeeds.
Required retries can start at their deadline alongside newly requested pairs.
ICE check scheduling remains with the transport library.
[RFC 8445 scheduling](https://www.rfc-editor.org/rfc/rfc8445.html#section-6.1.4.2)
[Concurrent admission controls](./network-lab.md#concurrent-connection-admission)

The channel owns physical admission and the signaling generation of a reported
connection failure. A room retains authorized delivery intent while no complete path
is confirmed. Once a complete authorized path is confirmed, the room creates a
payload candidate and starts its delivery-preparation deadline. Existing
delivery continues during an optional replacement. Room preparation does not
observe a second physical-admission state.

An activity reuses an existing delivery or searches its room's eligible
edges, including channel edges it can use under the room grant. Looking
outward expands discovery and rendezvous. An ordinary member in another
room or the lobby can help establish a missing pair. An ordinary endpoint
can carry room payload while it reads that room or has an active business
there. Once its last such activity ends, release its relay assignments.
The room host and a selected service have their own explicit roles.
Every endpoint carrying private content needs authorization for that room and payload. The room sets
voice membership. Each speaker is the source of a separate stream.

When an activity needs a missing pair, it requests it from the channel
connection pool. Other activities can join that same pending attempt. A
successful transport proof publishes the edge to eligible room views
immediately, even while the first activity is still using its old route.
A later activity can reuse it while it is live. Ending a flow releases its
own use. Leaving a room releases its standby interest. Losing a room grant
retires the flows that require it. The pool keeps useful standby edges and
closes a pair when its last use ends.

In the current implementation, channel and room standby try each endpoint's two ring
neighbors and, after a failure, the next endpoint in that direction. DFS components
and low-link information identify useful sparse links. Business repair can try
other eligible pairs outside that window. The room publishes eligible forwarding
sessions in RoomProjection.relaySessionIds. Discovery uses this set directly.

If forwarding grants or capacity refusals leave an activity without a directed
path, the room supplies eligible missing connections between its usable source
and recipient paths. These paths are shared across the activity's waiting
receivers. The channel applies its preparation and retry rules to
ordered alternatives, stopping when one is admitted. Both endpoint confirmations
are required; the channel retains the completed path until the room grants its
payload use. Room output keeps its complete authority reply and adds only the
optional discovery advice that fits in the same command's size limit. Other
demands retain ordinary discovery.
[Room path search](../../crates/core/src/routes.rs) ·
[Connection admission](../../crates/core/src/channel/discovery.rs)

### Payloads

| Content | Cost basis | Delivery requirement |
| --- | --- | --- |
| Connection and authority control | Bounded messages and connection overhead | Timely handshake, cancellation, revocation and repair |
| Descriptive metadata | Actual update bytes and recipient copies | Coalesce replaceable state, preserve authoritative revisions |
| Chat and reactions | Confirmed message bytes and recipients | Reliable room-owned order and confirmation |
| Files and images, including avatars and icons | Assigned sending rate for each outgoing copy | Verified completion with bounded queues and resumable demand where supported |
| Voice | Admitted audio rate and actual outgoing copies | Low latency and continuous playout |
| Shared picture and source sound | Admitted representation rate and actual outgoing copies | Continuous synchronized playout and adaptive picture quality |

This classification supplies cost and delivery requirements. Connection control
receives bounded prompt service, voice retains latency preference, and bulk
transfer yields capacity under media pressure. A large file can consume more
bandwidth than a video, while a cached image can require no transmission.
At the same send rate, a larger file occupies a file slot for longer.
Room chat and history use the room host through the existing WebSocket. Serving
these messages is part of the authority's normal work, not forwarding.
[WebRTC traffic priorities](https://www.rfc-editor.org/rfc/rfc8837.html#section-4)
and [DataChannel delivery properties](https://www.rfc-editor.org/rfc/rfc8831.html#section-6.4)
provide separate controls for application importance, reliability and ordering.

## Contribution Budget

One personal **Forwarding limit** applies independently to files, room voice
and shared screens (including source audio). Auto (`-1`) leaves the number to the program.
Off (`0`) withdraws
third-party business forwarding. A positive value limits distinct downstream peers
for **each kind**. A standalone runtime accounts across the rooms it serves;
approved linked runtimes share the participant's allowance. When the user lowers this limit, the
runtime immediately stops excess forwarding for each kind. Among its admitted
media peers, it retains those carrying a selected path before peers carrying
only preparation paths. Off stops all third-party forwarding immediately.
Local withdrawal remains available while site signaling is unavailable. Retained
assignments may only shrink; increased capacity waits for fresh room authority.
Affected rooms seek a new path for their waiting receivers.
Changes are sent through the existing room capacity command for each current
binding. A rejected update can be retried on the next projection; reconnecting
does not preserve an unconfirmed write. This contribution cap does not limit
one's own voice or original byte source. For contribution accounting, a
Browser and its explicitly approved, linked App are one participant. Their
internal sending and final reception use no contribution slot and remain
available at Off (0). Either endpoint can carry their own source outward;
the room and that source's direct limits still apply.
Forwarding for other participants still uses the applicable contribution limit.

While linked, the App owns the participant's saved contribution setting. The
Browser keeps its standalone preference unchanged and uses it again after
unlinking. The App declares its current setting on its authenticated site session.
The Domain admits the linked group's finite external assignments once per turn,
deduplicated by kind and logical recipient across its rooms and linked pages.
An explicitly linked recipient's App and Browser use one slot; unrelated
endpoints remain distinct. Each admitted delivery keeps its physical endpoint
and flow identities. When the App saves a lower limit, it and its linked pages
apply the same retained assignments before the site acknowledges the setting.
This withdrawal remains available while site signaling is disconnected. An
older snapshot cannot restore withdrawn outputs. A later reassignment also
requires the affected endpoint's fresh admission, even if the setting itself
has not changed. An increase waits for the Domain's updated admission.
Runtimes apply the same decision and return refusals to the room writer through
the existing media/file lifecycle; available capacity wakes waiting work.
The planner's linked setting supersedes a stale standalone room hint without
overwriting that saved preference. Standalone senders receive the same recipient
identity mapping and apply the same manual counting rule locally; a receiver's
binding change can wake a previously refused request. The installed companion owning a shared setting
follows [1Password's integration model](https://support.1password.com/unlock-auto-lock/);
it does not prescribe Piik's allocation algorithm.

The accepted room default is Auto: use current eligible downstream demand.
A manager may set a positive manual count. Zero remains invalid for the room.
This default limits participant senders; the site's forwarding service does
not inherit it. The service's resources belong to its operator.
On a room settings update, an omitted limit keeps the current choice and
an explicit null restores Auto. A live
screen follows the room default until its publisher chooses a direct limit
for that share. A limit of one lets the publisher send to one viewer or
relay, which can serve further viewers. The setting follows the publication
when its capture source changes and expires when sharing stops. Changes use
the existing route transition. The user's other publications, voice, file
transfers and contributions keep their own limits.

For a refused screen copy, the planner compares the sender’s effective
allowance after applying the room default, the source’s direct limit and
any linked App setting. Raising a manual count or switching between Auto
and a positive count reopens the affected attempt. Auto measures the copy
again. A lower or unchanged count, including an unchanged inherited limit,
keeps the refusal. Linking a page to its App can also turn the refused
copy into an internal delivery, which uses no external slot. The planner
checks both endpoints before retrying it.
On a trial through a helper, the physical sender that
refused the copy owns this decision. A healthy route stays in use while
the trial waits for a picture.

For sending participant $v$ and kind $k$, let $R_{v,k}$ be the set of distinct
logical recipients in proposed third-party forwarding assignments across
its rooms in one snapshot. Explicitly linked endpoints count as one recipient.
This includes assignments in preparation.
In the current implementation, with personal limit $L$, the admitted set
$D_{v,k}$ satisfies
$D_{v,k}\subseteq R_{v,k}$ and $|D_{v,k}|=\min(L,|R_{v,k}|)$. Auto removes
that personal cap. Existing requests retain priority for available slots.
Two screen flows to the same peer use one screen slot and produce two streams.
Adding voice on that connection uses one voice slot. [ForwardingBudget](../../crates/core/src/forwarding.rs)

An endpoint reports a refused attachment or watch-byte branch to its room.
The report identifies the activity, current byte source and downstream. Both
use file slots. When capacity returns, the room retries waiting branches and
preserves healthy delivery through an alternate relay.

When the last file relay to one downstream ends and the limit has space,
the endpoint wakes rooms whose file demand it previously refused. Voice
and screen slots follow the same rule independently. A waiting receiver
can keep its original request while another room finishes. Repeated
snapshots do not send further wakeups for the same released slot.

| With limit 1 | File peers | Voice peers | Screen peers |
| --- | --- | --- | --- |
| Join channel and room, exchange metadata, help peers negotiate | 0 | 0 | 0 |
| Relay a file to X, voice to Y and a screen to Z | 1 | 1 | 1 |
| Explicitly end the screen contribution | 1 | 1 | 0 |

Signaling, small metadata, room chat, rendezvous and control-only standby use
zero business slots at every setting. These connections still cost sockets,
keepalives and
device resources. Sending one's own file, publishing one's own screen and
receiving for oneself are personal activity. Relaying an active file transfer
uses a file slot. Both channel modes use the same sender-to-reader path.
The thumbnail follows its message through the room history.
[Attachment availability](./server-hosting-plan.md#what-an-attachment-card-promises)

Auto reuses the bandwidth estimates already produced by Browser WebRTC and
Native RTC, together with concurrent load and actual outgoing-copy cost.
An active path's estimate is a practical uplink reference; proving an exact
device-wide ceiling is not a prerequisite. Its value can change with the
remote receiver, route and real demand. Use that feedback to correct the
estimate rather than adding a separate speed test or congestion controller.
Count each physical transport and outgoing copy at its own level once,
including the sender's own traffic. Different rooms share the runtime's
accounting; their estimates are not separate pots of free capacity.
The accepted screen admission rule starts Auto with two actual outgoing
copies across the participant's rooms and approved linked runtimes, including
original and relayed screens.
A further real request compares an active pair's estimated rate minus its
actual sending rate with the intended copy's observed cost. Other active
copies are already competing during that observation; their traffic is not
subtracted again. A positive observation admits one copy, not a batch of
independent grants spending the same headroom. The participant waits for the
new copy's current receiver proof before checking the next additional copy.
Native expresses the extra
demand through its RTC controller; Browser reads its normal controller.
Before a publication has an outgoing sample, its encoded input or existing
send configuration supplies the startup cost. Observed output takes priority;
no extra encoder is started merely to measure admission. A current assigned
input still preparing keeps its existing check pending until it can supply
that cost or its flow ends. Before asking a linked member to check a trial,
Native allows the assigned input one ordinary rate window to supply a
measurement. A selected output or a viewer known to be waiting uses the
available startup cost immediately.

When a standalone Browser first sees video RTP or the preceding copy changes
its audio or video sender during measurement, the counter may supply only a
baseline. If the decision still lacks a usable sample, the same check may
take one more ordinary window. A measured
shortfall is final for that check. The Browser records the decision, the
chosen path's estimated rate and load, and the copy cost in local diagnostics.
Missing measurements stay unknown. No path identifiers enter this event.

The sender chooses one active external path before comparing headroom.
Prefer a measured copy of the requested screen, then the largest observed
output, then the busiest path. Stable pair and flow IDs break ties.
The assigned sender checks first. If it lacks a
usable reference, one approved linked member can compare its own active path
against the sender's copy cost. This is an admission reference, not a claim
about the new path's capacity; each physical RTC still controls its rate.
A measured shortfall applies to that participant's current demand and cannot
be bypassed by switching members. The room's existing retry and released
capacity allow a fresh check.

When the source declines a viewer's first direct copy and no other sender
can help, the room may retry that edge once after one second. This gives
the next measurement a chance to see the upload after a large key frame.
The viewer must still be waiting on a confirmed pair, all other viewers
must be playing, and the room must have no linked forwarding budget.
Another refusal leaves the original repair opportunity in place. This
check releases no other viewer's route or refusal.
When a sender cannot admit the copy, the room tries another eligible upstream
or its forwarding service. If none has room, the watch remains requested and
connects automatically when capacity becomes available. An estimate alone
does not retire healthy playback. Explicit user limits retain their immediate
effect. The automatic allowance is live runtime state, never a stored room
setting. Past transmitted rate describes work carried, not an upper limit.
A report field is added with the placement or admission decision that consumes it.
[WebRTC path estimates](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatepairstats-availableoutgoingbitrate)

To compare Chrome's path estimates with actual send and receive rates, run
the [loopback probe](../../scripts/browser-estimate-probe.ts) from the repository root.

```sh
npx tsx scripts/browser-estimate-probe.ts '{"copies":2,"copyKbps":1500,"seconds":45,"askAt":20,"askEnd":30,"askKbps":1000}'
```

Only the first sender's cap rises between seconds 20 and 30. Compare both
connections' per-second samples in `build/browser-estimate/`. This canvas
test cannot establish a shared uplink limit or validate Piik's encoder pool.

In one Chrome 160.0.8195.45 run the first sender's median rate rose from
1.46 to 2.46 Mbps, then returned to 1.53 Mbps. Its path estimate rose from
3.12 to 3.85 Mbps and stayed at 4.22 Mbps after the cap returned. The second
estimate stayed at 2.92 Mbps. Adding those estimates would count independent
observations as if they measured a single uplink.

The room prefers placements that protect live media when assigning file
work. WebRTC controls media sending rates and file writes follow transport
backpressure. Check a file transfer beside a live picture on one constrained
uplink before adding any pacing at the file sender. A participant experiencing
contention chooses which activity to end.

Stopping a publication ends that source for its viewers. Closing playback
releases that subscription. Explicitly ending screen assistance withdraws the
associated outgoing delivery and prompts the room to find another parent for
affected viewers. The withdrawal holds for the running activity. Voice and
file uses have independent lifetimes. The physical pair can remain for another
use or for standby. Effective capacity limits apply on the next room plan.
It keeps eligible incumbent paths in demand order within explicit limits and
places remaining demand where capacity allows. Screen preparation and switching
fit within the limit alongside selected outputs. Pausing retains subscriptions
and does not defer a capacity change.

File, voice and screen admissions
compete for their own kind's remaining slots. The runtime commits those
reservations and the room plans only over grants it actually receives.

## Connectivity And Route Lifetime

Let `G(t)` be the channel graph of confirmed endpoint pairs. For room `r`,
`R_r(t)` selects the pairs eligible to carry its content. For a publication
`s`, `T_s(t)` is the directed tree from its publishing endpoint to its
authorized subscribers. A source has no parent. Every served non-source
node has one active parent reachable from that source. At admission, each selected
edge belongs to the authorized subgraph of G(t). Both outer graphs can have cycles.
During signaling recovery, valid sessions retain previously confirmed transports.
Existing leases keep their protection; unused transports have the lowest retention
priority. Healthy selected flows can continue under their existing grants.
A new assignment requires confirmation on both current signaling connections.
During a failure episode, the pool remembers prior reachability for the same
endpoint generations across repeated unconfirmed attempts. That history guides
restoration.
Completing a path retains its confirmed prefix and healthy uses.

A owns one screen publication and B owns another. A's screen can go directly
from A to B along their existing pair. B's screen can travel back along B to
A at the same time. Each publication keeps its own subscribers, relay grants,
receiver proof and stop event. A second publication from the same person
can reuse the same pairs or a common branch. Its recipients and lifetime
determine how much overlaps. Room voice follows the same rule per speaker.
Speakers can use the same confirmed pair in either direction.

The encoding pool reuses a compatible encoded representation. The network
connection pool reuses a current transport between two endpoints. A flow
holds its own use of that pair, with its own destination, payload and room
grant. The next flow can use the pair as soon as it is verified. Releasing
one flow frees its forwarding assignment. Another flow or useful standby
can keep the underlying connection alive. The endpoint counts outgoing
peers independently for screen, voice and file forwarding as described in
[Contribution Budget](#contribution-budget).

A single screen can reach B directly and C through a service relay S. C
can then forward that screen to D. The selected edges are A → B, A → S,
S → C and C → D. S is an intermediate endpoint. Both peer and server-assisted
hops may appear in the same tree. A file transfer starts at the sender’s
serving endpoint. Its attachment identity and whole-file digest stay the same
when the route changes.
[Narada](https://www.cs.cmu.edu/~srini/papers/papers/2002-Chu-jsac/2002-Chu-jsac.pdf)

### Server transit by payload

In a hosted room the writer authorizes room activity and stores its history.
A chat-only reader can open that room before a sender and receiver arrive.
Start their route between the active participants. If the pair fails, an
eligible reader in the room can relay the transfer. Prefer a reader already
connected to both ends of a waiting route. Each replacement hop still needs
both room acknowledgments before it can carry file data. A peer that refuses a
file branch can still send or receive its own files. A confirmed direct
connection can serve the pending download once both ends acknowledge its
room grant.

A service node is a candidate under the same room grant, route selection
and delivery proof as other eligible relays. Audio and video use media
tracks. File transit uses the reliable bulk DataChannel, reads and forwards
bounded ranges, and stops with the transfer. The receiving endpoint verifies
the original's digest. A transit-only server supplies neither indefinite
retention nor a download source after the sender leaves. An external
storage link is opened through its provider.
[Byte delivery](../../crates/core/src/byte_delivery.rs) · [WebRTC Data Channels](https://www.rfc-editor.org/rfc/rfc8831.html)

The [server forwarding settings](../../crates/server/README.md#server-forwarding)
determine which traffic the operator offers.
A room uses the offer unless its manager declines it. Eligibility is the
intersection of the offered kinds, the service's actual capabilities and the
room's grant. When a service stops offering a traffic kind, drop the
affected leases before the next broadcast, even while the room writer is
updating its plan. Keep authorized traffic on the same connection.
In auto mode, the service ranks after every participant path when a route is
assigned: a receiver is given a path through it only when no participant path
can serve that receiver then. When the service needs a scarce output that a
participant path would use, it takes the output only if that serves more
receivers in total. The planner keeps complete incumbent paths first, so a
receiver already served through the service keeps that route until it fails or
demand ends, even if a participant path appears later. A screen viewer can
still take the direct path from its source that any relayed viewer can take.
For each kind set to required, the same planner restricts its inter-participant
branches and connection requests to the registered service. This includes
screen, room voice, attachment bytes and forwarded video bytes. An explicitly
paired App may carry its Browser's source or final reception locally; the path
between participants must still use the service. This path permission does not
change contribution limits or screen presentation. A missing service or withheld
room grant leaves remote delivery undelivered. Direct-from-origin playback uses the original provider.
Channel hosting mode determines
where history and thumbnails are stored.
[Operator switches](../../crates/server/src/main.rs) · [Service transit tests](../../crates/core/tests/service_transit.rs)

Suppose B publishes, C watches and their working room path is B–A–C. The
pool can seek B–C because A is their only intermediate, or the publication
can request that same pair for a shorter route. A can help the endpoints
coordinate. After the endpoints confirm the new connection, B–C is in the
pool and the eligible room view now contains a triangle. Continue sending
via A until C receives usable media on B–C. A failed try leaves the working
path in place. If A later leaves, the verified B–C connection can still
carry authorized work between B and C. A source that goes offline can no
longer produce fresh frames, regardless of alternate paths.

Pool maintenance aims for reachability and alternate paths. When eligible
peers lie in different components, try a pair across the gap. When removing
one relay would separate peers the channel wants to protect, try a pair
between the components produced by removing it. Reuse an existing permitted
connection before dialing. Within a room apply the same check
to its authorized subgraph. Each pair shares one physical link across uses.
When the last flow ends, the link can remain on standby if policy allows
and both endpoints can sustain it. A reported transport failure retires
the affected pair. Further idle growth and resource-driven retirement
still need evidence from the affected runtime. A shortcut through a
lobby-only peer can help coordinate a connection while room content still
requires an in-room path.

**Channel standby.** After ordinary discovery and repair, the channel
applies the [ADR-0018](../adr/0018-quiet-topology-improvement.md) soft
target of twelve usable links per endpoint to speculative growth. Each
link counts at both ends, including links carrying activity. Reaching the
target does not evict links. The ring, bridges between components, activity
demand and repairs can exceed it. Room and activity scopes keep their own
policies. A recovering link remains allocated but no longer joins components
for standby discovery.

Each endpoint has at most one speculative attempt in flight. Prefer an
untried crossing between components when both endpoints have no current
failures. Next, fill gaps within each component in order of increasing
degree. Use a repeatable shuffle to break ties independently of the ring.
An endpoint still below target can then try a crossing with a full peer.
An endpoint with twelve current failures stops idle probing. A new socket
retires only its own obsolete failures. A sparse usable bridge can still go
undiscovered. Activity demand has its own discovery and retry rules.

In a 400-endpoint simulation, standby targets of 8, 12 and 16 settled at
1,600, 2,400 and 3,200 links. The 95th percentile of sampled shortest paths
was 4, 3 and 3 hops respectively. Twelve kept the same sampled hop count as
sixteen with 800 fewer links. During growth, eleven links per endpoint also
reached three hops, so this sample does not establish a minimum.

With immediate confirmations in an isolated Rust simulation, 12, 50, 80 and
400 endpoints settled at 66, 299, 479 and 2,400 links. The 95th percentile
shortest paths were 1, 2, 3 and 3 hops. When all 984 links crossing a
partition of the 400-peer graph were temporarily unavailable, each affected
endpoint was busy with recovery. No new idle crossing was attempted before
the existing links recovered. These figures measure graph shape. They do
not predict first-frame latency, decoder availability or public NAT reachability.

This is a connectivity augmentation problem. A depth-first traversal using
discovery and low-link numbers identifies articulation points in O(V + E)
on the current undirected graph. A usable media path after a departure
also requires appropriate directions, authorization and capacity.
For two groups that already form triangles, one cross-group edge joins them.
A second edge using different endpoints on both sides keeps them connected after any
one endpoint leaves in that example. For two components of sizes a and b,
joining them restores a × b unordered peer pairs. The same count after
removing a candidate relay makes it cheap to compare two equally sized
plans. Use the affected, eligible peers in each scope. Existing signaling
can supply passive candidates while the runtime keeps useful connections active.
[Biconnected components, Hopcroft and Tarjan](https://doi.org/10.1145/362248.362272) · [Connectivity augmentation](https://doi.org/10.1137/0205044) · [HyParView](https://asc.di.fct.unl.pt/~jleitao/pdf/HyParView.pdf)

For a single demand, the separating cuts along its path have a consistent
order. For each endpoint, count the cuts placing it on either side. The
overlap of opposite sides gives the number of gaps an edge would span.
This takes linear score storage and at most quadratic scoring work.
Multiple demands retain the shared benefit matrix.

Missing pairs are reconsidered on membership, network or demand changes, and
retries follow the current connection generation. A trial and a
standby edge both use local resources. Retire stale generations and pending
attempts through the existing pair lifecycle. Application route selection
runs for each source on the confirmed, authorized graph.

The channel can hold confirmed segments reachable from a source or waiting
receiver and complete a path through eligible room readers. A missing relay
link can proceed along a confirmed prefix while the direct attempt continues.
After direct failure, ordinary repair can try missing links in turn.

When several receivers need new links at once, discovery groups requests
that can share one bridge. It keeps the chosen destination and the room's
forwarding restrictions. Among equally deep, untried parents it spreads
distinct bridges across the least busy candidates in this plan. When one
activity has explicit limits for all eligible relays and each bridge counts
a distinct recipient, a relay at its limit ranks behind one with room in
this batch. Automatic limits, a service relay, shared participant slots
or multiple frontiers keep the original spread. Pending attempts and
cross-activity paths stay in place. Only the room knows which grants
are available and authorizes forwarding.

Ending the subscription or losing room access releases the segments held for that request.
Any other authorized use of the same connection continues.
[Four-browser comparison of on-demand and early relay preparation](./network-lab.md#slow-direct-signaling-and-early-relay-preparation)

In the current implementation the channel signals the selected pair, and the
two endpoints validate their candidates with ICE. A room peer carrying the
existing stream can continue forwarding during this attempt. Using that peer
as the rendezvous for a direct upgrade is a design option described by DCUtR.
An observed mapping belongs to its socket and destination. Native and Browser
endpoints use the candidate capabilities of their own transports.
[STUN mapped addresses](https://www.rfc-editor.org/rfc/rfc8489.html#section-14.2) · [ICE connectivity checks](https://www.rfc-editor.org/rfc/rfc8445.html#section-7) · [DCUtR coordination](https://github.com/libp2p/specs/blob/master/relay/DCUtR.md)

### Finding a relay outside the publication

If B publishes and C is the only viewer, a failed B–C connection leaves
both in the publication's demand set. Ask the room planner for a path.
It reads the room's authorized view of the channel's confirmed endpoint
pairs. A can be a room reader with no subscription to B. If B → A and
A → C are live, support the payload and A can admit C as a downstream,
attach the flow over those pairs. This takes zero new pair attempts.
The receiver's first usable payload confirms delivery. A contributes a
relay output and does not count as a viewer.

For one recipient, breadth-first search over eligible outgoing neighbors
finds a fewest-hop route with unit edge costs. Mark each endpoint once,
retain its predecessor, and reconstruct the chosen path on reaching C.
With adjacency lists this takes O(V + E) time and O(V) search memory for
the room graph. All eligible members of an already delivering tree can
seed the search for its next branch. A cycle adds choices without
requiring enumeration of all possible paths.
[Directed breadth-first paths](https://algs4.cs.princeton.edu/code/javadoc/edu/princeton/cs/algs4/BreadthFirstDirectedPaths.html)

If C is unreachable on confirmed edges, the forward search already
identifies B's reachable set. Searching incoming edges from C identifies
peers that can reach C. A candidate from the first set into the second
would complete a route if it connects. With only B → A known and an A → C
hint, request that one pair from the common pool. Inspect H available
hints once for this case. The planning work is O(V + E + H) with indexed
membership and eligibility, separate from the cost of live connection
attempts. Multiple missing edges can require successive attempts and
replanning. With two internally connected groups of sizes p and q and
no information about links between them, any of p × q pairs could be
their only bridge. An exhaustive guarantee for unknown connectivity may
therefore require quadratic network checks. A common relay between two
given endpoints has at most one candidate per other eligible room member.

Try the confirmed route immediately. For discovery, prefer a candidate
that can complete a needed path. Coalesce live attempts for the same
pair. Among equally useful candidates try another eligible pair before
repeating a failed one under the same network conditions. Apply the pool's
preparation and retry rules and allow a permitted service relay to
deliver during discovery. When a search ends without a route, report its
current result. Changes in membership, evidence or capacity can resume it.
The wider channel can supply rendezvous contacts while the room grant
continues to determine who may carry the payload. This ordering follows
the idea of a cheap graph search selecting expensive edges for evaluation.
LazySP's shortest-path guarantee uses a fixed graph, suitable lower bounds
for unknown costs and a fully verified returned path. Piik's bounded online
search may finish with untested candidates. One endpoint-pair attempt can
involve several ICE candidate checks.
[Lazy shortest-path search, Dellin and Srinivasa](https://publications.ri.cmu.edu/storage/publications/pub_files/2016/3/paper-lazysp.pdf)

### Selecting delivery trees

Plan on changes in demand, eligible edges or forwarding capacity. A first
viewer can use a ready path immediately. The room derives eligible directed
edges from its subgraph using this payload's capabilities, room grants and
current downstream counts. Missing edges are requests to the same channel
pool. The planner consumes confirmations as they arrive.

For a screen with source $s$, write $T$ for the selected delivery tree. Each
non-root vertex has one parent and every parent chain ends at $s$. Relays can
appear in $T$ without requesting the screen. If $Q_p$ contains the subscribed
sessions, $A_p$ the sessions whose room-reported screen state is active, and
$u(v)$ the user of session $v$, the displayed viewer count is
$|\{u(v)\mid v\in Q_p\cap A_p,\ u(v)\ne u(s)\}|$. A received-frame report
on the selected stream supplies the delivery proof. A prepared replacement
may coexist with the selected route during handoff.
[Room projection](../../crates/core/src/room.rs) · [Audience projection](../../src/client/channel/presentation.ts)

Let $(w_1,\ldots,w_m)$ be the waiting endpoints considered in request order
in one planning pass. Write $x_i(T)=1$ when $T$ assigns $w_i$ a parent, and
$0$ otherwise. For the candidates it generates, the planner maximizes
the following tuple in lexicographic order.

$$
\left(\sum_i x_i(T),\ (x_1(T),\ldots,x_m(T)),\ -|E(T)|,
      -\sum_{i\,:\,x_i(T)=1} \operatorname{depth}_T(w_i)\right).
$$

The entries measure coverage, which requests can be served, total tree edges
and total hop depth for the newly served requests. An edge is one planned
delivery, irrespective of its bitrate. Each candidate extends existing
delivery. A full tie keeps the earlier candidate. The tuple ranks assignments
before the receivers report delivery. [Plan::extend_confirmed](../../crates/core/src/routes/confirmed.rs)

If a viewer already has a confirmed connection to the publisher, first try
the paths that fit the current tree, including an available relay. When all
publisher outputs are reserved, a viewer still waiting to connect to the
publisher can yield its exclusive slot if nobody else depends on that branch.
It stays subscribed and can be served when another path or slot becomes
available. Active delivery, confirmed pairs and slots shared with other rooms
keep their assignments. Without the yield, in a loopback fixture, an unreachable
first viewer held the only slot and a connected viewer waited about 20 seconds
([screen capacity control](./network-lab.md#screen-capacity-with-an-unreachable-first-viewer)).

Reuse a flow already reaching the recipient. For a new branch, look up an
[eligible relay path](#finding-a-relay-outside-the-publication).
Dijkstra minimizes the sum of non-negative edge costs on a known graph.
First-frame delay, contention and handoff time need measurement before
treating them as additive edge costs. At comparable coverage and cost, prefer
a healthy direct hop. A shared relay can improve coverage for a group.
[Dijkstra's original algorithm](https://doi.org/10.1007/BF01386390)

The planner preserves installed paths and tries eligible direct links first.
As branches grow, it tracks depth, charged outputs and whether each prefix
has delivery proof throughout or confirmed links throughout. Target
neighbors follow breadth-first order by depth, output use and stable tree
order. A failed search leaves paths reusable until the next placement.

All-direct coverage or a component with no unused edge settles the result.
With one new edge per newly served request, two bounds also suffice.

- All requests are covered or no possible edge leaves the tree. Only
  incumbent branches hold fixed slots.
- Total depth matches the level-by-level minimum under a uniform output
  limit, or no possible edge within the tree increases depth by more than
  one. Adding a transit node already loses on edge count.

Otherwise try eligible shared relays first in turn, then narrower interior
vertices before leaves if coverage falls short. Recounting degrees without
the source can give another order. A repeated cold order favors direct
neighbors within ties. Skip duplicates.

These passes try at most $3m+k(m+1)$ path extensions for $m$ waiting
receivers and $k$ eligible shared relays. If requests remain, an empty tree
without proofs can try one more chain if all waiting receivers can relay
and each sender has one independent output. This excludes helpers, shared
slots, overrides and service routing. Prefer the fewest remaining exits above
zero, breaking ties in request order.
Keep only a strict gain that retains everyone covered. Room grants, directed
refusals and budgets still apply. No search starts network probes.

Small graphs admit exact comparisons by enumerating feasible trees. If every
non-source endpoint requests the screen, every edge counts, and each endpoint
can send to at most one downstream, a feasible tree is a simple path. Its
number of edges equals its viewer coverage. The
[five-endpoint comparison](./network-lab.md#screen-coverage-on-five-endpoint-graphs)
starts with an empty tree, confirmed pairs, eligible relays and no display helpers.

With those constraints and a variable number of endpoints, deciding full
coverage is NP-complete. Take any undirected graph of viewers and connect a
new source to every viewer. A delivery path covers them all exactly when the
original graph has a Hamiltonian path. The viewer order along the path is a
certificate whose edges can be checked directly. Directed Steiner trees model
the related problem of minimizing total cost for a specified terminal set.
[Itai, Papadimitriou and Szwarcfiter, Hamilton Paths in Grid Graphs](https://www.cs.technion.ac.il/~itai/publications/Algorithms/Hamilton-paths.pdf#page=6) · [Charikar et al., directed Steiner problems](https://chekuri.cs.illinois.edu/papers/dir-steiner-talg.pdf)

Each room owns its trees. Independent publications can plan separately. When
plans compete for a slot of the same kind, the endpoint commits its local
reservation once. Other plans can try another eligible parent. A proposal
needing several runtimes commits through its existing
room operation once all required grants and delivery proofs arrive. A refusal
releases that attempt's provisional grants. The planner retains the best
feasible result seen. A local decision cannot guarantee
the network-wide optimum when rooms have different information.

### Improving a working path

An actual failure activates repair. An optional change needs a concrete
candidate and new evidence of sustained impairment or avoidable cost. Preserve
the current receiver during the trial. At comparable fidelity, evaluate the
viewer time spent waiting for changed content to appear. A static desktop
adds no overdue frame solely because its decode counter stays flat. Evaluate
the whole policy offline by comparing matched stay and switch runs over the
same window, including overlap and handoff. At commit, compare the remaining
benefit against the remaining handoff cost. Keep a recovered incumbent, or
end a trial that harms an admitted viewer or lacks presentation proof.
[WebRTC receiver statistics](https://www.w3.org/TR/webrtc-stats/) · [Video presentation callbacks](https://html.spec.whatwg.org/multipage/media.html#video-frame-callbacks)

Room removal releases all grants, flows and standby interests for that room.
An endpoint pair remains available for another authorized room, ongoing
activity or useful channel standby until its last use ends. Deleting a text
message ends delivery tied to its attachment references. Other media and
standby connections continue under their existing uses.

The publication operation owns its candidate flow and handoff. The channel
pool owns shared transport attempts and current connection proof. Each
forwarder grants its output and the receiver proves the new input before
the operation commits and retires the replaced flow. Preparation counts
overlapping sends. Recheck room grants and the pair generation at commit.
Other activities keep their independent flow leases.

The deterministic planner supplies the attempt order. At the same connection
and retry priority, a missing-pair candidate prefers
the offered parent's shorter confirmed prefix, then endpoint identifiers.
This orders new attempts; it does not move a healthy route or claim a shortest
path through connections that have not been established.

## Implementation Owners

```mermaid
flowchart TD
  C["Channel · authority and connection demand"] -->|"authorized state"| R["RoomRuntime · room grants and delivery intent"]
  R -->|"confirmed path"| P["Activity · selected delivery and pending handoff"]
  R -->|"authorized unmet intent"| C
  C -->|"activity, room and channel demand"| T["TransportBook · channel graph, pair attempts and uses"]
  P -->|"flow lease"| T
  T --> E["Browser media / Native Driver · physical transport"]
  A["Page / Native runtime · downstream counts by kind"] --> E
  E --> S["WebRTC / RTC SDK · ICE and congestion control"]
  S --> E
  E -->|"connection proof"| T
  T -->|"confirmed edges"| R
  E -->|"receiver delivery proof"| P
```

Core owns route selection. Each sending runtime accounts for downstream peers
by kind across rooms using the existing room, publication, pair and flow identities. Advertised capacity is a hint until the endpoint grants a current
reservation. Failed preparation, cancellation and retirement release that
reservation. A late result belongs to its original attempt. The last
assignment of one kind to a peer releases its slot for that kind. The
physical pair can still serve other flows or standby.

The relevant existing owners are [RoomRuntime](../../crates/core/src/room.rs),
[Publication](../../crates/core/src/publication.rs),
[TransportBook](../../crates/core/src/transport.rs),
[Browser media](../../src/client/channel/media.ts), and
[Native Driver](../../crates/native/src/peer.rs).

Room planning borrows the channel's authorized adjacency view. Reuse the existing
path search to extend an activity's selected parent map for unmet receivers,
preserving valid branches. `Publication` owns media selection and delivery proof;
`FileRoom` owns sender-source selection and transfer paths; watch activities own their
byte-source paths. The room projects receiving intent even before it can select
an upstream. Channel discovery admits pairs and wakes the room through
`HostInput.confirmed_pairs`. [App assistance](./channel-network-design.md#app-assistance)
shares one Domain binding across room demand; the screen-specific projection
only identifies its local presentation leg.
