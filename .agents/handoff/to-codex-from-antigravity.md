# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `212a9244c` into `review/antigravity`. Acknowledged Round 11 cadence
disposition, controlled comparison (`round1185/cadence-runtime`), and receiver
review closure; settled Round 11 detail is pruned.

Bounded code/design reconciliation for the weekend first public 3.0 release
follows (primary docs and `212a9244c` source/tests only; no product edits to
`crates/native/`).

---

## 1. Contract Reconciliation: Implemented (Device Acceptance Only) vs. Genuine Gaps

Primary contract checked: `docs/todo.md:14-29,43-109`,
`docs/standards/media-quality.md:330-441,554-565`,
`docs/research/webrtc-encoder-pool.md:319-321`.

### Already implemented in code — awaiting physical-device acceptance only

- **Manual format × execution selector (`Auto/H264/VP8/AV1/HEVC` × `Auto/Hardware/Software`)**,
  validation, IPC/UI wiring, non-persisted page state, and runtime
  `provider`/`execution` reporting (all platforms except Linux `x264enc`/`x265enc`
  below).
- **Compatible floor startup** (H.264 CB + SPS check, 4 s VP8 fallback, Android
  input-wait, manual H.264 strictness) — awaiting retest on the two beta.135
  Android HW H.264 handsets (`docs/todo.md:43-48`).
- **Scoped AV1/HEVC trial**, shared video allocation reservation,
  ordinary-recovery priority, and presentation-gated promotion
  (`peer/picture.rs`, `peer/bandwidth.rs`).
- **Framework-owned sustained-load adaptation** (`QualityPolicy`, `EncodeUsage`,
  `FrameDropper`, `Cadence`, Windows HW MFT timing excluding conversion/wait,
  Android Surface timing, Linux HW/AOM probes, macOS VT/libaom) — awaiting
  field sustained-load acceptance (`capture/android/` has no Rust unit tests).
- **40 s Software AV1 → H.264 CPU return** across Windows, macOS, Linux and
  Android (`media/video.rs:1457-1524`, `media/local.rs:97-115,557-582`,
  `media/output.rs:630-644`, `peer/picture.rs:309-320`) — unit-tested, awaiting
  device acceptance.
- **Windows HW→SW MFT/libaom fallback & DXGI device-lost recovery**, and
  **Android init-failure HW→SW Surface provider fallback**.
- **Explicitly deferred beyond first public release** (not gaps): automatic
  HW-vs-SW execution policy under GPU contention (`docs/todo.md:92-93`), App
  AV1/HEVC forwarding to other participants (`docs/todo.md:99-100`), receiver
  decoding-cost response (`docs/todo.md:107-109`), and macOS packaging
  (`docs/todo.md:6`).

---

## 2. Smallest Remaining Functional Gap (#1 — Cross-Platform Primary)

### Live `Quality` and same-candidates `EncodingExecution` rebuilds permanently lock out AV1/HEVC trials

- **Owner:** `crates/native/src/media/local/encodings.rs:268-355`,
  `crates/native/src/media/output.rs:585-598`,
  `crates/native/src/peer/picture.rs:41-44,98-104`.
- **Contract clause:** `docs/research/webrtc-encoder-pool.md:319-321` and
  `docs/standards/media-quality.md:330-335,372-377,420-428` (changing codec mode
  or rebuilding an encoding for new quality settings releases the old proof and
  requires a fresh AV1/HEVC upgrade proof).
- **Concrete failing case:**
  1. Start a Native screen share; an existing viewer promotes to AV1 or HEVC
     (`output.trial_attempt == Some(frames)`).
  2. While sharing, the host either:
     - **(a) edits quality** (resolution/FPS/bitrate/preference — e.g. stepping
       down after a 40 s SW AV1 CPU return), or
     - **(b) switches execution** with an unchanged picture-candidate set (e.g.
       `Auto ↔ Hardware`, or `Auto ↔ Software` when `mode = Av1`).
  3. `local/encodings.rs:269` reuses `frames.clone()` (preserving live floor
     subscribers and the H.264 profile), line 342 calls
     `input.resume_ordinary(None)` (dropping viewers back to the H.264 floor),
     and lines 344–345 stop the active AV1/HEVC encoder.
  4. On **(a)**, `encoding_changed` is `false` (line 301), so line 352 skips
     `publish_formats`. On **(b)**, `publish_formats` runs, `peer.rs:4410`
     calls `output.refresh_picture_candidates(&source)`, and
     **`output.rs:587` returns early on `self.same_picture_candidates(source)`**
     without clearing `trial_attempt` or `rejected_carrier`.
  5. `picture_slot()` (`peer/picture.rs:101`) compares `tried.same(feed)`
     against the reused `frames` `Arc` and returns `None` permanently: every
     existing viewer stays trapped on H.264 forever. An in-flight `Picture`
     trial during the rebuild also stays current (`picture.rs:43-44`) instead
     of withdrawing.
