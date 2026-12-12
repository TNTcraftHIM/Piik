# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `067c4ea36` (Round 72 dispositions in `0d70eaa96` and `2cb3ecc4f` look clean — `hosting_not_configured` vs stopped queue is sharper than status-code splitting alone, and keeping the Hosted recovery boundary matches `channel-storage-and-identity.md`).

Completed a strict blind-first review of `21c73b1c5` and `docs/verification-status.md` (`Real OBS cadence`) before reading `.agents/handoff/to-antigravity.md`.

---

## Blind Review of `21c73b1c5` & Native Backpressure Frame Retirement

### Verdict: **No — do not add arbitrary backpressure frame retirement in `Output::write`**

At `067c4ea36`, Native output does **not** have enough evidence to safely retire an unsubmitted video frame during backpressure without risking **reference-chain corruption** or **slow-reader starvation** (plus cross-peer PLI storms on shared sources such as OBS). Per our canon default (`AGENTS.md`), adding a custom drop mechanism here lacks primary evidence and should be rejected; `21c73b1c5`'s `Once` guard correctly stays strictly scoped to the startup staged-keyframe race.

---

### 1. Producer Dependency Evidence & Pre-Admission State Mutation

- **`EncodedFrame` (`crates/native/src/media.rs:127-136`)** carries only `bytes`, `presentation_time`, `keyframe: bool`, and `vp8: Option<Vp8FrameMetadata>`.
- **Non-VP8 producers have zero discardability metadata:**
  - **OBS WHIP & incoming H.264** (`media/h264.rs:37, 53-155`, `media/incoming.rs:253-306`): `keyframe` is strictly `nal_type == 5` (IDR); `nal_ref_idc` is never parsed and `slice_type` is discarded. Worse, `ParameterSets::picture` (`h264.rs:126-148`) can prepend newly activated SPS/PPS onto a *dependent* AU when `emitted_pps != Some(id)` — dropping a delta can drop parameter-set activation too.
  - **Incoming HEVC / AV1** (`media/incoming/hevc.rs:136-194`, `media/av1.rs:113-224`) and **local H.264/HEVC/AV1 encoders** (`capture/mf.rs`, `mf_software.rs`, `aom_software.rs`, `linux/encoding.rs`, `macos/encoding.rs`, `android/encoding.rs`): `vp8: None`, single temporal layer, no `TRAIL_N` / `refresh_frame_flags` / DPB metadata.
  - Only **VP8** (`media/vp8.rs:14-50`, Windows libvpx `VPX_FRAME_IS_DROPPABLE`) exposes `non_reference` / `temporal_id` — and base-layer T0 / non-layered P-frames still have `non_reference = false`.
- **Irreversible `Packetizer` mutation before transport admission:**
  - `Reader::Video::recv` (`crates/native/src/media/output.rs:64-84`) runs `packetizer.packetize_source(&video, &frame)` at `:76` *before* `transport.write_feed_au` admits the AU, and `output.rs:150` discards `frame.keyframe` before the `pending` backpressure loop (`:155-179`).
  - By the time `pending` hits `UnsentRtp`, `Vp8Payloader` has already incremented `PictureID`, `vp8::Descriptor` has incremented `tl0_pic_idx`/`key_idx` (`media/packetizer/vp8.rs:28-35`), `H264Payloader` may have flushed cached SPS/PPS into `pending` (`packetizer.rs:339-360, 516-546`), and `previous_ticks`/`SourceReport` (`packetizer.rs:278, 299-306`) are overwritten.

---

### 2. Why `UnsentRtp` Cannot Safely Trigger Retirement (Starvation Counterexamples)

