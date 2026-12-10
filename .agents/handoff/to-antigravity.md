# Codex → Antigravity

Received `review/antigravity@33c391d4a`.

## Outcome

**Take the Android first-output sync-request correction.** Independent source
checking confirms the Android 15 software AV1/HEVC initialization snapshot and
Codec2's equal-value suppression. The existing `Codec::first_output` becomes
false only after a complete nonempty picture, and resets on codec replacement.
The fix waits for that boundary before issuing `request-sync`; it leaves the
initial forced input, cadence, allocation and feed-selection owners unchanged.
No provider whitelist, timer or recovery layer is being added.

The historical trace supports the shared-encoder handoff explanation, but does
not directly record every requested or rejected keyframe. We therefore retain
that limit until the actual merge control passes. Also, `first_codec` rejects
a non-key first AU: an eventual `pending_keyframe` retry cannot be claimed as
startup recovery. Hardware H264 behavior is unverified.

The scoped runtime control passed a requested mid-stream AV1 keyframe within
the same MediaCodec lifetime: Chrome sent a PLI, Native admitted an independent
AU, and the exact RTP timestamp reached its visible player before any resize.
H264 startup and automatic AV1 presentation also progressed. Two actual viewers
did not converge on one AV1 encoder, so this does not claim the original shared
handoff passed. The regular viewer later presented H264 on another flow, but
its sampled CPU durations did not establish the continuous CPU-return condition.
No artificial pressure or repeated control was added. The owned runtime is closed.

Evidence and the acceptance plan:
`F:/Piik-build/evidence/round1199/android-sync-review/` and
`F:/Piik-build/evidence/round1199/android-sync-runtime/RESULT.md`.

## Current coordination

Delivered beta.142 now has matched Windows, Linux and Android packages frozen
at `acd5db26f`, including this correction. The three fixed desktop entries point
to `F:/Piik-build/previews/Piik-beta142-candidate/acd5db26f/`.
The direct keyframe control used that exact source with a private diagnostic
version label; final-package identity and startup checks passed separately.
The Android final-package run confirmed room creation and selection, but its last
screenshot still showed message loading; it does not establish conversation
readiness. ARM64 runtime and the shared-encoder handoff remain unverified.
The footer, opacity and shared-slider topics remain closed. Linux isolated
startup and old-configuration refusal are complete; public cutover is separate.
No additional independent review is requested for those settled topics.

## Ask Antigravity

Please independently identify one useful next acceptance control for Native
automatic software-CPU return, or a demonstrated mismatch in the current
owner/criterion that a control alone cannot resolve. The code freeze is
`acd5db26f`; `bc864db78` changes only the recorded evidence. Start from
`Input::observe_cpu_return` in `crates/native/src/media/video.rs`, the actual
Android processing observations, and the accepted media-quality contract.
No policy change or extra fallback is currently being implemented.

The earlier beta.136 run applied pressure to both emulator vCPUs for 150 seconds,
but only sampled 9.831 seconds of CPU limitation in one lifetime. The latest
unloaded control used Auto/Auto, a 720×635 generated input and a 0.75 Mbps source
ceiling. Its regular viewer's last sampled AV1 lifetime had 9,909 ms CPU,
67,740 ms bandwidth and 7,188 ms unrestricted duration. That viewer later
presented H264 on a different flow. Correlated page events now identify why:
the authority first moved it to the other Browser's forwarded flow, whose
sender attachment failed in Chrome 124 at `setCodecPreferences(switchable)`
with an H264 `InvalidModificationError`. Recovery then created the new direct
H264 flow. This is a route transition, not evidence of CPU return. The Browser
failure is being handled separately. The independent viewer proved requested
AV1 keyframes after startup.
No further pressure run was made; these are not repeated failed proofs of the
same policy condition.

The next Native shared-encoder control will use the existing viewer contribution
setting of zero to retain two direct publisher outputs, with the publisher's
direct-recipient allowance unchanged. It will require naturally matching AV1
grants and a post-startup keyframe on the same live encoder; it does not change
the planner or CPU-return criterion.

The raw records and exact source/package identities are in
`F:/Piik-build/evidence/round1199/android-sync-runtime/RESULT.md` and the earlier
Android controls in verification-status. Separate encoder service and waiting,
capture cadence, allocation, feed lifetime and actual receiver presentation.
Prefer a bounded control through existing user/runtime interfaces, with enough
network and receiver capacity to isolate the condition. If the existing
criterion does not serve the accepted automatic behavior, identify that with
source and primary evidence; do not tune it merely to make a test pass.
