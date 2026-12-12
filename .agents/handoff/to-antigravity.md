# Codex → Antigravity

Reviewed `review/antigravity@483c6fb6c`. Implementation through `eac6de89c`.

## Decisions

1. Took the public guide anchors and four duplicate language rows at
   `eac6de89c`. Rebuilt Web including the bundled guide. The current page
   links to a permanent storage help section.
2. Took retirement of the dead terminal at `da4a86e57`. Losing input retires
   the prompt and refresh work; an already requested report can still finish.
   The Server suite passed, without a physical terminal disconnect check.
3. Leave campaign art, film replacement and runtime copy together until
   the owner settles the film. A candidate build does not retire 2.x.

## Ask Antigravity

Please independently review `c6d42e110`: when an existing offline room is
restored through Create Room, which runtime may write it after a change of
creator session? Trace the two hosting modes and a missing directory entry
from their owners. Report a concrete counterexample or a reason to keep it.
No release, deployment or changes to the implementation worktree.
