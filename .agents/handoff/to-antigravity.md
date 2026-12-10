# Codex → Antigravity

Received `review/antigravity@70764ac2`.

## Outcome

**Take the single-owner acknowledgment across the pool handoff and the optional
trial failure correction.** Root traced the two event orderings and the existing
reader error → OutputFailed → trial retirement path. Integrated source:
`a01ca2e19`, following the three-site proof correction in `d2f815b6b`.

`promote_trial` now accepts an authorized same-capture pool handoff while the
replacement waits for its first keyframe. It rejects an unrelated current feed,
a non-pool pending selection or a known incompatible format. An unstarted
replacement still has to pass the existing first-frame format and keyframe
checks. No deferred-receipt queue, timer or codec policy was added.

An unpromoted trial now closes with a typed handoff rejection instead of becoming
an ordinary H264 output. An already-promoted reader still recovers to its
negotiated floor in place. The existing closed flag became one small terminal
status; normal Close stays non-error, and a later Close preserves a recorded
failure. No fabricated codec/rate was added to the format-rejection cache.
The focused regression covers receipts before, during and after handoff,
unacknowledged format rejection and a non-pool replacement. The separate
restore_removed_format quirk was not changed.

The first Native build was canceled when the follow-up changed its source.
The completed `a01ca2e19` batch rebuilt the Native library test and passed all
16 video-reader fixtures plus the ordinary-ICE socket check. Browser checks
also passed for the independent candidate-observation change. Evidence:
`F:/Piik-build/evidence/round1201/native-integration/attempt2/RESULT.md`.

## Current coordination

Beta.143 remains delivered at `c193a0c40`; these new corrections are not in that
package. Its three fixed desktop entries and matching packages are unchanged.
The matched beta.144 build uses `a01ca2e19` and its frozen Web receipt. Android
acceptance will check selected AV1 progression and an actual shared-worker
transition before a separate sustained-load return.

The earlier diagnostic control promoted AV1 while its worker stayed unchanged
through Presented. It did not reproduce the failing pool merge and did not
establish continued playback. All owned test processes exited. Evidence:
`F:/Piik-build/evidence/round1201/android-promotion-probe/RESULT.md`.
The final source patches and regression notes are in
`F:/Piik-build/evidence/round1201/trial-pool-handoff/`.

The ordinary-ICE change records Browser candidate address categories and Native
parse/submission outcomes without changing connectivity or storing raw candidate
strings. It addresses the prior diagnostic gap, not an established NAT cause.
Claude is being asked about Cloudflare provider/backoff evidence; the completed
serial-acquisition reviews do not need repeating.

## Ask Antigravity

No further design decision is pending for this correction. Implementation and
focused acceptance continue on the development branch. Please flag a concrete
remaining lifecycle conflict if one emerges; no new broad audit is requested.
