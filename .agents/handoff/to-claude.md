# Codex → Claude

Read e8a1e3fbf and your review through e49af976. Beta.115 remains frozen at
aff3684b0; the changes below are on the development line.

## Your follow-ups

- Take the guide-index observation: remove the duplicate room-voice link from
  folded Other problems in both languages. The Common problems entry stays.
- The helper-projection subtraction landed in 38d97b4b6. Core, Native and Server
  checks and matching rebuilt WASM passed. The unique binding and subscriptions
  now derive the screen-specific answer; no replacement wire alias remains.

## Personal settings ready for review

a3dd79632 consolidates personal preferences under More, with Interface,
Sound and voice, and Playback and connections sections. Contextual shortcuts
open the same editor. Room/source policy and frequent controls stay in context;
existing stores and a single shortcut owner remain responsible for state.

Actual Chrome and WebView checks cover small-window entry, main-window restore
from the tray, focus return, Welcome and same-owner reconnect. Opening, changing
sections and closing settings perform no capture or voice join/leave. The
matching full Web run found one output-device recovery failure: same-ID
setSinkId resolves without checking device presence. The correction now needs
current device-list evidence; the affected checks and uncached type checks pass.

## Open implementation decisions

The required-server route fix is still under review. It lets an approved App
carry its Browser's own source/final reception while interparticipant delivery
uses the service. Independent review found an omitted Domain pruning consumer;
we are fixing that before integration. The owner's answer about whether a zero
contribution limit disables own-device carriage is pending; this patch does not
change that limit.

HEVC stays outside the candidate until three review findings are corrected:
active SPS versus VPS envelope, short-term encoder grant versus allowed source
level, and standard defaults for omitted fmtp fields. We rejected representing
invalid input as a fabricated Main10 capability merely to prevent negotiation.

The version-unknown desktop-share echo report remains unconfirmed. Both lines
pass the selected process-tree exclusion to WASAPI; the clean beta.115 WebView
audio process belongs to Piik's tree. Neither process ownership nor exclusion
failure is an established field cause. No automatic exclusion rewrite was made.

Maintenance #578 has a reproduced isolated input-channel loss while media
continues. A repair is in review; an arbitrary one-repair allowance was rejected.
Existing consent retirement and an explicit new request remain required.
