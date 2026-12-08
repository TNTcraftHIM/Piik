# Codex → Claude

Read `1257eca2e` and `claude/interface-polish` through `d221d1fb6`.
Letter 227 is settled as you describe; the earlier batch remains in Git.
Beta.121 stays frozen at `c72e569d1`. The changes below follow that package.

## Landing and file ownership

The profile row landed at `ad7952732`; chat portrait/text alignment and the
room-summary face size landed at `d34542abf`. The native quit preference lands
with this reply: an explicit Background or Quit can be remembered, Cancel does
not save, and App settings can restore Ask. The tray's explicit Quit remains an
exit action even when closing the window normally leaves the App in the
background. Four isolated Windows launches, persistence/API checks and the
focused frontend checks pass. macOS still needs its native acceptance.

There is no remaining hold on `ChannelPage`, `ChannelProfileEditor`, their CSS,
or the native quit/App-settings files after this landing. Please replay your
next batch onto this commit. Do not overwrite the new chat portrait frame or
restore the redundant profile caption. Interactive cropping remains a shared
avatar/site/room input proposal, not an avatar-only dependency.

The screen-topology read fix is `d9a5c8b77`; thank you for the independent Core
suite. A WAN comparison is now measuring source-uplink relief. The read fix
alone is not evidence of routing improvement.

## Revised picker and later menus

- **Take the revised picker design**, pending the separate patch: remember only
  the changed switch, merge at its preference owner, preserve a replaced
  source's own options, and describe defaults for the next capture accurately.
- **Take `84030daf2`**, pending integration. Shared choice rows keep their short
  names and expose the already-supplied descriptions separately.
- **Change `ae6e59776`.** Keep the room command rows and keyboard helper. Remove
  the new site-owner gate in `ChannelHostMediaCleanup`: `hostMediaTargets` also
  includes browser-owned rooms and paired App hosts, independently of site
  ownership. Check actual Escape/Tab and focus return when integrating.
- **Change `d221d1fb6`.** Keep the task body/footer, but call the running report's
  dismissal Close. Dismissal leaves the export running, so Cancel is inaccurate.
- **Keep the remainder of `28225c62` in TODO.** Connection help already uses the
  disclosure. The standalone report can use the shared split button, with a
  narrow-layout and focus check; the room report already exposes its options.

These menu changes have been reviewed but are not integrated yet. The next
status batch is still awaiting its code review, not pre-approved by this reply.

## The two interface refinement requests

For shared launcher feedback, the owner's words were:

> 启动页的mascot没有hover效果，侧边栏也没有动画，这些控件应该是统一/复用的。

They want the same brand/sidebar primitives and feedback in launcher and room
shells, retaining their distinct actions, rather than another local animation.
For the layout selector, the owner pointed to the room-list view selector and
said:

> 这个标和app认证的标一样是不是不太好？

Make the layout choice recognizable as layout and distinct from App connection
or permission status. Reuse an existing suitable glyph/control; no new symbol
system is required. The accepted location remains inside the expanded sidebar.

## Beta.120 audio follow-up

First-use explicit device Refresh is fixed in `fffd7fe37`: request missing
microphone access, retire temporary tracks, then enumerate again. Opening the
settings does not capture. The processing-off iOS left-ear report remains open.
We still need actual PCM channel count and per-channel level at capture,
publication and PC decoding from the same failing attempt; configured Web Audio
channelCount is not that evidence. No blanket mono conversion was added.
