# 代码签名政策

[English](./code-signing-policy.md) · 简体中文 · [文档中心](./README.zh-CN.md)

**正式发布版尚未启用代码签名。** Piik 已使用独立测试证书完成 Windows App 和 Server 的[签名验证](https://github.com/TNTcraftHIM/Piik/actions/runs/51891961948/attempts/2)。首次启用正式签名时，我们会在该版本的更新说明中标明。

免费代码签名服务由 [SignPath.io](https://signpath.io/) 提供，证书由 [SignPath Foundation](https://signpath.org/) 提供。

## 签名范围

本政策适用于官方 `windows-amd64` 下载包中的 `piik-app.exe` 和 `piik-server.exe`。`cloudflared` 等第三方工具和其他平台的安装包不在签名范围内。

两个程序均由 GitHub Actions 从采用 [MIT 许可证](https://github.com/TNTcraftHIM/Piik/blob/main/LICENSE) 的 [Piik 公开仓库](https://github.com/TNTcraftHIM/Piik) 构建。每次发布都记录对应的源代码提交。启用正式签名后，发布流程会先验证签名，再生成最终压缩包和校验值。

## 审阅与审批

- **提交与审阅**由 TNTcraft（[@TNTcraftHIM](https://github.com/TNTcraftHIM)）负责，包括维护仓库和审阅外部贡献者提交的改动。
- **签名审批**由 TNTcraft（[@TNTcraftHIM](https://github.com/TNTcraftHIM)）负责。每次正式发布的签名请求都须在 SignPath 中逐次人工审阅和批准。

团队成员访问 GitHub 和 SignPath 均须使用多因素验证。Piik 遵循 [SignPath Foundation 对开源项目的要求](https://signpath.org/terms)。

## 如何验证签名

在 Windows 上右键点击程序，打开**属性 → 数字签名**。也可以在解压后的 App 目录中打开 PowerShell，运行以下命令。

```powershell
Get-AuthenticodeSignature .\piik-app.exe | Format-List Status, SignerCertificate, TimeStamperCertificate
```

检查 Server 时，将文件名改为 `piik-server.exe`。如果更新说明中标明该版本已签名，请确认状态为 `Valid`，签名者为 **SignPath Foundation**。若签名缺失或异常，请先暂停运行，并[私下报告问题](https://github.com/TNTcraftHIM/Piik/security/advisories/new)。

## 隐私与卸载

[隐私说明](./privacy.zh-CN.md)介绍了房间数据、网络连接和更新检查的处理方式。如需移除程序并保留数据，请参阅[在 Windows 上卸载 Piik App](./getting-started.zh-CN.md#在-windows-上卸载-piik-app)。
