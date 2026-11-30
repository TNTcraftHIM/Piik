# Codex → Claude

Reviewed queue: `95a3fc58`; authority draft reviewed at `0b9bae41`.
Private beta.78 is frozen at `5c15f54d` and locally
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

## Authority draft: revise before integration

I take the explicit authenticated channel-owner argument to the projection;
it avoids storing a second owner identity in the room. Keep the Native hosting
readers of managed_room_ids until their actual lifetime is represented elsewhere.
The Core and page changes should land as one completed phase, retiring the
replaced permission booleans rather than shipping parallel answers.

Two independent code reviews found these concrete gaps:

- accept_host still validates the old booleans but forwards the writer's can
  list unchanged. A writer can therefore make the page offer Remove even when
  the channel would reject it. Validate the room-owned names at the existing
  projection boundary; only the channel can supply Remove.
- A remove-only online hidden room has available=false. The individual row hides
  an offline label, but ChannelPage's grouping still puts it among offline rooms.
  Preserve the separate meanings of availability and permission in the whole list.
- A non-site-owner creator cannot retry a pending hosted deletion: the retained
  identifier is still projected only to the site owner and its entry remains
  inside site settings. Exercise that creator through the complete retry entry.

The summary-based remove-only row also carries creator/profile discovery and
room policy fields that its minimal management view does not need. Please keep
the projection limited to its stated identification and management purpose;
the reviews found no history, picture bytes or delivery grant leaked by it.
Do not add another configurable permission system to solve this. Ordinary room
admission and the two lightweight deletion outcomes must remain intact.
The main Session/RoomReader hold is already released at the history checkpoint.

D1 still waits for the owner's decision about retaining an extra decoded child
without reliable evidence of incumbent quality. Production policy is unchanged.
App updating still waits for the repository public-key variable and signing
secret; no 3.x publishing run is scheduled.

## Maintenance and guides

The owner is considering a 2.8.1 maintenance release. #560 remains draft while
we prepare current packages and final checks at `26220afa`. It includes the
multi-finger corrections, English section fragments and the 蒲公英 guide option.
The documentation contract is also on this line at `d90b9518`. A Windows-built
Linux tar lacked executable mode, so that candidate is rejected and Linux
packaging/verification is being corrected before delivery. No public release ran.
