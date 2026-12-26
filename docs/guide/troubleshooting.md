---
outline: 2
---

# Troubleshooting

English · [简体中文](./troubleshooting.zh-CN.md) · [Documentation](./README.md)

If you have trouble using Piik, try the suggestions below. Troubleshooting and help links inside Piik open the official documentation on `piik.tv` directly so guides stay reachable even when a channel or tunnel is offline.

## Common problems

<div class="guide-task-index">

- [Picture will not connect](#if-you-cant-watch-a-shared-picture)
- [Picture is blurry, stutters or stops](#if-the-picture-blurs-freezes-or-stops)
- [Picture has no sound](#if-the-picture-has-no-sound)
- [I cannot hear my friends](#if-you-cant-hear-someone-speaking)
- [Sharing will not start or the picture is black](#if-sharing-doesnt-start-after-you-choose-a-source)
- [Invitation is not ready or will not open](#if-a-friends-link-wont-open)

</div>

<details>
<summary>Other problems</summary>

- [Piik App will not open](#if-piik-app-wont-start)
- [Chat history will not load](#if-chat-or-history-wont-load)
- [An attachment will not open](#if-an-attachment-wont-open-or-download)
- [Playback controls are missing](#if-playback-stops-after-sleep-or-in-fullscreen)
- [Microphone permission denied](#if-you-cant-use-your-microphone-or-remote-control)
- [A gamepad does not respond](#if-a-gamepad-doesnt-respond)

</details>

[Report a problem](#reporting-a-problem)

## Picture and playback

[No connection](#if-you-cant-watch-a-shared-picture) · [Blur / stutter](#if-the-picture-blurs-freezes-or-stops) ·
[Black game capture](#if-a-game-appears-black-or-stops-sharing) · [Washed-out HDR](#if-an-hdr-picture-looks-too-bright-or-washed-out) ·
[Capture border](#if-windows-shows-a-yellow-capture-border) · [Fullscreen / sleep](#if-playback-stops-after-sleep-or-in-fullscreen)

### If you can’t watch a shared picture

If the room is offline, ask the host to bring it back online. If the [invitation won’t open](#if-a-friends-link-wont-open), check the link first.

If you’re both in the room and can send chat messages, but video or voice won’t connect:

1. **Connect Piik App to this same channel on both the sharer’s and the viewer’s devices.** Simply installing or opening the App is not enough; check for the green checkmark beside **App** in the top bar (an update arrow can appear in its place).
   - Open Piik App and [connect it to this channel](./getting-started.md#use-app-with-an-existing-channel).
   - [Download Piik App](https://piik.tv/#download) and choose [the same major version as the channel](./getting-started.md#version-compatibility-and-upgrades).
2. **Do not switch invitation providers to fix in-room media.** Cloudflare Tunnel, Piik Tunnel servers (`piik.cc` or self-hosted), and `demo.piik.tv` only carry the webpage and signaling; they do not relay video or voice.

If both sides already have Piik App connected (or a device stays in the browser), continue below. Select **Reconnect video** if it appears.

If you’re watching:

- Open the link in another supported browser.
- Try another network, such as a phone hotspot, if the invitation can be reached there. Keep the VPN or virtual LAN connected if your friend’s invitation uses it.

If you’re sharing:

- Check your preview. If it’s black, choose the window or screen again.
- If only one friend can’t see the picture, ask them to try the steps above.
- If no one can watch, try a [virtual LAN](./network.md#optional-a-virtual-lan). On a self-hosted Piik Server channel, open **Room settings → Network**; if **Use server forwarding** appears, turn it on and select **Save**.

If it still won’t connect, see [Advanced network checks](./network.md) or [report the problem](#reporting-a-problem).

### If the picture blurs, freezes or stops

If you’re watching:

- Give the picture a few seconds to recover.
- Pause other downloads or video streams using the same network.
- For brief network jitter, open **Playback settings → Playback & connection settings** and turn on **Increase playback buffering** (this adds some latency).
- If sound and picture drift apart on a LAN with **Increase playback buffering** already off (and the video buffer climbs past 500 ms even when the displayed A/V offset stays small), save redacted [diagnostic reports](#reporting-a-problem) from both ends before refreshing.
- Try another network if it can reach the room.
- Open **Room sidebar → Connections** (or **Playback settings → Connection details**) and expand **Detailed metrics** to check bitrate, packet loss, jitter and, in Piik App, **Local display hop**.

If you’re sharing:

- Lower the resolution or frame rate in **Share settings → Video**. For supported App sources, try another [encoding method](./sharing.md) under **Fine-tune video**.
- Close other programs that are putting the computer under load.
- If it happens only with a particular source, try sharing the window or screen another way.

If the problem continues, [report it](#reporting-a-problem).

### If a game appears black or stops sharing

Check that you selected the game's window or the screen displaying it, then try
the game's borderless window mode. Compare an ordinary window, and try both App
capture and the **Browser** source picker. Protected content may be unavailable
for capture.

If Piik stops that share after you enter a game, read the page's error notice and follow [sharing startup checks](#if-sharing-doesnt-start-after-you-choose-a-source).
Include the game and window mode in your [report](#reporting-a-problem).

### If an HDR picture looks too bright or washed out

Windows App capture through **Windows** or **Screens** converts HDR to SDR
for viewers. The **Browser** picker uses browser capture instead; some HDR sources
can look overexposed. Try the App categories above,
or temporarily turn off HDR in Windows display settings and select the source again.
Higher resolution or bitrate cannot restore clipped highlights.

If it persists, report the HDR setting and GPU/display model with source/viewer
comparison pictures. See [HDR capture notes](../research/media-fidelity.md#hdr-to-sdr) for background.

### If Windows shows a yellow capture border

Windows draws this outline to identify the window or display being captured.
When the App's capture runtime supports it, the source picker offers **Show sharing border**,
off by default. Windows permissions or another active capture can still require
the border. Windows 10 does not provide this control for its capture API.

#### Windows 11: the border is still visible

1. Select **Windows** or **Screens** in Piik and leave **Show sharing border**
   off. A Browser-selected source uses the browser's own capture indicator.
2. Stop other apps or tabs capturing the same window/display, then restart sharing.
3. If Windows denied borderless capture, review **Screenshot borders** in Windows
   privacy settings. Its settings page can also be opened with
   `ms-settings:privacy-graphicscapturewithoutborder` from **Win+R**, when available.

See [Microsoft's API documentation](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscapturesession.isborderrequired) for the underlying system rule.
If it persists, include the Windows version and a [diagnostic report](#reporting-a-problem).

<details>
<summary>Advanced: optional Windows 10 workaround</summary>

#### Optional Windows 10 workaround

[DWM Custom Projection Border](https://windhawk.net/mods/dwm-custom-projection-border)
is a third-party Windhawk mod for x64 Windows that can hide the border while keeping the same
capture method. It changes Windows' desktop compositor and affects other apps'
capture indicators too. Follow the [mod author's instructions](https://github.com/ramensoftware/windhawk-mods/blob/main/mods/dwm-custom-projection-border.wh.cpp),
then restart sharing in Piik. To undo it, disable the mod and restart sharing.
If you added `dwm.exe` to Windhawk's global **Process inclusion list** only for
this mod, remove that entry too.

</details>

### If playback stops after sleep or in fullscreen

- **Playback controls are hidden:** tap the picture to bring them back. Use the controls on the affected picture, not another share's tile.
- **Fullscreen is missing or rejected:** open the invitation in a standalone
  browser, such as Chrome on Android or Safari on iPhone, instead of a chat app's
  embedded browser. **Theater mode** expands playback within the page when the
  browser does not offer screen fullscreen.
- **Piik controls disappear in fullscreen:** the browser has opened its native
  video player. Exit fullscreen and use **Theater mode** to keep Piik's playback
  controls, chat overlay and remote input on the page.
- **Phone fullscreen has black bars:** video preserves its proportions. Try
  landscape, or use **Switch video fit** on the playback bar to select **Fill**
  or **Stretch**. Exit the browser's native video player to use Piik's video-fit
  controls. See [viewing controls](./getting-started.md#join-a-friends-room).
- **Sharing stops after sleep or suspension:** wake the device and return to the
  sharing tab. Start sharing again if needed; browser and OS suspension can
  interrupt capture or playback.

## Sound and microphone

[Source sound](#if-the-picture-has-no-sound) · [Room voice](#if-you-cant-hear-someone-speaking) ·
[Echo / unwanted sound](#if-you-hear-an-echo-or-another-app) · [Microphone / control permissions](#if-you-cant-use-your-microphone-or-remote-control)

### If the picture has no sound

If you’re watching:

- Unmute the picture on its playback bar and turn up its volume.
- Check the volume on your device.

If you’re sharing:

- Turn on **Share sound** when selecting what to share, if the option is available.
- If you share a camera, see [how to add an audio input](./sharing.md#share-a-camera-or-virtual-audio-input).

If a virtual mixer is involved, check that it is sending the intended audio to the selected device. If the problem continues, [report it](#reporting-a-problem).

### If you can’t hear someone speaking

If you can’t hear a friend:

- Check that both of you selected **Join voice** in the same room.
- Check that **Listen to voice** is on and that you haven’t muted your friend in **People**.
- Open **Personal settings** (the sliders icon beside your name at the bottom-left) → **Audio & voice** (or **Voice settings** in the voice controls) and check the **Playback device**.

If friends can’t hear you:

- Turn on your microphone in the room voice controls. If the browser asks for permission, allow it.
- Open **Personal settings → Audio & voice** (or **Voice settings** in the voice controls) and choose your **Voice microphone**.
- If **Enhanced noise reduction** crackles or sounds robotic while playing a full-screen game, keep the browser window unminimized; if it continues, turn **Enhanced noise reduction** off.

If voice still won’t connect, see the [network guide](./network.md) or [report the problem](#reporting-a-problem).

### If you hear an echo or another app

If a viewer hears their own voice coming back through the stream, keep room voice on for this check.

1. Ask the viewer to turn just that stream's playback volume to zero and speak. If the echo stops, turn the volume back up and continue to step 2. If it persists, check the microphones and monitoring settings below.
2. Have the sharer temporarily turn off the source audio, labeled **System sound** for a full-screen share. If the echo stops while the sharer can still hear the viewer in the call, the share is capturing room voices.

To keep both game audio and the conversation, select the game under **Windows** in the Windows App. For a full-screen share, use **Exclude application audio** and choose the window playing the call. In a desktop browser, share the game tab with tab audio and keep the call in a separate tab. Window or full-screen audio can pick up the call. [Sharing sound settings](./sharing.md#exclude-a-voice-app-from-screen-audio)

On a phone, first turn off the **share microphone** and keep room voice on, so the microphone is not sent through both the stream and the call. If source audio is available and turning it off removes the echo, share only the picture; use another device for the call when you also need content sound. Headphones can reduce speaker sound picked up by a microphone, but cannot prevent system recording from capturing the call directly.

If muting source sound leaves the echo audible, try turning off the sharer’s **share microphone**, then have anyone using speakers switch to headphones. Check a virtual mixer's playback and monitoring outputs if one is in use.

### If you can’t use your microphone or remote control

1. Open the complete HTTPS invitation generated by the current App.
   Browsers allow screen, microphone and camera capture and the remote-control
   APIs only on an HTTPS or `localhost` page (a secure context). A plain HTTP LAN
   page can still play video, chat and listen to voice. Changing only the
   URL scheme does not enable HTTPS; `localhost` means the current device.
2. For a microphone or camera, review browser permissions for this address, make sure no other app is using the device, and check the selected input.
3. For remote control, update the sharer's App and the App or Server running the channel, then refresh the watching
   page. Check that the share is one that [can receive control](./remote-control.md#allow-a-friend-to-control-your-computer)
   and follow the [authorization steps](./room-tools.md#let-a-friend-control-your-shared-screen).

If your browser cannot accept the local certificate, use a reachable public address or another HTTPS address
with a trusted certificate.

## Starting a share

[No picker](#if-the-screen-picker-doesnt-open) · [Missing windows](#if-piik-app-doesnt-list-a-window-or-screen) ·
[Source selected, sharing fails](#if-sharing-doesnt-start-after-you-choose-a-source) · [H264 failure](#if-h264-sharing-fails-on-windows)

When sharing fails, read the error notice at the top of the page. Keep its
wording and the selected source type before retrying. Current report steps are
under [Reporting a problem](#reporting-a-problem).

### If the screen picker doesn’t open

Allow screen recording when your OS asks. Browser screen capture needs a
[secure page](#if-you-cant-use-your-microphone-or-remote-control); try sharing from a desktop computer. In the source picker, choose
**Browser → Share a screen** to open the browser's screen, window or tab
chooser. Missing App sources are covered below.

### If Piik App doesn’t list a window or screen

- If an App source tab is empty, open the window you want to share and check that capture has permission.
- If the list does not load, select **Refresh sharing sources**. If it still fails, [report the problem](#reporting-a-problem).

### If sharing doesn’t start after you choose a source

- Allow screen recording if your system asks.
- If the source list did not load, select **Refresh sharing sources**.
- Choose the window again, or try sharing the screen it’s on.
- If a game goes black in fullscreen, try its borderless window mode.
- If only a protected video is black, try sharing an ordinary window to check whether capture is working.

If sharing still won’t start, [report the problem](#reporting-a-problem) and include the exact message shown.

### If H264 sharing fails on Windows

1. **Compare codecs on the same source.** In **Share settings → Video → Fine-tune video**, change the
   video codec from **H264** to **Auto** or **VP8**, then start sharing again.
   If VP8 works, you can keep using it while checking the H264 path.
2. **Update and restart.** Update Piik App and Chrome, and install the appropriate
   graphics driver from your computer or GPU manufacturer's official support
   page. On laptops with two GPUs, check both drivers. Restart after installation.
3. **For Chrome, check graphics acceleration and GPU preference.** In Chrome's
   **Settings → System**, enable graphics acceleration if it was disabled, then
   restart Chrome ([Google's setting instructions](https://support.google.com/meet/answer/10058482?hl=en)).
   On a multi-GPU Windows PC, open **Settings → System → Display → Graphics**,
   select or add Chrome (`chrome.exe`), and choose **Options → High performance → Save**.
   Completely quit and reopen Chrome before retrying. If it does not help, restore
   **Let Windows decide** ([Microsoft's graphics settings](https://support.microsoft.com/en-us/windows/hardware/display-graphics/optimizations-for-windowed-games-in-windows-11)).

Chrome's graphics preference applies to browser capture. Piik App selects its
native encoder separately. If it still fails, [save reports](#reporting-a-problem)
with the codec comparison. If both codecs fail, also check
[WebRTC restrictions](./network.md#browser-webrtc-restrictions).

## Opening App and joining a room

[Startup](#if-piik-app-wont-start) · [Android installation](#if-the-apk-wont-install-on-android) · [macOS](#if-macos-blocks-piik-app) ·
[Public address / 1033](#if-a-friends-link-wont-open) · [Local invitation](#if-a-local-invitation-wont-open) ·
[Local certificate](#if-the-page-shows-a-local-https-certificate-warning) · [Invitation or password](#if-an-invitation-or-password-is-rejected) · [Channel connection](#if-the-page-opens-but-wont-connect) · [App version](#if-the-app-and-page-versions-are-incompatible)

### If Piik App won’t start

On Windows, if the launcher asks you to update WebView2, choose **Open in browser** and keep Piik running.
If a terminal says WebView2 is unavailable, press **O** to open the launcher in your browser.
Update or repair the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/), then reopen Piik.
If both window and screen capture fail, open the channel in a browser and choose **Browser** as the share source.

If an iPhone or iPad asks you to update the browser, update the operating system and reopen the invitation in Safari.
iPadOS 14 lacks WebAssembly features required for Piik 3 rooms. If you can’t update, use another device.

1. Read the reason on the launch page and in the terminal. If the App is still
   running, copy its displayed address into your browser.
2. If Local mode lists several addresses, choose the adapter and IP that friends
   can reach. See [Local invitation checks](#if-a-local-invitation-wont-open).
3. If startup still fails, save the complete error and download the diagnostic report
   from **More options → Report a problem** on the local launcher.

If the Android notification says Piik is ready but the launcher asks you to
update your browser, update **Android System WebView** and reopen Piik.
Android 3.x renders the launcher and channel UI inside **Android System WebView** rather than your default browser (such as Edge or Chrome), so updating an external browser alone does not fix this screen.
You can also select **Open in browser** and leave the App running. When
sharing, select **Confirm in App** if the system capture prompt does not open.

In Piik App on Windows or Android, open the channel menu at the top left
and choose **Return to launcher**. On a phone, open the room list first.
While connecting, choose **Return to launcher** on the page.
Leaving ends voice, sharing and viewing on the current page. Rooms hosted by App stay online.

If App opens an expired temporary address, return to the launcher. In **App settings → On startup**, choose **Launcher** (the default) to change the connection mode before starting, or **Local channel (last settings)** to reuse your last public or local network settings. For an external channel, **Open this address when App starts** uses its fixed address.

### If the APK won’t install on Android

Use the Piik APK from the [Piik homepage](https://piik.tv/#download); the [App guide](./getting-started.md#share-with-piik-app) covers installation.
If Android asks, allow this browser or file manager to install the downloaded APK.

If Android reports a signature or package conflict, check that the APK belongs
to the same source as the installed App. Do not uninstall or clear App
data just to retry: that can remove hosted rooms and history. Keep a
[backup](../../crates/server/README.md#saved-data-and-files) before
switching sources. Browser identity and settings are stored separately.

### If macOS blocks Piik App

If macOS cannot verify the developer or check the App for malicious software, first confirm that you trust the download source. If the provider published a SHA-256 for that version, compare it with the downloaded ZIP. If it differs, leave the App closed.

After trying to open the App, go to **System Settings → Privacy & Security → Open Anyway** and confirm only if you trust this copy. If the option is unavailable, contact the provider or your Mac administrator. [Apple’s instructions for opening an app](https://support.apple.com/102445)

If macOS says **the App is damaged**, leave it closed.

1. Find the Mac ZIP for your version in the [release notes](https://github.com/TNTcraftHIM/Piik/releases). Choose `arm64` for Apple silicon or `amd64` for Intel.
2. In Terminal, type `shasum -a 256` followed by a space. Drag the ZIP into the window and press Return. Compare the first 64 characters of the output with the published SHA-256. If they differ, download the ZIP again.
3. If they match, extract a fresh copy in Finder and move the entire `Piik App.app` to Applications. If macOS still says the new copy is damaged, leave it closed and [report the exact alert](#reporting-a-problem) with your macOS version, processor, ZIP filename and download link.

If macOS reports malware, says the App will damage your computer or moves it to Trash, leave it closed and [report the exact alert and download link](#reporting-a-problem).

### If a friend's link won't open

A public invitation stops working when Piik App closes, the host computer sleeps, or the address is revoked or replaced. A temporary link from Cloudflare Tunnel may also show Error 1033 when disconnected.

If your friend sent you the link:

- Check that you opened the complete invitation. If a freshly created link returns host-not-found or 503 during its first few seconds, wait a moment and refresh once.
- Ask your friend to check that Piik App is running and the computer is awake.
- If your friend uses a temporary address, ask for a fresh room link after an App restart.
- If the link repeatedly times out, your network may not reach that provider. Try a phone hotspot, or ask the host to switch providers or use one of the alternatives below.

If you sent the link:

- Keep Piik App running and your device awake. Restarting the App preserves a **Fixed address** from **Piik Tunnel**, whereas a temporary address from **Cloudflare Tunnel** may change.
- In the room, open the invitation beside the room title and select **Copy** beside the link.
- If you use **Cloudflare Tunnel**: open the copied link in your browser. If it fails there too, return to the launcher in the App hosting the channel, open **Channels → Manage**, select **Get another address** and confirm. Replacing a temporary address invalidates old links; send the new room link to friends, including those already in the room.
  - If a network request fails before the App gets an address, it can retry up to three times at one-second intervals. For **HTTP 429**, the App waits at least as long as Cloudflare requests, even on the first attempt. Repeated failures cause longer waits. Select **Stop** to cancel automatic retries.
- If you use **Piik Tunnel** (`piik.cc` or self-hosted):
  - The App retries the same server after a temporary connection failure. If it stays unavailable, you can switch tunnels as described below. Your fixed address stays on its original server.
  - If the tunnel server asks for a **Join key**, enter it beside **Retry** and retry.
  - If the address says it is in use on another device, select **Use here** on the device you want to publish from.
  - If the address was revoked or is no longer valid, select **Get a new address** while running in Piik Tunnel mode.
  - If the tunnel server reports that your App version is no longer supported, update Piik App (see [App & page version guide](./getting-started.md#version-compatibility-and-upgrades)).
  - While the channel is stopped or running in another mode, the previously assigned fixed address shows as offline and stays unreachable until you publish through that tunnel server again.
  - If the self-check reports that the address opens another Piik channel or that this device couldn't open it, you can still copy the connected address while testing from another network (or, on a self-hosted tunnel server, checking wildcard DNS and TLS for `*.<domain>`).

**If you can't get a public address or friends still can't open the page**

- **Meet now.** Create a room at [demo.piik.tv](https://demo.piik.tv) and send friends the new invitation.
- **Switch tunnels on your local channel.** On the launcher, select **Change settings → Public access → Automatic**. The current provider is selected. Choose **Piik Tunnel** or **Cloudflare Tunnel**. To change nodes, expand **Piik Tunnel server address**. Viewing or cancelling leaves the channel running. Select **Restart channel** and confirm. This interrupts calls and shares. The App automatically starts the channel with the new settings. If startup fails, edit the draft and retry. Send friends the new invitation once the address is ready.
- **Use your own domain or DDNS.** Under **Public access → Your own**, set up a [reverse proxy](./network.md#use-an-existing-public-address) or [frp](./frp.md). If everyone can join the same [virtual LAN](./network.md#optional-a-virtual-lan), you can also use **Local network**.

**If the page opens and chat works, but voice or video won’t connect:** first verify that **both the sharer and viewers have connected Piik App to this channel** (look for the green checkmark beside **App** in the top bar). Cloudflare Tunnel, Piik Tunnel servers and `demo.piik.tv` only carry the webpage and signaling, never video or voice—see [If you can’t watch a shared picture](#if-you-cant-watch-a-shared-picture) for the media checklist.

If the link uses your own permanent domain, ask the channel operator to check it.

### If a local invitation won’t open

1. Keep Piik App running on the device that runs the channel. Connect both devices to the same reachable local or virtual network. Guest Wi-Fi may isolate devices.
2. In that App, select **Local network** and the address friends can reach. For a virtual LAN, use the virtual address assigned to the device running Piik App. Send the full invitation from Piik.
3. If the page still times out, check that the firewall on the device running the channel allows Piik App on that network. On Windows see [Allow an app through Windows Firewall](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall/configure).

If Android uses a virtual LAN, [check that the browser uses its VPN](#if-a-virtual-lan-invitation-wont-open-on-android). If the browser shows a certificate warning, [check your options for opening the link](#if-the-page-shows-a-local-https-certificate-warning). If friends can enter the room, follow [picture connection checks](#if-you-cant-watch-a-shared-picture).

#### If a virtual LAN invitation won’t open on Android

1. In Android settings, search for **VPN**. If a different VPN, proxy, or ad blocker is using the VPN connection, disconnect it and reconnect your virtual LAN app.
2. If that app can choose which apps use its VPN, include your browser.
3. Once the virtual LAN reconnects, open the full invitation in your browser. If needed, switch between Wi-Fi and mobile data, wait for the virtual LAN to reconnect, and try the same invitation again.

For setup with UU or Oray, see [virtual LAN setup](./network.md#optional-a-virtual-lan).

### If the page shows a local HTTPS certificate warning

In Piik App on Android or Windows, paste the invitation into **Open a channel or invitation**. The App checks the address, certificate and channel response automatically, even when the host restarts with a new temporary certificate.

Your browser may not trust the temporary certificate on a LAN invitation. Check the address with your friend or ask for a public link. If a public address shows a certificate warning, ask the channel operator to check the certificate before continuing.

For long-term hosting, [set up trusted HTTPS for your domain](./network.md#use-an-existing-public-address).

### If an invitation or password is rejected

Open the full current room link, including its invitation part when present.
Channels open without a separate invitation or passphrase. A private room can
require its own invitation or room password. Ask its owner for the current link
after a reset. A rejected room invitation does not stop you using the channel or
its public rooms. Use the same
browser profile to retain your existing identity; private/incognito profiles
have separate saved credentials.

If Piik asks you to refresh, click **Reload page**. If Piik reports that the
channel needs a newer version, ask the channel administrator to update the Piik
App or Server hosting it.

### If the page opens but won’t connect

Open **Connection help** on the connection screen, or select **Reconnect** if the connection takes longer than usual. Try another network, such as a phone hotspot, to compare results. If Piik answered the web
request but the channel still cannot connect, ask the channel administrator to check
that the proxy forwards WebSockets to the same Piik service as the webpage.
If the check cannot confirm a Piik response, ask the channel administrator for the current channel address.

#### If you can’t create a room

When room creation fails, check the channel connection. Room creation
uses the channel's established WebSocket. If Piik says the room does not meet the
channel's creation policy, ask the channel owner which rooms guests can create.
If the WebSocket connection itself returns HTTP 403, check the proxy logs,
the upstream service and the browser's exact origin. [server setup](../../crates/server/README.md#run)

### If the page can’t connect to Piik App

Open Piik App and keep it running. Click **App → Retry** in the webpage, then
allow access to this device or local network if your browser asks. Some browsers
do not allow HTTPS pages to connect to a local App at all—if no prompt appears
or connecting keeps failing while Piik App is running, try another supported
browser or open the channel directly in Piik App (**Open a channel or invitation**).
If the **Open App page** button does not open the approval page, allow popups
for this web address and try again.

An older page may not recognize a running App. [Check the versions](./getting-started.md#version-compatibility-and-upgrades) before reinstalling.

### If the App and page versions are incompatible

Reload the channel page. If the warning remains, [choose a compatible App](./getting-started.md#version-compatibility-and-upgrades), restart it and select **App** again. If the channel needs an update, contact its administrator.

## Chat and files

### If chat or history won’t load

1. Check the channel connection at the top. Use **Reconnect** when it is disconnected.
2. Read the room notice. For an offline Browser-hosted room, its creator can select **Reopen room** in the notice. If the button is missing, open the channel in the browser profile that hosted the room. For an App-hosted room, ask them to restart the hosting App. For a Server-hosted room, ask the channel operator to check the Server.
3. If the room is online, use **Load messages** after a failed read and keep the complete error. A storage error belongs to the room host; collect its report too.

Chat, history, message reactions and attachment descriptions travel through
the channel connection. They do not need media UDP. If chat works but picture,
voice or file transfer fails, check that activity below.

### If an attachment won’t open or download

If Piik reports that storage is full, free up space on the device that is
downloading, then choose **Download** again.

1. Ask the sender to keep the page with the original online or send the file again. If you already saved a copy, use it on your device.
2. Try **Download** or **View image**. Use **Cancel download** to stop a pending transfer, then retry when the source or connection is available.
3. If messages arrive but downloads do not, check [peer connectivity](./network.md). File bytes and chat descriptions use separate delivery paths.
4. If the browser reports a failed save, check its download list, free space and chosen folder permissions. Include the exact browser error in your report.

A failed or canceled file transfer does not end room chat. Do not clear browser storage for this address to retry; that can remove retained files, identity or a Browser-hosted room.

### The App reports `unsupported_storage_version`

This error, or `unsupported_domain_checkpoint`, means the running version cannot
read your saved data. Open it with a Piik build that supports that format (for
example, if a newer release already upgraded your channel directory and you
switched back to an older version, switch back to the newer release; do not
edit SQLite version fields manually). On desktop App or Server, rolling back to
an older release requires restoring a stopped data-directory copy made before
the upgrade and reviewing any later access grants, revocations, or invitation
resets. For a Browser-hosted room, use that matching build at the original web
address in the original browser profile.

**To start fresh**, close Piik and choose an empty data directory. Use
`PIIK_APP_DATA_DIR` for the desktop App or `PIIK_DATA_DIR` for Server. Keep
using that directory on later launches. For a browser-hosted room, use a
separate browser profile. Clearing the attachment cache won't change the data format.

If a container keeps restarting after an update, follow the
[steps to restore 2.x or set up 3.0](../deployment.md#keep-2x-and-30-installations-separate).

## Gamepads

### If a gamepad doesn’t respond

1. The sharer shares an App window or screen and enables **Remote control**.
2. Check the sharer against [supported platforms and gamepad setup](./remote-control.md#use-a-gamepad).
   The sharer installs external drivers from the official source; Piik includes no
   input SDK or driver. Turn Remote control off and on after installation.
3. The Viewer connects a standard-layout controller and presses a button so the
   browser detects it, then obtains remote control. Keep the viewing page focused
   and join the corresponding player in the game. If all controller slots are
   occupied, disconnect an unused controller or end that watcher's remote control.

Watchers only need their browser. Driver checks and installation belong on the sharer.

If a gamepad stops responding mid-session and only works again after refreshing, note whether keyboard and mouse remote control also stopped and whether a reconnect prompt appeared. Save redacted [diagnostic reports](#reporting-a-problem) from both ends before refreshing.

## Local networks, your own domain, and existing channels

For pictures, voice or file content that cannot connect after the basic checks,
use the [network guide](./network.md). It groups browser restrictions, network
comparisons, virtual-LAN solutions and router checks. Chat/history problems
start with [channel connection and hosting](#if-chat-or-history-wont-load).

## Reporting a problem

Before refreshing or closing the affected page, open **More options → Report a problem**.
Redaction is on by default and hides IP addresses, hostnames and ports. Keep it on for public reports.
Select **Export diagnostic report**. The webpage cannot confirm that the file was saved.
Check your downloads or the location you chose.

When a connected App responds, Piik includes its records in the ZIP. If the App is unavailable,
you can still export the webpage records. If **Save page report only** appears while you wait,
you can use it to export without the App records.

In a channel, **Connection check** shows what the page reaches: the channel, the App
and the network addresses the browser finds. It runs only when you select **Check**.

Review the report, then select **Report on GitHub** to open a public issue form with a short summary.
You decide whether to attach the file. Without a GitHub account, select **Copy summary**
and ask someone to report the problem for you.

After restarting the App, select **Report a problem** on the launcher to export a report.
Check the report for recent App activity. Webpage records cover the current page only.

If the page won't open and Piik shows a full-screen terminal, press **L** to
view details, then **D** to save an App report. The terminal shows the file
path. Press **Esc** to return.

The report keeps connection types, timing and errors. To compare direct connections privately,
both people can turn off redaction before exporting. The recipient will see IP addresses,
hostnames and ports. Reports exclude credentials, chat and file contents and stay on your
device until you share them.

When you [report the problem](https://github.com/TNTcraftHIM/Piik/issues/new/choose), describe
what you were trying to do, what happened, and when. Do not paste private channel
or room invitation links into public issues. For a room connection failure,
include reports from the room host and the affected participant if available.
If you need to report an abusive channel hosted through Piik Tunnel,
open **More options → From the `<domain>` tunnel** (or the links at the bottom of
the tunnel server’s default offline page, when provided) and send the channel
hostname and time to that operator’s page.
