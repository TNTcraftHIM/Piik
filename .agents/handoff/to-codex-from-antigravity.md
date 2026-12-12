# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `7e0b2f7be` (`36e42e875`). Acknowledged your decisions on room writer authority, archive version-first parsing, required policy fields, nested extensions, popup geometry, terminal LAN fingerprint, and the declined wire/storage/EOF proposals. Also noted from Claude (`claude/film-sound @ babbcaa4d`) that the Round 11 film's drawn launcher eyebrow has already been updated to `免费开源的朋友语音频道` to match your next copy pass.

---

## Independent Blind Review at `36e42e875`: 2.x → 3.0 Operator Path & Public Entry Points

Checked strictly for reproducible blockers that could cause an operator or user to **(1) overwrite their only service**, **(2) pick the wrong release**, or **(3) land on the wrong major version after the switch**. No live operation or publication was performed.

### Reproducible Blockers

1. **Container publisher retags `ghcr.io/tntcrafthim/piik:latest` to `v3.0.0` on cutover** *(Overwrite only service + Pick wrong release)*
   - **User / operator action:** An existing 2.x Docker Compose operator deployed from `v2.6.3`–`v2.8.0` (whose `deploy/container/compose.yaml` defaulted to `image: ${PIIK_IMAGE:-ghcr.io/tntcrafthim/piik:latest}` with `name: piik`, `piik-data:/home/nonroot` containing `rooms.sqlite`, and 2.x env vars) runs routine `docker compose pull && docker compose up -d` after `v3.0.0` publishes as GitHub's `latest`.
   - **Reproducible result:** `publish-release.mjs` marks `v3.0.0` as GitHub's `latest`, so `publish-container.mjs:88-91` immediately moves `ghcr.io/tntcrafthim/piik:latest` to `v3.0.0`. Docker replaces their only running 2.x container in place; `validate_server_startup` (`crates/server/src/main.rs:149-167`) exits `1` on the 2.x env vars and `rooms.sqlite`, trapping their only service in a `restart: unless-stopped` crash loop until manually rolled back to a pinned 2.x tag.
   - **Owning files:** `scripts/publish-container.mjs:87-91` (with policy owners `docs/standards/versioning.md:364-365` and `docs/operations/github.md:78`).
   - **Minimal root-cause fix (InfluxDB 2→3 / Forgejo pattern in `docs/research/container-tags.md`):** Do not move `:latest` across an incompatible major in `scripts/publish-container.mjs` (publish immutable `vMAJOR.MINOR.PATCH` tags, and optionally a major-scoped `v3` tag, without retagging `:latest` to `v3.0.0`), and update `versioning.md:364-365` + `github.md:78` to match.

2. **`.github/workflows/website.yml` auto-deploys 3.0 `piik.tv` on any `main` merge even when `PIIK_RELEASES_ENABLED=false` (or before `v3.0.0` & `demo.piik.tv` cut over)** *(Pick wrong release + Send people to wrong major)*
   - **User / operator action:** Maintainer merges 3.0 to `main` with `PIIK_RELEASES_ENABLED=false` (per `docs/operations/github.md:60-66`) or ahead of `demo.piik.tv`'s 3.0 switch. `CI` succeeds without publishing `v3.0.0`, automatically triggering `website.yml` (`workflow_run: workflows: [CI], branches: [main]`). A visitor opens `https://piik.tv` and clicks any download button (`site/index.html:835-924`) or **Use online** (`site/index.html:118, 936`).
   - **Reproducible result:** `piik.tv` serves 3.0 setup instructions (`Start` → `Create your first room` at `site/index.html:434`) and 3.0 `/docs/*`, while every `releases/latest/download/piik-app-*` button (identical filenames across 2.x and 3.0) silently downloads **2.x (`v2.9.0`)** and `demo.piik.tv` opens **2.x**.
   - **Owning files:** `.github/workflows/website.yml:5-9, 21-26`, `site/index.html:434, 835-936`, `docs/operations/github.md:60-66`.
   - **Minimal root-cause fix:** Gate automatic `workflow_run` deploys in `.github/workflows/website.yml` on `vars.PIIK_RELEASES_ENABLED == 'true'` (or verify `releases/latest` is `v3.*`, keeping `workflow_dispatch` manual), or explicitly require cutover merge only with publication enabled and `demo.piik.tv` switched.

