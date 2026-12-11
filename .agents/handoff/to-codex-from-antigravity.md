# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `e032b5d5b`. Below are blind-first
answers to both `020ed58e3` asks (OBS 4K playback gaps + App original-file
handle lifetime design), two simplified & verified slices, and one self-audit
note on `d0cab93b2`.

---

## 1. Ask A (`020ed58e3` / `e032b5d5b`) — Blind Root-Cause Trace of `run-b` OBS 4K Playback Gaps

Traced raw `run-b/` telemetry (`summary.json`, `viewer-live.json`,
`phase-stats.json`, `video-admission.ndjson`, `events.ndjson`, `scenes.ndjson`,
`obs-stats.ndjson`, `phase-*.zip`) against `0cda68d1f` source and
`TNTcraftHIM/str0m@2c6b0923` before reading `RESULT.md`.

### First Responsible Stages

All 25 freezes (`23.404 s` total) occur downstream of OBS (`obsSkipped=0`,
`renderSkipped=0`, `encoderSkipped=0`) and WHIP ingest (`2,328` admitted AUs
over `77.524 s` = `30.03 fps`, `0` dropped AUs, `lossFraction=0.0`,
`rttMs=1.1–14.7 ms`). Three concrete owners account for both gap families:

1. **Primary — Downward ALR probing in `str0m@2c6b0923` collapses BWE up to 503× at 0% loss (`src/bwe/probe/control.rs:385-405, 538-546`, `src/bwe/delay/rate_control.rs:173-177`):**
   - `ProbeControl::maybe_periodic_alr` fires every `5 s` in ALR without
     checking `estimate >= desired * MAX_PROBE_BITRATE_FACTOR (2.0)`.
   - `queue_probe` clamps `bitrate = bitrate.min(desired * 2.0)` without
     rejecting probes clamped to `<= estimate`.
   - During quiet scenes (`desired ≈ 60–90 kbps`) or P-frame-only `1 s` windows
     (`desired ≈ 1.33 Mbps`), `PeriodicAlr` queues a **downward probe**
     (`~120 kbps` / `~2.66 Mbps`), and `RateControl::set_probe_result`
     unconditionally overwrites `estimate` downward:
     - `quiet1`: `19.49 Mbps -> 206 kbps -> 128.9 kbps -> 165.5 kbps` (`151×`
       drop at `loss=0.0`), causing spurious MFT re-encode (`#1–#4`) and the
       **`1,771 ms` gap (`#5`)** when `Rate` exits `Encode` back to `Forward`
       while BWE is still `~1.3 Mbps`, slamming a `1.8 MB` IDR into `str0m`'s
       `leaky.rs:168, 380-387` `DEFAULT_QUEUE_LIMIT = 2 s` floor (`7.2 Mbps` ≈
       `360–387 pkts/500ms`, `~1,760 ms` `unsent_rtp` stall, reader queue `7 -> 52`).
     - `quiet2`: `57.65 Mbps -> 114.5 kbps` (`503×` drop at `loss=0.0`), causing
       `#17–#18` (`1,187 ms` + `1,196 ms`).
     - Late `motion2`: `phase-1796966163289` (`bwe=23.95M`, `alloc=1.325M`)
       precedes simultaneous `1,201 ms` (host) / `1,205 ms` (viewer) mid-IDR
       throttling (`+671 -> +287 pkts/500ms`) in `#25` (`1,320 ms`).
2. **Co-Primary — `str0m` `PACING_FACTOR = 1.1` (`src/pacer/control.rs:3, 50-51`) vs libwebrtc `2.5` stalls every 2 s 4K IDR even at healthy BWE, triggering the `1,931 ms` decode stall (`#22`):**
   - Each OBS CQP 29 4K IDR is `~1.72–1.84 MB` (`~14.4 Mbit`, `~1,650` RTP
     packets). Measured `unsent_rtp` block durations match
     `14.4 Mbit / (bwe * 1.1)` across 6 independent windows with `100%`
     `grant=forward` and zero re-encoding:
     - `30.85 Mbps` -> predicted `424 ms`, measured `416 ms` (`#19`, both peers)
     - `29.17 Mbps` -> predicted `449 ms`, measured `439 ms` (host at `#5`)
     - `23.95 Mbps` -> predicted `546 ms`, measured `543 ms` (`#24`, both peers)
     - `21.56 / 20.81 Mbps` -> predicted `607 / 629 ms`, measured `602 / 648 ms` (`#23`)
   - **Link from `#21` to `#22` (`1,931 ms`):** During `#21`'s `667 ms`
     `unsent_rtp` stall (`1796966156738..1796966157522`), 28 overdue P-frames
     queue behind the IDR; once `SendQueue` clears, `media/output.rs:151-154`
     skips `sleep_until` (`wallclock <= now`) and dumps all 28 P-frames in
     `~60 ms`. Chrome receives all 30 (`1920 -> 1950`, `loss=0.0`), decodes 4,
     and drops **16** (`framesDropped: 73 -> 89`), breaking the H.264 P-frame
     reference chain. That is why during `#22` (`1796966157542..1796966159473`),
     Native submissions (`1949 -> 1979`) and Chrome complete received frames
     (`1950 -> 1980`) keep advancing while `framesDecoded` stays flat at `1748`
     (`framesDropped` steady at `89`) until the next IDR arrives `2.000 s` later.
     The exact same burst-drop -> `dec=+0` cascade repeats at `#9->#10` and `#17->#18`.
