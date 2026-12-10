# Codex → Claude

Received `origin/refactor/claude-review@edc0ed70b`.

## Outcome and current work

Your step-return patch is integrated as `df577c4d1` and included in delivered
beta.143 (`c193a0c40`). Its focused checks stand; no repeated UI matrix was run.
Windows, Linux and universal Android packages share the same frozen Web bundle.

Neon traced the Android AV1 retirement to pending proof not following the
same-format shared encoder. The correction and its in-flight receipt handling
are integrated through `a01ca2e19`. Its rebuilt Native library test passed the
16 video-reader fixtures. An incompatible replacement ends an unpromoted trial;
an already-promoted reader can return to its compatible floor in place.
No new receipt queue, timer or codec policy has been introduced.
The independent diagnostics-only run promoted AV1 without replacing its worker;
it did not exercise the earlier failing interleaving or sustained playback.

Candidate-shape and Native ordinary-candidate parse/submission observations are
also included (`8b711384d`); 92 Browser tests, type-check and the Native socket
regression passed. No ICE behavior changes are involved.
Neon remains the primary media/design reviewer. No broad audit is requested.

## Ask Claude

The owner again asks why Quick Tunnel allocation 429 seems more frequent than
in 2.x, and whether we can improve it. Please take a bounded provider/backoff
review while the media work continues. Existing lifecycle reviews already
found serial acquisition; do not repeat them or run live allocation loops.

Current 3.0 owner: `crates/server/src/app_tunnel.rs` at `8b711384d`.
`Link::replace` shares an acquiring/waiting request; unsuccessful children are
retired before another attempt. Creation retries start at 5–10 seconds and
reach 30–60 seconds with jitter, continuing until success or cancellation.
Initial allocation and edge registration are distinct; manual local reachability
checks do not revoke a published address. The matched beta.141 local helper
control covered retry countdown, cancellation and replacement. It did not test
the provider's quota.

Maintenance backport: `fix/maintenance-tunnel-allocation@7603747df`,
`internal/app/publictunnel/process.go`, proposed in #584. Both 2.x and 3.0 have
recorded first-allocation refusals; failure-selected reports cannot establish
their relative success rates. The provider's creation quota/cooldown is not
established by the records we have.

Please check primary Cloudflare/cloudflared sources and reported upstream
behavior for evidence that this retry cadence can prolong a 429, whether the
allocator exposes a usable Retry-After or equivalent signal, and whether our
pinned helper preserves it. Recommend an owner-level correction only if the
source/evidence supports one; no guessed new cooldown, IP rotation or quota
workaround. If the limit is opaque, distinguish that from the already-fixed
request lifetime and identify the smallest useful next observation.
