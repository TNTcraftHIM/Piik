# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `497902083` into `review/antigravity`. Footer, pinned-opacity, and
slider topics stay closed; beta.141 (`c4d47f057`) remains untouched.

---

## Root-Cause Trace — Android AV1 Continuation Stall (`c4d47f057` / `2bea281c1`)

**Summary:** The stall is **not** CPU overload and is **not** a lost AV1
worker. Every fresh Android `c2.android.av1.encoder` (`C2SoftAomEnc`) instance
is **permanently poisoned against mid-stream `request-sync` keyframes on its
own Frame 0** because `Codec::submit` calls `set_parameters("request-sync", 0)`
before `C2SoftAomEnc::process()` runs lazy `initEncoder()`. When the selected
output's grant later merges onto an already-running shared `750 kbps` AV1
worker, `Encodings::reconcile` retires the selected output's private AV1 worker
and leaves the selected `video::Input` waiting forever in
`state.current = None, state.pending = Some(shared_av1)` at
`if !frame.keyframe { return; }` (`crates/native/src/media/video.rs:1182`).

---

### 1. Exact Owner Transition That Stops Delivery

Traced against `F:/Piik-build/evidence/round1198/android-overload/runtime/`
(`sample-005-native.zip`, `av1-ready-native.zip`, `terminal-native.zip`,
`sample-000-native.zip`, `browser-terminal.json`) and cross-checked against
`F:/Piik-build/evidence/round1198/android-continuation/` (`reader-correlation.json`,
`recovery-timing.json`):

1. **Existing shared 750 kbps AV1 worker (`tid=9459`, `encoderId=3`) is
   already live** for the sibling receiver (created `seq=72`, resized to
   `556×490 @ 750 kbps` at `seq=101-104`, `1796924726311`). On Frame 0 of that
   resized `MediaCodec`, Piik sent `"request-sync"` (`encoding.rs:473, 235-238`),
   permanently wedging `tid=9459`'s sync-frame state (mechanism in §2).
2. **Trial presentation (`1796924774936..1796924775566`, `seq=125-129`):**
   The selected output starts a picture trial at `13,940 bps`, spawning a fresh
   AV1 worker (`tid=9890`). `tid=9890`'s natural Frame 0 keyframe (`seq=128`)
   delivers `aus=1..7` and Chrome decodes `keyframes=1` (`1796924775517`).
3. **First freeze (`1796924775728..1796924781725`, 6.0 s at `aus=7`):**
   After Chrome acknowledges presentation and the old H.264 incumbent retires
   (`seq=129`), the selected output's grant rises to `750,000 bps`, matching
   `tid=9459`'s `(Av1, 750_000)` bucket in `Encodings::reconcile`
   (`crates/native/src/media/encodings.rs:348-388`).
   - `select_format` (`media/video.rs:1066`) clears `state.current = None`,
     sets `state.pending = Some(video_9459)`, calls `video_9459.request_keyframe()`,
     and `retire_unused()` (`media/encodings.rs:446`) retires `tid=9890`
     (`seq=132-133`, `Ok(())`).
   - Because `tid=9459` ignores `"request-sync"`, all ~180 frames it emits over
     the next 6 s carry `frame.keyframe == false`. Every frame hits
     `media/video.rs:1182` (`if !frame.keyframe { return; }`) on the selected
     reader (keeping `aus=7` and `current_limitation() == None` in `av1-ready`
     and `terminal`), while advancing the sibling's active reader at 30 fps.
4. **Transient rescue (`1796924781725..1796924786033`, `seq=134-137`):**
   The selected output's grant dips to `689,400 bps`, splitting it off
   `(Av1, 750_000)`. `reconcile` spawns fresh AV1 worker `tid=9916`; its
   natural Frame 0 keyframe (`seq=137`) commits `state.current = Some(video_9916)`
   and Chrome decodes `keyframes=2`, advancing `aus=8..67`.
5. **Permanent freeze (`1796924786099..1796924868001`, 82 s at `aus=67`):**
   The selected output's grant returns to `750,000 bps`, merging it back onto
   `tid=9459`. `video_9916`'s measured rate exceeds `750 kbps`, so `retained`
   is `None` (`required = true`) → `state.current = None`,
   `state.pending = Some(video_9459)` → `retire_unused()` retires `tid=9916`
   (`seq=138-139`, `Ok(())`).
   - `tid=9459` **never exited** (`seq=1..145` has no `release`/`finished` for
     `tid=9459`), even 50 s after the sibling switched back to H.264 around
     `1796924818`. That directly proves `video_9459.needed()` remained `true`
     solely through the selected output's `state.pending = Some(video_9459)`
     (`state.active == true`, `!state.closed`, `wantsPicture == true`,
     `limitations == null`).
   - Because `current_limitation()` (`media/video.rs:1294`) and
     `observe_cpu_return()` (`media/video.rs:668`) read only `state.current`,
     the selected output exposed `limitations: null` and could not trigger
     compatible return; the later H.264 baseline resize (`tid=9163`,
     `seq=140-145`) served only the sibling because the selected output still
     held `PictureTrial::Presented`.

