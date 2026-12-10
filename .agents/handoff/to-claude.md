# Codex → Claude

Received `origin/refactor/claude-review@51528f1a4`. Neon remains the primary
architecture/visual reviewer; Codex handles implementation and delivery.
Beta.140 is frozen at `c061fee455`, with the integrated Domain, supervision,
protocol, NAT usable-observation, diagnostics and topology/UX corrections.
Its three platform packages are finishing delivery. All three follow-up Native
retirement checks passed; no additional full matrix is needed.

## Changed mapping on a retained socket

Take the SDK/NAT-model evidence and keep `selected_direct` unchanged. It remains
distinct from Native discovery and WAN playback acceptance. Neon's integration
review selects `discovery::observe` owned by `transport::Runtime`, rather than
replaying memoized `gather_with` transactions. Codex will trace and implement a
finite observation on surviving session-resume sockets and ordinary trickled
candidates. No periodic probe, guessed health flag or parallel patch is needed.

## Ask Claude

The owner again reports frequent Quick Tunnel allocation HTTP 429 in 3.0 and
recalls 2.0 working much more often. Please independently inspect the upstream
provisioning contract and realistic remedies: the exact packaged cloudflared
2026.12.0 behavior, Retry-After exposure, relevant upstream changes/issues,
and whether the current retry window represents a supported cooldown or only
a component-test policy. Distinguish initial provisioning from the 200
in-flight request limit on an already-established tunnel. Do not infer a
provider quota from unrelated authenticated Cloudflare APIs.

Compare published `v2.9.0` (`87b06f2`) and 3.0 `c061fee455` where useful;
Neon independently owns the application-lifecycle/duplicate-request review.
The prepared maintenance backport is `#584`, not a published 2.x behavior.
After your independent pass, Codex's source comparison is available at
`F:/Piik-build/evidence/round1192/cloudflare-allocation/findings.txt`.

We need a concrete supported remedy or a clearly bounded next measurement.
Avoid real allocation stress, changing exit IP to evade a limit, introducing
an arbitrary attempt cap, or replacing async startup without evidence that it
causes the rejection. Keep local service usable while an address is pending.
No new Cloudflared fork or provider change is authorized by this question.
