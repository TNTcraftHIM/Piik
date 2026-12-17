# Get started with Piik

English · [简体中文](./getting-started.zh-CN.md) · [Documentation](./README.md)

Open a friend's room in your browser, or share from a room of your own with Piik App. Here's how to get started.

## Join a friend's room

1. Open your friend’s room link in your browser.
2. If Piik asks for a room password, enter the password your friend gave you.
3. When someone shares a picture, select **Watch** beside it. If the browser pauses playback, select **Play on this device**.

Once you open a channel, choose a room from the list on the left. You can also select **Join a room** on the home page and paste an invitation link. If the field accepts room codes, you can enter a six-digit code for this channel. Then select **Enter room**.

To open another channel, enter its address in the same field and select **Open channel**. You can omit `https://` from links and addresses. Piik asks before switching channels.

In **Full**, you can create your first room on the home page. **Last visited** keeps your last room even while it’s offline, as long as you still have access. In **Minimal**, the TV offers **Open room** or **Start sharing**.

Select the TV in the top left to open the channel menu. Select it again to return to the room overview. In Piik App, choose **Return to launcher** to see the channel you just visited. Select the star beside a fixed address to save it.

You can type in the message box before anyone shares. To talk, select **Join voice**. Allow microphone access when your browser asks.

## Share with Piik App

1. Get Piik App from the [Piik homepage](https://piik.tv/#download).
   - **Windows.** Extract the entire download, then open `piik-app.exe`.
   - **macOS.** Extract the download, then open `Piik App.app` (native capture requires macOS 13+). If macOS blocks the first launch, follow the [Mac opening steps](./troubleshooting.md#if-macos-blocks-piik-app).
   - **Linux.** Extract the entire download, then run `./piik-app` (native capture requires [additional system components](../../crates/native/README.md)).
   - **Android.** Install the APK, then open Piik App.
2. In Piik App, select **Start**.
3. Select **Create your first room**. Piik opens its invitation.
4. When the link appears, select **Copy** beside it, send it to your friends, then close the invitation.
5. In the room, select **Start sharing**, then choose a window or screen. If the picker offers a sound option, you can include its sound.

Friends can select **Watch** when they see your share in the room.

**Note:** If your channel is already running, select **Continue**. To invite people to a room you already use, open it and select the invitation button beside the room title.

Keep Piik App open while friends are in the room. Your rooms and chat history are there when you start it again. If friends can’t get in with the old link, send them a fresh room link.

## Invite friends

Open the invitation beside the room title. If Piik is preparing a public address, you can share the room code with friends already on the channel while you wait for the link.

- **Send a room link.** Select **Create invitation** if prompted, then select **Copy** beside the link.
- **Invite someone next to you.** Ask them to scan the QR code in the invitation.
- **Share the room code.** If the invitation shows a six-digit room code, select **Copy** beside it and send the code to friends on the same channel. In a room with a password, they also enter the password. Use the link with older versions.
- **Forward a received link.** On the page you joined from, open the invitation and select **Copy** beside the link while the invitation is valid.
- **Choose who needs a password.** In a room with a password, **No password** is selected by default. To ask new visitors for the room password, open **Invite options** and select **Password needed** before sharing the link. The room code always asks for the password. Send the password separately.
- **Reset the invitation.** In a private room without a password, select **Reset link and code**, then **Confirm reset**. For a password-protected room or a room without a code, select **Reset** beside the invitation link.

## Other setups

### Share from an existing channel

1. Open your group’s channel in a browser.
2. Select a room. If you have permission to create one, **Create room** opens its settings. The hosting note tells you where it will run.
3. Select **Start sharing**.
4. Under **Browser**, select **Share a screen**.
5. In the browser’s picker, select the source you want to share.

Browser capture requires HTTPS or localhost. For App sources, connect the channel to your App.

The public online channel ([demo.piik.tv](https://demo.piik.tv)) uses direct P2P connections without server forwarding, so strict networks may block video or voice. A self-hosted Piik Server channel can enable [server forwarding](./network.md#campus-networks-and-strict-nat) under **Room settings → Network** as a fallback.

### Use App with an existing channel

1. Open Piik App on this device.
2. On the channel page, select **Connect App** at the top right. If the browser requests local-network access, allow it to find the App.
3. If **Open App page** appears, select it.
4. Check the web address on the approval page. Select **Allow access** if you trust that address to use your App.
5. Return to the room. **Start sharing** now includes the App sources available on this device.

Access applies to each exact web address. Once approved, that channel can host rooms in App and control its webpage player, including media you sign in to view. To review or revoke access, find the channel under **Channels** in the launcher sidebar and open the controls on its row. Connecting App leaves existing rooms with their current host.

### Choose an App mode

On the launcher, select **Change settings** before starting your channel. **Public address** with **Automatic** gives you a temporary address for friends on other networks. **Local network** is for friends on the same LAN or virtual LAN. If several addresses appear, select one your friends can reach. Select **Open Piik** to start.

Piik App opens the **Launcher** by default. In **App settings → On startup**, choose **Local channel (last settings)** to start your channel using the public address or local network settings you used last time.

Friends can open the invitation directly. If their browser shows a [local certificate warning](./troubleshooting.md#if-the-page-shows-a-local-https-certificate-warning), they can open the link in Piik App on Android or Windows.

### Use an existing public address

Use your own HTTPS address when you already have a domain and reverse proxy. Keep Piik App and the proxy running while friends use the room. See [Use an existing public address](./network.md#use-an-existing-public-address).

## Version compatibility and upgrades

If you only use a browser, open your friend's latest invitation. For public releases, **the App and channel must use the same major version**. Compare the first number in each version. You can update them separately and keep joining rooms, chatting, talking and sharing screens. A new feature may need both sides to update.

On the channel page, open **More options** or **Help** to find the **Piik Web** version. On the launcher, open **More options** to find the **Piik App** version. Older Apps show it at the bottom of the launcher.

- **Joining a friend's channel?** Wait for the channel to switch major versions before upgrading your App. Older versions are available on [GitHub](https://github.com/TNTcraftHIM/Piik/releases) and the [AtomGit mirror](https://atomgit.com/TNTcraftHIM/Piik/releases).
- **Hosting a channel?** [Back up your channel and rooms](../../cmd/piik-app/README.md#data-and-backups) and end active shares and calls first. Within a major version, newer releases reuse your data directory directly; for a major upgrade, keep the old binary and backup, follow the release notes, and verify before inviting friends.

## Want to learn more?

- [Share a window and include its sound](./sharing.md)
- [Chat, share files and join voice](./room-tools.md)
- [Troubleshoot a picture that does not appear](./troubleshooting.md#if-you-cant-watch-a-shared-picture)
