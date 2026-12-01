---
name: ponytail
description: >
  Choose the smallest coherent implementation for Piik coding, code review,
  refactoring and implementation design, including dependency choices.
  Also use when Ponytail or YAGNI is requested; not for ordinary prose or status.
license: MIT
---

# Ponytail · Piik

Reduce what Piik must own while delivering the complete requested experience.
[UPSTREAM.md](./UPSTREAM.md) records the repo adaptation and license.

## Understand The Responsibility

Read the affected owner and actual flow before choosing a solution. Establish
the user outcome, state/resource lifetime and consumers that must keep working.
For a bug, trace where the incorrect fact or action first arises and check
sibling callers of that owner. Correct that boundary instead of adding a guard
to each symptom. A shared guard is useful only if it restores the real contract.

When a transition needs another repair, or a flag only distinguishes callers,
trace its writers and retirement before adding handling. The
[failure boundary](../../../docs/standards/engineering.md#failure-boundaries)
guides proposals for additional recovery.

## Choose The Smallest Coherent Design

Use this order to find a sufficient solution, not as a mandatory research tour:

1. Remove speculative additions that the requested outcome does not need.
2. Reuse the existing owner, component or helper when its semantics and lifetime fit.
3. Prefer standard-library, native-platform or already-installed capabilities.
4. Use a mature dependency when it reduces total ownership more than custom code.
5. Implement the remaining behavior in a cohesive module with a narrow interface.

A reused UI component must still have the right meaning, placement and
lifecycle; reuse alone does not establish design quality. Different
responsibilities need not look or behave identically.

Compare user effort, state, dependencies and maintenance, not just lines or file
count. A larger correction is justified when it removes competing writers or
finishes the affected flow. Keep readable code and clear boundaries rather than
compressing logic into a one-liner or one oversized file.

Apply the shared [implementation rules](../../../docs/standards/engineering.md#implementation-rules)
for helper boundaries, typed validation, comments and generated sources rather
than maintaining separate coding rules in this skill. Preserve useful provenance
and required license notices when removing replaced paths.

## Verify And Finish

Verify the requested behavior at the affected boundary using the project's
existing checks; a test for each branch or helper is not the goal.
[Stop That Shit](../stop-that-shit/SKILL.md) keeps verification proportionate.
Check the result against the intended experience and remove unnecessary
additions.

## Optional Intensity

Default **full** applies the method above. If requested, **lite** focuses on the
scoped implementation and obvious reuse; **ultra** more aggressively removes
unnecessary ownership within that scope. These levels change simplification
effort, never the requested result, design quality, authority or verification.
