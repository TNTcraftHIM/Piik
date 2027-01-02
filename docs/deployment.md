# Server Release And Recovery

English · [简体中文](./deployment.zh-CN.md)

This file owns routine immutable Server releases. The Rust runtime's environment
is described in [Server startup](../crates/server/README.md#run);
[systemd](../deploy/systemd/piik.service.example) and
[container](../deploy/container/compose.yaml) examples consume that configuration. Exact production
identity is owned by the immutable release descriptor, runtime `REVISION`, and
deployment record.

This guide covers the 3.0 Server.
`release-server.sh` updates an existing Rust deployment with bare-metal nginx or Caddy,
nftables and an HTTP listener reachable at `127.0.0.1`. The wrapper probes port
8787 by default. For another port, pass the service's [`PIIK_PORT`](#atomic-cutover)
to the wrapper. Moving from 2.x needs a [separate installation](#keep-2x-and-30-installations-separate).
A first installation, a different proxy or a different firewall owner needs a
separate setup or update procedure.
Its firewall check compares the nftables ruleset without traffic counters; it
does not depend on a particular table name. Coordinate other firewall writers
outside the cutover window. See [nft output options](https://netfilter.org/projects/nftables/manpage.html).

## Open the channel as its owner

On the Server host, use the command for your deployment. The example systemd service runs as `piik`.

```sh
sudo -u piik env PIIK_DATA_DIR=/var/lib/piik3 /opt/piik3/current/piik-server owner-link
```

In the directory containing your 3.0 `compose.yaml` and `.env`, run:

```sh
docker compose exec piik /app/piik-server owner-link
```

If you kept the repository layout, you can also run this from its root:

```sh
docker compose --env-file deploy/container/.env -f deploy/container/compose.yaml exec piik /app/piik-server owner-link
```

Open the printed link in your owner browser profile. It uses the running
Server’s Web origin; its time limit and single use are described under
[Development Server](../crates/server/README.md#development-server).

## Release Boundary

A routine Server release changes only the built Piik server binary and
its sibling `web/` bundle. It does not change infrastructure,
service units, proxy/firewall rules, secrets, media listener configuration, or
persistent room state.

A task that changes one of those surfaces first records that surface's exact
pre-change value and defines its recovery, as the
[durable-state invariant](../AGENTS.md#invariants) requires: a scoped recovery
can restore only a value that was recorded. The routine wrapper does not take
one-off infrastructure branches.

The pre-cutover release is guaranteed only through health checks and
postflight. The wrapper leaves it in place and prints its path, but nothing
promises to keep it afterward. It is not a maintained backup; Git and immutable
artifacts own history.

An open page can request a previous build's deferred module after deployment.
The affected settings action reports its load failure and offers a manual refresh.
Refreshing follows the page's normal retirement of sharing, playback and voice;
the user chooses when to do it. This uses
[Vite's load-error event](https://vite.dev/guide/build.html#load-error-handling)
and the existing UI failure surface. Protocol and stored-data compatibility
remain with the [versioning contract](./standards/versioning.md#public-compatibility-promise).

## Managed One-click Hosting

Vercel can serve Web assets, and its
[WebSocket support is now generally available](https://vercel.com/changelog/websocket-support-is-now-generally-available).
That does not make the current Piik Server a stateless Function: it owns a live
channel authority, durable SQLite files and Native UDP transport. Its fixed UDP
media entry must be reachable separately from HTTP/WebSocket; an accessible
HTTP tunnel or an offered forwarding capability does not prove media
connectivity. The [Server startup reference](../crates/server/README.md#public-origin-and-udp)
owns these listener settings. Functions have
[bounded invocation lifetimes](https://vercel.com/docs/functions/limitations)
and a [read-only filesystem with temporary scratch space](https://vercel.com/docs/functions/runtimes).
The newer [Daemons beta](https://vercel.com/docs/daemons#what-does-the-daemons-beta-support)
also has ephemeral storage.

A Vercel-hosted frontend would still need an externally running Piik Server
with matching assets, origin admission and persistent data. A static copy of the
marketing website is not a Piik deployment. Do not expose a one-click Server
button until its ordinary room, restart and peer-transfer flows run on the
chosen hosting model. The existing Server archive and Compose service remain
the supported starting points; use a persistent host rather than changing the
room model to fit a hosting badge.

### Fly.io Candidate

The [Fly configuration](../deploy/fly/fly.toml.example) reuses the existing Server
image with one always-running Machine and one persistent data volume. Its
acceptance is open [work](./todo.md). The initial CPU, memory and disk sizes are
starting values, not a capacity guarantee.

[Fly UDP](https://docs.fly.io/networking/udp-and-tcp) requires a dedicated IPv4,
the `fly-global-services` bind address and equal internal/external ports. The
template keeps HTTP on `0.0.0.0:8787` and UDP on that alias at port 8787. Server's
public UDP address is the allocated IPv4 and the same port. HTTPS/WebSocket
traffic uses Fly's HTTP service; media uses the separate UDP service.

For an authorized isolated trial, copy the template outside the checkout as
`fly.toml` and configure it using the [Fly reference](https://docs.fly.io/reference/configuration):

1. Choose the app name and region, and pin a matching 3.0 image containing UDP
   hostname binding support. Keep its digest for recovery; `latest` may still
   select 2.x. Image publication remains a separate release action.
2. Create the app with `fly apps create <app-name>`, then allocate its dedicated
   IPv4 with `fly ips allocate-v4 --app <app-name>`. These create paid resources;
   account for compute, volume, address and transfer charges for the chosen region.
   Replace the template's documentation-only IP with that address.
3. Set the exact public HTTPS origin, normally `https://<app-name>.fly.dev`.
   Import a private owner seed as `PIIK_OWNER_KEY` using
   [`fly secrets import --stage --app <app-name>`](https://docs.fly.io/flyctl/cmd/fly_secrets_import)
   from private stdin, so the credential stays out of the template and shell history.
   Enable [server forwarding](../crates/server/README.md#server-forwarding)
   in the trial configuration to verify the Server media path.
4. Run `fly deploy --config /path/to/fly.toml --ha=false`. This uses the chosen
   image and creates the configured volume on first deployment. Verify that
   exactly one Machine has the volume attached. Keep that single authority;
   extra independent volumes do not replicate a channel. Updates use the ordinary
   rolling strategy and briefly disconnect the single Machine's participants.

The persistent mount retains the image's `/home/nonroot` data location and
UID/GID 65532. Room backup snapshots, restores and room copy imports use
the persistent data volume for staging. Allow space there for a room snapshot,
the uploaded ZIP and database installation. Verify write access by backing up
and restoring a room before acceptance.
[Fly Volumes](https://docs.fly.io/volumes/overview) survive restarts and deployments
but remain tied to their physical host. Keep private independent backups; provider
snapshots alone do not establish recovery.

Acceptance requires public health and matching Web assets, an ordinary room with
conversation and picture/sound or file transfer through the Server's UDP path,
and retained identity, room policy and history after Machine restart and image
replacement. Exercise backup/restore as well as reopening the same volume.
Record the image digest, volume and configuration before replacement; application
recovery redeploys that image with the same volume and secrets. Data recovery uses
the separately verified backup procedure below. Local Server checks do not prove
the provider's mount permissions, UDP ingress or room lifecycle.

## Build Host

Start from a clean exact revision using Node from [`.node-version`](../.node-version),
npm from [`package.json`](../package.json), Rust from
[`rust-toolchain.toml`](../rust-toolchain.toml) with the `wasm32-unknown-unknown`
target, and the wasm-bindgen CLI and cargo-about versions the
[CI workflow](../.github/workflows/repository-hygiene.yml) installs:

Linux Server builds also require the matching musl Rust target, a musl C compiler
and binutils. The Server archive is static; Linux App builds use GNU/GStreamer.

```sh
npm ci
npm ci --prefix site/docs
npm run check
node scripts/package-server-release.mjs <output-directory-outside-repository>
```

The packager refuses a dirty tree, builds the Browser assets and the
native server binary (or linux/arm64 with `--arch arm64`) from that exact revision, records the
full revision, emits a runtime archive plus path/size/SHA-256 manifest and release descriptor, and
extracts its own artifact to verify it. The archive contains
`piik-server`, `web/`, `LICENSE`, `THIRD-PARTY-NOTICES.txt`, and `REVISION`. Upload
the archive, manifest, and descriptor together to `/opt/piik3/uploads`.
Linux Server packages use fixed target names: `piik-server-linux-amd64.tar.gz` on x64
and `piik-server-linux-arm64.tar.gz` on ARM64, with matching `.manifest.tsv` and
`.release.json` sidecars (`releaseId` and full source SHA remain in the descriptor and
`REVISION`). The deployment wrapper rejects a package for another host architecture.

`--os windows --arch amd64` packages the same Server core as
`piik-server-windows-amd64.zip`, with `piik-server.exe` in place of the
Linux executable. It uses the same descriptor and checksum inventory; containers
and `release-server.sh` remain Linux-only. Windows operation follows the
[Rust Server startup reference](../crates/server/README.md#run).

Public Release pages expose the runnable packages and put package checksums in
the release body.
Retain the original complete build output outside the checkout
for later managed deployment or mirror retries: descriptors and manifests are
available with the other candidate artifacts in CI for 14 days and are not public Release attachments.
Do not rebuild an existing published version to replace missing metadata or bytes.

Server and App share build identity and the frontend builder.

To reuse one frontend across matched targets, build it once with
`npm run build:web` from the clean revision and chosen `PIIK_BUILD_VERSION`.
The builder writes `build/channel-web.build.json` beside the Web directory,
containing that version, revision and every file's path, size and SHA-256.
Copy the directory and its adjacent receipt together. App assembly, App candidate
packaging, Server packaging and `build-android.mjs` accept
`--web /path/to/channel-web`; all use the same complete-tree and linked-asset
validation. Each packager checks its own copy against the receipt before native
builds and uses that copy for the package. A mismatched or incomplete input fails
instead of rebuilding. Inputs overlapping that entry point's replaced build directories are rejected
before cleanup, including paths reached through links.
Without `--web`, each entry retains its ordinary build path. Dirty development
builds remain usable locally but do not receive a reusable receipt. Reusing Web
bytes does not satisfy the separate Native or package runtime checks.

The built frontend also emits `asset-integrity.json` (SHA-384 digests and raw
`.wasm` byte limits) and `index.external.html` (an internal server template for
`PIIK_ASSET_BASE`; the Rust Server blocks direct static access to it).
Standalone Servers and Piik App default to `PIIK_ASSET_BASE=self` and serve all assets from
their own origin; see [external asset mirrors](../crates/server/README.md#public-origin-and-udp).

App assembly runs on its target platform and builds the Rust runtime with
capture enabled. Desktop assembly with `--with-tunnel` and desktop release
packages use the [official cloudflared binary](../mobile/cloudflared/README.md)
for optional Cloudflare Quick Tunnels. Piik Tunnel remains the default.
Only the Android helper build needs Go.

```sh
node scripts/assemble-app.mjs \
  /outside/repository/piik-app \
  --target windows-amd64 \
  --with-tunnel
```

Assembly refuses a dirty or different revision and emits one directory with the
App executable, `web/`, the optional public-link helper, notices, and matching
`REVISION`. Its required target
is one of `windows-amd64`, `linux-amd64`, `linux-arm64`, `darwin-arm64` or `darwin-amd64`.
Assembly does not create an installer, release tag or
compatibility bundle.

macOS App assembly requires its native SDK. Linux App assembly requires the
distribution's GStreamer development libraries and runtime plugins. The
forwarding-only Server builds without capture or transcoding dependencies.

Windows embeds the icon in the Rust executable. Linux emits a freedesktop
desktop entry under `share/`. On macOS, [Apple's bundle layout](https://developer.apple.com/documentation/bundleresources/placing-content-in-a-bundle)
keeps the Mach-O App and its helper in `Contents/MacOS/` and the icon, `web/`,
notices and `REVISION` in `Contents/Resources/`. Moving the `.app` keeps them together.

The Mac build verifies the helper's existing signature and applies an ad hoc
signature to the outer app. The static check runs `codesign --verify --deep --strict`
on the extracted bundle. This checks integrity. It provides no Developer ID
or Apple notarization. Check the first Finder launch separately on a Mac
using a browser download with its quarantine attribute intact.

CI and local release-candidate builds use the same wrapper on the target's
native operating system:

```sh
node scripts/package-app-candidate.mjs \
  windows-amd64 \
  /outside/repository/app-candidate
```

The wrapper verifies the pinned cloudflared release asset, builds the target
App with its integrated capture adapter, executes every packaged
runtime from the extracted ZIP, and emits one `.zip` plus its SHA-256 file.

Existing assembled or extracted App directories can be inspected independently:

```sh
node scripts/check-app-package.mjs static windows-amd64 /path/to/package <version> <full-revision>
node scripts/check-app-package.mjs runtime windows-amd64 /path/to/package <version> <full-revision>
```

The static check verifies package contents, executable architecture, notices and
Web source identity without launching bundled binaries. Its result explicitly
reports runtime as `not-run`; compiled build identity still needs the runtime
check. Runtime checking uses an isolated data directory and the same native
startup/shutdown checks as candidate packaging. Neither independent check writes
release metadata. The candidate wrapper always requires both before emitting
its release descriptor; restricted environments may inspect assembly output
without claiming runtime acceptance.

App ZIPs use ordinary Store/Deflate compression and relative entry names without
`.` or `..` path segments, because Windows Explorer shows an archive with `./`
members as empty; they include hidden files and preserve executable modes on
Unix. Windows packaging also checks every entry through Explorer's ZIP reader,
since the writer's own library reads archives Explorer cannot.

Retain the descriptor and successful deployment output as release metadata.

For a local release rehearsal, set `PIIK_BUILD_VERSION` to the intended stable
version before building the shared Web bundle and keep it identical across
the registered Server, App and Node SDK package jobs. On each target host run
the packager commands from the [CI matrix](../.github/workflows/repository-hygiene.yml),
including `npm run check:container` for Linux Server images. Collect the archives
and sidecars from all jobs in one directory and check the result with:

```sh
node scripts/publish-release.mjs /path/to/artifacts VERSION FULL_SOURCE_SHA --dry-run
```

Manual `app_checks=true` dispatch runs the Server and App target matrices after
validation. Once [automatic publication](./operations/github.md)
is explicitly enabled, accepted main merges run that same pipeline and publish
the verified artifacts. Which other
events run CI is owned by
[automatic publication](./standards/versioning.md#automatic-publication). No release-record commit is written back to main: the descriptor and Git own that
identity. The workflow does not deploy into a running application service.

Do not build or run the full repository check on a constrained production host.
That host runs only the packaged binary and needs no Node, npm, or dependency
install.

## Update Check

Builds carry a product version plus full source revision. Packagers use one
release plan or exact Git tag and inject its identity into Server, App and Web;
untagged local candidates use `development`. Schema-2 package descriptors carry
the same pair and artifact hashes. The [version policy](./standards/versioning.md)
owns ordering and first-public-release readiness.

The App launcher and channel’s App control check the installed App's identity in the
background, using GitHub and the AtomGit fallback under the
[release-source policy](./standards/versioning.md#release-sources). That policy
owns provenance, version comparison and the distinction between a newer release
and a different build.

The Rust Server provides a [one-shot operator check](../crates/server/README.md#run)
and one non-blocking startup notice for released builds. Checks fetch metadata
only; they do not install an update, replace files or interrupt a running share.

## Keep 2.x And 3.0 Installations Separate

**Keeping or restoring 2.x.** Some older Compose files use `latest`. Pin the
installed release before pulling again. If the container keeps restarting
with `Detected Piik 2.x configuration` or a `rooms.sqlite` warning, the new
Server stopped before opening the old data. Keep the original project and volumes.

1. In the original project's `.env`, set `PIIK_IMAGE` to the exact image you
   previously ran. For example, use `ghcr.io/tntcrafthim/piik:v2.9.0` if you
   ran v2.9.0. A shell variable or a literal `image:` can override the file.
2. Run `docker compose config --images` in the original directory. Once the
   expected tag or digest appears, run `docker compose up -d` and check
   `docker compose logs piik`. Do not remove the volume.

**Starting fresh on 3.0.** Back up the old installation before switching the
public address. Use the [3.0 Compose file](../deploy/container/compose.yaml)
and a [new environment file](../deploy/container/.env.example) in a separate
directory. Save the template as `.env` beside `compose.yaml`. Set `PIIK_IMAGE`
to the matching published 3.0 tag or digest, `PIIK_WEB_ORIGIN` to your public
HTTPS origin and `PIIK_OWNER_KEY` to a private, stable key. After choosing the
ports below, run `docker compose config --images` in that directory. Confirm
the 3.0 image before running `docker compose up -d`.

Deleting a database cannot fix incompatible settings. The 3.0
Compose project is `piik3` and mounts its own volumes. The systemd example
installs as `piik3.service`, with environment in `/etc/piik3/piik.env`, releases
under `/opt/piik3`, and data under `/var/lib/piik3`. Both examples default to
TCP port 8787, so stage on a separate host or choose nonconflicting ports if
the 2.x service is still running. Set Compose's `PIIK_HOST_HTTP_PORT`, or set
`PIIK_PORT` in the systemd environment file, and point the 3.0 proxy
at the selected port. Configure a free `PIIK_UDP_PORT` and verify the
public UDP address and firewall for that port. Use the documented 3.0 settings
in a fresh environment file. Startup refuses recognized 2.x settings and a
`rooms.sqlite` data marker. The atomic wrapper below updates an
existing 3.0 systemd service after its first installation.

## Atomic Cutover

The wrapper requires an already running packaged Rust release and the service
layout described above. A new installation uses the matching service or container
example; infrastructure changes follow the [release boundary](#release-boundary).

Before a channel scheduling or presence change reaches a busy shared channel,
exercise the candidate in an isolated sandbox. Start with the
[Server checks](../crates/server/README.md#checks). Repeat the overlapping
room creation, empty profile read and independent join with the target hosting
mode, hidden rooms, reconnects and failed standby links. Use synthetic identities
and a separate data directory. Record how many clients got Welcome, how many
operations completed and their tail latencies. Check that unrelated clients
cannot see hidden rooms. Investigate stalls before switching the live service.

Run the tracked server entry with the uploaded descriptor:

```sh
sudo env PIIK_WEB_ORIGIN=https://share.example.com \
  bash /path/to/repository/deploy/release-server.sh \
  /opt/piik3/uploads/piik-server-linux-amd64.release.json
```

If the service listens on a different TCP port, include its `PIIK_PORT`
in the `sudo env` command so the wrapper probes the matching loopback endpoint.

After the Demo is independently installed and serving through `piik3.service`,
pass `--demo-caddy` before its descriptor. This checks Caddy as the proxy and
checks that the retired asset is absent from the direct origin. The new asset
and health checks still run through the public HTTPS origin.

The wrapper:

1. takes a deployment lock, so two cutovers cannot interleave, and validates the descriptor, revision, archive,
   manifest, current process, Piik and proxy service state, and public origin;
2. rejects unexpected archive paths, links, file types, or duplicate inodes, so
   extraction writes only regular files inside the new release;
3. extracts to a new release directory and verifies every file hash and size;
4. verifies the executable, bundled frontend and required runtime libraries;
5. proves the old and new releases share no regular-file inode;
6. atomically switches `/opt/piik3/current`, starts the service, and checks
   local and public health plus [channel writer progress](#postflight); and
7. restores the prior service on cutover failure until the new Server start is attempted.

Never hard-link release files or recursively mutate permissions before the
inode audit: metadata changes would violate both releases. Expected service
states should be read as data (`systemctl show`), not used as bare commands under
strict-shell error traps.

## Persistent State

`PIIK_DATA_DIR` owns the Server's domain catalog and room databases;
the [room-data model](./research/channel-storage-and-identity.md) owns their
contents. The systemd service owns that directory and its permissions. These
files stay outside immutable runtime releases. Both `channel.sqlite` and room
databases under `rooms/` run in SQLite `WAL` mode with `synchronous = FULL`;
while an active read snapshot is held, truncating old WAL frames may wait until
that snapshot exits. Restart restores saved identities,
room policy and confirmed history; live participants, routes and media reconnect.

**Backing up a Compose installation.** The supplied Compose file mounts
`piik3-data` at `/home/nonroot` and a separate temporary volume at `/tmp`.

1. In the original project, run `docker compose stop piik` and confirm a clean
   exit. Keep the original volume. Take a private snapshot of the whole
   data volume, including hidden directories, with numeric ownership and
   permissions preserved. Record the image digest and secure the matching
   configuration separately.
2. Restore into an empty, isolated volume. From inside the container, the
   Server runs as `65532:65532` and needs write access to the data directory
   and databases. If present, `.operator` must belong to UID 65532 and deny
   all group and other access (normally `0700`). Check these permissions
   in the restored volume before starting the Server.
3. Start the same image against the restored volume with public access
   blocked. Check `/healthz` for `piik-channel`, verify the original channel
   and rooms, then test a write in a disposable room and reopen it after
   restarting. Follow [Recovery](#recovery) before reopening access. Keep
   only one copy serving the channel.

The optional self-hosted Piik Tunnel server (`piik-server tunnel`) requires its
own separate `PIIK_DATA_DIR` (`relay.sqlite` in `WAL + synchronous=FULL` mode
and `relay.lock`—filenames retained for storage compatibility) and listening
port, exposes `/healthz` (`piik-tunnel`) on its control host, assigns short
random subdomains (starting at 6 characters and lengthening automatically on
collisions while preserving existing 16-character records) and limits registration
attempts. The defaults are 10 per minute per IPv4 address or IPv6 `/64` and
40 per minute across each IPv6 `/48`. The server supports local operator revocation
(`piik-server tunnel revoke <channel-id-or-origin>`) and keeps permanent
tombstones for explicitly retired channels (`retired_channel` preserving
`key_digest`) so a retired subdomain or channel key is never reused. Public
tunnel servers can also serve their configured Web bundle directly (`--web-dir`
/ `PIIK_TUNNEL_WEB_DIR`, defaulting to `PIIK_ASSET_BASE=self` unless an
external mirror is explicitly configured) and expose operator menu links or a
custom `404` offline page (`--tunnel-url` / `PIIK_TUNNEL_URLS`). Never roll
back `relay.sqlite` to an older copy that would revive retired channels or keys
(union tombstones if recovering), and check reverse-proxy WebSocket reload
behavior (`stream_close_delay` on Caddy) when co-hosting; see
[Piik Tunnel](../crates/server/README.md#piik-tunnel).

## Postflight

The HTTP server can answer `/healthz` while clients wait for Welcome. The
wrapper also sends one credential-free `GET /channel/identity` directly to
the loopback listener. The channel writer checks the request and returns
HTTP 403 with `{"error":"forbidden"}` without creating a user or session.
A timeout after five seconds or any other response fails postflight.
Follow [Recovery](#recovery) and retain the current data.

Check again under returning traffic. Compare `turnWaitMs` (queue and
scheduling delay) with `expireMs` (expiry work and dispatch) in
`slow_channel_tick` events. For that tick, `permitWaitMs`, `blockingWaitMs` and
`lockWaitMs` measure the writer queue, blocking worker dispatch and Hub lock.
`previousTurns` covers completed operations since the previous tick, excluding
expiry itself. Compare total delay from permit acquisition to work starting
(`startWaitMs`) with time working under the lock (`workMs`). The three busiest
kinds by work time include their counts, longest turn and time batching,
encoding and enqueueing events (`publishMs`). This interval can include work
before the tick began waiting.

For `create_room`, look for `reply_written` with the same `requestId`. The socket
writer can log completion before the producer logs `reply_queued`. A written
reply confirms a response. Verify admission in a client as well.

Verify only the surfaces relevant to the release:

- local and public `/healthz` return `piik-channel`;
- the public HTML references the new immutable main asset;
- Piik and the selected proxy have expected active/restart state;
- the selected media path completes the release's network smoke;
- the current symlink and served revision match the descriptor;
- channel identity, room admission/hosting and selected media complete the scoped smoke; and
- infrastructure, config, secrets, ports, and persistent state not named by the
  task are unchanged.

Representative network, mobile, audio, 20-Viewer, and endurance evidence belongs
to [verification status](./verification-status.md), not routine postflight.

## Recovery

Before attempting to start the new Server, the wrapper can undo the switch by
restoring the exact prior release path, restarting the service, and checking health.
Once startup is attempted, the new Server may have written durable state. A
startup or postflight failure exits nonzero and keeps the selected release and
data in place for operator recovery. For a public main-script digest mismatch,
compare the reported resource and digests with the origin and release manifest
before choosing a storage-compatible recovery.

The [channel directory upgrade](./research/channel-storage-and-identity.md)
changes the channel database (`channel.sqlite` in `PIIK_DATA_DIR`, or
`domain/channel.sqlite` in a locally hosted Piik App data directory) from
SQLite schema 2 to 3 on first open; room databases under `rooms/` and
`app.sqlite` are unchanged. Keep a separate, verified snapshot of the
stopped service's data directory and configuration before upgrading.
Piik 3.0.x and 3.1.x reject the upgraded database with `unsupported_storage_version`.
Do not edit SQLite `PRAGMA user_version`. Prefer fixing the service with
software that reads the current data. If the old binary is essential, restore
a matching pre-upgrade snapshot in isolation. Reconcile every later grant,
revocation and invitation reset before reopening access. Keep the service
offline if these changes cannot be verified.

Infrastructure or persistent-state recovery is separate and limited to the
surfaces changed by that task. Do not restore an entire server, old firewall, or
old secret set for an application-only failure.

If a task changes persistent room data, prepare and verify a separate
[SQLite backup](https://www.sqlite.org/backup.html) and recover matching data,
configuration and application together. Restoring old data can revive revoked
credentials; account for later authority changes before reopening ingress.
