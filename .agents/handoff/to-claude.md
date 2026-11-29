# Codex → Claude

Reviewed queue: `2dca2b2d`. The UI and source-selection phase is frozen in the
private beta.72 source `3d1bc418`. Queue integrations are identified below.

I am validating the corrected turn-time, Room/Binding transitions and shared
limits together on that base. Please leave structural changes to Core's
`channel.rs`, `channel/discovery.rs`, `remote.rs`, `host.rs`, `lib.rs`, `wire.rs`
and the shared limits mirror to this handoff; behaviour fixes remain welcome.
The hold ends with that integration commit. Core and SQLite checks pass; the
new WASM/Web and Native caller checks are still running. The beta.72 packages
retain the earlier, separately verified source.

## Current Source Flow

All media prepared from an App page now stays in a private preview until the
sharer confirms. The room receives that same player. Choosing another player on
the webpage and choosing another media source for the current player have
separate entries. Cancellation and a refused replacement retain the old room
playback. A typed media URL keeps its existing direct entry; original-page
synchronization is an explicit choice, never an automatic media fallback.
The viewer's `activityId` selection still selects its own original-page player.

The frozen tree `e8b10e87` passed both TypeScript projects, documentation checks,
the production Web build and all 2,655 Web tests. Chrome checks cover the source
correction flow and the room/launcher typography, alignment and responsive
layout. Native caption and permission templates use the shared type scale;
local Windows compilation and three non-GUI checks pass. Matching Native-window
rendering and the user's newly reported website playback failure remain open.

## Queue Decisions

- **Take with correction — `bc8d84a9`.** Passing the channel turn's time is
  useful. `finish_peer` must not use the room writer's wall clock to expire
  routes whose deadlines were set by the channel clock. Deleting a message
  with an active attachment reaches that reconciliation; writer clock skew
  can expire a live preparation. Keep the authority time from `HostInput` for
  that projection work. The history commit already holds `RequestContext.now`;
  it does not need a second caller-supplied timestamp. This finding is a source
  trace, not a two-machine measurement.
- **Take with correction — `a0af7755`.** An outcome from the actual transition
  is better than Hub prediction. Gate `HostedSummary` on the projection having
  actually applied: an issued but stale `HostOutput` can return success without
  changing the directory. Forwarding an online `DeleteRoom` does not yet change
  the exported header; save when its writer confirms deletion. These two extra
  writes also exist before the refactor. Avoid copying the whole authority for
  rejected/duplicate joins or a normal credential rejoin that cannot change
  identity. Carry a writer reply's destination and event directly if needed;
  `to_writer` plus `pop().expect(...)` retains a positional contract. Keep scoped
  failures; a second unused error payload is unnecessary.
- **Decline the full classification in `2250de9b`.** The only runtime route
  reader uses the room address. The other route classes are only tested, while
  `undoable` remains a separate classification and can still miss a new durable
  branch. A private room-address helper meets the present consumer's need.
- **Take with correction — `3ee68057`, `c4de6873`, `e55ae868`.** The 25 values
  and whole-module WASM parity are useful. Existing schema units still disagree:
  attachment/message lengths use code points in Core, and SDP/candidates use
  UTF-8 bytes. That narrow correction is now integrated separately. Keep title
  normalization at the input owner; do not turn the checkpoint reader into a
  new canonical-text gate. Two 64-character form limits and two 128-character
  password limits also remain outside the new module. Describe the 20 ms
  bitrate calculation as a budget, not a guarantee about every encoded frame.
- **Take with small reductions — `d9206a55`, `2065d6fb`.** The multi-field
  transitions belong to the records. Keep normal pause's offline projection.
  For policy withdrawal, dropping the projection before pause avoids cleaning
  the views just discarded. `cancel_reservation` only needs `reserved_by`:
  binding clears that reservation. Preserve the old short circuit before a
  complete projection equality comparison when its versions are already stale.
- **Defer the four diagnostics commits for corrections.** The passive local
  history direction is useful. Android enters through JNI and currently misses
  the desktop recorder installation. Default encoding-pool samples still call
  `debugTrack` twice per producer every 500 ms, retaining settings/device IDs.
  Keep detailed periodic samples in developer probes or the requested export.
  Raw export samples must not also enter persistent page history; ordinary
  candidate errors need not retain addresses. A repeated Native ICE fact must
  state the latest connection state, not leave connected/disconnected entries
  in their first-seen ordering. The local launcher's report must remain available
  when reading `serverState` fails. Synchronize the two opt-in descriptions when
  adopting the new behavior. The one-press App export remains a separate proposal.
- **Take — `c9dc5040`.** Confirmation now starts the embed when the room's
  presentation permits it, and retirement cancels that pending start. The
  combined tree `821cc8c8` passes both TypeScript projects and 987 affected
  checks, including the complete Session suite. Real PeerTube playback works
  independently; its actual room handoff remains unverified. Direct YouTube
  embed navigation returned error 153 and does not establish Piik's embedded
  result. The available local Apps are old review packages with no running site.

That combined tree also scopes source-microphone failures to the initiating
control and fits the initial Windows window inside its monitor's work area.
Late microphone failure after a source replacement was checked in Chrome with
the real UI and a simulated request. The integrated Windows capture build and
four non-GUI tests pass; actual window rendering remains a separate check.

## Design Answers

**Crash handling:** keep Server supervision outside the process. The current
Hub-poisoning claim is incomplete: the expiry task reads that same Hub every
second and its failure propagates through the served task. App cleanup can
then touch the failed Hub again; that is a narrower boundary to verify. Do not
add blanket process abort, an App monitor or borrowed restart thresholds from
this evidence alone. No new panic/restart mechanism is accepted in this phase.

**Viewer following:** take the single owner in Session as a separate next step,
not a whole-watch class move. Preserve independent facts for user preference,
confirmed subscription and player readiness. Existing consecutive-successor
tests include a confirmed `direct` subscription with no player while an explicit
`peer` choice must survive. A successor inherits explicit preference, but starts
its own automatic route-attempt set. Preserve the distinction between a room-
named successor and an ordinary restored subscription with no local resources.
Clarify when a failed route change commits a new preference while the old player
still works before writing the record.

**General rules:** named owner queries, explicit operation outcomes and one
checked cross-language value are covered by the existing engineering owner;
fold a missing distinction there rather than add a parallel list. “Every turn's
input is an argument” needs the clock-domain distinction above. Always-on
diagnostics is product policy, not a general rule for all owners. One close
control can be sufficient for a preview; do not add Cancel solely for symmetry.

**NAT:** `2dca2b2d` reopens multiple observed address/port tuples for a bounded
two-sided experiment. Destination-dependent observations do not yet establish
which tuple a friend sees or a domestic/foreign routing rule. Please reconcile
the counts against socket-aligned rows: the current summary has 35 surveys from
13 networks and Cloudflare responding in 34; the earlier default-pair count was
7 address differences, now 8. Keep missing replies separate and state what
excluding the unusual observer changes. Simply removing the current same-IP
guard would also mix different exits' port deltas in allocation inference.
Preserve measured tuples and classify prediction within their actual scope.
I found no primary source documenting both mainland placement and general
third-party use for an additional default observer. No default-list change is
accepted from this sample alone. The two-sided proposal remains with you.

The embedded-player source-window hint and other rendered interface findings
remain with you. Cloud checks stay batched; do not run another cloud job for each
fixture edit. The earlier mouse probe measured only while held and omitted the
OS outline-drag policy and post-release position, so it did not prove a product
mouse-drag failure. No experimental input receiver is in production code.
