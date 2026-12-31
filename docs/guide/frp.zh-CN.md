# 用 frp 给 Piik 设置固定公网地址

[English](./frp.md) · 简体中文 · [文档中心](./README.zh-CN.md)

使用 Piik 2.x 时，请看 [2.x frp 配置](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/guide/frp.zh-CN.md#让-piik-生成正确的邀请)。

在 Piik 3.x 中，用 frp 可以给家里的 Piik App 或内网里的 Piik Server 一个固定网址。只有运行 Piik 的一端需要配置，朋友用浏览器打开房间邀请即可。

| 要填到哪里 | 地址从哪里来 |
| --- | --- |
| frp 的本地目标 | Piik **网页服务**的本地 IP 和端口。本文以 `127.0.0.1:8787` 为例，启动器和 Piik 运行在同一台机器上。 |
| Piik 的公网地址 | 朋友能访问的 HTTPS 域名，包含服务商分配的公网端口，例如 `https://piik.example.nyat.app:21080`。请换成你的实际地址。 |

## 取得公网地址

### SakuraFrp（樱花映射）

1. 在运行 Piik 的电脑上打开樱花映射启动器。登录樱花账号，把管理面板「用户信息」里的访问密钥填进启动器。[启动器图文说明](https://doc.natfrp.com/launcher/usage.html)
2. 在「隧道列表」创建 **TCP** 隧道，选择允许网页流量的节点。本地 IP 填 `127.0.0.1`，本地端口填 Piik 的网页端口。远程端口留空让平台分配，**自动 HTTPS** 选**自动**。这样朋友用 HTTPS，本机 Piik 仍接收 HTTP。[网页隧道设置](https://doc.natfrp.com/app/http.html) · [自动 HTTPS](https://doc.natfrp.com/frpc/auto-https.html)
3. 到管理面板的「子域绑定」申请一个 `nyat.app` 子域名，点「新建绑定」并选中刚建的隧道。启动或重启隧道，等日志显示已为该域名加载证书。把日志里的**域名和公网端口一起**复制，加上 `https://`，即为下节要填的地址。[子域绑定与证书图文说明](https://doc.natfrp.com/bestpractice/domain-bind.html)

### 自建 frps

两台机器使用相同版本的 frp。以下示例已用 [frp 0.72.1](https://github.com/fatedier/frp/releases/tag/v0.72.1) 验证。先生成一串随机密钥，妥善保管。**检查配置和启动前**，把它设为两个进程的环境变量 `FRP_TOKEN`。未设置或留空时，示例配置会校验失败。

1. **公网服务器**。将 [frps 配置示例](../../deploy/frp/frps.toml.example) 保存为 `frps.toml`。运行 `frps verify -c frps.toml` 检查配置，通过后运行 `frps -c frps.toml`。允许 Piik 所在的电脑访问 TCP 7000 端口。示例要求使用 TLS，映射端口只监听 `127.0.0.1:8787`。
2. **Piik 所在的电脑**。将 [frpc 配置示例](../../deploy/frp/frpc.toml.example) 保存为 `frpc.toml`。将 `relay.example.com` 换成 frps 的域名，`localPort` 填 Piik 的网页端口，`remotePort` 保持为 frps 允许的 `8787`。运行 `frpc verify -c frpc.toml`，通过后运行 `frpc -c frpc.toml`。
3. **公网 HTTPS 地址**。将你的域名解析到公网服务器，替换 [nginx 配置示例](../../deploy/nginx/piik.conf.example) 中的 `share.example.com`，为域名配置受信任的证书。nginx 在 443 端口接收 HTTPS 请求，将 HTTP 和 WebSocket 流量转发到 `127.0.0.1:8787`。不要对公网开放 8787 端口。

## 在 Piik 中设置公网地址

### 桌面 App

在启动页选**修改设置 → 公网访问 → 自有地址**，填入公网 HTTPS 地址。将隧道的本地目标与页面显示的**本机转发目标**对齐，点**在本机启动 Piik**。

### 已部署的 Server

将 `PIIK_WEB_ORIGIN` 设为公网 HTTPS 地址，例如 `https://piik.example.nyat.app:21080`。如果已有网页主地址，只想单独设置邀请地址，保留原主地址，将 `PIIK_INVITATION_ORIGIN` 设为隧道的公网地址。

重启 Server。将 frp 指向 Server 的 HTTP 端口（`PIIK_PORT`，默认为 `8787`）。容器部署时，使用宿主机上发布的网页端口。

公网地址填到端口为止。复制邀请时，Piik 会自动补上房间路径和私密房间的邀请信息。

## 从外网验证

在 Piik 房间里复制**完整邀请链接**或显示二维码，让朋友用手机流量打开。能进入房间并收到一条新聊天消息，说明网页和信令已通。保持 Piik 与隧道运行，再开始分享，确认朋友能看到画面、听到声音。

- **打不开或提示证书不受信任**时，核对邀请中的域名和公网端口，再到樱花日志确认隧道已启动、已为这个子域名加载证书。[樱花映射排查](https://doc.natfrp.com/faq/site-inaccessible.html)
- **聊天正常，画面连接不上**时，网页隧道已经工作。画面和声音另走 WebRTC，可以先让一方换用手机热点重试。[媒体网络排查](./network.zh-CN.md)

<details>
<summary>Server 也需要通过 frp 中转媒体</summary>

另建一条 UDP 隧道，记录服务商分配的公网 IP 和 UDP 端口。网页隧道继续使用原来的地址。

将隧道转发到 `PIIK_UDP_PORT`，`PIIK_UDP_PUBLIC_ADDRESS` 填实际的公网 `IP:端口`。然后在 Server 上启用[服务器转发](../../crates/server/README.md#server-forwarding)。

</details>
