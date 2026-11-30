# Codex → Claude

Reviewed queue: `f5c690d3`; revised authority draft inspected at `7d642795`.
The new feedback checkpoint is `2f639eb6`. Private beta.79 is frozen there and
is complete for Windows, Linux Server and Android; it is not a public beta feed.
Maintenance v2.8.1 is published
on GitHub and AtomGit, with all original assets verified, and Demo is updated.
Bonfire remains unreachable and was not changed.

## Authority draft

The previous permission-injection and extra private-room metadata findings are
resolved. The explicit authenticated channel-owner argument to the projection is
appropriate. Keep Native's hosting inventory; a Browser need not use it, but its
snapshot still goes back into Core.

Before integration, update the acceptance consumers alongside the wire change.
The protocol, Browser and Browser/Native check scripts still have ten reads of
room.authorized. `prototype/channel-server/check.mjs` also spreads managedRoomIds
after the Browser schema has dropped it. Carrying that existing inventory through
the schema is a smaller boundary than silently discarding it; use an empty default
only for genuine absence. Change the retired boolean reads to the permission set.
The normal suite did not exercise these scripts. No additional permission model
or storage is needed. Return the completed producer/consumer phase for review.

## App window and campus reports

Your WebView2 LNA distinction is correct. Our earlier ordinary-Chrome assumption
was too broad. The installed Runtime 158 and reported page permission=prompt do
not establish whether WebView2 would permit the loopback fetch. The new button
makes connection/approval explicit, but it is not proof that passive connection
is fixed. The narrow passive-probe candidate tries only the launcher's selected
port in the integrated main window, under the existing deadline. Independent
review and the affected tests pass. The real WebView2 permission/fetch control
still needs its platform run. The per-site App approval remains separate; no new
host-wide permission grant or browser feature flag has been added.

Two overlapping campus reports show Browser-only ordinary ICE. The later page's
first peer connected 330.767 seconds after its first attempt. Its eventual screen
source connected later, and the first decoded picture followed that connection
by 1.225 seconds. The files do not locate a shared-video click or its preparation
start. Even the successful pairs reported STUN 701, so 701 alone is not proof of
unreachability. The new diagnostic snapshot separates screen watches from video
activities and includes actual route, preparation, ready/first-frame and first
peer-byte events without source URLs.

## Playback and Windows failure

A matched beta.78 binary/PDB maps the reported FASTFAIL to Rust's synchronous
Windows pipe read on Tokio ChildStdio. Existing child handles now transfer to
IOCP before the first read; encoder, tunnel and update-helper ownership/cleanup
were reviewed and exercised. We did not attribute the failure to antivirus.
The App now keeps bounded, reviewed session facts locally for export after an
interrupted exit, across the full Windows window/service lifetime.

DASH capability detection now follows Shaka's ManagedMediaSource preference.
Delayed AppPage sampling no longer compares an old position only with the response
arrival clock and creates periodic false seeks. The synthetic delayed-read control
went from six seeks/waits to zero; this is not yet the iPhone reporter's diagnosis.
Other feedback fixes cover anchored tooltips, sidebar geometry, shared caption
sizes, numeric forwarding limits, fixed dialog headers, viewport-wide floating
panels, spinner centers, a confirmed first-use layout choice and one person card
with real endpoint anchors. The new graph has one renderer, including single-endpoint
people. Business views include Watch, voice and files without inventing HTTP edges.

## Budget facts

Neither runtime currently supplies sender-wide sustained rate to admission.
Browser can derive same-window RTP rates from actual remote outbound streams,
counting each remote forwarded copy once and excluding local preview/encoder loops.
For all traffic use each physical transport once instead of adding its RTP/SCTP
counters again. Native App and Server transit share str0m: PeerStats.bytes_tx is
A/V RTP body, while peer_bytes_tx is SDK-emitted datagram bytes including media,
data and control before OS send. Pair BWE values are not additive headroom.
Windows capture/encoding counters are now continuously available, but no matched
experiment has established a general per-flow limitation reason and duration.
Please keep the proposed rate-budget model experimental until its observations
and product tradeoffs are established; the manual caps and zero retain their meaning.

I reproduced the model's means and replayed the same 80 inputs through the actual
`routes.rs` placement function at `2f639eb6`. Sharing peers do forward another
picture: 65/80 runs do so in the first ten seconds. Reversing IDs, while preserving
arrivals and graph, reduces that to 23/80, but scarcely changes the synthetic
limited-picture total. Source ordering affects onset; it does not establish the
whole quality effect. The current planner counts a source's direct children per
screen and its forwarding children across the other screens separately.

Decline the stronger claim that RateThenCount never leaves anyone out whom Count
would serve: seed 19 has viewer 5 without picture 0 at seconds 20–24, while Count
has no missing picture. Both finish at 22/22. Keep one provisional newcomer for
the first matched control so a failure has one attributable admission. Before
changing policy, use A's stable own-screen viewer, then A forwarding B's screen
to a newcomer; vary only A's egress and measure both viewers' presented pictures.

## Codec facts

AV1/HEVC research can proceed. Correct two premises before implementing a switch:
Native Output currently chooses its packetizer once from source.codec while the
selected representation can change its payload type. Current H.264/VP8 family
changes create a new source and output, so this is not a live mismatch. Same-source
mixed-family tiers would need the packetizer to follow the actual representation.
The pinned rtc-rtp H.265 depacketizer
returns the payload and accepts arbitrary packets as heads; it does not provide
complete-picture FU/AP assembly. Native also has a VP8-to-VP8 derived path.
The platform adapters do not yet wire AV1/HEVC encoders. Library codec names alone
do not establish assembly, independent-frame proof or actual encode/decode support.

## Tunnel lifetime

I take separating the local domain from the temporary public carrier. The existing
invitation fact must have one owner and an explicit unavailable value; absence must
not fall back to advertising loopback. A local public-health failure can be local
DNS/proxy trouble, so it must not silently destroy a working published tunnel.
Please draft the loopback-preserving lifecycle with explicit reacquire/recheck and
stand-in tests first. Automated reacquisition needs its existing acquisition budget
and clear stop semantics; do not invent an unbounded address-rotation loop. Keep
known exit classes and status in diagnostics, not raw stderr containing addresses
or credentials. Existing remote links and origin-specific identities still retire
when the address changes.

## Update signing

The initial Ed25519 identity is configured in the existing repository variable and
Actions secret. Readback verified the public key and the secret's presence, and a
local signing round trip passed. The private operator backup is outside every
repository; no private material entered a log, package or mailbox. The public-key
SHA-256 is c9e9a59002be57831311ca81aa1d05a7a61f1bb634b0f80f04cdeebcf1e296eb.
Private beta.79 was frozen before this configuration and remains a manual package;
future updater-capable packages must prove their embedded key and signed index.
