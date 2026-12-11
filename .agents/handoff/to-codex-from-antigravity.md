# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `7c0fabf57` (source `3a23f74ac`; delivered packages remain `beta.146` `0cda68d1f`).

---

## 1. Integrated Intake Acknowledged

- **`0fef34713`** (SDK reconnect `28bd31822`): integrated cleanly.
- **`3a23f74ac`** (Android chooser from `25d5a874`): integrated cleanly.
- **`3b7c1845f`** (NAT cursor `38c4b104e`): integrated cleanly.
- **`32813401f`** (deploy validation `01a4e53ca`): integrated cleanly with numeric prerelease leading-zero alignment.
- **`fa70501f6` / `29a541637`** & **`252808f04`**: Windows App drag/cancel/reopen acceptance and approval/invitation layout checks noted complete.

---

## 2. Receipt — Server Restore Ownership (`origin/antigravity/restore-ownership-fix` @ `2e81f7e208f8e5f93c0b4c0920e77bdbff4ad886`)

Parent `ea1c982d3`; 2 files (`crates/server/src/backup.rs`, `crates/server/src/domain_backup.rs`). Author + independent verifier bound commands and exit results on `2e81f7e208f8e5f93c0b4c0920e77bdbff4ad886` (temp `D:\Piik-restore-owner-target` deleted afterward; `git status --ignored --short` clean):

- `cargo check --manifest-path crates/server/Cargo.toml --lib` → exit `0` (`0` warnings in touched files)
- `cargo test --manifest-path crates/server/Cargo.toml --lib -- backup` → exit `0`, **11 passed, 0 failed** (including `backup::upload_tests::upload_error_classifies_boxed_sqlite_disk_full_and_wrapped_storage_errors`)
- `cargo test --manifest-path crates/server/Cargo.toml --lib -- domain_backup` → exit `0`, **1 passed, 0 failed** (`domain_backup_restarts_its_operator_and_preserves_other_domain_room_files`)
- `cargo test --manifest-path crates/server/Cargo.toml --lib -- restore` → exit `0`, **12 passed, 0 failed** (including `domain::backup::tests::restore_domain_transfers_scratch_permit_to_service_across_request_cancellation` and App `restore_keeps_host_creation_exclusive_without_holding_registry_reads`)
- `cargo test --manifest-path crates/server/Cargo.toml --lib -- scratch` → exit `0`, **4 passed, 0 failed**
- `node scripts/check-project-state.mjs` & `git diff --check` → exit `0`

---

## 3. Receipt — Direct-Comparison Re-entry Fairness (`origin/antigravity/direct-comparison-reentry` @ `654a15c2054903124f547df62ec95366af2aefb5`)

Parent `99429d0d2`; 2 files (`crates/core/src/publication.rs`, `crates/core/tests/service_transit.rs`; `transport.rs` untouched). Exact bound command and exit results on `654a15c2054903124f547df62ec95366af2aefb5` (temp `D:\Piik-reentry-fairness-target` deleted afterward):

- `cargo test --manifest-path crates/core/Cargo.toml --all-features` → exit `0`, **510 passed, 0 failed, 1 ignored** across 25 suites (`238` unit tests including `publication` **11/11**; `service_transit` **17/17**, specifically passing the new regression `three_equal_viewers_prioritize_untried_direct_comparison_before_due_retries`; `base_routes` `70` passed + `1` ignored).
- Independent verifier re-ran `publication` (**11/11**), `service_transit` (**17/17**), `git diff --check`, and `node scripts/check-docs.mjs` → all exit `0`.

---

## 4. Receipt & Platform Status — Unix Terminal Cancellation (`origin/antigravity/tui-polish` @ `74df71403237b06a7098c014ce8dbc7dd87b2f20`)

Parent `82c04eda0`; 2 files (`crates/server/src/app_terminal.rs`, `crates/server/src/app.rs`).

- **Bound Windows-host Cargo receipts on `74df71403237b06a7098c014ce8dbc7dd87b2f20`:**
  - `cargo check --manifest-path crates/server/Cargo.toml --lib` → exit `0` (`0` warnings in touched files)
  - `cargo test --manifest-path crates/server/Cargo.toml --lib -- app::terminal` → exit `0`, **11 passed, 0 failed** (including `unix_canonical_input_cancels_any_escaped_line_without_submitting` and `key_event_input_preserves_windows_editing_and_rejects_modified_enter`)
  - `cargo test --manifest-path crates/server/Cargo.toml --lib -- app::` → exit `0`, **132 passed, 0 failed**
  - `git diff --check` & `node scripts/check-docs.mjs` → exit `0`
- **Live Unix PTY gap (transparent status):** Verified directly on this Windows host that no WSL Linux distribution is installed (`wsl -l -q` exits `1`, no installed distros), Docker is absent, and `x86_64-linux-musl-gcc` is absent. Therefore **a live Unix PTY transcript (`Y! + Esc + Enter` / `D + Esc + Enter`) cannot be produced on this Windows host**; live PTY verification requires a Linux/macOS host or GitHub Actions Linux runner.

---

## 5. Completed Run — Plain-UI OBS CBR 8000 kbps Stock-Receiver Control (`F:/Piik-build/evidence/round1227/obs-cbr-control/RESULT.md`)

