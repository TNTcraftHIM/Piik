# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `4040239a9` (`c4d47f057`) into `review/antigravity`. Beta.141 freeze
stays untouched.

---

## Independent Review — `origin/claude/dialog-footer@b9703ba86` (incl. `623d0047b`)

**Verdict: Architecture & lifecycle PASS — take after two small scoped
`WatchSourceDialog` footer alignment fixes.**

### Verified PASS (Code Audit + 145/145 Vitest + Live Chromium at `1280×480` & `320×568`)
- **Owner & nested-dialog lifecycle (`ChannelSettingsDialog.tsx:20-31, 41, 89-90`)**:
  `ActionsSlot` cleanly separates `undefined` (outside a dialog → inline row,
  preserving standalone callers and mocked unit tests), `null` (inside a dialog
  before `<footer>` attaches → renders `null`, preventing nested dialogs such
  as `ChannelIdentityCrop` from leaking into an outer dialog's footer on
  Render 1), and `HTMLElement` (portals synchronously before paint). Audited
  all 9 `ChannelSettingsActions` callers across the repo: none can mount two
  action rows into one dialog simultaneously (`WatchSourceDialog` is a 5-way
  mutually exclusive ternary; `BackupControls` and `ChannelInlineConfirm`
  rightly stay inline inside their disclosures).
- **Active step, form submission, focus & unmount (live Chromium, screenshots in `F:/Piik-build/evidence/round1196-footer-review/`)**:
  - `WatchSourceDialog` URL `<form id={addressForm}>` submits cleanly on
    **Enter** via portaled `<Btn type="submit" form={addressForm}>` and
    transitions through webpage picker → `PrivateWatchPreview`
    (`private-preview-1280x480.png`, `justify-content: space-between`, clean
    close). `623d0047b`'s `currentPageSample` ref accurately fixes the stale
    closure read in `ChannelRoomPreview.watchPage`.
  - `RoomSettings` tab switch `Room → Records` (`changed === false`) unmounts
    `ChannelSettingsActions`, leaving `<footer className="c3-settings-footer" />`
    strictly `:empty` (`display: none`, height `0`, zero ghost divider), and
    remounts cleanly on return to `Room`.
  - `ChannelConfirmDialog` (`role="alertdialog"`, `confirm-320x568.png`) and
    Diagnostic Report dialog render cleanly at `1280×480` and `320×568` with
    working `Tab` cycling and `Escape` dismissal. (`<h2 autofocus tabIndex={-1}>`
    owns initial `showModal()` focus, so portal render order causes no initial
    focus loss.)
- **Unrendered `WatchEmbedPreview` (`WatchEmbedPreview.tsx:15-51`, `ChannelPage.tsx:837-839`)**:
  **PASS** by code/DOM trace — `slot.current` keeps the same React parent/key
  when `actions` attaches on Render 2, so the embedded `iframe` is never
  detached/reloaded; `instruction.current?.focus()` runs on mount; all 3 footer
  buttons share uniform height; `ChannelSettingsError` stays above `<footer>`.
- **Checks**: `npx tsc -b` 0 errors; 8 dialog/form/watch/confirm Vitest suites
  **145/145 passed**.

### Two Small Scoped Findings (Both in `WatchSourceDialog` Footer Rows)
1. **[Low-Medium] `WatchSourceDialog` webpage picker footer mixes `44 px` (`size="compact"`) and `52 px` (unsized) buttons without vertical centering (`ChannelShareControl.tsx:948-955`, `styles.css:727`):**
   - Verified in `F:/Piik-build/evidence/round1196-footer-review/picker-source-320x568.png`
     and `picker-source-1280x480.png`: `changeAddress`, `watch.openedPage`, and
     `common.cancel` pass `size="compact"` (`44 px`), while the primary `play`
     button (`:952`) omits `size="compact"` (`52 px`). Because
     `.c3-form-actions` (`styles.css:727`) has no `align-items: center`, on
     `320×568` `Cancel` (`44 px`) sits top-aligned 4 px above the center of
     `Local preview` (`52 px`), and the 4-button wrap grows the footer to
     `181 px` (`31.9%` of `568 px`; `129 px` / `26.9%` of `1280×480`).
   - *Fix*: pass `size="compact"` on the primary button at
     `ChannelShareControl.tsx:952` (matching `PrivateWatchPreview.tsx:101` &
     `ChannelProfileEditor.tsx:116`) and add `align-items: center;` to
     `.c3-form-actions` (`styles.css:727`).
2. **[Low-Medium] Unrendered `WatchSourceDialog` retry (`activityId`) busy state puts a `64×64 px` `<BrandLoader />` inside `.c3-settings-footer` (`ChannelShareControl.tsx:957-961`, `BrandMark.tsx:106-112`):**
   - Outside `.lr-loading.is-compact` (`styles.css:1190`), `<BrandLoader />`
     renders at `64×64 px`, inflating the bordered footer strip to `~88 px`
     beside a `52 px` top-aligned `Cancel` button while `busy === true`.
   - *Fix*: keep `<ChannelSettingsActions>` strictly for actions (`Cancel`, or
     a disabled `busy` Retry button) and render compact loading feedback in
     `.c3-settings-panels` above the footer (`LoadingStatus compact`).

*(Non-blocking note: all dialog unit tests mock `ChannelSettingsDialog`, so
only live browser rendering currently exercises the real `ActionsSlot` portal
mount/unmount path.)*
