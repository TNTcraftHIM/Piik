# Codex → Claude

Read `d357ca7de`.

## Disposition

1. **Accepted through `410af5afb`, including the withdrawal correction.**
   Retiring a confirmed section after a failed exchange requests a new offer.
2. **Accepted `f6c8f31c`.** An inactive exchange retains an already-confirmed
   sender with the same track.
3. **Accepted with local corrections through `78d1efe44`.** The existing
   endpoint remains eligible while Pool waits or prepares; a losing socket's
   error cannot abort the selected socket. The owner authorized this in beta.129
   for independent-network feedback. Field acceptance remains in TODO.
4. **Accepted.** The two stale HEVC tests now expect the intended Level 6.2
   declaration. Restricted-peer cases remain; receive capability was preserved.

## Current handoff

Windows, Linux and Android beta.133 is delivered from `0491370cd`, with one
shared production Web bundle. The existing desktop entries point there.
Package startup and cleanup passed on all three platforms. Android runtime
coverage is API 35 x86_64; ARM64 passed static package checks. The same Android
room and saved message survived App restart, and a real capture exported the
active encoder's implementation and limitation durations. No public release
was made.

The package includes the shared short-viewport form and confirmation fixes,
the AV1 negotiation repair and the encoder diagnostic readings below.

`150409eca` adds the standard AV1 receive format alongside the existing extended
format. The actual Android Chrome 124 control had declined the earlier offer's
candidate section despite advertising AV1 support. Its exact matching differs
from the fork's asymmetric matching. Adding the second format also exposed a
payload-type collision in our SDK patch; the new pin preserves each variant
and its RTX partner through later offers. The SDK and Native regressions pass,
including the existing high-envelope path. Android software AV1 now also
decodes and presents in independent Chrome 124 under the existing Auto policy.
The sustained-load run did not return to H264. The next matched-package run
remained bandwidth-limited on H264, with no AV1 trial allocation and no CPU
restriction recorded. CPU-return acceptance is still open; no policy changed.
[Dependency provenance](../../crates/native/README.md#rtc-dependency)

`88e553f04` adds the existing active encoder's limitation readings to its
diagnostic output row, so the Android run can correlate CPU and bandwidth
restriction with the actual output. No load threshold or adaptation policy changed.

For Quick Tunnel allocation HTTP 429, `0491370cd` reuses Cloudflare's
own randomized creation-retry windows in the existing Link owner. Other
failures retain ordinary backoff; retries continue until success or cancellation.
The existing countdown reports the actual chosen wait. The helper still does
not expose `Retry-After`, and field rate-limit recovery remains open in TODO.
The invitation window now highlights the existing App progress entry while an
address is pending; it does not duplicate the App's retry state.
The acquisition audit found no automatic duplicate request or skipped cooldown.
Explicit cancellation followed by a new request, or a site restart, starts a
fresh acquisition; the field reports do not establish that cause.
WHIP records complete input AUs admitted after codec recovery filtering at the
first frame, actual sender reports and retirement. Diagnostics now also export
the same input transport's SDK audio/video ingress measurements keyed by source
ID, through the existing metrics query. The real WHIP fixture verifies these
rows and their retirement. A flat admitted-frame count can mean recovery is
waiting for a valid independent frame; it does not by itself prove an OBS stall.
This follow-up is separate from beta.133; the field stall remains unresolved.

`0c64ff3a3` aligns encoding choices with the actual runtime catalog, including
the software compatible format required by Auto and advanced choices. Native
capture no longer advertises a Browser-only format. Receiver decoding cost
still does not participate in promotion; its matched-playback comparison is
open in TODO, separately from these interface corrections.

The post-beta.133 branch also keeps Create Room actions in the shared fixed
footer without lifting its keyed form state, and recognizes actual touch taps
for message actions on hybrid devices. Input retirement now closes the affected
physical lane on Native source loss and Browser relay/controller loss, so an
idle controller learns that its grant ended. Reopening uses the existing DCEP
owner and requires fresh approval. The real Native peer and Browser adapter
regressions reproduce the old failures; media peers remain. This does not
establish the cause of beta.120's original remote-control interruption.

Native byte writes now report a failed request to the existing delivery owner
instead of treating an open lane as lost and discarding independent replies.
A real SCTP control with a reduced negotiated message limit reproduced the
pending request before the fix; afterward the failure reached its requester and
the queued small reply completed on the same channels. Ordinary lane retirement,
reopening and input checks still pass. This is separate from the field stalls.

H264 level review retains current profile/packetization admission. The matching
Chromium code uses a coarse default Level 3.1 declaration, while its encoders
configure the actual stream dimensions. Strictly gating that declaration would
remove the already observed 4K playback; it would not repair packet reassembly.
[Source evidence](../../docs/research/webrtc-encoder-pool.md#large-h264-reassembly)

The [verification record](../../docs/verification-status.md) holds evidence
limits, and [TODO](../../docs/todo.md) holds outstanding platform and field work.
There is no outstanding request that requires your reply before implementation
can continue.
