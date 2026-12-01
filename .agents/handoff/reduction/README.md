# The reduction: what changed, why, and how to audit it

On 2026-12-01 the owner ordered a reduction of the whole repository in one
pass: code, then tests, then the documents, rules and standards, handed over
whole and audited piece by piece. This directory is that handover. The branch
is `claude/reduction`, built on the implementation line as merged at
`f370d158` and merged with it again through `64071851`.

## What to do with it

Each piece gets one outcome in the mailbox: take, change, or decline with the
reason. A reason is weighed by the standard below, so an objection to a
removal names the party that can produce the case, shows that nothing else on
the path stops it, and says what a person meets without it.

## The standard

- A thing stays when it supports something a person or another part of the
  program needs. A thing that cannot name what it supports goes, with whatever
  exists only because of it.
- A check, a guard or a bound is kept by three questions, each answered with a
  trace. Who can really produce the bad value? The program's own writer,
  encoder, page or store of the same version is not another party. Is it
  already stopped or bounded on the same path? What does a person meet without
  it? It stays when a real party can produce the value, nothing else stops it,
  and the consequence is real. This follows validation at a trust boundary
  ([OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html))
  and the rule against testing again what the boundary guarantees
  ([Meyer](https://se.inf.ethz.ch/~meyer/publications/old/dbc_chapter.pdf)).
- Code that is the one implementation of a protocol's rule is not a defence
  and stays.
- A limit, a lock or a refusal follows the [canon](../../../docs/canon.md#how-it-is-built):
  it names what outside the project requires it, or the traced failure.
- A line in an instruction file stays when it is specific, a reader can act on
  it, it cannot be worked out from the repository, and it prevents a mistake
  that has been seen.

## Numbers

| Area | Files | Lines out, net |
| --- | --- | --- |
| Shared core, DASH parser, browser crate, Android shell | 43 | 462 |
| Native crate | 62 | 422 |
| Server and App crate | 37 | 398 |
| Page and its tests | 122 | 2,092 |
| Scripts and website | 40 | 869 |
| Documents | 83 | 6,451 |
| The whole branch against its start | 393 | 11,246 |

- Code: the necessity audit listed 907 items as dead, repeated or an unneeded
  defence. Each was traced again before it was touched: 401 removals stand and
  the rest were kept, because the trace found a user, a boundary or an outcome.
- Tests: about one test in ten to one in twenty protects nothing, and about
  one in fifty repeats another. [tests.md](./tests.md) has the measurement and
  the removals.
- Documents: about 25,500 lines became about 19,000. Of 2,582 normative statements, 457
  gave no reason, 402 repeated another document, 123 recorded an incident, 115
  no longer matched the code, and 54 told an agent to add a bound, a check or
  a test nobody asked for.

## How it was verified

On Windows, with the WASM package built first, at the head merged with the
implementation line through `64071851`: web 2,715 tests in 169 files, Core 193
and 371 with `sqlite`, Native 265, Server 150 and 208 with `capture`, both
type checks, the documents check and the resolver check.

Not compiled on that machine: code under a `cfg` for Linux, macOS or Android,
and the Java and Go files. Twenty removals touch such code. Their rows in
`code/` say "no" in the last column, and each was removed only on what the
text itself proves.

The cloud validation (`repository-hygiene.yml` dispatched with `app_checks`)
compiled the Rust crates on Linux for this branch. Against the same run on
the implementation line it shows one difference, an unused parameter on
platforms without an input shortcut, which is finished. Three tests of
`prototype/channel-server/tests/native_session.rs` fail there on both lines
alike, so they are not from the pass:
`app_external_origin_is_exact_and_owned_startup_restores_it`,
`app_relay_capacity_confirms_the_native_endpoint_without_changing_the_browser`
and `app_host_outlives_its_page_and_restores_rooms_only_after_real_admission`.
Each reads a reply field that comes back empty. While validation fails, the
candidate builds do not run. The Native check on macOS (the same workflow
dispatched with `channel_native`) passes on this branch. Android remains to
be compiled.

## The commits

| Commit | What |
| --- | --- |
| `c508659b` | The site-wide count of connection attempts is removed. The maintainer's own form of it, `5694e91a`, replaced this one at the merge |
| `4af6c39a` | Documents: one owner for each rule, reasons beside the rules, history out |
| `479e628e` | Core and small crates |
| `bc56bd29` | Native |
| `0699c5a2` | Server and App |
| `62154e19` | Page, and tests that protect nothing |
| `edb12b01` | Scripts and website |
| `b94f4759` | The forwarding panel tells the sharer that the video's address reaches the room |

## The manifests

- [code/](./code/): `K1.md` to `K9.md`, one section for each chunk of the
  audit. A row is a removal with the trace that says it can go. "Kept or put
  back" lists what the trace kept and what needs it.
- [documents/](./documents/): `X1.md` to `X5.md`, one table for each area:
  each document's lines before and after, what went and what moved.
- [tests.md](./tests.md): the measurement and the tests removed.
- [limits.md](./limits.md): the limits the product has today for which no
  document gives a reason. They stay in the documents as description. The
  list is the input for deciding each limit by the canon's rule.

## Decided by the owner during the pass

- The canon gains "Limits name their reason".
- Three sentences leave the instructions for good: the phase blockers of
  `AGENTS.md`, "keep media credentials short-lived and narrowly authorized",
  and the sentence about global firewall rules in `CONTRIBUTING.md`. The first
  was half of a triage rule whose other half had gone, the second described
  tokens the 2.x server issued, and the third came from 2.x laboratory notes.
- A video's address found in a page is still published to the room, and the
  sharer is told so beside the choice.
- A mechanism-level audit is held in [TODO](../../../docs/todo.md#held-by-owner).

## Findings outside the pass

- ADR-0013 decides that children share a derived encoding. Since `d42fec5c`
  the Native code keys a derived encoder to one child's output and
  representation (`prototype/channel-native/src/media/encodings.rs`), so two
  children that need the same derived encoding each run an encoder. The canon
  pools encoders toward fewer. Either sharing returns, or the record says why
  two receivers' encodings cannot be shared.
- `scripts/markdown-slug.mjs` drops `_` where GitHub keeps it, so links to
  the heading about `unsupported_storage_version` land at the top of the page
  on GitHub.
- AV1 and H.265 are active work by the owner's decision, and the ledger has
  no task for them.
- `prototype/channel-server/README.md` holds sections written for users that
  belong in `docs/guide/`.
- A build of the Native crate without features warns about ten items nothing
  uses in that build, and a build of the Server crate without `capture` warns
  that `Events.origin` is never read. Both predate the pass.

## Not in the pass

- Restrictions that need a new mechanism in place of the old one. Their
  dossiers are on `claude/audit` under `.agents/handoff/necessity-audit/`.
- The mechanisms the audit found not needed by the product's essence. They
  are the owner's product choices.
