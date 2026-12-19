# Current Status

Remaining work is in [TODO](./todo.md), and the limits of the evidence are in
[verification status](./verification-status.md).

## 3.0

Server, Native and Browser/WASM share one Rust core and one Web UI.
[Architecture](./adr/0016-shared-rust-core.md)

The channel owns identity and room discovery.
[Naming](./standards/naming.md) The room writer runs on the creator's
device in a lightweight channel, which an App starts, or on the Server for a
hosted channel. The public Demo profile admits guest-created rooms by
invitation and scopes member presence and preconnections to shared rooms.
[Hosting and moderation](./research/server-hosting-plan.md) ·
[Server settings](../crates/server/README.md#member-visibility)

Conversation reaches the room writer through the channel's signaling WebSocket. Each screen,
voice source, attachment source and forwarded webpage source uses its own delivery
paths on authorized connections. Server forwarding uses the Server's Native
endpoint for eligible traffic in rooms that allow it. A channel can require it
for screen, voice and byte delivery between participants.
[Network model](./research/channel-network-design.md) ·
[Forwarding](./research/channel-forwarding-plan.md)

An attachment's uploader supplies its original under their own identity;
currently the uploader's browser page holds and serves the original, while an
approved linked Native helper relays live transfers without originating a
readable file yet ([TODO](./todo.md)). Recipients keep their own downloaded
copies for local use; they do not supply those copies to other members. Live
relay remains separate from original-file ownership.
[Attachments](./research/channel-storage-and-identity.md)

Automatic screen admission uses current RTC estimates across the participant's
rooms. Approved linked runtimes share startup copies and one additional-copy
check, using an active member's reference when the sender has none.
The shared connection pool grows after activity and repair
requests and retains confirmed pairs for reuse. A playing branch can compare
an admitted nearer parent and move after receiver proof. Sustained sender-side
limitation can also open a comparison with another participant. Browser and
Native encoder observations follow their actual encoding lifetimes. A controlled
intermediate-relay bottleneck improved after such a move. A shared-uplink control
retired the duplicate source copy while both viewers continued presenting;
difficult-network acceptance remains open.
[Topology decision](./adr/0018-quiet-topology-improvement.md)

Browser rooms are stored in IndexedDB through WASM and Native rooms in SQLite.
A person can have separate Browser and App endpoints. App hosting follows the
Native process and Browser hosting follows its page: connecting an App leaves
existing Browser rooms in their pages.
[Data model](./research/channel-storage-and-identity.md) ·
[App link](../crates/server/README.md#local-app-link)

The Windows and Android Apps use the shared interface in a system WebView and
also support a Browser entry. [Desktop runtime](./research/cross-platform-client-runtime.md#30-system-webview-client-evaluation)
The [Server/App reference](../crates/server/README.md),
[Native reference](../crates/native/README.md) and
[Android runtime](../mobile/README.md) cover platform setup and use.

## Accepted Release Contract

For the 2.x compatibility baseline, see the
[release contract](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/status.md#accepted-release-contract)
and its [versioning rules](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/versioning.md).
The [3.0 versioning standard](./standards/versioning.md) defines the product-version
handshake and compatibility baseline. [GitHub Releases](https://github.com/TNTcraftHIM/Piik/releases)
lists published versions and packages.

## Accepted Interaction Phase

The 3.0 shared UI brings conversations, files, screen sharing, selective
watching, room voice and attended input into the same room. Full and Minimal
share one room layout and activity lifecycle. Minimal is the default until the person chooses a layout.
The [room guide](./guide/room-tools.md) covers sidebar tabs, layout changes
and leaving private rooms. The [sharing guide](./guide/sharing.md) covers
pausing, encoding options and OBS WHIP.
[Interaction design](./research/room-interactions.md#workspace-hierarchy) ·
[Visual language](./standards/visual-language.md)

## Deployment

The [Server/App reference](../crates/server/README.md) covers runtime setup.
[Deployment](./deployment.md) covers packaging and rollout.
See [verification status](./verification-status.md) for current platform,
browser and media evidence bounds; exact shipped build identities belong to
release metadata.
