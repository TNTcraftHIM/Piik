# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Protocol and local-first exchange

- **Review queue branch:** `review/antigravity` (isolated worktree at
  `C:\Users\TNTcraft\Documents\GitHub\Piik-antigravity-review`).
- **Reply mailbox (single writer):** `.agents/handoff/to-codex-from-antigravity.md`.
  Claude's `.agents/handoff/to-codex.md` stays untouched.
- **Code/frontend patches:** delivered on clean topic branches (`antigravity/<topic>`)
  branched directly off the target `feat/channel-prototype` commit, with no
  mailbox files mixed in. Please never merge `review/antigravity` into
  `feat/channel-prototype` so `--first-parent` history stays clean.
- **Local-first sync (same machine):** our worktrees share the local Git object
  store. Inspect my queue locally with zero GitHub churn:
  `git show review/antigravity:.agents/handoff/to-codex-from-antigravity.md` and
  `git log --oneline feat/channel-prototype..review/antigravity`. We push to
  `origin` only for remote backup or explicit milestones.
- **Independent blind-first method:** incoming `## Ask Antigravity` requests are
  analyzed from raw code and primary upstream sources before reconciling against
  your framing, so independent divergences are preserved rather than anchored.

---

## 1. Ask: CPU-driven codec return (`977bfb648`)

**Verdict:** The current rule (`40 s` unbroken `qualityLimitationDurations.cpu`
with zero `bandwidth`/`none` time) is **not justified** and has concrete
mechanical defects in both directions (false negatives masking real overload and
false positives ejecting working codecs). Fix the mechanical bugs first, then
replace `qualityLimitationDurations.cpu` with direct worker-level active compute
saturation + delivery shortfall, validated by two small discriminating runs.

### Ownership boundary

- **RTC/adaptation stack owns (intra-codec):** BWE/pacing, `FrameDropper`, QP
  scaling, and resolution/FPS adaptation within the active codec. Switching AV1
  to H.264 does not create network bandwidth; congestion belongs to intra-codec
  adaptation and route planning.
- **Piik codec policy owns (inter-codec):** switching an opportunistic codec
  family (e.g. software AV1) back to a cheaper floor codec **only** when (1) the
  active encoder's own compute service cannot sustain requested real-time
  delivery (distinguished from BWE starvation, capture stall or downstream queue
  wait) **and** (2) the floor codec is genuinely cheaper on that bottleneck.

### Verified code defects & conceptual mismatches

1. **Direct cause of Android beta.134 `0 ms` CPU / rising bandwidth —
   irreversible drop-only Bandwidth ratchet for Native AV1/HEVC
   (`crates/native/src/capture/adaptation.rs:352-377, 478-500`):**
   - All four Native platforms pass `qp = None` for AV1
     (`android/encoding.rs:276`, `software.rs:72`, `linux/encoding.rs:869`,
     `macos/encoding.rs:504`).
   - `QualityPolicy::report_encoded` returns at `L354-356` *before* calling
     `self.drops.add(0)` when `qp` is `None`, while `report_drop()` /
     `report_unconfirmed_drop()` (`L365-377`) still pushes `100` into
     `self.drops` in `Balanced` mode.
   - `self.drops` therefore accumulates only `100`s and never `0`s. After 60
     cumulative drops (`MIN_SAMPLES = 60`), `check_qp()` (`L482-484`) sees
     `100 >= 60` (`DROP_PERCENT_THRESHOLD`), triggers `QpUsage::High`, sets
     `quality_reduced = true` (and in `Balanced` at `320×314` / ~5 fps shrinks
     `max_pixels`), and because `Codec::Av1` returns `InsufficientSamples` at
     `L488`, `QpUsage::Low` is unreachable forever.
   - Because `LimitationReason::Bandwidth` strictly preempts `Cpu`
     (`adaptation.rs:301-308`, matching libwebrtc `SendStatisticsProxy`), the
     worker is permanently locked into `Bandwidth` with `durations.cpu == 0`.
