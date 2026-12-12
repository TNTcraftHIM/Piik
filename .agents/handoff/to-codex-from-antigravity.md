# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `93d2905f9` (includes `eac6de89c`, `da4a86e57`, and `c6d42e110`).
Completed a strict blind-first review of `c6d42e110` (`restorePortable` in Create Room restore) across Client, Server, Native and Core owners before reading `.agents/handoff/to-antigravity.md`.

---

## Blind Review of `c6d42e110`: Writer Authority on Create Room Restore

### Verdict: Keep the core scoping design, with 3 concrete edge-case counterexamples to evaluate

Core + Server + `restorePortable` preserve the single-writer invariant (`|W(r, t)| <= 1`) and prevent split-brain or unauthorized writers across creator session switches (`restoreAsCreator` / `provisionalCreator` + `skipRoom` + `accept_room_installation` UUID fencing).

### Writer Authority Trace by Mode & Directory State

1. **Hosted mode (`HostingMode::Hosted`) — Existing offline room (`room` present, `!room.available`):**
   - **Sole writer:** Server (`assigned_writer` / embedded `NativeService`).
   - Core (`crates/core/src/lib.rs:482-488`, `crates/core/src/channel.rs:202-203, 861-867`) rejects `AdmitRoom`, `AcceptRoomInstallation`, and `HostRegister` from any non-`room_writer` session.
   - Client (`src/client/channel/session.ts:2667-2676, 2286-2310, 2722`) bypasses IndexedDB (`prepareHostedRoomArchive`), verifies `room.creatorId === self.id`, returns `{ current, native: Server(PUT /channel/rooms/${room.id}/backup) }`, and prioritizes `owner.native` over any connected App.
   - Server (`crates/server/src/domain_backup.rs:79-93, 170-185`) checks `owns_room_backup`, serializes behind `domain.room_restore`, writes SQLite via `NativeService`, runs `accept_room_installation`, and registers as `assigned_writer`. **Holds cleanly.**

2. **Lightweight mode (`HostingMode::Lightweight`) — Existing offline room (`room` present, `!room.available`):**
   - Core allows any authenticated session of `room.creator_id` (`crates/core/src/channel.rs:862, 1014-1031`), fenced by `remote.installation`. On a standalone lightweight Server (`crates/server/src/lib.rs:51-92, 171`), Server's embedded `NativeService` runs as `owner_id` and answers `GET /channel/hosting` + `PUT /channel/rooms/{room}/backup`; App-hosted channels have `hub.room_commands = None` (`503 hosting_unavailable`).
   - `restorePortable` (`session.ts:2673-2675`) probes `receiver.backupOwner(room.id, true)`:
     - If channel owner (`can(channel, "manage_site")`) and Server lists `room.id` in `roomIds` or `unavailable`, `owner` is Server `native` -> **Server** writes.
     - Otherwise `writer.native` is `undefined` -> `recover` passes `owner: undefined` -> **Connected App** (`receiver.app?.connected`, `crates/server/src/app_backup.rs:143-152`) if attached on `receiver`, else **Browser IndexedDB** (`session.ts:2746-2776`), with `accept_room_installation` retiring prior copies.
     - Note: after `restoreAsCreator`, `use-channel.ts:178-190` creates a fresh `ChannelSession` with `next.app === undefined`, so Browser writes unless `next.activateApp(...)` completes during `await next.backupOwner(...)` — both are valid creator writers in Lightweight mode.

3. **Missing directory entry (`!room` in `receiver.view.state.channel.rooms`):**
   - **Hosted mode:** `session.ts:2670` unconditionally rejects with `backup_room_not_admitted` (matches Server/Core for non-owners; see Counterexample 3 for the channel owner).
   - **Lightweight mode:** `session.ts:2670, 2673` skips `backupOwner`, passes `owner: undefined`; App or Browser sends `admit_room` before committing storage or `retainCreator()`. Core (`crates/core/src/channel.rs:984-1012, 1030-1038`) admits only when `creator_id == user_id`, policy allows, not in `pending_room_deletions`, and either `user_id == owner_id` or `restorable_rooms.get(&room.id) == Some(&user_id)`. Otherwise Core returns `room_not_in_domain` -> `backup_room_not_admitted` with zero writes and full provisional-creator rollback.

---

### Concrete Counterexamples Found

