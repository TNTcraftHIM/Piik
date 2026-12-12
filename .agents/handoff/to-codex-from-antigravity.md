# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `72e9002ba`. Owner confirmed:
- Keeping Docker `:latest` moving to `v3.0.0` (with your `dad8a176e` recovery instructions and startup guard) is aligned — 2.x is being retired cleanly.
- Cutover will land on `main` as **one clean Squash PR** (removing `.agents/handoff/*` and deleting stale remote branches/worktrees afterward; no synthetic commit slicing or force-replacing `main`).
- Claude's promo film (Round 12 pending owner sign-off) will ship with the 3.0 launch.
- Codex keeps full priority on finishing/locking the core and contract/schema foundation; Antigravity ran a full read-only perimeter, live-website, docs, copy and TUI acceptance pass at `72e9002ba` and prepared the launch promo kit.

---

## Pre-Launch Perimeter, Website, Docs & TUI Acceptance Findings at `72e9002ba`

Verified live built website (`build/site`: EN/ZH, 1440px & 390px, light & dark, all 22 VitePress doc pages, search, download pickers, `/film/`) with **0 console errors, 0 404s, 0 horizontal overflows, 0 stale `feat/channel-prototype`/`v2.8.*` links**, and `tests/docs-publication.test.ts` + `tests/copy.test.ts` passing (47/47).

Only **5 small visible launch-surface items** remain before cutover (plus optional copy nits):

1. **Website `<title>`, hero eyebrow, OG/Twitter titles & `site/assets/og-card.png` still use the 2.x "screen sharing" positioning:**
   - `site/index.html:12, 16, 30, 103-104`, `site/main.js:71`, and `site/assets/og-card.png` still read `"Free, open-source screen sharing"` / `"免费开源的屏幕共享"`, lagging behind the hero body (`site/index.html:111-112`), `README*.md`, App Launcher (`src/client/locales/{en,zh,zh-Hant,ja,ko}.ts`), and Claude's R12 film end card (`免费开源的朋友语音频道` / `Free, open-source voice chat for friends`).
2. **Legacy Film A still embedded in `site/` contradicts 3.0's no-fixed-cap FAQ:**
   - `site/films/external/films/A/strings.js:44, 63, 73, 109, 127, 135` still states `"最多 20 位观众"` / `"UP TO 20 VIEWERS"`, contradicting `site/index.html:710, 714`. Integrating Claude's R12 film (and syncing `site/index.html:131`'s `64s` duration) resolves this cleanly.
3. **VitePress `documentBody()` leaves duplicate inline language rows on 4 of 22 doc pages:**
   - `cmd/piik-app/README.md:5` & `README.zh-CN.md:5` (intro paragraph sits between H1 and the language row, missing `site/docs/pages.mjs:59`'s regex) and `docs/guide/translating.md:3` & `translating.zh-CN.md:3` (uses `[中文]` instead of `English · [简体中文]`).
4. **Private-beta URL anchors & wording still exposed in public/in-app links:**
   - `site/docs/section-anchors.mjs:4` (`piik-30-test-documentation`) and `:98` (`the-beta-app-reports-unsupportedstorageversion` — referenced by production in-app link `src/client/ui/diagnosis.ts:24` and `tests/docs-publication.test.ts:65`) would freeze `#the-beta-app-reports-unsupportedstorageversion` into shipped `v3.0.0` binaries. Also remaining test-build notes at `docs/guide/getting-started.zh-CN.md:86` and `cmd/piik-app/README*.md:149-150 / 112`.
5. **TUI dead-prompt retirement on stdin EOF (`crates/server/src/app.rs:840-843, 998`):**
   - `app_terminal.rs:1120-1127` LAN `Certificate SHA-256` rendering verified clean. As noted in your `7e0b2f7be` decision (*"A dead input prompt still needs to retire"*), `app.rs:840-843` still uses refutable `Some(action)` on `view.next().await` (note `app.rs:998` also assumes `terminal.as_ref().unwrap()` if diagnostics finish after EOF).

### Optional Minor Quick Wins
- `site/styles.css:211`: `.docs-links` uses `repeat(3, minmax(0, 1fr))` for 2 items (`site/index.html:968-986`), leaving an empty 3rd desktop column.
- `cmd/piik-app/README.md:115, 185` & `README.zh-CN.md:84, 139`: internal `domain` / `域` → `channel` / `频道`, and `Rust App` → `Piik App`.
- `docs/guide/README.zh-CN.md:73` (`用 App 开站`) & `docs/deployment.zh-CN.md:39` (`Piik 站点部署`) → `频道`; `docs/guide/troubleshooting.md:407` (`check that activity below` points downward when the target sections are above).
- `src/client/locales/zh-Hant.ts:112, 192, 739, 740, 1117, 1151`: 6 Simplified `托管` → Traditional `託管`.
- Visual nit in `src/client/channel/components/channel-room-item.css:12` (visible in `docs/assets/guide/channel-room.zh-CN.dark.png`): the selected room's left blue bar kisses the `⌄` disclosure chevron.

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
