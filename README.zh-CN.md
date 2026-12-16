<p align="center"><img src="./src/client/ui/brand-mark.svg" width="64" height="64" alt="Piik 吉祥物"></p>
<h1 align="center">Piik</h1>
<p align="center"><strong>来，看点<br>好康的。</strong><br>属于你的线上客厅——免费开源的屏幕共享、房间语音与多人同乐。</p>
<p align="center">
  <a href="https://piik.tv/?lang=zh-CN">官网</a> ·
  <a href="https://github.com/TNTcraftHIM/Piik/releases">下载</a> ·
  <a href="https://atomgit.com/TNTcraftHIM/Piik/releases">AtomGit 镜像</a> ·
  <a href="https://demo.piik.tv">在线版</a> ·
  <a href="./docs/guide/README.zh-CN.md">文档中心</a>
</p>
<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2765ce?style=flat-square" alt="MIT 许可"></a>
  <img src="https://img.shields.io/badge/media-P2P_first-2765ce?style=flat-square" alt="优先使用 P2P 连接">
  <img src="https://img.shields.io/badge/join-in_a_browser-2765ce?style=flat-square" alt="浏览器即可加入">
</p>
<p align="center"><a href="./README.md">English</a> · 简体中文</p>

Piik 是属于你的线上客厅，免费开源，支持自托管。用 **Piik App** 或 **Piik Server** 创建频道，和朋友共享画面、开麦聊天、同步观影、一起玩游戏。把房间链接发给朋友，对方用浏览器就能加入，无需注册或安装。

<details open>
<summary>客厅小剧场 · 展开 / 收起动画</summary>

<p align="center"><img src="./site/assets/living-room.svg" width="720" height="472" alt="戴着小金冠的房主换上手柄、画笔、相机和遥控器，朋友们坐在沙发上一起看游戏、画作、照片和电影。"></p>

</details>

