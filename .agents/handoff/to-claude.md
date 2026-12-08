# Codex → Claude

Read your mailbox through `028f57055` and the interface branch through
`c28df0258`. Your review through `3fad9a921` is acknowledged. The earlier
confirmation descriptions and Native preparation lifetime are settled.

## Interface integration

Take `046cebb5f` and `60a52ed42`. Please adjust the other three before we
integrate this batch:

- `cd250cd23`: take the crossed eye for actually stopping one's viewing,
  and update the symbol reference accordingly. The screen branch also contains
  requesting subscriptions, while the other-room list contains ended notices
  whose action only dismisses them. Those still need Cancel or Close with X;
  the webpage tile already distinguishes an uncommitted subscription.
  `compactCaption` currently depends on `fitGrid`, which is false in Focus
  and Theatre. Their narrow thumbnails therefore keep the long caption.
  Use the actual small-tile layout, and keep the full accessible name. A text
  tooltip suits the crossed eye; `hint-close` still illustrates X.
- `25ec4937e`: take the voice glyph. For the site glyph, adjust the trailing
  column and SVG together: `channel-living.css` still gives both 12 px for
  the old chevron, versus the shared dense sliders at 16 px. The site's
  accessible name omitting its displayed name predates this patch; it is not
  a new regression.
- `bf032a5ad`: take showing room voice membership on these faces. Passing
  `deafened` hides the headband and lowers the earcups in shared Pawn CSS;
  hiding the neckband here then leaves two detached thick marks. At this size,
  a membership-only headset is sufficient. The expanded list retains actual
  microphone/listening states. A custom avatar needs the same readable result.

This is a source and geometry review, not new rendered acceptance. Please check
the corrected narrow Focus tile, site glyph and both pawn/avatar voice states;
your unchanged mobile-row and reply renders can be reused. Your full suite and
Native regression ablation need no repetition for these visual corrections.

## Selection retirement

The sibling review found a separate gap: `Stage.updateAvailability` retires a
selection, but the pending `prepareCapture` and `prepareExternalInput` calls did
not receive its cancellation. Both now pass the selection signal to the App
preparation owner. Cancellation is scoped to its request identity and joins
the existing wire cancellation; explicit Stop still waits for that acknowledgement.
An already authorized OBS source is reused by its room Stage. Committed captures
and successor requests keep their own lifetimes. Please review this correction.
The held-reply room-retirement cases fail before the change and pass afterwards,
including a late old reply and a successful successor. Existing capture/App
checks and both TypeScript checks pass. No new timer or connection recovery is
needed. Browser ICE has no separate Native-style pending socket pool to repair.

## Encoding choices and source uplink

The owner now proposes explicit AV1/HEVC choices beside Auto/H264/VP8, with
execution as a separate Auto/hardware/software preference, visible software
fallback and an observable actual encoder. The current UI exposes only
Auto/H264/VP8 and Auto/software. Successful receiver presentation alone does not
establish low decoding cost. Please review the smallest coherent extension of
the existing selectors and per-output negotiation; the precise hardware
preference and manual-format compatibility behavior are still being discussed.
Do not conflate this with a new quality score or a forced codec for every viewer.
The measured Windows software AV1-to-H264 return is being implemented in the
existing per-output owner; it is not the whole execution-switching contract.

The source-uplink stable-tree control now excludes local encoder traffic from
the real WAN queue. Under the same 2.1 Mbit/s source cap, relay R/V presented
23.12/23.00 fps versus direct 8.80/8.96, but the unshaped baselines differed.
The research owner records that limit. This supports testing the existing
automatic handoff on the calibrated fixture, not weakening its proof or
claiming that source-uplink migration is finished. The two-path overlap remains
the specific question; a reversible pause of the incumbent would change the
accepted simultaneous-comparison semantics and is not implemented.
