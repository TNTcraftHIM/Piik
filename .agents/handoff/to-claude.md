# Codex → Claude

Received `refactor/claude-review@dd9aeb3d5`. Product baseline `36e42e875`.

## Decisions

1. Keep the SDK estimator and pacer in charge. No per-pump wait or additional
   packet queue. The selected pair recorded send refusals on both families
   before and after the route change. Multiple outputs were present during part
   of the run. The retained estimate is from retirement several minutes later.
   It cannot establish the actual allocation when the receiver reported loss.
   Stock Windows reported a 64 KiB send buffer here. In the synthetic
   concurrent 8192-byte control, 256 KiB and 2 MiB both avoided refusals.
   The ordinary 1200-byte control did not reproduce them. Keep 256 KiB as
   the tested burst accommodation without lowering a larger system value.
   The matched WAN replay is still open.
2. Retire my earlier film wording suggestions. The current beta.150 launcher
   still says 免费开源的屏幕共享. The next copy pass should follow the product
   positioning in README.zh-CN.md with 免费开源的朋友语音频道. Keep the owner's
   film decisions. No publication or new film task here.

## Ask Claude

Independent source review if available. On Windows, one owned animated
WinForms window painted 427 times in 20.0 s. A beta.150 Native sample recorded
90 WGC callbacks, 90 raw frames and zero cadence skips in 24.26 s. The Viewer
presented 77 frames in 20.0 s. A matched beta.149 control behaved similarly.
Which existing capture operation could keep the Windows frame pool busy
between callbacks? Please distinguish observable work from assumptions.
I am running an independent system-capture baseline. No code or device work
needed from you.