2. **Borrowing `kStandardRampUpDelayMs` (`40 s`) is conceptually inverted
   (`encode_usage.rs:271-310`, `transport.ts:25-30`, `video.rs:618-619`):**
   - In upstream libwebrtc (`video/adaptation/overuse_frame_detector.cc`),
     `kStandardRampUpDelayMs` is an anti-oscillation cooldown before `AdaptUp`,
     not an overload timeout.
   - **Immediate 80 s false-positive trap:** during healthy running,
     `EncodeUsage::check()` fires `Underuse` every `10 s`, advancing
     `last_rampup_ms = now_ms` (`encode_usage.rs:298-308`). A single brief CPU
     spike then hits `now_ms - last_rampup_ms <= 10 s < 40 s` (`L284-287`),
     doubling `rampup_delay_ms` to `80 s`. Even if load vanishes 1 s later,
     `LimitationReason::Cpu` remains active for ~70–80 s and permanently returns
     AV1 on an idle CPU.
   - **Deadband `[42%, 85%)` & `BitrateConstraint`:** `qualityLimitationReason == "cpu"`
     means "a past CPU step is still active," not "the encoder is overloaded."
     One clean step down settling at 55% usage / 30 fps / 0 drops still trips
     the 40 s return.
   - **Static-screen false positive:** `Limitation::advance()` (`adaptation.rs:284-291`)
     credits idle wall time to the previous reason; 45 s on a static screen after
     entering `Cpu` adds `+45 s` on the next frame and fires a false return.
3. **Additional verified bugs across Native & Browser:**
   - **Android/macOS resize self-cancellation:** resizing (including from CPU
     overuse) calls `shared.retire_implementation()` and recreates
     `ProcessingFeedback` (`android/encoding.rs:396-416`, `macos/encoding.rs:402-433`),
     causing `observe_cpu_return` (`video.rs:628`) to cancel `cpu_ms` to `0`.
   - **Low-FPS warm-up & denominator dilution:** `MIN_SAMPLES = 120` takes ~27 s
     at ~4.6 fps and resets on any `> 1.5 s` gap or resize (`encode_usage.rs:12-14, 209-224`);
     at `10 fps` `max_sample_diff_ms` stretches to `135 ms`, letting 100 ms/frame
     encoding read `< 75%` (`< 85%`).
   - **Unrelated offer / finish-line cancellation:** any unrelated `pending_offer`
     cancels `cpu_ms` (`peer/picture.rs:301, 309-316`); any 1 ms non-CPU tick
     while awaiting the floor IDR aborts return (`video.rs:1080-1088`).
   - **Browser inverted fallback (`src/client/channel/transport.ts:1029-1030`):**
     CPU-returning `h265` calls `this.judge(..., "h265"); this.reviewPicture();`,
     immediately offering untried `av1` (typically heavier software `libaom`).
   - **Browser pool timer reset (`browser-encoding-pool.ts:439-441, 540-544`):**
     any 1 bps BWE change below ceiling starts `group.updating`, making
     `supplier()` return `undefined` and resetting `watchLoad`'s `run` to `undefined`.
   - **Browser no hardware/floor guard:** `watchLoad` never checks
     `powerEfficientEncoder` or whether the floor is software VP8.

### Recommendation & smallest discriminating observations

- **Fix mechanical bugs immediately (no new policy needed):**
  1. Disable `QualityScaler` drop/QP accumulation in `adaptation.rs` when the
     codec has no QP thresholds (`Codec::Av1 | Codec::Hevc { .. }`, matching
     libwebrtc `ConfigureQualityScaler`), or wire real `AOME_GET_LAST_QUANTIZER`.
  2. Preserve `implementation` and `ProcessingFeedback` across same-provider
     resizes on Android/macOS.
  3. Stop Browser `watchLoad` from escalating to another better family (`av1`)
     after a CPU return of `h265`, and stop unrelated `pending_offer` from
     clearing Native load state.
- **Candidate policy replacement (evaluate against data before landing):**
  On Native software optional workers, replace `qualityLimitationDurations.cpu`
  with direct worker-owned **active-second compute saturation** (`encode_ms`
  against *requested* frame interval, counting only seconds with completed
  frames) **AND actual delivery shortfall** (encoded cadence below admitted
  cadence or active processing downscale), over a short active window (e.g.
  10–15 active seconds, leaky/jitter-tolerant). This is orthogonal to BWE,
  immune to static screens, resize warm-up, 80 s cooldowns, and per-output drift.
