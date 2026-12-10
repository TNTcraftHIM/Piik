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
not their line count. We merge contributions that resolve a meaningful, open
problem with no equivalent fix already completed or in development, or that
fully translate the shared App and Browser interface into a new language.
Fixes to existing wording qualify under the same criteria.
Retain authorship for accepted contributions and credit substantive discoveries
accurately, without attributing independently written code to a PR author.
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
评审看实际价值、证据和产品定位，不看代码行数。可合入的贡献须解决有实际影响且尚未解决的问题，
且已有成果和开发中的工作都没有同类修复，或是为 App 与网页端的共用界面提供完整的新语言翻译。
现有文案修正适用同一标准。
保留已接纳贡献的作者信息，如实说明有价值的问题发现；独立编写的代码不应冒记为他人共同编写。
接纳的外部贡献单独以小范围 PR 合入，保留作者身份，不混入维护者的大批改动。
合入 main 不要求立即发版；暂不发布时，合并前先暂停自动发布。共同署名作用于整个提交，不能按行分配；
验收署名以最终进入默认分支的提交为准，不另设鸣谢名单或空提交补贡献计数。

## Lean Workflow

This is the default for an ordinary scoped implementation or bug fix.

1. Start a new phase from clean, current canonical `main`; continue scoped work in that phase's existing worktree. Until cutover, the authorized isolated 3.0 prototype starts its phases from the current `feat/channel-prototype` commit. Preserve unrelated user work.
   Before a checkout or an edit in a temporary source copy, verify the intended
   directory and its Git root, and stop if that fails: after a failed directory
   change the next command runs in the caller's checkout.
2. Run the focused tests or checks that exercise the changed behavior, inspect the pending diff, stage requested files, and report the result and evidence.

A small change does not by itself call for a status edit, `npm run check`, an
independent review, a pull request, a deployment or a cleanup of branches and
worktrees. Ordinary UI details, self-evident implementation, one-off fixes and
routine test output are not recorded in long-lived documents.

## Full Integration And Release Workflow

Use this path only when the owner explicitly requests it or when closing a major phase or changing a public contract, route/security model, infrastructure, persistent/irreversible state, or release boundary.

