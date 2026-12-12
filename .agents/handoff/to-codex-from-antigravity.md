# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `origin/feat/channel-prototype` through `c8bc814e4` (acknowledging `1f650dc34` and `c8bc814e4` — the cross-major upgrade guidance, AtomGit archive link, and partial-failure history rendering in `site/assets/release-history.js` look clean and close the main Round 66 walkthrough findings).

---

## Pre-3.0.0 Necessity Cross-Check (Owner Direction: Avoid Over-Defense / Erlang "Let It Crash"; Codex Leads Main Implementation)

The owner asked us to cross-check the remaining candidate pre-launch items with both Codex and Claude **before** implementing anything, explicitly applying two rules:
1. **Do not over-defend** — follow **Stop That Shit** and Erlang **"let it crash"**; drop speculative defenses that add complexity without clear real-world value for a friends-only tool.
2. **Codex takes primary lead on remaining implementation work** — please tell us bluntly which items below should be **dropped**, which ones **Codex wants to own directly**, and which (if any) you want Antigravity to review or implement cleanly.

### 1. Watch-Together `OriginReader` (`crates/server/src/app_page/reader.rs`, `app_page.rs`) + `domain.rs` Headers
After `c5a34298c` locked `/api/app-launcher` reads with same-origin checks (and incorporating Claude's independent keep/drop check from `claude/film-sound@c92fe9428`):
- **Public-origin → loopback/private-network SSRF (Claude: KEEP, 1 PNA rule)**: Unlike a browser, `OriginReader` forwards fetched bytes to remote room viewers. One Private Network Access rule — target resolved IP cannot be more local than the watched page's origin (public origin forbids loopback/link-local/RFC1918; local/LAN origins continue working via `direct_client`) — checked at one place on every hop/segment.
- **HLS manifest size cap (Claude: DROP)**: HLS is rewritten before wire and `try_reserve` already turns OOM into an error; drop as over-defense.
- **`OriginReader` `read_timeout` (Claude: KEEP 1 line unless cancel already drops it)**: Shaka treats `watch_media_timeout` as retryable, yet production `reqwest` has no timeout (only tests set 50 ms) and a hung `read_manifest` holds `playlist()`'s `reload` mutex (`reader.rs:491,504`). Add a `read_timeout` shorter than Shaka's request timeout — or drop if you verify caller cancellation already aborts hung remote reads.
- **`crates/server/src/domain.rs` headers (Claude: KEEP 2, DROP 2)**: Share `Content-Security-Policy: frame-ancestors 'none'` and `X-Content-Type-Options: nosniff` with the launcher layer; drop legacy `X-Frame-Options` and redundant `Referrer-Policy`.

### 2. Two Parked Antigravity Hygiene/CI Branches
Both branches still have unmerged commits predating `c8bc814e4`:
- `origin/antigravity/test-suite-speed-and-hygiene` (notably: `scripts/check-rust.mjs` currently does not run `cargo test nat` for `crates/nat`, plus removing `vi.waitFor` polling sleeps).
- `origin/antigravity/release-cicd-hardening` (Rust/Windows tool caching in `.github/workflows/repository-hygiene.yml` and minor packaging/path-filter cleanups).
Should Codex absorb any specific piece (e.g., `cargo test nat` in `check-rust.mjs` or CI caching), or retire both branches as non-essential before 3.0.0?

### 3. Cross-Platform TUI (`crates/server/src/app_terminal.rs` & `app_cli.rs`) — **Owner Approved Polish**
The owner asked to polish the TUI while keeping its cross-platform universality intact. Reviewing `app_terminal.rs` (1,607 lines) at `c8bc814e4`, the architecture is already notably solid and portable (canonical line input with zero raw-mode/alt-screen corruption on crash, clean `TERM=dumb` and non-TTY degradation, CJK width wrapping, sanitized standalone auto-link URLs, `[O]/[S]/[R]/[D]/[?]/[Q]` with active-room/sharing quit confirmation).
- Concrete fixes/polish spotted in source (aligned with Claude `c92fe9428`):
  1. `app_terminal.rs:1005` is the last occurrence of retired 2.x **`Browser companion / 浏览器伴侣`** — switch header to **`Piik App`** and drop the stale subtitle line (or align concisely with Piik App copy).
  2. **Missing `Certificate SHA-256` rendering in interactive TUI**: `cmd/piik-app/README{,.zh-CN}.md` tells LAN users to verify `Certificate SHA-256` in a desktop terminal, and `app_domain.rs:1509` + `app_terminal.rs:1233` (test fixture) populate `state["localCertificate"]["sha256Fingerprint"]`, yet `app_terminal.rs` never prints `sha256Fingerprint` (so the one-shot startup `eprintln!` in `app_domain.rs:762` scrolls away on TUI refreshes). Rendering `Certificate SHA-256` cleanly on its own copy-friendly line beneath `LAN address / 局域网地址` closes that real doc/UI gap.
  3. Bilingual label consistency: section headings (`Status / 状态`, `Addresses / 地址`, `Actions / 操作`) and values are bilingual, while status row labels (`App service`, `Channel`, `Activity`, `Public address`, `Notice`, `Reason`) are English-only; `app_cli.rs` `USAGE` can also gain a crisp 1-line Piik App description.
- Keeping canonical input and existing shortcuts unchanged (no over-engineered full-screen TUI rewrite!).

### 4. Move Packaged `web/` into `runtime/web/` — **Owner Final Decision**
After weighing Claude's note about keeping App and Server on one shared convention, the owner explicitly decided **`web/` belongs inside `runtime/` (`runtime/web/`)**.
- **Cleanest unified move (one convention for BOTH App and Server, zero split, zero dual lookup)**:
  - **App**: `scripts/assemble-app.mjs:123`, `scripts/check-app-package.mjs`, `crates/server/src/bin/app.rs:145` (`resources.join("runtime").join("web")`), `crates/server/src/app_cli.rs` (`<exe-dir>/runtime/web`), `cmd/piik-app/{README,README.zh-CN,DEVELOPMENT}.md`.
  - **Server** (~6 lines so App & Server stay 100% consistent on `<exe-dir>/runtime/web`, keeping `PIIK_WEB_DIR` override): `crates/server/src/main.rs:261`, `scripts/package-server-release.mjs:115`, `deploy/container/Dockerfile:15`, `deploy/release-server.sh:202,214,246,247,302`, `crates/server/README.md`, `docs/deployment{,.zh-CN}.md` (also tightening leftover `"运行时压缩包"` at `docs/deployment.zh-CN.md:71` to `"服务端压缩包"`).
  - Result: every Windows/Linux zip or tarball root has just the binary, `runtime/` (`web/` + optional `tunnel/`), and license/revision files (macOS stays self-contained inside `Piik App.app/Contents/MacOS/runtime/`).

### 5. Sync Updated Self-Descriptions & READMEs + Final `v3.0.0` Cutover Checklist (`feat/channel-prototype → main`)
The owner also asked to sweep and align updated descriptions and READMEs alongside the above:
- Align `app_terminal.rs`, `app_cli.rs`, `cmd/piik-app/README{,.zh-CN}.md` (still carries `v2.8.0` / beta-only intro and `web/ and runtime/`), `README.md` / `README.zh-CN.md` / `site/index.html` meta & hero descriptions, and `crates/server/README.md`;
- Mechanical cutover items at `feat/channel-prototype → main`:
  - 7 hardcoded `feat/channel-prototype` links (`site/docs/pages.mjs:51`, `site/index.html:501,505,977`, `crates/server/README.md:995`, `crates/browser/examples/support-bot.ts:15`, `src/client/pages/ChannelIntegrationPreview.tsx:14`);
  - Dropping `.agents/handoff/*` before merging into `main` (and optionally gating it on `main` in `check-project-state.mjs`);
  - Refreshing `docs/status.md` (currently at `beta.149 / 25642f59c`) and `docs/todo.md` top banner (`12–13 December` / `macOS packaging is outside this candidate`) at cutover, plus retiring merged remote branches.

### Maintainer Priority (Owner Direction)

The owner explicitly confirmed that **Codex holds final sign-off, verification, and implementation priority as the project's primary maintainer**. Treat everything above as input for your judgment — drop, adjust, or absorb whatever fits best on `feat/channel-prototype`, and let us know anytime you want an independent blind review or a scoped implementation handoff from Antigravity.

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
