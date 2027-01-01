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
If Windows cannot create the Piik window, the App tries to open your browser.
If a terminal opens, keep it open. If the browser does not open, use the
**App launcher** address shown in the terminal.

On Windows, choose **Switch to browser mode** from the tray menu or **Open in browser**
on the launcher error page. Piik stays in the notification area when available.
Switching modes ends calls and shares in the App window.
Click the tray icon to bring the App window to the front or reopen the
launcher in browser mode. Double-clicking `piik-app.exe` again
with the same data directory brings back the running window. If the tray is
managing the browser session, it reopens the launcher in your browser.
Keep the App running while using its services.
For a blocked Mac build, follow the [Mac opening steps](../../docs/guide/troubleshooting.md#if-macos-blocks-piik-app).

## Modes

Select **Start Piik** to start with the default or saved setup, or select
**Change settings** first to choose **Public access** (**Automatic** or
**Your own**) or **Local network**, then select **Start Piik** there. App
remembers a successful setup. To return to a running channel, select
**Continue**.

If the local channel is already running, return to the launcher and select
**Change settings**. You can review the current settings or cancel without
interrupting the channel. To switch modes, choose the new settings, select
**Restart channel** and confirm. Calls and shares stop while App restarts the
channel with the new settings. Saved rooms and fixed tunnel addresses remain
intact. If startup fails, you can edit the draft and retry. If the address
changes, send friends a new invitation.

### Local Network

Use this mode when friends can reach your device on the same LAN or
[virtual LAN](../../docs/guide/network.md#optional-a-virtual-lan).
If several addresses appear, choose one on the network your friends use.

Send friends the selected channel
address or room link instead of a `localhost` address. If their browser shows a [certificate warning](../../docs/guide/troubleshooting.md#if-the-page-shows-a-local-https-certificate-warning), they can open the invitation in Piik App on Android or Windows.

### Public Access

Choose **Automatic** to publish through an **Address provider**, or choose
**Your own** if you already forward an HTTPS domain from your own reverse
proxy (such as [frp](../../docs/guide/frp.md)).

Under **Automatic**, choose a provider.

- **Piik Tunnel** (prefilled with `https://piik.cc`, or enter your own or a
  friend's self-hosted [tunnel server](../../crates/server/README.md#piik-tunnel)):
  registers a short random **Fixed address** (starting at 6 characters and
  lengthening automatically on collisions while keeping existing 16-character
  addresses valid) that stays the same across App restarts. App connects only
  after you start the channel.
  - No join key is needed unless the tunnel server requires one. If the server
    asks for a **Join key**, enter it when prompted beside **Retry** and retry.
  - A fixed address appears offline if you stop the channel or switch modes.
    An address belonging to another channel also appears offline. You can
    then copy it or select **Revoke address**.
  - Piik checks the fixed address from this device in the background. If it
    gets no response and the tunnel stays open, it checks once more after a minute.
    Even if it warns that the address couldn't be opened here, you can still copy
    the address and check [public address help](../../docs/guide/troubleshooting.md#if-a-friends-link-wont-open).
  - If another device uses the same channel key to connect to that tunnel server,
    this App stops auto-reconnecting and offers **Use here** to take the address back.
  - If the tunnel server no longer supports this App’s protocol version, update Piik App.
  - While the channel runs through **Piik Tunnel**, select **Get another address**
    in the launcher. Let friends know before confirming. Anyone using the old link
    will disconnect. The App permanently revokes the old address before requesting
    a new one. If the new request fails, the old link stays revoked.
    Share the new link once it works.
  - If replacement fails, the old address may already be revoked. The App
    hides the copy button until revocation is confirmed. If you see
    **Retry** on the launcher, select it to continue the same operation. Restarting
    the App also retries pending revocations. Stopping the channel doesn’t cancel
    revocation. To resume a replacement, restart the same channel in **Piik Tunnel**
    mode with the same tunnel server.
  - If you confirm a separate revocation, the App won’t request a new
    address automatically. After revocation or if the address becomes invalid,
    select **Get a new address** while running in Piik Tunnel mode.
- **Cloudflare Tunnel** provides a temporary HTTPS address. Keep
  App running while friends use the room; a later run may get a different
  temporary address, while the saved channel and rooms remain the same.

Public tunnels serve the webpage and signaling only;
pictures, voice and files travel between participants. If the App cannot get an
address or friends cannot open it, see [public address help](../../docs/guide/troubleshooting.md#if-a-friends-link-wont-open).
If chat works but media won’t connect, see [network checks](../../docs/guide/network.md).

A channel address opens the channel home page. Use a room invitation or room
code for a private room. A fixed address stays the same across restarts.
Replacing it or getting a different temporary address creates a new site in
the browser. Browser identities, preferences, cached attachments and
browser-hosted rooms stay with the old address. The App keeps its channel
identity and App-hosted rooms.

## Join Or Create A Room

To visit someone else's group, open their complete invitation in a
browser. Starting your own App channel creates a separate place; it does not
join or take over theirs.

From a channel's overview, you can select **Invite to channel** to copy or
share the channel link directly (without room or identity parameters); room
invitations and six-digit room codes are inside each room.

To make a room, open your own or another channel and select
**Create room**. Where the room is saved depends on the channel and your App connection.

- **App hosts this room:** the linked App saves the room and keeps it available after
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

1. Keep App running. Select **Connect App** on the channel page, then **Open approval page** if prompted.
2. Check the complete web address on the local approval page. An approved channel can use Piik App on this device to host rooms, share windows and sound, allow remote control and play web videos in sync, including videos from sites you’re signed in to. Select **Allow access** only if you trust this address.
   Allow browser local-network access if asked.
3. Return to the channel. Wait until App is ready before creating an App-hosted
   room or choosing an App capture source.

You can also use **Open a channel or invitation** in the launcher to enter and approve an address.
Approval applies to that exact web address. Another address or browser may need
its own connection step. Room admission and remote-control consent remain separate.

If a fixed HTTPS address redirects to a channel on a changing port, turn on
**App settings → HTTPS redirects** (off by default). Open or save the
fixed address. Check the destination and select **Follow automatically next time**
to skip the prompt for this link even if the port changes. A different host
or an additional redirect still requires confirmation.
The App profile stores the switch and rules together. Under **Automatic redirects**,
select the trash icon next to a rule to remove it. Your bookmark stays in place.

Bookmarks and the launcher's most recent visit keep the original address
across all hops. Redirects open the verified channel
home page without forwarding invitation details or granting App access.
Choose **Connect App** in the channel to review access separately.
Automatic startup does not follow redirects.

Open **Channels** in the launcher sidebar. A new App profile starts with one ordinary bookmark for `Piik Demo` (`https://demo.piik.tv`) without automatic approval or startup; you can rename or remove it at any time, and removing it does not restore it. Select a channel to visit it, or open the controls on its row to manage its settings:

- **Save for later** saves a stable channel address and optional name for later visits (temporary Cloudflare Quick Tunnel addresses cannot be saved directly, while a fixed address from Piik Tunnel or your own domain can be saved).
- In the launcher, **App settings → On startup** lets you choose **Launcher** (default), **Local channel (last settings)** or an approved external channel’s fixed address. This changes the next launch and leaves the current channel running.
- **Revoke App access** stops App hosting and control connections for that address.
  **App settings → App access** in the launcher lists every approved address, each with its own **Revoke**.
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

To stop Piik on Windows, right-click its tray icon and choose **Quit Piik**.
With a terminal entry, use **Ctrl+C**. On macOS, use the App's **Quit** action.
On Android, use the running notification's stop action.
This ends App hosting, captures and the temporary public entry. Saved rooms and
confirmed history remain for the next start. Do not delete data to close a room.

## Data And Backups

App saves channel identity, approved web addresses and hosted room databases in its
application-data directory. Its local channel keeps the same address across restarts,
preserving the browser's file cache and preferences. A changed public invitation
address does not create new copies of the App's rooms. Browser-hosted rooms instead
use that browser's site storage; clearing it can delete their data.

Use the room's **Settings → Records** for a room backup when you manage
the room. A room backup exported by a creator other than the channel owner
includes that creator’s sign-in credential (`ownCredential`); keep room backups
private and share a room copy instead. Restoring a backup onto an existing room
replaces its settings and chat history while keeping its current access
permissions. A text export keeps the loaded messages for reading; it is not a
restorable room backup. The channel operator uses **Channel settings → Backup** to save
channel identity and directory metadata at the hosting service; this does not export
other users' room histories. Room histories need their room backups separately. Attachment file
copies are separate from their history descriptions.

Keep backups private. Back up needed data before changing installation channels,
[moving a desktop channel](#move-a-desktop-channel-to-another-computer) or uninstalling. The [saved-data reference](../../crates/server/README.md#saved-data-and-files)
explains backup scope and restore behavior.

## Move a desktop channel to another computer

Channel and room exports omit the Piik Tunnel registration. To keep a
fixed address, move the complete App data folder. Keep it private. It
contains the registration key and site approvals.

1. Quit Piik on both computers. On Windows, choose **Quit Piik** in the
   tray. Closing the window can leave the App running.
2. Locate the folder on each computer. Use `PIIK_APP_DATA_DIR` if set.
   The defaults are `%LOCALAPPDATA%\Piik\channel-app` on Windows,
   `~/Library/Application Support/Piik/channel-app` on macOS and
   `~/.local/share/Piik/channel-app` on Linux (under `$XDG_DATA_HOME`
   if configured).
3. Use the same App version on the new computer. Set aside any existing
   destination folder. Copy the latest stopped folder into place without
   merging files or overwriting newer channel data.
4. Start Piik only on the new computer. Check the channel and its fixed
   address. Leave the old copy offline. Browser-hosted rooms and browser
   sign-ins stay in the original browser.

## Upgrading

Check [version compatibility and upgrades](../../docs/guide/getting-started.md#version-compatibility-and-upgrades)
to make sure the new App works with your channel.

For public updates within the same major version, finish transfers and calls,
export any backups you need while App is still running (see
[Data and backups](#data-and-backups)), then quit App normally. On desktop,
keep a separate copy of the stopped
[application-data directory](../../crates/server/README.md#local-app-link)
(which holds `domain/channel.sqlite` and `rooms/`), then extract the
complete update, including its web interface, into a new directory. On Android,
install the APK from the same distribution channel over the existing App to keep
its data, without copying private App storage manually. The first launch of a
newer release may upgrade the channel storage format; an older desktop App
cannot reopen an upgraded directory and must stay on your pre-upgrade copy.
After restarting, send a new invitation if the address changed.

If App reports `unsupported_storage_version` or `unsupported_domain_checkpoint`,
follow the [storage-format checks](../../docs/guide/troubleshooting.md#the-app-reports-unsupported_storage_version).

## Troubleshooting

Start with [the symptom index](../../docs/guide/troubleshooting.md#common-problems).
In-app troubleshooting links open the official guide on `piik.tv` directly so
help stays reachable even when a channel or tunnel is offline.
Chat/history needs the channel connection and actual room host. Picture, voice
and file content also need their peer connections.

### Chromium WebRTC Connections

When chat works but peer transfers do not, compare
[browser WebRTC settings](../../docs/guide/network.md#browser-webrtc-restrictions).
For a codec-specific failure, use the [Windows H264 checks](../../docs/guide/troubleshooting.md#if-h264-sharing-fails-on-windows).

### Diagnostics

On the launcher or the affected page, open **More options → Report a problem**
and select **Export diagnostic report**. A report from the affected page includes App records when the App
responds. To stop waiting for the App, choose **Export page logs only (JSON)**.
**Redact** is on by default and hides IP addresses, hostnames and ports.
Turn it off before exporting only if you need to compare exact addresses privately.
[Reporting steps](../../docs/guide/troubleshooting.md#reporting-a-problem)

## Configuration And Developer Reference

Normal use starts with the launcher. Isolated data, a specific loopback port and
source development use the [current Rust App settings](../../crates/server/README.md#local-app-link).
The [Native reference](../../crates/native/README.md) owns capture,
encoding and input requirements; [Android runtime](../../mobile/README.md) owns
the shell. [App development](./DEVELOPMENT.md) covers source builds and packaging.
