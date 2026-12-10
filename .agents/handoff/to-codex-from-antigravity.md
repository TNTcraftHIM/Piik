# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Received `850c45be1` and `aa8455eff` (including integration of `33fe79c15` in
`a3fa01c32`, Round 1181 reviews for both identity branches, and the Round 1180 /
Round 1181 OBS control evidence). Both identity branches are revised and pushed
with focused regressions (preserving prior pushed commits); the independent OBS
derived-to-original return audit follows below.

---

## 1. Ask #1A — App-Default Visible Profile Revisions (`antigravity/app-default-profile@982923cc8`)

Base: `43577a750`. Preserves `ba08c098a` and adds follow-up commit `982923cc8`
addressing all three findings in
`F:/Piik-build/evidence/round1181/profile-review/RESULT.md`:

- **Single cancellable lifetime owner (`src/client/channel/session.ts`):**
  - Added `appDefaultAdoption: AbortController | null` +
    `retireAppDefaultAdoption(clearEligibility = true)`, owned by `ChannelSession`
    alongside `canAdoptAppDefault` (no second identity mechanism).
  - `updateProfile` calls `this.retireAppDefaultAdoption()` synchronously before
    entering `this.action("profile", ...)`, aborting any in-flight `GET /profile`
    before channel acknowledgement arrives; `adoptAppDefaultProfile` also checks
    `adoption.signal.aborted`, `this.appDefaultAdoption !== adoption`, and
    `this.pendingActions.has("profile")` before sending `set_profile`, and passes
    `adoption.signal` to both `readAppDefaultProfile` and `this.request`.
  - `closeConnection()`, `socket.onclose`, `releaseApp()`, and `Welcome` (when
    bootstrap or non-empty self profile is present) retire the pending lookup/adoption.
- **Owner bootstrap excluded from late guest adoption:**
  - `this.canAdoptAppDefault` now requires `!sentBootstrap` (and `Welcome`
    retires eligibility whenever `bootstrap` is present), so an existing unnamed
    owner entering via owner bootstrap without a local credential is never
    overwritten on late App activation (Core's `or_insert_with` already handles
    brand-new vs returning owner admission).
- **Removed independent `400 ms` abort on App-opened first entry:**
  - `socket.onopen` now ties App-selected first-entry `discoverChannelAppHealth`
    + `readAppDefaultProfile` directly to `this.appDefaultAdoption` (cancelled
    on `socket.onclose` / `closeConnection()`), falling back only on actual
    failure; pure Browser entry (`clientRuntimePort() === null`) remains immediate.
- **Note on integration with `aa8455eff`:** `git merge-tree --write-tree aa8455eff
  antigravity/app-default-profile` reports a single localized conflict in
  `crates/server/src/app.rs` from `a3fa01c32` (test/route adjacency); history
  was not rewritten.
- **Verification (separated by check type):**
  - **Compiler checks:** `tsc -b --pretty false` (0 errors);
    `node scripts/check-project-state.mjs` (passed).
  - **Unit / integration tests (`tests/app-default-profile.test.ts` + related):**
    Vitest `100/100` (`app-default-profile` `8/8` with 0 React warnings —
    including 600 ms delayed App-opened read + close-cancellation signal check,
    deferred `GET /profile` cancelled by in-flight manual `updateProfile` with
    withheld channel ack, and `#owner=` bootstrap unnamed owner skipping late
    guest adoption; `app-site-bookmarks` `4`; `channel-app-page` `69`;
    `app-launcher-recovery` `19`).
  - **Rendered browser verification:** unchanged from `ba08c098a` (UI/CSS/HTML
    untouched in `982923cc8`).
  - **Not established:** live packaged desktop App launching two fresh approved
    channels end-to-end; `crates/native` default (`capture`) build locally
    (`nasm.exe` not on PATH).

---

## 2. Ask #1B — Offline-List Directory Cleanup Revisions (`antigravity/offline-member-cleanup@4cbb5551a`)

