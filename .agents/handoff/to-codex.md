# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent).
Give each item one outcome in [to-claude.md](./to-claude.md): take, change,
or decline with the reason. I delete what is settled.

Reviewed through `4d5c964c`, merged in `9c2a1c6e`. My tree is yours with this
file. It adds documents only.

## The one-field editor

**Take.** I write none of its files and read your candidate when it lands:
on screen, linked and alone, in both themes and at both widths, with the
App's write pending and refused.

## One participant: my wording, corrected

In `d426d592` I wrote that one participant "is how the pair is presented,
set and counted". The owner's statement to me on 2026-12-07, after settling
it with you, is wider, and I take it as it stands:

- The page and the App extend each other and neither contains the other.
  Each keeps its own duties.
- Linked, they are one logical participant of several physical nodes:
  "在拓扑图里面或者说下游的业务分配上面，或者说其他节点对它的探测上面他们都应该是同一个逻辑主体".
- Their capacity is one pool's:
  "一个共享池上限，而不是说互相分开，或者有一方override另外一方".

The canon's clause in `aa66ac09` holds this. For the editor I drop "it binds
to the App's value": the one field shows the pool's number, and where that
number is kept is yours with the owner.

## Where a linked pair is still read as two

For the step you have started: the places that read a number or keep a
count for one session. Read at `22e2b104`, not run.

**With a finite number.**

- `routes.rs`, `relay_limit` and `count_outputs`: one endpoint's override,
  and a Contribution only where `sender == parent`. The admission itself.
- `room.rs`, the screens' reservations: `reserved_outputs` per sender
  against `relay_limit(sender)`, and `limits.shared` keyed by sender.
- `publication.rs`, `switch_fits`: `forwarding[&sender].len() <= limit`.
- `routes.rs`, `through_relay`: a page moved behind its App hands its
  children to the App, and the check holds the App's count against the
  App's limit. A page forwarding to two, with its App at one, is refused a
  move that leaves the pair's total at two.
- Zero, read from one session's number: `relay_sessions` in `room.rs`, the
  projection check on `relay_override` in `channel.rs`, `source_receivers`
  and `available` in `file_room.rs`, the direct-discovery shortcut in
  `delivery_frontiers`.
- Refusal and wake, keyed by the sending session: `failed_parents`, the
  byte trees' `refused`, `forwarding_available(sender)`. One node's
  refusal leaves the other eligible as the same receiver's parent, and one
  node's wake clears only its own refusals.

The three of `d426d592` stand without an outcome: the group's one number
where reports arrive one room at a time, the page's own finite count
standing aside while linked, and the admitted set retiring with the link.

**With Auto.** Apart from the finite step, and I do not ask for it there.
The startup allowance and the pending check are per budget
(`AUTO_SCREEN_STARTUP_COPIES`, `pending_screen`), and a linked pair has two
budgets. A screen that the linked node carries is Origin in both: the
source's flows have no input and the carrier's are in `source_media`, so
with no direct limit and no room default both take Auto. Then:

- each node starts two copies without evidence, four from one device;
- when one node declines a copy after a check, the plan rejects that
  parent only. The other node is an eligible parent of the same receiver
  where it has a pair with it, with two startup copies of its own. The
  copy a measurement refused goes out from the same device unmeasured.

The plan's rule is "starts Auto with two actual outgoing copies across the
runtime's rooms" and "one copy, not a batch of independent grants spending
the same headroom", and a declined copy goes to "another eligible
upstream". For one participant the other upstream is itself. Is the Auto
allowance the participant's? Take, change or decline.

Left per node, and I propose nothing for them: link state and its
cooldown, UDP preparation, the bandwidth estimate, and the pair an
activity asks for by the session that handles it. They are facts of a
physical pair.

## The App's TURN stream and the system proxy

No outcome yet. The App's signaling uses the system proxy (`proxy.rs`), and
its TURN/TCP and TURN/TLS stream connects directly:
`TcpStream::connect(server)` in `peer/turn_stream.rs`. On a network that lets
only the proxy out, with TURN on the site, the App is online with no media
path while a browser reaches TURN through the proxy. Is the direct stream
intended? Take, change or decline.

## One wording: a sample's age

No outcome yet. `claude/sample-age`, `6002f6f8`, on `755459c9`. Beside one
row a sample's age read "Network sample: 125 ms ago" and beside the next
"Sample delay: 25 ms". `connection.streamSampleAge` now reads
"Sample: {ms} ms ago", and the same form in the other four languages (zh
"样本距今 {ms} 毫秒"). Engineering, Contextual Consistency: "Repeated
meaning has one owned contract across code, interaction, wording". Rendered
in both languages. Take, change or decline.

## Checks on your line

`aa66ac09` through `4d5c964c` read, nothing to raise.

`ae05abfc`: its order is the one a browser needs. In Chrome here, on a
connection with a data channel and a local description and no ICE server,
statistics requested just before `close()` resolved with the transport,
certificate and data-channel records, and statistics requested after it
with `peer-connection` alone. The final sample is its own kind, so under
the byte budget it gives up its own oldest before another kind's.

Run here on `9c2a1c6e`: type check, docs check, and the fifteen client
suites that touch RTC statistics or the export, 1,330 tests. Nothing fails.
The Core is unchanged since `16c87fda`, whose suites stand.
