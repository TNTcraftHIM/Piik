# Get started with Piik

English · [简体中文](./getting-started.zh-CN.md) · [Documentation](./README.md)

Open a friend's room in your browser, or share from a room of your own with Piik App. Here's how to get started.

## Join a friend's room

1. Open your friend’s room link in your browser.
2. If Piik asks for a room password, enter the password your friend gave you.
3. When someone shares a picture, select **Watch** beside it. If the browser pauses playback, select **Play on this device**.

Choose a room from the list on the left. If the list is closed and there are rooms to choose from, open **Join a room** on the home page and select **Choose from list**.

You can also paste an invitation link into **Join a room**. If the field accepts room codes, you can enter a six-digit code for this channel. Then select **Enter room**.

To open another channel, enter its address in the same field and select **Open channel**. You can omit `https://` from links and addresses. Piik asks before switching channels.

Piik opens in **Minimal** by default. Select the **Last visited** line above the buttons on the TV to return to that room. To share there right away, select **Start sharing**. If the room is offline or you’re already sharing there, the button reads **Open room**.

In **Full**, select the room card under **Last visited** to return to that room. The card stays visible while the room is offline if you still have access. You can also create your first room on the home page.

Select the TV at the top left and choose **Rooms** to return to the overview. In Piik App, choose **Return to launcher** to see your **Visited channels** under the address field, or in the channel list on a phone. Select the star beside a stable address (such as a fixed address from **Piik Tunnel** or your own domain) to save it to **Channels** in the sidebar. A new App profile also starts with an ordinary `Piik Demo` bookmark you can keep, rename or remove.

