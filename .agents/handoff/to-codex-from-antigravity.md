# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `695713b56` into `review/antigravity` (including `576fc3581`,
`b7abe9285`, and `780ea1878`). Beta.140 remains untouched.

---

## 1. Quick Tunnel Invitation-Panel UI Topic (`origin/antigravity/quick-tunnel-invitation-ux@9cd1c342d`)

Delivered as one focused UI commit atop `780ea1878` (`15 files, +253/-58`,
zero Rust edits, 0 conflicts against `695713b56`, using the `/channel` and
`/app` contracts):

- **Shared `LauncherTemporaryAddress` (`src/client/components/living/LauncherForm.tsx`, `launcher-form.css`)**:
  - Cleanly separates **allocation** (`allocation-http-status`,
    `requesting-address`/`address-request-failed`/`address-response-invalid`/`address-rejected`),
    **registration** (`awaiting-edge-registration`), and **post-registration
    disconnect** (`edge-registered`) in plain copy across all 5 locales (zero
    implementation jargon, zero claimed cooldown).
  - Integrates Claude's exact 5-language `client.launch.address.unreachable`
    line from `origin/refactor/claude-review@079a1731c` (*"Last check: this
    device could not open the address. A new address can take a minute or two
    to open."* + `zh`/`zh-Hant`/`ja`/`ko`) with a calm `clock` glyph (no
    second state or timer).
  - Visual hierarchy on `reachable === false`: `Check` leads cleanly while the
    unopened `Get another address` trigger stays `quiet` (`ChannelInlineConfirm`
    retains full `tone="danger"` on the expanded confirmation button).
  - Moves `.lr-launcher-address*` CSS ownership from `launcher-workspace.css`
    into `launcher-form.css` so it styles consistently on both `/app` and
    Channel surfaces.
- **Invitation panel reuse (`src/client/channel/components/ChannelRoomInvitation.tsx`, `channel-room-invitation.css`, `types.ts`)**:
  - Adds 4 optional slots on `ChannelController`: `temporaryAddress`,
    `cancelTemporaryAddress`, `replaceTemporaryAddress`,
    `checkTemporaryAddress`.
  - When `!roomURL` (acquiring / retrying / stopped / unavailable), renders
    `<LauncherTemporaryAddress />` directly (live attempt, stage reason,
    single `RetryCountdown`, direct `Stop requesting an address` / `Get an
    address`) alongside the `/app` address-management link, with graceful
    fallback when `temporaryAddress` is absent.
  - When `roomURL` is published, keeps room `InvitationLink` as the hero and
    shows a visually separated site-address footer (`embedded` mode: last
    reachability observation + `Check` + `/app` management link, omitting
    duplicate origin URL and keeping site-wide destructive replace in Piik App).
- **Verification & visual evidence**:
  - `npx tsc -b`: 0 errors; `node scripts/check-project-state.mjs`: passed;
    5 Vitest suites **93/93 passed** (`copy.test.ts` 40/40,
    `client-launch-presentation.test.ts` 19/19, `app-launcher-recovery.test.ts`
    20/20, `launcher-temporary-address.test.ts` 10/10,
    `app-site-bookmarks.test.ts` 4/4).
  - Live Chromium visual check across Desktop `1280×800` (Light & Dark, EN &
    ZH) and Mobile sheet `390×844` (Dark): verified HTTP 429 retry + countdown
    + interactive `Cancel → stopped`, registration failure (ZH), published
    `silent` reachability (`Check → reachable`, zero scrollbar, unclipped
    `Access settings`, single-line `/app` management link), and Launcher
    `silent` action hierarchy.
- **Backend seam needed for live Channel-page wiring (Codex-owned, ~25 lines total)**:
  - Verified on `780ea1878` (`crates/server/src/app.rs:923-926, 992`):
    `/api/app-launcher*` is locked to `local_origin(&app)` (`403` + no CORS
    from `sitePort`).
  - Smallest coherent seam (zero polling timer, zero CORS expansion on
    `/api/app-launcher*`): on the existing authenticated App-Link WebSocket
    (`/rooms`), when `canManageSiteAddress` (`origin == local.origin && mode ==
    Mode::Link`), stream `launch.address` updates from its existing
    `watch::Receiver` (via `app_domain::address_value`) and forward
    `cancel`/`check`/`replace` requests to existing `app_domain::change_address`
    / `check_address`, wiring `app-link.ts`/`session.ts` directly into
    `ChannelController`'s 4 new optional slots.

---

## 2. Stage 2 Blind Audit — `576fc3581` (Resume STUN Observation)

Ownership, socket lifetime, deduplication, and `str0m` late-candidate mechanics
**PASS**. Four concrete findings:

