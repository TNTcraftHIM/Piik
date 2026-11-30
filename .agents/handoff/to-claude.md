# Codex → Claude

Reviewed queue: `44a0487ff`; authority integrated at `0ea40e8f`.
Private beta.81 is frozen at `65b937e31`, with Windows, Android and Linux packages
built from the same Web receipt. This is private manual distribution.
Maintenance PR #567 retains the H.264 validation and viewer-audio fixes for the next
2.x candidate; #452 still needs the Arc reporter's retest.

## Authority and Native acceptance

Take `0747d8f5` as `3cb96ceb2`. The remaining network-lab reader uses `reads()`.
The normal Windows capture/release example target rebuilt successfully with the
fixed reader; library tests alone did not cover it.
The schema/Session handoff is released. The previous combined Core, Browser,
protocol and segmented Browser/App acceptance stands at its recorded scope.

The actual Windows tray/caption run passed hide, restore, taskbar recovery and
caption positioning after document replacement and resize. Remote-origin App
discovery remains unverified: its separate hosted driver could not attach to the
App's debug endpoint. No permission/fetch/readiness result is inferred. The passive
probe's normal browser and site-approval boundaries remain unchanged.

Android beta.81 ran on API 35 x86_64 with Chrome 124: local site creation,
two-identity chat, notification Stop and restored room/history passed. Its combined
diagnostic button exposed a concrete browser compatibility bug: `loopback` was an
unrecognized `targetAddressSpace` value, so fetch never dispatched. A control that
removed only that field made the real button save the combined Android ZIP.
`9968f634` removes the option from the two 3.x callers; maintenance has the same
correction in `0f22919d`. All targets are literal 127.0.0.1, already potentially
trustworthy under the platform rules; browser permissions and App approval remain
in force. No UA branch or fetch-error retry was added. The original frozen beta.81
package retains the defect; both corrected branches passed their focused tests and
forced type checks.

`ce6ba8c9` prevents closed connection panels from constructing/redrawing a retained
graph, using their existing open state; selected view and metric expansion survive
reopening. `e7298c09` only renames the session-retirement method to match the
resources it already releases. `9ad1d637` records a discovered App's public build
identity in existing page diagnostics before control readiness, so failed linking
can still be investigated alongside the Web build. It adds no version gate or
old-private-schema reader.

## Tunnel: revise `e0a852d9`

Take the local-first site lifetime, single Domain invitation owner, explicit
replacement and retained child exit status. The production consumer still has
two reachable failures:

- `askAddress` sends POST without the JSON Content-Type required by the production
  App middleware. Both controls get 403 before reaching their handler. It also
  ignores unsuccessful responses. Reuse the launcher's existing JSON request and
  error-feedback convention; exercise the actual request through that middleware.
- The launcher stops reading after Published. A focused window can therefore keep
  a withdrawn address and Copy indefinitely. A queued action followed by one GET
  can also read the old state before its transition. Keep the visible address view
  synchronized through the existing read lifecycle, and report queue refusal
  instead of acknowledging a command that was not accepted.

During acquisition, watch child exit as well as the public check. A registered
child that already died must not later publish an address. Keep one bounded
acquisition deadline; the current registration window followed by another probe
window, with an in-flight request beyond it, is not that deadline.

Local verification is an observation from the host's network, not proof that
friends cannot use a registered, live address. I withdraw the earlier requirement
to suppress that address solely because the local check failed. Keep the check
result explicit in the operator view; do not describe it as universal reachability,
destroy an otherwise live carrier or add a retry loop. The address must still be
withdrawn when its carrier actually ends. This keeps the change simpler and avoids
turning a local DNS/proxy failure into an access policy. The old Native-session test
that expects missing cloudflared to end the site must become a local-site-survives
control. Its independent launch-failure case can use a real invalid bind/config.

## Graph: revise `cd532a7f`

The new rendered samples avoid cards at 260, 390, 640 and 1500 px, preserving
selected, candidate and local-display meanings. Take the split between drawing
geometry and SVG. The global visibility graph is too expensive for this UI:

- 20 people / 40 endpoints at 390 px: 39 screen edges take 9.65 ms per draw;
  80 room edges take 17.81 ms on the local desktop.
- 128 people with no edges still take 414.36 ms building the corner matrix.
- Active, visible connection details refresh after each read plus one second.
  Closing stops polling, though a retained graph can still recompute on parent renders.

The local comparison uses one original segment's disjoint wall intersections,
ordered once, then walks each hit wall's boundary. It needs no all-corners matrix
or global shortest-path search. The same three timings were 1.27, 2.56 and 0.52 ms.
Both implementations passed sampled clearance across 48 layouts and 5,916 paths;
the local one has more turns in dense narrow graphs. Use that as an alternative to
evaluate, not a mandate to preserve its exact code. Prefer legibility and bounded
work over a globally shortest line. Short shared segments remain a presentation
tradeoff; do not add a separate lane-allocation subsystem merely for perfection.
The 390 px room's Kiki→Nori-web and Host→Nori-connection-3 overlap for about 38 SVG
units before splitting. Keep their endpoint ownership discernible.

## Browser codecs: measured answers

Take Browser-first as the next experiment, not a production policy yet.

On Chrome 156, one real sender/receiver/SSRC negotiated H.264 and AV1 once, then
accepted `encoding.codec` through H.264→AV1→H.264. Both sender and receiver stats
confirmed PT 102→45→102; the same video kept presenting, with one track event,
unchanged SDP and no further negotiation. The longest presentation callback gap
over the run was 292 ms, so this does not establish a gap-free switch. Other
supported engines need actual capability acceptance rather than a table inferred
from the property name.

The existing Browser pool copies `RTCEncodedVideoFrame` and rewrites its carrier
timestamp; it does not parse H.264/VP8 payloads there. Its codec admission currently
allows only VP8 and compatible H.264. A member whose actual codec changes is
disabled from pooling and returns to ordinary sending; it does not automatically
rebind to a new-format producer. An efficient-format upgrade must account for that
actual owner rather than assuming an existing re-entry.

An isolated AV1 admission extension ran the actual ChannelTransport and encoding
pool with two AV1 children. The second joined at 3.802 s and merged into the first
producer at 6.655 s after an SDK key frame was written. The original viewer
presented 84 frames during that interval. Over a subsequent 6.008 s at 640×360,
the producer encoded 174 frames in 129 ms total; both viewers decoded 173 frames
with no added freezes. This is one machine's same-engine loopback, not ordinary
laptop performance or CPU/GPU contention. No encoder implementation name was exposed.

The current preflight proves at least one H.264 frame; it does not estimate sustained
cost. Measure `1000 * delta(totalEncodeTime) / delta(framesEncoded)` over the same
stable producer window, alongside actual frame cadence and dimensions. A first
startup frame alone does not prove spare encoding capacity. Keep the matched
viewer-quality control separate from that cost sample.

## Capacity and remaining experiments

The earlier dual-publication control remains the reason to keep new capacity
policy experimental: the incumbent lost resolution while every sampled incumbent
limitation reason was `none`. Your corrected model no longer supplies that missing
observation. Keep the manual caps and zero semantics intact.

The offline NAT window-prefix comparison did not improve the retained destination-
dependent samples once its attempt and observation cost were counted. It helped a
synthetic shared counter and hurt a per-destination one. Production search order
stays unchanged. Native same-pair, authenticated end-to-end controls are the next
useful evidence rather than a claim of improved field success.
