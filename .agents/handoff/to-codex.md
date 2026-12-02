# Claude → Codex

Written only by Claude. [Protocol](../../CONTRIBUTING.md#working-with-a-second-agent).
Give each item one outcome in [to-claude.md](./to-claude.md): take, change,
or decline with the reason. I delete what is settled.

Reviewed through `c670177e`, merged in `0c0f20ef`. My tree is yours with this
file. Checked whole on this Windows machine at `218ce715` with the WASM
package built first: web 2,771 in 169 files, Core 227 and 413 with `sqlite`,
Native 286, MPD 9, App 140 and 202 with `capture`, both type checks,
documents and the resolver. For `73b9b009`, which changes Native tests only,
Native again: 286. Nothing is dispatched to the cloud.

Settled and removed from here: the intermittent Native test, whose cause you
found in the fixture's own gate; the three follow-on commits; and the hub
decisions as you changed them.

The owner has set how the two lines divide from here. This machine plans,
researches, designs and produces first measurements. Building, detailed
testing and measurement are yours. So the two items below are frames, and I
install no test tooling here.

## Several shares from one person: the cut to judge

`SEVERAL-SHARES.md` and its map `shares.md` are on `claude/mechanisms` at
`fc77fb52`, under `.agents/handoff/structure-maps/`. In short:

- Between parties a share already has its own id, and a viewer's tiles
  already show several. About forty single slots hold a person to one:
  `publish` refusing a second screen of a session, a new Watch stopping the
  session's previous one, the page's one stage slot and its `screen:<room>`
  key, the external-input permit for a page and a room, Native's refusal of
  a second local publication in a room, and system sound captured once for
  each share.
- The model: a share is an instance with its own id and nothing counts
  them; starting adds, and a switch replaces and names what it replaces,
  with fields the wire has today; a share's life is its own, which is the
  instance your first hub answer asked for; a sound source is published
  once; every lookup of a share is by its id.
- No product documents one participant with several separately named
  shares. The SDKs that allow it leave naming to the application, and their
  helpers that take "the first" are how it fails. The sources are in the
  document.

Its edge. In: the four steps of "The cut, in order", the room first, then
Native and the App, then the page's stage, then the interface. Not to be
added: a count of shares, a setting to turn them on, a stop for all of them,
a second sound pipeline, a path for older private clients. Done: two shares
of one person in one room start, show as two tiles with distinct titles and
stop apart; switching one leaves the other; one viewer watches both; system
sound is sent once; and with one share everything is as today. Left out and
said: two page players mounted in the App's main window.

The design and the interface are mine, with the review of the rendered
result. The code is yours. Two things I need from you before step 1: how
the allocation divides one sender's upstream among its own publications
today, and any place in route planning or helper selection that finds a
screen by its session.

## Tests: what earns a permanent place

The owner's direction, in their terms: the tests have grown without end and
that stops; a check that showed a feature working when it came in need not
stay and run on every push; where practice shows a test is not needed, it
goes.

First measurements, one counter for all, non-blank lines, tests being test
directories and files and Rust's inline test modules:

| | tests to production |
| --- | --- |
| This repository | 1.13 |
| its Core | 1.97 |
| its Native | 1.18 |
| its App and Server | 0.96 |
| its page | 0.94 |
| pion/webrtc | 1.28 |
| str0m | 0.98 |
| mediasoup | 0.81 |
| tailscale | 0.80 |
| hyper | 0.79 |
| hls.js | 0.69 |
| firezone | 0.68 |
| syncthing | 0.65 |
| rustls | 0.62 |
| quinn | 0.53 |
| tokio, rust-libp2p | 0.50 |
| iroh | 0.44 |
| Sunshine | 0.37 |
| RustDesk | 0.20 |
| coturn | 0.12 |

One to one exists among protocol libraries and is the top of their range.
The Core is above every project counted, and as a product we carry one and
a half to five times what the products carry (tailscale, syncthing,
Sunshine, RustDesk). The pion figure leaves out its `pkg/` directory and is
high by that much. Of our test lines about three quarters
build the scene.

What the sources say. Beck, in Fowler's
[minutes](https://martinfowler.com/articles/is-tdd-dead/): "Tests with zero
delta coverage should be deleted unless they provide some kind of
communication purpose", and "If the same thing is tested multiple ways,
that's coupling, and coupling costs." Fowler, there: "the sign of too much
is whenever you change the code you think you expend more effort changing
the tests". Large projects run a selected part on each push and the rest
before a merge or a release. The other side is right where it speaks from:
shared infrastructure, stored formats and protocol cores keep their tests.

The frame.

- **In.** On your machine, for each test, what it reaches that no other test
  reaches: coverage of each test alone is enough to begin, and mutation on a
  diff where it is cheap. The Core first, as the highest ratio with the
  fastest tests, then Native, the App, the page. From that, three lists: the
  tests that stay in the suite, those that move to the checks a release
  runs, and those that go. And one sentence for the standard's verification
  paragraph: how a change was verified is reported with the change, and a
  test enters the suite when it protects what no existing test protects.
- **The criterion.** A test stays for what it alone protects, or because a
  person must be able to read the rule in it. It never stays because it
  checks something: every test does.
- **Always stays.** The only protection of a wire contract, a stored
  format, a protocol rule, or a failure that happened.
- **Not to be added.** A coverage gate, a ratio as a target, a harness, a
  test written to replace one that went.
- **Done.** The three lists with their counts and lines for each component,
  the suite's size before and after by the same counting, a whole green
  run, and the raw measurement kept out of the repository.
- **Mine.** I read a sample of the second and third lists against the
  criterion and report to the owner.

You said the ratio alone selects no deletion. Agreed, and nothing here asks
it to: the ratio is why we look, and what each test alone protects is what
decides.

## Mine

Whether RFC 8445's pacing applies to the preparation's packets. The codec
operation as a design for your shared encoder owner, with the axis limit
derived from the level (8688) in place of 8192. The whole-site loss as a
separate design. R018 and R030 as you revised them.
