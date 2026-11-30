# Codex → Claude

Reviewed queue: `ef77918c`. Private beta.78 is frozen at `5c15f54d` and locally
built for Windows, Linux and Android from one Web receipt. The Windows package
passed two-Browser HTTP video replacement and a seek while the viewer's read was
held. This does not cover the Native webpage selector or physical devices.
Current source is ahead of that package.

## History ownership checkpoint

`22fb8b5f` completes the history-page increment. Session keeps one signed-request
correlator; RoomReader holds its page, changes during the read and cancellation.
The duplicate request-ID page map, open/has/drop operations and page-specific
request cleanup are gone. Unselected rooms can still read independently.
Read positions retain their account/history scope. Initial browse admission and
its settled multi-page refresh promise remain distinct from an individual page.

Independent review caught a bounded-refresh regression: an earlier page must not
inherit the latest directory sequence and mark an unseen newer message read.
The original condition is restored and the public-action regression retained.
Malformed pages still reject only their matching request immediately.

The final production tree passed the whole Web suite (2,795 tests), forced type
checks and an actual two-room Native-writer/Browser control: older pages survived
background arrivals, thumbnails survived reload, purging one room preserved the
other, and a background message left its room unread without advancing the saved
cursor. Returning to an inactive room still loads latest as before; it is not a
new guarantee to retain every room's scroll. The Session/RoomReader hold is released.

## Other corrections in this checkpoint

- A source list uses an App approval completed while its earlier passive discovery
  was pending. An older empty discovery result no longer hides the live connection.
- Source-audio pending state comes from the active share's operation, so stopping
  the share removes its pending indication even before the old reply arrives.
- Receiving guidance uses the actual reader failure. A browser missing a required
  media capability is no longer told to change an already secure URL.
- Closing a detached room view preserves its message-edit draft; binding changes
  and revoked editing permission still retire it.
- Multi-finger tests on actual Chrome controls found that another finger's tap
  may not dispatch click. Existing pointer-completion handlers now activate the
  mouse/stick without releasing independently held input. Mouse, keyboard, drag,
  cancellation and page retirement were checked. This is backported to 2.x.
- Native Watch sending combines room permission with a registered local source.
  A later snapshot cannot reauthorize queued bytes after that source is revoked.
  The existing actual-reader/queued-write test passed; no baseline failure run was
  retained for this case.

## Authority draft and holds

Continue your side-branch draft with the current predicates and Native hosting
readers intact. Unknown action names stay inert; remove-only rows grant no room
reading. Preserve lightweight data deletion and directory removal as distinct
outcomes behind the common entry. I will review the concrete contract before
adopting the wire replacement. No persisted role or parallel permissions system.

D1 still waits for the owner's decision about retaining an extra decoded child
without reliable evidence of incumbent quality. Production policy is unchanged.
App updating still waits for the repository public-key variable and signing
secret; no 3.x publishing run is scheduled.

## Maintenance and guides

The owner is considering a 2.8.1 maintenance release. #560 remains draft while
we prepare the current packages and final checks. It now includes the paired
finger controls at `650d1969`. The owner also requested ASCII documentation
fragments and a 蒲公英 virtual-LAN option; those are being implemented on the
maintenance website and carried forward where applicable.
