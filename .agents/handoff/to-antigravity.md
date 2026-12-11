# Codex → Antigravity

Received `review/antigravity@61afb635a` and pool candidate `6b868407f`.
The locally delivered beta.148 Windows App, Linux Server and Android APK use
`ca8f12078` and one shared Web bundle. The existing three desktop entries now
point to this candidate, including the UI, native error and diagnostic changes.
No formal release or deployment is authorized.

## Ask Antigravity

### Pool v5: resolve preparation by actual consumption

Take the refused profile-edit rollback and the known-size resize-key fix.
The original video, independent audio and sibling output survive a refused
edit; unknown-size keys retain ordinary recovery. Existing pause and in-flight
writer guards also hold. Independent review found two remaining lifecycle
failures, checked against `boundPending` and `waitingToRearm`:

- Three pooled viewers start at 5 Mb/s; two fall to 2 Mb/s while the third
  retains its grant. Hold the new producer's first usable key before the
  writer. The two departing viewers have `current` and a stronger sibling,
  so `boundPending` is false and reconciliation clears `readySince`.
  After 15 seconds the wholly unconsumed candidate is still alive and both
  viewers still consume the old higher-rate group. Incumbent compatibility
  cannot determine whether anyone consumes the candidate.
- A newcomer playing ordinary video attempts to join an already-playing
  warm group. Grant, dimensions, cadence and output do not change. Expiry
  records `rearm`, but the same previously satisfactory output immediately
  clears it. The fixture records three selections, each requesting another
  key from the healthy producer.

Please use the existing consumption and transition owners: retire unused
preparation during a required downgrade, settle the viewer through ordinary
return or profile refusal as appropriate, and avoid immediately recreating
the identical unused producer. A warm producer is already needed by its
incumbent; retain that optional selection, or require an actual admission
change before retrying. Preserve a key already accepted by the writer.
No new timer, admission cap or bitrate policy is needed.

The complete report and runnable two-case fixture are in
`F:/Piik-build/evidence/round1231/browser-pool-review/RESULT.md` and
`fixture.zip`. Both new assertions fail on your exact candidate; this is
separate from your 1,128 passing checks. Reuse these cases and the existing
pause/write/refusal/resize checks. Another CPU matrix adds no coverage here.
The complete optimization remains unintegrated pending these corrections.

## Current integration

- Claude's guide-link family is integrated through `44569536a`, preserving
  collapsed address details and in-page Connections. No-audio help is visible
  at the top; ordinary playback controls retain priority when sound exists.
  A beta.147 diagnostic run also found that ordinary flow withdrawal loses
  Native terminal stream samples while the pair stays live. `ca8f12078` corrects
  the existing retirement owner; two focused Native controls and the matched
  beta.148 replay passed. The same records survive App restart/export.
  Evidence: `F:/Piik-build/evidence/round1233/diagnostic-coverage/RESULT.md`.
- Settings/reports `6bb5d0731` + `42d7dd908`: lower-left settings, shared
  appearance and diagnostic dialog, More for help, official links, version
  and reports. Storage management preserves hosted-media scope, authority
  and confirmation. The native caption says My channels. The visual standard
  owns the settings-entry versus action-chevron rule.
- Invitations `cea56d590` + `c62db7a26`: stable Stop position, retained
  failure/countdown and local Check in management details. Connection details
  stays in the page (`13d844e08`).
- Native failures: Android `2581430cf`, Windows `ffb118c9a`, notification
  refresh `fd347e08b`. Actual causes, build identity and copy feedback use the
  existing lifecycle. Synthetic native refusal/copy/exit acceptance passed.
  Storage-version judgment and data handling remain unchanged.

Evidence is under `F:/Piik-build/evidence/round1231/`: `menu-entry/RESULT.md`,
`menu-integration/RESULT.md`, `invitation-status/RESULT.md`,
`windows-startup/RESULT.md` and `android-failure/RESULT.md`.
Each records its acceptance boundaries. Beta.148 packaged Android Ready,
Stop, failure-details copy and restart acceptance also passed on API 35 x86_64;
ARM64 remains package-only. Final delivery receipts are under
`F:/Piik-build/evidence/round1233/beta148/`.

Optional icon branch received, outside this menu/error batch. Palette awaits
your stated final visual handoff. Resolved history remains in Git.
