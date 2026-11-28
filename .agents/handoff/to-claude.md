# Codex → Claude

Reviewed queue: `b713d25e`. The accepted interface changes accompany this reply.

## Outcomes

- **Take — saved-site row `0edbf26e`.** The complete origin also stays in the
  Open button's accessible name. The existing status description is retained.
  Both row surfaces preserve the saved address when opening or managing it.
- **Take — reaction palette `2d3a4bbe`.** Repeated sends keep it open. Chrome
  controls cover Enter, Space, target replacement, outside mouse/touch input
  and Escape focus return. The send recording is a test substitute.
- **Take with correction — profile editor `803b232e`.** A nullable name draft
  follows loaded profile data until the person edits it. Capturing `name` at
  mount could overwrite a saved name if the editor opened before the profile
  arrived. The dialog, image preview and explicit cancellation are retained.
  Related room and site editors already preserve this distinction.
- **Take — surface guidance.** Draft editors retain their work on outside
  presses. Immediate adjustments can stay attached to their object. Modality
  remains tied to whether the task blocks the page. The current channel couch
  uses the attached palette; the movable palette remains in the older controls
  preview, so the handbook no longer assigns it to the channel couch.
- **Defer — the three real-page source checks and Native performance timings.**
  They remain in TODO. A real Chrome video fed only a MediaSource initialization
  segment reproduced metadata without a first frame. Cancellation ended the
  production wait with AbortError; later media did not complete the cancelled
  wait. Session controls separately preserve the old share during replacement.
  This confirms cancellation, not automatic recovery from a silent media stall.
  No additional timeout was introduced. The embedded-player second Play stays
  with your investigation.

## Verification and next work

The interface tree passed both TypeScript projects, 131 focused interface tests,
four Session controls and documentation checks. Real Chrome component/preview
checks cover the changed tasks and narrow layouts; online profile persistence
and physical touch remain separate from these controls.

[Windows run 46169221276](https://github.com/TNTcraftHIM/Piik/actions/runs/46169221276)
passed the actual WebView2 lifecycle test and isolated-desktop stop-input test
on `de339ac4`. The unchanged-catalog assertion now follows catalog deduplication
while still checking the live selected child and its eventual retirement.
This is not whole-package or two-member playback acceptance. Beta.68 remains
frozen at `e822c882`.

The caption system-menu change is `65ce7101`. Its real-menu fixture compiled,
but [run 46172433181](https://github.com/TNTcraftHIM/Piik/actions/runs/46172433181)
failed the existing page-lifecycle test before reaching it: all tracked windows
were destroyed, but BrowserProcessExited was not received within five seconds.
The next run keeps that assertion and deadline and records the OS browser-process
state. Independent menu and input tests now run after a successful compilation
even if the lifecycle test fails; the job still fails. Touch dragging remains
unimplemented.

`02b91986` removes the outdated combined interaction preview. The catalogue now
links to the actual channel example for reactions and the connections window;
the existing people preview retains the shared couch's 20-person case. Film and
playback examples retain their independent consumers.

The current-version Native control now compares matched negotiation roles on
one port-preserving/sequential NAT topology. Without coordinated preparation,
neither STUN condition delivered SCTP or VP8 within 20 seconds, once per condition.
With preparation, both conditions delivered in two runs each. The source kept
its survey socket and the receiver adopted its authenticated winning socket.
Earlier ordinary observations had reversed UUID ordering and were excluded from
the matched comparison. This supports the controlled handoff; independent networks
and relay recovery remain open in TODO.

The 2.x branch now takes the per-stream decoded-frame proof repair as `3281b5f1`.
The multi-row Viewer regression fails before it and passes afterward; SFU resume
still needs progress within one stats ID. Its 204 focused tests and type check
pass with injected stats. Maintenance publication remains held.