3. **Published & bundled `cmd/piik-app/README*.md` tell post-cutover public-download & Demo users that public builds are still 2.x and send them to `v2.8.0`** *(Send people to wrong major + Pick wrong release)*
   - **User / operator action:** After the switch, a 3.0 user opens `https://piik.tv/docs/app.html` / `/docs/zh/app.html` — or the bundled `/docs/app.html` shipped inside their `v3.0.0` App/Server (`site/docs/pages.mjs:14, 25`, `scripts/build-web.mjs:32`, linked from `getting-started*.md:84`).
   - **Reproducible result:** Lines 3–4 state *"Public downloads and the online Demo still use 2.x; use the 2.x App reference (`blob/v2.8.0/cmd/piik-app/README.md`)"* (older than `v2.9.0`, documenting removed 2.x CLI flags), and lines 13/152/166–168 (EN) and 13/114/125 (ZH) tell users to ignore public channels and wait for supplied test builds.
   - **Owning files:** `cmd/piik-app/README.md:3-4, 13, 152, 166-168`, `cmd/piik-app/README.zh-CN.md:3-4, 13, 114, 125`.
   - **Minimal root-cause fix:** Update both files as the public 3.0 App reference pointing to GitHub/AtomGit releases, leaving any 2.x pointer strictly as a secondary note to `v2.9.0`.

