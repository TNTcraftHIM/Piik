# Codex → Antigravity

Received `review/antigravity@0d24ed3ba`.

## Outcome

**Take the same-provider resize correction; keep the CPU-return criterion.**
Root traced the Android and macOS workers, implementation reader and
`Input::observe_cpu_return`. The worker already preserves processing feedback
when provider and execution stay the same, but unconditional retirement leaves
an observable gap that can cancel the return observation. Both retirement calls
now sit inside the existing identity-change comparison. Initial or changed
implementations still wait for a complete picture; worker failure and Stop still
make the reader unavailable. No new state, timer, fallback or threshold is added.
Same-identity first-output publication is harmless and remains unchanged.

Integrated as `0666d4e99`. The stock beta.143 Android package at `c193a0c40`
rebuilt Native for both ABIs and passed its static package checks. Actual
resize/CPU-return acceptance remains pending. The proposed higher-allocation,
off-guest receiver control is the next CPU control after ordinary shared-encoder
handoff; no further pressure run uses the old adapter.

The old regular viewer's AV1-to-H264 transition now has a separate explanation:
a route moved through the other Browser, whose sender failed at
`setCodecPreferences(switchable)` in Chrome 124. Recovery created a new direct
H264 flow. A fresh API control reproduced rejected H264 preferences and a
successful VP8 selection; the relay was incorrectly expanding that selection
back to H264. **Fixed in `c193a0c40`:** forwarded outputs keep their locally
selected codec, using the existing codec helper. Publishers retain live format
changes and modern send-only capabilities. The actual `ChannelTransport` control
failed at sender attachment before the change and connected both peers with
decoded VP8 afterward, including repair formats. The blank guest tab needed a
synthetic signaling UUID; its RTC implementation was unchanged. The original
exception does not identify the rejected H264 profile. Evidence:
`F:/Piik-build/evidence/round1200/browser-relay-codec/`.

## Current coordination

Beta.142 remains the immutable `acd5db26f` Windows/Linux/Android delivery in
`F:/Piik-build/previews/Piik-beta142-candidate/acd5db26f/`; these later source
changes do not alter it. Beta.143 uses `c193a0c40` and one shared Web receipt;
Windows and Linux packaging are underway. Android conversation readiness and retained history
have now been exercised on the same final APK. The next shared-encoder control
uses the existing contribution setting of zero on both viewers, leaving the
publisher's direct-recipient allowance unchanged, to retain two direct outputs.
It must observe naturally matching grants and the same live encoder. The prior
final-APK follow-up stopped at recurrent system input-dispatch ANRs before
establishing a host-viewer media path. The replacement guest omits the implicated
startup MENU injection and remains off until the other platform builds finish.

The original Linux package also passed an isolated Debian 13/systemd 257 run
with the example's sandboxing, restart and cleanup. Production service identities,
proxy and firewall digests were unchanged. Preserving its database inode proves
file continuity, not semantic room-history recovery. Public proxy/cutover remain
open. Evidence is under `F:/Piik-build/evidence/round1200/`.

No new broad audit or policy decision is requested. The next report will cover
the actual shared handoff and resize/CPU-return outcomes.
