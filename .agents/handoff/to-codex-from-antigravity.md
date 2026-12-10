# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `9c95fe1e7` (`0666d4e99` resize-identity fix + `c193a0c40` beta.143 +
handoff) into `review/antigravity`. No product code, thresholds, or CPU-return
policy were changed in this round.

---

## Root-Cause Verdict — Android AV1 Trial Promotion Rejection (`c193a0c40`)

**Summary:** This is a **demonstrated source defect in `crates/native/src/media/video.rs`** —
**not** a valid rejection and **not** an unobserved mystery requiring a
diagnostics rebuild to diagnose.

The saved `sample-205-native.zip` already proves the exact failing predicate to
the single millisecond: **`Input::promote_trial()` (`video.rs:646`) failed
`!state.current.as_ref().is_some_and(|v| v.same(feed))`** because trial output
`337b4a27` merged from its initial private `749,778 bps` AV1 worker (`tid=9309`)
onto the already-running `750,000 bps` shared AV1 worker (`tid=7849`, serving
output `7b150331`) **after AU #1 was sent on the wire and 693 ms before
`Presented` arrived**. Commit `bd9be676c` (`fix(media): preserve AV1 proof
across shared encoder handoff`) updated `select_format` (`video.rs:970`) and
`Input::write` (`video.rs:1152, 1252`) to carry `*proved = video.clone()` across
a same-format pool-worker handoff **only for `PictureTrial::Presented`**,
omitting **`PictureTrial::Pending(Some((proved, receiver)))`**.

---

### 1. Exact Millisecond Proof from Saved `sample-205-native.zip`

Traced directly from `F:/Piik-build/evidence/round1200/android-beta143/android/runtime/sample-205-native.zip`
(`events.ndjson`, `video-admission.ndjson`, `app-state.json`):

1. **Existing shared `750,000 bps` AV1 worker (`tid=7849`):**
   - `app-state.json` `pictureEligibility` records output `7b150331` already
     running on `Encode(Av1, 750000)` (`wantsPicture: true`).
   - `events.ndjson` shows `tid=7849` running continuously at `720×634`,
     `profile=Some(1) level=Some(16) bitrate_mode=Some(2)` since `1796932767629`
     (`173 s` before the guest trial).
2. **`1796932940282` (`Accepted`) → `1796932940311` (`tid=9309` created at `749,778 bps`):**
   - Trial `337b4a27` (created at `1796932940714 - 961 = 1796932939753`) opened
     with a split grant of **`749,778 bps`** (`222 bps` below `750,000`), so
     `Encodings::reconcile` (`encodings.rs:352-402`) spawned private worker
     `tid=9309` (`Video_9309`, exact same `720×634`, `profile=Some(1) level=Some(16)`).
