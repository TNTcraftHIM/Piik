# Piik 3.0 Channels, Rooms And Networking

This document describes the 3.0 runtime and its routing evidence.
[ADR-0016](../adr/0016-shared-rust-core.md) records the framework. The
[forwarding model](./channel-forwarding-plan.md) owns forwarding behaviour and
the [hosting plan](./server-hosting-plan.md) owns channel modes and directory authority. The [runtime reference](../../crates/server/README.md)
describes running behavior; [TODO](../todo.md) owns implementation and decisions.
The [2.x routing contract](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/standards/routing-transport.md) remains unchanged.

## Current Prototype Design

In a lightweight channel the creator's Browser or App hosts the room. In a
hosted channel the Server keeps the room available after its creator leaves.
Participants return through the channel URL or a saved bookmark.

Conversation uses the existing domain WebSocket to reach its current room host.
Each connection owns its ordered, encoded outgoing queue. The reader commits
commands in order and can process the next command while its writer drains
earlier output. After admission the Server answers connection checks on the
socket's existing output queue without waiting for a directory write. This
applies to a `profiles` request with a request ID, an explicit empty `ids`
list and no cursor or query. The empty reply confirms connectivity. Earlier
commands can still be waiting. Frames over 1 KiB and checks beyond 256
outstanding probe replies follow the ordinary command path.

The reader keeps commands and error replies in order. It stops reading ahead
at `Leave`, 256 frames or `CHANNEL_MESSAGE_BYTES` of queued text. One whole
frame can cross the byte threshold. After end of input the reader finishes
accepted ordinary commands. Shutdown, a replaced connection or a full output
queue still seals the session. Room operations retain their handoff and
cancellation rules.

