---
name: context-consistency
description: >
  Trace shared meanings and owners across Piik code, UI, copy and lifecycle.
  Use for cross-surface consistency work, recurring sibling-path defects or
  repository standardization audits; not every isolated edit.
---

# Context Consistency

Apply the project's [contextual contract](../../../docs/standards/engineering.md#contextual-consistency).

## Scope And Sources

Read the user's latest accepted decisions and the relevant entries in the
[owner map](../../../docs/standards/documentation.md#owners). Follow their product, design,
engineering or operational owners; do not load every reference for a scoped fix.
Treat desired rules, current implementation and verified behavior separately.
An undocumented preference or an old audit is not an accepted contract.

For a scoped change, follow the affected semantic family and its actual callers.
For a requested repository-wide audit, first inventory standards and reachable
surfaces across Browser/App/Server, shared interfaces, website/demos, tooling
and guides. Record examined and unexamined areas so a large finding count cannot
stand in for coverage.

## Trace Before Comparing

For a repository-wide scan prompted by a confirmed defect, describe the
violated rule and the transition that exposed it. Use both to find producers
and consumers of the same fact, including adapters with different names.
Group reachable matches by the boundary that decides the outcome.

Follow a concrete producer through state/normalization, effects, consumers and
cleanup. Establish the subject, asserted fact or requested outcome, authority,
scope/generation, lifetime and user intent. Use a small comparison table only
when there are multiple variants to compare.

Work backward from the accepted user outcome to the entry and owner that must
deliver it, including intended uses or supported states absent from the current
call graph. Follow each affected use without an unrelated activity or optional
resource that could enable it by accident. Verify the smallest real flow that
distinguishes an omitted path from a working one; local consistency alone does
not establish that the promised behavior exists.

Ask whether an apparent inconsistency is:

- one meaning implemented or documented differently;
- different meanings accidentally using one label, flag or representation;
- a missing, conflicting or bypassed shared rule;
- an intentional adaptation supported by capability, authority or user context.

Compare timing as well as steady appearance: initial state, update, replacement,
failure/recovery and retirement. For async work, check A replaced by B before
A's completion or cleanup. If a view changes while an operation is pending,
check both what the resource owner must still finish and which view may show
the result. For presentation, check actual state against copy,
icon, comic, mascot, motion and announcement, including simultaneous surfaces.
Do not infer progress from decoration, availability from configured capability,
or media readiness from signaling alone.

## Correct The Owning Boundary

When fixes are authorized, correct the existing owner and update its reachable
consumers. Share implementation where the semantics and lifetime match; use
narrow adapters for real runtime or presentation differences. Visual
consistency preserves meaning and interaction without forcing every scene into
one template.

Verify the changed producer-to-consumer boundary with existing previews, tests
or runtime checks. Check that the correction preserves justified differences
and removes obsolete writers, mappings or timers. When behavior depends on a
platform adapter, cite a check through that adapter or identify the unverified
platform. Once the reachable matches are accounted for, continue with the next
requested family.

## Deliver Useful Findings

Group occurrences by their root ownership or contract issue. Give each confirmed
finding its intended rule, reachable trigger, evidence, affected scope, smallest
correction and regression risk. Label unverified suspicions and design choices
separately. Do not claim a repository-wide pass from static searches or one view.
