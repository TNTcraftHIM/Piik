# Project Instructions

System and developer instructions take precedence. Within those bounds, the
user's latest explicit decision governs the task. An explicit change to a
project invariant or to the [canon](./docs/canon.md) takes effect when the
owner gives it.

1. Project invariants and the canon set the boundaries below.
2. Principles guide choices within those boundaries.
3. Domain standards and [CONTRIBUTING](./CONTRIBUTING.md) own their requirements.
4. Skills describe how to carry out authorized work.

Research, examples, audit findings and other agents' proposals provide
evidence. The task determines the authority to act.

## Invariants

- **Secrets and user data stay out of the repository.** Never commit
  credentials, TLS private keys, raw access tokens or real user data. Commit
  placeholders and document local injection. A leaked secret cannot be recalled.
- **Private media paths stay private.** Do not log, persist or upload private
  media-path identifiers beyond their accepted owner.
- **A task carries only its own authority.** Review, research,
  implementation, deployment and cleanup each permit what that kind of task
  needs. A skill, an example or an audit cannot widen it. Complete the affected
  flow and report unrelated findings separately.
- **Publication is the owner's.** Follow the applicable merge and release
  authorization in [CONTRIBUTING](./CONTRIBUTING.md).
- **Shared history is not rewritten.** No force-push and no rewrite of pushed
  history without the owner's approval, and no commit to a branch another
  agent owns.
- **Published promises hold.** Follow the [compatibility contract](./docs/standards/versioning.md#public-compatibility-promise)
  of each public major. Private experiments do not establish public contracts.
- **Durable state is not rolled back silently.** No automatic downgrade or
  database rollback: restoring old data after newer grants and revocations can
  revive revoked credentials. Define [recovery](./docs/deployment.md#recovery)
  before touching persistent or irreversible state.

## Product

Piik is a free, self-hosted place for friends to talk and share their screens,
P2P first. Read the [canon](./docs/canon.md) before design work.
Read [How It Is Built](./docs/canon.md#how-it-is-built) before the first edit, plan or review finding of a task.
[ADR-0016](./docs/adr/0016-shared-rust-core.md) records the shared architecture.
[Status](./docs/status.md#30) indexes its models and implementation.
For 2.x, use its [standards](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/README.md)
and [status](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/status.md).

One working default follows from the canon: media adaptation belongs to
Browser WebRTC, the Native RTC SDK and accepted encoder policies, and a media
mechanism of our own takes an accepted decision backed by primary evidence.

## Principles

- **One owner.** Every fact has one writer, and every lifetime has one owner
  that retires it. A meaning repeated across code, interface, copy,
  configuration and lifecycle follows one
  [contextual contract](./docs/standards/engineering.md#contextual-consistency).
- **Fail at the owner.** Report an operation's failure to its waiting owner
  and reuse existing recovery where it gives the required outcome. Apply the
  [failure boundary](./docs/standards/engineering.md#failure-boundaries)
  when proposing additional recovery.
- **Reuse before adding.** Find the existing owner, helper or mature approach
  first, then choose the simplest coherent design that meets the need.
  Simplicity does not remove requested function, visual quality or safety.
- **Nothing is protected by its age or its author.** When a defect, a repeated
  repair or an awkward boundary traces to the shape of a design, question it,
  propose the one that would be chosen today, and supersede the record that
  accepted it. Path dependence and sunk cost are not reasons.
- **Evidence first.** Use primary sources for non-trivial design and bugs, and
  verify in proportion to the change through the
  [standard entry points](./CONTRIBUTING.md#verification-entrypoints).
- **One place per rule.** Each durable fact has one owner in the
  [documentation map](./docs/standards/documentation.md#owners).
  [TODO](./docs/todo.md) is the only work ledger, and Git and pull requests own
  completed history.

## Where Rules Live

| Topic | Owner |
| --- | --- |
| Module boundaries, lifecycle, failure handling, review | [Engineering](./docs/standards/engineering.md) |
| Interface, colour, motion and the shared cast | [Visual language](./docs/standards/visual-language.md) |
| User-facing text and translations | [Product copy](./docs/standards/copy.md) and [Naming](./docs/standards/naming.md) |
| Build identity, wire, storage and compatibility | [Versioning](./docs/standards/versioning.md) |
| Branches, checks, pull requests, releases and review | [CONTRIBUTING](./CONTRIBUTING.md) |
| Everything else | [Documentation owners](./docs/standards/documentation.md#owners) |

The repository is the durable source across sessions. Start substantial work
from [status](./docs/status.md) and [TODO](./docs/todo.md), then read only the
standard, ADR or research document the task needs.

## Skills

Read an applicable skill completely before using it, and reuse that
understanding until the task or the instructions change. Use the repository's
version when a global skill has the same name: a name alone does not establish
which instructions were loaded.

| When | Skill and responsibility |
| --- | --- |
| Coding, code review, or implementation design | [Ponytail](./.agents/skills/ponytail/SKILL.md): smallest coherent implementation and reuse |
| Implementation, debugging, or review | [Stop That Shit](./.agents/skills/stop-that-shit/SKILL.md): proportionate investigation, verification and complete delivery |
| Cross-surface consistency, recurring sibling-path defects, or standardization audits | [Context consistency](./.agents/skills/context-consistency/SKILL.md): trace shared meanings and ownership; ordinary changes check only their affected family |
| Writing or reviewing requirement levels in specifications, API contracts or project rules | [RFC 2119](./.agents/skills/rfc2119/SKILL.md): precise obligations, recommendations and options; preserve the rule owner's intent |
| Material UI visual design, redesign or polish | [Unslop](./.agents/skills/unslop/SKILL.md): product-specific hierarchy, semantic grouping, shared visual consistency and rendered review |
| Browser APIs, accessibility, responsive interaction or Web performance | [Modern Web Guidance](./.agents/skills/modern-web-guidance/SKILL.md): current platform patterns, supported-browser behavior and focused verification; complements Unslop |
