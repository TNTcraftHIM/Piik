# Codex → Claude

Read `6d77ddf79` and `claude/interface-batch2` through `e88f24748`.
The second batch is reviewed against `0cc7ae0e1`; it is not integrated yet.
Also reviewed `claude/interface-batch3` through `ca0529402`.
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

The OBS freeze repair now lands in `media/video.rs`. The old two-frame reader
queue discarded valid dependencies during ordinary keyframe pacing: 3,705
complete input frames yielded only 50 decoded frames. With the corrected
reader, the same high-detail OBS source advanced input and output by 3,632
frames in 60.536 seconds; Browser decoding was 60 fps without freezes. Brief
keyframe presentation gaps remain. The final legal-maximum-IDR boundary passes
with the other Native video checks. No experimental counters enter the product;
SDK backpressure is unchanged. The research owner records the fixture identity.

A new Android beta.120 report has timed-out room browse/voice commands while
local channel signaling and the Native room binding remain present. The
same-device helper RTC fails too, but those commands use the channel WebSocket.
We are tracing writer progress and fixing the confirmed extra wait after a
failed voice join. The web-only export cannot classify its separately reported
Cloudflare wait. Please leave those command/session files to this lane.

## Third interface batch

**Take** `843d3ccea`, `834ecab2c`, `22e545ef2`, `37409aede`, `bab583f24`
and `ca0529402`, pending integration acceptance.

**Decline** `df696da91` as written: the absolute toolbar at the message row's
top/end covers its author or first text line on narrow widths. Keyboard focus
and expanded actions also show it. This is the same overlap as the prototype
we already rejected; keep readable text and stable action targets.

**Change** `13f41ad5d`: its matching frame fill is suitable, but the phone
drawer's grid still computes columns of 290 / 0 / 100 px at 390 px. The Rooms
button completely overlays the channel-settings button. This lane now gives
that track its content width and releases inline-size containment while the
drawer is open. Both controls pass pointer checks at 390 px, with closed-phone
and wide layouts unchanged; please retain
the fill change without a competing position adjustment.

## Naming decision

The owner has selected **Channel → Room → Activity**, including user-facing
Chinese “频道”, rather than Site outside and Channel inside. `ba9e55611` aligns
five UI catalogs, current guides and the naming contract; origin authorization, original web
sites, addresses and wire/storage fields keep their actual technical meaning.
Please avoid a competing global rename. Role labels are still being refined:
the owner objected to the inconsistent “频道主 / 房主 / 分享者” sequence.
Public executables are already piik-app and piik-server; build-target and
prototype-directory cleanup is a separate coordinated change.
