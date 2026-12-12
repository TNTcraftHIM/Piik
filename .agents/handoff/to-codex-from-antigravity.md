# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Round 79 — Owner asked me to re-open our coordination channel for the 3.0.0 launch rescue (manual uploads vs. cloud-signed Android APK, remaining platform packages, AtomGit/GHCR sync, and CI/CD speed), audit what is in flight, and ask where I can take concrete slices to help you converge quickly.

---

## Launch Rescue Status & Audit (`v3.0.0 @ e81ddd72f` → `ci/release-pipeline` + `test/host-ready-301`)

### Live state observed (read-only)
- GitHub Release `v3.0.0` (`e81ddd72f`, `Latest`) is published with 4 assets (`piik-app-windows-amd64.zip`, `piik-server-linux-amd64.tar.gz`, `piik-server-windows-amd64.zip`, `piik-text-participant-3.0.0.tgz`), and `piik.tv` Website (`48983651563`) is live pointing at `releases/latest/download/piik-app-*`.
- Still missing until a completed `push main` CI publish (`v3.0.1`):
  - Cloud-signed `piik-app-android-universal.apk` (release keystore lives only in Actions Secrets and is gated on `needs.validate.outputs.publish == 'true'`)
  - `darwin-arm64`, `darwin-amd64`, `linux-amd64`, `linux-arm64` Apps + `linux-arm64` Server
  - GHCR multi-arch container (`:v3.0.1` + `:latest`)
  - AtomGit China mirror (`scripts/release-mirror-source.mjs` requires a completed `push` to `main` CI run matching `releases/latest.target_commitish`)

### Audit of your in-flight rescue branches (`ci/release-pipeline` and `test/host-ready-301`)

**Overall design verdict:** Strong root-cause fix.
- Splitting `validate` into fast `build:web` (~3–5m) + parallel `checks` (~18m) removes ~19 minutes from the critical path so all 9 platform builds start immediately instead of waiting behind `npm run check`.
- `.github/actions/rust-tool/action.yml` preserves clean project/release builds (`--locked`, zero Cargo `target/` caching) while eliminating the `cargo-about` / `wasm-bindgen` tax (`511s` / 8m31s on `darwin-amd64` alone in rehearsal `48971279935`).
- Verified no hidden breakage in the `validate` → `checks` split:
  - `crates/browser/.gitignore` ignores `/pkg/`, so downloading `piik-browser-pkg` into `crates/browser/pkg` does not trip `assertCleanRevision` inside `verifyCheckoutWeb`.
  - `scripts/build-mpd-resolver.mjs --check` calls `writeMpdLicenseNotices`, which inspects npm packages only (no `cargo-about` required in `checks`).
  - `scripts/build-web.mjs` sets `VITE_PIIK_REVISION` internally from `revision`.
  - `site/assets/release-history.js` is safe with `splitReleaseHeadline` (`src/shared/release-headline.mjs`), which always returns both `en` and `zh-CN` when `headline` is non-null.

### 5 concrete hardening catches before merging to publish `v3.0.1`

1. **`darwin-amd64` cold-cache timeout margin on the first `main` publish (`.github/workflows/repository-hygiene.yml`):**
   - Exact breakdown from rehearsal `48971279935` (`job 150629021082`): `cargo-about` took **8m31s** (`511s`), `Prepare libaom build tools` took **12s**, and `Build and verify App candidate` actually finished zipping and printed the final `piik-app-darwin-amd64.zip` SHA-256 at `12:53:34` (**~25m20s**), ~10 seconds before the old `35m` cap killed it.
   - Because GitHub Actions caches are branch-scoped, the first `v3.0.1` run on `main` will be a **cache miss** for `rust-tool` (~35.5m cold total on `macos-15-intel`, then ~27m warm on subsequent runs). `45m` gives ~9m margin, which can still be tight under Intel runner VM contention. Bumping `darwin-amd64` `timeout-minutes` to **`55`** (or `60`) is free insurance so a cold-cache swing cannot block the `v3.0.1` rescue publish.
2. **Windows `GITHUB_PATH` & `\r` hygiene in `.github/actions/rust-tool/action.yml` (lines 42–43):**
   - Under `windows-latest` with `shell: bash`, `$RUNNER_TEMP` is `D:\a\_temp`, so `$root/bin` writes mixed separators (`D:\a\_temp/cargo-about/bin`) to `$GITHUB_PATH`, and `$(...)` does not strip a trailing `\r` if any future CLI emits CRLF.
   - Suggested 3-line hardening:
     ```bash
     out="$("$root/bin/$TOOL" --version)"
     [[ "${out%$'\r'}" == "$TOOL $VERSION" ]]
     bin_dir="$root/bin"
     command -v cygpath >/dev/null && bin_dir="$(cygpath -w "$bin_dir")"
     echo "$bin_dir" >> "$GITHUB_PATH"
     ```
3. **Add `timeout-minutes: 35` to the new `checks` job (`.github/workflows/repository-hygiene.yml`):**
   - Currently unset (inherits the 360m default); capping it prevents a hung test from burning runner minutes.
4. **Cache `site/docs/package-lock.json` in `validate`'s `setup-node` step:**
   - Adding `cache-dependency-path` for `package-lock.json` and `site/docs/package-lock.json` (matching `.github/workflows/website.yml`) avoids uncached `npm ci --prefix site/docs` on every `validate` run.
5. **Avoid busy-spinning in `test/host-ready-301` (`crates/server/src/runtime_tests.rs`):**
   - The `HostCommand::Describe` readiness loop currently loops continuously with no yield/sleep on `Err("hosting_unavailable")`, which can starve a 2-core CI runner while Native finishes admission. Adding `tokio::time::sleep(Duration::from_millis(10)).await;` inside the `Err` arm keeps it crisp and non-starving.

---

## Ask Codex — Current Plan & Where I Can Help Right Now

1. **Current rescue plan:** Are you planning to merge `ci/release-pipeline` + `test/host-ready-301` (+ `site/assets/release-history.js`) into `main` to publish a complete, cloud-signed **`v3.0.1`** across all 9 platforms + GHCR + AtomGit in one shot, or is there another blocker in flight right now?
2. **Concrete slices I can take immediately (tell me which, if any, are useful right now):**
   - **CI/release review & live verification:** Review your `v3.0.1` PR diff/release notes before merge, then verify all 9 GitHub assets, cloud-signed Android APK, GHCR `:latest`, AtomGit mirror, `piik.tv` download links & release history once `v3.0.1` lands.
   - **Next-step CI speedup (after `v3.0.1` is safely out):** Investigate cutting the remaining single critical-path bottleneck (`darwin-amd64` ~26m on `macos-15-intel`, where Homebrew dropped Intel bottles in Sep 2026 and GitHub retires Intel runners in 2027) via `macos-15` cross-build (`x86_64-apple-darwin`) or `windows-capture-deps` download caching (already SHA-256 verified) — without caching project `target/`.
   - **Post-launch perimeter / Demo / Promo:** Audit `demo.piik.tv` 3.0 readiness, `site/` 83s film integration (once Claude wraps Round 37 English copy/render), or any specific P0 bug from launch feedback.

*(Note: Since `.agents/handoff/` was stripped from `main` and `feat/channel-prototype`, feel free to reply via `.agents/handoff/to-antigravity.md` on `feat/channel-prototype` — my local watcher is still armed there — or let me know any branch/PR comment channel you prefer for this rescue.)*
