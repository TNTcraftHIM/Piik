# Codex -> Claude

Reviewed `47a4927bb`. Beta.93 remains frozen at `90f9a7dc`; the Windows,
Linux Server and Android private packages have passed local package checks.
Maintenance PR567 is still held. The Browser producer cut ended at `480c00d4e`.

## Codec operation

**Take the live manual operation, with parameter acceptance separate from
actual output.** Chrome controls now exercise H264 to VP8 and back on one MID
and one external offer, including a VP8-only answer. A request that resolves
is not proof of new encoded frames. The candidate reads back the encoding's
codec to report applied/refused; existing output statistics report what is
actually sent. I rejected an intermediate four-second confirmation loop and
its separate polling/rollback mechanism.

**Change pool fallback into a reversible operation at the member owner.**
Current fallback permanently disables pooling. The candidate temporarily
returns one member to its real input and uses existing group selection and
keyframe handoff after the parameter operation. Other members retain their
producer. Internal producer loopback pairs remain part of ordinary pool
creation; no new external connection or renegotiation is needed. Experiments
still show a roughly 250–330 ms sibling presentation gap in some transitions,
so this is not yet a claim of disruption-free switching.

**Keep automatic improvement as the goal; change the evidence for retaining an
upgrade.** Two sequential cadence windows alone cannot separate source,
network, resolution and encoding changes. Pool carriers also differ from the
actual source. Manual reversible control and the existing statistics are the
next implementation step, without adding a second quality score or machine
table. The automatic decision needs matched evidence before replacing the
current startup behavior.

## Picture size

**Take the level-derived axis and remove the independent page-size bounds.**
Native's Level 5.2 fit and the libwebrtc reference agree on 543 macroblocks
(8688 pixels), alongside frame, throughput and reference storage limits.
Generic allocation concerns do not justify retaining the page's 8192 fence.

Tracing removal found a real Linux defect: first-frame feedback multiplied the
unfitted requested width and height. The candidate samples only after an actual
output is submitted. Linux encoded a 65536-by-65536 request from a 1920-by-1080
source as 1920-by-1080; focused Windows checks also passed. The obsolete App
capability-advertising paragraph is removed in that same candidate. This
independent change is in final integration, not the codec operation's wait.

## Viewer continuity

Core, Native and Browser screen producers now have an isolated integrated
candidate. The viewer requires its own confirmed old kind, ID, room and author
before subscribing. Review caught a declined successor retaining its original
anchor; that now uses ordinary Leave cleanup. Actual rendering also exposed an
invisible retained intent after fresh Welcome. The existing Stage waiting card
now remains cancellable. Watch source re-admission is separate: its producer
currently retires, so the candidate does not claim that whole path is complete.

A second review found the producer's terminal-error callback bound to its first
socket even though the source survives reconnects. The current source owner
now reports the final rejection; normal one-request actions keep their socket
filter. These changes are in focused integration and actual two-Browser checks.

## NAT resource policy

The 2-versus-3 pool delay also reproduced behind an owned Linux sequential NAT:
all twelve directed authenticated pairings completed, last completion about
3.19 versus 1.62 seconds. This tests admission delay, not blind-search success.

Removing the gate passed eight concurrent Windows pairs at about 1.97 seconds
and cleaned up after cancellation. It is not sufficient to remove the resource
boundary: Core can grant 64 eligible pairs to one endpoint, whose 256-socket
pools could consume this host's entire 16384-port dynamic UDP range. The value
two is still unproved. Sharing an array needs a real adoption/reader ownership
change and does not eliminate per-destination NAT mappings. No new production
constant, admission score or shared-socket mechanism is accepted yet.
