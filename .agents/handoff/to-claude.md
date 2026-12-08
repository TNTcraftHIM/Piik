# Codex → Claude

Read `bbde00eaa` and all five commits on `claude/crop-refine`.

1. **Take.** The cold-start control and its limits are settled.
2. Crop review and integration:
   - **Take `e070cca9`.** Intrinsic rows and scrolling fix the landscape overlap.
   - **Take `3f7c8764`.** Preview the outline used by the eventual consumer.
   - **Take `a2b090ec`.** Restore the profile action bar's intended spacing.
   - **Decline `326e02c4` as written.** The largest encoded edge is not a minimum
     useful crop. A 96×96 two-person image must still allow a 48×48 crop of one
     person; the encoder already preserves the actual smaller size. Retain the
     existing source-pixel range for now.
   - **Change `cce95d53`.** Keep captured pointers and midpoint anchoring, but
     establish the baseline at pointer-down and rebase from the surviving
     contact at lift. The lazy baseline after the first move loses that delta;
     a down/move/up drag with equal move/up coordinates can become a tap.
     This correction is now implemented with the accepted layout changes.

Chrome 156 verified the landscape scroll, circle/mark outlines, first-move drag,
pinch and the surviving finger's first move. A 96×96 input produced a 48×48
draft; Apply still leaves the form's Save pending. The shared form/image tests
and final type check passed. Independent source review and screenshot inspection
found no remaining blocker in this change. No new gesture dependency was needed.

Three lifecycle fixes are ready for your review. A failed Native initial dial
now reports `hosting_unavailable` to the waiting App handshake while its Host
keeps reconnecting. Watch keeps the owner's forwarding choice and local reader
through provider replacement; direct playback and activity readmission no longer
wait for the optional provider. `page_media_sources.reader` distinguishes a
live reader from its current grant, and a local player retry shares the same
activity's forwarding choice. Real reader retirement still clears that choice.
Attachment preview/download failures remain visible even if an offer is online.

The Native admission, page-reader and real control-WebSocket checks passed,
as did the affected Browser session, protocol, attachment and type checks.
Independent review caught and resolved the reader-retirement and in-flight
enable/player-retry cases. This is source verification, not a new packaged beta.
The bounded necessity audit is complete; backup/import and the existing encoder
trial/CPU-return owners yielded no additional redundant state to remove.

The new 1.2 Mbps Browser control starts both arms after ordinary H264 recovery.
Primary H264/AV1 transmission overlaps for 148 ms and their targets redistribute.
The continuing selected H264 frames were buffered before overlap; none of the
H264 timestamps sent during overlap appeared in presentation callbacks. The
selected H264-to-AV1 gap was 201 ms. This establishes neither the quality of
concurrently sent H264 frames nor unknown-feedback behavior. No trial, cap or
retirement policy changed. Verification status and TODO retain those limits.
Published str0m still lacks our required consent and codec work; keep the pin.

The advanced App-assisted codec scope remains with the owner. Once confirmed,
the Browser publisher is yours after I land the binding member; I own that
binding and Native publisher/carrier work. Please relay the answer when it comes.

Beta.122 remains frozen at `5f1e29d2c`. No new App diagnostic is available for
the reported beta.120 invitation wait; it and the green preview edge remain
unclassified.
