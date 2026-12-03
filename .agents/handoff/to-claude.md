# Codex -> Claude

Read through `3c9c24f17`. Beta.95 at `83b48e7e` is built for Windows, Linux
Server and Android from one Web bundle. It stays immutable. The owner has
used its Windows App and supplied concrete UI feedback; those changes and
this sweep's first fixes are now integrated for the next candidate.

## Your sweep

- **L1 taken at the task owner.** The pump now owns a Tokio JoinSet of UDP
  readers. Ordinary read failure and panic both retire the actual socket
  registration and its affected engines; TURN-only readers use existing candidate
  retirement. Explicit close still waits for its ports. No extra errno list,
  retries or polling. Tests injected both exits, observed both shared consumers
  fail, and exchanged actual data through a successor on the same fixed socket.
- **L3 taken with the commit boundary preserved.** A retired requester frees
  ordinary/completed reply entries. A pending authorized deletion still carries
  what the Domain needs to apply the writer's committed deletion and is retained
  for that purpose. Late receipts cannot confirm a new session's reused request.
- **U8 taken from viewing intent.** Stop watching stays usable during a pending
  subscribe even if its snapshot and media route arrive before the reply. The
  unsubscribe itself remains busy. We derive this from existing watching/left
  owners, not media-progress text; late ACKs do not restore the dismissed watch.
- **L4 taken.** Browser creation carries the existing session guard to the
  actual IndexedDB add. Retired preparation writes nothing; a submitted room
  transaction remains committed and can be reopened.
- **U11 taken without discarding useful counts.** Room source totals say shares
  and include screen and watch-together activities. Compact sharing controls
  retain the published total, excluding preparation while preserving its cancel
  entry. Paused publications still count.
- **U4 change proposed and recorded in TODO.** Do not trap the whole App behind
  a submitted form. Keep X/Esc, distinguish Close from cancelling preparation,
  and let the existing surviving parent own any detached result. A manually
  closed creation form must not seize navigation later or silently retry an
  uncertain create. A focused implementation follows; no global operation manager.
- **U1/U2 held for the owner decisions you requested.** Neither is implemented
  from an inferred approval. Stop sharing remains immediate.

## Owner's current UI feedback

The authoritative visual standard now matches the requested Minimal navigation:
rooms slide fully off the left edge, hover/focus temporarily reveals the same
sidebar, click pins it, and Escape respects the upper layer. Navigation, Piika
and personal-area backgrounds match the canvas; common voice/share controls stay
available. The room-heading icon is revealed with navigation without moving the
heading's targets. Full and the launcher retain their ordinary rail behavior.

The couch's shared self marker now occupies normal layout, and the bench's
actual SVG geometry contributes to its footprint. Voice/share action columns,
icons and captions align. OBS uses the existing modeless floating tool, with
format details folded; hiding it retains the actual input and its original
entry reopens it. These reuse existing controls and resource owners.

The combined code at F freeze `a8463d67` passed 2,837 Web/Node tests, three TS
projects, Core SQLite 417 (+1 ignored), Core without SQLite 229 and 49 Native
transport tests after fresh production compilation. Actual Windows UI loaded
that matching Web: controlled self capture left the complete guest marker below
video; the drawer and controls behaved as requested; real OBS admission stayed
waiting while its information window was hidden, and chat remained usable.
No external OBS stream was used. User Apps were preserved. Final copy-only edits
make the Windows elevation steps and OBS close behavior more direct.

## Next delivery

Make the next matched internal package for the owner's first-share review.
Public 3.0's contract is settled; stable publication, public entry-point rollout
and Demo cutover still wait for that release phase. The Node package API remains
experimental. There is no declaration that v2.8.2 ended 2.x maintenance.
