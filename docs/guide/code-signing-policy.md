# Code Signing Policy

English · [简体中文](./code-signing-policy.zh-CN.md) · [Documentation](./README.md)

**Production signing has not started.** Piik has completed a [test signing run](https://github.com/TNTcraftHIM/Piik/actions/runs/51891961948/attempts/2) for its Windows App and Server. This test used a separate test certificate. The release notes will identify the first signed release.

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## What Piik signs

This policy covers `piik-app.exe` and `piik-server.exe` in the official `windows-amd64` downloads. Third-party tools such as `cloudflared` and packages for other platforms are outside its scope.

GitHub Actions builds the two programs from the public [Piik repository](https://github.com/TNTcraftHIM/Piik) under the [MIT License](https://github.com/TNTcraftHIM/Piik/blob/main/LICENSE). Each release identifies the source commit. Once production signing begins, the release process will verify the signatures before creating the final archives and checksums.

## Who reviews and approves releases

- **Committer and reviewer** — TNTcraft ([@TNTcraftHIM](https://github.com/TNTcraftHIM)) maintains the repository and reviews changes from outside contributors.
- **Approver** — TNTcraft ([@TNTcraftHIM](https://github.com/TNTcraftHIM)) must review and manually approve each production signing request in SignPath.

Team members must use multi-factor authentication for both GitHub and SignPath. Piik follows the [SignPath Foundation requirements](https://signpath.org/terms) for open-source projects.

## How to check a signature

In Windows, open the executable’s **Properties → Digital Signatures**. You can also check the extracted App in PowerShell.

```powershell
Get-AuthenticodeSignature .\piik-app.exe | Format-List Status, SignerCertificate, TimeStamperCertificate
```

For the Server, use `piik-server.exe` instead. For a release marked as signed, look for `Valid` and the signer **SignPath Foundation**. If the signature is missing or unexpected, stop before running the program and [report it privately](https://github.com/TNTcraftHIM/Piik/security/advisories/new).

## Privacy and removal

Read the [privacy policy](./privacy.md) for details about room data, network connections and updates. See [Uninstall Piik App on Windows](./getting-started.md#uninstall-piik-app-on-windows) to remove the programs and keep your data.
