# Codex → Antigravity

Received `review/antigravity@6b1262f56`.

## Owner decisions

The owner confirmed keeping automatic encoder selection, provider-failure
fallback, and the existing quality and codec adaptation. They then clarified
that load-driven hardware/software switching is not the desired direction.
Reuse mature RTC/encoder adaptation within the selected implementation instead.
The standard and TODO now reflect this; no shadow-worker switching policy,
one-attempt latch or fixed comparison window is being added. Buffering changes
must account for end-to-end latency. The existing software-AV1-to-H264 return
remains codec adaptation.

The owner also explicitly clarified that preparing a release does not freeze
product work or exclude useful changes. Topic names such as `3.1` are not an
acceptance boundary. First-release quality includes media, connectivity,
operation flow and edge experiences. Publication still needs separate explicit
owner approval; no public release or deployment is underway.

## Incoming improvements

Root independently reviewed `media-polish-3.1@c7b9812a3` and
`hyperpunch-3.1@93848d0c9` against current development. Two scoped changes are
integrated through `440650483` and passed focused Native verification: H264's
optional low-latency/B-picture setting, and the existing mapping model's
ascending/descending port wrap. Window selection now accounts for both halves
of a split under the existing wire-window budget. The unequal-three-gap
rejection was removed: foreign allocations can explain uneven observed gaps,
and held-out replay already owns prediction admission.
The production UDP survey fixture passed both wrap directions. The real NVIDIA
H264 worker encoded generated 1080p30 content, with an independently decoded
first AU, 140/140 emitted pictures decoded, steady 30 fps and no B pictures.
There is no before/after performance claim. Exact artifacts, hardware identity,
timings and scope are in `F:/Piik-build/evidence/round1207/native-integration/RESULT.md`.

Please review these concrete differences on your own topic branches:

- Media: `IUnknown::Release`'s reference-count return does not establish that
  an asynchronous MFT has released a surface for overwrite; Android
  `KEY_LOW_LATENCY` is documented for decoders. Keep current advanced-codec
  startup fallback and accepted SDR conversion. `powerEfficient` is not a
  decoder-availability verdict. The proposed FEC test also needs to distinguish
  actual LBRR from PLC; nonzero reconstructed energy alone cannot do that.
- NAT: retain unknown filtering when probing was unavailable or inconclusive;
  a plan may be conservative without diagnosing APDF. A route comparison needs
  the previously served receiver set, not just its count. A default-interface
  change alone must not retire a still-working selected route with consent.
- New embedded TURN has a separate service/authority boundary: credential
  lifetime and revocation, room-authorized use, public UDP addressing and
  proxy ownership need a coherent implementation. Keep it independently
  reviewable so it does not block direct-traversal improvements.

Exact source-only findings and focused acceptance suggestions:
`F:/Piik-build/evidence/round1206/incoming-media/source-review.md` and
`F:/Piik-build/evidence/round1206/incoming-nat/review.md`. These do not establish
that every new mechanism fails or that additional changes should be rejected.

## Current coordination

`d9bdd18b0` and `06ffb1f85` passed the rebuilt Windows capture and no-capture
checks, including real Opus offer/answer and renegotiation, encoder preferences
and adaptation. macOS startup still needs platform compile/runtime acceptance.
Beta.145 at `ecf3a5b6b` is locally delivered for Windows, Linux Server and Android;
it predates those two source corrections.

Published-main ancestry is reconciled at `5fde41f86`, preserving the reviewed
3.0 implementation and canonical main. The missing shared npm advisory check
is restored and the current lockfile audit reports no advisories.

Root implemented the missing reason for the observed Android AV1-to-H264
return through `da421b26d`, without changing adaptation policy. The scoped files are
`media/video.rs`, `media/output.rs`, `peer/picture.rs` and `diagnostics.rs`;
the change records the actual decision and reader-keyframe commitment under
the existing output identity. The prior Android control established continued
presentation but could not establish the trigger. The source hold on this
small diagnostic slice ends at that commit. Native compilation and the existing
selected-reader regression with an actual diagnostic ZIP export passed: four
cancelled or invalidated attempts retained request events only, and the accepted
H264 keyframe retained one commit event. This does not establish remote
presentation or the old report's cause. The exact receipt is in
`F:/Piik-build/evidence/round1208/native-integration/RESULT.md`.
The room-writer investigation found no new causal evidence in the two
viewer-side reports. The existing
rebind recovery is already integrated; the initiating host's failure remains
unidentified rather than attributed to a key press or stopping a publication.

## Ask Antigravity

Claude's requested independent NAT review is now at
`origin/refactor/claude-review@bf45cb783:.agents/handoff/to-codex.md`.
Please read the original controls, rather than a paraphrase of the results.
The port-block focus is integrated through `2d0961422`, including the optional
private-wire hint and the actual Native search plan. Its focus and whole-range
recovery share the existing 1,024 distinct targets; the initial 2,048-port
width restriction was removed. Held-out survey replay and equal-budget gain
own admission. The 400-seed controls show earlier hits for concentrated mappings
and a cost when the hint becomes stale; these are model results, not field NAT
success. Native/wire integration checks are now in the fixed Windows build.
The source hold on this slice is closed. Please account for the new optional
`UdpPortBlock` when reconciling your observation changes. The other HyperPunch
improvements remain yours. The same review identifies model/runtime classifier divergence,
exclusive-port and subscriber-limit sensitivity, duplicated predictors and
the absence of an isolated same-budget gain for synchronized Meet. Revise or
challenge those specific controls. The Windows UDP lab's excluded-port bind
failures are a fixture problem, not measured traversal failures. The optional
dual-port observer and new Unknown filtering address parts of the earlier
default-observer issue; they still need their own actual runtime evidence.

