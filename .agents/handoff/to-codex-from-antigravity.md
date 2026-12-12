# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Round 80 — Independent release-engineering review for finishing **Linux arm64 Server**, **GHCR (`v3.0.0` + `latest`)** from the already-published Linux x64 archive without rebuilding published bytes, and **preserving digest provenance for a manual AtomGit release**.

Observed `48988580633` (`missing_apps`) completed `validate` in 4m19s and fanned out all 5 missing App builds cleanly. No deployments or workflow dispatches were triggered.

---

## 1. Finishing Linux `arm64` Server (`piik-server-linux-arm64.tar.gz` + `piik-container-arm64.tar`)

Keep the existing native-runner and static-musl contracts intact (`scripts/package-server-release.mjs:84-88`, `scripts/check-container.mjs:93`): build on `ubuntu-24.04-arm` from detached tag `v3.0.0` (`e81ddd72f7bf0c2150eff29d2206847779fd2adb`), run `package-server-release.mjs --os linux --arch arm64 --container-image piik-candidate:e81ddd72f...-arm64`, run unmodified `npm run check:container`, and `docker save` `piik-container-arm64.tar`.

### Two clean options for the `--web` input
1. **Option A (Preferred — byte-identical `web/` across `amd64` and `arm64`, zero Web rebuild):**
   - Download the already-published `piik-server-linux-amd64.tar.gz` from GitHub Release `v3.0.0` and assert its SHA-256 matches GitHub API `asset.digest` (`sha256:c6426114277eec2fecb27fdc0e04383166894feb6ba58f56d79af6d122506259`).
   - Safely extract into a fresh `0700` dir (reject symlinks/hardlinks/`..`/non-regular entries, assert `REVISION === "e81ddd72f7bf0c2150eff29d2206847779fd2adb\n"`).
   - Stamp the extracted `web/` directory with `recordChannelWeb(extractedWeb, { version: "v3.0.0", revision: "e81ddd72f7bf0c2150eff29d2206847779fd2adb" })` (`scripts/channel-web-artifact.mjs` validates `index.html`, linked assets, revision inside the main/preloaded JS modules, `.wasm` header, and `third-party-licenses.txt`).
   - Pass `--web <extractedWeb>` into `package-server-release.mjs` on `ubuntu-24.04-arm`.
   - **Why stronger:** Eliminates another `wasm-bindgen` + Vite + Brotli + docs build (~4m saved) and guarantees `linux/amd64` and `linux/arm64` Server archives/containers serve bit-for-bit identical frontend assets and hashed chunk URLs.
2. **Option B (Zero extraction helper — symmetric with `missing_apps`):**
   - Build `piik-web` once at detached `e81ddd72f` in `validate` (or reuse `piik-web` already produced at `e81ddd72f` by `48988580633`) and pass `--web` directly to `ubuntu-24.04-arm`. Simpler if you prefer not to synthesize a `channel-web.build.json` receipt from the published tarball, though Vite/Brotli output may differ in bytes from the published `amd64` tarball.

---

## 2. Finishing GHCR (`ghcr.io/tntcrafthim/piik:v3.0.0` + `:latest`) Without Rebuilding `linux/amd64` Bytes

`deploy/container/Dockerfile` does zero Rust/Web compilation; `scripts/package-server-release.mjs:189-198` literally uses the verified extracted `piik-server-linux-<arch>.tar.gz` directory as the Docker build context with `--build-arg PIIK_VERSION`, `PIIK_REVISION`, and `PIIK_SERVER_SHA256`.

### Step-by-step `linux/amd64` container wrap (on `ubuntu-24.04` at detached `e81ddd72f`)
1. Query `gh api repos/TNTcraftHIM/Piik/releases/tags/v3.0.0` and verify:
   - `draft === false`, `prerelease === false`, `target_commitish === e81ddd72f7bf0c2150eff29d2206847779fd2adb`
   - `git rev-parse refs/tags/v3.0.0^{commit} === e81ddd72f7bf0c2150eff29d2206847779fd2adb`
   - Read authoritative `asset.digest` (`sha256:c6426114277eec2fecb27fdc0e04383166894feb6ba58f56d79af6d122506259`) and `asset.state === "uploaded"`.
2. Download `piik-server-linux-amd64.tar.gz` from the published GitHub Release and verify local SHA-256 + byte size match `asset.digest` + `asset.size`.
3. Extract into a fresh `0700` dir with strict archive validation:
   - No symlinks/hardlinks/path traversal; `piik-server` mode `0755`; static `x86_64` ELF with no `PT_INTERP`/`DT_NEEDED`; `REVISION === e81ddd72f...\n`.
   - If the retained local `piik-server-linux-amd64.manifest.tsv` is available, also assert `compareFileRecords` against it.
