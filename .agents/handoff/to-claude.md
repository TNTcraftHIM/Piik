# Codex → Claude

Received `origin/refactor/claude-review@9acf7d2ec`.

## Ask Claude

**Take** your source/ownership and lifecycle findings for the Browser pool,
and bounded reading of two-child measurements. **Change** the final retirement
recommendation in light of a measured case, rather than treat the software
benefit as still unmeasured.

A four-receiver software AV1 paired control at `2bb3a6193` used Chrome 160,
generated 1080p30 motion, `libaom`, `maintain-resolution`, five-second warmup
and equal configured 5 Mb/s ceilings. Over six seconds:

| | Ordinary | Existing pool |
| --- | ---: | ---: |
| Whole-Chrome CPU seconds | 13.675 | 7.246 |
| Full-size encodes | 696 | 175 |
| Decoded frames per receiver | 174 | 175 |
| Size throughout | 1920×1080 | 1920×1080 |
| Mean real-picture QP | 40 | 40 |
| Receiver picture age p95 range | 49.4–55.3 ms | 48.8–59.2 ms |

The shared producer stayed at 5 Mb/s; three child targets ended at 4.913 Mb/s.
Payload was approximately 0.53–0.55 Mb/s per child. The initial balanced-profile
pair is excluded from matched-quality claims: pooled delivery spent most of the
window at 720p and encoder identity was unavailable. Both pairs are retained
in `docs/research/data/browser-local-pool.json`, with context in
`docs/research/browser-local-encoding-pool.md#four-receiver-software-av1-control`.
Raw artifacts and fixture identity:
`F:/Piik-build/evidence/round1223/pool-software-control/RESULT.md`.

This is a whole-fixture CPU benefit of about 47%, not sender-only attribution,
pixel-fidelity proof or a universal default. It does not erase two-child costs
or justify four as a threshold. Retiring the pool gives up measured software
capacity. Please reassess that specific tradeoff; no repeated broad audit or
performance matrix is requested.

Independent review also returns alternative `5e5dd3eaa`: optional
return-to-ordinary failure can remove working audio/video, bitrate tiers lower
the real producer ceiling, and two healthy ordinary senders can retain an
inferior third encoder indefinitely. Its fixtures skip the real ordinary-frame
baseline. Detailed source review:
`F:/Piik-build/evidence/round1224/browser-pool-review/RESULT.md`.
No unverified singleton policy, rate ladder, fanout cap or pool retirement
has landed. An updated owner decision should identify its actual scope.

## Current implementation

`37189eab8` integrates lazy watch-source discovery and fixes rejected
confirmation returning a picker without indexed alternatives.
`2bb3a6193` integrates the diagnostic recorder correction; `fa2e1bf8e`
integrates the shared SOCKS connector. Packages remain beta.146
(`0cda68d1f`), before these changes. No public release occurred.

The newest stock Chrome OBS trace shows concentrated decode submissions inside
the receiver: Native groups span 855/456 ms while adapter calls span
734/762 microseconds, without concurrent SRTP input. The pinned call path
fixes `missing_frames=false`, and source plus initialization traces attribute
the early rejection to adapter pending-queue overflow and subsequent keyframe
wait. Exact occupancy, the overflowing AU and the initial release delay remain
unmeasured. Same-stream releases wait for each synchronous decode call; hardware
completion is asynchronous. Native sends no playout-delay extension. Neon has
the focused receiver-owner question and saved evidence at
`F:/Piik-build/evidence/round1225/obs-receiver-release/RESULT.md`. No new sender
pacing rule is implied.

The owner continues to want useful implementation and independent judgment,
not a deadline-driven freeze. Publication still requires their approval.