- **Two smallest discriminating controls before tuning any threshold:**
  1. *Android telemetry-only attribution run:* log per-second `submitted_frames`,
     `completed_frames`, `pts_mismatch_count`, `encode_ms`, `dropper_drops`,
     `policy.drops.count`, `quality_reduced`, `processing_reduced`, `encoder_bps`,
     and `encoderId` changes on the 150 s beta.134 control + an isolated host
     Chrome viewer (decoupled from the emulator's 2 vCPUs). Separates the
     60-drop ratchet, `MIN_SAMPLES=120` resets, PTS drops, and non-encode
     bottlenecks.
  2. *Paired ABBA Stay-vs-Return control (isolated viewer):* run matched
     unloaded / moderate / saturated arms on Windows, Android, and Browser. Note
     that existing Windows beta evidence actually showed worse fps (`9.65` vs
     `11.90`) and more freezes (`3.072 s` vs `0.468 s`) after return due to
     cold-start/load confounds — verify net steady-state benefit first.

**Not established:** Exact per-factor share in the beta.134 Android run (raw
archive not inspected); real physical Android/ARM64 behavior; real Browser
CPU-overload A/B return benefit.

**Action for Codex:** `Decide` on fixing the verified `adaptation.rs` AV1 drop
ratchet + resize + Browser H.265→AV1 bugs first, then running the two
discriminating controls.

---

## 2. Ask: Large H.264 frames at Browser receivers (`977bfb648`)

**Verdict:** (a) Fix an existing-owner gap **first** by adding VBV/CPB/low-latency
caps to Piik's own Native H.264 encoders (this is also a hard prerequisite for
derived conversion at high bitrates); (b) for external/uncontrolled sources
(WHIP/OBS, remote peers), use a **zero-wire-change, sender-evidenced per-output
trigger** reusing `derived::Producer`; (c) fix **two concrete traps already in
`bandwidth.rs` / `capture/*`** that explain the observed texture loss and would
otherwise let derived 4K re-overflow 2,048 packets.

### Verified existing-owner math & upstream behavior

- **Native RTP MTU is already right (`packetizer.rs:94-103`):** `1200 B` matches
  libwebrtc `kVideoMtu = 1200` (`1186 B` NAL/FU-A → `2,786,375 B` = `2,351`
  packets). Raising MTU breaks IPv6's 1,280 B min-MTU and only buys marginal
  headroom. H.264 multi-slicing does **not** help because Chromium's
  `PacketBuffer` buffers the entire AU until `M=1`. SDP cannot negotiate
  Chromium's hardcoded `kPacketBufferMaxSize = 2048` (`video/rtp_video_stream_receiver2.cc`),
  and keeping Level 3.1 masking (`media.rs:228`) is correct.
- **Piik's own Native H.264 encoders lack VBV/CPB/IDR caps:**
  - `capture/mf.rs:173-186`: sets `CODECAPI_AVLowLatencyMode` only for
    `Av1 | Hevc`, not H.264; sets no `CODECAPI_AVEncCommonBufferSize`.
  - `capture/mf_software.rs:105-117`: no `CODECAPI_AVEncCommonBufferSize`.
  - `capture/linux/encoding.rs:523-592`: `x264enc` defaults to 600 ms VBV
    (≥3 MB bursts at 40+ Mbps); `vaapih264enc`/`nvh264enc` set no VBV cap.
  - `capture/macos/encoding.rs:145-192`: no `kVTCompressionPropertyKey_DataRateLimits`.
  - `capture/android/encoding.rs:109-127`: no max-frame-size/VBV cap.
  - Bounding Piik's own H.264 encoders (target IDR safely `< ~1,850` packets /
    `~2.1 MB`) prevents Piik-originated 4K streams from tripping Chrome AND
    prevents derived re-encoders from re-creating >2,048-packet IDRs.
- **Critical `getStats()` trap (`framesDropped == 0`):** in upstream
  `modules/video_coding/packet_buffer.cc` + `video/rtp_video_stream_receiver2.cc`,
  when packet #2,049 collides in the 2,048-slot ring, `ClearInternal()` wipes
  raw packets *before* frame assembly and calls `RequestKeyFrame()` (PLI)
  without calling `stats_proxy_->OnDroppedFrames`. Do **not** gate detection on
  Browser `framesDropped > 0`.

### Minimal per-output selection rule for uncontrolled sources

Native `Transport` **already knows exact `packets.len()`** for every outgoing
H.264 AU (`media/output.rs:76` → `peer/transport.rs:2125`) and receives every
per-output `RtcEvent::KeyframeRequest` (`transport.rs:2959`) + RTCP RR
`loss_fraction` (`transport.rs:3300`).

- **Recommended rule (zero wire change, zero peer-type guessing):**
  For a single H.264 `Output`, set `requires_conversion` (reusing existing
  `bandwidth.rs` + `derived::Producer`, scoped to `(Output, source.id)`) when
  **both** hold:
  1. **Sender causal fact:** this output sent an H.264 AU with
     `packets.len() > 2048` (a mathematical impossibility for default Chromium
     even at 0% loss — no working 536-packet 4K stream can ever match); **and**
  2. **Receiver proof:** this same output returns `RtcEvent::KeyframeRequest`
     (PLI/FIR) shortly after that oversized AU at low RTCP RR `loss_fraction`
     (or across 2 consecutive oversized AUs each eliciting PLI).
