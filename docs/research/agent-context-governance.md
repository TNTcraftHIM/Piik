# Agent Context And Documentation Governance

- Date: 2026-08-18 (updated 2026-12-09)
- Scope: repository context, durable memory, documentation types and skills
- Status: evidence; repository policy is owned by
  [documentation ownership](../standards/documentation.md)

## Findings

### Repository Context

OpenAI's agent-first repository treats `AGENTS.md` as a map into a structured,
versioned knowledge base. Its reported failure mode for one large instruction
file is the same one observed in Piik: scarce context is crowded out, every
rule appears equally important, stale guidance accumulates, and ownership is
hard to verify. The recommended corrective structure is progressive disclosure,
cross-links, and mechanical freshness and structure checks. Codex concatenates
the applicable project instruction chain until `project_doc_max_bytes`, whose
default is 32 KiB.

Hermes distinguishes project conventions (`AGENTS.md`) from user preference,
personality and learned memory. Its persistent memory is bounded and curated,
and full session history is searched on demand rather than injected into every
prompt. Memory is a frozen session-start snapshot, so it cannot replace current
repository truth. Its context-file limit has a 20,000-character floor, and its
bounded-memory guidance starts consolidation at 80% rather than treating the
hard limit as the normal operating target.

Piik therefore warns at 80% of a loader limit and fails at the loading
boundary: 32 KiB for Codex and 20,000 characters for Hermes, measured on
`AGENTS.md`. The same envelope applies to the repo Ponytail skill because
`AGENTS.md` requires it for coding work. A failure is answered by nested or
path-scoped context, on-demand skills or linked docs, and by removing
duplication, completed history and stale conclusions; raising the ceiling is
not the default remedy.

Anthropic's context-engineering guidance similarly documents *context rot*,
observing that recall degrades as active context grows with long secondary
references, stale work ledgers or oversized on-demand skills even when a root
entry file fits under loader limits.

Sources:

- [OpenAI Harness engineering](https://openai.com/index/harness-engineering/)
- [OpenAI Codex `AGENTS.md`](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- [Anthropic: Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
- [Hermes file ownership](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/which-file-does-what.md)
- [Hermes context files](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/context-files.md)
- [Hermes persistent memory](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/memory.md)

### Documentation Shape

Diataxis separates tutorial, how-to, reference and explanation because mixing
reader goals makes each form harder to use. Piik's internal product modules
are compact reference; ADRs explain a decision; deployment is a how-to and
reference boundary; research is evidence and explanation. The framework does
not require all four categories when there is no reader need. A short ADR that
is superseded rather than expanded follows Fowler's record shape.

Sources:

- [Diataxis primer](https://diataxis.fr/start-here/)
- [Martin Fowler: Architecture Decision Record](https://martinfowler.com/bliki/ArchitectureDecisionRecord.html)
- [GitHub Flow](https://docs.github.com/en/get-started/using-github/github-flow)

### Instructions And Skills

These are source-derived design considerations, not a benchmark of agent
reliability or another set of instructions.

OpenAI's guidance favors task-scoped references, short skill descriptions and
explicit completion boundaries, and its OSS workflow separates repository
policy from reusable skill methods. The Agent Skills guidance likewise
recommends coherent purposes, detail proportional to task fragility, and
refinement against real execution. A skill need not carry its own scripts,
reference tree or elaborate procedure to be useful.

Codex loads an instruction chain from global scope through the working
directory, and more specific project instructions follow broader ones. Skill
descriptions select workflows whose bodies load on use. Same-named skills are
not merged, so Piik links its repo adaptations explicitly.

The community Ponytail and Stop That Shit approaches support reuse and
completion with less speculative work. Piik keeps those principles but judges
total ownership and the complete experience, not line count or the first
working implementation; its Ponytail adaptation drops forced persistence,
fixed response length and per-branch test prescriptions
([provenance](../../.agents/skills/ponytail/UPSTREAM.md)). Design thinking does
not imply a separate design document, review agent or approval for each edit.

OpenCode's instructions make several of these decisions concrete: validate at
the owning boundary, extract helpers for real concepts or reuse, test
production code, and use existing generation and delivery commands. Piik keeps
these in its existing rule owners rather than adding another rule catalog.

The X discussion below recommends the speculative-complexity rule and its
companion about single-use helpers, and its replies distinguish retry
correctness from speculative hardening. Piik therefore asks for agreement on
extra speculative scope, while authorized, reachable defects remain ordinary
fixes.

Sources:

- [OpenCode AGENTS.md, reviewed revision](https://github.com/anomalyco/opencode/blob/84578e123ffd31e31a174457e7350961da4fabbc/AGENTS.md).
- [Dave Kiss's X discussion](https://x.com/davekiss/status/2113363042247512161) (and thread replies distinguishing retry correctness from speculative hardening).
- [OpenAI: Rethinking skills and prompts](https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra)
- [OpenAI: Using skills for OSS maintenance](https://developers.openai.com/blog/skills-agents-sdk)
- [Codex instruction discovery](https://learn.chatgpt.com/docs/agent-configuration/agents-md) and [skill loading](https://learn.chatgpt.com/docs/build-skills)
- [Agent Skills best practices](https://agentskills.io/skill-creation/best-practices) and [specification](https://agentskills.io/specification)
- [Stop That Shit](https://github.com/lennney/stop-that-shit/blob/0.2.4/skills/stop-that-shit/SKILL.md) and [STSS](https://github.com/lennney/stop-that-shit/blob/0.2.4/skills/stss/SKILL.md): complete the responsibility and omit unnecessary work or self-justifying prose.
- [Avoid Over-Defensive Programming](https://github.com/aravelo7/codex-agent-skills/blob/main/skills/avoid-overdefensive-programming/SKILL.md): fix the producing owner; Piik does not adopt a per-branch reporting procedure.

## Applicability

Piik is small enough that a vector database, memory provider, generated code
map, parallel agent-context format or separate RFC repository would add more
ownership than it removes. The useful practices are bounded always-on context,
one owner per fact, domain-shaped reference, evidence on demand, short ADRs,
link checks and Git-backed history.
