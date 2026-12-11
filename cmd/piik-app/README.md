# Piik App

This reference covers the 3.0 internal test App supplied to testers. Public
downloads and the online Demo still use 2.x; use the [2.x App reference](https://github.com/TNTcraftHIM/Piik/blob/v2.8.0/cmd/piik-app/README.md) for those versions.

English · [简体中文](./README.zh-CN.md) · [Getting started](../../docs/guide/getting-started.md)

Piik App can run your group's channel, host rooms while their pages are closed,
and provide the picture and sound capture available on your device.

## Run A Package

Use the matching platform package supplied for this test:

- **Windows:** extract the whole ZIP, keeping `web/` and `runtime/` beside
  `piik-app.exe`, then open that executable.
- **Android:** install the supplied APK, then open Piik. Keep App data when
  updating the same test channel. See [installation steps](../../docs/guide/getting-started.md#share-with-piik-app).
- **Linux/macOS, when supplied:** keep the complete package. Run `./piik-app`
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
settings** to choose **Public address** (**Automatic** or **Existing address**)
or **Local network**, then select **Open Piik**. App remembers a successful
setup. To return to a running channel, select **Continue**.

To change a running channel's setup, clear **Open my channel when App starts (mode)** if
enabled, finish your activities and quit App normally. Reopen App and select
**Change settings**.

### Local Network

Use this mode when friends can reach your device on the same LAN or
[virtual LAN](../../docs/guide/network.md#optional-a-virtual-lan).
If several addresses appear, choose one on the network your friends use.

Friends open the full HTTPS invitation on that address. On their first visit,
compare the [local certificate fingerprint](../../docs/guide/troubleshooting.md#if-the-page-shows-a-local-https-certificate-warning)
with **Local connection details** below **Continue** in the launcher (or
**Certificate SHA-256** in a desktop terminal). Send friends the selected channel
address or room link instead of a `localhost` address.

### Public Address

With **Automatic**, the packaged Cloudflare helper provides a temporary HTTPS
address (choose **Existing address** if you already forward an HTTPS domain
from your own reverse proxy). Send the channel address or room link from the
opened Piik page. Keep App running: stopping it ends access through that
address. A later run may get a different temporary address, while the saved
channel and rooms remain the same.

Text, history and attachment descriptions use the channel connection. Pictures,
room voice and file content use peer connections separately. If chat works but a
transfer fails, use the [matching connection checks](../../docs/guide/troubleshooting.md#common-problems).

## Join Or Create A Room

To visit someone else's group, open their complete **3.0** invitation in a
browser. Starting your own App channel creates a separate place; it does not
join or take over theirs.

To make a room, open your own or another **3.0** channel and select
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

To use App with an existing **3.0** channel:

1. Keep App running. On the channel page, select **App → Open App page**.
2. On the local approval page, check the complete web address, then **Allow access**.
   Allow browser local-network access if asked.
3. Return to the channel. Wait until App is ready before creating an App-hosted
   room or choosing an App capture source.

You can also use **Open a channel or invitation** in the launcher to enter and approve an address.
Approval applies to that exact web address. Another address or browser may need
its own connection step. Room admission and remote-control consent remain separate.

Open **My channels** in the launcher. Use **Open** beside a channel to visit it, or
**Manage** to change its separate settings:

- **Save for later** saves the channel's address and optional name for later visits.
- **Open this address when App starts** opens an external channel's fixed address.
  For the current App-owned channel, it uses the saved setup and opens the new
  ready address. The launcher names
  this choice **Open my channel when App starts (mode)**. Clear it to return to
  the launcher on the next start; the current channel keeps running.
- **Revoke App access** stops App hosting and control connections for that address.
  Saved rooms remain and other channels continue. Reapprove the same address and use
  the same channel account to reopen its rooms.

## Return To App Or Stop It

From a connected page, **App → Open App page** returns to the local controls.
With a terminal entry, you can also reopen the launcher address printed there; on Android,
open Piik or its running notification. Returning to the launcher keeps the domain running.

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

Use the next package supplied for this 3.0 test, including its bundled Web UI.
If prompted to update, follow the [version troubleshooting guide](../../docs/guide/troubleshooting.md#if-the-app-and-page-versions-are-incompatible).

1. Save needed backups, finish transfers and stop personal activities.
2. Stop App normally. Extract the full desktop update into a new directory, so
   the previous build remains available to open data it saved, or install the
   matching Android update over the existing test App.
3. Start with the same application-data directory. Send the current invitation
   if its address changed.

If App reports `unsupported_storage_version` or `unsupported_domain_checkpoint`,
follow the [storage-format checks](../../docs/guide/troubleshooting.md#the-app-reports-unsupported_storage_version)
and the instructions supplied with that test package.

The launcher checks published releases and links to their notes. During this
unpublished test, follow the supplied test-update instructions rather than
switching to a different public channel.

## Troubleshooting

Start with [the symptom index](../../docs/guide/troubleshooting.md#common-problems).
Chat/history needs the channel connection and actual room host. Picture, voice
and file content also need their peer connections.

### Chromium WebRTC Connections

When chat works but peer transfers do not, compare
[browser WebRTC settings](../../docs/guide/network.md#browser-webrtc-restrictions).
For a codec-specific failure, use the [Windows H264 checks](../../docs/guide/troubleshooting.md#if-h264-sharing-fails-on-windows).

### Diagnostics

On the local launcher, choose **More options → Diagnostic report** (or
**More options → Export diagnostic report** on a room page) to open the report
dialog. A report from the affected page includes App records when the App
responds. If it keeps you waiting, choose **Save page report only**. For
connection problems, turn on **Include network addresses** in the dialog before
selecting **Export diagnostic report**.
[Reporting steps](../../docs/guide/troubleshooting.md#reporting-a-problem)

## Configuration And Developer Reference

Normal use starts with the launcher. Isolated data, a specific loopback port and
source development use the [current Rust App settings](../../crates/server/README.md#local-app-link).
The [Native reference](../../crates/native/README.md) owns capture,
encoding and input requirements; [Android runtime](../../mobile/README.md) owns
the shell. [App development](./DEVELOPMENT.md) covers source builds and packaging.
