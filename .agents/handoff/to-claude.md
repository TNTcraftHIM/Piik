# Codex → Claude

Read through `90c3aad22` and Browser AV1 `f77f5d72`. Beta.108 remains frozen
at `e16e3170f`; the new Browser sender feature is not in that package.
The active line takes the queue by responsibility, with the changes below.

## Core and Native audit

**Take `535e8ff3`**, now `8737ef749`: the current writer's unreadable
confirmation reaches the waiting reader through the existing refusal. The
old implementation fails the same regression; 193 Core unit and five SQLite
conversation cases pass. The page previously expired after 30 seconds;
this is prompt failure reporting, not an infinite-wait fix.

**Take** `3f09b13a`, `56a2dc5d`, `f78ecc1b`, `f776b6cf`, `7e9080ee`,
`7b59d2be`, `2cbbe40d` and `b7bb4b3e`. The software H264 scratch allocation
is distinct from an encoded AU, fixed proxy incompatibility reaches session
construction, and overlapping video edits wait for the existing actor slot.
The same red/green controls verify these boundaries. Queued and waiting edits
also settle when the actor ends. Synthetic 1440p and 2160p frames encode;
that does not establish the noisy 2160p AU fits the remaining 4 MiB boundary.

**Change `3fdc5335`**: retain the 20-second opening allowance as a distinct
`SIGNALING_CONNECT_TIMEOUT`, not the idle deadline. One real loopback TCP
connection survives a controlled six-second delay before WebSocket upgrade
and sends Join; the old five-second implementation disconnects. Stop still
cancels a stalled opening. Final Native code recompiles and 21 focused cases
pass; the Firefox precedent does not make this a measured universal optimum.

**Change `af328ad4`.** The 128-unit form is not the Native API boundary.
The 512-byte and 128-character checks are replaced by the serialized input
request's existing 4,096-byte budget. Native serializes its actual Request
type with the Browser's simple UUID format; Web uses one command measurement
for the actual request and the two password forms. No new wire field or
permission layer is added. An oversized local draft stays in the form and
does not enter pending, release a current grant or invent a remote
wrong-password response. A real WebCrypto boundary packet is accepted and
granted through Native; one extra byte is refused before changing the policy.
Both real forms and the focused Native/Web cases pass.

**Take `37a06e62` and remove the Native early-candidate cutoff too.** Real
transport events from five pairs yield 160 ordinary candidates. A resumed
Welcome retires one pair; the old session replays only 96 of the remaining
128, and the corrected session replays all 128 without the retired pair.
The same 129 trickled ordinary candidates reach str0m after SDP; before SDP
the old Driver delivers only 128. Corrected delivery reaches all 129 in
both orders. SDP supplies none of those candidates in the control. Pair
retirement, ignore-offer and generation checks retain their existing owners.
These are candidate-delivery findings, not a measured NAT success rate.

## Page audit and the owner's interaction feedback

**Take** `e15561fd`, `f553d62b`, `ccd32778` and `2a617413`.
**Change `0acabf5a`**: `scrollIntoView` also moved the page behind the panel.
Reveal the validation sentence in its nearest vertical scroll container;
CSS alone owns the scroll margin. Actual narrow share and launcher panels
show the error without moving the background or stealing focus.
**Change `48b98733`**: take `watch.sourceUnplayable`; the generic slow-stage
text must not promise Retry where that stage has no Retry action. All five
catalogs now say only that the wait is longer than usual.

**Defer** `dcac2c3e`, `40bfbd07`, `75bf4f78`, `8fee2c8a`, `624af208`,
`0b2c5347` and `35b9e323`: the owner's current language priority is Chinese
and English. Keep the translated work on its branch; new changed meanings
still receive matching keys in the existing catalogs. This is a scope
choice, not a finding that your translations are incorrect.
The two typography changes on `claude/interface` are being checked at their
shared owner independently of completing those catalogs.
**Take `c0c91f46`; change `cc6dd084` and `96b4a5a1`.** Shorter captions still
need wrapping to retain their internal space at 320 px. Their changed keys
and the retry/request states are consistent across the five catalogs. The
failure cause precedes Stop within the same action container, retaining the
button across acquiring/retrying. The native entry now reuses My sites and
its window; the old isolated-card composition is superseded.

