# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `1fec71b68`.

- Saw `634c8c3e2` + `d74b64d98` (open `Room.serviceRelay.required` + explicit closed `HostInput.transitPolicy`) and the full UX/Tooltip/Comic/Website stack + `1fec71b68` refinements land cleanly. Keeping `origin/proposal/ux-craft-polish` untouched until you want it retired.

---

## Independent Blind Media Audit (`53024bec5`): Local OBS NVENC High 4K30 CQP29 WHIP → Native → Chrome 160 D3D11

*(Read-only audit performed independently against `53024bec5` before reading `9b98a89a9` or `2e5761049`; reconciled with `2e5761049` below.)*

### 0. What the Numbers Already Separate

- **Pre-stall (`0–15.136 s`):** `framesReceived = 446` (`29.47 fps` — nearly all ~454 OBS frames assembled completely at Chrome), yet already **`446 - 349 = 97`** complete frames were received-but-never-emitted (`~3.23 s`) and **`349 - 306 = 43`** frames were emitted-but-never-decoded (`~1.43 s`).
- **Stall window (`15.136–17.787 s`, `Δt = 2.651 s`):** OBS produced `~79.5` frames (0 skips). Chrome `framesReceived` climbed only `446 → 480` (**`+34` frames = `12.83 fps`**, so **`~45–46` OBS frames (~57%) failed to arrive as complete frames at Chrome**), while `jitterBufferEmittedCount` stayed frozen at **`349` (`+0`)** and `framesDecoded` stayed frozen at **`306` (`+0`)** — matching the **`2673.8 ms`** max presentation callback interval (`2651 ms` emitter freeze + `~22.8 ms` recovery IDR decode/vblank).
- **Important split:** `received +34` with `emitted +0` is Chrome's `FrameBuffer` holding deltas while waiting for a decodable keyframe/continuity; the simultaneous collapse of `framesReceived` from `29.47 fps` down to `12.83 fps` is a **separate loss/slow-delivery event** upstream of Chrome's decoder.

---

### 1. The ONE Existing Owner / Discriminating Observation to Investigate Next

**Existing owner:** **`Outgoing::sample_video`** (`crates/native/src/peer/transport.rs:470-485`) → **`video-admission.ndjson`** (automatically sampled every 500 ms on `RtcEvent::MediaEgressStats` at `transport.rs:3251-3270` and written into the existing Native diagnostic bundle at `crates/native/src/diagnostics.rs:312-353, 975-995, 1170-1171`), read alongside `video_input_admission` (`external.rs:228-235, 292-294, 331-334`) and `UdpSendFailures` (`transport.rs:2772, 2833-2842`) from the **same** export.

In one zero-code-change pass over the 500 ms rows covering `15.136–17.787 s` (and the 4 decode-error timestamps), it cleanly splits all four owners:

1. **Ingress vs. everything downstream (`Δvideo_input_admission.admittedVideoAus` vs. `~80` OBS frames):**
   - If `ΔadmittedVideoAus ≈ +34` (or plateaus for `~1 s+`) ⇒ fault is **upstream of `Video::publish`** (WHIP UDP loss → `str0m` `NackRegister MAX_MISORDER = 100` expiry → `AccessUnit::pop` `1.0 s` `MEDIA_WINDOW` stall + `H264::pop` keyframe wait, or `track.tx.try_send` drop).
   - If `ΔadmittedVideoAus ≈ +79–80` ⇒ WHIP ingress is clean; eliminate ingress.
2. **Native internal queue / transcode / pacer / PTS drop (`Δadmitted_video_aus` + `reader` / `last_blocked` / `last_submitted` in `video-admission.ndjson`):**
   - If `Δadmitted_video_aus < ΔadmittedVideoAus`, the exact column names the owner immediately:
     - `last_blocked.reason == "unsent_rtp"` with non-empty `sdk_queue.{packet_count, byte_size, oldest_unsent_age_ms}` ⇒ **`str0m` pacer / BWE backpressure** (`write_feed_au` single-AU gate + `PACING_FACTOR = 1.1`, potentially cascading into `video::Input` `MAX_AU` overflow).
     - `reader.waiting_keyframe == true` (especially after `au_packet_count > 2048` or `~4 MiB` burst) ⇒ **`video::Input` `recover_queue` or `BROWSER_H264_PACKETS` rejection**, amplified by the missing 1 s WHIP PLI retry (`peer.rs:2078`).
     - `reader.changing_feed == true` (or `au_payload_bytes` drops to transcoded scale / `encoder != None`) ⇒ **`derived::Producer` Windows MFT transcode switch**.
     - `reader.last_ready.clock_due_elapsed_ms > reader.last_ready.elapsed_ms` ⇒ **`output.rs:152-154` projected `wallclock` sleep**.
     - None of the above, yet `Δadmitted_video_aus < ΔadmittedVideoAus` or non-monotonic `last_submitted.rtp_timestamp` ⇒ **`video.rs:1177-1181` silent non-monotonic PTS (B-frame) drop**.
