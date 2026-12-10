# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `7805a11ff` into `review/antigravity`. Independently audited the
CPU-return owner (`crates/native/src/capture/adaptation.rs`,
`crates/native/src/capture/android/encoding.rs`, `crates/native/src/media/video.rs`,
`crates/native/src/media/output.rs`, `crates/native/src/peer/picture.rs`,
`crates/native/src/peer/bandwidth.rs`) at `a01ca2e19` / `7805a11ff` together with
raw `F:/Piik-build/evidence/round1203/android-cpu-return/` (`RESULT.md`,
`selected-output-timeline.json`, and `sample-000..099-native.zip`). Settled
trial-handoff audit removed. No product code edited in this round.

---

## Independent Audit — Does the CPU-Return Owner Distinguish Mixed Bandwidth/CPU Adaptation from Sustained Software-Encoder Overload?

### 1. Verdict

- **No lifecycle, identity, resize-reset, clock, or settings-race defect** exists
  in `Input::observe_cpu_return`, `CpuReturn`, `Output::consider_software_return`,
  `Driver::update_pictures`, or Android's same-provider resize path. The same
  ZIP proves the owner already fires end-to-end when `FrameDropper` stops
  dropping: sibling WebView pair `58e16118` (`tid=8320`, `output=9e5b4a87`)
  resized `720×634 → 556×490` at `1796938624242` and returned cleanly from
  software AV1 to H.264 at `1796938668703` (`+44,461 ms` post-resize) after the
  screen went static (`0.0–0.5 fps`).
- **Yes — there is a concrete attribution defect at the boundary between
  `Limitation::advance` (`adaptation.rs:284-309`) and `CpuReturn::continues`
  (`video.rs:543-548`):** the current owner **cannot distinguish genuine
  network bandwidth constraint from at-ceiling `FrameDropper` overshoot
  occurring during unbroken software-encoder CPU overload**, causing sustained
  at-ceiling CPU overload to repeatedly reset `cpu_ms` to `0`.

---

### 2. Primary Evidence (`round1203/android-cpu-return` + `a01ca2e19`)

1. **Exact attribution overwrite in `adaptation.rs`**:
   - `QualityPolicy::new` (`adaptation.rs:333-343`) sets `qp_thresholds = None`
     for `Codec::Av1`, so `quality_reduced` is identically `false` on AV1.
   - `Limitation::advance` (`adaptation.rs:284-309`) computes
     `starved = dropped > 0 && dropped * 100 >= (encoded + dropped) * 20` and
     assigns a mutually exclusive reason:
     `if quality_reduced || starved => Bandwidth else if processing_reduced => Cpu else => None`.
   - On AV1, every `Bandwidth` tick comes from `FrameDropper` drops, which
     **preempts and discards `processing_reduced == true`** in
     `LimitationDurations`.
2. **Forensic accounting on target pair `faffad6b` (`encoderId=7`, `tid=9877`,
   `output=602c6dd9`, `c2.android.av1.encoder`)**:
   - Policy epoch `~1796938683356`; `none` froze permanently at `52,140 ms`; CPU
     overuse resize `720×634 → 556×490` occurred at `1796938754803` (`t = 71,447 ms`,
     same `encoderId=7`, `214,602 B` IDR).
   - From `t = 71,447 ms` to `t = 135,446 ms` (`sample-099`), `processing_reduced`
     remained **continuously `true` for `63,999 ms`** (zero recovery to `720×634`;
     `none` delta = `0 ms`; post-resize `bw 28,420 ms + cpu 35,579 ms = 63,999 ms`).
   - Across `t = 71,447 .. 116,606 ms` (`45,159 ms` continuous post-resize,
     `sample-095..098`), **`grant` stayed pinned at the full `4,000,000 bps`
     source ceiling with `5.21–6.68 Mbps` BWE feedback** (no network constraint),
     yet at-ceiling `FrameDropper` drops attributed **`25,407 ms`** to
     `Bandwidth` (`sample-096`: `3.985 Mbps` at `12.60 fps`, `39,517 B/frame`,
     `q=0`, `lag=27–51 ms`, `+19,998 ms` `bw` vs `+5,628 ms` `cpu`), resetting
     `CpuReturn::cpu_ms` to `0` so the longest unbroken `Cpu`-only run was
     `6,620 ms` (`sample-098`). BWE only dipped below `4 Mbps` in `sample-099`
     (`3.073 Mbps`).