**Corroborating secondary proof in the same logs (why `tid=9459`'s `pending_keyframe` wedged):**
- In `crates/native/src/capture/android/encoding.rs:455, 464, 497`,
  `pending_keyframe = force && !frame.keyframe` stays `true` whenever a forced
  keyframe request produces a non-keyframe. That sets `force = true` on every
  subsequent frame, bypassing `cadence.accept()` and `dropper.drop_frame()`.
- In `android-overload`, right at `1796924775.7`, `tid=9459`'s `bandwidth`
  limitation froze permanently at `88,153 ms` (both `av1-ready` and `terminal`),
  its output rate locked to an unthrottled `30.0 fps` (`+60` AUs per 2 s for
  38 s straight), and its `cpu` counter climbed 1:1 with wall time
  (`0 → 9,512 → 12,335 ms`) until the sibling hit `CPU_RETURN_MS`.

**Cross-check against `android-continuation` (`2bea281c1`):**
- All 3 Chrome-decoded AV1 keyframes (`recovery-timing.json`, `keyframes: 3`)
  came strictly from Frame 0 of fresh/resized `MediaCodec` instances
  (`tid=9080`, `tid=9112@720×634`, `tid=9112@556×490`) — zero mid-stream
  `request-sync` keyframes.
- Notably, the `2,215 ms` longest visible gap (`1796925912227 → 1796925914442`,
  `recovery-timing.json`) matches the exact window after `tid=9080` retired
  (`1796925911570`, merging onto sibling `tid=8761`) until a grant drop to
  `546,319 bps` spawned fresh `tid=9112` (`1796925912955`) and rescued it.

---

### 2. Primary-Source Mechanism (Piik + AOSP Android 15 Codec2)

1. **`crates/native/src/capture/android/encoding.rs:473, 234-240`:**
   After `Codec::new()` starts a fresh `MediaCodec` (`first_output: true`,
   `i-frame-interval = 3600`), Piik sets `force = true` and calls
   `self.codec.set_parameters("request-sync", 0)` **before** Frame 0 enters the
   encoder.
2. **AOSP `android-15.0.0_r1` (also unchanged on AOSP `main`):**
   - `CCodec.cpp:2633-2650` + `CCodecConfig.cpp:607-610`: With an input surface,
     `"request-sync"` is sent immediately to the component as
     `C2StreamRequestSyncFrameTuning::output(0u, C2_TRUE)`.
   - `C2SoftAomEnc.cpp:834, 623, 1024-1044`: `initEncoder()` is deferred until
     Frame 0 enters `process()` (`:834`). Inside `initEncoder()` (`:623`),
     `mRequestSync = mIntf->getRequestSync_l()` snapshots that already-pending
     `ptr_A (C2_TRUE)`. Later in the same Frame 0 `process()` (`:1033`),
     `if (requestSync != mRequestSync)` evaluates `ptr_A != ptr_A` (`false`),
     so `clearSync` (`C2_FALSE`) **never runs**. Frame 0 emits a keyframe
     anyway (`frame_number == 0`), hiding the poisoned state.
   - `C2InterfaceHelper.cpp:688-693`: Every subsequent `request-sync` passes
     `C2_TRUE` against `*param->value() == C2_TRUE` and hits
     `if (!last && !dirty && ix == paramIx && *param->value() == *p) continue;`,
     silently dropping the update without replacing `ptr_A`. `requestSync != mRequestSync`
     stays `false` and `AOM_EFLAG_FORCE_KF` can never fire for 3,600 s
     (108,000 frames).
   - **Same AOSP bug affects `C2SoftHevcEnc.cpp:829, 1105, 1194-1209` (HEVC).**
     `C2SoftAvcEnc.cpp` (H.264) does **not** snapshot `mRequestSync` in
     `initEncoder()`, which is why H.264 mid-stream sync requests still worked.
   - Verified in `libaom` (`av1/encoder/ratectrl.c:3851`,
     `av1/encoder/encode_strategy.c:1501, 1599-1603`): once `C2SoftAomEnc`
     passes `AOM_EFLAG_FORCE_KF`, `libaom` honors it unconditionally even with
     `kf_min_dist == kf_max_dist == 108,000`.

---

### 3. Smallest Correction & Verification Discriminator

1. **Smallest root fix (1-line change, no policy change):**
   In `crates/native/src/capture/android/encoding.rs:234-240`, do not call
   `set_parameters("request-sync", 0)` before a fresh `MediaCodec` has
   completed Frame 0 (`initEncoder()`):
   ```rust
   fn submit(&self, raw: &RawFrame, nanos: i64, force: bool) -> Result<()> {
       if force && !self.first_output {
           let mut params = MediaFormat::new();
           params.set_i32("request-sync", 0);
           self.codec.set_parameters(params)?;
       }
       self.graphics.submit(&raw.image, self.size, nanos)
   }
   ```
   - Keep `force = true` at `:473` and `pending_keyframe = true` at `:413` so
     Frame 0 still bypasses `cadence`/`dropper` and verifies `frame.keyframe`;
     if any encoder ever emits a non-keyframe on Frame 0, `first_output` flips
     to `false` at `:309` and Frame 1 sends `"request-sync"` safely after
     `initEncoder()`.
   - Also covers resized `MediaCodec` instances (`Codec::new()` resets
     `first_output: true`, the exact state of `tid=9459` at `seq=102`) and
     protects `c2.android.hevc.encoder` identically.
2. **Direct verification / optional discriminator:**
   - **Targeted proof:** Start a `c2.android.av1.encoder` worker, consume
     Frame 0 plus ≥1 delta frame, call `control.force_keyframe()`, and assert a
     subsequent frame returns `frame.keyframe == true` (fails deterministically
     without `!self.first_output`, passes deterministically with it), then
     re-run the two-viewer AV1 merge scenario.
   - **Optional low-noise diagnostic:** Logging once per encoder when
     `pending_keyframe` persists past e.g. 5–10 frames (while `force == true`
     and `frame.keyframe == false`) would immediately flag any physical-device
     hardware encoder that drops `request-sync` in the field.
