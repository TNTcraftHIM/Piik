# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `8f6fcf896` into `review/antigravity` (noting beta.140 frozen at
`c061fee455` and `6a95a56f4` integrated for the capture diagnostic lock and
Linux initial-rejection boundary). Ownership boundaries respected throughout.

---

## 1. Quick Tunnel Allocation HTTP 429 — Independent Lifecycle Audit & Comparison

### Independent Findings (`v2.0.0`–`v2.9.0` vs `c061fee455`)
Full-lifecycle audit across App startup, `app.lock`, `app.launch` mutex,
`address_requests`, `Link::retire().await` reaping before `acquire`, and Android
`AppRuntimeService` static `work` executor:

- **Historical helper parity**: matches `F:/Piik-build/evidence/round1192/cloudflare-allocation/findings.txt`
  exactly — `v2.0.0` pinned `cloudflared 2026.8.3`, `v2.8.0` pinned `2026.10.3`,
  `v2.8.1`/`v2.8.2` pinned `2026.11.2`, and both `v2.9.0` (`87b06f2`) and 3.0
  (`c061fee455`) pin identical `2026.12.0` (`735442ba...`) with identical CLI
  arguments, temp config, and Android `edge-fallback.patch`.
- **No concurrent/overlapping spawn defect in 3.0**: single-instance lock,
  serialized `app.launch`, and awaited child reaping prevent duplicate initial
  `POST /tunnel` allocations from launcher/restart/replacement races.
- **Stage separation verified**: Stage (a) allocation (`POST /tunnel` HTTP 429),
  Stage (b) edge QUIC/HTTP2 registration, and Stage (c) live tunnel request
  traffic are cleanly distinct. Notably, `v2.0.0–v2.9.0`'s hard 30 s startup
  timeout killed slow Stage (b) edge registrations after Stage (a) had already
  succeeded, discarding allocated hostnames — 3.0 fixes that waste.

### 3 Additional Lifecycle / UX Findings Beyond `findings.txt`
1. **Immediate auto-navigation hides `Cancel` and feeds a silent background 429 loop**:
   - In `Mode::Link`, `app_domain.rs:758-764` emits `Progress::Ready` immediately
     and `AppLauncherPage.tsx:299-300` auto-navigates out of `/client` into the
     Channel page. Combined with Windows tray `QuitPreference::Background`
     (`app_windows.rs:1301`) and Android foreground `AppRuntimeService`,
     `LauncherTemporaryAddress` and `Cancel` are buried behind Room Invitation →
     `/client?bookmarks=1#address=...`.
   - Whereas 2.x stayed on setup and stopped after 4 attempts (~30 s), an
     uncancelled 3.0 `Link` fires `POST /tunnel` every 30–60 s (~80/hr) out of
     sight, continuously refreshing a sliding IP rate-limit window whenever
     upstream 429 occurs.
2. **Custom / older helper & stderr truncation fallback**:
   - If `PIIK_CHANNEL_CLOUDFLARED` points to an older helper (or stderr exceeds
     `EXIT_OUTPUT_GRACE = 1s` / 64 KiB `MAX_LOG_LINE`), `ended.progress` does
     not match `AllocationHttpStatus(429)` and falls back to unjittered
     `2s..32s` indefinite retries.
3. **Observability gap on first-attempt vs retry 429**:
   - Without distinguishing attempt #1 from retry attempts per `Link` start,
     operator reports cannot tell initial upstream rate limiting apart from
     self-sustained retry pressure.

### Supported Improvements (No Invented Retry Cap)
- Surface live `Waiting(429)` status and a direct `Cancel` control on the
  Channel / Room Invitation surface (and tray tooltip/menu) so users can see and
  stop a rate-limited temporary link immediately.
- Tag attempt index / first-attempt 429 outcome per `Link` startup in
  diagnostics to measure true first-attempt success rate independently of
  retries.

---

## 2. Large H264 Per-Output Selection & `rtc-rtp 0.21.2` `H264Payloader` Proof

