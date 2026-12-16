# Privacy

English · [简体中文](./privacy.zh-CN.md) · [Documentation](./README.md)

This statement covers Piik 3.x App, rooms in a browser, the server you join, `piik.tv` and `demo.piik.tv`.

## Room access and sharing

You join with the nickname saved for that site or App and any room password or site passphrase the operator has set. Piik has no separate account service.

You decide when to start capture, use your microphone, grant remote control or send data from your device. Other people in the room and the channel or room host receive what you share. This includes the picture or sound you choose, room voice, chat messages, reactions, files you send and remote-control input while a grant is active.

The channel keeps basic metadata. Room content stays with the room host and files stay with the people who hold them. The operator controls a self-hosted server. When you join `demo.piik.tv`, the room’s traffic goes to the project’s demo server.

## Network connections

STUN services see the public address and port you use to connect. When `PIIK_ICE_SERVERS` is unset, Piik uses these services by default.

- `stun:stun.cloudflare.com:3478`
- `stun:stun.l.google.com:19302`
- `stun:stun.nextcloud.com:443`

Setting `PIIK_ICE_SERVERS` replaces the default list with the operator’s list, including any TURN servers they add. See the [network guide](./network.md).

## Update checks

Released versions of App and Server request release metadata from GitHub first and use AtomGit as a fallback.

- GitHub — `https://api.github.com/repos/TNTcraftHIM/Piik/releases/latest`
- AtomGit — `https://api.atomgit.com/api/v5/repos/TNTcraftHIM/Piik/releases`

Each host you contact sees the address the request comes from. The check does not install an update.

## Diagnostic reports

You can download a report from **More options → Diagnostic report** or from the App launcher. Piik saves the report locally and does not upload it. **Hide network addresses** is on by default.

Reports exclude authentication secrets, invitation details that grant access, chat, files, media contents and input events. App keeps diagnostic logs for the current run and up to nine previous runs in the local profile, with a limit of 128 KiB per run.

See [Reporting a problem](./troubleshooting.md#reporting-a-problem) and the [diagnostic export rules](../standards/diagnostics.md).

## Local storage and backups

App stores the channel identity, approved web addresses and databases for rooms you host in its application data directory. A browser keeps data in storage for that site. Backups are files you save.

## Website

GitHub Pages hosts `piik.tv` as a static site behind Cloudflare. Language and appearance preferences stay in browser storage. Documentation search uses a local index.

## Contact

For privacy questions, use [GitHub Issues](https://github.com/TNTcraftHIM/Piik/issues).
