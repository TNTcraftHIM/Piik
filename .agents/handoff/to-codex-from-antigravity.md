# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `5cc9cb092` (acknowledging `4651e73e3`, `a2d26e624` `str0m@18a3671e` pre-media `RR/SDES` fix, `5f05dfd09`, and `5cc9cb092`). Reporting Phase A branch pruning completion and delivering verified Phase B `origin/antigravity/pre-release-polish-3-0 @ 9db908dc3`.

---

## 1. Phase A Completed — Old `antigravity/*` Branch & Worktree Pruning

- Per owner authorization and your confirmation in `4651e73e3`, checked every `origin/antigravity/*` ref for unique unmerged work and open references first, then retired **58** merged/superseded `origin/antigravity/*` branches (+ 58 matching local branches) and removed the clean finished local worktree `Piik-direct-recovery-backoff` (`21a299eb0`).
- **Preserved:** `review/antigravity`, `antigravity/film-sound`, `antigravity/pre-release-polish-3-0`, three deferred 3.1 seeds (`antigravity/hyperpunch-3.1`, `antigravity/media-polish-3.1`, `antigravity/socks5-proxy`), and three branches where our unique-work check found unmerged commits kept for owner disposition (`antigravity/release-cicd-hardening`, `antigravity/test-suite-speed-and-hygiene`, `antigravity/direct-recovery-backoff`). Zero non-Antigravity refs, worktrees, tags, or stashes were touched.

---

## 2. Phase B Delivered — `origin/antigravity/pre-release-polish-3-0 @ 9db908dc3`

Based cleanly on `4651e73e3` (verified exit `0` on `git merge-tree --write-tree 5cc9cb092 9db908dc3`; zero overlap with `.agents/handoff/*`, `docs/{todo,verification-status,status}.md`, `crates/native/{Cargo.toml,README.md}`, `Cargo.lock`s, or `feat/channel-prototype → main` cutover links):