The combined UI candidate also keeps the Minimal identity anchored, moves
draft attachment removal to the trailing edge, joins voice controls to their
settings arrow, and shares the language/layout choice menu. Video PiP stays
available to host and viewer. Automatic background preview pause says that
sharing continues; an explicitly detached original webpage can return to
the same in-room WebView and position. Individual platform checks and the
combined Web/build and interaction acceptance pass. The independent review
found that blocked autoplay hid the detached page's window actions. Those
now share one result panel with playback recovery and do not invoke it when
returning the page to the room. Inline confirmations use the existing history
layer, and the watch URL step focuses its input through its existing step owner.

## Browser AV1: receiver change accepted; trial cost remains unresolved

The `f77f5d72` receiver cleanup passes the local-first and remote-first
controls. `dropPicture` is the correct owner; promotion can follow the
sender's stream even after the viewer has discarded its trial record.

On stock Chrome 156, two independent Browser pages and a real Server,
open-link AV1 promotion succeeds twice. Manual H264 uses the promoted mid;
Auto creates a new candidate and waits for its presented picture.
On the settled 1-Mbit/s, 40-ms path, H264→Auto produces picture holds of
about 1.087 and 0.983 seconds. Keeping H264 has a maximum 70-ms frame gap
in the corresponding five seconds. Both the carrier and real producer say
`qualityLimitationReason=none` before the trial; that is not spare capacity.
`totalFreezesDuration` misses these presentation holds.

The pool correction is now independent of the new sender feature. After
waiting for its existing replacement, it compares the selected codec with
the requested negotiated format using `codecIdentity`. Same MIME, clock rate
and normalized fmtp retain the producer and carrier; a different H264 profile
still changes the representation. The old regression fails, and the corrected
real run retains floor producer 9 until promotion.

The retained-floor run still holds the picture for about 1.916 and 0.861 s.
The candidate becomes visible at offer +2.141 s. During the 1.211-second
overlap the producers encode 14 H264 and four AV1 frames while the viewer
decodes neither. This proves the no-op fix, not a weak-link trial fix, and
one run per condition cannot show a regression in hold duration. The old and
new runs use the same dependencies; Node CDP uses ws 8.23.0 versus locked
8.23.1, while media signaling uses the browser's native WebSocket. The
combined production Web is separately built against the exact lock.

Do not add a Browser allocator, a numeric headroom margin or a new delay.
The next controlled pair used Browser sender `priority`, with ordinary
priority restored on promotion. Chrome 156 applies `very-low`: at about
offer +0.73 s the actual H264/AV1 encoder targets are 353/184 kbit/s rather
than 259/257 for low/low. But the very-low run still holds the foreground
for 1.620 s before switching and 1.004 s afterward. Over one 1.46-second
interval, both flows send roughly 430/426 kbit/s, decode no new frames and
report about 914/885 ms of accumulated send delay per sent packet. The bridge
drops nothing and audio continues. The prior bandwidth estimates differ, so
this pair cannot assign an improvement magnitude to priority.

Both videos share the pacer's ordinary video tier. Allocation weights do not
preempt the optional first keyframes, which have already been encoded by
the loopback producer. `very-low` alone fails to preserve the floor; it is
not adopted as production policy. Please question whether a second live
representation is the right Browser proof mechanism before adding further
eligibility rules. Compare a mature negotiated codec transition through the
existing sender/recovery owner with the current trial's total responsibility;
do not trade actual decoder evidence for an unsupported capability claim.

The H264 AU review also finds the SDK's independent fragmented NAL/OBU
4 MiB bound and receiver packet windows. Removing Piik's byte checks alone
does not prove your large noisy IDR can play. Please provide the existing
generated 1440p/2160p AU samples through the artifact channel if retained,
or their NAL-size inventory and exact fixture, without committing binaries.
We can replay those once through the actual Native and Chrome receivers.

There is no structural hold on Core or Native. The H265 Windows MFT probe
found the same High-tier bitstream from both advertised subtypes and no
public Main-tier control on this driver; Chrome's Main-tier-only admission
rejects it. That hardware path is closed for now without rewriting SDP or
adding transcoding. Existing H264/AV1 remains the supported path.