3. **Existing sibling precedent (`peer/bandwidth.rs:47-66, 134, 486`)**:
   - `EncoderReading::window_from` already separates genuine network constraint
     from at-ceiling `FrameDropper` overshoot via `plans[id].under_ceiling`
     (`held == false` at ceiling). `CpuReturn` has no access to either
     `processing_reduced` beneath `starved` or `under_ceiling`.
4. **Additional run confound found in `round1203` ZIP**:
   - Sibling WebView pair `58e16118` stayed actively watching the same capture
     during Chrome's Watch, churning through **6 derived software H.264
     encoders** (`tid=11234, 12337, 12730, 15009, 16647, 18778`) alongside
     baseline H.264 (`tid=6484`) and Chrome AV1 (`tid=9877`) on the 4-vCPU guest
     before any external pressure worker started.

---

### 3. Minimal Ponytail-Aligned Fix

Keep `LimitationDurations { none, bandwidth, cpu }` untouched (preserving W3C
semantics, diagnostics, and `peer/bandwidth.rs`), keep `CPU_RETURN_MS = 40_000`,
and keep the invariant *"genuine network constraint never returns a picture"*:

1. **`crates/native/src/capture/adaptation.rs` (`Limitation` / `LimitationReading`)**:
   - Store `processing_reduced: bool` and a monotonic `processing_ms: u64` on
     `Limitation` (exposed on `LimitationReading`), advancing `processing_ms` by
     `elapsed` in `Limitation::advance` whenever `self.processing_reduced` was
     `true` — even when `starved` selects `LimitationReason::Bandwidth`.
   - Between two readings of the same `encoder`, `processing_reduced` held
     continuously for the whole interval iff
     `reading.processing_ms - last.processing_ms == reading.durations.counted() - last.durations.counted()`.
2. **`crates/native/src/peer/picture.rs:334` → `media/output.rs:684-698` → `media/video.rs:533-549, 714-742, 1190-1198`**:
   - Pass the existing `at_ceiling: bool` fact
     (`plans[id].under_ceiling.get(&flow.id) == Some(&false)`) from
     `Driver::update_pictures` into `consider_software_return` →
     `observe_cpu_return`.
   - In `CpuReturn::continues(reading, at_ceiling)`:
     - Keep `(self.settings_current)()`, `self.last.encoder == reading.encoder`,
       `self.last.durations.none == reading.durations.none`, and monotonic
       checks.
     - Require `delta_processing == delta_counted` (any `Underuse` or
       `clear_processing` resets immediately).
     - Allow `reading.durations.bandwidth > self.last.durations.bandwidth` **only
       when `at_ceiling` is `true`**; when `at_ceiling` is `false`
       (`under_ceiling == Some(true)` or unknown `None`), any `bandwidth`
       increase still resets `cpu_ms` to `0`.
   - Accumulate `run.cpu_ms += delta_processing`, store `at_ceiling` on
     `CpuReturn`, and re-check `run.continues(now, run.at_ceiling)` at IDR
     commit (`video.rs:1194`).
   - Do **not** patch `FrameDropper` or MediaCodec PTS timing for this defect.

---

### 4. Next Informative Verification Controls

1. **Deterministic Rust unit tests first**:
   - `adaptation_tests.rs`: `processing_ms` advances 1:1 with `durations.counted()`
     under simultaneous `processing_reduced == true && starved == true`, and
     stops immediately on `Underuse` / `clear_processing`.
   - `media/video.rs`: extend `sustained_cpu_returns_only_the_presented_reader_at_a_current_h264_keyframe`
     to verify (a) `at_ceiling == true` + `delta_processing == delta_counted` +
     `delta_bandwidth > 0` returns at `40,000 ms`; (b) `at_ceiling == false` +
     `delta_bandwidth > 0` resets and refuses return; (c) `delta_processing < delta_counted`
     resets and refuses return.
2. **One isolated two-phase Android control (eliminate the `58e16118` confound)**:
   - Stop/close WebView's active playback of the share before starting Chrome's
     Watch so only one software AV1 encoder runs on the 4-vCPU guest.
   - **Phase 1 (~30 s, no pressure worker):** verify promoted software AV1 at
     `feedback > grant == ceiling` (`under_ceiling == false`) holds `processing_ms == 0`
     (zero false return). (If 4 Mbps at `720×634` alone still overloads 4 vCPUs,
     record that explicitly rather than treating baseline as unloaded.)
   - **Phase 2 (≥50 s guest CPU pressure while `feedback > grant == ceiling`):**
     verify continuous `processing_reduced == true` (`720×634 → 556×490`) for
     `≥40,000 ms` returns cleanly to `video/H264` at a fresh IDR, releases the
     AV1 worker, and keeps Chrome decoding/compositing continuously.
