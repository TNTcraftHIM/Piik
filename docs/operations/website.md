# Public website

The static website source is `site/`. Its content and design follow the
[public introduction guide](../standards/public-introduction.md).

## Public Destinations

| Entry | Destination |
| --- | --- |
| Website | [piik.tv](https://piik.tv) |
| P2P-only demo on the separate US server | [demo.piik.tv](https://demo.piik.tv) |
| App downloads and release notes | [GitHub Releases](https://github.com/TNTcraftHIM/Piik/releases) |
| Download mirror for domestic access | [AtomGit Releases](https://atomgit.com/TNTcraftHIM/Piik/releases) |
| Documentation source | [Reader guides](../guide/README.md), with a separate [developer map](../README.md) |

By default GitHub Pages serves `piik.tv` behind Cloudflare. The
[second origin](#cloudflare-pages) can receive the same site before a domain move.
Website and Demo HTTP traffic use proxied DNS with origin cache headers respected,
and Demo uses the public default STUN services (`PIIK_ICE_SERVERS` unset) rather
than exposing its origin IP through a separate STUN hostname.

The [App asset mirror](#app-asset-mirror) has its own Pages project at
`assets.piik.tv`. Self-hosted or public [Piik Tunnel](../../crates/server/README.md#piik-tunnel)
deployments (`piik-server tunnel`, such as `piik.cc` / `*.piik.cc` when deployed)
stay independent of the website Pages workflow and use separate data directories
and reverse-proxy rules.

The Demo runs on a separate US server. Keep any
[2.x data](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/operations/website.md#public-demo-configuration)
separate while [staging 3.0 separately](../deployment.md#keep-2x-and-30-installations-separate).
Use the [Demo preset](../../deploy/systemd/piik-demo.conf.example) with
`piik3.service`. Check that a new visitor sees no other group or room
and makes no unrelated peer connections. Verify an invitation, chat, voice and a received picture
before routing visitors to it. Later 3.x updates use the
[Caddy mode of the updater](../deployment.md#atomic-cutover).

### Managed Hosting Assessment

A managed container must preserve public UDP, stable room authority and SQLite
storage. [Fly.io supports public UDP](https://docs.fly.io/networking/udp-and-tcp)
with a dedicated IPv4 address and a specific UDP bind address; external and
internal UDP ports must match. Its [dedicated IPv4 charge](https://docs.fly.io/about/pricing)
adds to compute, storage and transfer, so it gave no cost saving over the
current server. [Cloudflare Containers disks are ephemeral by default](https://developers.cloudflare.com/containers/faq/#is-disk-persistent-what-happens-to-my-disk-when-my-container-sleeps),
so live SQLite would need other persistent storage. Moving the Demo to another
provider needs the owner's approval, the complete cost of the new host, and a
check of its storage, UDP and restart behaviour.

### NAT Survey Observer

The temporary public `piik-nat-observer` service (`stun.piik.tv:3481–3496/UDP`)
and the retired 2.x `3478–3480/UDP` STUN listeners have been shut down and
removed from DNS and host firewall rules so the US Demo host does not expose its
origin IP over direct UDP. Run `piik-nat-observer` locally using the
[NAT lab instructions](../../crates/nat/README.md).

## Maintenance

Website HTML bypasses Cloudflare's edge cache and sends `Cache-Control: no-cache`
so Browsers revalidate it. Content-hashed scripts, styles and images keep their
ordinary cache policy. This keeps an older homepage from referring to assets
removed by a later Pages deployment. These rules match only the website hosts.
The Demo's cache policy belongs to its runbook.

Copy [the maintenance example](./maintenance.env.example) to
`.env.maintenance.local` in the checkout and fill in local credentials and targets.
The file is ignored by Git. Use Node's built-in env-file option:

```sh
node --env-file=.env.maintenance.local scripts/release-maintenance.mjs website-check
node --env-file=.env.maintenance.local scripts/release-maintenance.mjs website-purge
node --env-file=.env.maintenance.local scripts/release-maintenance.mjs server-check
```

`website-check` reads the two rule phases, checks fresh HTML and compares
root/index asset references. It also uses an authenticated GitHub CLI with
[Pages read access](https://docs.github.com/en/rest/pages/pages#get-a-github-pages-site)
to check the origin certificate for the configured hosts. Run it against
the repository serving the site (`GITHUB_REPOSITORY` defaults to
`TNTcraftHIM/Piik`). The visitor and origin results are separate. An
unconfirmed origin, a certificate due today in UTC or an expired certificate
returns a nonzero exit status even when the edge serves a working page.
Keep `PIIK_WEBSITE_ORIGIN=github-pages` while GitHub owns the custom domain.
After [cutover](#cloudflare-pages), `cloudflare-pages` checks that GitHub has
released the domain and serves the project homepage, guides and their assets
without redirects. The homepage must reference the same hashed files as the
public site. The guides have their own base and hashes.

If the GitHub certificate check fails, review both hostnames with
`gh api repos/TNTcraftHIM/Piik/pages/health` and the certificate state in
`gh api repos/TNTcraftHIM/Piik/pages`. Confirm the certificate served by the
origin before changing proxy settings. Removing the proxy can expose an
expired certificate to visitors. [Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/)
requires a valid certificate. Follow the
[Pages provisioning steps](https://docs.github.com/en/pages/getting-started-with-github-pages/securing-your-github-pages-site-with-https#troubleshooting-certificate-provisioning-certificate-not-yet-created-error)
within an approved maintenance window.

`website-purge` clears those entry points from
Cloudflare; visitors' Browser caches remain separate. `server-check` is a read-only
check of the Linux `piik3` service and running package over SSH. It also checks
public health and [channel writer progress](../deployment.md#postflight)
through the public origin.
After deployment, pass `--revision FULL_SOURCE_SHA` from the release descriptor to verify the running revision.
Different Server targets use separate ignored env files or SSH aliases. For
package upload, cutover and recovery, follow [Server deployment](../deployment.md).

Rule changes are infrastructure work under the
[release boundary](../deployment.md#release-boundary); the pre-change value to
record is the current content of both rule phases. The maintenance commands
do not rewrite rules or manage DNS. See Cloudflare's
[cache-rule order](https://developers.cloudflare.com/cache/how-to/cache-rules/order/)
and [response-header rules](https://developers.cloudflare.com/rules/transform/response-header-modification/):
edge eligibility and the Browser's cache header have separate owners.

## Preview

With the repository's development dependencies installed:

```sh
npm ci --prefix site/docs
npm run build:website
npm run preview:website
```

Open `http://127.0.0.1:18890`. Rebuild after editing source. The homepage loads
the main film (**快看！ / Look!**) when opened and unloads it when closed.
Update the artwork when product changes affect the scenes.
Preview the built output, not `site/index.html`: the source is a template whose
shared theme controls and welcome text are filled in by the website build.
Vite preview supports HTTP byte ranges for seeking the soundtrack. Keep links
relative. To rehearse the project URL after the root build, run
`GITHUB_PAGES_URL=https://tntcrafthim.github.io/Piik node scripts/release-website-targets.mjs`
in a POSIX shell. Serve `build/site-github/` at `/Piik/`. Only the guides need a
second render, with `PIIK_DOCS_BASE=/Piik/docs/` and the project homepage as
`PIIK_WEBSITE_URL`. Check a deep link, local search and the link back to the site.

The [public-film source](../../site/film/README.md) owns the selected artwork and
its runtime. The ordinary build includes only the selected film's runtime, fonts, audio
and notices.

The homepage and film use content-hashed script/style
bundles. The film's relative runtime tree also has one content-hashed directory.
Their HTML references come from the same build, including imported
dependencies; fixed filenames must not mix a new page with cached old controls
or styles. Publish the complete output together.

Favicons share the [App artwork and exports](../../cmd/piik-app/DEVELOPMENT.md#desktop-icons).
The website build copies the public SVG/PNG/ICO assets for the homepage, film
and documentation, keeping their URLs stable.

[Google's favicon guidance](https://developers.google.com/search/docs/appearance/favicon-in-search)
requires a crawlable homepage and icon, and supports one favicon per hostname.
Use the PNG/ICO links for search crawlers. Search engines control indexing and
display; repository pages on `github.com` use GitHub's favicon.

## Documentation Build

`site/docs/` configures VitePress; its isolated package and lockfile keep document
tooling out of the App/Server dependency tree. The pinned Vite override follows the
[VitePress maintainer's guidance](https://github.com/vuejs/vitepress/discussions/5072)
to use the security-maintained Vite 6 line with stable VitePress 1. Remove the
override when a stable upstream release supplies a maintained version directly.

The explicit list in `site/docs/pages.mjs` maps original Markdown files to public
routes and sidebar labels. `build.mjs` stages only those files under ignored
`build/docs-source/`, then emits `build/site/docs/` as part of `build:website`.
Edit the original Markdown, never a staged copy. Relative links between published
pages become local web links; references outside the list continue to GitHub.
Published section links use English heading IDs in both languages, so one link
reaches the same section in either; map translated headings in
`site/docs/section-anchors.mjs`. The reader preserves Chinese heading
slugs as anchor targets and rewrites links between published sections.
The page edit link targets its original source. Developer context, TODO, research
and operational release records are not automatically published as reader pages.

The docs keep paired English/Chinese guides, shared site language preference,
system/explicit appearance and the existing mascot. Search uses a local index
and native word segmentation for Chinese and English, with no hosted search service.
Technical configuration keeps its existing English owner on GitHub.

Both homepage and documentation are uploaded in the same Pages artifact. Do not
run a second Pages deployment that would overwrite the homepage. Website/docs
sources and the nested package remain outside product-release paths; shared
product code and App/Server build inputs still follow the release boundary.

### Guide screenshots

With `agent-browser` installed, start `npm run dev -- --host 127.0.0.1`.
After changing pictured controls or copy, run in another terminal:

```sh
node scripts/update-guide-images.mjs http://127.0.0.1:8787
npm run build:website
```

The script regenerates diagrams from shared icons, palette and UI labels, then
captures the production components in `/__tooltip-preview#channel-guide-preview`
with local sample data, both languages, light/dark themes and reduced motion.
The four views show room chat and voice controls, the invitation panel, source
selection, and picture settings. These sample controls use no live room or device.
The script waits for their entrance animations and closes its own browser session.
Markdown uses GitHub's
`#gh-light-mode-only` / `#gh-dark-mode-only` image hints, which the documentation
theme also follows when its appearance control changes. Do not invert or tint
screenshots: capture the actual theme. SVG explanations inherit the page's
colour scheme and remain sharp at smaller sizes. `scripts/update-guide-diagrams.tsx`
generates the audio-path, network-path and virtual-LAN SVGs and embeds the shared palette in the three-step
illustration; `build:website` checks these generated parts for source freshness.
Adjust capture viewport/panel size to show complete choices and avoid unused space;
do not edit controls or labels inside the saved image.
`AGENT_BROWSER_PATH` overrides the CLI path. Screenshot refresh and visual review
are manual: inspect the generated `docs/assets/guide/channel-*.png` files before
committing them, since the images come only from sample data and production
components.

The build stages `docs/assets/` and rewrites Markdown image paths to hashed URLs;
`check-docs.mjs` validates image targets and document links.
GitHub and the docs center share the sources; README links to the full tutorial.

Published 2.x screenshots and README film stills keep their
[maintenance-line workflow](https://github.com/TNTcraftHIM/Piik/blob/v2.6.0/docs/operations/website.md#guide-screenshots).
The room illustration and quickstart SVG remain authored explanations, not
screenshots.

## Downloads

The desktop row contains Windows, macOS and Linux; the mobile row contains
Android and the iOS online entry. App downloads use fixed ZIP/APK filenames and
each provider's native latest-attachment route:

- GitHub: `releases/latest/download/asset-name.zip`
  ([documentation](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)).
- AtomGit: `releases/download/latest/asset-name.zip`
  ([Windows download](https://atomgit.com/TNTcraftHIM/Piik/releases/download/latest/piik-app-windows-amd64.zip)).

Both links follow provider publication without a website rebuild. Supported App
architecture choices stay visible; one selection updates both providers' links.
Both providers distribute the same universal Android APK for ARM64 and x64. The iOS entry opens the online
version without promising an App release date. An optional GitHub metadata request supplies the latest version/date and its
authored editorial title and one-line explanation, falling back to AtomGit (`api.atomgit.com`)
with the same provenance and semantic-ordering rules when GitHub is unavailable. Opening **Version history**
loads published stable [GitHub releases](https://docs.github.com/en/rest/releases/releases#list-releases)
on demand and falls back to AtomGit when GitHub cannot be reached. Versions are grouped in descending semantic order so an older
maintenance line stays together. Within a major version a new editorial title
introduces a group. A reused title appears once, including when an intervening
release has no title. Each row shows that release's own summary and links to
the original notes (or the AtomGit release page when served from the mirror).
The compatibility guide and links to both the GitHub and AtomGit archives
remain available if both requests fail. Without JavaScript, the default
links remain Windows x64, Apple silicon, Linux x64 and Android universal. ARM64
Server packages alone do not enable an ARM64 App choice.
Each download label leads with what it does and names its host in brackets.
Platform buttons say “Download (GitHub)” / “下载（GitHub）”; the secondary
link says “China mirror (AtomGit)” / “国内镜像下载（AtomGit）” (and the release
archive link says “China mirror (AtomGit)” / “国内镜像（AtomGit）”). Keep
versions and archive formats out of these labels.
[Versioning](../standards/versioning.md#release-sources) owns package verification
and completion of mirror publication. GitHub remains the primary source; the
AtomGit download can temporarily lag while a mirror publication completes.
Project, source-code and feedback links point to GitHub, which owns development
and issues; AtomGit is only a download mirror.

## Publish

1. Verify the public copy and destinations above. Publish approved release
   artifacts before adding their download options to the website.
2. In repository **Settings > Pages**, choose **GitHub Actions** as the source.
   Use the dedicated Pages workflow, not publication of the repository root or
   all of `docs/`, which includes developer research and operational reference.
3. For GitHub as the primary origin, set the approved `piik.tv` custom domain in Pages settings and configure its
   DNS using GitHub's [current domain instructions](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site).
   Actions publishing does not need a `CNAME` file in the source tree.
4. Accepted main pushes run CI first; success triggers **Website**, which checks
   out that CI run's exact commit. Manual dispatch uses its selected `main` commit.
   Both paths skip deployment if the checkout is behind main or the latest
   public GitHub download belongs to another major. If publication was held,
   verify the Demo and downloads, then dispatch Website on current main.
   The separate AtomGit mirror
   workflow does not gate Website deployment. Download links resolve through each provider, so
   publishing a package or retrying its mirror needs no link refresh.
   GitHub receives `build/site-github/` prepared from its current Pages URL.
   The optional second origin receives `build/site/` from the same checkout.
   Verify HTTPS, both languages, relative assets and per-platform download links.

Branch and PR pushes do not deploy. DNS, the private production site and the
US P2P-only Demo remain separate.

### Cloudflare Pages

1. With approval, create a [Direct Upload project](https://developers.cloudflare.com/pages/how-to/use-direct-upload-with-continuous-integration/)
   with production branch `main`. In the GitHub `github-pages` environment, set
   secrets `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. Limit the token
   to **Cloudflare Pages Edit** on that account. Keep the zone maintenance
   token separate. Set variable `CLOUDFLARE_PAGES_PROJECT` to the project name
   last. Leaving it empty keeps the Website workflow GitHub-only.
2. Dispatch **Website** on current main. Check both deployments in the run.
   A failed provider step leaves the run red even if the other upload succeeds.
   Verify the `pages.dev` URL before moving traffic. Check both languages,
   search, film playback, downloads and a missing script (HTTP 404). The
   [header rules](https://developers.cloudflare.com/pages/configuration/headers/)
   revalidate pages and cache fingerprinted guide files under `/docs/assets/`
   for a year. Check that neither sends a cross-origin grant.
   Keep the [root 404 page](https://developers.cloudflare.com/pages/configuration/serving-pages/)
   so a missing file cannot return the homepage.
3. For a separately approved cutover, record DNS, hostname bindings and the
   working deployment. Follow [Pages custom domains](https://developers.cloudflare.com/pages/configuration/custom-domains/)
   for the apex and `www`. Verify HTTPS on both. Remove the custom domain from
   GitHub Pages, then dispatch **Website** again to build its project path.
   Set `PIIK_WEBSITE_ORIGIN=cloudflare-pages` in the maintenance file and run
   [website-check](#maintenance). Keep the GitHub project URL available.
4. To stop shadow uploads, clear the project variable. This leaves DNS
   unchanged. After cutover, restore a working deployment on the active host
   first. Moving traffic back requires approval, restoring the GitHub domain
   and root build, and verifying its certificate before restoring DNS.

### App asset mirror

Create a second Direct Upload project on the same account with production
branch `main`. Set `CLOUDFLARE_ASSETS_PROJECT` in the `github-pages` environment
to its distinct name. Leave it empty to skip mirror uploads. The **App assets**
workflow uses the same Pages secrets. Run it manually on main or let the CI
run that published the latest stable release trigger it.

Each deployment replaces the whole project. `scripts/stage-app-assets.mjs`
stages up to ten recent stable Server archives from v3.2.0 onward. It puts
verified JS, CSS, Wasm and the integrity manifest in `build/app-assets/<tag>/`.
A missing current release or a failed integrity check stops the upload.
If a newer release appeared during staging, the older run skips deployment.

Before binding `assets.piik.tv`, check a real file at
`/<tag>/assets/` from another origin. Verify the integrity hash, cross-origin
access and one-year immutable cache. The manifest stays same-origin and
missing files return HTTP 404. With `PIIK_ASSET_BASE=piik`, verify the
[Server's local fallback](../../crates/server/README.md) with the mirror blocked.

For rollback, dispatch the previously accepted site revision from a reviewed
revert on `main`; runtime App/Server binaries and databases are unaffected.