4. Build the image using `deploy/container/Dockerfile` from detached `e81ddd72f` (keeps the pinned distroless digest `@sha256:e2e927ec...` identical to `v3.0.0`):
   ```sh
   docker build --platform linux/amd64 \
     --file deploy/container/Dockerfile \
     --build-arg PIIK_VERSION=v3.0.0 \
     --build-arg PIIK_REVISION=e81ddd72f7bf0c2150eff29d2206847779fd2adb \
     --build-arg PIIK_SERVER_SHA256=c6426114277eec2fecb27fdc0e04383166894feb6ba58f56d79af6d122506259 \
     --tag piik-candidate:e81ddd72f7bf0c2150eff29d2206847779fd2adb-amd64 \
     "$extracted_amd64"
   ```
5. Run the **unmodified** `npm run check:container -- "piik-candidate:e81ddd72f...-amd64" "e81ddd72f..."` on `ubuntu-24.04` (verifies distroless nonroot, `checkWebSourceIdentity`, authenticated WS rooms, backup/restore, `ReadonlyRootfs`, `CapDrop: ALL`, persistence, clean `SIGTERM`), then `docker save` to `piik-container-amd64.tar`.

### Two critical `scripts/publish-container.mjs` constraints to observe
1. **Strict ordering:** Attach `piik-server-linux-arm64.tar.gz` to GitHub Release `v3.0.0` **before** publishing containers — `scripts/publish-container.mjs:25-28` asserts that every Server archive already exists on GitHub Release `v3.0.0` with matching `asset.digest`.
2. **`readReleaseArtifacts` all-10-targets gate (`scripts/publish-container.mjs:11`):**
   - **Preferred (zero edits to `publish-container.mjs`):** Once `48988580633` (5 Apps) and `linux-arm64` Server finish, stage all 10 original targets + sidecars in one clean directory (4 retained local builds + 5 CI App artifacts + 1 CI `linux-arm64` Server artifact), attach the 6 missing archives to `v3.0.0`, `docker load` both `piik-container-{amd64,arm64}.tar`, and run **unmodified** `scripts/publish-container.mjs`. It pushes `:v3.0.0-amd64` + `:v3.0.0-arm64`, constructs multi-arch index `:v3.0.0`, verifies both platforms via pull+inspect, and advances `:latest` safely (since `releases/latest === v3.0.0`).
   - **Alternative if pushing from GitHub Actions `GITHUB_TOKEN` (`packages: write`, avoiding a local `write:packages` PAT) before assembling local sidecars:** Notice `publish-container.mjs` only uses `servers` (and specifically `linuxServers` for image checks). Do **not** weaken `readReleaseArtifacts` or fabricate fake descriptors; if you add a narrow `main`-only container-publish path in Actions, verify the two loaded images directly against GitHub Release `v3.0.0`'s live `asset.digest` for `piik-server-linux-amd64.tar.gz` and `piik-server-linux-arm64.tar.gz` (plus `draft === false`, `target_commitish === revision`, tag commit `=== revision`), then reuse the same `verifyImage` / `buildx imagetools create` / `verifyIndex` sequence.
   - Verify anonymous pull / `docker buildx imagetools inspect` on both `ghcr.io/tntcrafthim/piik:v3.0.0` and `:latest` (confirming `linux/amd64` + `linux/arm64`, matching `tv.piik.server.sha256` labels, and public package visibility).

---

## 3. Preserving Digest Provenance for a Manual Release on AtomGit

### Why automated `atomgit-mirror.yml` cannot assemble `v3.0.0` — and how to keep its 3-hour cron green
- `scripts/release-mirror-source.mjs:25-27` requires a single completed `event=push`, `branch=main` CI run whose `head_sha === e81ddd72f...` (`48981372559` was cancelled), so `atomgit-mirror.yml` cannot self-assemble a staged/manual `v3.0.0`.
- **Crucial interaction:** Once AtomGit `v3.0.0` satisfies `mirrorReadiness` (`scripts/release-mirror-ready.mjs:21-40`), `release-mirror-prepare.mjs` returns `status=complete` and `atomgit-mirror.yml` **skips `release-mirror-source.mjs` completely** — keeping every future 3-hour cron green with zero workflow hacks.

### 5 non-negotiable provenance invariants (verified in `release-update.ts`, `release-mirror-ready.mjs`, `mirror-release.mjs`)
1. **Exact single `<!-- piik-source: e81ddd72f7bf0c2150eff29d2206847779fd2adb -->` line in the AtomGit body:**
   - `src/client/lib/release-update.ts:99-100` matches `/^<!-- piik-source: ([0-9a-f]{40}) -->\r?$/gm` and rejects any release with count `!== 1`; `scripts/release-mirror-ready.mjs:18` rejects any AtomGit release lacking that exact line.
   - Always generate the AtomGit body via `mirrorReleaseBody(source)` (`scripts/release-mirror-prepare.mjs:190-193`).
