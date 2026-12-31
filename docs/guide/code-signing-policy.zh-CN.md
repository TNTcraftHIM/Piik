# 代码签名政策

[English](./code-signing-policy.md) · 简体中文 · [文档中心](./README.zh-CN.md)

**当前 Windows 版未签名。** 首个签名版本会在[更新说明](https://github.com/TNTcraftHIM/Piik/releases)中标明。

## 如何验证签名

如果更新说明标明该版本已签名，请在 Windows 上按以下步骤验证。

1. 解压下载包，右键点击 `piik-app.exe` 或 `piik-server.exe`。
2. 打开“属性”中的“数字签名”，选择 **SignPath Foundation**。
3. 点击“详细信息”，确认 Windows 显示签名有效。

如果签名缺失或无效，请勿运行该程序。你可以[私下报告问题](https://github.com/TNTcraftHIM/Piik/security/advisories/new)。

## 签名范围

本政策适用于官方 Windows x64 下载包中的 `piik-app.exe` 和 `piik-server.exe`。GitHub Actions 使用 [Piik 仓库](https://github.com/TNTcraftHIM/Piik)中对应版本的源码构建这两个程序。

App 压缩包中的 `cloudflared.exe` 是第三方隧道工具，不在 Piik 的签名范围内。

[SignPath.io](https://signpath.io/) 提供免费代码签名服务，[SignPath Foundation](https://signpath.org/) 提供证书。

## 审阅与审批

TNTcraft（[@TNTcraftHIM](https://github.com/TNTcraftHIM)）负责提交代码、审阅外部贡献，并在 SignPath 中逐次审批正式版签名请求。

团队成员访问 GitHub 和 SignPath 均须使用多因素验证。

## 隐私与卸载

[隐私说明](./privacy.zh-CN.md) · [在 Windows 上卸载 Piik App](./getting-started.zh-CN.md#在-windows-上卸载-piik-app)
