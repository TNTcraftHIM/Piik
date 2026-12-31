# GitHub Repository And Releases

[Versioning](../standards/versioning.md) owns release meaning and compatibility;
[CONTRIBUTING](../../CONTRIBUTING.md) owns review and local validation. This file
owns the one-time GitHub settings. The source repository is public; automatic
package publication has its own activation gate below.

## Main And Pull Requests

The repository allows squash merging only, with the PR title and body as the
squash commit. Automatic branch deletion stays off: the normal cleanup step
checks local worktrees and remaining references first.

The `release-notes` job checks tracked project state (including documentation)
and the proposed release notes on pull requests. Use the
[local verification entrypoints](../../CONTRIBUTING.md#verification-entrypoints)
for product coverage before merging. The `validate` job runs on pushes and
qualifying manual dispatches.

`main` is protected with PRs required, zero mandatory peer approvals for the solo
maintainer, administrator enforcement, linear history, and no force pushes or
deletions. Required check settings are the repository owner's. PR/issue
templates live in `.github/`; [naming](../../CONTRIBUTING.md#commit-pr-and-branch-names)
is shared with automatic version selection.

These protections are active, including conversation resolution. The repository
homepage points to `https://piik.tv`. Keep **GitHub Actions** as the Pages source.
The [Website runbook](./website.md#publish) covers the optional second origin,
the custom domain and the independent GitHub project URL.

## Enable Automatic Publication Once

Before enabling, accept the release packages, compatibility baseline, public
copy and repository visibility; finish main protection. Then set repository
Actions variable `PIIK_RELEASES_ENABLED` to `true`. This is a repository setting,
not an environment variable for Piik App or Server.

Subsequent accepted PRs merged to main use the existing CI workflow;
[versioning](../standards/versioning.md#automatic-publication) owns what it
versions, packages and publishes. Runs queue rather than overlap or cancel one
another. Manual `app_checks` dispatch remains available for candidates.

For a complete package rehearsal, dispatch with `app_checks: true` and an
explicit `candidate_version` such as `v1.0.0`. This builds genuine Server and
native App artifacts under one revision and version without tagging or
publishing. Native and network checks can run alongside this rehearsal.
Selecting only the specialized checks skips packaging. Prepare its [release-note section](../standards/versioning.md#release-notes)
in the candidate PR and review that rendered body; branch checkpoints need no
release copy. The publishing run generates the final notes from accepted squash
commits. To preview that aggregate locally after integration, run
`node scripts/release-notes.mjs VERSION FULL_SOURCE_SHA` from the checkout with
full history and tags. Download the candidate run's artifacts and pass their
directory, version and full revision to `scripts/publish-release.mjs --dry-run`
(put the flag after the three positional arguments). This validates package
identity and checksums without publishing or aggregating branch commit messages.
An omitted candidate version keeps the usual development/exact-tag identity.

For a staged release, dispatch CI on `main` with `missing_apps` to build
only absent App packages. Leave `app_checks` off and `candidate_version` empty.
The workflow resolves the latest published tag to its original commit and uses
the release signing configuration for Android. A duplicate, empty or unfinished
attachment stops package selection so you can check the release before retrying. The run produces
artifacts, not a new version. Check the package descriptors and digests before
attaching the new files. Never replace an existing download.

Enable GitHub's built-in release immutability for formal publication where
available; an immutable release takes all its assets in the draft, so upload
them before publishing.

To stop future automatic publication, remove/set false the activation variable;
this does not alter existing releases or a currently running workflow. Inspect
the active run separately. No pipeline step changes visibility or installs an
update into a running Piik deployment.

For accepted contribution PRs that should merge without a release, set
`PIIK_RELEASES_ENABLED=false` before merging and confirm no active publishing
run will release the changes. Keep it false through subsequent merges until
the next release is authorized. Then restore `true` before that release's
integration merge. The existing release planner and notes collector include
all eligible changes since the last stable tag; no separate contribution
release or version-record commit is needed.

## Windows test signing

[Windows test signing](../../.github/workflows/signpath-test.yml) runs manually
on `main` in `TNTcraftHIM/Piik`. A GitHub-hosted Windows runner builds
`piik-app.exe` and `piik-server.exe` directly from the same commit with Cargo.
It skips packaging, Go and third-party helpers. The
[Windows build script](../../crates/server/build.rs) already embeds version
resources for both executables. The workflow checks their identity, source
revision and unsigned status before uploading just those two files. The test
version uses the development major and minor with a `.0-signpath.<run-id>`
suffix, independent of the next release number.

1. Confirm the CI account email. Install the SignPath GitHub App and grant it
   access to this repository. Link the SignPath project to the repository
   through the [GitHub.com trusted build system](https://docs.signpath.io/trusted-build-systems/github).
   Restrict the origin to this repository and `refs/heads/main`. If the Pipeline
   Connector returns HTTP 400 with `Failed to retrieve GitHub App token`, check
   the App installation and repository access first.
2. Import [the ZIP configuration](./signpath-test.xml) into that project.
   Select the self-signed test certificate for the `test-signing` policy.
   Grant the CI user submission rights only on that policy. Keep approvals
   separate from the CI user.
3. Create the GitHub environment `signpath-test` with a required reviewer
   and deployment limited to the `main` branch. Set the environment secret
   `SIGNPATH_API_TOKEN` to the test submitter's token. Set
   `SIGNPATH_TEST_POLICY_SLUG` to `test-signing` and copy
   `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG` and
   `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` from the project into environment
   variables. Copy the public test certificate in PEM form from SignPath to
   `SIGNPATH_TEST_CERTIFICATE`. Keep it out of the machine trust store.
4. Run **Actions → Windows test signing → Run workflow** on `main`.
   Check the commit and workflow before approving the environment. Check the
   same revision, test policy and two filenames in SignPath before approving
   the request. The job waits up to 30 minutes for the signing result.

The signing job verifies each signature against the pinned test certificate
and compares the Authenticode content with the unsigned executable from
the same build. It records the request ID, commit and signed file hashes in
the run summary, then discards the signed files without publishing them.
Give the workflow run and signing request ID to SignPath for review.

For production, follow the [Foundation terms](https://signpath.org/terms).
Enable multifactor authentication, confirm the signing roles and require manual
approval for each signing request. Link the **Code signing policy** from the
home and download pages, including the attribution, team roles and privacy
disclosures. Sign before creating final manifests, archives and checksums.

## Container Registry

The Server image uses `ghcr.io/tntcrafthim/piik`. The publishing job authenticates
with `GITHUB_TOKEN` and `packages: write`; no additional registry secret is needed.
The image's source label links it to this repository. GitHub's
[Container registry guide](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
owns the registry permission and visibility behavior.

At first publication, set the Piik container package's visibility to **public**
in its GitHub package settings; repository visibility alone does not do this.
Verify both its version tag and `latest` with an anonymous pull before announcing
the Docker download. Keep repository Actions access enabled for later releases.
Image checks, version identity and retries follow
[container distribution](../standards/versioning.md#container-distribution).

## AtomGit Download Mirror

[AtomGit TNTcraftHIM/Piik](https://atomgit.com/TNTcraftHIM/Piik) is the public
download mirror. GitHub owns development, issues, source identity and original packages.
The **AtomGit mirror** GitHub workflow copies published binary assets. Repository
synchronization is intended to remain independent of package distribution; the
Pull-mirror tag restriction below remains an unresolved platform dependency. A mirror's
local Release tag only locates attachments; the GitHub source marker and verified
original package digests establish their identity. Before downloading original
artifacts, publication prepares the prerelease using the mirror's initialized
default branch when the local tag does not exist. A rejected missing tag fails
this step. Pure readiness checks remain read-only.
Its repository Actions secret is `ATOMGIT_TOKEN`; GitHub publication keeps its
scoped token.

AtomGit's Pull-mirror repository rejects new-tag creation with an
`image repository` error. During the first six hours after GitHub publication,
automatic runs report `waiting_tag` only when that HTTP 400 occurs on release
creation and Git confirms the exact tag is absent. A warning on a successful
run means the packages are still pending. After syncing the tag, run the
recovery command below to publish immediately or let the next scheduled run
retry preparation. Manual runs, inconclusive checks and other failures
still surface the error. Provider-generated source archives are not the
canonical source linked in the mirrored release body.

After a completed main-push CI run, the workflow checks the current stable GitHub
release and finds its original publishing CI run, even when the triggering run
only updated tooling. A later failed container step does not prevent
mirroring already-published packages. It downloads the source run's complete
original Server and App artifacts and invokes `scripts/mirror-release.mjs`.
When a mirror counts as complete
is owned by [release sources](../standards/versioning.md#release-sources).

Every three hours the same workflow also checks the latest GitHub release's mirror
metadata. A stable mirror with the matching source marker and complete package
inventory of uploaded attachments needs no further work; provider-generated source
archives do not count as packages. An existing prerelease resumes publication
from original artifacts without checking tags. Completed mirrors and runs
waiting for a tag skip dependency installation and artifact downloads.
Conflicting source identities always fail.

Recovery locates the completed main-push CI run for that exact source, downloads
its original artifacts and resumes the existing publisher; it never builds
software. Expired original artifacts require the retained original build output.
A stable release missing packages is an integrity failure and is never silently
replaced.

For recovery, rerun **AtomGit mirror** with the original publishing CI run ID:

```sh
gh workflow run atomgit-mirror.yml --repo TNTcraftHIM/Piik --ref main -f run_id=RUN_ID
```

The run ID is optional; without it, the workflow resolves the latest GitHub release.
The scheduled check does not complete a release: if a scheduled run is delayed or
an upload fails, run this recovery during the authorized release.

The source must be a completed main-push CI run matching the latest published
GitHub release. The workflow runs trusted main tooling and treats artifacts only
as data, the `workflow_run` trust boundary GitHub describes. A superseded release
cannot complete a new mirror.

For a local retry, let any active workflow finish and recover the complete original
build output, including descriptors, manifests and checksum sidecars, in one fresh
directory. Use `gh run download` for each `piik-server*` and `piik-app-*` artifact
from that publishing run, or use the retained operator output after CI expiry.
Public Release archives alone do not include all validation sidecars. See
[artifact retention](../deployment.md#build-host).

```sh
node scripts/mirror-release.mjs /path/to/original-artifacts VERSION FULL_SOURCE_SHA --dry-run
node scripts/mirror-release.mjs /path/to/original-artifacts VERSION FULL_SOURCE_SHA
```

Supply `ATOMGIT_TOKEN` through the publisher environment. Reads retry within a
deadline, including complete response bodies. Mutations are not retried blindly;
a rerun follows the [release-sources](../standards/versioning.md#release-sources)
inventory rule. A failed upload leaves a visible failed workflow and pending
prerelease. No automatic attachment cleanup runs.

The old Gitee repository and its packages stay in place: software published
before the move to AtomGit still uses Gitee as its update fallback.

## Platform References

- [Protected branch availability](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
- [Workflow concurrency and queued runs](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#example-queueing-multiple-pending-runs)
- [Workflow completion triggers and trust boundaries](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
- [Downloading original artifacts from another run](https://github.com/actions/download-artifact#download-artifacts-from-other-workflow-runs-or-repositories)
- [Immutable release workflow](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)