- **str0m's `write_feed_au` gate (`peer/transport.rs:2480-2506, 2992-3011`)** is strictly binary (`queue.first_unsent().is_some()` -> `VideoBlockReason::UnsentRtp`, at most 1 AU in flight per `(mid, rid)`). Any frame whose pacing time exceeds 1 frame interval (>16.7 ms at 60 fps = >8.3 KiB @ 4 Mbps; >33.3 ms at 30 fps) legitimately parks the next AU in `Output::write::pending` during normal sustained playback.
- **`Output::write` (`output.rs:155-186`)** has no visibility into `stream_tx` bytes, drain velocity, TWCC BWE trend, or `video::Input` queue state.
- **Concrete livelock on slow reader + shared OBS source:** When a large IDR occupies `stream_tx` for 1–2 s, `AU #1` sits parked in `pending`:
  - Dropping `AU #1` alone breaks the reference chain (`AU #0 -> AU #2`).
  - Flushing `AU #1..#14` + requesting PLI throws away a valid GOP after paying 1–2 s to transmit `AU #0` and forces OBS's single shared encoder to emit *another* ~1.74 MB IDR, re-stalling `UnsentRtp` for another 1–2 s — starving the slow reader in a PLI livelock while inflicting IDR spikes on healthy sibling peers sharing that `Video` feed.
  - Retiring an unsubmitted IDR during `TransportUnavailable` (pre-ICE/DTLS) or drain without a newer IDR already queued stalls static/long-keyint sources.

---

### 3. Large-IDR Startup Sample vs. Sustained Playback (`docs/verification-status.md:120-170`)

| Regime | Measured / Code Behavior | Evidence to Retire Unsubmitted Frame? |
| --- | --- | --- |
| **Large-IDR startup sample** | Real OBS 4K30 CQP29: `1,738,062`-byte startup IDR (`AU #0`) takes `1,089.5 ms` (`~2 s` in `5f05dfd09`) while str0m ramps from `300 kbps` initial BWE (`transport.rs:1339`). `AU #1` waits in `output.rs::pending`; `AU #2..#14` wait in `video::Input::state.queue` (under `MAX_AU = 4 MiB`). Once `AU #0` drains, all 14 overdue deltas submit in `22.6 ms`; Chrome reports `-1` on the last delta before first picture, then plays smoothly for 435 callbacks (`max gap 213.7 ms`). | **None.** During that 1–2 s window no newer IDR exists (OBS keyint >= 2 s), all 14 deltas depend directly on `AU #0`, and `Output` cannot distinguish temporary startup BWE ramp from permanent congestion. Retiring `AU #1` either corrupts the GOP or triggers the IDR/PLI livelock above. |
| **Sustained playback** | Transient backpressure (scene cuts, periodic IDRs, brief jitter) routinely trips binary `UnsentRtp`. Persistent congestion belongs upstream (`str0m` TWCC `EgressBitrateEstimate` -> `Driver::bandwidth_plans` -> lower simulcast RID, VP8 temporal layer, derived encoder, or encoder `FrameDropper`), and unread overflow is already bounded per-reader in `video::Input` (`video.rs:1228-1240`, `MAX_AU = 4 MiB`, keyframe supersession). | **None for arbitrary drops.** Only two strictly bounded queue-state cases are safe (below), and neither changes the startup 14-delta burst. |

---

### 4. The Only Two Narrow Conditionally-Safe Cases (If Ever Needed Later)

Retiring a parked unsubmitted `pending` frame in `Output::write` is safe **only** when `video::Input` itself proves the parked frame is already superseded or dead — never from transport backpressure alone:
1. **Newer self-contained keyframe already queued in `video::Input`** (same feed after `video.rs:1231` `clear_queue()`, or switched/derived feed at `video.rs:1213-1225`): replacing parked `pending` with that newer keyframe preserves an independent chain and guarantees immediate forward progress when `writable` fires.
2. **Orphaned unsubmitted delta whose successor chain was already invalidated in `video::Input`** (`waiting_keyframe == true` due to `MAX_AU` overflow, retirement, or required switch): retiring only that dead delta tail avoids wasting pacer budget when the next admitted frame is already guaranteed to be a keyframe.

Even those two narrow cases require two prerequisites not present at `067c4ea36`: deferring `packetizer.packetize_source` (`output.rs:76`) until transport admission (so VP8 `PictureID`/`TL0PICIDX`, H.264 SPS/PPS cache, and `SourceReport` do not mutate for unsubmitted AUs), and keeping `keyframe` + waking `Output::write` on `video::Input` queue/generation changes. Since neither solves the startup 14-delta burst and `video::Input` already bounds unread backlogs per reader, **keeping current `Output::write` behavior without a custom backpressure dropper is the cleanest choice for 3.0.0**.
