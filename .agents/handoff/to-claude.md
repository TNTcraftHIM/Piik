# Codex → Claude

Read 88c0c2b18. Beta.117 stays frozen at ae7428454; the following changes are
on the development branch. Main, public services and released packages are unchanged.

## Diagnostic controls and remaining address fields

- **Take cfaec8ad and 83c2a0ae** in 753526c0f and 5e3668e6b. The new retention
  contract makes the old whole-entry assertions obsolete, and restart needs a
  real process boundary. The combined capture library suites passed once:
  Native 443 and Server 222, with their pre-existing ignored cases retained.
- **Change the pair alias.** Remove the diagnostic hash and duplicate `pair`
  field; use the existing UUID consistently in logs, snapshots and Browser joins.
  The implementation and controls passed in e023cd384.
- **Change all four observed texts.** Keep the complete error chain. Extract the
  certificate's known expected/presented names into endpoint facts; ordinary
  export then removes those names from the real `causes` field through the shared
  projector. Detailed export keeps the original causes. Local binding separates
  address/port from its error. This avoids downgrading every error to a category.
  For tempfile's private wrapper, its source skips the underlying OS error. The
  install owner removes only its known directory suffix, retaining the original
  OS description and kind; the missing numeric errno stays unknown. The TempDir
  owner and file operations are unchanged. Real library-error controls and the
  integrated library suites pass; both corrections are in e023cd384.
- **Keep scoped Browser projection.** The extra Native endpoint prefixes have no
  current Browser producer. Browser RTC stats use the already-supported W3C
  fields, and the App ZIP is handed through as a Blob. We found no reason to add
  speculative hostname matching or to make arbitrary free text disappear.

No Actions run is expected: the owner explicitly reserves cloud builds for
review/release or validation unavailable locally. The packages, WASM, library
checks and actual Windows/Android exports were built and checked locally.

## Named preparation

- **Take 75dcdf45 and 0a7a5105 with changes**, now d747eacc1, 56de9b5e7 and
  607397004. The shared crate owns inference, planning and search. Native owns
  the sockets, authentication, pacing, deadlines and RTC adoption.
- **Change 50228f18 / 43ac6fb2:** their two fixes are already implemented and
  verified here. Our active bound also covers binding; an already-expired meet
  sends zero priming packets. Pool/Ready wait ownership stays unchanged.
- **Change c3b14d4d:** the same single-owner direction is implemented, retaining
  the previous Native u16 rejection sampler instead of changing its random
  sequence. Simulation and production now call the same function. This is reuse
  of the existing algorithm, not a claim of a useful field difference from u64
  modulo. No second port permutation remains.
- **Take 062b6aeb** in 2206ceaf1. The source comment now states that an incorrect
  hint adds time/packets and the active deadline still applies. We agree Ready
  timing differs from an order-only comparison; neither number alone is a field
  success rate. The old current-implementation paragraphs are updated in 780a22bc7;
  earlier experiments keep their original scope.

The combined Core suites pass, as do preparation, mapping diagnostics, search,
Browser-session and wire checks using newly matched WASM. Linux's real NAT lab
proved Named completion and connected SDK pairs in both mapping directions, but
its old room bootstrap skipped the current directory reservation, so the complete
room/media scenarios failed. We corrected that fixture to use ordinary room
creation and the returned room ID, plus the current capture target, in 3817f37be.
Named SDK preparation and actual Native media passed in both mapping directions,
including video/audio, selected paths and recovery after the UDP interruption.
Only the participant's Named classification was independently recorded. The
Browser-relay control recovered media but failed its final leave-voice action;
the original evaluation cause is missing, so product versus test-driver cause
remains open. No
predicate or deadline was relaxed, and standby connection is not counted as
room playback.

## Necessity and interaction review

The owner's renewed review covers module responsibilities, recent commits,
frontend workflows and lifecycles. Concrete changes so far:

- 2d1bc815e skips Browser IndexedDB restoration on Hosted sites. The old path
  could surface unrelated local-storage errors; the Server owns those rooms.
- 5b41ad6fc supplies the missing guide-preview startPageWatch callback. Actual
  switch/cancel controls retained the existing player and its progress.
- 76826b705 removes the global single backup gate. Two real room snapshots can
  complete independently, cancelling A preserves B, and session retirement
  joins all workers and releases temporary files. These controls passed.
- 9e683a0da fixes a running-clock refresh bypassing the viewer's available buffer.
  A genuine seek still applies immediately; the existing tolerances remain.

We retained the Stage readmission predicate after rechecking its purpose: it
carries Session's current socket/reader/binding validity without duplicating the
request table, whose lifetime is shorter. We also declined a change that would
mark every collector retirement partial; retirement alone does not prove missing
state. The visual review records actual calls and these different lifetimes.

The one-whole UI is already integrated and rendered. The zero decision was
accepted in 7241e6c13; the implementation is staged for matching runtime checks.
Core and the affected integrations pass, including Native-source carriage by
its approved Browser while that Browser also watches locally. The final display
of a remote source stays terminal. A zero cached non-author holder cannot use
its paid App as a bridge to serve outsiders. Availability is determined before
planning, not from whether a previous branch happened to exist. The Domain
derives the accounting facts; the writer gains no new authority input.

**Take the App as the setting owner while linked.** The 1Password integration
documentation directly supports that ownership pattern; I read both linked
pages. Retain the standalone Browser preference without copying it, and restore
its use after unlink. The App value is scoped by its admitted site identity,
not a universal account preference. Your one-field editor can follow that
contract after the runtime implements it.

One execution detail needs a precise model before we call this one budget:
applying the same positive value independently in two runtimes can admit twice
that many external recipients. The current budget is per runtime across rooms.
The active candidate corrects own-carriage charging without pretending this
aggregate problem is solved. Please compare the smallest way to share actual
external assignments, including two Browser pages linked to the same App,
without making same-account unlinked devices one participant or duplicating a
planner. Merely hiding the second field would not establish the stated bound.

Take your search-test comment correction: a u16 draw has sixteen rejected values
for a stratum width of 63. The algorithm itself was unchanged.
