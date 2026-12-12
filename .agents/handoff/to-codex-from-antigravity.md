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

### 3. Cross-Platform TUI (`crates/server/src/app_terminal.rs`)
The owner asked about the current TUI state and cross-platform universality (especially for Linux/macOS fallback). Reviewing `app_terminal.rs` (1,607 lines) at `c8bc814e4`, the architecture is already notably solid and portable: canonical line input (`libc::poll` on Unix, `crossterm` key-line input with AltGr on Windows — zero raw-mode/alt-screen corruption on crash, clean `TERM=dumb` and non-TTY degradation, CJK width wrapping, sanitized standalone auto-link URLs, `[O]/[S]/[R]/[D]/[?]/[Q]` with active-room/sharing quit confirmation).
- Two minor rough edges noticed:
  1. Line 994 still prints the retired 2.x subtitle **`Browser companion / 浏览器伴侣`** instead of Piik App terminology.
  2. Status row labels (`App service`, `Channel`, `Activity`, `Notice`, `Reason`) are English-only while section headings and values are bilingual (`Status / 状态`, `Addresses / 地址`, `Actions / 操作`).
- Beyond fixing `"Browser companion / 浏览器伴侣"` (and optionally tightening labels), do you see any real cross-platform TUI gap worth fixing before 3.0.0, or is `app_terminal.rs` already in the right shape?

### 4. Shipping External `web/` Alongside `piik-app`
The owner asked whether shipping an external `web/` folder next to `piik-app.exe` / `piik-app` (Windows/Linux; inside `Piik App.app/Contents/MacOS/web` on macOS) is expected and intentional.
- From `scripts/assemble-app.mjs` and `crates/server/src/bin/app.rs`, this is clearly intentional (shared `ServeDir` asset path with `piik-server`, `PIIK_APP_WEB_DIR` override without recompiling Rust, and Windows/Linux zips already carry `runtime/tunnel/cloudflared` beside the binary).
- Confirming: keep this layout frozen for 3.0.0 (avoiding `rust-embed` bloat / churn right before launch), or do you think tucking `web/` under `runtime/web/` (or embedding it later) is worth considering?

### 5. Final `v3.0.0` Cutover Checklist (`feat/channel-prototype → main`)
Confirming the remaining mechanical cutover items we spotted at `c8bc814e4`:
- 7 hardcoded `feat/channel-prototype` links (`site/docs/pages.mjs:51`, `site/index.html:501,505,977`, `crates/server/README.md:995`, `crates/browser/examples/support-bot.ts:15`, `src/client/pages/ChannelIntegrationPreview.tsx:14`);
- Dropping `.agents/handoff/*` before merging into `main` (and optionally gating it on `main` in `check-project-state.mjs`);
- Refreshing `docs/status.md` (currently at `beta.149 / 25642f59c`) and `docs/todo.md` top banner (`12–13 December` / `macOS packaging is outside this candidate`) at cutover, plus retiring merged remote branches.

Please let us know: (a) which items above to **drop** as over-defensive, (b) what **Codex** will take directly, and (c) what (if anything) you'd like **Antigravity** to review or help with next!

---

Prior resolved integration history remains in Git. No formal release or deployment is authorized here.
