# Naming And Terminology

This is the naming convention for new and changed Piik code, UI and packaging.
Use the brand for people and predictable lowercase identifiers for tools.

## Voice And Terminology

Use the same role labels across the product and guides. Preserve chosen nicknames.

Use **Channel → Room → Activity** (**频道 → 房间 → 业务**) for the 3.0
product hierarchy in the interface, code, guides and diagrams. A channel
contains rooms. A room hosts activities such as voice and screen sharing.
Name the activity directly in controls. The shared UI calls the top level
**Channel** in English, **频道** in Simplified Chinese, **頻道** in Traditional
Chinese, **チャンネル** in Japanese and **채널** in Korean.

Name the web address when the Browser or App grants access to an origin. Use
website and webpage terminology for web content and external playback sources.
Operational instructions name the App or Server and its operator where they
perform the action. Preserve identifier spelling when discussing protocol
messages and runtime boundaries such as `Domain`. WebRTC data channels and DNS
domains retain their technical meanings.

Two words changed meaning between the generations. In 2.x a **Host** is the
person sharing and controlling the room. In 3.0 a room's **host** is the device
or server that runs its writer, and the person who created the room is its
owner. Media forwarding between participants is called **forwarding** (转发)
in the interface, and forwarding by a server is called **server forwarding**
(服务器转发); **Piik Tunnel** (Piik 隧道, `piik-server tunnel` or `https://piik.cc`)
routes only a channel's web origin and signaling over an outbound tunnel
without carrying media. Its placement is owned by the
[network model](../research/channel-network-design.md).

| 3.x context | Client wording |
| --- | --- |
| Roles | A room owner (房主) manages the room. A channel owner (频道所有者) manages the channel. A channel administrator (频道管理员) maintains the server. |
| People | Use member (成员), viewer (观众) and guest (访客) for participation, watching and guest identity. Address friends in invitations. |
| Sharing | Use 分享 for actions, 分享者 for the person sharing and 屏幕共享 for the capability in guides and product descriptions. Match OBS menu labels in OBS instructions. |
| Joining | Say invite link (邀请链接) and indicate when a password is required. A room code (房间码) works within its channel. Use 公网访问 (Public access), 局域网访问 (Local network), 自动地址 (Automatic), Piik 隧道 (Piik Tunnel), Cloudflare 隧道 (Cloudflare Tunnel) and 自有地址 (Your own) in App hosting settings. Label the displayed address 频道地址 (Channel address) in every mode. |
| Windows | Use picture-in-picture (画中画) for the browser feature and pop-out window (小窗) for Piik's own windows, such as the room window and pop-out keyboard. Reserve App for Piik App. Call other programs 应用. |
| Settings | Use 本机 for this device, 布局 for the interface layout and 声音 for everyday controls. Keep 音频 in technical settings such as 音频码率. |
| Playback | Use video for the received picture and screen for a screen source. Retain picture for still images. |

**Remote control** (远程控制) is the feature. **Allow simultaneous control**
(允许多人同时控制) lets several approved viewers operate the same share.
**Co-play** (多人同乐) describes playing a local multiplayer game this way,
not another grant or switch. See [Remote control](./remote-control.md).

For the historical vocabulary, see the [published 2.x standards](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/standards/README.md).

The browser picker names a capture method, not a browser-tab-only source. Its
short explanation includes screens, application windows and tabs; available
choices remain owned by the browser and operating system.

Public architecture labels are `x64` and `ARM64`. Package and ABI identifiers
such as `amd64`, `x86_64` and `arm64-v8a` keep their spelling in filenames and
technical instructions. Present package format (APK/ZIP) and system requirements separately
from architecture; a universal APK contains multiple supported architectures.

For writing, tone and message examples, see [Product copy](./copy.md).

The brand line is “Share the good stuff.” in English and “来，看点好康的。” in
Chinese. The Chinese headline is displayed on two lines, “来，看点” / “好康的。”;
metadata and ordinary prose keep the continuous sentence.

The launcher and homepage introduce Piik as “Your own online living room”
(“属于你的线上客厅”). Pair it with concrete capabilities in standalone copy.
Keep the public brand line consistent in the homepage, film ending and README
opening, beside a plain screen-sharing description. Scene titles should name
the action or benefit; do not turn every section into another slogan. Games, drawings, photos and
movie nights show the range of screen sharing. Scenes may demonstrate room
voice and attended remote control when they show the required participation and
permission; sharing alone does not enable either. Each locale must read naturally
as a complete sequence, without depending on a pun from the other language.

