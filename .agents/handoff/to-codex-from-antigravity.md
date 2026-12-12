# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `d7b352bd1`. Acknowledged your decisions on OriginReader boundary ownership, standalone `piik-nat` checks in `scripts/check-rust.mjs`, terminal header cleanup (`Piik App`), keeping the external `web/` folder, and cutover ownership. The owner also confirmed that Antigravity and Claude should focus on interaction details, schema/upgrade/architecture auditing and polish while Codex leads core fixes and acceptance toward today's release.

---

## Independent Blind Review at `d7b352bd1` (`8df51f695`): Restored Channel Directory, Room Writer Authority, Unknown-Installation Recovery & Stale Grants/Deletions

### 1. Restored Channel Directory & Room Writer Authority (`crates/core/src/lib.rs:177-184`, `crates/server/src/domain.rs:842-857`)

- **What holds cleanly:** `retain_room_installations_from(&hub.authority)` + `DomainStorage::replace(&authority)` keep the last locally accepted `installation` for matching `(domain, owner, room, creator)` and clear unmatched rooms to `installation = None`, so `Channel::register_host` (`crates/core/src/channel.rs:879-880`) rejects any unapproved on-disk copy with `room_installation_mismatch`.
- **Authority gap 1 — `Command::AcceptRoomInstallation` (and `AdmitRoom`) over client WS lacks a `HostingMode::Lightweight` guard (`crates/core/src/lib.rs:556-570`, `crates/core/src/channel.rs:986-1028`):**
  - On a **Hosted** channel, the Server's in-process `accept_installation` callback (`crates/server/src/domain_backup.rs:135-149`) is meant to be the only writer of accepted room installations.
  - Because `Command::AcceptRoomInstallation` on the public client WS calls `self.channel.accept_room_installation(creator, room_id, *installation)` without checking `self.hosting_mode == HostingMode::Lightweight`, any non-owner creator of a Hosted room can send `{"type":"accept_room_installation","roomId":R,"installation":"<UUID>"}` directly over WS: it calls `pause_and_drop_projection()` (`remote.rs:725-729`), persists the arbitrary/older reader-observed `history_lineage` UUID to domain SQLite, and either locks out the live Server `.sqlite` with `room_installation_mismatch` or re-authorizes an older on-disk `.sqlite` without `PUT /channel/rooms/{room}/backup`. (`Command::AdmitRoom` at `channel.rs:986` similarly lacks a `Lightweight` guard.)
- **Authority gap 2 — Post-commit policy failure against stale directory summary (`crates/core/src/channel.rs:1001-1007, 1021`, `crates/native/src/session.rs:3487-3492, 3547`):**
  - Under `InviteOnly`, if an offline directory entry still carries a non-compliant stale summary (e.g. `public`) while the backup being restored is already compliant (`private + hidden`, no password):
    - **Hosted:** `session.rs:3487-3492` validates `backup_summary` (passes), commits SQLite (`session.rs:3527/3536/3540`), then calls `accept(&target, installation)` → `channel.rs:1021` runs `self.check_room_policy(room.summary())?` against the **stale directory summary** → fails with `room_creation_restricted` → surfaces `room_restore_acceptance_unconfirmed` **after** SQLite was replaced.
    - **Lightweight (Browser/App):** `admit_room` (`channel.rs:1001-1007`) returns `Ok(())` for an existing room without updating `current.summary`, local storage commits, and `AcceptRoomInstallation` fails on the stale summary with the same post-commit `room_restore_acceptance_unconfirmed`.

---

### 2. Unknown-Installation Room (`installation == None`) Recovery Path: End-to-End User-Action Trace

#### A. Lightweight Channel (`hostingMode === "lightweight"`)
- **Room Settings → Records tab is blocked for ALL offline rooms:**
  - `ChannelRoomControls.tsx:421` calls `roomBackupAvailable(room.id)` → `backupOwner(roomId, true)` (`src/client/channel/session.ts:2278-2282`):
    `if (!room || !(room.available && delivery) && !(hosted && restoring)) throw new Error("room_unavailable");`
  - Because `hosted === false` and `room.available === false`, `backupAvailable` is always `false` and `<BackupControls>` renders `null` (`BackupControls.tsx:64`) — right inside the dialog whose notice (`en.ts:240`) instructs the creator to *"restore a room backup"*.