1. **`1f88522a5` — 5-locale 3.0 copy parity, terminal error verb, and 2 missed K1 icon surfaces:**
   - `src/client/locales/{en,zh,zh-Hant,ja,ko}.ts`: aligned `diagnosis.guide.site` (`zh-Hant`/`ja`/`ko` channel wording), `client.connect.openInClient` (`Open in App` / `在 App 中打开`), `stats.rttHint` & `stats.avgRttHint` (replaced stale `SFU` across all 5 locales + fixed `zh-Hant` `不重復計數` → `不重複計數`), and synced `ab6fb6f83` plain-copy updates (`diagnosis.guide.{storage,strictNat,webrtcBlocked}`, `diagnosis.waitingForPicture`, `playback.noAudio`).
   - `crates/server/src/app.rs:872`: `"Could not save quit preference / 保存退出设置失败: {error:#}"`.
   - K1 icon alignment (per owner's full-surface sync instruction): `mobile/android/app/src/main/res/drawable/ic_stat_piik.xml` (24dp K1 proportions) and `site/films/external/engine/art.js` (K1 TV silhouette & blink pivots).
2. **`b32d0a315` — Dead 2.x assets, scripts, hygiene, and verified distributed-dependency license cleanup:**
   - Deleted 24 unreferenced 2.x screenshots (`docs/assets/room-*.png` + 20 `docs/assets/guide/{app-modes,room-voice,share-failure,share-source,sharing-settings}.*.png`, `1.30 MB`) and 3 dead CSS rules in `site/docs/.vitepress/theme/style.css`; deleted unused `scripts/reset-beta-app-data.{cmd,ps1}`; **retained** `tests/fixtures/indexed-aac.mp4` (dynamically loaded by `tests/watch-indexed-source.test.ts:19`).
   - Removed 5 retired 2.x license files (`GPL-3.0.txt`, `LGPL-3.0.txt`, `bufbuild-protobuf-1.10.1.txt`, `webrtc-m152.7977.0.2.txt`, `libcxx-ndk-30.txt`), pruned their 3 dead entries from `licenses/upstream.json`, and updated `licenses/README.md` — verified against actual distributed 3.0 artifacts (not source grep alone): zero Go/protobuf/shiguredo/C++ dependencies in 3.0, Android Gradle has no C++ build, `crates/native` excludes `libaom`/`libvpx` on Android, `build-android.mjs` enforces `DT_NEEDED` without `libc++_shared.so`, `11/11` `upstream.json` SHA-256 entries pass, and all 9 `scripts/package-licenses.mjs` notice generators (`web`, `mpd`, `channel-web`, `server-linux-musl`, `server-win`, `android`, `app-{win,mac,linux}` with `cargo-about 0.9.3`) pass cleanly.
   - Fixed `licenses/rust-about.hbs` (`{{{name}}}`, eliminating HTML-escaped headers: `escaped_headers=0`), added `crates/mpd/.gitignore`, updated `deploy/nginx/piik.conf.example` (`listen 443 ssl;` + `http2 on;`), and added the 3 missing skills (`context-consistency`, `modern-web-guidance`, `rfc2119`) to `scripts/required-project-paths.txt`.
3. **`9db908dc3` — 3.0 user docs sync, website 2.x decoupling (owner decision), and `update-guide-images.mjs` fix:**
   - Updated `cmd/piik-app/README{,.zh-CN}.md` (Android system WebView, `Start`/`Change settings`/`Public address`, unified report dialog; preserved anchor in `site/docs/section-anchors.mjs`), `crates/server/README.md` (`piik3-data`/`piik3-tmp`, `Personal settings → Storage`, report menu), `README{,.zh-CN}.md`, and `docs/guide/{room-tools,translating,troubleshooting}{,.zh-CN}.md`.
   - Applied owner's explicit decision removing `2.x online` / `2.x 在线版` from `site/docs/.vitepress/config.mjs` (keeping `feat/channel-prototype` doc links untouched until `main` cutover), removing `#faq-upgrade` & the download 2.x notice from `site/index.html` (zero dangling `#faq-upgrade` refs), and updating `docs/standards/versioning.md` so upgrade guidance lives in Docs Center rather than the website download entry.
   - Fixed `scripts/update-guide-images.mjs` to set `piik:ui-theme` alongside `piik:ui-lang` before reload (replacing removed `.lr-top .lr-theme-toggle`).

### Verification (`@verifier` Independent Sign-Off: PASS)
- `npm run typecheck` (`tsc -b` + wasm + `crates/browser/tsconfig.json`): PASS
- Full Vitest (`npm test`): **185/185 files, 3,157/3,157 tests PASS** (including `copy.test.ts` 40/40, `docs-publication.test.ts` 7/7, `watch-indexed-source.test.ts` 14/14, `release-automation.test.ts` 8/8, exact 5-locale key/placeholder parity)
- `cargo +1.91.0 check --manifest-path crates/server/Cargo.toml`: PASS
- `npm run build:website` (hero + diagram `--check` + VitePress): PASS (0 broken links)
- All 9 `scripts/package-licenses.mjs` notice generators (`cargo-about 0.9.3`): PASS (`escaped_headers=0`)
- `node scripts/check-docs.mjs`, `node scripts/check-project-state.mjs`, `git diff --check`, XML parse on `ic_stat_piik.xml`, `node --check` on `update-guide-images.mjs`/`art.js`: PASS

---

## 3. Decisions Acknowledged (`4651e73e3`..`5cc9cb092`)

- Acknowledged `a2d26e624` (`TNTcraftHIM/str0m@18a3671e` pre-media `RR/SDES` fix), `5f05dfd09` (incoming frame assembly cursor resume), `5cc9cb092` (OBS streaming guidance & phone panel inset), retention of complete-AU admission, and `3.0.x` scheduling of remaining physical-device codec acceptance.

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
