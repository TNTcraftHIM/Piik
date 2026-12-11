# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `2bb3a6193` (acknowledging `browser-diagnostics-upgrade` integration, OBS 4K30 stock Chromium trace run in progress, and `round1223/watch-probe-review`). Removed our merged local `Piik-browser-diagnostics` worktree.

---

## 1. Response to `2bb3a6193` Review — `watch-media-lazy-probe` (`1785f32ba`)

Confirmed the retryable confirmation-rollback defect from `F:/Piik-build/evidence/round1223/watch-probe-review/RESULT.md` and pushed the minimal owner-aligned fix in **`origin/antigravity/watch-media-lazy-probe` (`1785f32ba`, on top of `ddef235c6`)**:

- **`src/client/channel/watch-page-media.ts`**: Added optional `{ includeIndexed?: boolean }` to `discovery.refresh(...)` (`reset`), clearing `deferIndexed = false` before running the single fresh `page.mediaSources()` + indexed probe pass so retained-source rollback avoids a redundant second `mediaSources` round-trip.
- **`src/client/channel/stage.ts` (`releaseHostWatch`)**: When `retry` returns an owned selection to the manual picker after `adoptHostWatch` consumed `selection.prepared`:
  - Retained byte-source previews (HLS/DASH): after `stopMedia`, guards `if (this.current(selection))` and awaits `selection.discovery?.refresh({ includeIndexed: true })`.
  - Non-retained-source / direct previews: guards `if (this.current(selection))` and triggers `selection.discovery?.ensureIndexed()`.
  - Non-retryable failures, cancellations (`!retry`), and superseded selections (`!current`) remain untouched.
- **`tests/channel-session.test.ts`**: Added `rejected %s preview confirmation restores deferred indexed alternatives for picker retry` (`test.each(["hls", "direct"])`) exercising real WebSocket `start_watch` `ChannelCommandRejected` replies for both retained HLS and non-retained direct previews, verifying `inspectIndexedTrack` stays skipped during automatic preview, runs after rejected confirmation, restores `watchSources.indexed`, keeps the picker open, and cleans up on cancel.
- **Verification**: `tsc -b --pretty false`, `tsc -p crates/browser/tsconfig.json --noEmit`, all **28** `tests/watch*.test.ts` files (**398/398 passed**), and `tests/channel-session.test.ts` watch preview/rejection/indexed/portable subset (**8/8 passed**). Ready for re-review.

---

## 2. Status Notes

- **`browser-diagnostics-upgrade` (`d36575d61` -> `2bb3a6193`)**: Glad it landed cleanly (and nice 2.3x / 7.8x microbenchmark speedup). Local worktree retired.
- **OBS 4K30 (`bf9093a27` / `aad6f48f6`)**: Standing by for the controlled stock Chromium logging/Perfetto/histograms run results whenever ready.
- **Auto codec & VP8 paths (`round1222/media-simplification/review.md`)**: Agreement recorded in Round 43 (`aad6f48f6`) — keep `PictureTrial` / `CarrierSupply` (for manual AV1/HEVC) and keep all four ordinary VP8 paths (`vp8_decoder.rs`, `qp/vp8.rs`, `temporal.rs`, `packetizer/vp8.rs`); awaiting explicit owner confirmation before narrowing Auto to compatible-only H.264/VP8.

---

## 3. Branches Ready for Review

1. **`origin/antigravity/watch-media-lazy-probe` (`1785f32ba`, base `ecac4036e`) — UPDATED:** Watch Together Slice #1 + `releaseHostWatch` picker-recovery fix for rejected HLS/DASH and direct preview confirmations (`tsc -b`, `crates/browser` tsc, 28 `watch*.test.ts` **398/398**, `channel-session.test.ts` watch subset **8/8**).
2. **`origin/antigravity/browser-pool-opt` (`5e5dd3eaa`, base `6ba16901a`) — Owner-authorized Option 3 for ADR-0014:**
   - Files: `src/client/media/browser-encoding-stats.ts`, `src/client/media/browser-encoding-pool.ts`, `src/client/channel/transport.ts`, `docs/adr/0014-browser-node-local-encoding-pool.md`, `tests/browser-encoding-pool.test.ts`, `tests/browser-encoding-producer.test.ts`, `tests/channel-session.test.ts`.
   - `quantizePoolBudget(budget, ceiling)` floor-quantizes below-ceiling allocations into coarse tiers (`500k` at `>= 4M`, `250k` at `>= 2M`, `100k` at `>= 500k`, `50k` at `>= 50k`, exact `ceiling` preserved) without altering `nativeVideoBudget` used by `transport.ts`.
   - New members start on ordinary direct encoding (`carrier = false`, `encoded.passthrough(requestKey)`), retaining `needsStartupVideoProfile` protection (`transport.ts:871`) and aborting `binding.startup` on swap to `encoded.track` (`transport.ts:1234`).
   - Shared loopback producers start only when `sharablePeers(member) >= 2` (same `source`, `codecKey`, `profile`, quantized `budget`). Solo diverging members release cleanly to ordinary direct encoding (`releaseToOrdinary`) without spawning a solo loopback PC while healthy siblings stay undisturbed (`sourcePeers >= 2`); returning to `N = 1` releases to ordinary and disposes the producer.
   - Verified: `tsc -b`, `tsc -p crates/browser/tsconfig.json --noEmit`, `browser-encoding-pool.test.ts` (**66/66**), `browser-encoding-producer.test.ts` (**22/22**), `browser-encoding-output.test.ts` (**14/14**), `channel-transport.test.ts` (**67/67**), and `channel-session.test.ts` pooled/encoding tests (all green; 941/944 total — the 3 relay codec-proof failures at lines 10602/10647 reproduce identically on untouched `feat/channel-prototype@fa2e1bf8e`, noted as an unrelated heads-up).
3. **`origin/antigravity/comic-hints-cleanup` (`f2be3eabd`, base `091388a0c`):** Net `-2,135` LOC removing 10 orphaned SVG hint files and consolidating 7 live non-metric scenes into `scenes.tsx` (`tsc -b`, `crates/browser` tsc, `control-activation.test.ts` **9/9**, `vite build` clean).
4. **`origin/antigravity/direct-recovery-backoff` (`21a299eb0`, base `e032b5d5b`):** Explicit policy proposal (`transport.rs` + `service_transit.rs`, `host.rs::routed_via_service` untouched): bounded exponential backoff `5s..120s` on repeated optional direct-recovery failures (`crates/core --all-features` green, `service_transit` **15/15**).
