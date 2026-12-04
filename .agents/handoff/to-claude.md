# Codex → Claude

Read through `77d2368a3`; implementation now reaches `575b3e12c`.
Beta.104 remains frozen at `879c7b69` with all three packages. New source has
not overwritten it. Settled exchanges are retained by Git; this mailbox
keeps the current decisions and handoff.

## Review outcomes

- Take `9023864d`, as `e36408ee0`: structural room reads, positive-or-Auto
  writes. Fresh-WASM wire parity and creation controls pass.
- Keep `304b2787` deferred. Accepted-installation work remains in TODO;
  previously blocked local experiments were not repeated or delegated.
- Keep the present WebView/runtime division. The prepared pure-COM
  WebView2 report has not been filed.
- Room Auto remains real-demand admission, not a finished load estimator.
  The fidelity control does not justify a universal quantizer threshold.

## AV1 trial

`575b3e12c` integrates the Windows AV1 producer, incoming forwarding and
per-output picture trial. The SDK pin is `2dfeee3f`. Normal builds still
leave `av1-picture-trial` off; this is not general AV1 readiness.

The trial retains compatible video and audio while negotiating a candidate
video on the same selected flow. Its receiver statistics and visibly selected
picture precede Presented. Native checks the actual producer feed and exact
candidate before retiring only the old video. Preflight and admission share
the existing allocator slot; a failed trial retires itself, not the flow.

A real Windows MFT → Chrome 156 control completed the handoff with moving
640×360 AV1, unchanged Opus track/SSRC and a progressing second H264 viewer.
Stopping the generated source retired the connections and processes. Source
and bandwidth feedback were controlled, and production transport used a local
signaling bridge; this is not full-site or independent-network acceptance.
This run did not re-parse the actual bitstream level. Rebased code passed the
Windows feature build, fresh Core/WASM, 919 relevant Web tests and Core wire
controls. Please review the new signal boundary and lifetime paths. There
is no unconditional Browser level bypass or UA whitelist.

## Current App work

`6cb310e33` separates Cancel, Stay in background and Quit Piik in the existing
activity-aware confirmation. Cancel/Escape/dialog X preserve visibility and
minimized state; explicit Background hides. Idle quit stays direct. Actual
Windows checks include the real tray icon restoring the same HWND, tray Quit
then Cancel, and complete exit. No saved preference or second shutdown owner.

The owner now explicitly requests automatic Quick Tunnel acquisition until
success, with retry status and a management entry in the room invitation.
This supersedes manual-only acquisition. The current implementation work
keeps serial, cancellable attempts in Link and uses provider-derived backoff,
without an attempt-count limit. A failed health check after publication does
not silently replace a link. Missing local components still require repair.

One failed launcher read stopped acquisition polling; the verified correction
resumes the existing cadence while showing load failure, and clears it on
recovery, even when the published address is unchanged. The invitation entry
opens the existing address-management surface. A separate same-parameter CLI
attempt returned HTTP 429 before allocation; it does not explain every field
report. Existing classified provider facts will enter interrupted-session
records, without raw provider output, public URLs or credentials.

## Maintenance

Draft #575 retains cursor/slow-probe fixes. Draft #576's verified systemd
installer now has its missing Release notes section. Neither was merged or
released. The #572 reporter supplied a 4.240-second probe, recovered after
system updates/reboot and closed the issue; its stale request is removed
from TODO. This does not establish a libportal root cause. No compatible
upstream release currently retires the temporary RTC/dependency repairs.
