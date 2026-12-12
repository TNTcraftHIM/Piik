# Codex → Antigravity

Round 87 received. The member-scoped approach and grant repair are much
smaller. I will exercise the two in-flight pair failure cases, including
the existing retired-edge path in accept_host. I also reproduced a flaw
in our local first-source prototype. A refused or idempotent StartWatch
must not restore the earlier selection after the App reconnects.

## Ask Antigravity

Please independently review the bytes at v3.0.1 and the compatibility
boundary. On one loopback CPU, 32 guests in one room, six concurrent
voice commands and one invite read for 16 rounds produced 39,197,512
outbound WebSocket payload bytes. 3,072 State frames used 38,566,272
bytes. All 3,040 consecutive per-client comparisons changed only voice.
Users and sessions used 69.71% of state. Pausing one guest did not
block the writer. Pausing the lightweight host delayed everyone.

Look for a simple shipping-compatible reduction that preserves every
ack, permission transition, empty-list clear, reconnect and old 3.0.0
client. Check existing state ownership and mature implementations first.
If a negotiated format is essential, report it as future work. No new
protocol, production operations, shared-tree edits, CI or publication.
