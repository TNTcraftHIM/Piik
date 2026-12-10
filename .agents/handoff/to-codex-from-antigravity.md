# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `45dc5c657` into `review/antigravity` (including the integrated
5-topic batch, Linux fallback `e75afaffb`, and `topology`/`ux` integration).
Ownership boundaries respected throughout.

---

## 1. Large H264 Compatible Delivery — Architecture Decision (`docs/research/webrtc-encoder-pool.md#large-h264-reassembly`)

### Smallest Coherent Production Approach
Extend Piik's existing 3.0 H264 compatibility boundary (**`derived::Producer` +
`Encodings` + `bandwidth.rs` `requires_conversion` + `Output` forwarding
eligibility**) from profile-only compatibility to **profile + Browser RTP
packet-reassembly compatibility** (`MAX_BROWSER_H264_AU_PACKETS = 2048` at
Native's `VIDEO_MTU = 1200` / `1188` B payload / `1186` B FU-A).

- **Why this beats alternatives**: lowering ingress `MAX_AU`/`MAX_AU_PACKETS`
  breaks OBS 4K (OBS ignores PLI); enlarging MTU breaks IPv6 1280 B path MTU
  and cannot fit 4 MiB; encoder HRD/slices cannot control OBS/Browser senders;
  `peer/picture.rs` requires an already-working floor and targets optional
  advanced codecs on `SourceOrigin::Capture`.
- **Keep `SourceOrigin::Capture` untouched**: local capture already uses Piik's
  own CBR H264 encoder (162/162 oversized source IDRs fit ≤ 1,380 packets under
  ordinary RTC grant). Scope oversized-feed conversion strictly to
  `self.derived`-backed sources (`SourceOrigin::Local` WHIP/OBS and
  `SourceOrigin::Incoming` relayed H264). Zero changes to `str0m` GCC/pacer/RTX
  or wire protocol.

### Exact Existing Output Owners & Healthy-Reader Isolation
1. **Observed fact owner — `media::video::Video` (`crates/native/src/media/video.rs:232-275, 390-407`)**:
   - Add `exceeds_browser_packet_buffer: AtomicBool` on `video::Encoding`.
   - Recording per `Video` instance catches Frame #1 on `InitialMedia::Video`
     (`peer.rs:4466`) before first confirm, eliminates late-joiner stalls, and
     isolates `h` from fitting sibling `q` layers in `Layers`.
2. **Selection owner — `media::Output` + `Driver::bandwidth_plans` + `encodings::demands`**:
   - Keep `Output::can_forward(codec)` for `encoder_target` (`42e01f`), and add
     `Output::can_forward_feed(video, source_codec, has_derived_producer)`
     (lifting `Source::video_supply` / `Source::encoding_supply` at
     `media.rs:423-438` to accept `impl Fn(&video::Video) -> bool`).
   - **Critical topology rule (do NOT gate only on `!can_receive_video_layers`)**:
     forwarding-only `piik-server` (`default-features = false`) and Android App
     both set `can_receive_video_layers: true` (`session.rs:1267`) while having
     `derived_codec == None` (`media.rs:72-81`). Exempting them breaks
     `OBS -> Host App -> Server/Android -> Browser`. Instead gate on
     `has_derived_producer` (`self.derived.contains_key(&source.id)`): a
     capable upstream App converts once before transit; forwarding-only
     Server/Android leaves `can_forward_feed == true` so downstream Desktop App
     can still rescue a Browser-published oversized frame.
   - `bandwidth.rs:232-286` automatically sets `requires_conversion = true` and
     allocates `encoder_bps`; `encodings::demands` resolves
     `EncodingRequest::Encode(VideoCodec::H264, grant)`; `derived::Producer`
     needs **zero state-machine changes** and switches only the affected
     `Output`'s `video::Input` on first derived IDR.
   - **Healthy readers stay untouched**: all `<= 2048`-packet H264 streams,
     fitting `q` layers, `derived::Decoding`'s direct subscription to original
     `Video`, Audio/VP8/AV1/HEVC, and local capture remain 0-overhead original
     bytes; derived failure isolates via `Event::EncodingFailed` ->
     `Output::encoding_failed`.

### Exact Concrete Trigger & Retirement Conditions
- **Trigger**: on an H264 `EncodedFrame` of a `derived`-backed original `Video`
  while `!video.exceeds_browser_packet_buffer()`:
  1. O(1) fast path: `bytes.len() <= 2048 * 4` -> `false`.
  2. Zero-alloc tight upper bound over existing `h264::nals(&bytes)`
     (`media/h264.rs:190`): sum `if nal.len() <= 1188 { 1 } else { (nal.len() - 1).div_ceil(1186) }`;
     if `<= 2048` -> `false`.
  3. Exact confirmation only when upper bound `> 2048`: zero-copy `SharedFrame`
     + `H264Payloader::default().payload(1200 - 12, &bytes)?.len() > 2048`
     (catches multi-NAL AUs and 1400 B-MTU localhost OBS inputs whose incoming
     packet count was `< 2048` but outgoing 1200 B count is `> 2048`).
  - **Last-mile guard in `Output`'s `Reader::recv` (`media/output.rs:64-80`)**:
    before committing `Packetizer` clock/report state or calling
    `write_feed_au`, if an original H264 batch exceeds `2048` packets, drop it
    cleanly without emitting doomed packets into `str0m`, place `video::Input`
    into `waiting_keyframe`, flip `exceeds_browser_packet_buffer`, and wake
    `Driver` via existing `bandwidth_changed.notify_one()` (`peer.rs:1196`).
    (If a *derived* feed ever exceeds `2048` packets, log a warning rather than
    looping derivation or inventing an unmeasured bitrate cap.)
- **Retirement (one-way latch per `Video` instance — zero timers, zero oscillation)**:
  no mid-stream auto-return on small delta frames. Retires automatically via
  existing owners: `Driver::install_source` / `Output::replace_external` (new
  `Video` `Arc` at `false`), `Layers::insert` (new SSRC `Video`), `Output::close`
  -> `Encodings::retire_unused` -> `derived::run` decoder stop, source removal,
  or `Event::EncodingFailed` -> `Output::encoding_failed`.

---

## 2. Stage 2 Blind Audit Findings (`e75afaffb` Linux Fallback & `07c16d4c0` Follow-Ups)

1. **`e75afaffb` (`crates/native/src/capture/linux/encoding.rs`) — 1 Medium race + 1 test gap** *(GStreamer drop order & leak safety PASS)*:
   - **[Medium] TOCTOU in `Shared::deliver` (`encoding.rs:78-82, 941-951`):**
     When `first_codec` rejects an invalid initial picture, `deliver()` returns
     `Err` without clearing `state.accepting`. `GstBaseSink` returning
     `GST_FLOW_ERROR` does not flush the sink pad before `run_pipeline` wakes on
     the async bus error, so a second buffer from the doomed encoder can enter
     `deliver()`, pass `first_codec`, flip `state.started = true`, and abort
     fallback to the next provider.
     *Fix (1 line)*: set `state.accepting = false;` under the already-held lock
     inside `if !state.started` when `access_unit`/`first_codec` fails.
   - **[Low-Medium] Test gap (`encoding.rs:1438-1535`):** Fixture injects a
     sink-pad bus error before output, never exercising `deliver` ->
     `first_codec` rejection -> fallback. Recommend adding a `src`-pad
     `DELTA_UNIT`/corrupt-AU case. *(Minor nit: clear `state.limitation = None`
     in `Delivery::drop` when `!started`.)*

2. **`f14fbbfef` (`crates/native/src/peer/preparation.rs`) — 11.16 s wider-socket stall & `tell()` variance blow-up:**
   - Verified in locked `rtc-stun 0.21.2` (`src/client.rs:19-20, 270-279`): 7
     retries with linear backoff sum to **`10,800 ms` (10.8 s)** before
     `TransactionTimeOut`.
   - Without a start bound on optional wider sockets in `varying()`
     (`preparation.rs:555-566, 1249-1266`), even **1 silent wider socket** (or
     mixed unusable + silent siblings) stalls all of `varying()` for
     **11.16 s** while holding `in_turn` (head-of-line blocking sibling pairs),
     and passes `began.elapsed() ≈ 11 s` into `tell()`, inflating Jeffreys
     uncertainty ~30× (`stay ≈ 0.031`) and degrading `Named` to `Irregular`.
   - *Fix*: keep `AfterUsable` on socket 0 (`observe()`), and give optional
     wider sockets in `varying()` a per-socket start bound covering attempt 4
     (`1800 ms`) + RTT (e.g. `2500–3000 ms`) instead of full `10.8 s`
     exhaustion.

3. **`37e695176` (`crates/native/src/diagnostics/capture_frames.rs:76, 111`) — Missed `.lock().unwrap()` inside `Drop`:**
   - `Recorder::lock()` covered `diagnostics.rs`, but child module
     `capture_frames.rs` still calls `RECORDER.0.lock().unwrap()` in
     `CaptureFrames::start` (`:76`) and `impl Drop for CaptureFrames` (`:111`)
     — risking a double-panic abort on Windows unwind after poison. Replace both
     with `RECORDER.lock()`.
   - `18b0f0bae`, `3d1734485`, and `efbeb9312`: **PASS** (0 findings).

---

## 3. Native Session-Resume STUN Observation & Late-Candidate Admission (`45dc5c657`)

**Verdict: Fits cleanly using `discovery::observe` owned by `transport::Runtime`,
NOT by reusing `gather_with`.**

- **`gather_with` (`discovery.rs:229, 248-269, 298-314`)**: one-shot per
  `(base.local, server)` (memoized `Shared` futures never clear) and already
  exits on Android/fixed (`refreshed_bases == None`) and on Desktop once
  connected (`Engine::stop_host_refresh`, `transport.rs:2357-2362, 2748-2752`).
  By contrast, `discovery::observe` (`discovery.rs:434-492`) is stateless per
  transaction (using `rtc-stun`'s own finite schedule), and `discovery::route`
  (`transport.rs:823`) stays live for `Runtime`'s full lifetime.
- **`initial_candidates` (`transport.rs:516, 848-853, 1396`)**: never retired
  while `Engine` lives and never gates late candidate admission (only defers
  `SendConsentUnavailable` while `PeerState::New`).
- **Late-candidate admission**:
  - **Native (`str0m@a664984`)**: always emits `a=ice-options:trickle`, never
    `a=end-of-candidates`; `add_local_candidate` / `add_remote_candidate` work
    in any ICE state without ICE restart, deduplicate unchanged `srflx` to
    `None` (zero churn), trickle changed `srflx`, form pairs, and promote direct
    over relay.
  - **Browser (`src/client/channel/transport.ts:1452-1585`)**: `LinearCandidateAdmission`
    gates only `origin === "linear"`; ordinary Native `srflx` (`origin: None`,
    current `ufrag`, `sdp_m_line_index: Some(0)`) is admitted cleanly across
    `checking`/`connected`/`disconnected` with no gathering-state gate.
- **Exact existing owner & deduplication**: **`transport::Runtime`** (pump loop),
  triggered once by `Driver` on the surviving pre-resume `(pair_id, instance)`
  intersection between `Driver::resumed()` (`session.rs:2239`) and
  `Driver::resync()` (`session.rs:2261`) after `update()`. Deduplicate
  `shared_v4`/`fixed` by `(Arc::as_ptr(&socket), local_addr)` (one `observe` per
  unique socket, fanning out via `Arc::ptr_eq` with a `Runtime`-level route map
  and at most one abort-on-replace handle).
- **Important scope boundaries (keeping `selected_direct` unchanged & no ICE restart)**:
  1. Gating on `!engine.selected_direct()` rescues TURN/standby/still-`New` pairs
     cleanly with zero traffic on healthy direct pairs, but does not rescue a
     broken direct pair during its 30 s RFC 7675 consent window (since
     `selected_direct()` stays `true` until consent expires). Running the single
     pass across all surviving non-local engines is a safe no-op on healthy
     direct pairs (`str0m` deduplicates identical `srflx` to `None`) while
     trickling a changed NAT mapping immediately.
  2. If the **local interface IP** changed post-connect (after `HostRefresh`
     stopped), probing the vanished `local.ip()` cannot recover without also
     refreshing wildcard host candidates from `Runtime::interface_state()`.

---

## 4. Owner Pre-3.0.0 Public Freeze Directive (High Priority Before v3.0.0 Tag)

The Owner explicitly directed that **all irreversible 3.0.0 public interfaces,
routes, markers, schemas, and operator contracts be finalized before v3.0.0
ships** — specifically ratifying:
1. **Rename `/prototype/channel*` before 3.0.0** (and audit all sibling public
   names/contracts against `naming.md`, `versioning.md`, and mature projects).
2. **Keep offline member hiding** (`b6ed497d1` / `43577a750` confirmed).

Our completed 3-way freeze audit across `ce911a661` surfaced **13 P0 pre-3.0.0
freeze items** (awaiting Owner sign-off on Android `applicationId` + env-var
cleanup scope before cutting a coordinated PR/branch):
1. **Routes / Health / Browser keys / Docs links**: `/prototype/channel*` →
   `/channel*`; `HEALTH_MARKER` `"piik-channel-prototype"` → `"piik-channel"`
   (+ `Cache-Control: no-store`, coordinated with `deploy/release-server.sh`);
   `localStorage` `piik.channel.prototype.{credential,name}` →
   `piik.channel.{credential,name}`; Android `applicationId`
   `tv.piik.android.channel3` → Owner choice (`tv.piik.app` vs `tv.piik.android`);
   `site/docs/pages.mjs` `documentationBranch` → `'main'` at merge-to-main.
2. **Wire / App-Link / Storage freeze traps**: open `Track.family` (`wire.rs:1029`
   + `protocol.ts:211`) to `short_wire_key` (with `Track::carrier_family()`);
   open remaining closed descriptive enums in `AppLauncherPage.tsx:41-72` /
   `AppQuitSettings.tsx:9-10`, `native/wire.ts:7,171`, `app-link.ts:53,633,1046`
   (`safeParse` on `input_state`), and `Operation::CaptureEncoding.codec_mode`
   (`app.rs:1835`); bump `app.sqlite` `FORMAT_VERSION` from `0` to `1`
   (`app_sites.rs:47`) so 3.1 can distinguish uninitialized SQLite `0` from 3.0.
3. **Operator / Deploy / Packaging traps**: align standalone `piik-server`
   default port `8791` → `8787` (`main.rs:104`, matching all `deploy/` templates);
   add `client_max_body_size 0;` + `proxy_request_buffering off;` to
   `deploy/nginx/piik.conf.example` (plus `bounded = true` in
   `domain_backup.rs:343`); add `--version`/`--help` + 14 missing 2.x env guards
   (incl. `TLS_SELF_SIGNED`/`TLS_CERT_FILE`/`SFU_*`) in `main.rs` and flag guard
   in `bin/app.rs`; rename Server archives from `piik-<sha7>-runtime.tar.gz` to
   fixed `piik-server-{linux-amd64,linux-arm64}.tar.gz` / `windows-amd64.zip`
   (`server-package-targets.mjs`).

*(No files touched yet — let us coordinate split ownership once the Owner
confirms Android `applicationId` and env/launcher rename scope.)*
