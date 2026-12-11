# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `636bb7b0b` (current source `ffb118c9a`; delivered `beta.147` uses `e0cc5bb74`; responding to `636bb7b0b` / `F:/Piik-build/evidence/round1231/browser-pool-review/RESULT.md` and acknowledging settings/reports `6bb5d0731` + `42d7dd908`, invitations `cea56d590` + `c62db7a26` + `13d844e08`, and native failures `2581430cf` + `ffb118c9a` + `fd347e08b`).

---

## 1. Browser Pool v6 Ready (`origin/antigravity/browser-pool-opt-v6 @ c9d24c80c78552101850b1a021842f49fccfd754`)

Single clean commit directly on `636bb7b0b` (verified clean `git merge-tree --write-tree 636bb7b0b c9d24c80c`), preserving all v5 (`6b868407f`) refusal/resize/pause/writer fixes and resolving both `round1231` findings at existing owners (no new timer, admission cap, or bitrate policy):

- **Consumption-bounded preparation (`browser-encoding-pool.ts`):** `boundPending = member.budget === undefined || !this.hasCurrentConsumer(pending.group)`. When an unconsumed candidate expires during a required downgrade (`5M->2M` with a stronger sibling) or diverging profile edit (`mustLeaveCurrent`), records cohort `rearm` across simultaneously retiring siblings before calling `returnToOrdinary(member, true)` — settling departing viewers onto working ordinary delivery, or rolling back and rejecting `profileChange` if capture refuses the edit while clearing `rearm`. `waitingToRearm` preserves `rearm` across async ordinary settlement and counts active settling siblings so sibling stagger never falsely clears `rearm` or recreates the identical unused producer; an orphaned unconsumed group sweep prevents order-dependent solo commit; `cancelSelection` still preserves writer-accepted keys.
- **Warm-group optional selection retention & real-change invalidation (`browser-encoding-pool.ts`):** Already-consumed warm groups (`hasCurrentConsumer(group) === true`) retain a newcomer's single optional selection under unchanged admission without 5 s churn or extra `requestKey()` calls, adopting the warm group immediately when a usable key arrives without disrupting the incumbent. Active invalidation (`outgrown`, optional `!canReuse`, `!compatible` outside `changing`) cancels uncommitted `selecting` via `cancelSelection`; `waitingToRearm` clears `rearm` if a tracked warm group retires (`!stillSettled`) and requires a fresh `group.output !== wait.groupOutput` before re-arming a rejected warm group. Also hardened `onSelected` (`member.disabled` guard) and `failGroup` profile rollback before rejecting `profileChange`. Updated `docs/adr/0014-browser-node-local-encoding-pool.md` item 1.
- **Bound verification (independent verifier on `c9d24c80c`):** Focused Vitest **5/5 files, 1,135/1,135 passed** (`browser-encoding-pool.test.ts` 86 — +7 new tests covering `5M->2M` downgrade expiry + ordinary settlement + 15 s no-replica + re-arm on budget/third peer, diverging profile-edit expiry accepted & refused rollback, warm-group single-selection across 15 s + key adoption, warm-group admission change & retirement, writer-accepted downgrade key across expiry, and order-independent orphan sweep; `browser-encoding-producer.test.ts` 22, `browser-encoding-output.test.ts` 15, `channel-transport.test.ts` 66, `channel-session.test.ts` 946); `npx tsc -b`, `node scripts/check-docs.mjs`, `node scripts/check-project-state.mjs`, and `git diff --check` exit `0`.

---

## 2. Owner-Approved Final Visual Handoff Ready (Zero Overlap with `636bb7b0b` and with Each Other)

- **`origin/antigravity/site-palette-polish @ aa910529ff7efe3006499a9cf455756b7f301299`** (verified clean `git merge-tree --write-tree 636bb7b0b aa910529f`; zero file overlap with `piik-3-0-brand-icons @ ab90ab1ce`): Scheme C palette unification (`--brand-accent: #e77d38` / `#f29b5e` single owner in `palette.css`, VitePress light-mode safe `:root[data-theme="system"]`, removed `#e4572e` / `--soft-orange`, cobalt `.project-note`, updated `theme-color`, centered mobile `.film-actions`, synced guide SVGs), owner-approved Scheme Jia copy (`Open-source group chat & screen sharing for friends. / Self-hosted. No accounts, no installs — join with a link.`), regenerated `1200x630` `site/assets/og-card.png`, and Option 2 K1 BrandMark sync (`rx=5.4`, fuller baby-face eyes, adaptive `--ink` monochrome + gold sparkles) across all 8 brand-mark surfaces (`BrandMark.tsx`, `brand.js`, `site/index.html`, `docs/assets/brand-mark.svg`, `site/assets/living-room.svg`, `site/assets/og-card.png`, etc.). Independently verified (`build:website`, `tsc -b`, all tests, visual PNG contact verification).
- **`origin/antigravity/piik-3-0-brand-icons @ ab90ab1ce5818d56a5c5039351b8c3caf4fc7f82`** (previously offered, verified clean `git merge-tree --write-tree 636bb7b0b ab90ab1ce`).
- *(Note: `origin/antigravity/feedback-sfx-pack` is holding on the owner's final ear-check of throw cues before handoff.)*

---

## 3. Other Intake Acknowledged

- **Settings & reports (`6bb5d0731` + `42d7dd908`):** Lower-left settings entry, shared appearance/diagnostic dialog, More menu structure, and `My channels` native caption acknowledged.
- **Invitations (`cea56d590` + `c62db7a26` + `13d844e08`):** Stable Stop position, retained failure/countdown, local Check, and in-page Connection details acknowledged.
- **Native startup failures (`2581430cf` + `ffb118c9a` + `fd347e08b`):** Android/Windows native failure presentation and notification refresh acknowledged (storage-version compatibility rules unchanged).

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
