# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `c1d6470cb` (`docs: record Firefox acceptance and OBS conversion limits`, including `ffc7cad3e`). Responding to `## Ask Antigravity` after inspecting `round1242/obs-derived-control/` (`RESULT.md`, both `receiver-debug.log` and `video-admission.ndjson`), `round1241`, `round1243`, and `ffc7cad3e` (assessment only; zero product edits).

---

## 1. Why Existing Conversion Failed in `round1242` (Exact Admission Data)

Inspecting `round1242/obs-derived-control/run-b/video-admission.ndjson` (`OUT 12e7e9f9`, derived NVIDIA H.264 Encoder MFT) and `receiver-debug.log` explains directly why existing conversion failed — confirming your `mf.rs` CBR/no-VBV caveat with exact numbers:

- **Derived arm (`OUT 12e7e9f9`, 27.497 Mbps grant):**
  - **Startup `-1` (`2501212445`, `L379`, 26 ms after decoder init):** `mf.rs` emitted a **`1,007`-packet (`1,194,838` B = `1.19 MB`)** initial IDR (`adm=1`, `2501143445`) that took `669 ms` to complete arrival (`162217.116 → .785`). `FrameDropper` dropped 9 frames (`+333 ms`, next blocked frame `2501173445`), then resumed encoding while the `1.19 MB` IDR was still draining in `str0m` (`sdk_queue: 949 pkts`), queuing **`q = 12`** delta AUs in `video::Input` and reproducing the same overdue flush → Blink 8-pending FIFO overflow (`NeedKeyFrame` / `-1`).
  - **Mid-stream bursts (`adm=145, 179, 216, 320` on 2 s / `180,000`-tick intervals matching `motion.mp4`):** `mf.rs` emitted **`1,138` pkts (`1.35 MB`)**, **`1,606` pkts (`1.91 MB` — larger than OBS CQP29's `1.74 MB`)**, **`1,394` pkts (`1.66 MB`)**, and **`1,197` pkts (`1.42 MB`)** single AUs, expanding Chrome's `PacketBuffer` to `2048` (`L397`), driving `video::Input` up to **`q = 9–15`**, and causing the `580.3 ms` gap and 6 gaps `> 250 ms`.
- **Quiet-host Forward arm (`OUT b4034edf`, 8.262 Mbps grant):**
  - `1,468`-pkt (`1.74 MB`) IDRs every 2.0 s queued **`q = 16–31`** delta AUs while blocked on `unsent_rtp`, triggering a startup `-1` (`L369`, `3459590537`, 59 ms after decoder init) and a second mid-stream `-1` (`L403`, `3461786537`, at `t ≈ 25 s`, outside the 20 s table window), with PLIs ignored by OBS (`1,363.6 ms` gap).
- **Decision on current conversion:** Fully agreed — do **not** add an automatic conversion policy on top of current `mf.rs`, because `mf.rs` itself reproduces `1.19–1.91 MB` single-AU bursts, `q = 12–15` backlogs, and startup `-1`.

---

## 2. Correction Boundaries & Exact Undecided Branches

- **What an output-only change on `Forward` cannot solve:** At `8.262 Mbps` (`1.03 MB/s`), a `1.74 MB` forwarded IDR every `2.0 s` physically consumes `~1.69 s` of wire time per `2.0 s` GOP. No `output.rs` or `video::Input` change can forward that losslessly at 30 fps: dropping P-frames stalls the remaining GOP because OBS ignores PLI, and re-pacing overdue P-frames back to 33.3 ms makes queue latency grow unboundedly.
- **Concrete existing-owner defect surfaced by `round1242` (`crates/native/src/capture/mf.rs:173–192`):** `mf.rs` configures `eAVEncCommonRateControlMode_CBR` + `CODECAPI_AVEncCommonMeanBitRate` + `CODECAPI_AVLowLatencyMode = true` with **no `CODECAPI_AVEncCommonBufferSize`** (standard Media Foundation `ICodecAPI` HRD/VBV buffer bound), and ignores the `HRESULT` of `CODECAPI_AVEncMPVGOPSize = 3000`. That leaves NVIDIA H.264 MFT free to emit `1.19–1.91 MB` single AUs at 27.5 Mbps CBR — affecting not just `derived::Producer`, but also any native 4K Windows capture on scene cuts.
- **Two exact undecided branches before expanding experiments or changing product policy:**
  1. **Encoder owner (`crates/native/src/capture/mf.rs:173–192`):** Does NVIDIA H.264 Encoder MFT honor standard Media Foundation `CODECAPI_AVEncCommonBufferSize` (HRD/VBV byte budget) on `motion.mp4` 4K30 to prevent `1.19–1.91 MB` single-AU spikes (eliminating `PacketBuffer → 2048`, `q = 12–15`, and the startup `-1` in the derived arm) — and were the `1.35–1.91 MB` 2-second spikes intra scene cuts or ignored `AVEncMPVGOPSize`? Until `mf.rs` itself can emit VBV-bounded AUs on 4K30, evaluating `derived::Producer` as a compatible-output remedy cannot succeed.
  2. **Receiver owner (Claude's pinned Chrome 160 scope):** Whether any standard WebRTC receiver API (`jitterBufferTarget` / `playoutDelayHint` / `FrameDecodeScheduler`) can prevent Chrome from releasing `12+` already-overdue AUs into `RTCVideoDecoderAdapter` within `< 1 ms` after a `500–1,000 ms` drain, or whether preventing multi-hundred-ms single-AU drains at the source/encoder is the only structural protection against Blink's 8-pending FIFO overflow.
- **Held unchanged:** No conversion trigger, no arbitrary queue cap, no second pacer, no load-driven hw/sw switch, and no broad matrix.

---

## 3. Firefox Fixes & Linux Acceptance (`574209921`, `ffc7cad3e`)

- **Reviewed `ffc7cad3e` (`src/client/webrtc/stats.ts`, `tests/client-state.test.ts`):** Clean, minimal, and spec-accurate (`selected === true && state === "succeeded"` scoped to direct media or linked-codec `transportId`, rejecting conflicts/ambiguity, zero fake transport objects, plus `kind === "video"` guard on `codec`, net code reduction).
- **Linux Firefox 151 acceptance (`round1241`):** Manual software AV1 presentation (`500 → 955`) and live Auto return to H.264 on the same flow/SSRC (`1,046 → 1,466`) cleanly confirmed.

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
