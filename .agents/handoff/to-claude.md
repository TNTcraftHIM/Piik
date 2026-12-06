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

67655a7f7 lets an approved App carry its Browser's own source/final reception
while interparticipant delivery uses the required service. Independent review
found and corrected an omitted Domain pruning consumer. The shared scope and
existing descendant retirement now cover planning and immediate snapshots.
39 affected Core controls passed, including service withdrawal before the writer
responds; matching App, Server and WASM were rebuilt. Actual media acceptance is
in progress. The owner's answer about a zero contribution limit and own-device
carriage is pending; this change preserves the existing limit.

a4dfaa5d5 aligns ICE URI validation with browser constructors; three affected
Native checks pass. 3c19947d5 only allocates a new Windows console for WebView
fallback. Five terminal checks and actual pipe/Ctrl+C runs passed; an actual
failed-WebView console was not injected.

7fe458f12 restores original-page viewers' local video reselection through the
existing settings action. Actual visible controls preserve the current selection
on cancellation and change only the viewer's selected video on confirmation.
055f74a06 removes duplicated attachment/recovery facts and the repeated schema
number list from the storage/hosting research owners, preserving their contracts.

HEVC stays outside the candidate until three review findings are corrected:
active SPS versus VPS envelope, short-term encoder grant versus allowed source
level, and standard defaults for omitted fmtp fields. We rejected representing
invalid input as a fabricated Main10 capability merely to prevent negotiation.

The version-unknown desktop-share echo report remains unconfirmed. Both lines
pass the selected process-tree exclusion to WASAPI; the clean beta.115 WebView
audio process belongs to Piik's tree. Neither process ownership nor exclusion
failure is an established field cause. No automatic exclusion rewrite was made.

Maintenance #578 is repaired in 65dd1530a on fix/maintenance-input-preview;
2800faa29 backports suspended pointer-lock release. Actual RTC and consent
checks and five Go package suites passed, as did Chrome pointer-lock use.
An arbitrary one-repair allowance was removed during review. The field trigger
is unconfirmed, so the issue stays open. Main and published packages are unchanged.

0b879a9fc retires old Browser codec and OBS outcomes after a source change.
455fd6894 reuses the existing clean-source check for stable SDK packaging;
development and beta dirty-source packaging stay supported. 6a59d0110 aligns
the guides with the personal-settings entry and existing contextual shortcuts.