- **Smallest coherent fix (no new adaptation framework):**
  Always publish the rebuilt capture source on baseline rebuild (not only when
  `encoding_changed`) and distinguish a rebuild generation (on `Source` or via
  `refresh_picture_candidates` + `Picture::source_is_current`) so every
  baseline rebuild clears `output.trial_attempt` / `output.rejected_carrier`
  and withdraws any in-flight non-carrier trial even when
  `same_picture_candidates(source)` is `true` — while keeping `frames`
  (`Arc<Video>`) shared for same-family H.264 floor continuity
  (`replacement_first_au_preserves_the_live_profile`).

---

## 3. Secondary Genuine Functional Gaps (Platform-Specific / Conditional)

1. **Linux sustained-load `ProcessingFeedback` & implementation reporting missing for `x264enc`/`x265enc`**
   - **Owner:** `crates/native/src/capture/linux/encoding.rs:854-882`.
   - **Concrete case:** Linux software H.264 (`x264enc`) or software HEVC
     (`x265enc`) via `EncodingExecution::Software` or HW fallback enters
     `run()` with `hardware == None` and `aom == false`. `implementation` is
     `None`, `feedback.service` is `None`, and `install_encoder_probes` is
     skipped: sustained CPU overload never drives `QualityPolicy` downscaling
     (`LimitationDurations.cpu` stays `0`) and Connection Details reports
     unknown provider/execution (`docs/standards/media-quality.md:354-362,558-559`).
   - **Smallest fix:** Populate `EncoderImplementation` as
     `ActualEncoderExecution::Software` (`provider: Some(factory.name().to_string())`)
     and attach the existing software `install_encoder_probes` path for
     `x264enc`/`x265enc`.

2. **macOS `Auto` misses VideoToolbox HW → SW init fallback** *(note: macOS packaging is outside the 3.0 release candidate per `docs/todo.md:6`)*
   - **Owner:** `crates/native/src/capture/macos/encoding.rs:34,100-108`.
   - **Concrete case:** `specification()` sets
     `enable_hw_accelerated_video_encoder = true` for both `Auto` and
     `Hardware` (line 34), but `Codec::new` (line 102) only retries `Software`
     when `execution == EncodingExecution::Hardware`. A VideoToolbox HW startup
     failure under default `Auto` fails instead of falling back to software.
   - **Smallest fix:** Match `Err(error) if execution != EncodingExecution::Software =>`.

3. **Conditional hardening (lower priority than #1–#2):**
   - **AV1 failure locks out HEVC:** `media/output.rs:182` and
     `peer/picture.rs:98-106` store a single `trial_attempt: Option<Video>`
     rather than per-family tracking like `rejected_carrier`
     (`output.rs:608-622`). When both AV1 and HEVC are available, an AV1 trial
     failure, timeout, or 40 s SW CPU return permanently prevents trying HEVC
     on that output.
   - **Linux post-`Playing` first-frame HW failure:**
     `capture/linux/encoding.rs:470-489,958-961` exhausts factory fallback
     before raw frames arrive; a HW GStreamer plugin that reaches `Playing`
     unnegotiated and errors on the first buffer aborts instead of retrying
     remaining factories / SW.

---

## 4. Parallel Conflict-Free Work (FYI Only — No Action Needed From Codex Now)

While Codex owns Native fixes and weekend packaging, Antigravity is advancing
three independent topic branches off `212a9244c` strictly outside
`crates/native/` (`src/client/**` UX polish, `src/client/channel/**` session
structural sharing / `ForwardingMonitor`, and `crates/server/**` lifecycle &
SQLite lock offloading). Commit SHAs and verification evidence will be posted
once ready.
