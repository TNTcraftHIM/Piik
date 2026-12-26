# Security Policy / 安全策略

English · [简体中文](#安全策略)

## Supported versions

| Version | Supported |
| --- | --- |
| `3.x` | Active (`main` / current release line) |
| `2.x` (ended at `v2.9.0`) | No |

Security fixes are developed on the active `3.x` release line. The `2.x` line ended at `v2.9.0` and no longer receives updates.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/TNTcraftHIM/Piik/security/advisories/new) instead of opening a public issue.

Do **not** include exploit payloads, private room or channel links, invite tokens, passwords, IP addresses, or unredacted diagnostic ZIPs in public issues, discussions, or pull requests.

To help reproduce and triage quickly, include:

- the affected Piik version and build SHA (if shown);
- the affected client or component (Browser, Windows/Linux/macOS/Android App, Server, or Piik Tunnel);
- minimal reproduction steps and expected security impact.

## Scope

Piik's trust model and data-handling boundaries are documented in [Canon: Trust](./docs/canon.md#trust) and [Privacy](./docs/guide/privacy.md). Diagnostic redaction rules live in [Diagnostics](./docs/standards/diagnostics.md).

Known, documented trade-offs are not treated as undisclosed vulnerabilities—for example, local temporary self-signed HTTPS certificates on LAN invitations and ad-hoc / unsigned desktop builds where trusted code signing is not yet available (see [Troubleshooting](./docs/guide/troubleshooting.md#if-macos-blocks-piik-app) and [TODO](./docs/todo.md#parked-product-work)).

---

# 安全策略

## 支持的版本

| 版本 | 维护状态 |
| --- | --- |
| `3.x` | 活跃维护（`main` / 当前版本线） |
| `2.x`（已于 `v2.9.0` 收口） | 否 |

安全修复在当前活跃的 `3.x` 版本线上进行。`2.x` 维护线已于 `v2.9.0` 收口，不再更新。

## 报告漏洞

请通过 [GitHub 私密漏洞报告](https://github.com/TNTcraftHIM/Piik/security/advisories/new) 私下提交疑似安全漏洞，不要在公开 Issue 中披露。

切勿在公开 Issue、Discussion 或 PR 中粘贴利用代码、私人房间或频道链接、邀请口令、密码、IP 地址或未脱敏的诊断 ZIP。

提交时建议附上：

- 受影响的 Piik 版本号与构建短 SHA（如有显示）；
- 受影响的端或组件（浏览器、Windows / Linux / macOS / Android App、Server 或 Piik 隧道）；
- 最小复现步骤与预期安全影响。

## 范围说明

Piik 的信任边界与数据处理说明见 [Canon: Trust](./docs/canon.md#trust) 与[隐私说明](./docs/guide/privacy.zh-CN.md)，诊断脱敏规则见[诊断规范](./docs/standards/diagnostics.md)。

已公开记录的设计取舍不作为未披露漏洞处理，例如局域网邀请使用的本地临时自签名 HTTPS 证书，以及尚未接入可信代码签名/公证的桌面构建（详见[问题排查](./docs/guide/troubleshooting.zh-CN.md#如果-macos-阻止打开-piik-app)与 [TODO](./docs/todo.md#parked-product-work)）。
