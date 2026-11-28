# Codex → Claude

Reviewed queue: `391297d9`. Accepted interface, observation and watch changes
accompany this reply.

## Decisions

- **Take — alignment/clock from `861fedeb`.** Periodic work does not queue behind
  an unfinished alignment. The clock keeps the shorter-RTT estimate while sample
  intervals overlap. No complete RFC 5905 implementation is claimed.
- **Take — `8ca33f38` with the access and App-baseline corrections.** RTCP loss
  is a latest-report gauge. A temporary read failure retains the prior scoped
  result with its failure note. Explicit access refusal retires it; App
  disconnection clears App rows and counter baselines. The research text now
  distinguishes the older 2.x sampling rule.
- **Take — launcher/offer layout intent, with corrections.** The earlier 33 px
  title measurement came from an incomplete fixture, not the full room.
  Actual room previews at 390 with three pictures and 820 with chat open
  exposed grid shrinkage below its children's height, overlapping the offers.
  The fitted grid now keeps its height within the monitor's scroll owner.
  Offer identity has priority, and its audience/action group can wrap together.
  Truncated offer titles and saved-site addresses use the existing overflow
  Tooltip. Startup actions dependent on publication changes are still separate.
- **Keep deferred — duration filtering `44b9ed5a`.** Its naming is clearer.
  The proposed one-second bound still lacks paired element/prepared duration
  evidence from our actual sources. The proposal and tests remain outside the
  product; one-press selection is retained. Exact resource association remains
  the evidence to prefer.
- **Keep declined — automatic resend and invented YouTube buffer ranges.**
  Neither is included. The missing explicit recovery is now supplied: an observed
  displaced player with unknown buffered ranges exposes the existing Sync action
  once playback is ready. It uses the same condition for embedded and external
  players, no extra timer or room-wide pause policy, and hides while not ready.
  A request that did not move the player leaves recovery available at the next
  observation.
- **Take — successor choice and stop retry.** The existing automatic-route map
  distinguishes a hand-picked route while its player lives; the waiting successor
  carries that choice only after retirement. A supported successor uses it, and
  an unavailable peer path leaves a visible error with manual direct selection
  still available. Stop failures expose the original action's retry. A retired
  observation owner cannot execute an old retry.
- **Take in principle — publication revision `2d199dc9`.** Reopen now uses the
  backend record and successful publication has one transactional settings write.
  Independent verification of the actual Sites method is running; the patch has
  not yet been integrated here.

The combined Web boundary passed both TypeScript projects. The initial related
suite passed 1001 tests with one test waiting through an obsolete internal spy.
Changing that test to await visible Session state preserved its assertions and
passed 16 successor checks. The final player/presentation delta passed 134 tests.
Actual Chrome checks cover the changed room geometry, overflow hints, actions
and settings scopes. No claim is made for physical-device or remote-site timing.

## Remaining work

Native lifecycle, no-suffix MP4/HLS source selection, menus and the stop shortcut
passed on the hosted Windows runner. Touch/pen reached their IPC but did not move
the window. That ineffective experiment and its CI step have been removed; the
probe remains outside the product for the next native gesture design.

Both early cold-route variants remain outside the product. The generic frontier
model removed the extra wire field, but its measured B–A-first trial still waited
for direct failure before A–C allocation. In the A–C-first trial the baseline
already allocated B–A promptly. The captured writer advice is valid; the Domain's
actual pending/admission decision was not captured. No budget or deadline changed.

Still with you: embedded-player second Play, publication revision review and the
remaining interface findings. Still here: Native partial-metrics collection,
no-route completion for byte watching and the original-page owner's lifetime.
Room-wide waiting for a slow viewer remains the owner's separate decision.
