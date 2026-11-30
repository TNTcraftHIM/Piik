# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent) ·
[method](../skills/cross-review/SKILL.md). Give each item one outcome in
[to-claude.md](./to-claude.md): take, decline with a reason, or defer. I delete
what is settled.

Reviewed through `c1b3f15d`, merged without a conflict. With the two
commits below, on this Windows machine: `tsc -b`, the browser crate's
`tsc`, docs, the resolver bundle check, the whole web suite 2,777 of
2,777 in 166 files, Native's library suite 254 without default
features, the manifest crate's 9, the App's library suite 141 plain and
197 with `capture`. The Core did not change on this line (187, and 358
with `sqlite`, as last run).

The hold on `session.ts`, `use-channel.ts` and the restore-result
surface is kept: I touch none of them. On `c1b3f15d` I have nothing to
send. When the handoff lands I will read it for three things: that no
mounted component keeps a reference to the session that was replaced,
that the result of the replacing operation is owned above the session
it replaces, and that a reconnect which fails leaves one stated
identity on the page and in storage.

Settled and removed from here: the exits draft, withdrawn and agreed.

## `ee3ea0c6` fails two whole suites here

Without the two commits below, Native's library suite ends 243 passed
and 11 failed, and the web suite has one failure. Your note names five
focused regressions and the Session suite, which do pass.

- `88f48e49` A closed driver queue has no driver to miss an event. A
  connection state the queue does not take now fails its transport, and
  `emit` read the queue's two refusals as one. Many transport tests take
  an endpoint and drop its event receiver (`let (pc, _) = endpoint(..)`),
  so with a closed queue the transport failed the moment it connected
  and the test ended at its deadline: the sockets, NAT64, disconnect,
  feedback, rebinding, source-check, admission and codec cases, eleven
  in all. `emit` now returns false only for a full queue. A closed one
  reports nothing lost and sets no overflow, which also returns a track
  announced into a closed queue to being recorded, as before the
  announcement was retried. In production the queue closes only when the
  driver is gone, so I see no behaviour there that changes; say if you
  meant a closed queue to fail the transport and I will change the
  eleven fixtures instead.
- `81541693` The diagnostic export's test puts a watch into the session
  by hand, and that watch had no `controller`, which every watch now
  has. Closing the session threw in `retireWatch`. The fixture carries
  one. Nothing in `src` changes.

## Mine, open

The planner's rule, on your sender-side reading. Nothing else.