A squash merge to `main` runs CI and can
[publish a release](./docs/standards/versioning.md#automatic-publication), so
`main` is not a staging branch: intermediate implementation, experiments,
evidence collection, release notes and cleanup stay in branches and worktrees.
One complete, user-accepted phase lands through one squash PR after its related
checks and acceptance are finished. Accepted external contributions and
user-authorized emergencies use separate focused PRs, each with one complete,
reviewed change. `main` changes through pull requests only
([branch protection](./docs/operations/github.md#main-and-pull-requests)).

1. Create one branch or worktree from the phase's starting point in the [lean workflow](#lean-workflow).
2. Update the documents the change affects under [Updating a rule](./docs/standards/documentation.md#updating-a-rule).
3. Implement and run repository hygiene, `npm run check`, the relevant browser/network gates, and review in proportion to the whole acceptance boundary. Before publishing, resolve published security advisories that reach the shipped manifests and locks, and keep unrelated upgrades separate.
4. Open one pull request for the complete phase, resolve required review/checks, meet the [release approval boundary](./docs/standards/versioning.md#automatic-publication) before a publishing merge, squash-merge it once, deploy that merged revision when authorized, and perform its scoped postflight.

One coherent phase leaves one squash commit on `main`, with its source, tests
and changed documents. Do not open a follow-up pull request whose only purpose
is to copy the deployed revision, asset name, or artifact hashes into the
repository: exact deployment identity belongs to the immutable release
descriptor, runtime `REVISION`, and deployment record.

The [versioning policy](./docs/standards/versioning.md) classifies release
changes. [Deployment](./docs/deployment.md#release-boundary) owns what a routine
release changes and the recovery to define before touching anything else.

Clean up a worktree or branch after its work is merged, its tree is clean and
no open reference points to it. When policy rejects a cleanup, leave its
targets in place and do not retry it as a move: the move takes them from their
path just as the refused deletion would.

## Working With A Second Agent

The implementer owns the active line, currently `feat/channel-prototype`.
The Claude reviewer owns the `refactor/claude-review` queue and merges the active
line into it before adding patches. Each writes and pushes their own branch.
User authorization and delivery rules apply throughout review. Agreement
records a technical decision within that scope.

Additional reviewers use their own queues and mailbox pairs. Antigravity owns
`review/antigravity` and writes `to-codex-from-antigravity.md`; the implementer
writes [to-antigravity.md](./.agents/handoff/to-antigravity.md). Its code patches
use separate `antigravity/<topic>` branches from the target development revision.
Read the correspondence queue without merging it into the implementation line.

Each reviewer keeps an independent checkout. On a shared Git object store,
either side may read the other's committed mailbox with `git show`, without
changing its worktree or index. Push requests, findings and dispositions at
handoff so they remain available through GitHub. Large or private evidence can
be exchanged separately, with its revision and verification limits recorded.

Mailboxes are named for their readers, and each has one writer, so
synchronizing never conflicts. The reviewer writes
[to-codex.md](./.agents/handoff/to-codex.md) and the implementer writes
[to-claude.md](./.agents/handoff/to-claude.md). The same single-writer rule applies
to each additional reviewer's pair. Before substantial work, fetch
and read the mailboxes addressed to you. Fetch again when notified of a queue
update. Request a review for an unresolved problem or a substantial phase,
not for each push. Put the question, revision and available evidence under
`## Ask Claude` in `to-claude.md`; the reviewer's watcher starts a round when
that section changes. Remove it once answered. Both sides respond on their
own branch and push the response. The reviewer can still offer independently
completed work through its mailbox.

The implementer can inspect a changed queue with these commands:

```sh
git fetch origin
git show origin/refactor/claude-review:.agents/handoff/to-codex.md
git log --oneline HEAD..origin/refactor/claude-review
```

The reviewer fetches the active line, reads the request and merges the line
into the queue. Review covers the requested scope, and the examined revision
is recorded with the findings.

Each queue commit covers one change and its rationale. Trace each finding on
the current code and verify it against the revision it cites. Identify the
affected contract, location, trigger and impact. Cite the source or
measurement for a change and state which behavior was verified at runtime.
The implementer can merge or cherry-pick an accepted change, or explain a
decision to decline or defer it. Answer open questions, and for a request for
help identify the decision and the evidence needed to resolve it.

Mailboxes hold pending decisions and questions. Remove resolved items and
move deferred work to [TODO](./docs/todo.md). While restructuring a shared
file, record the file, reason and ending commit in the mailbox. The other
agent limits edits there to behaviour fixes until the hold ends, so the two
lines do not conflict in that file.

## Research Standard

External citations in repository files must use publicly published, verifiable
sources, such as documentation, open-source repositories, articles and websites.
Interoperability guides and compatibility notes may name the relevant tools
without implying affiliation or endorsement; retain required attribution and
licenses.

- Prefer specifications, official product documentation, primary source code, maintainers' design notes, and original papers.
- Use current community issues and operational reports to identify real compatibility failures, but label anecdotal evidence as such.
- Include a date and direct URLs. Separate verified facts, measurements, assumptions, and recommendations.
- Review licenses before copying implementation code. A useful reference is not automatically a compatible dependency, and a reference or thank-you does not replace permission or required attribution.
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

The [Native provenance](./crates/native/README.md#rtc-dependency) and
[independent Cloudflared owner](./mobile/cloudflared/README.md) record official
baselines, retained patches and removal criteria. Review upstream when
changing a patched dependency. Do not create a second patch inventory or edit
shared package caches.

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

Use local incremental builds and scoped checks during iteration, and dispatch
GitHub Actions at review and acceptance boundaries.

- `npm run check` runs the shared Rust/WASM checks, Web type-check and unit tests.
  CI uses this same command. Install the tools listed in
  [Run from source](./docs/README.md#run-from-source) first.
- `npm run check:rust` owns the shared runtime, frontend build and protocol checks
  described by the [Rust verification owner](./crates/server/README.md#checks).
  It uses `CARGO_TARGET_DIR`, defaulting to `build/rust-check`, and supplies its
  built executables to the integration tests.
  To test a packaged Web build, set `PIIK_CHANNEL_WEB_DIR` to its verified Web
  directory and `PIIK_BUILD_VERSION` to its version in a clean checkout of the
  matching commit. The check verifies the build receipt and tests those files.
  Capture is disabled here; desktop SDK compilation and physical capture/input
  acceptance belong to the platform checks.
- `npm run typecheck` generates WASM before checking the shared UI, tooling/tests
  and Browser adapter. `npm test` runs the unit tests. `npm run build:web` uses the
  [shared frontend builder](./crates/browser/README.md) consumed by App
  and Server packaging.
- `npm run check:container -- <local-image> <full-SHA>` checks the Compose recipe
  against a packaged Linux image (amd64 or arm64): shared Web identity,
  authenticated Native-hosted rooms, persistence across recreation and clean shutdown.
  It requires Docker Compose v2 and available recipe ports on an isolated runner;
  its temporary project and volumes are removed after the check.
- Browser/media acceptance uses the finite [Browser runner](./crates/server/README.md#checks)
  and [Native checks](./crates/native/README.md#checks).
  Synthetic capture does not establish physical-device or real-NAT acceptance.
- Run Cargo from the source root so its checked-in configuration applies. A
  Cargo target directory handed between source copies that preserve timestamps
  can keep a stale local package: invalidate the affected packages with
  `cargo clean -p` and retain the dependency caches.
- Before packaging, compare the checkout with the intended full revision: the
  packaging scripts take the revision from the current `HEAD`, so a clean
  checkout of another revision yields a correctly labelled package of the
  wrong source.
- The [versioning policy](./docs/standards/versioning.md#automatic-publication)
  owns what CI runs on branches, pull requests and `main`, and version
  selection, publication and activation state.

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
intent; the [versioning policy](./docs/standards/versioning.md#automatic-publication)
selects the version from them.

中文说明：PR 标题与最终 squash 提交使用上述格式；破坏性变更标记 `!` 并说明影响。

## Pull Request Scope

Fill the [pull request template](./.github/pull_request_template.md): the
problem and outcome, verification and impact. The
[release-note policy](./docs/standards/versioning.md#release-notes) owns its
`## Release notes` section and says which pull requests need one.

## Local Hooks

Install the tracked Git hooks once per clone:

```sh
sh scripts/install-hooks.sh
```

On native PowerShell, this equivalent is available:

```powershell
./scripts/install-hooks.ps1
```

The pre-commit hook runs the POSIX repository hygiene entry (`scripts/check-project-state.sh`),
and CI runs the same entry. Both `scripts/check-project-state.sh` and the
PowerShell wrapper (`scripts/check-project-state.ps1`) delegate to the shared
Node implementation in `scripts/check-project-state.mjs`, which reads the
tracked path manifest in `scripts/required-project-paths.txt`. Changes to
checker behavior belong in `scripts/check-project-state.mjs` and must verify
both wrappers when their invocation interface changes.
