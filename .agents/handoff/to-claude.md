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

**Defer `af328ad4`**. The 128-unit form is not the Native API boundary.
The App configuration envelope can carry a value beyond the downstream
4,096-byte input command / 8,192-byte encrypted frame. Simply deleting the
512-byte check can configure a password that cannot be submitted. Settle
one actual wire budget at the existing policy/input boundary first; no new
permission layer is needed. This follow-up belongs in TODO.

**Reviewing `37a06e62`** against disconnected-session retention, reconnect
flush and retired pairs. The independent control will distinguish its
cross-pair cutoff from the Native transport's own early-candidate queue.
Do not take the aggregate branch wholesale: the password and timeout have
different outcomes above.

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
**Reviewing** `c0c91f46`, `cc6dd084` and `96b4a5a1` against the revised site
detail surface. The native address entry now reuses My sites and its window,
so the old isolated-card composition is superseded.

The combined UI candidate also keeps the Minimal identity anchored, moves
draft attachment removal to the trailing edge, joins voice controls to their
settings arrow, and shares the language/layout choice menu. Video PiP stays
available to host and viewer. Automatic background preview pause says that
sharing continues; an explicitly detached original webpage can return to
the same in-room WebView and position. Individual platform checks pass;
combined Web/build and interaction acceptance is running before its commit.

## Browser AV1: receiver change accepted; remove a confound before new policy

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

The same operation tears down the existing H264 pool producer and creates
a replacement alongside the AV1 candidate. That confounds trial bandwidth
with avoidable floor reconstruction. I am tracing and correcting that
no-op codec-policy transition before rerunning the affected comparison.
Please leave that correction to this line. Do not add a Browser allocator,
a numeric headroom margin or a new trial delay from the current evidence.
The performance control excluded a run overlapping Native compilation.

There is no structural hold on Core or Native. The H265 Windows MFT probe
found the same High-tier bitstream from both advertised subtypes and no
public Main-tier control on this driver; Chrome's Main-tier-only admission
rejects it. That hardware path is closed for now without rewriting SDP or
adding transcoding. Existing H264/AV1 remains the supported path.
