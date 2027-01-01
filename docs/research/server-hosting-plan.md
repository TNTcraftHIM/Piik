# Channel Hosting and Room History

This document owns the agreed 3.0 channel hosting, room access and moderation model.
The channel's operating mode assigns the room host. Members use one **Create room**
action. Public or private access is a separate room setting. The
[TODO ledger](../todo.md) tracks what the prototype does not yet implement.

## Channel modes

| | Lightweight channel (轻量模式) | Hosted channel (托管模式) |
| --- | --- | --- |
| Started by | Piik App, or a standalone Server configured for lightweight operation | A standalone Server configured by its operator |
| Channel service | Channel identity and picture, member identities, room directory, signaling and peer coordination | The same channel service, plus the room host for every room |
| Room authority | The creator's hosting process handles admission, room settings, messages and attachment descriptions | The Server runs the same room authority. The creator remains the room's manager |
| Creator's device goes offline | The room goes offline when its hosting process stops. Its entry leaves the public lobby. Its own host can reopen its local data | The room stays available to permitted members while the Server runs |
| Attachment originals | The sender provides the bytes. Recipients can save a local copy | The same sender-to-reader file path |

An App starts a lightweight channel and follows the selected mode when joining
another channel. For room $r$ at time $t$, let $W(r,t)$ be the set of valid
bound writer processes. The invariant $|W(r,t)|\leq 1$ permits an offline room
with no writer. The current writer commits a message before confirming it.
Live history reads require a registered room, a serving writer and a session
admitted by the room. The creator retains the management identity in both
modes. [Room maintenance](#room-maintenance)

## Channel and room directory

The channel keeps its own identity, picture, member identities and the room bindings needed for discovery and moderation. The current room host supplies the permitted live summary (name, short description, built-in icon and visibility). The room host owns the uploaded room picture, admission and confirmed history. The same placement rule applies to every creator. When the channel creator hosts a room on the channel machine, the room data is local to that machine because it is the room host, just as it would be for another member.

The shared lobby lists reachable, discoverable rooms. Publish a room after its host is bound and can serve it. When that host goes offline, withdraw its public entry. A known room link or a member's own local room can show a scoped “room offline” status. The operator can manage bindings by identifier even when the room is offline. A hosted room is still online when its human creator leaves. A lightweight channel can carry room messages over signaling while the room host confirms and saves them.

For a room already visible to the viewer, the channel can explain why hosting
ended. A lost connection remains a disconnect after the session expires.
An explicit departure by the hosting session counts as a stop, as does a
writer shutting down after a storage failure. Once a policy allows the room
again, hosting stays stopped until the host reopens it. Accepting a replacement
copy retires the previous one. If registration is interrupted, the accepted
copy can still register while the previous copy remains ineligible.
The channel forgets the reason on registration or restart.
While a new writer prepares its first view, the room can still be unavailable.

An unreachable direct route can use a relay to the same room host. When that process stops, the channel has no copy of the guest's room history to take over. A lightweight room's host can retain its settings, history and thumbnails in its own App data or the originating browser profile. Server-hosted channels retain these records centrally for every room. In both modes the channel owner's authority to remove a room is independent of admission to that room.

### Guest creation and the public Demo

The channel owner sets one creation policy. It can allow members to create
ordinary rooms, limit members to invite-only unlisted rooms, or reserve
creation for the owner. Check the policy at the channel authority on
creation, renaming, visibility changes and host registration.

The [public Demo preset](../../deploy/systemd/piik-demo.conf.example) starts a
new lightweight channel with no default rooms. Visitors can create invite-only
unlisted rooms. Entry requires an invitation or existing admission.
Their room titles, descriptions and images are absent from strangers'
directory, search and invitation landing metadata. The operator can list
their own public rooms in the shared lobby. A locked room that appears in
a directory has different discovery behavior from an unlisted room.
Media relay and STUN are configured independently of hosting mode.

The channel reserves the room for its creating session until a writer binds.
The session releases its reservation when creation fails before the writer
takes over. After an uncertain restore, the creator checks the room list on
reconnect before retrying. Stopping a guest runtime keeps a private recovery
registration. An unbound reservation expires when its
creating session ends and is omitted from the checkpoint. If a guest writer
saved a new room locally but never registered it, that local draft cannot
reopen the expired directory entry. Removing a bound entry retires it.
[Prosody MUC room creation](https://prosody.im/doc/modules/mod_muc) ·
[Room admission](../../crates/core/src/channel.rs)

### Reopening a room

A room's saved identity, invitation address and browser origin have distinct
lifetimes; the [identity and URL contract](./channel-storage-and-identity.md#ordinary-urls-and-identity)
owns credential recovery and moving local data. A Quick Tunnel provides a temporary
channel address. Stopping and starting a screen share within the running channel
does not rotate it. After its hostname changes, share the current invitation.
For repeat guest access, deploy a stable URL and retain the channel data. The same
browser profile can reuse its saved credential while that channel recognizes it.
[Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) · [Browser storage keys](https://storage.spec.whatwg.org/#storage-keys)

## Sending and storing an attachment

The room records text, replies, reactions and the attachment's name, type, size, digest and an optional thumbnail of at most 1280 pixels on its longer edge; a message's thumbnails share one 512 KiB budget. The thumbnail is message metadata. It follows the message's access and history export in both modes, with separate removal through [room maintenance](#room-maintenance). Each room's existing writer persists it. The receiving device can display it with history even when the original is unavailable.

The original's MIME essence describes its format independently of preview
support. A thumbnail is validated by its own raster format, attachment binding
and the limits above; its availability does not imply that the device can preview the original.

The recipient can fetch the sender’s original over peer edges or an authorized
server relay’s reliable file channel. The room creator’s role alone assigns no
relay traffic. Downloaded and cached copies are for local use. The
[room-data model](./channel-storage-and-identity.md#file-sources-and-reachability)
owns source eligibility. The [routing proposal](./channel-forwarding-plan.md#server-transit-by-payload)
owns which traffic the service admits.

A person can share a cloud-drive link today. A future bot or integration can copy an accessible original to WebDAV or S3-compatible storage on the operator's behalf and publish the resulting reference after the copy succeeds. The external service owns that copy's access, retention and space. A pasted link works as an ordinary chat link. Native adapters and a plugin framework are separate product work.

## What an attachment card promises

| Evidence available to this reader | Action |
| --- | --- |
| A Windows App download completed on this device | **Reveal in folder** selects the saved file in Explorer. The built-in local channel can do this directly; external channels still require confirmation. If the saved copy is missing, clear that action and allow another download when file bytes are available |
| A Browser accepted a download request | Leave the progress and save location to the browser, and keep offering **Download** |
| The sender can supply the original, or Piik can read a verified local copy | Download or view the original on this device |
| No original can be fetched or read locally | Show that the original is temporarily unavailable. Keep the filename and thumbnail visible and allow a retry when the sender’s original becomes available |
| A member published a separate external link | Open the link under its provider's access rules |

The Windows App records the path and file identity of a completed download.
Opening its location checks that the path still contains the saved file.
The attachment card stores an opaque reference scoped to the receiver's site,
identity, room and attachment. Clearing the room cache preserves the card's reference to the saved download.
Deleting the message removes that reference. The recipient keeps their saved file.
A sender going offline removes its offer. A readable local copy remains usable
on that device. A future **Expired** status would require the room writer to
record that the share ended.

## Room maintenance

| Action | Who can do it | Boundary |
| --- | --- | --- |
| Set channel creation and discovery policy | Channel owner | Applies to all rooms in the channel and to later registration or visibility changes |
| Manage room access and invitations | Room owner | The active room writer records grants and revocation. A public directory entry does not grant private entry |
| Enter, read history, download an available attachment, speak, watch or share | People admitted to that room | The channel owner follows ordinary admission to private content. Remote input follows the [remote-control standard](../standards/remote-control.md) |
| Forward a particular flow | A capable endpoint with an explicit relay assignment and available capacity | A service can forward the assigned traffic without acquiring a personal chat or viewing subscription. A lobby peer can assist rendezvous |
| Delete one message | Its authenticated author, the room owner or an admitted channel owner | The writer removes it in that room, including its reactions, thumbnail and attachment references. Other people's replies remain, with the removed quotation unavailable |
| Clear cache | The person controlling that device or an authorized manager of that room's managed storage | Release disposable copies there and unregister sources that disappear. Keep message history, its canonical thumbnails and users' saved downloads |
| Clear hosted media | The site owner for the site host, or the member operating their own local host | Remove inline images and host-retained attachment caches for this site on the selected host. Keep rooms, members, roles, settings, chat text, attachment descriptions and independently saved files |
| Clear room history | The room owner or an admitted channel owner | The current writer confirms the purge. Preserve room identity, settings, grants and monotonic message sequence. Readers, reconnects and future exports reflect the deletion |
| Remove a room from the channel | Its room owner or the channel owner | The channel owner can remove any binding, including hidden, private or offline rooms, without entering them. Old invites, registrations and activity for that binding retire |

The room writer verifies the selected message's sequence and ID in the delete
transaction and checks the caller's current admission and authority. A host operating
the room's storage processes the content entrusted to it. Previously saved
participant downloads remain under the recipient's control.

Hosted-media cleanup covers active rooms and locally stored dormant rooms on
Native hosts, and rooms bound to the current Browser page on that target.
The writer commits the removal and sends current readers a room-sequence
cutoff. Late history pages cannot restore older inline images, and messages past
the cutoff retain theirs. The result distinguishes rooms whose history failed to
clear from post-commit Native compaction or Browser cache removal failures.

The channel owner's management view exposes only the directory information
needed to identify and remove a room. For a hosted room, removal deletes
the Server's authoritative room records. If cleanup of an offline hosted room
is interrupted, the channel withdraws it from discovery and keeps its ID in the
owner's management list until cleanup succeeds. The owner can retry after a
Server restart. For a lightweight room, an offline
creator's device can retain its local data. That data cannot re-register
the retired binding. A room action never erases files that members saved
independently on their devices.

## Storage, recovery and backup

The room creator authorizes full backups, copies and restores in the room’s Records panel, including when Server hosts the writer. Channel moderation grants directory removal. Other admitted members can export their loaded chat text. The remote writer exchanges room settings, history, attachment descriptors and thumbnails. The browser adds local originals to the downloaded ZIP and retains readable originals locally on restore. **Include
file originals from this device** is enabled by default. The export packages
matching originals the exporting device can read from local sources or cache.
The file inventory counts message attachments with an included original. Two
messages can reference the same original, which the ZIP stores once by digest.
Other attachments are identified by their descriptors in message history.
Restored files are readable locally. A restored original can be offered under the
same [sender rule](./channel-storage-and-identity.md#file-sources-and-reachability).
Channel backups contain channel data and permitted room summaries.