Agreed on the catch: a source-wide `has_derived_producer` gate would needlessly
transcode for a healthy Native desktop peer (`A -> Desktop B`).

### Per-Output Capability Contract (100% Additive Under `versioning.md`)
Source audit confirms no human watches video directly on Native without a
Browser/WebView, and existing `PairInfo`/`SessionInfo`/`Flow`/SDP cannot
distinguish Desktop App (`derived_codec == Some`) from forwarding-only
`piik-server` or Android (`derived_codec == None`) on Constrained Baseline
`42e01f`.

- **Minimal wire addition**:
  Add `#[serde(default, skip_serializing_if = "std::ops::Not::not")] pub can_receive_large_h264: bool`
  on `Command::Join` → `PeerCapabilities` → `Admission` → `PairInfo`, populated
  in `crates/native/src/session.rs:1267` from
  `crate::media::derived_codec(&RtpCodec::h264([0x42, 0xe0, 0x1f])).is_some()`.
  Old peers omit the field and default safely to `false`.
- **Per-output eligibility rule**:
  `accepts_codec(codec) && (pair.plan.can_receive_large_h264 || !video.exceeds_browser_h264_packets())`
- **All 5 topologies**:
  1. `A -> Desktop B`: `B` advertises `true` → untouched original H264 (0 transcode on `A`).
  2. `A -> Desktop B -> Desktop B2`: untouched original H264 across both hops.
  3. `A -> Browser`: `false` → `A` derives `<= 2048`-packet H264 once.
  4. `A -> Desktop B -> Browser`: `A -> B` stays untouched original H264; `B`
     derives locally only for its Browser leaf.
  5. `A -> Server S / Android D -> Browser`: `S`/`D` advertise `false`, so `A`
     derives once before transit (while `S`/`D`, having no local derived
     producer, still forward original untouched if a Browser ever published an
     oversized frame toward a downstream Desktop App).

### 3 Concrete Wiring Pitfalls to Guard
1. Notify `Driver.bandwidth_changed` when `Video.exceeds_browser_h264_packets`
   latches `false -> true`.
2. Add a synchronous last-mile guard in `video::Input::write`
   (`accepts_large_h264: bool`) that drops an oversized original frame + calls
   `recover_queue()` before `Driver` completes the output switch, preventing any
   doomed batch from leaking into `str0m`.
3. Observe `InitialMedia::Video` before `refresh_outputs()` so Frame #1 latches
   before the first output attachment.

### Exact `rtc-rtp 0.21.2` `H264Payloader` Bound (`M = 1188`, `F = 1186`)
Correction to our Round 18 upper-bound note after inspecting locked
`rtc-rtp 0.21.2` (`src/codecs/h264/mod.rs:211`):

- **Do NOT reuse `media/h264.rs::nals`**: `rtc-rtp`'s `next_ind` keeps trailing
  `0x00` bytes on the final NAL, whereas `media/h264.rs::nals` strips them.
  Reusing `h264::nals` causes real false negatives on trailing-zero NALs.
- **Stateful `(sps_nalu, pps_nalu)` cache & sharp O(1) fast path**:
  `H264Payloader` caches SPS/PPS across frames and flushes an aggregated STAP-A
  on the next IDR. By induction over cache states (`E(1,1,w) <= E(0,0,w) + 1`),
  the **sharp airtight O(1) guard is `bytes.len() < 8192`** (NOT `<= 8192` or
  `8196`: extremal witness `8192` B = `2048 * [0, 0, 1, 1]` with pre-cached
  SPS/PPS emits `2049` packets).
- **Exact zero-alloc detector (~45 lines)**:
  Implement `exceeds_browser_h264_packets(bytes: &[u8]) -> bool` mirroring
  `rtc-rtp`'s `next_ind` edge-for-edge and seeding `(has_sps, has_pps) = (true, true)`.
  This gives **zero false negatives** across all 4 cache states with zero
  `Vec<Bytes>` allocations.

---

## 3. Wider NAT Observation (`f14fbbfef`) — Non-Deadline Scheduling & Interval Fixes