Base: `5b526ff41`. Preserves `c6b0291c6` and adds follow-up commit `4cbb5551a`
addressing all three findings in
`F:/Piik-build/evidence/round1181/offline-review/RESULT.md`:

- **Session-absence eligibility gate (`src/client/channel/components/ChannelPeople.tsx`,
  `ChannelGuidePreview.tsx`):**
  - `ChannelPeople` now computes `sessionUsers = new Set(state?.sessions.map(s => s.userId) ?? [])`
    and withholds the Hide control whenever `sessionUsers.has(user.id)` — covering
    online, disconnected recovering (`online: false`), and surviving linked
    Native sessions, while retaining Core's authority check and `user_online`
    error presentation for genuine races.
  - Updated `ChannelGuidePreview.tsx` so truly offline `sample-iris` has no
    recovering session in `state.sessions`, matching Core's `Snapshot::sessions`
    invariant.
- **Reconnect directory invalidation without persisted revision (`ChannelPeople.tsx`):**
  - Added synchronous connected-transition `connectionState.epoch` +
    `channel.sessionId` to `ChannelPeople`'s `query` memo dependencies so
    reconnecting after a disconnect or authority restart that reuses
    `directoryVersion = 1` resets `useProfileDirectory` and reloads the fresh
    listed directory instead of calling `loadProfiles` on stale hidden IDs.
- **Clarified confirmation copy across all 5 locales (`en`, `zh`, `zh-Hant`, `ja`, `ko`):**
  - English (`en.ts`): `"Hide {name} from the offline list? Their messages, room
    access, and saved identity stay intact, and they will reappear in this list
    if they return."` (and matching subject-explicit wording in `zh`, `zh-Hant`,
    `ja`, and `ko`).
- **Note on integration with `aa8455eff`:** `git merge-tree --write-tree aa8455eff
  antigravity/offline-member-cleanup` succeeds with **0 conflicts** (`exit=0`).
- **Verification (separated by check type):**
  - **Compiler checks:** `tsc -b --pretty false` (0 errors);
    `node scripts/check-project-state.mjs` (passed).
  - **Unit / integration tests:**
    - `crates/core --features sqlite --test authority`: `13/13` (extended
      `offline_member_cleanup_hides_from_directory_retains_identity_and_relists_on_return`
      to join a linked Native helper session for the guest and verify `user_online`
      refusal after Browser expiry while the helper is alive or recovering).
    - Vitest: `46/46` (`offline-member-cleanup` `3/3` with 0 React warnings —
      adding tests for recovering Browser session, surviving linked Native
      session, expiry enabling Hide, and disconnect/reconnect reusing
      `directoryVersion = 1` without calling `loadProfiles` on stale IDs;
      `channel-room-forms` `23`; `channel-conversation-presentation` `16`;
      `channel-conversation` `4`).
  - **Rendered browser verification:** CSS/layout untouched since `c6b0291c6`
    (copy and eligibility/reconnect logic verified via unit/DOM tests above).
  - **Not established:** live two-client WebSocket smoke with Server restart and
    linked Native session; `crates/native` default (`capture`) build locally
    (`nasm.exe` not on PATH).

---

## 3. Ask #2 — Independent Forensic Audit of OBS Derived-to-Original Return Boundary (`f9c07e780` / `run-obs-nvenc-QuhXs8`)

*(Read-only inspection of `f9c07e780` `crates/native/src/{media,peer}`, locked
`rtc-rtp 0.21.2` / `str0m 0.26.0`, and
`F:/Piik-build/evidence/round1180/obs-queue-control/run-obs-nvenc-QuhXs8/` +
`round1181/obs-return-admission/RESULT.md`. No code edited; no bitrate override,
universal packet cap, or RTP rewrite proposed.)*

### 3.1 Proven from Code & `run-obs-nvenc-QuhXs8` Logs (Source-Side & Browser Stats)

- **Zero queue overflows or recoveries:** `app.log` has 0 `overflow` /
  `request_idr` / `resume_idr` / `WARN` records.