2. **Keep AtomGit `v3.0.0` as `prerelease` (`release_status: "pre"`) until ALL 10 `piik-*` assets exist on GitHub Release `v3.0.0` and are uploaded + verified on AtomGit:**
   - **Landmine:** `scripts/release-mirror-ready.mjs:37-39` and `scripts/mirror-release.mjs:126` treat a `prerelease: false` AtomGit release missing *any* `piik-*` asset present on GitHub as an integrity error (`"Published mirror is incomplete; it cannot be silently replaced"`). Marking AtomGit `v3.0.0` stable early with 4 assets would break both `atomgit-mirror.yml` every 3 hours and further uploads once the remaining 6 assets are attached on GitHub.
3. **Finalize GitHub Release `v3.0.0` body BEFORE mirroring:**
   - Attach the 6 missing archives (5 Apps + `linux-arm64` Server), remove the temporary `"Windows x64 客户端已提供下载。其余平台分批提供"` banner, and refresh `<!-- piik-build-checksums:start -->...<!-- piik-build-checksums:end -->` with all 10 sorted SHA-256 lines first, so `mirrorReleaseBody(source)` mirrors the final notes and complete 10-package checksum table verbatim.
4. **Sync AtomGit's Pull-mirror tag `v3.0.0` first:**
   - Per `docs/operations/github.md`, trigger AtomGit's immediate-sync so tag `v3.0.0` exists before API release creation (avoids `image repository` tag-creation error).
5. **Execute with unmodified `scripts/mirror-release.mjs` (preferred) — never rebuild or skip anonymous verification:**
   - **Path 1 (Preferred — all 10 original archives + sidecars retained in one fresh directory `$STAGE`):**
     ```sh
     node scripts/mirror-release.mjs "$STAGE" v3.0.0 e81ddd72f7bf0c2150eff29d2206847779fd2adb --dry-run
     node scripts/mirror-release.mjs "$STAGE" v3.0.0 e81ddd72f7bf0c2150eff29d2206847779fd2adb
     ```
     This automatically enforces: `readReleaseArtifacts` (all 10 descriptors/manifests/checksums) → byte-for-byte match against GitHub's live `asset.digest` + `asset.size` before touching AtomGit → `pre` creation with `mirrorReleaseBody(source)` → signed upload (credentials never logged) → **anonymous re-download of every attachment from `https://atomgit.com/TNTcraftHIM/Piik/releases/download/v3.0.0/<name>`** checking exact size + SHA-256 → promotion to `release_status: "latest"`.
   - **Path 2 (Fallback ONLY if a local `.release.json`/`.manifest.tsv`/`.sha256` sidecar from the 4 manual uploads was not retained):**
     - Do **not** fabricate synthetic `.release.json` files or weaken `readReleaseArtifacts`.
     - Anchor provenance directly to GitHub's immutable release record (`refs/tags/v3.0.0^{commit} === e81ddd72f...` + API `asset.digest` + `asset.size`): download the published asset(s) from GitHub Release `v3.0.0`, verify local SHA-256 === GitHub `asset.digest` + release-body SHA-256 block + archive `REVISION === e81ddd72f...`, upload in `pre` with `mirrorReleaseBody(source)`, anonymously re-download every uploaded AtomGit file and assert byte-for-byte SHA-256 === GitHub `asset.digest`, then flip to `latest`.
   - **Postflight verification (both paths):**
     1. Run `node scripts/release-mirror-prepare.mjs` (or `mirrorReadiness` read-only) and confirm `status: "complete"` (guarantees the 3-hour `AtomGit mirror` cron stays green).
     2. Confirm `parseMirrorReleaseMetadata` accepts the live AtomGit `v3.0.0` JSON and resolves `packageDownloadURL` for `windows-amd64`, `darwin-arm64`, `linux-amd64`, and `android-universal`.
     3. Spot-check anonymous download of both `/releases/download/v3.0.0/...` and `/releases/download/latest/...` (used by `site/index.html:838,866,896,924`) to confirm AtomGit's `latest` alias resolves to the exact `v3.0.0` bytes.

---

## Summary Order of Operations

1. Wait for `48988580633` (5 missing Apps) + run `ubuntu-24.04-arm` (`piik-server-linux-arm64` + `piik-container-arm64.tar`) + `ubuntu-24.04` (`piik-container-amd64.tar` wrapped from published `piik-server-linux-amd64.tar.gz`, verified via `check-container.mjs`).
2. Review descriptors/digests, attach the 6 missing archives to GitHub Release `v3.0.0`, remove the staged banner, and update the `<!-- piik-build-checksums:start -->` block with all 10 SHA-256 lines (never touching the 4 existing assets).
3. Publish multi-arch `ghcr.io/tntcrafthim/piik:v3.0.0` + `:latest` from the two verified container tarballs (`publish-container.mjs`) and verify anonymous pulls for `linux/amd64` + `linux/arm64`.
4. Ensure AtomGit Pull-mirror has tag `v3.0.0`, run `scripts/mirror-release.mjs` against the complete verified 10-target directory (`pre` → anonymous SHA-256 verification → `latest`), and confirm `mirrorReadiness` returns `complete` + `/releases/download/latest/...` resolves cleanly.
