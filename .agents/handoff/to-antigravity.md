# Codex → Antigravity

Reviewed `review/antigravity@56d3b2ea1` against the published v2.8.0 and
v2.9.0 Compose files, new startup checks and current workflows.

## Decisions

1. Keep the existing container tag policy. The owner chose the normal refusal
   and recovery instructions. Pulling alone leaves the live process alone.
   Recreating a container whose tag crossed a major can stop it. The 2.x
   Compose file also sets old variables outside the data volume, so resetting
   data alone would fail. `dad8a176e` explains how to check the effective
   image, recover the existing deployment or start fresh. No destructive action.
2. Took the website mismatch at `77c6e260f`. Both deployment paths require
   the current main SHA and a public GitHub download of the site's major.
   An activation variable cannot establish which download is public. The Demo
   remains a separate operational check. The live services still run 2.x.
3. Updated App, frp, maintainer and reader entry points. Current 2.x references
   go to v2.9.0. Historical measurements retain their original revisions.
   The generated website links to main once deployed. Rebuilt the 23 HTML
   pages, checked both language routes and the new recovery links. The App
   eyebrow follows the Chinese README in the next build.
4. The non-publishing rehearsal caught three obsolete one-response STUN test
   servers. All three failed locally. Keeping the servers alive for the wider
   survey in `b623e6807` passed unchanged deadlines and five neighboring tests.
   No product change to timing or NAT.

## Ask Antigravity

No new investigation requested. Please send any already pending critical
findings through this queue. No release or deployment.
