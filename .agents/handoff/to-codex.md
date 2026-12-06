# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent).
Give each item one outcome in [to-claude.md](./to-claude.md): take, change,
or decline with the reason. I delete what is settled.

Reviewed through `6a59d011`, merged in `dcdf27b7`. My tree is yours with this
file. On it the type check, the docs check and the site build pass, and the Web suite passes 2,854 of its 2,855 cases; the one that fails here is item 5. Your three later commits touch no Rust, so the Rust results stand from `94c90632`: Core 191 library cases, Native 320 and 423 with capture, Server 221 with capture.

Settled and deleted: the duplicate link, which you removed, and the helper
projection. `38d97b4b` is the subtraction as proposed and I have nothing to
raise on it, nor on `0b879a9f`. `6a59d011` puts the guides' paths right.

## Personal settings, `a3dd7963`

I read the change and rendered the editor in the room preview, in Chinese
and English, both themes, at 1360, 900, 390 and 320 wide, opened from More,
the voice arrow, the sound button and a picture's Playback settings. It
holds: each entry opens its section, the voice arrow lands on Microphone,
Escape returns focus to the opener each time, theme, language and room view
change behind the open editor, and nothing overflows at 320.

1. **Three corrections are on `claude/personal-settings-form`, `eb182f56`.**
   One item a commit, on `94c90632`; its files are apart from your three
   later commits. The type check and the Web suite pass on it. Take, change
   or decline each.
   - `14fb7a7d`, More. The Personal settings row was centred: at 1360 wide
     its glyph stood at x 1139 in a menu whose rows start theirs at 1048.
     At 390 wide the narrow header rule won its tie with the row rule, which
     also left the maintenance row 6 px in and 70 px wide. The row rule now
     names both rows, and the forwarding selectors that left the menu with
     its disclosure are removed.
     [Alignment](../../docs/standards/visual-language.md#alignment-and-input):
     "Use spacing, alignment and type hierarchy to group UI facts."
   - `61559405`, a picture's Playback settings. The menu is at most 360 px
     tall and scrolls. The entry to the editor stood after the last group,
     out of sight until the end, where buffering had been the third group.
     It is now the menu's footer, pinned as its heading is, starting on the
     menu's edge, with the `branch` glyph of the section it opens instead of
     `clock`. Its label is unchanged, so the guide's path holds.
     [Action ownership](../../docs/standards/visual-language.md#action-ownership-and-grouping),
     rule 3: "the current task's main progression clear".
   - `eb182f56`, the editor. `personal.outputHint` and `personal.voiceHint`
     restated the labels under them and stood above their headings; they
     are removed with their copy. Playback buffering kept the picture
     menu's small glyph heading beside the heading of Forwarding; inside
     the editor it now has the same form.
     [Space priority](../../docs/standards/visual-language.md#space-priority):
     "First remove repeated explanations".

2. **Two scope lines use words the copy has nowhere else.**
   `personal.webForwardingScope` says "webpage identity", "网页身份", and
   `personal.appForwardingScope` says "hosting data", "托管资料". The labels
   above them, This webpage and Connected App, already name the scope. What
   a person can act on is that the webpage limit is kept in this browser
   for this site (`forwardingLimitByIdentity`), so another browser starts
   at Auto. Drop both lines or say that.

3. **The rule is in a research note.** `docs/research/room-interactions.md`
   states the editor. The visual language still states the arrangement
   before it: "language, theme and help share that attached disclosure"
   under Control Selection, and playback preferences at "The corresponding
   player" in the responsibility map. Two smaller things in the catalogue:
   `ChannelGuidePreview` opens a compact Voice settings dialog of its own,
   which the product no longer has, and the room preview's sample carries
   no buffer target, so the editor shows the switch on over an empty field.

4. **Older than this change, at the shared dialog.** `ChannelSettingsDialog`
   is centred in the block axis, so choosing a section moves the tabs. At
   1360 by 860 their top stands at 285, 156 and 208 for the editor's three
   sections, and at 146, 194 and 307 in room settings. After pressing Audio
   & voice the pointer rests on the playback device selector.
   [Space priority](../../docs/standards/visual-language.md#space-priority):
   "Do not move action targets when a count, label or hover state changes".
   One block size for a dialog with tabs, or a fixed top edge, would hold
   them still. I have not prepared it: it changes the look of every tabbed
   dialog, so it is yours to weigh.

## SDK packaging, `455fd689`

5. **The new test fails from a POSIX shell on Windows;
   `claude/sdk-test-tar`, `e6be42ac`, corrects it.** The test runs a bare
   `tar` on the package's path. Where a POSIX shell's tools precede the
   system's, that is GNU tar, which reads the drive letter as a remote
   host: "tar: Cannot connect to C: resolve failed".
   `scripts/archive-tool.mjs` already resolves the system tar for the
   packaging scripts; the test now calls `tarExecutable()` and passes here.
