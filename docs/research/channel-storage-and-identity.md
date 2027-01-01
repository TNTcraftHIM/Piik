# Piik 3.0 Room Data And Hosting

This research records the prototype's storage, synchronization, delivery and recovery behavior with its design rationale. The [hosting design](./server-hosting-plan.md) owns channel modes, the directory, room permissions, thumbnails and backup behavior.

## Ownership And Placement

The channel binds a room ID to its creator, who manages the room. The room writer confirms and stores its records. It runs on the creator's device in a lightweight channel and on the Server in a hosted channel.

| Information | Authoritative owner and copies |
| --- | --- |
| Channel identity, users and room-to-creator binding | `Domain` runtime's durable data. Clients and room runtimes receive authenticated identity facts. |
| Room name, icon, access and grants | Room runtime's durable data. The domain directory holds only its authorized summary. |
| Identity images | Small retained metadata at their domain or room owner; independent of the uploader's live session. The directory carries the authorized room summary. |
| Messages, attachment descriptions and bounded image renditions | The room writer saves confirmed history. Readers keep bounded windows in page memory. |
| Attachment originals | The sender keeps the source. Recipients may retain copies for local use. The channel operator does not automatically receive or store them. |
| Presence, available file sources and active activities | Current authenticated sessions. Rebuild these facts when participants reconnect; a saved record does not prove present availability. |
| Live sessions, voice, pictures and route plans | Their active runtimes. Reconnection reconciles existing work; a runtime restart establishes new sessions and activities. Saved data does not restore a call. |
| Drafts and display preferences | The local client, separate from domain/room authority. |

Restoring local preferences never restores room admission, control grants,
held input, passwords or message drafts, and never starts capture or remote control.

A file sender owns its offered content, not the room's management or history.
A local history copy grants no write authority. File forwarding and permanent
storage are different work: an intermediate peer can relay bounded chunks
without retaining the whole file.

### Identity And Profile Reading

The channel retains user identities independently of live endpoints. A past visitor
does not permanently consume an online slot, and admitting new friends does not
delete historical authors, room ownership or room grants. The retained identity
owner stays in the existing domain storage.

Channel managers can hide a member from the directory after all of the
member's sessions retire, including recovering Browser and linked App
sessions. The channel owner is always listed. Hiding preserves the member's
profile, credential, room ownership, grants and historical authorship.
A successful return with the same credential restores the directory entry
and keeps the original author link.
A matching nickname, avatar or short tag is not proof of identity; a fresh
credential remains a different member.

