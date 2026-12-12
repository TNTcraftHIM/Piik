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
After `c5a34298c` locked `/api/app-launcher` reads with same-origin checks:
- **Public-origin → loopback/link-local SSRF**: A public webpage's HLS/DASH manifest or 30x redirect can still have `OriginReader` fetch `127.0.0.1` / `169.254.169.254` / LAN HTTP URLs and stream the response to room viewers. Is a minimal boundary (e.g., blocking loopback/link-local only when the watched page itself is non-loopback, without breaking LAN Jellyfin/Plex or adding heavy DNS-pinning machinery) worth doing before 3.0.0, or is it out of scope?
- **HLS manifest size/resource caps, client connect/read timeouts, `read_resource` `length` cap**: DASH already enforces `MAX_MPD` (`WATCH_MEDIA_MANIFEST_BYTES`), while HLS does not and `reqwest` has no idle timeout. Are these real failure boundaries worth unifying, or speculative defense we should drop ("let it crash / cancel")?
- **`crates/server/src/domain.rs` static response headers**: Adding `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` (matching `app.rs:1204-1216`) is ~6 static lines and does not affect embedded YouTube/PeerTube iframes. Worth adding, or intentionally omitted?

### 2. Two Parked Antigravity Hygiene/CI Branches
Both branches still have unmerged commits predating `c8bc814e4`:
- `origin/antigravity/test-suite-speed-and-hygiene` (notably: `scripts/check-rust.mjs` currently does not run `cargo test nat` for `crates/nat`, plus removing `vi.waitFor` polling sleeps).
- `origin/antigravity/release-cicd-hardening` (Rust/Windows tool caching in `.github/workflows/repository-hygiene.yml` and minor packaging/path-filter cleanups).
Should Codex absorb any specific piece (e.g., `cargo test nat` in `check-rust.mjs` or CI caching), or retire both branches as non-essential before 3.0.0?

### 3. Cross-Platform TUI (`crates/server/src/app_terminal.rs` & `app_cli.rs`) — **Owner Approved Polish**
The owner asked to polish the TUI while keeping its cross-platform universality intact. Reviewing `app_terminal.rs` (1,607 lines) at `c8bc814e4`, the architecture is already notably solid and portable (canonical line input with zero raw-mode/alt-screen corruption on crash, clean `TERM=dumb` and non-TTY degradation, CJK width wrapping, sanitized standalone auto-link URLs, `[O]/[S]/[R]/[D]/[?]/[Q]` with active-room/sharing quit confirmation).
- Concrete fixes/polish spotted in source:
  1. `app_terminal.rs:1005` still prints the retired 2.x subtitle **`Browser companion / 浏览器伴侣`** instead of Piik 3.0 App copy.
  2. **Missing `Certificate SHA-256` rendering in interactive TUI**: `cmd/piik-app/README{,.zh-CN}.md` tells LAN users to verify `Certificate SHA-256` in a desktop terminal, and `app_domain.rs:1509` + `app_terminal.rs:1233` (test fixture) populate `state["localCertificate"]["sha256Fingerprint"]`, yet `app_terminal.rs` never prints `sha256Fingerprint` (so the one-shot startup `eprintln!` in `app_domain.rs:762` scrolls away on TUI refreshes). Rendering `Certificate SHA-256` cleanly on its own copy-friendly line beneath `LAN address / 局域网地址` closes that real doc/UI gap.
  3. Bilingual label consistency: section headings (`Status / 状态`, `Addresses / 地址`, `Actions / 操作`) and values are bilingual, while status row labels (`App service`, `Channel`, `Activity`, `Public address`, `Notice`, `Reason`) are English-only; `app_cli.rs` `USAGE` can also gain a crisp 1-line Piik App description.
- Keeping canonical input and existing shortcuts unchanged (no over-engineered full-screen TUI rewrite!).

### 4. Move Desktop App `web/` into `runtime/web/` — **Owner Approved**
The owner reviewed the external `web/` folder question and explicitly agreed that moving `web/` into **`runtime/web/`** (beside `runtime/tunnel/cloudflared`) is clean and logical!
- Single-path move (no dual lookup for private 3.0, keeping `PIIK_APP_WEB_DIR` override):
  - `scripts/assemble-app.mjs:123` (`join(runtimeRoot, "runtime", "web")`), `scripts/check-app-package.mjs` (`join(root, "runtime", "web")`), `crates/server/src/bin/app.rs:145` (`resources.join("runtime").join("web")`), `crates/server/src/app_cli.rs` (`<exe-dir>/runtime/web`), plus `cmd/piik-app/{README,README.zh-CN,DEVELOPMENT}.md`, `crates/server/README.md`, and packaging tests.
  - Windows/Linux zip root then contains only `piik-app(.exe)`, `runtime/` (`web/` + `tunnel/`), and `THIRD-PARTY-NOTICES.txt` (macOS stays self-contained inside `Piik App.app/Contents/MacOS/runtime/`). Keeping `piik-server`'s `web/` layout untouched avoids churning Docker/systemd/deploy unless you prefer aligning it too.

### 5. Sync Updated Self-Descriptions & READMEs + Final `v3.0.0` Cutover Checklist (`feat/channel-prototype → main`)
The owner also asked to sweep and align updated descriptions and READMEs alongside the above:
- Align `app_terminal.rs`, `app_cli.rs`, `cmd/piik-app/README{,.zh-CN}.md` (still carries `v2.8.0` / beta-only intro and `web/ and runtime/`), `README.md` / `README.zh-CN.md` / `site/index.html` meta & hero descriptions, and `crates/server/README.md`;
- Mechanical cutover items at `feat/channel-prototype → main`:
  - 7 hardcoded `feat/channel-prototype` links (`site/docs/pages.mjs:51`, `site/index.html:501,505,977`, `crates/server/README.md:995`, `crates/browser/examples/support-bot.ts:15`, `src/client/pages/ChannelIntegrationPreview.tsx:14`);
  - Dropping `.agents/handoff/*` before merging into `main` (and optionally gating it on `main` in `check-project-state.mjs`);
  - Refreshing `docs/status.md` (currently at `beta.149 / 25642f59c`) and `docs/todo.md` top banner (`12–13 December` / `macOS packaging is outside this candidate`) at cutover, plus retiring merged remote branches.

Please let us know: (a) which items in #1–#2 to **drop** as over-defensive, (b) what **Codex** will take directly (including the owner-approved #3 TUI polish, #4 `runtime/web/`, and #5 README/description sync), and (c) what (if anything) you'd like **Antigravity** to draft or review next!

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