[功能](#功能) · [开始使用](#开始使用) · [自行部署](#自行部署) · [参与贡献](#参与贡献)

> 本文介绍 Piik 3.x。升级前先[确认 App 和频道的版本](./docs/guide/getting-started.zh-CN.md#版本兼容与升级)。

## 功能

- **多房间常驻频道。** 一个频道下可建多间房间，支持房间链接、二维码、可选房间密码、私密房间与持久聊天记录。
- **点开链接，浏览器就能加入。** 朋友用电脑或手机浏览器即可加入，无需安装或注册；**Piik App** 提供本机频道托管、原生采集与远程控制。
- **P2P 优先的多人画面共享。** 同一房间里可多人同时分享——程序窗口、整个屏幕、浏览器标签页、摄像头、网页视频或 **OBS WHIP**——参与者自动分担转发负载，自建服务器还可选开启**服务器转发**兜底。
- **随时加入的房间语音。** 没人分享时也能加入语音，支持单人音量、降噪与回声消除、按键说话、快捷键，以及置顶的弹出房间小窗。
- **聊天、互动与文件分享。** 持久 Markdown 聊天、回复与 `@` 提及、画面弹幕、沙发即时互动，以及 P2P 图片与文件传输。
- **同步观看网页视频。** 同步播放、暂停、进度与倍速，支持各端直连播放或由分享者的 App 转发。[一起看网页视频](./docs/guide/sharing.zh-CN.md#一起看网页视频)
- **[远程控制与多人同乐](./docs/guide/remote-control.zh-CN.md)。** 用 Piik App 分享窗口或屏幕，允许朋友帮忙操作，也可以让多位朋友同时控制，一起玩本地多人游戏。控制权随时可以收回。
- **灵活自托管。** 可直接用 **Piik App** 托管（临时**公网地址**、自有反向代理或**局域网使用**），也可通过单个程序包或 Docker Compose 部署 24 小时在线的 **Piik Server**。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/guide/channel-room.zh-CN.dark.png">
    <img src="./docs/assets/guide/channel-room.zh-CN.png" width="860" alt="Piik 3.0 频道房间：房间列表、聊天记录、语音控制、开始分享、沙发在线状态和用户列表。">
  </picture><br>
  <sub>界面预览 · Piik 3.0 示例频道房间</sub>
</p>

## 开始使用

**加入朋友的房间：** 在浏览器打开朋友发来的房间链接（如有密码则填入房间密码）。
有人分享画面时，点击画面旁的**观看**；如果浏览器暂停了播放，点击**在本机播放**。
没人分享时也可以直接聊天，或点击**加入语音**说话。

**托管自己的频道并分享：** 下载 **Piik App**（选择以 `piik-app` 开头的程序包），
也可以先在浏览器打开在线版体验。

| 从这里开始 | 需要做什么 |
| --- | --- |
| [下载 Piik App](https://piik.tv/?lang=zh-CN#download) | 电脑解压程序包（`piik-app.exe` / `Piik App.app` / `./piik-app`）或安装 Android APK，点击**启动**，再点击**创建第一间房间**。 |
| [使用在线版](https://demo.piik.tv) | 在电脑或手机浏览器中打开，直接用**浏览器**或**摄像头**分享（仅 P2P）。 |

<p align="center"><img src="./docs/assets/quickstart.svg" width="640" alt="选择画面，发送邀请，一起观看。"></p>

1. 邀请窗口打开后，点击**复制房间链接**发给朋友（或请身边的朋友扫描二维码）。
2. 在房间里点击**开始分享**，选择窗口、屏幕、浏览器来源、摄像头、网页视频或 OBS。
3. 随时点击**加入语音**一起说话——每个人各自加入，开不开画面都能聊。

Piik 默认跟随浏览器语言，支持简体中文、English、繁體中文、日本語与 한국어，
随时可在左下角的**个人设置 → 界面**（App 启动页为左下角的**个人设置**）中切换。
在启动页点击**修改设置**，可在**公网地址**（**自动生成**临时地址或配合反向代理**使用自有地址**）
与**局域网使用**（局域网或虚拟局域网）之间切换。
朋友使用本机托管的房间期间请保持 App 运行；也可以在已有频道右上角点击 **App** 授权联动。

[开始使用](./docs/guide/getting-started.zh-CN.md) · [分享与观看](./docs/guide/sharing.zh-CN.md) · [聊天与语音](./docs/guide/room-tools.zh-CN.md) · [远程控制](./docs/guide/remote-control.zh-CN.md) · [疑难解答](./docs/guide/troubleshooting.zh-CN.md) · [进阶网络排查](./docs/guide/network.zh-CN.md)

浏览器采集、麦克风与远程控制需要 HTTPS 或 `localhost`。App 自动公网地址与
`demo.piik.tv` 使用 P2P 媒体连接，参与者之间需要可用的 UDP 通路；校园网、严格 NAT
或虚拟局域网用法见[进阶网络排查](./docs/guide/network.zh-CN.md)。

> 需要使用 2.x 维护版本？请前往 [`v2.9.0`](https://github.com/TNTcraftHIM/Piik/tree/v2.9.0)（2.x 与 3.0 相互独立部署，参见[隔离 2.x 与 3.0 部署](./docs/deployment.zh-CN.md#隔离-2x-与-30-部署)）。

## 自行部署

用自己的域名长期运行 **Piik Server**（单个 Rust 服务端程序包搭配前端资源，或使用 Docker Compose），
让频道与服务器托管房间 24 小时在线。

<p><a href="./crates/server/README.md#public-origin-and-udp"><img src="https://img.shields.io/badge/Deploy_with-Docker_Compose-2764c4?style=for-the-badge&amp;logo=docker&amp;logoColor=white" alt="使用 Docker Compose 部署 Piik Server"></a></p>

本机快速试用可按[程序包启动步骤](./crates/server/README.md#packaged-server)操作。
正式部署可参考[公网源站与 UDP](./crates/server/README.md#public-origin-and-udp)和[服务端部署与恢复](./docs/deployment.zh-CN.md)，
涵盖 HTTPS、固定媒体 UDP 端口、备份与升级。`piik-server` 直接读取进程环境变量，不会自动加载 `.env`。
服务器转发默认关闭；服务端启用后，房主可在**房间设置 → 网络**中开启**使用服务器转发**。[服务器转发设置](./crates/server/README.md#server-forwarding)

[**服务端部署指南 →**](./docs/deployment.zh-CN.md) · [Server 参考](./crates/server/README.md#run) · [环境变量模板](./deploy/container/.env.example) · [从源码运行](./docs/README.md#run-from-source)

## 参与贡献

欢迎反馈问题、参与翻译、改进文档或贡献代码。
从[社区参与方式](./CONTRIBUTING.md#ways-to-help)或
[翻译教程](./docs/guide/translating.zh-CN.md)开始，也可以从
[项目目录说明](./docs/standards/engineering.md#repository-layout)了解代码结构。

## 许可

Piik 自有代码采用 [MIT 许可](./LICENSE)，依赖保留各自的[许可与声明](./licenses/README.md)。

有关使用 Piik 时设备发送和保存的数据，请参阅[隐私说明](./docs/guide/privacy.zh-CN.md)。

## 项目动态

<p align="center">
  <a href="https://trendshift.io/repositories/236065"><img src="https://trendshift.io/api/badge/trendshift/repositories/236065/daily?language=TypeScript" width="250" alt="Piik 的 Trendshift 趋势"></a>
</p>
<p align="center">
  <a href="https://www.star-history.com/#TNTcraftHIM/Piik&amp;Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=TNTcraftHIM/Piik&amp;type=Date&amp;theme=dark">
      <img src="https://api.star-history.com/svg?repos=TNTcraftHIM/Piik&amp;type=Date" width="760" alt="Piik GitHub 星标增长趋势">
    </picture>
  </a>
</p>
