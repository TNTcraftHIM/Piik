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

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
