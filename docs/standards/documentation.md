# Documentation Ownership

The repository is the durable source across sessions, devices and agents.
Chat, agent summaries and an old branch do not replace current code, contracts
and evidence. Find a topic in the table below, then update its owner. The
[documentation map](../README.md) is the developer and maintainer entry, and
the [reader index](../guide/README.md) serves usage and support.

## Owners

| Topic | Owner | Keep here |
| --- | --- | --- |
| Settled core design | [Canon](../canon.md) | Founding design principles |
| Order of authority, invariants and when a skill applies | [AGENTS.md](../../AGENTS.md) | Short mandatory boundaries and links; no procedure manual |
| Reusable agent methods | `.agents/skills/*/SKILL.md` | Task triggers and methods under project constraints; link to domain rules and delivery rather than repeat them |
| Branches, review, validation, PRs, releases and cleanup | [CONTRIBUTING.md](../../CONTRIBUTING.md) | Executable workflow |
| Module boundaries, interface discipline and ablation | [Engineering](./engineering.md) | Module, contract, lifecycle and source navigation; shared coding and test rules |
| Names, terminology and interface languages | [Naming and terminology](./naming.md) | Product and tool names, role labels and [UI language selection](./naming.md#interface-languages) |
| Product copy | [Product copy](./copy.md) | Tone, wording, translation checks and examples for controls, guides and public pages |
| Translation contributions | [Translation guide](../guide/translating.md) and its Chinese counterpart | Catalog editing, new-language registration and translation review |
| Action grouping, surfaces, accessible layout, illustration, palette and motion | [Visual language](./visual-language.md) | Shared Browser/App design grammar |
| Website, README, public LLM index and introduction-film composition | [Public introduction](./public-introduction.md) · [LLM index](../../site/llms.txt) | Website and README structure, public guide links |
| Status projection | [Media status](./media-status.md) | Which facts each display surface may express |
| What people and devices send or store when using Piik | [Privacy](../guide/privacy.md) and [隐私说明](../guide/privacy.zh-CN.md) | Reader summary. Diagnostic export rules remain in [Diagnostics](./diagnostics.md). |
| Diagnostic coverage and export | [Diagnostics](./diagnostics.md) | Technical evidence, module ownership, collection outcomes and optional network detail |
| 3.0 media | [Media quality](./media-quality.md) | Browser and App capture, encoders, adaptation and audio |
| 3.0 remote input | [Remote control](./remote-control.md) | Grants, targets and release; usage stays in the reader guide |
| Release identity and compatibility | [Versioning](./versioning.md) | Version roles, protected interfaces, publication, release notes and public-readiness boundary |
| Published 2.x behavior | [2.x standards](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/README.md) | Linked at the published 2.x revision |
| 3.0 architecture | [ADR-0016](../adr/0016-shared-rust-core.md) | Shared core, runtime adapters and version scope |
| Current 3.0 domain models | [Channel/network model](../research/channel-network-design.md), [room-data model](../research/channel-storage-and-identity.md) | Detailed authority, runtime, routing and persistence boundaries |
| 3.0 forwarding design | [Channel, room and activity forwarding](../research/channel-forwarding-plan.md) | Target forwarding model and candidate delivery details |
| 3.0 hosting design | [Server hosting design](../research/server-hosting-plan.md) | Target channel modes, authority and moderation |
| Protocol design review across majors | [3.x protocol constraints](../research/v3-protocol-lessons.md) | Observed compatibility costs and open questions for 4.x |
| Architecture decisions | `docs/adr/` | Decision status, rationale and consequences; explicitly supersede changed clauses |
| Measurements and external evidence | `docs/research/` | Date, sources, observations, inference and license scope; the source revision, environment and limits of measured evidence |
| Deployment and configuration | `docs/deployment.md`, [Server and App runtime](../../crates/server/README.md#run), `docs/operations/` | Runnable operator reference; no per-release diary |
| Main protection and automatic publishing | [GitHub operations](../operations/github.md) | Repository settings and the procedures for the publication hold, container registry, update signing and download mirror |
| Documentation website | [Website runbook](../operations/website.md#documentation-build) | Generation and publication; the site renders selected repository Markdown without owning another copy |
| Using the product | Root README, [reader guides](../guide/README.md) | First-use guides stop at a working room; detailed controls belong to task guides, symptoms and report collection to troubleshooting, and connection procedures to the network guide |
| Where things stand and the compact product map | `docs/status.md` | Current boundaries, stable summaries and pointers; exact artifact identity stays in release metadata |
| Remaining work and decisions | `docs/todo.md` | One task ledger, with executable work separated from parked ideas |
| Evidence boundaries | `docs/verification-status.md` | Compact limits that affect product claims; no duplicate retest ledger |
| Completed history | Git commits and PRs | Changes and outcomes; do not reproduce them in status or TODO |

A recorded target is not a claim of completed verification.

Source schemas and existing conformance fixtures own exact interface fields;
package comments own local lock/resource invariants. The engineering reference
links to them instead of copying every field. Guides link technical details to
the relevant owner, and introductions link to procedures rather than duplicate
them. English/Chinese entry guides are intentional translations and must change
together; technical references keep one version.

For public help, name the person taking the action and the control they will
see. For a value such as an address, say where to find it and where to use it.
Name links for the task or destination. [W3C link purpose](https://www.w3.org/WAI/WCAG22/Understanding/link-purpose-in-context.html)

For troubleshooting guides, lead with the on-screen symptom, who acts, one
low-cost reversible step and the visible cue that confirms it worked before
branching ([KCS 6.1](https://library.serviceinnovation.org/KCS/KCS_v6/KCS_v6_Practices_Guide/030/040/020/020),
[Google SRE](https://sre.google/sre-book/effective-troubleshooting/)). Ask a
clarifying question only when its answer changes the next step, and never
repeat facts already visible in screenshots or error text
([Rao & Daumé III, ACL 2018](https://aclanthology.org/P18-1255/)). Use
`<details>` to keep administrator/reverse-proxy checks and deeper explanations
behind quick user recovery
([progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/)).
Keep [llms.txt](../../site/llms.txt) as a concise condition-to-anchor routing
index without duplicating procedures
([llms.txt](https://llmstxt.org/)).

## Updating A Rule

1. Locate the rule's owner. Distinguish accepted choices from observations and
   proposals. The standard states the current rule with necessary references;
   Git owns change history.
2. Update the existing owner first. Add a new owner only for a distinct topic
   with real consumers; give it an entry in the table above. Delete replaced
   normative text elsewhere and link to the owner.
3. Record an unresolved decision in [TODO](../todo.md) as a hold on the work
   that depends on it; it is not written down as settled. Remove work from
   TODO when its outcome is verified.

Keep raw logs, tool transcripts, temporary paths and completed checklists out
of durable product documentation. Remove a repaired incident narrative from a
guide instead of appending it to the reader's path; retain checks for current
platform and network limitations.

## Consolidation And Ablation

Keep one owner per fact, with short summaries where navigation needs them.
Consolidation is not concatenating documents into one giant manual. Remove
stale procedures and duplicated prescriptions; preserve still-consumed behavior,
failure boundaries, reasoning and reproducible evidence. An ADR can retain a
historical decision when its superseded status is clear.

Document cost is part of [engineering ablation](./engineering.md#ablation-and-review).
Do not delete a product promise solely to shrink a file. Archive completed work
in Git, keep candidate ideas out of active instructions, and never promote an
agent suggestion to accepted policy simply by writing it in a checklist.

The top-level context stays a map. Directory-specific instructions belong near
the code only when that module exists and the rule is needed every time.
The [context-governance research](../research/agent-context-governance.md) owns
the external rationale; the existing hygiene scripts own executable limits.
Their gardening warnings invite review, not arbitrary compression; hard failures
for broken links, required owners and instruction-loading limits remain binding.

## Agent Instructions And Skills

Domain standards define accepted behavior; skills explain how to do a recurring
kind of work. Give each skill one recognizable purpose and a short description
stating when it applies. Keep useful, non-obvious decisions in its body. Link to
existing owners for details; add supporting files only when a real workflow
needs them. Do not create nested instruction files merely to split a short
document, copy the same rules into multiple tool formats, or require every
installed skill on every turn. A tool-specific entry file can import the shared
instructions. Add no permanent prompt test suite or hooks without a
demonstrated recurring need.
