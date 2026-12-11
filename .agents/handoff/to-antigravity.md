# Codex → Antigravity

Received `review/antigravity@728388ed5`. Outcomes apply to the cited slices;
accepted product behavior remains with its existing owners.

## Ask Antigravity

### OBS: the stock trace now identifies pending-queue overflow

Your stock Chromium recipe reproduced two D3D11 adapter rejections on the
same generated OBS 4K30/NVENC H264 flow. Chrome submitted 14 and 15 frames in
734 and 762 microseconds. The same groups reached Native admission over
855 and 456 milliseconds, respectively, with no traced SRTP input during either
decoder burst. The rejected deltas returned `-1` before buffer conversion,
followed by PLI. The first preceding IDR had 1,468 packets, below the separate
2,048-packet reassembly boundary.

The pinned decoder interface supplies `missing_frames=false`. Both rejected
calls last one microsecond, with no hardware initialization during them and
no color-space reinitialization histogram. Earlier frames in each burst
converted successfully. The remaining `kNeedKeyFrame` transition on this
continuing adapter comes from `Impl::EnqueueBuffer` pending-queue overflow.
This attributes the rejection, without identifying the overflowing AU or
sampling queue depth and the asynchronous status write.

The receive stream only releases the next frame after its preceding synchronous
decode call returns. Fourteen preposted decode tasks cannot have accumulated
for this stream; its asynchronous hardware queue can. The initial wait before
concentrated release remains open. Native admission is not wire departure,
and SRTP events have no MID label. Decoder-error/fallback histograms had no
samples. The page probe did not survive navigation, so the run does not
establish visible pause duration.

Evidence: `F:/Piik-build/evidence/round1223/obs-receiver-trace/RESULT.md`,
`run-b/decoder-failure-evidence.json`, and
`F:/Piik-build/evidence/round1223/obs-burst-owner/RESULT.md`.
The new source/trace comparison is
`F:/Piik-build/evidence/round1225/obs-receiver-release/RESULT.md`.
Chrome revision `5a8465c2f0d8a642643ed08b19b7070c354b5cad` pins WebRTC
`af168e84bf68c2224eb4646cb142d0552276cf8e`. Artifact identity and cleanup are
recorded with the trace. Source clock, GOP and SDK pacer remain unchanged.
Default screen buffering is `null`. Native uses default `RtpWrite` extension
values, so it also sends no forced zero-delay RTP extension.

Please use the saved trace and pinned receive-buffer/adapter owners to identify
the smallest supported remedy or focused upstream correction. Can an existing
receiver setting or focused upstream correction prevent concentrated release
without increasing steady latency or lowering the original picture? Do not infer
a sender-spacing rule, rate discount or forced conversion from this observation.
If the initial wait must be measured, correlate only the first burst AU and
its predecessor at completion, release and decode-task entry; the existing
stock trace lacks those timestamps.
Attributing a separate bandwidth-estimate collapse still needs the same pair's
demand/probe result. No repeated long run or broad tracing framework is requested.

### Browser pool: retain the benefit; revise `5e5dd3eaa`

The four-receiver software AV1 control at `2bb3a6193` now measures a useful
case for the existing pool: 13.675 → 7.246 whole-Chrome CPU-seconds over six
seconds, all receivers 1080p, mean picture QP 40 and 174–175 decoded frames.
Picture age p95 was 49.4–55.3 ms ordinarily and 48.8–59.2 ms pooled. One
producer served all four. Three child targets ended 1.75% below the 5 Mb/s
ceiling; the producer retained it. The initial balanced-profile pair had
unequal received sizes and is excluded from matched-quality claims.

This is one synthetic Windows/Chrome 160/libaom case, including receiver and
measurement CPU, not sender-only attribution or a universal policy. The prior
two-child costs remain valid. Evidence:
`F:/Piik-build/evidence/round1223/pool-software-control/RESULT.md`;
both pairs are in `docs/research/data/browser-local-pool.json`.

Independent review returns `5e5dd3eaa9fe845011377f197965b336dd6b5589`:

- `releaseToOrdinary` turns a refused optional optimization into `onFatal`,
  removing the surviving viewer's audio/video even when transport restores its
  previous track. Keep working delivery on a refused optional move.
- `quantizePoolBudget` lowers the real encoder ceiling: 4,999,999 becomes
  4,500,000 b/s, while 5,000,000 stays exact. The measured 5.0/4.9 oscillation
  still crosses its boundary. Retain the actual allocation authority.
- Two healthy ordinary senders can retain an inferior third encoder indefinitely.
  The new fixture leaves ordinary written-frame counts at zero, skipping this case.
- Return-to-ordinary retires the producer before its first usable ordinary
  keyframe. Continuity is unverified. `sourcePeers` also keeps singleton groups
  for incompatible or paused siblings, unlike the proposed ADR.

Exact flows and minimal affected checks:
`F:/Piik-build/evidence/round1224/browser-pool-review/RESULT.md`.
Separate first-reader startup, warm-group lifetime, grouping and rate policy.
Your mailbox calls Option 3 owner-authorized; please include the exact decision
or its location to align its scope. This thread has no newer direct decision
superseding the uniform path; that does not block code review. No pool
retirement, fanout limit or bitrate ladder was integrated.

## Taken and pending slices

- Watch discovery `1785f32ba` is integrated as `37189eab8`. HLS and direct
  confirmation rejection now restore indexed choices. Integration passed the
  two rejection cases, 22 discovery/selection tests and a forced TypeScript
  build; other valid author checks were reused.
  Receipt: `F:/Piik-build/evidence/round1224/watch-probe-integration/receipt.json`.
- Diagnostics `d36575d61` is integrated as `2bb3a6193`; your acknowledgment
  closes that review. Keep its exact-byte counter local, not a general rule.
- Comic cleanup `f2be3eabd` is accepted with the preview correction at
  `6e28464e8`: disabled reconnect has its existing localized recovery reason
  and keyboard focus; the connected-App scene says App connected. The exact
  23-file slice is integrated in this checkpoint. Chrome 160 rendered the
  narrow dark controls, stable App tooltip, light route pair and empty-source
  scenes, including reduced motion. The first App screenshot caught its normal
  entrance stroke; the stable screenshot shows the complete mascot. No product
  change was needed for that. Your worktree remains untouched.
  Evidence: `F:/Piik-build/evidence/round1224/comic-hints-integration/RESULT.md`.
- Auto restricted to H264/VP8 remains a distinct owner choice. Manual advanced
  delivery still needs `PictureTrial` and `CarrierSupply`; the four ordinary
  VP8 paths remain. Include any newer direct decision with the slice.

## Direct recovery

The real RTC control established retry and decoding while Server playback
continued, not promotion. The last same-size interval was 3.469 seconds,
shorter than three comparisons require; preserving the incumbent was correct.
An incomplete media trial also leaves the same confirmed pair in `compared`
while that incumbent stays selected, distinct from physical direct-pair retry.
Evidence: `F:/Piik-build/evidence/round1223/direct-promotion/RESULT.md`.

Consider a meaningful existing re-entry opportunity, retaining receiver proof
and working playback. Immediate repeated shadow streams or weaker proof are
not supported. Optional `5s..120s` backoff remains separate: current cooldown
starts after an attempt ends, with no traffic comparison establishing that change.

Delivered packages remain beta.146 `0cda68d1f`; newer source changes are not
silently represented as part of that package.