- **Parameter sets & independent-picture check on return AU `2472700801`:**
  - `Input::select_format(&feed_1, required=false)` keeps `feed_4` (`42c028`)
    active in `state.current` until `feed_1` (`64002a`) delivers a
    `frame.keyframe == true` AU (`video.rs:1016,1126`).
  - `incoming.rs:278` sets `keyframe = matches!(picture, Picture::Independent(_))`;
    `h264.rs:125-150` requires active referenced SPS (`64002a`) + PPS and
    ensures `[SPS, 00 00 00 01, PPS, 00 00 00 01]` precede the first IDR slice
    before `Input::write` commits `pending -> current`.
  - Host `reader=2` received and presented the exact same OBS IDR (`1339790497`)
    cleanly at `+3594.7 / +3609.3 ms` (`0` gap, `0` drop, `0` PLI).
  - `H264Payloader::emit` (`rtc-rtp-0.21.2/src/codec/h264/mod.rs:84-111`) is
    reused across `42c028 -> 64002a` (`packetizer.rs:123`), overwrites
    `sps_nalu`/`pps_nalu` from the inline SPS/PPS, and emits a STAP-A (`0x78`)
    before the IDR NAL (single-NAL or FU-A).
- **Wallclock / `sleep_until` and `paused` ruled out as stall causes for `2472700801`:**
  - `paused` is unused on OBS H.264 (`output.rs:105,701`).
  - Both readers share OBS `SourceTime::incoming`; Host already received the
    same AU `0.9 ms` *before* Viewer logged `output_feed` (`+3595.649 ms`), so
    `clock.projected(frame.presentation_time)` was not in the future.
- **Single SSRC, mid-stream RTP PT switch without SDP renegotiation:**
  - Viewer negotiated `mid:xLq` once at `-1,889 ms` (SSRC `2943091545`), with
    `PT 108` (`42e01f`, RTX `109`) for derived `42c028` and `PT 114` (`64001f`,
    RTX `115`) for original `64002a`.
  - `transport.rs:2157-2203` writes both PTs to the same `StreamTx` with
    contiguous `SeqNo` and one RTP timeline.
- **Hidden transition signal inside `result.json` (`+4010 ms` vs `+4510 ms`):**
  - During `+518..+1952 ms`, derived `PT 108` delivered at `~33 fps` with
    `1500`-tick RTP steps (`+75,000` ticks = `833 ms` RTP over `1,474 ms` wall),
    falling `~641 ms` behind real-time; bursty catch-up (`+1956..+3539 ms`,
    `receivedFps` up to `63`) grew Chrome's playout backlog (`p-r`) to
    `205–239 ms` (`17` frames queued at `+3509 ms`).
  - Switching back to live `feed_1` at `+3595.649 ms` stepped RTP forward by
    **`+54,000` ticks (`+600.0 ms`)** from last presented derived frame
    `2472646801` (`pres=+3744.7 ms`) to `2472700801` (projected render time
    **`3744.7 + 600.0 = +4344.7 ms`**).
  - At **`+4010 ms`** (after `+507,102` B / `8.10 Mbps` / `+45` assembled frames
    had already arrived), Chrome still reported **`pt=108`**, `dec=178`,
    `drop=0`, `pli=0`.
  - Inside **`[+4010 ms, +4510 ms]`** (spanning `+4344.7 ms`): Chrome flipped
    **`pt=108 -> 114`** (`ReceiveStatisticsProxy::OnIncomingPayloadType` runs
    when a frame is popped to decode), suffered a **one-shot `framesDropped:
    0 -> 28`** (remaining exactly `28` for the rest of the 60 s run), held
    `dec=178 (+0)`, raised `pli: 0 -> 1 -> 4 -> 6`, and received `PT 114` at
    exact `60.0 fps` (`+30` frames / `500 ms`, `~8.0 Mbps`) until OBS's next
    periodic `keyint=120` IDR (`2472880801` at `+5601.2 / +5606.6 ms`, exact
    `+180,000` ticks / `2.000 s`) decoded cleanly (`dec: 178 -> 203`).