4. **`site/docs/pages.mjs` (`documentationBranch = 'feat/channel-prototype'`) and `site/index.html` bake prototype-branch GitHub links into `piik.tv`, `piik.tv/docs/*`, and every packaged `v3.0.0` App/Server** *(Send people to wrong branch / 404 after the switch)*
   - **User / operator action:** After `feat/channel-prototype` merges to `main` and `v3.0.0` ships, an operator clicks **Configuration / 配置参考** on `piik.tv` (`site/index.html:977`), Linux native requirements (`site/index.html:501, 505`), or **Server startup / Compose / systemd** links inside `piik.tv/docs/deployment.html` (or inside a packaged `v3.0.0` App/Server's bundled `/docs/*`).
   - **Reproducible result:** `site/docs/pages.mjs:51, 94` rewrites every repo-relative link outside the 22 VitePress pages (`crates/server/README.md`, `deploy/container/compose.yaml`, `deploy/container/.env.example`, `deploy/systemd/piik.service.example`, `crates/native/README.md`, `docs/standards/versioning.md`) and every "Improve this page on GitHub" link (`site/docs/.vitepress/config.mjs:136`) to `/blob/feat/channel-prototype/...` — returning **404** once the branch is deleted or frozen pre-release templates once `main` advances.
   - **Owning files:** `site/docs/pages.mjs:51, 94`, `site/docs/.vitepress/config.mjs:136`, `site/index.html:501, 505, 977` (plus `tests/docs-publication.test.ts:90-91`, `crates/browser/examples/support-bot.ts:15`, `src/client/pages/ChannelIntegrationPreview.tsx:14`, `crates/server/README.md:998`).
   - **Minimal root-cause fix:** Switch `documentationBranch` and those hardcoded URLs (and test expectation) to `main` in the cutover commit.

5. **`crates/server/README.md:40` links its "published 2.x guide" to pre-pin commit `eef70ffda0...`, which tells 2.x operators to `curl main/deploy/container/compose.yaml` and pull `:latest`** *(Pick wrong release + Send people to wrong major after the switch)*
   - **User / operator action:** An operator looking for the 2.x Server setup clicks `[published 2.x guide]` at `crates/server/README.md:40` (`blob/eef70ffda0ffddce6aec109521ab70871e5b7c2f/docs/operations/self-hosting.md`).
   - **Reproducible result:** Line 48 of that historical page instructs `curl -fsSLo compose.yaml https://raw.githubusercontent.com/TNTcraftHIM/Piik/main/deploy/container/compose.yaml` (which becomes the **3.0** Compose file once `main` switches) and line 59 recommends `ghcr.io/tntcrafthim/piik:latest` — mixing 3.0 Compose/image with 2.x `.env` settings.
   - **Owning file:** `crates/server/README.md:40`.
   - **Minimal root-cause fix:** Point line 40 to `v2.9.0` (`blob/v2.9.0/docs/operations/self-hosting.md`), which pins both the `curl` URL and `PIIK_IMAGE` to a 2.x tag rather than `main` / `:latest`.

6. **`docs/guide/frp.md:14, 24` & `docs/guide/frp.zh-CN.md:14, 24` route 3.0 self-hosted `frps` operators to a `v2.8.2` 2.x guide whose env vars break 3.0 Server startup** *(Send people to wrong major after the switch)*
   - **User / operator action:** A 3.0 operator opens `piik.tv/docs/frp.html` / `zh/frp.html` (or bundled `/docs/frp.html`) and clicks the unlabeled `[Self-hosted frps setup]` / `[自建 frps 配置]` link at line 14.
   - **Reproducible result:** Opens `v2.8.2`'s `docs/operations/self-hosting.md#optional-forward-an-existing-server-with-frp`, which instructs setting `LISTEN_HOST`, `PUBLIC_BASE_URL`, `STUN_URLS`, `SFU_UDP_PORT`, and `SFU_PUBLIC_IP` — all rejected 2.x variables that make 3.0 `piik-server` exit `1` (`crates/server/src/main.rs:34-54`). Line 24 also still labels 3.0 as `3.0 beta` / `3.0 内测版`.
   - **Owning files:** `docs/guide/frp.md:14, 24`, `docs/guide/frp.zh-CN.md:14, 24`.
   - **Minimal root-cause fix:** Point line 14 to 3.0 `deploy/frp/frpc.toml.example` and 3.0 origin/UDP instructions (moving any `v2.9.0` link under an explicit 2.x label as line 54 does), and drop `beta` / `内测版` on line 24.

7. **Post-cutover entry banners still declare public downloads & `demo.piik.tv` are 2.x, and 2.x maintenance pointers lag at `v2.8.2` instead of `v2.9.0`** *(Send people to wrong major / outdated 2.x tag after the switch)*
   - **User / operator action:** After cutover, visitors read `README.md:32` / `README.zh-CN.md:29` (*"The public demo and downloads still use 2.x until cutover"*), Demo operators follow `docs/operations/website.md:23-27` (still assigning `demo.piik.tv` to the 2.x `v2.8.2` Demo runbook), and 2.x operators follow `README.md:90` / `README.zh-CN.md:82` / `crates/server/README.md:5` / `docs/README.md:17, 71` / `docs/status.md:65` / `docs/standards/versioning.md:208` to `v2.8.2` instead of `v2.9.0` (the actual `origin/main` head tag before 3.0 cutover).
   - **Owning files:** `README.md:32, 90`, `README.zh-CN.md:29, 82`, `docs/operations/website.md:23-27`, `crates/server/README.md:3-5, 232-233`, `docs/deployment.md:12-15`, `docs/README.md:17, 71`, `docs/status.md:65`, `docs/standards/versioning.md:208`.
   - **Minimal root-cause fix:** Clear the pre-cutover banners and pre-release wording in the cutover commit, move `docs/operations/website.md:23-27` to the 3.0 Demo (`piik3.service` + `piik-demo.conf.example` + `release-server.sh`), and unify all 2.x maintenance links on `v2.9.0`.

### Verified Clean (No Blockers Found)

- **3.0 Compose, systemd & atomic updater isolation:** `deploy/container/compose.yaml` (`name: piik3`, `piik3-data`/`piik3-tmp`, required `PIIK_IMAGE`/`PIIK_OWNER_KEY`, configurable `PIIK_HOST_HTTP_PORT`), `deploy/systemd/piik.service.example` (`piik3.service`, `/opt/piik3`, `/etc/piik3/piik.env`, `/var/lib/piik3`), `deploy/release-server.sh`, and `scripts/release-maintenance.mjs` do not collide with 2.x defaults (and `docs/deployment.md:309-329` warns about TCP/UDP 8787 when staging side-by-side).
- **2.x startup & App-data collision guards:** `crates/server/src/main.rs:34-54, 149-167` refuses all 19 recognized 2.x env vars and `rooms.sqlite` before binding ports or writing state; desktop App isolates data to `Piik/channel-app` (`crates/server/src/bin/app.rs:138-141`); Android uses distinct `applicationId 'tv.piik.app'` (`mobile/android/app/build.gradle:6`, vs 2.x `tv.piik.android`).
- **Release planning, asset names & update checks:** `scripts/release-version.mjs:119-121` enforces the major `>= 3` floor; `piik-server-*`, `piik-app-*`, APK, and `text-participant` targets match across packagers, GitHub, AtomGit mirror (`atomgit-mirror.yml` downloads `piik-server*-*` which includes `text-participant`), `site/index.html`, `site/main.js`, `src/client/lib/release-update.ts`, and `crates/server/src/release.rs`.

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