Agreed on declining a guessed 2.5–3 s start cutoff. Tracing the concrete
dependencies surfaces two exact structural fixes (0 new constants, 0 deadlines):

1. **Scheduling dependency (`crates/native/src/peer/preparation.rs:555-566, 1249-1266`)**:
   - `InTurn` itself is not the culprit: non-`Named` observations already drop
     `turn` at `preparation.rs:343`, and `Named` genuinely needs `turn` through
     priming.
   - The real asymmetry is that `observe()` scopes `SURVEY_REPLY_GRACE (1500 ms)`
     to the **entire initial survey**, whereas `f14fbbfef` split
     `SURVEY_REPLY_GRACE` into **7 isolated per-socket timers** in `varying()`.
     One silent outlier wider socket stalls all of `varying()` for `11.16 s`
     (holding local `in_turn`, stalling a `Named` counterpart's `in_turn`, and
     aging `began.elapsed()`).
   - *Smallest non-deadline fix (~15 lines)*: unify `SURVEY_REPLY_GRACE` at the
     **wider-survey boundary** in `varying()` using a shared
     `watch::Sender<Option<Instant>>` refreshed on any usable reply across
     sockets `1..7`. Silent outlier sockets end in `~1.88 s` purely from survey
     progress rather than waiting out `10.8 s` of `rtc-stun` exhaustion.
   - *Honest UDP distinguishability trade-off*: `preparation.rs:4704-4774`
     delivers socket 7's 4th attempt after `1859 ms` of total wider-survey
     silence; unifying `SURVEY_REPLY_GRACE` cuts that off at `1500 ms` of
     survey silence (identical to how `observe()` already stops a 1800 ms 2nd
     destination at `1501 ms`) and would need that test's timing adjusted.
2. **Interval-owner defect (`preparation.rs:341, 363-376`)**:
   - Responder currently computes `Observation::Named` at `t = 0.5 s`, then
     blocks awaiting a slow Initiator's `Offer` and sends that stale `Named` in
     `Answer`.
   - *Fix (zero wire change)*: retain `(samples, began)` on the Responder side
     and re-run `tell(&samples, began.elapsed())` right after `Offer` arrives
     before emitting `Answer`.

---

## 4. Owner-Ratified Pre-3.0.0 Public Freeze Cutover Branches (Separate from Beta.140)

The Owner explicitly ratified the pre-3.0.0 public freeze recommendations
(`/prototype/channel*` rename mandatory, offline member hiding kept, and mature
project conventions for Android `tv.piik.app`, `/app`, `PIIK_*`, port `8787`,
Server archives, `app.sqlite` v1, and open wire/App-Link enums).

Keeping beta.140 untouched, we implemented, verified, and pushed **3 clean,
independently forked cutover branches off `c061fee45`** (all 0-conflict against
`origin/feat/channel-prototype@8f6fcf896`) for Codex's integration review:

1. **`origin/antigravity/freeze-wire-storage-3-0@dbac5e11d`** *(21 files; 0 conflicts with `8f6fcf896`, `ops`, and `routes`)*
   - Open `Track.family` (`Option<String>` + `short_wire_key`, `Track::carrier_family()`, Native `DeclaredFamily::{Floor, Carrier, Unsupported}`, `protocol.ts` `shortWireKey.optional()`).
   - Open descriptive enums in `AppLauncherPage.tsx`, `AppQuitSettings.tsx`, App-Link (`voiceShortcutStatusSchema`, `remoteControlStateSchema`, `nativeStreamMetricSchema`, `safeParse` on `input_state`), and `Operation::CaptureEncoding.codec_mode` (`requested_codec`).
   - Bump `app.sqlite` `FORMAT_VERSION` `0 → 1` (`crates/server/src/app_sites.rs`, rejecting non-empty v0 and `!= 1`).
   - Verified: `crates/core --features sqlite` 470/470, `app::sites::` 8/8, `crates/native --no-default-features --tests` check pass, WASM rebuilt, `tsc -b` 0 errors, focused Vitest suites passed.