This choice addresses accumulated offline entries while preserving friends'
continuity when they return. Permanent identity deletion would sacrifice that
continuity and is outside this cleanup. Mature products also separate roster
management from account erasure: [Slack retains profiles and content after
deactivation](https://slack.com/help/articles/204475027-Deactivate-a-members-account),
whereas [Discord account deletion detaches retained content from the
account](https://support.discord.com/hc/en-us/articles/5431812448791-How-long-Discord-keeps-your-information).
Piik's cleanup keeps access unchanged; it does not adopt Slack's deactivation
behavior.

An empty name represents an unnamed member in admission, profiles and
stored identities. The UI formats it as a localized guest label with
a four-character tag. Lists add tags to matching chosen names within the same
collection. Identity and mentions still use the full member ID.

The channel owner can enable an optional nickname prompt for unnamed members in
Channel settings. It defaults to off. The Browser remembers dismissal for the
channel and member in that browser profile. Members can edit their profile later.

The App launcher saves a default nickname and avatar for first entry to approved
channels. The default seeds a new channel identity. Existing channel profiles,
including unnamed owner identities, keep their saved profile and credential.
A manual profile edit cancels pending adoption when submitted. The App
profile lookup ends when the channel connection closes.

An edit sends the fields the user changed. The domain merges channel settings and
profile edits, and the current room writer merges room edits. Concurrent edits to
different fields both take effect. Setting an image to `null` clears it.

Joining without a credential creates an ordinary identity. An explicitly supplied
credential must identify an existing user; the authority rejects an unrecognized
credential. A valid operator bootstrap key can explicitly select that operator
identity. When a saved identity is rejected during normal channel entry, the Browser
automatically joins without that credential. Only a successful Welcome saves its
replacement. The requested room and invitation are preserved; local room data is
not erased, and the original user's room access does not transfer.

Live projections carry the lightweight identities they currently reference.
Full profiles and the offline directory are read in bounded batches through the
existing authenticated domain connection. The Browser session owns one display
cache, shared by the people list, mention search, conversation references and
history export. A profile update refreshes the corresponding displayed record;
cached names and pictures never grant room access or prove live participation.
The member directory, name search and new mention suggestions include only
listed members visible to the requester. History, existing mentions and grants
can still resolve retained profiles by member ID outside that directory.
The channel matches saved names. The Browser also matches guest labels in its
loaded mention candidates. Both use NFC normalization and case-insensitive
matching.

## Metadata And Local Copies

Persist stable identities, policy and confirmed content. Rebuild online presence,
route plans and file-source availability from live sessions. Domain directory
updates come from the room owner and contain only the summary a recipient may
see; changing a room name does not introduce a second writer at the domain.

Each user's name and optional avatar belong to that domain's retained identity.
An authenticated user updates only their own profile. The domain writes the
changed member before publishing the summary. A failed write keeps the old
profile on every device. Rejoining preserves the saved profile.

A profile edit refreshes full snapshots that contain that user. In a channel
with room-scoped presence this includes the person's other devices and room
managers whose grant list contains them. Revocation removes that source of
visibility. A conversation snapshot carries no member summaries. Profile
edits leave its session list and the channel's media routes unchanged.

When the same identity receives a new session, its Welcome can precede a
room writer's registration. For one room request timeout the Browser can
keep its selection and confirmed activities for previously readable rooms
that are missing. It waits for a current grant and delivery binding before
resuming. An absent row alone neither refuses nor redeems an invitation.
An explicit denial ends recovery. When the wait expires, the Browser
releases retained captures and stops following sources in those rooms.

With room-scoped presence and only hidden private rooms bound, a reconnect
refreshes the user's devices, the directories of affected rooms and the
endpoints of affected connections. A room can retain its directory while
its writer is offline. Each recipient still receives its own authorized
view. Channel-wide standby, changes to shared routes or other room views,
relisting a member and invalidating a helper can require a wider refresh.

Messages retain the author's user ID and display their current profile, including
when the author is offline; they do not store separate copies of the avatar.
Imported room copies retain the historical author's saved name, including an
empty name, with a new, archive-only identity.
That identity does not create a channel account or receive room access.

User avatars travel in `selfProfile` and `profiles`. A client can ask for
`omitAvatars: true` on a directory page, search or ID lookup to keep pictures
from holding up other traffic on the channel socket. The reply lists only the
IDs whose pictures it withheld in `omittedAvatars`. Those rows carry the original
profile version and a null avatar. Keep a picture already known at that version
or request it by ID when needed. Every other null clears the picture. Older
servers return complete profiles and omit the list.

The browser reads names first. It fetches pictures for participants and
visible people in small batches, one batch at a time on the same socket.
Closing one view drops queued work that no other view needs. A failed read
applies only to that profile version on that connection. A new version or a
new Welcome can load the picture again. Background histories, access lists
and room exports only need names.

The first picture request carries one ID. Later batches grow only when
replies are quick. Starting a remote screen gives its signaling priority
over pictures waiting to be sent. That priority ends when the selected
input is ready, the attempt stops or the room request deadline passes.
Scrolling does not renew the deadline.

The first state on each WebSocket carries the channel icon and the room
pictures visible to that session. A room picture disappears when the session
leaves the room, loses read access or the room goes offline.

The Browser offers `canPatchState` on a full WebSocket
join. A sender that supports patches uses the complete visible state in Welcome
as this connection's baseline. It sends changes as `state_patch` events whose
`patch` field holds [JSON Patch](https://www.rfc-editor.org/rfc/rfc6902)
operations on that state. The sender uses add, remove and replace, with
[JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) paths. A channel change
or a patch as large as a full replacement uses a single replace at the root.
Unchanged views produce no event. Identical consecutive patches can represent
distinct edits and each must arrive in order.

The Browser applies each patch to the last complete wire state before schema
defaults, checks the expanded size and validates the result. Missing fields
stay absent. A failed write, missing baseline or invalid patch ends this
connection. A fresh Welcome establishes the next baseline. Without patches,
unchanged images may still be omitted while `users` and `sessions` remain in
each `state` message.

Channel identity is established independently of room entry. Public rooms use a
normal room URL; a private room's host confirms and saves its invitation or
password grant before entry succeeds. Other private or hidden rooms remain
outside that grant. Access-mode changes retain an existing private invitation
until its owner explicitly resets it; resetting retires old links without
removing existing room grants. When a non-owner leaves a private room, the
room's writer removes that user's grant across all sessions. Other grants and
confirmed history remain intact. Public entry alone creates no grant for a later
switch to private. A returning creator can reopen a saved room while its channel
binding exists. The channel owner can remove that binding. Reading messages or files requires room admission.

The Browser offers `canPageRoomRemovals` on a full join. For a channel
owner with a full view, a supporting Server sends `channel.removableRoomCount`
in place of inline `removableRooms` on join, resume and state updates.
Zero means an empty list. An absent count keeps the inline list.

Expanding the list requests `removable_rooms`. Each reply gives up to 32
entries in ascending room ID order. Pass `nextCursor` as `after` to request
IDs strictly above that bound, even if the entry has disappeared. A null
cursor ends the list. Reopening the list reads it from the beginning.

On a lightweight channel with this capability, `revoke_room_restore`
withdraws a former creator’s restore grant. The Domain checks the grant
at the time of removal. If the room has returned, the request fails and
the Browser refreshes the list. Removing a live room requires a separate
confirmation. The inline list retains the full `delete_room` confirmation.

Copy and QR export use the same complete invitation URL, including its grant.
The page generates the QR code locally.

The Domain derives one six-digit code per room from existing room data.
Public rooms use the room identity. Private rooms use the password digest
when a password is set and the invitation digest otherwise. The same inputs
yield the same code across reconnects and restarts, with no separate code
record. The owner can copy it directly from the invitation.

Entry requires a single matching room in the same channel and an online
writer. If multiple rooms match, use the full invitation link. Hidden rooms
stay unlisted. Resetting the invitation changes the code for a private room
without a password. In a password-protected room, changing the password
changes the code. A password-free link leaves the code's password check
intact. Existing grants survive invitation resets and password changes.

Browser room preferences keep one recent room ID per channel and member
on this origin. A successful foreground browse updates it, including a
return to an existing reader. Background subscriptions do not. Leaving or
losing access clears the matching entry. The overview offers a manual
return only while the room is available and readable. The preference
contains no invitation key or code and grants no access.

Scope local copies by domain, room and authenticated user, never nickname or
room title. Source URLs locate the runtime; they are not the room's identity.
Cached content remains a local copy when the room is offline. It cannot reopen
the room, confer management permission or become authoritative by being newer.

Opening the conversation loads recent history for that room. Attachment
originals load on demand.

### Messages And Attachments

| Record | Durable information |
| --- | --- |
| Message | Stable identity, authenticated author, room-confirmed order and send time, text, attachment descriptions and message reactions. |
| Attachment within a message | Stable identity, filename, media type, byte size and expected whole-file digest. |
| Image presentation | Optional dimensions and preview reference on the same attachment; no separate image storage or delivery lifecycle. |

Mentions refer to stable user IDs and UTF-16 ranges in the confirmed text;
renaming a user does not retarget a mention. They grant no room access. A reply
addresses the original message by its room sequence and stable message ID.
The room writer verifies both and stores the target sequence and notification
choice. The reader resolves the quote against the current target. The sender
may turn off the reply's author notification. Copies remap historical identities
while preserving room-local reference sequences.

The room host initializes the latest confirmed message sequence from its stored
history. The domain projects only current-host confirmations into authorized
room summaries, so a closed conversation can show an unread dot without joining
media routes or loading every room's history. A read marker belongs to the local
browser's channel/user/room scope. Only a visible, focused conversation at its latest
messages advances it. A supporting room writer can locate the first surviving
message from another author after a reader-supplied sequence. It returns the
sequence privately, and the reader loads the surrounding page through ordinary
history. Background voice, watching
and transport reading are not read receipts, and sequence differences are not
exact unread counts. Inline
mentions and replies highlight the addressed user in received conversation;
there is no separate offline push or global mention-count service.

Send time and author belong to the message rather than a second copy on every
attachment. A text message can contain attachments, and an attachment message
can have a caption. Store descriptions inside the confirmed message, rather
than creating an upload/pending/commit lifecycle for metadata. The room writer
saves the message transactionally and restores it on ordinary restart.
Serving availability is derived from current
sender offers. The saved message carries no availability flag.

All sixteen reactions count accepted actions, including repeated actions by the
same person. The room writer confirms each action once and emits its live effect
after the owning turn commits. For a message reaction the writer checks the
selected message's room sequence and stable ID. Message totals are saved with the message;
history restores totals without replaying effects. Picture totals belong to the
publication and disappear when it retires. Reactions to people on the couch stay
ephemeral and have no totals. These targets share room authorization and the
existing conversation carrier; they do not introduce another permission owner.

The sender prepares readable local content and its digest before sending one
chat command. A retry returns the original message, including its original
attachment descriptions. Room identity, message sequence and attachment identity
locate a description for authorization; no separate metadata service is needed.

## Confirmed History

A send carries a stable retry identity. The room writer authorizes the
authenticated author and commits the message, its order and retry identity in
one transaction. After commit it returns the confirmed identity and order to
the sender and sends the change to current readers. A successful save confirms
the send independently of delivery to readers or attachment copying. The sender
replaces its pending local echo with the confirmation. Only confirmed records
enter the reading window.

A retry returns the existing confirmation while the message is retained.
Automatic retries stay within the advertised recovery window. An expired send
requires a new explicit action.
[Conversation transport](./channel-network-design.md#authority-and-information-boundaries)

[Matrix transaction identifiers](https://spec.matrix.org/latest/client-server-api/#transaction-identifiers)
provide a reference for identifying a retransmission. This does not require
Matrix federation, multi-writer merging or replicated confirmation.

The shared Rust room rules use incremental SQLite transactions in Native and
IndexedDB transactions in Browser/WASM. The core prepares the confirmation with
its attachment descriptions. Browser room operations wait for the transaction
to commit. Storage failure leaves the confirmed order intact and permits the
next command to proceed. [IndexedDB transaction completion](https://developer.mozilla.org/en-US/docs/Web/API/IDBTransaction/complete_event)

Native keeps each open room in its own FIFO task, which owns the SQLite writer
and file lock from opening through replacement and retirement. Room turns share
a bounded blocking pool; its process-wide capacity follows available CPU
parallelism, with at least two turns so one room waiting on storage can leave
another room able to progress. Session owns registration replies and the socket.
It settles committed local work after disconnect, discards obsolete wire replies,
and joins retiring tasks before reopening the same room. Shutdown preserves the
first error while finishing started work and releasing resources.

The room writer owns its room's time and progress. An unanswered turn remains
with that binding until the writer responds or the binding retires. The binding
tracks reply ownership and deduplicates its route wake. Initial synchronization
belongs to the binding itself. A room without its first
projection is unavailable. Callers end their own waits, and an unconfirmed write
has an unknown outcome. A slow request does not revoke a binding or interrupt
its working media.

Readers load a bounded recent window at a fixed history boundary, then continue with
confirmed changes after that boundary. Older pages are requested when needed.
Each page is limited to 50 records and 256 KiB of serialized message data,
accepting at least one record so pagination can always advance. SQLite and
IndexedDB read incrementally through the same Core accumulator. The Browser
keeps a contiguous reading window bounded by 4 MiB and the existing record
limit; dropped records remain available through ordinary history requests.
Snapshot and live delivery share the same room order so a message arriving during
loading is neither missed nor rendered twice. The
[Matrix sync model](https://spec.matrix.org/latest/client-server-api/#syncing)
illustrates separating recent history, older pagination and subsequent events.

For history, the Browser requests both `inlineImageInfo` and `inlineImages`.
A supporting writer returns the former, giving each thumbnail's media type
and dimensions without its bytes. An older writer returns the latter with
bytes, as a new writer does for an older reader requesting only that part.
The reply lists the supplied form in `parts`. An omitted part gives
[no evidence of deletion](../standards/versioning.md#extending-interfaces).

As pictures approach the viewport, the Browser requests `inlineImages`
alone through the current room binding. This ordinary history read fills
missing thumbnails without moving the reading window. A pending or failed
read leaves the picture unresolved. An `inlineImages` reply that answers
the request without that thumbnail leaves the attachment card available.

The page reuses thumbnail bytes across writer changes within the same
history lineage while read access lasts. Revocation or a new lineage
discards them. Late replies cannot restore deleted messages or cleared
thumbnails. Live messages and attachment originals keep their existing paths.

On reconnection or a change of room writer, refresh the latest messages and
the older ranges still open on the page or in the room window. The reader
keeps one latest range per room. Each view can hold a separate older range
under the same limits. Apply confirmed changes and removals to overlapping
rows in every view. Closing a view releases its older range. Reloading or
re-entering retrieves history from the room writer. Browser room authority
and retained attachments use their existing IndexedDB stores. localStorage holds
origin-scoped admission credentials and personal reading/display preferences.
Original author departure does not erase confirmed messages.

The page retains a live conversation reader for its selected room and for rooms
whose pictures it is sharing or watching. Each picture's chat overlay uses that
room's reader; changing the sidebar selection does not replace another picture's
conversation. Only the selected conversation requests history pages. Overlay
effects use live confirmed text, with a bounded single-line summary for long
messages; loading history never replays effects or alters the stored message.

The current room-host binding scopes history requests and live replies. A fresh
binding replaces the previous reading window with the writer's current result,
even when its newest message is older or the history is empty. Only live arrivals
from that binding can extend the refreshed window. Restore stops the previous
writer and registers the same room identity with a fresh binding. The writer
creates a new persistent history lineage when it creates or installs a room.
Ordinary restart and rebinding preserve that lineage. An authorized reader
retains its personal read position within the same lineage and starts at zero
when a saved position belongs to a different one. Portable room archives
carry the policy and history rows. Their installation assigns the local lineage.

Do not silently evict the room's confirmed history as if it were a participant
cache. If storage cannot accept a message, report that failed send and preserve
existing data. Participants may reclaim their reading cache independently.
The bound room writer is the sole source of live history and confirmations.
After an explicit Browser room creation or installation, request persistent
storage for the origin without blocking the room. The writer's Records panel
reports the browser's actual protection state. This eviction policy is separate
from transaction durability and participant attachment retention.

## File Sources And Reachability

Attachment records and bounded thumbnails are distributed with chat through the domain WebSocket; other file
bytes and pull control use the existing room peer network. A readable description
does not prove that its bytes are currently reachable. The sender prepares a readable source before submitting the description.
The room writer accepts original-file offers only from the message’s authenticated
sender. The uploader page supplies the original. A linked App can relay
file ranges while the page is open. Closing the page ends its offer, even
if the App stays open. The sender can renew the offer after reconnecting
while the original is still readable. A recipient’s downloaded or cached
copy is available for local use only.

### File Identity And Untrusted Copies

The sender’s offer indicates availability. Its authenticated message supplies
the content identity, which the room writer confirms with the attachment record.
The receiver authenticates that record through the shared room-control boundary,
independently of the serving endpoint or intermediate relays. A provider cannot replace the expected size, digest or
verification data. Changing file contents creates a new attachment, not an update
to copies of the existing one.

The same boundary must protect verification metadata across hops. Per-hop WebRTC
encryption alone does not stop a participating relay from substituting both the
bytes and a self-reported checksum. [RFC 9530 section 6](https://www.rfc-editor.org/rfc/rfc9530.html#section-6)
explains this distinction between content digests and authenticated metadata.
Use the common authority mechanism and maintained cryptographic primitives;
do not invent file-specific identity or a second trust system.

Use the confirmed whole-file digest for the initial model. Network chunks are
transport units, not independently verified pieces. Splitting a large transfer
into bounded messages does not require fetching different pieces from several
providers. A relay may forward the stream before receiving the whole file;
a receiving client keeps its copy temporary until its final size and digest match.
Only then may it open or preview that copy or mark the download successful.
No per-piece verification metadata is required for this model.

### Shared Delivery On Existing Room Paths

Select paths from the sender’s serving endpoint to interested recipients over
confirmed connections. The [network model](./channel-network-design.md#room-bootstrap-and-activity-paths)
owns route admission and repair; file work adds range demand and progress.

One Core byte-delivery engine serves file and forwarded-media ranges under their
separate plans. It owns request admission, shared ranges and cancellation.
Browser and Native adapters execute its effects; their connection owners hold
the physical control and bulk channels.

1. Authorize message attachments against current room access and the retained
   message. A digest identifies bytes, not permission.
2. Reuse an active distribution from the sender using known room connectivity
   and capacity. Keep a working flow. If its path fails, repair the path or wait
   for a readable source from the sender. An offer alone does not establish file
   reachability.
3. Aggregate concurrent requests for the same attachment, range and authorized
   distribution. A shared upstream path carries one response, copied only at
   branches with demand. Keep recipients' progress separate from this shared work.
4. Forward through bounded windows and buffers. Relays pass along bytes during
   the transfer. Recipients may retain verified copies for their own use.
5. Repair a broken edge through the room controller and reconcile the affected
   range requests. Cancel removes that recipient's demand; it does not retire
   delivery still needed by others. Release a shared flow after its last demand.

A Pull from a known current peer can arrive before its room grant or byte assignment.
File and forwarded webpage delivery retain bounded request metadata. Reading
or sending bytes requires both the matching grant and plan. Pulls admitted by
the same update open in arrival order after previously admitted ranges. A
matching range keeps its place and serves all its remaining consumers.
Cancellation, peer retirement or revocation retires the corresponding request.

Range responses and cancellation are accepted only for their matching active
request. If only the bulk lane closes, the requester queues a cancellation
on the surviving control lane for each outstanding pull. The local demand
waits for the replacement lane and retries with a new request ID. Closing
both lanes retires the old requests at each endpoint.

If an established bulk lane closes during a temporary disconnect, its
initiator keeps the pending reopen until the connection and control lane
are both ready. A new room snapshot is unnecessary. Removing the room
lease retires the pending reopen.

The receiver can see a replacement before the old bulk lane's close
notification. It retires the old binding once before installing the new one.
A live lane still rejects duplicates. On Native, control messages following
the new lane's announcement wait for that binding decision. This keeps the
old lane's cleanup from cancelling a new pull on the surviving control lane.

The [control queue](../../crates/core/src/byte_delivery.rs) reserves space
for one cancellation per outstanding pull. Admission counts all queued
frames, including earlier cancellations. Pulls refused before admission
report pressure locally and consume no cancellation space. Admitted frames
keep their order, so a cancellation cannot overtake its pull.

For S-R with R-D1, R-D2 and R-D3, aligned concurrent downloads can share one copy
of each range over S-R; R forwards to the three branches. Independent downloads
from S would send three copies over S-R. This is a topology example, not a measured
speedup. When S itself has several required outgoing branches, its upload follows
that fan-out; the sender uploads one copy per required branch.

One-copy sharing applies to overlapping range demand while the data remains in
flight or cached. A late recipient may require another read. Keep per-branch
windows bounded so a slow recipient can resume from its retained offset without
forcing other branches to wait or retain unlimited data. File traffic still consumes the real forwarding capacity of each endpoint.

An admitted download keeps its written offset while its source or upstream
changes. When a route from the sender becomes reachable again, it resumes from
that offset. If a remote room writer disconnects or its page reloads, the
receiving Browser can keep its open file, digest and confirmed offset for the
remainder of the room's recovery window. The old plan cannot authorize further reads.
The same participant session needs the original creator, history lineage,
read access and a new receiving plan for the same file size and digest.
The writer must confirm that plan within the original 20-second window.
Once confirmed, the download can keep waiting for a holder beyond the
deadline. The writer matches the returning offer to the waiting receiver
without a page watching the attachment or polling for availability.
An older writer may refuse the request immediately if no holder is online.

The writer registers one request per receiving session and attachment.
While a file has no holder, its requests do not contribute participants
to forwarding or trigger path discovery.

A pending write can finish once. A different room copy, the end of the room's wait,
revocation, message deletion, cancellation, expiry before confirmation or
withdrawal of the receiving plan releases the temporary file. Final digest
failure discards the temporary copy. Whole-file verification cannot identify a good prefix or
the particular source/relay responsible for corruption. Retrying starts a new
download, without a second automatic source-recovery policy. An end-to-end
mismatch alone cannot identify which endpoint to penalize.

The [WebRTC DataChannel API](https://www.w3.org/TR/webrtc/#rtcdatachannel) supplies
per-hop queue signals; each recipient's bounded pull limits its in-flight demand.
`bufferedAmount` does not prove downstream storage consumption. Keep bulk data
out of the ordered control queue, while sharing transport ownership and admission.
Separate queues do not isolate physical bandwidth.
Downloads belong to the participant session. Closing a chat panel or stopping
video does not cancel a file transfer's needed connection; completion releases
only that transfer's resources. Image preview URLs belong to their view.

Use a writable local sink, not an unbounded in-memory Blob. Unsupported storage
is an explicit capability result. Start with recovery of an active task across
connection loss; persistent downloads across process restart are not required
for the first transfer implementation.

The [attachment card contract](./server-hosting-plan.md#what-an-attachment-card-promises)
owns availability and local-copy actions when the sender leaves or returns. Stopping
the room runtime pauses remote operations and delivery. Removing access or
withdrawing an attachment stops authorized delivery. These events do not erase
recipients' existing local copies.

An active reader can observe the original availability of the attachments in
view. The room writer answers from current sender offers, returning one
boolean per requested key. The advertised limit covers one history page at
the maximum attachment count per message. Changing the room binding or
leaving the read session retires its observation. A local original can be
opened immediately.

[Jami's file transfers](https://jami.net/swarm-file-transfers/) informed the
separation between a file announcement, on-demand download and retained local
copies.

### Torrent Comparison And Scope

[BitTorrent BEP 3](https://www.bittorrent.org/beps/bep_0003.html) distributes load
by letting downloaders exchange pieces. It includes piece availability, request
selection and piece hashes; a [magnet link](https://www.bittorrent.org/beps/bep_0009.html)
identifies content and enables metadata retrieval, rather than supplying a route.
Adopting a full swarm would add scheduling and discovery alongside Piik's room
network. Exchanging incomplete copies would also benefit from verified piece
identities; a whole-file hash only identifies corruption after assembly.

Piik shares overlapping requests over its authorized room graph. Concurrent request aggregation has
a separate published precedent in [CCNx section 2.4.2](https://www.rfc-editor.org/rfc/rfc8569.html#section-2.4.2);
this is an experimental protocol reference, not a proposed Piik dependency.

Publish attachment metadata to the room, but request large file bodies only for
interested consumers and necessary relays. Proactively filling every participant's
cache would spend bandwidth and storage even when nobody wants the file. Keep
whole-room push and a torrent-style multi-source piece scheduler out of this model.

### Retained Files And Images

A retained file can survive a session. The sender can offer a retained original
again while admitted to the room and able to read it.

The Browser participant retains confirmed sent files and verified completed
downloads in one IndexedDB store, scoped to its domain and user identity. File
bytes and their confirmed descriptions commit together. The cache retains at
most 256 files and 256 MiB, reclaiming oldest entries first. Reopening can make both kinds of copy
available to the local reader. Reclamation withdraws offers that depended on
reclaimed sender files and leaves history intact. An active
sender adopts its committed readable copy, so moving the originally selected
file does not break that source. Cache eviction does not retire the copy already
held by that active page. Explicitly saved user files remain outside cache cleanup.

OPFS holds temporary streamed downloads. A retained IndexedDB copy must be
independently readable before its temporary file is removed. A linked App or
Server can own room policy and history and relay file ranges. Hosting a room
confers no authority to offer participants’ originals.

Saving a browser download into the system's Downloads directory does not give
the page automatic future read access. A sender needs a readable selection,
retained original or granted handle to offer the file. Browser-managed
storage follows [origin, quota and persistence rules](https://storage.spec.whatwg.org/).
A session-only source must not be presented as a retained copy.

The [attachment contract](./server-hosting-plan.md#sending-and-storing-an-attachment)
owns thumbnail persistence and limits. The sender encodes a still frame for PNG,
JPEG, WebP and GIF input, trying smaller dimensions when necessary. Images that
cannot produce a distinct thumbnail keep their ordinary attachment card. Opening
or downloading the original uses a verified local copy or bytes delivered from
the sender, including animation.

Conversation operations use a 30-second confirmation deadline, covering upload
and the room host's response within the bounded image format. Control operations
keep their shorter deadline. At 1 Mbps in both directions a full 512 KiB image
was confirmed in about 11.6 seconds through both Native and Browser hosts, so a
10-second wait reported failure after a successful commit (`c5390f85`). The same
nonce and confirmation owners handle retries; there is no separate image retry
protocol.

The writer checks the aggregate byte budget, declared dimensions, raster
signature and attachment binding. Live sends require the thumbnail role and
reject original bytes supplied as a thumbnail. The conversation frame
budget covers the complete message including encoding overhead. Reading a
thumbnail requires no file route. Original-image and avatar
enlargement reuse one local lightbox; closing it keeps the conversation and file
owners alive.
The Browser prepares small square images for profiles, channels and rooms.
The channel owns user profiles and its own picture. Each room owns its uploaded
picture and its choice of built-in icon. The directory and channel backup carry
the built-in icon. An admitted reader sees the picture while reading the live
room. Room backups retain both, as do copies that include room information.

### Image Quality Assessment

The 512 KiB rendition budget fits ordinary screenshots, which a 64 KiB budget
excluded: two 2048 px UI screenshots were 105 and 178 KiB as PNG, and a
2048 by 1536 WebP preview of a large photo was about 454 kB. These are local
preparation checks, not population estimates (`2bafb3bc`, `c5390f85`). The
budget is independent of Cloudflare's HTTP upload limit.
[Signal Desktop](https://github.com/signalapp/Signal-Desktop/blob/5d1bbb7ee231b35cb9cc8cc449ffb819c528efc8/ts/util/scaleImageToLevel.preload.ts)
scales to 1600 px and a 1 MiB target at its standard level, and Element
[keeps the original](https://github.com/element-hq/element-web/blob/6e55b434cb8b2bc7c70802245727e42c3cf8ce9e/apps/web/src/ContentMessages.ts)
with [previews fitting 800 by 600](https://github.com/element-hq/element-web/blob/6e55b434cb8b2bc7c70802245727e42c3cf8ce9e/apps/web/src/utils/image-media.ts).
These are reference points, not Piik presets.

## Persistence And Recovery

Keep durable domain and room data for the 3.0 communication model, stored
outside program/update files. This does not change the published
[2.x App's process-only room behavior](https://github.com/TNTcraftHIM/Piik/blob/v2.8.2/docs/standards/rooms-access.md#persistence-modes).

The [network model](./channel-network-design.md#activity-and-lifecycle) owns
hosting availability, signaling recovery and participant lifetimes. When the
hosting runtime ends, the room pauses and retains its data. Restarting with the
same data restores that room's identity and history while its directory entry
remains admitted. An open page can seek fresh admission for its own activities
under the [room recovery rules](./channel-network-design.md#activity-and-lifecycle).
Recreating a same-named room without its data creates a new room.

The channel retains a recovery registration while withdrawing an offline
room from public discovery. The creator can manage that registration, and a
known link can show the room's offline status.
It does not automatically become a substitute room host or recover data it never
stored. Continuing a room on another device requires an explicit transfer of
hosting and state. Automatic election and offline concurrent writing are outside
this first model.

### Room Creation And Removal

Explicit creation asks the domain for a fresh room ID and creator binding before
the hosting runtime saves its policy. Host registration only binds an existing
directory entry; automatic recovery cannot recreate a removed room. Explicit
backup import on a lightweight channel may restore an absent entry after
authenticating as that room's creator and checking the directory's admission
policy. Server-hosted recovery from another browser requires an existing
offline entry and the authenticated creator. Only the assigned Server writer
can register a hosted copy. An archive's identifiers alone grant no authority.

The directory records the accepted installation using the room's existing history
lineage. First registration completes the creator's creation reservation; later
ordinary registration must match that saved installation. An explicit restore
commits the local copy, then asks the Domain to accept it on the creator's
authority before registering. A superseded copy stays unavailable and reports
its own refusal without ending other rooms. A Hosted room's creator can still
explicitly restore it while its writer is unavailable.

App creation sends the allocated ID and room settings. The authenticated hosting
runtime constructs and validates the policy through the shared core. Opening
an existing room reads its saved policy. A settings rejection before installation
releases the creation reservation. A lost or unknown result retains it; only
an explicit opened result confirms the room to the requesting page.

In a lightweight channel, removing only the directory entry retires room access
and activity. The creator keeps the local room data even if the host comes
online during confirmation. The creator can also delete an online room's policy
and history. Its writer commits that deletion before the channel confirms
directory removal. If directory removal fails after the commit, the old binding
retires and the offline entry remains available for explicit removal.
An authorized deletion can finish after the requester disconnects.

Removing a Server-hosted room follows [room maintenance](./server-hosting-plan.md#room-maintenance).

### Backups

The [storage and backup contract](./server-hosting-plan.md#storage-recovery-and-backup) covers who authorizes an export, message thumbnails and attachment originals.

| Export | Contents |
| --- | --- |
| Channel backup | Made by the channel operator: channel identity and settings, users and room directory. Room records remain with their room owners. |
| Room backup | Room identity, settings, grants and complete confirmed history; available local file originals are included by default and may be excluded explicitly. Restore preserves the original room and owner. |
| Room copy | Complete confirmed history and reaction counts, with the same choice of local file originals. Room name, icon and connection/voice settings are optional. Import creates a new room owned by the importer under the channel's room-creation policy. |
| Personal record export | Records obtained by that client. The current text export includes the messages loaded on the page. |

The Domain's SQLite store keeps a channel header, one row per retained
identity and one row per admitted room. Each room row pairs the directory
summary with its accepted installation, which can be empty before the first
registration. Registration and policy changes write that room alone.
Reservations stay in memory. A full checkpoint updates the header and
directory in one transaction, including removal of obsolete rows. If a
room host commits a policy and the directory write fails, the next write
also repairs the directory before acknowledging a new admission.

On open, the host reads the owner and a summary for each room creator.
It checks recovery and deletion references by ID. Full profiles stay in
memory for the owner and for active or recovering sessions. A manager's
view can also retain summaries of offline members with access to a room.
SQLite indexes the existing member rows by credential digest and by listed
member ID and name. Name search scans the listed names to count matches
using the same Unicode comparison as the in-memory directory. The host
reads avatars only for the selected page. Explicit ID lookups still work
for hidden members referenced by history. Backup reads the full directory
from a single database snapshot. Both the Domain and Room SQLite stores use
`WAL` with `synchronous = FULL` (verified after schema version and compatibility
checks); while an active read snapshot is held, truncating and reclaiming old
WAL frames (`wal_checkpoint(TRUNCATE)`) may wait until that snapshot exits.

The first compatible open of a schema 2 channel validates its authority,
moves the embedded rooms to rows, and compares the reconstructed state
with the original before committing schema 3. The App checks the hosting
mode before this transaction can change a Server-only channel. A portable
channel archive still contains the complete directory.
[Recover a channel after an upgrade](../deployment.md#recovery)

Storage schemas and portable archive formats have independent
[version owners](../standards/versioning.md#give-each-identifier-one-job).
Opening an unsupported private store reports `unsupported_storage_version` and
preserves its contents. Use the build that created it to access the existing
history. Import checks the format before replacing a room. Replacing an existing
room keeps the existing room’s current access authority (`access`, `hidden`,
`grants`, `invite_key`, `password_hash`) and restores non-permission settings
and history (including tombstones) from the backup; only importing onto a host
with no local copy initializes access settings from the archive. Room backups
exported by the channel owner (or when ownership is unknown) omit
`ownCredential`; other room creators retain `ownCredential` so they can
recover their creator account. Deleted rows carry
only their room sequence and hashed retry identity, so restore preserves message
order and rejects a delayed send after deletion.

A new Native room is initialized and closed in a private staging directory before
its final database path is published without replacing an existing file. The
room's exclusive file lock covers installation. Room discovery reclaims an
interrupted installation only after acquiring that same lock. An unreadable
room retires its own writer; other rooms can complete restoration.

Excluding file originals preserves attachment descriptions and inline images already
stored in history. The archive's retained-file inventory keeps its existing count
and aggregate-byte budgets; exceeding either fails the export without dropping
individual originals. The user can explicitly export without those originals.

Native room exports copy committed SQLite state on a blocking worker with its
own read-only connection. Policy and history come from the completed snapshot.
Each requested copy owns its worker and cancellation; an export does not block
an independent room's export. Cancellation requests cooperative exit, and the worker retains its database
handles and temporary files until it finishes. SQLite write-lock contention
remains separate from moving the copy off the session's message loop.

Channel backup does not collect other owners' rooms, and exporting a room does
not give its owner the channel's credential database.

The portable channel archive contains a small `manifest.json` for channel metadata
and `users.ndjson` with one retained identity per record. Each record keeps its
existing byte bound; the complete user stream can be larger. This archive
format is independent of the live SQLite checkpoint format. Room backups keep
their existing history and content entries.

Before a channel restore retires its current session, the Browser streams the user
records through the shared Core validator. It keeps identity references, not a
second complete profile collection. Native staging repeats the same validation
at its own input boundary before sending a restore to the service owner.
Malformed records, duplicate identities and missing referenced owners reject
the archive without replacing the current authority. The validated original
ZIP is uploaded without reconstructing its user data in JavaScript.

A room copy carries no credentials, access grants, password or invitation from
the original room. Import uses the ordinary room form, with private access
selected initially, and creates fresh room, message and historical-author
identities. The importer chooses access settings for the new room. Available
file bytes are hash-verified; attachment descriptions remain when their bytes
are no longer retained. This reuses the existing archive and room storage paths,
without automatic replication, ownership transfer or a second storage role.

Restore and copy preserve the reply's reference. Readers hydrate the current
target and show a deletion marker without quoted text for a deleted target.
Stores and archives reject unrecognized content at the typed read boundary.
History reads validate the parts they consume. A text-only page can omit images
without decoding or changing the stored image column; complete export validates
the complete row before installation.

Use the storage platform's consistent snapshot mechanism; native SQLite provides
the [online backup API](https://www.sqlite.org/backup.html). For a room restore,
replace its data and retire the previous durable writer in one transaction.
A failed transaction leaves the existing host and personal activities intact.
After commit, the new binding's ordinary state projection retires the old
activities and reading context. Restoring older history must be distinguished
from ordinary restart, so cached newer records cannot silently overwrite the
restored authority. Live captures, connections and input grants are not backup data.

Domain restore belongs to the existing App or Server service owner. It stops and
joins its Native operators before replacing the domain's checkpoint and retiring
old clients, then uses the restored owner key for bootstrap. Room files stay
scoped to their domain and owner; importing another domain preserves the former
files without registering them under the new authority. A restored directory keeps
the last locally accepted installation for the same channel, owner, room and
creator. An archive cannot authorize a previous installation. Without a current
match the room stays offline until its creator explicitly restores a room backup.
A directory summary cannot recreate missing room data. A pending deletion
belongs to the volume that started it. Import cannot replay an archived
deletion, cancel a local one or re-admit the room during cleanup. If the
destination cannot keep a pending deletion under its current owner, finish
that operation before replacing the directory. Restoring channel settings
does restore the channel creation policy and member list. A room owner can
revoke a grant even when the restored member list predates that account.

Storage commit, Domain acceptance and renewed connectivity have separate outcomes.
A locally committed room restore without confirmed Domain acceptance reports that
unfinished installation; ordinary reconnection cannot implicitly accept it.
After acceptance, a failed registration can reopen the same installed copy.
If the local writer's reply itself is lost, report that the outcome is unknown.
Domain restore likewise reports a committed replacement separately from a later
connection failure. No failure silently reinstalls the preceding data.

A conversation export for reading contains no authentication secrets. A hosting
backup needs private handling because it preserves authority.

## Ordinary URLs And Identity

The owner declined pkarr, automatic address discovery and a mandatory fixed
public Web client. Ship the interface with the domain runtime and keep ordinary
URLs, ordinary browser bookmarks and manual replacement when an invitation address
changes. No project-operated registry is needed.

A persistent domain/room ID belongs to its saved data, not its hostname.
Changing the public URL does not create another domain when the same runtime
and data remain. A returned ID is identification, not proof of access or trust.

Browser storage follows the
[origin boundary](https://html.spec.whatwg.org/multipage/webstorage.html#the-localstorage-attribute).
A new origin cannot read the old origin's credentials or history.
Opening a new address or updating a browser bookmark does not provide
cross-origin identity recovery; a new invitation alone does not
restore an old user's management permission.

App-held room data can survive a domain URL change without moving its files.
App owns the last successful publication setup. Manual reopening and automatic
startup read that setup; unsubmitted form drafts do not replace it. The bound
port, publication settings and supplied console language are saved together.

From 3.2.1, a saved `link` mode with neither a recorded provider choice nor a
`tunnelServer` follows the recommended automatic provider, Piik Tunnel at
`https://piik.cc`, on the next manual or automatic start. A first Cloudflare
choice in 3.2.0 without prior tunnel use has the same stored form as the old
default. A retained server in `link` mode records a switch back to Cloudflare.
Keep that choice and newly explicit Cloudflare choices, as well as LAN, external
origins and configured tunnel servers. This decision needs no storage migration
and never switches a running channel.

The App saves the chosen loopback port for its local channel and reuses it across
starts, keeping the owner's browser origin stable for file caches and preferences.
If that address is occupied, startup reports the address and allows retry after
it is released. A public invitation URL may still change independently.
A Browser-held room authority additionally needs access to its original local
data and credential. Explicit export/import can support that move; it is separate
from editing a bookmark. This is part of Browser hosting design, not a reason to
introduce a mandatory fixed website.

A room hosting backup may contain its exporting owner's own personal credential.
Explicit import verifies that credential with the target domain and completes
ordinary admission as the same domain/user before replacing hosting data. An
archive's IDs alone cannot establish that identity or grant domain administration.
