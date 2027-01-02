# 进阶网络排查

[English](./network.md) · 简体中文 · [问题排查](./troubleshooting.zh-CN.md)

如果你管理 Piik 频道或负责网络，请按下方的现象排查。能聊天，但看不到画面、连不上语音或无法下载文件时，先[检查连接](./troubleshooting.zh-CN.md#如果看不到分享的画面)。

用浏览器观看无需安装 Piik App。两端接入 App 后可以尝试更多直连方式。服务器转发由频道管理员配置，演示频道 `demo.piik.tv` 不提供这项服务。打不开频道页面或进不了房间时，请查看[问题排查](./troubleshooting.zh-CN.md#常见问题)。

- **同一邀请在别的浏览器里正常**：[检查 WebRTC 限制](#浏览器限制了-webrtc)。
- **换成热点就正常**：[检查原网络的 UDP、VPN 和防火墙](#校园网或严格-nat)。
- **想让异地朋友加入本机频道**：[尝试共用虚拟局域网](#可选虚拟局域网)。
- **有地址发现错误，或可以管理路由器**：[检查 STUN、IPv6 与端口映射](#stunipv6-与路由器检查)。

文字、历史、消息表情和附件描述通过频道连接传送；画面、语音和文件内容使用设备间连接。
聊天也失败时，先查[频道连接与房间托管](./troubleshooting.zh-CN.md#如果聊天或历史记录加载不出来)。

![参与者通过频道与房间托管端交换文字、历史和附件描述；画面、语音和文件内容走点对点连接。](../assets/guide/network-paths.zh-CN.svg)

## 校园网或严格 NAT

如果只有一位观众受影响，先看同一邀请在两个网络上的结果。还没试过时，分享者保持原来的网络，让这位观众换个网络再打开同一邀请。如果只有一个网络无法传送画面或文件，请检查该网络的 UDP、VPN 和防火墙规则。
网页能打开，不代表点对点流量也能通过。

- 用默认 WebRTC 设置的浏览器对照，具体步骤见下节。
- 朋友们能使用同一个组网工具时，可按[虚拟局域网步骤](#可选虚拟局域网)尝试。
- 受管理的网络可请网络管理员检查 UDP 限制，或换用其他网络。

<details>
<summary>自建频道的转发服务与房间许可</summary>

公开演示频道和 Piik App 的本机频道都不提供 Piik Server 转发。在自建 Piik Server 的频道里，即使房间由 App 托管，也按该频道的设置转发。

1. **频道管理员**先核对画面、语音或文件对应的[转发模式](../../crates/server/README.md#server-forwarding)。分享画面和随画面传送的声音使用同一项，房间语音单独设置。服务端默认关闭转发。自动模式提供备用线路，强制模式要求这类内容经过服务器。
2. **房主**只需在频道已提供对应服务、房间许可被关闭时，打开**房间设置 → 连接设置**，勾选**允许服务器转发**并点击**保存**。新房间默认勾选，只表示房间允许转发。服务不可用时，可以保留或撤销已有许可，恢复许可要等服务可用。
3. **观众**仍看不到画面时，如果有**重新连接画面**按钮，点一次。画面恢复后，从**播放设置 → 连接详情 → 我的连接**查看实际线路。

</details>

线路由 Piik 自动选择。App 的**公网访问 → 自动地址**（**Piik 隧道**或 **Cloudflare 隧道**）只提供频道网页和信令，画面、语音和文件内容仍需可用的 WebRTC 线路。
[Cloudflare Tunnel 路由说明](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/protocols/)（英文）

## 浏览器限制了 WebRTC

浏览器设置、VPN 或隐私扩展可能阻止点对点流量，即使频道连接与聊天都正常。

1. 用默认设置、未启用相关隐私扩展的浏览器打开同一邀请。
2. 如果能正常使用，检查原浏览器的 **WebRTC** 或 **IP 泄露保护**，允许点对点连接需要的 UDP。
3. 重试观看、语音或下载。学校或公司统一管理的设置需由管理员检查。

<details>
<summary>Chrome / Vivaldi 设置</summary>

`disable_non_proxied_udp` 表示限制未经代理的 UDP。Chrome 扩展可能控制此策略，即使浏览器没有显式开关。
Vivaldi 在**设置 → 隐私和安全 → WebRTC IP 处理**中提供**广播 IP 以获得最佳 WebRTC 性能**。

直连会向对端暴露网络地址。调整阻止连接的设置，其他隐私设置可按需保留。
参考 [Chrome 策略说明](https://developer.chrome.com/docs/extensions/reference/api/privacy#property-network)
与 [Vivaldi 隐私设置](https://help.vivaldi.com/desktop/privacy/privacy-settings/)（英文）。

</details>

## STUN、IPv6 与路由器检查

这部分适合查看 App 日志，或管理频道、路由器的人。只修改你能管理的设备与设置。

<details>
<summary>STUN 地址发现</summary>

STUN 用于发现点对点连接可以尝试的地址。App 的**局域网访问**模式只下发所选网络上的本地 STUN 地址。
**公网访问**和独立 Server 默认下发公共 STUN 地址。
更换 STUN 只影响地址发现。频道管理员已有 TURN 服务时，可查看适用构建与配置。[App 和 Server 的 ICE 配置参考](../../crates/server/README.md#ice-server-configuration)

STUN 服务会收到参与者的公网 IP，请选择信任的服务。
[WebRTC 连接说明](https://webrtc.org/getting-started/peer-connections)介绍了地址发现的作用（英文）。

</details>

<details>
<summary>IPv6 与路由器映射</summary>

聊天正常，但画面、语音或文件传输失败时，可检查受影响设备的网络。
宽带、路由器和双方设备都有可用 IPv6 时，Piik 可以与 IPv4 一起尝试。保留 IPv4；IPv6 仍受防火墙约束。
路由器菜单因型号而异，可参考厂商的 [IPv6 配置说明](https://support.google.com/googlehome/answer/6361450?hl=zh-Hans)。

如果你能管理路由器，而且这台设备的 Piik App 已连入当前频道，可检查端口映射。浏览器观众可以跳过这一步。
如果路由器支持 UPnP、PCP 或 NAT-PMP，App 可以为点对点连接申请映射。
端口映射不能直接让打不开的邀请网页变得可访问。光猫和路由器都做 NAT 时，可按对应型号的桥接或 AP 模式说明减少一层，修改前先备份。
运营商共享公网地址（CGNAT）位于上游，需向运营商咨询公网 IPv4 或 IPv6。

参考厂商的 [UPnP 说明](https://support.google.com/googlehome/answer/6274337?hl=zh-Hans)
和[双重 NAT 示例](https://www.tp-link.com/us/support/faq/3113/)（英文）。

</details>

## 可选：虚拟局域网

如果大家想用 Piik App 开一个异地朋友都能加入的本机频道，可按下列步骤组网。只有托管者需要 Piik App。
如果只有一位观众遇到问题，先[用同一邀请换个网络试试](#校园网或严格-nat)。

工具须提供彼此可达的虚拟地址，并传输网页流量和 WebRTC UDP；只加速某个游戏的功能不够。
选择朋友们都能使用的工具：

- **[UU](https://uu.163.com/blog/lan-multiplayer-guide-net.html)**：使用通用局域网组网入口，加入同一房间；在 Piik 中选择 App 所在设备的 UU 虚拟 IPv4 地址。
- **[贝锐蒲公英](https://service.oray.com/question/10258.html)**：电脑和手机安装客户端，加入同一个对等网络。手机按系统提示允许 VPN 连接；朋友可用单独分配的[成员账号](https://service.oray.com/question/36199.html)加入。在 Piik 中选择成员列表里运行 Piik App 的设备的虚拟 IPv4 地址。
- **[Tailscale](https://tailscale.com/docs/how-to/quickstart)（英文教程）**：各设备安装后，邀请朋友加入同一个私有网络（tailnet）；选择 App 所在设备的 Tailscale IPv4 地址（`100.x.y.z`）。
- **[ZeroTier](https://docs.zerotier.com/quickstart/)（英文教程）**：各设备加入同一个网络 ID，再到管理页面授权设备；选择 App 所在设备分配到的虚拟 IPv4 地址。

![加入同一虚拟网络，在 App 局域网访问模式中选择虚拟地址，再发送频道地址或房间链接。](../assets/guide/virtual-lan.zh-CN.svg)

1. 所有人在各自的设备上运行组网工具，加入同一虚拟网络。
2. **托管者**如果正以其他模式运行本机频道，先结束当前活动，在启动页停止本机频道（或退出并重新打开 Piik App）。
3. **托管者**在组网工具里找到自己设备的虚拟 IPv4 地址。在 Piik App 启动页选择**修改设置 → 局域网访问**，选中该地址，再点**在本机启动 Piik**。
4. 托管者创建或打开目标房间，复制 Piik 生成的房间邀请并发给朋友。朋友打开邀请即可进房。
5. 大家试发一条聊天消息，再试观看、语音或文件下载。使用期间所有人保持组网工具运行，托管者也保持 Piik App 运行。

虚拟地址变化后，重新选择地址并发送新链接。不要发送 `localhost`，它指向每位收件人自己的设备。

- **网页打不开**：查[本地访问与防火墙](./troubleshooting.zh-CN.md#如果本地邀请打不开)。
- **聊天或历史加载失败**：查[房间托管](./troubleshooting.zh-CN.md#如果聊天或历史记录加载不出来)。
- **聊天正常，画面、语音或文件不通**：检查组网工具是否支持受影响设备之间的 WebRTC UDP 通信。如果其中一台设备在 Windows 上运行 Piik App，请该设备的使用者[允许 Piik 的 UDP 媒体通信通过防火墙](./troubleshooting.zh-CN.md#如果本地邀请打不开)。仍有问题时，再查[WebRTC 设置](#浏览器限制了-webrtc)。
- **麦克风或远程控制权限不可用**：使用 HTTPS 邀请，检查[浏览器权限](./troubleshooting.zh-CN.md#如果无法使用麦克风或远程控制)。

仅与信任的朋友组网。仍然失败时，按[反馈说明](./troubleshooting.zh-CN.md#反馈问题)收集同一次尝试的报告。

如果需要 App 或 Server 的固定公网地址，可用现有 frp 服务或自建隧道。[frp 与樱花映射教程](./frp.zh-CN.md)

## 使用已有公网地址

收到朋友的链接时，在启动页选择**打开频道或邀请**，粘贴完整链接。以下步骤用于把自己的域名或家宽 DDNS 绑定到本机托管的频道。如果只是想要一个固定 HTTPS 地址、不想自己维护证书和反向代理，直接使用默认的 **Piik 隧道** 即可（音视频仍优先 P2P 直连）。

1. 在 Piik App 中打开**修改设置**。在**公网访问**下，选择**自有地址**。
2. 填入完整的 HTTPS 地址（不要带路径、查询参数或邀请片段）：
   - 标准 443 端口：填 `https://share.example.com`；
   - 家宽 DDNS 使用非 443 端口：**带上端口号**，例如 `https://share.example.com:8443`。
3. 使用反向代理（如 Caddy、Nginx、Lucky 或群晖/NAS 反向代理）配置访客设备信任的 HTTPS 证书并开启 WebSocket 转发，将流量指向 App 显示的**本机转发目标**（默认 `http://127.0.0.1:8787`）。**不要直接用路由器端口转发 8787**：公网模式下 App 仅在本机回环地址监听明文 HTTP，浏览器要求受信任 HTTPS 才允许使用麦克风、屏幕共享和 WebRTC 权限。

   最简 Caddy 示例（也可参照 [nginx 示例](../../deploy/nginx/piik.conf.example)）：

   ```txt
   share.example.com:8443 {
       reverse_proxy 127.0.0.1:8787
   }
   ```

4. 点击**在本机启动 Piik**。如果频道已在运行，点击**重启频道**并确认。
5. 在启动页查看**频道地址**。Piik 从这台设备检查地址，本机的结果不能说明其他网络上的朋友能否打开它。
   - 如果提示此设备无法打开该地址，频道仍可启动。有些路由器不支持从内网访问自己的公网地址。点击提示旁的**重试**可重新检查。
   - 如果启动时发现地址指向另一个 Piik 频道，Piik 会停止本次启动。如果频道启动后才出现此提示，先别分享链接。请核对域名、端口和反向代理的转发目标，再邀请朋友。

朋友使用房间期间，请保持 Piik App 和代理运行。其他固定地址配置请参阅[使用 frp](./frp.zh-CN.md)。
