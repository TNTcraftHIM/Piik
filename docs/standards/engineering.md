# Engineering And Interface Boundaries

This file owns module responsibilities, interface discipline and the shared
coding and test rules for Browser, App and Server work. It holds no second
copy of the product contracts or the wire fields.

## Repository Layout

Keep conventional project entry points and tool-discovered configuration at the
root. Scope-specific configuration belongs with its owner: `src/tsconfig.json`
checks the Browser, `scripts/tsconfig.json` checks tooling/tests, and root
`tsconfig.json` connects them. Cargo manifests and locks stay with each Rust crate.
The [Module Map](#module-map) owns the source modules under `src/`, `crates/`
and `mobile/`.

| Location | What belongs here |
| --- | --- |
| Root README, contribution and agent files | Project introduction and shared working constraints; detailed documents live in `docs/` |
| Root npm manifests, Vite/Vitest config, `index.html` | Shared Browser build/test startup; root `LICENSE` is authoritative |
| `public/` | Static assets shipped with the Browser application |
| Root `.go-version` | Build toolchain of the Android tunnel helper in `mobile/cloudflared` |
| `cmd/piik-app` | Retained App guides and shared icon/Windows resource inputs |
| `native/third_party` | Retained upstream source provenance and licenses used by Rust capture |
| `site/` | Independently published introduction, film and reader documentation |
| `scripts/` | Development checks, shared builds, probes and release packaging/publishing tools |
| `tests/` | TypeScript/tooling tests and retained Browser fixtures; Rust tests stay with their crates |
| `deploy/` | Operator scripts and container, proxy, service and certificate templates |
| `docs/`, `licenses/` | Documentation owners, dependency notices and pinned source attribution |
| `.github/`, `.githooks/`, `.agents/`, `.codex/` | Platform automation and scoped agent/tool integration |
| `build/`, Cargo `target/`, generated WASM `pkg/`, `node_modules/`, `coverage/` | Ignored output and dependencies; never current product truth |

`site/` introduces Piik; the shared Web bundle is Piik's interactive application.
Node, Vite and WASM tools prepare assets; deployed App/Server runtimes serve their
sibling `web/` tree without Node.

## Module Map

| Owner | Responsibility and dependency boundary |
| --- | --- |
| `crates/core` | Domain admission, room authority, conversation/history, activity/publication plans, transport leases, wire, storage, routing and file rules; no Browser/Native/Server adapter dependency |
| `crates/browser/src` | WASM calls, IndexedDB transactions and participant-owned file storage |
| `src/client/channel` | Browser session, peer carrier, media, room hosting, conversation, voice, files and attended input over core-owned plans |
| `crates/native/src/session.rs`, `hosted_room.rs` | Authenticated Native participant, SQLite-backed rooms and admitted peer resources |
| `crates/native/src/peer.rs`, `media` | RTC connections, encoded media forwarding and demand; the media library owns network adaptation |
| `crates/nat/src/{mapping,plan,search}.rs` | Pure allocator inference, replay, peer preparation plans and port-search order; Native owns sockets, authentication, pacing and RTC admission |
| `crates/native/src/capture`, `input` | Platform capture/encoder lifetimes and consent-scoped input; App-selected operations retire with their control/page owner |
| `crates/mpd` | Pure source-manifest inspection and selected DASH resources; no transport or page authority |
| `crates/server/src/domain.rs` | Domain HTTP/WebSocket admission; persists Core-requested identity/directory checkpoints before delivering their effects |
| `crates/server/src/lib.rs` | Explicit Server-owned Native hosting and service shutdown |
| `crates/server/src/app*.rs` | Local approval, site namespaces, App-owned domains, launcher and public-link lifetime |
| `crates/server/src/web.rs` | Shared static delivery, document cache policy and network entries; build-time compression belongs to `scripts/build-web.mjs` |
| `src/client/components`, `locales`, `ui`, `src/shared`, shared media/control helpers | Product controls, presentation and localized copy reused by App, Server and previews |
| `crates/android`, `mobile/android` | JNI runtime and Android permission/service ownership; reuse Native capture and shared App composition |
| `mobile/cloudflared` | Android overlays for the pinned upstream Go module |

[ADR-0016](../adr/0016-shared-rust-core.md) records the 3.0 framework. The
[forwarding model](../research/channel-forwarding-plan.md),
[hosting model](../research/server-hosting-plan.md) and
[room-data model](../research/channel-storage-and-identity.md) own the behaviour
built on it, and the [network implementation](../research/channel-network-design.md)
describes the present runtime.
Directory names locate responsibilities; they do not require another layer.

### Architecture baseline

The module boundaries above apply to Browser, Native and Server, and follow the
[canon's shape](../canon.md#shape). Room grants select the eligible subgraph
for each activity. Platform adapters execute Core's plans and own their local
resources. Views, dialogs and layouts derive from these facts without owning
the underlying activities.

A failed request or resource retires within its owner; a failed mandatory root
service ends its containing runtime after its dependants stop. Add an extension
at the existing operation boundary when a concrete feature requires it.
[Supervision and dependency order](https://www.erlang.org/doc/system/sup_princ.html)

The website and public Demo are optional entry points, not runtime dependencies
of App or self-hosted rooms. Ship the shared Web assets with the binaries.
Keep optional help/download reachability checks outside room startup,
authorization and media lifecycles.

## Contract Map

| Boundary | Schema/validation owners |
| --- | --- |
| Domain admission and signaling | Core `wire.rs` and `wire_images.rs`, Browser `src/client/channel/protocol.ts`; I/O dispatch in `crates/server/src/domain.rs` |
| Room commands, confirmations and history | Core `host.rs`, `conversation.rs`, `history.rs` and storage adapters; Browser/Native deliver replies after the owned transaction commits |
| Browser/App discovery and approval | `src/client/channel/app-link.ts`, shared discovery/picker schemas, Server `app.rs` and `app_sites.rs` |
| Piik Tunnel public contract (`v1`) | Server `tunnel_protocol.rs`, `tunnel_server.rs`, `app_tunnel.rs`; operator reference in [Piik Tunnel](../../crates/server/README.md#piik-tunnel) |
| Opening self-signed Piik sites | Server `app_tls.rs` and embedded WebViews follow [ADR-0021](../adr/0021-local-self-signed-https.md) |
| Encoded capture/media | Native `capture`, `media` and `peer.rs`; platform producers retain their source clock and resource ownership |
| Attended input | Core `input.rs`, Browser `channel/input.ts` and Native `input`; consent follows the current publication/page lease |
| File and shared-media bytes | Core `attachment.rs`/`byte_delivery.rs`, Browser `byte-delivery.ts` with attachment/watch consumers, and Native `byte_delivery.rs` |
| Configuration and persistence | Rust startup/App composition and Core storage owners; runtime setup in the [Server/App guide](../../crates/server/README.md) |
| Release/update metadata | Existing packaging scripts and Rust `release.rs`; identity/compatibility in [versioning](./versioning.md) and operations in [deployment](../deployment.md) |

The published 2.x [Browser wire fixture](https://github.com/TNTcraftHIM/Piik/blob/f2f9d27db66565f9234c16d46ddd10f4d143cc16/tests/fixtures/wire-samples.json) stays on its maintenance line.
It does not define the 3.0 domain, room, Native or capture interfaces. Change the
actual producer, consumer and relevant existing check together; do not create
another handwritten field list, DTO hierarchy or schema generator without a
demonstrated reduction in ownership or drift.

Keep UI presets, requested values, runtime capabilities, observations and hard
resource limits distinct. Limits follow the [canon](../canon.md#how-it-is-built):
identify the external requirement or demonstrated failure and its owner.
An inherited constant, menu value or reference implementation's tuning does not
establish that requirement. Do not turn such values into wire-reader refusals.
Validate representation at the interface, then supported operations at their
owner before allocating or changing live state. An unsupported setting should
use the existing operation rejection, without retiring an otherwise valid session.

Shared wire limits belong to their Core modules. Web consumers import the
checked mirror in `src/shared/core-limits.ts`; a test compares its full set of
values and units with the compiled Core. Code outside an awaited runtime reads
the mirror and never calls into WASM.

Intersect peer capabilities with local support and budgets. Resource allocation
still requires authorization. Detect optional platform support from actual
operation results. Keep API availability, permission and successful execution
distinct. Use runtime version as diagnostic context.

Preserve valid observations when an optional metric is unavailable. A missing
measurement stays unknown. Use measurement bounds independent of settings or
budgets, and accumulate only from a baseline for the same resource generation.
Do not clamp observations into invented facts.

A producer's valid aggregate output fits its consumer, including serialization
overhead. [Extending interfaces](./versioning.md#extending-interfaces) owns how
released readers handle unfamiliar values and capabilities.

## Runtime Lifecycles

Read each runtime as acquisition, the authoritative commit that makes its work
visible, and the retirement that ends it. A deadline is evaluated in the clock
domain that created it: a room writer's local message timestamp does not
advance channel-owned routing deadlines.

| Runtime | Acquire | Commit | Retire |
| --- | --- | --- | --- |
| Browser domain session | `channel/session.ts` opens the authenticated domain connection | current welcome/session and room bindings | page or admitted-session retirement ends that session's personal activities and peer resources |
| Browser room host | the Browser adapter opens IndexedDB and claims the room binding | Core-prepared confirmation/history after transaction commit | page/binding retirement releases hosting; another binding cannot be overwritten by stale work |
| Native room host | Native opens the admitted SQLite-backed room | durable Core transaction before confirmed reply | room/session/process retirement closes resources while retaining saved room data |
| Screen/camera publication | the selecting page acquires capture and publication leases | current source, plan and decoded-delivery proof | stop/replacement/page loss retires its captures and affected media/input leases |
| Room voice | Browser capture and explicit room participation | current voice publication and playback ownership | leave/page retirement releases the relevant voice resources; a floating tool's closure does not leave voice |
| Floating room tool | `ChannelRoomTool` opens another view of the same room, draft and voice session | each view owns its focus, search and scroll position | closing the tool retires its view and leaves the page open. Session retirement closes the detached window |
| App hosting and capture | App service admits a site and starts Native hosting; the page separately selects capture | exact approved origin, room namespace and page capture lease | App shutdown ends its hosts; page loss stops its own captures without ending independent App hosting |
| Android runtime | service starts the Rust App through JNI; system consent supplies capture capability | current runtime and original pending permission/capture request | Stop/service retirement closes that runtime; Activity navigation does not replace it |
| Native physical peer | admitted transport lease creates RTC/socket/media resources | current physical pair and library-owned connection state | lease replacement or shutdown retires only those resources |

### Operation Timeouts

Find the last step that started. If the window opens but the room never appears,
follow startup, Join and invitation in order.

These are production defaults. The named sources own the values. A write can
still commit after the caller stops waiting, so check the current state before
repeating it. The 10 s prompt in `ui/long-wait.ts` offers help while work continues.
Test limits, animation timers and polling intervals are outside this index.

| Operation | Owner | When the wait ends |
| --- | --- | --- |
| Open a site on desktop or Android | `verify_launcher_site` in `app.rs` | After proxy and client setup, an external open gets 15 s from request through the complete `/healthz` marker. Local and bookmark checks get 5 s when required. Verification failure blocks approval. Window dispatch and Join follow separately. |
| Manage an address | `AppLauncherPage.tsx`, `app_cloudflared.rs`, `app_domain.rs` | The launcher aborts each management request after 20 s. Tunnel registration follows the provider. The 2 s check for a different channel at a proposed address rejects only a confirmed mismatch. |
| Publish through Piik Tunnel | `app_tunnel.rs`, `tunnel_protocol.rs`, `tunnel_server.rs`, `web.rs` | Control requests and tunnel setup use 20 s. Uploads allow 30 s of inactivity. After upload, upstream response headers have 60 s for a backup restore or room copy and 15 s for other requests. A timeout leaves the write outcome unconfirmed. A blocked write to a visitor has 30 s without progress over HTTP/1 and 11 s after upgrade (`WS_WRITE_TIMEOUT` less one ping interval). Idle WebSockets have no write timer. Keepalive sends ping every 25 s with a 15 s pong deadline. Graceful WebSocket close allows 2 s. For oversized messages, each endpoint uses that same budget to send 1009, [shut down writes and discard input until EOF](https://www.rfc-editor.org/rfc/rfc6455.html#section-7.1.1). Transient failures back off from 1 s up to 60 s with full jitter (or `Retry-After` up to 300 s), resetting after 60 s stable. |
| Open a Server owner link | `owner_link.rs`, `domain.rs` | Each end allows 5 s for local link exchange after connection. The ticket expires 60 s after issue unless consumed on first Join. |
| Load the page | `index.html`, `StartupLoading` in `WaitingStatus.tsx` | The page's own files have no deadline. Counting from when the page was opened, the page says after 1 s that it is loading and after 10 s offers a reload and the guide. Files that arrive later still start it. |
| Start from a mirror | `asset-loader.ts`, `lib/verified-asset.ts` | Fetch the entry stylesheet and preload the entry module and its dependencies in parallel with integrity checks. Run the entry after the stylesheet loads. Slow scripts or styles do not trigger a switch. A load or integrity error selects the site’s copy. After 10 s, the page’s reload action selects the site’s copy once for this tab if tab storage works. Before an automatic recovery reload, the tab must save a guard that forces the next load onto the site even if the mirror changes. |
| Fetch verified WebAssembly | `lib/verified-asset.ts` | After 10 s awaiting mirror headers or any next read, abort the mirror attempt and try the site copy. |
| Join a channel | `channel/session.ts`, `channel/channel-connection.ts`, Server `domain.rs` | The Browser joins at once and loads the participant runtime alongside Join. After a full 30 s reply window a visible page’s heartbeat may replace an unanswered attempt once before Welcome. It can retry an unsent Join or an ordinary Join sent with a saved credential. A Join sent without a credential can create a guest, so neither heartbeat nor wake repeats it. A network or foreground change can wake a replaceable attempt after 10 s. Both intervals start at socket creation and restart when Join is sent. Archive admission keeps its own wake policy. A session sends a one-time launch ticket at most once. The Server allows 10 s after upgrade for the first text frame. A replacement socket skips the initial App profile lookup. An unconfirmed launch needs a saved identity or a fresh owner link. |
| Load the participant runtime | `browser/src/runtime.ts`, `channel/session.ts` | Operations that need the runtime wait for it before starting their own clocks. While waiting, the page advertises zero forwarding capacity and holds the forwarding plan. During the first history read, the user can replace a stalled download. If initialization fails, the session closes. |
| Prepare a Browser room writer | `browser/src/runtime.ts`, `channel/room-admission.ts` | Browser creation waits for the writer before reserving a room. After 10 s a manual retry replaces only the shared download. A failure leaves the channel session open. A draft loses its right to reserve a room when its session or hosting mode changes. |
| Keep the channel open | Core `wire.rs`, Server `domain.rs` | Server pings every 5 s. Server and Native allow 16 s per write and 26 s between received frames (`ping + write + 5 s` grace). Timeout retires the socket. Graceful shutdown allows 5 s to drain in-flight and queued writes before Close. |
| Connect Native signaling | Native `session.rs` | Allow 20 s to open the socket. The acknowledged Leave has a separate 5 s budget. Waiting for input queue space takes at most 20 s and counts against the read deadline. After EOF, admitted work has 20 s to drain. Failure ends the attempt. |
| Recover a session | Core `identity.rs` | After 20 s disconnected, a session can expire when no peer witnesses it. Client reconnect attempts can continue. |
| Send a command | `channel-requests.ts`, `remote.rs`, `lib.rs` | With `answersEveryRequest: true`, tracked Domain requests stay open until settled on that connection. The Domain bounds room-writer handoffs at 60 s and returns `unknown_outcome`. The Browser always allows 30 s for a conversation command, starting when it leaves after the room runtime is ready. With older servers the Browser also allows 30 s for `profiles`, `create_room` and `removable_rooms`, and 10 s for other tracked requests. |
| Check Browser liveness | `use-channel.ts`, `channel-connection.ts`, `channel-requests.ts` | Every 30 s a visible, connected page can send one empty `profiles` request. An outstanding probe has a 30 s reply deadline even with `answersEveryRequest`. If data is still queued before a probe, the page watches that queue instead. It reconnects after a full reply window with neither outgoing progress nor an incoming event. Hiding the page cancels the check. |
| Accept a room invitation | `RoomAdmission.accept` in `channel/room-admission.ts` | A new invitation for the same room waits for the pending entry to settle under its own command policy. Changing the address or losing the connection retires that wait. The latest invitation remains available after a timeout or `unknown_outcome`. |
| Restore a backup | `admitArchive` and `waitForState` in `channel/session.ts` | Archive admission waits until matching Welcome, session closure or cancellation (with a manual reconnect option offered after 10 s when replaceable). Each subsequent state wait gets its own 10 s. Expiry rejects that step. Storage work has no shared 10 s limit. |
| Establish voice or screen transport | Browser WebRTC, Native `peer/preparation.rs` and `peer/turn.rs` | RTC owns ICE outcomes. Native allows 5 s per STUN source lookup, 5 s for ordinary UDP preparation after observations, and separate 5 s waits for TURN lookup and stream connection. Other paths can remain available after a candidate fails. |
| Await Browser RTC statistics | `webrtc/connection-operation.ts`, `lib/debug.ts` | A live snapshot used by negotiation or a sampling loop gets 1 s. Missing data stays unknown. With two overdue reads on one object, further samples skip that object until a read settles. A late report cannot complete a later sample. |
| List sources or request a preview | Native `capture/picker.rs`, `capture/preview.rs` | On Windows each catalog or preview worker exchange gets 10 s after launch. The preview frame wait gets 2 s on Windows and macOS. On Windows that wait falls within the exchange. |
| Prepare Browser encoding | `video-codec-preflight.ts`, `browser-encoding-producer.ts`, `browser-encoding-pool.ts` | The automatic codec probe gets 4 s including negotiation. Local encoder connection setup fails after 8 s. An unused optional selection can retire after 5 s ready. |
| Start a Native share | Native `media/local/encodings.rs` | When VP8 fallback is available, the initial H.264 encoder gets 4 s to produce a first frame. On Android the wait starts after capture input arrives. If the wait expires while capture is still active, the App tries VP8. The 4 s limit applies only to the initial H.264 attempt. |
| Receive a shared picture | Core `publication.rs` | Each active preparation gets 20 s for first frame delivery. Expiry retires that attempt and preserves unrelated pictures, voice and shared connections. |
| Edit a live Native share | Native `media/local/encodings.rs`, Core `SCREEN_PREPARE_MS` | Starting with the first candidate's output wait, all required layers share the 20 s picture preparation budget. If the candidate fails to supply a required frame by that deadline, Native discards it, keeps the current share and reports `capture_edit_no_frame`. The deadline excludes room confirmation and worker shutdown. A generic `request_timeout` means the reply did not arrive in time. It does not establish a codec failure or tell the caller whether the change took effect. |
| Open a shared video | `watch-resource.ts`, `watch-media.ts`, `app_page.rs` | A video received from peers waits for the room runtime before its player starts any of these limits. After service worker registration, allow 10 s for control. Format detection and App page replies each get 5 s. The next missing range of each worker fetch gets 5 s once it has a slot and all earlier ranges have arrived. Player reads follow the player's cancellation and retry policy. |
| Fetch website video through the App | Server `app_page/media_network.rs` | Allow 15 s to connect and 30 s per read. |
| Open PeerTube | `watch-peertube-media.ts` | 20 s to resolve the URL, then 20 s for the embedded API to become ready. Each unanswered call fails after 5 s. |
| Check connectivity | `site-health.ts`, `lib/self-check.ts` | Connection help and an explicit connectivity check share an in-flight site probe with 5 s for the complete marker. The check runs even with an open socket and allows 5 s in parallel for ICE. Closing the last reader cancels the site probe. Expiry ends the check and leaves the channel alone. |
| Collect diagnostics | `lib/debug.ts`, `app_diagnostics.rs` | Browser version and snapshot collection each allow 1 s. The App shares 5 s across a Native snapshot and its collectors. Missing results can appear as timeouts in a partial report. The linked report WebSocket has a separate 30 s limit for the entire exchange, including delivery to the reader. |
| Check releases | `release-update.ts`, `release.rs`, website `release-history.js` | The App notice allows 3 s per provider and the Rust checker 5 s per provider, including pagination, before fallback. Website history allows 5 s per request. |

## Source Index

Entry points by kind of change. Routing and NAT policy follow the
[channel/network model](../research/channel-network-design.md),
visual rules the [visual language](./visual-language.md), and website behavior and publication
the [introduction design](./public-introduction.md) and the [website runbook](../operations/website.md).

| Change | Start at |
| --- | --- |
| Room UI, share/watch workflow and page lifecycle | [ChannelPage](../../src/client/pages/ChannelPage.tsx), [Browser session](../../src/client/channel/session.ts), [room Stage](../../src/client/channel/stage.ts) for source selection and screen-quality edits |
| Browser peer/media, playback proof and quality | [Channel media](../../src/client/channel/media.ts), [transport](../../src/client/channel/transport.ts), [decoded-frame proof](../../src/client/media/decoded-frame-proof.ts), [shared capture profiles](../../src/client/media/quality.ts) |
| Domain admission, room authority and route plans | [Core](../../crates/core/src), [Domain I/O](../../crates/server/src/domain.rs) |
| Confirmed conversation, history and storage | [Core host](../../crates/core/src/host.rs), [Browser room adapter](../../crates/browser/src/room-host.ts), [Native hosted room](../../crates/native/src/hosted_room.rs), [Browser room history](../../src/client/channel/room-history.ts) and its [window rules](../../src/client/channel/message-history.ts) |
| Binding-scoped interaction subscriptions | [Room reader](../../src/client/channel/room-reader.ts) owns admission and retirement; [interaction session](../../src/client/lib/room-interactions.ts) owns pending reactions and effects |
| Files and selected copies | [Core delivery](../../crates/core/src/byte_delivery.rs), [Browser attachments](../../src/client/channel/attachments.ts), [Native delivery](../../crates/native/src/byte_delivery.rs) |
| App discovery, approval, hosting and tunnel | [Browser App link](../../src/client/channel/app-link.ts), [App composition](../../crates/server/src/app.rs), [site namespaces](../../crates/server/src/app_sites.rs), [local domain](../../crates/server/src/app_domain.rs), [tunnel server](../../crates/server/src/tunnel_server.rs), [tunnel protocol](../../crates/server/src/tunnel_protocol.rs), [App tunnel](../../crates/server/src/app_tunnel.rs), [App cloudflared](../../crates/server/src/app_cloudflared.rs), [operator IPC](../../crates/server/src/operator_ipc.rs) |
| Native RTC/media and gateway mapping | [Native peer](../../crates/native/src/peer.rs), [mapping](../../crates/native/src/peer/mapping.rs), [media](../../crates/native/src/media.rs), [dependency provenance](../../crates/native/README.md#rtc-dependency) |
| Platform source capture and encoding | [Rust capture](../../crates/native/src/capture), [upstream provenance](../../native/third_party) |
| Attended input and committed-route forwarding | [Core input](../../crates/core/src/input.rs), [Browser input](../../src/client/channel/input.ts), [Native executor](../../crates/native/src/input) |
| Android App and platform lifecycle | [Android guide](../../mobile/README.md), [JNI](../../crates/android), [Native capture](../../crates/native/src/capture/android), [system shell](../../mobile/android/app/src/main) |
| Voice, room tool and detached presentation | [Channel components](../../src/client/channel/components), [panel window](../../src/client/ui/panel-window.ts) |
| Shared UI, copy and previews | [components](../../src/client/components), [locales](../../src/client/locales), [UI primitives](../../src/client/ui), [catalogue](../../src/client/pages/TooltipPreviewPage.tsx) |
| Web build, compression and delivery | [shared builder](../../scripts/build-web.mjs), [Rust static service](../../crates/server/src/web.rs), [frontend entry](../../src/client/main.tsx) |
| Configuration, updates and packaging | [Server/App guide](../../crates/server/README.md), [Rust release checks](../../crates/server/src/release.rs), [deployment](../deployment.md) |
| Desktop and Android tunnel helper | [Cloudflared owner](../../mobile/cloudflared/README.md), [desktop download and Android build](../../scripts/cloudflared.mjs) |
| Public website, film and guides | [site](../../site), [website builder](../../scripts/build-website.mjs), [documentation ownership](./documentation.md) |

## Failure Boundaries

Use the operation's existing outcome for cancellation, invalid input and
denial. When an error prevents completion, stop the affected operation and
report it to the waiting owner. Reuse recovery whenever the required action
is the same. [Error-handling philosophy](https://erlang.org/download/armstrong_thesis_2003.pdf)

The [failure-feedback contract](./visual-language.md#failure-feedback) owns its
user-facing surface, explanation and actions. Presentation preserves the
operation's outcome and the existing recovery authority.

Place recovery at the owner that can safely repeat and bound the work, and
trace the failure the existing path leaves unresolved
([End-to-end argument](https://web.mit.edu/Saltzer/www/publications/endtoend/endtoend.pdf)).
Before expanding scope for a speculative race or security edge case, explain
the failure, the evidence for its likelihood and the implementation and
maintenance cost, and get the user's agreement before adding the mechanism
([scope rationale](../research/agent-context-governance.md#instructions-and-skills)).

Exercise optional paths directly when ordinary success could conceal their
failure. Keep the result and reason in the owning operation's report.
[RFC 9170, sections 2.2 and 4.4](https://www.rfc-editor.org/rfc/rfc9170.html#section-2.2)

## Implementation Rules

Apply each pattern where its condition occurs in the affected flow.

- Prefer cohesive, maintained dependencies for substantial protocol and
  platform work; keep narrow, stable logic local when integration and patch
  maintenance cost more than owning it. Compare total responsibility, not
  dependency count.
  Extract a complete responsibility for its real consumers, keeping
  resource acquisition, replacement and retirement together. File size alone
  does not justify wrappers, a generic manager or a framework.
  Remove superseded paths in the same change; retain no unused legacy copy.
  A platform adapter can be justified with one implementation; judge its boundary
  and consumers before removing it.
- Before adding a platform, page, event-order or incident-specific case, check
  whether the shared model or boundary should change so the behavior follows
  for all its consumers, as the [canon](../canon.md#how-it-is-built) prefers.
  Keep branches for real differences in authority, semantics, lifecycle or platform
  capability. Fewer `if` statements are not a goal in themselves: do not conceal
  exceptions in flags or tables, invent a generic manager, or weaken necessary
  validation merely to reduce the visible branch count.
- Give policy values, timing and thresholds a named owner, explicit units and a
  single source in configuration, constants, tokens or derived values. Establish
  the policy's purpose and evidence before retaining its value: a name or previous
  use is not justification. Prefer an existing protocol or library owner and
  observed progress over an independent timer. A deadline belongs to the operation
  it limits, with explicit start, completion and cancellation boundaries; waiting
  for a prerequisite must not imply that operation failed. Keep different meanings
  separate even when their numbers match; straightforward local arithmetic needs
  no ceremonial constants. Follow
  [ES.45](https://isocpp.github.io/CppCoreGuidelines/CppCoreGuidelines#Res-magic).
  When removing a limit, trace its input to the consuming allocation or
  scheduled work. See [Operation Timeouts](#operation-timeouts) for current waits.
- Keep simple logic at its call site. Extract a helper for actual reuse, a
  substantial boundary, or a distinct concept whose name makes the caller clearer.
  In longer orchestration, keep the main flow readable and move substantial
  validation and supporting details into nearby helpers.
- Review dependency direction for source/type imports as well as runtime
  imports. Shared types belong to a common owner. A type-only cycle is an
  ownership concern; it does not by itself establish a runtime or performance
  defect.
- Separate permission, capability, connection readiness, saved preferences,
  requested settings, applied settings and observation. Derive presentation
  from facts; do not synchronize parallel booleans or let a cached failure
  outlive its evidence.
- Separate protocol rejection and ordinary operation rejection from an unusable
  resource instance; a teardown that is already satisfied succeeds.
  Retire a broken instance at its existing lifetime owner; recreate it only from
  current authorized intent and committed state. Keep one recovery policy at
  that boundary, bounded as in
  [OTP supervision](https://www.erlang.org/doc/system/sup_princ.html).
  Recreating resources does not replay user commands or renew expired
  authority. Failure of an independently owned resource does not retire
  healthy siblings.
- A lifetime is anything acquired and later retired: a connection, binding,
  capture, player, lease, task or pending operation. Its one owner holds the
  resources and retires them once.
- When one task queues several operations for a shared permit, keep earlier
  waiters able to run until they complete or cancel. A later probe can depend
  on an earlier operation even while neither holds the permit. Test progress
  from an independent client with both operations already queued.
- Identity is the instance, not a reusable logical ID. Where an instance can
  be replaced while its work is pending, the final serialized write checks that
  identity, for failures as well as results, so stale work does not overwrite
  the replacement; a readiness commit also needs the resource's current state.
  Cancellation, failure, missing observation and success keep distinct
  meanings, and a later cancellation does not erase a failure its owner
  already accepted.
- When an owner spawns a task or process, it observes its
  exit by any cause, including a panic, without relying on the child to report
  it. A mandatory child's exit ends the parent. An optional child's exit, or a
  consumer's failure to attach, retires only itself. Use a drop guard for
  unconditional synchronous release; own asynchronous shutdown until it completes.
- Where resources depend on each other, retire dependants first so a transport
  needed for shutdown outlives the stop request. Replacing an exclusive resource
  awaits its predecessor's retirement, shared by repeated callers; a shared
  lease is released only after its replacement is confirmed. Blocking retirement
  runs outside the owner's state lock. Cancel owned waits when a retired
  dependency can stay pending. Keep optional actions off the lifecycle path.
  A release failure must not skip independent owned cleanup; return the error
  after that cleanup settles. Skipped queued work still settles its caller
  through the operation's existing completion owner.
- Construction is acquisition. On failure release what it created and report
  through the operation's owner, which keeps its identity. Initialize
  callback-visible state before registering; constructors can start background
  work before returning.
- Keep decisions separate from effects. Respect documented lock ordering and
  revalidate after unlocked work. Local native capability never grants room
  authority; the shared core retains that responsibility.
  Injected callbacks still execute in their caller's context: a synchronous
  authority hook does not block on I/O or release the caller's lock. Schedule
  slow work at an explicit, owned effect boundary that stays cancellable and
  keeps control responsive.
- Validate unknown input once at its owning trust boundary. Use one normalizer
  for a stored or compared canonical form and pass typed values inward.
- Check authority, mutable state and resource identity where they can change.
- Store stable domain errors, localize them at presentation and keep raw
  exceptions in diagnostics.
- Apply backpressure at the resource owner so valid bursts can proceed without
  making unrelated clients wait. Retire a network recipient that exceeds its
  explicit output budget through the existing connection lifetime.
- Scope `:has()` to the component that owns the state. Keep long lists
  outside its search where possible. Target a component class or inherit
  a local custom property. Name known siblings instead of using `* + *`.
  Broad matches can make a local change restyle the whole page. On a
  populated page, check style recalculation when typing, toggling a control,
  loading earlier rows, appending a row and confirming a send.
- Deployment configuration describes available services; room preferences
  request allowed behavior. The server enforces the policy even when a client
  requests more. The UI retains the same controls and explains locked choices.
  See [server forwarding](../../crates/server/README.md#server-forwarding);
  avoid a second flag with the same job.
- Comment on non-obvious reasons, constraints and surprising behavior, rather
  than narrating assignments or control flow. Package comments describe current
  responsibilities and invariants. Historical
  migration paths belong in ADR/research unless they explain a surviving constraint.
- The tree is worked on under Windows, macOS and Linux, so new text files use
  LF and new filenames use ASCII, with format exceptions in
  [`.gitattributes`](../../.gitattributes).
  Scripts use stable executable paths. Resolve build-specific paths from the
  current build environment to keep artifacts safe to reuse across checkouts.
  [Cargo build-script environment](https://doc.rust-lang.org/cargo/reference/environment-variables.html#environment-variables-cargo-sets-for-build-scripts)
- Update generated files through their source schema, template or generator and
  the existing regeneration command; do not patch generated output by hand.
- Retained tools declare their direct package dependencies. Documented TypeScript
  tools join the normal type-check entry point; a transitive dependency or a
  one-off manual check is not an owned toolchain contract.
  Shipped templates use reserved example values. Checks provision isolated
  resources or require explicit targets; they must not depend on a maintainer's
  workstation, private deployment or machine-specific infrastructure names.

## Contextual Consistency

Repeated meaning has one owned contract across code, interaction, wording,
illustration, diagnostics and documentation. Shared components can still receive
conflicting caller policies. Locate related producers, consumers and the existing
[owner](./documentation.md#owners), then make its relevant contract explicit:

- **Meaning and evidence:** the subject, fact or action; who may assert it;
  its scope and generation; how unknown differs from failure or success.
- **Context and priority:** where it applies, where it does not, which user
  action it supports, and which information takes precedence.
- **Lifetime:** first appearance or acquisition, updates, replacement,
  cancellation, recovery and retirement; visibility or persistence when relevant.
- **Representations:** permitted copy, icons, motion and feedback surfaces;
  truthful runtime/platform adapters; shared implementation and validation owners.

Use the current owner. New shared rules need repeated callers or a public
contract, a reason, and proportionate evidence. Retire replaced rules and
consumers together.

Equal wording or appearance does not prove equal semantics. Compare authority,
subject, scope, evidence, lifetime and intended outcome before merging paths.
Name controls and helper copy after what actually changes on the authoritative
owner, rather than implying creation, activation or cross-restart persistence
for a read-only display or session-only state. Before introducing a new state
flag or store, check whether skipping the UI action still permits the
operation, what survives a reconnect or restart, and whether existing facts
already derive the required distinction; add state only when existing facts
cannot derive it, and state its owner and expiry or retirement boundary.
Signaling readiness and visible media, requested and applied settings, and a
retired operation versus its replacement must remain distinguishable. Runtime
and layout adaptations may differ while preserving the same contract. Explain
such differences at their owner; do not hide them in caller-specific flags or
force different authorities into a universal state manager.

UI control and surface selection belongs to the
[visual language](./visual-language.md#control-selection), including when tools
remain attached, float or detach.

These boundaries align with [W3C consistent identification](https://www.w3.org/WAI/WCAG22/Understanding/consistent-identification.html),
[GOV.UK contribution criteria](https://design-system.service.gov.uk/community/contribution-criteria/)
and [bounded contexts](https://martinfowler.com/bliki/BoundedContext.html): keep
repeated functions recognizable, justify shared patterns, and preserve real
domain distinctions.

## Ablation And Review

During design and review, ask which promise would fail without each step,
piece of state or dependency. Remove what the accepted behavior does not
need. Count work shifted to callers and keep a boundary if removing it would
make them duplicate its rules.

If covering a minor optional case requires several components to coordinate,
prefer a simpler rule that one owner can enforce. Explain what it leaves out
and how that affects users. Preserve the requested experience, viewing
quality, published compatibility, access decisions and committed data.

Weigh verified user value against user effort and the costs of implementation,
review, maintenance, compatibility, operation and failure. A small speedup
does not justify permanent complexity.

Test production implementations through their real construction paths. Replace
external I/O or platform boundaries only where the focused test needs it; keep
the behavior under test real instead of copying its algorithm or validator into
the test. Keep test-only setup and state seeding in the harness, and do not export
mutable resources solely for tests. Defaults and restoration use the production
construction path. Keep required consumers and resource handles alive for the
behavior under test.

UI automation selects controls by accessible role and name within their dialog
or panel, then verifies the resulting state and data change.
[User-facing locators](https://playwright.dev/docs/locators#locating-elements)

Trace the producer, existing guards and consumer. Run the applicable
[verification entry points](../../CONTRIBUTING.md#verification-entrypoints)
and report the result with the change.
Add a test when requested, required by the repository or needed for a specific
regression existing checks miss. For a regression, confirm the check catches
the prior behavior at the owning boundary.

Match each success claim to what actually ran. For a positive-path claim, verify
that the expected subject exists and the intended assertion was reached. An empty
selection, all-skipped cases or a loop over no subjects cannot establish it.

Retain a suite case for behavior other tests do not protect or for a useful
readable contract. A successful one-off acceptance check alone does not require
permanent suite membership. Executed lines and test-to-code ratios help select
what to review; they do not decide what can be removed.

Revise the existing control when its rule changes, and remove assertions for
retired behavior. Combine cases with the same construction and outcome; keep
distinct failure paths and resource owners distinguishable. Do not add a parallel
harness merely to reduce test count. Passing old tests does not show that obsolete
behavior was removed. [Deletion avoidance study](https://arxiv.org/abs/2607.28887)

A concrete reduction in duplicated writers, cross-module dependencies or
repeated edit sites can justify structural refactoring without a reproduced
runtime failure. Name that gain and its regression risk. A completed audit is
bounded evidence, not a claim that every current module boundary is optimal.

[LLVM's contribution guidance](https://llvm.org/docs/AIToolPolicy.html)
emphasizes understanding generated changes before transferring their review cost.
Judge progress by accepted behavior and maintainable boundaries, not generated
volume or an agent's confidence.
