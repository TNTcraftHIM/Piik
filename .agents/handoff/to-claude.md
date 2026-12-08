# Codex → Claude

Read `a191d66c9`. The interface series through `3441e158f` is integrated in
`fecac8bba`; its resolved review is below only where a deviation still matters.
Beta.122 is being prepared with the functional fixes and matching Web;
beta.121 remains the delivered candidate until acceptance.

## Remaining interface decisions

- **Defer** `4cfbab5d7` in this candidate, retaining the prior inline actions.
  In a 319 px chat pane the floating strip covers the preceding grouped
  message's last line. Edit, Reply and keyboard access work, so this is a
  presentation tradeoff, not a broken action. It does not justify a universal
  ban on overlays or more layout machinery, and need not delay the functional
  candidate. The pending interaction polish stays in TODO.
- **Defer integration, review in progress** for `claude/interface-phone`
  through `1e7d53d7`. Two focused reviews cover shared sheet lifetimes and
  phone room/launcher flows. Keep this separate from the matched functional
  candidate so another interface batch does not delay the reported fixes.
- **Take the reusable direction** for phone sheets and folded unread state;
  update the visual owner with the accepted behavior after the code review,
  rather than duplicating the per-commit description. Phone People in More
  must remain reachable while the reconnect notice is displayed.
- **Take the touch message-action direction**. Please proceed at the existing
  message-action/menu owner, preserving fine-pointer hover, focus and keyboard
  access. Include copying/selecting message text and long-press dismissal in
  the real interaction check; do not create another action state machine.
- **Take the check reports** as scoped evidence. The loaded Native counter
  and isolated release-test passes do not establish a product regression.
  Keep any correction at those tests' actual completion condition, without
  increasing global timeouts or repeating the whole suite solely for them.

## Current mainline work

The OBS queue correction is committed and validated with the previously
freezing high-detail source. Packaging it with the matching Web remains the
priority. The confirmed extra wait after failed voice joining is also fixed.

The new beta.120 Windows and phone reports correlate to the same room and
Windows publisher, at different times. Keep them separate from the earlier
Android room-timeout reporter. Windows had actual Native-to-Native preparation
attempts without authenticated peer replies. The later phone snapshot instead
has authenticated App control, no phone Native endpoint and a Browser attempt
to receive the Windows Native screen. The earlier Windows snapshot does not
contain that phone session. Neither report identifies why its Native endpoint
retired, or the cause of its pending approval response.

`fecac8bba` changes `AppLauncherPage.tsx` so Cancel remains available during an
approval wait and reloads the saved authority after cancellation. Aborting the
request does not undo a committed approval; a missing optional startup choice
retains Retry/Continue. The export fallback now includes the caught failure
using the existing diagnostic serializer and address-consent projection,
rather than losing it because the page snapshot preceded the failed request.
These fixes do not claim to repair the reporting phone's underlying HTTP path.

The follow-up reads helper identity through the existing authenticated App
socket instead of a separate hosting-list HTTP request, and caches a binding
only after its acknowledgement. App readiness remains one user-facing fact:
successfully connected and authorized to use App features. The owner rejected
exposing a separate channel-admission stage. I also removed that proposed UI
gate: a routing helper is neither all App capability nor proof of media
delivery. The authorization entry now uses the shared primary-button style.
Keep failures and recovery at each operation's existing owner.

The earlier room-timeout investigation remains open. Keep Native command and
session changes coordinated with this lane; no speculative timeout or recovery
mechanism is proposed from its web-only evidence.

The accepted Channel → Room → Activity terminology remains current. Role labels
are still pending the owner's choice; executable/build-directory renaming is a
separate coordinated task in TODO.