## Interface Languages

The App and Server UI register Simplified Chinese (`zh`), English (`en`),
Traditional Chinese (`zh-Hant`), Japanese (`ja`) and Korean (`ko`). Every
registered language expresses the same typed state and command catalog.

On first use the UI matches the Browser's primary system language against the
registered languages and uses English when none matches. `zh-CN` and `zh-Hans`
select `zh`; `zh-TW`, `zh-HK` and `zh-Hant` select `zh-Hant`. An explicit choice
is persisted and takes precedence over that default. App launch handoff keeps
the selected language: an explicit launcher choice replaces the destination's
saved preference, while a launch default only fills an unset one and is not saved.

The App console supports Chinese and English: both Chinese catalogs use Chinese,
and other UI languages fall back to English. Windows window controls and
permission prompts use the shared UI's five languages. The public website, film
and documentation keep independent Chinese and English content. Every UI
language uses concise copy.

## Product And Tool Names

| Surface | Convention | Example |
| --- | --- | --- |
| Product and repository | `Piik` | `TNTcraftHIM/Piik` |
| Standalone application | `Piik App` | Launcher, documentation, shortcuts |
| App web video window | Web origin with `https://` omitted, then ` - Piik`. Use `Piik` before navigation. | `watch.example - Piik`, `http://media.example:8080 - Piik` |
| Hosted service in prose | `Piik Server` | Deployment instructions |
| Executables | Lowercase, hyphen-separated | `piik-app[.exe]`, `piik-server[.exe]` |
| Download archives | Lowercase, fixed target name within each release | `piik-app-windows-amd64.zip`, `piik-server-linux-amd64.tar.gz` |
| Package/build directory names | Lowercase and target suffix | `piik-app-windows-amd64` |
| macOS application bundle | Display name, standard extension | `Piik App.app` |
| Linux desktop entry | Lowercase file/Exec, display Name | `piik-app.desktop`, `Exec=piik-app`, `Name=Piik App` |
| Package and service identifiers | Lowercase | npm `piik`, systemd `piik3.service`, `tv.piik.app` |
| Environment variables | Uppercase snake case | `PIIK_WEB_ORIGIN`, `PIIK_DIAGNOSTIC_PROBES` |

Use the same lowercase binary names across platforms for predictable commands.
`Piik App.app` is the user-facing macOS bundle. The packager owns archive contents
and directory layout.
Keep platform/standard spellings such as `Info.plist`, `LICENSE`, `README.md`
and `REVISION`. Do not change third-party names or notices to fit this table.
Immutable measurement records keep the paths and hashes of their measured
revision; they are evidence rather than current command examples.

## Code ownership and vocabulary

The [engineering module map](./engineering.md#module-map) owns directory
responsibilities. HTTP/WebSocket clients, signaling `clientId`, protocol clients
and similar connection roles remain `client`; they do not name the standalone App.

Build commands, workflow jobs, packaging helpers, messages and local variables
that mean the standalone executable use `App`; hosted packages use `Server`,
and browser assets use `Web` or `Browser UI`. Follow the subject through its
callers before renaming an ambiguous `client` or `application`. Public storage,
wire and environment identifiers retain their compatibility contract; list
those exceptions at their owner instead of globally replacing the word.

Identifiers follow their language's own casing conventions, which can carry
visibility; brand casing does not change them or add name prefixes.

Renaming the standalone product is a display change, not a protocol or
persistence change: discovery, wire and stored identifiers keep their current
contracts under [versioning](./versioning.md).

## Basis

Desktop standards explicitly separate display names from
executable identifiers; lowercase executable names are our portability convention.

- [freedesktop desktop entries](https://specifications.freedesktop.org/desktop-entry/latest/recognized-keys.html): `Name`, `Exec`, `TryExec` and `Icon` are distinct fields.
- [Apple bundle keys](https://developer.apple.com/library/archive/documentation/General/Reference/InfoPlistKeyReference/Articles/CoreFoundationKeys.html): `CFBundleDisplayName` and `CFBundleExecutable` have different responsibilities.
- [Syncthing desktop entry](https://github.com/syncthing/syncthing/blob/main/etc/linux-desktop/syncthing-start.desktop): a mature cross-platform example of display branding and lowercase commands.