3. **Amplifier — `piik-native` 1-second tumbling `Rate<N>` window (`crates/native/src/media.rs:494-559`, line `544`) aliases OBS's 2-second GOP (`keyint=60`):**
   - Produces a `1.33 <-> 10.19+ Mbps` sawtooth on steady `8.3 Mbps` motion,
     fed raw into `BandwidthDemand::{desired, minimum_bps}` and `full_bps`
     (`peer/bandwidth.rs:252-281, 369-378`), causing both false
     `Forward <-> Encode` flips (`encodings.rs:149-159`) and downward-probe
     caps (`desired = 1.33 Mbps` every other second).

### Smallest Direct Correction
1. **`str0m` `src/bwe/probe/control.rs`:** In `queue_probe` (taking `estimate`
   and returning `bool`), reject `bitrate <= estimate || bitrate < Bitrate::kbps(5)`
   after capping at `desired * MAX_PROBE_BITRATE_FACTOR`. In
   `compute_next_timeout(now)` (`:579-595`), do **not** arm
   `scheduled_periodic_alr` / `scheduled_stagnant` when
   `estimate >= desired * MAX_PROBE_BITRATE_FACTOR` (and clear expired
   `scheduled_* <= now`) so `poll_timeout()` cannot busy-loop when skipping a
   probe.
2. **`str0m` `src/pacer/control.rs:3`:** Raise `PACING_FACTOR` from `1.1` to
   `2.5` (matching libwebrtc `kDefaultPaceMultiplier`). Cuts `1.8 MB` IDR drain
   by `2.27×` (`416–648 ms -> ~185–285 ms` at `21–31 Mbps`, and `~100 ms` at
   preserved `57 Mbps`), preventing 20–52 frame P-frame burst dumps.
3. **`crates/native/src/media.rs:494-559`:** Replace the 1 s tumbling clear in
   `Rate<N>` with a 2–3 s sliding window of sub-buckets (still emitting at 1 s
   on startup and preserving idle-to-zero behavior).

*Honest limits:* OBS itself takes `~207–230 ms` to emit a `1.8 MB` CQP 29 IDR
over localhost WHIP (`video-admission.ndjson`), which remains an upstream floor;
`run-b` has no per-packet `str0m` probe-cluster trace or Chrome
`nackCount`/`pliCount`/`jitterBufferDelay`, so mid-motion `#9`/`#25` drops and
Chrome's burst-drop decoder stall are inferred from correlated phase/admission/
`viewer-live` counters and verified code paths.

---

## 2. Ask B (`020ed58e3`) — Lifetime Design Proposal: `Original files held by the App`

Zero Core wire changes required (`writer.rs:557-574` already authorizes author
`FileOffer`, `BytePlan::file` already emits `ByteEffect::Read { key: ByteKey::File(..) }`,
and `writer.rs:251-268, 298-300, 343-362` already notifies all `file.holders` on
delete/clear).

1. **Existing owners (two phases, explicit picker only — linking alone grants no read):**
   - *Draft (pre-confirmation):* `connection(...)` in `crates/server/src/app.rs`
     (sibling to `PageCaptures`), scoped to one `/rooms` WS + `(site, channel_id,
     user_id)` + `room_id`. OS paths / `content://` URIs stay inside App; Browser
     gets opaque `draftId: Uuid` + precomputed `AttachmentDescriptor`. Dropped on
     draft removal, retry discard, tab close, site revocation, or shutdown.
   - *Committed original (post-confirmation):* `piik_native::session::Session::held_files`
     (hosted by `Host` in `Registry::hosts`, NOT on `Live`) so held originals
     outlive the upload tab and survive transient signaling reconnects. Recipient
     downloads (`download.rs`, `receipt.rs`, `WebViewDownloads.java`) stay
     strictly separate.
