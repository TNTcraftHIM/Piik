# 服务端部署与恢复

[English](./deployment.md) · 简体中文

本文档负责常规的不可变 Server 发布流程。Rust 运行时的环境变量见[服务端启动说明](../crates/server/README.md#run)；[systemd](../deploy/systemd/piik.service.example) 与[容器](../deploy/container/compose.yaml)示例均读取这套配置。生产环境的精确版本身份由不可变发布描述文件（release descriptor）、运行时 `REVISION` 文件及部署记录决定。

本文适用于 Piik Server 3.0。仓库内的 `release-server.sh` 用于更新已有的 Rust 部署（裸机 nginx 或 Caddy、nftables 防火墙及应用端口 8787）。从 2.x 升级时，请先[单独部署 3.0](#隔离-2x-与-30-部署)。若使用其他反向代理、防火墙管理方、应用端口或首次安装，请准备对应范围的初始化或更新脚本，不要把该包装脚本视为通用工具。脚本中的防火墙校验会在忽略流量计数器的前提下比对 nftables 规则集，不依赖特定表名。其他防火墙写入方需避开切换窗口协调操作。参见 [nft 输出选项](https://netfilter.org/projects/nftables/manpage.html)。

## 以频道所有者身份打开频道

在 Server 主机上运行与部署方式对应的命令。示例 systemd 服务以 `piik` 用户运行：

```sh
sudo -u piik env PIIK_DATA_DIR=/var/lib/piik3 /opt/piik3/current/piik-server owner-link
```

在 3.0 的 `compose.yaml` 和 `.env` 所在目录执行：

```sh
docker compose exec piik /app/piik-server owner-link
```

如果保留了仓库目录结构，也可以在仓库根目录执行：

```sh
docker compose --env-file deploy/container/.env -f deploy/container/compose.yaml exec piik /app/piik-server owner-link
```

在作为频道所有者的浏览器配置中打开输出的链接。该链接使用运行中 Server 的 Web 源站地址；其有效期与单次使用限制见[开发服务器说明](../crates/server/README.md#development-server)。

## 发布边界

常规 Server 发布只变更构建好的 Piik 服务端二进制文件及其同级 `web/` 资源目录，不修改基础设施、服务单元、代理/防火墙规则、凭据密钥、媒体监听配置或持久化的房间状态。

若某次任务需要变更上述任一边界，必须先记录变更前的精确值并定义对应恢复方案，以遵守[持久状态不变量](../AGENTS.md#invariants)：限定范围的恢复只能还原已记录的值。常规更新脚本不承载一次性基础设施分支逻辑。

切换前的旧版本仅保证保留至健康检查与发布后验收完成。脚本会将其留在原目录并打印路径，但不承诺此后长期保留。它不是持续维护的备份；历史版本由 Git 与不可变构建产物负责。

部署完成后，已打开的网页可能请求上一版本的延迟加载模块。受影响的设置操作会提示加载失败并提供手动刷新入口。刷新会按页面常规流程结束分享、播放和语音，由用户自行决定何时刷新。该机制复用 [Vite 的加载错误事件](https://vite.dev/guide/build.html#load-error-handling)及现有界面错误提示。协议与存储数据兼容性仍由[版本兼容承诺](./standards/versioning.md#public-compatibility-promise)约束。

## 托管平台一键部署

Vercel 可以托管 Web 静态资源，且其 [WebSocket 支持已正式可用](https://vercel.com/changelog/websocket-support-is-now-generally-available)。但这并不意味着当前 Piik Server 是无状态函数（Function）：它维护着在线频道权威状态、持久化 SQLite 文件以及 Native UDP 传输。其固定 UDP 媒体入口必须独立于 HTTP/WebSocket 可达；可访问的 HTTP 隧道或声明具备转发能力，都不能证明媒体路径连通。这些监听配置见[服务端公网源站与 UDP 参考](../crates/server/README.md#public-origin-and-udp)。Functions 存在[单次调用时长上限](https://vercel.com/docs/functions/limitations)与[只读文件系统（仅提供临时暂存空间）](https://vercel.com/docs/functions/runtimes)；较新的 [Daemons 测试版](https://vercel.com/docs/daemons#what-does-the-daemons-beta-support)同样仅提供临时存储。

即使把前端托管在 Vercel，仍需要外部运行的 Piik Server 提供匹配资源、源站准入和持久化数据。官网的静态副本不是 Piik 站点部署。在常规房间交互、服务重启与点对点传输均已在目标托管模型上验收通过之前，不要提供一键部署 Server 按钮。现有的 Server 压缩包与 Compose 服务仍是官方支持的起点；应选择持久化主机，而不是为了适配托管徽章改变房间模型。

### Fly.io 候选方案

[Fly 配置示例](../deploy/fly/fly.toml.example)复用现有 Server 镜像，采用单台常驻 Machine 配一个持久化数据卷。其完整验收仍在[待办清单](./todo.md)中。示例中的 CPU、内存与磁盘规格仅作起步参考，并非容量保证。

[Fly UDP](https://docs.fly.io/networking/udp-and-tcp) 需要独立 IPv4 地址、`fly-global-services` 绑定地址以及一致的内外部端口。模板将 HTTP 监听在 `0.0.0.0:8787`，将 UDP 监听在该别名的 8787 端口；Server 的公网 UDP 地址即分配到的 IPv4 加同一端口。HTTPS/WebSocket 流量经由 Fly HTTP 服务，媒体流量走独立的 UDP 服务。

开展经授权的隔离试用时，先将模板复制到仓库外命名为 `fly.toml`，再按 [Fly 配置文档](https://docs.fly.io/reference/configuration)调整：

1. 选定应用名称与区域，并固定包含 UDP 主机名绑定支持的 3.0 镜像。保留其镜像摘要（digest）以备恢复；`latest` 标签可能仍指向 2.x。镜像发布仍属于单独的发布动作。
2. 用 `fly apps create <app-name>` 创建应用，再用 `fly ips allocate-v4 --app <app-name>` 分配独立 IPv4。这些操作会产生计费资源，请一并核算所选区域的计算、存储卷、IP 与流量费用，并将模板中仅作示例的 IP 替换为实际地址。
3. 设置精确的公网 HTTPS 源站地址，通常为 `https://<app-name>.fly.dev`。通过私有标准输入执行 [`fly secrets import --stage --app <app-name>`](https://docs.fly.io/flyctl/cmd/fly_secrets_import) 导入私有的所有者种子 `PIIK_OWNER_KEY`，避免凭据进入模板或命令行历史。在试用配置中开启[服务端转发](../crates/server/README.md#server-forwarding)以验证 Server 媒体路径。
4. 执行 `fly deploy --config /path/to/fly.toml --ha=false`，使用选定镜像部署并在首次部署时创建配置的数据卷。确认恰好只有一台 Machine 挂载该卷，保持单一权威实例；额外独立数据卷不会同步复制频道状态。更新使用常规滚动策略，会短暂断开该单台 Machine 上的参与者连接。

持久化挂载点保留镜像默认的 `/home/nonroot` 数据路径与 UID/GID 65532。Fly 的可写临时根文件系统提供 `/tmp` 供备份与恢复暂存；持久化数据绝不应放在 `/tmp`。验收前请实测一次房间备份与恢复，以确认两个目录的实际权限。[Fly Volumes](https://docs.fly.io/volumes/overview) 可跨重启和部署保留数据，但绑定在特定物理宿主机上。请保留独立的私有备份；仅靠云商快照不足以证明可恢复。

完整验收需确认：公网健康检查与匹配的 Web 资源正常、常规房间中的聊天与画面/声音或文件能经 Server UDP 路径传输、且在 Machine 重启和更换镜像后仍保留身份、房间策略与历史记录。同时演练备份恢复以及重新挂载同一数据卷。替换镜像前记录镜像摘要、数据卷和配置；应用层恢复即使用同一数据卷与密钥重新部署原镜像，数据层恢复则执行下方独立验证过的备份恢复流程。本地 Server 测试无法证明云商的挂载权限、UDP 入站连通性或房间生命周期。

## 构建主机

从干净且精确的源码提交开始，准备匹配版本工具：Node 见 [`.node-version`](../.node-version)，npm 见 [`package.json`](../package.json)，Rust 见 [`rust-toolchain.toml`](../rust-toolchain.toml)（含 `wasm32-unknown-unknown` 目标），以及 [CI 工作流](../.github/workflows/repository-hygiene.yml)中安装的 `wasm-bindgen-cli` 与 `cargo-about` 版本。

构建 Linux Server 还需要对应架构的 musl Rust 目标、musl C 编译器与 binutils。Server 压缩包采用静态链接；Linux App 构建则使用 GNU/GStreamer。

```sh
npm ci
npm ci --prefix site/docs
npm run check
node scripts/package-server-release.mjs <output-directory-outside-repository>
```

打包脚本会拒绝脏工作区，按当前精确提交构建浏览器前端资源与原生 Server 二进制（加 `--arch arm64` 可构建 linux/arm64），记录完整提交哈希，生成运行时压缩包以及含路径/大小/SHA-256 的清单（manifest）和发布描述文件（release descriptor），随后自动解包自检。压缩包内含 `piik-server`、`web/`、`LICENSE`、`THIRD-PARTY-NOTICES.txt` 与 `REVISION`。将压缩包、清单与描述文件一并上传至 `/opt/piik3/uploads`。Linux Server 包使用固定目标文件名：x64 为 `piik-server-linux-amd64.tar.gz`，ARM64 为 `piik-server-linux-arm64.tar.gz`，并附带同名 `.manifest.tsv` 与 `.release.json` 旁路文件（`releaseId` 与完整源码 SHA 保存在描述文件及 `REVISION` 中）。部署脚本会拒绝与宿主机架构不匹配的程序包。

传入 `--os windows --arch amd64` 可将同一 Server 核心打包为 `piik-server-windows-amd64.zip`，其中 Linux 可执行文件替换为 `piik-server.exe`。它共用相同的描述文件与校验清单；容器与 `release-server.sh` 仅支持 Linux。Windows 运行方式见 [Rust 服务端启动参考](../crates/server/README.md#run)。

公开 Release 页面只放可直接运行的程序包，并在发布说明正文中列出各包校验和。请在仓库外保留原始完整构建输出，以备后续托管部署或镜像补传使用：描述文件、清单及其他候选产物在 CI 中仅保留 14 天，且不作为公开 Release 附件。不要为了补全缺失元数据或文件字节而重新构建已发布版本。

Server 与 App 共用构建身份和前端构建器。

要在匹配目标之间复用同一份前端构建，请在干净源码和目标 `PIIK_BUILD_VERSION` 下运行一次 `npm run build:web`。构建器会在 Web 目录旁生成 `build/channel-web.build.json` 回执，记录版本、源码提交以及每个文件的路径、大小和 SHA-256。请将前端目录与相邻回执一并复制。App 组装、App 候选打包、Server 打包与 `build-android.mjs` 均支持 `--web /path/to/channel-web`，并使用同一套完整目录树与引用资源校验。每个打包入口在开始原生编译前都会对照回执校验自己的副本并直接使用；若输入不匹配或不完整则直接失败，不会悄悄重建。与该入口待清理构建目录重叠的输入路径（含经由符号链接到达的路径）也会在清理前被拒绝。不传 `--web` 时各入口沿用常规构建路径。脏工作区的开发构建仍可在本地使用，但不会生成可复用回执。复用 Web 字节不能替代各自的 Native 或程序包运行时检查。

构建出的前端目录还包含 `asset-integrity.json`（全量 SHA-384 摘要与 `.wasm` 原始字节上限）以及供服务端注入的模板 `index.external.html`（Rust 服务端会拒绝直接静态访问该模板）。独立 Server 与 Piik App 默认使用 `PIIK_ASSET_BASE=self`，从自身源站提供全部资源；可选镜像配置见[服务端公网源站与 UDP 参考](../crates/server/README.md#public-origin-and-udp)。

App 组装需在对应目标平台上运行，并开启采集特性编译 Rust 运行时。使用 `--with-tunnel` 或制作桌面发布包时，请安装 [`.go-version`](../.go-version) 指定的 Go 版本。两种方式都使用[共用的 cloudflared 构建脚本](../mobile/cloudflared/README.md)。

```sh
node scripts/assemble-app.mjs \
  /outside/repository/piik-app \
  --target windows-amd64 \
  --with-tunnel
```

组装脚本会拒绝脏工作区或提交不一致的状态，输出包含 App 可执行文件、`web/`、可选的公网链接辅助程序、许可声明及匹配 `REVISION` 的单一目录。必填 `--target` 必须是 `windows-amd64`、`linux-amd64`、`linux-arm64`、`darwin-arm64` 或 `darwin-amd64` 之一。组装不生成安装器、发布标签或兼容包。

macOS App 组装需要对应原生 SDK；Linux App 组装需要发行版的 GStreamer 开发库和运行时插件。仅作转发的 Server 无需采集或转码依赖。

Windows 将图标嵌入 Rust 可执行文件。Linux 在 `share/` 下生成 freedesktop 桌面入口和图标。macOS 遵循 [Apple 的应用包布局](https://developer.apple.com/documentation/bundleresources/placing-content-in-a-bundle)，将 Mach-O 主程序和辅助程序放在 `Contents/MacOS/`，将图标、`web/`、许可声明与 `REVISION` 放在 `Contents/Resources/`。单独移动 `.app` 即可保留全部运行时依赖。

Mac 构建先为本地编译的辅助程序签名，再为整个应用包签名。静态检查对解压后的应用包执行 `codesign --verify --deep --strict`。这种临时签名（ad hoc）用于验证完整性，不提供开发者身份认证或 Apple 公证。首次打开的体验须在 Mac 上用浏览器下载并保留隔离属性，从 Finder 启动验收。

CI 与本地发布候选构建均在目标原生操作系统上使用同一封装脚本：

```sh
node scripts/package-app-candidate.mjs \
  windows-amd64 \
  /outside/repository/app-candidate
```

该脚本会校验固定版本的 cloudflared 源码包，编译辅助程序和集成原生采集的目标 App，在解压后的目录中实际运行每个打包组件，最终输出单个 `.zip` 及其 SHA-256 文件。

已组装或已解压的 App 目录也可单独检验：

```sh
node scripts/check-app-package.mjs static windows-amd64 /path/to/package <version> <full-revision>
node scripts/check-app-package.mjs runtime windows-amd64 /path/to/package <version> <full-revision>
```

静态检查（`static`）在不启动打包二进制的前提下校验目录内容、可执行文件架构、许可声明和 Web 源码身份，并明确将运行检查标记为 `not-run`；编译内嵌的构建身份仍需运行时检查验证。运行时检查（`runtime`）使用隔离数据目录执行与候选打包相同的原生启停校验。两项独立检查均不写入发布元数据。候选打包封装脚本始终要求两者都通过后才输出发布描述文件；受限环境可以静态检查组装产物，但不得以此宣称完成运行时验收。

App ZIP 使用常规 Store/Deflate 压缩与不带 `.` 或 `..` 路径段的相对条目名（Windows 资源管理器会将含 `./` 条目的压缩包显示为空），同时保留隐藏文件及 Unix 可执行权限位。Windows 打包还会调用资源管理器的 ZIP 读取器校验每个条目，防止写入库能读而资源管理器无法打开。

请将发布描述文件与成功的部署输出作为发布元数据留存。

开展本地发布演练时，先设置 `PIIK_BUILD_VERSION` 为目标稳定版本，再构建共享 Web 包，并在所有注册的 Server、App 与 Node SDK 打包任务中保持相同版本。在对应目标主机上运行 [CI 矩阵](../.github/workflows/repository-hygiene.yml)中的打包命令（Linux Server 镜像含 `npm run check:container`）。将各任务的压缩包与旁路文件汇集到同一目录后执行预演检查：

```sh
node scripts/publish-release.mjs /path/to/artifacts VERSION FULL_SOURCE_SHA --dry-run
```

手动触发 `app_checks=true` 会在校验通过后运行 Server 与 App 目标矩阵。待显式开启[自动发布](./operations/github.md)后，合并入 `main` 的提交将运行同一流水线并发布已验证产物。其他触发 CI 的事件见[自动发布策略](./standards/versioning.md#automatic-publication)。流水线不会向 `main` 回写发布记录提交：版本身份由发布描述文件与 Git 共同承载。工作流也不会直接部署到运行中的应用服务。

切勿在资源受限的生产主机上编译或运行完整仓库检查。生产主机只需运行打包好的二进制文件，不需要安装 Node、npm 或开发依赖。

## 更新检查

构建产物携带产品版本号与完整源码提交哈希。打包脚本依据发布计划或精确 Git 标签，将同一身份注入 Server、App 和 Web；未打标签的本地候选版本使用 `development`。Schema-2 包描述文件记录同一对身份及产物哈希。版本排序与首次公开发布门槛见[版本策略](./standards/versioning.md)。

App 启动页与频道内的 App 控件会在后台检查已安装 App 的构建身份，按[发布源策略](./standards/versioning.md#release-sources)使用 GitHub 与 AtomGit 备用源。该策略定义来源可信校验、版本比较以及「更新版本」与「不同构建」的区分。

Rust Server 提供[一次性运维检查命令](../crates/server/README.md#run)，并为正式发布构建在启动时输出一次非阻塞更新提示。更新检查只获取元数据，不会自动安装更新、替换文件或中断正在进行的分享。

## 隔离 2.x 与 3.0 部署

**继续使用或恢复 2.x**。部分旧版 Compose 默认使用 `latest`，再次拉取前请先固定到原来的版本。若容器反复重启，日志里出现 `Detected Piik 2.x configuration` 或 `rooms.sqlite`，说明新版 Server 在打开旧数据前已停止。保留原来的 Compose 项目、数据卷和配置。

1. 在原项目的 `.env` 中把 `PIIK_IMAGE` 设为之前运行的确切镜像。比如，原来用的是 v2.9.0，就填 `ghcr.io/tntcrafthim/piik:v2.9.0`。终端环境变量或 Compose 中写死的 `image:` 可能覆盖这个值。
2. 在原目录运行 `docker compose config --images`。确认显示的是原来的标签或摘要后，运行 `docker compose up -d`，再用 `docker compose logs piik` 查看启动结果。保留数据卷。

**全新部署 3.0**。切换公网地址前备份原安装。在另一个目录使用 [3.0 Compose 文件](../deploy/container/compose.yaml)和[新的环境配置](../deploy/container/.env.example)。将模板另存为与 `compose.yaml` 同目录的 `.env`，把 `PIIK_IMAGE` 设为已发布的对应 3.0 镜像标签或摘要，`PIIK_WEB_ORIGIN` 设为公网 HTTPS 源站地址，`PIIK_OWNER_KEY` 设为私密且稳定的密钥。按下文选好端口后，在该目录运行 `docker compose config --images`，确认显示的是 3.0 镜像再运行 `docker compose up -d`。删除数据库无法解决配置不兼容的问题。

3.0 的 Compose 项目名为 `piik3` 并挂载独立数据卷；systemd 示例以 `piik3.service` 安装，环境文件位于 `/etc/piik3/piik.env`，发布版本位于 `/opt/piik3`，数据位于 `/var/lib/piik3`。两套示例默认都监听 TCP 8787 端口，若 2.x 服务仍在运行，请在独立主机上分阶段部署或选择不冲突的端口：Compose 修改 `PIIK_HOST_HTTP_PORT`，systemd 在环境文件中修改 `PIIK_PORT`，并将 3.0 反向代理指向对应端口。同时配置空闲的 `PIIK_UDP_PORT`，并核实该端口的公网 UDP 地址与防火墙放行规则。下文的原子切换脚本用于在首次安装完成后更新已有的 3.0 systemd 服务。

## 原子切换

该脚本要求宿主机上已运行打包好的 Rust 发布版本，并符合上文目录与服务布局。全新部署请使用对应的 systemd 或容器示例；基础设施变更遵循[发布边界](#发布边界)。

在将频道调度或在线状态改动发布到高负载共享频道之前，先在隔离沙箱中演练候选版本：从 [Server 检查](../crates/server/README.md#checks)开始，按目标托管模式重复重叠建房、空资料读取与另一客户端独立加入频道，并覆盖隐藏房间、重连以及备用链路失败场景。使用合成身份和独立数据目录，记录获得 Welcome 的客户端数量、完成的操作数及尾延迟，并确认无关客户端看不到隐藏房间。切换线上服务前先查清任何卡顿。

使用已上传的发布描述文件执行仓库内的服务更新入口：

```sh
sudo env PIIK_WEB_ORIGIN=https://share.example.com \
  bash /path/to/repository/deploy/release-server.sh \
  /opt/piik3/uploads/piik-server-linux-amd64.release.json
```

若服务监听在其他 TCP 端口，在 `sudo env` 中一并传入 `PIIK_PORT`，使脚本探测匹配的本机回环端点。

当 Demo 站点独立完成安装并通过 `piik3.service` 提供服务后，在描述文件参数前传入 `--demo-caddy`。该选项会检查 Caddy 代理状态，并确认已下线的旧资源不再存在于直连源站；新资源与健康检查仍通过公网 HTTPS 源站执行。

脚本执行流程如下：

1. 获取部署锁以防两次切换交错，并校验描述文件、提交哈希、压缩包、清单、当前进程、Piik 与代理服务状态及公网源站；
2. 拒绝异常压缩包路径、符号/硬链接、非普通文件类型或重复 inode，确保解包只在新发布目录内写入普通文件；
3. 解包到新的发布目录，逐一核对每个文件的哈希与大小；
4. 校验可执行文件、内置前端与所需运行时动态库；
5. 验证旧发布目录与新发布目录之间不存在共享的普通文件 inode；
6. 原子切换 `/opt/piik3/current` 符号链接，启动服务，在限定时间内轮询本机健康检查，并分别检查一次[频道写入线程进展](#发布后验收)与公网健康检查；
7. 在尚未尝试启动新 Server 之前若发生切换失败，自动恢复原服务。

切勿对发布文件创建硬链接，或在完成 inode 校验前递归修改权限：元数据变更会同时污染新旧两个发布版本。检查服务状态时应将其作为数据读取（`systemctl show`），不要在严格 shell 错误捕获下直接当作裸命令判断。

## 持久状态

`PIIK_DATA_DIR` 存放 Server 的域目录与房间数据库，其内部结构见[房间数据模型](./research/channel-storage-and-identity.md)。该目录及其权限归 systemd 服务所有，位于不可变运行时发布目录之外。`channel.sqlite` 与 `rooms/` 下的房间数据库均启用 SQLite `WAL` 与 `synchronous = FULL`；持有活跃读快照期间，旧 WAL 帧的截断回收可能顺延至快照退出后生效。服务重启后会恢复已保存的身份、房间策略和已确认历史；在线参与者、路由与媒体连接会自动重建。

可选的自建 Piik 隧道服务（`piik-server tunnel`）须使用独立的 `PIIK_DATA_DIR`（内含 `WAL + synchronous=FULL` 模式的 `relay.sqlite` 与 `relay.lock`，为保持存储兼容沿用该文件名）和监听端口，在控制域提供 `/healthz`（`piik-tunnel`），默认分配 6 位随机字符起步、冲突时自动延长的子域名（既有 16 位历史记录继续保留），按源 IP 实施 `10/min` 注册限流，支持在本机通过 `piik-server tunnel revoke <channel-id-or-origin>` 作废频道，并将已作废的频道 ID 与密钥摘要（`key_digest`）永久写入 `retired_channel` 墓碑表以确保永不重分。公开运营的隧道服务也可通过 `--web-dir` / `PIIK_TUNNEL_WEB_DIR` 优先向访客直接提供自身配置的静态网页并只经隧道转发数据接口（默认使用 `PIIK_ASSET_BASE=self`，除非运营者显式指定外部镜像），以及通过可重复的 `--tunnel-url` / `PIIK_TUNNEL_URLS` 配置最多 5 条运营方菜单入口与可选的自定义 `404` 离线页（支持远程 HTTPS 网页或本地 `.html`/`.htm` 静态文件）。切勿将 `relay.sqlite` 回退到旧副本以免令已作废地址或密钥复活（如恢复备份须保留墓碑并集）；若与频道服务共用 Caddy 或 Nginx 反向代理，重载配置前须配置 `stream_close_delay` 或安排在低峰并留意 WebSocket 断连影响。详见[Piik 隧道参考](../crates/server/README.md#piik-tunnel)。

## 发布后验收

客户端卡在等待 Welcome 时，HTTP 服务仍可能正常响应 `/healthz`。更新脚本还会直接向本机回环监听器发送一次不带凭据的 `GET /channel/identity`。频道写入线程会校验该请求，并在不创建用户或会话的情况下返回 HTTP 403 与 `{"error":"forbidden"}`。超过 5 秒超时或返回其他响应均判为验收失败；请保留当前数据并按[恢复与回滚](#恢复与回滚)处置。

流量恢复后再次复核：在 `slow_channel_tick` 日志中对比 `turnWaitMs`（队列与调度延迟）和 `expireMs`（过期处理与派发耗时）。`create_room` 日志以 `reply_written` 结束表明服务端已写回响应。同时在客户端实际验证一次进房准入。

仅验证与本次发布相关的边界：

- 本机与公网 `/healthz` 返回 `piik-channel`；
- 公网 HTML 引用了新的不可变主资源文件；
- Piik 与所选反向代理处于预期的运行和重启状态；
- 所选媒体路径通过本次发布的网络冒烟测试；
- `current` 符号链接与线上服务的 `REVISION` 与发布描述文件一致；
- 频道身份、房间准入/托管及所选媒体通过对应范围的冒烟检查；
- 本次任务未涉及的基础设施、配置、密钥、端口与持久状态均未发生变更。

代表性网络、移动端、音频、20 观众并发及长稳压测证据归属[验证状态](./verification-status.md)，不属于常规发布后验收。

## 恢复与回滚

在尝试启动新 Server 之前，更新脚本可以撤销切换：将符号链接恢复至原发布路径、重启服务并校验健康状态。一旦尝试启动新 Server，它可能已经写入了持久状态；此时启动失败或验收失败会以非零状态码退出，并将选中的新版本与数据保留在原地供运维人员处置。若出现公网主脚本摘要不匹配，先比对报错资源、源站与发布清单中的摘要，再选择与存储兼容的恢复方案。

[频道目录升级](./research/channel-storage-and-identity.md)会在首次打开时将频道数据库（`PIIK_DATA_DIR` 下的 `channel.sqlite`，或本机托管 Piik App 应用数据目录下的 `domain/channel.sqlite`）从 SQLite schema 2 升级到 3；`rooms/` 下的房间数据库与 `app.sqlite` 格式不变。升级前请先在服务停止后，单独备份并核验数据目录与配置文件快照。用 Piik 3.0.x 或 3.1.x 打开升级后的数据库会报错 `unsupported_storage_version`。切勿手工修改 SQLite `PRAGMA user_version`。优先使用能够读取当前格式的新版软件处理故障；如确需退回旧程序，只能在隔离环境中成套恢复升级前快照，并在重新开放访问前逐一核对之后发生过的成员授权、撤权和邀请重置，无法核实则继续保持离线。

基础设施或持久状态的恢复需单独进行，且仅限于该任务实际改动过的范围。不要因纯应用层故障去回滚整台服务器、旧防火墙规则或旧密钥集。

如果某次任务会变更持久化房间数据，请预先准备并验证独立的 [SQLite 备份](https://www.sqlite.org/backup.html)，恢复时将数据、配置与应用版本成套还原。恢复旧数据可能令已吊销的凭据重新生效；重新开放外部流量前，必须核查此后发生过的权限与凭据变更。
