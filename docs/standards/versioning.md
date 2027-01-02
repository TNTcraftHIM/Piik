# Versions And Compatibility

A release assigns one product version to its App, Server and bundled Web
build and records the full source SHA. See the [publication status](../status.md)
and the [published 2.x contract](#published-2x).

## Give Each Identifier One Job

| Identifier | Meaning and owner | Change rule |
| --- | --- | --- |
| `vMAJOR.MINOR.PATCH` | Public Git tag/product release | Patch: compatible fixes; minor: compatible features; major: incompatible public contract |
| Full Git SHA / `REVISION` | Exact source revision | Changes with the source commit; never use SHA inequality as release ordering or compatibility proof |
| Artifact SHA-256 | Exact packaged bytes in the release descriptor | Each artifact; one source SHA can produce different platform/toolchain binaries |
| Platform application version fields | Generated package metadata | Product version in the platform's numeric format; source SHA stays separate. XML/desktop-format versions remain specification values |
| Product major and minor on 3.0 connections | Derived from the product build version for Domain joins and App discovery | See [Extending Interfaces](#extending-interfaces) |
| Capture probe and encoded-frame envelope | Rust Native capture/media owners; retained standalone helpers own their matched private formats | Internal matched bundle; change only the affected format |
| SQLite schema, App config format, Browser storage-key format | Their storage/parser owners | Change with the actual stored representation; preserve accepted authority across a compatible upgrade |
| Portable backup format | Core backup metadata and the archive adapters | Change when the exported archive representation changes; a new backup format does not imply resetting an unchanged live database |
| Release descriptor schema | Packager and descriptor readers | Describes metadata format, not the product release |
| Room policy and grants | Persisted room authority | Preserve accepted authority across compatible upgrades |
| Share/route/publication/media generations, connection IDs and flow leases | Current resource owners | Follow the lifetime of the resource independently of releases |

Do not reset storage or authorization counters at the first public release:
resetting them for visual consistency can invalidate data or stale-work fences.
The private repository tooling package carries no independent product version. The Node text participant SDK uses the Piik product version.
Local test candidates may set an explicit prerelease version in
`PIIK_BUILD_VERSION`. This prerelease build identity does not declare a public
release: stable-tag selection and publication remain stable-only. The handshake
uses the major and minor from the build version. Build metadata keeps the full
tag and source SHA.
Android versionCode and macOS numeric bundle fields use the major/minor/patch
base. Successive candidates with the same base therefore share an Android code
and require explicit local replacement (for example, `adb install -r`); keep
internal candidate distribution separate from the public channel.
The shared App launcher displays its installed version from the existing launcher
state; development builds also show their short source revision.
The Web help menu displays its bundled build version without a network lookup.
Server startup logs retain the running version and revision. The website may
display GitHub's latest stable tag and `published_at` as optional metadata, never
a manually maintained version or the installed App's identity. Publication time
is distinct from build time; an unavailable check must not block downloads.

### Room link compatibility

Room links use the URL fragment, never the query. For canonical UUIDs, `r`
is the room and optional `i` is its invitation. Each is the original 16 bytes
in UUID order, encoded as unpadded Base64url. The browser and App preserve
the whole pair. Existing `room` and `invite` links remain readable and carry
opaque values; when either long key is present, do not mix in short keys.
The URL representation does not change room IDs, invitation authority or
stored data. Older clients may use the optional fragment field `l=m` to
suggest Minimal when the recipient has no saved choice. From 3.2.1, Minimal
is the default and the recipient's choice takes precedence. Ignoring the
hint preserves admission. Keep this entry point readable across compatible upgrades.

The client sends `enter_room_code` only when the Domain advertises
`channel.roomInviteCodes`. Reading the code with `issue_room_code` also requires
`room.capabilities.inviteCode`. The `room_code` reply carries six digits as a
string, preserving leading zeros. Reading the code does not rotate it or
start an expiry timer. The Domain shares a budget for missing and ambiguous
codes across all sessions in a channel. With one slot left, the member who
last spent a slot gets `rate_limited` across all their sessions. With no slots
left, every member gets `rate_limited`. Both checks precede lookup, including
for hidden rooms. Using a matching code or
receiving a password prompt consumes no slot. Invitation links remain usable.
The room's password governs code entry. The request's `requirePassword` field
cannot change that policy. Clients use the full invitation link when code
entry is unsupported or ambiguous. Existing
invitation links remain compatible with older peers.

## 3.0 Contract Changes

The first public 3.0 release sets the compatibility baseline. Changes to
scheduling, resource cleanup, code organization and presentation alone do not
require new wire or storage identities. Review the actual message and data
contracts, including nested payloads. Extend an existing operation before
introducing an incompatible representation.
An incompatible change needs a concrete requirement that the existing contract
cannot express. Update affected runtimes, previews and guides together. Change
storage identity when its representation changes and explain any required reset.

## Public Compatibility Promise

The protected surface is documented App/Server startup and configuration, room
and invitation behavior, persisted authority, and the Browser/Server/App
interfaces needed for established sharing and viewing. SDK-to-site connections
follow the same participant wire contract. The Node SDK package API is
experimental and may change in any release. Internal Rust/TypeScript
symbols, capture sidecar details within a matched bundle, and undocumented
diagnostic fields are not separately supported public APIs.

- Within a public major, newer releases preserve established workflows and
  accepted configuration and data from earlier public releases. Older clients
  with newer hosts and newer clients with older hosts retain room admission,
  existing invitations, text chat, voice, screen sharing and viewing. A new
  feature, including a management action, may need support at both ends.
  Without it, only that feature is unavailable.
- A Site serves its own Web build, but an already-open page or installed App
  can be older. A launcher page open in a browser can also outlive an App
  restart and use its existing launcher HTTP operations across same-major
  versions. A newer App keeps established workflows with an older Site.
  Check the actual interfaces without requiring identical versions or SHAs.
  An older Web client also uses the room backup GET to create a room copy.
  Keep that response readable for existing requests. If an operation needs
  a newer format, identify the unsupported format before installing data
  and keep the room usable.
- A patch/minor cannot remove a documented command, require a new field from an
  old peer, change an existing field's meaning, revoke valid room authority, or
  turn an incompatible HTTP response into a supposedly compatible WS release.
  Deliberate public breakage needs a major and clear upgrade instructions.
- Within the same major, newer releases open valid data directories and import
  valid backups from earlier public releases, preserving durable authority,
  including grants and revocations. An older release need not import a saved
  archive in a newer format. The importer rejects unsupported formats before
  installing any data and directs the user to a release that supports the format.
- Arbitrary binary/database downgrades, cross-major interoperability, process
  restart without media interruption, and identical performance on every
  OS/browser are not promised. A security repair may restrict previously
  unsafe behavior. Explain the impact.

This does not require retaining every historical implementation. Keep one stable
baseline contract and add to it under the rule for
[extending interfaces](#extending-interfaces). Do not add a flag per feature,
a version-range solver, a general adapter framework, parallel authority
writers or blanket old-client fallback paths.

Within a published major, substantial new functionality can remain a minor
release when older peers retain established behavior and new behavior is
explicitly opted into. A small feature can still be breaking if it unconditionally
changes a strict message, existing semantics or durable authority. Review those
boundaries before choosing the version; neither feature count nor a desire to
avoid a major justifies mislabeling an incompatible release.

## Extending Interfaces

### 3.0

The [references](#references) give the sources. The rule:

- **Two numbers.** A party states the first two numbers of its product version
  in its existing handshake. The session states them in its join, the Domain
  in its welcome or refusal for an incompatible major, and the App in local
  discovery. The Domain publishes the numbers with the session's other facts,
  including those of the room writer's host session. Equal majors pass the
  version check. A major mismatch blocks the connection and prompts the user
  to update the older side. The minor guides which features a client offers;
  operation outcomes do not depend on it.
- **Unknown kinds.** A request of a kind its receiver does not know is refused
  as unsupported in that request's reply. A reply of a kind its requester does
  not know ends only that request, as an unknown outcome, never as success; a
  relay returns the error to the waiting caller. A notification of an unknown
  kind is ignored, and no notification confirms a request.
- **Unknown fields.** The final recipient ignores unknown object members at
  every depth of requests, replies, notifications and state descriptions.
  A relay forwards the conversation object with its unknown members intact. Known bounds,
  types, required fields and kind values keep their defined contracts.
  A writer stores the
  fields it knows, and its confirmation carries the message as stored. Stores
  and archives are the exception, because nobody is there to be told: content
  their reader does not know is refused before anything is installed, at the
  one place that reads an archive in.
- **Room confirmations.** The channel owns the pending request for each binding
  and revision. A writer echoes the original connection, session, request ID
  and time for correlation. Adding optional context must not require an older
  writer to echo it. Delivery and recovery use the channel's saved request.
- **Where an addition goes.** A new action an older receiver must decline uses
  a distinct request. The same applies to a new constraint whose omission
  would widen authority, lifetime, recipients or the operation's target.
  Every implementation understands the constraints defined for its baseline
  requests. Changes to state older observers already display retain their
  baseline update semantics.
- **New forms.** A request names the optional parts and forms it wants, and
  one that names none gets what the first release gave. A part that was not
  asked for, or that the answering party does not know, is absent. Absent is
  neither empty nor deleted.
- **Everything else**, which is changing or removing something that exists,
  waits for the next first number. That number also removes every branch
  written for an older peer.

Within a public major, Browser, App and Server receivers preserve the byte
range of valid envelopes accepted by released peers. The table lists the 3.0 capacities.

| Receiver and unit | Capacity |
| --- | ---: |
| Domain WebSocket frame and complete message | 4 MiB each |
| Conversation request on the Domain, including the complete outer UTF-8 JSON envelope | 1 MiB |
| Encoded peer control frame | 32 KiB |
| Inbound App control WebSocket frame and complete message | 256 KiB each |
| Routed input frame / plaintext command / UTF-8 text field | 8 KiB / 4 KiB / 2 KiB |

New fields must fit the published capacity of the receiving peer. Input text still
has to fit the plaintext command after JSON escaping and wrapping. Field and
permission checks still apply, and the room writer must be able to return the
confirmed message in history.

Oversize traffic may be rejected or end the affected transport. Under load,
the operation or connection follows its existing busy and reconnect behavior.
After a disconnect, callers may have an unknown outcome. Automatic retries and exactly-once execution are not guaranteed.

A new required field or a new value in a set that released readers treat as
closed changes the existing interface. Wire choices at every depth are open
unless their owner identifies the invariant that closes them. Define the
outcome of an unfamiliar value from the first release. A reader skips
unfamiliar descriptive detail and preserves the surrounding state and
authority. An unsupported optional operation ends as unavailable while
established work continues. Values that carry constraints, authority or operation
effects must be understood. Refuse an affected request as unsupported or treat
its record as unknown. Omission preserves baseline state semantics and the
action's constraints. Invalid contents still fail validation for their known form.

An unfamiliar forwarding check leaves existing grants unchanged. A reader
ignores only the unfamiliar byte target. A picture signal and its SDP form
one exchange, so a receiver skips both when the picture state is unknown.
Unsupported viewing reports and check answers fail only their request.

Two optional `join` flags default to false. Without `canPageRoomRemovals`,
the Domain keeps the existing inline [room removal list](../research/channel-storage-and-identity.md#metadata-and-local-copies).
Clients request pages and use `revoke_room_restore` only when the Domain
supplies `removableRoomCount`. A failed revocation never retries as a deletion.
Without `canForwardStrictVideo`, a writer enforcing a
[codec lock](./media-quality.md#codec-decision) cannot use that endpoint
as an intermediate sender for the locked picture. Direct viewing remains available.

An unfamiliar `flow_state` value is ignored in a notification and returns
`unsupported` in a request with an ID. Video failure reports from either
endpoint of a selected screen flow never prove readiness.

The optional `rerouting` list in `input_state` signals continuity to the
sharer's App. It grants no input authority. If absent or unrecognized,
removing a registration ends its control without the
[route change exception](./remote-control.md#release-and-failure).

Room snapshots name the payloads that require server forwarding. An older
reader ignores unfamiliar names and keeps warnings for the ones it knows.
The room writer instead executes a routing policy. Its baseline modes
(`off`, `auto`, `required`) and their scope are closed: `files` includes
forwarded Watch bytes. Never send a new strategy to an old writer or hide
a mandatory constraint in a field it ignores. A new strategy needs a
separately requested form unless the baseline rules express it exactly.

Closed baseline choices are those a reader cannot skip: publication classes,
which determine authorization, subscriptions and forwarding budgets; the
Domain's rules for hosting, room creation and access, which remain effective in
welcome and later state; Watch source kinds, delivery modes, clocks and byte
formats, which select the player, clock, reader and authorization for peer byte
delivery; and encoding degradation
priorities, which select adaptation behavior. A change to playback semantics
requires a distinct request and a requested state form. Capture preparation
requires a supported codec before a source can transfer or commit.
File and Watch are the closed source classes of the baseline byte envelope.
An unfamiliar outer class is ignored without ending the channel; an additional
source class requires a separately requested form.
[Domain and Watch model](../research/channel-network-design.md)
· [Media quality](./media-quality.md)

The wire types and fixtures specify validation and fallback for descriptive
extensions. Extensions use the existing version handshake and requested forms.
Runtime descriptions remain scoped to the current runtime.
[Core wire types](../../crates/core/src/wire.rs)
· [Browser decoder](../../src/client/channel/protocol.ts)
· [Browser wire tests](../../tests/channel-wire-images.test.ts)
· [Browser session tests](../../tests/channel-session.test.ts)
· [Page-media reader](../../src/client/native/wire.ts)
· [Room conversation and peer controls](../../crates/core/src/conversation.rs)
· [App discovery and control](../../src/client/channel/app-link.ts)

A change is additive only once released readers and new producers have run
against each other in both directions, including a peer with a higher minor.
Before releasing a new wire field or capability flag, identify its real sender
and the observable behavior its receiver produces from it, and exercise both
its omitted or default value and an explicit value: merely deserializing or
ignoring an incoming field is not consumption. When removing an existing wire
field, verify both directions against published reader and writer contracts
rather than assuming a currently unused field is safe to delete.
[Remaining baseline checks](../todo.md)

Native discovery distinguishes an incompatible Piik App from an absent App. The source picker
offers update/refresh guidance and Browser operation. Do not reload, reinstall or interrupt
an active share just because an unrelated product/build label changed.

### Published 2.x

Maintenance ended with v2.9.0. The published compatibility baseline, wire
identifiers and extension rules remain in [2.x versioning](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/versioning.md).

## Release And Recovery

A single release plan computes the next tag and full source SHA. Packagers inject
both into binaries, embedded Web/debug metadata and the schema-2 release descriptors.
Local candidates use an exact release tag, `development` or an explicit candidate
version. An explicit version labels an unpublished test artifact; it does not
declare or freeze a public release. It cannot reuse a tag owned by another source
revision. Do not maintain independent hand-edited App/Server/Web version files.
Archive layout and checks stay in the
existing packagers; a new build never replaces an already-published package.

Android `versionName` uses the product version. Its `versionCode` is generated as
`major * 1000000 + minor * 1000 + patch`; the generator refuses a minor or patch
above 999 and a result outside Android's `1..2100000000` range. Development
builds use code 1 and include the short revision in `versionName`. The shared
product version remains the only release ordering input; no Android counter is
maintained separately.

Desktop App archive names are fixed per target: `piik-app-{target}.zip`. Each published
tag owns its archive bytes; the full source SHA remains in `REVISION` and the
release descriptor. Fixed names allow GitHub's native latest-asset links;
[website operations](../operations/website.md#preview) owns download presentation
and verification of the matching AtomGit mirror.

Android uses the installable `piik-app-android-universal.apk` for both ARM64 and
x64. It follows the same release identity, checksum, complete-target and
mirror rules. [Android build instructions](../../mobile/README.md#signed-release-apk)
own signing input and installation details.

Public Release attachments contain the App ZIPs/APK and Server runtime archives
for the registered package targets. Starting with stable 3.0, they also contain
`piik-text-participant-<version>.tgz` for Node.js.
Package descriptors (`.release.json`), file manifests (`.manifest.tsv`)
and standalone `.sha256` files stay in the local output and CI artifacts as
build and deployment inputs; publishers validate them and do not upload them to
GitHub or AtomGit Releases. The release body includes a collapsed full source
SHA and SHA-256 listing generated from the verified packages. GitHub's automatic source
archives are separate from Piik's uploaded packages. Retain original build
metadata with operator deployment records as described in [deployment](../deployment.md).

Update checks compare actual release precedence. The App reports its compiled
OS/architecture and links to that platform's ZIP in the selected release metadata;
the release page is the fallback when no matching attachment is available.
Fixed archive names and published names with that release's SHA suffix are
used only with the provider's exact release download URL. Downloads start on
click; checking for an update does not fetch the archive.
Newer version wins even when the source SHA is unchanged. Same version with a
different known SHA reports a different official build, not a newer one. A
development build with a known differing SHA offers the official release as a
manual choice; it makes no ordering claim. Older releases never cause an update
notice. Unknown SHA is not inferred from a branch name in GitHub metadata.
The publisher records a full SHA in `target_commitish` and verifies actual tag
identity separately. Stable update notices ignore prereleases.

Mode entry and the Site's App control share the check against the App's compiled
identity. A newer stable release marks that App control; its panel groups the
installed version, release notes and App management or manual download. This also covers starred
Site startup, which bypasses mode entry. Approved health supplies build identity;
older Apps without that metadata retain their ordinary connection and management.

### Major-Upgrade Guidance

The App presents the selected release's existing body in its shared notes dialog,
using the common Markdown renderer with raw HTML disabled. Provider pages remain
the source; there is no second changelog store. A newer major adds a short, visible
breaking-change notice. The Server logs the same distinction while preserving its
checker JSON and exit codes. This is release guidance, not a replacement for wire
checks. Keep the major warning inline, without a mandatory website detour.
Package buttons identify the download host. When GitHub is the source,
the manual mirror link opens AtomGit releases. When AtomGit supplies the
package, the notes dialog retains the link to its releases.

Older installed Apps cannot acquire new warning UI from release metadata.
Their historical download behavior is accepted; do not split release feeds or
force a stepping-stone release solely to make advisory presentation identical.
The [compatibility guide](../guide/getting-started.md#version-compatibility-and-upgrades)
explains how to match the App and channel and when to upgrade. Link to it from
the collapsed version history, grouped by major version. Keep transition-specific
instructions near the top of that major release's bilingual notes. Cover the
affected versions, upgrade order, interruptions and data handling there.
Link to the deployment steps when operators need to migrate.
Verify the oldest relevant public App/page and the last preceding-major release
against the candidate: actual mismatches must fail clearly at their owning
contract. Keep historical packages available through GitHub releases.

### App Download And Installation

The App checks for a newer release, shows its localized release notes and offers a manual package download. GitHub is the primary source and AtomGit provides the mirror.

## Automatic Publication

Before a product-changing merge or manual run that can publish, present the
planned version and complete Chinese/English release notes to the owner and
obtain explicit authorization for that release. Implementation or UI acceptance
does not authorize publication, and an earlier release or deployment permission
is not standing authority. Once a release is authorized, its packaging, mirror
retries and matching deployments proceed within that scope without asking again.

After one-time activation, a complete squash PR merged to main runs the existing
CI pipeline. `scripts/release-version.mjs` filters unreleased first-parent
commits by actual changed paths. Website/film, documentation, research, agent
instructions, CI scheduling, tool caching and standalone maintenance tools
do not create product versions.
Shared product UI, runtime code, public assets, licenses, dependencies and
packaging inputs remain eligible; unknown paths are treated as product inputs.
The script owns the exclusion list, shared with release-note generation.

Only eligible commit messages select the increment: `feat` selects minor,
`!` or `BREAKING CHANGE` selects major, and other accepted product changes select
patch. A website-only `feat` cannot increase the next product version. Earlier
unpublished product changes remain eligible when a later website commit reaches
main. PR/commit naming is owned by [CONTRIBUTING](../../CONTRIBUTING.md#commit-pr-and-branch-names).
Code size or an internal refactor does not itself imply a breaking release.

No version/changelog commit is written back to main. The workflow queues main
runs, uses the same source SHA for Server and all App targets, and publishes only
after all required artifacts and checks pass. The publisher verifies matching
version, source SHA and checksums, then creates/uploads/publishes one GitHub draft.
When there are no unpublished product changes, CI skips packaging and publication.
It normally validates a development build. For a main push limited to `docs/`
and `site/` with no release planned, CI checks the repository and dependencies
and skips the product build and tests. A new source SHA never inherits an old
release version. Website deployment after a main push requires successful CI.
The AtomGit mirror checks for a published release when CI completes, regardless
of its conclusion. Mirror failure must remain visible without blocking GitHub
publication or Website deployment; retries use the original publishing artifacts.
Failed draft uploads can resume. An older draft retried after a newer release
cannot take over `latest`.

`PIIK_RELEASES_ENABLED` is a GitHub repository activation variable, not a product
setting. Until the first release is explicitly enabled,
main runs validation and manual `app_checks` dispatches create candidates only.
The [GitHub operations procedure](../operations/github.md#enable-automatic-publication-once)
owns pausing and resuming publication.
Ordinary branch pushes do not run cloud CI. PRs run read-only checks on
tracked project state and release notes, including after edits to their body.
The release-note check applies the publication path rules to the PR's net diff.
Release packaging and publication remain post-merge. [GitHub operations](../operations/github.md)
owns activation and main protection; no workflow changes repository visibility.

Installation remains explicit and retires active sessions through their existing
owners, using complete matching packages. [Deployment](../deployment.md) owns
artifact verification, cutover and recovery, including a changed storage format.

## Container Distribution

`ghcr.io/tntcrafthim/piik` wraps the same verified linux/amd64 and linux/arm64
Server archives as the GitHub release. The packager's optional
`--container-image <tag>` builds from that architecture's extraction;
CI checks its Compose recipe on the matching native runner and transfers the verified image
between jobs as a CI artifact, outside public Release attachments.
`publish-container.mjs` requires matching published GitHub source, version and
Server digest in each image's labels. A standard multi-platform image index
selects the matching architecture; platform tags are immutable inputs to that
index. Existing version tags are retained; `latest`
moves only when that version is GitHub's latest. Manual candidates never publish.
The [release approval boundary](#automatic-publication) and
[first-publication visibility check](../operations/github.md#container-registry)
apply. Preserve the original image and packages for retries.

## Release Notes

GitHub Releases owns the published changelog. Each product-changing PR supplies reviewed
English and Chinese user-facing copy under the exact `## Release notes` heading
in its squash commit; `###` headings structure that copy. Explain benefits,
fixes and required upgrade actions, including breaking changes. Keep internal
work logs, audit handoffs and unverified claims outside this public section.

`scripts/release-notes.mjs` collects these sections from the same eligible
first-parent commits since the previous stable tag. Standalone website and
documentation phases need no product release notes. The first release uses
only its launch commit's product introduction; private development history is
not a launch changelog. Missing, empty, duplicate or visibly encoding-damaged
sections fail PR and publishing validation. GitHub Actions shows the generated
release text in its publishing run summary. Manual candidates validate and build
the requested revision without requiring release copy in branch checkpoints;
their version labels artifacts and never enables publication. The PR body remains
the review surface until integration preserves it in the squash commit.

Supply multiline PR/release copy through a UTF-8 file and read back the stored
body before integration: a terminal preview does not show whether Chinese text
survived the shell and API boundary.

The publisher appends generated build identity and package checksums to the
reviewed text, passes it through a temporary notes file to GitHub, then removes
that file. AtomGit copies the GitHub description. Retrying the same
release preserves its reviewed prose; draft retries refresh only the marked
generated build/checksum section to match the uploaded bytes. Published releases
remain unchanged. An exact tag does not move
the changelog's starting point. Keep no `CHANGELOG.md`, versioned note directory
or generated history commits. PRs and Git retain editorial provenance.

The publisher titles each Release `Piik vX.Y.Z`. The body may open with one short bilingual
editorial headline. A feature update supplies the next headline. Maintenance
updates reuse the latest feature title and explanation in both languages,
regardless of version number. Keep Piik's friendly tone without
forced jokes; never turn an old feature into a claim that it is new in this
update, advertise an unfinished prototype or trivialize a serious failure.

When used, open with a short bold title followed by one plain paragraph explaining
that headline's concrete meaning. Write the complete English pair first, then the
Chinese pair. For example: **Play together. Your turn!** / With remote control,
friends can join a local multiplayer game; **多人同乐，轮到你啦！** / 开启远程控制，邀请朋友一起玩本地多人游戏。
The explanation states the feature or fact, rather than adding another slogan;
it does not replace the description of this update below. Keep each title and
explanation to one authored line, using plain text inside `**...**` and the
description. The website and App update notices read these same pairs from
the published Release body and display the current language; Server notices use
English first. They do not keep another copy, interpret arbitrary Markdown or
guess a headline from older releases. A missing headline does not invalidate an
otherwise valid update. AtomGit retains the same body. Do not add a campaign registry or automatic
version-based inheritance; review any reused headline when preparing the PR.

Then introduce **this update** under `### English` and `### 中文`. The version
history uses each section's first line as a plain-text summary. State what
changed, who benefits and any required action. Put links and formatting in
the details that follow. Include the summary even without a headline.
Urgent security, data-loss or compatibility
instructions take precedence over a playful opening.

Then group concrete changes under useful headings such as highlights, fixes,
upgrade instructions or known limitations. Omit empty categories and routine
implementation/test inventories. A small fix may need only its introduction and
a few bullets. Required upgrade steps or interruptions must be easy to find.
English and Chinese cover the same release facts with natural phrasing, with
English first. Use `###` for language sections and `####` for categories when
both are needed.

Choose public highlights that help someone decide to update or try a changed
feature. Use concise text and link to the relevant guide for instructions.
Keep candidate previews, screenshots and internal evidence out of the public
notes unless the owner requests them there.

The approved final description must read as one release when several unpublished
commits are included. Preview the rendered aggregate with at most one bilingual
headline. The last product PR with a new headline supplies the opening.
When none supplies one, the release script searches earlier stable releases'
product commits for the most recent authored opening. It keeps only this
release's change details in order. Do not let repeated introductions or raw commit titles become its narrative. The existing pipeline
preserves authored Markdown and appends identity/checksums; it does not infer an
editorial summary from a version number. Keep provenance and the full changelog
link after the user-facing explanation.

## Release Sources

GitHub Releases is the primary publication. The public
[AtomGit project](https://atomgit.com/TNTcraftHIM/Piik) distributes the same original
Release packages. Optional source synchronization is independent of that duty
and must not delay it. The mirror's local tag is an attachment locator, not the
authority for the package's source revision; GitHub and the retained source marker
own that identity.

Build each target once. The mirror publisher reuses the shared artifact validator,
compares every original package with GitHub's published SHA-256 digest, and copies
the existing release description plus its original source marker
(`<!-- piik-source: <full-SHA> -->`). It publishes all original packages,
including the signed Android APK. Packages are not rebuilt at the mirror.
Tokens belong only to publishing.

Create an AtomGit prerelease, obtain each missing attachment's signed upload
location, and upload its bytes. Signed locations and callback headers are temporary
credentials and must not appear in logs. Before marking the release stable,
the publisher downloads every package anonymously, as the website's users do,
and verifies its complete size and SHA-256.
A timed-out upload may already exist, so a rerun inventories the existing
release and attachments before uploading again. An incomplete release
remains a prerelease. GitHub and website publication may proceed independently,
but release completion requires the matching verified mirror. Scheduled retries
do not replace this postflight.

GitHub remains the first update source; the current Rust App and Server use
AtomGit when it is unavailable. The website and current download guides use
AtomGit. Update consumers must normalize
provider fields into the existing release model, retain source provenance and
semantic version comparison, and reject incomplete listings.
They must not treat provider update ordering as stable version precedence. A valid
primary result, including an up-to-date result, does not consult a fallback.
Use anonymous API metadata in the Browser; a normal attachment download does not
establish cross-origin fetch support.

## Public Release Baseline

The first public 3.0 release establishes the baseline for this major. Keep the
original packages and their release checksums. For a later change to a public
interface, pair the affected released and candidate endpoints in both directions.
Relabeling one source tree exercises version negotiation, not an older reader.

For a storage change, start with disposable data created by the released build.
Keep the origin, data directory and test identities. After a clean stop, run the
candidate against those data. Check the same channel, room and creator, an
admitted guest and a revoked guest, and an acknowledged message. The admitted
guest can read it and send the next one; the revoked guest still cannot enter.
Check saved App approvals where applicable. See [verification status](../verification-status.md)
for the scope of existing evidence.

## References

- [AIP-180](https://google.aip.dev/180) distinguishes semantic compatibility
  from successful decoding. [RFC 9170](https://www.rfc-editor.org/rfc/rfc9170)
  motivates exercising extension points with the first implementations.
- [Git repository format 1](https://git-scm.com/docs/gitrepository-layout)
  stops operations on unknown extensions. PostgreSQL's
  [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html) makes no
  guarantee that a server on an older major version can load its output.
- [SemVer 2.0.0](https://semver.org/spec/v2.0.0.html): release meaning follows a
  declared public API; build metadata does not determine precedence.
- [Syncthing releases](https://docs.syncthing.net/users/releases.html) and
  [BEP](https://docs.syncthing.net/specs/bep-v1.html): product versions, peer
  protocol and storage/upgrade behavior are distinct. Piik does not adopt its
  minor-release REST-breaking exception for the protected interfaces above.
- [Go compatibility](https://go.dev/doc/go1compat): name the protected contract
  and its limits instead of promising universal binary/runtime compatibility.
- [Debug Adapter Protocol evolution](https://microsoft.github.io/debug-adapter-protocol/overview.html):
  stable baseline messages and explicit optional capabilities allow independent
  endpoints to evolve. Piik uses that principle within its existing WebSocket/JSON
  contracts; it does not replace them with DAP or a generic negotiation framework.
- [HTTP extension rules](https://www.rfc-editor.org/rfc/rfc9110.html#section-2.5),
  [Protocol Buffers schema evolution](https://protobuf.dev/programming-guides/proto3/)
  and [JSON-RPC request errors](https://www.jsonrpc.org/specification#error_object):
  the sources of the 3.0 rules for unknown kinds and unknown fields.
  [Clean-room design review](../research/clean-room-design-review.md) compared
  the 3.0 contracts with designs derived from the requirements.
- [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) provides
  the small release-intent vocabulary; standard SemVer libraries perform ordering.
- Apple's [bundle build version](https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundleversion)
  and [release version](https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundleshortversionstring)
  are numeric; package generation derives both from the release and keeps SHA separately.
- [GitHub Releases API](https://docs.github.com/en/rest/releases/releases),
  [AtomGit API](https://docs.atomgit.com/docs/apis/) and
  [AtomGit Release uploads](https://atomgit-api-doc.atomgit.com/14.release/219.get_the_upload_address_of_the_release_attachment.html)
  own provider endpoints, authentication and attachment upload contracts.