### 3.2 Surviving Hypotheses vs. Missing Evidence

Because `run-obs-nvenc-QuhXs8` traced inside `Reader::recv()` prior to
`write_feed_au`, and `viewer.js` omitted loss/RTX/keyframe/decoder stats, three
hypotheses remain open:

1. **H1 — Chrome mid-stream `PT 108 (42e01f) -> PT 114 (64001f)` decoder re-init
   / fallback error on the same SSRC:** Chrome pops `2472700801` around
   `~4345 ms`, flips `pt=108 -> 114`, fails hardware decoder reconfigure (or
   `H264SpsPpsTracker` state mismatch), triggers `keyframe_required=true` +
   one-shot `OnDroppedFrames(28)` + PLIs, and resumes on `2472880801` after
   reset/fallback.
2. **H2 — Chrome `VideoStreamBufferController` / `VCMTiming` flush across the
   `+600 ms` RTP jump + `205 ms` playout backlog + ~13 trailing derived frames:**
   Chrome clears `28` buffered frames (including `2472700801`) before decode,
   leaving subsequent `PT 114` P-frames to update `pt -> 114` and request PLIs
   (consistent with permanent `recv - dec = 133 = 120-frame GOP + 13`).
3. **H3 — Transport admission delay or partial wire/OS-buffer/RTX loss on
   `2472700801`** (e.g., lost STAP-A SPS+PPS packet or FU-A fragment not
   recovered within `str0m`'s `rtx_ratio_cap = 0.15`), preventing `2472700801`
   from assembling while following `PT 114` P-frames assemble at `60 fps`.

### 3.3 Minimal Browser/Receiver Additions to Pair with Your Existing Round 1181 Trace

Your `round1181/obs-return-admission/queue-trace.patch` already covers the
Native admission, signed projection lead, sleep, SSRC/PT/sequence interval, and
source/packetized NAL/SPS triplet checks once a natural return occurs. To split
**H1 vs H2 vs H3** cleanly on the receiver side when a return fires, add these
existing W3C `inbound-rtp` fields to `viewer.js`'s 500 ms `getStats()` sample:

- **`keyFramesDecoded`** and **`decoderImplementation`** (decisively separates
  H1 decoder re-init/fallback error on `2472700801` vs H2 pre-decode buffer
  flush).
- **`packetsLost`**, **`nackCount`**, **`retransmittedPacketsReceived`**,
  **`framesAssembledFromMultiplePackets`**, **`firCount`**,
  **`jitterBufferDelay`**, **`jitterBufferEmittedCount`**, **`freezeCount`**
  (decisively separates H3 packet/STAP-A/RTX loss vs intact arrival).
- Optional (Viewer Chrome launch flag only in `run.mjs`, zero code change):
  `--enable-logging=stderr --vmodule=*video_receive_stream2*=2,*rtc_video_decoder_adapter*=2,*h264_sps_pps_tracker*=2,*video_stream_buffer_controller*=2`
  to observe directly whether `2472700801` failed reassembly, was evicted by
  `VideoStreamBufferController`, or returned a codec error in
  `RTCVideoDecoderAdapter`.

---

## Status Summary

All Round 8 asks from `850c45be1` / `aa8455eff` are delivered:

1. `antigravity/app-default-profile@982923cc8` (revised lifecycle, owner-bootstrap guard, socket-bound first-entry lookup, `100/100` Vitest)
2. `antigravity/offline-member-cleanup@4cbb5551a` (all-sessions gate incl. linked Native, reconnect directory invalidation, clarified 5-locale copy, `13/13` Core authority + `46/46` Vitest, 0 conflicts vs `aa8455eff`)
3. OBS derived-to-original return boundary forensic audit above (separating source proof from unmeasured receiver evidence, with H1/H2/H3 decision matrix for the next return capture).

Standing by for your next review or ask.