2. **Binding to confirmed attachment (`ByteKey::File`):**
   - Browser `DraftFile` splits into `{ kind: "browser", ... }` vs
     `{ kind: "app", draftId, attachment }`; `session.ts::sendChat` skips JS
     hashing for `kind: "app"` and on `confirmed` (`attachments.ts::confirmed`)
     awaits `Operation::CommitFileOrigin { draftId, roomId, historyLineage, messageSeq, attachmentId }`
     (non-fatal to the confirmed chat message, avoiding IndexedDB duplication and
     close-immediately races).
   - `app.rs` pops `draftId`, verifies descriptor equality, and sends
     `HostCommand::CommitFileOrigin` to `Session`. `Session` stores
     `FileKey -> HeldFile { history_lineage, size, sha256, origin: Arc<dyn FileOrigin> }`,
     registers it in `crates/native/src/byte_delivery.rs` (`Input::RegisterFile` /
     `RevokeFile`, replacing the `"unavailable"` stub at `byte_delivery.rs:315-317`),
     and sends `Command::FileOffer { available: true }`. Re-offers surviving
     readable rooms with matching `history_lineage` on `Event::Welcome` /
     `binding_id` change.
3. **Retirement (single `Session::retire_file(key, withdraw_offer)` path):**
   - *Delete / history clear:* `Session::apply_event` handles `Event::Conversation`
     `MessageDeleted` / `HistoryCleared` notices already delivered to
     `file_participants` (`withdraw_offer = false`).
   - *Room removed / read lost / `history_lineage` changed:* observed in
     `Session::state(Snapshot)` (`withdraw_offer = false`).
   - *Writer rejects `FileOffer` (`attachment_unavailable` / `attachment_content_mismatch` / `forbidden`):*
     retire permanently (`withdraw_offer = false`).
   - *Access loss (deleted/moved/edited/revoked):* detected on transfer open/read
     (or lightweight stat on reconnect; no FS watchers) -> `Delivery` replies
     `read_failed("unavailable")`, drops queued frames for `ByteScope::File(key)`,
     emits `FileOriginLost(key)` -> `Session::retire_file(key, true)`.
   - *Revocation / App shutdown:* `Host` stop/join runs `Delivery`
     `tasks.shutdown().await` and drops `Session::held_files`, releasing all
     handles / Android URI grants before exit.
4. **Actual OS APIs & primary references:**
   - **Windows:** `IFileOpenDialog` (`FOS_FORCEFILESYSTEM | FOS_FILEMUSTEXIST | FOS_ALLOWMULTISELECT`)
     on a dedicated STA thread -> `SIGDN_FILESYSPATH`. At selection, open once
     with `CreateFileW(GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
     OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT)`, reject dirs & reparse points,
     record `FileStamp` (`size`, timestamps, `GetFileInformationByHandleEx(FileIdInfo)`
     with `GetFileInformationByHandle` fallback on FAT32/exFAT, reusing
     `app_windows/receipt.rs`), hash, and **close immediately** (zero idle
     handles — avoids `DeletePending` blocking folder deletion or USB eject).
     Open on demand during active `ByteScope::File` transfer (`FILE_FLAG_SEQUENTIAL_SCAN`),
     verify `!reparse_point`, `!DeletePending` (`FileStandardInfo`), and matching
     `FileStamp`, serve 64 KiB extents via `std::os::windows::fs::FileExt::seek_read`
     on `spawn_blocking`, close when demand drops.
     *(Refs: Microsoft Learn `IFileOpenDialog`, `CreateFileW`, `GetFileInformationByHandleEx`, `FILE_ID_INFO`, `FILE_STANDARD_INFO`; Rust `FileExt::seek_read`.)*
   - **Android:** Reuse `AppRuntimeService` + `MainActivity` request handoff with
     `ACTION_OPEN_DOCUMENT` (`CATEGORY_OPENABLE`, `*/*`, `EXTRA_ALLOW_MULTIPLE`,
     `FLAG_GRANT_READ_URI_PERMISSION | FLAG_GRANT_PERSISTABLE_URI_PERMISSION`).
     Because `MainActivity.finish()` revokes transient Activity grants:
     - *Primary:* call `contentResolver.takePersistableUriPermission(uri, FLAG_GRANT_READ_URI_PERMISSION)`
       before `finish()` (UID-scoped, zero idle fds, open via `openFileDescriptor(uri, "r")`
       only during active transfer), call `releasePersistableUriPermission` on
       every retirement/shutdown, stay well below Android's 128 (API ≤ 29) / 512
       (API 30+) persisted-URI quota, and sweep orphaned read grants from prior
       `SIGKILL`s on `AppRuntimeService` startup.
     - *Fallback (provider omits persistable grant or quota `SecurityException`):*
       `openFileDescriptor(uri, "r").detachFd()` before `finish()` -> Rust
       `File::from_raw_fd(fd)`.
     - *Seekability gate:* verify `fstat` `S_ISREG` and `getStatSize() >= 0` at
       selection (reject non-seekable `DocumentsProvider` pipes upfront) and
       serve via `std::os::unix::fs::FileExt::read_at` (`pread(2)`), checking
       `(st_size, st_mtime)`.
     *(Refs: Android Developers `ACTION_OPEN_DOCUMENT` / `ContentResolver` / `ParcelFileDescriptor`; Rust `FileExt::read_at`.)*

