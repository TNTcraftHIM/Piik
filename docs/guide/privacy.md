# Privacy

English · [简体中文](./privacy.zh-CN.md) · [Documentation](./README.md)

This statement covers Piik 3.x App, rooms in a browser, the server you join, `piik.tv`, `assets.piik.tv` and `demo.piik.tv`.

## Room access and sharing

You join with the nickname saved for that site or App and any room password or site passphrase the operator has set. Piik has no separate account service.

You decide when to start capture, use your microphone, grant remote control or send data from your device. Depending on what you share and how it travels, recipients can include other participants, the channel server and the room host. This includes the picture or sound you choose, room voice, chat messages, reactions, files you send and remote-control input while a grant is active.

The channel keeps basic metadata. Room content stays with the room host and files stay with the people who hold them. The operator controls a self-hosted server. On `demo.piik.tv`, the demo server carries signaling and chat messages. Participants exchange screen video, voice and file transfers over WebRTC. The demo channel does not offer Piik Server forwarding.

When you [watch a video from your device together](./sharing.md#watch-a-video-from-your-device-together), Piik does not send the local filename or path separately. Viewers and devices forwarding the video may receive and save the entire original file, including embedded metadata. Stopping the share cannot recall data already sent.

## Network connections

By default, Piik can start preparing direct connections to other devices as soon as you open a channel, even before you join a room. People in the channel who connect directly to you may learn your IP address, even if they’re in other rooms. Piik Server operators can [limit preconnections](../../crates/server/README.md#peer-preconnection) to the same room or wait until an activity needs a connection.

STUN services see the source address and port of your requests. In **Local network** mode, Piik App supplies only its own STUN service on the selected network. For **Public access** and standalone Piik Server, the default services are listed below.

- `stun:stun.cloudflare.com:3478`
- `stun:stun.l.google.com:19302`
- `stun:stun.nextcloud.com:443`

In public access mode and on standalone Server, setting `PIIK_ICE_SERVERS` replaces the default list with the operator’s list, including any TURN servers they add. The [network guide](./network.md) explains these settings. For privacy details, see the policies of [Cloudflare](https://www.cloudflare.com/privacypolicy/), [Google](https://policies.google.com/privacy) and [Nextcloud](https://nextcloud.com/privacy/). For a self-hosted channel, ask its operator which services it uses and where they process data.

### Static files

By default, Piik App (across all launch modes) and standalone Piik Server serve their local web assets directly from their own bundle without contacting `assets.piik.tv`. A Piik Tunnel server configured with `--web-dir` serves its static Web UI directly for visitors (using `PIIK_ASSET_BASE` only if the deployer explicitly configures it). An operator can still opt in to offloading verified scripts, styles and WebAssembly files by setting `PIIK_ASSET_BASE=piik` (`assets.piik.tv`) or another mirror URL; local visitors on loopback always use the channel’s own copy.

When a deployer enables mirroring via `PIIK_ASSET_BASE`, cross-origin mirror requests omit cookies, room identifiers, invitation fragments and the referring page URL. The mirror receives your IP address, the requested file paths and the channel origin in the CORS `Origin` header. If the mirror is unavailable or verification fails, the browser uses the channel’s own copy.

Slow scripts and styles keep loading. After 10 seconds, you can use the page’s reload button to load the channel’s copy once in this tab if tab storage is available. This choice does not mark the mirror as failed.

The tab remembers a failed mirror for that build. The channel homepage can also save a digest of the mirror and build in site storage so other tabs can skip the same failed download. Only the root page without a query or fragment saves this shared hint.

### Piik Tunnel

Under **Public access → Automatic → Piik Tunnel**, expand **Piik Tunnel server address** to check or change the server. The default is `https://piik.cc`. The App connects to that server when the channel starts, including on automatic startup. In 3.2.1, an older temporary-address setup without a saved tunnel server or explicit provider record will connect to `piik.cc` on its next start. [How to keep using Cloudflare Tunnel before automatic startup](./getting-started.md#choose-an-app-mode)

When you publish through Piik Tunnel, the tunnel server assigns a short random channel subdomain (`https://<id>.<domain>`, starting at 6 characters and lengthening automatically on collisions while keeping existing 16-character assignments) and stores that channel ID along with a SHA-256 digest (`key_digest`) of the App’s locally generated channel key (retaining permanent tombstones with `key_digest` for retired IDs so neither subdomains nor keys are ever reused). If a tunnel server requires a join key, App sends it in the registration body only when prompted and never stores or displays it. Under normal operation, WebRTC media travels directly between participants (or your configured ICE servers) rather than through the tunnel. However, because HTTPS terminates at the tunnel server and its reverse proxy (including Cloudflare when using `piik.cc`), the tunnel operator can see connecting IP addresses and serves or forwards the channel’s webpage and WebSocket signaling traffic; using Piik Tunnel requires trusting its operator not to alter served pages or signaling (including WebRTC DTLS fingerprints). When an operator enables `--web-dir`, the tunnel server prioritizes its configured static webpage for visitors directly and forwards only `/healthz`, `/channel`, and `/channel/*` over the tunnel; when an operator configures menu links with `--tunnel-url` (or `PIIK_TUNNEL_URLS`), the built-in default `404` offline page lists them at the bottom and `--web-dir` tunnel servers show them in **More options** under **From the `<domain>` tunnel**, after Piik’s help links and before the menu footer. These links carry no channel, room or invitation parameters. An operator can also replace the default `404` page with a local HTML file or a startup remote HTML snapshot served in place under a strict no-script policy. The tunnel server strips cookies and proxy client-IP headers (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, edge IP headers) in both directions so visitor IP addresses are not forwarded in HTTP proxy headers, though WebRTC peer connections still expose participating network addresses to peers. Room hosts store room passwords hashed and keep private keys locally, while a password submitted when entering a room travels in signaling inside the HTTPS-terminated tunnel and is readable by the HTTPS-terminating service. The App checks `/healthz` on the assigned address in the background, without sending invitation fragments. If it gets no HTTP response and the tunnel stays connected, it checks once more after a minute. You can use and copy the address throughout.

## Update checks

Released versions of App and Server—and the release badge and version history on `piik.tv`—request release metadata from GitHub first and use AtomGit as a fallback.

- GitHub — `https://api.github.com/repos/TNTcraftHIM/Piik/releases/latest`
- AtomGit — `https://api.atomgit.com/api/v5/repos/TNTcraftHIM/Piik/releases`

Each host you contact sees the address the request comes from. The check does not install an update. See the privacy policies of [GitHub](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement) and [AtomGit](https://docs.atomgit.com/en/docs/help/home/protocol/privacy-policy/) for details about update requests.

## Diagnostic reports

Open **More options → Report a problem** on the page or the App launcher and select **Export diagnostic report**. Redaction is on by default and hides IP addresses, hostnames and ports. Piik does not upload the report. The webpage cannot confirm that the file was saved. Check your downloads or the location you chose before sharing it.

Reports exclude authentication secrets, invitation details that grant access, chat, files, media contents and input events. App keeps diagnostic logs for the current run and up to nine previous runs in the local profile, with a limit of 128 KiB per run.

On a channel page, **Connection check** runs only when you select **Check**. It reads the current App connection status without searching for a local App. If the page isn’t connected to the channel, it requests `/healthz` from its own site. The browser also gathers ICE candidates and may contact STUN or TURN servers configured by the channel.

**Report on GitHub** opens GitHub's issue form with a short summary in its address: the Piik version, client, system and browser, the kind of problem and the result of a check you ran. GitHub receives the summary when the form opens. An issue you submit is public.

See [Reporting a problem](./troubleshooting.md#reporting-a-problem) and the [diagnostic export rules](../standards/diagnostics.md).

## Local storage and backups

App stores the channel identity, approved web addresses and databases for rooms you host in its application data directory. A browser keeps data in storage for that site.

A channel backup includes account data and the key used to restore owner access. Store [channel backups](./room-tools.md#back-up-or-copy-a-room) where only you can access them. Don’t share them or attach them to a bug report.

## Website

Cloudflare serves the static site at `piik.tv` and the separate file mirror at `assets.piik.tv`. Depending on the deployment, GitHub Pages hosts the website’s origin or a separate copy of the site. Language and appearance preferences stay in browser storage. Documentation search uses a local index.

## Contact

For privacy questions, use [GitHub Issues](https://github.com/TNTcraftHIM/Piik/issues).
