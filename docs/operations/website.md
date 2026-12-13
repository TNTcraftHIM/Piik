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

GitHub Pages serves `piik.tv` behind
Cloudflare; both the GitHub origin and Cloudflare edge use HTTPS. Website and
Demo HTTP traffic use proxied DNS with origin cache headers respected.
The separate `stun.piik.tv` hostname stays DNS-only for direct UDP connectivity.

GitHub Pages hosts the website's
[static HTML, CSS and JavaScript](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages).
The Demo runs on a separate US server. Keep the
[2.x service](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/operations/website.md#public-demo-configuration)
and its data intact while [staging 3.0 separately](../deployment.md#keep-2x-and-30-installations-separate).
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

The temporary survey service listens on `stun.piik.tv:3481–3496/UDP`.
`piik-nat-observer.service` runs as a systemd dynamic user, with its binary in
`/opt/piik-nat-observer`. It answers ordinary STUN Binding requests and requests
for a reply from the next port, wrapping from 3496 to 3481. It retains no
requester records. The service is started manually and is not enabled at boot.
When the survey ends, stop the service and remove its matching UDP firewall rule,
unit and binary. The ordinary Demo listeners remain on 3478–3480.

## Maintenance

Website HTML bypasses Cloudflare's edge cache and sends `Cache-Control: no-cache`
so Browsers revalidate it. Content-hashed scripts, styles and images keep their
ordinary cache policy. This keeps an older homepage from referring to assets
removed by a later Pages deployment. These rules match only the website hosts;
the Demo's cache policy belongs to its runbook.

Copy [the maintenance example](./maintenance.env.example) to
`.env.maintenance.local` in the checkout and fill in local credentials and targets.
The file is ignored by Git. Use Node's built-in env-file option:

```sh
node --env-file=.env.maintenance.local scripts/release-maintenance.mjs website-check
node --env-file=.env.maintenance.local scripts/release-maintenance.mjs website-purge
node --env-file=.env.maintenance.local scripts/release-maintenance.mjs server-check
```

`website-check` reads the two rule phases, checks fresh HTML and compares
root/index asset references. `website-purge` clears those entry points from
Cloudflare; visitors' Browser caches remain separate. `server-check` is a read-only
SSH check of the Linux `piik3` service, running package and public health.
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
the main film (`F-main`, **快看！ / Look!**) when opened and unloads it when
closed; its authored artwork depicts the product, so it changes when product
changes affect the scenes.
Preview the built output, not `site/index.html`: the source is a template whose
shared theme controls and welcome text are filled in by the website build.
Publish the static `build/site/` output. Vite preview supports HTTP byte ranges
for seeking the soundtrack. Keep asset links relative so both a custom
domain and GitHub's `/Piik/` project path work. For a nested deployment, set
`PIIK_DOCS_BASE=/Piik/docs/` when building; ordinary custom-domain builds use `/docs/`.

The [public-film source](../../site/film/README.md) owns the selected artwork and
its runtime. The ordinary build includes only `F-main`'s required runtime, fonts,
audio and notices.

The homepage and film use content-hashed script/style
bundles; `F-main`'s relative runtime tree also has one content-hashed directory.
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
`site/docs/agent-docs.mjs` also generates `/llms.txt`, `/llms-full.txt`, paired
Markdown mirrors under `/docs/`, `/sitemap.xml` and `/robots.txt` from the same
list and its referenced guide images. Edit the original Markdown, never a staged copy. Relative links between published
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
authored editorial title and one-line explanation. Opening **Version history**
loads published stable [GitHub releases](https://docs.github.com/en/rest/releases/releases#list-releases)
on demand. Versions are grouped in descending semantic order so an older
maintenance line stays together. Each row links to the original release.
The compatibility guide and links to both the GitHub and AtomGit archives
remain available if the request fails. Without JavaScript, the default
links remain Windows x64, Apple silicon, Linux x64 and Android universal. ARM64
Server packages alone do not enable an ARM64 App choice.
Platform buttons say “Download from GitHub” /
“GitHub 下载”; the secondary link says “Download from AtomGit” /
“AtomGit 国内镜像下载”. Keep versions and archive formats out of these labels.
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
3. Set the approved `piik.tv` custom domain in Pages settings and configure its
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
   Only `build/site/` is uploaded; website work does not package App/Server.
   Verify HTTPS, both languages, relative assets and per-platform download links.

Branch/PR pushes do not deploy. The workflow does not change DNS; the private
production site and the US P2P-only demo remain separate deployments.

For rollback, dispatch the previously accepted site revision from a reviewed
revert on `main`; runtime App/Server binaries and databases are unaffected.