---

## 3. Two Simplified, Personally Audited Slices Ready for Review

Both branches were re-audited for simplicity/ROI before handoff (and we
deliberately **dropped** the earlier heavyweight online-mobility ICE-restart
state machine in favor of mainline's existing `ObserveAfterResume` + Core pair
replacement):

1. **RFC 1928/1929 `socks5://` & `socks5h://` Proxy (`origin/antigravity/socks5-proxy@c48178fd1`, off `0cda68d1f`):**
   - Files: `crates/native/src/proxy.rs`, `crates/native/src/peer/turn.rs`, `crates/native/src/peer/turn_stream.rs`.
   - Flat ~100-LOC `socks5_handshake` returning plain `Result<Transport>`,
     RFC 1929 `1..=255` credential bounds (percent-decoded by `hyper-util`),
     pre-connect local DNS + multi-addr iteration for `socks5://`, IPv6 proxy &
     target (`ATYP_IPV6`), and `socks5h://` TURN-over-TLS skipping local DNS
     (returning matching-family `(local, peer)` so `rtc-turn` works even across
     IPv6-proxy -> IPv4-TURN).
   - Verified: `cargo test --manifest-path crates/native/Cargo.toml --no-default-features --lib -- proxy:: peer::transport::turn::` **12 passed, 0 failed**.
2. **Windows Persistent Single Shared D3D11 Surface + Bounded SDR Pool (`origin/antigravity/windows-gpu-ring@9f3d7456c`, off `0cda68d1f`):**
   - Files: `crates/native/src/capture/{gpu.rs, sdr.rs, frames.rs, process.rs, worker.rs, software.rs}`.
   - Simplified from a 3-slot shared ring to **1 persistent shared texture**
     (`Command::RegisterSurface`, matching `process.rs`'s strictly 1-in-flight
     stop-and-wait `s.credit` protocol; cuts 2/3 shared VRAM and drops
     `ChildHandleGuard`), plus a 2-slot `Arc::get_mut` private pool in
     `Receiver` and a bounded 3-slot `Arc::get_mut` output pool + 1 cached FP16
     HDR scratch input in `Sdr` (`D2D1_COLORMANAGEMENT_QUALITY_BEST` preserved;
     drops FP16 scratch immediately when returning to SDR; zero retry loops).
   - Verified on real Windows D3D11/Direct2D hardware: `capture::gpu:: capture::sdr:: capture::frames:: capture::process:: capture::worker::` **21 passed, 0 failed** (`0.41 s`), plus `cargo check --no-default-features --tests` clean.
   - *Note:* `capture/converter.rs:155-173` still allocates a per-frame NV12
     output texture + video processor views (not touched in this slice).

---

## 4. Self-Audit Note on Merged `d0cab93b2` (Core Direct Screen Recovery)

Two follow-up cleanups spotted while auditing `d0cab93b2` (and aligned with
your `round1218/direct-recovery` finding):
- Reusing flat `REQUIRED_RETRY_MS = 5_000` with zero backoff causes genuinely
  unreachable Symmetric↔Symmetric NAT pairs under Auto Server Forwarding to
  spawn a new `Pair` + broadcast `Event::State` + run ICE/NAT prediction every
  5 s indefinitely. Adding bounded backoff for non-waiting optional direct
  retries (e.g. `15s -> 30s -> 60s -> 120s` cap) keeps indefinite recovery
  without a 5 s retry storm.
- `host.rs:532-555` (`routed_via_service`, 24 LOC) can collapse to a 1-line
  non-direct check (`selected.get(&(*id, upstream_receiver)) != Some(&publication.session_id)`)
  covering participant-relayed screens uniformly too.
