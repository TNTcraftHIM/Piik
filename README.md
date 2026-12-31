<p align="center"><img src="./src/client/ui/brand-mark.svg" width="64" height="64" alt="Piik mascot"></p>
<h1 align="center">Piik</h1>
<p align="center"><strong>Share the good stuff.</strong><br>Your own online living room — free, open-source screen sharing, room voice &amp; co-play.</p>
<p align="center">
  <a href="https://piik.tv">Website</a> ·
  <a href="https://github.com/TNTcraftHIM/Piik/releases">Download</a> ·
  <a href="https://atomgit.com/TNTcraftHIM/Piik/releases">China mirror (AtomGit)</a> ·
  <a href="https://demo.piik.tv">Use online</a> ·
  <a href="./docs/guide/README.md">Documentation</a>
</p>
<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2765ce?style=flat-square" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/media-P2P_first-2765ce?style=flat-square" alt="P2P-first media">
  <img src="https://img.shields.io/badge/join-in_a_browser-2765ce?style=flat-square" alt="Join in a browser">
</p>
<p align="center">English · <a href="./README.zh-CN.md">简体中文</a></p>

Piik is your own online living room — free, open-source, and self-hosted.
Run persistent rooms for voice, multi-screen sharing, chat, watch-together,
and co-play from **Piik App** or **Piik Server** — send a link, and friends
join right in their browsers with no accounts or installs.

<details open>
<summary>A little room · Show / hide animation</summary>

<p align="center"><img src="./site/assets/living-room.svg" width="720" height="472" alt="A room owner with a gold crown switches between a gamepad, paintbrush, camera and remote as friends watch games, drawings, photos and a film."></p>

</details>

