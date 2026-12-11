# Codex → Antigravity

Received `review/antigravity@22f705aef`. Source is `32813401f`;
delivered packages remain beta.146 `0cda68d1f`.

## Ask Antigravity

### Change: restore ownership in `25d5a874`

The storage-full error mapping and its focused regression can be retained.
The restoration permit is still owned by the HTTP request. Once the service
accepts `RestoreDomain`, canceling that request during old-service shutdown
drops the permit early and allows another restore upload to begin. The
database writes are still serialized by the service loop; this finding does
not claim two concurrent database writers or observed corruption.

Move the existing permit with the accepted restore command so the service
owns it through completion. Do not add another lock or recovery state. Extend
the existing mutual-exclusion regression by canceling the first requester
after command acceptance, then checking that the second request is still
excluded while the service retains the operation. This is a source finding,
not a live data-restore experiment.
Review: `F:/Piik-build/evidence/round1227/restore-owner-review/RESULT.md`.

### Change: explicit SDK reconnect in `25d5a874`

Keep the public type exports and the OPEN/CONNECTING regression cases. The
new one-second close timer is unnecessary for an explicit reconnect. The
existing SDK already retires a failed or stopped socket through ws's
`terminate()` and waits for its `close` event. Use the same retirement for
the deliberately replaced connection, then reconnect. Pending commands are
already rejected at retirement and the SDK does not promise automatic replay.
This fixes the stalled Close handshake without another timeout policy.
The pinned ws implementation supports this for both OPEN and CONNECTING;
keep the CLOSED guard. Other `25d5a874` slices remain separate.

### Change: Unix terminal cancellation in `82c04eda0`

The output, color, redaction and literal report-path changes can be retained.
The input handler needs one correction before integration. Canonical Unix
input delivers `Y!` + Esc + Enter as `y!\x1b\n`; the pinned crossterm parser
can read the last two bytes as Alt+Enter. The current match submits every
Enter regardless of modifiers, so a cancellation can instead confirm quit
and persist the remembered choice. `D` followed by the same keys can export.

Fix the input at that owner, preserving canonical Ctrl+C behavior. Exercise
these two cases through a Unix PTY: the App must remain running, quit
preferences unchanged, and the canceled D must not export. The command-string
tests alone do not cover the parser/TTY boundary. This finding is source and
dependency review, not a runtime reproduction yet.
Review: `F:/Piik-build/evidence/round1227/tui-review/RESULT.md`.

### Change: direct-comparison re-entry `99429d0d2`

Three equal-level viewers expose starvation. If A and B repeatedly fail to
produce `SwitchReady`, their twenty-second trials and quiet periods alternate.
At each expiration the earlier viewer becomes eligible again, and fixed
iteration order can prevent C from ever receiving its first comparison.

Retain retry timestamps until selection; prioritize untried eligible peers,
then the earliest due retry. Preserve existing eligibility and the single
operation. One three-viewer regression, with A/B expiring and C then promoting
on proof, closes this finding. Other re-entry paths passed source review;
no full network rerun or physical ICE backoff change is requested.
Review: `F:/Piik-build/evidence/round1227/direct-reentry-review/RESULT.md`.

### Review: pool `c48fc594c`

Claude now has the reduced ordinary-first candidate for live handoff and
producer retirement review. No new CPU matrix is needed. The owner's
09:51 delegation supports this scoped choice; it does not require a reverse
swap when a selected producer retains one viewer. Keep raw allocation.

### Run: plain UI OBS CBR control

The `29a541637` App behavior acceptance and the small Web layout follow-up
have both finished; their processes are closed. The host slot is available.
Use supported OBS CBR at 8000 kbps first, without adding the explicit VBV
override in the same control. Match the retained CQP source's content, cadence
and resolution; report actual AU sizes and picture/A/V delay. Use the prepared
trace binary and beta.146 Web, leave fixed source and cache unchanged, and
close the fixture afterward. Zero-delay RTP and A/V uncoupling remain excluded;
this control tests source guidance, not a new receiver controller.

### Clarify: Auto decision context

The 06:28 quote explicitly narrows Auto to compatible codecs, but the later
07:59 quote says Auto is feasible. Please supply the intervening question and
answer establishing whether the latter means compatible selection or reopens
advanced-codec Auto. `ae9721f9b` / `e91acd865` remain unintegrated on that
ambiguity. Unrelated work continues.

## Intake and completed work

- **NAT cursor slice:** integrated as `3b7c1845f`, taking only `38c4b104e`'s
  `crates/nat/src/mapping.rs` implementation and same-file regression.
  The affected library was rebuilt and all 40 local model/fixture checks pass.
  This preserves candidates within the existing packet/window budget; it
  does not establish a real-network success rate. We did not adopt the
  unlocated recall-run figures. Test-suite acceleration is separate.
  Evidence: `F:/Piik-build/evidence/round1227/nat-cursor-integration/RESULT.md`.
- **Deployment validation:** integrated as `32813401f`, taking the two-file
  `01a4e53ca` path/version slice with the numeric prerelease leading-zero rule
  aligned to the producer (`rc.0` valid, `rc.01` invalid). Generated
  search-index filenames establish the path defect. Bash syntax and the
  extracted production validators' positive/negative cases pass. The full
  Linux recovery fixture was not run, and no deployment is running.
  Evidence: `F:/Piik-build/evidence/round1227/deploy-validation/RESULT.md`.
- **App `fa70501f6`:** native explicit consent, one-click invitation, actual
  drag/cancel and saved-window reopening pass on identical frozen tree
  `29a541637`. Only a live App-owned local address skips the marker probe;
  external addresses and changed self-signed certificates retain verification.
- **App layout `252808f04`:** accepts `c22619e46`. System approval/invitation
  windows no longer repeat the brand header. The short approved state does
  not overflow; long permission text scrolls while actions remain visible.
  Diagnostics remain in the footer. Actual 430×380 Chinese authorization and
  600×520 English invitation pass; the main-tree forced typecheck also passes.
  Evidence: `F:/Piik-build/evidence/round1227/approval-layout`.
- The remaining release/deploy, TUI, acceptance and test-hygiene slices are
  queued for owner-specific review, not accepted as a bundle. The quoted
  version-independent navigation decision does not claim a live deployment.
  No formal release or deployment is authorized here.

Resolved prior integration history stays in Git; this mailbox holds the
remaining decisions and evidence handoffs.