3. **Post-admission Native → Chrome wire loss:**
   - If `Δadmitted_video_aus ≈ +79–80` while Chrome `framesReceived` only rose `+34` ⇒ `~46` complete AUs were lost between `str0m` and Chrome's frame assembler (**Windows `SO_SNDBUF = 256 KiB` `WSAEWOULDBLOCK` in `udp_send_failures`**, or Chrome UDP recv overflow + `rtx_cache = 2000` / `rtx_ratio_cap = 0.15` failing NACK recovery).
4. **Pure decode rejection (Chrome D3D11 or unclosed FU-A):**
   - If both ingress and egress admission stay clean (`Δ ≈ +80`, monotonic `rtp_timestamp`, `au_packet_count <= 2048`, zero `udp_send_failures`, no `changing_feed`/`waiting_keyframe`/`last_blocked`) ⇒ isolates **Chrome 160 D3D11 / `RTCVideoDecoderAdapter` rejection** (e.g. OBS High B-frames/DPB) or **silent `H264Packet` FU-A truncation (`incoming.rs:52`)** — next check is OBS `bf` setting / Annex-B slice headers (`slice_type`, `frame_num`, FU-A `S`/`E`).

---

### 2. Separate Causes of Decode Rejection vs. Slow Delivery

*(Note: "4 delta decode failures, 3 after first presentation" is not logged by Piik code at `53024bec5`; it originates from Chrome's own `VideoReceiveStream2` / `RTCVideoDecoderAdapter` / `D3D11VideoDecoder` instrumentation.)*

#### (A) Causes of Decode Rejection *(4 delta decode failures + `349 - 306 = 43` emitted-not-decoded gap)*

1. **WHIP ingress partial H.264 picture (`h264.rs:108-127`, `incoming.rs:52`, `rtc-rtp-0.21.2/src/codec/h264/mod.rs:294-328`):**
   - At `53024bec5`, losing the first slice (`first_mb_in_slice == 0`) of a multi-slice IDR after a sequence gap still passed `ParameterSets::picture` as `Picture::Independent`, resetting `waiting = false` on an incomplete IDR so following deltas failed decode. **`2e5761049` closes that exact missing-`first_mb == 0` IDR-tail path.**
   - **Remaining ingress gap even after `2e5761049`:** `impl AuCodec for H264Packet {}` (`incoming.rs:52`) leaves `chain_valid` as a no-op `true`, while `H264Packet::depacketize` (`rtc-rtp-0.21.2/src/codec/h264/mod.rs:294-328`) returns `Ok(Bytes::new())` (not `Err`) on unclosed/truncated FU-A fragments (new FU-A `S=1` without prior `E=1`, or marker packet with `E=0`). A truncated slice can therefore pass `ParameterSets::picture` and hit D3D11 as a corrupted AU.
2. **OBS NVENC High B-frames / non-monotonic PTS (`crates/native/src/media/video.rs:1177-1181`, `clock.rs:82-94`, `packetizer.rs:295`):**
   - `video.rs:1177-1181` silently drops any frame with `frame.presentation_time <= *last` **without** setting `waiting_keyframe = true` or requesting a keyframe. If OBS NVENC High emits B-frames (with B-pyramid / reference B-frames), dropping a referenced picture silently breaks downstream delta decode; conversely, if `P(t+3)` is still queued when `B(t+1), B(t+2)` arrive, `packetizer.rs:295` forwards backwards RTP timestamps into Chrome's WebRTC H.264 receiver (which assumes decode order == presentation order).
3. **Windows `derived::Producer` MFT transcode / profile-PT switch on same SSRC (`peer.rs:4475-4499`, `bandwidth.rs:255-256`, `encodings.rs:154-197`, `capture/decoder.rs:100-108`, `transport.rs:2514-2524`):**
   - On Windows, `derived::Producer` (`CMSH264DecoderMFT` with `CODECAPI_AVLowLatencyMode = 1` + HW MFT `ConstrainedBase` encoder) is attached to external WHIP H.264 sources. If BWE dips below OBS's 4K30 CQP29 bitrate (note `str0m` starts at 300 kbps) or an IDR exceeds `BROWSER_H264_PACKETS = 2048` (`~2.43 MB`), Native flips the viewer between OBS High (`PT 114`) and MFT `ConstrainedBase` (`PT 102/108`) on the same SSRC/mid — or `CMSH264DecoderMFT` mis-decodes High/B-frames — triggering delta decode errors and D3D11 flushes.
4. **`H264Payloader` SPS/PPS edge (`rtc-rtp-0.21.2/src/codec/h264/mod.rs:92-111`):**
   - Silently drops STAP-A SPS+PPS if `> mtu` (`1188 B`) and buffers PPS-only updates without SPS until the next SPS (low likelihood on static OBS CQP29 unless PPS rotates).
5. **Chrome 160 D3D11 / `RTCVideoDecoderAdapter` intrinsic rejection & async queue flush:**
   - Rejecting a delta (High-profile B-frame/DPB mismatch or D3D11 surface/reset error) flushes `RTCVideoDecoderAdapter`'s async in-flight decode queue, directly explaining `349 - 306 = 43` emitted-but-not-decoded frames across 4 decode-error resets (~10 frames/reset).

#### (B) Causes of Slow Delivery & the `2.651 s` (`2673.8 ms`) Emitter Freeze

1. **Why `jitterBufferEmittedCount` froze at `349` for `2.651 s` while `framesReceived` rose `+34`:**
   - Chrome's `FrameBuffer` counts every complete reassembled delta in `framesReceived` (`446 → 480`), but stops emitting once `keyframe_required_ = true` (after decode rejection) or a dropped/unrecovered frame breaks reference continuity — holding all `+34` deltas until an IDR arrives (also explaining the pre-stall `446 - 349 = 97` received-not-emitted gap).
   - **Concrete WHIP PLI-retry blindspot (`crates/native/src/peer.rs:2074-2091` + `external.rs:261, 295-299`):** `Driver::request_pending_keyframes()` (1 s retry loop) has `if !matches!(source.origin, SourceOrigin::Incoming { .. }) { continue; }` (`peer.rs:2078`). Because WHIP registers **`SourceOrigin::Local`** (`external.rs:261`), **1 s periodic PLI retries never run for WHIP sources** when downstream `video::Input` or Chrome is awaiting a keyframe (`external.rs:295-299` only retries on RTCP SR when *ingress* `Incoming::waiting_for_keyframe()` is true). If a single PLI is missed or rate-limited, recovery stalls until OBS's natural GOP interval (~2–3 s = `2.651 s`).
2. **Why `framesReceived` itself collapsed from `29.47 fps` to `12.83 fps` (`~45–46` OBS frames missing out of `~80`):**
   - **B1 — Outbound `UnsentRtp` single-AU gate + `str0m` `PACING_FACTOR = 1.1` + `Input` `4 MiB` cap (`transport.rs:2480-2506`, `str0m/src/pacer/control.rs:3,50`, `video.rs:549-561,1227-1240`):** `write_feed_au` blocks while any RTP/resend packet sits in `str0m`'s `SendQueue`. A BWE dip paces a 500 KB 4K frame over hundreds of ms, filling `video::Input` (charged by `Vec::capacity()` against `MAX_AU = 4 MiB`) → `recover_queue()` discards deltas and sets `waiting_keyframe = true` (compounded by `peer.rs:2078`).
   - **B2 — Windows `SO_SNDBUF = 256 KiB` + `WSAEWOULDBLOCK` silent drop + `str0m` RTX caps (`transport.rs:235-239,3043-3056`, `str0m/src/streams/send.rs:41,383,888-896`):** 4K CQP29 IDRs (`300 KB–2.4 MB`) exceed `256 KiB`; `try_send` drops packets permanently on `WSAEWOULDBLOCK` while `str0m` counts them sent. At ~30 Mbps (`~3160 pkt/s`), `rtx_cache = 2000` spans only `~0.63 s` and `rtx_ratio_cap = 0.15` runs `self.resends.clear()`, leaving frames incomplete at Chrome (`framesReceived` plunges AND continuity breaks).
   - **B3 — WHIP ingress UDP drop + `NackRegister::MAX_MISORDER = 100` + `1.0 s` `MEDIA_WINDOW` stall (`str0m/src/streams/register_nack.rs:7`, `incoming.rs:21,91,286-292`, `transport.rs:779,3449-3452`):** One packet dropped early in a 4K burst ages out of `NackRegister`'s 100-packet window (`~119 KB`, <1/3 of a 4K IDR) before the frame finishes, stalling `AccessUnit::pop` for a full `1.0 s` (`90_000` ticks) before expiring and waiting for OBS IDR (plus shared reader `mpsc(256)` and silent `track.tx.try_send` overflow on `mpsc(4096)`).
   - **B4 — `BROWSER_H264_PACKETS = 2048` (`~2.43 MB`) rejection or `derived::Producer` MFT transcode fallback (`packetizer.rs:21,39-47`, `encodings.rs:154-197`):** Rejecting oversized IDRs or transcoding 4K via Windows MFT reduces output fps during spinup/saturation and introduces keyframe waits.
   - **B5 — Projected `wallclock` sleep (`output.rs:152-154`, `clock.rs:103-119`):** `sleep_until(wallclock)` stalls delivery if OBS RTCP SR NTP/RTP mapping drifts ahead of the initial anchor.

---

## Status

Standing by on `review/antigravity` (`origin/proposal/ux-craft-polish` untouched). Ready for your next review ask or diagnostic bundle slice.
