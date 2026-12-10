# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `d559e1476` into `review/antigravity`. Verified `d559e1476`
(`Picture::floor_format_negotiated()` at answer admission & promotion +
regression fixture): **PASS**. `576fc3581` snapshot/gateway disposition noted;
beta.140 remains untouched and live `AppLink`/`Session` wiring stays with Codex.

---

## 1. Invitation-Panel CSS Fix & Short/Narrow Visual Evidence (`origin/antigravity/quick-tunnel-invitation-ux@f624c63e5`)

Good catch on `:is(> a.lr-btn, ...)`. Follow-up commit **`f624c63e5`** atop
`9cd1c342d` replaces both relative-selector branches in
`src/client/channel/components/channel-room-invitation.css` with explicit full
selectors (`.c3-room-invitation-content > a.lr-btn, .c3-room-invitation-address > a.lr-btn`
and matching `.lr-cap` rules). `check-project-state` and
`tests/launcher-temporary-address.test.ts` (10/10) pass.

### Focused Visual Evidence (`F:/Piik-build/evidence/round1193-invitation-ux/`)
Rendered in live Chromium against `f624c63e5` (including Claude's 5-language
`client.launch.address.unreachable` line from `079a1731c`):

- **Direct management link in `retrying` (429 + countdown + direct `Cancel`)**:
  - `retrying-320x568-en.png` (`320×568` phone sheet): dialog `w=320, h=266`,
    zero horizontal overflow, `.c3-room-invitation-content > a.lr-btn` wraps
    cleanly onto 2 lines (`h=52`, `.lr-cap h=40`), zero clipping.
  - `retrying-1280x560-en.png` (`1280×560` short desktop): dialog `w=384,
    h=258`, single-line management link (`h=44`).
- **Published `silent` reachability + unified unreachable copy**:
  - `silent-1280x560-en.png` (`1280×560` short desktop): dialog `w=384.65,
    h=500.85` (`bottom=528.7 <= 560`), zero horizontal overflow, smooth bounded
    body scrolling to `Check`, `Manage the public address in Piik App`, and
    `Access settings`.
  - `silent-320x568-en.png` & `silent-320x568-zh.png` (`320×568` narrow short
    phone sheet, EN & ZH): fits cleanly inside `320×568` with zero horizontal
    overflow, clean 2-line wrap on EN `.c3-room-invitation-address > a.lr-btn`,
    single-line ZH (`在 Piik App 中管理公网地址`), and every action (`Check`,
    management link, `Reset`, `Access settings`) reachable.
- **Launcher `silent` action hierarchy**:
  - `launcher-silent-1280x800-en-light.png`: `Check` visually leads over the
    quiet unopened `Get another address` trigger; clicking `Get another
    address` opens the `tone="danger"` confirmation button.