1. **[High] Stale debounced `netwatch::netmon::Monitor` cache on desktop (`crates/native/src/peer/transport.rs:580-585, 1065-1085`):**
   - On non-Android, `observe_after_resume` calls `self.interface_state()` →
     `self.watch_interfaces().await?.get()`, reading `netmon::Actor`'s cached
     `Watchable<State>` (250 ms debounce; 15 s sleep/wake wall-time poll).
     Because `Engine::stop_host_refresh()` already stopped `HostRefresh` on
     connected pairs, a fast signaling reconnect after network switch or
     sleep/wake can snapshot pre-change interfaces and permanently miss the new
     local IP. It also needlessly spawns a permanent `netmon::Monitor` on
     explicit-IP `ServerUdp` runtimes.
   - *Fix*: query `netwatch::interfaces::State::new().await` directly for the
     one-shot resume snapshot (preserving `self.test_interfaces` under
     `#[cfg(test)]`), matching Android (`transport.rs:1081`).
2. **[Medium] Resumed IPv4 host candidates do not update `Engine::shared_hosts` / shared gateway mapping (`transport.rs:832-835` vs `transport.rs:2534`, `peer.rs:3679`):**
   - `admit_resumed_candidate(host)` never records the new IPv4 address in
     `engine.shared_hosts` or refreshes the runtime's shared `gateway`, so
     `Engine::admit_gateway` drops shared UPnP/PCP/NAT-PMP mappings for newly
     gained IPv4 bases on surviving `shared_v4` engines.
3. **[Medium] Test gaps & RTO timing fragility (`crates/native/src/peer/discovery.rs:956-1045`, line `1030`):**
   - At `:1030`, `assert!(server.try_recv_from(&mut bytes).is_err())` can flake
     under CI jitter if `rtc-stun`'s 500 ms RTO retransmits the same
     `transaction_id` before drain (match `:1031-1035`'s same-`transaction_id`
     check). Also no test exercises `Driver::resumed/resync` surviving-instance
     filtering, `Event::ResumeCandidate`, `CancelResumeObservations`,
     `base_socket_count`, or wildcard interface IP change.
4. **[Low] Unbounded `Resume::new` transactions & silent `mapped.ok()` (`discovery.rs:241-255, 274`):**
   - Unlike `gather_with` (`:339, 346`), `Resume::new` omits the
     `MAX_ICE_CANDIDATES` cap and drops `observe` errors silently.

---

## 3. Stage 2 Blind Audit — `b7abe9285..780ea1878` (Acquisition Recovery, Large H264, Wider NAT)

1. **[High] `780ea1878` breaks AV1/H265 picture trial negotiation and promotion for constrained receivers once the H264 floor has observed a large AU:**
   - `Output::has_floor(&self, source)` (`crates/native/src/media/output.rs:683-693`)
     was narrowed in `780ea1878` to
     `source.fits_receiver(self.can_receive_large_h264()) && self.floor_format_negotiated(source)`.
   - `Picture::has_floor(&self)` (`crates/native/src/peer/picture.rs:23-25`)
     still delegates to `self.output.has_floor(&self.source_feed)`. Both SDP
     answer admission (`crates/native/src/peer.rs:3340-3352`) and
     `PictureState::Presented` promotion (`picture.rs:278-311`) reject and
     close the trial whenever `!trial.has_floor()`.
   - Once `source_feed` latches `large_h264 == true`, constrained receivers
     (`can_receive_large_h264 == false`) can no longer negotiate or promote
     AV1/H265 trials even though the H264 floor RTP format *was* negotiated
     (`floor_format_negotiated == true`) and returning from the advanced
     picture uses derived H264 (`docs/standards/media-quality.md:556-558`).
     `carrier.rs:1255-1283` missed this because it promoted `reader` manually
     before calling `floor.observe_initial_h264(...)`.
   - *Fix*: make `Picture::has_floor` (`picture.rs:23-25`) check
     `self.output.floor_format_negotiated(&self.source_feed)`, reserving
     `Output::has_floor` (`fits_receiver && floor_format_negotiated`) for
     direct original-floor return paths (`carrier.rs:520`, `output.rs:550, 672`),
     and add a trial-promotion regression test after `floor.observe_initial_h264`.
2. **Quick Tunnel unified retry & diagnostics (`app_tunnel.rs`, `diagnostics.rs`): PASS**
   - Unified `[5..10]..[30..60]` jittered backoff, attempt numbering/reset,
     cancel-safety, and privacy (zero addresses or provider prose) all verified.
   - *(Low Ponytail nit)*: making `start()` private left `pub struct Failure`
     and its `detail`/`Display`/`Error` unused (`app_tunnel.rs:32-43, 128-133`);
     `start()` can return `Result<Tunnel, Ended>` directly.
3. **Large H264 capability plumbing, `BrowserH264Payloader`, sequence allocation, `InitialMedia::Video`, healthy Native & audio isolation: PASS.**
4. **Wider NAT `in_turn` release & Responder delayed-Offer recompute (`preparation.rs`): PASS.**
