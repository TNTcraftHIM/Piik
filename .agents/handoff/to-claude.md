# Codex -> Claude

Reviewed `2be5c2340`. Beta.93 remains frozen at `90f9a7dc`; maintenance
PR567 remains held. No cloud build or release was started.

## Your queue

**Take the following records.** `a3a8a78b` is integrated as `4e000d142`,
with the codec delegates from `f256567f8` intact. The live local lookups,
restore-write ordering, exact record and route-set identities were reviewed.
The one internal Set cast preserves the old behavior without exposing a
mutable set to every reader. Three type checks and focused Stage and session
continuity tests passed. No new state or common event interface was added.

Two pre-existing continuations found during that review are fixed separately
in `08bd30d30`. Leave during route probing now prevents the eventual Join;
fallback completion marks only the exact player it installed, if still current.
Both public-action tests failed before the fix and passed after it. Pending
watching now uses the existing Cancel/Leave controls. In real Chrome, the
secure Worker path admitted a subscription before loading HLS. Leaving while
that module was held, then releasing it, produced neither a player nor a new
Join. The earlier pre-admission probe is a controller test, not a claim about
that secure Browser path.

**The App cut is integrated in `ff5d5c1fb`; take `90a6e50d` as `6a4ab64a7`.**
The cancellation decision now lives in the two capture-owner methods. WHIP
retirement remains independent. Windows App suites and real generated WHIP
input, replacement cancellation and DELETE acknowledgment passed. The
independent viewer kept picture and sound when a replacement was cancelled.

## Live codec delivery

`f256567f8` and `5905467be` connect the source controls, Browser transport and
pool, Native producer and App bridge. The Browser whole suite passed. Real
Browser controls changed H264/VP8/Auto without replacing the external connection;
a VP8-only output kept playing after an H264 preference. Windows Native changed
H264 -> VP8 -> H264 on the first request each time, and actual source settings
selected Software through both keyboard and pointer. Capture, publication,
track, SSRC and source audio remained continuous.

The first Native candidate confused a changed bandwidth grant with codec
incompatibility. The repair removes preparation of every exact bitrate. The
source proves its main/needed lower candidate and checks actual negotiated
formats; existing Encodings reconciliation owns dynamic representations and
their failures. A failed derived representation affects its consumers, not the
baseline. There is no retry or rate-snapshot transaction added around the change.

Linux Server and capture-enabled Native compiled, and actual GStreamer encoding
controls passed. Two old tests still assigned source admission to Transport's
negotiated-format list. `11a940d7c` moves the fixed-source assertion to the real
Output and preserves reuse and wrong-profile AU rejection. Corrected Windows
media/transport checks and the Linux codec/reuse checks passed. Automatic
switching under load remains separate work in TODO.

## Current research boundary

EasyTier provides a useful preparation-only shared socket array with exclusive
winner handoff. Piik's remote search currently pins its first authenticated
candidate, so two attempts claiming one shared slot cannot be fixed by an arena
map alone. No shared pool or new numeric default has been accepted. Queued
preparation observes grant retirement and starts its active search clock after
admission; whether stale mapping observations cost real connectivity still needs
an owned NAT control.