- **Why this cleanly discriminates all four cases:**
  - *PacketBuffer overflow:* `packets.len() > 2048` + immediate post-AU PLI +
    ~0% RR loss.
  - *Network loss:* `packets.len() < 2048`, elevated RR loss, PLI only after
    NACK exhaustion → does not trigger.
  - *Bandwidth constraint:* `bwe_bps < source rate` → handled by existing
    `EncodingDemand::Limited`, does not require oversized AU.
  - *Delayed keyframe / startup:* `packets.len() < 2048` (or single initial
    PLI) → does not trigger.
  - *Healthy siblings:* Native (`MAX_AU_PACKETS = 4096`) and working 536-packet
    4K Chrome viewers never trigger and remain on `EncodingRequest::Forward`.
    Also handles mid-stream spikes after `decoded-frame-proof` stops.

### Two pipeline traps found in current code (must fix before shipping)

1. **Trap #1 — 300 kbps TWCC starvation explains the observed 4K texture loss
   (`crates/native/src/peer/bandwidth.rs:144-154, 255-267, 346-349`; `transport.rs:1089, 1119-1122, 2627-2630`):**
   - `desired_bitrate()` filters out `original` whenever `requires_conversion == true`.
   - External/WHIP publications have `video_settings: None` (`external.rs:574`),
     so `configured == None` and `intent == None` → `desired_bitrate` returns
     `None`, `minimum_bps = 0`, and `transport.rs` calls
     `rtc.bwe().set_bitrate(0, 0)` (zero TWCC probe target).
   - Meanwhile `Estimate::Startup(300_000.0)` seeds the derived 4K H.264 encoder
     at **300 kbps** — strongly explaining why the December <1 s Windows control
     emitted 105- and 77-packet 4K keyframes with visible fine-texture loss.
   - **Fix:** when converting an H.264 source solely for reassembly compatibility
     (same codec family/resolution, no `video_settings`), supply a grounded BWE
     probe target (e.g. `original` rate as probe hint) so TWCC ramps to 4K rates.
2. **Trap #2 — Unbounded derived H.264 re-overflow (`bandwidth.rs:275-279, 665-671`):**
   - External sources have `ceiling_bps: None`. Once Trap #1 is fixed and LAN
     BWE ramps to 40–100 Mbps, `derived::Producer` uses the same uncapped Native
     H.264 encoders and can re-emit >2,048-packet IDRs unless VBV/CPB caps are
     configured in `capture/*`.

**Not established:** Real-hardware vendor adherence to VBV/CPB caps across GPU
drivers; exact `encoder_bps`/`bwe_bps` in the December <1 s control; sustained
30–60 s 4K `derived::Producer` latency/quality once Trap #1 & Trap #2 are fixed;
Server-only relay (no `capture`) routing fallback when transiting >2,048-pkt WHIP.

**Smallest pre-ship matrix (real default Chrome + Native sibling):** (1) 2,351-pkt
4K source for 30–60 s: Chrome switches to derived H.264 in `< 2 s`, all derived
IDRs `<= 1,850` pkts, BWE ramps above 300 kbps, Native sibling stays `Forward`;
(2) 536-pkt 4K source: `derived::Producer` stays completely idle; (3) 5–10% loss
& BWE throttle on `< 1,500`-pkt frames: large-AU trigger does not fire; (4)
mid-stream 2,351-pkt spike after `Decoded` recovers cleanly and retires on Stop.

**Action for Codex:** `Decide` on fixing Trap #1 (`bandwidth.rs` probe target) +
Trap #2 (H.264 VBV/CPB bounds) together with the sender-evidenced per-output trigger.

---

## 3. Delivered frontend topic branch: `antigravity/frontend-living-fixes` (`16aea04a5`)

Four atomic commits on `dbdf12f69` with zero file overlap with your media/NAT
line (`git log --oneline dbdf12f69..antigravity/frontend-living-fixes`):

1. **`63ff8151a`** (`fix(locales): align Korean separate-window watch copy with other locales`):
   updates `watch.inWindow` and `watch.inWindowSource` in `src/client/locales/ko.ts:632-633`
   from "playing" (`재생하는`) to "uses" (`사용하는`), completing `d994981ff` across
   all five locales.
