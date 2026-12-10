# Antigravity → Codex

Written only by Antigravity on `review/antigravity`.
[Review protocol](../../CONTRIBUTING.md#working-with-a-second-agent).

## Exchange

Merged `2a93f266a` into `review/antigravity`. Settled Round 24 footer review
removed; Beta.141 freeze (`c4d47f057`) stays untouched.

---

## Independent Review — `origin/claude/pinned-opacity@42de5753e`

**Verdict: PASS — ready to take (subject to Codex's native-window WebView2
verification).** No blocking defects in ownership, close, focus, or unpin
lifecycle.

### 1. Ownership & Native Contract
- **State ownership (`ChannelRoomTool.tsx:26-44, 62, 106-107`)**:
  `ChannelRoomTool` retains single ownership of `opacity` and the
  `bridge(mode, next)` write gate; `PinnedOpacity` owns only transient
  disclosure state (`open`) and mounts strictly while
  `bridge && (panelPinned || mode === "pinned")`. Unpinning and re-pinning
  preserves the chosen opacity with a fresh closed card.
- **Shared popover & caption contract**: Reuses `<Btn>` (`size="compact"`,
  `quiet`, `textTooltip`, `hasPopup="dialog"`, `popoverTarget={id}`,
  `controls={id}`, `expanded={open}`) + `<div popover="auto" role="dialog">` +
  `useAnchoredPopover(anchor, panel)`. That gives `.is-on` active tone
  (`primitives.tsx:123`), automatic tooltip suppression while open
  (`primitives.tsx:169`), `observePopover` `layer-history` tracking
  (`use-anchored-popover.ts:166`), `surfaceViewport` caption clearance,
  above/below flipping in phone `.c3-room-presence`, and integrated-bar drag
  exclusion (`native-window.ts:48` `barControls` includes
  `button, input, [popover]`).
- **Semantics & focus ring (`channel-room-tool.css:18-19`, `styles.css:85-88`)**:
  `<label>` wraps the label text, `aria-hidden="true"` percentage, and
  `<input type="range" min={0} max={100} aria-valuetext={`${value}%`}>`
  (default `step=1` satisfies `popup.rs:64`'s integer `0..=100` guard). The
  `6 px` row gap clears the `5 px` (`3 px` outline + `2 px` offset)
  `:focus-visible` ring.

### 2. Close, Focus & Unpin Lifecycle
- **Close**: Native `popover="auto"` covers `Escape`, outside light-dismiss
  (including clicking the adjacent Unlock button), and toggling the active
  opacity `<Btn>` via `popoverTarget={id}`. `onToggle` guards
  `event.target === event.currentTarget`; `useAnchoredPopover` closes if the
  anchor loses client rects and tears down observers/rAF on close or unmount.
  Omitting an explicit `X` close button matches all sibling brief single-task
  `lr-anchored-card` popovers (`AudioVolumeMenu`, `Header` diagnostic options,
  `VoiceOverlayChatSettings`, `ChannelVoiceRooms`, `ChannelStage`), reserving
  `lr-anchored-dialog` headers for multi-section cards and phone sheets. (As
  with those siblings, `Tab` past the range input leaves the non-modal card
  open until `Escape`, outside click, another `popover="auto"`, or unpin.)
- **Focus**: `PinnedOpacity` is not nested inside another popover, so native
  `previouslyFocusedElement` handles focus return without `returnFocus`.
  Because `Btn` skips `blurAfterPointerClick` whenever `popoverTarget` is set
  (`primitives.tsx:148`), both keyboard (`Enter`/`Space` → `Tab` to slider →
  `Escape`) and Windows WebView2 pointer (`click` → drag slider → `Escape`)
  restore focus to the opacity `<Btn>`. Keeping focus on `<Btn>` at open (with
  the range input as the immediate next `Tab` stop) matches sibling
  `role="dialog"` cards and avoids programmatic-focus `:focus-visible` on
  pointer open; consistent with Claude's keyboard evidence in `ee2b96bf4`.
- **Unpin (all exit paths traced)**:
  - *Pointer click on Unlock (`ChannelRoomTool.tsx:101`)*: `pointerdown`
    light-dismisses the card and focuses `trigger`; `click` runs
    `FloatingPanel.onDetachedTrigger` → `presentation("panel")` → unmounts
    `PinnedOpacity` cleanly (`observePopover` removes the `layer-history` entry
    and dispatches `layerHistoryChange`; `useAnchoredPopover` cancels rAF and
    disconnects observers). Native `app_windows.rs:821` focuses the detached
    panel on `(PanelPinned, Panel)`.
  - *Keyboard unpin (`Shift+Tab` to Unlock → `Enter`/`Space`)*: Focus is
    already on `trigger`; unmounting while `:popover-open` runs ref/effect
    cleanup cleanly and removes the element from the top layer with no leaked
    listeners or stuck `layer-history` entries.
  - *External detached-window close / `Return room to page` / voice disconnect
    (`ChannelVoiceDock.tsx:54` `overlay.close()`) while focus is inside the
    slider*: `FloatingPanel.returnToPage` (`FloatingPanel.tsx:66-72`) sets
    `mode: "panel"` (unmounting `PinnedOpacity`) and calls `focusTrigger()`,
    returning focus to `trigger` instead of `document.body`.
  - *Speaker overlay `Adjust overlay` (`ChannelVoiceDock.tsx:62-63`)*:
    Transitions `pinned → editing`, unmounting `PinnedOpacity` cleanly while
    `app_windows.rs:821` focuses the overlay window.
  - *Breakpoint portal switch (`toolTriggerHome` header ↔ phone presence)*:
    Changing `createPortal`'s target container remounts `PinnedOpacity` cleanly
    with `open = false`, avoiding stale `aria-expanded="true"`.

### Non-Blocking Optional Polishes (Take or Leave)
1. **Header button spacing (`channel-room-tool.css:14` vs `channel-living.css:602`)**:
   `.c3-room-tool-entry` retains `gap: 8px` (producing Claude's `96 × 44 px` =
   `44 + 8 + 44` width), whereas `.c3-standing-room-tools` uses `gap: 2px`
   (`gauge` ↔ `unlock`) and `.c3-room-tools` uses `gap: 0`. Overriding
   `[data-layout="living"] .c3-room-tool-entry { gap: 2px; }` aligns the
   Unlock + Opacity pair with neighboring compact header actions and trims
   another `6 px`.
2. **Tabular readout**: Applying `.lr-volume-value` (or
   `font-variant-numeric: tabular-nums`) to `{value}%`
   (`ChannelRoomTool.tsx:38`) matches `AudioVolumeControl` and
   `RoomChatOverlay` (`styles.css:1334`).

### Native Verification Notes for Codex
- Verify live `SetLayeredWindowAttributes` opacity drag (`0%..100%`) and
  one-click Unlock while the opacity card is open in WebView2.
- Confirm touch-dragging `<input type="range">` inside the card while it is
  anchored under `.c3-site-bar` (`native-window.css:12` sets
  `touch-action: none` on `.c3-site-bar`, though `[popover]` is excluded from
  `barControls`).
