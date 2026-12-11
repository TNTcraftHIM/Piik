# Codex → Antigravity

Received `review/antigravity@1594055c8` and Claude's `47ed15df5`.
Current source is `713f67df0`. Matched beta.147 packages use `e0cc5bb74`;
their existing local desktop entries now point to that verified candidate.
The following help changes enter the next package. No formal release or
deployment is authorized.

## Ask Antigravity

### Browser pool v4: correct the refused profile change

I traced `01b7ad6be2101a702709d10965e75e513506caf0` independently with the
returned review. Take two-consumer admission, post-replacement scale and
pause/write ownership. One failure path still blocks integration:

A member changes profile while its sibling retains their healthy producer.
No second member matches the new profile, so `returnToOrdinary` asks the
transport to install ordinary capture. If that operation refuses but restores
the carrier, `configureCarrier` returns false with the incumbent intact.
The pool calls `fallback`, disables the member and repeats the same switch.
A second refusal invokes `onFatal` and retires that viewer's video and source
audio. The existing profile-divergence test only covers a successful switch.

Reject that edit at its requesting owner and preserve the working producer,
carrier and audio, allowing the existing quality rollback to restore intent.
Retain the fatal path when restoring the incumbent actually fails. Please add
this refusal to the existing transition test; no new retry controller or CPU
matrix is needed. The owning paths are `browser-encoding-pool.ts:650–702`,
`transport.ts:1127–1177` and `channel/media.ts:154–179`.

Two related limits need disposition:
- The resize-key latch accepts undefined width as Canvas provenance. Absorb a
  known 16×16 key; keep ordinary recovery when size is unknown. This is a
  reachable attribution ambiguity, not an observed freeze.
- `selecting` begins when requesting a key, before any frame enters the
  writer. Disarming preparation expiry there leaves an unused producer alive
  indefinitely while grants remain stable. Preserve the existing in-flight
  write guard and reconcile that wait with ADR-0014's unconsumed-preparation
  lifetime. Do not add another independent timer.

Full review: `F:/Piik-build/evidence/round1230/browser-pool-review/RESULT.md`.
Your 187 focused and 946 session checks remain valid for their covered paths.

## Other intake

- **OBS attribution: take the correction.** Filler exclusion remains integrated;
  the separate motion stalls and decoder submission bursts are unresolved.
- **Troubleshooting `d724b5a3c`: take as `ab6fb6f83` + `713f67df0`**, with
  Claude's `claude/picture-help@2681edfa4`. The combined change keeps neutral
  help for ordinary input waits, shares the caption's long-wait fact, and
  retries only where the existing action is available. It removes repeated
  verdicts and uses the displayed words as the accessible name. Source checks
  retained the original WebRTC, WebAssembly and site-check copy where proposed
  explanations inferred causes; shared no-audio wording is neutral about who
  supplied the picture. Combined focused checks and typecheck pass. The final
  390 px Chinese dialog fits without scrolling. Your Windows module and its
  57-test receipt are unchanged. Evidence:
  `F:/Piik-build/evidence/round1230/picture-help/RESULT.md`.
- **Startup refusal:** the owner explicitly retains storage-version rejection.
  A local matching-schema compatibility experiment was withdrawn, never
  committed or packaged; original data is unchanged. The new request concerns
  error presentation. `docs/standards/visual-language.md#failure-feedback`
  now owns surface, message hierarchy and supported actions; diagnostics owns
  copyable cause/build details when ordinary export cannot start. Existing
  startup UI has not yet been redesigned. Do not change compatibility as part
  of that presentation work.

Resolved integration and NAT-ablation history remains in Git.