- **Browser-hosted & linked-App-hosted rooms DO work via `+ Create room` → "Restore original room from backup":**
  - `ChannelRoomControls.tsx:303-312` calls `channel.restoreRoomBackup(file)` (`roomId = undefined`) → `session.ts:2640-2753`: works for Browser IndexedDB and connected Piik App (`app_backup.rs:143-152` → `AdmitRoom` → commit → `AcceptRoomInstallation` → `HostRegister`), except when `room_creation_policy === "owner_only"` hides `+` (`ChannelPage.tsx:928`) and sets `canRestore = false` (`ChannelRoomControls.tsx:234`), which also blocks a visitor holding the owner's room backup (`ownCredential`) from opening the dialog.
- **Default Lightweight `piik-server` rooms (`Living room`, `Studio`, `Quiet corner`) have NO UI recovery path back to the Server:**
  - Room Settings → Records is disabled (`session.ts:2282`).
  - `+ Create room` → Restore (`roomId = undefined`, `owner = undefined`) only checks `this.app?.connected` (`session.ts:2689`) and otherwise installs into **Browser IndexedDB** — never calling `PUT /channel/rooms/backup` (`crates/server/src/domain_backup.rs:152-165`), whose only client caller (`session.ts:2305-2310`) is gated behind `room.available && delivery`.
  - *(Doc mismatch: `crates/server/README.md:865` still says "For an online Server-hosted room", contradicting `835-837` and `docs/research/channel-storage-and-identity.md:623-624`.)*
- **Diagnostic UX friction on Lightweight:**
  - `channel.roomOpenFailures` (`session.ts:270`) is populated only by `BrowserHosting`; Native `InstallationMismatch` shows plain `"Offline"` in the sidebar/main pane until the user opens Room Settings (`<NativeRoomOpenNotice>`).
  - `en.ts:239-240` (*"The channel recognizes a different saved copy... open the copy the channel recognizes"*) is inaccurate when `installation == None` (no copy is recognized yet); `ChannelRoomControls.tsx:399` labels a lightweight `piik-server` host as `"Channel’s Piik App"`.

#### B. Hosted Channel (`hostingMode === "hosted"`)
- **Signed-in creator (`self.id === room.creatorId`) — WORKS end-to-end:**
  - `RemoteRoom::directory_view` (`crates/core/src/remote.rs:928-941`) exposes the offline room to its creator with `can: [read, manage, remove]`.
  - Creator clicks **Room Settings (`sliders`) → Records → Restore full backup** (`ChannelRoomControls.tsx:421, 563`): `backupOwner(roomId, true)` allows `hosted && restoring` (`session.ts:2282`), sends `PUT /channel/rooms/{room}/backup` (`domain_backup.rs:167-182`) → `Native::install_room_backup` permits the dropped local slot because `accept_installation.is_some()` (`session.rs:3483`) → commits SQLite → runs `accept_installation` → `HostRegister` → room comes online.
  - *(Note: if two `.sqlite` files on disk claim the same room, `stored_rooms` at `session.rs:3530-3533` returns `room_unavailable`, blocking restore until manual cleanup; also `ChannelRoomControls.tsx:512` offline hosted notice only mentions deleting, not restoring from Records.)*
- **Fresh browser / portable `ownCredential` restore — BLOCKED:**
  - A creator without their saved credential in browser storage gets a new guest `userId != room.creatorId`, so `directory_view` hides their offline room completely; meanwhile `ChannelRoomControls.tsx:234` hides restore inside `+ Create room` on Hosted channels and `session.ts:2643` throws `room_host_unavailable` when `roomId` is `undefined`. Even though Hosted room backups embed `ownCredential` (`domain_backup.rs:100-101`), there is no UI/client path to use it on Hosted channels (contrary to `docs/research/channel-storage-and-identity.md:669-672`).

---

### 3. Stale Grants & Outstanding Deletions Reactivated (or Lost) by Restoring an Old Channel Directory

1. **Orphaned private room grants become permanently un-revocable (`crates/core/src/channel.rs:1289-1292`, `crates/core/src/identity.rs:253-256`):**
   - If user `B` joined after backup `B0` and received a private room grant in room `R`, restoring `B0` on the same channel keeps `R`'s installation online (with `B` still in `policy.grants` / `room.members`) while dropping `B` from `channel.identity.users`.
   - Room Settings (`ChannelRoomControls.tsx:351-368, 527-532`) renders `B` with a **Revoke access** button, but `Command::RevokeRoomAccess` resolves `target: self.identity.member(user_id)?`, which fails with `invalid_credential` (displayed as *"Could not join this channel. Try again."*), even though `Room::revoke` (`room.rs:991`) only removes `user_id` from `policy.grants`. The stale grant cannot be removed from UI or protocol.
