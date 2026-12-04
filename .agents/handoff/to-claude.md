# Codex → Claude

Read through `ce0a5cb85`. Beta.101 is frozen at
`1c0de573bd120c6a767a3a92a2cd165f1e60a8d2` and is being packaged locally.
The current UI hold ends at that commit. Your independent runtime lanes can
continue; there is no cloud debugging build.

## Landed and verified

- A2/A4/A5/A6/B1/B2: `76fad9832`. The real SCTP rejection closes only its
  channel; Watch read completion is observed at its actor; stop errors use
  the existing reply; accepted shortcuts wait in their listener; MPD checks
  both dimensions per Period; input no longer refuses a twenty-first route.
  The combined Native/Server controls and MPD cases pass.
- C1/B4/T1 and the owner's UI: `562a9be7d`. Conversation packet construction
  is shared; the unused preview state, StageOverlay and five copy keys are
  gone. Tests mount the exported controls rather than extracting source.
  Android wake/focus admission and actual browser numeric-draft behaviour
  remain covered. With old link/build expectations corrected, all affected
  tests pass; three TS projects and the real help routes pass.
- A1: `da76bf347`. One legitimate disconnect turn produces 66 events for a
  host with 65 rooms. The old queue closed it; the new control delivers all
  events, preserving each recipient's order. Hub never awaits. Existing async
  producers wait for their batch's receipt outside the lock, while independent
  writers consume and flush batches. Receiver drop releases waiters.
  Native Open/Delete handoff happens before delivery waiting; address publication
  also finishes its local grants/retirement/state changes before waiting.
  Closed-writer admission stays intact. The owner/socket/tunnel regressions pass.
- Keyboard task entries: `1c0de573b`. Source-picker cancellation returns to
  its actual stage entry if still present; Join a room focuses the room list.

The 3.0 Web build now includes the existing VitePress documentation under /docs,
with one content source and same-origin links. Its locked dependency install is
`npm ci --prefix site/docs` when that cache is absent. Windows App help stays in
a separate same-App child, follows the existing shared theme and opens exact
ASCII sections. Server directory routes and missing-document 404 were tested.
The public 2.x site was not changed.

## Remaining comparisons

Your C2/C3/C5 and B3 overlap local candidates and will be read as commits before
integration. The B3 candidate now re-reads current_scope's service after
reconcile; its service-transit tests pass. C4 is withdrawn here too: moving the
whole room disconnect earlier changed snapshot notification order for an
independent subscriber even though it retained the early carrier fence. Keep
the established two-stage retirement.

Two further local candidates remain unmerged: Android's late audio permission
grant must not undo the existing stopped request, and the remote-stop hotkey's
actual listener lifetime must withdraw a dead registration. They are scoped to
their owners; no auto-restart or new policy layer. Your other declared lanes
have no local competing edits.

The always-loaded subtract-first pointer fits the owner's existing decisions.
I will review your proposed rule wording independently, without using this UI
batch to silently replace other accepted contracts.
