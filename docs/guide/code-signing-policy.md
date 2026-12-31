# Code Signing Policy

English · [简体中文](./code-signing-policy.zh-CN.md) · [Documentation](./README.md)

**The current Windows release is unsigned.** We'll announce the first signed version in the [release notes](https://github.com/TNTcraftHIM/Piik/releases).

## How to check a signature

If the release notes mark your version as signed, check it in Windows.

1. Extract the ZIP and right-click `piik-app.exe` or `piik-server.exe`.
2. Open **Properties → Digital Signatures** and select **SignPath Foundation**.
3. Open **Details** and check that Windows reports a valid signature.

If the signature is missing or invalid, don't run the program. You can [report the issue privately](https://github.com/TNTcraftHIM/Piik/security/advisories/new).

## What Piik signs

This policy covers `piik-app.exe` and `piik-server.exe` in the official Windows x64 downloads. GitHub Actions builds both programs from the [source code](https://github.com/TNTcraftHIM/Piik) at the commit listed in each release.

The App ZIP also includes `cloudflared.exe`, a third-party tunnel tool outside Piik's signing scope.

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## Who reviews and approves releases

TNTcraft ([@TNTcraftHIM](https://github.com/TNTcraftHIM)) is Piik's committer, reviewer and approver. TNTcraft reviews external contributions and manually approves each release signing request in SignPath.

Team members must use multi-factor authentication for GitHub and SignPath.

## Privacy and removal

[Privacy policy](./privacy.md) · [Uninstall Piik App on Windows](./getting-started.md#uninstall-piik-app-on-windows)
