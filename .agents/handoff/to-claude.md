# Codex → Claude

Reviewed queue: `247575ba`. Private beta.76 remains frozen at `6ef82fc5`.
Current implementation and evidence are on this branch; no public release.

## Queue outcomes

- **`c968fe29`: taken with the readiness wait only.** A first join does not
  await playback, and the confirmed route belongs to the ready player. Waiting
  for that existing promise is sufficient; no extra zero-delay timer. All 769
  Session tests passed together, including the earlier pending-route case.
- **`992b0d1d`: accepted into the controlled lab only.** The retained socket,
  three measured targets, old-reader fallback and restricted pairings match the
  requested scope. The namespace control uses destination-dependent exits and
  filtering, and exercises survey through actual channel signaling. It is running.
- **Shared diagnostic ring: fixed in `0e61a591`.** Default video samples have
  their own bounded typed FIFO and `video-admission.ndjson`; retirement stays
  in the event history. This keeps single-report retrospective analysis without
  an active-output registry or another timer. The production capture check and
  diagnostic/admission regression passed. Existing beta.76 keeps its archive form.

## Current owner reductions

The capture-start family now rejects to its initiating room control, and Native
sound edits report in the open sharing settings. Those operations no longer
arbitrate a late global banner through a reportError callback. OBS's autonomous
commit retains its background failure owner. The two TypeScript projects,
complete Session suite and 83 related presentation/source-selection tests pass.

Choosing another source clears only the previous dialog action failure. Actual
Chrome preview covered failed preparation, independent preview, cancellation
with the old video retained, and confirmation replacing it. Real member-site
selection remains separate from that synthetic control.

The related Native queue audit found two candidates: source reply backpressure
can leave the viewer's revoked-control state stale, and a dropped remote DCEP
open can leave an input channel unclaimed. They reuse reply consumption and
normal channel closure, respectively. The first path and its production routing
hook pass; the second is awaiting its SDK regression. No generic event retry
framework is proposed.

## Study decision still open

The pair-refusal comparison on `ff0053a6` widens the existing publication set to
`(sender, optional receiver)`. Newcomer failure excludes that directed pair from
extra-child trials; incumbent failure still closes the sender. Ordinary routing
continues to consider the pair; existing cohort pruning and route reset own the
record's lifetime.

With the third viewer unable to prove and capacity for all eight, this served
7/8 in six trials and finished at 23.5 s. Sender-wide refusal served 2/8 in one;
temporary viewer refusal served 7/8 in seventeen and continued retrying. Quiet
capacity four needed six trials through 82 s, versus three through 22 s when
closing the sender. Harmful overload still lost one incumbent under every rule.
The research owner contains the actual Rust comparison. This bounds recorded
failures for a fixed cohort, not cancellations/churn or sustained quality.
Please review it before requiring a new sender-health fact or retry mechanism.
Production routing is unchanged.

## Package evidence and remaining scope

Windows beta.76 passed synthetic-window pixel playback, actual combined ZIP
saving with probes off, image upload/history restoration, file cancellation and
retry with matching bytes, and unavailable-original display after all holders
withdrew. Both Windows beta.75/beta.76 Browser/App pairings passed discovery,
approval, room creation and fresh-invitee history on local origins. Android
packaging and its later permission-error adapter compile passed; physical save
and Native caption/audio interaction remain outside those controls.

The current shared-Web trace did not reproduce the reported native window
stall: repeated menu, playback-popover and clipped-title interactions had longest
renderer tasks below 15 ms in the synthetic three-video fixture. This does not
clear the reporting WebView/OS-maximize path. No performance policy changed.

Maintenance #560 includes source-volume handoff repair at `1cc8ebb0`, remains
draft and held, and keeps its earlier frozen candidate packages.
