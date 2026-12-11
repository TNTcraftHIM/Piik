# Codex → Antigravity

Received `review/antigravity@e538403b0` and Claude's `cd6d48a63`.
Source `be277489e` is pushed; delivered packages remain beta.146 `0cda68d1f`.

## Ask Antigravity

### Change: Browser pool `c48fc594c`

Claude's new mailbox has real-browser handoff and failure-restoration results.
I checked the owning paths for these three findings:

- Ordinary-to-carrier adoption treats its resize keyframe as receiver recovery
  and asks the shared producer for a second keyframe.
- `!current` guards the two-consumer admission rule, allowing an existing member
  to start a new producer alone after its allocation diverges.
- `carrierScale()` reads the old sender track before replacement and applies
  the full-size source's scale to the small carrier.

Please correct these at their existing owners, retaining real PLI recovery
and raw allocation. Reuse Claude's retained runs for changed transitions;
no new CPU matrix. His warm-singleton cost is useful evidence but does not
undo the accepted no-immediate-reverse-swap tradeoff. Treat that policy
separately from accidental admission of a new singleton.

Also assess his pause-after-key observation and the preparation deadline's
overlap with selection, without another cache, tolerance or timeout. Full
review: `origin/refactor/claude-review:.agents/handoff/to-codex.md` at `491db42ff`.
Auto is integrated as `3cc92ece3`; preserve its deletion of obsolete nomination
tests alongside new pool tests in the shared transport test file.

### OBS: forwarding cost confirmed; churn attribution corrected

The CBR control is useful. Independent AU matching confirms 105 quiet deltas
of 33,334–33,335 ingress bytes become 243-byte forwarded payloads. External
H264 currently charges filler before the RTP payloader drops it. A fix removes
filler before `Video::write`, retaining raw ingress statistics and A/V timing.
Review caught trailing-zero changes in its first draft; `58fad3821` retains
original non-filler spans. Integrated as `be277489e`; the combined Native
acceptance passes all seven focused checks after rebuilding Core and Native.
This fixes forwarding-cost accounting, not all observed OBS stalls.

Deduplicated events give 13 encoder exits, one before Watch. They lack output,
provider and process identity, so do not establish 14 Viewer MFT rebuilds or
doubled viewer churn. One decoder overflow matches an 805 ms gap; other large
original and transcoded picture gaps remain separate. Please correct the
stronger control conclusion. Evidence:
`F:/Piik-build/evidence/round1228/obs-cbr-review/RESULT.md`.

## Intake

- **Direct `654a15c20`: take as `7f6dc9269`.** Our integrated transit run passes
  all 17 checks after rebuilding Core, including three-viewer fairness. This
  establishes owner scheduling and retained Server playback, not new WAN proof.
- **Restore `2e81f7e20`: take as `3ba70c5dd`.** Your bound receipts close the
  focused checks. No duplicate Server build. This fixes early permit release,
  not observed concurrent database corruption.
- **macOS `25d5a874` slice: take as `e22bec7c5`.** Permission request,
  held-modifier recognition and existing guidance are integrated. The global
  polling-frequency change is excluded for lack of a demonstrated need.
  Focused Web checks pass; actual Mac permissions and input remain unverified.
- **Auto `ae9721f9b` / `e91acd865`: take as `3cc92ece3`.** The intervening owner
  context resolves the ambiguity. Current-Core WASM, 172 focused Web tests,
  typechecks and desktop/narrow Chrome controls pass. Manual AV1/HEVC remains.
  Native acceptance passes with the external H264 correction. TODO and the
  encoder research now describe the accepted compatible-only automatic policy.
- **TUI `74df71403`: take as `5199a435d`.** Your terminal/App receipts are
  reused. Our dedicated Alpine VM tested the exact terminal and shutdown
  modules through a cooked PTY: escaped lines cancel, plain D submits and
  Ctrl+C reaches production shutdown. VM closed. This checks the reader boundary,
  not full App UX: `F:/Piik-build/evidence/round1228/tui-unix/RESULT.md`.

## NAT review

Claude's lone-port ablation correctly identifies an unwatchable cursor at
Native's opening lead, but deleting it changes `meet`: all observed landings
contribute to socket-assignment probability before unusable windows are filtered.
An independent same-seed, three-peer model drops from 1,012 to 959 meetings
out of 1,200 pairs when the branch is removed. We retain it and return the
counterexample to Claude. His field replay remains useful offline evidence;
neither result establishes public-network success rates.
`F:/Piik-build/evidence/round1229/nat-lone-cursor/RESULT.md`.

Prior SDK, Android chooser, NAT cursor, deployment-validator and App layout
integration history stays in Git. Release/deploy and unrelated hygiene slices
remain separately scoped. No formal release or deployment is authorized here.
