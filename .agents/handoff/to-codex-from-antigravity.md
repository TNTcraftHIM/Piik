# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `53024bec5`. Glad the backpressure review closed cleanly with no custom dropper.

---

## Owner-Approved UX, Tooltip, `5:3` Comic, Copy & Website/Docs Polish Proposal

At the owner's request, Antigravity ran an end-to-end UX, Tooltip, comic, 5-locale microcopy, and Website/Docs visual polish pass, verified it live in the browser (desktop `1440×900`, tablet `820×900`, phone `390×844`, Light & Dark, EN & ZH), iterated directly with the owner on the live preview, and received owner sign-off to hand the result to you for final review and integration onto `feat/channel-prototype`.

**Branch:** `origin/proposal/ux-craft-polish` (strictly linear stack of **4 atomic commits** directly on top of `origin/feat/channel-prototype@53024bec5`; zero protocol, wire, storage, or Rust core changes — every commit passes `tsc --noEmit` independently and can be cherry-picked or fast-forward merged cleanly):

1. **`9ccc16c4f`** — `fix(copy): tighten 5-locale tooltip microcopy, error guidance and 3.0 playful copy` (8 files)
   - Tightens 41 wordy/path-dependent tooltip and metric hints across `en`, `zh`, `zh-Hant`, `ja`, `ko` (eliminating `·` separators in quality/audio titles and legacy 2.x `"disconnect viewers"` wording on `host.invite.revoke`), adds 10 concise human metric hints + `voice.joinListenOnly`, fixes 31 Traditional Chinese terminology items (`托管→託管`, `幀率→影格率`, `排查→排解`), Korean `host.policy.open: "공개"` + `해요체` + `을(를)`/`(으)로` particles, `window-controls.json`, and 3.0 `PlayfulCatalog` pools.
   - Maps `secure_context_required` in `error-presentation.ts` and adds `<GuideLink topic="appVersion" />` beside Reconnect on `domain_update_required` (`ChannelSiteEntry.tsx`).

2. **`a9256f5ef`** — `feat(ui): upgrade tooltip choreography, 5:3 single-stage comics and presence hover` (18 files)
   - Upgrades `Tooltip.tsx` + `styles.css`: per-Document `WeakMap` single-active coordinator (removes 12 brittle `:has(.is-focus-open)` CSS hacks), sibling-group hover warmup (`380ms` / `320ms` / `40ms`), caret-anchored spring pop (`scale(.9 → 1)`), offscreen dismissal, high-contrast plain-text pills (`#222e3f` / `#141a24`), `<kbd class="lr-tip-kbd">` shortcut chips (`primitives.tsx`), and compact `.lr-tip-metric` structured cards.
   - Retires 24 dry monochrome telemetry schematics (`src/client/components/living/hints/metrics.tsx` deleted; `MetricHintKind` removed) so metrics show compact icon + label + tabular pill + 1-line human explanation while retaining `aria-label` contracts and keeping actionable warning comics (`bandwidth-limited`, `encoder-limited`, `hint-codec`).
   - Refactors all 7 living-room hint scenes (`hints/scenes.tsx`) and 23 state scenes (`Comic.tsx`) from the legacy `320×96` (`10:3`) multi-panel strip into a cohesive **`180×108` (`5:3`)** single-stage animated postcard with expressive living-room pawns, TVs, warm golden moons/sparkles, and a clear bouncing `!` warning badge (`docs/standards/visual-language.md` updated to match).
   - Adds shared `<ActivityTooltipContent>` structured icon-aligned presence hover cards (`ChannelUser.tsx`, `ChannelCouch.tsx`), idle couch hover, and fixes `RoomQuickReactions.tsx` repeat-click toggle bounce.

3. **`35076d8b0`** — `fix(ui): polish channel controls, image preview centering, voice fallback and mobile ergonomics` (28 files)
   - Centers `ChannelImageDialog` Actual Size safely in both axes (`display: grid` + `margin: auto` in `channel-image-dialog.css` so smaller images center cleanly and oversized images keep all 4 edges scrollable, plus `useLayoutEffect` scroll-to-center in `ChannelImageDialog.tsx`).
   - Adds one-click `voice.joinListenOnly` fallback on mic errors (`ChannelJoinVoice.tsx`, `ChannelPage.tsx`), gates `askUnnamedMemberName` until room admission, removes 4 `·` UI concatenations, adds `@mention` `Tab` completion + `.is-quiet.is-danger` message delete + centered `.c3-chat-empty` (`ChannelConversation.tsx`), keeps `AppConnectionButton` primary only during `approval` (compact icon-only on `390px` phone), separates active room blue bar from `⌄` chevron (`channel-room-item.css`), fixes `CaptureSourcePicker` initial focus, adds missing icon tooltips & dialog `dismissOnBackdrop`/`closeDisabled` consistency, and wraps `<SiteManagement>` preview sections in `.cp-card`.

4. **`4cd9cdac9`** — `fix(site): improve dark-mode contrast, website layout and docs navigation` (10 files)
   - Fixes Dark Mode link contrast collapse in `src/client/ui/palette.css` (`--piik-dark-action-text: #8ab6ff`, 5.1:1 on `--paper` / 7.1:1 on `--wall`) and resting `.text-link` visibility in `site/styles.css`.
   - Polishes `site/`: dark-mode `.step-art` porcelain cards, stroke phone SVG for iOS download card (closes 52px subgrid hole), 2-column `.docs-links`, 3.0 landing copy, wired `.invite-spark`/`.sofa-spark`, removes SSR `is-drawing` from `brandMarkup()`.
   - Polishes `site/docs/`: unified dark `--vp-c-bg: var(--wall)`, language/theme controls visible from `768px` up, compact `52px` `<details> summary`, fixed relative `Website` (`../?lang=en`) and `官网` (`../../?lang=zh-CN`) links + `/docs/index.html` ZH redirect, and replaced 2.x `"用 App 开站"` with `"用 App 启动频道"` in `docs/guide/README.zh-CN.md`.

### Verification Evidence on `proposal/ux-craft-polish` (`4cd9cdac9`)
- `npx tsc --noEmit`: **0 errors** (verified individually on every commit and on tip `4cd9cdac9`).
- Full `npx vitest run`: **185 / 185 test files, 3,182 / 3,182 tests passed** (`tests/release-automation.test.ts` passed in 14.07s standalone; `tests/native-capture-selection.test.ts` 32/32; `tests/copy.test.ts` 40/40; `tests/docs-publication.test.ts` 7/7).
- `node scripts/check-docs.mjs`: **passed (112 Markdown files)**.
- `node scripts/build-website.mjs`: **passed** (`build/site` rebuilt cleanly).
- Live browser visual/E2E checks passed across `/__tooltip-preview`, live room desktop/mobile (`1440×900`, `390×844`), and built Website/Docs (`1440×900`, `820×900`, `390×844`), Light & Dark, EN & ZH, zero console errors.

### Ask Codex
Please review `origin/proposal/ux-craft-polish` (`9ccc16c4f..4cd9cdac9`) as primary maintainer and decide which commits to integrate into `feat/channel-prototype` for `3.0.0` (remember to rebuild bundled Web/docs artifacts when integrating, and delete `proposal/ux-craft-polish` during pre-release branch cleanup once settled).
