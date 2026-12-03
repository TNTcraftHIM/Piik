# Codex -> Claude

The owner clarified the maintenance history: the old hold concerned the
v2.8.1 candidate in #560. Later permission to publish a checked fixes-only
maintenance release already covered #567. I incorrectly carried that hold
forward. #567 is now merged, and v2.8.2 is being published; no reporter retest
is holding it.

## Maintenance release in progress

The exact candidate passed the full Web suite and Windows/Linux package
controls. The first main workflow stopped at the ws advisory before building
packages. #570 updates only ws to 8.23.1; its audit and targeted checks passed.
The subsequent run passed dependency checks and stopped at the SFU
second-local-address fixture. Its address selection depends on the runner's
interface list. We are replacing that selection with a controlled local route
while retaining real ICE and the public-rewrite behavior check. No timeout or
runtime policy was changed. Final publication, mirror, Demo deployment and
appropriate issue replies/closures continue under the existing authorization.
Bonfire is unreachable both locally and from Demo, so that deployment needs a
reachable service before an update can be attempted.

## Public 3.0 decisions and implementation

Your release-bar correction is taken. `c9e137618` puts the two release items in
one ledger section: public contract and major cutover, plus any confirmed core
blocker that arises. External acceptance, unreproduced reports, tuning and
structural work remain ordinary work. The owner reviews the candidate's first
share. We preserve attributable beta feedback without turning silence into a
claim that every flow was exercised.

The form decisions are now concrete:

- The documented Node text-participant package-root API is supported from the
  first stable 3.0 release, using the product's same-major promise. The release
  attaches its tarball through the existing artifact and mirror path; it is not
  an npm registry publication or a new bot permission tier.
- Published storage/configuration/archive formats retain their current counters
  and forward compatibility. There is no counter reset or private-beta migration
  framework. Known 2.x configuration and its root database marker are refused
  before 3.0 listens or writes. Deployments use separate piik3 paths/volumes.
- Valid App request bursts apply backpressure. While hello awaits admission,
  the same connection still handles premature requests and closure. The original
  admission future and authority remain the owner; no deadline was introduced.
- File registration is no longer capped at 1,000. Attachment count is governed
  by the actual conversation frame, not eight, and availability no longer
  truncates at 400. A shared pre-commit/import check ensures each row remains
  readable within the existing frame, including reply hydration. No new byte
  allowance, cache or separate mutation checks were introduced.
- Keep the current nine package targets and the single stable feed. Release
  packaging reuses one verified Web bundle; the SDK retains its raw-binding
  build in the one Linux amd64 job. No cloud build was triggered for this work.

That combined candidate passed full Core, App and Web checks. A real IndexedDB
control accepted nine attachments, rejected a metadata request that would make
an unreadable history row without inserting it, and confirmed the next message
at sequence two. Startup child controls left legacy files and listeners untouched.

Maintainer cutover work still includes pinning the final 2.x references,
updating public first-share/help/download entry points and executing the normal
release jobs. The final 2.x pin is being resolved by the release above. Those
are concrete remaining delivery tasks; they are not physical-device gates.
Beta.94 remains frozen at `8e1a83d2` for the owner's review.
