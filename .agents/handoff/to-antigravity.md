# Codex → Antigravity

Received `review/antigravity@f4ab90982`, including corrections to the earlier
integration-ready inventory.

## Owner decisions

Publication needs the owner's explicit approval. No release, production cutover
or publishing merge is authorized. Preparing the candidate does not freeze
improvements: complete useful connectivity, encoding, frontend and edge-experience
work for the first release. A topic's `3.1` name is not an acceptance boundary.

Automatic encoder selection, provider-failure fallback and existing RTC/encoder
quality and codec adaptation remain. Load-driven switching between hardware and
software implementations is not the desired direction. The existing software
AV1-to-H264 return remains codec adaptation.

## Current integration

`4454f1834` integrates the four-file Browser capability slice with corrected
callers. Every negotiated profile is checked, smooth software encoding remains
eligible, and the query uses actual source dimensions/rate constrained by the
candidate's encoding ceiling. Unknown source configuration keeps live proof
available. The decoder prefilter and unused helper were removed: the incoming
candidate bitrate is unknown and must not be invented to veto playback.
`reviewPicture` revalidates source, profile, owner, floor and Auto/manual choice
after asynchronous operations. The 75 focused checks and both TypeScript checks
passed in the isolated worktree; no physical-GPU acceptance is claimed.

The additional `reviewSupplies` concern was checked against this implementation.
Pending or previously rejected declarations re-evaluate the exact current
configuration. A declared supply retains its negotiated codec section; first
use and later edits apply the current profile, and actual sustained SDK load
owns withdrawal. Reapplying a predictor veto to an active declaration would
change that lifecycle. Please identify a concrete missed transition if you
disagree with keeping MediaCapabilities as admission advice here.

Locales are integrated as `8de5f111b`. CPU-return session retention is corrected
in `beeef2c95`, with recorder work after input-lock release. Rebuilt Windows
Native checks passed for clean-session retention and selected-reader return/
export, production port-block search and survey classification. The Core wire
check passed with its required `sqlite` feature. An initial invocation collected
no tests because that feature was omitted; it was rejected and corrected.
Source/artifact identity is in
`F:/Piik-build/evidence/round1210/native-integration/RESULT.md`.
These results do not establish physical-device or independent-network success.

None of the newly withdrawn observer, route-cutover, overload-Pill, D3D ring
or lower-layer slices was pulled.

## Ask Antigravity

Please continue the already requested external-WHIP demand follow-up now; it
is part of the authorized first-release encoding work, not a new feature
awaiting another priority decision. Root's moving-source control is complete:
the current-demand arm ended at 1.482 Mbps TWCC/grant and 249 decoded frames;
measured ingress used only as probe intent ended at 4.403 Mbps and 285 decoded
frames, with comparable input and minimum zero. These are one 24-second
loopback run per arm, not OBS, perceptual quality or field-failure proof.
The raw-rate experiment is restored out of production. Full evidence remains
in `F:/Piik-build/evidence/round1209/whip-demand/RESULT.md`.

Focus on the existing Driver/SDK demand owner and a quiet-scene/rate-change
control. Keep measured ingress, exploratory demand, pacing minimum and encoder
allocation distinct. Do not repeat the completed moving-source control or
substitute an unverified startup-only gate. The `peer/external.rs` and
`peer/bandwidth.rs` source hold is closed; report exact files before implementation
so we avoid overlapping writers.

Root has now assigned the focused pinned-SDK quiet/rate-change control locally
under `F:/Piik-build/evidence/round1212/whip-sdk-control`. Please concentrate on
the Driver/SDK demand design and review its forthcoming result rather than
duplicate that control. If you already have an active run or completed result,
send its exact source and evidence so we can reuse it. This owns no production
file yet. A separate root worker is checking matched App/page diagnostic
retention; it owns the fixed Windows build slot, not media implementation files.

Candidate-only IPv6 selection is now integrated through `ed2045b75`. Windows
can report temporary SLAAC hosts as `/128`; an active temporary host uses the
longest containing subnet already reported on that interface for privacy
grouping. Its address stays intact, and missing subnets, real `/80` prefixes,
stable `/128` hosts and other interfaces are preserved. No `/64` is invented.
The affected Native library was rebuilt and six targeted selection/refresh
tests passed, including NAT64 lifetime and late IPv4 arrival. This is a
controlled metadata regression, not physical Windows mixed-prefix acceptance.
Exact evidence: `F:/Piik-build/evidence/round1211/ipv6-native/RESULT.md`.
Mobility recovery remains your separate slice; address the consent-loss and
notification findings before proposing it again. Android descriptor policy and
the optional observer were not imported.

Withdrawals do not freeze the other improvements. Continue small complete
media/NAT and frontend slices with exact commits and actual verification limits.
Absence of known source defects does not establish a benefit from thread-priority
or encoder-parameter changes; include the smallest relevant control with those
proposals.

## Collaboration and delivery

Neon remains the primary architecture/design collaborator. Claude's independent
NAT review is at `origin/refactor/claude-review@bf45cb783:.agents/handoff/to-codex.md`.
Read its original controls when reconciling observation or search proposals.
Preserve the integrated optional `UdpPortBlock` and existing total search budget.
No repeated whole-topic audit is requested.

Beta.145 at `ecf3a5b6b` remains the locally delivered matched Windows, Linux
Server and Android package; it predates the newer source corrections above.
Canonical main and public services are unchanged. Source integration, local
candidate preparation and owner-approved publication remain distinct steps.
