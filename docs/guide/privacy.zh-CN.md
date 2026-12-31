# 隐私说明

[English](./privacy.md) · 简体中文 · [文档中心](./README.zh-CN.md)

本说明适用于 Piik 3.x 的 App、浏览器中的房间、你加入的服务器，以及 `piik.tv`、`assets.piik.tv` 和 `demo.piik.tv`。

## 加入房间与分享内容

加入房间时，你使用该站点或 App 保存的昵称。如果运营者设置了房间密码或站点口令，还需输入相应的密码或口令。Piik 没有独立的账号服务。

由你决定何时开始采集画面或声音、使用麦克风、授权远程控制或向设备外发送数据。根据分享的内容和传输方式，房间里的其他人、频道服务器和房间主机都可能收到相应数据。分享的内容包括你选择的画面或声音、房间语音、聊天消息、表情回应、你发送的文件，以及授权有效期间的远程控制输入。

频道保存基本元数据。房间内容保留在房间主机上，文件由持有者保管。自建服务器由其运营者管理。加入 `demo.piik.tv` 时，信令和聊天消息经过项目的演示服务器。参与者通过 WebRTC 传送画面、语音和文件。演示频道不提供 Piik Server 转发。

[一起看本机视频](./sharing.zh-CN.md#一起看本机视频)时，Piik 不会另行发送本机文件名或路径。观看者和转发视频的设备可能收到并保存完整的原文件，包括文件内嵌的元数据。停止分享无法收回已经发出的内容。

## 网络连接

默认情况下，打开频道后，即使你还没进入房间，Piik 也可能开始与频道里的其他设备建立点对点连接。频道里与你直连的人可能得知你的 IP 地址，即使他们在其他房间。Piik Server 运营者可以[设置预连接范围](../../crates/server/README.md#peer-preconnection)（英文），只在同一房间内预先连接，或等活动需要时再连接。

STUN 服务可以看到请求的来源地址和端口。在**局域网访问**模式下，Piik App 只向频道成员提供所选网络上的本地 STUN 服务。App 的**公网访问**模式和独立 Piik Server 默认使用以下服务。

- `stun:stun.cloudflare.com:3478`
- `stun:stun.l.google.com:19302`
- `stun:stun.nextcloud.com:443`

在公网访问模式和独立 Server 上，设置 `PIIK_ICE_SERVERS` 后，运营者指定的列表会替换默认列表，其中也包括运营者添加的 TURN 服务器。详见[网络连接指南](./network.zh-CN.md)。默认 STUN 服务商的隐私政策见 [Cloudflare](https://www.cloudflare.com/privacypolicy/)、[Google](https://policies.google.com/privacy) 和 [Nextcloud](https://nextcloud.com/privacy/)。如使用自建频道，请向运营者确认所选服务及数据处理地区。

### 网页资源

默认情况下，Piik App（所有运行模式）和独立运行的 Piik Server 都直接提供本地自带的网页资源，不自动联网拉取 `assets.piik.tv`。启用 `--web-dir` 的 Piik 隧道节点会优先使用自身配置的静态网页向访客下发界面（仅在部署者显式设置 `PIIK_ASSET_BASE` 时才使用外部镜像）。如部署者需要通过静态资源镜像分担流量，仍可显式设置 `PIIK_ASSET_BASE=piik`（`assets.piik.tv`）或其他镜像地址；本机通过回环地址访问时始终直接读取频道自带的副本。

当部署者显式设置 `PIIK_ASSET_BASE` 开启镜像时，跨站下载镜像资源不会附带 Cookie、房间标识、邀请链接片段或来源页面的完整网址。镜像能看到你的 IP 地址、请求的文件路径，以及 CORS 请求头 `Origin` 中的频道站点地址。如果镜像不可达或校验失败，浏览器会改用频道自带的副本。

### Piik 隧道

在**公网访问 → 自动地址 → Piik 隧道**下，展开 **Piik 隧道服务器地址**即可查看或更改节点，默认是 `https://piik.cc`。频道启动时，App 会连接所选的隧道服务，自动启动也一样。升级到 3.2.1 后，如果旧临时地址设置中既没有保存的隧道节点，也没有明确的提供方记录，下次启动频道时会连接 `piik.cc`。[如何在自动启动前保留 Cloudflare 隧道](./getting-started.zh-CN.md#选择-app-模式)

通过 Piik 隧道发布时，隧道服务会分配一个较短的随机频道子域（`https://<id>.<domain>`，默认从 6 位随机字符起步并在冲突时自动加长，既有 16 位地址继续有效），并保存频道 ID 及 App 本地生成频道密钥的 SHA-256 摘要（作废后会连同摘要保留永久墓碑记录，确保子域与旧密钥永不重分）。只有隧道服务要求填写准入码时，App 才会在你按提示输入后于注册请求中发送，不会落盘或回显。正常运行时，WebRTC 音视频在参与者之间（或所配 ICE 服务器）传输、不经过 Piik 隧道；但由于 HTTPS 在隧道服务及其反向代理处终止（使用 `piik.cc` 时包括 Cloudflare），且由隧道服务提供或转发频道网页和 WebSocket 信令，使用 Piik 隧道仍须信任其运营方不会篡改下发页面或信令（包括其中的 WebRTC DTLS 指纹）。当运营方启用 `--web-dir` 时，隧道服务会优先向访客直接提供自身配置的静态网页，仅将 `/healthz`、`/channel` 与 `/channel/*` 经隧道转发；若运营方通过 `--tunnel-url`（或 `PIIK_TUNNEL_URLS`）配置了运营方入口，默认 `404` 离线页底部会列出这些链接，启用 `--web-dir` 时，链接还会显示在**更多选项**的**来自 `<域名>` 隧道**分组中，位于 Piik 帮助之后、菜单页脚之前（均不附带任何频道、房间或邀请参数）；运营方也可通过 `404=` 配置本地静态页或启动时抓取的远程 HTML 快照来替换默认离线页（以无脚本、禁外联的严格策略原地返回 `404`）。隧道服务会在双向剥离 Cookie 与代理来源 IP 请求头，不会通过代理请求头把访客 IP 地址转交给房主频道，但建立 WebRTC 点对点连接时通信对端仍能看到对方的连接地址。房间托管端以哈希形式保存密码并在本地保留私钥；通过隧道输入房间密码时，终止 HTTPS 的服务方可以读到这次提交的密码。连上后，App 会在后台向固定地址的 `/healthz` 发送请求，不附带邀请参数。若未收到 HTTP 响应且隧道保持连接，一分钟后再检查一次。检查期间可以照常使用和复制地址。

## 更新检查

正式发布的 App、Server，以及 `piik.tv` 首页的版本提示和版本记录，都会先向 GitHub 请求版本元数据，失败时再向 AtomGit 请求。

- GitHub — `https://api.github.com/repos/TNTcraftHIM/Piik/releases/latest`
- AtomGit — `https://api.atomgit.com/api/v5/repos/TNTcraftHIM/Piik/releases`

收到请求的服务可以看到请求的来源地址。检查更新不会安装更新。有关更新请求的数据处理方式，请参阅 [GitHub](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement) 和 [AtomGit](https://docs.atomgit.com/docs/help/home/protocol/privacy-policy/) 的隐私政策。

## 诊断报告

在网页或 App 启动页打开**更多选项 → 反馈问题**，点击**导出诊断报告**。默认开启**脱敏**，隐藏 IP、主机名和端口。Piik 不会上传报告。网页无法确认文件是否已保存，分享前请检查下载记录或你选择的保存位置。

报告不包含身份验证密钥等机密信息、可用于获取访问权限的邀请信息、聊天记录、文件、媒体内容或输入事件。App 在本机用户配置目录中保存本次运行和之前最多九次运行的诊断日志，每次最多 128 KiB。

在频道页面上，只有点击**检查**才会运行**连接自检**。自检读取当前的 App 连接状态，不会另行搜索本机上的 App。频道未连接时，页面会向当前站点请求 `/healthz`。浏览器还会收集 ICE 候选地址，过程中可能访问频道配置的 STUN 或 TURN 服务器。

**到 GitHub 反馈**会打开 GitHub 的问题表单，链接里带有简短信息：Piik 版本、使用端、系统和浏览器、问题类型，以及你运行过的自检结果。表单打开时 GitHub 就会收到这些信息，你提交的 Issue 公开可见。

详见[反馈问题](./troubleshooting.zh-CN.md#反馈问题)和[诊断报告导出规则](../standards/diagnostics.md)。

## 本地存储与备份

App 的应用数据目录保存频道身份、已批准的网址和本机托管的房间数据库。浏览器按站点保存数据。

频道备份包含账号数据和用于恢复频道所有者权限的密钥。请把[频道备份文件](./room-tools.zh-CN.md#备份或复制房间)保存在只有你能访问的地方，不要分享，也不要在反馈问题时上传。

## 项目网站

Cloudflare 提供 `piik.tv` 静态网站和独立文件镜像 `assets.piik.tv` 的访问服务。根据部署方式，GitHub Pages 托管官网的源站或独立的备用站。语言和外观偏好保存在浏览器中。文档搜索使用本地索引。

## 联系方式

如有隐私方面的问题，请通过 [GitHub Issues](https://github.com/TNTcraftHIM/Piik/issues) 联系项目团队。
