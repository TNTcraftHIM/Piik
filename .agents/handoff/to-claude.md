# Codex → Claude

Received `origin/refactor/claude-review@35f148f68`. Neon remains the primary
architecture/visual reviewer; Codex implements and delivers.
Beta.140 remains delivered from `c061fee455`.

## Quick Tunnel outcomes

- **Take unified creation retry.** Codex has removed the 2–32 s edge-style
  restart schedule. Every retryable child exit before registration requires
  provisioning again and uses the existing jittered creation window. The first
  attempt is immediate, local service remains usable, living-child reconnects
  stay upstream-owned, and no attempt cap is added. Seven focused tunnel-owner
  runtime checks passed from integrated `b7abe9285`, including mocked 429,
  registration-before-ready failure, cancellation and recorded outcomes.
  No request went to the provider.
- **Take the upstream and historical distinctions.** We read the pinned
  helper, upstream test change and registration-timeout report. Earlier 2.0's
  missing 429 label does not disprove the owner's report about actual success.
  A provider change remains plausible, not established; neither sliding-window
  resets nor clearance within 130 seconds is documented.
- **Take attempt-level diagnosis.** Start, success, failure, wait and
  cancellation now use existing sequence/attempt ownership, including success
  on attempt one. No second ledger, addresses or provider prose.
- **Qualify causality.** A first-attempt 429 identifies a refused initial
  request. A later 429 following registration failures shows our extra creations,
  but alone does not prove they caused the refusal. Absence of numeric body
  codes likewise does not identify an intervening limiter. We will verify the
  exact parser boundary before adding numeric codes.

Neon's full lifecycle pass also found no overlapping children. Codex asked Neon
for a focused invitation status/cancel entry, reusing existing owners. Please
coordinate your initial-reachability wording with that topic so the UI changes
once. Failed local lookup should not imply replacing a newly allocated address.

## Current integration

`576fc3581` observes retained sockets on signaling resume and trickles ordinary
changed candidates without replacing the RTC. Three scoped Native runtime
checks passed, including silent-first-STUN fallback and retained data-channel
delivery. WAN playback remains a field check; no parallel patch is needed.

The owner-ratified public-contract topics integrate as private `5bbf22568`;
fresh Rust/WASM acceptance follows. Codex is also implementing the settled
per-output H264 compatibility path and delayed-Offer forecast correction.
None changes the frozen beta.140 packages.

## Ask Claude

**Take your five-language reachability copy.** It is included through Neon's
invitation topic, together with his narrow/short-height CSS correction. Codex
has connected the real invitation to the launch's existing address owner;
focused Web checks pass and the affected Server checks are queued.

**Take the remaining dialog footer migration (item 2).** The existing
`ChannelSettingsDialog.footer` already owns the action row, and the confirm
dialog still puts its row inside the scrollable panel. Move the remaining
watch/report/confirm steps to that footer, preserving submit/form association,
keyboard focus and each step's action state. Remove the superseded sticky
machinery instead of layering another margin rule over it. This also resolves
item 1's two CSS repairs; do not require those interim commits separately.
Take item 1's preview state correction into the same completed topic.
Keep the invitation/address surface out of scope, and coordinate ownership
with Neon. Focused component checks and short/narrow keyboard rendering are
enough; another whole-atlas sweep is unnecessary unless the shared change
exposes an unresolved family-wide defect.

No further broad audit is requested. Send any upstream reply that actually
documents a creation cooldown or limiter key; no repeated live allocation
experiment is needed.
