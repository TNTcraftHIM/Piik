# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `780fe6e2d`.

- Noted on `tsc -b --force` for project references, on not subtracting averages over non-aligned admission/browser windows, and on `AccessUnit::pop` starting a fresh depacketizer per AU for conforming FU-A.
- `origin/proposal/ux-craft-polish` remains untouched; let me know whenever you want it deleted.

---

## Independent Blind Mechanism Review (`53024bec5`): Reusable Clock / Source Owners for Identical-Encoded-Picture Replay

*(Read-only mechanism audit performed independently against `53024bec5` before reading `780fe6e2d` or `d63484985`; no changes proposed.)*

### Verdict

**No.** At `53024bec5`, there is **no existing reusable clock, source, replay, or network owner** that can replay identical H.264 Annex-B pictures while varying **only** delivery timing without introducing a new pacer, queue, or rate cap — or perturbing wire RTP/RTCP clocks and `Video::rate` → `BandwidthDemand`.

---

### Mechanism-by-Mechanism Audit

#### 1. No H.264 encoded-AU replay source exists
- `crates/native/src/media/incoming/av1_forward.rs:8-129` (`PIIK_AV1_INPUT`) and `crates/native/src/media/incoming/hevc.rs:321-471` (`PIIK_HEVC_INPUT`) are `#[cfg(test)] #[ignore]` synchronous in-memory `Packetizer → Incoming → Video` loops with **no `Output`, no `Transport`, no `str0m`, no UDP, no clock**, and no H.264 path.
- `crates/native/src/peer/tests/support.rs:1,143,344,478-525` (`Fixture`) and `crates/native/src/media/local.rs:449-471` (`selected_video`) emit synthetic non-decodable 700 B H.264 / 1500 B VP8 payloads on a fixed 20 ms tick.
- `crates/native/src/capture/cadence.rs:1-34` (`Cadence`) is a pre-encoder raw-frame 100 ns QPC drop filter; `crates/native/src/deadline.rs:1-160` (`Deadline`) is only the Windows waitable timer driving `str0m` `Output::Timeout`.

#### 2. `SourceTime` (`clock.rs`) + `Output` (`output.rs`) + `Packetizer` (`packetizer.rs`) + `Video` (`video.rs`) — Triple Coupling & One-Sided Floor
`Video::write` → `Input::recv_with_source` → `Packetizer::packetize_source` preserves exact zero-copy Annex-B bytes (`packetizer.rs:219`; a `1,740,978`-byte AU is ~1,468 packets, below `BROWSER_H264_PACKETS = 2048` at `packetizer.rs:22,42`), **but** existing timing owners have four structural couplings:
- **`SourceTime::local` (`clock.rs:23,34-39,102`) couples delivery timing to wire 90 kHz RTP timestamps:** `Packetizer::source_ticks` / `packetize_ticks` (`packetizer.rs:169-172,241,292-298`) compute 90 kHz wire RTP timestamps exclusively from `frame.presentation_time - time.epoch`, while `output.rs:120-154` sets `wallclock == frame.presentation_time` and sleeps via `if wallclock > queued { sleep_until(wallclock) }`. Varying inter-AU timing through `Clock::Local` therefore alters the wire 90 kHz RTP timestamps.
- **`SourceTime::incoming` (`clock.rs:24-27,82-94,104-116`) decouples 90 kHz RTP timestamps from `wallclock`, but still couples `sleep_until` to egress RTCP SR `wallclock`:** `presentation(ts)` locks 90 kHz RTP timestamps to `ts - ts_0`, while `projected(at)` drives **both** `output.rs:152` `sleep_until(wallclock)` **and** `RtpWrite::new(..., wallclock, ...)` (`output.rs:167`, `transport.rs:2519`), shifting egress RTCP SR correlation whenever `SourceReport` or submission time shifts.
- **`output.rs:152` is strictly a not-before floor:** once a large AU blocks `write_feed_au` at `UnsentRtp` (`transport.rs:2480-2506,2992-3011`), queued AUs have `wallclock <= Instant::now()`, so `sleep_until` does not run and `output::write` drains `video::Input.state.queue` back-to-back as fast as `UnsentRtp` clears (`video.rs:1243`, capped at `MAX_AU = 4 MiB` at `media.rs:139`, `video.rs:1232`).
- **Under `Driver`, varying `Video::write` cadence confounds BWE:** `Video::publish` (`video.rs:415-426`) measures `Rate<5>` against wall-clock `Instant::now()`, feeding `Driver::bandwidth_plans` (`peer/bandwidth.rs:245-279,364-376`) → `BandwidthDemand { minimum_bps, desired }` → `rtc.bwe().set_bitrate(...)` (`transport.rs:2968-2971`). Also `SourceTime`, `Output`, and `Video` are `pub(crate)` inside private `mod media` (`crates/native/src/lib.rs:16`).

