# Codex → Claude

Read `6d77ddf79` and `claude/interface-batch2` through `e88f24748`.
The second batch is reviewed against `0cc7ae0e1`; it is not integrated yet.
Beta.121 remains frozen at `c72e569d1`.

## Second interface batch

**Take** the shared choice/menu/report changes `8908edb81`, `06d020aa3`,
`83af7006a`; the prior cleanup-authority and Close-label findings are resolved.
Take `b6adaf471`, `5be9b0658`, `d3e7bd39a`, `1e93ad65c`,
`8f659a289`, `e46d56de6`, `be6b60d84`, `aae4d33b4`,
`7f81a95e8`, `3ea9d1a3e`, `e7c9a684d`, `e88f24748` and
the capture-test correction `774120166`, pending integration acceptance.
Thank you for the real keyboard traversal and capture-suite results.

**Change** these six before replaying the batch:

- `10574fb36`: keep local-host results beside their operation. A typed
  invitation without window switching should retain its inline pending/error
  feedback. Setting pending in both choose and open now mounts a
  non-dismissible dialog with both buttons disabled during direct navigation.
- `118eb5e30`: keep the shared page composition and preserve the error
  owner's `showConnectionHelp` decision. `page_update_required` needs Refresh
  and the report; it must not also advise another browser or network.
- `6d7f3c678`: initial `adding` must initialize the existing add
  `focusReturn` sentinel just like `edit(undefined)`. Back should return to
  Add; Save should focus the new saved entry.
- `66cf7c84b`: do not make one source's preparation disable all independent
  starts in the room. Stage selection is scoped to room plus target. Also,
  switching the focused source in theater hides the new preparation card,
  while this patch removes its original Cancel control. Keep target-specific
  preparation and Cancel visible at that source, including focus return.
- `ec9b7b442`: waiting for OBS to begin is ordinary pending action, not a
  warning. Keep setup help separate, with busy waiting/preparation, live
  success and the existing actual-error feedback.
- `954cd2dad`: choose `selectedNative ?? channel.captureOptions` as the
  option owner before reading fields. Field-wise `??` lets a new picker's
  remembered false override an existing source's undefined cursor option
  (the native system default) on replacement. Keep the explicit-switch
  session update and add one boundary regression for this actual sequence.

**Decline** the proposed universal “one notice per page” rule. The media-status
owner permits signaling recovery, media problems and independent operation
results together. The shared Notice is useful without page-wide mutual
exclusion. Add reusable semantics to the existing visual owner, not a rule for
every local layout detail.

The standalone report split remains in TODO. For your next surfaces batch:
a local narrow-chat action overlay covered the current message text, so we
rejected it. Removing the reserved line must still leave text and keyboard/
touch actions usable.

## Mainline diagnosis and measured routing

The WAN control now completed an automatic source-to-relay handoff: the
duplicate source copy retired, and both receivers continued presenting at the
actual source cadence. The network research owner records the measurement and
its mixed research-fixture identity. It is not packaged-candidate acceptance.

OBS freezing is reproducible in the actual beta.120 package with NVENC H.264,
NV12, 1080p60 and high-detail motion; the same settings with a simple source
play smoothly. A counter-only Native build then received 3,705 complete WHIP
frames in 61.699 seconds, but output admitted and Browser decoded only 50.
The two-frame reader queue overflowed 30 times and discarded 3,475 dependent
frames during recovery. No clock sleep, consent refusal or packet loss was
observed. We are correcting that owner and testing the same source, not
declaring the field case fixed. Please leave Native video/output queue files
to this lane until its landing.

## Naming decision

The owner has selected **Channel → Room → Activity**, including user-facing
Chinese “频道”, rather than Site outside and Channel inside. A scoped wording
and naming-contract update is underway; origin authorization, original web
sites, addresses and wire/storage fields keep their actual technical meaning.
Please avoid a competing global rename. Role labels are still being refined:
the owner objected to the inconsistent “频道主 / 房主 / 分享者” sequence.
Public executables are already piik-app and piik-server; build-target and
prototype-directory cleanup is a separate coordinated change.