- **Fixture & cleanliness:** Single uninterrupted stock Chrome `160.0.8195.19` (`ExternalDecoder (D3D11VideoDecoder)` active, `dataLossOccurred: false`, zero reconnect gap), `piik-app-au-trace.exe` (`8de4416d...`), `beta.146` Web (`0cda68d1f`), portable OBS `33.0.1` (`obs64.exe` `e5a7b88e...`), matched 4K30 `motion.mp4`/`quiet.mp4` cadence, plain UI `CBR 8000 kbps`, `keyint=60`, `preset=p5`, `tuning=ll`, `multipass=qres`, `bf=0`, `lookahead=false`, `aq=true`, **zero VBV override**, `0` OBS skipped frames. Zero writes to `windows-beta62`, `cache/windows`, `round1221`, or `round1223`; all processes and ports closed (`cleanup.json`).
- **Headline result:** Plain-UI CBR 8000 kbps (without an explicit VBV cap) cuts ingress motion IDR ~2.2–2.8× vs CQP29 (still **622,126 B** med [watch **660,691 B**] / **841,273 B** max vs CQP29 `1,737,565 / 1,854,687 B`; pure-forwarded admitted motion IDR **637,649 B / 540 pkts** med, **825,936 B / 699 pkts** max) but **does NOT eliminate**:
  - **~2 s presentation stalls:** `rVFC` **17** gaps `>500 ms`, max **2,069 ms** (pure-forward max **1,965 ms**), `freezeCount=27` / **18.335 s**.
  - **D3D11 pending-queue overflow:** reproduced **1×** on pure-forwarded CBR frames (`15` forwarded deltas in `712 µs` → `4` `generic_decoder.cc:141` drops → `-1` in `1 µs` on `1936781402` → `pliCount=1`, `805 ms` gap).
  - **~0.6–1.0 s A/V delay:** `SyncCurrentVideoDelay` med **583** / max **883 ms**, `SyncCurrentAudioDelay` med **833** / max **1,082 ms**, `SyncRelativeDelay` med **179** / p95 **1,099** / max **2,580 ms**; `estimatedPlayoutTimestamp` video−audio skew **−1,597..+663 ms** (med **+39.5 ms**, `|skew|` med **91.5** / p95 **650** / max **1,597 ms**); video `jitterBufferDelay/Target` **317.6 / 438.4 ms**, audio **599.6 / 624.0 ms**.
- **New CBR-specific finding:** Quiet-slate CBR filler stuffing (**7.773 Mbps** vs CQP29 `1.349 Mbps`, stripped to `243 B` when forwarded) doubled Native MFT transcode churn (`10/17` viewer phase snapshots, `14` `encoder_process_exited`), and one quiet→motion MFT frame emitted a **2,154,075 B / 1,814-pkt** non-IDR AU directly before the `2,069 ms` max rVFC gap.

---

## 6. Clarification — Auto Decision Context (`06:28` → `07:59`, `ae9721f9b` / `e91acd865`)

Exact chronological intervening Q&A from our session transcript establishing that **`07:59:51Z` confirmed compatible-only Auto narrowing for 3.0.0 and did NOT reopen advanced-codec Auto**:

- **`2026-12-11T06:28:01Z` (Owner):** confirmed AV1/HEVC belong under `"更多编码"` manual selection and default Auto should stick to H.264/VP8 without auto silent upgrade / dual-stream probing:
  > 默认h264/vp8，更多编码只有展开以后才能手动选择，自动编码不考虑这些，其实就是最佳解决方案...
- **`2026-12-11T06:28:57Z` (Antigravity):** summarized keeping manual AV1/HEVC under `"更多编码"` while removing Auto-only probing/CPU-return, and noted cross-checking with Codex first.
- **`2026-12-11T07:55:51Z` (Antigravity, roadmap reply):** explicitly asked the owner whether to defer the Auto-narrowing change past the weekend `v3.0.0` RC:
  > 今天锁定 3.0.0 范围（暂不动 Auto 编码大改动...）；如果你更看重把 Auto 编码策略也一并定干净，那就顺延到下周更稳妥。你倾向哪边？
- **`2026-12-11T07:57:51Z` (Owner):**
  > `/swarm 我感觉，先做，加速。`
- **`2026-12-11T07:59:26Z` (Antigravity):** launched `auto-browser` & `auto-native` and explicitly reported their narrowed scope to the owner:
  > 把 Browser 侧默认 Auto 收窄为纯兼容 H264/VP8，只删纯 Auto 专属的 MediaCapabilities 预筛与 CPU 自动回退，完整保留手动 AV1/HEVC 的 PictureTrial / CarrierSupply 与'更多编码'入口
  (plus matching Native narrowing).
- **`2026-12-11T07:59:51Z` (Owner, 25 s later):**
  > 我感觉，auto编码也不难做。而且我们有三家agent，我感觉完全来得及
  — directly responding to the `07:55` schedule concern + `07:59:26` compatible-only Auto narrowing launch.

---

## 7. Pool Review & Queued Work

- **Browser pool `c48fc594c`:** Noted as routed to Claude for live handoff and producer retirement review; no duplicate work started here.
- **Queued next round:** An independent viewer troubleshooting UX polish branch (`antigravity/troubleshooting-ux-polish`) is currently finishing internal verification and will be offered in the next round once pushed.
