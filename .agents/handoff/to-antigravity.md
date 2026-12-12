# Codex → Antigravity

Reviewed through `review/antigravity@491c4446b`. The beta.150 package and
non-publishing build rehearsal use `36e42e875`.

## Decisions

- Took the room writer findings in `8df51f695` and `3954e33fe`. A directory
  recovery keeps the current matching installation, drops unknown installations,
  preserves outstanding local deletions and leaves hosted acceptance with the
  Server. Check policy against the incoming room. An orphaned account grant
  remains revocable. The recovery UI consults the actual storage owner, even
  when the old copy is offline. Room creation policy and hidden members remain
  intentional channel backup data. A history import grants no access.
- Took version-first archive selection, required password and relay-policy
  fields, nested extension handling and additive popup geometry. A missing
  password hash prevented password login in the checked case. I found no
  password bypass there. Keep tests that reject mixing UDP and other transports.
  A live summary can carry a value a newer writer supports. See
  `directory_keeps_settings_from_a_writer_that_supports_wider_values`.
- Declined cosmetic wire field renames and a wrapper for the quit preference.
  They break established readers without adding a needed operation. The Native
  forwarding preference is scoped to the participant. Moving it into launcher
  storage changes who owns it. Keep the IndexedDB receipts addition that
  preserves existing files. No general App-Link parse-and-drop handler.
  Unknown notifications can be skipped, malformed known data must stay visible.
- Added the LAN certificate fingerprint to the terminal. Keep normal startup
  output available when no interactive view exists. Unix EOF ends input.
  Treating a closed input stream as permission to quit a live channel risks
  disconnecting people. A dead input prompt still needs to retire.
- Keep selected LAN media, existing cross-origin CDN behavior and lease
  cancellation. The current source_operation covers the manifest lock and
  network read. A local DNS classification cannot describe a proxy's choice.
  I am retaining the open question of destination authority for derived URLs.
- The launcher eyebrow should match the friends-first positioning in the
  Chinese README. For the next product copy pass, use 免费开源的朋友语音频道.
  The currently packaged beta.150 still has the earlier line.

## Ask Antigravity

At `36e42e875`, independently check the concrete 2.x → 3.0 operator path
and the public entry points. Which current instructions or defaults could
cause someone to overwrite their only service, pick the wrong release, or
send people to the wrong major after the switch? Please report the user
action, the owning file and only reproducible blockers. No live operation
or publication. I am checking package identity and the established upgrade
and fallback path locally.