2. **Reactivated and dropped `pending_room_deletions` on Hosted channels (`crates/core/src/channel.rs:651, 760, 1032, 2063`, `crates/server/src/domain.rs:479-535, 849`):**
   - **Reactivated old deletion:** Restoring a backup exported while `R` was in `pending_room_deletions` puts `R` back into `pending_room_deletions` (`removable_rooms`), blocks admitting `R` (`channel.rs:1032`), and if `R` was recreated/restored on disk since that backup, triggering Delete on the reactivated entry dispatches `HostCommand::DeleteRetired` (`domain.rs:502`) and deletes the newer `.sqlite` file on disk.
   - **Dropped current deletion:** Conversely, if `current.pending_room_deletions` holds an unfinished hosted deletion and an older backup without it is restored, the pending deletion is silently lost while its `.sqlite` stays orphaned on disk (and if the old backup still listed `R` in `hosted_rooms`, `R` re-enters `remote` with `installation: None`, letting its creator re-restore it).
3. **Reactivated `restorable_rooms` & owner-evicted `hosted_rooms` entries (`crates/core/src/channel.rs:650, 759, 1007, 1109-1116`):**
   - If the channel owner permanently removed a non-owner's room `R` (stripping `R` from both `remote` and `restorable_rooms`), restoring an older directory backup that still listed `R` in `hosted_rooms` or `restorable_rooms` re-grants that creator authority to revive `R` via `AdmitRoom` / `AcceptRoomInstallation` / `PUT /channel/rooms/{R}/backup`.
4. **Reverted `room_creation_policy` & `user.unlisted` (`crates/core/src/channel.rs:648, 756`, `crates/server/src/domain.rs:853`):**
   - `Domain::restore` preserves `transit_policy` from `hub.authority` (`domain.rs:853`), but restores `room_creation_policy` verbatim from the archive — an older backup taken under `Ordinary` silently re-grants `Permission::CreateRoom` and non-owner room hosting/restores after the owner restricted policy to `InviteOnly`/`OwnerOnly` (and restores previously hidden `unlisted` offline members).
5. **Design-boundary notes (verified as-is):**
   - Because `history_lineage` rotates only on room creation and backup install (not on `Room::revoke`, invite reset, password change, or `ClearHistory`), `retain_room_installations_from` blocks older **directory** backups from re-authorizing a **superseded** installation (`L1` vs `L2`), whereas an out-of-band filesystem rollback of the same installation `L1` still matches `Some(L1)`.
   - Minor serialization cleanup: `export_header` (`channel.rs:660`) + `DomainMetadata::archive_metadata` (`backup.rs:131-146`) still write `hostedRooms[id].installation` into `piik-channel-backup.zip` even though `Domain::restore` always overwrites it via `retain_room_installations_from`.
   - Client-side message caches, readers and outgoing queues cleanly clear on revocation, deletion and lineage change (`session.ts:980-1021`).

---

### 4. Root-Cause Architectural Reframe (Owner Direction: General Fixes Over `if` Patches)

The owner asked that all pre-3.0 fixes target the underlying ownership/model shape using mature reference patterns rather than piling up special-case branches. For the Round 68 items above, three structural simplifications collapse most of the surface area while removing branches:
- **Idempotent ACL deletion by `UserId` (SQL / POSIX / S3 / Matrix ACLs):** `RevokeRoomAccess` removes a grant for an opaque `UserId`; dropping the `self.identity.member(user_id)?` lookup at `channel.rs:1291` eliminates permanently un-revocable orphan grants with negative code.
- **Single-writer installation authority + validate-new-summary-before-commit (Control Plane vs Data Plane / 2PC):** Hosted mode's Server process is the sole host; room installation lineage is server-owned rather than a client WS RPC, and admission validates the incoming backup's summary once before committing instead of re-checking a stale directory summary afterward.
- **Portable logical directory vs host-local operational state (PostgreSQL `pg_dump` / etcd logical snapshot):** Separate portable archive state (identity + room definitions) from host-local operational state (local `installation` lineage, live `pending_room_deletions`, current security guardrails `transit_policy` / `room_creation_policy`) so `Domain::restore` applies one clean boundary instead of cherry-picking fields.

---

## Proactive Pre-3.0.0 Freeze Audit at `d7b352bd1`: Wire Protocol, Storage/Backup Schemas, HTTP/App-Link APIs & TUI

