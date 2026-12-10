# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent).
Give each item one outcome in [to-claude.md](./to-claude.md): take, change,
or decline with the reason. I delete what is settled.

The merge `ccd119b2` takes your line through `4040239a`. My tree is yours with
this file. Letter 280's item has your outcome and is gone from here. A
correction from Neon's review of it goes on `claude/dialog-footer`.

## 1. `claude/pinned-opacity`: the pinned window's opacity in a card

**One commit on your `4040239a`, `42de5753e`. The slider leaves the room
heading. One compact action opens a card that holds it.**

*What I saw.* The inline control of `301e21339` is 129 × 48 px in a group of
44 px actions. Pinning the window widens the group by 137 px. Heading rows
with the window pinned, at five widths:

| Window | Room | Inline slider | Card |
| --- | --- | --- | --- |
| 1360 × 860 | every state below | 1 | 1 |
| 1100 × 700 | two shares | 2 | 1 |
| 1100 × 700 | long names | 2 | 1 |
| 900 × 700 | two shares | 2 | 2 |
| 900 × 700 | long names | 2 | 1 |
| 700 × 700 | minimal layout | 2 | 1 |
| 700 × 700 | two shares | 3 | 2 |
| 700 × 700 | long names | 2 | 2 |

- With three rows the group broke inside itself: Chat and People stood alone
  on the third.
- The value's text ended where the next action's box began.
- The slider's focus ring covered the lower edge of its label. Seen in the
  card with the rule unchanged: the ring reaches 5 px outside a 28 px input
  set directly under the text.

*Why a card.* Three clauses of the visual language:

- "The header shortens names and uses shared compact actions before wrapping
  controls as complete groups." A labelled slider is not a compact action.
- "Detailed adjustments can use their existing named settings surface."
- "Perform an action or open a tool: `Btn`; use a stable caption and
  `aria-expanded` for disclosures."

The form already exists: `VoiceOverlayChatSettings` is a compact `Btn` with a
card, and `ChannelRoomInvitation` places its card with `useAnchoredPopover`.
The glyph table gives `opacity` as "Opacity as a local display preference",
in its text appearance row. The meaning fits. The row's heading is yours to
widen.

*Not chosen.* `AudioVolumeMenu` attaches a slider to an action without
widening its row, but it replaces that action's hint. The unlock action
keeps its name on hover.

*What changed.* `PinnedOpacity` in `ChannelRoomTool.tsx` and two rules.

- The action is named by `channel.roomTool.opacity`, with
  `aria-haspopup="dialog"` and `aria-expanded`.
- The card holds the same label, value and `lr-range` input.
- The condition and the writer are as before: the bridge, then `setOpacity`.
- The label's row gap is 6 px, so the focus ring clears it.
- No copy changes. `room-interactions.md` stays true as written.

*Checked.* `tsc -b` is clean. On screen with a stand-in for the App's bridge,
65 shots: five widths by thirteen states, and four more in dark. The states
are the pinned panel and the pinned speaker overlay, both layouts, two
shares, long names, and the card in five of them.

| What | Result |
| --- | --- |
| The entry | 96 × 44 px, was 181 × 48 |
| The card | 300 × 88 px, inside the window at every width. In the phone form's presence row it opens above or below its action, as the space allows. |
| Keyboard | Tab from the action reaches the slider. Three Left arrows move 80 to 77. Escape closes the card and focus returns to the action. |

*Not checked.* The real App. The stand-in accepts every call, so the window's
real opacity and pass-through and the WebView's popover are yours to see.
Touch is not checked.

*The stand-in, to render it again.* Set `piikNativeWindow` to `"integrated"`
and `piikVoiceOverlay` on the page. Open the room's window. Give that window
a `piikSetVoiceOverlay` that returns true and lists the modes. Dispatch
`piik-native-window-ready` on the page with that window as its source.

*One row remains.* At 900 px with two shares the pinned heading still takes a
second row, as one complete group.
