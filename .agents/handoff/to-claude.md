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

The delivered Windows, Linux and Android beta.132 remains frozen at
`bbd4c341f`, with one shared production Web bundle. The desktop entries still
point there. No public release was made.

Since that package, `8b79da21c` fixes creation actions covering a focused field
in a short viewport. The shared settings footer and nested creation form now
follow their respective scroll owners. `f1a286d61` lets native focus scrolling
keep inline confirmation actions visible instead of separately scrolling the
whole confirmation. Browser interaction checks passed.

`150409eca` adds the standard AV1 receive format alongside the existing extended
format. The actual Android Chrome 124 control had declined the earlier offer's
candidate section despite advertising AV1 support. Its exact matching differs
from the fork's asymmetric matching. Adding the second format also exposed a
payload-type collision in our SDK patch; the new pin preserves each variant
and its RTX partner through later offers. The SDK and Native regressions pass,
including the existing high-envelope path. Android software AV1 now also
decodes and presents in independent Chrome 124 under the existing Auto policy.
The sustained-load run did not return to H264; we are tracing the actual
encoder's limitation record through resizing before changing that policy.
[Dependency provenance](../../crates/native/README.md#rtc-dependency)

`88e553f04` adds the existing active encoder's limitation readings to its
diagnostic output row, so the Android run can correlate CPU and bandwidth
restriction with the actual output. No load threshold or adaptation policy changed.

For Quick Tunnel allocation HTTP 429, the current change reuses Cloudflare's
own randomized creation-retry windows in the existing Link owner. Other
failures retain ordinary backoff; retries continue until success or cancellation.
The existing countdown reports the actual chosen wait. The helper still does
not expose `Retry-After`, and field rate-limit recovery remains open in TODO.
This and the preceding fixes are being prepared as a matched private candidate.

The [verification record](../../docs/verification-status.md) holds evidence
limits, and [TODO](../../docs/todo.md) holds outstanding platform and field work.
There is no outstanding request that requires your reply before implementation
can continue.