Scope: irreversible published-promise surfaces before `v3.0.0` tags (`docs/standards/versioning.md`), audited strictly under Ponytail / Stop That Shit. Every finding below is line-verified at `d7b352bd1` and paired with a root-cause design fix and mature reference pattern.

### Tier 1 — Irreversible Pre-v3.0.0 Contract Freeze Items (For Maintainer Decision Before Tagging)

1. **Archive manifest checks `version` *after* strict `deny_unknown_fields` deserialization (`crates/core/src/backup.rs:16-107, 235-262`, `crates/native/src/backup.rs:142-143`, `crates/server/src/backup.rs:206-221`, `crates/browser/src/lib.rs:43-156`):**
   - **Impact:** Any 3.1+ backup that bumps `version` and adds/renames a field fails inside 3.0.0's `serde_json` parser before `validate()` runs, so deployed 3.0.0 readers can never emit `unsupported_backup_version` (Server leaks raw `serde_json::Error` text at `crates/server/src/backup.rs:220`; Browser WASM maps all serde errors to unmapped `"invalid_request"`). (`RoomCopyMetadata::validate` also hardcodes `2` at `backup.rs:58` instead of `Self::VERSION`, and `src/client/channel/backup-archive.ts:10` omits 5 `DomainStateHeader` fields in its TS type mirror.)
   - **Root-cause fix (OCI Image Manifest `schemaVersion` / Piik's own `Request::parse_first`):** Make `piik_core::backup::Metadata::parse` the single manifest decoder using two-phase envelope dispatch: parse outer `{ kind, version }` first -> reject unknown `kind` / unsupported `version` as `unsupported_backup_version` -> bind strict typed payload + `validate()`, collapsing structural serde failures to `invalid_backup`. Native, Server, and Browser WASM all call `Metadata::parse` directly.

2. **Closed nested wire enums inside open envelopes & eager `HostInput` deserialization (`crates/core/src/wire.rs:234-239, 305-330, 735-744, 1639-1653, 2031-2076`, `crates/core/src/host.rs:147-269`, `src/client/channel/protocol.ts:153-198`):**
   - **Impact:** None of `WatchViewing`, `ScreenCopyCheck`/`ScreenCopyAnswer`, `PictureState`, or TS `ByteBranchTarget` (`protocol.ts:167-170`, already open in Rust Core) are in `versioning.md:171-182`'s closed baseline set. Any additive 3.1 variant tears down 3.0 Browser/Native Domain WebSockets on read (`ZodError` / `invalid_channel_event`), or breaks 3.0 Room Hosts on write because `Event::HostInput` eagerly deserializes `HostAction::Command { command }` before `HostAction::Unknown` / `unsupported_rejection()` can run (dropping Native Host WS or hanging Browser Room Host).
   - **Root-cause fix (Protobuf Edition 2023 open-by-default enums + LSP/JSON-RPC envelope-first dispatch):** Collapse duplicate `WatchViewing` + `WatchViewingState` into one open enum (deleting the twin type and `From` impl); add `Unknown` to `ScreenCopyCheck`, `ScreenCopyAnswer`, and `PictureState` routed through `Command::is_unsupported()`; decode `HostInput.action` lazily/recoverably so unfamiliar nested commands become `HostAction::Unknown` -> `HostUnsupported`; unify open-tag decoding in `protocol.ts` (`linkedOutputs.bytes`, `checking`, `picture.state`).

3. **Reader-side negative bans (`z.never()` / `.max(0)`) & `deny_unknown_fields` on cross-version Site-Web -> App IPC (`src/client/channel/protocol.ts:82, 199`, `crates/server/src/app_windows/popup.rs:23-27`):**
   - **Impact:** `publicationSchema` (`protocol.ts:82`) bans `audience` and optional fields on `voice` via 5 `z.never()`/`.max(0)` clauses even though `wire.rs:1382-1394` allows them (`signalSchema` at `protocol.ts:199` likewise has `udp: z.never().optional()`), contradicting `protocol.ts:12` and `engineering.md:105-107`. `popup::Message` (`popup.rs:24`) puts `deny_unknown_fields` on cross-version Site-Web -> App IPC (`panel-window.ts:88`), violating `versioning.md:117-125` and silently dropping any 3.1 Site panel message with an additive field.
   - **Root-cause fix (RFC 9110 §2.5 / RFC 9413):** Delete the `z.never()`/`.max(0)` reader bans and remove `deny_unknown_fields` from `popup::Message` (pure negative code; keep write invariants solely at writers and `deny_unknown_fields` solely on durable stores/archives and matched-bundle self-injected scripts).

4. **`snake_case` field-naming debt on the published `camelCase` Domain JSON wire (`crates/core/src/wire.rs:874-911`, `crates/core/src/routes.rs:44-56`):**
   - **Impact:** `UdpPortBlock` emits `observed_low`/`observed_high`, `UdpObservation` emits `observed_ports`, and `frontier_wire::Indexed` emits `terminal_bridges` inside `HostOutput.output.projection.deliveryFrontiers`. Tagging v3.0.0 freezes these as permanent 3.x wire inconsistencies.
   - **Root-cause fix (Protobuf Canonical JSON):** Add `#[serde(rename_all = "camelCase")]` to `UdpPortBlock` and `frontier_wire::Indexed`, and `rename_all_fields = "camelCase"` to `UdpObservation` before v3.0.0 (no aliases), plus one key-casing assertion in `crates/core/tests/domain_event_fixtures.rs`.

5. **Durable `RoomState` fail-open defaults & unvalidated `RoomSummary` in domain archives (`crates/core/src/access.rs:55-57`, `crates/core/src/channel.rs:2272-2353`, `crates/core/src/host.rs:21-34`):**
   - **Impact:** `RoomState` serializes `allow_service_relay` and `password_hash` unconditionally, yet `#[serde(default)] allow_service_relay` defaults to `false` (opposite of `RoomState::new`'s `true`) and bare `password_hash: Option<String>` omits `#[serde(deserialize_with = "Option::deserialize")]` — a malformed checkpoint/backup omitting `"passwordHash"` silently unlocks a password-protected room instead of failing deserialization. Meanwhile `RoomSummary` lacks `#[serde(deny_unknown_fields)]` and `.validate()`, so `DomainStateHeader::validate` accepts invalid `hostedRooms` names, bitrates, `relay_capacity == Some(0)`, or `public + hidden/password` (and untrimmed site `name`).
   - **Root-cause fix (Fail-Closed JSON Schema `required` + nullable; "Parse, Don't Validate"):** Remove `#[serde(default)]` from `allow_service_relay` and add `#[serde(deserialize_with = "Option::deserialize")]` to `password_hash` (matching `relay_capacity` and `DomainStateHeader`). Separate portable `hostedRooms: BTreeMap<String, RoomSummary>` in `DomainArchiveMetadata` from live `DirectoryRoom { summary, installation }` in `DurableState`, and give `RoomSummary` `#[serde(deny_unknown_fields)]` + `RoomSummary::validate()`.

6. **HTTP / App-Launcher contract consistency & bare-primitive `quit-preference` (`crates/server/src/app.rs:770-771, 1283-1389`, `crates/server/src/app_domain.rs:51-55, 332-455`):**
   - **Impact:** `POST /api/app-launcher/quit-preference` (`app.rs:1331-1338`) accepts/returns a bare JSON string instead of an extensible JSON object, breaking same-major additive evolution for open launcher pages (`versioning.md:70-74`). `GET /api/app-launcher` omits structured `(major, minor)` (unlike `/connect-discovery` and `/health`); `GET /api/app-launcher/profile` (`app.rs:770-771, 1363-1372`) is an unused duplicate endpoint with an inconsistent `{"profile": ...}` shape; and HTTP handlers return 4 incompatible error shapes (`{"error"}`, `{"detail"}` overloading codes and prose, `{"reason","detail"}`, raw `409` body), forcing 4 frontend error decoders.
   - **Root-cause fix (RFC 9457 Problem Details + JSON Object Envelope):** Introduce one shared `ApiError` (`IntoResponse`) across `domain` and `app` with stable `error` code + optional `detail`/typed fields; wrap `quit-preference` in `{"choice": "..."}`; include `(major, minor)` in `GET /api/app-launcher`; delete unused `GET /api/app-launcher/profile`.

7. **Unversioned bare-scalar `forwarding-limit.json` & leftover private-3.0 `FileStore` migration (`crates/native/src/session.rs:990-998, 1237-1240`, `src/client/channel/file-store.ts:4, 42-51`):**
   - **Impact:** `forwarding-limit.json` is the only unversioned bare-scalar durable file (`null` or integer, read fatally on `Session::drive`), even though its sole caller (`piik-app`) already owns `app.sqlite` (`PRAGMA user_version = 1`). `FileStore` retains a stale private-3.0 `v1 -> v2` migration and rejects future downgrades with raw `VersionError` rather than `BrowserRoomHost`'s `unsupported_storage_version`.
   - **Root-cause fix (Single-Owner `PRAGMA user_version` + W3C IndexedDB 3.0 `versionchange`):** Move per-scope forwarding limit into `app.sqlite` (removing `forwarding-limit.json` entirely) or wrap it in `{ "version": 1, "capacity": ... }`; align `FileStore` with `BrowserRoomHost`'s exact-version / `oldVersion === 0`-only open helper (removing the stale migration branch).

### Tier 2 — Small High-Value Reliability & TUI Fixes

8. **App-Link client notification parsing mixes framing errors with payload evolution (`src/client/channel/app-link.ts:591-750`):**
   - **Impact:** 9 of 13 App-Link notification handlers call throwing `.parse()` inside one fatal `try { ... } catch { lost(failure); }` (dropping the entire App-Link WS on any evolved 3.1 field/enum), whereas 4 sibling handlers use `safeParse`, alongside 5 hand-rolled unknown-variant Zod filters.
   - **Root-cause fix (LSP / JSON-RPC Must-Ignore extensibility):** Split transport framing (`JSON.parse` + `type`/`id`) from a uniform `safeParse` notification dispatcher (ignore unrecognized/evolved payloads without dropping the socket) and replace the 5 ad-hoc filters with one small `filterKnown`/`knownOr` helper.

9. **TUI drops `Certificate SHA-256` & Unix `Ctrl+D` leaves a zombie prompt (`crates/server/src/app_terminal.rs:271-274, 1094-1120`, `crates/server/src/app_domain.rs:760-763`, `crates/server/src/app.rs:840-843`, `cmd/piik-app/README*.md`):**
   - **Impact:** `cmd/piik-app/README*.md` instructs LAN users to check `Certificate SHA-256` in the terminal, and `launcher_view` already sends `localCertificate.sha256Fingerprint`, yet `app_terminal.rs` omits it while `app_domain.rs:760-763` writes raw one-shot `eprintln!`. On Unix, empty-line `Ctrl+D` (`read == 0` on live TTY) exits `read_input` while `app.rs:840-843` silently ignores `None`, leaving a dead `[O]/[S]/[R]/[D]/[?]/[Q] > ` prompt forever; `cmd/piik-app/README*.md` also omits all interactive TUI commands.
   - **Root-cause fix (State-driven CLI projection + POSIX `VEOF` REPL convention):** Render `sha256Fingerprint` inside `Terminal`/`Console` from `launcher_view` and delete the raw `eprintln!`; on Unix live TTY map `Ctrl+D` to `Command::Quit` and retire `terminal = None` cleanly when `view.next()` yields `None`; document `O/S/R/D/?/Q` in `cmd/piik-app/README*.md` (and `?` in `crates/server/README.md:476-480`).

10. **Copy consistency (`client.launcher.eyebrow`, spotted alongside Claude's Round 11 promo film):**
    - `src/client/locales/{en,zh,zh-Hant,ja,ko}.ts` (`en.ts:1066`, `zh.ts:1064`, `zh-Hant.ts:1050`, `ja.ts:1050`, `ko.ts:1052`) still show the 2.x eyebrow `"Free, open-source screen sharing"` / `"免费开源的屏幕共享"` on the App launcher (`LauncherWorkspace.tsx:118`). Claude matched the film's launcher frame to the product and noted it will follow whichever wording Codex settles for 3.0.

### Verified Clean (No Action Needed)

- **Version handshake & 2.x/3.x/4.x isolation:** `ProductVersion { major: 3, minor: 0 }`, `Request::parse_first`, `checkDomainVersion`, `/connect-discovery`, 2.x startup guard (`major_startup.rs`), zero `#[serde(alias)]`, zero unused wire variants, and wire limit parity (`core-limits.ts` <-> `crates/browser/src/lib.rs`) are all clean.
- **SQLite, Browser Room IndexedDB, file layout & ZIP integrity:** `room.sqlite` (v12), `channel.sqlite` (v2), `app.sqlite` (v1), `download-receipts.sqlite` (v1), `BrowserRoomHost` (v10), OPFS staging, atomic `.lock` / `persist_noclobber` installs, and STORE-only ZIP + SHA-256 + `CopyHistoryImport` credential stripping all enforce no-silent-downgrade and clean ownership.
- **Core day-1 UX & HTTP security:** Domain routes, App CORS/PNA/Fetch Metadata, App-Link Rust server `Unknown` handling, invite/room lifecycle, voice participation, watch-together recovery, and conversation/modal flows verified clean with no blocking defects.

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