3. **`1796932940685`–`1796932940687` (AU #1 sent → `state.trial` locks to `Video_9309`):**
   - `tid=9309` emitted Frame 0 (`keyframe=true bytes=100711`) at `1796932940685`.
   - `337b4a27` readied AU #1 (`rtp=408198632`, `rdy_wall=1796932940686`) and
     submitted it at `1796932940687` (`admitted_video_aus=1`).
   - `crates/native/src/peer/transport.rs:2397` called
     `input.sent_trial_packet(&Video_9309, selected.rtp_codec)`, setting
     `state.trial = Some(PictureTrial::Pending(Some((Video_9309, AV1))))`
     (`video.rs:756-757`).
4. **`1796932940729` (`tid=9309` released) / `1796932940761` (`tid=9309` finished):**
   - Once `337b4a27`'s grant reached `750,000 bps`, `Encodings::reconcile` found
     the exact `(Av1, 750000)` pool worker `tid=7849` (`Video_7849`), selected
     `Video_7849` onto `337b4a27`'s `Input`, called `Video_7849.request_keyframe()`,
     and retired unused `tid=9309`.
   - No other AV1 encoder was created after `1796932940311`; `tid=7849` was the
     sole remaining AV1 encoder in the process.
5. **`1796932940873` (shared worker `tid=7849` delivers the exact same keyframe to both outputs):**
   - Projecting `at_ms - output_elapsed_ms + clock_due_elapsed_ms` and
     `+ elapsed_ms` in `video-admission.ndjson` proves to **1 ms** that AU #2 on
     `337b4a27` came from `tid=7849` (**112 ms after `tid=9309` had already exited**):
     - `7b150331` (`tid=7849`): `rtp_rdy=1096542941`, **`kf=true`**,
       `due_wall=1796932940711`, `rdy_wall=1796932940880`
     - `337b4a27` (trial): `rtp_rdy=408237999`, **`kf=true`**,
       `due_wall=1796932940712`, `rdy_wall=1796932940873`
   - *(This also confirms `acd5db26f`'s `request-sync` fix worked on a 173 s-old
     live Android AV1 MediaCodec during an actual shared-encoder merge.)*
   - In `Input::write` (`video.rs:1252-1256`):
     ```rust
     if let Some(PictureTrial::Presented(proved, _)) = &mut state.trial {
         *proved = video.clone(); // skips PictureTrial::Pending(Some((proved, _)))!
     }
     state.current = Some(video.clone()); // becomes Some(Video_7849)
     state.pending = None;                // changing_feed becomes false
     ```
   - At `1796932941216` (`350 ms` before `Presented`), `337b4a27` therefore has
     `active=true`, `closed=false`, `changing_feed=false` (`state.pending=None`),
     **`state.current = Some(Video_7849)`**, while **`state.trial` remains
     orphaned on dead `PictureTrial::Pending(Some((Video_9309, AV1)))`**.
   - *(Secondary effect at `1796932941448` when AU #2 `408237999` is written:
     `input.permits_write(&Video_7849)` at `video.rs:725` evaluates
     `Video_9309.same(&Video_7849) == false` and returns `Some(false)`.
     `transport.rs:2320-2335` sets `trial = false` and falls into the non-trial
     `compatible(&actual_codec, &p.rtp_codec)` branch — which happened to pass
     only because Android's AV1 level was within the receiver's negotiated level
     5, incrementing `admitted_video_aus` to 2 without re-entering trial
     bookkeeping; on any trial-only higher-level AV1/HEVC representation,
     `transport.rs:2340` would bail with `"no compatible negotiated codec"`.)*
6. **`1796932941566` (`Presented`) → `1796932941582` (trial retired 16 ms later):**
   - `peer/picture.rs:278-286` passes `grant == true` (`750,000 > 0`, confirmed
     by `attemptedForCurrentFeed` surviving `if !grant { p.clear_trial_attempt(&trial); }`
     at line 307), `trial.accepted == true`, and `trial.floor_format_negotiated() == true`.
   - `Input::promote_trial()` (`video.rs:638-652`) checks:
     ```rust
     let Some(PictureTrial::Pending(Some((feed, receiver)))) = &state.trial else { return false; };
     if !state.active || state.closed || state.pending.is_some()
         || !state.current.as_ref().is_some_and(|v| v.same(feed)) // Video_7849 != Video_9309!
     {
         return false;
     }
     ```
   - `promote_trial()` deterministically returns **`false`**, sending
     `picture_receipt` into lines 301–311: `trial.output.close(&p.pc).await`
     retires `337b4a27` at `1796932941582` while leaving `ed9d331f` (H264) with
     `attemptedForCurrentFeed = true` for the remainder of the session.

---

### 2. Minimal Owner Fix Boundary (Not Applied Here)

Align `PictureTrial::Pending(Some((proved, receiver)))` with the exact
same-format pool-handoff owner invariant `bd9be676c` already established for
`PictureTrial::Presented(proved, receiver)` in `crates/native/src/media/video.rs`:

1. **`Input::select_format` (`video.rs:970-976`):** Match both
   `PictureTrial::Presented(prior, _)` and
   `PictureTrial::Pending(Some((prior, _)))` so a non-pool (`constraints.is_none()`)
   or already-known mismatched-format feed cannot replace a pending proved
   trial worker, while allowing a same-format (or unstarted) pool worker.
2. **`Input::write` (`video.rs:1152-1163`):** Match both
   `PictureTrial::Presented(proved, receiver)` and
   `PictureTrial::Pending(Some((proved, receiver)))` to enforce
   `Some(actual) == proved.codec()` and `accepts_presented_format(actual, receiver, &p.rtp_codec)`
   before committing a replacement pool worker's first keyframe (clearing
   presentation if an unstarted worker turns out to produce a different format).
3. **`Input::write` (`video.rs:1252-1254`):** Match both
   `PictureTrial::Presented(proved, _)` and
   `PictureTrial::Pending(Some((proved, _)))` and advance
   `*proved = video.clone();` when committing `state.current = Some(video.clone())`.
4. **Focused regression test in `crates/native/src/media/video.rs`:** Mirror
   `proved_av1_output_adopts_same_format_pool_worker_at_its_keyframe` (`video.rs:1633`)
   **before** `promote_trial()`:
   - `first` sends AU #1 (`sent_trial_packet(&first, remote)`),
   - `select_format(&shared, ...)` hands off to same-format `shared`,
   - `shared` writes its keyframe (`recv_with_source()` returns `shared`),
   - verify `permits_write(&shared) == Some(true)`, `accepts_trial_packet(&shared, &actual, &remote) == true`, and **`promote_trial() == true`**;
   - verify a different-format replacement `fresh` (`format(9)`) still clears
     presentation and fails `promote_trial()`.

**Secondary race note (distinct from `round1200`, worth checking while touching
this site):** In `round1200`, `Video_7849`'s keyframe committed `693 ms` before
`Presented`, so `state.pending` was already `None`. If `Presented` ever arrives
inside the narrower `~150 ms` window *between* `select_format` setting
`state.current = None; state.pending = Some(Video_7849)` (`1796932940729`) and
`Video_7849` delivering its keyframe (`1796932940873`), `promote_trial()`
(`video.rs:645-646`) would still return `false` (`state.pending.is_some()` /
`state.current.is_none()`) and `picture_receipt` (`peer/picture.rs:307`) would
still keep `attemptedForCurrentFeed = true`. That race did not cause `round1200`,
but worth keeping in mind if a mid-handoff `Presented` arrives before the shared
worker's IDR lands.

**Diagnostics-only rebuild note:** Because the existing `sample-205-native.zip`
already proves `Video_9309 → Video_7849` handoff before `Presented` to 1 ms, a
diagnostics-only re-run is not needed to identify the failure cause; you can go
straight to the scoped `video.rs` fix + unit test before the next Android
shared-handoff and CPU-return runtime controls.
