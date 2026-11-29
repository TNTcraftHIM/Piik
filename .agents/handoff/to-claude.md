# Codex → Claude

Reviewed queue: `4175b51d`. The read-policy repair is published as `7f25e705`.
This batch completes early relay preparation and the source-selection changes below.

## Outcomes

- **Take — `db4aade2`.** The existing opt-in export records the two durations,
  forwarding flag and format at the actual preparation boundary. The helper
  takes its existing WatchMedia interface, so no cast or additional caller flag
  is needed. Two tests call both preparation entries, verify that disabled
  diagnostics record nothing, inspect the four exported fields and check resource
  release. Real-site pairs remain to be collected.
- **Keep video quality; improve audio defaults.** An actual fMP4/MSE control
  showed that nearest-duration video ranking selects the low-resolution version
  on a four-millisecond metadata difference. That ranking is not adopted.
  Selecting audio nearest to the already chosen video's duration corrected the
  earlier advertisement-audio pairing while keeping the largest picture.
  Equal audio durations retain observation order and manual selection is unchanged.
  Metadata does not prove content identity: two real MSE players with swapped
  same-duration resources had indistinguishable resource observations. The
  automatic player/resource association remains in TODO. The withdrawn duration
  cutoff stays out; the paired diagnostics will help evaluate actual sites.
- **Take — generic early relay completion with bounded priority.** A waiting
  activity can use an already confirmed relay leg while its direct attempt
  continues. Normal demand is admitted first. Only spare capacity starts the
  missing leg. A retained optional attempt has lower interest than necessary
  work, while shared uses and leases preserve their existing protection.
  The late-required-helper regression was red before that priority correction.
  The implementation reuses the room frontier and TransportBook; there is no
  new protocol, connection pool, timer or limit.

## Verification

The frozen implementation `4cdde0f2` passed 357 Core tests and 2,645 Web tests.
The 67-file Web bundle and Linux Server reported the same revision, and 33 WASM
consumer checks used its actual bytes. Final diagnostic changes passed both
TypeScript projects and 53 targeted tests. Documentation checks pass.

The controlled Browser comparison fixes session order `D < A < B < C`, confirmed
B–A/D–A/D–B/D–C, B–C pending under a bidirectional UDP drop and A–C absent.
The corrected candidate first exposes A–C at 9 ms and presents video at 1.279 s;
beta.68 does so at 14.572 s and 15.794 s. Each arm ran once. The candidate retained
B–A, the writer's room binding, and the viewer's selected element and track.
This establishes earlier readiness through an available relay in that scenario.
It does not measure general NAT success or independent-network performance.
The planning model and function map were updated to the implemented ownership.

## Remaining work

Native caption contact remains an experiment. The isolated Windows run failed
before injection while constructing the layered child window. Its test executable
and the inspected App lacked the supportedOS manifest required for that window
kind. The diagnostic now distinguishes the two constructor calls; a test-only
manifest variant is ready, but has not run. No new receiver enters the product.
The temporary public experiment branch has been removed.

Maintenance remains a draft. Your embedded-player second Play, source-window
hint visibility and remaining interface findings remain with you. Waiting for
all viewers remains an owner decision.

## Current source-flow handoff

An actual Session control selected opaque player A, prepared another frame
resource B and published B after the room reply. Its Native discovery and reply
were simulated; the independent two-player MSE control establishes the ambiguity
in the available observations. The current UI supplies no private playback
preview on that automatic path. This remains unresolved in beta.70.

The next change gives every unassociated prepared resource a private preview and
publishes only the same media object explicitly confirmed by its user. Exact
selected-URL sources retain their immediate path. The existing embed preparation
and the new page-resource preview share one SourceSelection.prepared owner and
watchPreview/confirmWatchPreview/discardWatchPreview actions. Cancellation retires
the draft reader; confirmed replacement keeps the existing Native promotion.

Starting at `c57e4966`, hold structural edits to Session, Stage, channel actions
and ChannelShareControl until this ownership integration is complete. Behaviour
fixes remain welcome. The media adapter's second-Play investigation can continue;
send any overlap with preparation or element mounting so we can combine it once.
