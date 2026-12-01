# GitHub Repository And Releases

[Versioning](../standards/versioning.md) owns release meaning and compatibility;
[CONTRIBUTING](../../CONTRIBUTING.md) owns review and local validation. This file
owns the one-time GitHub settings. The source repository is public; automatic
package publication has its own activation gate below.

## Main And Pull Requests

The repository allows squash merging only, with the PR title and body as the
squash commit. Automatic branch deletion stays off: the normal cleanup step
checks local worktrees and remaining references first.

`main` is protected with PRs required, zero mandatory peer approvals for the solo
maintainer, administrator enforcement, linear history, and no force pushes or
deletions. Required check settings are the repository owner's. PR/issue
templates live in `.github/`; [naming](../../CONTRIBUTING.md#commit-pr-and-branch-names)
is shared with automatic version selection.

These protections are active, including conversation resolution. GitHub Pages
uses the **GitHub Actions** publishing source and the `piik.tv` custom domain;
the repository homepage points to `https://piik.tv`. The dedicated Website
workflow publishes the static site under [website operations](./website.md).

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
publishing. Prepare its [release-note section](../standards/versioning.md#release-notes)
in the candidate PR and review that rendered body; branch checkpoints need no
release copy. The publishing run generates the final notes from accepted squash
commits. To preview that aggregate locally after integration, run
`node scripts/release-notes.mjs VERSION FULL_SOURCE_SHA` from the checkout with
full history and tags. Download the candidate run's artifacts and pass their
directory, version and full revision to `scripts/publish-release.mjs --dry-run`
(put the flag after the three positional arguments). This validates package
identity and checksums without publishing or aggregating branch commit messages.
An omitted candidate version keeps the usual development/exact-tag identity.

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

## App Update Signing

The updater-capable Windows package needs one release-signing identity shared by
its build and publisher. Store its raw 32-byte Ed25519 public key as the repository
variable `PIIK_UPDATE_PUBLIC_KEY` (64 hexadecimal characters). Store the matching
PKCS8 PEM private key in the Actions secret `PIIK_UPDATE_SIGNING_KEY`, with a separate
operator backup. Never put the private key in the repository, a package, or build logs.

App builds receive only the public key. The publication step alone receives the
private key and derives `update.json` from the already verified release artifacts;
`update.json.sig` signs those exact bytes. The two files are published with the
packages and retained as original CI output. Mirrors copy the originals without
re-signing. Builds without a trust root retain manual downloads. Configuring a new
key requires a deliberate compatibility decision for already installed clients;
changing the repository variable cannot change their embedded trust root.

For a local signed index, provide these values through the environment and run:

```sh
node scripts/release-update-index.mjs <verified-artifacts> <version> <full-SHA> <new-output-directory>
```

This prepares metadata only; it does not publish or modify installed Apps. The
3.0 internal candidates do not have a public beta-update feed. Configure the real
signing identity before distributing a package that promises automatic updates.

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
`image repository` error. The platform's immediate-sync action supplies that
tag, after which package publication resumes. Provider-generated source archives are not the canonical source linked in the mirrored release body.

After a completed main-push CI run, the workflow checks the current stable GitHub
release and finds its original publishing CI run, even when the triggering run
only updated tooling. A later failed container step does not prevent
mirroring already-published packages. It downloads the source run's complete
original Server and App artifacts and invokes `scripts/mirror-release.mjs`.
If that published Release includes signed update metadata, the mirror restores
those two original GitHub attachments, verifies their digest and signature against
the package inventory, and uploads identical bytes. It never generates a new
signature or requires the private signing key. When a mirror counts as complete
is owned by [release sources](../standards/versioning.md#release-sources).

Every three hours the same workflow also checks the latest GitHub release's mirror
metadata. A stable mirror with the matching source marker and complete package
inventory of uploaded attachments needs no further work; provider-generated source
archives do not count as packages. A missing or incomplete prerelease resumes
publication from original artifacts without reading mirrored commits or tags.
Completed mirrors use a sparse tools-only checkout and skip dependency installation
and artifact downloads. API failures or conflicting source identities remain failures.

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
