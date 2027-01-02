# Piik 3.0 Channel And Room Runtime

This guide covers the Piik 3.0 runtime, which uses a shared Rust authority,
the shared React interface and Browser WebRTC. Published 2.x App and Server
instructions remain with the [maintenance reference](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/deployment.md).
The [network design](../../docs/research/channel-network-design.md)
owns the accepted routing foundation; this file describes what currently runs.
The product hierarchy is **Channel → Room → Activity / 频道 → 房间 → 业务**. `Domain` names the channel's
technical authority; existing `Channel` identifiers retain
their implementation meaning.

The Server executable consumes [piik-core](../core/README.md), the same
Rust library used by Native and Browser/WASM. Its package and default binary are
`piik-server`. The same runtime crate also builds `piik-app`.
The [Domain service](./src/domain.rs) owns its HTTP, WebSocket and directory lifetime;
the [Server composition](./src/lib.rs) adds deliberate Native room hosting. Local App
composition reuses the Domain without inheriting that unattended participant.

The Server runs an embedded [Native participant](../native/README.md).
In lightweight mode, rooms created in the interface use the creator's
[Browser/WASM runtime](../browser/README.md) or [linked App](#local-app-link).
In hosted mode, the embedded Native service opens and owns each room writer
before the creator receives confirmation. The creator remains the room manager.
The operator configuration below controls first-start hosting and creation policy.

The current room writer owns admission, policy, publication plans and confirmed
history. The channel binds the authenticated writer and carries room
commands through the domain WebSocket. Shared physical pairs serve independent
room and publication work. File ranges travel over reliable data channels.

For Piik App, follow the [first-room guide](../../docs/guide/getting-started.md#share-with-piik-app)
for the launcher, invitations and sharing. The [App data and backups reference](../../cmd/piik-app/README.md#data-and-backups)
explains saved data and backup scope.

## Run

The Rust Server reads process environment variables; it does not load `.env`
automatically. Compose and systemd load their environment files for it. The
[environment template](../../deploy/container/.env.example) owns the deployment
example. The [published 2.x guide](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/operations/self-hosting.md)
describes a different runtime and its SFU controls.

### Packaged Server

Use a matching 3.0 Server package and keep its bundled `web/` directory beside
the executable. For a new channel, replace the placeholder below with a private
random owner seed and save it securely. On Linux, run from the extracted directory:

```sh
export PIIK_OWNER_KEY='<private owner bootstrap seed>'
./piik-server
```

On Windows, use PowerShell:

```powershell
$env:PIIK_OWNER_KEY = "<private owner bootstrap seed>"
./piik-server.exe
```

Open the address printed at startup. With no port or origin override, it is
`http://127.0.0.1:8787`. The Server stores channel and room data in `data/` beside
the executable unless `PIIK_DATA_DIR` selects another directory. An
existing channel's database owns its saved key; changing the seed does not rotate it.

`PIIK_ROOM_CREATION_POLICY` seeds the policy when a Server creates a
channel. The default is `ordinary`, which lets members create ordinary rooms.
`invite_only` limits members to unlisted, invite-only rooms. `owner_only`
reserves room creation for the channel owner. The channel database retains the
saved policy, including later changes by its owner, across restarts.

`PIIK_HOSTING_MODE` selects the room host for a new Server channel.
The default `lightweight` gives each creator's Browser or App the room data.
`hosted` makes the Server the room host while the creator manages the room.
The selected mode belongs to the saved channel and survives restarts.
Restore a hosted channel backup on a standalone Server. App starts and restores
lightweight channels.

If either environment variable differs from the saved value, the Server
prints a warning with both values and starts with the saved settings.
You can remove these two variables after the first startup.

The channel owner can switch hosting mode in channel settings while the
Server is running. An empty channel can switch immediately once its room
service connects. Existing rooms must all belong to the channel owner and
run on this Server. Their data stays in place. Pending room changes and
retained restoration rights can prevent a switch. Switching to `hosted`
is also unavailable while room-scoped presence is active.

A new Server channel with `invite_only` starts empty. With `ordinary` or
`owner_only`, the Server creates and hosts three public rooms named Living room,
Studio and Quiet corner. The channel's hosting mode assigns the host for rooms
created in the page. Hosting determines where room settings and history are stored.

### Member visibility

For a public entry point with unrelated groups, set `PIIK_ROOM_SCOPED_PRESENCE=true`
and `PIIK_STANDBY_SCOPE=room`. The first setting limits online status, directory
pages and searches to people who share room access, including your own linked
devices. A room manager can still see people granted access. Existing messages
can look up their authors by ID without requesting their online status.

This filter defaults to off. It applies while the saved channel uses
`lightweight` hosting and the `invite_only` creation policy. A public room
created by the channel owner can give everyone shared room access. Hiding a
room from the directory alone does not hide channel membership.

### Peer preconnection

Set `PIIK_STANDBY_SCOPE` at Server startup to choose when peers prepare
connections. The setting applies to existing channels as well as new ones.

| Scope | When peers connect |
| --- | --- |
| `channel` (default) | Gradually prepare links across the channel. Suitable for a small group of friends. |
| `room` | Prepare links within a room. Use this for a public channel with many unrelated groups. |
| `activity` | Connect on demand. Starting an activity may take longer. |

All three scopes allow delivery and recovery for active sessions.
Server forwarding is configured separately.

### Server forwarding

Set `PIIK_SERVICE_TRANSIT` when starting or restarting Piik Server. It
sets the default for each kind of traffic.

| Mode | Delivery between participants |
| --- | --- |
| `off` (default) | Use participant paths. |
| `auto` | Prefer participant paths and offer the Server as fallback. |
| `required` | Send from the source to the Server, then from the Server to receivers. A missing or unreachable service leaves delivery waiting. |

To override one kind, set its own variable to `off`, `auto` or `required`.
An unset variable inherits the main setting.

| Variable | Traffic |
| --- | --- |
| `PIIK_SERVICE_TRANSIT_SCREEN` | Live screen, window and camera shares, including share audio. Attended control follows the selected screen path. |
| `PIIK_SERVICE_TRANSIT_VOICE` | Room voice. |
| `PIIK_SERVICE_TRANSIT_FILES` | Attachments and forwarded video bytes when watching together. |

For example, use `PIIK_SERVICE_TRANSIT=required` to forward all three
kinds. Adding `PIIK_SERVICE_TRANSIT_FILES=auto` lets attachments and
forwarded videos use participant paths first. The 2.x `SFU_ONLY` setting is
rejected by the 3.0 Server.

This policy applies to Server-, Browser- and App-hosted rooms in the channel.
The room manager controls **Allow server forwarding** under **Room settings →
Connection settings**. The room can retain or revoke permission while the service is offline.
Granting permission in the room settings requires an available service.
Turning it off stops delivery for each required kind and keeps
other traffic on eligible participant paths. The setting defaults to on, stays
with the room across reconnections, and returns to the default for a room copy.

Even in the initial rooms that Piik Server hosts on a lightweight channel,
it forwards one participant’s traffic to another only when both the operator
and the room allow it for that kind. Browser and App hosts keep their ordinary
participant roles. An endpoint can still send its own content with forwarding off.

If you relied on those rooms for connectivity on a restrictive network,
set `PIIK_SERVICE_TRANSIT=auto` when upgrading to offer a fallback where
room permission and network reachability allow it.

Direct playback from the original website, opening a local file and displaying
a paired App's capture remain local to those operations. Room hosting, access,
history and signaling retain their usual authorities. The operator supplies
bandwidth for traffic that actually uses forwarding.

### Development Server

Use the project's pinned Rust toolchain, the repository's Node/npm environment
and installed npm dependencies. Build the [standalone frontend](../browser/README.md)
first, and rebuild it after changing the shared Rust core. From the repository
root, start Rust in one terminal:

```powershell
$env:PIIK_OWNER_KEY = "<private owner bootstrap seed for a new channel>"
$env:PIIK_WEB_DIR = (Resolve-Path build/channel-web).Path
$env:PIIK_WEB_ORIGIN = "http://127.0.0.1:8790"
cargo +1.91.0 run --manifest-path crates/server/Cargo.toml
```

The value above is a placeholder. Supply a generated owner seed through
your local environment when creating a channel. Thereafter its database owns the
owner key; changing or removing the environment value does not rotate it.
Server does not print key-bearing URLs.

The [Compose recipe](../../deploy/container/compose.yaml) keeps the root filesystem
read-only. It mounts `piik3-tmp` at `/tmp` for system temporary files.
The Server stages restore and room copy uploads in `/home/nonroot/tmp` and
room backup snapshots in `/home/nonroot/rooms/<channel>/<owner>/tmp`.
Both use `piik3-data`. Allow space there for a room snapshot and for SQLite
staging and installation. The Server stages one full room restore or room
copy import at a time and limits the history ZIP to one eighth of the space
available on that volume when the upload starts. Normal completion, rejection
and cancellation remove temporary directories. On startup, the Server checks
for leftover restore and backup directories and attempts to remove them.

In another terminal, start the development interface:

```powershell
node node_modules/vite/bin/vite.js --config crates/server/vite.config.ts
```

To sign in as the channel owner, run this command in another terminal on the Server host
using the same OS account and data directory as the running Server.

```powershell
cargo +1.91.0 run --manifest-path crates/server/Cargo.toml -- owner-link
```

With a packaged Server, run `./piik-server owner-link` (Windows: `.\piik-server.exe owner-link`).
Open the printed link in your owner browser profile within 60 seconds, which
leaves time for a browser to start and load the channel page. It can be used once.
The browser saves the owner credential for later visits. Ordinary users open
`http://127.0.0.1:8790/` directly and can create their own rooms.
Beside a room title, copy its public-room link or, as its owner, a private-room
invitation. Private-room admission is handled after joining the channel.
Separate browser profiles represent separate users; tabs in one profile share a saved user credential but
have independent live sessions. The default loopback ports are 8787 for Rust and
8790 for the interface. `PIIK_PORT`, `PIIK_CHANNEL_UI_PORT` and
`PIIK_WEB_ORIGIN` allow an isolated instance with matching ports/origin.
Optional `PIIK_INVITATION_ORIGIN` selects a separate public HTTP(S)
origin for invitations and permits that exact WebSocket Origin alongside the
primary UI origin. Both values must be exact origins without paths, credentials,
queries or fragments. The public origin must serve or proxy this same frontend
and domain WebSocket; this setting does not create a listener or tunnel. The
runtime supplies `invitationOrigin` in Welcome only when configured and does not
save it in domain or room data. Keep owner-entry credentials on the local entry.

Server binds loopback by default. `PIIK_BIND_ADDRESS` selects another
IP address; set `PIIK_WEB_ORIGIN` to the exact public frontend origin.
Without an explicit Web origin, the local URL uses that listener address;
wildcard listeners use the loopback address of the same IP family.
Packaged Server resources default to `web/` beside the executable, independently
of its working directory.

Run `piik-server --version` (or `-V`) to print the build version and revision,
or `piik-server --help` (or `-h`) to list commands and environment variables.
Run `piik-server --check-release` to check for an update without starting the
service or supplying room keys. It prints one JSON result and exits with `0`
(up to date), `10` (an official update or different build is available), or `20`
(unavailable). The check reads public release metadata anonymously.
`--api-url <endpoint>` checks that endpoint alone. Released builds also
check once after startup, independently of listener startup.

For a standalone source deployment, build the
[same frontend as static assets](../browser/README.md), then set
`PIIK_WEB_DIR` to `build/channel-web/` and `PIIK_WEB_ORIGIN` to
the service's own origin. Rust serves the frontend and existing WebSocket on
that listener. `/` opens the frontend. Missing assets
and unknown API paths return 404. Vite is only the development server; the
deployed frontend requires no Node runtime.

### Native outbound proxies

Native channel verification, release metadata, watch-media HTTP requests, room
signaling and TURN TCP/TLS streams use HTTP(S) or SOCKS5 proxies from `HTTP_PROXY`, `HTTPS_PROXY` or `ALL_PROXY`
(with lowercase variants) and the matcher's `NO_PROXY` exclusions. Secure
signaling uses the HTTPS proxy setting. Windows also reads an enabled manual
proxy with one server address and supported override entries. PAC, per-scheme
Windows server lists and the Windows `<local>` token are outside this
support.

Use `socks5://` for local destination DNS or `socks5h://` for proxy-side DNS.
TURN stream proxy selection uses the configured TURN hostname. HTTP(S) and
`socks5://` connect to a locally resolved endpoint; `socks5h://` passes the
hostname to the proxy without local resolution. TURN TLS verifies the original
hostname in either case.
A proxy refusal fails that connection rather than retrying it directly.

Loopback URLs connect directly. The Server's connection to its own listener
also connects directly when bound to an explicit LAN address. Browser and
WebView networking, media UDP and the public-tunnel helper keep their own
network settings.


### Public origin and UDP

Use the [Compose file](../../deploy/container/compose.yaml) and
[environment template](../../deploy/container/.env.example) from the same 3.0
source revision as the runtime. Copy the template to `deploy/container/.env`,
set your public HTTPS origin and private owner seed, and set `PIIK_IMAGE` to the
matching 3.0 image tag or digest. Use the packaged Server if the release has
no matching image. The floating tag `latest` can point to another major version.
From the repository root, start the configured image with:

```sh
docker compose --env-file deploy/container/.env -f deploy/container/compose.yaml up -d
```

For a Linux service, create the `piik` service account and install the executable
with its matching `web/` under `/opt/piik3/current`.
The [systemd template](../../deploy/systemd/piik.service.example)
reads `/etc/piik3/piik.env`, runs `/opt/piik3/current/piik-server` on HTTP 8787 and
stores data under `/var/lib/piik3`. Put the matching environment values in that
file and install the unit as `/etc/systemd/system/piik3.service`.

For the 3.0 public Demo profile, install the
[Demo drop-in](../../deploy/systemd/piik-demo.conf.example) as
`/etc/systemd/system/piik3.service.d/demo.conf` before first launch and set
`PIIK_WEB_ORIGIN=https://demo.piik.tv` in the service environment file.
Once the unit and any drop-in are in place, run `sudo systemctl daemon-reload`
and `sudo systemctl enable --now piik3.service`.

For an existing lightweight channel, the owner can select **Unlisted,
invitation-only rooms** in Channel settings. An existing hosted channel keeps its
room writers and history on the Server when this policy changes. To run a
lightweight Demo alongside that saved data, initialize the Demo in a separate
empty data directory using the drop-in.

Set `PIIK_WEB_ORIGIN` to the exact HTTPS origin users will open.
Point the channel domain at your reverse proxy. Install a certificate that matches
the domain and is trusted by visitors’ devices, and enable automatic renewal.
With Certbot and systemd-managed nginx, install the executable
[reload hook](../../deploy/certbot/reload-nginx.sh) in
`/etc/letsencrypt/renewal-hooks/deploy/` so nginx loads each renewed certificate.
Terminate HTTPS at the proxy and forward HTTP/WebSocket traffic to the
Server; the [nginx example](../../deploy/nginx/piik.conf.example) uses
`127.0.0.1:8787`, matching the standalone Server, Compose and systemd defaults.
Use `PIIK_PORT` when you need a different HTTP port, and keep the proxy-facing
HTTP listener private.

Allow the fixed `PIIK_UDP_PORT` through the host firewall and cloud
security group. It defaults to the actual HTTP port; the deployment template
selects 8787. Media UDP goes directly to this listener, not through the HTTP
proxy or HTTP tunnel. Offering forwarding capability does not prove that this
UDP listener is reachable from a particular viewer. By default, the Server uses
public STUN services for discovery. This setup does not require hosting the old
2.x STUN listeners on UDP 3478/3479/3480.

When NAT or a UDP tunnel changes the reachable address, set
`PIIK_UDP_PUBLIC_ADDRESS` to its public IP and port, for example
`203.0.113.10:8787` with your own address, and forward that public UDP endpoint to
the bound media port. This value accepts an IP:port, not a hostname. The local
bind remains separate: an explicit loopback tunnel backend can use
`PIIK_UDP_BIND_ADDRESS=127.0.0.1`. The normal listener binds both IP
families; set an explicit bind address when only one family should be used.
The UDP bind also accepts a hostname resolving to local addresses, such as a
hosting platform's service alias. Server resolves it once at startup and binds
each distinct result; resolution or binding failure stops startup. The advertised
public address remains a numeric IP:port with a matching listener family.

For LAN Browser capture, use an HTTPS reverse proxy with a certificate trusted
by the devices, or use the App's Local-network HTTPS entry. The Rust Server does
not implement the 2.x `TLS_SELF_SIGNED` option. Its standalone loopback HTTP
entry is suitable for a local trial.

Standalone Server serves all frontend assets from its own origin by default
(`PIIK_ASSET_BASE=self`). A CDN in front of it, or of a tunnel server with
`--web-dir`, can cache the content-hashed files under `/assets/`. Cloudflare's
[default cache rules](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/#default-cached-file-extensions)
exclude `.wasm`. To cache these modules, add a
[cache rule](https://developers.cloudflare.com/cache/how-to/cache-rules/) for
`/assets/*.wasm`. Set `PIIK_ASSET_BASE=piik` to serve a local HTML shell
(`index.external.html`) that loads verified files from
`https://assets.piik.tv/<tag>/` for stable releases (`vMAJOR.MINOR.PATCH`).
For a custom mirror, set `PIIK_ASSET_BASE` to an HTTPS base URL without
credentials, query parameters or a fragment (loopback
`http://` URLs are allowed for local testing). Pre-release and `development`
builds stay on the channel’s own origin under `PIIK_ASSET_BASE=piik`. The
server sends `Referrer-Policy: no-referrer` on injected HTML shells and keeps
`index.external.html` inaccessible as a static file. Browsers load verified
scripts (`importmap.integrity`), the entry stylesheet (`<link integrity>`) and
streamed WebAssembly modules (WebCrypto SHA-384 with `wasmSizes` raw byte
limits) from the mirror only when they support integrity enforcement and
writable tab `sessionStorage`. The App launcher and local visits to a
loopback channel skip external mirrors. Missing manifests, unavailable
storage and explicit startup load or integrity failures select the channel’s
own copy. The browser waits for slow scripts and styles. After 10 s, using
the page’s reload button selects the channel’s copy for the next load in
that tab only, if tab storage is writable. WebAssembly still falls back
after 10 s without data. Dynamic CSS chunks, AudioWorklets, APIs, the
`/channel` WebSocket and media traffic always stay on the channel’s origin.
The tab remembers a mirror that failed during startup for that build.
A root page with no query or fragment
can save the failed mirror and build’s opaque key in `localStorage` for
other tabs on the same origin. A change of mirror, build version or hashed
entry files allows a new attempt after any automatic recovery reload. See the
[startup deadlines](../../docs/standards/engineering.md#runtime-lifecycles).
A custom mirror must serve `assets/*` under the configured
base URL (including any subpath) with CORS headers such as
`Access-Control-Allow-Origin: *` and matching file digests. Allow caching
of hashed entry files so the browser can reuse them after verification.

Check `/healthz` locally and through the public origin; the current response is
`piik-channel`. Then verify picture and sound between two devices in a
Server-hosted room. A successful webpage or health response does not prove the
UDP media path. When updating, keep the complete data directory and replace the
executable and its matching Web bundle together;
[deployment and recovery](../../docs/deployment.md) owns the release procedure.

### Piik Tunnel

Piik provides a default optional preset (`https://piik.cc` in the App launcher),
and anyone can run their own `piik-server tunnel` (public `v1` contract) behind
a wildcard HTTPS reverse proxy:

```sh
PIIK_TUNNEL_DOMAIN=example.com PIIK_DATA_DIR=/var/lib/piik-tunnel \
  PIIK_BIND_ADDRESS=127.0.0.1 PIIK_PORT=8789 piik-server tunnel
```

The tunnel server binds `PIIK_BIND_ADDRESS` (default `127.0.0.1`) and
`PIIK_PORT` (default `8787`), raises its open-file limit on Unix, and owns its
own `PIIK_DATA_DIR` (`relay.lock` enforces a single process and `relay.sqlite`
in SQLite `WAL + synchronous=FULL` mode stores `channel(id, key_digest)` and
permanent `retired_channel(id, key_digest)` tombstones—those filenames remain
`relay.lock` and `relay.sqlite` for storage compatibility). Do not share a
`PIIK_DATA_DIR` or listening port with a channel `piik-server`. The tunnel
server ignores `PIIK_WEB_DIR`, `PIIK_WEB_ORIGIN` and `PIIK_OWNER_KEY`, exposes
`GET`/`HEAD /healthz` (`200` `piik-tunnel`, `503` while shutting down) on the
control host (visitor subdomains forward `/healthz` to the connected channel),
and handles no room data or media forwarding. Unless `--web-dir` /
`PIIK_TUNNEL_WEB_DIR` is set, it also ignores `PIIK_ASSET_BASE`.

The current App and tunnel node keep long-lived channel sockets separate
from the transfer budget for HTTP bodies. An older endpoint can still
limit the whole tunnel to 100 concurrent streams, including WebSockets.
Upgrade both ends to remove that constraint. An HTTP 503 from a visitor
origin carries `Piik-Tunnel-Status: busy` only when the node could not
obtain a stream under the publishing endpoint’s advertised limit.

On a visitor subdomain, a `GET` or `HEAD` request to `/healthz` returns
`404` with `Piik-Tunnel-Status: offline` when no App is connected for that
address. The address may also be unknown or retired. Older nodes may omit
the status header. A bare `404` or `503` cannot establish the cause.

Configure `piik-server tunnel` with environment variables (and optional CLI flags):

- `PIIK_TUNNEL_DOMAIN` (required): base DNS domain for visitor channel
  subdomains (`https://<label>.<domain>`; `trycloudflare.com` is rejected).
  The node starts with six random characters and tries longer labels on
  collision. Existing labels keep working. The address identifies a channel.
  Room access still follows its invitation and password settings.
- `PIIK_TUNNEL_CONTROL_HOST` (optional): hostname serving `/healthz` and `/v1/*`
  control routes (defaults to `PIIK_TUNNEL_DOMAIN`, keeping the control host
  isolated from visitor origins by `:authority` / `Host`).
- `PIIK_TUNNEL_PUBLIC_SCHEME` / `PIIK_TUNNEL_PUBLIC_PORT` (optional): advertise a
  non-default scheme or port (`http` is permitted only for `localhost` testing).
- `PIIK_TUNNEL_JOIN_KEY` (optional): admission secret verified in constant time
  against the JSON request body `{"joinKey":"..."}` on `POST /v1/channel`;
  checked only for new registrations (idempotent retries for an existing channel
  key skip the check).
- `PIIK_TUNNEL_TRUSTED_PROXIES` (optional, or `--trusted-proxies <ip[,ip...]>`):
  comma-separated exact reverse-proxy IP addresses trusted for `X-Forwarded-For`
  on registration rate limits (defaults to empty, ignoring forwarding headers).
  The CLI flag overrides the environment variable and walks merged
  `X-Forwarded-For` hops right-to-left, falling back to the direct peer IP on
  malformed values.
- `PIIK_TUNNEL_MAX_TUNNELS` (optional): maximum concurrent active tunnels
  (default: unlimited).
- `PIIK_TUNNEL_REGISTER_RATE` limits `POST /v1/channel` attempts per minute
  per IPv4 address or IPv6 `/64` prefix (default 10). Each IPv6 `/48` also
  shares an aggregate limit of four times that rate. Both limits apply before
  credential or join-key checks.
- `PIIK_TUNNEL_WEB_DIR` (optional, or `--web-dir <dir>`): static Web UI directory
  served directly by the tunnel server for online channels. Use the matching
  `web/` bundle. The tunnel server applies the same frontend checks as a
  standalone Server and uses its own `PIIK_ASSET_BASE` setting.
  When set, static routes (`/`, `/assets/*`, etc.) never enter the tunnel and
  only `GET /channel` (WebSocket upgrade), `/healthz` and `/channel/*` data
  requests reach the connected channel; offline or retired channels still receive
  the `404` offline page. Unconfigured tunnel servers remain passthrough.
- `PIIK_TUNNEL_URLS` (optional JSON array) or repeatable CLI `--tunnel-url
  <[title=|404=]url-or-file>`: fixed operator links and an optional custom
  `404` offline page. Passing `--tunnel-url` overrides `PIIK_TUNNEL_URLS`.
  - **Menu links** (at most `5`): `--tunnel-url "Title=https://..."` /
    `--tunnel-url "./notice.html"` or JSON `{"url":"...","title":"..."}`.
    `title` is an optional single-line plain-text label up to `80` characters;
    when omitted, remote URLs fall back to their target host and local files
    fall back to their filename stem (prefix local paths containing `=` with
    `./` or an explicit directory prefix such as `./docs/a=b.html` so they are
    not split on `=`). Each source may be a remote
    `https://` URL (or loopback `http://` when `PIIK_TUNNEL_PUBLIC_SCHEME=http`,
    with no embedded credentials or control characters) or a non-blank UTF-8
    `.html`/`.htm` file up to `256 KiB` loaded into memory at startup and served
    read-only on the control origin at `https://<control_host>/_pages/<idx>`
    (`no-store`, `nosniff`, `no-referrer`, `noindex, nofollow`, and static
    no-script CSP)—never on `<id>.<domain>`. When configured, these links appear
    at the bottom of the built-in offline `404` page and, in `--web-dir` mode,
    are injected as `<script type="application/json"
    id="piik-tunnel">{"tunnelDomain":"...","links":[{"title":"...","url":"..."}]}</script>`
    into online HTML documents (grouped after Piik's help in **More options** under
    **From the `<domain>` tunnel**, skipping duplicates of Piik’s official help
    or home links and passing no channel, room or invitation parameters). For
    public tunnel servers, include what the service does and how visitors can
    report an abusive channel hostname and time so the operator can run
    `piik-server tunnel revoke <channel-id-or-origin>`.
  - **Custom offline `404` page** (at most `1`): `--tunnel-url "404=./404.html"`
    / `--tunnel-url "404=https://..."` or JSON `{"kind":"404","url":"..."}`
    (without `title`). Local non-blank `.html`/`.htm` files are loaded at
    startup; remote `https://` sources are snapshotted once in the background
    after startup (`5 s` timeout, up to `256 KiB`, `text/html` UTF-8, no
    redirects, with brief retries only for transient startup/transport errors and
    immediate fallback on invalid content) without blocking startup. The custom
    page is returned directly with HTTP `404` (never redirected) without
    appending the built-in link footer.

Control and tunnel endpoints (`v1` wire contract):

- **`POST /v1/channel`:** Authenticates the channel’s 32-byte key via
  `Authorization: Bearer <key>`, reads up to a `4 KiB` JSON body (`{"joinKey"}`
  or `{}`, ignoring unknown fields), and returns `201 Created` (new) or `200 OK`
  (existing key) with `{"origin": "https://<id>.<domain>"}`.
- **`DELETE /v1/channel`:** Authenticates via `Authorization: Bearer <key>`,
  permanently moves the channel’s `id` and `key_digest` into `retired_channel`,
  disconnects any active tunnel, and returns `204 No Content` (idempotent if
  already retired; returns `401` `credential` if a valid Bearer key is unknown).
- **`GET /v1/tunnel`:** Upgrades over WebSocket carrying binary frames up to
  `64 KiB` (non-binary text closes with `1003`; oversized messages close with
  `1009`) for one native HTTP/2 connection (`RFC 9113`) with `RFC 8441` Extended
  `CONNECT` (`:protocol = websocket`) for visitor WebSockets. The tunnel server
  verifies `SETTINGS_ENABLE_CONNECT_PROTOCOL=1` and replaces any existing tunnel
  for the same channel atomically (`GOAWAY` + WebSocket close `4409`), then
  sends `HEAD https://<control_host>/v1/tunnel` (`204`) over that tunnel as the
  one-shot readiness confirmation. Control shutdown emits `GOAWAY` + close `1001`.
- **Errors and backoff:** Tunnel errors use `application/problem+json` (`RFC 9457`)
  with named `type` URIs under `https://piik.tv/problems/tunnel/` (`join-key` `403`,
  `credential` `401`, `retired` `410`, `version-retired` `410`) or `about:blank`.
  Non-`problem+json` HTTP responses (for example proxy HTML pages) are retried as
  transient transport failures. `429` and `503` include jittered `Retry-After`
  seconds. Unrecognized hosts or mismatched public ports return `421`.

Local operator revocation runs on the tunnel host under the same user and
`PIIK_DATA_DIR`:

```sh
piik-server tunnel revoke <channel-id-or-origin>
```

When the tunnel server is running, `revoke` sends the request over a private
operator IPC socket (`0700` `.operator/*.sock` on Unix, SDDL Named Pipe on
Windows) to tombstone the channel and sever active streams; when offline, it
acquires `relay.lock` and writes the tombstone directly to `relay.sqlite`.

Put a trusted HTTPS reverse proxy in front of `piik-server tunnel` with a
certificate covering both `<control_host>` and `*.<domain>` (for example,
Cloudflare proxied DNS with a Cloudflare Origin CA certificate, or Caddy v2 with
Cloudflare DNS-01):

- Forward control routes (`/healthz`, `POST`/`DELETE /v1/channel`, WebSocket
  upgrade on `GET /v1/tunnel`) and all `<id>.<domain>` visitor traffic with the
  original `Host` header, `Authorization` header, HTTP/1.1 WebSocket upgrade
  headers, buffering disabled, and generous WebSocket timeouts (for example,
  `3600 s` in Nginx; Caddy v2 forwards `Host` and WebSockets by default). Note
  that Caddy’s default reload closes active WebSocket connections unless
  `stream_close_delay` or a scheduled maintenance window is used. An external
  `301` redirect on root `GET`/`HEAD /` on the control host must leave
  `/healthz`, `/v1/*` and visitor subdomains intact.
- Only configure `PIIK_TUNNEL_TRUSTED_PROXIES` (for example `127.0.0.1,::1`)
  when the tunnel server listens privately behind a controlled proxy that writes
  or strictly validates the real client IP in `X-Forwarded-For`
  (`piik-server tunnel` reads only `X-Forwarded-For`, not `CF-Connecting-IP`
  directly—for example, copy `CF-Connecting-IP` or enable strict
  `trusted_proxies_strict` in the proxy).
- The tunnel or its proxy terminates visitor TLS. The node forwards channel
  requests to the host App over HTTP/2. With `--web-dir`, it serves static
  files locally. Downloads can continue while they make progress. See
  [runtime lifecycles](../../docs/standards/engineering.md#runtime-lifecycles)
  for blocked writes before and after WebSocket upgrade and the reply
  deadline after a backup restore or room copy upload.
  `VisitorGuard` checks exact `:scheme`, `:authority`, optional `Host`,
  and optional `Origin` against the channel’s visitor origin, rejects
  `Connection`-nominated `Origin`/`Host`, and strips `Cookie`/`Set-Cookie`,
  hop-by-hop headers, and edge/forwarding IP headers in both directions.
  In `--web-dir` mode, data requests require same-origin non-navigation Fetch
  Metadata (`Sec-Fetch-Site: same-origin`, non-`navigate`, `Sec-Fetch-Dest:
  empty`, or a non-HTML `Accept` header when Fetch Metadata is absent), and
  tunneled non-101 HTTP responses enforce `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src
  'none'; sandbox`, reject `3xx` / non-`identity` encodings / HTML or active
  content types with `502`, normalize backup `Content-Disposition` filenames
  (`piik-channel-backup.zip` / `piik-room-backup.zip`), and never replay failed
  restore requests.
- HTML navigation to an unknown, offline or retired subdomain returns a
  `404` offline page (`Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
  `X-Robots-Tag: noindex, nofollow`): by default a five-language page matched to
  `Accept-Language` (`Vary: Accept-Language`) with a strict SHA-256 style and
  reload-button script CSP (preserving any `?query#fragment` invitation link),
  or the operator’s `404=` HTML with a strict no-script, no-external-request
  CSP. Because neither `key_digest` nor its tombstone is ever deleted, never
  roll back `relay.sqlite` to an older snapshot that would revive a retired
  channel key or label.

## Local App Link

The `piik-app` entry uses the same App button, local approval page and
saved-channel controls as the shared Web interface.
Its own local channel defaults to port 8787 and retains the successfully bound port
across restarts. **Port** in the startup settings selects another port before
the channel starts. An occupied port reports an error instead of silently choosing
another. The loopback HTTP entry and Local-network HTTPS entry use this port;
the separate App management/discovery listener is not a server forwarding endpoint.
Changing the port retains App-hosted rooms but changes the web origin. Browser
identity, preferences and cached files remain associated with the old address.

Build the App with its bundled Web files. The page checks local App
compatibility at discovery, before approval. See [versioning](../../docs/standards/versioning.md#extending-interfaces).

Native reports its current endpoint and readiness over the approved App
connection. The page uses that endpoint for its routing helper and App indicator,
and rebinds it after recovery while retaining the existing control connection.

Build the frontend and start it:

```powershell
npm ci --prefix site/docs
npm run build:web
$env:PIIK_APP_WEB_DIR = (Resolve-Path build/channel-web).Path
$env:PIIK_CLOUDFLARED = "cloudflared"
cargo +1.91.0 run --manifest-path crates/server/Cargo.toml --features capture --bin piik-app
```

On Windows, the App opens the shared interface in its own window using the installed
system WebView. Window controls belong to the shell; rooms, media and web address approval
keep their existing owners. Right-click the main title bar and choose **Hide to tray**
to hide the main window while your current activity continues. The Piik notification
area icon opens the same window and its menu offers **Open Piik** and **Quit Piik**.
Closing the main window follows the saved close preference. **Quit Piik** stops the App and its child windows.
Choose **Switch to browser mode** from the Windows tray menu or **Open in browser**
on the launcher error page. The App stays in the notification area when available.
Its icon then opens the launcher in the browser.
A second graphical launch using the same data directory activates the running
window or reopens the browser launcher while the tray manages the session.
Passing `--browser` or starting without a working WebView keeps the terminal
entry. Other desktop platforms use the browser.
The launcher and saved startup choice work in either interface.
Windows microphone and camera requests use a Piik permission window naming the
requesting web address. Allow is remembered by the system WebView profile for that exact
origin and permission kind, including microphone changes and later visits.
Rejecting, closing or pressing Esc denies only the current request. Closing the
requesting window cancels its pending requests without saving a denial.
In the launcher, open **Channels** and choose **Manage** for a channel
to review its bookmark, App access and startup preference. A connected
page also offers **Review this channel’s App access** under **App**.
A fresh App profile starts
with one ordinary bookmark for `Piik Demo` (`https://demo.piik.tv`) without automatic
approval or startup; removing it does not restore it. Bookmarks store a
channel address and optional name separately from device approval. Editing or
removing a bookmark does not grant or revoke access. A changed invitation address
can be updated manually; saved bookmarks contain no room invitation key.
The launcher checks the public Piik marker before saving a new or changed
address unless that exact origin already has App approval. A saved bookmark can
be renamed offline. Saving a bookmark never skips verification when opening an
external channel. An unavailable channel can be retried. In the Windows workspace,
external links open in the system Browser. The webpage player accepts ordinary media sites.

From a Browser page, **App → Open in App** finds a running native-window App
and opens its local confirmation page. Passing the invitation does not transfer
the Browser's identity or approve its origin. Confirming **Open** verifies the
channel and grants that exact origin before navigation. Opening a different
channel ends the old page's personal activities and Browser-hosted rooms;
App-hosted rooms continue. Room links within the same channel retain ordinary room navigation.
The star remains available when a channel fails to load. In browser mode,
open **Channels** in the launcher to manage saved channels.

The launcher and the channel's App control show release notes and update notices.
Follow the download link to get a newer release. See
[App downloads](../../docs/standards/versioning.md#app-download-and-installation) for package sources.
An external channel's startup choice opens its fixed address. Selecting startup on the current
App-owned channel saves its launch selection: the next App run starts that mode and
enters the new ready owner address, rather than reopening an expired invitation.
Ownership follows the running App's exact local and invitation origins, not a
hostname pattern. This preference grants no access to the web address or capture permission;
its launcher checkbox clears it, as does revoking its current origin.
The shared launcher offers **Public access** (**Automatic** or **Your own**) and
**Local network**. Local uses a temporary certificate on the selected IPv4 or
IPv6 address, including a virtual-LAN adapter. See
[browser certificate warnings](../../docs/guide/troubleshooting.md#if-the-page-shows-a-local-https-certificate-warning)
for LAN invitations. To join a friend’s channel, paste the full link into
**Open a channel or invitation**.

Under **Public access → Automatic**, choose between
**Piik Tunnel** (prefilled with `https://piik.cc` until another tunnel server
is used, or set to a self-hosted `piik-server tunnel` with an optional join key)
and **Cloudflare Tunnel** (a temporary Quick Tunnel). **Public access → Your own**
accepts an HTTPS web origin for an already configured reverse proxy, such as
frp. Forward that proxy's HTTP and WebSocket traffic to the displayed
**Local forwarding target**, not the separate App management port. The address
must be a web origin without a path, query or invitation fragment. TLS and the
proxy remain operator-owned; frp's
[HTTPS-to-HTTP example](https://gofrp.org/en/docs/examples/https2http/) describes
that proxy side. No frp process or credentials are managed by Piik.

In public access mode, the local owner entry opens on loopback and remains
available while the public address is acquired, replaced or withdrawn. The
local entry and current exact public origin reach the same room authority.
Current room invitations use the public origin when available. In **Temporary
tunnel** (`Cloudflare`) mode, the launcher can check reachability from the
network running the App or request a replacement. A failed check reports
reachability without withdrawing the address. Tunnel process exit or replacement
withdraws the old public origin while local rooms continue. In **Piik Tunnel**
mode, once the tunnel is active, the App runs a non-blocking `/healthz`
reachability self-check (`verified`, `different_channel`, or `unverified`)
without delaying publication or disabling copy. If the App gets no HTTP response
and the tunnel stays connected for another minute, it checks once more.
An HTTP error, including a rate limit, ends the check. Automatic startup saves the
selected mode, provider and tunnel server (never persisting or echoing
`tunnelJoinKey`), or any configured existing address. An existing address
requires its own device approval. This HTTP/WSS entry carries web and signaling
traffic.

Piik App serves its own Web files in every publication mode by default.
Set `PIIK_ASSET_BASE` explicitly to opt into a mirror. A tunnel node running
with `--web-dir` supplies its own Web files to visitors and controls its own
asset settings.

Select **Change settings** on the launcher while the channel is running.
Viewing or cancelling leaves it running. Select **Restart channel** and confirm
to apply changes. This interrupts calls and shares. The App starts the channel
again automatically and keeps the draft for retry if startup fails.
If the tunnel operator requires a join key, enter it when the node asks and retry.

The App keeps one registration per tunnel server in `app.sqlite`, under
`relay:<server>`. It includes the channel identity, generated key and assigned
origin. Keep backups private. Stopping the channel or changing modes leaves the
fixed address available for separate revocation in the launcher. The launcher
also offers **Revoke address** when the saved address belongs to a different
channel. A transient disconnect during automatic reconnection preserves a fixed
address already published by this channel. A saved URL alone cannot publish it.

While the channel runs through Piik Tunnel, **Get another address** in the
local launcher submits `replace` to `POST /api/app-launcher/tunnel`.
The running channel must own the registration on the selected server, and the
supplied URL must match the saved address. Channel control connections cannot
request replacement. The App first saves `retiring: true` and `replacing: true`,
then stops the old tunnel and requests revocation. The launcher keeps the URL
for retries. Channel control events omit the URL during retirement.

The App accepts a DELETE response of `204` or an explicit `401` with the
`credential` problem type. Until confirmation, it retains the pending operation
and retries revocation on restart. After confirmation, the App saves a fresh
key without a URL before requesting a new address. Registration resumes with
that key when the same channel runs through that server. A lost registration
reply can therefore be retried without allocating another address. Public access
is interrupted during replacement, and the server may require a join key.

A confirmed standalone revocation or a permanent `retired` or `credential`
rejection of the current registration leaves it `Paused`. To request another
address, choose **Get a new address** (`renew`) while running in Piik Tunnel
mode.

If another device replaces the active tunnel (WebSocket close `4409`), the
displaced App stops reconnecting and offers **Use here** (`retry`). If a tunnel
server rejects `v1`
(`version_retired`), the App shows the update guidance without retrying. Backoff
resets after `60 s` of stable tunnel operation and uses full jitter with
`Retry-After` honored. The launcher diagnostic snapshot records the link state
without its URL or key. See the
[App guide](../../cmd/piik-app/README.md#public-access) for tunnel states,
revocation and what visitors keep when the address changes.

The development command explicitly selects `cloudflared` from PATH;
`PIIK_CLOUDFLARED` can instead name an installed executable.

The App locates its resources relative to the executable, independent of the
working directory. For a portable build, copy `build/channel-web/` to `web/`
beside it and put `cloudflared` in `runtime/tunnel/` (`cloudflared.exe` on Windows).
The macOS bundle uses `Contents/Resources/web/` and `Contents/MacOS/cloudflared`.
The two overrides above take precedence in both layouts.
Use the shared [packaging entry points](../../docs/deployment.md#build-host).

Both modes start one domain with a local owner entry and a separate advertised
invitation entry. Each navigation from the local launcher uses a short-lived,
single-use ticket for the existing owner identity. The private bootstrap seed
stays in the domain; reconnect uses the personal credential returned on entry.
Neither the LAN nor public listener exposes App approval or control. Returning
to the launcher reopens the same running domain. Startup continues if that page closes;
a failed attempt releases its resources before the next retry.

In a channel, select **Connect App**. If prompted, choose **Open approval page**
and review the channel address on the local page.
New rooms then use the App's SQLite storage. The create-room form names the
current hosting runtime. Existing Browser rooms remain in their pages and are
not migrated; a remembered App preference cannot prevent Browser hosting when
the App is absent.

Discovery targets the requested listener, then uses the tab's launch port when
the caller has no target. A selected port never falls back to another process.
With neither port set, Piik checks the discovery range in parallel. If the
first compatible listener needs approval, the approval action is available
immediately. Another compatible App already authorized for this site can
connect until the user starts approval. Browser capture remains available.

An explicit connection can ask for local-network permission. Automatic checks
skip discovery when the browser reports pending or denied permission. The main
WebView2 window can still contact its own launch port on a pending result.
Loopback pages and browsers without a permission query use ordinary discovery.
The browser or caller can cancel outstanding requests. Piik sets no overall
discovery deadline. A failed fetch alone cannot identify a permission denial.

**Start sharing** reuses the product source picker for Browser capture and the
App's available sources, with small Native window/display thumbnails. Closing
the picker cancels its pending thumbnails. On Windows, the App runs source
discovery and each thumbnail in separate short-lived processes. If a worker
exits unexpectedly, the picker keeps its selectable sources and stops asking
for more thumbnails until the next source refresh. A window that closed
normally only loses its own preview. App capture publishes through that same Native participant;
the selecting page previews it as an ordinary subscriber. Stopping the share or
closing its page stops only its captures, not its hosted rooms. Native capture
uses the shared quality and codec settings, with optional source audio.
The [Native participant](../native/README.md) owns platform capture, shared encoding and
adaptation; [TODO](../../docs/todo.md) tracks its remaining integration.
Browser capture retains its existing behavior.

Approval covers room hosting and local window/screen capture and belongs to an
exact web origin. Opening a verified Piik invitation or channel through the App
grants that origin before navigation; its first page load can connect without
another approval. Ordinary Browser visits still require approval for the web address.
The discovery response advertises the service, protocol version, port,
local approval URL and window navigation support. The authorized health
response supplies the process token and build identity.
The token never appears in launch or room invitation URLs. Native verifies the
Browser account through its authenticated channel identity before opening its room data.
Each approved origin owns a separate local namespace; replacing a tunnel origin
does not silently grant access to data associated with an earlier origin.

Launcher management reads require the page's same-origin
[Fetch Metadata](https://www.w3.org/TR/fetch-metadata/#sec-fetch-site-header).
A missing Origin alone does not authorize a launcher read. This browser request
context is separate from the approved-origin App APIs and their process token.

Closing the page ends its personal calls and shares, while App hosting continues.
Revoking approval for a web address stops App hosting and control connections for that address,
preserves its saved rooms and leaves other channels running. Reapproving the same
address reuses its data; returning with the same domain account restores its rooms
without restarting personal activities.

The App's own local entry is approved for its current runtime. `app.sqlite` retains
approved origins, startup settings and the local permission namespace.
`domain/channel.sqlite` owns the channel's identity from creation onward,
user credentials, owner key and directory; room databases stay under `rooms/`. A new local
port or public tunnel address does not select another copy of those rooms.
External channels retain their separate exact-origin approval boundary.
App shutdown retires its Native hosts before the domain and tunnel. A local-domain
failure leaves hosting for unrelated approved addresses alone. In a terminal, Ctrl+C
requests normal App shutdown.

The Browser entry and WebView fallback offer a full-screen terminal when stdin
and stderr are terminals. The key bar shows the available single-key actions.

- O opens the launcher. S opens the channel once it is ready.
- C copies the primary entry address on the main screen and redacted details
  in the log view. Terminals using OSC 52 decide whether to accept the request.
- L opens the details and recent logs. F filters for warnings and errors.
  Scroll with the arrow or page keys. Esc or L returns to the main screen.
- D saves an App report in the App data directory's `diagnostics/` folder.
  It is available in the log view and on the main screen during a failure or fallback.
- Q or Ctrl+C requests shutdown. If quitting would end sharing or leave rooms
  unavailable, Y quits, A quits and stops asking, and N or Esc keeps the App running.

The screen shows the build, actual startup state, local/public addresses, any
WebView fallback cause and a failed start in the launcher's words with full
wrapped technical detail, next-step guidance and recent sanitized diagnostic logs.
It reads the existing launcher projection once per second and redraws in place
when what it shows changes. On exit the terminal gets its previous contents back,
followed by the last state, any failure, recent error logs when troubled and the
path of a saved report. Channel configuration and room actions remain in the Web UI.

Displayed addresses exclude query/fragment credentials; copy private invitations
from the room UI. The interactive terminal speaks the console language saved with
the App, otherwise the system's (English or Chinese); in plain output, channel
event messages follow the launcher's language. Redirected streams, TERM=dumb and
NO_BROWSER keep plain output with no input reader. The ordinary Native window
also creates no terminal reader.

The App uses the platform's local application-data directory under `Piik/channel-app`.
`PIIK_APP_DATA_DIR` selects isolated development data. One process owns
that directory. `PIIK_APP_PORT` may select a loopback port instead of the
normal discovery range; a launch URL can supply the non-secret `piik-app-port`
query parameter. The selection survives reloads in the same tab when session
storage is available. A fresh App launch replaces it or clears it if the new
launch supplies no valid port. `PIIK_APP_WEB_DIR` selects the built frontend,
and `PIIK_APP_NO_BROWSER=1` (also `true` or `yes`) suppresses browser opening for automated checks.

## Local OBS input

The [sharing guide](../../docs/guide/sharing.md#share-from-obs)
gives the OBS steps. This input is local to the App's computer and works with
either **Local network** or **Public access** mode. The receiving page, room admission
and ordinary viewer routes remain the existing owners.

Configure input picture and sound in OBS. Piik retains automatic delivery
adaptation without treating its capture presets as OBS's encoding limits.
Selecting OBS prepares a local input. The source picker owns this permission
until the user starts sharing. Leaving the tab or dismissing the picker first
revokes the unused permission. Starting the share transfers it to the page
and allows the first complete picture to be published, including one already
received. Closing the settings panel leaves the connection active. Stopping the stream in
OBS ends that picture but retains the input connection. Viewers who keep the
waiting picture open automatically rejoin when the same share returns.
**Stop sharing**, closing the controlling page, or losing room
authority revokes the connection and joins its receiver. Credentials stay in
memory and are not part of room history or backups.
When switching an existing share to OBS, **Cancel OBS input** cancels the
pending replacement and preserves the previous source until a switch commits.

The shared Native capability controls availability. Android lacks the
received-video adaptation used by this input and does not expose this choice.

On Linux, Piik also offers a local-interface media address for OBS packages
whose ICE backend omits loopback addresses. The socket accepts only traffic
arriving through Linux loopback; the input stays on this machine. FFmpeg WHIP
remains supported. [Verification status](../../docs/verification-status.md)
records which OBS packages and platforms have been exercised.

To check another Linux package, open OBS input in Piik and keep the sharing
page open. In OBS on the same computer, select WHIP, copy the endpoint and
bearer from that page, and stream a moving scene with audible sound using H264
and Opus. Have a second room participant watch and listen. Stop streaming in
OBS, confirm the picture ends, then restart with the same settings and confirm
the viewer sees and hears the new stream without selecting **Watch** again.
Repeat with the viewer closing the waiting picture. Playback should now wait
for the viewer to select **Watch**. Record the OBS package and
version, whether its log reaches `Connected`, and the viewer result for each
start. Keep the endpoint and bearer out of the report.

## Watching video together

The [sharing guide](../../docs/guide/sharing.md#watch-a-webpage-video-together)
gives the steps. If preparing an embedded player is unavailable, the explicit
App webpage entry remains available. A hidden embedded player pauses locally;
**Play on this device** returns it to the shared position. With App forwarding, the App sends the original encoded bytes through the room's peer paths;
the [website verification record](../../docs/verification-status.md) records current limits.
The sharer controls play, pause, position and speed. Each viewer controls local
sound and can stop watching independently.
When an HLS source offers multiple audio tracks, playback settings let each
participant choose their own audio without changing the shared progress.

When the selected player exposes an independently usable media address, Browser
viewers load it directly from the source. If direct playback fails, viewers can
choose **Open webpage and select video** in a supported App and pick the player
there. Each viewer signs in on the website if needed.

Playback state travels through the room's signaling connection. Direct viewing
does not need a peer media path. The sharer can also choose **Share settings →
Forward original video**, select a readable file, HLS or DASH source, and explicitly
enable upload. Viewers then choose **Receive from sharer** to use the room's
existing peer paths and consume the sharer's upload capacity. Compatible MP4,
HLS and DASH sources use the Browser's Media Source Extensions, including on the
App's local HTTPS entry. Other native-playable files require an origin where
the Browser permits Service Workers. Stopping forwarding leaves the webpage
and synchronized viewing activity open.

Forwarding currently supports finite media files with byte ranges and standard
HLS VOD playlists, including variants, separate audio and initialization segments.
Clear static DASH manifests support explicit video/audio selection and byte-range
indexes. The viewer still needs a compatible decoder. Live HLS uses complete
segments with program date-time anchors, including those published by low-latency
sources. Partial-only windows, HLS delta updates, dynamic DASH and DRM playback
are outside that forwarding support.
Closing the sharer's source window, changing its selected media, or ending the
share ends the activity; closing a viewer's window only ends that viewer's watch.

## App diagnostics

The App service keeps a bounded technical history in process memory on desktop
and Android. Restarting the service in the same process preserves it. Choose **More options → Report a problem** on the local launcher and select
**Export diagnostic report** to download an App ZIP.
The terminal also provides App export. The ZIP includes build metadata, recent
events and the latest stages of up to 256 connection pairs.

The App keeps session checkpoints under the profile's `diagnostics` directory.
It contains the build, start time and most recent 128 connection stages, capture
configuration changes, capture catalog failures, picker stages and worker exit codes,
page/control retirements and sanitized warning/error causes with their source locations.
Updates run once a second when these facts change. Each checkpoint fits in
128 KiB; older entries are trimmed with an explicit count while the retained
WebView exit, latest failure, selected path and connection success remain.
Clean runs with no relevant events are discarded. The next start rotates
the checkpoint to `previous-session.json`, included by default in the ZIP.
The local launcher and terminal automatically include up to nine previous
runs. Linked exports retain the latest run only. The current and retained checkpoints total
at most 1.25 MiB. Selected endpoint addresses stay local unless the user
turns off **Redact**. Changing `PIIK_APP_DATA_DIR` selects an
independent history: return to the original profile to export its record.
The recorded outcome distinguishes a service or window error, an observed
panic that unwound, and an unconfirmed exit. An abrupt process exit can lose the
events since the last write. Recording begins after the profile lock is acquired;
configuration and capture-runtime failures before that point have no checkpoint.
If startup cannot reach the launcher, retain the displayed startup error and the
profile's existing diagnostic files; the export controls require a running App.
Android writes the same session checkpoints under its profile's `diagnostics` directory, isolating each service start in the same process while retaining in-process history.
WebView player exits appear as page events.

UDP send failures are summarized against the most recent ICE path observation,
separating other candidates and unresolved paths without retaining endpoint addresses.
Windows shared-sound configuration records distinguish default-output, process-tree
inclusion and process-tree exclusion, with the selected and Native process IDs.
They contain no window titles, program paths, device identifiers or audio samples.

Developers can set `PIIK_DIAGNOSTIC_PROBES=1` before starting the App to sample
Windows window-loop queue delay. The maximum reports sampled delay. Timer
granularity affects the interval, and one in-flight probe bounds the backlog.

Each Browser page keeps up to 512 events per kind and 8 MiB of event data in
memory until reload or close. Open **More options → Report a problem** and
select **Export diagnostic report** to collect recent history and sample current media and
connections. With a linked App, a local launcher page collects an App ZIP scoped
to the approved requesting origin, includes `page-report.json`, and uses the
WebView or Browser download flow. The requesting page receives the outcome,
not the archive or a download URL. Canceling stops collection without starting
a page-only download. Without a linked App, the Browser downloads a page JSON.
If collection or download fails, you can retry the combined export or choose
**Save page report only**. If the App does not reply, the control
offers the page-only export after a wait. The page report
is available from `await window.__PIIK_DEBUG__.export()`. The default history
includes numerical long-frame events and configured ICE service failures.
Developer mode (`?debug=1`) adds animation-frame gap sampling, raw statistics
from existing samplers and cleaned error details. Requested statistics can
include addresses and technical identifiers. Review reports before sharing.

On Windows, `capture-frames.json` lists active window and screen captures by
an anonymous number. Compare two reports from the same App process to see how
many capture callbacks arrived, how many frames the capture rate limit skipped,
and how many raw frames entered the encoder pipeline. The encoded access-unit
count covers all encoder outputs attached to that source. Counting starts with
the capture. When the source ends, its final counters appear under the same
number in `events.ndjson`.

`video-admission.ndjson` keeps the latest 8,192 SDK samples across video outputs
and RIDs. Each sample gives the cumulative number of complete access units
accepted by that sender queue, the sample time and the output age. The pair
alias joins the connection record. A new output starts a fresh count even when
it reuses a MID. Retirement writes the final count to `events.ndjson`. Network
transmission, decoding and presentation use their respective measurements.

For each output and RID, `last_submitted.last_known_dimensions` gives the
latest known encoded width and height at SDK admission. A later blocked frame
leaves this sample intact. `last_submitted.encoding_origin` describes this hop.
`supplied` means the output used an existing source encoding, `capture_derived`
means a separate encoding from local capture, and `transcoded` means the App
decoded and re-encoded video. Missing or null fields mean unknown. Compare
with the viewer's playback measurements to see what reached the screen.

Within one output and RID, `submitted_h264_idrs` counts confirmed H.264 IDRs,
their payload bytes and adjacent pairs accepted by the SDK. A pair can span
sample boundaries, a pause or a change of encoder. Compare successive samples
to identify bursts. A missing field in an older report means the count is unknown.

Pair preparation records its existing stages and terminal outcome. A single
check summary also records opened and primed pool sockets, sent checks and
search targets, Ready sent and received, and a matched authenticated reply.
Cancellation exports the counts reached so far. Pair aliases correlate the two
reports without recording addresses, ports or credentials. These preparation
facts do not establish which path ICE ultimately selected.

The linked page receives current preparation observations over its authenticated
local App connection. Waiting views and connection details share these observations:
attempting, prepared, selected by ICE, or unsuccessful. ICE selection comes from
the transport engine's observed candidate pair. Room bindings and media-flow
references determine which picture or voice the observation belongs to; retiring
the connection or its authority clears it. Playback retains its own receive,
decode and presentation evidence.

## UI previews

The room layout defaults to **Minimal**. Choosing **Full** or **Minimal** in the
channel menu saves the preference immediately for this browser origin.
Older invitation links still work and leave the saved choice intact.

Open `/__tooltip-preview` on the Vite service for the shared controls catalogue,
including room management, invitations, App connection and error states.
`/__tooltip-preview?channel-room` renders the production room view with local
sample data. Add `&layout=minimal` for the minimal view, `&screens=4` for multiple pictures, `&no-rooms` for first-room
creation, or `&empty-chat` for an empty conversation. `&fails=pause` rejects
the pause action, `&unnamed-guest` opens the first-name prompt, and `&host-media`
enables media cleanup under **Personal settings → Storage**. These use the production controls.
`/__tooltip-preview?channel-entry` shows the current first-use controls with local
sample state; it does not change actual saved preferences.
`/__tooltip-preview?channel-integrations` presents the text-client example and
the shared OBS settings with inert values. It does not connect an API or start a media input.

These previews use the current shared components without a Rust service,
real capture or network permissions. Sample actions change preview state only;
use the normal channel page and App to verify admission, persistence and media delivery.
The guide-image generator uses the same component catalogue.

## Rooms, conversation and media

A channel contains rooms. Users allowed to create rooms manage their own rooms
as room owners (房主). The channel operator maintains channel metadata and backups
and can remove any room from the channel, including private or offline rooms.
To read or moderate a private room's history in Piik, the operator must first
be admitted. Users can share independently of maintenance or room ownership.
Room admission permits
chatting, voice, sharing and watching without separate role groups. Public rooms
are open to channel users. Private rooms require a room invitation or password, and hidden rooms do
not appear in an unauthorized user's directory. Changing a password or invitation
controls new admission; existing grants require explicit revocation.

Messages have a confirmed order within their room. The room store retains
confirmed history and loads pages of up to 50; it does not automatically discard
old messages. The interface keeps a reading window of up to 1,000 messages and
lets readers move through earlier pages or return to the latest messages.
Each message supports 2,000 Unicode characters. Text and attachment metadata share the 1 MiB serialized message limit.
Authors can edit text and mentions. Replies show the current target or a
deletion marker.
Text supports Markdown emphasis, lists, quotes, links, inline code and fenced code
blocks with a copy action. Formatting preserves the saved message and confirmed
mention identities; code remains literal and message HTML is not executed.
Room history keeps a [bounded static thumbnail](../../docs/research/channel-storage-and-identity.md#retained-files-and-images).
Original pictures and animations come from a readable local copy or the sender’s file source.
Read pages and drafts stay in memory; refreshing retrieves history from the room host.
There is no separate offline history database or peer history replication.

Browse rooms without moving an existing call, share or subscription. Join voice
from the personal activity area. Microphone mute controls your outgoing room
voice; deafen controls local listening. Their attached volume menus adjust
microphone and total listening gain from 0% to 200%, using the existing local
preferences. Joined rooms share one microphone capture. Multiple users can share simultaneously.
Watch selected pictures in an equal-weight grid or focus one picture with the
others in a thumbnail strip. Short windows use a picture selector in place of
the strip. Chat and the user list open as companion surfaces; narrow layouts
switch surfaces instead of squeezing them beside the picture. These presentation
choices do not implement media layering or a new quality policy. Local previews
stay muted, including another page watching a source from the same verified local
App endpoint. Only the selecting page retains capture controls. Closing a page's
App control connection does not make that still-local source audible.
Pausing a player does not stop forwarding its source.
Start sharing from the selected room's header. Once active, source selection and
picture/sound settings belong to that share's card; changing the room selection
or focused picture never retargets those settings to another publication.

In the accepted model, reading and writing conversation require the domain
connection and current room host, independently of ICE. Domain Join/Welcome
apply the [versioning rules](../../docs/standards/versioning.md#extending-interfaces).
Each speaker, screen publication, file and forwarded webpage activity selects
paths on confirmed connections within its authorized room graph. An eligible
participant can forward voice without joining or hearing the call.
Leaving the room view ends reading, while active media and necessary transit remain.

Each media flow has a lifetime separate from its publication and shared connection.
Unwatching and watching again creates a new flow; late readiness or failure reports
from the retired flow cannot change the replacement or close a shared transport used by another activity.
Each active picture-preparation attempt has 20 seconds to deliver its first frame,
even on an already connected path. If it expires, the same plan tries another
available path. A downstream hop waiting for its upstream does not spend that
window early. This media timeout keeps unrelated pictures, voice and their physical connections.

Each screen keeps its own distribution plan. Startup reuses eligible confirmed connections,
including required non-viewing transit. If those paths cannot carry the picture,
the same plan seeks an alternative through the source or ready media relays.
The plan may prepare a direct source path for a leaf or an internal relay while
retaining playback; the
[convergence rules](../../docs/research/channel-network-design.md#start-on-existing-paths-then-converge)
decide when the room commits that branch. Players adopt their existing candidate elements and source sound, preserving
volume and pause. Candidate failure, changed viewing demand or expiry keeps the
required old paths; view toggles do not restart spent attempts.
Compatible data and media flows reuse physical peer connections. A relay can stop
watching while continuing to serve downstream viewers; its transit ends when that
demand ends. A failed DataChannel repairs its room paths without closing healthy
media on the same connection. Stopping one share keeps unrelated received and
forwarded media alive. Browser relays can decode and re-encode. The Native
participant forwards encoded Opus, VP8, H264, AV1 and HEVC, and publishes App
capture through those same plans. [Server forwarding](#server-forwarding) uses
the same publication plan according to `PIIK_SERVICE_TRANSIT` (`off`, `auto` or
`required`). WebRTC owns ICE and congestion control.

A signaling interruption preserves working media under the channel's
[session lifetime](../../docs/research/channel-network-design.md#activity-and-lifecycle).
A resumed endpoint retains its committed media and resumes unfinished negotiation
on the same connections. Refused admission or a new session releases the old
resources. Offline stop, unwatch and leave take effect locally and are reconciled
on reconnect. Browser source pause and local voice mute/deafen also apply while
reconnecting.
Pausing an App-produced picture requires domain signaling; stopping its capture
uses the separate App connection.

### ICE server configuration

In **Local network** mode, the App advertises only its own STUN listener on
the selected network, even when `PIIK_ICE_SERVERS` is set.
In **Public access** mode and on a standalone Server, public STUN services
are the default. Set `PIIK_ICE_SERVERS` to a JSON array to replace that list
or to `[]` to disable configured ICE servers for isolated loopback checks.
Omit the port to use the service default or specify a port from 1 to 65535.
Port zero is invalid. Native counts repeated URLs with identical credentials
once against its lookup limit.
The channel sends the configured URLs and credentials to Browser and Native
endpoints when they join. Use participant credentials issued by your TURN service.
The local checks do not establish a public-NAT success rate or reliable
background Browser service.

The following example is for source builds with Native TURN over TCP/TLS. If you
already have a TURN service reachable from the network that blocks outbound UDP,
set `PIIK_ICE_SERVERS` to the JSON below. Set it in the desktop App's
process environment before starting App in **Public access** mode, or in the
Server's service environment before restarting Server. Use the hostname, port
and participant credentials from your TURN service, then have participants
reconnect and retry from the affected network.

```json
[
  {
    "urls": ["turns:turn.example.com:443?transport=tcp"],
    "username": "<TURN username>",
    "credential": "<TURN password>"
  }
]
```

`turns:` with `transport=tcp` uses TLS over TCP from the client to the TURN
listener. The certificate must be trusted and match the hostname. A plain TCP
listener uses `turn:` with `transport=tcp`. The TURN service still allocates
UDP relay addresses, which must be reachable from the other endpoint's selected
route. See [TURN URI syntax](https://datatracker.ietf.org/doc/html/rfc7065#section-3)
and [TURN transports](https://datatracker.ietf.org/doc/html/rfc8656#section-3.1).

## Saved data and files

Saved data belongs to its domain or room runtime. Server defaults to
`data/channel.sqlite` beside its executable. `PIIK_DATA_DIR` chooses a
different real directory; point it at an existing source-run directory to reuse
that data. Only one running instance can use a channel data directory at a time.
After it shuts down, another instance can reopen the same directory.
The domain checkpoint stores catalog summaries, identities and its
owner admission key. Both the Domain and Room SQLite databases run in `WAL` mode
with `synchronous = FULL`; while an active read snapshot is held, truncating and
reclaiming old WAL frames may wait until that snapshot finishes (and closing or
reclaiming an explicitly busy WAL reports `wal_checkpoint_busy` without deleting
untruncated WAL files). Room files under `rooms/<domainId>/<ownerId>/`
store each room's policy, grants and confirmed history. On restart, the Server reopens
existing files without creating default rooms. A new App channel starts with an
empty room list. Users create rooms through the shared interface. A domain-only
import leaves directory entries without room data unavailable.
Existing room names and policy are not overwritten. The Native
endpoint authenticates with that domain's saved owner key and restored owner identity;
it does not create a new user on every service start.
Browser-owned room policy and history stay in that Browser's IndexedDB; the
domain retains only its directory summary. Messages
commit individually: their room order, send identity and attachment descriptions
are saved in one transaction before confirmation or distribution. A retry returns
the original confirmed message without rebroadcasting it, including after restart.
Storage failure leaves the send unconfirmed and preserves existing records.
User credentials are stored as digests, and room passwords as password hashes.
The room owner retains a private invitation's digest and recoverable key so it
can read the current link. The channel's bootstrap key is private hosting data.

Restoring a channel keeps the last accepted copy of each matching room.
Rooms without a matching local record stay offline until their creators
restore them separately. See the [storage reference](../../docs/research/channel-storage-and-identity.md#backups)
for the channel and room backup formats.

**One hosted room is offline.** If the Server cannot read a room database, or
two files claim the same room, that room may be unavailable while other rooms
stay online. Keep the original files and ask the channel operator to check the
Server log. If you have a room copy, you can import it as a new room from
**Create room**.

**Server stops with `unsupported_room_storage_layout`.** An older room database
sits directly under `rooms/`. Keep the original data directory and use the
build that created it to export supported room backups. To start an empty channel,
use a separate directory via `PIIK_DATA_DIR`.

For other unsupported private stores or archives, keep the original and open
it with the build that created it. To start an empty App channel, choose a
separate directory with `PIIK_APP_DATA_DIR`.

The current channel operator's personal credential authorizes `GET` and `PUT` on
`/channel/backup`. The App or Server service validates the complete
archive, stops its Native operators and waits for them to exit, replaces the domain checkpoint
and retires old connections. Server bootstrap and the App owner entry then use
the restored owner key. HTTP entries, tunnels and STUN retain their service lifetime;
neither room histories nor participant retained files belong in a domain archive.

Through an App's tunnel address you can restore a backup of the same channel
and owner. The tunnel stays connected to return the restore result. To replace
the channel or its owner, use the local channel on the hosting device. A tunneled
request for that replacement returns HTTP 409 before the App stops any hosts.

Room settings → Records separates personal text export, a full room backup and
a room copy. The room creator can use both archive actions when Server hosts the writer.
A room backup exported by a creator other than the channel owner carries that
creator’s sign-in credential (`ownCredential`); backups exported by the channel
owner (or when channel ownership is unknown) omit it. Keep room backups private
and share a room copy instead. Restoring a backup onto an existing room keeps
the room’s current access permissions (`access`, `hidden`, `grants`,
`invite_key`, `password_hash`) while applying the backup’s settings and chat
history; only importing onto a host with no existing copy of that room
initializes access settings from the backup. In either hosting mode, load a
room copy from Create room and choose the new room's access settings.
The creator can restore a Server-hosted room
from Records even when it is offline. On a new browser, an offline room
still in the channel directory can be recovered with its creator's backup
from Create room, if the channel permits creation. The
[data model](../../docs/research/channel-storage-and-identity.md#backups) owns
these scopes.

UI preferences belong to the client; the Browser also keeps its user credential
locally. Participant reading windows and drafts stay in memory, as do the design
board's sample data and edits. Hosting a room is separate: its saved policy and
history survive reopening, while captures and voice do not restart automatically.
Changing rooms keeps hosted rooms running. Browser-hosted rooms end with their
page; App-hosted rooms end with their App. Personal voice and shares end with
their owning page. Unexpected connection loss uses session recovery.
Server does not take over.

Native App hosting follows the
[room-data model](../../docs/research/channel-storage-and-identity.md).
`StoredRoomHost` supplies the shared Rust room core's SQLite execution adapter:
one database per room, with confirmations emitted after commit. It owns no
network endpoint or hosting-session lifetime. The separate Native participant
owns those resources and operates one or more rooms through that adapter.
The Server embeds this participant; its separate executable remains an explicit
development host. Explicit App linkage starts a separate Native hosting endpoint
for the same user. Normal Server shutdown first ends Native
hosting and releases its room locks, then closes the HTTP service. A failure of the shared Native
hosting service also stops HTTP.
A new service URL can use the same database, but a
new Browser origin cannot read the previous origin's saved login or room data.

Messages contain complete file descriptions and their SHA256 digest. The selected
file stays with its sender; a confirmed message does not upload bytes to the domain
or room database. Browser- and Native-hosted rooms authorize requests from retained
messages and deliver bytes over paths selected for each file, including the
three default Server rooms. The domain database stores no file content.

Concurrent recipients share requested ranges through relays. Each recipient
advances after its local write; cancellation only removes that recipient's demand.
Network repair retains written progress. Only the attachment's author may offer
the original for later requests; recipients' downloaded copies stay local-use
only, and idle offers alone do not keep room connections alive. If the author's
copy disappears, the message remains but its file is unavailable.

File transfers stream through a bounded range window across rooms, separate from the media/control
queues. The Browser writes temporary files through OPFS and verifies the full
size and digest before preview or download. Recognized PNG/JPEG/GIF/WebP images
use the same file model.
A receiving Browser needs secure-context file storage; there is no in-memory
whole-file fallback. Unconfirmed selections remain session-only sources. Confirmed
sent files and verified downloads may remain available after reopening through the
participant's bounded retained store, scoped to its domain and user identity;
the [room-data model](../../docs/research/channel-storage-and-identity.md#retained-files-and-images)
owns retention and reclamation.
To free space used by one room's attachments, open **Room settings → Records
→ Clear local room cache**. Save any file whose only readable copy is on this
device first. The action keeps chat history and files already saved as downloads.
Current access controls offers and downloads; already downloaded bytes cannot be revoked.

Replicated history, federation and authority handoff remain outside this slice.
Browser, App and Server endpoints use separate sessions. A person's endpoints
share one user identity. Each endpoint may publish multiple screens and one voice
source per room. Multi-room acceptance has exercised 20 users per room.
Live user summaries are lightweight; full profiles and the offline directory
use bounded pages of up to 32 records over the existing channel connection.
Portable backups bound each JSON record, including the channel metadata manifest,
to 4 MiB. Channel identities are separate NDJSON records, so this bound applies to
each user rather than the complete user directory.

## Checks

Run the shared Rust and Browser-adapter checks from the repository root:

```powershell
npm run check:rust
```

When changing room scale or state projection, run the larger capacity acceptance
explicitly with optimizations. It retains the real 81-endpoint, two-room graph
and per-recipient state checks without adding that cost to each unit-test run:

```sh
cargo +1.91.0 test --release --locked --manifest-path crates/core/Cargo.toml --features sqlite --test base_routes two_twenty_person_rooms -- --ignored
```

The `check:rust` entry point uses Rust 1.91.0 and the Browser adapter's pinned `wasm-bindgen`
and `cargo-about` tools. It checks the generated MPD resolver and its pure parser
tests, core tests with and without SQLite, Native
forwarding tests, Server tests including `native_session`, the shared Web/WASM
build, Browser-adapter TypeScript and the finite WebSocket protocol check. The
Web build uses development identity. It builds Native before
the process-lock tests and supplies the executable reported by that Cargo build.
The protocol check likewise uses the Server executable from its build receipt.
It overlaps room creation and a connection probe with another client's join.
The Server regression test `queued_create_and_probe_do_not_block_another_join`
holds the writer until both operations are waiting, then checks the other
client's Welcome, both replies and disconnect cleanup. `CARGO_TARGET_DIR`
selects the shared build directory; the working directory selects the source tree.
It leaves capture disabled, so shared checks need no desktop media SDK or Linux
GStreamer installation. Capture-enabled compilation belongs to platform packaging;
physical capture/input and Browser media acceptance remain separate checks.
The ordinary Web type-check and unit tests remain `npm run typecheck` and `npm test`.

For Browser acceptance, generate the adapter with the command above, build the
capture-enabled App and select the executables when using a custom target directory:

```powershell
cargo +1.91.0 build --manifest-path crates/server/Cargo.toml --features capture --bin piik-app
node crates/server/run-browser-check.mjs
node crates/server/run-browser-check.mjs --rooms
node crates/server/run-browser-check.mjs --playback
node crates/server/run-browser-check.mjs --backup
node crates/server/run-browser-check.mjs --identity
node crates/server/run-browser-check.mjs --previews
node crates/server/run-browser-check.mjs --lifecycle
node crates/server/run-browser-check.mjs --hosts
node crates/server/run-browser-check.mjs --base
node crates/server/run-browser-check.mjs --app
node crates/server/run-browser-check.mjs --app --manual-app-relay
```

The real Native session integration tests live in `tests/native_session.rs`
in this crate, including App approval, storage ownership and startup/retry. To run
them separately, build Native first and set `CHANNEL_NATIVE_EXECUTABLE` when using
a custom target directory. Use
`cargo +1.91.0 test --manifest-path crates/server/Cargo.toml --test native_session`
to run those tests alone. Build Server and App separately as above: App enables
the Native `capture` feature, while Server needs only forwarding. Building both
with `--features capture --bins` would also link desktop capture dependencies
into that Server artifact. `CHANNEL_APP_EXECUTABLE` can select a separately built
App for `--app`.

The [Native participant checks](../native/README.md#checks) add
`--native` for concurrent Browser-to-Native picture, voice and file forwarding,
room storage and restart. `--app` exercises independent App hosting and Browser
participation, including page closure, App loss and saved-room restoration.
By default the handover runs with automatic forwarding. For a separate run
with one forwarding slot, use `--app --manual-app-relay`. It checks that the
linked App and channel both confirm the change, then restores the previous
setting before disconnecting the App. The manual run records its settings
in `app-helper-budget.json`. It does not verify automatic admission.

The existing CI workflow can compile Native and App against the macOS SDK:

```sh
gh workflow run repository-hygiene.yml --ref main -f channel_native=true
```

This opt-in job builds and links test programs without running them. It skips
the maintenance build and publication jobs; ordinary branch pushes stay quiet.

Browser checks require `agent-browser` and a current browser. Set
`AGENT_BROWSER_EXECUTABLE_PATH` to choose the installed Chrome/Chromium executable;
otherwise the CLI uses its managed browser. Record the actual browser version
with acceptance results, since evidence applies only to the tested runtime. The runner
chooses free loopback ports and temporary test keys, starts its own Rust/Vite
services, runs acceptance, and stops them on exit. It does not leave a preview
service running or restart another instance. Default acceptance covers multiple
real Browser peers and relay recovery. `--rooms` exercises room access, files,
reactions, profiles and history. `--identity` checks channel and room pictures,
including cancellation, invalid uploads and persistence across reloads.
`--backup` uses an ordinary member's real UI to export and restore a Browser room's
history, then reopen it from IndexedDB after reload, without media fixtures.
`--lifecycle` focuses on capture, offline intent and expiry. `--hosts` exercises
separate domain/Browser ownership, private admission, room recovery, cross-room
media and actual IndexedDB/SQLite placement.

`--base` checks DataChannel recovery under active room data demand. It checks
bidirectional voice separately by blocking a direct connection and verifying
audio at both listeners through a relay that does not listen. It also checks
that media leases in different rooms can end independently. Generated captures
replace only the system picker, not business state, routing or peer connections.

Set `CHANNEL_ACCEPTANCE_OUTPUT` to a fresh directory for each Browser run
(default `build/channel-acceptance`). Individual scenarios can write evidence
before the run finishes. Check the command's exit status for the full result.

The Rust runtime checks cover room storage, restart, failed writes and orderly
shutdown. The Browser runner accepts `CHANNEL_EXECUTABLE` to select a Server
artifact. On Windows it copies the default Cargo build into its temporary run
directory before launch. When selecting a custom Cargo build through
`CHANNEL_EXECUTABLE`, pass `--built-server` to use the same isolated copy.

`--protocol` runs the WebSocket check with its own temporary service. Against
an already running isolated instance, use
`node --import tsx --test crates/server/check.mjs` with its local key/endpoint
environment variables. `browser-acceptance.mjs` is the corresponding Browser
driver; prefer `run-browser-check.mjs` for automatic service cleanup. The design-study
route and observation hook are development-only; the static entry mounts the functional
frontend directly. The shared Rust library lives in
`piik-core`; its default build excludes SQLite, and HTTP stays in this Server crate.
