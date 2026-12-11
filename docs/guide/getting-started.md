# Get started with Piik

English · [简体中文](./getting-started.zh-CN.md) · [Documentation](./README.md)

Open a friend's room in your browser, or share from a room of your own with Piik App. Here's how to get started.

## Join a friend's room

1. Open your friend’s room link in your browser.
2. If Piik asks for a room password, enter the password your friend gave you.
3. When someone shares a picture, select **Watch** beside it. If the browser pauses playback, select **Play on this device**.

If your friend sent a channel address, select a room from **Rooms**.

You can type in the message box before anyone shares. To talk, select **Join voice**. Allow microphone access when your browser asks.

## Share with Piik App

1. Get Piik App from the [Piik homepage](https://piik.tv/#download).
   - **Windows.** Extract the entire download, then open `piik-app.exe`.
   - **macOS.** Extract the download, then open `Piik App.app`. If macOS blocks the first launch, follow the [Mac opening steps](./troubleshooting.md#if-macos-blocks-piik-app).
   - **Linux.** Extract the entire download, then run `./piik-app`.
   - **Android.** Install the APK, then open Piik App.
2. In Piik App, select **Start**.
3. Select **Create your first room**. Piik opens its invitation.
4. When the link appears, select **Copy room link**, send it to your friends, then close the invitation.
5. In the room, select **Start sharing**, then choose a window or screen. If the picker offers a sound option, you can include its sound.

Friends can select **Watch** when they see your share in the room.

**Note:** If your channel is already running, select **Continue**. To invite people to a room you already use, open it and select the invitation button beside the room title.

Keep Piik App open while friends are in the room. Your rooms and chat history are there when you start it again. If friends can’t get in with the old link, send them a fresh room link.

## Invite friends

Open the invitation beside the room title. If Piik is preparing a public address, wait for the link to appear.

- **Send a room link.** Select **Copy room link**, then send it to your friends.
- **Invite someone next to you.** Ask them to scan the QR code in the invitation.
- **Invite someone to a private room you own.** If needed, select **Generate password-free invitation**, then select **Copy password-free invitation**.
- **Ask people to enter the room password.** In a room with a password, select **Password-required link**. Send the password separately.
- **Make old password-free invitations stop working.** Expand **Reset room invitation**, then select **Confirm invitation reset**. People already admitted keep access.

## Other setups

### Share from an existing channel

1. Open your group’s channel in a browser.
2. Select a room. If you have permission to create one, **Create room** opens its settings. The hosting note tells you where it will run.
3. Select **Start sharing**.
4. Under **Browser**, select **Share a screen**.
5. In the browser’s picker, select the source you want to share.

Browser capture requires HTTPS or localhost. For App sources, connect the channel to your App.

### Use App with an existing channel

1. Open Piik App on this device.
2. On the channel page, select **App** at the top right. If the browser requests local-network access, allow it to find the App.
3. If **Open App page** appears, select it.
4. Check the web address on the approval page. Select **Allow access** if you trust that address to use your App.
5. Return to the room. **Start sharing** now includes the App sources available on this device.

Access applies to the exact web address. The channel at an approved address can host rooms in App and control its webpage player, including media you sign in to view. To review access, open **My channels** in the launcher and select the channel’s details. Connecting App leaves existing rooms with their current host.

### Choose an App mode

On the launcher, select **Change settings** before starting your channel. **Public address** with **Automatic** gives you a temporary address for friends on other networks. **Local network** is for friends on the same LAN or virtual LAN. If several addresses appear, select one your friends can reach. Select **Open Piik** to start.

If a friend sees a certificate warning on the LAN, use **Local connection details** on the launcher to [verify the certificate fingerprint](./troubleshooting.md#if-the-page-shows-a-local-https-certificate-warning).

### Use an existing public address

Use your own HTTPS address when you already have a domain and reverse proxy. Keep Piik App and the proxy running while friends use the room. See [Use an existing public address](./network.md#use-an-existing-public-address).

### Upgrading

If you only use a browser, open your friend's latest invitation.

For public releases of Piik App, compare these two versions. **The first number must match.** The other numbers can differ. For test builds, follow the instructions supplied with the package.

- **Channel version.** On the channel page, open **More options** or **Help** and look for **Piik Web**. If the page doesn't show a version, ask the person who invited you.
- **App version.** Open **More options** on the launcher. Older versions show it at the bottom of the launcher.

**When updating within a major version**, [back up your rooms and channel](../../cmd/piik-app/README.md#data-and-backups), finish shares and calls, then quit Piik App normally. Keep the same data directory when updating and refresh open pages afterward.

**Piik 2.x and 3.x cannot connect to each other.** How you switch depends on who hosts the channel.

- **Joining a friend's channel.** Keep using the 2.x App while the channel runs 2.x. Once the channel switches, quit the old App, open the new invitation with the 3.x App and restart shares and calls. Android installs the two versions as separate apps. [Find a previous release](https://github.com/TNTcraftHIM/Piik/releases)
- **Hosting your own channel.** Keep the old program, configuration and data. Start 3.x separately with fresh settings and data. Existing rooms, invitations and permissions stay with the old installation. Test the new channel before asking friends to switch. For a self-hosted Server, see [separate installations](../deployment.md#keep-2x-and-30-installations-separate).

## Want to learn more?

- [Share a window and include its sound](./sharing.md)
- [Chat, share files and join voice](./room-tools.md)
- [Troubleshoot a picture that does not appear](./troubleshooting.md#if-you-cant-watch-a-shared-picture)