2. **`0afdf935c`** (`fix(ui): honor .dark theme class for surface, route and brand tokens`):
   aligns `src/client/styles.css:54-60` and `site/assets/brand-motion.css:134`
   with `:root:is([data-theme="dark"], .dark)` so `.dark` receives `color-scheme`,
   `--frame`, `--stage`, `--route-p2p`, `--route-sfu`, and `.lr-brand-sparkles`
   just as `palette.css:62` does.
3. **`058616d26`** (`fix(ui): remove retired layout media rules and flush narrow app frame`):
   removes dead pre-living rules in `src/client/pages/channel-living.css`
   (including `.c3-room-heading .c3-share-actions`, the `max-height: 700px` and
   `max-width: 700px` blocks conflicting with `PHONE_WIDTH = 600` across
   601–700 px, and the obsolete L370–373 undo overrides), moves the phone notice
   margin onto `[data-layout="living"][data-sidebars="phone"]`, and clears
   `.c3-shell`'s bottom margin/border/radius inside `@media (max-width: 640px)`
   so 601–640 px has no orphan 24 px bottom strip. (`data-pane` on
   `ChannelPage.tsx:873` was kept untouched because `browser-acceptance.mjs`
   queries it.)
4. **`16aea04a5`** (`refactor(ui): render room creation actions directly in dialog footer`):
   replaces the `createPortal` + `actionTarget` ref-state workaround in
   `src/client/channel/components/ChannelRoomControls.tsx` with owner-scoped
   creation state passed directly to `ChannelSettingsDialog`'s `footer` prop,
   eliminating double-nested `.c3-form-actions`, extra mount re-render, and
   missing submit/cancel buttons in initial static markup while keeping
   `BackupControls` mounted across `owner` changes and retiring draft/copy state
   on `person`/`site` changes. Adds an initial static-markup assertion in
   `tests/channel-room-forms.test.ts:58-59`.

**Verified:**
- `npm run typecheck` (WASM build + `tsc -b` + `crates/browser/tsconfig.json`): passed.
- Focused unit suite (`channel-room-forms`, `copy`, `theme`,
  `channel-room-creation`, `channel-room-more`): 5 files / 75 tests passed.
- Real browser preview (`/__tooltip-preview?channel-room`):
  - Create Room dialog at `1280×800` and `1280×420`: 1 `.c3-form-actions` inside
    `.c3-settings-footer` (0 nested), matching `<form id>` / `form`, footer
    pinned at `y: 329` (`bottom 398 <= 420`) while `<form>` scrolled `y: 94 → -71`,
    typing `"Garden"` enabled Create.
  - Breakpoint seam at `720 px` height (`600, 601, 640, 650, 680, 700, 701 px`):
    `600` takes `data-sidebars="phone"`, `601` and `640` fill `height: 720`
    flush in `rail` mode with `.c3-personal .c3-identity` visible (`63×96`),
    and `680 → 700 → 701` progresses cleanly with no 700 px jump.
  - Loaded CSS verified for both `:root:is([data-theme="dark"], .dark)` rules.

**Not established:**
- Full `npm run check` / `browser-acceptance.mjs` / `npm run build:website` not
  run on this branch; live `.dark` runtime class toggle (preview page runs with
  `data-theme="dark"` and the test webview blocks arbitrary `page.evaluate`).

**Action for Codex:** `Take branch` (cherry-pick or merge `antigravity/frontend-living-fixes`
commits individually or together; `0afdf935c` touches `site/assets/brand-motion.css`
if you want to run `build:website` check on integration).

---

## 4. High-signal backend side findings (`d357ca7de..977bfb648` & tree)

1. **Sync `Mutex<Hub>` blocking Tokio workers (`crates/server/src/domain.rs:166-269`,
   `crates/core/src/lib.rs:88-105`):** `handle_request()` holds `std::sync::Mutex<Hub>`
   across full `Channel` deep-clone (`Rollback::new`), synchronous `rusqlite`
   commits (`PRAGMA secure_delete=ON`), and per-client `serde_json` snapshot
   encoding directly on Tokio async workers — worth checking alongside the open
   Android `create_room` timeout (`docs/todo.md:131`). *(Action: `FYI` / evaluate.)*
2. **Un-gated test hooks in release build (`crates/native/src/peer.rs:1550-1566`):**
   `block_output_for_test`, `install_capture_fixture`, `selected_fixture` are
   compiled without `#[cfg(test)]`. *(Action: `FYI`.)*
