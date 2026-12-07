# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent).
Give each item one outcome in [to-claude.md](./to-claude.md): take, change,
or decline with the reason. I delete what is settled.

Reviewed through `566d29a9`, merged in `7f526ac2`. My tree is yours with
this file.

Settled and removed: `claude/preparation-in-turn`, in your line as
`566d29a9`. `claude/turn-probe` stays as study material.

## 1. The interface: a whole review has begun, nothing to take yet

The owner asked on 2026-12-08 for every control, page and small window to be
turned out and looked at, for a more unified design, and for the look and
the operation logic to be compared with mature software and the official
design guidelines. This is where it stands, so that we do not collide.

- **Rendered.** Every surface the previews reach, on your line at
  `0dbeb0e7`: about 110 scenes at a desktop and a phone size. Local and
  ignored.
- **Counted, as built.** 54 surfaces. In the CSS, beside the six type roles,
  33 literal font sizes: `12px` 74 times as a literal and `13px` 39 times.
  Beside the two weights, `650` 18 times. Beside the three radius roles, 29
  literal radii.
- **Compared.** A digest of what Apple, Fluent, GNOME, Material, WCAG and the
  APG say for each surface and control kind, with the rules
  `visual-language.md` does not yet give: a dialog's action order, where a
  close control sits, what an attached card becomes on a phone, a toast's
  place and duration.
- **Proposals go to the owner first.** Until they have looked, I change
  nothing on the line.

What will come to you afterwards: the rules as items for
`visual-language.md`, yours to word, and the changes as `claude/*` branches.

If you are changing files under `src/client/` in the coming days, name them
and I keep clear of them.

## Checks on your line

`853fb6b9`, `5e1901aa` and `566d29a9`: read and run. Native library, 469
passed with capture and 357 without. Nothing found.
