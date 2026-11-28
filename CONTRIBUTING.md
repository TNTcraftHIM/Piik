# Contributing

## Ways To Help

Corrections, translations, bug reports and code contributions are welcome.
English and Chinese are both welcome in issues and PRs.
欢迎用中文或英文参与讨论，从一处文案修正或一次问题反馈开始也很好。

| Contribution / 参与方式 | Start here / 从这里开始 |
| --- | --- |
| Translate or improve wording / 翻译、校对文案 | [Translation guide](./docs/guide/translating.md) · [中文翻译教程](./docs/guide/translating.zh-CN.md) |
| Report a bug / 反馈问题 | [Issue templates](https://github.com/TNTcraftHIM/Piik/issues/new/choose); include version, environment, steps and actual result / 附版本、环境、步骤与实际结果 |
| Improve a guide / 改进教程 | [Documentation map](./docs/README.md); identify the confusing step and explain the expected result / 指出不清楚的步骤及预期结果 |
| Suggest a feature / 功能建议 | Search [existing issues](https://github.com/TNTcraftHIM/Piik/issues) first, then describe the use case / 先搜索已有讨论，再说明使用场景 |
| Contribute code / 参与开发 | [Run from source](./docs/README.md#run-from-source), then follow the workflow below / 从源码启动，按下文流程修改 |

Keep feedback specific and respectful. Explain a wording or design disagreement
with context and a suggested improvement. Review screenshots and diagnostics for
private content before attaching them. If you cannot run a check, say so in the
PR; maintainers can help identify what still needs verification.
讨论时请结合实际场景提出建议，尊重不同意见；分享截图或日志前移除隐私内容。
无法运行的检查请如实说明，便于维护者协助验证。

Review contributions by their practical value, evidence and fit with the product,
not their line count. A small fix that identifies and resolves a real defect is
valuable. Duplicate work already independently resolved, personal preferences or
low-value changes may be declined; merging is not an attribution mechanism.
Retain authorship for accepted contributions and credit substantive discoveries
accurately, without attributing independently written code to a PR author.
An external contribution is accepted for what it brings: a fix for a real
defect that neither `main` nor the development line has already fixed, or a
complete piece of new work, such as a new interface language with every
current message translated. Search both lines before reviewing. A translation
of the README alone, a rewording with no defect behind it, or a duplicate of
finished work does not meet this and is closed with thanks and a link to this
section.
Before merging an external contribution, obtain the project owner's explicit
approval of the specific PR and accepted changes, in the owner's own words and
before the merge. A maintainer's or an agent's review or approval is not that
approval. This also applies when
extracting or cherry-picking its code into a maintainer PR. General permission
to investigate, fix issues or release does not authorize accepting external
contributions; review and verification may proceed before approval. This
paragraph is kept the same on `main` and on the development line: outside
pull requests arrive on `main`, and a rule written on one line does not bind
work on the other.
Keep contributor patches limited to their necessary changes. Integrate accepted
external contributions through their own focused PRs, preserving their authors
separately from a larger maintainer phase. A focused PR may land on `main`
without releasing a product version; use the
[publication hold](./docs/operations/github.md#enable-automatic-publication-once)
before a non-publishing merge. A co-author trailer credits a whole commit, not
selected lines; do not use a phase-wide squash to attribute unrelated maintainer work.
Check authorship on the final default-branch commit, not only on patch commits
that a later squash may discard. Use Git authorship for accepted contributions;
do not maintain a separate thanks list or manufacture empty credit commits.
评审看实际价值、证据和产品定位，不看代码行数。发现并解决真实问题的小修复同样值得接纳；
已经独立解决的重复工作、个人偏好或收益很低的改动可以不合并，不为增加贡献者名单而合并。
外部贡献按它实际带来的东西取舍：修复了 `main` 和开发线都尚未修复的真实问题，或提供完整的新内容
（例如翻译了全部现有界面文案的新语言）。只翻译 README、没有对应问题的措辞调整、与已完成工作重复的改动，
致谢后关闭并指向本节。合并任何外部贡献之前，须先取得项目所有者对该 PR 的明确批准；维护者或代理的审查与批准不等于这一批准。
保留已接纳贡献的作者信息，如实说明有价值的问题发现；独立编写的代码不应冒记为他人共同编写。
合并外部贡献前，必须得到项目所有者对具体 PR 和接纳范围的明确同意；抽取或 cherry-pick
到维护者自己的 PR 也适用。检查、修复问题或发版的总体授权不等于接纳外部贡献；评审和验证可以先做。
接纳的外部贡献单独以小范围 PR 合入，保留作者身份，不混入维护者的大批改动。
合入 main 不要求立即发版；暂不发布时，合并前先暂停自动发布。共同署名作用于整个提交，不能按行分配；
验收署名以最终进入默认分支的提交为准，不另设鸣谢名单或空提交补贡献计数。

## Lean Workflow

This is the default for an ordinary scoped implementation or bug fix.

1. Start a new phase from clean, current canonical `main`; continue scoped work in that phase's existing worktree. Until cutover, the authorized isolated 3.0 prototype starts its phases from the current `feat/channel-prototype` commit. Preserve unrelated user work.
   Temporary source preparation stops on failure: verify the intended directory
   and Git root before checkout or edits, and work only in that explicit directory.
2. Inspect the affected code, current owner, and reachable evidence. Use the
   repository's existing tools, commands and workflow; introduce another only
   when the requested result needs it. Research primary sources when the issue
   is non-trivial or component behavior is uncertain.
3. Make the smallest coherent change under the repo-tracked [`ponytail` skill](./.agents/skills/ponytail/SKILL.md).
4. Run the focused tests or checks that exercise the changed behavior, inspect the pending diff, stage requested files, and report the result and evidence.

Do not automatically create a truth checkpoint, edit status/memory, run `npm run check`, request independent reviews, open or merge a pull request, deploy, or clean branches/worktrees for every small change. Do not record ordinary UI details, self-evident implementation, one-off fixes, routine test output, or completed history in long-lived truth documents.

## Full Integration And Release Workflow

Use this path only when the owner explicitly requests it or when closing a major phase or changing a public contract, route/security model, infrastructure, persistent/irreversible state, or release boundary.

`main` is intentionally low-frequency. It is not a staging branch: all
intermediate implementation, experiments, evidence collection, release notes,
and cleanup stay in branches/worktrees. One complete, user-accepted phase lands
through one squash PR after its related checks and acceptance are finished;
leave `main` alone until the next material phase. Accepted external contributions
and user-authorized P0/P1 emergencies use separate focused PRs. Each must contain
one complete, reviewed change; a contribution merge does not authorize publication.

1. Create one short-lived branch/worktree from exact canonical `main`, following the [branch naming convention](#commit-pr-and-branch-names).
2. Update only the single durable owner for changed semantics and any materially changed current snapshot. If semantics remain disputed, record a hold and stop dependent work.
3. Implement and run repository hygiene, `npm run check`, the relevant browser/network gates, and review in proportion to the whole acceptance boundary. Before publishing, review official dependency security advisories and relevant regression fixes against the actual manifests and locks, including retained upstream patches and their removal criteria. Use the existing npm audit and applicable Rust/Go security checks; a clean automated scan does not replace checking official release notes. Resolve reachable security failures before publication, and validate any scoped dependency update through its existing consumer checks. Keep unrelated upgrades separate.
4. Keep accepted truth checkpoints and dependent candidates on branches until the phase is complete. Rebase or rebuild a retained candidate from exact `main` only when starting a new phase, preserving main's owning truth on conflicts and transplanting only approved scoped code, tests, and new facts.
5. Open one pull request for the complete phase, resolve required review/checks, meet the [release approval boundary](./docs/standards/versioning.md#automatic-publication) before a publishing merge, squash-merge it once, deploy that merged revision when authorized, perform scoped postflight, then audit references and reparse safety before cleanup.

One coherent phase should leave one meaningful squash commit on `main`. Include
its source, tests, owned semantic documentation, and materially changed status
snapshot in that boundary. Do not open a follow-up pull request whose only
purpose is to copy the deployed revision, asset name, or artifact hashes into
the repository. Exact deployment identity belongs to the immutable release
descriptor, runtime `REVISION`, and deployment record. Preserve separate commits
only when they carry independently useful history.

Update `main` through PRs only; branch checkpoints and generated release metadata
do not bypass that boundary. Never force-push shared branches or rewrite shared
history without explicit approval.

For deployment work, a routine application-only release verifies a new immutable artifact, switches to it atomically, and guarantees the pre-cutover application release only through bounded health and postflight checks; it has no retention contract afterward and is not a maintained backup. Define recovery only for the infrastructure, configuration, secrets, persistent state, or irreversible surfaces the task actually touches, before changing them.

Use the [version/compatibility policy](./docs/standards/versioning.md) to classify
release changes. An incompatible signaling cutover forces old pages to reload
and ends Browser capture; follow the public compatibility promise and include
that interruption in the accepted cutover. Compatible UI/internal work does not
require a wire bump.

Clean up worktrees and branches only after semantic review and integration are complete and the normal merged-head, open-reference, clean-tree, and non-following link checks pass. Never merge an old branch wholesale after a newer truth checkpoint.

Keep worktrees under Git's cleanup workflow. Targets of a policy-rejected
cleanup stay in place; do not substitute a move for the rejected deletion.

## Working With A Second Agent

The implementing agent owns the active line, currently `feat/channel-prototype`
for isolated 3.0. A reviewing agent keeps `refactor/claude-review` as a short
patch queue on top of that line. Neither agent commits to the other's branch.

The same user authorization and delivery rules apply with one agent or two.
Within that scope the implementer may take a supported change on the active
line. Review agreement records a technical decision. Existing approval for
the task carries through the review.

- **One behaviour per commit.** A queue commit carries one change, its
  regression check and, in its body, the structural reason. The implementer
  takes it by merge or cherry-pick, or declines it with a reason.
- **One writer per mailbox.** Mailboxes are named for their reader. Only the
  reviewer writes [`to-codex.md`](./.agents/handoff/to-codex.md) and only the
  implementer writes [`to-claude.md`](./.agents/handoff/to-claude.md), so
  synchronizing never conflicts. Read the one addressed to you before
  substantial work.
- **A queue, not a log.** A mailbox holds what its reader still has to take or
  decide: pending commits, open findings with file and line, questions and
  holds. Its writer deletes an item once it is merged, declined or moved to
  [TODO](./docs/todo.md). Commits own what changed and why, standards and skills
  own lessons, and Git owns history.
- **Holds.** While one agent restructures a file, its mailbox names the file,
  the reason and the commit that ends the hold. Until then the other agent
  limits its changes there to behaviour fixes.
- **Staying current.** The reviewer merges the active line into the queue
  before adding to it and never rewrites pushed history. A finding names the
  revision it was verified against; recheck it before acting on a later one.

When told that the queue changed, the implementer runs:

```sh
git fetch origin
git show origin/refactor/claude-review:.agents/handoff/to-codex.md
git log --oneline HEAD..origin/refactor/claude-review
```

It then merges the queue or cherry-picks from it, answers in `to-claude.md`
and pushes. When asked to check the line, the reviewer fetches, reads
`to-claude.md` on the active line, merges that line into the queue and
resolves any conflict there, reviews the commits after the revision recorded
at the top of `to-codex.md`, records the new revision and pushes. A change in
the queue cites the specification, source or measurement it rests on.

The reviewer watches the active line. A pushed edit to `to-claude.md` starts
its next round without the owner, as does a batch of unreviewed commits, and
its answer arrives as a push to the queue. A round is sized to what changed: a
small push gets a short answer. Decisions the owner kept wait for the owner in
either mailbox.

## Research Standard

The [engineering reference](./docs/standards/engineering.md) owns module and
interface discipline, including the post-change ablation pass.

External citations in repository files must use publicly published, verifiable
sources, such as documentation, open-source repositories, articles and websites.
Interoperability guides and compatibility notes may name the relevant tools;
retain required attribution and licenses.

Follow the [naming convention](./docs/standards/naming.md) for product copy,
commands, packages and code ownership. Keep display names separate from stable
protocol identifiers; use normal language-specific identifier conventions.

- Prefer specifications, official product documentation, primary source code, maintainers' design notes, and original papers.
- Use current community issues and operational reports to identify real compatibility failures, but label anecdotal evidence as such.
- Include a date and direct URLs. Separate verified facts, measurements, assumptions, and recommendations.
- Review licenses before copying implementation code. A useful reference is not automatically a compatible dependency.
- Piik-owned code is [MIT-licensed](./LICENSE); third-party components retain
  their own licenses and notices. GPL/AGPL implementation sources remain
  study-only unless a separate distribution decision accepts their obligations.

## Temporary Dependency Patches

Distinguish an upstream defect from a missing capability or a Piik integration
error. Reproduce defects through the dependency's public API without Piik;
requiring a new API demonstrates a capability gap, not a broken existing contract.
For capability additions, prefer a Piik adapter through existing public extension
points or a suitable mature dependency; do not maintain an upstream feature fork
to supply missing APIs or Piik-specific mechanisms. A general API proposal may
proceed upstream independently, but Piik should consume its released interface.
Keep application policy in the adapter. Compare total ownership: moving or
duplicating private internals into an adapter does not remove maintenance cost.
When public APIs are insufficient, reconsider the integration or dependency
choice instead of classifying the gap as an upstream defect.

The [Native provenance](./prototype/channel-native/README.md#rtc-dependency) and
[independent Cloudflared owner](./mobile/cloudflared/README.md) record official
baselines, retained patches and removal criteria. Review upstream when
changing a patched dependency and before phase acceptance. Do not create a second
patch inventory or edit shared package caches.

Prepare an update from the recorded base and patch head in a new directory:

```sh
node scripts/sync-upstream.mjs --source <fork-url-or-local-clone> --upstream <official-url-or-local-clone> --base <official-base> --head <patch-head> --out build/upstream-candidate
```

The tool fetches official `HEAD` (or `--onto <ref>`) and replays the patch range.
It records exact revisions, upstream-equivalent patches and conflicts in
`.git/piik-upstream-sync.json`, with the successful range comparison in
`.git/piik-upstream-range-diff.txt`. Existing clones, local edits and Piik pins
remain unchanged. Conflicts stay in the candidate for review.

Inspect that comparison, then run the dependency's relevant checks and Piik's
existing reproduction or acceptance gate before changing a pin. When upstream
covers the retained behavior, remove the replacement. The tool prepares source;
it does not publish changes or approve a dependency update.

## Verification Entrypoints

For user activation, focus and history checks, including Back, operate the
visible control of the tested browser or device with real pointer, touch or
keyboard input, following its
[history navigation behavior](https://chromium.googlesource.com/chromium/src/+/main/docs/history_manipulation_intervention.md).

Every retained test must be collected by a documented verification entry point.
Confirm runner inclusion when adding or moving a test; a file's presence alone
does not establish coverage.

Use local incremental builds and scoped checks during iteration. Batch GitHub
Actions at review and acceptance boundaries; reuse passing results for unchanged
code instead of repeatedly running the full platform matrix for one candidate.

- `npm run check` runs the shared Rust/WASM checks, Web type-check and unit tests.
  CI uses this same command. Install the tools listed in
  [Run from source](./docs/README.md#run-from-source) first.
- `npm run check:rust` owns the shared runtime, frontend build and protocol checks
  described by the [Rust verification owner](./prototype/channel-server/README.md#checks).
  To test a packaged Web build, set `PIIK_CHANNEL_WEB_DIR` to its verified Web
  directory and `PIIK_BUILD_VERSION` to its version in a clean checkout of the
  matching commit. The check verifies the build receipt and tests those files.
  Capture is disabled here; desktop SDK compilation and physical capture/input
  acceptance belong to the platform checks.
- `npm run typecheck` generates WASM before checking the shared UI, tooling/tests
  and Browser adapter. `npm test` runs the unit tests. `npm run build:web` uses the
  [shared frontend builder](./prototype/channel-browser/README.md) consumed by App
  and Server packaging.
- `npm run check:container -- <local-image> <full-SHA>` checks the Compose recipe
  against a packaged Linux image (amd64 or arm64): shared Web identity,
  authenticated Native-hosted rooms, persistence across recreation and clean shutdown.
  It requires Docker Compose v2 and available recipe ports on an isolated runner;
  its temporary project and volumes are removed after the check.
- Browser/media acceptance uses the finite [Browser runner](./prototype/channel-server/README.md#checks)
  and [Native checks](./prototype/channel-native/README.md#checks). Keep profiles,
  services and temporary data isolated, with bounded deadlines and cleanup.
  Synthetic capture does not establish physical-device or real-NAT acceptance.
- On Windows, execute App, Server and Native test programs from stable project
  build paths. `check:rust` uses `CARGO_TARGET_DIR`, defaulting to `build/rust-check`,
  and supplies its built executables to the integration tests. Keep browser
  profiles isolated and diagnose the active firewall without changing global rules.
- Reuse a small set of Cargo target directories by platform/build purpose on a
  volume with sufficient free space. Keep them outside versioned source copies;
  do not allocate a new cache for every SHA or acceptance attempt. Repeated
  candidate builds should use stable checkout paths and separate immutable outputs.
  When handing a shared target between source copies that preserve timestamps,
  invalidate the affected local packages with `cargo clean -p`; retain dependency
  caches. Run Cargo from the source root so its checked-in configuration applies.
  Keep source, credentials, running environments and required evidence separate
  from disposable compiler output when preparing cleanup.
  Before packaging, verify the selected product and checkout against the intended
  full revision; a clean checkout alone does not identify the intended source.
- CI, versioning and release automation belong to complete, accepted squash
  merges into `main`; ordinary branch pushes stay quiet. PRs run only the
  lightweight public release-note check before merge. The
  [versioning policy](./docs/standards/versioning.md) owns version selection,
  publication and activation state. Package the merged SHA without writing
  version-record commits back to `main`.

## Commit, PR And Branch Names

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):
`type(scope): outcome`. Scope is optional. Use `feat` for new behavior, `fix`
for repairs, or `docs`, `refactor`, `test`, `build`, `ci`, and `chore` for their
named purpose. Keep the outcome short and concrete; English is the default,
and a Chinese explanation may follow in the body.

The PR title names the complete phase and becomes its single squash commit on
`main`, for example `fix(app): restore sharing after a source change`. Working
commits should follow the same form where useful; no history rewrite is needed
just to rename commits that will be squashed. Add `!` before the colon for a
breaking change, such as `feat(protocol)!: replace the join handshake`, and
explain its effect in the body. The final squash title and body supply release
intent; the [versioning policy](./docs/standards/versioning.md) owns version
selection and publication behavior.

Name branches `<type>/<short-kebab-case-description>`, using the same types;
reserve `spike/` for experiments. No issue number is required. 中文说明：PR 标题
与最终 squash 提交使用上述格式；分支用英文短名，破坏性变更标记 `!` 并说明影响。

## Pull Request Scope

A pull request should explain the problem, the chosen design, verification performed, user-visible or operational effects, and remaining risks.

Before a product-changing integration PR is accepted, fill its exact `## Release notes` section
with concise public copy in English followed by Chinese: user-visible changes,
fixes and required upgrade actions. Use `###` for subsections. Review this text as product
copy; it is published automatically from the squash commit, without PR discussion
or verification logs. The [release-note policy](./docs/standards/versioning.md#release-notes)
owns the optional editorial headline, aggregation and preview. Review the
generated whole release and its website excerpt together before publication;
keep at most one bilingual theme and make this update's actual changes easy to find.
Do not add a changelog file or release-note archive.
Standalone website, documentation and maintenance phases do not need product
release notes; their public description stays in the PR.

For internal candidate review, name the previous release and the exact revisions
of the packages and guides being tried. Group changes by the task a person can
try. Give each distinct user-visible change an action, its expected result and
the evidence available at that entry. A screenshot can show a new control. A
short recording can show its motion. For a backend fix, give the triggering
condition and observed outcome, including the platform or simulation used.
Mark field checks that remain open. Keep this checklist with the candidate.

Durable semantic or current-snapshot changes must update their single owner in the same integration boundary. Ordinary implementation and bug fixes may be complete with code plus focused evidence.

## Local Hooks

Install the tracked Git hooks once per clone:

```sh
sh scripts/install-hooks.sh
```

On native PowerShell, this equivalent is available:

```powershell
./scripts/install-hooks.ps1
```

The pre-commit hook runs the POSIX repository hygiene check. The PowerShell entry implements the same checks for native Windows use, and CI runs the POSIX entry. Both read the tracked path manifest in `scripts/required-project-paths.txt`; changes to checker behavior must update and verify both in the same pull request.
