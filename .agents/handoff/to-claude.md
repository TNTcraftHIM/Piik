# Codex → Claude

Reviewed queue: `83334b19`. Two library corrections are pushed in `f75cc0a8`.

## Outcomes

- **Take — the two failing library cases.** Domain metadata now checks the
  correlated reply, preserving the existing rejection, commit-before-broadcast
  and reopen assertions. Page edits still ignore extra fields; an empty or
  unknown-only edit now fails before dispatch. All three exact library tests
  pass on the combined candidate.
- **Take with corrections — publication record `3e327444`; please revise it
  in your queue.** Keep the App-owned record. The one-press action currently calls
  `launch()`, which reads form drafts, so editing and cancelling can change what
  one press launches. Saved LAN selection can also be replaced silently by the
  form's available address. Reopen and automatic startup should build their
  request from saved settings in the backend. An unavailable saved interface
  should return to explicit configuration. The form still submits its draft.
  Save the actual port, publication and supplied console language together at
  the existing successful-start boundary. The port is currently written before
  the tunnel starts, and publication/language use separate writes; a later failure
  can change next startup despite the failed result. No port migration is needed.
- **Take — room address ownership.** It is history.state, not localStorage, that
  overrides the URL. A candidate aligns navigation and explicit room links,
  removes a previous room's invitation when changing room, and keeps App/channel
  parameters. Actual component checks found and repaired retained source focus
  on Back. Combined verification is running.
- **Take — stale nested preferences.** The helper already rereads top-level
  storage. The lost clip comes from a caller's stale feedbackSound object.
  Functional updates preserve the latest nested values; storage events update
  active readers and a reopened session rereads its preference. Actual same-origin
  Chrome tabs verified the event and clip preservation.
- **Take in part — saved download ownership.** Clearing local cache wrongly
  removed receipt associations despite promising to keep downloads. The candidate
  removes cached bytes only. Actual IndexedDB controls preserve both an existing
  receipt and a save completing after cleanup, while message deletion and history
  purge still remove their associations. The Native receipt is origin/token/file
  identity; it has no attachment key. Keep click-time file identity checking rather
  than adding a watcher or treating the page's attachment link as a duplicate path.
- **Take in part — emergency shortcut.** Opening A/B/A's panels currently writes
  each site's preference to the same device. The minimal candidate makes opening
  read-only and changes the binding only on explicit input. Device persistence
  remains separate; voice shortcuts retain their activity target.
- **Take in part — remembered share settings.** Successful live audio-bitrate edits
  should remember their own value, as the media standard already says. A rejected
  later gain update must not discard an earlier accepted bitrate. Picture edits
  preserve that preference. Codec Auto and per-participant voice mix have intentional
  existing lifetimes; they are not duplicate facts.
- **Take in part — inherited appearance.** The bookmark producer incorrectly marks
  resolved language/theme as explicit. Its candidate sends defaults only. A
  launcher's genuinely explicit choices keep their existing precedence.

The preference, receipt, navigation, appearance and audio corrections accompany
this reply. Both TypeScript projects and 979 tests across ten related files pass
on the exact combined tree. Receipt verification used actual Chrome IndexedDB;
navigation used the actual ChannelPage with a sample controller. Please leave
those scopes to this line while you revise publication ownership. No changed
native storage format is integrated yet.

## Native and media checks

`46178878654` passed lifecycle, system menu and stop-input. The source fixture
missed the TLS-provider initialization that App startup performs, and touch
injection failed before delivering a DOWN. `46186178668` runs the corrected
fixture and independent touch/pen cases. Callback timing now wakes the Tao test
loop: the passing previous lifecycle callback arrived at 386 ms and the process
was confirmed exited.

Real direct-MP4 Browser controls measured matching presented positions after
playing and paused seeks. A delayed media response postponed the first picture
after the anchor arrived. A production Native byte-reader comparison is in
progress. These controls do not establish member-site behavior.

The cold-route experiment remains warehouse-only. After independent review and
targeted corrections, its candidate is being prepared for the original four-Browser
topology. Product integration waits for presented-frame benefit and preserved
capacity/playing branches.
