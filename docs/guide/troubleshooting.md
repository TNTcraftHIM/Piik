---
outline: 2
---

# Troubleshooting

English · [简体中文](./troubleshooting.zh-CN.md) · [Documentation](./README.md)

If you have trouble using Piik, try the suggestions below.

## Common problems

<div class="guide-task-index">

- [The room page will not open on a public address](#if-a-friends-link-wont-open)
- [A local invitation will not open](#if-a-local-invitation-wont-open)
- [I joined the room but cannot see a shared picture](#if-you-cant-watch-a-shared-picture)
- [I cannot find the screen or window to share](#if-piik-app-doesnt-list-a-window-or-screen)
- [I see the picture but cannot hear its sound](#if-the-picture-has-no-sound)
- [The picture is blurry or keeps freezing](#if-the-picture-blurs-freezes-or-stops)

</div>

<details>
<summary>Other problems</summary>

- [Piik App will not open](#if-piik-app-wont-start)
- [Chat history will not load](#if-chat-or-history-wont-load)
- [An attachment will not open](#if-an-attachment-wont-open-or-download)
- [Cannot hear someone speaking](#if-you-cant-hear-someone-speaking)
- [Playback controls are missing](#if-playback-stops-after-sleep-or-in-fullscreen)
- [Microphone permission denied](#if-you-cant-use-your-microphone-or-remote-control)
- [A gamepad does not respond](#if-a-gamepad-doesnt-respond)

</details>

[Report a problem](#reporting-a-problem)

## Opening App and joining a room

[Startup](#if-piik-app-wont-start) · [Android installation](#if-the-apk-wont-install-on-android) · [macOS](#if-macos-blocks-piik-app) ·
[Public address / 1033](#if-a-friends-link-wont-open) · [Local invitation](#if-a-local-invitation-wont-open) ·
[Local certificate](#if-the-page-shows-a-local-https-certificate-warning) · [Invitation or password](#if-an-invitation-or-password-is-rejected) · [Site connection](#if-the-page-opens-but-wont-connect) · [App version](#if-the-app-and-page-versions-are-incompatible)

### If Piik App won’t start

1. Read the reason on the launch page and in the terminal. If the App is still
   running, copy its displayed address into your browser.
2. If Local mode lists several addresses, choose the adapter and IP that friends
   can reach. See [Local invitation checks](#if-a-local-invitation-wont-open).
3. If startup still fails, save the complete error and download the App report
   from **More options → App report** on the local launcher.

If startup opens an expired temporary site address, return to the App launcher,
start your site and select startup on its current entry again. **Open my site
when App starts (mode)** saves the launch mode; an external site's star saves
its fixed address. Clear the owned-site option before restarting App to choose
a different mode.

### If the APK won’t install on Android

Use the Piik APK from the [Piik homepage](https://piik.tv/#download); the [App guide](./getting-started.md#share-with-piik-app) covers installation.
If Android asks, allow this browser or file manager to install the downloaded APK.

If Android reports a signature or package conflict, check that the APK belongs
to the same source as the installed App. Do not uninstall or clear App
data just to retry: that can remove hosted rooms and history. Keep a
[backup](../../prototype/channel-server/README.md#saved-data-and-files) before
switching sources. Browser identity and settings are stored separately.

### If macOS blocks Piik App

If macOS says it cannot verify the developer, confirm where the App came from. If a checksum was provided with the download, compare it before continuing. See [Apple’s instructions for opening an app](https://support.apple.com/102445).

If macOS says the App contains malware or will damage your computer, leave it closed and [report the exact alert and download link](#reporting-a-problem).

### If a friend's link won't open

A temporary address can stop working when the App closes or the computer sleeps. The page may show Error 1033.

If your friend sent you the link:

- Check that you opened the complete invitation.
- Ask your friend to check that Piik App is running and the computer is awake.
- Ask for a fresh room link. The address may have changed after the App restarted.

If you sent the link:

- Check that Piik App is running and your computer is awake.
- In the room, open the invitation beside the room title and select **Copy room link**.
- In the invitation, select **Manage the public address in Piik App**, then **Check**. If this computer cannot open the address either, select **Get another address**, then **Replace the address**.
- If you are still waiting for the first address, select **View the address request in Piik App**. If it shows HTTP 429, give the App time to retry.

**Note:** Replacing the address invalidates old links. Send the new room link to friends, including those already in the room.

If the link uses a permanent domain, ask the site operator to check it.

### If a local invitation won’t open

1. Keep Piik App running on the hosting device. Connect both devices to the same reachable local or virtual network. Guest Wi-Fi may isolate devices.
2. On the host, select **Local network** and the address friends can reach. For a virtual LAN, use the virtual address assigned to the device running Piik App. Send the full invitation from Piik.
3. If the page still times out, check that the host's firewall allows the running Piik App on that network. On Windows see [Allow an app through Windows Firewall](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall/configure).

If Android uses a virtual LAN, [check that the browser uses its VPN](#if-a-virtual-lan-invitation-wont-open-on-android). If the browser shows a certificate warning, [verify the certificate with the host](#if-the-page-shows-a-local-https-certificate-warning). If friends can enter the room, follow [picture connection checks](#if-you-cant-watch-a-shared-picture).

#### If a virtual LAN invitation won’t open on Android

1. In Android settings, search for **VPN**. If a different VPN, proxy, or ad blocker is using the VPN connection, disconnect it and reconnect your virtual LAN app.
2. If that app can choose which apps use its VPN, include your browser.
3. Once the virtual LAN reconnects, open the full invitation in your browser. If needed, switch between Wi-Fi and mobile data, wait for the virtual LAN to reconnect, and try the same invitation again.

For setup with UU or Oray, see [virtual LAN setup](./network.md#optional-a-virtual-lan).

### If the page shows a local HTTPS certificate warning

Piik App can use a temporary certificate for a local network invitation. Check that the HTTPS address matches the one your friend confirms. For an expected warning, select **Trust and continue** in Piik App or the browser’s option to continue, if available. If the address differs or a public HTTPS site unexpectedly shows a warning, stop and ask the site operator to check it.

<details>
<summary>Advanced: verify the local certificate fingerprint</summary>

1. On the computer running the site, open the App launcher and expand **Local connection details**. Select **Copy verification details** to get the HTTPS address and the certificate’s **SHA-256 fingerprint**.
2. In the warning’s certificate details, compare the **SHA-256 fingerprint** with the value your friend confirms over a trusted channel. Continue only if the fingerprints match.

The temporary certificate changes when the host restarts Piik App. If your browser will not let you continue, use a site whose certificate your device already trusts. See the [server setup guide](../../prototype/channel-server/README.md#run).

</details>

### If an invitation or password is rejected

Open the full current room link, including its invitation part when present.
Sites open without a separate invitation or passphrase. A private room can
require its own invitation or room password. Ask its owner for the current link
after a reset. A rejected room invitation does not stop you using the site or
its public rooms. Use the same
browser profile to retain your existing identity; private/incognito profiles
have separate saved credentials.

If Piik asks you to refresh, click **Refresh page**. If it asks you to update the
site, contact the administrator who runs its Piik App or Server.

### If the page opens but won’t connect

Open **Connection help** on the connection screen. If Piik answered the web
request but the site still cannot connect, ask the site administrator to check
that the proxy forwards WebSockets to the same Piik service as the webpage.
If the check cannot confirm a Piik response, ask the site administrator for the current site address.

#### If you can’t create a room

When room creation fails, check the site connection. Room creation
uses the site's established WebSocket. If Piik says the room does not meet the
site's creation policy, ask the site owner which rooms guests can create.
If the WebSocket connection itself returns HTTP 403, check the proxy logs,
the upstream service and the browser's exact origin. [server setup](../../prototype/channel-server/README.md#run)

### If the page can’t connect to Piik App

Open Piik App and keep it running. Click **App → Retry** in the webpage, then
allow local-network access if your browser asks. If the **Open App page** button
does not open the approval page, allow popups for this site and try again.

### If the App and page versions are incompatible

If Piik asks you to update the App, install the latest App from the [Piik homepage](https://piik.tv/#download) and restart it. If it asks you to refresh, reload the page. If
the page still needs an update, contact the site administrator. Then select
**App** again.

## Chat and files

### If chat or history won’t load

1. Check the site connection at the top. Use **Reconnect** when it is disconnected.
2. Read the room notice. For an unavailable Browser-hosted room, ask its creator to reopen the hosting page in the original profile. For an App-hosted room, ask them to restart the hosting App. For a Server-hosted room, ask the site operator to check the Server.
3. If the room is online, use **Load messages** after a failed read and keep the complete error. A storage error belongs to the room host; collect its report too.

Chat, history, message reactions and attachment descriptions travel through
the site connection. They do not need media UDP. If chat works but picture,
voice or file transfer fails, check that activity below.

### If an attachment won’t open or download

If Piik reports that storage is full, free up space on the device that is
downloading, then choose **Download** again.

1. Keep the sending page, or another participant holding a readable copy, online. A saved attachment card alone does not provide its file content.
2. Try **Download** or **View image**. Use **Cancel download** to stop a pending transfer, then retry when the source or connection is available.
3. If messages arrive but downloads do not, check [peer connectivity](./network.md). File content use P2P even though their descriptions arrived through chat.
4. If the browser reports a failed save, check its download list, free space and chosen folder permissions. Include the exact browser error in your report.

A failed or canceled file transfer does not end room chat. Do not clear site
storage to retry; that can remove retained files, identity or a Browser-hosted room.

### The App reports `unsupported_storage_version`

This error, or `unsupported_domain_checkpoint`, means the running version cannot
read your saved data. Open it with the Piik build that saved it. For a
Browser-hosted room, use that build at the original site address in the
original browser profile.

To try the new build while keeping the old data, use a separate browser profile,
or start the desktop App or Server with a fresh data directory. The [saved-data reference](../../prototype/channel-server/README.md#saved-data-and-files) lists the directory settings.

For attachment cleanup, use **Room settings → Records → Clear local room cache**.
See [Manage a room](./room-tools.md#manage-a-room).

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

Read the page's error notice, then compare the affected source:

- **App disconnected or request timed out:** keep App running and connect it with **App** in the page header. Allow local-network access when asked.
- **App could not start the source:** try an ordinary window or screen, then the **Browser** picker. Select Auto or VP8 before sharing if the H264 path fails.
- **Device permission was declined:** allow the relevant OS/browser screen or camera permission, keep the source open and select it again. Check whether another app holds the camera.
- **Picture starts but cannot reach a viewer:** use [picture connection checks](#if-you-cant-watch-a-shared-picture).

If it still fails, [collect reports](#reporting-a-problem) from the same attempt.

### If H264 sharing fails on Windows

1. **Compare codecs on the same source.** In **Share settings → Picture → Fine-tune picture**, change the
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

## Picture and playback

[No connection](#if-you-cant-watch-a-shared-picture) · [Blur / stutter](#if-the-picture-blurs-freezes-or-stops) ·
[Black game capture](#if-a-game-appears-black-or-stops-sharing) · [Washed-out HDR](#if-an-hdr-picture-looks-too-bright-or-washed-out) ·
[Capture border](#if-windows-shows-a-yellow-capture-border) · [Fullscreen / sleep](#if-playback-stops-after-sleep-or-in-fullscreen)

### If you can’t watch a shared picture

1. Ask the person sharing to check their preview. If it is blank, check the selected window or screen and start sharing again.
2. If the preview plays, keep the viewer's **Waiting for picture** screen open. The picture starts when it becomes available. Select **Retry picture** if it appears. If the browser says it cannot play the picture, try opening the same link in another browser.
3. If you joined through a public address, reconnect from another network, such as a phone hotspot. If the site offers forwarding and you manage the room, open **Room settings → Network**, turn on **Use site forwarding**, and choose **Save**.
4. If you're using a local invitation, keep both devices on the same local or virtual network and check that the host firewall allows Piik's media traffic. If friends are in different places, try [setting up a virtual LAN with UU or Oray](./network.md#optional-a-virtual-lan). Follow the steps there to create a local invitation using the host's virtual address.

If the preview still plays and viewers cannot watch, open **Picture help** if it appears. For persistent problems see [advanced network checks](./network.md) or [report the problem](#reporting-a-problem).

### If the picture blurs, freezes or stops

Brief blur can result from automatic adjustments to network or encoding load.
If it recurs or never recovers, compare the following:

1. **Identify who is affected.** Is it the sharer's preview, every viewer or just
   one viewer? Note the time and whether it recovers on its own.
2. **Change one thing at a time.** The sharer can try a lower resolution or frame
   rate under **Share settings → Picture**, and check CPU/GPU load while the game runs.
   An affected viewer can compare another browser or a phone hotspot. Increasing
   bitrate does not necessarily help.
3. **Compare capture paths.** Stop this share, then try Auto or VP8 before starting again. Compare App window/screen capture with Browser capture on the same source. Software encoding can compete with a game for CPU; App hardware encoding and Browser settings are separate.
4. **Save evidence while it happens.** Collect the sharer's and affected watcher's [reports](#reporting-a-problem), including an App report for App capture. Note whether the picture recovers before retrying.

If sharing stopped altogether, read the page's error notice and follow
[sharing startup checks](#if-sharing-doesnt-start-after-you-choose-a-source). If the
sharer is still sharing but viewers cannot receive video, follow [connection checks](#if-you-cant-watch-a-shared-picture).

### If a game appears black or stops sharing

Check that you selected the game's window or the screen displaying it, then try
the game's borderless window mode. Compare an ordinary window, and try both App
capture and the **Browser** source picker. Protected content may be unavailable
for capture.

If Piik stops that share after you enter a game, read the page's error notice and follow [sharing startup checks](#if-sharing-doesnt-start-after-you-choose-a-source).
Include the game and window mode in your [report](#reporting-a-problem).

### If an HDR picture looks too bright or washed out

Windows App capture through **Apps / Windows** or **Screens** converts HDR to SDR
for viewers. The **Browser** picker uses browser capture instead; some HDR sources
can look overexposed. Try the App categories above,
or temporarily turn off HDR in Windows display settings and select the source again.
Higher resolution or bitrate cannot restore clipped highlights.

If it persists, report the HDR setting and GPU/display model with source/viewer
comparison pictures. See [HDR capture notes](../research/media-fidelity.md#hdr-to-sdr) for background.

### If Windows shows a yellow capture border

Windows draws this outline to identify the window or display being captured.
When the App's capture runtime supports it, the source picker offers **Show capture border**,
off by default. Windows permissions or another active capture can still require
the border. Windows 10 does not provide this control for its capture API.

#### Windows 11: the border is still visible

1. Select **Apps / Windows** or **Screens** in Piik and leave **Show capture border**
   off. A Browser-selected source uses the browser's own capture indicator.
2. Stop other apps or tabs capturing the same window/display, then restart sharing.
3. If Windows denied borderless capture, review **Screenshot borders** in Windows
   privacy settings. Its settings page can also be opened with
   `ms-settings:privacy-graphicscapturewithoutborder` from **Win+R**, when available.

Windows requires consent and can retain the border when another capture requests
it ([Microsoft's API documentation](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscapturesession.isborderrequired)).
If it persists, include the Windows version and an [App report](#reporting-a-problem).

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
  landscape, or use **Switch picture fit** on the playback bar to select **Fill**
  or **Stretch**. Exit the browser's native video player to use Piik's picture-fit
  controls. See [viewing controls](./getting-started.md#join-a-friends-room).
- **Sharing stops after sleep or suspension:** wake the device and return to the
  sharing tab. Start sharing again if needed; browser and OS suspension can
  interrupt capture or playback.

## Sound and microphone

[Source sound](#if-the-picture-has-no-sound) · [Room voice](#if-you-cant-hear-someone-speaking) ·
[Echo / unwanted sound](#if-you-hear-an-echo-or-another-app) · [Microphone / control permissions](#if-you-cant-use-your-microphone-or-remote-control)

### If the picture has no sound

1. Unmute the video and check your playback volume.
2. The sharer should select a source with shareable audio and enable its sound in
   the source picker. Available sound depends on the source and platform.
3. Camera video and microphone inputs are selected separately. For a built-in
   camera microphone or OBS audio, see [camera and audio inputs](./sharing.md#share-a-camera-or-virtual-audio-input).

With a virtual mixer or several output devices, check where the app sends its
sound. Without application exclusion, Windows App screen capture reads the
default playback device. Select the app's window to capture its process audio,
or route its sound to that default
device before restarting screen sharing.

### If you can’t hear someone speaking

For [microphone commentary](./sharing.md#add-your-microphone-to-a-share), check the picture's
[source sound](#if-the-picture-has-no-sound) and the sharer's **Share settings → Sound**.
For room voice, follow these steps:

1. Both people use **Join voice** in the same room and allow microphone access. In that room's voice controls, check that the microphone is on.
2. The speaker checks browser microphone permission, input device and input volume
   in **Voice settings**. Microphone access needs a [secure page](#if-you-cant-use-your-microphone-or-remote-control).
3. Check whether you turned off **Listen to voice** or muted that person locally. These controls
   are separate from video mute; turning off listening leaves your microphone on.

If voice reports a connection failure, compare [WebRTC settings](./network.md#browser-webrtc-restrictions)
and another network. See [room voice](./room-tools.md#join-and-control-room-voice) for its controls.

### If you hear an echo or another app

If a viewer hears their own voice coming back through the stream, keep room voice on for this check.

1. Ask the viewer to turn just that stream's playback volume to zero and speak. If the echo stops, turn the volume back up and continue to step 2. If it persists, check the microphones and monitoring settings below.
2. Have the host temporarily turn off the source audio, labeled **System sound** for a full-screen share. If the echo stops while the host can still hear the viewer in the call, the share is capturing room voices.

To keep both game audio and the conversation, select the game under **Apps / Windows** in the Windows App. For a full-screen share, use **Exclude application audio** and choose the window playing the call. In a desktop browser, share the game tab with tab audio and keep the call in a separate tab. Window or full-screen audio can pick up the call. [Sharing sound settings](./sharing.md#exclude-a-voice-app-from-screen-audio)

On a phone, first turn off the **share microphone** and keep room voice on, so the microphone is not sent through both the stream and the call. If source audio is available and turning it off removes the echo, share only the picture; use another device for the call when you also need content sound. Headphones can reduce speaker sound picked up by a microphone, but cannot prevent system recording from capturing the call directly.

If muting source sound leaves the echo audible, try turning off the host's **share microphone**, then have anyone using speakers switch to headphones. Check a virtual mixer's playback and monitoring outputs if one is in use.

### If you can’t use your microphone or remote control

1. Open the complete HTTPS invitation generated by the current App. For a local
   invitation, [confirm its certificate](#if-the-page-shows-a-local-https-certificate-warning) first.
   Browsers allow screen, microphone and camera capture and the remote-control
   APIs only on an HTTPS or `localhost` page (a secure context). A plain HTTP LAN
   page can still play video, chat and listen to voice. Changing only the
   URL scheme does not enable HTTPS; `localhost` means the current device.
2. For a microphone, review this site's browser permission and selected input.
3. For remote control, update the sharer's App and the site, then refresh the watching
   page. Check that the share is one that [can receive control](./remote-control.md#allow-a-friend-to-control-your-computer)
   and follow the [authorization steps](./room-tools.md#let-a-friend-control-your-shared-screen).

If your browser cannot accept the local certificate, use a reachable **public address** or another HTTPS address
with a trusted certificate.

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

## Local networks, your own domain, and existing sites

For pictures, voice or file content that cannot connect after the basic checks,
use the [network guide](./network.md). It groups browser restrictions, network
comparisons, virtual-LAN solutions and router checks. Chat/history problems
start with [site connection and hosting](#if-chat-or-history-wont-load).

## Reporting a problem

Include the Piik version, OS/browser, time, expected result and reproduction steps.
For capture problems, add the source type, codec, GPU/driver and whether another
source or VP8 works. For network problems, add the network type.

- Before refreshing or closing the affected room or site entry page, choose
  **More options → Diagnostic report**. A linked App saves a combined ZIP in
  Downloads. A Browser without a linked App downloads a page JSON. If the App
  does not reply, use the same control to save the page report on its own.
- To export from the local App launcher, choose **More options → Diagnostic report**.
- **Room or connection failure:** include the room host's report and the affected participant's report from the same attempt. For Server-hosted rooms, ask its operator for the corresponding service error.

Reports stay on your device. Review private information before sharing them;
[App diagnostics](../../prototype/channel-server/README.md#app-diagnostics)
explains the report boundary. If reports are unavailable, send the complete
visible error and reproduction steps.

[Report the problem](https://github.com/TNTcraftHIM/Piik/issues) after reviewing the report.