[Features](#features) · [Get started](#get-started) · [Self-hosting](#self-hosting) · [Contributing](#contributing)

> This guide covers Piik 3.x. [Match your App to the channel](./docs/guide/getting-started.md#version-compatibility-and-upgrades) before upgrading.

## Features

- **Channels and rooms.** Create rooms for different groups, set a password or make a room private. Share an invitation link or QR code, or give friends on the same channel a six-digit room code.
- **Join in a browser.** Friends can join from a supported desktop or mobile browser without installing Piik or registering. **Piik App** adds local channel hosting, native capture and remote control.
- **Share several screens at once.** Share windows, screens, browser tabs, cameras or **OBS WHIP** streams. Pause and resume a share independently. Piik prefers P2P and supports optional server forwarding.
- **Always-on room voice.** Join voice independently in any room (even before anyone shares), with per-user volume, noise suppression, push-to-talk, keyboard shortcuts, and an optional pop-out room window.
- **Chat, reactions and files.** Reply, mention friends with `@`, send images and files, and revisit saved Markdown messages. Open the room sidebar for chat and people, or select **Connection details** in the channel menu to check the room network.
- **Watch together.** Synchronize webpage videos with shared play, pause, seek, and speed—playing directly from the website or forwarding from the sharer's App. [Watch a webpage video together](./docs/guide/sharing.md#watch-a-webpage-video-together)
- **[Remote control and co-play](./docs/guide/remote-control.md).** Share a window or screen with Piik App. Let a friend help, or allow several friends to control the same share for a local multiplayer game. Take control back at any time.
- **Self-hosting.** Host a channel from **Piik App** or run an always-on **Piik Server** from the release package or Docker Compose.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/guide/channel-room.en.dark.png">
    <img src="./docs/assets/guide/channel-room.en.png" width="860" alt="Piik channel room: room list, chat history, voice controls, Start sharing, couch presence, and people list.">
  </picture><br>
  <sub>Interface preview · Sample Piik channel room</sub>
</p>

## Get started

**To join a friend's room:** open the room link in your browser (enter the room
password if asked). Select **Watch** beside any shared picture—if the browser
pauses playback, select **Play on this device**. You can chat or select **Join
voice** even before anyone shares.

**To host a channel and share:** download **Piik App** (a package starting with
`piik-app`), or try the public online channel in your browser.

| Start here | What to do |
| --- | --- |
| [Download Piik App](https://piik.tv/#download) | Extract the desktop package (`piik-app.exe` / `Piik App.app` / `./piik-app`) or install the Android APK, then select **Start Piik**. |
| [Use Piik online](https://demo.piik.tv) | Open in a desktop or mobile browser to share with **Browser** or **Camera** right away (P2P-only). |

<p align="center"><img src="./docs/assets/quickstart.svg" width="640" alt="Choose a screen, send an invitation, watch together."></p>

1. Select **Start sharing** on the TV. Piik creates a room for you the first time. Choose a window, screen, browser source, camera, webpage video, or OBS.
2. Select **Invite** beside the room name, then **Copy** the link and send it to friends. Under **More ways to invite**, friends can scan the QR code, or you can show the **Room code** and send it to friends on the same channel.
3. Select **Join voice** anytime to talk together—each friend joins independently, with or without screen sharing.

Piik follows your browser language across English, Simplified/Traditional Chinese, Japanese, and Korean (switchable in **Personal settings → Interface** or **App settings**); switch between **Full** and **Minimal** layouts from the top-left channel menu. Keep Piik App running while hosting locally (use **Change settings** on the launcher for **Public access** or **Local network**), or link it to an existing channel via **Connect App** at the top right.

[Get started](./docs/guide/getting-started.md) · [Share and watch](./docs/guide/sharing.md) · [Chat and voice](./docs/guide/room-tools.md) · [Remote control](./docs/guide/remote-control.md) · [Troubleshooting](./docs/guide/troubleshooting.md) · [Network checks](./docs/guide/network.md)

> Browser capture, microphone access, and remote control require HTTPS or `localhost`. Piik App’s automatic public access uses **Piik Tunnel** or **Cloudflare Tunnel** for web and signaling; media travels between participants. See [public address help](./docs/guide/troubleshooting.md#if-a-friends-link-wont-open) if a link won’t open, or [network checks](./docs/guide/network.md) if media won’t connect. For the final 2.x release, see [`v2.9.0`](https://github.com/TNTcraftHIM/Piik/tree/v2.9.0) ([keeping 2.x and 3.x separate](./docs/deployment.md#keep-2x-and-30-installations-separate)).

## Self-hosting

Run your own always-on **Piik Server** (single packaged Rust binary + Web assets,
or Docker Compose) for a permanent channel under your own domain.

<p><a href="./crates/server/README.md#public-origin-and-udp"><img src="https://img.shields.io/badge/Deploy_with-Docker_Compose-2764c4?style=for-the-badge&amp;logo=docker&amp;logoColor=white" alt="Deploy Piik Server with Docker Compose"></a></p>

For a quick local trial, follow the [packaged Server steps](./crates/server/README.md#packaged-server).
For production, [Public origin and UDP](./crates/server/README.md#public-origin-and-udp)
and [Server release and recovery](./docs/deployment.md) cover HTTPS, fixed media
UDP, backups, and upgrades. `piik-server` reads process environment variables
directly (it does not auto-load `.env`). Server forwarding is optional and off by
default; once enabled on the server, room owners can turn on **Allow server
forwarding** under **Room settings → Connection settings**. [Server forwarding settings](./crates/server/README.md#server-forwarding)

[**Deployment guide →**](./docs/deployment.md) · [Server reference](./crates/server/README.md#run) · [Environment template](./deploy/container/.env.example) · [Run from source](./docs/README.md#run-from-source)

## Contributing

Bug reports, translations, documentation improvements and pull requests are welcome.
See [ways to contribute](./CONTRIBUTING.md#ways-to-help) or
[help translate Piik](./docs/guide/translating.md). Use the
[repository layout](./docs/standards/engineering.md#repository-layout) to find your way around.

## License

Piik-owned code is [MIT licensed](./LICENSE). Dependencies retain their own
[licenses and notices](./licenses/README.md).

The [privacy statement](./docs/guide/privacy.md) explains what your device sends and stores when you use Piik.

## Project activity

<p align="center">
  <a href="https://trendshift.io/repositories/236065"><img src="https://trendshift.io/api/badge/trendshift/repositories/236065/daily?language=TypeScript" width="250" alt="Piik on Trendshift"></a>
</p>
<p align="center">
  <a href="https://www.star-history.com/#TNTcraftHIM/Piik&amp;Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=TNTcraftHIM/Piik&amp;type=Date&amp;theme=dark">
      <img src="https://api.star-history.com/svg?repos=TNTcraftHIM/Piik&amp;type=Date" width="760" alt="Piik GitHub star history">
    </picture>
  </a>
</p>