If you use a temporary address from **Cloudflare Tunnel**, each new address is treated as a separate site by browsers. [Which records carry over?](../../cmd/piik-app/README.md#public-access)

You can type in the message box before anyone shares. To talk, select **Join voice**. Allow microphone access when your browser asks.

## Share with Piik App

1. Get Piik App from the [Piik homepage](https://piik.tv/#download).
   - **Windows.** Extract the entire download, then open `piik-app.exe`.
   - **macOS.** Extract the download, then open `Piik App.app` (native capture requires macOS 13+). If macOS blocks the first launch, follow the [Mac opening steps](./troubleshooting.md#if-macos-blocks-piik-app).
   - **Linux.** Extract the entire download, then run `./piik-app` (native capture requires [additional system components](../../crates/native/README.md)).
   - **Android.** Install the APK, then open Piik App.
2. In Piik App, select **Start Piik**.
3. In **Minimal**, select **Start sharing** on the TV. On your first visit, Piik creates a room and opens the source picker.
4. Choose a window or screen. If the picker offers a sound option, you can include its sound.
5. Select **Invite** beside the room title, then **Copy** beside the link and send it to your friends.

To invite friends before sharing, switch to **Full** and select **Create room**. Piik opens the invitation right away.

Friends can select **Watch** when they see your share in the room.

**Note:** If your channel is already running, select **Continue** to enter it. You can also review **Change settings** on the launcher without stopping the channel. To invite people to a room you already use, open it and select the invitation button beside the room title.

Keep Piik App open while friends are in the room. Your rooms and chat history are there when you start it again. If friends can’t get in with the old link, send them a fresh room link.

## Invite friends

When a public room is online, **Invite** on the **Rooms** overview shares the channel address. Friends can then choose a public room. To invite someone to a private room, send that room’s invitation.

Open the invitation beside the room title. When the channel does not have a reachable address yet, the invitation card shows the address status instead of a room code or QR code.

- **Send a room link.** Select **Copy** beside the link and send it to your friends. In a private room, the first copy creates the invitation. Once the link is ready, phones with system sharing also offer **Send invitation**. Select it to choose an app.
- **Invite someone next to you.** Expand **More ways to invite** and ask them to scan the QR code shown above **Room code**.
- **Share the room code.** Expand **More ways to invite**. At the bottom, select **Show** beside **Room code**, then select **Copy** and send the six-digit code to friends on the same channel. In a room with a password, they also enter the password. Use the link with older versions.
- **Forward a received link.** On the page you joined from, open the invitation and select **Copy** beside the link while the invitation is valid.
- **Choose who needs a password.** If you manage a private room with a password, the link defaults to **No password**. To ask new visitors for the password, select **Password needed** directly below the link before copying it. Send the password separately. The room code always requires the password.
- **Reset the invitation.** In a private room without a password, select **Reset link and code**, then **Confirm reset**. For a password-protected room or a room without a code, select **Reset** beside the invitation link.

## Other setups

### Share from an existing channel

1. Open your group’s channel in a browser.
2. Select a room. If you have permission to create one, **Create room** opens its settings. The hosting note tells you where it will run.
3. Select **Start sharing**.
4. Under **Browser**, select **Share a screen**.
5. In the browser’s picker, select the source you want to share.

Browser capture requires HTTPS or localhost. For App sources, connect the channel to your App.

On [demo.piik.tv](https://demo.piik.tv), participants share video and voice over WebRTC without Piik Server forwarding. Strict networks can block these connections. On a self-hosted channel, ask the operator whether [server forwarding](./network.md#campus-networks-and-strict-nat) is available for the affected activity. If it is, the room manager can allow it in **Room settings → Connection settings**.

### Use App with an existing channel

1. Open Piik App on this device.
2. On the channel page, select **Connect App** at the top right (**App** on a phone). If the browser requests local network access, allow it to find the App.
3. Select **Open approval page** if prompted. If the browser blocks the new window, allow popups for this channel and try again.
4. Check the full web address on the approval page. An approved channel can use Piik App on this device to host rooms, share windows and sound, allow remote control and play web videos in sync, including videos from sites you’re signed in to. Select **Allow access** only if you trust this address.
5. Return to the room. **Start sharing** now includes the App sources available on this device.

Access applies to each exact web address. You still choose who can control each share. To review or revoke access, find the channel under **Channels** in the launcher sidebar and open the controls on its row. Connecting App leaves existing rooms with their current host.

### Choose an App mode

On the launcher, select **Change settings**. Under **Public access → Automatic**, choose **Piik Tunnel** for a fixed address across restarts or **Cloudflare Tunnel** for a temporary address. To use your own tunnel server, select **Piik Tunnel**, expand **Piik Tunnel server address** and replace the default `https://piik.cc`. **Local network** is for friends on the same LAN or virtual LAN. If several addresses appear, select one your friends can reach. Select **Start Piik**.

The launcher shows the address under **Channel address** for every connection mode. If you see more than one, use the link for the running channel.

If the channel is running, **Change settings** opens with the current settings selected. Viewing or cancelling leaves the channel running. To apply changes, select **Restart channel** and confirm. The App stops the channel, interrupting calls and shares, then automatically starts it with the new settings. If startup fails, you can edit the draft and retry. If the address changes, send friends a new invitation.

Piik App opens the **Launcher** by default. In **App settings → On startup**, choose **Local channel (last settings)** to start your channel using the public access or local network settings you used last time.

**Upgrading to 3.2.1 with a temporary address?** If the App has no record of a tunnel server or an explicit provider choice, the next manual or automatic start uses **Piik Tunnel** at `https://piik.cc`. The App cannot distinguish the old default from choosing Cloudflare in 3.2.0 without ever using a tunnel server. A running channel stays on its current provider. The App keeps your LAN, own domain or configured tunnel server. It also keeps Cloudflare Tunnel if you switched back to it after using a tunnel server.

To keep using Cloudflare Tunnel, set **App settings → On startup → Launcher** before upgrading if your channel starts automatically. In the updated App, choose **Change settings → Public access → Automatic → Cloudflare Tunnel**, then start the channel to save your choice. If the channel is already running, select **Restart channel** and confirm. [What the tunnel operator can see](./privacy.md#piik-tunnel)

Friends can open the invitation directly. If their browser shows a [local certificate warning](./troubleshooting.md#if-the-page-shows-a-local-https-certificate-warning), they can open the link in Piik App on Android or Windows.

### Use an existing public address

If you already have your own domain and reverse proxy (or [frp](./frp.md)), choose **Public access → Your own** and enter your HTTPS address. Keep Piik App and the proxy running while friends use the room. See [Use an existing public address](./network.md#use-an-existing-public-address).

For a fixed address across restarts without setting up your own reverse proxy, choose **Public access → Automatic → Piik Tunnel** (see [Public access](../../cmd/piik-app/README.md#public-access)).

## Version compatibility and upgrades

If you only use a browser, open your friend's latest invitation. For public releases, **the App and channel must use the same major version**. Compare the first number in each version. You can update them separately and keep joining rooms, chatting, talking and sharing screens. A new feature may need both sides to update.

On the channel page, open **More options** or **Help** to find the **Piik Web** version. On the launcher, open **More options** to find the **Piik App** version. Older Apps show it at the bottom of the launcher.

- **Joining a friend's channel?** Wait for the channel to switch major versions before upgrading your App. Older versions are available on [GitHub](https://github.com/TNTcraftHIM/Piik/releases) and the [China mirror (AtomGit)](https://atomgit.com/TNTcraftHIM/Piik/releases).
- **Hosting a channel?** End active shares and calls, [export any needed backups](../../cmd/piik-app/README.md#data-and-backups) while the channel is still running, then stop the App or Server. Within a major version, newer releases can open the existing data directory, and the first launch may upgrade its format: on desktop or Server, copy the stopped data directory before upgrading (on Android, keep data by updating with the APK from the same source), because an older Piik App or Server may no longer open an upgraded directory. For a major upgrade, keep the old program and backup, follow the release notes, and check the channel before inviting friends.

## Uninstall Piik App on Windows

1. If you host rooms, [export any backups you need](../../cmd/piik-app/README.md#data-and-backups) while your channel is running. Save them outside the Piik folder.
2. End calls and shares. Right-click Piik in the notification area and choose **Quit Piik**. If you started Piik in a terminal, press **Ctrl+C** there and wait for it to exit.
3. Before removing any files, check the data directory below. If it is inside the program folder, back up the entire data directory to a safe place after Piik exits.
4. Remove the files you extracted from the Windows ZIP. If you used a dedicated folder, you can remove that folder and any shortcuts you created.

**Keep your data if you plan to return.** Piik stores your channel identity, bookmarks and hosted rooms in `%LOCALAPPDATA%\Piik\channel-app` by default. If you set `PIIK_APP_DATA_DIR`, check that location instead. Deleting this directory can permanently erase rooms and their history. Browser data for individual sites stays in your browser.

**To remove standalone Piik Server on Windows**, press **Ctrl+C** in the terminal running `piik-server.exe` and wait for it to exit. Back up the entire `data` folder beside the executable, or the folder set by `PIIK_DATA_DIR`, to a safe location outside the program folder. Then remove the extracted Server files.

## Want to learn more?

- [Share a window and include its sound](./sharing.md)
- [Chat, share files and join voice](./room-tools.md)
- [Troubleshoot a picture that does not appear](./troubleshooting.md#if-you-cant-watch-a-shared-picture)
