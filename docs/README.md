# Piik Documentation

[About Piik](../README.md) · [中文介绍](../README.zh-CN.md) · [中文上手指南](./guide/getting-started.zh-CN.md)

For using Piik, troubleshooting or self-hosting, start with the
[reader documentation](./guide/README.md) · [中文文档中心](./guide/README.zh-CN.md).
This page indexes developer and maintainer references.

## Developer And Maintainer Entry Points

| Task | Guide |
| --- | --- |
| Try or change the source code | [Run from source](#run-from-source) |
| Find a module, interface, lifecycle or source entry point | [Engineering maps and source index](./standards/engineering.md#repository-layout) |
| Find the shared product, design and lifecycle rules | [Standards and their owners](./standards/documentation.md#owners) |
| Run or deploy the current 3.0 runtime | [Rust Server startup](../crates/server/README.md#run) · [Packaging and deployment](./deployment.md) |
| Consult the final 2.x release (maintenance ended at v2.9.0) | [Self-hosting](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/operations/self-hosting.md) · [Configuration](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/configuration.md) · [Service management](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/operations/service-management.md) |
| Build App packages and native capture | [Rust App](../crates/server/README.md#local-app-link) · [Packaging](./deployment.md#build-host) |
| Build, publish or recover a maintained release | [Maintainer release tooling](./deployment.md) |
| Send a useful 3.0 bug report | [Diagnostics and export](./guide/troubleshooting.md#reporting-a-problem) |
| Translate Piik or improve wording | [Translation guide](./guide/translating.md) · [中文翻译教程](./guide/translating.zh-CN.md) |
| Check release and platform readiness | [Current status](./status.md) |

## Quick Lookup For Agents And Contributors

| Need | Start here |
| --- | --- |
| Wire protocol, room actions and shared size limits | [`crates/core/src/wire.rs`](../crates/core/src/wire.rs) · [`protocol.ts`](../src/client/channel/protocol.ts) · [`core-limits.ts`](../src/shared/core-limits.ts) |
| Localized UI copy (`zh`, `en`, `zh-Hant`, `ja`, `ko`) | [`src/client/locales/zh.ts`](../src/client/locales/zh.ts) · [`en.ts`](../src/client/locales/en.ts) |
| Reading exported diagnostics | [Diagnostics standard](./standards/diagnostics.md#reading-exported-reports) · [Browser export](../src/client/lib/diagnostic-export.ts) · [Native diagnostics](../crates/native/src/diagnostics.rs) |
| Public homepage FAQ and LLM index | [Homepage source](../site/index.html) · [llms.txt](../site/llms.txt) |
| Documentation hygiene and link checks | [`scripts/check-project-state.mjs`](../scripts/check-project-state.mjs) (`node scripts/check-project-state.mjs`) |

## Run from source

This branch uses the shared Rust 3.0 runtime and Browser/WASM frontend. Install
Node from [.node-version](../.node-version), npm from
[package.json](../package.json) and Rust from
[rust-toolchain.toml](../rust-toolchain.toml). The
[Browser build instructions](../crates/browser/README.md) name the
WASM target, the wasm-bindgen CLI and cargo-about with their versions and path
overrides. From the repository root:

```sh
npm ci
npm ci --prefix site/docs
npm run build:web
npm run dev
```

In a second terminal, follow [Rust Server startup](../crates/server/README.md#run)
with `PIIK_PORT=8791` and `PIIK_WEB_ORIGIN=http://127.0.0.1:8787` for this development UI.
It describes the private startup keys and listener configuration;
[saved data and files](../crates/server/README.md#saved-data-and-files)
covers storage.
Open [127.0.0.1:8787](http://127.0.0.1:8787), using the operator entry described
there to manage the site. Vite serves the UI and proxies signaling to the Rust runtime.
Browsers offer capture only in a secure context, ordinarily loopback or HTTPS.

For the self-contained App and platform capture requirements, follow the
[Rust App setup](../crates/server/README.md#local-app-link) and
[packaging](./deployment.md#build-host).

## Work on Piik

[Contributing](../CONTRIBUTING.md) covers the workflow and the
[checks](../CONTRIBUTING.md#verification-entrypoints), and the
[owners table](./standards/documentation.md#owners) names the document for each
kind of rule. [GitHub operations](./operations/github.md) covers main
protection and automatic publishing. [TODO](./todo.md) holds the remaining work.
Piik-owned code uses [MIT](../LICENSE); see the
[licensing guide](../licenses/README.md) for third-party components.

For the public website, see the [introduction design](./standards/public-introduction.md)
and [website preview and publishing](./operations/website.md).

## Understand the product

| Topic | Its reference |
| --- | --- |
| Piik’s product principles | [Canon](./canon.md) |
| Published 2.x rooms, routing, Host and Viewer behavior | [2.x standards](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/README.md) |
| 3.0 screen capture, quality controls and sound | [Media quality](./standards/media-quality.md) |
| Why a design was chosen | [Architecture decisions](./adr/) |
| Measurements and platform limits | [Research](./research/) and [verification status](./verification-status.md) |
| Published 2.x camera and Host microphone research | [Capture scope and limits](https://github.com/TNTcraftHIM/Piik/blob/e79e658d5f2430e2b40534b1dfe20b2d20d344b0/docs/research/camera-and-microphone.md) |
| Text, reactions and floating room tools | [Room-interaction design](./research/room-interactions.md) |
| Current 3.0 channel/room foundation, Rust core and multi-source routing | [Channel and network design](./research/channel-network-design.md) |
| 3.0 room-data ownership, cached attachments and file-delivery design | [Room data and hosting](./research/channel-storage-and-identity.md) |
| 3.0 forwarding design and candidate delivery details | [Channel, room and activity forwarding](./research/channel-forwarding-plan.md) |
| 3.0 target channel modes, authority and moderation | [Server hosting design](./research/server-hosting-plan.md) |
| 3.0 design compared with designs written from requirements alone | [Clean-room design review](./research/clean-room-design-review.md) |
| Assess 3.x constraints when designing 4.x | [Protocol design questions](./research/v3-protocol-lessons.md) |
| Improving media routes and running voice without a server | [Topology improvement evidence](./research/topology-improvement-design.md) |
| Stereo verification and HDR-to-SDR assessment | [Media fidelity](./research/media-fidelity.md) |