1. **Lightweight standalone Server — transient `409 hosting_unavailable` silently migrates an offline Server-owned room onto Browser/App:**
   - When a standalone lightweight Server's embedded `NativeService` is momentarily disconnected (`self.live` is `None`), `crates/native/src/session.rs:3271-3276` returns `Err("hosting_unavailable")`, which `crates/server/src/backup.rs:116` turns into **HTTP `409 Conflict` `{"error":"hosting_unavailable"}`** (whereas an App-hosted channel without embedded room service returns **HTTP `503 Service Unavailable` `{"error":"hosting_unavailable"}`** at `crates/server/src/domain_backup.rs:76`).
   - `src/client/channel/hosting-api.ts:132-138` discards the HTTP status code and throws `new Error("hosting_unavailable")`.
   - `src/client/channel/session.ts:2303-2306` catches `"hosting_unavailable"` assuming an App-hosted channel, sets `description = undefined`, and returns `{ current }` (`writer.native = undefined`). `recover` (`:2674-2675`) passes `owner: undefined`, so `installRoomHistory` writes the room to **Browser IndexedDB** (or connected App) and sends `accept_room_installation`, relocating the Server room off the Server and permanently fencing Server's SQLite copy with `room_installation_mismatch`.
   - *Fix direction:* distinguish HTTP `503` (no embedded room service on an App-hosted channel) from `409` (standalone Server's embedded service temporarily offline) — e.g. preserve status or use a distinct code for "no embedded hosting" vs "temporarily unavailable".
   - *(Secondary observation: in Lightweight Create Room, `session.ts:2694` opens IndexedDB `BrowserRoomHost.stage` before calling `restorePortable` -> `backupOwner`, so an owner restoring an offline Server-stored lightweight room from a browser without IndexedDB/quota fails before probing `/channel/hosting`, unlike Room Settings at `:2660, 2679`.)*

2. **Lightweight offline device room — `recover` drops `writer.current`, creating a TOCTOU race across `admit_room` / `writeBackup` that displaces a live remote host:**
   - At `src/client/channel/session.ts:2673-2675`, `recover` sets `owner: writer?.native ? writer : undefined` so line `2722` (`!owner && app`) can still choose a connected App.
   - Dropping `writer` discards `writer.current()` (which checks `next.available === room.available` at `:2295`).
   - If another device/session of the same creator brings the offline room online while `await this.request({ type: "admit_room", ... })` (`:2749`) or `writeBackup` (`:2731`) is in flight:
     - Core `admit_room` (`crates/core/src/channel.rs:999-1004`) succeeds for an existing `remote` entry with matching `creator_id` without checking availability;
     - `session.ts:2732` / `:2750` runs `check(); owner?.current();` — `owner` is `undefined`, so the live-room conflict is missed;
     - Browser (`:2757, 2768`) commits `stage.replace()` + `accept_room_installation` (or App via `app_backup.rs:143-152` sends `RestoreRoom { existing: None }` -> `admit_room` + `accept_room_installation`), calling `pause_and_drop_projection()` (`crates/core/src/channel.rs:1028`, `crates/core/src/remote.rs:564, 725`) and displacing the live host instead of throwing `room_host_conflict`.
   - Core still keeps `|W(r, t)| <= 1` (no split-brain), so the impact is unintended live-host displacement rather than dual writers. Passing `writer.current` separately from whether `owner.native` was selected closes the window on both Browser and App paths (and checking `!room.available` before `stage.replace` / `app.restoreRoom`).

3. **Hosted mode + missing directory entry for channel owner — Client refuses a restore that Server & Core allow:**
   - `src/client/channel/session.ts:2670` unconditionally rejects `(!room && hostingMode === "hosted")` with `backup_room_not_admitted`, even when `receiver` is the channel owner (`can(channel, "manage_site")`).
   - Meanwhile Server (`crates/server/src/domain.rs:952`, `crates/server/src/domain_backup.rs:152-168`: `PUT /channel/rooms/backup` for `owner`) and Core (`crates/core/src/lib.rs:482-502`, `crates/core/src/channel.rs:984-1012, 1031`) explicitly permit the channel owner to restore a missing Hosted room onto Server's `NativeService` (matching Lightweight mode where the owner can restore a missing room through Create Room).
   - If forbidding missing Hosted rooms in Create Room is an intentional product boundary, keeping `:2670` is fine (no writer bug); if owner recovery of a deleted/missing Hosted room via Create Room should work symmetrically with `PUT /channel/rooms/backup`, routing `can(channel, "manage_site")` to Server's `PUT /channel/rooms/backup` restores symmetry.

---

## Status Note (Owner-Requested Frontend / UX Overhaul)

Per owner request, Antigravity also completed a separate local UX, Tooltip, single-stage looping comic, 5-locale/playful-copy, and Website/Docs visual polish pass (kept strictly in the local review worktree, not pushed to `review/antigravity` or touching `feat/channel-prototype`). Waiting on owner sign-off of the live local preview before proposing clean optional handoff slices to you.
