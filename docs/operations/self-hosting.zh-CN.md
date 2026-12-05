# 部署 Piik Server

[English](./self-hosting.md) · 简体中文 · [文档导航](../guide/README.zh-CN.md)

在自己的服务器上部署 Piik，让朋友用浏览器打开你管理的网址。

<div class="guide-task-index">

- [先在本机试用](#先在本机试用)<br>
  下载程序，打开本机网页。
- [使用 Docker Compose](#使用-docker-compose)<br>
  在 Linux 上部署容器。
- [对外提供服务](#对外提供服务)<br>
  配置域名、HTTPS 和防火墙。
- [无域名的内网部署](#无域名的内网部署)<br>
  用内网 IP 在家里或虚拟局域网分享。

</div>

## 先在本机试用

服务端提供 Linux x64／ARM64 和 Windows x64 程序包。

从 [GitHub Releases](https://github.com/TNTcraftHIM/Piik/releases) 或
[AtomGit 镜像](https://atomgit.com/TNTcraftHIM/Piik/releases)下载对应架构的服务端程序包。
Linux 可运行 `uname -m` 查看架构：

| 平台 | 程序包 |
| --- | --- |
| Linux `x86_64`（x64） | `piik-<revision>-runtime.tar.gz` |
| Linux `aarch64`（ARM64） | `piik-<revision>-linux-arm64-runtime.tar.gz` |
| Windows x64 | `piik-<revision>-windows-amd64-runtime.zip` |

在 Debian 或 Ubuntu 上，可用 [systemd 安装脚本](./service-management.zh-CN.md#systemd)将 Piik 安装为服务，并设置开机启动。

Linux 解压后，在该目录运行：

```sh
./piik-server
```

Windows 解压后，在该目录打开 PowerShell，运行 `./piik-server.exe`。

打开 `http://localhost:8787` 即可试用。需要让朋友通过互联网访问时，
继续完成下方配置。如果只想在自己的电脑上临时开房间，可直接使用 [Piik App](../guide/getting-started.zh-CN.md#用-piik-app-分享)。

## 使用 Docker Compose

在已安装 Docker Compose v2 的 Linux x64 或 ARM64 服务器上，将两个部署文件下载到空目录中：

```sh
curl -fsSLo compose.yaml https://raw.githubusercontent.com/TNTcraftHIM/Piik/v2.8.1/deploy/container/compose.yaml
curl -fsSLo .env https://raw.githubusercontent.com/TNTcraftHIM/Piik/v2.8.1/deploy/container/.env.example
echo 'PIIK_IMAGE=ghcr.io/tntcrafthim/piik:v2.8.1' >> .env
```

在 `.env` 中，将 `PUBLIC_BASE_URL` 设为参与者打开的 HTTPS 网址。在 `STUN_URLS` 中，将 `share.example.com` 换成直接解析到服务器的域名，以便接收 UDP 流量。先运行第一条命令检查配置，通过后再启动 Piik。

```sh
docker compose run --rm piik --check-config
docker compose up -d
```

接着[配置 HTTPS](#2-配置-https)并[放行端口](#3-放行端口并检查)。保留 `piik-data` 数据卷，其中保存房间数据。需要备份或升级时，见[容器维护](./service-management.zh-CN.md#容器)。

## 对外提供服务

准备一台受支持的服务器，以及一个指向服务器公网 IP 的域名。
下文以 `share.example.com` 为例，请替换成自己的域名。

### 1. 配置并启动 Piik

在程序旁新建 `.env` 文件：

```dotenv
PIIK_ENV=production
LISTEN_HOST=127.0.0.1
PUBLIC_BASE_URL=https://share.example.com
STUN_URLS=stun:share.example.com:3478
MAX_VIEWERS_PER_ROOM=20
SITE_ACCESS_PASSWORD=
```

使用普通用户，在该目录执行：

```sh
./piik-server --check-config
./piik-server
```

Windows 请在 PowerShell 中改用 `./piik-server.exe --check-config` 和
`./piik-server.exe`；`.env` 文件和端口配置相同。

程序会自动读取 `.env`，并将房间数据保存在工作目录的 `rooms.sqlite` 中。
`SITE_ACCESS_PASSWORD` 留空时，进入站点无须口令；
如需设置口令，填写你想使用的口令即可。房间邀请与加入权限仍由房主管理。

`PUBLIC_BASE_URL` 应与浏览器访问的网址一致，包括 HTTPS 和非默认端口。
只使用这个地址时，`ALLOWED_ORIGINS` 不设置或留空即可；已有的非空值会覆盖此默认值，
旧地址未更新可能导致[创建房间返回 403](../guide/troubleshooting.zh-CN.md#创建房间返回-403)。

<details>
<summary>调整观众上限和空房间保留时间</summary>

`MAX_VIEWERS_PER_ROOM` 可设置每房观众上限，不含房主，支持 `1..20`，修改后重启生效。
人数越多，对网络和转发资源的需求也可能增加。默认值及 App 房间的区别见
[人数限制](../standards/configuration.md#room-capacity)。

公开站点可选设 `ROOM_EMPTY_TIMEOUT_SECONDS=3600`，重启后，无人在线的房间会在空置一小时后
回收；房间号用满时，会提前回收最早创建的空房间，仍有人在线的房间不受影响。
被回收的房间需要重新创建并发送邀请。不设置或设为 `0` 则保持默认的长期保留行为，
详见[房间保留策略](../standards/configuration.md#room-retention)。

</details>

### 2. 配置 HTTPS

如果已有 HTTPS 反向代理，将请求转发到 `127.0.0.1:8787`，并启用 WebSocket 支持。
如果还没有，可以[安装 Caddy](https://caddyserver.com/docs/install)，在 Caddyfile 中加入：

```text
share.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

重新加载 Caddy。域名解析正确且 TCP 80/443 可访问时，它会自动申请和续期证书。
具体操作见 [Caddy 的 HTTPS 代理说明](https://caddyserver.com/docs/quick-starts/reverse-proxy#https)。

nginx 可参考[配置示例](../../deploy/nginx/piik.conf.example)。如果沿用了旧示例，请将
`Permissions-Policy` 改为 `camera=(self), microphone=(self), geolocation=()`，然后重新加载 nginx。
摄像头和麦克风的空白允许列表会阻止浏览器采集，即使用户已授权；`self` 允许本站请求访问。

### 3. 放行端口并检查

在服务器防火墙和云平台安全组中放行 **TCP 80/443**（HTTPS）和 **UDP 3478**（STUN）。
TCP 8787 仅供本机反向代理访问。STUN 域名需要直接解析到服务器，不能只经过 CDN 的 HTTP 代理。
可选服务的端口见[完整端口表](../standards/configuration.md#public-and-private-ports)。
内置 SFU 的媒体流复用 `SFU_UDP_PORT` 指定的单个 UDP 端口。

打开 `https://share.example.com/healthz`，应返回 `{"status":"ok"}`。
随后打开站点，分享一个画面，并用另一台设备加入验证。
上述基础配置使用 P2P 传输，参与者之间需要可用的 UDP 通路。

## 无域名的内网部署

NAS、家用服务器或虚拟局域网可以直接使用 Piik 提供的 HTTPS，无需另装反向代理。
在服务端程序旁创建 `.env`，填写以下配置，将所有 `192.168.1.10` 换成服务器在该网络中的 IP：

```dotenv
PIIK_ENV=production
LISTEN_HOST=0.0.0.0
PORT=8787
PUBLIC_BASE_URL=https://192.168.1.10:8787
TLS_SELF_SIGNED=true
STUN_URLS=stun:192.168.1.10:3478
```

在该目录先运行 `./piik-server --check-config`，检查通过后运行 `./piik-server`；Windows 加上 `.exe`。
在该网络放行 TCP 8787 和 UDP 3478，然后用各台设备打开上述 **HTTPS** 地址。
不需要公网 IP 或域名。如果使用 Docker Compose，还需把网页端口映射
`127.0.0.1:8787:8787/tcp` 改为 `8787:8787/tcp`，让内网设备可以访问。

浏览器会提示证书不受信任。请先核对证书的 SHA-256 指纹，与服务端启动时的
**HTTPS certificate** 信息一致后再继续，见[本地证书确认说明](../guide/troubleshooting.zh-CN.md#本地-https-证书提示)。
临时证书只保存在内存中，重启 Piik 后会更换，需要重新确认。
开麦、摄像头和远控仍需浏览器支持相关接口，并完成各自的正常授权。

<details>
<summary>使用自己的证书</summary>

如果已有自己的证书，关闭 `TLS_SELF_SIGNED`，同时设置 `TLS_CERT_FILE` 和 `TLS_KEY_FILE`，
指向 PEM 格式的证书和私钥文件。Docker 中需将文件只读挂载，并使用容器内的路径。
证书需覆盖 `PUBLIC_BASE_URL` 中的域名或 IP；
`--check-config` 会检查文件配对、地址与有效期，替换文件后需重启 Piik。

</details>

网页端口被占用时，先停止占用服务，或同时修改 `PORT` 与 `PUBLIC_BASE_URL` 中的端口，
再重新发送邀请。

## 可选：启用媒体兜底

在 `.env` 中添加 `SFU_UDP_PORT=7882`，放行 UDP 7882，再重启 Piik，即可启用自动 SFU 兜底。
如果服务器处于 NAT 后方，还需将 `SFU_PUBLIC_IP` 设置为外部可达的公网 IPv4 地址或 DDNS 域名。
域名应直接指向该 IPv4，关闭 CDN 代理。
公网和内部映射的 UDP 端口都应与 `SFU_UDP_PORT` 一致。
服务器需要为实际经由 SFU 观看的观众承担转发负载和出口带宽。
房主需要在开始分享前关闭 **隐私模式**，才会允许使用这条线路。
直连和 SFU 媒体都需要可用的 UDP 通路。

如需所有房间都通过服务器转发，再设置 `SFU_ONLY=true` 并重启。
分享设置中会显示 **服务器转发**。请为每位观众预留服务器带宽；
服务器线路失败时，此模式不会改走 P2P。

## 可选：通过 frp 转发已有服务

需要固定公网地址时，可以使用[公网邀请 frp 指南](../guide/frp.zh-CN.md)。

<details>
<summary>自行配置 frps 和 frpc</summary>

如果 Piik 位于 NAT 后方，且你有一台公网 frps 主机，可用 frp 转发已有的网页和 SFU 端口。
P2P 的 ICE 探测方式保持不变。

将[上方的 HTTPS 代理](#2-配置-https)部署在公网主机，仍转发到 `127.0.0.1:8787`，
并保留 WebSocket 支持。将 `share.example.com` 和 `relay.example.com` 解析到该主机。
除 TCP 80/443 外，放行供 frpc 连接的 TCP 7000 和媒体使用的 UDP 7882；
转发后的 TCP 8787 仅供 HTTPS 代理访问，不对公网开放。

在公网主机配置 `frps.toml`：

```toml
bindPort = 7000
auth.token = "{{ .Envs.FRP_TOKEN }}"
transport.tls.force = true
allowPorts = [{ single = 8787 }, { single = 7882 }]
```

在 Piik 所在机器，将 [frpc.toml.example](../../deploy/frp/frpc.toml.example)
复制为 `frpc.toml`，替换其中的 `relay.example.com`。
为两端的 frp 进程注入相同、非空的私密环境变量 `FRP_TOKEN`。
分别运行 `frps verify -c frps.toml` / `frpc verify -c frpc.toml` 检查配置，
再用 `-c` 指定各自的文件启动。具体用法见 [frp 配置说明](https://gofrp.org/zh-cn/docs/features/common/configure/)
和 [TCP/UDP 转发](https://gofrp.org/zh-cn/docs/features/tcp-udp/)。

Piik 保持 `LISTEN_HOST=127.0.0.1`，并修改 `.env`：

```dotenv
PUBLIC_BASE_URL=https://share.example.com
STUN_URLS=stun:stun.direct.example.com:3478
SFU_UDP_PORT=7882
SFU_PUBLIC_IP=203.0.113.10
```

将示例 IPv4 换成 frps 的公网地址，将 STUN 域名换成直接可达的 STUN 服务。
frpc 的本地与公网 UDP 端口必须都等于 `SFU_UDP_PORT`。
不要通过 frp 转发 Piik 的 STUN 端口：UDP 代理会
[改变 STUN 所观察到的源地址映射](../research/nat-traversal.md#external-forwarding-and-participant-relays)。
重启 Piik，从另一网络验证 HTTPS 健康检查、房间访问及**服务器转发**。

</details>

### 转发 Piik App 的公网邀请

使用 Piik App 2.8 或之后的 2.x 版本时，在电脑上运行 `piik-app --link --public-origin https://share.example.com --port 8787`。v2.7.0 如需固定地址，请用上文的 Server 方式。公网主机使用上文的 HTTPS 反向代理，frpc 仅配置 `piik-web` TCP 代理并转发至 `127.0.0.1:8787`。自行启动 frps 和 frpc。主持人打开本机回环入口，观众邀请和二维码使用固定的 HTTPS 域名。房间访问设置继续生效，音视频使用 WebRTC P2P。仅在局域网分享时使用 `--local`。

### 使用托管 frp 服务

先按[固定公网邀请教程](../guide/frp.zh-CN.md)配置网页入口，里面有樱花映射的面板步骤。
2.x Server 如需通过服务商中转媒体，另选支持普通 UDP 隧道的节点，并采用下表的媒体设置。

| 端点 | 本地目标 | Piik 设置 |
| --- | --- | --- |
| 网页 | `127.0.0.1:8787`，由自己的代理或服务商提供 HTTPS | 将 `PUBLIC_BASE_URL` 设为实际公网 HTTPS 地址，包含所需端口。 |
| 媒体 | `127.0.0.1:<分配的 UDP 端口>` | 将 `SFU_UDP_PORT` 设为相同的本地／公网端口，`SFU_PUBLIC_IP` 设为 UDP 节点的公网 IPv4。 |

例如，服务商分配 UDP `30000` 时，将隧道的本地、公网端口和 Piik 的 `SFU_UDP_PORT` 都设为 `30000`；
网页本地端口仍可使用 `8787`。STUN 仍按上文保持直接可达。
只穿透网页可以承载信令，但不会为严格 NAT 增加 SFU 媒体路线。

可参考 SakuraFrp 的[网页配置](https://doc.natfrp.com/app/http.html)和
[UDP 连通说明](https://doc.natfrp.com/faq/network.html)。节点功能、访问要求与带宽以服务商为准；
Piik 尚未完成该托管服务的实际连通与性能验收。

## 长期运行与更新

Linux 开机启动可参考 [systemd 与容器配置](./service-management.zh-CN.md)。
Windows 可使用已有的服务管理工具或任务计划程序；Piik 不会安装 Windows 服务。
更新时保留 `.env` 和 `rooms.sqlite`：停止服务、备份房间数据、替换新版程序，再启动并检查健康状态和房间访问。
涉及数据格式变化的版本，请先阅读发布说明。

[全部配置与端口](../standards/configuration.md) · [维护者发版工具](../deployment.md)
