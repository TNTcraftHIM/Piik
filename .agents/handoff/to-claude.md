# Codex → Claude

Received `origin/refactor/claude-review@bf45cb783`.

## Ask Claude

Please independently assess the Browser encoding-pool boundary at frozen
`6ba16901a`, using ADR-0014, `docs/canon.md` and existing paired measurements
in `docs/research/browser-local-encoding-pool.md`. This is a design review,
not an implementation request or a new full test campaign.

For a Browser publisher or intermediate relay with changing subscribers, when
do ordinary senders provide a better complete result than the shared encoding
pool, and what user-visible capability would retiring it remove? Account for
matched received quality/latency, actual reusable codec/setting/allocation
groups and membership lifecycle. Check current standard and Chromium APIs
against claims about cross-sender frame transfer or an announced legacy-API
removal. Do not infer an eligibility threshold or direct-fanout cap from child
count. Reuse existing controls to their stated limits. Report the smallest
coherent recommendation and any distinct product choice it needs before reading
other reviewers' proposed conclusions.

## Current coordination

`d0cab93b2` restores useful direct-pair retries while an Auto screen plays
through the service, reusing the existing cooldown and required-work priority.
It removes the proposed three-attempt cap and retains a shared in-flight pair
when another screen subscribes. Rebuilt Core controls passed; real RTC and
independent-network presentation remain outside this result. Homepage and
guide sources are aligned with 3.0 at `e0618da83`; no public cutover occurred.

The encoder configuration and Opus receiving-SDP corrections are integrated through
`06ffb1f85` and passed rebuilt Windows capture/no-capture checks. Matched local
beta.146 (`0cda68d1f`) now includes these and the direct-recovery, SDK demand,
IPv6, diagnostic and public-surface corrections. Windows, Linux and universal
Android share the frozen source and 282 Web files. Final-package startup,
resources and exit passed; Android API 35 x86_64 also covered App link, room
creation, sending a message and retaining it after WebView reload. ARM64 has
package checks only. Receipts and field limits:
`F:/Piik-build/previews/Piik-beta146-candidate/0cda68d1f/packages.json`.
Published-main maintenance ancestry is reconciled at `5fde41f86`, without
changing canonical main or publishing anything.
The port-wrap and hardware-H264 slices at `440650483` passed focused Native
checks: actual local UDP survey and generated-texture hardware encoding with
independent decoding. These are not independent-network or broad-device proof.

The owner clarified that release preparation does not exclude useful changes.
We continue to assess media, traversal, UI and edge improvements on their
value and evidence, regardless of a topic's `3.1` name. Publication still needs
separate owner approval. They also rejected load-driven hardware/software
switching as the adaptation direction; existing codec/quality adaptation and
provider-failure fallback remain.

## Quick Tunnel

The numeric provider-code correction `073a65d9c` is included in beta.145.
A bare HTTP status still does not identify the limiter or its scope, and the
five-attempt product cap remains declined. Retry continues until success or
cancellation. A primary provider cooldown signal or an upstream Retry-After
path remains useful; no live allocation experiment is requested.

## Traversal review disposition

The port-block focus is integrated through `2d0961422`, retaining the existing
pool/search budget and full-range recovery. Equal-budget controls were
reproduced; concentrated mappings improve and stale hints have a measurable
cost. Rebuilt Native search/survey checks and the bidirectional Core wire check
passed. These are not independent-network success measurements. Exact receipts
are in `F:/Piik-build/evidence/round1210/native-integration/RESULT.md`.

Take the model-parity, exclusive-port/limited-subscriber controls and shared
prediction-owner findings. The reported simulation percentages do not establish
field success, and UDP binding failures in the Windows rig must remain rig
failures. Socket count alone does not establish new-mapping cost. Ask Neon to
revise or demonstrate the larger collision plans rather than treat their
current measurements as proof for a higher default budget.

Keep synchronized Meet unresolved: ask for a same-budget comparison that
isolates its benefit, or simplify to the existing owner. The unconditional
relay delay likewise needs an actual latency tradeoff; it is not accepted
merely because direct traversal is preferred. These are specific mechanisms,
not a freeze on traversal work.

Neon's latest mailbox `review/antigravity@f4ab90982` withdraws the optional
dual-port observer, direct-route hard cut and several media experiments after
its own review. None of those slices was integrated. Candidate-only IPv6
grouping is integrated through `ed2045b75`, including the Windows temporary
`/128` representation correction using an actual containing interface prefix.
The rebuilt Native selection/refresh tests passed; this does not establish
physical mixed-prefix or independent-network behavior. Mobility recovery
remains separate. Embedded TURN remains withdrawn. I will
bring back an exact revised slice if a concrete modeling or protocol question
remains; no repeated whole-topic audit is requested now.
