# Piik App

English · [简体中文](./README.zh-CN.md) · [Getting started](../../docs/guide/getting-started.md)

This guide covers Piik App 3.x. For 2.x, see the [2.x App guide](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/cmd/piik-app/README.md).

Piik App can run your group's channel, host rooms while their pages are closed,
and provide the picture and sound capture available on your device.

## Run A Package

- **Windows:** extract the whole ZIP, keeping `web/` and `runtime/` beside
  `piik-app.exe`, then open that executable.
- **Android:** install the APK, then open Piik App.
- **Linux/macOS:** keep the complete package. Run `./piik-app`
  on Linux, or open `Piik App.app` on macOS. Platform requirements and device
  coverage are in the [Native reference](../../crates/native/README.md)
  and [verification status](../../docs/verification-status.md).

Windows and Android open the launcher in the Piik window using the system
WebView; Linux and macOS use the system browser. On Windows, run
`.\piik-app.exe --browser` to use the browser.
Piik also uses it if the system WebView is unavailable. If the desktop browser
does not open, open the **App launcher** address printed in the terminal.
Keep the App running while using its services.
For a blocked Mac build, follow the [Mac opening steps](../../docs/guide/troubleshooting.md#if-macos-blocks-piik-app).

## Modes

Select **Start** to start with the default or saved setup, or select **Change
settings** to choose **Public address** (**Automatic** or **Your own address**)
or **Local network**, then select **Open Piik**. App remembers a successful
setup. To return to a running channel, select **Continue**.

To change a running channel's setup, open **App settings → On startup** and choose **Launcher** if another option is active, finish your activities and quit App normally. Reopen App and select **Change settings**.

### Local Network

Use this mode when friends can reach your device on the same LAN or
[virtual LAN](../../docs/guide/network.md#optional-a-virtual-lan).
If several addresses appear, choose one on the network your friends use.

Send friends the selected channel
address or room link instead of a `localhost` address. If their browser shows a [certificate warning](../../docs/guide/troubleshooting.md#if-the-page-shows-a-local-https-certificate-warning), they can open the invitation in Piik App on Android or Windows.

### Public Address

With **Automatic**, the packaged Cloudflare helper provides a temporary HTTPS
address (choose **Your own address** if you already forward an HTTPS domain
from your own reverse proxy). Send the channel address or room link from the
opened Piik page. Keep App running: stopping it ends access through that
address. A later run may get a different temporary address, while the saved
channel and rooms remain the same.

The temporary tunnel serves the webpage and signaling. Pictures, voice and files
travel between participants. If the App cannot get an address or friends cannot
open it, see [public address help](../../docs/guide/troubleshooting.md#if-a-friends-link-wont-open).
If chat works but media won’t connect, see [network checks](../../docs/guide/network.md).

## Join Or Create A Room

To visit someone else's group, open their complete invitation in a
browser. Starting your own App channel creates a separate place; it does not
join or take over theirs.

To make a room, open your own or another channel and select
**Create room**. Read the form's hosting note:

- **Hosted by App:** the linked App saves the room and keeps it available after
  this page closes, while the App remains running.
- **Hosted by this page:** the browser saves the room; closing this page pauses
  hosting. Connecting App later does not move that room automatically.
- In a hosted channel, the Server saves the room. The room remains available
  while the Server runs, even when its creator is offline.

People admitted to a room can chat, join voice, share and watch. See
[Sharing and playback](../../docs/guide/sharing.md) and
[Chat, voice and remote control](../../docs/guide/room-tools.md).

### Approved Channel

To use App with an existing channel:

1. Keep App running. Select **Connect App** on the channel page, then **Open App page** if prompted.
2. On the local approval page, check the complete web address, then **Allow access**.
   Allow browser local-network access if asked.
3. Return to the channel. Wait until App is ready before creating an App-hosted
   room or choosing an App capture source.

You can also use **Open a channel or invitation** in the launcher to enter and approve an address.
Approval applies to that exact web address. Another address or browser may need
its own connection step. Room admission and remote-control consent remain separate.

Open **Channels** in the launcher sidebar. Select a channel to visit it, or open the controls on its row to manage its settings:

- **Save for later** saves the channel's address and optional name for later visits.
- Select **Open this address when App starts** on the approval page to reopen that channel automatically. In the launcher, **App settings → On startup** lets you choose **Launcher** (default), **Local channel (last settings)** or an approved external channel’s fixed address. This changes the next launch and leaves the current channel running.
- **Revoke App access** stops App hosting and control connections for that address.
  Saved rooms remain and other channels continue. Reapprove the same address and use
  the same channel account to reopen its rooms.

## Return To App Or Stop It

On Windows or Android, when visiting a channel in Piik App, open the channel menu
at the top left (or **Personal settings** at the bottom-left) and choose **Return
to launcher**. On a phone, open the room list first. This leaves the current page
and keeps your saved access and startup choice. With a terminal entry, reopen the
launcher address printed there. Android can also open Piik or its running
notification.

Closing a page stops its personal voice, shares, watches and control permission.
App-hosted rooms continue; Browser-hosted rooms need their hosting page.
Switching rooms within a page keeps its other activities running.

To stop App on Windows, close its main window. With a terminal entry, use
**Ctrl+C**. On macOS, use the App's **Quit** action; on Android, use the running
notification's stop action.
This ends App hosting, captures and the temporary public entry. Saved rooms and
confirmed history remain for the next start. Do not delete data to close a room.

## Data And Backups

App saves channel identity, approved web addresses and hosted room databases in its
application-data directory. Its local channel keeps the same address across restarts,
preserving the browser's file cache and preferences. A changed public invitation
address does not create new copies of the App's rooms. Browser-hosted rooms instead
use that browser's site storage; clearing it can delete their data.

Use the room's **Settings → Records** for a room backup when you manage
the room. A text export keeps the loaded messages for reading; it is not a
restorable room backup. The channel operator uses **Channel settings → Backup** to save
channel identity and directory metadata at the hosting service; this does not export
other users' room histories. Room histories need their room backups separately. Attachment file
copies are separate from their history descriptions.

Keep backups private. Back up needed data before changing installation channels,
moving data or uninstalling. The [saved-data reference](../../crates/server/README.md#saved-data-and-files)
explains backup scope and restore behavior.

## Upgrading

Check [version compatibility and upgrades](../../docs/guide/getting-started.md#version-compatibility-and-upgrades)
to make sure the new App works with your channel.

For public updates within the same major version, [back up your data](#data-and-backups),
finish transfers and calls, then quit App normally. On desktop, extract the
complete update, including its web interface, into a new directory. On Android,
install the APK from the same distribution channel over the existing App to keep
its data. After restarting, send a new invitation if the address changed.

If App reports `unsupported_storage_version` or `unsupported_domain_checkpoint`,
follow the [storage-format checks](../../docs/guide/troubleshooting.md#the-app-reports-unsupported_storage_version).

## Troubleshooting

Start with [the symptom index](../../docs/guide/troubleshooting.md#common-problems).
Chat/history needs the channel connection and actual room host. Picture, voice
and file content also need their peer connections.

### Chromium WebRTC Connections

When chat works but peer transfers do not, compare
[browser WebRTC settings](../../docs/guide/network.md#browser-webrtc-restrictions).
For a codec-specific failure, use the [Windows H264 checks](../../docs/guide/troubleshooting.md#if-h264-sharing-fails-on-windows).

### Diagnostics

On the launcher or the affected page, open **More options → Diagnostic report**.
A report from the affected page includes App records when the App
responds. If it keeps you waiting, choose **Save page report only**.
**Hide network addresses** is on by default. Turn it off before exporting
if you need to compare exact addresses.
[Reporting steps](../../docs/guide/troubleshooting.md#reporting-a-problem)

## Configuration And Developer Reference

Normal use starts with the launcher. Isolated data, a specific loopback port and
source development use the [current Rust App settings](../../crates/server/README.md#local-app-link).
The [Native reference](../../crates/native/README.md) owns capture,
encoding and input requirements; [Android runtime](../../mobile/README.md) owns
the shell. [App development](./DEVELOPMENT.md) covers source builds and packaging.