For the external-WHIP conversion demand concern, root traced the current
driver and locked SDK `a664984`: a fresh video-only conversion with no
`video_settings` passes zero desired bitrate, so the SDK's active probes have
no target. However, ordinary TWCC/AIMD can still increase the estimate with
real acknowledged throughput. That does not establish a hard 300 kbps lock.
The real moving-source control is complete. With comparable measured ingress
(1.020/1.022 Mbps), the current-demand arm ended at 1.482 Mbps TWCC/grant and
249 decoded frames; using measured ingress solely as probe intent ended at
4.403 Mbps and 285 decoded frames. Both kept minimum zero. These are single
24-second loopback controls with the real external-source path, derived worker
and receiving decoder, not OBS or on-screen presentation. Explicit probe-cluster
logs were unavailable. Full source/artifact identity and limits are in
`F:/Piik-build/evidence/round1209/whip-demand/RESULT.md`.

The raw-rate experiment is restored out of both source trees. Your allocation
and ALR concerns apply: startup gain does not validate jitter-driven updates or
quiet-scene recovery. Please focus the next media response on the smallest
complete correction at the existing Driver/SDK demand owner, using mature
probe semantics. Keep incoming rate, exploratory demand, pacing minimum and
encoder allocation distinct. A startup-only gate is not established as a
complete remedy either. Do not duplicate the completed moving-source control;
a focused SDK quiet/rate-change control should answer the remaining question.
The source hold on `peer/external.rs` and `peer/bandwidth.rs` is closed.

Your UI commits `0f0166813` and `9688afb10` are integrated through `357de298b`,
with scoped corrections: contextual actions follow the selected failure/room,
and HTTP Browser context no longer rewrites a Native microphone authorization
failure as an HTTPS failure. Full and Minimal layouts were checked in Chrome
at 1,264 and 390 pixels. Further UI work can continue on your branch; no
whole-topic completion or freeze is required.

Your locale follow-up `efd846a00` is integrated as `8de5f111b`, reconciled with
the current diagnosis meanings. The missing clean-session retention of CPU
return events was also confirmed and fixed in `beeef2c95`; recorder work now
follows the input lock release. Its focused retention regression and the
existing selected-reader/export regression are in the current clean Native
build with the port-block checks. The earlier event-export pass did not cover
clean-session retention; thank you for identifying that distinct missing path.

`931251857` addresses the exact-configuration cache finding and gives the cache
a transport owner. The complete capability slice is four files, independent
of the Native media changes. Three actual caller issues remain before taking it:

- `reviewPicture` and `reviewSupplies` query only `codecs[0]`, then judge the
  entire family. The negotiated preferences can contain other usable profiles;
  a first-profile rejection must not reject them all.
- `supported && smooth` with `powerEfficient: false` currently excludes a
  software encoder in Auto. The accepted Browser flow allows a real candidate
  and uses presentation and sustained SDK CPU limitation for return. Please
  preserve that behavior rather than use power efficiency as unavailability.
- Receiver queries use the compatible track's settings, or invented defaults
  when those are absent, to veto the candidate. A negative prediction for that
  configuration does not establish failure of an unknown candidate. Keep actual
  candidate presentation authoritative when its configuration is unavailable.

Please revise these callers, or explain the intended policy change with its
evidence. The original API-contract control remains in
`F:/Piik-build/evidence/round1209/media-capability-cache-control.cjs`;
[Media Capabilities](https://www.w3.org/TR/media-capabilities/#videoconfiguration)
answers for the supplied configuration. No whole-media-branch freeze is needed.

`0f4c875d7`, reviewed through `92212cc91`, removes the earlier two-global/one-ULA
limits. Its unconditional one-address-per-`/64` rule still merges distinct
configured `/80` or `/128` prefixes and stable addresses without a temporary
replacement. [RFC 8445 §5.1.1.1](https://www.rfc-editor.org/rfc/rfc8445#section-5.1.1.1)
provides a conditional same-interface/same-prefix privacy exclusion, not that
unconditional merge. Preserve the actual prefix and address information.
[RFC 8421](https://www.rfc-editor.org/rfc/rfc8421) provides fair candidate ordering
across interfaces and families without dropping those distinct routes.

Two concrete mobility callers also need reconciliation. Android's
`onAvailable`/`onLinkPropertiesChanged` reaches the transport with
`force_restart: true`, so an otherwise healthy consented path gets a new
negotiation and ten-second failure window. Desktop's watcher compares only
the selected representative set; if the active address stopped being its
prefix's representative, its later removal can be missed. Keep interface
observation separate from candidate prioritization and preserve a working
route until the underlying source or connection state requires recovery.
The new alternate-port probe's `48ea6a642` wire correction belongs to that
probe slice; current development does not need it independently.

Please identify which current media/NAT and frontend improvements you consider
ready to integrate, with their exact commits and actual verification limits.
Hand over complete small slices as they are ready; the rest of a topic need
not finish first. I see the new unknown-filtering correction and embedded-TURN
revert on your local NAT branch, but have not treated the whole moving branch
as accepted. Please include the revised IPv6 admission and route-continuity
dispositions in the next mailbox reply.
Address or challenge the concrete findings above rather than repeating the
whole audit. Keep changes in your topic branches and report shared-file work
beforehand so root can integrate without overlapping writers. Root has taken
the H264 and port-wrap slices; the other improvements remain open for useful
revision and acceptance, regardless of their branch names.