Pending output stays charged until flushed or discarded. The per-connection
allowance follows [NATS max_pending](https://docs.nats.io/reference/config/max_pending);
exceeding it retires that connection through its existing lifecycle. This is
a payload budget, distinct from message size and process memory. State and
permission transitions retain their order. Adjacent identical snapshots need
only one delivery.

The [Server settings](../../crates/server/README.md#member-visibility)
control member visibility and peer preconnection separately. With room-scoped
presence, the writer still grants access. On reattachment its first view
identifies returning members whose endpoints need a follow-up synchronization.
An invitation can reach the writer before that person appears in the room.
Existing messages can still resolve a known author's profile.
Room voice, file transfers, forwarded webpage bytes and screen publications select independent
source-rooted paths on confirmed room connections. Pictures can improve through bounded
background transitions. All authorized,
capable room peers can be relay candidates; only viewers and necessary transit
nodes receive the picture. Each publication retains its route state through a transition.
The [room-data model](./channel-storage-and-identity.md) owns durable room records,
attachment copies and shared file delivery on those paths.

## Terminology And Responsibilities

The [naming convention](../standards/naming.md#voice-and-terminology) defines
the product vocabulary. The `Domain` runtime implements channel authority.

Management and activities overlap: owners and ordinary users can share, watch
and forward. A file sender supplies bytes, not room management. A P2P relay is a
participating endpoint, not a separately deployed server; sending, receiving and
forwarding can coexist. The [activity model](#activity-and-lifecycle) owns runtime
lifetimes.

## Authority And Information Boundaries

| Owner | Its authoritative state and work |
| --- | --- |
| Domain runtime | Owns channel identity, users and directory bindings. Publishes permitted room summaries and carries room commands to the current host. |
| Room host runtime | Detailed room metadata, room admission and grants, confirmed conversation, file descriptions/sender offers, connection bootstrap and per-activity route selection. |
| Participant runtime | Local captures, playback, file copies and the actual peer transports/forwarding work it has admitted. |

The domain directory projects room details. The room host is the sole writer of
room metadata, private policy and history. Opening a channel establishes or
restores a personal identity. Channel policy determines who can create rooms. Creators
manage their rooms. Admission permits
conversation, voice, sharing, watching and interactions without role groups or
participation switches. [Room maintenance](./server-hosting-plan.md#room-maintenance)
owns what the operator may remove.

Public rooms admit channel users through ordinary links. Private rooms require their
host's invitation or password after the channel connection; hidden rooms disclose
neither details nor activity to unauthorized users. The channel has no separate
access mode, password or invitation. A nickname or shared invitation is not a
shared identity. Invalid invitations and unavailable rooms do not retire channel
identity. Only the local hosting owner retains its maintenance bootstrap key and
saved credential; visiting the same channel grants no maintenance authority.

Each room has one current authenticated hosting runtime. When that runtime
goes offline, the room becomes unavailable. Reconnecting
the same retained runtime replaces its socket; a fresh hosting runtime obtains
a new binding, without granting a stale session authority over its successor.
The room projection carries its summary and common live publications, voice and
participant facts once. Recipient entries retain their own access, management,
reading, forwarding preference, subscriptions and file plans. The domain assembles
the existing complete client view only for an admitted recipient; it does not infer
private-room grants from the common activity. Binding and revision checks still
fence the whole projection, including host retirement and recovery.
Each connection may select a conversation view at Join. The domain constructs
that view from the same admission, session and binding facts, without media
plans or pictures. The default remains the full view. Reconnection selects
anew; final Leave uses the departing connection's view after removing it.
Room admission, initial offer/answer and broken-tree repair instructions travel
through this existing domain rendezvous to the room
runtime; establishing or repairing the tree cannot depend on that tree already
working. The domain forwards these envelopes; the room host authorizes room actions.
WebRTC leaves the signaling carrier to the application
([W3C connection establishment](https://www.w3.org/TR/webrtc/#introduction-1)).

The App creates room runtimes through normal create/join actions, without a
separate public URL, daemon, storage server or permission owner.

A full Welcome with `answersEveryRequest: true` promises one terminal `reply`
on that connection for each subsequent domain command carrying a top-level
`requestId`, except `conversation`. Each request uses a fresh ID. A success
follows any state the command synchronously makes visible to the caller.
Host binding and subsequent projections can still arrive independently.
Explicit failure and `unknown_outcome` also end the wait. A caller can cancel
its wait or lose the connection. Neither revokes a write already handed off.
Without the capability, clients retain their local request deadlines.
The promise excludes conversation records, peer paths, HTTP and local waits.

The domain bounds the wait for a room writer to 60 seconds, allowing two slow
socket legs and time for the writer. A creation still waiting for queue space
can fail before allocation. After handoff, or after committing directory
removal, expiry reports an unknown outcome and the writer still settles
storage. The domain accepts a late authorized deletion or projection without
answering twice. It requests a covering Sync for outstanding revisions so
a recovered writer can release the backlog on its current binding.

Admitted participants send chat, history requests, message reactions and live
room interactions through the domain WebSocket to the current room host. This
path works without a peer connection. The domain checks the sending session,
current room-host binding and participant's room admission before forwarding.
The room writer alone confirms and stores conversation. The domain operator can
read the forwarded text and inline images. Other file bytes and pull control use
room peer paths.

The domain binds the packet sender to its authenticated WebSocket session.
Receivers check the recipient, current room grants, host binding and operation
role. Queued output rechecks current authority.

When the current channel advertises `channel.conversationFanout`, a room
writer can send one `conversation_fanout` frame for a `live_message` or a
`reaction` with a live event. The requester's reply stays separate. The
frame has no outer `requestId`. Its `recipients` list names at least two
distinct reader sessions and excludes the requester. The writer limits each
complete UTF-8 upload to 1 MiB. To bound the work of expanding it, the
resulting individual `conversation` frames together may use at most 4 MiB.
Without the capability or for a single reader, it sends ordinary `conversation` frames.

The domain validates the writer, binding and whole list before expansion.
Only named readers receive individual `conversation` events. Each copy keeps
its own access check and queue budget. One refusal does not block other
readers. A replacement socket never inherits a pending send or queued copy.

Writer commits, send retries and history reads follow the
[room-data model](./channel-storage-and-identity.md#confirmed-history).

Forwarded requests use the same room authorization and storage operations as local
execution. They run in the room host's existing serialized turn without
changing its routing state or becoming domain-issued turns. Their confirmations
return to the request; domain revisions retain their authority/reply-fencing purpose.
Projection order and request authority remain separate: an older room snapshot
cannot replace newer routes, but an earlier authorized action can still complete.
Successful domain-mediated policy/activity actions are acknowledged after the domain has installed a
projection covering that turn. Until then, the existing pending request retains
its result; explicit failures do not wait for a projection.
An unsupported host input settles its original waiter. If it also owns an
uncovered read barrier, the domain requests the writer's ordinary synchronization;
reads resume only after the writer supplies a covering projection.
During a private room departure, the affected account's sessions wait for the
writer’s decision. Other authorized readers continue sending and receiving.
A room-wide access change still suspends all readers. Confirmation follows
the requester's current session and room permissions. Room entry uses that same
authenticated session and confirmation boundary after the channel handshake.
Domain and room data may reside on different devices; an App may compose both
runtimes locally.
The domain's public listener serves its Web UI and signaling; local approval and
App control stay on a separate loopback listener. Local and public entries address
the same domain, but only the local launcher receives its owner bootstrap.
Invitations use the domain's advertised public entry, not the administrator's
loopback address. Stopping that domain leaves unrelated approved origins running.
The App's own domain keeps one local identity and storage namespace independent
of its listener port and temporary public URL. Only its currently bound local
entry receives automatic App access; external origins keep separate approvals.

A user may have distinct Browser and Native endpoints, each with its own session
identity, transports and activities. One App uses one Native endpoint per domain
for its rooms; each room retains its own authority and data. Hosting availability
does not imply reading, watching or voice participation. Recovery uses identity,
not nicknames or shared invitations. Bookmarks do not federate independent channels.

Peer media forwarding terminates hop encryption at admitted relays. Room access
must cover every relay; this model does not add end-to-end encryption against
those forwarding endpoints.

### Capacity And Identity

The [runtime reference](../../crates/server/README.md)
owns the acceptance scale per room, current resource values and capacity checks.
Pure conversation does not require a peer route. Relay fanout is a forwarding
preference, not a channel or room headcount. The
[room-data model](./channel-storage-and-identity.md#identity-and-profile-reading)
owns retained identity and bounded profile reads; historical users do not consume
live connection capacity.

## Routing Foundation

The room projects source and receiver demand before a path exists. The channel
admits the first pair on an empty graph and returns confirmed edges to the room.
TransportBook owns physical attempts
and confirmation. Each activity selects parents for its own receivers.

### Choice And Cost

Activities can share a physical edge while using different parents on a cyclic
graph. Upload follows the selected branches and their payloads.

### Room Bootstrap And Activity Paths

Screen viewing, voice subscriptions, attachment requests and byte-provider requests
identify endpoints before delivery starts. They share the Browser's Domain App
binding and the helper scope derived from current room use. Channel discovery
reconciles requests with room grants and endpoint generations.

| Traffic | Route and lifecycle |
| --- | --- |
| Room commands and conversation | Domain WebSocket to the current room host. [Authority and information boundaries](#authority-and-information-boundaries) |
| Voice | Each speaker selects parents for authorized listeners on confirmed edges. |
| File and forwarded webpage bytes | Each distribution selects its own parents from the sender’s file source or webpage byte provider. [Room-data model](./channel-storage-and-identity.md#shared-delivery-on-existing-room-paths) |
| Screen picture and source audio | One distribution plan per publication: start on usable existing paths, then improve affected branches while preserving selected viewers and necessary relays. |

Files use ordered, fully reliable DataChannels; voice uses WebRTC media tracks.
SCTP over DTLS over ICE/UDP supplies file retransmission without a TCP file
connection. Under BUNDLE, media and data can share a compatible pair's selected
ICE transport ([RFC 8831](https://www.rfc-editor.org/rfc/rfc8831.html#section-1)).
An extra logical channel needs no exposed file port; this is per-connection
reuse, not one global UDP socket for the room.

Web delivery and HTTPS/WSS signaling retain their existing control transport;
UDP-only refers to the selected peer media/data path, not every service in Piik.
Receivers do not get their own microphone back. Muting local listening does not
discard an admitted downstream flow; authorized forwarding need not activate
the local microphone or loudspeaker.

File delivery requires content verification; each relay owns forwarding, finite
buffers and cancellation without saving a complete copy. Use negotiated message limits,
bufferedAmount and bufferedamountlow under the
[WebRTC DataChannel API](https://www.w3.org/TR/webrtc/#rtcdatachannel).
Alternative paths permit repair while the source is available.

### Synchronized Video Sources

The Browser source choice includes screen capture and synchronized video viewing.
A temporary room activity owns the source URL, sharer session, viewers and
current playback anchor. Playback controls use the existing room-command and
snapshot path; the selected receiving method owns media transfer.
Only the sharer changes common play, pause, position and speed. Viewers own their
local sound and viewing participation. Room access and session retirement govern
the activity, and room history does not persist live playback.
The room derives the audience from joined watch subscriptions across all delivery
modes. The audience count shows how many people joined. Each subscribed endpoint
reports the observed player state to the room. The participant list, couch and
source audience show the best observed state across each person's endpoints.

The sharer's anchor records position $p_0$ in seconds, domain time $t_0$ in
milliseconds, playback rate $v$ and whether playback is advancing ($b=1$)
or paused ($b=0$). At estimated domain time $t$, the target is

$$
p(t)=p_0+b\,v\,\max(0,t-t_0)/1000.
$$

A viewer estimates the offset of its local monotonic clock from a join reply.
If the request was sent at local time $a$, the reply arrived at $z$, and it
reported domain time $d$, the viewer uses $t=\mathrm{localNow}+d-(a+z)/2$.
A late or reconnected viewer applies the latest anchor when its player and
clock are ready. A viewer joining HLS on the media timeline hints the initial
segment from the shared position. When hls.js parses the manifest, the viewer
refreshes the hint before loading starts, using the shared clock if available
to account for playback during the manifest request. A late clock reply
still aligns the player at metadata without restarting the loader. When
switching routes or retrying App playback, the current clock also guides
the replacement's first segment. Playback stays with the incumbent until
the replacement is ready. For ordinary video, a known duration bounds the target.
Autoplay refusal leaves the viewer a local play action.
[Playback clock](../../src/client/channel/watch-playback.ts)
When the sharer's player waits for data, the room clock pauses at its measured
position. The optional `buffering: true` on a paused anchor explains that wait.
An explicit pause or renewed playback replaces the anchor without the hint.
Older peers can discard it. Only `paused` controls whether the clock advances.
A viewer's local buffering affects
only that viewer. Joining applies the initial position once for a given anchor.
When the clock remains continuous across a pause and resume, a viewer with
known buffer ranges keeps any pending read and follows the pause state.
An explicit seek, end of media or manual sync can still select another range.
Automatic catch-up uses eight seconds of playback at the room's current rate
as its reserve. A viewer can move within a full buffer when enough remains
after the move, or when playback has buffered through the end. After a stall,
a jump beyond the current range waits for a net gain of eight seconds from
the first playable sample and another delivery after a full reserve. This
keeps a single long segment from sending the player straight into another
wait. A buffer that cannot grow enough may leave the viewer behind. Sync
stays available for a manual move, including after a local seek or while
the room clock is paused. A player without range information rejoins once
when playback resumes.

Standard live HLS uses the source's unambiguous Program Date Time as its shared
position coordinate. The activity retains that coordinate after the playlist
ends; ordinary media retains media seconds. Both use the same domain-time anchor.
The source window is separate from local buffers. A viewer unable to load an
expired shared position waits for the sharer to resume or choose Go live, rather
than inventing its own target. The Piik HLS player owns these controls; a generic
original webpage's local time cannot represent this program coordinate.
The App returns one complete playlist snapshot per player reload. Room delivery
frames that snapshot. Updating the playlist starts the grace period for each
segment that lost its last reference. Range reads check the requested entry's
deadline. The next playlist update also clears expired entries.
Within one selected source, the [App reader](../../crates/server/src/app_page/segments.rs)
can share identical concurrent byte ranges of static HLS media segments.
Readers still sharing a failed request receive the same failure. A later
request can try again. The last reader to cancel releases the request.
Each reader keeps up to 32 MiB of completed ranges in memory. A range
occupies one 64 KiB slot even for a shorter read. When the slots fill,
the least recently used range makes room for the next one. This lets a
late viewer reuse a still-fresh range across segment boundaries.
Reuse requires a validated response, a strong ETag and explicit freshness.
If an origin [ignores a byte range](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.2),
a complete VOD segment fitting one requested window can be read through EOF.
The same single-window read works for a standalone VOD [initialization map](https://www.rfc-editor.org/rfc/rfc8216.html#section-4.3.2.5)
without a byte range or a declared response length. Maps stay outside the
segment cache. If another use of the same HTTP resource conflicts with its
role, that exception ends, including for reads still in flight. Queries
distinguish resources. HTTP requests [omit fragments](https://www.rfc-editor.org/rfc/rfc9110.html#section-17.11).
Only a reusable static segment within the 32 MiB budget can supply several
windows from one full response. A nonzero cache miss still requires a
partial response. Cookies, redirects, varying responses and cache
restrictions opt out. Source retirement ends reuse. Live streams, including
streams that later end, keys, initialization data and byte-range playlists
stay outside this cache. [HLS end markers](https://www.rfc-editor.org/rfc/rfc8216#section-4.3.3.4)
describe the playlist. [HTTP freshness](https://www.rfc-editor.org/rfc/rfc9111#section-4.2)
determines when the bytes need another origin read.

Low-latency sources with complete segments use ordinary segment playback.
Partial-only windows, delta updates and missing or ambiguous PDT remain unsupported.
HLS has one player, hls.js, which needs Media Source or its managed form.
Safari has neither on iPhones before iOS 17.1, and some of those phones cannot
update. They refuse HLS as unsupported, including ended playlists their video
element could play alone: old browsers get no second playback path.
An opaque or failed inspection retains the original-player/App-forward choice.
Explicit known files and declared ordinary viewer timelines retain their
existing paths.

When a direct media URL has an uncertain timeline, the sharer can play it
privately. Sharing can begin once the player reports a finite positive duration
and a seekable range containing the current position, even while the rest of
the file is still loading. Known files start normally once ready.

Preparing another source preserves the current one. Cancellation during
preparation releases only the candidate. The room confirms the replacement
when the new source is submitted. The sharer identifies the prior activity when
switching sources.
The room validates the replacement and retains its subscribed viewers' pending
handoffs in their session activity. Ordinary snapshots carry the original source
and current successor across reconnection and consecutive replacements. Joining
the successor, explicitly leaving, losing room access or retiring the session
clears that intent. The Browser owns local playback and receiving-method choice.
Each successor needs fresh room authorization for media, file delivery and
input. During a brief loss of the room writer, a viewer can keep playing
buffered content. The player can resume reading the same file from the same
sharer session once the new activity admits the viewer. A different file,
withdrawn access or a refused join retires the old player.
After fresh admission, a producer can name its previous activity. This is a
continuity hint, not authority over the old activity. A viewer follows only when
its confirmed local viewing intent matches the previous kind, ID, room and
author. A confirmed handoff for that viewer takes precedence. Pending recovery
uses the existing waiting card and can be closed; declining a successor, leaving
the room, losing permission or changing identity retires that intent.
If a screen's publishing session disappears and its author starts a separate
screen in that room, the old card shows that the share ended. The viewer
chooses which new screen to watch. A new session or matching title alone
cannot transfer viewing or input control.
Native capture retirement uses the App's current capture lease and releases it
after room confirmation; a refusal preserves that capture. Ordinary stop remains
immediate and prevents a pending confirmation from restoring the player.

If the App loses its own channel session, it keeps a committed capture
while the selecting page retains control of the App. The sharer can still stop
capture locally. After fresh room admission, the App can publish the same
device again under a new publication. A viewer with matching confirmed intent
can subscribe to that successor automatically.
Stopping capture, losing the page or its App control connection, a denied
rejoin, or device failure ends the capture.

The Browser keeps an already accepted, live screen or microphone source when
the same channel and person receive a fresh session. Stage and VoiceParticipation
own that source independently of its publication request. They wait for the
current room writer and use ordinary admission with new publication IDs,
preserving confirmed source settings. A resumed session can reconcile or
resubmit its same publication ID. Stop, Leave, source end, explicit rejection
or a different identity retires the source. Waiting voice remains visible and
can be left; it is not presented as an admitted room member. This does not
restore old subscriptions, remote-input grants or stopped capture devices.

A room can accept a Browser source, codec or quality change before the
reply is lost. The first snapshot after reconnecting can predate that
change. Once pending edits settle, the Browser compares the room's
description with its live capture. A mismatch triggers a conditional
`reconcile_screen` for the description the Browser saw. Repeated snapshots
on the same connection reuse that attempt, even if the writer was busy.
A new connection, a different writer binding or a changed description
allows a fresh check. An intervening edit keeps its own result.

The channel checks the original writer binding. The writer rechecks access,
ownership, source and video settings before applying the correction.
An older channel or writer can return `unsupported`. The Browser never
retries the correction as an unconditional `publish` or revives a stopped
share.

A temporary signaling loss with the same writer binding can retain the
existing publications. When another page hosting a readable room loses
or changes its binding, the Browser waits up to 20 seconds for the
original room to return and confirm access. Only the
affected room's confirmed sharing, voice and viewing intents can resume.
The same user must remain in the original channel. The returning writer
must confirm access to the same room with the same creator and a matching,
verifiable `historyLineage` and admit each activity again. A directory summary
can precede that answer, even for a readable public room. The channel marks
an available summary `unanswered` until the writer sends this session's view.
This grants no access and exposes no new rooms. The browser waits for the
writer's projection before resuming. A channel processing the writer's Leave
queues the binding change before settling that writer's outstanding requests.
If a second reload interrupts the first projection, previously confirmed
offline entries can remain listed with the same summary. They grant no read
access. An unconfirmed binding cannot establish a new offline entry.

The channel reports `disconnected` while a writer can return to its binding.
When the channel retires that session it reports `expired`. This ends the wait
without a second recovery window. A policy pause, replacement, room removal,
access denial, different history or change of identity also ends the wait.
Stop, Leave and closing a player cancel the corresponding intent.
Closing or reloading the initiating page ends its
activities. This wait covers neither the page's own writer nor App capture
when only the room binding changes.

An accepted, live Watch keeps its player and media under the same local owner.
Fresh admission creates a new Watch ID with its predecessor and current playback
state. Its local presentation remains mounted while the room is unavailable.
An App page reader outlives a replaced Native provider registration; the same
reader and resource IDs are registered under the new endpoint. Re-admission
preserves the user's forwarding choice. Stop, page or source retirement and
terminal rejection end the source and its current registration.

A viewer's selected stage window can outlive its media. When a source stops,
the window retains its title and sharer while playback resources retire.
After the returning writer answers for the room, a missing share has up
to another 20 seconds before its waiting card shows the share as ended.
An ended card leaves the stage while a live picture is there. The viewer's
choice to follow the share survives both changes, until the viewer starts
another share by the same person in that room. This wait does not extend
the room's recovery deadline for voice or file downloads.
Explicitly closing the window or losing room access ends this local selection.
Browsing another room preserves it. If the same screen publication returns
in that channel and room under the same sharer, the viewer requests it once.
Only a new confirmed subscription allows another automatic return.
A confirmed successor also reuses that window. An unrelated later share does
not automatically acquire its audience.

With standard video picture-in-picture, Stage retains the window while the old
player releases its media. It follows an authorized successor after subscription
and video readiness, including in a separate same-origin window. A retained
waiting card keeps an empty picture-in-picture window; dismissing that card,
closing picture-in-picture or losing room access ends it. The page card supplies
the waiting message. Native video picture-in-picture itself remains blank until
the next video is ready.

When a confirmed successor has no Browser-playable source, its viewer retains
ordinary participation while choosing a player or awaiting an offered source.
A previously selected peer route, or the sole playable route on a Browser-only
endpoint, can resume when the sharer offers a new byte source.
Leaving or losing room access retires the waiting intent.

For explicit MP4, WebM and Ogg video links the Browser's own player verifies
playability. HLS uses a supported playlist player and its timeline checks.
Explicit static, unencrypted DASH links use the existing DASH player and the
same media-time playback anchor.
A viewer using direct playback fetches media from its origin. The Native client supplies
the webpage-player connector without a separate browser extension. Website
windows retain their own browsing context and do not inherit Piik device
authority or room credentials. The Windows App can place a selected original
page in its room window. The native page keeps its document, site login and
player. The room surface owns its visible bounds; moving that surface preserves
the document's playback and does not issue a visibility transition. Opening a room dialog or
leaving the stage releases the surface. An external browser uses the App's
separate page window. Browser-only website integration uses a documented
player-control API. A portable media URL can use the direct-media path; webpage
synchronization controls each participant's original player instead of requiring
that URL. Source access stays with each viewer's platform account, while the
existing room authority carries playback state. The
[implementation ledger](../todo.md) distinguishes direct-media delivery from
website-connector work.

For a local MP4, MOV or WebM file, the selecting page owns the private preview.
Only after confirmation and room admission does that page serve ranges of
the original file through the existing Watch byte route. Reads require the
current room, activity, provider session and selected resource. The filename,
path and local preview URL stay out of the room announcement. Stopping or
replacing the source or closing the page retires its reads. Reloading requires
a new selection. Older viewers can use the existing file route if supported.
WebM reception needs the secure service worker path. For fragmented MP4 or
an unrecognized audio track, the player prefers that path and keeps MSE as
an option if worker registration fails. On that fallback, a compatible
[fragmented recording](https://www.w3.org/TR/mse-byte-stream-format-isobmff/)
keeps its original bytes and per-track decode times. The player indexes
independent fragment starts as it reads. Seeking beyond this index can
require reading the intervening media. A parser or MSE compatibility failure
can also select the native player during opening. Byte read failures, resource
limits and known truncation do not trigger that switch. A successful local
preview proves playback only on the selecting device.

The sharer submits a video or webpage address. A directly entered playable media
address can proceed to room confirmation. Supported embeds and media offers
from an App page open a private preview. The sharer confirms the same
player and its position to start shared playback. Until room confirmation,
the preview belongs to the sharer alone. Closing the source chooser cancels
preparation and releases the preview.

For a page opened by the App, the sharer selects a video and can select a
playback method or tracks manually. App forwarding supplies bytes from the
selected source to Piik's player. Original-page synchronization uses the site
player itself and is selected explicitly. A failed automatic media preparation
keeps the source choices available. A room refusal leaves the selection available
for an explicit retry.

For an automatic join, the viewer tries a playable site source first, then
compatible bytes offered by the sharer. Each eligible route can be tried once
for that join. A manual receiving-method choice takes precedence. Opening the
original page in the viewer's App requires the viewer to choose its player.
Local volume and mute follow the viewer across a retry. While a viewer chooses a
player on the original webpage, the current player retains its subscription.
The candidate replaces it after media readiness and room confirmation.
[Playback plan](../../src/client/channel/watch-plan.ts)

For an explicitly selected complete file or HLS source, the App may retain its byte source
and publish the matching media URL in the same activity. Authorized room members
receive that URL in their activity snapshot. The origin controls its expiry and
access; ending the Piik activity does not invalidate an already shared URL. Each viewer tries
that URL independently. A viewer using the offered forwarding path
adds byte demand; other viewers keep loading from the origin. Clearing the
byte source retires those transfers without ending direct playback. A peer
viewer remains joined with an unavailable-source result and can choose another
receiving method or leave. The
media element can load an ordinary cross-origin file even when a script cannot
read its bytes. Manifest-based formats retain their own fetch and timeline rules.

A queued read waits for a window slot or caller cancellation. A reader-owned
response deadline starts when that read is dispatched. HLS and DASH use their
player's load policy; the HLS loader performs only the retries delegated to it.
MP4 reads use the player's cancellation signal without a separate per-range
timeout/retry loop. Read failures return to the existing route selection. Seek,
replacement and player retirement cancel the corresponding reads.

When a browser ends a room file download with a network error after playback
has started, the viewer can reopen the file locally. This requires the same
source, a current subscription and an authorized upstream. The replacement
inherits the room clock and local track choices. Only playback progress
permits another automatic attempt. A seek or another copy of the same
frame does not. The sharer and other viewers keep their players.

When a discovered media URL loads in the sharer's Browser player, that player
owns playback in the Piik stage. Prepare it before replacing the current share;
retire the discovery page after the room confirms the new activity. Loading
failure leaves the selected page available to try another playback method.
For selected media that needs the Native page's resources, retain that page only as
the resource provider and pause its original player. The Piik player owns common
playback through the same prepared reader; it does not subscribe to its own
room route. Stopping remote forwarding preserves local playback and its reader;
resuming forwarding reuses that resource. Ending the activity or closing its
provider page retires both. Original-page playback is also available when the
App can identify the selected video's page.

An active Host webpage keeps its share action in the window caption. Reopening
the selector borrows that document and its current player; it does not reload
the URL. The page retains one active media selection and at most one candidate.
Candidate discovery, metadata and prepared readers remain separate until room
confirmation. Cancellation releases only that candidate. Committing the exact
candidate resource replaces the active selection and retires its previous reader.
Closing the page retires both selections and their pending reads.

When the sharer's original-page document or selected player disappears, its
window and the room's watching intent remain. Playback pauses using the last
sample and existing clock, and the previous media-byte grant is withdrawn.
Selecting the next video uses the ordinary source-replacement handoff with the
address of that video's containing Native webpage.
Stopping the share or closing its selected or last webpage window ends the
activity. Other windows in the group close independently.

For a blob-backed player, the selected element and its resource revision identify
the playback target. Observed HTTP resources belong to the frame. In a Chrome
control, two same-frame MSE players exchanged their displayed media while
producing the same URL observations and video metadata. Keep the selected
original-page player when source ownership is ambiguous. Use private preview
for an explicit choice before switching to a source found on that page.

The original webpage address and offered media bytes are independent. A webpage
without a navigable address can still forward its prepared video. The original-page
action is available only when that candidate has an address a viewer can open.

The shared Web UI can use the official embedded player for supported YouTube links
and single public on-demand videos on peertube.tv. Each participant checks PeerTube's
public video metadata before opening the player. The room carries its canonical embed
URL in the existing website source. Older Web clients can show the activity and offer
their existing App webpage workflow.
A visible candidate must play before the sharer confirms it. Its existing
player then moves into the stage. Room authority confirms the activity before
presentation completes, so a later display failure does not restore an earlier
activity. Personal volume and source access remain with each player's platform
controls. Unknown buffering stays unknown; explicit playback anchors and local
resumption use the shared clock owner. Hidden players pause locally, and Stage
focus selects the single eligible embedded player for scripted playback.

Prefer Native source discovery with ordinary Browser viewing. An independently
usable media URL or source-issued media grant permits each viewer to fetch from
the origin; observing a successful request in the sharer's account is not proof
of that capability. Account sessions remain with their original player context.
The sharer may explicitly enable forwarding of readable media bytes to Browser
viewers. This consumes upload capacity and uses the activity's authorized paths and
reliable DataChannels. Only the byte provider and its receivers add peer demand;
origin playback continues to need only signaling. The activity retains its
Browser control owner while the selected Native provider owns resource reads.
A selected webpage reader starts from the successful request's final URL.
File ranges, manifests, tracks and redirects share the selected media's
address scope. For a direct hostname, the first response sets the scope
before the reader follows a redirect. If the selected hostname later
answers from a public address, the scope stays public for the rest of
the read session. A separate public CDN does not change that scope. A public
source can use public destinations. A private source can also use the
private network. Loopback and link-local destinations require a local
selection. The connector filters later DNS answers before dialing.
The reader uses one system proxy snapshot for routing and response checks.
For a proxied hostname, the reader checks literal destinations but leaves
remote resolution to the proxy. A proxy's own address never grants access
to a local source. See [Local Network Access](https://wicg.github.io/local-network-access/)
for the distinction between a URL and its responding address.

The reader uses the observed User-Agent and keeps page cookies and the full observed
Referer at the original origin. A child or redirect outside that origin receives
at most the referring origin, with no Referer on an HTTPS downgrade. Returning
to the original origin in that redirect chain does not restore page credentials.
A strong validator still belongs to the final resource URL that supplied it.
Resource access and retirement follow that activity, and expose admitted
resources rather than an arbitrary URL proxy. This streaming consumer retains
its own resource semantics; it does not replace attachment hashes or persist
media in chat history. Encrypted media still requires the receiving player's
valid license.

For clear static DASH, the approved Native page owns an immutable manifest
catalog and opaque video/audio choices. The source selects complete logical
tracks; the parser resolves only those tracks into the existing reader's admitted
resources. When an active page requests `retainCatalog` on inspection and the
App confirms `retainedOnStop`, stopping a preview releases the reader and keeps
the completed choices for that document. Selecting again checks the current
source before using the snapshot. Cancelling a staged candidate releases its
choices. Original URLs and request credentials remain Native-owned. The Browser's
DASH player reads the selected manifest and media through those resource IDs and
owns container/MSE playback. Selection does not promise decoder support or grant
access to another source. Dynamic, protected and externally expanded manifests
remain unsupported. The [pure parser module](../../crates/mpd/README.md)
owns its dependency, generation and resource-budget contract.

### Screen Demand Uses Reachable Paths

Viewers are a publication's destinations, not the complete set of eligible relays.
Start with usable established paths and project source-to-viewer demand onto them.
Retain the intermediate nodes needed by selected receivers and prune branches whose downstream demand has ended.
Stopping local playback removes local viewing demand, not an admitted forwarding
duty. A relay receives the needed stream without presenting it locally; Browser
relaying can still require decode/re-encode work.

No edge is derived from a pair of nicknames on a diagram: a reachable A-B and
B-C do not prove A-C.
New candidates follow the same availability/direct-convergence rules, ICE checks,
source-path admission, capacity reservation and commit proof, under the forwarding
model's rules for [changing a working path](./channel-forwarding-plan.md#improving-a-working-path).
Viewing changes alone do not trigger a global rewire or remove a needed bridge.

The room's routing controller shares connection facts, admission and repair
across voice, file and screen plans. Flow-specific replacement/completion
does not create another probing or reconnection subsystem; one picture's ICE
timeout must not block another picture or chat. The sharer owns capture and
demand; the controller selects distribution.

Any admitted, capable participant with capacity may relay without watching
that publication. A shorter screen candidate must prove reachability, source
supply and actual capacity.

Playback buffering is a page-local preference, remembered for the Browser origin.
Automatic leaves the receiver target unset; a custom 0..4000 ms target applies
to every received screen and its source audio, including candidate and relay
inputs. Room voice keeps the automatic target, including an audio receiver reused
after screen playback. Browser relays re-encode their received tracks, so their
buffer target can also delay descendants. This preference neither changes routing
nor creates a separate frame queue. Unsupported receivers retain automatic behavior;
the [fidelity assessment](./media-fidelity.md#playback-buffering) owns the measured
smoothness/delay tradeoff and its limits.

### Idle Room Peers for Delivery Recovery

While a direct path is unavailable, waiting screen, voice, file or forwarded webpage
byte deliveries can use an authorized peer browsing the same room, even when
that peer is only reading chat. Connection settings explain
the upload cost. Assistance is on by default and can be switched off. Peers
present only in the lobby or another room may assist discovery and connection
setup through the channel's existing signaling permissions.

A confirmed relay leg can support preparation of its missing leg while the
direct attempt continues, under the [shared pool's admission policy](./channel-forwarding-plan.md#route-planning-procedure).

Assistance counts against the helper's
[contribution budget](./channel-forwarding-plan.md#contribution-budget).
Each viewer has one selected input per publication. A
replacement may receive frames within the same forwarding budget to prove it
can take over before the old input is released.

A temporary disconnection is an observation on the reporting endpoint's
current socket. The pair retains its bilateral confirmation. The room can
prepare a replacement over already confirmed links and checks both ends of
each candidate link before committing the branch.

When both ends recover, discovery uses the current room's pair requests
to notify its writer about waiting deliveries, including subscriptions
made during the interruption. It also considers a returning direct link,
pending trials and interrupted inputs. The writer chooses the route.
For an ordinary change confined to media routes, only endpoints of
changed pairs need snapshots. Changes to shared forwarding, linked
outputs, control indicators or room access retain their wider audience.

If either end reports a candidate link down, that link loses permission
to replace a healthy picture. A late presentation report during the gap
counts only as decode evidence. The viewer discards quality comparisons
spanning the gap and withdraws permission before reporting recovery. The
other links keep their evidence and the branch keeps its deadline. If the
old path fails, a decoded alternative can still take over when reachable.
If the original path recovers first, its usable branch stays selected.

An independent candidate can survive terminal loss of the old ancestor while
retaining its input identities and original deadline. Native distinguishes
recoverable disconnection from expired send consent using the SDK's own state
and wakeups; remote input stops on disconnection.

### App Assistance

A Browser binds its currently approved App's live endpoint once to its Domain
session. The App hosting description supplies that endpoint; shared identity
alone does not select a helper. The Domain validates the same user's current
peer endpoint, and each room derives helper eligibility from its Read grant and
the Browser's actual reading or business demand. Screen, voice and file delivery
reuse this one relationship. Binding alone grants no room access, and assistance
does not make the App browse history, join voice or start a microphone.
Browser activities do not wait for App admission; assistance can attach when ready.
Before subscribing to a source that may be local, the approved App reports its
exact current or retained Native endpoint, or its absence, independently of
admission. That source-location fact suppresses local preview sound and does
not grant capture ownership or helper eligibility.

For an assisted screen, the Browser remains the real viewer and supplies decoded
and presentation proof. Its audience entry names the derived helper so the source
can attribute its own App's observations. A remotely received picture ends at
the Browser's presentation leaf. Replacing
`parent → Browser → children` with `parent → App → {Browser, children}` uses the
same prepared branch operation, retaining old playback until affected viewers
prove the replacement. The exact App-to-Browser presentation edge does not
consume WAN fanout; its PeerConnection, media output and overlap resources still
use normal admission. Same-user endpoints alone do not qualify for this exception.
A linked pair's own source can also use its Browser to carry the original
outward while displaying it locally. That source output follows the room and
publication's direct limits; displaying another participant's picture does not
turn its final presentation into a relay.

The binding belongs to the Browser session. Moving to another room or ending a
screen does not release assistance still needed by a call or file transfer.
The last room use, access removal or endpoint retirement releases the corresponding
helper role; an idle binding and pooled pair grant no content by themselves.
Losing App control clears the binding when Domain signaling is writable while
preserving Browser activity intent; otherwise session recovery applies. Independent
App publications and room hosting retain their own lifetimes. Route failures use
the existing candidate-failure memory and recovery.

### Server Forwarding Assistance

A Server's existing Native endpoint can forward eligible activity under the
channel's [per-kind forwarding policy](./channel-forwarding-plan.md#server-transit-by-payload).
The operator can disable forwarding, offer it as fallback or require it for
screen, voice and byte delivery. A room uses the service unless its owner
declines it through the saved room setting `allowServiceRelay`, using
the ordinary policy update and commit boundary. New rooms, including copies,
start with it allowed; whole-room backups retain the saved choice.

The domain rejects a projection that gives the
service a kind its operator has not offered. The domain registers only its own
Native's current authenticated session and connection; room plans bind service work to that exact live connection. Reconnection retires
old leases and derives fresh ones from the saved choice and current availability.
Disabling the service withdraws its work without clearing room preferences;
disabling a room's preference withdraws that room's service work.

Forwarding grants only the assigned media and byte routes, not room management,
conversation subscriptions or history access. Neither public-room Read nor hosting the room
bypasses the [Server forwarding settings](../../crates/server/README.md#server-forwarding).
Required inter-participant delivery always needs the service's current registration.
Connection details show pure service forwarding under **Server forwarding**.
Current availability, saved permission and assigned
leases remain distinct facts; none proves that a viewer can reach the UDP listener.

The same activity plans, connection leases and resource bounds govern service
forwarding. No additional route planner, media socket graph or room identity is
created. A reachable HTTP endpoint or tunnel does not establish media connectivity;
the Server's configured UDP entry must also be reachable.

### Start On Existing Paths, Then Converge

A confirmed pair can carry either admitted direction. Each activity selects its own sending branches.
The forwarding model owns the [room default, publication and personal limits](./channel-forwarding-plan.md#contribution-budget).
A helper's display edge has its own role. Increased capacity serves waiting
viewers while healthy branches keep playing.

The forwarding model owns the
[transition](./channel-forwarding-plan.md#contribution-budget) when the room
default or a screen publisher's direct limit changes. Screen replacement retains forwarding,
decoded and presentation proof. Other activities select their own admitted
parents when demand, capacity or confirmed connectivity changes.

1. A new viewer first attaches to a usable existing publication branch or an
   admitted source-to-viewer path on confirmed room edges, installing only its missing
   suffix on ready room paths. Prove picture readiness; an open control
   DataChannel is not a decoded frame.
2. While that path plays, the same availability/direct-convergence/quality owner
   may prepare an alternative parent or branch using room-wide eligible
   peers; there is no separate fallback or shortest-path router.
3. Reserve the actual overlap resources, prepare the candidate, and require its
   media proof and the applicable non-regression evidence before committing.
   Replace one affected branch, then release only its old media work. The player
   renders one committed input; source sound switches with its picture.
4. Keep the shared connections needed by voice, files or other
   publications. They remain available to attempt media recovery, but do not
   continuously carry a second copy of an already-converged picture.

Both stages belong to one publication. A viewer stays connecting until its selected path proves delivery.

During initial screen preparation under peer-first routing, a newly confirmed
direct pair can replace a two-hop path before either input proves readiness.
The relay must serve only this viewer and have no viewing demand of its own.
The viewer must be a leaf without an assigned helper. The direct path must
pass admission after crediting the released source slot. It inherits the
relay input's preparation deadline. A playing branch still requires the
comparison above.

Reconcile on relevant demand, connectivity or capacity changes. A new viewer adds
a branch; stopping viewing removes only demand that no downstream still needs;
a departed relay repairs only affected paths. Preserve healthy unrelated branches.
Each publication can compare a playing branch with an admitted parent that
reaches the source in fewer hops over a confirmed pair. The source is the
nearest case. A healthy participant path is not moved onto an optional
service path merely to reduce depth; the whole upstream path determines
whether fallback is used. Each viewer/nearer-parent/incumbent combination is
compared once while those relationships remain current. A comparison refused
for capacity can reopen when that sender reports capacity available; quality
or delivery rejection remains spent. Resuming a share can finish a comparison
interrupted by its pause. Viewing toggles and unrelated membership updates
do not reset its comparison history.
Once useful attempts finish, the runtime keeps the working route: it
reconciles on events and does not periodically probe alternative routes.
For screen quality, the sender reports intervals of observed limitation.
When every external copy of the same publication from one logical participant
is limited, with at least two copies, the planner can compare another
participant that already has supply and a confirmed path. Linked runtimes
count together; moving to a sibling runtime does not relieve their common
upload. A service is an eligible final candidate. The existing receiver proof
decides the move, and the selected route stays while the trial is unproved.
Pause retires the report; incomplete observation cannot extend its run.
This trigger is an opportunity, not a diagnosis of the bottleneck's location.
Source-uplink relief and full platform coverage remain open in
[ADR-0018](../adr/0018-quiet-topology-improvement.md).
A physical failure wakes the affected plans. Healthy independent branches keep their flows while room authority remains valid.

Availability work takes priority over optional optimization. Without overlap
capacity, healthy playback stays and the optional attempt waits or ends; a
bounded-gap change belongs only to necessary availability repair. The forwarding
model owns the rules for [changing a working path](./channel-forwarding-plan.md#improving-a-working-path).
Source generation, current route and operation identity fence late callbacks;
new work cannot inherit completion from a retired candidate.

Screen preparation also has a finite lifetime when its shared connection is already
connected. Each selected input starts its own wait when the publication prepares
first delivery and the sender has the source. A downstream receiver waiting for
its parent does not spend that time. A temporarily disconnected ancestor
suspends preparation downstream. Reconciliation and progress by another
receiver preserve the deadline of an unchanged input. Replacing a connection
starts a new wait even if the same endpoints reconnect.
A deliberate pause cancels the waits. The publication exposes only the earliest
deadline. One room turn retires all due, still unproved inputs, preserving later
waits, unrelated delivery and shared pairs. Only expired edges are refused.
First delivery takes priority over an optional comparison on a healthy branch.
An interrupted direct retry over a working Server route keeps its quiet interval.
Lower candidate quality keeps the change uncommitted under that same deadline;
it is not evidence that the media path has failed. Transport, track and render
failure retain their existing immediate retirement paths.
The room owns the deadline and the domain's existing clock wakes a remote room
only when it is due; Browser and Native hosting do not add separate routing timers.

A publication prepares one alternative branch, including its transit nodes.
First-picture viewers need decoded proof; pure transit proves forwarding, not
decoding. Existing viewers keep their decoded input while the candidate passes
shared quality comparison and supplies a prewarmed player frame. Selection retains
prepared inputs/outputs before retiring old leases. Source sound, volume, pause
and container fullscreen follow player handover; native element fullscreen defers it.
Preparation/switching share one fixed finite operation. Each viewing leg keeps
its own current quality evidence; fresh samples can renew that evidence without
extending the operation. Commit requires all affected viewers' evidence to be
fresh. A new decoded-only report withdraws that leg's switching permission.
Failure or changed viewing demand cancels the candidate while preserving required
old paths.

### One Owner For Actual Connections

A participant's transport runtime owns its PeerConnections, negotiation, ICE
recovery and final close. Activity plans request admitted flows;
they cannot independently close or mutate a connection another flow still uses.
The transport publishes remote track changes after applying the complete remote
description. Temporary remove/add events inside that operation are not a failed
media input. Stream ownership includes the actual object as well as its signaled ID.
The combined physical graph may contain cycles while each forwarding plan
remains acyclic and each publication has one committed input at a receiver.

On some cold Chromium processes, creating the first PeerConnection waits
synchronously for [GPU codec support](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/platform/peerconnection/gpu_codec_support_waiter.cc).
The Browser starts a local [WebRTC capability query](https://www.w3.org/TR/media-capabilities/#dom-mediacapabilities-encodinginfo)
alongside channel startup. Joining, chat and codec selection are independent
of the answer. Only the initial set of idle pairs may defer construction.
Media or a room data lease starts the current plan immediately. Early signals
follow their pair and peer in receipt order. Reaching the signaling budget,
an unsuccessful query or the preparation deadline resumes ordinary setup.
Withdrawal discards the affected signals. After disconnection the next
Welcome establishes which pairs may be created.

When a pair starts with data channels alone, the initiator includes one
[inactive media section](https://www.rfc-editor.org/rfc/rfc3264.html#section-6).
This lets the peers agree on shared RTP extension IDs before voice and
screen offers can cross. The smaller audio section suffices unless only
video advertises absolute send time in the Browser's
[sender capabilities](https://www.w3.org/TR/webrtc/#dom-rtcrtpsender-getcapabilities).
The section requests no capture and [carries no RTP](https://www.w3.org/TR/webrtc/#dom-rtcrtptransceiverdirection-inactive).
The [RTC implementation](https://www.rfc-editor.org/rfc/rfc9429.html#section-5.4)
chooses the IDs. An initial offer with media needs no extra section.

Each Browser output binding owns a send-only transceiver. Ending the binding
releases its encoding-pool reference and stops that media section through normal
negotiation, while the physical connection, incoming media and sibling outputs
remain. A replacement source within the same live binding keeps its sender.
Old sender, stream and encoded-output objects are not pooled across leases.
[Transceiver retirement](https://www.w3.org/TR/webrtc/#dom-rtcrtptransceiver-stop)
Native separately removes an ended output's SSRC registration and can reuse its
media section after the answer, retaining any independently admitted reception.

Reuse is conditional on the same domain, compatible peer/session/authority
identity and capacity, so unrelated domains never share a transport.
Reusing code is not one global operation queue: serialize changes to a physical
connection, but let independent room/publication operations progress independently.
Source replacement keeps its publication and changes its source generation;
callbacks, input grants and reservations retain their original ownership.

The room runtime gives each publication's directed media work its own live
identity and exact input. Both stay stable while the work remains needed,
including non-viewing transit. Replacing its input creates new downstream work
even on the same physical connection. A prepared branch keeps those identities
when selected, so its senders and players can adopt the already-proven media.
Transport aggregation, proof and cleanup retain the same ownership; a retired
callback cannot act on its successor.

A channel has no fixed media allowance divided among rooms. The participant
runtime counts its actual connections, forwarded copies, encoders/decoders and
transition overlap. Watching more pictures creates real additional work; being
present alone does not allocate a fraction of an invented room-wide bitrate pool.
One edge can carry several voices or pictures, so an edge-count cap alone is not
a bound on bytes or encoding work. Admission accounts for the actual flows on it.

File transfer and realtime traffic compete for real resources even when assigned
different DataChannels or PeerConnections. Apply bounded file concurrency and
backpressure, and use existing WebRTC priority controls where supported. Leave
congestion control to the transport. [RFC 8831](https://www.rfc-editor.org/rfc/rfc8831.html#section-5)
explains shared SCTP congestion, while [RFC 8835](https://www.rfc-editor.org/rfc/rfc8835.html#section-4)
describes media/data prioritization.

Browser media relays decode received tracks; eligible ordinary outputs reuse
node-local encoding groups under [ADR-0014](../adr/0014-browser-node-local-encoding-pool.md).
Forwarding owns input consumption until its last output retires, independently
of local watching. A Browser relay therefore costs more than a packet-only SFU. The
[WebRTC relay sample](https://webrtc.github.io/samples/src/content/peerconnection/multiple-relay/)
demonstrates forwarding, not unlimited inexpensive multi-hop video.

### Reachability And Repair

A user needs an authorized path for the activity, not a direct connection to
every other user. Joining or repairing a tree uses mature ICE/STUN handling and
the retry rule below. Reachable participants can relay traffic.
Activities require no full mesh. Separate [channel standby probes](./channel-forwarding-plan.md#connectivity-and-route-lifetime)
can connect every pair in a small group.
The room can propose a missing connection across an activity's directed paths
even when the physical graph is connected. The channel owns its admission and
retention under the [forwarding procedure](./channel-forwarding-plan.md#one-channel-connection-graph).
With unchanged endpoint signaling generations, a failed required physical pair
becomes eligible again after the channel's five-second cooldown. A pair proved
only under earlier signaling connections does not charge its late failure to
the replacement connections. The room's
five-second repair wake reconsiders publication-local media refusals while
retaining healthy branches and running screen-operation deadlines. A media
refusal belongs to the physical edge that produced it; replacement of that edge
permits a new media attempt. Required leases on a retired physical pair receive
a new pair identity. An Auto screen playing through the service can also retry
its rejected direct pair under that cooldown. Required recovery takes precedence;
the playing route remains selected until receiver proof accepts a handoff.
Each admitted physical pair acquires its connection resources once. Terminal
failure releases those resources; if signaling is interrupted, the still-current
lease reports that failure when signaling resumes instead of recreating the pair.
A complete path on confirmed edges
can replace an unproved screen fallback; proved media branches remain installed.
Confirmed physical-pair failure informs both directions in every affected plan,
including candidates first tried by another activity. A publication's media
failure remains local to that publication. Without continuing activity recovery
demand, optional and idle failures do not schedule retries. Adding a prepared candidate preserves
the physical pair and its ongoing negotiation.
An affected watch retains the selected path's delivery failure while replacement
paths prepare; only current decoded proof clears it. Unwatch, source replacement
or publication retirement ends that result. Optional trial failure preserves the
healthy incumbent, and only the authorized watching session receives the result.
Required-path retries reopen exhausted choices while preserving other active
connection attempts and their leases. A repair wake leaves other pending
connections in place.

App Local discovers addresses through Binding-only STUN on its selected LAN
interface, without contacting public STUN services. That listener belongs to
the local domain's lifetime; Browser and Native participants receive the same
discovery configuration. Public invitations and approved external origins retain
their domain's configured ICE servers. An individual rejected ICE candidate is
disposable input: it does not retire the connection or its other candidate paths,
and transport state and the operation's deadline own failure. A Browser
lifecycle error, such as a missing description, still fails that operation.
Ordinary Native peers gather IPv4 and IPv6 through the same RTC transport owner;
an unavailable address family does not disable the other. Wildcard listeners
exclude loopback interfaces from ICE/STUN discovery. Explicit loopback listeners
remain available for a configured local forwarding backend.
When signaling resumes, the transport makes one finite fresh observation per
surviving base socket on its current interface, using the configured STUN
authorities and retaining fallback destinations. Shared sockets are observed
once. This observation preserves the RTC and its ICE generation. Under
[RFC 8838 §13](https://www.rfc-editor.org/rfc/rfc8838.html#section-13), Native can
trickle a newly observed mapping only before pair nomination and before sending
end-of-candidates for that stream. Losing connectivity does not reopen trickling
in that generation. A newer resume or transport retirement cancels obsolete
observation work. Explicit local pairs do not contact public STUN for this step.
Selected-path send errors trigger a local source-address bind check on the
existing transport observation cycle. An address-unavailable result retires that
physical pair through the normal failure path. Successful sends and selected-path
changes clear obsolete errors.
Candidate probes and other pairs retain their own lifetimes.

An ordinary Native connection with exclusive sockets may send Browser peers one
batch of at most 16 typed linear candidate hypotheses from three existing STUN
observations on the same IPv4 base. The first base with three qualifying
observations in original send order supplies the batch. Discovery uses existing
sockets and probes. Native emission and Browser admission require the current
ICE generation and end at the first ICE connection. The SDK continues
processing ordinary and IPv6 candidates. Fixed Server listeners and coordinated
Native preparation omit these Browser hypotheses, and Native receivers ignore them. The
16-target budget applies to signaled hypotheses.

Coordinated UDP preparation starts beside ordinary ICE on one authorized physical
pair when at least two distinct supported STUN authorities are configured.
Both capable Native endpoints survey concurrently. The first routable STUN
destination starts probing. Up to three destinations use the
same socket, with samples ordered by the original sends. A target-specific send
failure preserves other replies. One reply or equal partial replies retain the
socket and an unclassified measured endpoint. Two differing ports on one mapped
IP trigger a wider survey across additional sockets and the destinations that
answered. The pure [mapping model](../../crates/nat/src/mapping.rs) reads these
samples; [the plan](../../crates/nat/src/plan.rs) tests predictions against
held-out observer addresses before naming port windows and a meeting port.
Insufficient predictive evidence stays irregular. When either survey observes
different mapped IPv4 addresses, both peers retain their original survey sockets
and exchange the complete usable endpoints measured on those sockets. Each side
cycles through its peer's measured endpoints while checking for an authenticated
return path. This mode excludes mappings from closed survey sockets. Filtering
and reachability still require actual checks.

The local diagnostic report lists initial STUN attempts in send order.
`server` is the one-based position among the distinct configured STUN
authorities, even if DNS answers arrive out of order. Equal `ip_group`
values mean equal mapped IPs. Equal `endpoint_group` values also require
the same port. Groups use the lowest matching server position in that
survey and have no meaning across surveys. A row with null groups has no
accepted reply. A null slot was unused. No row contains an address or port.
The selected ICE pair records the actual connection separately.

Without a usable mapping, initial STUN transactions run through the SDK's own
retransmissions and terminal outcomes. Each authority's DNS lookup expires
independently. The first usable reply starts the short classification window;
other pending replies do not indefinitely delay use of a measured endpoint.
Observation exchange follows the pair's authorization and the counterpart's
outcome, without a separate deadline that cancels its still-active survey.

The same plan selects each side's work: retained endpoints send to each other;
a retained endpoint searches a varying peer's named windows or its survey's
cross-address-validated port block first, then the stratified range, while that
peer opens a pool toward the retained tuple. Block searches share the existing
1,024-target budget between at most 256 focused probes and the remaining
stratified probes across the whole port range.
Two peers with named ports open sockets toward each other's meeting port.
When no predictive plan applies to valid observations, both peers keep their
survey sockets and check the measured endpoints using the existing authenticated
return-path exchange. Mapping observations alone do not establish the filtering
rule. This attempt neither opens a speculative pool nor claims a working route;
its failure leaves ordinary ICE and route fallback in charge.
The Offer owns the shared secret. The responder publishes its
observations in the Answer. After authenticated mutual completion, the
Runtime admits the socket, reader and candidates together before polling the
original RTC. The pair retains its ICE credentials, DTLS certificate and logical
leases. The SDK owns nomination.

Before first transport establishment, exhausted ICE checks end the pair only
after its finite candidate work and queued results have settled. Idle interface
and gateway observations do not count as such work. Established connections
continue to follow the SDK's send-consent expiry.

Ordinary ICE continues independently through preparation failure or refusal.
The physical connection and room control channel await their RTC outcomes while
their grants remain current. Room media operations own their delivery deadlines.
An ordinary connection ends preparation when the SDK confirms send consent on
its current ICE generation's nominated UDP path and both candidates are host or
server-reflexive. An adopted UDP socket also counts while the consented path
matches both prepared endpoints, even when ICE reports a peer-reflexive mapping.
A confirmed direct path clears an earlier unsuccessful preparation status.
Otherwise preparation follows its own outcome and pair lifetime.
The Driver's existing observation cycle also retires preparation whose concrete
bound source the OS positively reports unavailable. It releases that candidate
work and notifies the peer; ordinary candidates and demand-driven retry retain
their existing owners. A still-usable source has no additional wait deadline.
Named predictions are hints, not proof of a usable path. Authenticated checks,
RTC nomination and delivered media remain the success criteria. Prediction,
random-source or preparation errors retain the ordinary fallback path.
The [shared search order](../../crates/nat/src/search.rs) spreads checks across
the authorized peer's port range with an independent uniform draw per stratum.
The pool waits for process socket capacity before allocation and signals Ready
after priming; a named pool can signal after its initial sockets and continue
opening the remainder. The active search clock starts when the search receives Ready.
Queue waiting and the pool's socket ownership follow the pair and its
counterpart's outcome.
Before a path wins, a preparation socket can learn a new peer address from a
Binding request authenticated with the current pair secret and admitted in the
current check phase. A fresh transaction on the receiving socket must prove the
return path before the new address can be selected. Ordinary checks remain
eligible until a path wins. This uses the
[peer-reflexive check model](https://www.rfc-editor.org/rfc/rfc8445.html#section-7.3.1.3);
mutual completion and current-instance admission still govern RTC adoption.
The channel scopes a preparation grant to the physical pair and both current
signaling connections. A replaced grant retires its work and starts fresh
preparation on the existing RTC; equivalent projections leave it alone.
Signaling loss withdraws old preparation authority; the resumed projection
reconciles the new grant through that same owner.
Signals and outcomes from a retired grant cannot cancel or replace current work.
The Driver checks direct paths in one read of the current RTC instances. It
releases all preparations retired in the same observation before waiting to
send their grant-scoped notices. On connection, it releases a superseded
preparation before queuing the link update and sends the link update first.
An active signal with no matching task receives a refusal.
A side that declines a new grant, including because its direct path already
works, sends that refusal without waiting for the other side to initiate.
The [Native implementation](../../crates/native/src/peer/preparation.rs)
executes the shared plan and owns socket resources, authentication, pacing,
deadlines and admission to the original RTC. The model and search constants
belong to `crates/nat`; the
[matched control](./nat-traversal.md#random-mapping-collision-control) owns the
coverage measurements. Their resource and timing basis remains
[active work](../todo.md#engineering-and-delivery).
A current-grant refusal ends the counterpart's preparation. Other
irregular combinations retain ordinary ICE. Observations are sampling facts, not
guarantees about all destinations or a claimed NAT classification.

Server shares fixed UDP listeners across its peer connections. Piik's
[socket owner](../../crates/native/src/peer/transport.rs) dispatches
packets through str0m's public `Rtc::accepts` and `handle_input` interfaces;
the SDK owns ICE and media demultiplexing.
Desktop wildcard candidate discovery reads a runtime-owned netwatch monitor.
New pairs share its lazy initialization and current interface snapshot.
Concrete socket bindings need no interface scan. Android enumerates interfaces
when acquiring a wildcard-bound pair because its netwatch backend does not
provide interface-change notifications.
While desktop ICE is still finding its first path, a newly usable IPv6 address
can become a candidate on the same wildcard socket and transport instance.
The existing candidate bound applies. First-path selection stops this observer;
retirement cancels it and waits for its task, including queued updates.
The Server entry binds both address families on the actual HTTP port by default,
before opening domain data. Configured listeners must all bind successfully;
IPv6 sockets are v6-only so both families can use that port. Local binding and an
optional public IP/port mapping are separate facts.
Candidate availability is evaluated across the bound listeners: a family without
an advertisable address does not invalidate another family's usable candidates.
The service owns these sockets until its peer connections retire. Ordinary Native
pairs marked `Available` share an IPv4 socket within their current endpoint
runtime. Coordinated preparation and linear probes retain their exclusive
sockets. A shared Server listener does not advertise preparation capability.

Native maps its actual default-gateway IPv4 socket using the
[portmapper client](../../crates/native/README.md#rtc-dependency). Its
background probe, protocol selection and renewal stay with that library;
mapping does not delay ICE or replace IPv6 and STUN candidates. Mapped addresses
use the existing candidate signaling. While gateway discovery is pending, the
producer retains a bounded set of distinct IPv4 addresses. Observing one again
refreshes its eviction order without starting another lookup.
Shared sockets have one mapping producer. Each connection accepts only
mappings for its admitted local address. The last
socket user retires the reader and mapping. Exclusive pair retirement cancels its
address producer before waiting for unrelated delivery queues. Both paths join
the watcher and request best-effort deactivation through the library lifecycle.

The Channel wire exposes room topology as sessionIds and pairs. Each activity
selects its parents, so RoomDelivery needs no shared nextHops. RoomDataState
reports whether the authorized room data lane is healthy. Voice retains its own media proof.
Channel negotiation can arrive before the local room projection. The physical
pair may retain its bounded incoming channel slots while inactive; a valid room
lease still gates data delivery, sending and room data readiness. Repeated empty
projections do not retire those slots. Removing the last actual lease cancels
its work; physical closure also clears channels received after a prior failure.
Silent voice uses transport/forwarding readiness rather than waiting for audible
speech. Picture availability requires
a decoded frame. Shared link failure reconciles all affected flows through the
same transport owner. Retiring room-data work ends its queued and waiting sends
while preserving the pair's picture and input work. A new room-data lease may
acquire fresh channels on that same pair. Temporary ICE disconnection retains its Pair; confirmed
failure retires it and allows the room to establish a replacement. The original
creator also replaces an opened bulk channel that closes while its connection,
control channel and room grant remain. The replacement's actual Open event
resumes waiting byte requests without a new room snapshot. Signaling
resynchronization replays current connection, room data and media facts alongside
unfinished negotiation. Accepting a replacement track retires the previous
receiver's reports for that flow and media kind before the new track sends
its first packet. A local report does not confirm that the room received
it. These events carry the state; there is no periodic probe protocol.

A tree cannot connect two groups when no permitted, reachable edge joins them.
An available participant relay or an accepted external fallback is needed in that
case; changing the graph algorithm cannot manufacture connectivity.
The App P2P mode therefore retains initial signaling/rendezvous and connectivity
helpers without requiring a separately rented media server.
[WebRTC transport requirements](https://www.rfc-editor.org/rfc/rfc8835.html#section-3.4)
distinguish direct connectivity from relay support. A successful public webpage
request does not prove a WebRTC media path.

## Activity And Lifecycle

Browsing, voice, shares and watches have independent lifetimes. The main picture
area follows the browsed room; other rooms' activities continue in the activity
strip with return and explicit stop actions. Navigation changes presentation,
not microphone targets, hosting or admitted activity/transfer/forwarding leases.

The accepted multiple-share model gives each screen or synchronized-video share
its own ID and lifetime. Starting adds a share; switching names and validates
the source it replaces. Cancellation, failure and explicit stop affect that
instance, leaving siblings and their viewers intact. Voice retains one
publication per session in each room. Device and transport failures belong to
their resource owners, rather than a product-wide share-count limit.

Joining voice can be listen-only; opening a room never grants microphone capture.
Each authorized screen view includes its room-owned audience: actual watch
intent with current delivery readiness. Pure relays are not viewers. Browser
and App endpoints resolve to the same user for presentation; the sharer's own
preview is omitted. A signaling interruption alone does not end a valid watch.
The same room projection supplies the sharer and other authorized viewers;
users without room access receive no audience information.

The [remote-control standard](../standards/remote-control.md) owns input grants,
targets and release. Changing the focused picture never retargets an input grant.
Input follows the committed screen flow back to its source, using a separate
encrypted logical DataChannel on the same peer connection. File readiness keeps
its room data grant scope; input failure does not retire other consumers or affect
domain-carried conversation. A failed route trial preserves current grants.
Replacing the selected flow retires the old input path and releases held
input. The [route change rule](../standards/remote-control.md#release-and-failure)
governs whether the same Viewer can resume control on the new path.
Native input uses
the existing capture-source identity and page-owned capture lifetime. One App
process owns the physical desktop executor across its approved origins; hosting a
room does not extend a closed page's permission to control that desktop.
The domain admits controller registrations against the selected subscription and
delivers their keys only to the source endpoint. Room operators and relays do not
receive them. A lost input channel propagates retirement along the remaining
selected hops without closing media. Transport retirement releases held input;
removing or replacing an authenticated registration also retires its cipher.
The App's global stop shortcut is a Browser preference; the App holds only the
current process registration.

| Event | Outcome |
| --- | --- |
| Room owner changes views, minimizes or closes an in-page panel | Keep hosting; visibility is not authority. |
| A Browser page closes | End its personal activities and Browser-hosted rooms; App hosting continues without handoff. |
| A hosting runtime loses domain signaling | Retain its existing activities while reconnecting; channel admission determines whether its session can resume. |
| A Browser's local App control connection ends | End that connection's Native activities; Browser media and App hosting remain independent. |
| App hosting stops or its process ends | Pause its rooms and release runtime activities/connections; saved data remains. |
| An administration page closes while Server hosts | The explicitly running service continues. |
| A Browser hosting runtime closes or expires, or its owner stops hosting | The room becomes unavailable; saved data remains. No automatic takeover or replacement. |
| A manager removes a room | Retire its activities/bindings under the [room removal scope](./channel-storage-and-identity.md#room-creation-and-removal); other rooms keep leases. |
| The same owner restarts saved room data | Restore identity and history. A page that remained open can request fresh admission for its own retained activities as described above. A closed page's sources stay stopped. |
| A sharer stops/leaves, or a relay leaves | Retire the stopped publication or repair the departed relay's paths; keep unrelated flows and their transport leases. |
| A file's sender leaves | An active download can wait for the sender’s file source to return. Readers can still use their own local copies. |
| Room access is removed | Stop affected activities/new delivery; downloaded bytes cannot be recalled. |
| Domain authority is lost | No new grants; returning endpoints reconcile with the channel's current authority. |

The channel owns session expiry and uses the same decision for collection and
resume. A disconnected session survives the 20-second recovery period while
an online peer's current socket confirms their existing connection and has not
reported it disconnected. Historical confirmation or another disconnected
endpoint cannot supply that evidence. Without a current witness, the channel
retires the session once that period has elapsed. Room revocation and explicit
departure still retire their own grants.

Browser and Native keep existing media while reconnecting. They continue to
handle peer events and local Stop; they do not replay commands from the old
socket. On resume, current state is reconciled and retained trickle candidates
follow the SDP exchange to which they belong. A refused or new session releases
the previous session's resources. Temporary signaling loss rejects new room
operations without releasing an existing capture binding. One scope's retirement
cannot release another room's healthy source or transport lease.
Physical-connection invalidations belong to this binding until the room host
confirms a covering state. Resume applies them before route reconciliation, so
a replacement connection cannot inherit the retired connection's readiness or
presentation proof. Repeated synchronization consumes each invalidation once;
healthy leases remain, and retiring the binding retires its invalidations.

App sharing uses a page-owned, non-cloneable capture lease from the initial
request; dropping it stops the producer even while signaling reconnects. Native
Driver owns worker completion. Room admission precedes capture, and the first AU
completes startup; Native preview uses an ordinary subscription. Source audio
shares that page lease with separate outputs. WASAPI timestamps and Rust Opus use
the video's source-time mapping; silence does not block picture startup, and audio
failure retires only audio outputs. Stereo receive negotiation stays with the
transport, including retained connections that change SDP roles.

An unfinished SDP exchange belongs to its physical connection. On resume,
retransmit its original offer or cached answer with the same exchange identity;
an answer from an older exchange cannot complete a newer one. Keep that protocol
exchange separate from current publication authority: retransmission may remove
revoked track bindings, but never insert a new binding into an old description.
Finish the pending exchange, then let normal WebRTC negotiation apply current
senders. A unilateral rollback is not a synchronization protocol: the other
endpoint may already have accepted the offer. The
[WebRTC negotiation model](https://www.w3.org/TR/webrtc/#session-negotiation-model)
owns sender updates; [RFC 3264](https://www.rfc-editor.org/rfc/rfc3264.html#section-6)
defines an answer's independent SDP origin/version.

## Implementation Boundary

Browser/WASM and Native/SQLite adapters execute the shared room core. The domain
projects their authorized summaries; a failed directory save cannot undo a room
policy commit. An OS file lock excludes simultaneous writers of a saved room.
The [Server/App composition](../../crates/server/README.md) and
[Native participant](../../crates/native/README.md) own runtime setup;
the [engineering map](../standards/engineering.md#module-map) owns module boundaries.
Platform FFI stays narrow: a Rust wrapper does not make foreign code memory-safe
([safe abstractions](https://doc.rust-lang.org/book/ch20-01-unsafe-rust.html)).
[Versioning](../standards/versioning.md) owns public major-version upgrades and
matched-protocol guidance, separately from replacing private test contracts.

App control authenticates the Browser account against domain admission before
opening its Native room data. Approval trusts code from the exact web origin to
use App features, including controlling webpage players and reading or forwarding media
available to their signed-in accounts. Player choices are actions in the channel's
UI, not a separate per-page Native permission. The local approval and webpage
entry explain this scope; bookmarking or opening a channel does not grant it.
Approval grants one exact web origin its own namespace. Revocation stops hosting
for that origin without deleting data or affecting other origins. A replacement
external origin needs approval and does not inherit
the previous origin's data. The App's own domain keeps its identity and namespace
across port or invitation-address changes. URLs provide discovery, never App
permission. Browser activities and existing hosted rooms retain their own endpoints
and storage, as defined by [activity and lifecycle](#activity-and-lifecycle).

### Transport And Encoded Supply

The Native [transport pump](../../crates/native/src/peer/transport.rs)
drives str0m socket input and deadlines through public APIs. The SDK owns ICE,
DTLS/SRTP, SCTP, congestion control, probing, pacing and retransmission; Driver/Core
retain room/flow authority. STUN/TURN use that same socket owner. Exact pins and
upstream-removal boundaries belong to the [Native dependency owner](../../crates/native/README.md#rtc-dependency).
Piik owns complete-access-unit assembly/admission, encoder demand and source-time
mapping; public depacketizers do not supply those application semantics.

One SDK GCC target budgets the physical connection. Allocate before encoders using
its [built-in BWE](https://github.com/algesten/str0m/blob/5f2183ce7c67117cd1960dfeb11bed11fc188b66/docs/BWE.md),
without a second congestion controller. Source configuration ceilings, measured
supply cost and current allocation are separate facts; unknown received ceilings
remain unbounded rather than becoming guessed rates. Selected demand precedes
optional flows after other RTP, and a trial's picture and sound are admitted
together; unknown cost waits on the existing Driver tick. Pending selected video
reserves capacity; an initial estimate does not prove measured capacity.
Selected original supply informs optional padding within the SDK's desired
target and estimate; it does not guarantee a media rate. Overuse suppresses
padding, and idle/withdrawn supply contributes none. Desired capacity sums known
local configuration, publication intent or preferred original supply,
independently of the current grant. An unresolved source adds no guessed rate
and does not erase its siblings. Without positive known demand the SDK receives
zero, so no new demand-driven probe is requested; already queued probes may
finish. Input bitrate does not establish a converted representation's cost.
These targets do not become media ceilings. An unfittable trial retires
its outputs without retiring selected media or the connection. A rejected
companion-audio output retries when its source or flow changes; retiring an
unrelated connection does not change that rejection.

A producer reconciles only its own actual output demand. It reuses a warm baseline
at full demand and independently encodes constrained outputs; zero allocation
pauses the output. Restoration adopts a newer baseline keyframe before retiring
the constrained encoder. An unused baseline rests on its bounded AU queue.
`Original`/`Limited` identify feed reuse, not delivered quality or a permanent
outgoing RID geometry cap. Sources configured by Piik carry the sharer's requested
resolution/FPS/bitrate ceiling and picture preference together as `VideoSettings`.
An externally configured source can omit those settings: its ceiling is unknown,
and derived outputs use the default Balanced preference. Observed input format
and bitrate do not become a fabricated configuration limit.
Browser relay senders and Native derived encodings consume that intent; decoded
format and transport counters are not preference authorities. Quality changes
preserve publication/routes and acknowledge producer plus room acceptance;
rejection restores the still-live producer.

Real-time packet writers remain separate from control turns. Each output owns its
codec mapping, bounded complete-AU queue and sending half of the media section.
Overflow discards unsent AUs and resumes at a keyframe without blocking siblings;
expired fragments never reach a decoder. Retirement ends that flow's unsent and
retransmission state while preserving independent reception. Carrier reuse waits
for acknowledged sender withdrawal, starts fresh RTP state and still needs new
picture proof. Ingress measures opaque RTP once before fanout and deduplicates
primary sequence numbers after RTX repair, retaining first late repairs and
out-of-order packets. Downstream retransmissions belong to each sender.

Capture facts own RTP and Sender Report correlation, independently of
encoding/delivery delay. Video maps capture presentation time to RTP; audio
advances by its producer's sample positions, pairing those RTP timestamps with
actual capture time in Sender Reports. Capture-clock jitter cannot remove PCM
or change a continuous audio block's sample count. Known queue loss preserves
its missing samples; a discontinuity or input replacement establishes a new
input segment. This follows the [RTP sampling-clock contract](https://www.rfc-editor.org/rfc/rfc3550.html#section-5.1).
Metadata without RTP retains the last correlation.
Audio/video have separate source identities. A new incoming source gets a new
sender/SSRC; an encoding change retains capture identity, sender and packetizer,
committing on a newer keyframe. Required lower-rate replacement releases the
incumbent/queued frames immediately but retains last emitted source time;
optional restoration keeps it until the new IDR. Refresh demand lasts until that
keyframe. Small encoding skew uses [source-switch RTP mapping](https://github.com/livekit/livekit/blob/master/pkg/sfu/forwarder.go)
without changing capture/NTP time. Current or required-feed failure is atomic;
optional-upgrade failure preserves the incumbent. Driver consumes latest targets
without queuing intermediate values.

Native encoder workers own the pinned [WebRTC quality policy](../../native/third_party/webrtc-adaptation/README.md)
and apply restrictions locally. Motion changes resolution, balanced uses the
upstream pixel/FPS policy and counters, and detail disables this QP resource while
retaining spatial fitting and [FrameDropper](../../native/third_party/webrtc-frame-dropper/README.md).
Actual encoded bytes/input cadence drive raw-frame dropping; encoded reference
frames remain intact. Missing QP or parser failure supplies no sample, never a
stale value or terminal sharing error. The upstream sampling, smoothing and
recovery hysteresis remain; Piik adds no bitrate tiers or fast-recovery rule.
Returning bitrate alone does not promise immediate upscaling; recovery still
requires qualifying feedback.
Codec quality-versus-speed is not source adaptation, and this port is not the
complete WebRTC resource controller. The [encoder assessment](./webrtc-encoder-pool.md#h264-burst-and-recovery),
policy provenance and [verification status](../verification-status.md) own evidence
and limits.

Decoded FPS and codec rate metadata are startup hints, not source admission
limits. Decoded input uses only an explicit per-encoding max-FPS restriction;
the nominal format hint cannot add another cap. Local capture also applies the
requested FPS ceiling. Both use original input timestamps for admission, and
workers observe the admitted cadence before FrameDropper. The media standard
owns [output presentation time](../standards/media-quality.md#framework-owned-adaptation).
Linux refreshes encoder caps from that observation and uses raw or requested
startup hints until it has a cadence sample. This avoids the first-frame delay
that x264's variable-rate buffering can introduce on a static source. Windows MF keeps
configured media-type FPS and applies [Chromium's bitrate compensation](https://chromium.googlesource.com/chromium/src/+/6ffa76bb4156526eb14d582183f2bd725e3cd262/media/gpu/windows/media_foundation_video_encode_accelerator_win.cc#119)
to the driver property; transport/FrameDropper retain the logical budget. FPS-only
changes use cadence admission rather than restarting the MFT. Neither a nonzero
H264 VUI rate nor its fixed-rate flag proves actual source cadence.

Default Server adaptation is forwarding-only under [ADR-0013](../adr/0013-embedded-node-local-media.md).
[Simulcast](https://www.rfc-editor.org/rfc/rfc8853) encodings are one source/flow,
not extra publications. Each RID maps RTP/SR to one source timeline. Producers
order encodings low to high; measured bitrate decides fit. Session receive
capabilities reach only assigned peers. Received tracks retain readers/clocks
across codec or feed changes. H264 shares complete
AUs between forwarding and a demand-driven platform decoder; derived outputs keep
source presentation/RTP/SR time and retire only their own derivation. Last incoming
demand releases its reader even while metadata remains. Registered capability,
SDP profile/packetization and actual SPS remain distinct. The SDK matches H264
profiles/packetization and the encoded-input boundary checks SPS; [decoder advertisement](https://chromium.googlesource.com/chromium/src/+/c423d38b941d7e282dcfdf1238d942845553b644/third_party/blink/renderer/platform/peerconnection/rtc_video_decoder_factory.cc)
is neither a forwarding ceiling nor decoded-frame proof. Metadata alone cannot
retire a working connection or permanently reject its flow.
H264 representation compatibility and forwarding-only reception follow the
[encoder contract](./webrtc-encoder-pool.md#30-h264-profile-compatibility).

### Capture And Platform Lifetimes

Local capture has no incoming route lease; publication authority supplies its
outputs. Each encoding fits natural source pixels within the request without
upscaling, and owns conversion, bitrate, keyframe requests and a bounded AU queue.
Only unencoded work may be replaced. Failure affects that encoding's outputs;
stopping capture ends its encodings and source sound. Ordinary resize retains
policy counters; replacing the worker starts fresh policy/parser state while
preserving logical feed, source clock, latest bitrate and the independent-AU gate.
A cadence change resets that encoding's rate sample, independently of siblings.

Windows shares owned GPU textures and source time across independent worker
processes. A child copies into private resources before releasing the shared lock
and encoding. Requested settings arrive through `Start`; bitrate retains its existing
command, while QP and automatic restrictions stay local. Cancelled reads retain
pending results. Geometry changes [drain the MFT](https://learn.microsoft.com/en-us/windows/win32/medfound/mft-message-command-drain)
before reconfiguration and resume at a keyframe. WGC/display replacement and
[D3D11 device removal](https://learn.microsoft.com/en-us/windows/win32/api/d3d11_4/nf-d3d11_4-id3d11device4-registerdeviceremovedevent)
retain source time and unrelated audio/routes; affected child resources are joined
before replacement. Failure before usable output preserves the original device
error. The process boundary contains observed driver callbacks after MFT shutdown;
unrelated failures stay terminal without idle retention or shutdown delays.

For Windows H264 in automatic execution mode, an explicit hardware MFT encode
operation failure permits one replacement with the system software encoder after
the failed child has joined. The replacement retains source time and the latest
bitrate, and must supply a fresh SPS and independent frame before delivery.
Software replacement failure ends that encoding. Device removal keeps its
existing recovery owner; successful hardware under load keeps the existing
quality-adaptation policy.

The media standard owns the [Native codec choice](../standards/media-quality.md#codec-decision).
Native Auto prefers available VP8 when the selecting Browser cannot receive H264.
The replacement encoder uses the same capture and clock. Sender capability is not
preview support. A manual selection the device cannot encode fails before
permission. [Fidelity](./media-fidelity.md) owns colour/tone mapping.

macOS maps original ScreenCaptureKit sample time to host time and copies each
image out of its finite pool once. Stop drains callbacks before releasing conversion
resources. VideoToolbox completes current work before geometry/session replacement;
its native input pool and output callbacks cannot authorize overwriting retained
images. Sound/video stops are independent and share the selected-window/application
filter. Linux Portal owns selection, PipeWire permission and revocation; one image
copy supplies independent GStreamer encodings. Segment running time removes codec
offsets, caps negotiate changes and completed-AU feedback precedes the output queue.
Portal closure stops capture and encodings; PulseAudio system sound stays separate.
Android MediaProjection similarly supplies owned immutable snapshots to independent
MediaCodecs; size changes replace only the codec, FPS uses cadence admission.
Playback sound shares projection authorization. Java owns consent/foreground
service/callbacks; Rust owns capture/encoding. Pending permission and first-frame
waits leave App control available, and the same page lease stops pending or active
work. Platform setup and license/dependency details belong to the
[Native reference](../../crates/native/README.md) and [Android shell](../../mobile/README.md).

### Input And Sound Boundaries

Piik-owned media elements and audio contexts on a page share one device
selection; embedded website players and independent webpage windows retain
system output. The choice is saved in this Browser. A later page uses the
system default until the Browser lists the saved device. Device changes use the
[Audio Output Devices API](https://www.w3.org/TR/audio-output/) and preserve
the previous choice if an active output refuses the change. Retired outputs
cannot change a later selection.

Windows whole-system capture can follow the default render endpoint or bind an
explicit endpoint under the existing capture lease. Explicit endpoint capture
and process exclusion are alternative scopes. An unavailable selected endpoint
ends only source sound; it does not capture another device or stop the picture
and microphone. Local playback-device selection does not change capture scope.

Within one controlling page and its paired App in one room, the share picker
offers each known sound scope once. Named process scopes, exclusions and render
endpoints remain separate choices; this does not detect arbitrary overlap.
Browser system sound is one choice in that scope. Sound stays with its carrier:
watching a silent sibling adds no audio subscription, and stopping the carrier
enables no other share's sound. A later selection is explicit.

The [remote-control standard](../standards/remote-control.md) owns input grants,
targets and release; the platform input below implements that contract.
Linux input adds a [RemoteDesktop Portal session](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.RemoteDesktop.html)
beside capture. Commit requires the selected monitor, EIS devices and first image;
cancellation closes the candidate and preserves the share. Close a pending
[Portal Request](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Request.html#methods)
before its session, including superseded consent. Presentation requests a handoff
keyframe without replacing the producer/clock. EIS regions map to the selected
monitor; paused/removed devices issue [neutral-state releases](https://libinput.pages.freedesktop.org/libei/interfaces/ei_device/index.html#ei_devicepaused)
without blocking another source. Text follows actual device capability.

The optional [GlobalShortcuts Portal](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.GlobalShortcuts.html)
uses the installed desktop identity. Desktop owns one process binding and closes
pending Request/session on cancellation. Actual system description/changes/closure
report that binding, rather than the Browser's preferred chord. Activation revokes
input through the same executor without stopping capture. Linux prefers Super +
Alt + Fn because GNOME reserves Ctrl + Alt + Fn for virtual terminals.

GNOME's [shortcut backend](https://github.com/GNOME/xdg-desktop-portal-gnome/blob/50.0/src/globalshortcuts.c)
marks cancellation, but its [provider lacks external-dialog cancellation](https://github.com/GNOME/gnome-control-center/blob/50.3/global-shortcuts-provider/cc-global-shortcuts-provider.c),
so cancelled consent can remain visible.
Separately, Mutter's [unstarted-session Stop branch](https://github.com/GNOME/mutter/blob/c28623c8d29c7b61ec744cdfdbec36f5e7faef1c/src/backends/meta-remote-desktop-session.c#L634)
can leave its object open. Piik closes its own Request/session/PipeWire resources
and never starts an unapproved session to evade these upstream limitations.
[Verification status](../verification-status.md#device-evidence-boundary) owns the
runtime boundary; [TODO](../todo.md) owns remaining upstream work.

Room voice plays in the Browser. Native system capture can recapture it even with
headphones; Browser [restrictOwnAudio](https://w3c.github.io/mediacapture-screen-share/#dfn-restrictownaudio)
cannot control Native capture. Windows [process exclusion](https://learn.microsoft.com/en-us/windows/win32/api/audioclientactivationparams/ns-audioclientactivationparams-audioclient_process_loopback_params)
excludes the whole Browser tree, including its other sound. App-sink playback
would remove voice from Chromium's [echo reference](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/platform/mediastream/media_stream_audio_processor_options.cc),
while explicit [`all` echo cancellation](https://developer.chrome.com/release-notes/141#echocancellationmode_for_getusermedia)
needs actual device support and can add mic latency. Browser playback remains
the accepted owner; processing the whole Native
mix would change unprocessed source sound. [TODO](../todo.md) owns automatic-exclusion
work; the [Native reference](../../crates/native/README.md) and
[verification status](../verification-status.md) own platform setup and acceptance.

## Design References

- Published 2.x [projectVoiceFlows](https://github.com/TNTcraftHIM/Piik/blob/eef70ffda0ffddce6aec109521ab70871e5b7c2f/internal/server/signal/voice_plan.go)
  supplies the bidirectional, once-per-edge voice-path principle, without importing
  its Host/listening constraints into 3.0.
- [Discord voice-channel text](https://discord.com/blog/text-in-voice-chat-channel-announcement-tiv)
  informs independent conversation and voice participation.
- [Discord multistream](https://support.discord.com/hc/en-us/articles/360045784891-Video-Screenshare-Updates-Multistream-and-More)
  and [LiveKit selective subscriptions](https://docs.livekit.io/transport/media/subscribe/#selective-subscription)
  inform watching only chosen publications.
- [WebRTC DataChannels](https://www.rfc-editor.org/rfc/rfc8831.html) and the
  [WebRTC API](https://www.w3.org/TR/webrtc/) own transport capabilities.
- [Jami file transfer](https://jami.net/swarm-file-transfers/) informs separating
  a file announcement from on-demand bytes and available copies.
