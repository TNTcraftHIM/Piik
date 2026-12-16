<p align="center"><img src="./src/client/ui/brand-mark.svg" width="64" height="64" alt="Piik mascot"></p>
<h1 align="center">Piik</h1>
<p align="center"><strong>Share the good stuff.</strong><br>Your own online living room — free, open-source screen sharing, room voice &amp; co-play.</p>
<p align="center">
  <a href="https://piik.tv">Website</a> ·
  <a href="https://github.com/TNTcraftHIM/Piik/releases">Download</a> ·
  <a href="https://atomgit.com/TNTcraftHIM/Piik/releases">AtomGit mirror</a> ·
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
- **Chat, reactions and files.** Reply, mention friends with `@`, send images and files, and revisit saved Markdown messages. The room sidebar brings chat, people and connection details together.
- **Watch together.** Synchronize webpage videos with shared play, pause, seek, and speed—playing directly from the website or forwarding from the sharer's App. [Watch a webpage video together](./docs/guide/sharing.md#watch-a-webpage-video-together)
- **[Remote control and co-play](./docs/guide/remote-control.md).** Share a window or screen with Piik App. Let a friend help, or allow several friends to control the same share for a local multiplayer game. Take control back at any time.
- **Self-hosting.** Host a channel from **Piik App** or run an always-on **Piik Server** from the release package or Docker Compose.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/guide/channel-room.en.dark.png">
    <img src="./docs/assets/guide/channel-room.en.png" width="860" alt="Piik 3.0 channel room: room list, chat history, voice controls, Start sharing, couch presence, and user list.">
  </picture><br>
  <sub>Interface preview · Sample Piik 3.0 channel room</sub>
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
| [Download Piik App](https://piik.tv/#download) | Extract the desktop package (`piik-app.exe` / `Piik App.app` / `./piik-app`) or install the Android APK, select **Start**, then **Create your first room**. |
| [Use Piik online](https://demo.piik.tv) | Open in a desktop or mobile browser to share with **Browser** or **Camera** right away (P2P-only). |

<p align="center"><img src="./docs/assets/quickstart.svg" width="640" alt="Choose a screen, send an invitation, watch together."></p>

1. Select **Copy** beside the link in the room invitation and send it to friends. They can also scan the QR code or enter the **Room code** in **Join a room** on the same channel.
2. In the room, select **Start sharing** and pick a window, screen, browser source, camera, webpage video, or OBS.
3. Select **Join voice** anytime to talk together—each friend joins independently, with or without screen sharing.

Piik follows your browser language across Simplified Chinese, English,
Traditional Chinese, Japanese, and Korean; switch languages anytime in
**Personal settings → Appearance** at the bottom-left (or **App settings** at the
bottom-left of the App launcher), and switch between **Full** and **Minimal**
views in the top-left channel menu under **Interface**. On the launcher,
**Change settings** lets you switch between **Public address** (**Automatic**
temporary address or **Your own address** behind your reverse proxy) and **Local
network** (LAN or virtual LAN). Keep Piik App running while friends use rooms
hosted on your device, or connect it to an existing channel via **Connect App** at the
top right.

[Get started](./docs/guide/getting-started.md) · [Share and watch](./docs/guide/sharing.md) · [Chat and voice](./docs/guide/room-tools.md) · [Remote control](./docs/guide/remote-control.md) · [Troubleshooting](./docs/guide/troubleshooting.md) · [Network checks](./docs/guide/network.md)

Browser capture, microphone access, and remote control require HTTPS or
`localhost`. Piik App’s automatic public address uses Cloudflare Tunnel for the
webpage and signaling. Media travels between participants. If a link won’t open,
see [public address help](./docs/guide/troubleshooting.md#if-a-friends-link-wont-open).
If chat works but media won’t connect, see [network checks](./docs/guide/network.md).

> Looking for the 2.x maintenance release? See [`v2.9.0`](https://github.com/TNTcraftHIM/Piik/tree/v2.9.0) (2.x and 3.0 run separately; see [keeping 2.x and 3.0 installations separate](./docs/deployment.md#keep-2x-and-30-installations-separate)).

## Self-hosting

Run your own always-on **Piik Server** (single packaged Rust binary + Web assets,
or Docker Compose) for a permanent channel under your own domain.

<p><a href="./crates/server/README.md#public-origin-and-udp"><img src="https://img.shields.io/badge/Deploy_with-Docker_Compose-2764c4?style=for-the-badge&amp;logo=docker&amp;logoColor=white" alt="Deploy Piik Server with Docker Compose"></a></p>

For a quick local trial, follow the [packaged Server steps](./crates/server/README.md#packaged-server).
For production, [Public origin and UDP](./crates/server/README.md#public-origin-and-udp)
and [Server release and recovery](./docs/deployment.md) cover HTTPS, fixed media
UDP, backups, and upgrades. `piik-server` reads process environment variables
directly (it does not auto-load `.env`). Server forwarding is optional and off by
default; once enabled on the server, room owners can turn on **Use server
forwarding** under **Room settings → Network**. [Server forwarding settings](./crates/server/README.md#server-forwarding)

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
