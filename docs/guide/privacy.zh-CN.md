# 隐私说明

[English](./privacy.md) · 简体中文 · [文档中心](./README.zh-CN.md)

本说明适用于 Piik 3.x 的 App、浏览器中的房间、你加入的服务器，以及 `piik.tv` 和 `demo.piik.tv`。

## 加入房间与分享内容

加入房间时，你使用该站点或 App 保存的昵称。如果运营者设置了房间密码或站点口令，还需输入相应的密码或口令。Piik 没有独立的账号服务。

由你决定何时开始采集画面或声音、使用麦克风、授权远程控制或向设备外发送数据。房间里的其他人以及你加入的频道或房间的主机会收到你分享的内容，包括你选择的画面或声音、房间语音、聊天消息、表情回应、你发送的文件，以及授权有效期间的远程控制输入。

频道保存基本元数据。房间内容保留在房间主机上，文件由持有者保管。自建服务器由其运营者管理。加入 `demo.piik.tv` 时，房间流量会发往项目的演示服务器。

## 网络连接

STUN 服务可以看到你连接时使用的公网地址和端口。未设置 `PIIK_ICE_SERVERS` 时，Piik 默认使用以下服务。

- `stun:stun.cloudflare.com:3478`
- `stun:stun.l.google.com:19302`
- `stun:stun.nextcloud.com:443`

设置 `PIIK_ICE_SERVERS` 后，运营者指定的列表会替换默认列表，其中也包括运营者添加的 TURN 服务器。详见[网络连接指南](./network.zh-CN.md)。

## 更新检查

正式发布的 App 和 Server 会先向 GitHub 请求版本元数据，失败时再向 AtomGit 请求。

- GitHub — `https://api.github.com/repos/TNTcraftHIM/Piik/releases/latest`
- AtomGit — `https://api.atomgit.com/api/v5/repos/TNTcraftHIM/Piik/releases`

收到请求的服务可以看到请求的来源地址。检查更新不会安装更新。

## 诊断报告

你可以通过**更多选项 → 诊断报告**或在 App 启动页下载报告。Piik 将报告保存在本机，不会上传。**隐藏网络地址**默认开启。

报告不包含身份验证密钥等机密信息、可用于获取访问权限的邀请信息、聊天记录、文件、媒体内容或输入事件。App 在本机用户配置目录中保存本次运行和之前最多九次运行的诊断日志，每次最多 128 KiB。

详见[反馈问题](./troubleshooting.zh-CN.md#反馈问题)和[诊断报告导出规则](../standards/diagnostics.md)。

## 本地存储与备份

App 的应用数据目录保存频道身份、已批准的网址和本机托管的房间数据库。浏览器按站点保存数据。备份是你自行保存的文件。

## 项目网站

`piik.tv` 是托管在 GitHub Pages 上、通过 Cloudflare 提供访问的静态网站。语言和外观偏好保存在浏览器中。文档搜索使用本地索引。

## 联系方式

如有隐私方面的问题，请通过 [GitHub Issues](https://github.com/TNTcraftHIM/Piik/issues) 联系项目团队。
