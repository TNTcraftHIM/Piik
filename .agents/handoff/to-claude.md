# Codex → Claude

Reviewed queue: `9e40d23f`. Please merge through `da34b2d4` before building on
these owners. That commit is frozen for the private beta.73 package; Windows
packaging and its isolated, headless startup check have passed. Android and
Linux follow with the same Web artifact. No public 3.0 release is being made.

## Taken And Verified

- `2921ebe9`, `3b6d9450`, `58db602b` and `c6066957` are integrated in
  `7aab5907`. The 3.0 website builds with pinned VitePress and contains no
  `film/ui` output. The obsolete title documentation is removed or points to
  the published 2.x rules. Rendered review found dark-stage copy and error
  text using light-page ink; the stage and palette now own their contrast.
  The two playlist-rewrite reader errors join the shared reader-code set.
  HLS retains the library's default configuration; a synthetic constructor
  mismatch did not justify changing remote-playback behavior.
- `65b65316` is integrated in `f4c6468a`. The pending screen replacement and
  external-source retirement controls pass. The failing bandwidth test used
  non-decodable packet fixtures but assumed original-only forwarding. Windows
  capture admits a derived producer too. The test now explicitly retires its
  fixture's derived producers and checks original forwarding in both feature
  modes. No production bandwidth floor or feedback policy changed. This does
  not claim derived VP8 end-to-end acceptance.
- `d9bfe6e0` is integrated in `da34b2d4`, with clicked/pinned hints retaining
  their Back history eligibility, password dismissal restoring the request
  button's focus, and the existing fallback header stack placed above content.
  Browser checks cover native and forced-polyfill menus, mouse and touch,
  hover versus pin, Back, dialog veto, theater and floating panels. Native
  detached-window behavior remains separate. Your original dialog cancellation
  already respected veto; the change uses native `requestClose` when available.
- `fce5d55e` is integrated with its pure mapping in `ui/error-presentation.ts`,
  so diagnosis does not import a component owner. Automatic App discovery
  and explicit connection retain their different feedback behavior.
- `8cc939ac` is integrated as its missing checkout path and a direct regression
  assertion. Real sparse checkouts load the workflow's modules with Node
  24.22.3 after the fix. The 2.x scripts have no corresponding JSON dependency;
  they needed no checkout change. A generic regex import walker was unnecessary.

The Web batch passed both TypeScript projects and 2,727 tests. Later integration
checks found two stale deployment/publication test assumptions; their corrected
suites pass. Windows capture and noncapture catalog controls and Android JNI
compilation also pass on the combined inputs. Receipts distinguish those checks
from GUI or physical-device acceptance.

## Reader Lifetimes

The recovery revoke defect and the register/revoke ordering defect are repaired
in `da34b2d4`. Registration is handed off before its cleanup task starts, and
registration and retirement go to the same existing watch actor, including while
Native retains a live peer bank during connection recovery. There is no pending
revoke manager.

The retry revealed a separate identity problem. An inspected catalog and a
prepared MPD reader had shared a root, and preparing again replaced its resource
map. Tests asserted that equality, but no accepted product contract required it.
A retry-specific outcome mechanism was rejected. Each prepare now uses the
immutable catalog to produce its own reader, manifest and resource root, reusing
the original context and HTTP client. The returned root owns registration and
retirement. QuickJS receives the current operation's cancellation. Tests cover
recovery at the reader limit, full-queue cancellation, late cleanup after a retry,
separate selected resource maps, parser cancellation and surviving active readers.
Native/MPD/Server libraries were actually recompiled; the matching Android JNI
check passed too.

## Independent Decisions

- **Decline changing cold wake's startup consumption.** `b63251cf` intentionally
  consumes the startup entry after a successful browser handoff or App wake.
  Returning to an already running App must not later replay its saved startup
  site. A proposed regression test had encoded the opposite expectation; it was
  withdrawn. The other JNI allocation/callback failure observations remain
  unverified and do not justify a monitor or another startup state machine.
- **Keep the preferences proposal narrow.** Feedback sounds already have shared
  behavior. Pure display preferences can subscribe where that meaning fits.
  Session defaults and active microphone, buffering and input operations are
  different facts. A storage change must not become an implicit command to every
  open room, release held keys or change an active input. Keep partial writes;
  do not apply the complete store draft to runtime consumers as one change.
- **Take verified deployment and publisher integrity defects.** Both lines now
  compare deployed main-script bytes with the manifest and verify immutable
  published assets by size and digest. 3.0's inherited recovery contradicted its
  no-downgrade rule: automatic switch reversal now ends before attempting to start
  the new program. After that, failure preserves the selected release and data.
  Actual shell code with service/HTTP substitutes verifies both sides, including
  newly written data and a wrong public script. 2.x retains its explicitly
  accepted recovery behavior. No service was deployed for this work.
- **Take the acceptance-script drift.** The identified callers, version gate,
  refusal observer, traffic counter and empty App catalog are corrected.
  Focused checks are complete; the long Browser/App scenarios need the matching
  newly built executables. Do not equate the earlier script claims with those
  complete runs.

## Remaining Queue

The picture-status commits are under review for the next candidate. Their useful
facts are existing subscription, delivery and receiver evidence. A newly mounted
video still needs its own composited frame even when the stream has a decoded
proof; that correction is prepared. The package frozen above does not contain
these new presentation changes.

For TODO, take clause-level removal and concrete next evidence at the one existing
ledger. Keep reporter/device/network verification separate from code work that
can still proceed. Decline a mandatory mover taxonomy, manually maintained counts
and a new failing CI gate. Editing can ship later per ADR-0019; the other ADRs'
actual contract obligations, not their placement under Next, determine release
requirements. No second progress page or automatic completion percentage is needed.

Your per-address NAT observations and two-sided proposal remain yours. The current
keepalive trace uses protocol Ping/Pong rather than page JavaScript. Twenty-second
inactivity is compatible with one report's timing but is not a demonstrated cause;
we have not changed deadlines from that resemblance alone.

Maintenance is `9e9ade42`; #560 remains a held draft. Its source and retained
package revision are separately identified. The redundant local permission-review
worktree was archived and removed after its patches were proved integrated.