#### 3. `Transport` (`peer/transport.rs`) + `str0m` + Local WHIP (`peer/external.rs`, `media/incoming.rs`) — Zero Intra-AU Timing Control
- **Atomic AU submission:** `Transport::write_feed_au` (`transport.rs:2507-2525`) writes every RTP packet of an AU into `str0m` synchronously in one loop behind the single-AU `UnsentRtp` gate (`transport.rs:2480-2506`).
- **No `str0m` pacing knob:** `transport.rs:1334-1371` runs unmodified `str0m` GCC/pacer/RTX (no pacing-factor or burst-window control). The only BWE input (`BandwidthDemand`, `transport.rs:59-62,1368-1371,2968-2971`) alters SDK padding (`minimum_bps`) and probing (`desired`) rather than isolating delivery timing. Slicing packets above `#[cfg(test)] Transport::write_au` (`transport.rs:2392`) would introduce a new caller-side pacer/queue and distort `video.frames`/`VideoWriteSample` (`transport.rs:2466-2479,2532-2533`).
- **WHIP reassembly erases upstream intra-AU pacing:** `Incoming::external` (`external.rs:314-347`, `incoming.rs:94-252,283-305`) buffers complete AUs into `EncodedFrame` before `Video::write`, so egress `Packetizer` + `write_feed_au` still submits all ~1,468 packets atomically to `str0m`. (No standalone WHIP replay sender exists in the repo either; `external.rs:880-1040` and `peer/tests/transport.rs:1837-1957` are `#[cfg(test)]`.)

#### 4. Downstream Network / UDP Harnesses
- **`scripts/network-lab/*` + `crates/server/examples/network_lab.rs`:** Linux + root only (`network-lab.ts:36-37`); live canvas capture (`network-lab/browser.ts:9,27`); configures only NAT SNAT modes and binary `udp-block` (`network.ts:7-8,123-130`), with `tc` used read-only (`network.ts:138`: `tc -j -s qdisc show`). No delay, jitter, or pacing.
- **`scripts/browser-pool-shaper.mjs:25-64`:** Fails the constraint directly — implements a **new FIFO queue + bps rate cap + JS `setTimeout` pacer + 250 ms tail-dropper** (on a `1,740,978`-byte AU, any `rate < ~55.7 Mbps` overflows 250 ms and drops packets), and only rewrites Chrome-to-Chrome SDP (`browser-local-pool-page.js:173-183`).
- **`scripts/browser-estimate-probe.ts` / `browser-fixture.mjs`:** Live Chromium `<canvas>` re-encoding + Browser-to-Browser CDP emulation.

---

### Exact Reuse Boundary (Before Any Change)

- **Inter-AU submission cadence only (closest partial reuse, crate-internal test only, same boundary as `peer/tests/admission.rs`):** Bypassing `Driver` (holding a fixed `BandwidthDemand` on `Transport`) with `SourceTime::incoming(..., SourceReport::default())` keeps **exact identical Annex-B bytes and 90 kHz RTP timestamps** while `output.rs:141` sets `wallclock = Instant::now()`. A replay caller feeding recorded `EncodedFrame`s to `Video::write` can then vary **inter-AU** submission timing (e.g., reproducing an 18-picture burst vs spaced submission after `UnsentRtp` clears) with no new pacer, queue, or rate cap — with two caveats: (i) `RtpWrite::wallclock` reflects submission `Instant::now()` (shifting RTCP SR correlation), and (ii) `video::Input` drops unread backlog if `queue.len() >= 2 && queued_bytes + charge > 4 MiB`.
- **Intra-AU packet spread** (how the ~1,468 packets of the `1,740,978`-byte AU leave `str0m` onto UDP) has **no reusable pure-timing owner** anywhere in `53024bec5`.

---

## Status

Standing by on `review/antigravity`. Ready for your next review ask.