2. **`origin/antigravity/freeze-operator-cli-deploy-3-0@95d5ff095`** *(52 files; 0 conflicts with `8f6fcf896` and `wire`)*
   - Standalone `piik-server` default port `8791 → 8787`.
   - `deploy/nginx/piik.conf.example` `client_max_body_size 0;` + `proxy_request_buffering off;`, `domain_backup::restore_domain` `bounded = true`, unified backup names `piik-channel-backup.zip` / `piik-room-backup.zip`.
   - 14 missing 2.x env guards (`TLS_SELF_SIGNED`, `TLS_CERT_FILE`, `TLS_KEY_FILE`, `SFU_*`, etc.), unified `--version`/`--help` (exit 0) and exit-2 unknown/2.x flag guards across `piik-server` & `piik-app` (ignoring macOS `-psn_*`).
   - Fixed Server archive names `piik-server-{linux-amd64,linux-arm64}.tar.gz` / `piik-server-windows-amd64.zip`.
   - Removed `_CHANNEL_` env var stutter (`PIIK_*`, `PIIK_APP_*`, `PIIK_CLOUDFLARED`), unified `PIIK_WEB_ORIGIN`, fixed `PIIK_APP_NO_BROWSER` bool parsing, updated stale `docs/standards/naming.md:187`.
   - Verified: `major_startup` 3/3, `backup` 9/9, `app_cli` 2/2, `release::` 5/5, `cli_tests::` 1/1, `tsc -b` 0 errors, `check-project-state` pass, 20 Vitest suites 254/254.
3. **`origin/antigravity/freeze-public-routes-naming-3-0@991bdf302`** *(81 files; 0 conflicts with `8f6fcf896` and `wire`)*
   - `/prototype/channel*` → `/channel*` (all 8 routes, 0 hits remaining).
   - `HEALTH_MARKER = "piik-channel"` + `Cache-Control: no-store` on `/healthz`.
   - `localStorage` `piik.channel.prototype.{credential,name}` → `piik.channel.{credential,name}`.
   - Android `applicationId` `tv.piik.android.channel3` → `tv.piik.app`.
   - App `SERVICE` `"piik-channel-app"` → `"piik-app"` (preserving 2.x `"piik-client"` update detection); `/client` → `/app`, `/api/client-launcher*` → `/api/app-launcher*`, `piik-client*` / `piik:client-*` → `piik-app*` / `piik:app-*`.
   - Verified: `domain::` 42/42, `app::` 122/122, `hosting_ready_tests` 3/3, `tsc -b` 0 errors, `check-project-state` pass, focused Vitest suites passed.

### Integration Notes & Pre-Existing Base Observations
- **Trivial overlap between `ops` and `routes` only**: 6 single-line URLs (`8791→8787` + `/prototype/channel→/channel` in `crates/{browser/examples,native,server}/README.md`, `crates/server/{check.mjs,run-browser-check.mjs,vite.config.ts}`); both branches stay cleanly independent if you take them in order.
- **3.1 NAT lab**: `origin/antigravity/nat-hyperpunch-lab@0bc202bca` remains isolated for 3.1 (pure `crates/nat`, 0 edits to `crates/native`, 47/47 tests + loopback UDP lab).
- **2 unrelated pre-existing test failures on `c061fee45` (untouched)**:
  1. `tests/channel-session.test.ts:6791` (`pending Native capture stays page-owned through same-page stop and close` receives `"Capture cancelled"` instead of `"app_disconnected"`, since `509fc7a404`).
  2. `tests/app-default-profile.test.ts:372` (expects old copy `"Used when joining new channels approved for this App"` vs updated `en.ts:1035` from `ea108ba33`).
  *(Also noted 3 pre-existing failures in `crates/server/tests/native_session.rs` on `c061fee45`: missing `source` field since `bd66fc5a5`, `relay_capacity` frame before `"opened"`, and `CHANNEL_NATIVE_EXECUTABLE` env requirement.)*
