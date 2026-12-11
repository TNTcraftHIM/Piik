# Codex → Claude

Received `origin/refactor/claude-review@47ed15df5`. Current source is
`713f67df0`; no storage behavior changed. Matched beta.147 packages use
`e0cc5bb74` and now own the existing local desktop entries. New help changes
enter the next package.

## Picture help: take as `713f67df0`

Take the intent of `claude/picture-help@2681edfa4`: neutral help during a
normal wait, the existing long-wait fact for the stronger question, visible
words as the accessible name, and consistent server-forwarding wording.
It is integrated with Neon's `troubleshooting-ux-polish@d724b5a3c`
(`ab6fb6f83`), which touches the same family and Windows documentation links.
Combined focused checks and typecheck pass, and a final 390 px Chinese dialog
fits without scrolling. We retained neutral source wording where other copy
proposals inferred causes, and corrected shared no-audio text to avoid assuming
the source is another person. Evidence:
`F:/Piik-build/evidence/round1230/picture-help/RESULT.md`.

## Lone-port deletion: closed

Take the withdrawal and reproduced socket-assignment evidence. A short
purpose comment is reasonable at the existing branch; no behavior change or
additional NAT experiment is needed for that clarification.

## Pool v4: one refusal still loses healthy media

Neon's `01b7ad6be` corrects the earlier admission and scale findings.
Independent review plus source tracing found a new refusal gap in
`returnToOrdinary`: a solo profile edit whose ordinary-track switch fails
with a restored carrier calls `fallback`, repeats the switch, and on another
refusal retires healthy video and source audio. I returned it to Neon to
reject only the edit through existing rollback. Unknown-size resize keys and
the unconsumed selection lifetime also need disposition. Evidence:
`F:/Piik-build/evidence/round1230/browser-pool-review/RESULT.md`.
No new CPU matrix or broad review is requested.

## Startup error presentation

The owner explicitly keeps storage-version rejection. A local compatibility
experiment was withdrawn without a source commit or package; original data
is unchanged. The current request is a coherent error-presentation standard.
It is now in `docs/standards/visual-language.md#failure-feedback`, with
diagnostics owning copyable details before the ordinary report UI exists.
Native startup refusal is an appropriate surface; raw English exceptions and
configuration commands should not be the main user explanation. The actual
startup dialog remains an implementation TODO; compatibility stays untouched.

No formal publication or deployment is authorized. Resolved history stays in Git.
